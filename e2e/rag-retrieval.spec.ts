import { test, expect, type ElectronApplication, type Page } from '@playwright/test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { launchRagApp } from './fixtures/ragApp'
import { attachmentModel, textOf } from './fixtures/attachment-model'
import { observeEvidenceRequest } from './fixtures/ragTransport'
import { askInApp } from './fixtures/ragChat'
import { navTo } from './fixtures/nav'

let app: ElectronApplication,
  page: Page,
  providerId = '',
  sourceId = ''
let model: Awaited<ReturnType<typeof attachmentModel>>
const directory = mkdtempSync(join(tmpdir(), 'jiwei-rag-retrieval-'))
test.describe.configure({ mode: 'serial' })
test.beforeAll(async () => {
  model = await attachmentModel()
  const old = process.env.JIWEI_TEST_MODEL_CACHE_ROOT
  process.env.JIWEI_TEST_MODEL_CACHE_ROOT = join(directory, 'empty-cache')
  try {
    app = await launchRagApp(directory)
  } finally {
    if (old === undefined) delete process.env.JIWEI_TEST_MODEL_CACHE_ROOT
    else process.env.JIWEI_TEST_MODEL_CACHE_ROOT = old
  }
  page = await app.firstWindow()
  await page.waitForSelector('nav')
  // Transport double for product reading/serialization only. The separate Q0
  // suite uses the real official Flash service and supplies quality scores.
  await app.evaluate(({ session }, url) => {
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://api.deepseek.com/v1/*'] }, (details, callback) => {
      callback({ redirectURL: details.url.replace('https://api.deepseek.com/v1', url) })
    })
  }, model.url)
  providerId = await page.evaluate(async () => {
    const provider = await window.jiwei.providers.save({
      kind: 'deepseek',
      name: 'Controlled retrieval',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'controlled-test-key',
      models: ['deepseek-flash'],
      modelCaps: { 'deepseek-flash': { vision: false, tools: true, tier: 'strong' } }
    })
    const settings = await window.jiwei.settings.get()
    await window.jiwei.settings.set({
      ai: { ...settings.ai, chat: { providerId: provider.id, model: 'deepseek-flash' }, effort: 'off' },
      retrieval: { autoUpgrade: false, mode: 'off' }
    })
    return provider.id
  })
})
test.afterAll(async () => {
  await app?.close()
  await new Promise<void>((resolve) => model?.server.close(() => resolve()))
})
const ask = (text: string, scope: Parameters<typeof askInApp>[1]['scope'], conversationId?: string) =>
  askInApp(page, { providerId, model: 'deepseek-flash', text, scope, conversationId })
const lastUser = () =>
  model.requests
    .filter((r) => r.stream)
    .at(-1)!
    .messages.filter((m) => m.role === 'user')
    .map((m) => textOf(m.content))
    .at(-1)!
const coverageMetadata = (messageId: string) =>
  app.evaluate(
    ({ app }, { directory, messageId }) => {
      if (app.getPath('userData') !== directory) throw new Error('Isolated test directory mismatch')
      const loader = process.getBuiltinModule('module')!.createRequire(app.getAppPath() + '/package.json')
      const db = new (loader('better-sqlite3'))(directory + '/data/jiwei.db', { readonly: true, fileMustExist: true })
      try {
        const row = db.prepare('SELECT context FROM messages WHERE id=?').get(messageId) as { context: string }
        return JSON.parse(row.context).evidenceCoverage
      } finally {
        db.close()
      }
    },
    { directory, messageId }
  )

test('explicit small source sends all15 sections with clickable persisted citations', async () => {
  const path = join(directory, 'Synthetic-source.md')
  writeFileSync(
    path,
    Array.from(
      { length: 15 },
      (_, i) => `# Section ${i + 1}\n\nEvidence segment ${i + 1}. ${'Complete synthetic reading context. '.repeat(6)}END-${i + 1}`
    ).join('\n\n')
  )
  sourceId = (await page.evaluate((path) => window.jiwei.sources.importPaths([path]), path)).imported[0].id
  await expect.poll(async () => (await page.evaluate((id) => window.jiwei.segments.list(id), sourceId)).length).toBe(15)
  await expect
    .poll(() => page.evaluate((id) => window.jiwei.sources.indexStatus(id).then((status) => status.serving), sourceId))
    .toBe('ready')
  model.setAnswer(({ messages }) => {
    const tail = observeEvidenceRequest('openai', { messages }).members.find(({ text }) => text.endsWith(' END-15'))
    return tail ? `The final source passage supplies this evidence [${tail.n}].` : 'No final passage was supplied.'
  })
  const response = await ask('请完整阅读指定资料并引用最后一节。', { type: 'items', notes: [], sources: [sourceId] })
  expect(response.message.status).toBe('done')
  expect(lastUser()).toContain('selectedVersion=')
  const { messages } = model.requests.filter((request) => request.stream).at(-1)!
  const { members } = observeEvidenceRequest('openai', { messages })
  for (let section = 1; section <= 15; section++) {
    const heading = new RegExp(`^(?:#\\s+)?Section ${section}$`, 'm')
    expect(
      members.some(({ text, hash, actualHash }) => heading.test(text) && hash === actualHash),
      `Section ${section}`
    ).toBe(true)
    expect(members.some(({ text, hash, actualHash }) => text.endsWith(` END-${section}`) && hash === actualHash)).toBe(true)
  }
  const sourceState = /<external-data source="source-read-states">\n([^\n]+)\n<\/external-data>/.exec(lastUser())
  expect(sourceState).not.toBeNull()
  const [deliveredSource] = JSON.parse(sourceState![1]).sourceReadStates
  expect(deliveredSource).toMatchObject({ sourceId, originalTextCoverage: 'unverified' })
  expect(deliveredSource).not.toHaveProperty('complete')
  expect(deliveredSource).not.toHaveProperty('totalUnits')
  const tail = members.find(({ text }) => text.endsWith(' END-15'))!
  expect(response.message.citations[0]).toMatchObject({
    n: tail.n,
    parentId: sourceId,
    snippet: tail.text,
    binding: { state: 'sent', snapshotState: 'available' }
  })
  const evidence = await coverageMetadata(response.message.id)
  expect(evidence).toMatchObject({
    version: 'evidence-coverage-v1',
    sourceCompleteness: 'partial',
    answerSupport: { state: 'unverified', citationState: 'linked', accuracy: null }
  })
  expect(evidence.sources.find((source: { root: { id: string } }) => source.root.id === sourceId)).toMatchObject({
    textComplete: true,
    knownContentComplete: false
  })
  expect(evidence.stopReason).toBeDefined()
  await navTo(page, /积微助手/)
  await page.locator(`[data-conversation-id="${response.message.conversationId}"] [data-sidebar-row]`).click()
  await page.locator(`[data-message-id="${response.message.id}"] .cite-chip`).click()
  await expect(page.getByTestId('chat-cited-original').getByTestId('controlled-original-text').locator('mark')).toContainText('END-15')
})

test('authorized table source_read reaches row250 after the initial200-row attachment preview', async () => {
  const path = join(directory, 'Structured-300.csv')
  writeFileSync(path, 'id,amount\n' + Array.from({ length: 300 }, (_, i) => `ROW_${i + 1},${i + 1}`).join('\n'))
  const id = (await page.evaluate((path) => window.jiwei.sources.importPaths([path]), path)).imported[0].id
  await expect
    .poll(async () => (await page.evaluate((id) => window.jiwei.segments.list(id), id)).some((s) => s.text.includes('ROW_300')))
    .toBe(true)
  const offset = model.requests.length
  model.tool('source_read', { sourceId: id, select: { kind: 'all' }, charLimit: 64000 })
  model.setAnswer('Completed the authorized complete table read.')
  const sent = await page.evaluate(
    ({ id, providerId }) =>
      window.jiwei.chat.send({
        conversationId: null,
        providerId,
        model: 'deepseek-flash',
        text: 'Read the complete attached table, including the last row.',
        scope: { type: 'items', notes: [], sources: [id] },
        attachments: [id],
        effort: 'off',
        web: 'off'
      }),
    { id, providerId }
  )
  await expect
    .poll(
      async () =>
        (await page.evaluate((id) => window.jiwei.chat.messages(id), sent.conversation.id)).find(
          (message) => message.id === sent.assistantMessageId
        )?.status
    )
    .toBe('done')
  const requests = model.requests.slice(offset).filter((request) => request.stream)
  const initial = requests[0].messages
    .filter((message) => message.role === 'user')
    .map((message) => textOf(message.content))
    .join('\n')
  // Relevant retrieval can independently reach authorized later records. The
  // attachment's initial preview itself must retain the200-row boundary.
  const preview = /<external-data source="attachment:[^"]+">([\s\S]*?)<\/external-data>/.exec(initial)?.[1]
  expect(preview).toBeDefined()
  expect(preview).toContain('ROW_200')
  expect(preview).not.toContain('ROW_250')
  const sourceState = /<external-data source="source-read-states">\n([^\n]+)\n<\/external-data>/.exec(initial)
  expect(sourceState).not.toBeNull()
  expect(JSON.parse(sourceState![1]).sourceReadStates).toContainEqual(
    expect.objectContaining({ sourceId: id, mode: 'preview', originalTextCoverage: 'unverified' })
  )
  expect(textOf(requests[0].messages.find((message) => message.role === 'system')?.content)).not.toContain('source-read-states')
  const continued = requests
    .flatMap((request) => request.messages.filter((message) => message.role === 'tool'))
    .map((message) => textOf(message.content))
    .join('\n')
  expect(continued).toContain('ROW_250')
  expect(continued).toContain('ROW_300')
  expect(continued).toContain('"next":null')
  expect(continued).toContain('"complete":true')
  const evidence = await coverageMetadata(sent.assistantMessageId)
  expect(evidence.rounds.length).toBeGreaterThanOrEqual(2)
  expect(evidence.rounds[0].sources.find((source: { root: { id: string } }) => source.root.id === id).textComplete).toBe(false)
  expect(evidence.sources.find((source: { root: { id: string } }) => source.root.id === id).textComplete).toBe(true)
  expect(evidence.answerSupport).toMatchObject({ state: 'unverified', accuracy: null })
})

test('browser page tool reads a version-bound tail after its first bounded window', async () => {
  const body = 'Browser source evidence. '.repeat(1400) + 'BROWSER-TAIL-BEYOND-TWELVE-THOUSAND'
  const server = createServer((_, response) =>
    response
      .writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      .end(`<title>Long browser evidence</title><article>${body}</article>`)
  )
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  let tabId = ''
  try {
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/article`
    tabId = await page.evaluate((url) => window.jiwei.browser.open(url, { newTab: true }), url)
    await expect
      .poll(async () => (await page.evaluate(() => window.jiwei.browser.state())).tabs.find((tab) => tab.id === tabId)?.loading)
      .toBe(false)
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.browser.readPage(id), tabId)).text)
      .toContain('BROWSER-TAIL-BEYOND')
    const offset = model.requests.length
    model.tool('browser_read_page', { tabId, charLimit: 12000 })
    await ask('Read the first window of the open browser page.', { type: 'none' })
    const toolText = () =>
      model.requests
        .slice(offset)
        .flatMap((request) => request.messages.filter((message) => message.role === 'tool'))
        .map((message) => textOf(message.content))
        .join('\n')
    expect(toolText()).toContain('"nextCharOffset":12000')
    expect(toolText()).not.toContain('BROWSER-TAIL-BEYOND')
    const snapshotId = /"snapshotId":"([a-f0-9]{64})"/.exec(toolText())?.[1]
    expect(snapshotId).toBeDefined()
    model.tool('browser_read_page', { tabId, charOffset: body.length - 100, charLimit: 12000, snapshotId })
    await ask('Continue with the final window using its page version.', { type: 'none' })
    expect(toolText()).toContain('BROWSER-TAIL-BEYOND-TWELVE-THOUSAND')
    expect(toolText()).toContain('"nextCharOffset":null')
  } finally {
    if (tabId) await page.evaluate((id) => window.jiwei.browser.close(id), tabId)
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('follow-up composition is shared with evaluation and used by actual chat retrieval', async () => {
  const first = await ask('合成温控装置的维护周期要求是什么，请从已有资料中找出？', { type: 'all' })
  const path = join(directory, 'Synthetic-maintenance.md')
  writeFileSync(path, '# 合成温控装置\n\n合成温控装置的维护周期要求为每隔七天复查。FOLLOWUP-EVIDENCE')
  const id = (await page.evaluate((path) => window.jiwei.sources.importPaths([path]), path)).imported[0].id
  await expect.poll(async () => (await page.evaluate((id) => window.jiwei.segments.list(id), id)).length).toBeGreaterThan(0)
  expect(
    await page.evaluate(() => window.jiwei.knowledge.queryFor('还有呢？', '合成温控装置的维护周期要求是什么，请从已有资料中找出？'))
  ).toContain('\n合成温控装置')
  await ask('还有呢？', { type: 'all' }, first.conversationId)
  expect(lastUser()).toContain('FOLLOWUP-EVIDENCE')
})

test('knowledge_search sourceIds are enforced on the real tool path', async () => {
  const path = join(directory, 'Outside-scope.md')
  writeFileSync(path, '# Outside\n\nOUTSIDE-SCOPE-CONTENT')
  const outside = (await page.evaluate((path) => window.jiwei.sources.importPaths([path]), path)).imported[0].id
  await expect.poll(async () => (await page.evaluate((id) => window.jiwei.segments.list(id), outside)).length).toBeGreaterThan(0)
  await expect
    .poll(() => page.evaluate((id) => window.jiwei.sources.indexStatus(id).then((status) => status.serving), outside))
    .toBe('ready')
  const offset = model.requests.length
  model.tool('knowledge_search', { query: 'OUTSIDE', sourceIds: [outside] })
  const response = await ask('请再检索所选资料。', { type: 'items', notes: [], sources: [sourceId] })
  expect(response.message.status, response.message.error ?? undefined).toBe('done')
  expect(
    response.message.steps.some(
      (step) => step.tool === 'knowledge_search' && step.status === 'error' && step.detail === 'TOOL_EXECUTION_FAILED'
    )
  ).toBe(true)
  // The owned-reader wrapper deliberately exposes only this fixed error code.
  // Unit tests retain the exact underlying scope denial. Inspect every outbound
  // role here, including the tool response, rather than only the initial user.
  expect(JSON.stringify(model.requests.slice(offset).flatMap((request) => request.messages))).not.toContain('OUTSIDE-SCOPE-CONTENT')
  expect(response.message.citations.some((citation) => citation.parentId === outside)).toBe(false)
  expect(lastUser()).not.toContain('OUTSIDE-SCOPE-CONTENT')
})
