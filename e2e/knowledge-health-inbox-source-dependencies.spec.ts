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
import type { ChatSend } from '../src/shared/schemas'
import type {
  inspectFiledSourceDependencies,
  inspectInboxDependencies,
  inspectDerivedDependencies
} from './fixtures/knowledgeHealthDependencyEvidence'
import { skipWithoutLlamaRuntime } from './fixtures/externalResources'

const componentSource = process.env.JIWEI_DOCUMENT_COMPONENT_SOURCE
test.skip(
  process.env.JIWEI_INGEST_MODEL_TEST !== '1' || !componentSource,
  'Requires the existing local model and prepared document components'
)
test('actual inbox source filing and webpage fetch retain provenance through indexing, restart and revocation', async () => {
  skipWithoutLlamaRuntime()
  test.setTimeout(240000)
  const directory = process.env.JIWEI_TRACE_OUTPUT
      ? resolve(process.env.JIWEI_TRACE_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'rag-inbox-source-')),
    helper = join(directory, 'inbox-source-evidence.cjs'),
    file = join(directory, 'original.txt'),
    original = 'FILED_SOURCE_ORIGINAL_SENTINEL. The approved retention period is 13 days.',
    capturedText = 'FILED_SOURCE_CAPTURE_SENTINEL. Keep the approved record for 13 days.',
    webText = 'FILED_SOURCE_WEB_BODY_SENTINEL. The webpage requires 19 days of retention.',
    reply = 'FILED_SOURCE_REPLY_SENTINEL',
    requests: { mode: string; body: unknown }[] = [],
    webRequests: string[] = [],
    errors: string[] = [],
    itemIds: string[] = [],
    sourceIds: string[] = [],
    messageIds: string[] = [],
    sha = (value: string) => createHash('sha256').update(value).digest('hex')
  mkdirSync(directory, { recursive: true })
  writeFileSync(file, original, { flag: 'wx', mode: 0o444 })
  await build({
    stdin: {
      contents:
        "export {inspectFiledSourceDependencies,inspectInboxDependencies,inspectDerivedDependencies} from './e2e/fixtures/knowledgeHealthDependencyEvidence'; export {prepareSemanticEmbeddingResources,inspectSemanticPhysical,installDocumentEvidenceComponents} from './e2e/fixtures/ragSemanticEvidence'",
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
  let mode = 'capture',
    step = 0,
    readId = ''
  const server = createServer((request, response) => {
    if (request.url === '/captured-page') {
      webRequests.push(request.url)
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      response.end(
        `<html><head><title>Filed webpage</title></head><body><article><h1>Retention procedure</h1><p>${webText}</p></article></body></html>`
      )
      return
    }
    let raw = ''
    request.on('data', (part) => (raw += part))
    request.on('end', () => {
      const body = JSON.parse(raw) as { stream?: boolean },
        n = ++step
      requests.push({ mode, body })
      const call =
        mode === 'capture' && n === 2
          ? { name: 'inbox_add', input: { text: capturedText } }
          : n === 1
            ? { name: 'source_read', input: { sourceId: readId, select: { kind: 'all' }, charLimit: 64000 } }
            : null
      writeOpenAiCompletion(
        response,
        {
          id: `filed-source-${mode}-${n}`,
          object: 'chat.completion',
          created: 1,
          model: 'deepseek-flash',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: call ? null : reply,
                ...(call
                  ? {
                      tool_calls: [
                        {
                          id: `filed-source-${mode}-${n}`,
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
    webUrl = origin + '/captured-page'
  let app = await launchRagApp(directory, ''),
    page = await app.firstWindow(),
    passed = false
  const owner = <T>(operation: string, args: unknown[]): Promise<T> =>
      app.evaluate(
        (_electron, input) => {
          const probe = process.getBuiltinModule('module').createRequire(input.helper)(input.helper)
          return probe[input.operation](...input.args)
        },
        { helper, operation, args }
      ),
    inspectSources = () =>
      owner<ReturnType<typeof inspectFiledSourceDependencies>>('inspectFiledSourceDependencies', [directory, sourceIds]),
    inspectInbox = () => owner<ReturnType<typeof inspectInboxDependencies>>('inspectInboxDependencies', [directory, itemIds]),
    inspectHistory = () => owner<ReturnType<typeof inspectDerivedDependencies>>('inspectDerivedDependencies', [directory, [], messageIds]),
    route = () =>
      app.evaluate(
        ({ session }, url) =>
          session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://api.deepseek.com/v1/*'] }, (details, callback) =>
            callback({ redirectURL: details.url.replace('https://api.deepseek.com/v1', url) })
          ),
        origin + '/v1'
      ),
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
    },
    fileInboxItem = async (id: string) => {
      await page.keyboard.press('ControlOrMeta+0')
      await page
        .getByTestId('inbox-' + id)
        .getByRole('combobox')
        .selectOption('save_source')
      await expect.poll(async () => (await page.evaluate((id) => window.jiwei.inbox.get(id), id))?.status).toBe('filed')
      const filed = (await page.evaluate((id) => window.jiwei.inbox.get(id), id))!
      expect(filed.filedTo?.sourceIds).toHaveLength(1)
      sourceIds.push(filed.filedTo!.sourceIds![0])
      return sourceIds[sourceIds.length - 1]
    },
    waitReady = async (id: string) => {
      await expect
        .poll(async () => (await page.evaluate((id) => window.jiwei.sources.indexStatus(id), id)).serving, { timeout: 120000 })
        .toBe('ready')
    }
  try {
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await owner('prepareSemanticEmbeddingResources', [])
    await owner('installDocumentEvidenceComponents', [resolve(componentSource!)])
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
            name: 'Controlled filed source lineage',
            baseUrl: 'https://api.deepseek.com/v1',
            apiKey: 'controlled-filed-source-key',
            models: ['deepseek-flash']
          })
        ).id
      }),
      originalSource = (await page.evaluate((file) => window.jiwei.sources.importPaths([file]), file)).imported[0],
      base = { conversationId: null, providerId, model: 'deepseek-flash', effort: 'off' as const, web: 'off' as const }
    await waitReady(originalSource.id)
    await route()
    readId = originalSource.id
    const capturing = await begin({
      ...base,
      text: '读取获准资料，把保留要求记入收件箱。',
      scope: { type: 'items', notes: [], sources: [readId] }
    })
    const approval = page.getByTestId('approval-card')
    await expect(approval).toContainText(capturedText)
    await approval.getByRole('button', { name: '允许', exact: true }).click()
    await finish(capturing)
    expect(requests).toHaveLength(3)
    expect(JSON.stringify(requests[1].body)).toContain(original)
    itemIds.push((await page.evaluate(() => window.jiwei.inbox.list())).find((item) => item.text === capturedText)!.id)
    const derivedId = await fileInboxItem(itemIds[0])
    await waitReady(derivedId)
    mode = 'derived-read'
    readId = derivedId
    const derivedTurn = await finish(
      await begin({ ...base, text: '读取刚归档的资料。', scope: { type: 'items', notes: [], sources: [derivedId] } })
    )
    expect(JSON.stringify(requests.filter((entry) => entry.mode === mode))).toContain(capturedText)
    const webItem = await page.evaluate((url) => window.jiwei.inbox.create({ kind: 'clip', text: '网页留存要求', origin: { url } }), webUrl)
    itemIds.push(webItem.id)
    const webId = await fileInboxItem(webItem.id)
    await waitReady(webId)
    expect(webRequests).toEqual(['/captured-page'])
    mode = 'web-read'
    readId = webId
    const webTurn = await finish(
        await begin({ ...base, text: '读取已抓取的网页资料。', scope: { type: 'items', notes: [], sources: [webId] } })
      ),
      before = await inspectSources(),
      beforeInbox = await inspectInbox(),
      beforeHistory = await inspectHistory()
    expect(JSON.stringify(requests.filter((entry) => entry.mode === mode))).toContain(webText)
    expect(
      before.sources.every(
        (source) => source.readable && source.ownerMatches && source.payloadMatches && source.graphMatches && source.inputUrlsMatch
      )
    ).toBe(true)
    expect(
      before.sources[0].graph.dependencies.some(
        (dependency) => dependency.parent.type === 'snapshot' && dependency.parent.rootRef.entityId === originalSource.id
      )
    ).toBe(true)
    expect(before.sources[1].inputUrls).toEqual([webUrl])
    const physical = []
    for (const entityId of sourceIds) {
      const snapshot = await owner<{ readyProjectionIds: string[] } | null>('inspectSemanticPhysical', [
        join(directory, 'data/jiwei.db'),
        { vaultId: before.vaultId, entityType: 'source', entityId }
      ])
      expect(snapshot?.readyProjectionIds.length).toBeGreaterThan(0)
      physical.push(snapshot)
    }
    await app.close()
    app = await launchRagApp(directory, '')
    page = await app.firstWindow()
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await route()
    expect((await inspectSources()).sources).toEqual(before.sources)
    expect((await inspectInbox()).items).toEqual(beforeInbox.items)
    await page.evaluate((id) => window.jiwei.sources.update(id, { aiExcluded: true }), originalSource.id)
    expect((await inspectSources()).sources.map((source) => source.readable)).toEqual([false, true])
    await page.evaluate(async () => {
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({
        browser: { ...settings.browser, aiBlockedSites: [...(settings.browser?.aiBlockedSites ?? []), '127.0.0.1'] }
      })
    })
    expect((await inspectSources()).sources.map((source) => source.readable)).toEqual([false, false])
    for (const [turn, id, nextMode] of [
      [derivedTurn, derivedId, 'derived-revoked'],
      [webTurn, webId, 'web-revoked']
    ] as const) {
      mode = nextMode
      readId = id
      const resumed = await finish(
        await begin({
          ...base,
          conversationId: turn.conversation.id,
          text: '只读取当前获准提供给模型的内容。',
          scope: { type: 'items', notes: [], sources: [] }
        })
      )
      const sent = JSON.stringify(requests.filter((entry) => entry.mode === mode))
      for (const marker of [original, capturedText, webText, reply]) expect(sent).not.toContain(marker)
      const history = await inspectHistory()
      expect(history.messages.find((message) => message.id === resumed.assistantMessageId)?.omissions).toEqual({
        omittedMessages: 1,
        reasonCode: 'EVIDENCE_HISTORY_UNAVAILABLE'
      })
      expect(history.readonly).toBe(true)
      expect(history.changesBefore).toEqual(history.changesAfter)
    }
    const after = await inspectSources(),
      afterInbox = await inspectInbox(),
      afterHistory = await inspectHistory()
    expect(after.sources.map((source) => ({ row: source.row, graph: source.graph, segments: source.segments }))).toEqual(
      before.sources.map((source) => ({ row: source.row, graph: source.graph, segments: source.segments }))
    )
    expect(afterInbox.items.map((item) => item.row)).toEqual(beforeInbox.items.map((item) => item.row))
    expect(afterHistory.messages.slice(0, beforeHistory.messages.length).map((message) => message.content)).toEqual(
      beforeHistory.messages.map((message) => message.content)
    )
    await page.keyboard.press('ControlOrMeta+0')
    await page.getByRole('checkbox', { name: '显示已归档和已忽略' }).check()
    await expect(page.getByTestId('inbox-' + itemIds[0])).toContainText(capturedText)
    await expect(page.getByTestId('inbox-' + itemIds[1])).toContainText('网页留存要求')
    await page.screenshot({ path: join(directory, 'revoked-local-filed-sources.png') })
    for (const observation of [before, beforeInbox, beforeHistory, after, afterInbox, afterHistory]) {
      expect(observation.readonly).toBe(true)
      expect(observation.changesBefore).toEqual(observation.changesAfter)
    }
    expect(sha(readFileSync(file, 'utf8'))).toBe(sha(original))
    expect(requests).toHaveLength(11)
    expect(webRequests).toEqual(['/captured-page'])
    expect(errors).toEqual([])
    writeFileSync(
      join(directory, 'inbox-source-observations.json'),
      JSON.stringify({ before, beforeInbox, beforeHistory, physical, after, afterInbox, afterHistory }, null, 2)
    )
    passed = true
  } finally {
    const sources = await inspectSources().catch(() => ({ observationUnavailable: true })),
      statuses = await page.evaluate((ids) => Promise.all(ids.map((id) => window.jiwei.sources.indexStatus(id))), sourceIds).catch(() => [])
    writeFileSync(join(directory, 'inbox-source-diagnostic.json'), JSON.stringify({ sources, statuses }, null, 2))
    const jobs = await page.evaluate(() => window.jiwei.jobs.list()).catch(() => [])
    writeFileSync(join(directory, 'inbox-source-jobs.json'), JSON.stringify(jobs, null, 2))
    await app.close()
    await new Promise<void>((done) => server.close(() => done()))
    writeFileSync(join(directory, 'inbox-source-requests.json'), JSON.stringify(requests, null, 2))
    writeFileSync(
      join(directory, 'inbox-source-execution.json'),
      JSON.stringify({ passed, requests: requests.length, webRequests, errors, itemIds, sourceIds, messageIds }, null, 2)
    )
  }
})
