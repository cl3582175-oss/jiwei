import { test, expect } from './fixtures/knowledgeHealthApp'
import { projectionEmbeddingFixture } from './fixtures/knowledgeHealthAssets'
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tableProjectionWorkbook } from './fixtures/knowledgeHealthTables'
import type { inspectProjectionEvidence } from './fixtures/knowledgeHealthProjectionEvidence'
import type { TableLifecycleFault, inspectTableLifecycle } from './fixtures/knowledgeHealthTableLifecycle'

test.skip(!projectionEmbeddingFixture(), 'Requires existing named local model resources, no download or quality claim')

// Removing snapshot cleanup/read-only mode or the post-parser source/profile
// guard must fail these real queue cases before any source encoding can occur.
for (const fault of [null, 'source-aba', 'profile-drift', 'worker-aba'] as const satisfies readonly TableLifecycleFault[]) {
  test(`table snapshot lifecycle with ${fault ?? 'successful encoding'}`, async ({ health }) => {
    test.setTimeout(180_000)
    const helper = join(health.directory, 'table-lifecycle-owner.cjs')
    await build({
      entryPoints: ['e2e/fixtures/knowledgeHealthTableLifecycle.ts'],
      outfile: helper,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      alias: { '@shared': join(process.cwd(), 'src/shared') },
      banner: { js: `require = require('node:module').createRequire(${JSON.stringify(join(process.cwd(), 'package.json'))});` }
    })
    const location = await health.app.evaluate((_electron, helper) => {
      const owner = process.getBuiltinModule('module').createRequire(helper)(helper),
        location = owner.projectionLocation()
      owner.suppressIncidentalIndexing(location.dbPath)
      owner.observeTableLifecycle(location.dbPath)
      return location as { dbPath: string; vaultId: string }
    }, helper)
    const input = join(health.directory, 'lifecycle.xlsx'),
      bytes = await tableProjectionWorkbook(),
      sourceHash = createHash('sha256').update(bytes).digest('hex')
    await writeFile(input, bytes)
    const imported = await health.page.evaluate((file) => window.jiwei.sources.importPaths([file]), input)
    expect(imported.imported).toHaveLength(1)
    const source = imported.imported[0]
    await expect
      .poll(
        () =>
          health.app.evaluate(
            (_electron, p) =>
              process.getBuiltinModule('module').createRequire(p.helper)(p.helper).pendingSourceProjectionJobs(p.dbPath, p.id),
            { helper, ...location, id: source.id }
          ),
        { timeout: 30_000 }
      )
      .toEqual([])
    const prepared = await health.app.evaluate(
      async (_electron, p) =>
        process
          .getBuiltinModule('module')
          .createRequire(p.helper)(p.helper)
          .prepareProjectionEvidence(p.directory, p.dbPath, p.vaultId, p.id, false, 'table'),
      { helper, directory: health.directory, ...location, id: source.id }
    )
    const inspect = (): Promise<ReturnType<typeof inspectProjectionEvidence>> =>
      health.app.evaluate(
        (_electron, p) => process.getBuiltinModule('module').createRequire(p.helper)(p.helper).inspectProjectionEvidence(p.dbPath, p.jobId),
        { helper, ...location, jobId: prepared.jobId }
      )
    const before = await inspect()
    await health.app.evaluate(
      (_electron, p) => {
        const owner = process.getBuiltinModule('module').createRequire(p.helper)(p.helper)
        owner.observeProjectionWire(p.dbPath, p.id, null, undefined, 'table')
        owner.armTableLifecycle(p.id, p.fault)
      },
      { helper, ...location, id: source.id, fault }
    )
    try {
      await health.page.evaluate((id) => window.jiwei.jobs.retry(id), prepared.jobId)
      await expect.poll(async () => ['done', 'failed'].includes((await inspect()).job.status), { timeout: 120_000 }).toBe(true)
      const result = await inspect(),
        lifecycle: ReturnType<typeof inspectTableLifecycle> = await health.app.evaluate(
          (_electron, helper) => process.getBuiltinModule('module').createRequire(helper)(helper).inspectTableLifecycle(),
          helper
        )
      await writeFile(
        test.info().outputPath('table-lifecycle-observation.json'),
        JSON.stringify({ fault, sourceHash, lifecycle, job: result.job, counts: result.wire.tokens }, null, 2),
        { mode: 0o600, flag: 'wx' }
      )
      expect(lifecycle.error).toBeNull()
      expect(lifecycle.applied).toBe(fault !== null)
      expect(lifecycle.snapshots).toHaveLength(1)
      expect(lifecycle.snapshots[0]).toMatchObject({
        task: 'parseXlsx',
        hash: sourceHash,
        bytes: bytes.length,
        mode: 0o400,
        terminal: true,
        ownedDirectory: true,
        filePresent: false,
        directoryPresent: false
      })
      expect(result.job.status, result.job.error ?? 'actual table lifecycle result').toBe(fault ? 'failed' : 'done')
      expect(result.writes).toEqual(before.writes)
      expect(result.wire.remote).toBe(0)
      if (fault) {
        expect(result.job.error).toBe(fault === 'worker-aba' ? 'WORKER_BUILD_CHANGED' : 'STALE_INPUT')
        expect(result.job.result).toBeNull()
        expect(result.wire.tokens).toHaveLength(fault === 'worker-aba' ? 1 : 0)
        expect(result.wire.embeddings).toEqual([])
        if (fault === 'worker-aba') {
          expect(lifecycle.buildHashBefore).toMatch(/^[a-f0-9]{64}$/)
          expect(lifecycle.buildHashAfter).toBe(lifecycle.buildHashBefore)
        }
      } else expect(result.wire.embeddings.length).toBeGreaterThan(0)
      expect(
        createHash('sha256')
          .update(await readFile(input))
          .digest('hex')
      ).toBe(sourceHash)
      await writeFile(
        test.info().outputPath('table-lifecycle-receipt.json'),
        JSON.stringify(
          {
            material: 'generated OOXML lifecycle engineering input, not human gold',
            fault,
            sourceHash,
            lifecycle,
            job: result.job,
            counts: result.wire.tokens,
            embeddings: result.wire.embeddings.map(({ text: _text, ...metadata }) => metadata),
            writesBefore: before.writes,
            writesAfter: result.writes,
            remote: result.wire.remote,
            originalUnchanged: true
          },
          null,
          2
        ),
        { mode: 0o600, flag: 'wx' }
      )
    } finally {
      await health.app.evaluate((_electron, helper) => {
        const owner = process.getBuiltinModule('module').createRequire(helper)(helper)
        owner.stopTableLifecycle()
        owner.stopProjectionWire()
      }, helper)
    }
  })
}
