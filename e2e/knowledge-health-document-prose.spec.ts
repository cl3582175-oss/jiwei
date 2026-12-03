import { test, expect } from './fixtures/knowledgeHealthApp'
import { projectionEmbeddingFixture } from './fixtures/knowledgeHealthAssets'
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { inspectProjectionEvidence } from './fixtures/knowledgeHealthProjectionEvidence'

const componentSource = process.env.JIWEI_DOCUMENT_COMPONENT_SOURCE
test.skip(
  !projectionEmbeddingFixture() || !componentSource,
  'Requires the existing named model and prepared document component; no install/download or human gold claim'
)
for (const mode of ['matched', 'other_family', 'withdrawn', 'during'] as const) {
  test(`actual document-family frozen prose policy: ${mode}`, async ({ health }) => {
    test.setTimeout(240_000)
    const helper = join(health.directory, 'document-prose-owner.cjs')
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
    const sentences = [
        'Plants absorb sunlight. ',
        'Orbital mechanics describes planetary motion. ',
        'Plants absorb sunlight. ',
        'Plants absorb sunlight. '
      ],
      calibrationPath = join(health.directory, 'Generated calibration.md'),
      targetPath = mode === 'other_family' ? health.files.pdf : join(health.directory, 'Generated semantic target.md')
    await writeFile(calibrationPath, sentences.join(''))
    if (mode !== 'other_family') await writeFile(targetPath, sentences.slice(0, 3).join('').trimEnd())
    const imported = await health.page.evaluate((paths) => window.jiwei.sources.importPaths(paths), [calibrationPath, targetPath])
    expect(imported.imported).toHaveLength(2)
    const [calibration, target] = imported.imported
    for (const source of imported.imported)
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
    const sourceHash = createHash('sha256')
        .update(await readFile(targetPath))
        .digest('hex'),
      calibrationHash = createHash('sha256')
        .update(await readFile(calibrationPath))
        .digest('hex'),
      prepared = await health.app.evaluate(
        async (_electron, p) =>
          process
            .getBuiltinModule('module')
            .createRequire(p.helper)(p.helper)
            .prepareProjectionEvidence(p.directory, p.dbPath, p.vaultId, p.id, false, 'document', p.componentSource, p.calibrationId),
        {
          helper,
          directory: health.directory,
          ...location,
          id: target.id,
          calibrationId: calibration.id,
          componentSource: resolve(componentSource!)
        }
      )
    expect(prepared.recipe.version).toBe(4)
    expect(prepared.recipe.prosePolicy).toBeUndefined()
    expect(prepared.recipe.prosePolicies.map((p: { sourceFamily: string }) => p.sourceFamily)).toEqual(['markdown'])
    expect(prepared.proseBoundaries).toEqual([{ sourceFamily: 'markdown', state: 'ready' }])
    if (mode === 'withdrawn')
      await health.app.evaluate(
        (_electron, p) =>
          process.getBuiltinModule('module').createRequire(p.helper)(p.helper).revokeEngineeringDocumentCalibration(p.dbPath, p.id),
        { helper, ...location, id: calibration.id }
      )
    const inspect = (): Promise<ReturnType<typeof inspectProjectionEvidence>> =>
        health.app.evaluate(
          (_electron, p) =>
            process.getBuiltinModule('module').createRequire(p.helper)(p.helper).inspectProjectionEvidence(p.dbPath, p.jobId),
          { helper, ...location, jobId: prepared.jobId }
        ),
      before = await inspect()
    await health.app.evaluate(
      (_electron, p) =>
        process
          .getBuiltinModule('module')
          .createRequire(p.helper)(p.helper)
          .observeProjectionWire(p.dbPath, p.id, p.during ? 'calibration_revoke' : null, p.calibrationId, 'document', 'source'),
      { helper, ...location, id: target.id, calibrationId: calibration.id, during: mode === 'during' }
    )
    try {
      await health.page.evaluate((id) => window.jiwei.jobs.retry(id), prepared.jobId)
      await expect.poll(async () => ['done', 'failed', 'canceled'].includes((await inspect()).job.status), { timeout: 180_000 }).toBe(true)
      const result = await inspect()
      await writeFile(
        test.info().outputPath('document-prose-observation.json'),
        JSON.stringify(
          {
            mode,
            job: result.job,
            counts: result.wire.tokens,
            embeddings: result.wire.embeddings.map(({ text: _text, ...metadata }) => metadata)
          },
          null,
          2
        ) + '\n'
      )
      expect(result.job.status, result.job.error ?? 'document semantic result').toBe(mode === 'during' ? 'failed' : 'done')
      expect(result.writes).toEqual(before.writes)
      expect(result.wire.remote).toBe(0)
      expect(JSON.parse(result.proof!.proof).original.snapshotHash).toBe(sourceHash)
      if (mode === 'during') {
        expect(result.job.result).toBeNull()
        expect(result.wire.faultApplied).toBe(true)
        expect(result.wire.embeddings).toEqual([])
      } else {
        const metadata = JSON.parse(result.job.result!)
        expect(metadata).toMatchObject({
          status: 'partial',
          projectionStatus: 'complete',
          vectorUncovered: 0,
          profileId: prepared.profileId
        })
        expect(metadata.logicalBoundaryState).toBe(mode === 'matched' ? 'suggested' : 'unavailable')
        if (mode === 'matched') {
          expect(metadata.projections).toBe(3)
          expect(metadata.vectors).toBe(3)
          expect(result.wire.embeddings).toHaveLength(6)
          const parts = result.wire.embeddings.slice(-3),
            prefix = 'title: Generated semantic target | text: '
          expect(parts.map((p) => p.text.slice(prefix.length)).join('')).toBe(sentences.slice(0, 3).join('').trimEnd())
          for (const part of parts) expect(part.text.startsWith(prefix)).toBe(true)
        } else {
          expect(result.wire.embeddings).toHaveLength(metadata.vectors)
          expect(metadata.logicalBoundaryReasonCode).toMatch(
            mode === 'other_family' ? /PROSE_POLICY_UNCONFIGURED/ : /PROSE_CALIBRATION_SOURCE_UNAUTHORIZED/
          )
        }
        const counts = new Map(result.wire.tokens.map((p) => [p.hash, p.count]))
        for (const p of result.wire.embeddings) {
          expect(p.status).toBe(200)
          expect(p.dimensions).toEqual([768])
          expect(p.tokens).toBe(counts.get(p.hash))
          expect(p.tokens).toBeLessThanOrEqual(8192)
          expect(p.hash).toBe(createHash('sha256').update(p.text).digest('hex'))
        }
        expect(result.job.result).not.toContain('Plants absorb sunlight')
      }
      expect(
        createHash('sha256')
          .update(await readFile(targetPath))
          .digest('hex')
      ).toBe(sourceHash)
      expect(
        createHash('sha256')
          .update(await readFile(calibrationPath))
          .digest('hex')
      ).toBe(calibrationHash)
      await writeFile(
        test.info().outputPath('document-prose-receipt.json'),
        JSON.stringify(
          {
            material: 'generated-Markdown-original-annotation-contract-not-human-gold; deliberately reused text is execution control',
            mode,
            sourceHash,
            calibrationHash,
            recipe: prepared.recipe,
            profile: prepared.profile,
            job: result.job,
            counts: result.wire.tokens,
            embeddings: result.wire.embeddings.map(({ text: _text, ...metadata }) => metadata),
            originalUnchanged: true,
            remoteSends: result.wire.remote,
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
        (_electron, helper) => process.getBuiltinModule('module').createRequire(helper)(helper).stopProjectionWire(),
        helper
      )
    }
  })
}
