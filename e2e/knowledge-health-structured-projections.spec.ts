import { test, expect } from './fixtures/knowledgeHealthApp'
import { projectionEmbeddingFixture } from './fixtures/knowledgeHealthAssets'
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { structuredProjectionInput } from './fixtures/knowledgeHealthStructured'
import type { inspectProjectionEvidence } from './fixtures/knowledgeHealthProjectionEvidence'

const componentSource = process.env.JIWEI_DOCUMENT_COMPONENT_SOURCE
test.skip(
  !projectionEmbeddingFixture() || !componentSource,
  'Requires explicitly prepared existing parser and local model resources; no download or human gold'
)

// Missing field/record projection, overwritten duplicate values, prefix truncation,
// dropped log tails or uncounted model serialization must fail these real cases.
for (const format of ['json', 'xml', 'yaml', 'log'] as const) {
  test(`complete original structured model projection: ${format}`, async ({ health }) => {
    test.setTimeout(360_000)
    const helper = join(health.directory, 'structured-projection-owner.cjs')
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
    const sample = structuredProjectionInput(format),
      bytes = Buffer.from(sample.text),
      input = join(health.directory, `Structured projection.${format}`),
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
          .prepareProjectionEvidence(p.directory, p.dbPath, p.vaultId, p.id, false, 'code', p.componentSource),
      { helper, directory: health.directory, ...location, id: source.id, componentSource: resolve(componentSource!) }
    )
    const inspect = (): Promise<ReturnType<typeof inspectProjectionEvidence>> =>
      health.app.evaluate(
        (_electron, p) => process.getBuiltinModule('module').createRequire(p.helper)(p.helper).inspectProjectionEvidence(p.dbPath, p.jobId),
        { helper, ...location, jobId: prepared.jobId }
      )
    const before = await inspect()
    await health.app.evaluate(
      (_electron, p) =>
        process.getBuiltinModule('module').createRequire(p.helper)(p.helper).observeProjectionWire(p.dbPath, p.id, null, undefined, 'code'),
      { helper, ...location, id: source.id }
    )
    try {
      await health.page.evaluate((id) => window.jiwei.jobs.retry(id), prepared.jobId)
      await expect.poll(async () => ['done', 'failed'].includes((await inspect()).job.status), { timeout: 280_000 }).toBe(true)
      const result = await inspect()
      await writeFile(
        test.info().outputPath('structured-projection-observation.json'),
        JSON.stringify(
          {
            format,
            sourceHash,
            job: result.job,
            counts: result.wire.tokens,
            embeddings: result.wire.embeddings.map(({ text: _text, ...row }) => row)
          },
          null,
          2
        ),
        { mode: 0o600, flag: 'wx' }
      )
      expect(result.job.status, result.job.error ?? 'actual structured queue result').toBe('done')
      const metadata = JSON.parse(result.job.result!),
        prefix = `title: ${source.title} | text: `,
        bodies = result.wire.embeddings.map(({ text }) => {
          expect(text.startsWith(prefix)).toBe(true)
          const body = text.slice(prefix.length),
            boundary = body.indexOf('\n\ncontent:\n')
          return body.startsWith('context:\n') && boundary !== -1 ? body.slice(boundary + '\n\ncontent:\n'.length) : body
        }),
        reconstructed = bodies.join('')
      expect(metadata).toMatchObject({
        status: 'partial',
        reasonCode: 'CODE_SOURCE_COVERAGE_UNVERIFIED',
        sourceHash,
        profileId: prepared.profileId,
        compatibilityEpoch: prepared.compatibilityEpoch,
        projectionStatus: 'complete',
        vectorUncovered: 0,
        logicalBoundaryState: 'not_applicable'
      })
      expect(metadata.vectors).toBe(result.wire.embeddings.length)
      expect(metadata.projections).toBe(metadata.vectors)
      expect(metadata.projections).toBeGreaterThan(1)
      for (const fact of sample.facts) expect(reconstructed.includes(fact), fact).toBe(true)
      expect(
        reconstructed.includes(sample.longValue),
        'complete long field or multiline stack, reconstructed from actual encoded body parts'
      ).toBe(true)
      const counts = new Map(result.wire.tokens.map((row) => [row.hash, row.count]))
      for (const row of result.wire.embeddings) {
        expect(row.status).toBe(200)
        expect(row.dimensions).toEqual([768])
        expect(row.hash).toBe(createHash('sha256').update(row.text).digest('hex'))
        expect(row.tokens).toBe(counts.get(row.hash))
        expect(row.tokens).toBeLessThanOrEqual(8192)
      }
      expect(metadata.actualInputsHash).toBe(
        createHash('sha256')
          .update(JSON.stringify(result.wire.embeddings.map((row) => row.hash)))
          .digest('hex')
      )
      expect(result.job.result).not.toMatch(/FIRST_STRUCTURED_FACT|orderedSpans|nativeRefs/)
      expect(result.writes).toEqual(before.writes)
      expect(result.wire.remote).toBe(0)
      expect(
        createHash('sha256')
          .update(await readFile(input))
          .digest('hex')
      ).toBe(sourceHash)
      await writeFile(
        test.info().outputPath('structured-projection-receipt.json'),
        JSON.stringify(
          {
            material: 'generated structured engineering source, not independent human gold',
            format,
            sourceHash,
            sourceBytes: bytes.length,
            profile: prepared.profile,
            recipe: prepared.recipe,
            job: result.job,
            counts: result.wire.tokens,
            embeddings: result.wire.embeddings.map(({ text: _text, ...row }) => row),
            completeLongValueReconstructed: true,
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
      await health.app.evaluate(
        (_electron, helper) => process.getBuiltinModule('module').createRequire(helper)(helper).stopProjectionWire(),
        helper
      )
    }
  })
}
