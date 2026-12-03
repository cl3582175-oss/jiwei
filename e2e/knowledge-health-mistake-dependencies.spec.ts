import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { launchRagApp } from './fixtures/ragApp'
import { navTo } from './fixtures/nav'
import { writeOpenAiCompletion } from './fixtures/openaiResponse'
import type { inspectSemanticPhysical } from './fixtures/ragSemanticEvidence'
import type { ChatSend } from '../src/shared/schemas'
import type {
  inspectMistakeDependencies,
  inspectMistakeVariantDependencies,
  inspectDerivedDependencies,
  inspectConceptDependencies
} from './fixtures/knowledgeHealthDependencyEvidence'
import { skipWithoutLlamaRuntime } from './fixtures/externalResources'

test.skip(process.env.JIWEI_INGEST_MODEL_TEST !== '1', 'Requires the authorized existing local model')
test('actual derived inbox question passes through split, solve, diagnosis, notebook confirmation and restart before source revocation removes later model reuse', async () => {
  skipWithoutLlamaRuntime()
  test.setTimeout(180000)
  const directory = process.env.JIWEI_TRACE_OUTPUT
      ? resolve(process.env.JIWEI_TRACE_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'rag-mistake-dependencies-')),
    helper = join(directory, 'mistake-evidence.cjs'),
    file = join(directory, 'original.txt'),
    original = 'MISTAKE_ORIGINAL_SENTINEL. Calculate 2+2. The student answered 2+2=5.',
    markers = {
      capture: 'MISTAKE_CAPTURE_SENTINEL: 求2+2。我的答案2+2=5。',
      question: 'MISTAKE_QUESTION_SENTINEL: 求2+2=?',
      solution: 'MISTAKE_SOLUTION_SENTINEL: 2+2=4.',
      concept: 'MISTAKE_CONCEPT_SENTINEL',
      reply: 'MISTAKE_REPLY_SENTINEL'
    },
    requests: { mode: string; kind: string; body: unknown; output: unknown }[] = [],
    errors: string[] = [],
    sha = (value: string) => createHash('sha256').update(value).digest('hex')
  mkdirSync(directory, { recursive: true })
  writeFileSync(file, original, { flag: 'wx', mode: 0o444 })
  await build({
    stdin: {
      contents:
        "export {inspectMistakeDependencies,inspectMistakeVariantDependencies,inspectDerivedDependencies,inspectConceptDependencies} from './e2e/fixtures/knowledgeHealthDependencyEvidence'; export {prepareSemanticEmbeddingResources,inspectSemanticPhysical} from './e2e/fixtures/ragSemanticEvidence'",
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
  let mode: 'seed' | 'process' | 'assess' | 'read' | 'revoked' = 'seed',
    step = 0,
    sourceId = '',
    variantCounter = 0
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (part) => (raw += part))
    request.on('end', () => {
      const body = JSON.parse(raw) as { stream?: boolean; tools?: { function: { parameters: { properties: Record<string, unknown> } } }[] },
        n = ++step,
        props = body.tools?.[0]?.function.parameters.properties ?? {},
        kind =
          mode !== 'process'
            ? mode
            : 'questions' in props
              ? 'split'
              : 'cause' in props
                ? 'diagnose'
                : 'question' in props
                  ? 'variant'
                  : 'numericAnswer' in props
                    ? 'independent'
                    : 'solve'
      let call: { name: string; input: unknown } | undefined,
        output: unknown = null
      if (mode === 'seed')
        call =
          n === 1
            ? { name: 'source_read', input: { sourceId, select: { kind: 'all' }, charLimit: 64000 } }
            : n === 2
              ? { name: 'inbox_add', input: { text: markers.capture } }
              : undefined
      else if (mode === 'process') {
        output =
          kind === 'split'
            ? {
                questions: [
                  {
                    question: markers.question,
                    myAnswer: '2+2=5',
                    correctAnswer: '',
                    solution: '',
                    subject: 'math',
                    markedCorrect: false,
                    regions: []
                  }
                ]
              }
            : kind === 'solve'
              ? { answer: '4', solution: markers.solution }
              : kind === 'diagnose'
                ? { cause: 'calculation', reason: '2+2=5 is incorrect; 2+2=4.', evidence: '2+2=5', concepts: [markers.concept] }
                : null
        if (kind === 'variant') {
          const value = 6 + ++variantCounter
          output = {
            question: `MISTAKE_VARIANT_SENTINEL_${variantCounter}: ${value}+2=?`,
            answer: String(value + 2),
            solution: `${value}+2=${value + 2}`,
            numericAnswer: value + 2,
            unit: ''
          }
        } else if (kind === 'independent') {
          const data = body as unknown as { messages: { role: string; content: string | { type: string; text?: string }[] }[] },
            prompt = data.messages
              .filter((message) => message.role === 'user')
              .map((message) =>
                typeof message.content === 'string' ? message.content : message.content.map((part) => part.text ?? '').join('')
              )
              .join('\n'),
            input = JSON.parse(/<mistake-data>([\s\S]*?)<\/mistake-data>/.exec(prompt)![1]) as { question: string },
            value = Number(/(\d+)\+2/.exec(input.question)![1]) + 2
          output = { answer: String(value), numericAnswer: value, unit: '' }
        }
        call = { name: 'submit', input: output }
      } else if (mode === 'assess') {
        output = { verdict: 'MISTAKE_VARIANT_CHECK_SENTINEL: correct.', missing: [], wrong: [], suggested: 3 }
        call = { name: 'submit', input: output }
      } else if (n === 1) call = { name: 'mistakes_list', input: { includeMetadata: true, questionLimit: 12000 } }
      requests.push({ mode, kind, body, output })
      writeOpenAiCompletion(
        response,
        {
          id: 'mistake-' + requests.length,
          object: 'chat.completion',
          created: 1,
          model: 'deepseek-flash',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: call ? null : mode === 'read' ? markers.reply : 'A fresh independent response.',
                ...(call
                  ? {
                      tool_calls: [
                        {
                          id: 'mistake-call-' + requests.length,
                          type: 'function',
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
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`
  let app = await launchRagApp(directory, ''),
    page = await app.firstWindow(),
    passed = false,
    mistakeId = '',
    noteId = '',
    conceptId = ''
  const messageIds: string[] = [],
    owner = <T>(operation: string, args: unknown[]): Promise<T> =>
      app.evaluate(
        (_electron, input) => {
          const probe = process.getBuiltinModule('module').createRequire(input.helper)(input.helper)
          return probe[input.operation](...input.args)
        },
        { helper, operation, args }
      ),
    inspect = () => owner<ReturnType<typeof inspectMistakeDependencies>>('inspectMistakeDependencies', [directory, mistakeId]),
    variantEvidence = () =>
      owner<ReturnType<typeof inspectMistakeVariantDependencies>>('inspectMistakeVariantDependencies', [directory, mistakeId]),
    notes = () => owner<ReturnType<typeof inspectDerivedDependencies>>('inspectDerivedDependencies', [directory, [noteId], messageIds]),
    concepts = () => owner<ReturnType<typeof inspectConceptDependencies>>('inspectConceptDependencies', [directory, conceptId]),
    route = () =>
      app.evaluate(
        ({ session }, url) =>
          session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://api.deepseek.com/v1/*'] }, (details, callback) =>
            callback({ redirectURL: details.url.replace('https://api.deepseek.com/v1', url) })
          ),
        url
      ),
    setModel = (providerId: string | null) =>
      page.evaluate(async (providerId) => {
        const settings = await window.jiwei.settings.get()
        await window.jiwei.settings.set({ ai: { ...settings.ai, chat: { providerId, model: providerId ? 'deepseek-flash' : null } } })
      }, providerId),
    begin = async (input: ChatSend) => {
      step = 0
      const turn = await page.evaluate((input) => window.jiwei.chat.send(input), input)
      await navTo(page, /积微助手/)
      await page.locator(`[data-conversation-id="${turn.conversation.id}"] button[data-sidebar-row]`).click()
      return turn
    },
    finish = async (turn: { conversation: { id: string }; assistantMessageId: string }) => {
      await expect
        .poll(
          async () =>
            (await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).find(
              (message) => message.id === turn.assistantMessageId
            )?.status
        )
        .toBe('done')
      messageIds.push(turn.assistantMessageId)
      return turn
    }
  try {
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await owner('prepareSemanticEmbeddingResources', [])
    const providerId = await page.evaluate(async () => {
        await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
        const settings = await window.jiwei.settings.get()
        await window.jiwei.settings.set({
          capture: { ...settings.capture, daily: false },
          ai: { ...settings.ai, localCompute: 'cpu', embedding: { mode: 'local', providerId: null, model: null } }
        })
        await window.jiwei.embedding.installLocal()
        return (
          await window.jiwei.providers.save({
            kind: 'deepseek',
            name: 'Controlled mistake ancestry',
            baseUrl: 'https://api.deepseek.com/v1',
            apiKey: 'controlled-mistake-key',
            models: ['deepseek-flash']
          })
        ).id
      }),
      source = (await page.evaluate((file) => window.jiwei.sources.importPaths([file]), file)).imported[0],
      base = { conversationId: null, providerId, model: 'deepseek-flash', effort: 'off' as const, web: 'off' as const }
    sourceId = source.id
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.sources.indexStatus(id), sourceId)).serving, { timeout: 120000 })
      .toBe('ready')
    await route()
    const seed = await begin({
      ...base,
      text: 'Read the authorized source and place the derived question into the inbox.',
      scope: { type: 'items', notes: [], sources: [sourceId] },
      context: { sourceId, targets: [] }
    })
    const approval = page.getByTestId('approval-card')
    await expect(approval).toContainText(markers.capture)
    await approval.getByRole('button', { name: '允许', exact: true }).click()
    await finish(seed)
    expect(requests).toHaveLength(3)
    expect(JSON.stringify(requests[1].body)).toContain(original)
    const item = (await page.evaluate(() => window.jiwei.inbox.list())).find((item) => item.text === markers.capture)!
    mode = 'process'
    step = 0
    await page.keyboard.press('ControlOrMeta+0')
    await setModel(providerId)
    await page
      .getByTestId('inbox-' + item.id)
      .getByRole('combobox')
      .selectOption('mistake')
    await expect.poll(async () => (await page.evaluate((id) => window.jiwei.inbox.get(id), item.id))?.filedTo?.mistakeIds?.length).toBe(1)
    mistakeId = (await page.evaluate((id) => window.jiwei.inbox.get(id), item.id))!.filedTo!.mistakeIds![0]
    await expect
      .poll(
        async () => {
          const row = await page.evaluate((id) => window.jiwei.mistakes.get(id), mistakeId)
          return !!row && !row.flags.includes('processing') && !row.flags.includes('failed')
        },
        { timeout: 30000 }
      )
      .toBe(true)
    await expect(page.getByTestId('mistakes-view')).toBeVisible()
    await page.locator(`[data-mistake-id="${mistakeId}"]`).click()
    await page.getByTestId('mistake-details').getByRole('button', { name: '确认无误', exact: true }).click()
    await page.evaluate((id) => window.jiwei.mistakes.replenish(id, true), mistakeId)
    await expect
      .poll(
        async () =>
          (await page.evaluate((id) => window.jiwei.mistakes.variants(id), mistakeId)).filter(
            (variant) => !variant.flagged && variant.usedAt === null
          ).length,
        { timeout: 30000 }
      )
      .toBe(2)
    await expect
      .poll(
        async () => (await page.evaluate(() => window.jiwei.jobs.list())).find((job) => job.key === 'mistake-variants:' + mistakeId)?.status
      )
      .toBe('done')
    const generated = await inspect(),
      allProcessing = requests.filter((request) => request.mode === 'process'),
      processing = allProcessing.filter((request) => ['split', 'solve', 'diagnose'].includes(request.kind))
    expect(allProcessing.map((request) => request.kind)).toEqual([
      'split',
      'solve',
      'diagnose',
      'variant',
      'independent',
      'variant',
      'independent'
    ])
    expect(processing.map((request) => request.kind)).toEqual(['split', 'solve', 'diagnose'])
    expect(generated.ownerMatches && generated.payloadMatches && generated.graphMatches && generated.stepsMatch && generated.readable).toBe(
      true
    )
    expect(generated.steps.map((step) => step.kind)).toEqual(['split', 'solve', 'diagnose'])
    for (const [index, step] of generated.steps.entries()) {
      const body = processing[index].body as { messages: { role: string; content: string | { type: string; text?: string }[] }[] },
        text = (role: string) =>
          body.messages
            .filter((message) => message.role === role)
            .map((message) =>
              typeof message.content === 'string' ? message.content : message.content.map((part) => part.text ?? '').join('')
            )
            .join('\n')
      expect(step.inputHash).toBe(sha(JSON.stringify({ system: text('system'), prompt: text('user') })))
      expect(step.outputHash).toBe(sha(JSON.stringify(processing[index].output)))
    }
    for (const request of allProcessing.filter((entry) => entry.kind === 'independent')) {
      const body = request.body as { messages: { role: string; content: string | { type: string; text?: string }[] }[] },
        prompt = body.messages
          .filter((message) => message.role === 'user')
          .map((message) =>
            typeof message.content === 'string' ? message.content : message.content.map((part) => part.text ?? '').join('')
          )
          .join('\n'),
        input = JSON.parse(/<mistake-data>([\s\S]*?)<\/mistake-data>/.exec(prompt)![1])
      expect(Object.keys(input)).toEqual(['question'])
    }
    const generatedVariants = await variantEvidence(),
      variantRequests = allProcessing.filter((entry) => ['variant', 'independent'].includes(entry.kind))
    expect(generatedVariants.variants).toHaveLength(2)
    for (const [index, variant] of generatedVariants.variants.entries()) {
      expect(variant.ownerMatches && variant.payloadMatches && variant.graphMatches && variant.stepsMatch && variant.readable).toBe(true)
      expect(variant.steps.map((step) => step.kind)).toEqual(['variant', 'independent'])
      expect(variant.steps[1].parents).toContain(variant.steps[0].id)
      for (const [stepIndex, step] of variant.steps.entries()) {
        const request = variantRequests[index * 2 + stepIndex],
          body = request.body as { messages: { role: string; content: string | { type: string; text?: string }[] }[] },
          text = (role: string) =>
            body.messages
              .filter((message) => message.role === role)
              .map((message) =>
                typeof message.content === 'string' ? message.content : message.content.map((part) => part.text ?? '').join('')
              )
              .join('\n')
        expect(step.inputHash).toBe(sha(JSON.stringify({ system: text('system'), prompt: text('user') })))
        expect(step.outputHash).toBe(sha(JSON.stringify(request.output)))
      }
    }
    await page.getByTestId('mistake-details').getByRole('button', { name: '加入错题笔记', exact: true }).click()
    await expect.poll(async () => (await page.evaluate((id) => window.jiwei.mistakes.get(id), mistakeId))?.landed).toBe(true)
    noteId = (await page.evaluate((id) => window.jiwei.mistakes.get(id), mistakeId))!.noteId!
    conceptId = (await page.evaluate(() => window.jiwei.memory.concepts())).find((concept) => concept.name === markers.concept)!.id
    const confirmed = await inspect(),
      confirmedNotes = await notes(),
      confirmedConcepts = await concepts()
    writeFileSync(
      join(directory, 'mistake-confirmed.json'),
      JSON.stringify({ generated, confirmed, confirmedNotes, confirmedConcepts }, null, 2)
    )
    expect(confirmedNotes.notes[0].usable).toBe(true)
    expect(JSON.stringify(confirmedNotes.notes[0].document)).toContain(markers.question)
    for (const graph of [confirmed.graph, ...confirmedNotes.notes[0].graphs, ...confirmedConcepts.events.map((event) => event.graph)])
      expect(
        graph.dependencies.some((dependency) => 'rootRef' in dependency.parent && dependency.parent.rootRef.entityId === sourceId)
      ).toBe(true)
    await expect.poll(async () => (await page.evaluate((id) => window.jiwei.review.forNote(id), noteId)).length).toBe(1)
    const vaultId = generated.graph.dependencies.find(
      (dependency) => dependency.parent.type === 'snapshot' && dependency.parent.rootRef.entityId === sourceId
    )!.authorizationContext!.rootRef.vaultId
    await expect
      .poll(
        async () => {
          const job = (await page.evaluate(() => window.jiwei.jobs.list())).find((job) => job.key === 'ingest:note:' + noteId)
          if (job?.status === 'failed') throw new Error('Native notebook index failed: ' + job.error)
          return (
            (
              await owner<ReturnType<typeof inspectSemanticPhysical>>('inspectSemanticPhysical', [
                join(directory, 'data/jiwei.db'),
                { vaultId, entityType: 'note', entityId: noteId }
              ])
            )?.readyProjectionIds.length ?? 0
          )
        },
        { timeout: 120000 }
      )
      .toBeGreaterThan(0)
    writeFileSync(
      join(directory, 'mistake-index-ready.json'),
      JSON.stringify(
        await owner<ReturnType<typeof inspectSemanticPhysical>>('inspectSemanticPhysical', [
          join(directory, 'data/jiwei.db'),
          { vaultId, entityType: 'note', entityId: noteId }
        ]),
        null,
        2
      )
    )
    mode = 'assess'
    step = 0
    await page.getByTestId('mistake-details').getByRole('button', { name: '现在练一题', exact: true }).click()
    const practice = page.getByTestId('mistake-practice')
    await expect(practice).toContainText(generatedVariants.variants[0].row.question)
    await practice.getByRole('textbox', { name: '你的作答', exact: true }).fill(generatedVariants.variants[0].row.answer)
    await practice.getByRole('button', { name: '对照检查', exact: true }).click()
    await expect(page.getByTestId('mistake-practice-check')).toContainText('MISTAKE_VARIANT_CHECK_SENTINEL')
    await page.screenshot({ path: join(directory, 'variant-practice-check.png') })
    await page.keyboard.press('Escape')
    expect(requests.filter((request) => request.mode === 'assess')).toHaveLength(1)
    expect(JSON.stringify(requests.find((request) => request.mode === 'assess')!.body)).toContain(
      generatedVariants.variants[0].row.question
    )
    mode = 'read'
    const reading = await finish(await begin({ ...base, text: 'List my admitted wrong questions.', scope: { type: 'all' } }))
    const readRequests = requests.filter((request) => request.mode === 'read')
    expect(readRequests).toHaveLength(2)
    expect(JSON.stringify(readRequests[1].body)).toContain(markers.question)
    const sent = await notes()
    writeFileSync(
      join(directory, 'mistake-before-restart.json'),
      JSON.stringify({ generated, confirmed, confirmedNotes, confirmedConcepts, sent }, null, 2)
    )
    await setModel(null)
    await app.close()
    app = await launchRagApp(directory, '')
    page = await app.firstWindow()
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await route()
    expect((await inspect()).row).toEqual(confirmed.row)
    expect(await variantEvidence()).toEqual(generatedVariants)
    expect((await notes()).notes[0].stateHash).toBe(sent.notes[0].stateHash)
    expect(await concepts()).toEqual(confirmedConcepts)
    await page.evaluate((id) => window.jiwei.sources.update(id, { aiExcluded: true }), sourceId)
    mode = 'revoked'
    await finish(
      await begin({
        ...base,
        conversationId: reading.conversation.id,
        text: 'List my currently admitted questions again.',
        scope: { type: 'all' }
      })
    )
    const later = requests.filter((request) => request.mode === 'revoked')
    expect(later).toHaveLength(2)
    for (const marker of [original, ...Object.values(markers)]) expect(JSON.stringify(later)).not.toContain(marker)
    expect(JSON.stringify(later[1].body)).toContain('omittedInputs')
    const beforeDeniedCheck = requests.length,
      denied = await page.evaluate(
        async ({ mistakeId, variantId }) => {
          try {
            await window.jiwei.mistakes.check(mistakeId, variantId, '9')
            return null
          } catch (error) {
            return String(error)
          }
        },
        { mistakeId, variantId: generatedVariants.variants[0].row.id }
      )
    expect(denied).toMatch(/仅本地|local only|来源|provenance/)
    expect(requests).toHaveLength(beforeDeniedCheck)
    const after = await inspect(),
      afterNotes = await notes(),
      afterVariants = await variantEvidence()
    expect(afterVariants.variants.map((variant) => variant.row)).toEqual(generatedVariants.variants.map((variant) => variant.row))
    expect(afterVariants.variants.every((variant) => !variant.readable)).toBe(true)
    expect(after.row).toEqual(confirmed.row)
    expect(after.readable).toBe(false)
    expect(afterNotes.notes[0].stateHash).toBe(sent.notes[0].stateHash)
    expect(afterNotes.notes[0].usable).toBe(false)
    expect(await concepts()).toEqual(confirmedConcepts)
    expect(afterNotes.messages.find((message) => message.id === reading.assistantMessageId)?.content).toBe(markers.reply)
    await navTo(page, /复习/)
    await page.getByRole('tab', { name: '错题本', exact: true }).click()
    await expect(page.locator(`[data-mistake-id="${mistakeId}"]`)).toContainText(markers.question)
    await page.screenshot({ path: join(directory, 'revoked-local-mistake.png') })
    for (const observation of [
      generated,
      confirmed,
      confirmedNotes,
      confirmedConcepts,
      sent,
      after,
      afterNotes,
      generatedVariants,
      afterVariants
    ]) {
      expect(observation.readonly).toBe(true)
      expect(observation.changesBefore).toEqual(observation.changesAfter)
    }
    expect(sha(readFileSync(file, 'utf8'))).toBe(sha(original))
    expect(requests).toHaveLength(15)
    expect(errors).toEqual([])
    writeFileSync(
      join(directory, 'mistake-observations.json'),
      JSON.stringify(
        { generated, confirmed, confirmedNotes, confirmedConcepts, sent, after, afterNotes, generatedVariants, afterVariants },
        null,
        2
      )
    )
    passed = true
  } finally {
    await app.close()
    await new Promise<void>((done) => server.close(() => done()))
    writeFileSync(join(directory, 'mistake-requests.json'), JSON.stringify(requests, null, 2))
    writeFileSync(
      join(directory, 'mistake-execution.json'),
      JSON.stringify({ passed, requests: requests.length, rendererErrors: errors, mistakeId, noteId, conceptId }, null, 2)
    )
  }
})
