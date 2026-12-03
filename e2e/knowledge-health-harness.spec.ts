import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { aiTools, eachCapability, knowledgeHealthCapabilities } from '../src/shared/capabilities'
import { test, expect } from './fixtures/knowledgeHealthApp'
import { realManifestPath } from './fixtures/externalResourcePaths'
import { stagePrivateHealthFile } from './fixtures/knowledgeHealthAssets'

test('real Electron paths, generated bridge and deterministic source ingestion', async ({ health }, testInfo) => {
  await testInfo.attach('generated-fixture-manifest', {
    body: JSON.stringify(health.formats.manifest, null, 2),
    contentType: 'application/json'
  })
  const paths = await health.app.evaluate(({ app }) => ({ userData: app.getPath('userData'), appData: app.getPath('appData') }))
  expect(paths).toEqual({ userData: health.directory, appData: join(health.directory, 'model-appdata') })
  const methods = await health.page.evaluate(() =>
    Object.entries(window.jiwei).flatMap(([ns, methods]) => Object.keys(methods).map((method) => `${ns}.${method}`))
  )
  expect(methods.sort()).toEqual(
    eachCapability()
      .map(([ns, method]) => `${ns}.${method}`)
      .sort()
  )
  for (const path of [
    health.files.markdown,
    health.files.pdf,
    health.formats.files['中文表格.docx'],
    health.formats.files['boundary.xlsx']
  ]) {
    const result = await health.page.evaluate((file) => window.jiwei.sources.importPaths([file]), path)
    expect(result.imported).toHaveLength(1)
    try {
      await expect
        .poll(() => health.page.evaluate((id) => window.jiwei.segments.list(id).then((items) => items.length), result.imported[0].id))
        .toBeGreaterThan(0)
    } finally {
      const diagnostic = await health.page.evaluate(
        async (id) => ({
          segments: (await window.jiwei.segments.list(id)).length,
          jobs: (await window.jiwei.jobs.list())
            .filter((job) => job.key?.includes(id))
            .map((job) => ({ kind: job.kind, status: job.status, attempts: job.attempts, error: job.error }))
        }),
        result.imported[0].id
      )
      const file = join(health.directory, 'jiwei-config.json')
      const cfg = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}
      const boot = { configExists: existsSync(file), vaultCount: cfg.vaults?.length ?? 0, hasDataDir: !!cfg.dataDir }
      await testInfo.attach('generated-ingestion-state', { body: JSON.stringify({ ...diagnostic, boot }), contentType: 'application/json' })
      console.log('Generated ingestion state:', JSON.stringify({ ...diagnostic, boot }))
    }
    const persisted = await health.page.evaluate(() => window.jiwei.sources.list({}))
    expect(persisted.some((source) => source.id === result.imported[0].id)).toBe(true)
  }
})

test('health metadata remains absent from AI and live MCP tool catalogs', async ({ health }) => {
  for (const definition of Object.values(knowledgeHealthCapabilities)) expect('ai' in definition).toBe(false)
  expect(aiTools().filter((tool) => /^knowledgeHealth_/.test(tool.name))).toEqual([])
  // Allocate an available loopback port; production MCP listener still owns the actual bind.
  const reservation = createServer()
  await new Promise<void>((resolve, reject) => {
    reservation.once('error', reject)
    reservation.listen(0, '127.0.0.1', resolve)
  })
  const address = reservation.address()
  if (!address || typeof address === 'string') throw new Error('No loopback port')
  const port = address.port
  await new Promise<void>((resolve, reject) => reservation.close((error) => (error ? reject(error) : resolve())))
  const client = new Client({ name: 'health-harness', version: '1' })
  try {
    await health.page.evaluate((port) => window.jiwei.settings.set({ mcpServe: { enabled: true, port } }), port)
    await expect.poll(() => health.page.evaluate(() => window.jiwei.mcp.serveStatus().then((s) => s.listening))).toBe(true)
    const secret = await health.page.evaluate(() => window.jiwei.mcp.createClient({ name: 'isolated-health-harness', access: 'read' }))
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${secret.token}` } }
      })
    )
    const names = (await client.listTools()).tools.map((tool) => tool.name)
    expect(names).toContain('read_source')
    expect(names.filter((name) => /health|publish|repair|revision|patch|rollback/i.test(name))).toEqual([])
    const hidden = await health.page.evaluate(async (path) => {
      const source = (await window.jiwei.sources.importPaths([path])).imported[0]
      await window.jiwei.sources.update(source.id, { aiExcluded: true })
      return { id: source.id, title: source.title }
    }, health.files.markdown)
    const denied = await client.callTool({ name: 'read_source', arguments: { sourceId: hidden.id } })
    expect(denied.isError).toBe(true)
    expect(JSON.stringify(denied)).not.toContain(hidden.title)
  } finally {
    await client.close()
    await health.page.evaluate((port) => window.jiwei.settings.set({ mcpServe: { enabled: false, port } }), port)
  }
})

// Separate opt-in acceptance command: --grep 'authorized real'. Missing assets fail, never skip.
if (process.env.JIWEI_HEALTH_REAL_ACCEPTANCE === '1') {
  test('authorized real source passes normal bridge and parser', async ({ health }, testInfo) => {
    test.setTimeout(120_000)
    const index = Number(process.env.JIWEI_HEALTH_REAL_INDEX ?? '0')
    if (!Number.isSafeInteger(index) || index < 0) throw new Error('Invalid JIWEI_HEALTH_REAL_INDEX')
    const file = await stagePrivateHealthFile(health.directory, realManifestPath(), index)
    const result = await health.page.evaluate((path) => window.jiwei.sources.importPaths([path]), file)
    expect(result.imported.length).toBe(1)
    try {
      await expect
        .poll(() => health.page.evaluate((id) => window.jiwei.segments.list(id).then((items) => items.length), result.imported[0].id), {
          timeout: 90_000
        })
        .toBeGreaterThan(0)
    } finally {
      const diagnostic = await health.page.evaluate(
        async (id) => ({
          segments: (await window.jiwei.segments.list(id)).length,
          recognition: await window.jiwei.recognition.source(id),
          jobs: (await window.jiwei.jobs.list())
            .filter((job) => job.key?.includes(id))
            .map((job) => ({
              kind: job.kind,
              status: job.status,
              progress: job.progress,
              attempts: job.attempts,
              hasError: Boolean(job.error),
              waiting: job.waiting
            }))
        }),
        result.imported[0].id
      )
      await testInfo.attach('private-source-diagnostic', {
        body: JSON.stringify({ manifestIndex: index, ...diagnostic }, null, 2),
        contentType: 'application/json'
      })
      console.log('Private acceptance diagnostic (no source content):', JSON.stringify({ manifestIndex: index, ...diagnostic }))
    }
  })
}
