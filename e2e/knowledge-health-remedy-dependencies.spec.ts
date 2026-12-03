import { expect, test } from '@playwright/test'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'
import { launchRagApp } from './fixtures/ragApp'
import { navTo } from './fixtures/nav'
import { writeOpenAiCompletion } from './fixtures/openaiResponse'
import type { ChatSend } from '../src/shared/schemas'
import { PickScore } from '../src/shared/discover'
import type {
  inspectDiscoveryRemedyDependencies,
  inspectDiscoveryPathDependencies,
  inspectDerivedDependencies,
  inspectFiledSourceDependencies
} from './fixtures/knowledgeHealthDependencyEvidence'
import { skipWithoutLlamaRuntime } from './fixtures/externalResources'

test.skip(
  process.env.JIWEI_INGEST_MODEL_TEST !== '1' || !process.env.JIWEI_DOCUMENT_COMPONENT_SOURCE,
  'Requires existing document components and isolated local embeddings'
)
test('actual remedy, learning path and daily picks preserve every input ancestor through saving, restart and revocation', async () => {
  skipWithoutLlamaRuntime()
  test.setTimeout(360000)
  const directory = process.env.JIWEI_TRACE_OUTPUT
      ? resolve(process.env.JIWEI_TRACE_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'rag-remedy-dependencies-')),
    helper = join(directory, 'remedy-evidence.cjs'),
    originals = [
      ['mistake-original.txt', 'REMEDY_MISTAKE_ORIGINAL. REMEDY-017: Calculate 2+2. The student wrote 2+2=5.'],
      [
        'resource-original.txt',
        'REMEDY_RESOURCE_ORIGINAL. REMEDY-017 explains addition, retrieval practice and common calculation errors.'
      ],
      ['unselected-original.txt', 'REMEDY_UNSELECTED_ORIGINAL. REMEDY-017 offers a second lesson on addition and checking calculations.']
    ],
    noteTitle = '补救资源笔记',
    noteBody = 'REMEDY_NOTE_RESOURCE_SENTINEL. REMEDY-017 explains addition, retrieval practice and common calculation errors.',
    capture = 'REMEDY_CAPTURE_SENTINEL. REMEDY-017: 求2+2，我的答案2+2=5。',
    question = 'REMEDY-017：2+2等于几？',
    reason = 'REMEDY_REASON_SENTINEL：用提取练习检查加法计算。',
    gap = 'REMEDY_GAP_SENTINEL：加法计算核对',
    goalTitle = 'REMEDY-017 加法学习方向',
    dailyUnselectedUrl = 'https://unselected-daily.example.org/two',
    dailyOriginal =
      'DAILY_WEB_ORIGINAL_SENTINEL. A field study of mangrove root aeration, basalt shorelines and tidal plankton. Independent observations distinguish water pressure, oxygen transport and shorebird migration.',
    requests: { mode: string; body: unknown; output: unknown }[] = [],
    searches: unknown[] = [],
    webRequests: string[] = [],
    errors: string[] = [],
    messageIds: string[] = [],
    observations: unknown[] = [],
    sha = (text: string) => createHash('sha256').update(text).digest('hex')
  mkdirSync(directory, { recursive: true })
  for (const [name, text] of originals) writeFileSync(join(directory, name), text, { flag: 'wx', mode: 0o444 })
  await build({
    stdin: {
      contents:
        "export {inspectDiscoveryRemedyDependencies,inspectDiscoveryPathDependencies,inspectDerivedDependencies,inspectFiledSourceDependencies} from './e2e/fixtures/knowledgeHealthDependencyEvidence';export {prepareSemanticEmbeddingResources,inspectSemanticPhysical,installDocumentEvidenceComponents} from './e2e/fixtures/ragSemanticEvidence'",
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
  let mode = 'note',
    dailyUrl = '',
    dailyRedirectUrl = '',
    step = 0,
    noteId = '',
    mistakeId = '',
    itemId = '',
    copiedId = '',
    goalId = '',
    pathNoteId = '',
    pathProposalId = '',
    dailyItemId = '',
    dailySourceId = '',
    variantNumber = 0,
    passed = false
  const sourceIds: string[] = []
  const server = createServer((request, response) => {
    if (request.url === '/daily-start') {
      webRequests.push(request.url)
      response.writeHead(302, { location: dailyRedirectUrl }).end()
      return
    }
    if (request.url === '/daily-final') {
      webRequests.push(request.url)
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      response.end(
        `<html><head><title>Daily field study</title></head><body><article><h1>Mangrove field observations</h1><p>${dailyOriginal}</p></article></body></html>`
      )
      return
    }
    let raw = ''
    request.on('data', (part) => (raw += part))
    request.on('end', () => {
      if (request.url === '/bocha') {
        searches.push(JSON.parse(raw))
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(
          JSON.stringify({
            data: {
              webPages: {
                value: [
                  { url: dailyUrl, name: 'DAILY_SELECTED_CANDIDATE_SENTINEL', summary: dailyOriginal },
                  {
                    url: dailyUnselectedUrl,
                    name: 'DAILY_UNSELECTED_CANDIDATE_SENTINEL',
                    summary:
                      'DAILY_UNSELECTED_INPUT_SENTINEL. A geophysical survey of ocean-floor basalt, magnetic reversal stripes, volcanic glass and benthic ecosystems.'
                  }
                ]
              }
            }
          })
        )
        return
      }
      const body = JSON.parse(raw) as {
          stream?: boolean
          messages: { role: string; content: string }[]
          tools?: { function: { name: string; parameters: { properties: Record<string, unknown> } } }[]
        },
        properties = body.tools?.[0]?.function.parameters.properties ?? {},
        structured = body.tools?.[0]?.function.name === 'submit',
        n = structured || !body.tools?.length ? step : ++step,
        prompt = body.messages
          .filter((message) => message.role === 'user')
          .map((message) => message.content)
          .join('\n')
      const record: (typeof requests)[number] = {
        mode: !body.tools?.length
          ? 'auxiliary'
          : 'numericAnswer' in properties
            ? 'variant'
            : mode === 'daily'
              ? 'queries' in properties
                ? 'daily-queries'
                : 'daily-score'
              : mode,
        body,
        output: null
      }
      requests.push(record)
      let call: { name: string; input: unknown } | null = null,
        output: unknown = null
      if ('numericAnswer' in properties) {
        if ('question' in properties) {
          const a = 3 + variantNumber++
          output = {
            question: `REMEDY-017: 计算${a}+2。`,
            answer: String(a + 2),
            solution: `${a}+2=${a + 2}。`,
            numericAnswer: a + 2,
            unit: ''
          }
        } else {
          const input = JSON.parse(/<mistake-data>\s*([\s\S]*?)\s*<\/mistake-data>/.exec(prompt)![1]) as { question: string },
            a = Number(/计算(\d+)\+2/.exec(input.question)![1])
          output = { answer: String(a + 2), numericAnswer: a + 2, unit: '' }
        }
        call = { name: 'submit', input: output }
      } else if (!body.tools?.length) {
        /* Independent conversation metadata. */
      } else if (mode === 'note' || mode === 'direction')
        call =
          n === 1
            ? { name: 'source_read', input: { sourceId: sourceIds[mode === 'note' ? 1 : 0], select: { kind: 'all' }, charLimit: 64000 } }
            : n === 2
              ? mode === 'note'
                ? {
                    name: 'note_create',
                    input: { title: noteTitle, rows: [{ cue: 'How can addition errors be checked?', body: noteBody }] }
                  }
                : { name: 'goal_create', input: { title: goalTitle, description: 'REMEDY-017 retrieval practice for addition.' } }
              : null
      else if (mode === 'capture')
        call =
          n === 1
            ? { name: 'source_read', input: { sourceId: sourceIds[0], select: { kind: 'all' }, charLimit: 64000 } }
            : n === 2
              ? { name: 'inbox_add', input: { text: capture } }
              : null
      else if (mode === 'process') {
        output =
          'questions' in properties
            ? {
                questions: [
                  { question, myAnswer: '2+2=5', correctAnswer: '', solution: '', subject: 'math', markedCorrect: false, regions: [] }
                ]
              }
            : 'cause' in properties
              ? { cause: 'calculation', reason: '2+2=5计算错误，正确结果是2+2=4。', evidence: '2+2=5', concepts: ['REMEDY-017'] }
              : { answer: '4', solution: '2+2=4。' }
        call = { name: 'submit', input: output }
      } else if (mode === 'remedy' || mode === 'path') {
        const match = /<external-data[^>]*>\s*([\s\S]*?)\s*<\/external-data>/.exec(prompt)
        if (!match) {
          record.mode = 'unexpected'
          writeFileSync(join(directory, 'unexpected-request-' + requests.length + '.json'), JSON.stringify(body, null, 2))
          response.writeHead(400).end('Unexpected controlled fixture request')
          return
        }
        const data = JSON.parse(match[1]) as {
            resources: { id: string; type: string; title: string }[]
          },
          resource = data.resources.find((resource) => resource.type === 'note' && resource.title === noteTitle)
        if (!resource) {
          response.writeHead(400).end('Actual note resource missing')
          return
        }
        output =
          mode === 'remedy'
            ? { resources: [{ id: resource.id, reason, gap, minutes: 15 }] }
            : {
                steps: Array.from({ length: 4 }, (_, i) => ({
                  title: 'PATH_STEP_SENTINEL ' + i,
                  question: '如何检查加法计算？',
                  objective: '用提取练习检查加法计算。',
                  resourceIds: [resource.id]
                }))
              }
        call = { name: 'submit', input: output }
      } else if (mode === 'daily') {
        const data = JSON.parse(/<external-data[^>]*>\s*([\s\S]*?)\s*<\/external-data>/.exec(prompt)![1]) as {
          candidates?: { id: string; url: string }[]
        }
        output =
          'queries' in properties
            ? { queries: ['mangrove field observations', 'tidal basalt field study', 'ocean floor ecosystems'] }
            : {
                items: [
                  {
                    id: data.candidates!.find((item) => item.url === dailyUrl)!.id,
                    relevance: 5,
                    novelty: 5,
                    credibility: 4,
                    depth: 4,
                    minutes: 10,
                    reason: `${goalTitle}：提供独立材料练习证据核对。`,
                    gap: '核对观察与证据',
                    related: [],
                    goalIds: [goalId],
                    diverse: false,
                    news: false
                  }
                ]
              }
        call = { name: 'submit', input: output }
      } else if (mode === 'daily-read' && n === 1)
        call = { name: 'source_read', input: { sourceId: dailySourceId, select: { kind: 'all' }, charLimit: 64000 } }
      else if (mode === 'copy-read' && n === 1)
        call = { name: 'source_read', input: { sourceId: copiedId, select: { kind: 'all' }, charLimit: 64000 } }
      else if (mode === 'path-read' && n === 1) call = { name: 'note_read', input: { noteId: pathNoteId, charLimit: 12000 } }
      record.output = output
      writeOpenAiCompletion(
        response,
        {
          id: 'remedy-native-' + requests.length,
          object: 'chat.completion',
          created: 1,
          model: 'deepseek-flash',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: call
                  ? null
                  : mode === 'daily-read'
                    ? 'DAILY_READ_REPLY_SENTINEL'
                    : mode === 'copy-read'
                      ? 'REMEDY_COPY_REPLY_SENTINEL'
                      : mode === 'path-read'
                        ? 'PATH_READ_REPLY_SENTINEL'
                        : 'Independent controlled reply.',
                ...(call
                  ? {
                      tool_calls: [
                        {
                          id: 'remedy-native-call-' + requests.length,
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
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    url = origin + '/v1',
    previousNetwork = process.env.JIWEI_TEST_NETWORK,
    previousSearchBase = process.env.JIWEI_SEARCH_BASE
  dailyUrl = origin + '/daily-start'
  dailyRedirectUrl = origin.replace('127.0.0.1', 'localhost') + '/daily-final'
  process.env.JIWEI_TEST_NETWORK = '1'
  process.env.JIWEI_SEARCH_BASE = origin
  let app = await launchRagApp(directory, ''),
    page = await app.firstWindow()
  const owner = <T>(operation: string, args: unknown[]): Promise<T> =>
      app.evaluate(
        (_electron, input) => {
          const probe = process.getBuiltinModule('module').createRequire(input.helper)(input.helper)
          return probe[input.operation](...input.args)
        },
        { helper, operation, args }
      ),
    inspect = () =>
      owner<ReturnType<typeof inspectDiscoveryRemedyDependencies>>('inspectDiscoveryRemedyDependencies', [
        directory,
        itemId,
        copiedId,
        noteId,
        mistakeId
      ]),
    notes = () => owner<ReturnType<typeof inspectDerivedDependencies>>('inspectDerivedDependencies', [directory, [noteId], messageIds]),
    copies = () => owner<ReturnType<typeof inspectFiledSourceDependencies>>('inspectFiledSourceDependencies', [directory, [copiedId]]),
    pathState = () =>
      owner<ReturnType<typeof inspectDiscoveryPathDependencies>>('inspectDiscoveryPathDependencies', [
        directory,
        goalId,
        pathNoteId,
        pathProposalId
      ]),
    dailyState = () =>
      owner<ReturnType<typeof inspectDiscoveryRemedyDependencies>>('inspectDiscoveryRemedyDependencies', [
        directory,
        dailyItemId,
        dailySourceId,
        noteId,
        mistakeId
      ]),
    dailyCopies = () =>
      owner<ReturnType<typeof inspectFiledSourceDependencies>>('inspectFiledSourceDependencies', [directory, [dailySourceId]]),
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
      // IPC setup intentionally bypasses the renderer's sendChat cache update.
      // Open its persisted user message through the real conversation search.
      await page.getByRole('button', { name: '搜索对话', exact: true }).click()
      const search = page.getByRole('dialog', { name: '搜索对话', exact: true })
      await search.getByRole('combobox').fill(input.text)
      await search.getByRole('option').filter({ hasText: input.text }).first().click()
      return turn
    },
    finish = async (turn: { conversation: { id: string }; assistantMessageId: string }) => {
      await expect
        .poll(
          async () =>
            (await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).find(
              (message) => message.id === turn.assistantMessageId
            )?.status,
          { timeout: 120000 }
        )
        .toBe('done')
      messageIds.push(turn.assistantMessageId)
      return turn
    },
    picks = async () => {
      await navTo(page, /^收件箱/)
      await page.getByRole('tab', { name: '精选', exact: true }).click()
    }
  try {
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await owner('prepareSemanticEmbeddingResources', [])
    await owner('installDocumentEvidenceComponents', [resolve(process.env.JIWEI_DOCUMENT_COMPONENT_SOURCE!)])
    const providerId = await page.evaluate(async () => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({
        capture: { ...settings.capture, daily: false },
        discover: { ...settings.discover, useSearch: false, dailyBudget: 100 },
        ai: { ...settings.ai, localCompute: 'cpu', embedding: { mode: 'local', providerId: null, model: null } }
      })
      await window.jiwei.embedding.installLocal()
      return (
        await window.jiwei.providers.save({
          kind: 'deepseek',
          name: 'Controlled remedy provenance',
          baseUrl: 'https://api.deepseek.com/v1',
          apiKey: 'controlled-remedy-key',
          models: ['deepseek-flash']
        })
      ).id
    })
    for (const [name] of originals)
      sourceIds.push((await page.evaluate((file) => window.jiwei.sources.importPaths([file]), join(directory, name))).imported[0].id)
    for (const id of sourceIds)
      await expect
        .poll(async () => (await page.evaluate((id) => window.jiwei.sources.indexStatus(id), id)).serving, { timeout: 120000 })
        .toBe('ready')
    await route()
    await navTo(page, /^资料库/)
    await setModel(providerId)
    const base = { conversationId: null, providerId, model: 'deepseek-flash', effort: 'off' as const, web: 'off' as const }
    mode = 'note'
    const creating = await begin({
      ...base,
      text: 'Read this resource and create the Cornell practice note.',
      scope: { type: 'items', notes: [], sources: [sourceIds[1]] }
    })
    const approval = page.getByTestId('approval-card')
    await expect(approval).toContainText(noteTitle)
    await approval.getByRole('button', { name: '允许', exact: true }).click()
    await finish(creating)
    noteId = (await page.evaluate((title) => window.jiwei.notes.list({ search: title }), noteTitle))[0].id
    await expect
      .poll(async () => {
        const observation = await notes()
        return observation.notes[0].usable
      })
      .toBe(true)
    await expect
      .poll(
        async () => {
          const config = await owner<{ readyProjectionIds: string[] } | null>('inspectSemanticPhysical', [
            join(directory, 'data/jiwei.db'),
            {
              vaultId: (JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8')) as { vaults: { id: string }[] }).vaults[0]
                .id,
              entityType: 'note',
              entityId: noteId
            }
          ])
          return config?.readyProjectionIds.length ?? 0
        },
        { timeout: 120000 }
      )
      .toBeGreaterThan(0)
    mode = 'capture'
    const capturing = await begin({
      ...base,
      text: 'Read the original problem and place its derived question into the inbox.',
      scope: { type: 'items', notes: [], sources: [sourceIds[0]] }
    })
    await expect(approval).toContainText(capture)
    await approval.getByRole('button', { name: '允许', exact: true }).click()
    await finish(capturing)
    const captured = (await page.evaluate(() => window.jiwei.inbox.list())).find((item) => item.text === capture)!
    mode = 'process'
    step = 0
    await page.keyboard.press('ControlOrMeta+0')
    await page
      .getByTestId('inbox-' + captured.id)
      .getByRole('combobox')
      .selectOption('mistake')
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.inbox.get(id), captured.id))?.filedTo?.mistakeIds?.length)
      .toBe(1)
    mistakeId = (await page.evaluate((id) => window.jiwei.inbox.get(id), captured.id))!.filedTo!.mistakeIds![0]
    await expect
      .poll(
        async () => {
          const m = await page.evaluate((id) => window.jiwei.mistakes.get(id), mistakeId)
          return !!m && !m.flags.includes('processing') && !m.flags.includes('failed')
        },
        { timeout: 120000 }
      )
      .toBe(true)
    const actualMistake = (await page.evaluate((id) => window.jiwei.mistakes.get(id), mistakeId))!
    expect(actualMistake.question).toBe(question)
    expect(actualMistake.concepts).toContain('REMEDY-017')
    await navTo(page, /复习/)
    await page.getByRole('tab', { name: '错题本', exact: true }).click()
    await page.locator(`[data-mistake-id="${mistakeId}"]`).click()
    mode = 'remedy'
    step = 0
    await page.getByTestId('mistake-details').getByRole('button', { name: '找讲解与练习', exact: true }).click()
    await expect
      .poll(async () => (await page.evaluate(() => window.jiwei.discover.items())).filter((item) => item.remedyId === mistakeId).length, {
        timeout: 120000
      })
      .toBe(1)
    const pick = (await page.evaluate(() => window.jiwei.discover.items())).find((item) => item.remedyId === mistakeId)!
    itemId = pick.id
    await picks()
    const card = page.getByTestId('pick-' + itemId)
    await expect(card).toContainText(reason)
    await expect(card).toContainText('错题补救')
    const before = await inspect(),
      generation = before.receipt.steps.at(-1),
      remedyRequest = requests.find((request) => request.mode === 'remedy')!,
      body = remedyRequest.body as { messages: { role: string; content: string }[] }
    expect(before.receipt.readable && before.receipt.graphMatches && before.inbox!.input.readable).toBe(true)
    for (const id of sourceIds) expect(JSON.stringify(before.receipt.graph)).toContain(id)
    expect(JSON.stringify(remedyRequest.body)).toContain('REMEDY_UNSELECTED_ORIGINAL')
    expect(generation).toMatchObject({
      systemHash: sha(body.messages.find((message) => message.role === 'system')!.content),
      promptHash: sha(body.messages.find((message) => message.role === 'user')!.content),
      resultHash: sha(JSON.stringify(remedyRequest.output))
    })
    expect(generation.parents).toHaveLength(2)
    observations.push({ before })
    await page.screenshot({ path: join(directory, 'remedy-pick.png') })
    await card.getByRole('button', { name: '存为资料', exact: true }).click()
    await expect
      .poll(async () => (await page.evaluate(() => window.jiwei.discover.items(true))).find((item) => item.id === itemId)?.status, {
        timeout: 120000
      })
      .toBe('saved')
    copiedId = (await page.evaluate(() => window.jiwei.sources.list({}))).find((source) => source.url === pick.url)!.id
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.sources.indexStatus(id), copiedId)).serving, { timeout: 120000 })
      .toBe('ready')
    const saved = await inspect(),
      sourceCopy = await copies()
    expect(saved.source!.readable).toBe(true)
    expect(
      sourceCopy.sources[0].ownerMatches &&
        sourceCopy.sources[0].payloadMatches &&
        sourceCopy.sources[0].graphMatches &&
        sourceCopy.sources[0].readable
    ).toBe(true)
    mode = 'copy-read'
    const read = await finish(
      await begin({ ...base, text: 'Read the saved local copy.', scope: { type: 'items', notes: [], sources: [copiedId] } })
    )
    expect(JSON.stringify(requests.filter((request) => request.mode === 'copy-read'))).toContain('REMEDY_NOTE_RESOURCE_SENTINEL')
    const beforeNotes = await notes()
    expect(JSON.stringify(beforeNotes.messages.find((message) => message.id === read.assistantMessageId)!.graph)).toContain(sourceIds[2])
    observations.push({ saved, sourceCopy, beforeNotes })
    mode = 'direction'
    const directing = await begin({
      ...base,
      text: 'Read the original problem and create its learning direction.',
      scope: { type: 'items', notes: [], sources: [sourceIds[0]] }
    })
    await expect(approval).toContainText(goalTitle)
    await approval.getByRole('button', { name: '允许', exact: true }).click()
    await finish(directing)
    goalId = (await page.evaluate(() => window.jiwei.goals.list())).find((goal) => goal.title === goalTitle)!.id
    await navTo(page, /^方向/)
    await page.locator(`[data-goal="${goalTitle}"]`).click()
    await page.getByRole('button', { name: '生成学习路径', exact: true }).click()
    const pathDialog = page.getByTestId('path-dialog')
    mode = 'path'
    step = 0
    await pathDialog.getByRole('button', { name: '生成学习路径', exact: true }).click()
    await expect(pathDialog).toContainText('PATH_STEP_SENTINEL 3', { timeout: 120000 })
    await pathDialog.getByRole('button', { name: '转为方向阶段', exact: true }).click()
    await expect(page.getByTestId('path-phase-preview')).toContainText('PATH_STEP_SENTINEL 3')
    await pathDialog.getByRole('button', { name: '确认追加阶段', exact: true }).click()
    await expect(pathDialog).toHaveCount(0)
    pathNoteId = (await page.evaluate(() => window.jiwei.notes.list({ search: 'REMEDY-017 加法学习方向' })))[0].id
    pathProposalId = (await page.evaluate((id) => window.jiwei.proposals.list(id), pathNoteId))[0].id
    const beforePath = await pathState(),
      pathRequest = requests.find((request) => request.mode === 'path')!,
      pathWire = pathRequest.body as { messages: { role: string; content: string }[] }
    expect(beforePath.phases).toHaveLength(4)
    expect(
      beforePath.goalReceipt!.payloadMatches &&
        beforePath.goalReceipt!.graphMatches &&
        beforePath.goalReceipt!.readable &&
        beforePath.note.usable
    ).toBe(true)
    for (const phase of beforePath.phases)
      expect(phase.receipt!.payloadMatches && phase.receipt!.graphMatches && phase.receipt!.readable).toBe(true)
    expect(JSON.stringify(pathRequest.body)).toContain('REMEDY_UNSELECTED_ORIGINAL')
    for (const id of sourceIds) expect(JSON.stringify(beforePath.note.graph)).toContain(id)
    expect(beforePath.proposal.discoveryGeneration).toMatchObject({
      systemHash: sha(pathWire.messages.find((m) => m.role === 'system')!.content),
      promptHash: sha(pathWire.messages.find((m) => m.role === 'user')!.content),
      resultHash: sha(JSON.stringify(pathRequest.output))
    })
    await navTo(page, /^笔记/)
    await page.locator(`[data-note-id="${pathNoteId}"]`).click()
    await page.getByRole('button', { name: '全部接受', exact: true }).click()
    await expect(page.locator('.cornell-doc')).toContainText('PATH_STEP_SENTINEL 3')
    await expect.poll(async () => (await pathState()).note.plainText).toContain('PATH_STEP_SENTINEL 3')
    await expect
      .poll(
        async () => {
          const stored = await pathState()
          return typeof stored.note.sourceEpoch === 'number' && stored.note.sourceEpoch === stored.note.publishedEpoch
        },
        { timeout: 120000 }
      )
      .toBe(true)
    const pathPhysical = await owner<{ readyProjectionIds: string[]; vectorErrors: string[] }>('inspectSemanticPhysical', [
      join(directory, 'data/jiwei.db'),
      {
        vaultId: (JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8')) as { vaults: { id: string }[] }).vaults[0].id,
        entityType: 'note',
        entityId: pathNoteId
      }
    ])
    expect(pathPhysical.readyProjectionIds.length).toBeGreaterThan(0)
    expect(pathPhysical.vectorErrors).toEqual([])
    const acceptedPath = await pathState()
    expect(acceptedPath.note.usable).toBe(true)
    await page.screenshot({ path: join(directory, 'path-accepted.png') })
    mode = 'path-read'
    const pathRead = await finish(
        await begin({ ...base, text: 'Read the accepted learning path.', scope: { type: 'items', notes: [pathNoteId], sources: [] } })
      ),
      pathReadEvidence = await notes()
    expect(JSON.stringify(requests.filter((request) => request.mode === 'path-read'))).toContain('PATH_STEP_SENTINEL 3')
    expect(JSON.stringify(pathReadEvidence.messages.find((message) => message.id === pathRead.assistantMessageId)!.graph)).toContain(
      sourceIds[2]
    )
    observations.push({ beforePath, acceptedPath, pathPhysical, pathReadEvidence })
    await page.evaluate(async () => {
      const settings = await window.jiwei.settings.get()
      await window.jiwei.retrieval.saveBackend({ id: 'bocha', enabled: true, key: 'controlled-daily-search-key' })
      await window.jiwei.settings.set({ discover: { ...settings.discover, useSearch: true, dailyLimit: 3 } })
    })
    mode = 'daily'
    step = 0
    await picks()
    await page.getByRole('button', { name: '立即精选', exact: true }).click()
    await expect
      .poll(async () => (await page.evaluate(() => window.jiwei.discover.items())).some((item) => item.url === dailyUrl), {
        timeout: 120000
      })
      .toBe(true)
    const dailyPick = (await page.evaluate(() => window.jiwei.discover.items())).find((item) => item.url === dailyUrl)!
    dailyItemId = dailyPick.id
    await expect.poll(async () => (await page.evaluate(() => window.jiwei.discover.status())).status).toBe('ok')
    writeFileSync(
      join(directory, 'daily-similarity-diagnostics.json'),
      JSON.stringify(
        {
          discovery: await page.evaluate(() => window.jiwei.discover.status()),
          embedding: await page.evaluate(() => window.jiwei.embedding.status()),
          compute: await page.evaluate(() => window.jiwei.localCompute.status())
        },
        null,
        2
      )
    )
    const dailyCard = page.getByTestId('pick-' + dailyItemId)
    await expect(dailyCard).toContainText(goalTitle)
    const scoredDaily = await dailyState(),
      queryRequest = requests.find((request) => request.mode === 'daily-queries')!,
      scoreRequest = requests.find((request) => request.mode === 'daily-score')!,
      dailyScoreWire = scoreRequest.body as { messages: { role: string; content: string }[] },
      sentBatch = JSON.parse(
        /<external-data[^>]*>\s*([\s\S]*?)\s*<\/external-data>/.exec(dailyScoreWire.messages.find((m) => m.role === 'user')!.content)![1]
      ) as { candidates: { id: string; url: string }[] },
      queryWire = queryRequest.body as { messages: { role: string; content: string }[] },
      consumedScore = {
        items: (scoreRequest.output as { items: { id: string }[] }).items.map(({ id, ...value }) => ({ ...PickScore.parse(value), id }))
      }
    const dedupStatus = await page.evaluate(() => window.jiwei.discover.status()),
      unavailableChecks = scoredDaily.similarityAudit.flatMap(
        (row) => JSON.parse((row as { detail: string }).detail).unavailable as { availability: string; reasonCodes: string[] }[]
      )
    // Real selected representations may be partial even while the model is
    // installed. Require an actual successful encoding (ready or partial), keep
    // its reported state, and verify that incomplete checks never dismiss input.
    expect(dedupStatus.dedupAvailable || unavailableChecks.some((check) => check.availability === 'partial')).toBe(true)
    if (!dedupStatus.dedupAvailable) await expect(page.getByText('未完成相似内容检查的候选仅按网址去重。', { exact: true })).toBeVisible()
    expect(sentBatch.candidates.map((item) => item.url).sort()).toEqual([dailyUrl, dailyUnselectedUrl].sort())
    expect(searches).toHaveLength(3)
    expect(JSON.stringify(dailyScoreWire)).toContain('DAILY_UNSELECTED_INPUT_SENTINEL')
    expect(scoredDaily.receipt.readable && scoredDaily.inbox!.input.readable).toBe(true)
    expect(JSON.stringify(scoredDaily.receipt.graph)).toContain(dailyUnselectedUrl)
    expect(JSON.stringify(scoredDaily.receipt.graph)).toContain(sourceIds[0])
    const selectedRaw = scoredDaily.candidates.find((item) => item.row.id === dailyItemId)!,
      unselectedRaw = scoredDaily.candidates.find((item) => item.row.url === dailyUnselectedUrl)!
    expect(selectedRaw.payloadMatches && selectedRaw.stepsMatch && selectedRaw.receipt!.readable).toBe(true)
    expect(unselectedRaw.payloadMatches && unselectedRaw.stepsMatch && unselectedRaw.receipt!.readable).toBe(true)
    expect(scoredDaily.receipt.steps.map((step: { purpose: string }) => step.purpose)).toEqual(['discover.queries', 'discover.score'])
    expect(scoredDaily.receipt.steps[0]).toMatchObject({
      systemHash: sha(queryWire.messages.find((m) => m.role === 'system')!.content),
      promptHash: sha(queryWire.messages.find((m) => m.role === 'user')!.content),
      resultHash: sha(JSON.stringify(queryRequest.output))
    })
    expect(scoredDaily.receipt.steps[1]).toMatchObject({
      systemHash: sha(dailyScoreWire.messages.find((m) => m.role === 'system')!.content),
      promptHash: sha(dailyScoreWire.messages.find((m) => m.role === 'user')!.content),
      resultHash: sha(JSON.stringify(consumedScore))
    })
    await dailyCard.getByRole('button', { name: '存为资料', exact: true }).click()
    await expect
      .poll(async () => (await page.evaluate(() => window.jiwei.discover.items(true))).find((item) => item.id === dailyItemId)?.status, {
        timeout: 120000
      })
      .toBe('saved')
    dailySourceId = (await page.evaluate(() => window.jiwei.sources.list({}))).find((source) => source.url === dailyUrl)!.id
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.sources.indexStatus(id), dailySourceId)).serving, { timeout: 120000 })
      .toBe('ready')
    const dailySaved = await dailyState(),
      dailySource = await dailyCopies(),
      dailyPhysical = await owner<{ readyProjectionIds: string[]; vectorErrors: string[] }>('inspectSemanticPhysical', [
        join(directory, 'data/jiwei.db'),
        {
          vaultId: (JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8')) as { vaults: { id: string }[] }).vaults[0].id,
          entityType: 'source',
          entityId: dailySourceId
        }
      ])
    expect(
      dailySource.sources[0].ownerMatches &&
        dailySource.sources[0].payloadMatches &&
        dailySource.sources[0].graphMatches &&
        dailySource.sources[0].inputUrlsMatch &&
        dailySource.sources[0].readable
    ).toBe(true)
    expect(dailySource.sources[0].inputUrls).toContain(dailyRedirectUrl)
    expect(dailyPhysical.readyProjectionIds.length).toBeGreaterThan(0)
    expect(dailyPhysical.vectorErrors).toEqual([])
    expect(webRequests).toEqual(['/daily-start', '/daily-final'])
    mode = 'daily-read'
    const dailyRead = await finish(
        await begin({ ...base, text: 'Read the saved daily field study.', scope: { type: 'items', notes: [], sources: [dailySourceId] } })
      ),
      dailyReadEvidence = await notes()
    expect(JSON.stringify(requests.filter((request) => request.mode === 'daily-read'))).toContain('DAILY_WEB_ORIGINAL_SENTINEL')
    expect(JSON.stringify(dailyReadEvidence.messages.find((message) => message.id === dailyRead.assistantMessageId)!.graph)).toContain(
      dailyUnselectedUrl
    )
    observations.push({ scoredDaily, dailySaved, dailySource, dailyPhysical, dailyReadEvidence, searches, webRequests })
    await page.screenshot({ path: join(directory, 'daily-saved.png') })
    await setModel(null)
    await app.close()
    app = await launchRagApp(directory, '')
    page = await app.firstWindow()
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await route()
    const reopened = await inspect()
    expect(reopened.receipt.graph).toEqual(saved.receipt.graph)
    expect(reopened.source!.readable && reopened.originalNote.usable && reopened.mistake.receipt.readable).toBe(true)
    const reopenedPath = await pathState()
    expect(reopenedPath.note.usable && reopenedPath.phases.every((phase) => phase.receipt!.readable)).toBe(true)
    const reopenedDaily = await dailyState()
    expect(reopenedDaily.receipt.readable && reopenedDaily.source!.readable).toBe(true)
    await page.evaluate(async (hostname) => {
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({ browser: { ...settings.browser, aiBlockedSites: [hostname] } })
    }, new URL(dailyRedirectUrl).hostname)
    expect((await dailyState()).source!.readable).toBe(false)
    expect((await dailyState()).receipt.readable).toBe(true)
    await page.evaluate(async () => {
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({ browser: { ...settings.browser, aiBlockedSites: ['unselected-daily.example.org'] } })
    })
    const revokedDaily = await dailyState(),
      revokedDailySource = await dailyCopies()
    expect(revokedDaily.receipt.readable || revokedDaily.inbox!.input.readable || revokedDaily.source!.readable).toBe(false)
    expect((await pathState()).note.usable).toBe(true)
    expect(revokedDaily.originalNote.usable && revokedDaily.mistake.receipt.readable).toBe(true)
    expect(revokedDailySource.sources[0].segments).toEqual(dailySource.sources[0].segments)
    mode = 'daily-history-after-revoke'
    await setModel(providerId)
    const dailyAfter = await finish(
        await begin({
          ...base,
          conversationId: dailyRead.conversation.id,
          text: 'Explain an independent topic after the field study.',
          scope: { type: 'none' },
          context: { targets: [] }
        })
      ),
      dailyAfterEvidence = await notes(),
      dailyHistoryWire = JSON.stringify(requests.filter((request) => request.mode === 'daily-history-after-revoke'))
    expect(dailyHistoryWire).not.toContain('DAILY_WEB_ORIGINAL_SENTINEL')
    expect(dailyHistoryWire).not.toContain('DAILY_READ_REPLY_SENTINEL')
    expect(
      dailyAfterEvidence.messages.find((message) => message.id === dailyAfter.assistantMessageId)!.omissions.omittedMessages
    ).toBeGreaterThan(0)
    await navTo(page, /^资料库/)
    await page.getByPlaceholder('搜索资料').fill('DAILY_SELECTED_CANDIDATE_SENTINEL')
    await page.getByText('DAILY_SELECTED_CANDIDATE_SENTINEL', { exact: true }).dblclick()
    await expect(page.locator('article')).toContainText('DAILY_WEB_ORIGINAL_SENTINEL')
    await page.screenshot({ path: join(directory, 'daily-local-after-revocation.png') })
    observations.push({ reopenedDaily, revokedDaily, revokedDailySource, dailyAfterEvidence })
    for (const observation of [
      scoredDaily,
      dailySaved,
      dailySource,
      dailyReadEvidence,
      reopenedDaily,
      revokedDaily,
      revokedDailySource,
      dailyAfterEvidence
    ]) {
      expect(observation.readonly).toBe(true)
      expect(observation.changesBefore).toEqual(observation.changesAfter)
    }
    await page.evaluate((id) => window.jiwei.sources.update(id, { aiExcluded: true }), sourceIds[2])
    const unselected = await inspect()
    expect(unselected.receipt.readable || unselected.inbox!.input.readable || unselected.source!.readable).toBe(false)
    expect(unselected.originalNote.usable && unselected.mistake.receipt.readable).toBe(true)
    expect(unselected.originalNote.stateHash).toBe(reopened.originalNote.stateHash)
    const unselectedPath = await pathState()
    expect(unselectedPath.note.usable || unselectedPath.phases.some((phase) => phase.receipt!.readable)).toBe(false)
    expect(unselectedPath.goalReceipt!.readable).toBe(true)
    mode = 'path-history-after-revoke'
    await setModel(providerId)
    const pathAfterTurn = await finish(
        await begin({
          ...base,
          conversationId: pathRead.conversation.id,
          text: 'Explain an unrelated concept.',
          scope: { type: 'none' },
          context: { targets: [] }
        })
      ),
      pathHistoryWire = JSON.stringify(requests.filter((request) => request.mode === 'path-history-after-revoke')),
      pathAfterEvidence = await notes()
    expect(pathHistoryWire).not.toContain('PATH_STEP_SENTINEL')
    expect(pathHistoryWire).not.toContain('PATH_READ_REPLY_SENTINEL')
    expect(
      pathAfterEvidence.messages.find((message) => message.id === pathAfterTurn.assistantMessageId)!.omissions.omittedMessages
    ).toBeGreaterThan(0)
    mode = 'history-after-revoke'
    await setModel(providerId)
    const afterTurn = await finish(
      await begin({
        ...base,
        conversationId: read.conversation.id,
        text: 'Explain an independent topic.',
        scope: { type: 'none' },
        context: { targets: [] }
      })
    )
    const wire = JSON.stringify(requests.filter((request) => request.mode === 'history-after-revoke'))
    expect(wire).not.toContain('REMEDY_COPY_REPLY_SENTINEL')
    expect(wire).not.toContain('REMEDY_NOTE_RESOURCE_SENTINEL')
    const afterNotes = await notes()
    expect(afterNotes.messages.find((message) => message.id === afterTurn.assistantMessageId)!.omissions.omittedMessages).toBeGreaterThan(0)
    await page.evaluate((id) => window.jiwei.sources.update(id, { aiExcluded: false }), sourceIds[2])
    await page.evaluate((id) => window.jiwei.sources.update(id, { aiExcluded: true }), sourceIds[0])
    const sent = requests.length
    expect(
      await page.evaluate(
        (id) =>
          window.jiwei.discover.remedy(id).then(
            () => false,
            () => true
          ),
        mistakeId
      )
    ).toBe(true)
    expect(requests).toHaveLength(sent)
    expect(
      await page.evaluate(
        (id) =>
          window.jiwei.discover.path(id).then(
            () => false,
            () => true
          ),
        goalId
      )
    ).toBe(true)
    expect(requests).toHaveLength(sent)
    const revoked = await inspect(),
      finalCopies = await copies()
    expect(revoked.source!.readable || revoked.receipt.readable || revoked.mistake.receipt.readable).toBe(false)
    expect(revoked.originalNote.usable).toBe(true)
    expect(revoked.originalNote.stateHash).toBe(before.originalNote.stateHash)
    expect(finalCopies.sources[0].readable).toBe(false)
    expect(finalCopies.sources[0].segments).toEqual(sourceCopy.sources[0].segments)
    await navTo(page, /^资料库/)
    await page.getByPlaceholder('搜索资料').fill(noteTitle)
    await page.getByText(noteTitle, { exact: true }).dblclick()
    await expect(page.locator('article')).toContainText('REMEDY_NOTE_RESOURCE_SENTINEL')
    await page.screenshot({ path: join(directory, 'remedy-local-copy-after-revocation.png') })
    for (const observation of [
      before,
      saved,
      reopened,
      unselected,
      revoked,
      sourceCopy,
      finalCopies,
      beforeNotes,
      afterNotes,
      beforePath,
      acceptedPath,
      reopenedPath,
      unselectedPath,
      pathReadEvidence,
      pathAfterEvidence
    ]) {
      expect(observation.readonly).toBe(true)
      expect(observation.changesBefore).toEqual(observation.changesAfter)
    }
    for (const [name, text] of originals) expect(sha(readFileSync(join(directory, name), 'utf8'))).toBe(sha(text))
    expect(errors).toEqual([])
    expect(requests.filter((request) => request.mode === 'unexpected')).toEqual([])
    observations.push({ reopened, unselected, revoked, finalCopies, afterNotes, reopenedPath, unselectedPath, pathAfterEvidence })
    passed = true
  } catch (error) {
    await page.screenshot({ path: join(directory, 'remedy-failure.png') }).catch(() => {})
    writeFileSync(
      join(directory, 'remedy-failure.json'),
      JSON.stringify({ message: String(error), stack: error instanceof Error ? error.stack : null }, null, 2)
    )
    throw error
  } finally {
    writeFileSync(
      join(directory, 'remedy-jobs.json'),
      JSON.stringify(await page.evaluate(() => window.jiwei.jobs.list()).catch(() => []), null, 2)
    )
    writeFileSync(join(directory, 'remedy-inspection.json'), JSON.stringify(await inspect().catch(() => null), null, 2))
    await app.close()
    if (previousNetwork === undefined) delete process.env.JIWEI_TEST_NETWORK
    else process.env.JIWEI_TEST_NETWORK = previousNetwork
    if (previousSearchBase === undefined) delete process.env.JIWEI_SEARCH_BASE
    else process.env.JIWEI_SEARCH_BASE = previousSearchBase
    await new Promise<void>((done) => server.close(() => done()))
    writeFileSync(join(directory, 'remedy-requests.json'), JSON.stringify(requests, null, 2))
    writeFileSync(join(directory, 'remedy-observations.json'), JSON.stringify(observations, null, 2))
    writeFileSync(
      join(directory, 'remedy-execution.json'),
      JSON.stringify(
        {
          passed,
          sourceIds,
          noteId,
          mistakeId,
          itemId,
          copiedId,
          goalId,
          pathNoteId,
          pathProposalId,
          dailyItemId,
          dailySourceId,
          searches,
          webRequests,
          messageIds,
          requests: requests.length,
          errors
        },
        null,
        2
      )
    )
  }
})
