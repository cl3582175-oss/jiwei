import { test, expect } from './fixtures/knowledgeHealthApp'
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { readFile, writeFile, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { projectionEmbeddingFixture, stageVerifiedHealthFile } from './fixtures/knowledgeHealthAssets'
import { realManifestPath } from './fixtures/externalResourcePaths'
import { skipWithoutRealManifest } from './fixtures/externalResources'
import type { ProjectionFault } from './fixtures/knowledgeHealthProjectionEvidence'

const componentSource = process.env.JIWEI_DOCUMENT_COMPONENT_SOURCE
const realManifest = realManifestPath()
test.skip(!projectionEmbeddingFixture() || !componentSource, 'Requires explicitly prepared document resources and named local GGUF')
const samples: { name: string; family: 'document' | 'code'; fault: ProjectionFault; path?: string }[] = [
  { name: 'complete-markdown', family: 'document', fault: null },
  { name: 'revoked-markdown', family: 'document', fault: 'revoke' },
  { name: 'changed-recipe-markdown', family: 'document', fault: 'recipe' },
  { name: 'canceled-markdown', family: 'document', fault: 'cancel' },
  { name: 'complete-cst', family: 'code', fault: null },
  ...(process.env.JIWEI_DOCUMENT_LARGE_FIXTURE
    ? [{ name: 'full-frozen-pdf', family: 'document' as const, fault: null, path: resolve(process.env.JIWEI_DOCUMENT_LARGE_FIXTURE) }]
    : [])
]
for (const sample of samples) {
  test(`registered complete document projections: ${sample.name}`, async ({ health }) => {
    test.setTimeout(sample.path ? 1_800_000 : 240_000)
    if (sample.path) skipWithoutRealManifest(realManifest)
    const helper = join(health.directory, 'document-projection-owner.cjs')
    await build({
      entryPoints: ['e2e/fixtures/knowledgeHealthProjectionEvidence.ts'],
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
      return location as { dbPath: string; vaultId: string }
    }, helper)
    const body =
        'FIRST_DOCUMENT_FACT。' + '完整条件😀。'.repeat(1600) + 'MIDDLE_DOCUMENT_FACT。' + '完整例外。'.repeat(1600) + 'LAST_DOCUMENT_FACT',
      code = '# CST original 😀\r\ndef rule(value):\r\n' + '    value += 1\r\n'.repeat(2200) + '    return value\r\n',
      staged = sample.path ? await stageVerifiedHealthFile(health.directory, realManifest, sample.path) : undefined,
      input = staged?.path ?? join(health.directory, sample.family === 'code' ? 'Document projection.py' : 'Document projection.md')
    if (!sample.path) await writeFile(input, sample.family === 'code' ? code : body)
    const bytes = await readFile(input),
      beforeStat = await stat(input, { bigint: true }),
      sourceHash = createHash('sha256').update(bytes).digest('hex')
    if (staged) expect(sourceHash).toBe(staged.sha256)
    const imported = await health.page.evaluate((path) => window.jiwei.sources.importPaths([path]), input)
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
        { timeout: sample.path ? 90_000 : 30_000 }
      )
      .toEqual([])
    const prepared = await health.app.evaluate(
      async (_electron, p) =>
        process
          .getBuiltinModule('module')
          .createRequire(p.helper)(p.helper)
          .prepareProjectionEvidence(p.directory, p.dbPath, p.vaultId, p.id, false, p.family, p.componentSource),
      { helper, directory: health.directory, ...location, id: source.id, family: sample.family, componentSource: resolve(componentSource!) }
    )
    const inspect = () =>
      health.app.evaluate(
        (_electron, p) => process.getBuiltinModule('module').createRequire(p.helper)(p.helper).inspectProjectionEvidence(p.dbPath, p.jobId),
        { helper, ...location, jobId: prepared.jobId }
      )
    const before = await inspect()
    await health.app.evaluate(
      (_electron, p) => {
        process
          .getBuiltinModule('module')
          .createRequire(p.helper)(p.helper)
          .observeProjectionWire(p.dbPath, p.id, p.fault, undefined, p.family)
        const monitor = process.getBuiltinModule('perf_hooks').monitorEventLoopDelay({ resolution: 10 }),
          start = performance.now(),
          rssBefore = process.memoryUsage().rss
        monitor.enable()
        const state = {
          monitor,
          start,
          rssBefore,
          rssSamplePeak: rssBefore,
          timer: undefined as ReturnType<typeof setInterval> | undefined
        }
        state.timer = setInterval(() => {
          state.rssSamplePeak = Math.max(state.rssSamplePeak, process.memoryUsage().rss)
        }, 20)
        Object.assign(globalThis, { documentProjectionPerformance: state })
      },
      { helper, ...location, id: source.id, fault: sample.fault, family: sample.family }
    )
    const stopMeasurement = () =>
      health.app.evaluate((_electron, helper) => {
        process.getBuiltinModule('module').createRequire(helper)(helper).stopProjectionWire()
        const target = globalThis as typeof globalThis & {
            documentProjectionPerformance?: {
              monitor: import('node:perf_hooks').IntervalHistogram
              start: number
              rssBefore: number
              rssSamplePeak: number
              timer?: ReturnType<typeof setInterval>
            }
          },
          state = target.documentProjectionPerformance!
        clearInterval(state.timer)
        state.monitor.disable()
        const result = {
          wallMs: performance.now() - state.start,
          eventLoopMaxMs: state.monitor.max / 1e6,
          eventLoopP95Ms: state.monitor.percentile(95) / 1e6,
          rssBefore: state.rssBefore,
          rssAfter: process.memoryUsage().rss,
          rssSamplePeak: state.rssSamplePeak,
          processLifetimeMaxRSSBytes: process.resourceUsage().maxRSS * 1024,
          rssSamplingMs: 20
        }
        delete target.documentProjectionPerformance
        return result
      }, helper)
    let measured: unknown
    try {
      if (process.env.JIWEI_DOCUMENT_CPU_PROFILE === '1')
        await health.app.evaluate(async () => {
          const inspector = process.getBuiltinModule('inspector'),
            session = new inspector.Session()
          session.connect()
          Object.assign(globalThis, { documentProjectionCpuProfiler: session })
          await new Promise<void>((resolve, reject) => session.post('Profiler.enable', (error) => (error ? reject(error) : resolve())))
          await new Promise<void>((resolve, reject) => session.post('Profiler.start', (error) => (error ? reject(error) : resolve())))
        })
      await health.page.evaluate((id) => window.jiwei.jobs.retry(id), prepared.jobId)
      if (sample.fault === 'cancel') {
        await expect.poll(async () => (await inspect()).wire.paused, { timeout: 120_000 }).toBe(true)
        await health.page.evaluate((id) => window.jiwei.jobs.cancel(id), prepared.jobId)
        await health.app.evaluate(
          (_electron, helper) => process.getBuiltinModule('module').createRequire(helper)(helper).releaseProjectionWire(),
          helper
        )
      }
      await expect
        .poll(
          () =>
            health.page.evaluate(async (id) => {
              const job = (await window.jiwei.jobs.list()).find((item) => item.id === id)
              return !!job && ['done', 'failed', 'canceled'].includes(job.status)
            }, prepared.jobId),
          {
            timeout: sample.path ? 1_600_000 : 180_000
          }
        )
        .toBe(true)
      measured = await stopMeasurement()
      const result = await inspect()
      await writeFile(
        test.info().outputPath('document-projection-observation.json'),
        JSON.stringify(
          {
            sample: sample.name,
            sourceHash,
            job: result.job,
            counts: result.wire.tokens,
            dispatches: result.wire.dispatches,
            fetchFailures: result.wire.fetchFailures,
            embeddings: result.wire.embeddings.map(({ text: _text, ...metadata }: { text: string }) => metadata),
            remoteSends: result.wire.remote,
            writesBefore: before.writes,
            writesAfter: result.writes
          },
          null,
          2
        ) + '\n'
      )
      expect(result.job.status, result.job.error ?? 'terminal result').toBe(
        sample.fault === 'cancel' ? 'canceled' : sample.fault ? 'failed' : 'done'
      )
      expect(result.writes).toEqual(before.writes)
      expect(result.wire.remote).toBe(0)
      expect(result.wire.tokens.length).toBeGreaterThan(0)
      const proof = JSON.parse(result.proof.proof)
      expect(proof.original.snapshotHash).toBe(sourceHash)
      expect(proof.embedding).toMatchObject({ id: prepared.profileId, epoch: prepared.compatibilityEpoch })
      if (sample.fault) {
        expect(result.job.result).toBeNull()
        expect(result.wire.embeddings).toEqual([])
        expect(result.wire.faultApplied).toBe(true)
      } else {
        const metadata = JSON.parse(result.job.result),
          counts = new Map(result.wire.tokens.map((item: { hash: string; count: number }) => [item.hash, item.count]))
        expect(metadata).toMatchObject({
          status: 'partial',
          projectionStatus: 'complete',
          profileId: prepared.profileId,
          compatibilityEpoch: prepared.compatibilityEpoch,
          vectorUncovered: 0
        })
        expect(metadata.projections).toBeGreaterThan(1)
        expect(metadata.vectors).toBe(metadata.projections)
        expect(result.wire.embeddings).toHaveLength(metadata.vectors)
        const hashes: string[] = [],
          encoded: string[] = []
        for (const item of result.wire.embeddings as {
          text: string
          hash: string
          tokens: number
          dimensions: number[]
          status: number
        }[]) {
          expect(item.status).toBe(200)
          expect(item.dimensions).toEqual([768])
          expect(item.tokens).toBe(counts.get(item.hash))
          expect(item.tokens).toBeLessThanOrEqual(8192)
          expect(item.hash).toBe(createHash('sha256').update(item.text).digest('hex'))
          hashes.push(item.hash)
          encoded.push(item.text)
        }
        expect(metadata.actualInputsHash).toBe(createHash('sha256').update(JSON.stringify(hashes)).digest('hex'))
        if (!sample.path && sample.family === 'document') {
          const prefix = 'title: Document projection | text: '
          for (const text of encoded) expect(text.startsWith(prefix)).toBe(true)
          expect(encoded.map((text) => text.slice(prefix.length)).join('')).toBe(body)
          expect(metadata.logicalBoundaryState).toBe('unavailable')
        }
        if (sample.family === 'code') {
          expect(encoded.join('')).toContain('return value')
          expect(encoded.join('')).toContain('CST original 😀')
          expect(metadata.logicalBoundaryState).toBe('not_applicable')
        }
        expect(result.job.result).not.toMatch(/FIRST_DOCUMENT_FACT|orderedSpans|nativeRefs|return value/)
      }
      const afterStat = await stat(input, { bigint: true })
      expect(
        createHash('sha256')
          .update(await readFile(input))
          .digest('hex')
      ).toBe(sourceHash)
      expect([afterStat.ino, afterStat.size, afterStat.mtimeNs, afterStat.ctimeNs]).toEqual([
        beforeStat.ino,
        beforeStat.size,
        beforeStat.mtimeNs,
        beforeStat.ctimeNs
      ])
      await writeFile(
        test.info().outputPath('document-projection-receipt.json'),
        JSON.stringify(
          {
            material: sample.path ? 'complete-authorized-frozen-pdf-not-human-gold' : 'generated-engineering-not-quality-gold',
            name: sample.name,
            sourceHash,
            sourceBytes: bytes.length,
            fault: sample.fault,
            modelHash: prepared.modelHash,
            runtimeHash: prepared.runtimeHash,
            profile: prepared.profile,
            recipe: prepared.recipe,
            job: result.job,
            writesBefore: before.writes,
            writesAfter: result.writes,
            counts: result.wire.tokens,
            embeddings: result.wire.embeddings.map(({ text: _text, ...metadata }: { text: string }) => metadata),
            remoteSends: result.wire.remote,
            originalUnchanged: true
          },
          null,
          2
        ) + '\n',
        { mode: 0o600, flag: 'wx' }
      )
    } finally {
      if (measured === undefined) measured = await stopMeasurement()
      if (process.env.JIWEI_DOCUMENT_CPU_PROFILE === '1') {
        const profile = await health.app.evaluate(async () => {
          const target = globalThis as typeof globalThis & { documentProjectionCpuProfiler?: import('node:inspector').Session },
            session = target.documentProjectionCpuProfiler
          if (!session) return null
          try {
            return await new Promise<import('node:inspector').Profiler.Profile>((resolve, reject) =>
              session.post('Profiler.stop', (error, result) => (error ? reject(error) : resolve(result.profile)))
            )
          } finally {
            session.disconnect()
            delete target.documentProjectionCpuProfiler
          }
        })
        if (profile)
          await writeFile(test.info().outputPath('document-projection.cpuprofile'), JSON.stringify(profile), { mode: 0o600, flag: 'wx' })
      }
      await writeFile(
        test.info().outputPath('document-projection-performance.json'),
        JSON.stringify({
          sample: sample.name,
          sourceHash,
          cpuProfileDiagnostic: process.env.JIWEI_DOCUMENT_CPU_PROFILE === '1',
          ...(measured as object)
        }) + '\n'
      )
    }
  })
}
