import { test, expect } from './fixtures/knowledgeHealthApp'
import { projectionEmbeddingFixture } from './fixtures/knowledgeHealthAssets'
import { build } from 'esbuild'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { jsonToYState } from '../src/main/lib/yjson'
import type { inspectProjectionEvidence } from './fixtures/knowledgeHealthProjectionEvidence'

test.skip(!projectionEmbeddingFixture(), 'Opt-in named installed model; no download or actual human calibration claim')
for (const mode of ['ready', 'withdrawn', 'during', 'split_control'] as const) {
  const withdrawn = mode === 'withdrawn',
    during = mode === 'during'
  test(`actual native prose queue with ${mode === 'split_control' ? 'applied semantic split control' : during ? 'calibration revoked during tokenization' : withdrawn ? 'withdrawn calibration and structural fallback' : 'generated calibration contract and semantic execution'}`, async ({
    health
  }) => {
    test.setTimeout(180_000)
    const helper = join(health.directory, 'prose-owner.cjs')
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
      const owner = process.getBuiltinModule('node:module').createRequire(helper)(helper),
        location = owner.projectionLocation()
      owner.suppressIncidentalIndexing(location.dbPath)
      return location as { dbPath: string; vaultId: string }
    }, helper)
    const title = 'Generated prose execution witness',
      // Reused generated calibration texts are an execution control, never
      // held-out human calibration or semantic-quality gold.
      sentences =
        mode === 'split_control'
          ? ['Plants absorb sunlight. ', 'Orbital mechanics describes planetary motion. ', 'Plants absorb sunlight. ']
          : [
              'FIRST_ORIGINAL_FACT Plants absorb sunlight. ',
              'MIDDLE_ORIGINAL_FACT Orbital mechanics describes planetary motion. ',
              'LAST_ORIGINAL_FACT Water freezes at zero Celsius.'
            ],
      body = sentences.join(''),
      note = await health.page.evaluate((title) => window.jiwei.notes.create({ title }), title),
      bytes = jsonToYState({
        type: 'doc',
        content: [
          {
            type: 'cornellSummary',
            attrs: { id: 'projection-summary' },
            content: [{ type: 'paragraph', attrs: { id: 'projection-body' }, content: [{ type: 'text', text: body }] }]
          }
        ]
      })
    await health.page.evaluate(({ id, bytes }) => window.jiwei.notes.pushUpdate(id, Uint8Array.from(bytes)), {
      id: note.id,
      bytes: Array.from(bytes)
    })
    await expect
      .poll(() =>
        health.app.evaluate(
          (_electron, input) =>
            process
              .getBuiltinModule('node:module')
              .createRequire(input.helper)(input.helper)
              .projectionDerivationReady(input.dbPath, input.id, 'projection-body', input.probe),
          { helper, ...location, id: note.id, probe: mode === 'split_control' ? 'Plants absorb sunlight.' : 'LAST_ORIGINAL_FACT' }
        )
      )
      .toBe(true)
    const original = await health.page.evaluate((id) => window.jiwei.notes.loadDoc(id).then((bytes) => Array.from(bytes)), note.id),
      sourceHash = createHash('sha256').update(Buffer.from(original)).digest('hex'),
      prepared = await health.app.evaluate(
        async (_electron, input) =>
          process
            .getBuiltinModule('node:module')
            .createRequire(input.helper)(input.helper)
            .prepareProjectionEvidence(input.directory, input.dbPath, input.vaultId, input.id, true),
        { helper, directory: health.directory, ...location, id: note.id }
      )
    expect(prepared.proseBoundary).toEqual({ state: 'ready' })
    expect(prepared.recipe.version).toBe(3)
    expect(prepared.recipe.prosePolicy.sourceFamily).toBe('native_note')
    if (withdrawn)
      await health.app.evaluate(
        (_electron, input) =>
          process
            .getBuiltinModule('node:module')
            .createRequire(input.helper)(input.helper)
            .revokeEngineeringProseCalibration(input.dbPath, input.rootId),
        { helper, ...location, rootId: prepared.calibration.rootId }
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
          .observeProjectionWire(input.dbPath, input.id, input.during ? 'calibration_revoke' : null, input.calibrationRootId),
      { helper, ...location, id: note.id, during, calibrationRootId: prepared.calibration.rootId }
    )
    try {
      await health.page.evaluate((id) => window.jiwei.jobs.retry(id), prepared.jobId)
      await expect
        .poll(
          () =>
            health.page.evaluate(async (id) => {
              const job = (await window.jiwei.jobs.list()).find((item) => item.id === id)
              return !!job && ['done', 'failed', 'canceled'].includes(job.status)
            }, prepared.jobId),
          { timeout: 120_000 }
        )
        .toBe(true)
      const result = await inspect()
      await writeFile(
        test.info().outputPath('prose-observation.json'),
        JSON.stringify(
          {
            material: 'generated-contract-not-human-calibration-or-quality-gold',
            mode,
            sourceHash,
            recipe: prepared.recipe,
            job: result.job,
            counts: result.wire.tokens,
            dispatches: result.wire.dispatches,
            embeddings: result.wire.embeddings.map(({ text: _text, ...metadata }) => metadata),
            writesBefore: before.writes,
            writesAfter: result.writes,
            remote: result.wire.remote
          },
          null,
          2
        ) + '\n',
        { mode: 0o600, flag: 'wx' }
      )
      expect(result.job.status, result.job.error ?? 'actual registered queue must accept the frozen v3 recipe').toBe(
        during ? 'failed' : 'done'
      )
      if (during) {
        expect(result.job.result).toBeNull()
        expect(result.job.error).toMatch(/STALE_INPUT|PROSE_CALIBRATION_CHANGED/)
        expect(result.wire.tokens).toHaveLength(1)
        expect(result.wire.embeddings).toEqual([])
      } else {
        const metadata = JSON.parse(result.job.result!),
          semanticInputs = result.wire.embeddings.filter((item) => item.text.startsWith('title: none | text: ')),
          projectionInputs = result.wire.embeddings.filter((item) => item.text.startsWith(`title: ${title} | text: `))
        expect(metadata.logicalBoundaryState).toBe(withdrawn ? 'unavailable' : 'suggested')
        if (withdrawn) expect(metadata.logicalBoundaryReasonCode).toBe('PROSE_CALIBRATION_SOURCE_UNAUTHORIZED')
        expect(semanticInputs.map((item) => item.text)).toEqual(withdrawn ? [] : sentences.map((text) => `title: none | text: ${text}`))
        expect(projectionInputs.map((item) => item.text.slice(`title: ${title} | text: `.length)).join('')).toBe(body)
        expect(metadata.vectors).toBe(projectionInputs.length)
        if (mode === 'split_control') {
          expect(projectionInputs).toHaveLength(3)
          expect(projectionInputs.map((item) => item.text)).toEqual(sentences.map((text) => `title: ${title} | text: ${text}`))
        }
        expect(result.job.result).not.toContain('FIRST_ORIGINAL_FACT')
      }
      expect(result.writes).toEqual(before.writes)
      expect(result.wire.remote).toBe(0)
      const counts = new Map(result.wire.tokens.map((item) => [item.hash, item.count]))
      for (const item of result.wire.embeddings) {
        expect(item.hash).toBe(createHash('sha256').update(item.text).digest('hex'))
        expect(item.tokens).toBe(counts.get(item.hash))
        expect(item.dimensions).toEqual([768])
      }
      const after = await health.page.evaluate((id) => window.jiwei.notes.loadDoc(id).then((bytes) => Array.from(bytes)), note.id)
      expect(createHash('sha256').update(Buffer.from(after)).digest('hex')).toBe(sourceHash)
      await writeFile(
        test.info().outputPath('prose-receipt.json'),
        JSON.stringify(
          {
            material: 'generated-contract-not-human-calibration-or-quality-gold',
            mode,
            sourceHash,
            originalUnchanged: true,
            completeProjectionCoverageAsserted: !during,
            modelHash: prepared.modelHash,
            runtimeHash: prepared.runtimeHash,
            recipeHash: createHash('sha256').update(JSON.stringify(prepared.recipe)).digest('hex'),
            job: result.job,
            remoteSends: result.wire.remote,
            semanticEmbeddings: result.wire.embeddings.filter((item) => item.text.startsWith('title: none | text: ')).length,
            embeddings: result.wire.embeddings.map(({ text: _text, ...metadata }) => metadata),
            counts: result.wire.tokens,
            writesBefore: before.writes,
            writesAfter: result.writes
          },
          null,
          2
        ) + '\n',
        { mode: 0o600, flag: 'wx' }
      )
    } finally {
      await health.app.evaluate(
        (_electron, helper) => process.getBuiltinModule('node:module').createRequire(helper)(helper).stopProjectionWire(),
        helper
      )
    }
  })
}
