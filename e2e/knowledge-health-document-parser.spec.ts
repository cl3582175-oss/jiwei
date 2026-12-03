import { test, expect } from './fixtures/knowledgeHealthApp'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { makePdf } from './fixtures/makePdf'

const componentSource = process.env.JIWEI_DOCUMENT_COMPONENT_SOURCE
const samples: { name: string; path?: string; family: 'document' | 'code'; generatedPdf?: true }[] = [
  { name: 'generated-markdown', family: 'document' },
  { name: 'generated-pdf', family: 'document', generatedPdf: true },
  { name: 'generated-code', family: 'code' },
  ...(process.env.JIWEI_DOCUMENT_LARGE_FIXTURE
    ? [{ name: 'full-frozen-pdf', path: resolve(process.env.JIWEI_DOCUMENT_LARGE_FIXTURE), family: 'document' as const }]
    : [])
]
test.skip(
  process.platform !== 'darwin' || process.arch !== 'arm64' || !componentSource,
  'Requires the explicitly prepared local document components'
)

for (const sample of samples) {
  test(`real bridge retries the registered ${sample.family} producer with terminal partial history and metadata-only durable results: ${sample.name}`, async ({
    health
  }) => {
    test.setTimeout(sample.path ? 780_000 : 240_000)
    const input =
      sample.path ??
      (sample.generatedPdf
        ? health.files.pdf
        : join(health.directory, sample.family === 'code' ? 'source-cst.py' : 'source-merged-header.md'))
    if (sample.generatedPdf)
      await writeFile(
        input,
        makePdf([
          ['Native page frame witness one', 'The first page remains independent.'],
          ['Native page frame witness two', 'The second page keeps its original page identity.'],
          ['Native page frame witness three', 'The final page is retained without a prefix truncation.']
        ])
      )
    if (!sample.path && !sample.generatedPdf)
      await writeFile(
        input,
        sample.family === 'code'
          ? '\ufeff# CODE_E2E_SENTINEL 😀\r\ndef 长函数(value):\r\n' + '    value += 1\r\n'.repeat(360) + '    return value\r\n'
          : '# Inspection\n\n<table><tr><th colspan="2">Limits</th></tr><tr><td>Safe</td><td>12</td></tr></table>\n'
      )
    const originalHash = createHash('sha256')
      .update(await readFile(input))
      .digest('hex')
    const imported = await health.page.evaluate((path) => window.jiwei.sources.importPaths([path]), input)
    expect(imported.imported).toHaveLength(1)
    const source = imported.imported[0]
    await expect
      .poll(() => health.page.evaluate((id) => window.jiwei.segments.list(id).then((rows) => rows.length), source.id), {
        timeout: sample.path ? 30_000 : 5_000
      })
      .toBeGreaterThan(0)
    const helper = join(health.directory, 'document-evidence.cjs')
    const { build } = await import('esbuild')
    await build({
      entryPoints: ['e2e/fixtures/knowledgeHealthDocumentEvidence.ts'],
      outfile: helper,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      alias: { '@shared': join(process.cwd(), 'src/shared') },
      banner: { js: `require = require('node:module').createRequire(${JSON.stringify(join(process.cwd(), 'package.json'))});` }
    })
    const seeded = await health.app.evaluate(
      async ({ app }, { helper, componentSource, sourceId, family }) => {
        const fs = process.getBuiltinModule('fs'),
          path = process.getBuiltinModule('path')
        const config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8'))
        const vault = config.vaults.find((item: { path: string }) => item.path === config.dataDir)
        const dbPath = path.join(config.dataDir, 'jiwei.db')
        const prepared = await process
          .getBuiltinModule('module')
          .createRequire(helper)(helper)
          .prepareDocumentEvidence(dbPath, vault.id, componentSource, sourceId, family)
        return { ...prepared, dbPath }
      },
      { helper, componentSource: resolve(componentSource!), sourceId: source.id, family: sample.family }
    )
    await health.app.evaluate(() => {
      const monitor = process.getBuiltinModule('node:perf_hooks').monitorEventLoopDelay({ resolution: 10 })
      monitor.enable()
      Object.assign(globalThis, { documentE2EMonitor: monitor })
    })
    try {
      await health.page.evaluate((id) => window.jiwei.jobs.retry(id), seeded.id)
      let completion: { status: string; error: string | null } = { status: 'unknown', error: null }
      await expect
        .poll(
          async () => {
            const job = (await health.page.evaluate(() => window.jiwei.jobs.list())).find((job) => job.id === seeded.id)
            completion = { status: job?.status ?? 'unknown', error: job?.error ?? null }
            return ['done', 'failed', 'canceled'].includes(completion.status)
          },
          { timeout: sample.path ? 650_000 : 120_000 }
        )
        .toBe(true)
      const evidence = await health.app.evaluate(
        async (_electron, { helper, seeded }) => {
          return await process.getBuiltinModule('module').createRequire(helper)(helper).inspectDocumentEvidence(seeded.dbPath, seeded.id)
        },
        { helper, seeded }
      )
      // The disposable library is removed after this test. Preserve the actual
      // bounded producer result before asserting success, including a genuine
      // failure receipt; never turn an observer or assertion into that receipt.
      const terminalPath = test.info().outputPath('document-producer-terminal.json')
      await writeFile(
        terminalPath,
        JSON.stringify({ sample: sample.name, sourceHash: originalHash, completion, ...evidence }, null, 2) + '\n',
        { flag: 'wx' }
      )
      await test.info().attach('document-producer-terminal', {
        path: terminalPath,
        contentType: 'application/json'
      })
      expect(completion).toEqual({ status: 'done', error: null })
      expect(evidence.stage).toMatchObject({
        status: 'partial',
        ended_at: expect.any(Number),
        count: null,
        reason_code: sample.family === 'code' ? 'CODE_SOURCE_COVERAGE_UNVERIFIED' : 'DOCUMENT_SOURCE_COVERAGE_UNVERIFIED'
      })
      expect(evidence.proof?.generation).toEqual(expect.any(String))
      expect(evidence.leases).toEqual([])
      expect(evidence.scratch).toEqual([])
      const metadata = JSON.parse(evidence.job.result)
      expect(Object.keys(metadata).sort()).toEqual(
        ['status', 'reasonCode', 'sourceHash', 'artifactHash', 'parserProfileId', 'recipeId', 'nodes', 'units', 'profileHash'].sort()
      )
      expect(metadata).toMatchObject({ status: 'partial', sourceHash: originalHash, parserProfileId: seeded.profileId })
      expect(metadata.nodes).toBeGreaterThan(5)
      expect(evidence.job.result).not.toMatch(/Inspection|Limits|orderedSpans|nativeRefs|artifactBytes|Safe|CODE_E2E_SENTINEL|长函数/)
      expect(
        createHash('sha256')
          .update(await readFile(input))
          .digest('hex')
      ).toBe(originalHash)
    } finally {
      const performance = await health.app.evaluate(() => {
        const monitor = (globalThis as typeof globalThis & { documentE2EMonitor: import('node:perf_hooks').IntervalHistogram })
          .documentE2EMonitor
        monitor.disable()
        const result = { eventLoopMaxMs: monitor.max / 1e6, eventLoopP95Ms: monitor.percentile(95) / 1e6 }
        delete (globalThis as typeof globalThis & { documentE2EMonitor?: unknown }).documentE2EMonitor
        return result
      })
      const performancePath = test.info().outputPath('document-main-performance.json')
      await writeFile(performancePath, JSON.stringify({ sample: sample.name, sourceHash: originalHash, ...performance }, null, 2) + '\n', {
        flag: 'wx'
      })
      await test.info().attach('real-main-event-loop', {
        path: performancePath,
        contentType: 'application/json'
      })
    }
  })
}
