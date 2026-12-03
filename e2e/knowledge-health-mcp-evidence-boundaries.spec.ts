import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import { mkdirSync, mkdtempSync, writeFileSync, readdirSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import * as Y from 'yjs'
import { DOC_FIELD } from '../src/shared/types'
import type { McpClientSecret } from '../src/shared/agent'
import type { inspectDerivedDependencies, inspectFiledSourceDependencies } from './fixtures/knowledgeHealthDependencyEvidence'
import type { inspectAuditRecords, seedLegacyAudit } from './fixtures/auditPrivacyFixture'
import { launchRagApp } from './fixtures/ragApp'
import { navTo } from './fixtures/nav'
import { writeOpenAiCompletion } from './fixtures/openaiResponse'

test('actual MCP stdio metadata, external proposals and fetched sources retain their input boundaries through UI acceptance and restart', async () => {
  test.setTimeout(180000)
  const directory = process.env.JIWEI_TRACE_OUTPUT
      ? resolve(process.env.JIWEI_TRACE_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'rag-mcp-evidence-boundaries-')),
    emptyCache = join(directory, 'empty-cache'),
    helper = join(directory, 'mcp-evidence.cjs'),
    originalTitle = 'MCP_NATIVE_ORIGINAL_NOTE',
    derivedTitle = 'MCP_NATIVE_DERIVED_NOTE',
    derivedBody = 'MCP_NATIVE_DERIVED_BODY_SENTINEL',
    targetTitle = 'MCP native external proposal target',
    externalBody = 'MCP_NATIVE_EXTERNAL_PROPOSAL_SENTINEL',
    sourceTitle = 'MCP_NATIVE_EXTERNAL_SOURCE_TITLE',
    sourceText =
      'MCP_NATIVE_PUBLIC_PAGE_BODY. This actual public page explains a complete local learning workflow and its review procedure. '.repeat(
        20
      ),
    requests: unknown[] = [],
    pages: string[] = [],
    observations: unknown[] = [],
    errors: string[] = []
  const auditSeeds: unknown[] = [],
    auditObservations: unknown[] = [],
    exportsDirectory = join(directory, 'exports')
  mkdirSync(emptyCache, { recursive: true })
  mkdirSync(exportsDirectory, { recursive: true })
  await build({
    stdin: {
      contents:
        "export {inspectDerivedDependencies,inspectFiledSourceDependencies} from './e2e/fixtures/knowledgeHealthDependencyEvidence'; export {seedLegacyAudit,inspectAuditRecords} from './e2e/fixtures/auditPrivacyFixture'",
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
  let step = 0,
    originalId = '',
    derivedId = '',
    targetId = '',
    sourceId = '',
    passed = false
  const server = createServer((request, response) => {
    if (request.url === '/public-page') {
      pages.push(request.url)
      response
        .setHeader('content-type', 'text/html')
        .end('<html><head><title>Actual public MCP page</title></head><body><article><p>' + sourceText + '</p></article></body></html>')
      return
    }
    let raw = ''
    request.on('data', (part) => {
      raw += part
    })
    request.on('end', () => {
      const body = JSON.parse(raw) as { stream?: boolean; tools?: unknown[] }
      requests.push(body)
      let call: { name: string; input: unknown } | null = null
      if (body.tools?.length) {
        step++
        if (step === 1) call = { name: 'note_read', input: { noteId: originalId } }
        else if (step === 2)
          call = { name: 'note_create', input: { title: derivedTitle, rows: [{ cue: 'Actual generated question', body: derivedBody }] } }
      }
      writeOpenAiCompletion(
        response,
        {
          id: 'controlled-mcp-native-' + requests.length,
          object: 'chat.completion',
          created: 1,
          model: 'deepseek-flash',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: call ? null : 'The requested local note is ready for review.',
                ...(call
                  ? {
                      tool_calls: [
                        {
                          id: 'mcp-native-call-' + requests.length,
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
  const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    previousCache = process.env.JIWEI_TEST_MODEL_CACHE_ROOT,
    previousNetwork = process.env.JIWEI_TEST_NETWORK,
    previousExport = process.env.JIWEI_EXPORT_DIR
  process.env.JIWEI_TEST_MODEL_CACHE_ROOT = emptyCache
  process.env.JIWEI_TEST_NETWORK = '1'
  process.env.JIWEI_EXPORT_DIR = exportsDirectory
  let app = await launchRagApp(directory),
    page = await app.firstWindow(),
    mcp: Client | undefined
  const route = () =>
      app.evaluate(
        ({ session }, endpoint) =>
          session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://api.deepseek.com/v1/*'] }, (details, callback) =>
            callback({ redirectURL: details.url.replace('https://api.deepseek.com/v1', endpoint + '/v1') })
          ),
        endpoint
      ),
    owner = <T>(operation: string, args: unknown[]): Promise<T> =>
      app.evaluate(
        (_electron, input) => {
          const probe = process.getBuiltinModule('module').createRequire(input.helper)(input.helper)
          return probe[input.operation](...input.args)
        },
        { helper, operation, args }
      ),
    notes = () =>
      owner<ReturnType<typeof inspectDerivedDependencies>>('inspectDerivedDependencies', [
        directory,
        [originalId, derivedId, targetId].filter(Boolean),
        []
      ]),
    source = () => owner<ReturnType<typeof inspectFiledSourceDependencies>>('inspectFiledSourceDependencies', [directory, [sourceId]]),
    connect = async (secret: McpClientSecret) => {
      const config = JSON.parse(secret.configs.find((c) => c.id === 'claude-desktop')!.text).mcpServers.jiwei as {
          command: string
          args: string[]
          env: Record<string, string>
        },
        client = new Client({ name: 'Native MCP boundary fixture', version: '1' })
      await client.connect(
        new StdioClientTransport({
          command: config.command,
          args: config.args,
          env: { ...config.env, PATH: process.env.PATH ?? '' },
          stderr: 'pipe'
        })
      )
      return client
    }
  try {
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await route()
    const providerId = await page.evaluate(async () => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      const p = await window.jiwei.providers.save({
        kind: 'deepseek',
        name: 'Controlled MCP boundary ancestry',
        baseUrl: 'https://api.deepseek.com/v1',
        apiKey: 'controlled-mcp-boundary-key',
        models: ['deepseek-flash']
      })
      return p.id
    })
    originalId = (await page.evaluate((title) => window.jiwei.notes.create({ title }), originalTitle)).id
    const doc = new Y.Doc()
    try {
      Y.applyUpdate(doc, Uint8Array.from(await page.evaluate(async (id) => [...(await window.jiwei.notes.loadDoc(id))], originalId)))
      const vector = Y.encodeStateVector(doc),
        row = doc.getXmlFragment(DOC_FIELD).toArray()[0] as Y.XmlElement,
        column = row.toArray().find((n) => n instanceof Y.XmlElement && n.nodeName === 'cornellBody') as Y.XmlElement,
        p = column.toArray()[0] as Y.XmlElement,
        text = new Y.XmlText()
      text.insert(0, 'Actual original content behind the derived MCP note.')
      p.insert(0, [text])
      await page.evaluate(({ id, update }) => window.jiwei.notes.pushUpdate(id, Uint8Array.from(update)), {
        id: originalId,
        update: [...Y.encodeStateAsUpdate(doc, vector)]
      })
    } finally {
      doc.destroy()
    }
    const turn = await page.evaluate((input) => window.jiwei.chat.send(input), {
      conversationId: null,
      providerId,
      model: 'deepseek-flash',
      effort: 'off' as const,
      web: 'off' as const,
      scope: { type: 'all' as const },
      text: 'Read this note and create the requested derived note.',
      context: { targets: [], noteId: originalId }
    })
    await navTo(page, /积微助手/)
    await page.locator(`[data-conversation-id="${turn.conversation.id}"] button[data-sidebar-row]`).click()
    await page.getByRole('button', { name: '允许', exact: true }).last().click()
    await expect
      .poll(
        async () =>
          (await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).find((m) => m.id === turn.assistantMessageId)
            ?.status,
        { timeout: 60000 }
      )
      .toBe('done')
    derivedId = (await page.evaluate((title) => window.jiwei.notes.list({ search: title }), derivedTitle))[0].id
    await navTo(page, /笔记/)
    await page.keyboard.press('ControlOrMeta+n')
    await page.getByPlaceholder('笔记标题').fill(targetTitle)
    await page.keyboard.press('Enter')
    await expect.poll(async () => (await page.evaluate((title) => window.jiwei.notes.list({ search: title }), targetTitle)).length).toBe(1)
    targetId = (await page.evaluate((title) => window.jiwei.notes.list({ search: title }), targetTitle))[0].id
    const reserve = createServer()
    await new Promise<void>((done) => reserve.listen(0, '127.0.0.1', done))
    const port = (reserve.address() as { port: number }).port
    await new Promise<void>((done) => reserve.close(() => done()))
    await page.evaluate((port) => window.jiwei.settings.set({ mcpServe: { enabled: true, port } }), port)
    await expect.poll(async () => (await page.evaluate(() => window.jiwei.mcp.serveStatus())).listening).toBe(true)
    const secret = await page.evaluate(() => window.jiwei.mcp.createClient({ name: 'Native MCP provenance client', access: 'propose' }))
    mcp = await connect(secret)
    const admitted = await mcp.listResources(),
      prompts = await mcp.listPrompts(),
      promptName = prompts.prompts[0].name
    expect(JSON.stringify(admitted)).toContain(derivedTitle)
    const actualResource = await mcp.readResource({ uri: 'jiwei://note/' + derivedId })
    expect(JSON.stringify(actualResource)).toContain(derivedBody)
    const initialAudit = await page.evaluate(() => window.jiwei.agent.audit({ limit: 1000 }))
    expect(initialAudit.length).toBeGreaterThan(0)
    expect(JSON.stringify(initialAudit)).not.toContain(derivedTitle)
    expect(JSON.stringify(initialAudit)).not.toContain(derivedBody)
    expect(initialAudit.every((entry) => entry.payloadState === 'safe')).toBe(true)
    const legacyAudit = await owner<ReturnType<typeof seedLegacyAudit>>('seedLegacyAudit', [
      directory,
      derivedId,
      secret.client.id,
      JSON.stringify(actualResource)
    ])
    auditSeeds.push(legacyAudit)
    const legacyRaw = await owner<ReturnType<typeof inspectAuditRecords>>('inspectAuditRecords', [directory])
    expect(legacyRaw.rows.find((entry) => entry.id === legacyAudit.id)?.detail).toContain(derivedBody)
    auditObservations.push(legacyRaw)
    await page.evaluate((id) => window.jiwei.notes.update(id, { aiExcluded: true }), originalId)
    const restricted = await mcp.listResources(),
      restrictedList = await mcp.callTool({ name: 'list_notes', arguments: { limit: 1 } })
    expect(JSON.stringify(restricted)).not.toContain(derivedTitle)
    expect(JSON.stringify(restricted)).not.toContain(originalTitle)
    expect(JSON.stringify(restrictedList)).toContain(targetTitle)
    await expect(mcp.readResource({ uri: 'jiwei://note/' + derivedId })).rejects.toThrow()
    observations.push({ admitted, restricted, restrictedList, notes: await notes() })
    await page.evaluate((id) => window.jiwei.notes.update(id, { aiExcluded: false }), originalId)
    expect(JSON.stringify(await mcp.listResources())).toContain(derivedTitle)
    const proposal = await mcp.callTool({
      name: 'propose_note_edit',
      arguments: {
        noteId: targetId,
        title: 'Native external MCP proposal',
        rows: [{ cue: 'External generated question', body: externalBody }]
      }
    })
    expect(proposal.isError).not.toBe(true)
    await expect(page.getByText('Native external MCP proposal', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: '全部接受', exact: true }).click()
    await expect(page.locator('.cornell-doc')).toContainText(externalBody)
    await expect
      .poll(async () =>
        (await notes()).notes
          .find((n) => n.id === targetId)
          ?.paragraphs.map((p) => p.text)
          .join('\n')
      )
      .toContain(externalBody)
    const accepted = await notes()
    expect(accepted.notes.find((n) => n.id === targetId)?.usable).toBe(false)
    expect(accepted.notes.find((n) => n.id === targetId)?.graphs.some((g) => g.completeness === 'legacy_unknown')).toBe(true)
    expect(JSON.stringify(await mcp.listResources())).not.toContain(targetTitle)
    await page.screenshot({ path: join(directory, 'accepted-external-mcp-proposal.png') })
    const added = await mcp.callTool({ name: 'add_source', arguments: { url: endpoint + '/public-page', title: sourceTitle } })
    expect(added.isError).not.toBe(true)
    sourceId = (await page.evaluate((title) => window.jiwei.sources.list({ search: title }), sourceTitle))[0].id
    await expect
      .poll(
        async () => (await source()).sources[0].segments.some((s) => (s as { text: string }).text.includes('MCP_NATIVE_PUBLIC_PAGE_BODY')),
        { timeout: 45000 }
      )
      .toBe(true)
    const filed = await source()
    expect(filed.sources[0]).toMatchObject({
      ownerMatches: true,
      payloadMatches: true,
      graphMatches: true,
      inputUrlsMatch: true,
      readable: false,
      graph: { completeness: 'legacy_unknown' }
    })
    expect(filed.sources[0].inputUrls).toContain(endpoint + '/public-page')
    expect(JSON.stringify(await mcp.listResources())).not.toContain(sourceTitle)
    expect((await mcp.callTool({ name: 'read_source', arguments: { sourceId } })).isError).toBe(true)
    observations.push({ accepted, filed, added, proposal })
    await mcp.close()
    mcp = undefined
    await app.close()
    app = await launchRagApp(directory)
    page = await app.firstWindow()
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await expect.poll(async () => (await page.evaluate(() => window.jiwei.mcp.serveStatus())).listening).toBe(true)
    mcp = await connect(secret)
    const reopenedNotes = await notes(),
      reopenedSource = await source(),
      listed = await mcp.listResources()
    expect(reopenedNotes.notes.find((n) => n.id === targetId)?.stateHash).toBe(accepted.notes.find((n) => n.id === targetId)?.stateHash)
    expect(reopenedNotes.notes.find((n) => n.id === targetId)?.usable).toBe(false)
    expect(reopenedSource.sources[0].graph.completeness).toBe('legacy_unknown')
    expect(JSON.stringify(listed)).not.toContain(targetTitle)
    expect(JSON.stringify(listed)).not.toContain(sourceTitle)
    expect(JSON.stringify(listed)).toContain(derivedTitle)
    await page.evaluate((id) => window.jiwei.mcp.updateClient(id, { enabled: false }), secret.client.id)
    await expect(mcp.listResources()).rejects.toThrow('MCP_CLIENT_UNAVAILABLE')
    await expect(mcp.getPrompt({ name: promptName })).rejects.toThrow('MCP_CLIENT_UNAVAILABLE')
    await expect(mcp.listPrompts()).rejects.toThrow('MCP_CLIENT_UNAVAILABLE')
    await navTo(page, /笔记/)
    await page.locator(`[data-note-id="${targetId}"]`).click()
    await expect(page.locator('.cornell-doc')).toContainText(externalBody)
    await page.screenshot({ path: join(directory, 'retained-local-external-mcp-note.png') })
    observations.push({ reopenedNotes, reopenedSource, listed })
    for (const observed of [accepted, filed, reopenedNotes, reopenedSource]) {
      expect(observed.readonly).toBe(true)
      expect(observed.changesBefore).toEqual(observed.changesAfter)
    }
    const restartedAudit = await page.evaluate(() => window.jiwei.agent.audit({ limit: 1000 }))
    expect(restartedAudit.find((entry) => entry.id === legacyAudit.id)).toMatchObject({
      payloadState: 'legacy',
      detail: null,
      safeEvent: null
    })
    expect(JSON.stringify(restartedAudit)).not.toContain(derivedTitle)
    expect(JSON.stringify(restartedAudit)).not.toContain(derivedBody)
    expect(JSON.stringify(restartedAudit)).not.toContain(externalBody)
    await page.keyboard.press('ControlOrMeta+,')
    await page.getByRole('tab', { name: '费用与权限', exact: true }).click()
    const auditSection = page.locator('section').filter({ has: page.getByRole('heading', { name: '最近做了什么', exact: true }) })
    await expect(auditSection.getByTestId('audit-legacy')).toContainText('旧版记录')
    await expect(auditSection.getByTestId('audit-row').filter({ hasText: derivedTitle })).toHaveCount(0)
    await auditSection.getByRole('button', { name: '导出', exact: true }).click()
    await expect.poll(() => readdirSync(exportsDirectory).filter((name) => name.endsWith('.json')).length).toBe(1)
    const exported = readFileSync(
      join(
        exportsDirectory,
        readdirSync(exportsDirectory).find((name) => name.endsWith('.json'))!
      ),
      'utf8'
    )
    expect(exported).not.toContain(derivedTitle)
    expect(exported).not.toContain(derivedBody)
    expect(exported).not.toContain(externalBody)
    expect(JSON.parse(exported).find((entry: { id: string }) => entry.id === legacyAudit.id)).toMatchObject({
      payloadState: 'legacy',
      detail: null
    })
    const retainedAudit = await owner<ReturnType<typeof inspectAuditRecords>>('inspectAuditRecords', [directory])
    auditObservations.push(retainedAudit)
    expect(retainedAudit.rows.find((entry) => entry.id === legacyAudit.id)?.rawHash).toBe(legacyAudit.rawHash)
    await auditSection.getByTestId('audit-legacy').scrollIntoViewIfNeeded()
    await page.screenshot({ path: join(directory, 'safe-audit-and-legacy.png') })
    await auditSection.getByRole('button', { name: '清除记录', exact: true }).click()
    await page.getByRole('alertdialog').getByRole('button', { name: '清除记录', exact: true }).click()
    await expect.poll(async () => (await page.evaluate(() => window.jiwei.agent.audit({}))).length).toBe(0)
    const clearedAudit = await owner<ReturnType<typeof inspectAuditRecords>>('inspectAuditRecords', [directory])
    auditObservations.push(clearedAudit)
    expect(clearedAudit.rows).toEqual([])
    expect(clearedAudit.detachedPayloads).toEqual({ n: 0 })
    for (const observed of [legacyRaw, retainedAudit, clearedAudit]) {
      expect(observed.readonly).toBe(true)
      expect(observed.changesBefore).toEqual(observed.changesAfter)
    }
    expect(errors).toEqual([])
    expect(pages).toEqual(['/public-page'])
    passed = true
  } finally {
    writeFileSync(join(directory, 'requests.json'), JSON.stringify(requests, null, 2))
    writeFileSync(join(directory, 'observations.json'), JSON.stringify(observations, null, 2))
    writeFileSync(join(directory, 'audit-observations.json'), JSON.stringify(auditObservations, null, 2))
    writeFileSync(join(directory, 'audit-fixture-seeds.json'), JSON.stringify(auditSeeds, null, 2))
    writeFileSync(
      join(directory, 'summary.json'),
      JSON.stringify(
        {
          passed,
          modelHttpRequests: requests.length,
          sourceHttpRequests: pages,
          errors,
          actualStdioBridge: true,
          realProviderAcceptance: false
        },
        null,
        2
      )
    )
    if (!passed) await page.screenshot({ path: join(directory, 'failure.png') }).catch(() => {})
    await mcp?.close().catch(() => {})
    await app.close().catch(() => {})
    await new Promise<void>((done) => {
      server.close(() => done())
      server.closeAllConnections()
    })
    if (previousCache === undefined) delete process.env.JIWEI_TEST_MODEL_CACHE_ROOT
    else process.env.JIWEI_TEST_MODEL_CACHE_ROOT = previousCache
    if (previousNetwork === undefined) delete process.env.JIWEI_TEST_NETWORK
    else process.env.JIWEI_TEST_NETWORK = previousNetwork
    if (previousExport === undefined) delete process.env.JIWEI_EXPORT_DIR
    else process.env.JIWEI_EXPORT_DIR = previousExport
  }
})
