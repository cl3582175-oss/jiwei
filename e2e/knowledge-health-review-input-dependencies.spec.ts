import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import * as Y from 'yjs'
import { DOC_FIELD } from '../src/shared/types'
import { launchRagApp } from './fixtures/ragApp'
import { navTo } from './fixtures/nav'
import { writeOpenAiCompletion } from './fixtures/openaiResponse'
import type { inspectReviewDependencies } from './fixtures/knowledgeHealthDependencyEvidence'
import type { ChatSendRequest } from '../src/shared/schemas'

test('actual review checks, sidebar, ratings and undo retain the selected input owner through late replies and restart revocation', async () => {
  test.setTimeout(180000)
  const directory = process.env.JIWEI_TRACE_OUTPUT
      ? resolve(process.env.JIWEI_TRACE_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'rag-review-input-')),
    emptyCache = join(directory, 'empty-cache'),
    helper = join(directory, 'review-evidence.cjs'),
    originTitle = 'REVIEW_ORIGINAL_INPUT_SENTINEL',
    generatedTitle = 'REVIEW_GENERATED_NOTE_SENTINEL',
    firstQuestion = 'REVIEW_SELECTED_QUESTION_SENTINEL',
    secondQuestion = 'REVIEW_SECOND_QUESTION_SENTINEL',
    answerStart = 'REVIEW_LONG_ANSWER_START',
    tail = 'REVIEW_LONG_ANSWER_TAIL_SENTINEL',
    longAnswer = answerStart + '\n\n' + 'A complete stored answer point. '.repeat(190) + tail,
    requests: { phase: string; body: unknown; output: unknown }[] = [],
    observations: unknown[] = [],
    errors: string[] = []
  mkdirSync(emptyCache, { recursive: true })
  await build({
    stdin: {
      contents: "export {inspectReviewDependencies} from './e2e/fixtures/knowledgeHealthDependencyEvidence'",
      resolveDir: process.cwd(),
      loader: 'ts'
    },
    outfile: helper,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@shared': resolve('src/shared') },
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(resolve('package.json'))});` }
  })
  let phase = 'create',
    step = 0,
    originId = '',
    generatedId = '',
    release: (() => void) | undefined,
    heldFinished = false,
    passed = false
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (part) => {
      raw += part
    })
    request.on('end', () => {
      const body = JSON.parse(raw) as { stream?: boolean; tools?: { function: { name: string } }[] },
        structured = body.tools?.[0]?.function.name === 'submit',
        auxiliary = !body.tools?.length,
        record = { phase: auxiliary ? phase + ':auxiliary' : phase, body, output: null as unknown }
      requests.push(record)
      let call: { name: string; input: unknown } | null = null
      if (structured) {
        record.output = {
          verdict: phase === 'late-switch' ? 'OLD_CARD_FEEDBACK_MUST_NOT_APPEAR' : 'REVIEW_FEEDBACK_' + phase,
          missing: [],
          wrong: [],
          suggested: 3
        }
        call = { name: 'submit', input: record.output }
      } else if (!auxiliary && phase === 'create') {
        step++
        if (step === 1) call = { name: 'note_read', input: { noteId: originId } }
        else if (step === 2)
          call = {
            name: 'note_create',
            input: {
              title: generatedTitle,
              rows: [
                { cue: firstQuestion, body: longAnswer },
                { cue: secondQuestion, body: 'REVIEW_SECOND_ANSWER_SENTINEL' }
              ]
            }
          }
      }
      const output = auxiliary
        ? 'Independent review metadata'
        : phase.startsWith('revoked')
          ? 'REVIEW_INDEPENDENT_REPLY'
          : 'REVIEW_PAGE_REPLY_' + phase
      const send = () =>
        writeOpenAiCompletion(
          response,
          {
            id: 'controlled-review-input',
            object: 'chat.completion',
            created: 1,
            model: 'deepseek-flash',
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: call ? null : output,
                  ...(call
                    ? {
                        tool_calls: [
                          {
                            id: 'review-call-' + requests.length,
                            type: 'function' as const,
                            function: { name: call.name, arguments: JSON.stringify(call.input) }
                          }
                        ]
                      }
                    : {})
                },
                finish_reason: call ? 'tool_calls' : 'stop'
              }
            ],
            usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 }
          },
          body.stream ?? false
        )
      if (structured && (phase === 'late-switch' || phase === 'late-edit')) {
        heldFinished = false
        response.on('finish', () => {
          heldFinished = true
        })
        release = send
      } else send()
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
    previousCache = process.env.JIWEI_TEST_MODEL_CACHE_ROOT
  process.env.JIWEI_TEST_MODEL_CACHE_ROOT = emptyCache
  let app = await launchRagApp(directory),
    page = await app.firstWindow()
  const route = () =>
      app.evaluate(({ session }, endpoint) => {
        session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://api.deepseek.com/v1/*'] }, (details, callback) =>
          callback({ redirectURL: details.url.replace('https://api.deepseek.com/v1', endpoint) })
        )
      }, endpoint),
    inspect = () =>
      app.evaluate(
        (_electron, input) =>
          process
            .getBuiltinModule('module')
            .createRequire(input.helper)(input.helper)
            .inspectReviewDependencies(input.directory, input.noteIds) as ReturnType<typeof inspectReviewDependencies>,
        { helper, directory, noteIds: [originId, generatedId] }
      ),
    finish = async (turn: { conversation: { id: string }; assistantMessageId: string }) => {
      await expect
        .poll(
          async () =>
            (await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).find(
              (message) => message.id === turn.assistantMessageId
            )?.status,
          { timeout: 60000 }
        )
        .toBe('done')
      return turn
    },
    startReview = async () => {
      await navTo(page, /^复习/)
      const back = page.getByTestId('review-queue').getByRole('button', { name: '回到今日清单', exact: true })
      if (await back.isVisible()) await back.click()
      const group = page.getByTestId('plan-group').filter({ hasText: generatedTitle })
      await expect(group).toBeVisible()
      await group.getByRole('button').click()
      await expect(page.getByTestId('review-question')).toHaveText(firstQuestion)
    },
    check = async (answer: string) => {
      await page.getByTestId('review-card').getByRole('textbox').fill(answer)
      await page.getByRole('button', { name: 'AI 检查我的回答', exact: true }).click()
    },
    askSidebar = async (text: string, expected: string) => {
      await page.keyboard.press('ControlOrMeta+j')
      const panel = page.getByRole('complementary', { name: /积微助手/ })
      await panel.getByRole('textbox').fill(text)
      await panel.getByRole('textbox').press('Enter')
      await expect(panel.getByText(expected, { exact: true }).last()).toBeVisible()
      await panel.getByRole('button', { name: '关闭', exact: true }).click()
    }
  try {
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await route()
    await page.evaluate(() => window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false }))
    const providerId = await page.evaluate(
        async () =>
          (
            await window.jiwei.providers.save({
              kind: 'deepseek',
              name: 'Controlled review input',
              baseUrl: 'https://api.deepseek.com/v1',
              apiKey: 'controlled-review-key',
              models: ['deepseek-flash']
            })
          ).id
      ),
      origin = await page.evaluate((title) => window.jiwei.notes.create({ title }), originTitle),
      doc = new Y.Doc()
    originId = origin.id
    try {
      Y.applyUpdate(doc, Uint8Array.from(await page.evaluate(async (id) => [...(await window.jiwei.notes.loadDoc(id))], originId)))
      const vector = Y.encodeStateVector(doc),
        row = doc.getXmlFragment(DOC_FIELD).toArray()[0] as Y.XmlElement
      for (const [kind, text] of [
        ['cornellCue', 'ORIGINAL_REVIEW_QUESTION'],
        ['cornellBody', 'Actual authored source material for the new review note.']
      ]) {
        const column = row.toArray().find((node) => node instanceof Y.XmlElement && node.nodeName === kind) as Y.XmlElement,
          paragraph = column.toArray()[0] as Y.XmlElement,
          value = new Y.XmlText()
        value.insert(0, text)
        paragraph.insert(0, [value])
      }
      await page.evaluate(({ id, update }) => window.jiwei.notes.pushUpdate(id, Uint8Array.from(update)), {
        id: originId,
        update: [...Y.encodeStateAsUpdate(doc, vector)]
      })
    } finally {
      doc.destroy()
    }
    const base = {
        conversationId: null,
        providerId,
        model: 'deepseek-flash',
        effort: 'off' as const,
        web: 'off' as const,
        scope: { type: 'none' as const }
      },
      created = await page.evaluate((input) => window.jiwei.chat.send(input), {
        ...base,
        scope: { type: 'all' as const },
        text: 'Read the requested note and create a complete two-card practice note.',
        context: { targets: [], noteId: originId }
      })
    await navTo(page, /积微助手/)
    await page.locator(`[data-conversation-id="${created.conversation.id}"] button[data-sidebar-row]`).click()
    await page.getByRole('button', { name: '允许', exact: true }).last().click()
    await finish(created)
    generatedId = (await page.evaluate(() => window.jiwei.notes.list({}))).find((note) => note.title === generatedTitle)!.id
    await expect.poll(async () => (await page.evaluate((id) => window.jiwei.review.forNote(id), generatedId)).length).toBe(2)
    await page.evaluate(async (providerId) => {
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({ ai: { ...settings.ai, chat: { providerId, model: 'deepseek-flash' } } })
    }, providerId)
    await startReview()
    phase = 'page-hidden'
    await askSidebar('Explain the currently selected practice prompt.', 'REVIEW_PAGE_REPLY_page-hidden')
    const hiddenWire = JSON.stringify(requests.filter((request) => request.phase === phase).map((request) => request.body))
    expect(hiddenWire).toContain(firstQuestion)
    expect(hiddenWire).not.toContain(answerStart)
    phase = 'check-complete'
    await check('My complete attempted answer with its own final point.')
    await expect(page.getByTestId('answer-check')).toContainText('REVIEW_FEEDBACK_check-complete')
    expect(JSON.stringify(requests.filter((request) => request.phase === phase).map((request) => request.body))).toContain(tail)
    const checked = await inspect()
    expect(checked.logs).toHaveLength(0)
    observations.push({ checked })
    await page.getByTestId('answer-check').scrollIntoViewIfNeeded()
    await page.screenshot({ path: join(directory, 'check-complete.png') })
    phase = 'page-revealed'
    await askSidebar('Discuss this displayed answer.', 'REVIEW_PAGE_REPLY_page-revealed')
    const revealedWire = JSON.stringify(requests.filter((request) => request.phase === phase).map((request) => request.body))
    expect(revealedWire).toContain(answerStart)
    expect(revealedWire).toContain('已截断')
    await page.getByRole('group', { name: '评分', exact: true }).getByRole('button', { name: /轻松/ }).click()
    await expect(page.getByTestId('review-question')).toHaveText(secondQuestion)
    expect((await inspect()).logs).toHaveLength(1)
    await page.getByRole('button', { name: '撤销', exact: true }).click()
    await expect(page.getByTestId('review-question')).toHaveText(firstQuestion)
    expect((await inspect()).logs).toHaveLength(0)
    const checksBeforeSwitch = (await inspect()).reviewChecks
    phase = 'late-switch'
    await check('A pending answer from the first card.')
    await expect.poll(() => !!release).toBe(true)
    await page.getByTestId('review-queue').getByRole('button', { name: '跳过这张', exact: true }).click()
    await expect(page.getByTestId('review-question')).toHaveText(secondQuestion)
    phase = 'check-second'
    await check('My independent attempt for the second card.')
    await expect(page.getByTestId('answer-check')).toContainText('REVIEW_FEEDBACK_check-second')
    release!()
    release = undefined
    await expect.poll(() => heldFinished).toBe(true)
    await expect.poll(async () => (await inspect()).reviewChecks).toBe(checksBeforeSwitch + 2)
    await page.evaluate(async () => {
      await new Promise(requestAnimationFrame)
      await new Promise(requestAnimationFrame)
    })
    await expect(page.getByTestId('answer-check')).toContainText('REVIEW_FEEDBACK_check-second')
    await expect(page.getByTestId('answer-check')).not.toContainText('OLD_CARD_FEEDBACK_MUST_NOT_APPEAR')
    await startReview()
    phase = 'late-edit'
    await check('This attempt belongs to the pre-edit card.')
    await expect.poll(() => !!release).toBe(true)
    const edited = new Y.Doc()
    try {
      Y.applyUpdate(edited, Uint8Array.from(await page.evaluate(async (id) => [...(await window.jiwei.notes.loadDoc(id))], generatedId)))
      const vector = Y.encodeStateVector(edited),
        row = edited.getXmlFragment(DOC_FIELD).toArray()[0] as Y.XmlElement,
        body = row.toArray().find((node) => node instanceof Y.XmlElement && node.nodeName === 'cornellBody') as Y.XmlElement,
        paragraph = body.toArray()[0] as Y.XmlElement,
        value = paragraph.toArray().find((node) => node instanceof Y.XmlText) as Y.XmlText
      value.insert(value.length, ' ACTUAL_INFLIGHT_REVIEW_EDIT')
      await page.evaluate(({ id, update }) => window.jiwei.notes.pushUpdate(id, Uint8Array.from(update)), {
        id: generatedId,
        update: [...Y.encodeStateAsUpdate(edited, vector)]
      })
    } finally {
      edited.destroy()
    }
    release!()
    release = undefined
    await expect.poll(() => heldFinished).toBe(true)
    await expect(page.getByText('卡片或来源已发生变化，本次检查结果已丢弃。请重新打开卡片后再检查。', { exact: true }).last()).toBeVisible()
    await expect(page.getByTestId('answer-check')).toHaveCount(0)
    await startReview()
    phase = 'check-recovered'
    await check('A fresh answer after loading the edited card.')
    await expect(page.getByTestId('answer-check')).toContainText('REVIEW_FEEDBACK_check-recovered')
    const beforeRestart = await inspect(),
      pageReply = beforeRestart.messages.find((message) => message.content === 'REVIEW_PAGE_REPLY_page-revealed')!
    expect(pageReply.readable).toBe(true)
    expect(JSON.stringify(pageReply.graph)).toContain(originId)
    observations.push({ beforeRestart })
    await app.close()
    app = await launchRagApp(directory)
    page = await app.firstWindow()
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await route()
    await page.evaluate((id) => window.jiwei.notes.update(id, { aiExcluded: true }), originId)
    await startReview()
    phase = 'revoked-check'
    const requestCount = requests.length
    await check('An attempt after revoking the ancestor.')
    await expect(
      page.getByText('这张卡片的来源或权限不可用，无法发送给 AI。你仍可查看本地答案并自行评分。', { exact: true }).last()
    ).toBeVisible()
    expect(requests).toHaveLength(requestCount)
    await expect(page.getByTestId('review-answer')).toContainText(tail)
    await expect(page.getByTestId('answer-check')).toHaveCount(0)
    phase = 'revoked-page'
    await askSidebar('Use only currently admitted review inputs.', 'REVIEW_INDEPENDENT_REPLY')
    phase = 'revoked-history'
    const selected = (await page.evaluate((id) => window.jiwei.review.forNote(id), generatedId))[0]
    await finish(
      await page.evaluate((input: ChatSendRequest) => window.jiwei.chat.send(input), {
        ...base,
        conversationId: pageReply.conversation_id,
        text: 'An independent follow-up using only available inputs.',
        context: {
          targets: [],
          page: {
            title: 'Forged page',
            text: 'FORGED_REVOKED_REVIEW_BODY',
            owner: { type: 'review' as const, cardId: selected.id, revealed: true }
          }
        }
      })
    )
    const revokedWire = JSON.stringify(requests.filter((request) => request.phase.startsWith('revoked')).map((request) => request.body))
    for (const text of [
      originTitle,
      generatedTitle,
      firstQuestion,
      answerStart,
      tail,
      'REVIEW_PAGE_REPLY_page-hidden',
      'REVIEW_PAGE_REPLY_page-revealed',
      'FORGED_REVOKED_REVIEW_BODY'
    ])
      expect(revokedWire).not.toContain(text)
    expect(revokedWire).toContain('省略')
    const revoked = await inspect()
    expect(revoked.logs).toHaveLength(0)
    expect(revoked.noteStates.map((note) => note.stateHash)).toEqual(beforeRestart.noteStates.map((note) => note.stateHash))
    expect(revoked.messages.find((message) => message.id === pageReply.id)).toMatchObject({ readable: false, content: pageReply.content })
    observations.push({ revoked })
    await page.screenshot({ path: join(directory, 'revoked-local-answer.png') })
    await page.evaluate((id) => window.jiwei.notes.update(id, { aiExcluded: false }), originId)
    await startReview()
    phase = 'restored'
    await check('A new attempt after access was restored.')
    await expect(page.getByTestId('answer-check')).toContainText('REVIEW_FEEDBACK_restored')
    const final = await inspect()
    observations.push({ final })
    for (const observation of [checked, beforeRestart, revoked, final]) {
      expect(observation).toMatchObject({
        readonly: true,
        changesBefore: { n: 0 },
        changesAfter: { n: 0 },
        observerChangesBefore: { n: 0 },
        observerChangesAfter: { n: 0 }
      })
    }
    expect(errors).toEqual([])
    passed = true
  } finally {
    release?.()
    writeFileSync(join(directory, 'requests.json'), JSON.stringify(requests, null, 2))
    writeFileSync(join(directory, 'observations.json'), JSON.stringify(observations, null, 2))
    writeFileSync(
      join(directory, 'summary.json'),
      JSON.stringify(
        {
          passed,
          modelHttpRequests: requests.length,
          errors,
          originId,
          generatedId,
          controlledTransportOnly: true,
          semanticQualityOrHumanAcceptance: false
        },
        null,
        2
      )
    )
    if (!passed) await page.screenshot({ path: join(directory, 'failure.png') }).catch(() => {})
    await app.close().catch(() => {})
    await new Promise<void>((done) => {
      server.close(() => done())
      server.closeAllConnections()
    })
    if (previousCache === undefined) delete process.env.JIWEI_TEST_MODEL_CACHE_ROOT
    else process.env.JIWEI_TEST_MODEL_CACHE_ROOT = previousCache
  }
})
