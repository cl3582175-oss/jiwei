import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import * as Y from 'yjs'
import { DOC_FIELD } from '../src/shared/types'
import { launchRagApp } from './fixtures/ragApp'
import { navTo } from './fixtures/nav'
import { writeOpenAiCompletion } from './fixtures/openaiResponse'
import type { inspectLearningStatusDependencies } from './fixtures/knowledgeHealthDependencyEvidence'
import type { ChatSendRequest } from '../src/shared/schemas'

test('actual Today briefing, page, reply, tools, reflection and MCP preserve learning lineage through restart and revocation', async () => {
  test.setTimeout(180000)
  const directory = process.env.JIWEI_TRACE_OUTPUT
      ? resolve(process.env.JIWEI_TRACE_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'rag-learning-status-')),
    emptyCache = join(directory, 'empty-cache'),
    helper = join(directory, 'learning-status-evidence.cjs'),
    privateTitle = 'LEARNING_ORIGINAL_NOTE_SENTINEL',
    publicTitle = 'LEARNING_PUBLIC_NOTE_SENTINEL',
    goalTitle = 'LEARNING_DERIVED_GOAL_SENTINEL',
    briefText = 'LEARNING_GENERATED_BRIEFING_SENTINEL',
    requests: { phase: string; body: unknown; output: unknown }[] = [],
    observations: unknown[] = [],
    errors: string[] = []
  mkdirSync(emptyCache, { recursive: true })
  await build({
    stdin: {
      contents: "export {inspectLearningStatusDependencies} from './e2e/fixtures/knowledgeHealthDependencyEvidence'",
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
    privateNoteId = '',
    publicNoteId = '',
    release: (() => void) | undefined,
    passed = false,
    mcp: Client | undefined
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (part) => {
      raw += part
    })
    request.on('end', () => {
      const body = JSON.parse(raw) as {
          stream?: boolean
          messages: { role: string; content: unknown }[]
          tools?: { function: { name: string } }[]
        },
        structured = body.tools?.[0]?.function.name === 'submit',
        reflection =
          phase === 'coach' &&
          body.messages.some((m) => m.role === 'system' && typeof m.content === 'string' && m.content.includes('复盘追问')),
        auxiliary = !body.tools?.length && !reflection,
        record = { phase: structured ? phase + ':briefing' : auxiliary ? phase + ':auxiliary' : phase, body, output: null as unknown }
      requests.push(record)
      let call: { name: string; input: unknown } | null = null
      if (structured) {
        record.output = {
          text:
            phase === 'late'
              ? 'LEARNING_LATE_OUTPUT_MUST_NOT_PUBLISH'
              : phase.startsWith('revoked')
                ? 'LEARNING_REVOKED_INPUTS_FRESH_BRIEFING'
                : briefText
        }
        call = { name: 'submit', input: record.output }
      } else if (!auxiliary) {
        step++
        if (phase === 'create' && step === 1) call = { name: 'note_read', input: { noteId: privateNoteId } }
        else if (phase === 'create' && step === 2) call = { name: 'goal_create', input: { title: goalTitle } }
        else if (phase.includes('tool') && step === 1) call = { name: 'today_overview', input: {} }
      }
      const output = phase.startsWith('revoked')
        ? 'LEARNING_INDEPENDENT_REPLY'
        : phase.includes('reply')
          ? 'LEARNING_REPLY_DERIVED_SENTINEL'
          : phase.includes('page')
            ? 'LEARNING_PAGE_DERIVED_SENTINEL'
            : phase.includes('tool')
              ? 'LEARNING_TOOL_DERIVED_SENTINEL'
              : phase === 'coach'
                ? 'LEARNING_COACH_DERIVED_SENTINEL'
                : 'Learning goal saved from the actual note.'
      const send = () =>
        writeOpenAiCompletion(
          response,
          {
            id: 'controlled-learning-status',
            object: 'chat.completion',
            created: 1,
            model: 'deepseek-flash',
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: call ? null : auxiliary ? 'Independent metadata' : output,
                  ...(call
                    ? {
                        tool_calls: [
                          {
                            id: 'learning-call-' + requests.length,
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
      if (phase === 'late' && structured) release = send
      else send()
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
            .inspectLearningStatusDependencies(input.directory, input.noteIds) as ReturnType<typeof inspectLearningStatusDependencies>,
        { helper, directory, noteIds: [privateNoteId, publicNoteId] }
      ),
    finish = async (turn: { conversation: { id: string }; assistantMessageId: string }) => {
      await expect
        .poll(
          async () =>
            (await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).find(
              (m) => m.id === turn.assistantMessageId
            )?.status,
          { timeout: 60000 }
        )
        .toBe('done')
      return turn
    },
    send = async (input: ChatSendRequest) => {
      step = 0
      return finish(await page.evaluate((input) => window.jiwei.chat.send(input), input))
    },
    connectMcp = async (token: string, url: string) => {
      const client = new Client({ name: 'Learning status native fixture', version: '1' })
      await client.connect(
        new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } })
      )
      return client
    }
  try {
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await route()
    await page.evaluate(() => window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false }))
    const providerId = await page.evaluate(async () => {
      const p = await window.jiwei.providers.save({
        kind: 'deepseek',
        name: 'Controlled learning provenance',
        baseUrl: 'https://api.deepseek.com/v1',
        apiKey: 'controlled-learning-key',
        models: ['deepseek-flash']
      })
      return p.id
    })
    for (const title of [privateTitle, publicTitle]) {
      const note = await page.evaluate((title) => window.jiwei.notes.create({ title }), title),
        doc = new Y.Doc()
      if (title === privateTitle) privateNoteId = note.id
      else publicNoteId = note.id
      try {
        Y.applyUpdate(doc, Uint8Array.from(await page.evaluate(async (id) => [...(await window.jiwei.notes.loadDoc(id))], note.id)))
        const vector = Y.encodeStateVector(doc),
          row = doc.getXmlFragment(DOC_FIELD).toArray()[0] as Y.XmlElement
        for (const [kind, text] of [
          ['cornellCue', title + ' actual question'],
          ['cornellBody', 'Actual user-authored explanation of learning progress.']
        ]) {
          const column = row.toArray().find((n) => n instanceof Y.XmlElement && n.nodeName === kind) as Y.XmlElement,
            p = column.toArray()[0] as Y.XmlElement,
            value = new Y.XmlText()
          value.insert(0, text)
          p.insert(0, [value])
        }
        await page.evaluate(({ id, update }) => window.jiwei.notes.pushUpdate(id, Uint8Array.from(update)), {
          id: note.id,
          update: [...Y.encodeStateAsUpdate(doc, vector)]
        })
      } finally {
        doc.destroy()
      }
    }
    await expect.poll(async () => (await page.evaluate(() => window.jiwei.review.today())).length).toBe(2)
    const base = {
      conversationId: null,
      providerId,
      model: 'deepseek-flash',
      effort: 'off' as const,
      web: 'off' as const,
      scope: { type: 'all' as const }
    }
    step = 0
    const created = await page.evaluate((input) => window.jiwei.chat.send(input), {
      ...base,
      text: 'Read this note and create the requested learning goal.',
      context: { targets: [], noteId: privateNoteId }
    })
    await navTo(page, /积微助手/)
    await page.locator(`[data-conversation-id="${created.conversation.id}"] button[data-sidebar-row]`).click()
    await page.getByRole('button', { name: '允许', exact: true }).last().click()
    await finish(created)
    expect((await page.evaluate(() => window.jiwei.goals.list())).some((g) => g.title === goalTitle)).toBe(true)
    await page.evaluate(
      async ({ providerId, privateNoteId, publicNoteId, conversationId }) => {
        await window.jiwei.goals.save({ title: 'PUBLIC_MANUAL_GOAL' })
        await window.jiwei.activity.track([
          { kind: 'read', refType: 'note', refId: privateNoteId, durationMs: 7 * 60000 },
          { kind: 'write', refType: 'note', refId: publicNoteId, durationMs: 2 * 60000 },
          { kind: 'chat', refType: 'conversation', refId: conversationId, durationMs: 60000 }
        ])
        const settings = await window.jiwei.settings.get()
        await window.jiwei.settings.set({ ai: { ...settings.ai, chat: { providerId, model: 'deepseek-flash' } } })
      },
      { providerId, privateNoteId, publicNoteId, conversationId: created.conversation.id }
    )
    phase = 'before-briefing'
    await navTo(page, /今日/)
    await page.getByTestId('today-briefing').getByRole('button', { name: '重新生成', exact: true }).click()
    await expect(page.getByTestId('today-briefing-text')).toContainText(briefText)
    const before = await inspect()
    observations.push({ before })
    phase = 'reply-before'
    step = 0
    await page.getByTestId('today-briefing').getByRole('button', { name: '回复', exact: true }).click()
    await page.getByTestId('today-ask').getByRole('textbox').fill('Which first step follows from this briefing?')
    await page.getByTestId('today-ask').getByRole('textbox').press('Enter')
    await expect(page.getByText('LEARNING_REPLY_DERIVED_SENTINEL', { exact: true }).last()).toBeVisible()
    expect(JSON.stringify(requests.filter((r) => r.phase === 'reply-before'))).toContain(briefText)
    phase = 'page-before'
    step = 0
    await navTo(page, /今日/)
    await page.keyboard.press('ControlOrMeta+j')
    const panel = page.getByRole('complementary', { name: /积微助手/ })
    await panel.getByRole('button', { name: '今天我应该先做什么？', exact: true }).click()
    await expect(panel).toContainText('LEARNING_PAGE_DERIVED_SENTINEL')
    expect(JSON.stringify(requests.filter((r) => r.phase === 'page-before'))).toContain(goalTitle)
    await page.keyboard.press('Escape')
    phase = 'tool-before'
    await send({
      ...base,
      conversationId: created.conversation.id,
      text: 'Use the current Today overview.',
      context: { targets: [], page: { title: 'Today', text: '', owner: { type: 'today', view: 'overview' } } }
    })
    const reflection = await page.evaluate(() => window.jiwei.reflection.start({ kind: 'weekly' }))
    phase = 'coach'
    await send({ ...base, text: 'Discuss this learning period using the admitted material.', reflectionId: reflection.id })
    const reserve = createServer()
    await new Promise<void>((done) => reserve.listen(0, '127.0.0.1', done))
    const port = (reserve.address() as { port: number }).port
    await new Promise<void>((done) => reserve.close(() => done()))
    await page.evaluate((port) => window.jiwei.settings.set({ mcpServe: { enabled: true, port } }), port)
    await expect.poll(async () => (await page.evaluate(() => window.jiwei.mcp.serveStatus())).listening).toBe(true)
    const secret = await page.evaluate(() => window.jiwei.mcp.createClient({ name: 'Native learning fixture', access: 'read' })),
      url = (await page.evaluate(() => window.jiwei.mcp.serveStatus())).url
    mcp = await connectMcp(secret.token, url)
    expect(JSON.stringify(await mcp.callTool({ name: 'get_mastery', arguments: {} }))).toContain(goalTitle)
    const published = await inspect()
    observations.push({ published })
    await mcp.close()
    mcp = undefined
    await app.close()
    app = await launchRagApp(directory)
    page = await app.firstWindow()
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await route()
    const reopened = await inspect()
    observations.push({ reopened })
    phase = 'revoked-page'
    await page.evaluate((id) => window.jiwei.notes.update(id, { aiExcluded: true }), privateNoteId)
    await navTo(page, /今日/)
    const local = await page.evaluate(() => window.jiwei.today.summary())
    expect(local.goals.some((g) => g.title === goalTitle)).toBe(true)
    expect(local.review.due).toBe(2)
    await expect(page.getByTestId('today-briefing-text')).toContainText(briefText)
    step = 0
    await page.keyboard.press('ControlOrMeta+j')
    const afterPanel = page.getByRole('complementary', { name: /积微助手/ })
    await afterPanel.getByRole('button', { name: '今天我应该先做什么？', exact: true }).click()
    await expect(afterPanel).toContainText('LEARNING_INDEPENDENT_REPLY')
    const afterPageWire = JSON.stringify(requests.filter((r) => r.phase === 'revoked-page'))
    expect(afterPageWire).not.toContain(goalTitle)
    expect(afterPageWire).not.toContain(privateTitle)
    expect(afterPageWire).not.toContain(briefText)
    await page.keyboard.press('Escape')
    phase = 'revoked-reply'
    step = 0
    await page.getByTestId('today-briefing').getByRole('button', { name: '回复', exact: true }).click()
    await page.getByTestId('today-ask').getByRole('textbox').fill('What can I do using only currently available inputs?')
    await page.getByTestId('today-ask').getByRole('textbox').press('Enter')
    await expect(page.getByText('LEARNING_INDEPENDENT_REPLY', { exact: true }).last()).toBeVisible()
    phase = 'revoked-tool'
    await send({ ...base, conversationId: created.conversation.id, text: 'Use only the current admitted overview.' })
    phase = 'revoked-briefing'
    await page.evaluate(() => window.jiwei.today.briefing(true))
    const revokedWire = JSON.stringify(requests.filter((r) => r.phase.startsWith('revoked')).map((r) => r.body))
    expect(revokedWire).not.toContain(privateTitle)
    expect(revokedWire).not.toContain(goalTitle)
    expect(revokedWire).not.toContain(briefText)
    expect(revokedWire).toContain(publicTitle)
    mcp = await connectMcp(secret.token, url)
    const mastery = await mcp.callTool({ name: 'get_mastery', arguments: {} }),
      reviews = await mcp.callTool({ name: 'get_due_reviews', arguments: {} })
    expect(JSON.stringify(mastery)).not.toContain(goalTitle)
    expect(JSON.stringify(mastery)).toContain('PUBLIC_MANUAL_GOAL')
    expect(JSON.stringify(reviews)).toContain('unknown')
    await page.evaluate((id) => window.jiwei.mcp.updateClient(id, { enabled: false }), secret.client.id)
    const denied = await mcp.callTool({ name: 'get_mastery', arguments: {} }).then(
      (result) => result.isError === true,
      () => true
    )
    expect(denied).toBe(true)
    observations.push({ revoked: await inspect(), mastery, reviews, denied })
    expect(published).toMatchObject({ payloadMatches: true, graphMatches: true, receiptReadable: true })
    expect(reopened).toMatchObject({ payloadMatches: true, graphMatches: true, receiptReadable: true })
    expect(JSON.stringify(published.receipt.graph)).toContain(privateNoteId)
    const request =
        requests.filter((r) => r.phase.endsWith(':briefing') && JSON.stringify(r.body).includes('"' + privateTitle + '"')).at(-1) ??
        requests.find((r) => r.phase === 'before-briefing:briefing')!,
      wire = request.body as { messages: { role: string; content: string }[] },
      sha = (text: string) => createHash('sha256').update(text).digest('hex')
    expect(published.receipt.generation).toMatchObject({
      systemHash: sha(wire.messages.find((m) => m.role === 'system')!.content),
      promptHash: sha(wire.messages.find((m) => m.role === 'user')!.content),
      resultHash: sha(JSON.stringify({ text: briefText }))
    })
    const revoked = await inspect()
    const derivedMessages = published.messages.filter((m) =>
      [
        'LEARNING_REPLY_DERIVED_SENTINEL',
        'LEARNING_PAGE_DERIVED_SENTINEL',
        'LEARNING_TOOL_DERIVED_SENTINEL',
        'LEARNING_COACH_DERIVED_SENTINEL'
      ].includes(m.content)
    )
    expect(derivedMessages).toHaveLength(4)
    for (const message of derivedMessages) {
      expect(message).toMatchObject({ readable: true })
      expect(JSON.stringify(message.graph)).toContain(privateNoteId)
      expect(revoked.messages.find((m) => m.id === message.id)).toMatchObject({ readable: false, content: message.content })
    }
    expect(revoked.noteStates.map((n) => n.stateHash)).toEqual(before.noteStates.map((n) => n.stateHash))
    await page.evaluate((id) => window.jiwei.notes.update(id, { aiExcluded: false }), privateNoteId)
    await navTo(page, /今日/)
    const finalPanel = page.getByRole('complementary', { name: /积微助手/ })
    if (await finalPanel.isVisible()) await finalPanel.getByRole('button', { name: '关闭', exact: true }).click()
    phase = 'late'
    await page.getByTestId('today-briefing').getByRole('button', { name: '重新生成', exact: true }).click()
    await expect.poll(() => !!release).toBe(true)
    await page.evaluate((id) => window.jiwei.notes.update(id, { title: 'Changed while briefing was generating' }), privateNoteId)
    release!()
    release = undefined
    await expect(page.getByTestId('today-briefing')).toContainText('本次 AI 晨报不可用，已显示本地数据摘要。')
    const final = await inspect()
    observations.push({ final })
    expect(final.briefing).toMatchObject({ ai: false, omittedInputs: true, fallbackReason: 'unavailable' })
    expect(final.briefing?.text).not.toContain('LEARNING_LATE_OUTPUT_MUST_NOT_PUBLISH')
    expect(final.receipt).toBeNull()
    for (const value of [before, published, reopened, revoked, final]) {
      expect(value.readonly).toBe(true)
      expect(value.changesAfter).toEqual(value.changesBefore)
    }
    phase = 'final-display'
    await navTo(page, /今日/)
    await expect(page.getByTestId('today-briefing-coverage')).toBeVisible()
    await expect(page.getByTestId('today-briefing-text')).not.toContainText('LEARNING_LATE_OUTPUT_MUST_NOT_PUBLISH')
    await page.screenshot({ path: join(directory, 'learning-status-coverage.png'), animations: 'disabled' })
    expect(errors).toEqual([])
    passed = true
  } finally {
    release?.()
    await mcp?.close().catch(() => undefined)
    writeFileSync(join(directory, 'requests.json'), JSON.stringify(requests, null, 2))
    writeFileSync(join(directory, 'observations.json'), JSON.stringify(observations, null, 2))
    writeFileSync(
      join(directory, 'result.json'),
      JSON.stringify({ passed, errors, modelRequests: requests.length, privateNoteId, publicNoteId }, null, 2)
    )
    await app.close().catch(() => undefined)
    await new Promise<void>((done) => server.close(() => done()))
    if (previousCache === undefined) delete process.env.JIWEI_TEST_MODEL_CACHE_ROOT
    else process.env.JIWEI_TEST_MODEL_CACHE_ROOT = previousCache
  }
})
