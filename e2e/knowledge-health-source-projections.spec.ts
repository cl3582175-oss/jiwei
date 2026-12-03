import { test, expect } from './fixtures/knowledgeHealthApp'
import { build } from 'esbuild'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { projectionEmbeddingFixture, stagePrivateHealthFile } from './fixtures/knowledgeHealthAssets'
import { realManifestPath, speechRuntimePath } from './fixtures/externalResourcePaths'
import { skipWithoutRealManifest } from './fixtures/externalResources'
import type { inspectProjectionEvidence, ProjectionFault } from './fixtures/knowledgeHealthProjectionEvidence'
import type { SourceIR, SemanticUnit } from '../src/shared/ragCore'

test.skip(!projectionEmbeddingFixture(), 'Uses only named existing model resources; no download or quality-gold claim')
const realManifest = realManifestPath()
const speechComponent = speechRuntimePath()
const mediaFixture = process.env.JIWEI_NATIVE_SPEECH_FIXTURE
const cases: { family: 'recognition' | 'subtitles' | 'media'; fault: ProjectionFault }[] = [
  { family: 'recognition', fault: null },
  { family: 'recognition', fault: 'observation' },
  { family: 'subtitles', fault: null },
  { family: 'media', fault: null },
  { family: 'media', fault: 'transcript' }
]
for (const { family, fault } of cases) {
  test(`actual ${family} projection queue with ${fault ?? 'complete original-bound encoding'}`, async ({ health }) => {
    test.setTimeout(180_000)
    test.skip(
      family === 'media' && (!speechComponent || !mediaFixture),
      'Requires the explicitly selected frozen media, authorized manifest, and speech component'
    )
    if (family === 'media') skipWithoutRealManifest(realManifest)
    const helper = join(health.directory, 'source-projection-owner.cjs')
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
    const location = await health.app.evaluate(
      (_electron, input) => {
        const owner = process.getBuiltinModule('node:module').createRequire(input.helper)(input.helper),
          location = owner.projectionLocation()
        owner.suppressIncidentalIndexing(location.dbPath)
        owner.observeNativeEvidence(input.directory, location.dbPath, '', null, null)
        return location as { dbPath: string; vaultId: string }
      },
      { helper, directory: health.directory }
    )
    const cue = '<b>Repeated original cue😀</b>',
      cache = 'FIRST_CACHE_FACT。\r\nMIDDLE_CACHE_FACT😀。LAST_CACHE_FACT。',
      region = 'Separate grounded region contract。',
      subtitle = '\uFEFF1\r\n00:00:01,000 --> 00:00:03,000\r\n' + cue + '\r\n\r\n1\r\n00:00:03,000 --> 00:00:06,000\r\n' + cue + '\r\n',
      originalPath =
        family === 'media'
          ? await stagePrivateHealthFile(health.directory, realManifest, mediaFixture!)
          : family === 'subtitles'
            ? join(health.directory, 'original.srt')
            : health.files.pdf
    if (family === 'subtitles') await writeFile(originalPath, subtitle)
    const original = await readFile(originalPath),
      sourceHash = createHash('sha256').update(original).digest('hex')
    const source = (await health.page.evaluate((file) => window.jiwei.sources.importPaths([file]), originalPath)).imported[0]
    await expect
      .poll(
        () =>
          health.app.evaluate(
            (_electron, input) =>
              process
                .getBuiltinModule('node:module')
                .createRequire(input.helper)(input.helper)
                .pendingSourceProjectionJobs(input.dbPath, input.id),
            { helper, ...location, id: source.id }
          ),
        { timeout: 30_000 }
      )
      .toEqual([])
    const prepared = await health.app.evaluate(
      async (_electron, input) => {
        const owner = process.getBuiltinModule('node:module').createRequire(input.helper)(input.helper)
        if (input.family === 'recognition') owner.seedProjectionRecognition(input.dbPath, input.id, input.cache, input.region)
        if (input.family === 'media') {
          await owner.prepareInstalledSpeechEvidence(input.speechComponent, input.directory)
          owner.seedProjectionMediaCache(input.dbPath, input.id)
        }
        return owner.prepareProjectionEvidence(input.directory, input.dbPath, input.vaultId, input.id, false, input.family)
      },
      {
        helper,
        directory: health.directory,
        ...location,
        id: source.id,
        family,
        cache,
        region,
        speechComponent: speechComponent ?? ''
      }
    )
    const inspect = (): Promise<ReturnType<typeof inspectProjectionEvidence>> =>
        health.app.evaluate(
          (_electron, input) =>
            process
              .getBuiltinModule('node:module')
              .createRequire(input.helper)(input.helper)
              .inspectProjectionEvidence(input.dbPath, input.jobId),
          { helper, ...location, jobId: prepared.jobId }
        ),
      before = await inspect()
    await health.app.evaluate(
      (_electron, input) =>
        process
          .getBuiltinModule('node:module')
          .createRequire(input.helper)(input.helper)
          .observeProjectionWire(input.dbPath, input.id, input.fault, undefined, input.family),
      { helper, ...location, id: source.id, family, fault }
    )
    try {
      await health.page.evaluate((id) => window.jiwei.jobs.retry(id), prepared.jobId)
      await expect.poll(async () => ['done', 'failed', 'canceled'].includes((await inspect()).job.status), { timeout: 120_000 }).toBe(true)
      const result = await inspect(),
        native = await health.app.evaluate(
          (_electron, input) =>
            process
              .getBuiltinModule('node:module')
              .createRequire(input.helper)(input.helper)
              .inspectNativeEvidence(input.dbPath, input.jobId).witness,
          { helper, ...location, jobId: prepared.jobId }
        ),
        helperHash = createHash('sha256')
          .update(await readFile(helper))
          .digest('hex'),
        material =
          family === 'media'
            ? 'authorized-frozen-full-media-not-ASR-or-quality-gold'
            : family === 'recognition'
              ? 'generated-recognition-cache-contract-not-OCR-or-quality-gold'
              : 'generated-original-SRT-not-ASR-or-quality-gold'
      await writeFile(
        test.info().outputPath('source-projection-observation.json'),
        JSON.stringify(
          {
            material,
            family,
            fault,
            helperHash,
            sourceHash,
            job: result.job,
            proof: result.proof,
            writesBefore: before.writes,
            writesAfter: result.writes,
            dispatches: result.wire.dispatches,
            counts: result.wire.tokens,
            embeddings: result.wire.embeddings.map(({ text: _text, ...metadata }) => metadata),
            remote: result.wire.remote
          },
          null,
          2
        ) + '\n',
        { mode: 0o600, flag: 'wx' }
      )
      expect(result.job.status, result.job.error ?? 'actual source projection result').toBe(fault ? 'failed' : 'done')
      expect(result.writes).toEqual(before.writes)
      expect(result.wire.remote).toBe(0)
      expect(native.error).toBeNull()
      expect(native.results).toBe(1)
      const parsed = JSON.parse(await readFile(native.bodyPaths[0], 'utf8')) as {
        sourceIR: SourceIR
        semanticUnits: SemanticUnit[]
        resourceProfileHash?: string
      }
      expect(parsed.sourceIR.snapshotHash).toBe(sourceHash)
      expect(JSON.parse(result.proof!.proof).original.snapshotHash).toBe(sourceHash)
      expect(JSON.parse(result.proof!.proof).embedding).toMatchObject({ id: prepared.profileId, epoch: prepared.compatibilityEpoch })
      if (fault) {
        expect(result.job.error).toMatch(/STALE_INPUT|SOURCE_UNAUTHORIZED/)
        expect(result.job.result).toBeNull()
        expect(result.wire.tokens).toHaveLength(1)
        expect(result.wire.embeddings.length).toBe(0)
        expect(result.wire.faultApplied).toBe(true)
      } else {
        const metadata = JSON.parse(result.job.result!),
          units = parsed.semanticUnits.filter((unit) =>
            family === 'recognition' ? unit.kind === 'paragraph' : unit.kind === 'media_segment'
          ),
          expected =
            family === 'media'
              ? units.map((unit) =>
                  unit.orderedSpans.map((span) => parsed.sourceIR.nodes.find((node) => node.id === span.unitId)!.text).join('')
                )
              : family === 'recognition'
                ? [cache, region]
                : [cue, cue],
          prefix = `title: ${source.title} | text: `,
          counts = new Map(result.wire.tokens.map((item) => [item.hash, item.count]))
        expect(metadata).toMatchObject({
          status: 'partial',
          sourceHash,
          profileId: prepared.profileId,
          projectionStatus: 'complete',
          logicalBoundaryState: family === 'recognition' ? 'unavailable' : 'not_applicable'
        })
        expect(expected.length).toBeGreaterThan(0)
        expect(result.wire.embeddings.map((item) => item.hash)).toEqual(
          expected.map((text) =>
            createHash('sha256')
              .update(prefix + text)
              .digest('hex')
          )
        )
        expect(metadata.projections).toBe(expected.length)
        expect(metadata.vectors).toBe(expected.length)
        for (const item of result.wire.embeddings) {
          expect(item.hash).toBe(createHash('sha256').update(item.text).digest('hex'))
          expect(item.tokens).toBe(counts.get(item.hash))
          expect(item.tokens).toBeLessThanOrEqual(8192)
          expect(item.dimensions).toEqual([768])
        }
        expect(metadata.actualInputsHash).toBe(
          createHash('sha256')
            .update(JSON.stringify(result.wire.embeddings.map((item) => item.hash)))
            .digest('hex')
        )
        if (family !== 'media') expect(units).toHaveLength(2)
        expect(new Set(units.map((unit) => unit.unitId)).size).toBe(units.length)
        expect(
          units.flatMap((unit) => unit.orderedSpans).every((span) => span.view === (family === 'subtitles' ? 'original' : 'machine'))
        ).toBe(true)
        if (family === 'subtitles')
          expect(units.flatMap((unit) => unit.nativeRefs).map((span) => span.location)).toMatchObject([
            { kind: 'media', startMs: 1000, endMs: 3000, precision: 'unit' },
            { kind: 'media', startMs: 3000, endMs: 6000, precision: 'unit' }
          ])
        if (family === 'media') {
          expect(parsed.resourceProfileHash).toBe(JSON.parse(result.proof!.proof).speech.hash)
          expect(parsed.sourceIR.issues.some((issue) => issue.code === 'FRAME_ANALYSIS_UNAVAILABLE')).toBe(true)
          expect(parsed.sourceIR.issues.some((issue) => issue.code === 'SPEAKER_UNAVAILABLE')).toBe(true)
          expect(
            units.flatMap((unit) => unit.orderedSpans).every((span) => span.location.kind === 'media' && span.location.precision === 'unit')
          ).toBe(true)
          expect(result.wire.embeddings.every((item) => !item.text.includes('ENGINEERING_CACHED_TRANSCRIPT_NOT_ASR_EVIDENCE'))).toBe(true)
        }
        expect(result.job.result).not.toContain(family === 'recognition' ? 'FIRST_CACHE_FACT' : 'Repeated original cue')
      }
      const afterHash = await health.app.evaluate(
        async (_electron, input) =>
          process
            .getBuiltinModule('node:module')
            .createRequire(input.helper)(input.helper)
            .sourceProjectionOriginalHash(input.dbPath, input.vaultId, input.id),
        { helper, ...location, id: source.id }
      )
      expect(afterHash).toBe(sourceHash)
      expect(
        createHash('sha256')
          .update(await readFile(originalPath))
          .digest('hex')
      ).toBe(sourceHash)
      await writeFile(
        test.info().outputPath('source-projection-receipt.json'),
        JSON.stringify(
          {
            material,
            family,
            fault,
            helperHash,
            sourceHash,
            originalUnchanged: true,
            observedSemanticUnits: parsed.semanticUnits.length,
            observedAsrProfileHash: parsed.resourceProfileHash ?? null,
            profileId: prepared.profileId,
            compatibilityEpoch: prepared.compatibilityEpoch,
            modelHash: prepared.modelHash,
            runtimeHash: prepared.runtimeHash,
            recipe: prepared.recipe,
            job: result.job,
            writesBefore: before.writes,
            writesAfter: result.writes,
            counts: result.wire.tokens,
            embeddings: result.wire.embeddings.map(({ text: _text, ...metadata }) => metadata),
            dispatches: result.wire.dispatches,
            remoteSends: result.wire.remote
          },
          null,
          2
        ) + '\n',
        { mode: 0o600, flag: 'wx' }
      )
    } finally {
      await health.app.evaluate((_electron, helper) => {
        const owner = process.getBuiltinModule('node:module').createRequire(helper)(helper)
        owner.stopProjectionWire()
        owner.stopNativeEvidence()
      }, helper)
    }
  })
}
