import { test, expect } from './fixtures/knowledgeHealthApp'
import { projectionEmbeddingFixture } from './fixtures/knowledgeHealthAssets'
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tableProjectionWorkbook, lateProjectionCsv, wideProjectionCsv } from './fixtures/knowledgeHealthTables'
import type { ProjectionFault, inspectProjectionEvidence } from './fixtures/knowledgeHealthProjectionEvidence'
import type { SourceIR, SemanticUnit } from '../src/shared/ragCore'

test.skip(!projectionEmbeddingFixture(), 'Requires the existing named local model/runtime; no install or quality-gold claim')
const cases: { name: string; format: 'xlsx' | 'csv'; fault: ProjectionFault }[] = [
  { name: 'complete-xlsx', format: 'xlsx', fault: null },
  { name: 'late-csv', format: 'csv', fault: null },
  { name: 'wide-csv', format: 'csv', fault: null },
  { name: 'revoked-csv', format: 'csv', fault: 'revoke' },
  { name: 'recipe-csv', format: 'csv', fault: 'recipe' },
  { name: 'canceled-csv', format: 'csv', fault: 'cancel' }
]
for (const sample of cases) {
  test(`actual table projection queue: ${sample.name}`, async ({ health }) => {
    test.setTimeout(360_000)
    const helper = join(health.directory, 'table-projection-owner.cjs')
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
      (_electron, p) => {
        const owner = process.getBuiltinModule('module').createRequire(p.helper)(p.helper),
          location = owner.projectionLocation()
        owner.suppressIncidentalIndexing(location.dbPath)
        owner.observeNativeEvidence(p.directory, location.dbPath, '', null, null, ['xlsx', 'csv'])
        return location as { dbPath: string; vaultId: string }
      },
      { helper, directory: health.directory }
    )
    const input = join(health.directory, sample.name + '.' + sample.format),
      bytes =
        sample.format === 'xlsx'
          ? await tableProjectionWorkbook()
          : Buffer.from(sample.name === 'wide-csv' ? wideProjectionCsv() : lateProjectionCsv()),
      sourceHash = createHash('sha256').update(bytes).digest('hex')
    await writeFile(input, bytes)
    const imported = await health.page.evaluate((input) => window.jiwei.sources.importPaths([input]), input)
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
    expect(prepared.recipe).toMatchObject({ algorithm: 'table-structure', version: 1, embeddingProfileId: prepared.profileId })
    const inspect = (): Promise<ReturnType<typeof inspectProjectionEvidence>> =>
      health.app.evaluate(
        (_electron, p) => process.getBuiltinModule('module').createRequire(p.helper)(p.helper).inspectProjectionEvidence(p.dbPath, p.jobId),
        { helper, ...location, jobId: prepared.jobId }
      )
    const before = await inspect()
    await health.app.evaluate(
      (_electron, p) =>
        process
          .getBuiltinModule('module')
          .createRequire(p.helper)(p.helper)
          .observeProjectionWire(p.dbPath, p.id, p.fault, undefined, 'table'),
      { helper, ...location, id: source.id, fault: sample.fault }
    )
    try {
      await health.page.evaluate((id) => window.jiwei.jobs.retry(id), prepared.jobId)
      if (sample.fault === 'cancel') {
        await expect.poll(async () => (await inspect()).wire.paused, { timeout: 180_000 }).toBe(true)
        await health.page.evaluate((id) => window.jiwei.jobs.cancel(id), prepared.jobId)
        await health.app.evaluate(
          (_electron, helper) => process.getBuiltinModule('module').createRequire(helper)(helper).releaseProjectionWire(),
          helper
        )
      }
      // Observe live progress through the real renderer IPC. Inspector-side
      // SQLite/FS reads can interrupt a synchronous main-process build check.
      await expect
        .poll(
          () =>
            health.page.evaluate(async (id) => {
              const job = (await window.jiwei.jobs.list()).find((item) => item.id === id)
              return !!job && ['done', 'failed', 'canceled'].includes(job.status)
            }, prepared.jobId),
          { timeout: 260_000 }
        )
        .toBe(true)
      const result = await inspect()
      await writeFile(
        test.info().outputPath('table-projection-observation.json'),
        JSON.stringify(
          {
            sample: sample.name,
            job: result.job,
            counts: result.wire.tokens,
            embeddings: result.wire.embeddings.map(({ text: _text, ...metadata }) => metadata),
            fetchFailures: result.wire.fetchFailures
          },
          null,
          2
        )
      )
      expect(result.job.status, result.job.error ?? 'terminal table result').toBe(
        sample.fault === 'cancel' ? 'canceled' : sample.fault ? 'failed' : 'done'
      )
      expect(result.writes).toEqual(before.writes)
      expect(result.wire.remote).toBe(0)
      expect(result.wire.tokens.length).toBeGreaterThan(0)
      expect(
        createHash('sha256')
          .update(await readFile(input))
          .digest('hex')
      ).toBe(sourceHash)
      if (sample.fault) {
        expect(result.wire.embeddings).toEqual([])
        expect(result.job.result).toBeNull()
        if (sample.fault !== 'cancel') expect(result.job.error).toBe('STALE_INPUT')
      } else {
        const terminal = JSON.parse(result.job.result!),
          texts = result.wire.embeddings.map((e) => e.text),
          observed = await health.app.evaluate(
            (_electron, p) => process.getBuiltinModule('module').createRequire(p.helper)(p.helper).inspectNativeEvidence(p.dbPath, p.jobId),
            { helper, ...location, jobId: prepared.jobId }
          )
        expect(terminal).toMatchObject({ status: 'partial', reasonCode: 'TABLE_SOURCE_COVERAGE_UNVERIFIED', vectorUncovered: 0 })
        expect(terminal.vectors).toBe(result.wire.embeddings.length)
        expect(terminal.projections).toBe(terminal.vectors)
        expect(observed.witness.error).toBeNull()
        expect(observed.witness.bodyPaths.length).toBeGreaterThan(0)
        const body = JSON.parse(await readFile(observed.witness.bodyPaths.at(-1)!, 'utf8')) as {
          sourceIR: SourceIR
          semanticUnits: SemanticUnit[]
        }
        expect(body.sourceIR.snapshotHash).toBe(sourceHash)
        expect(body.sourceIR.rootRef).toEqual({ vaultId: location.vaultId, entityType: 'source', entityId: source.id })
        if (sample.format === 'xlsx') {
          for (const fact of ['FIRST_TABLE_FACT', 'MIDDLE_TABLE_FACT', 'LAST_TABLE_FACT', 'SECOND_SHEET_FACT', 'Unicode😀中'])
            expect(
              texts.some((text) => text.includes(fact)),
              fact
            ).toBe(true)
          const cell = (sheetId: string, region: string) =>
            body.sourceIR.nodes.find(
              (n) =>
                n.cell &&
                n.nativeRefs.some((s) => s.location.kind === 'sheet' && s.location.sheetId === sheetId && s.location.region === region)
            )!
          expect(cell('1', 'B2').cell!.cachedValue).toBe(0)
          expect(cell('1', 'D4').cell!.cachedValue).toBe(false)
          expect(cell('1', 'D2').cell).toMatchObject({ formula: '1/0', cachedValue: null })
          expect(cell('1', 'A2').cell!.mergeRange).toBe('A2:A3')
          expect(
            body.semanticUnits.some((u) => u.relations.some((r) => r.type === 'requires_header' && r.validationState === 'verified'))
          ).toBe(true)
          expect(
            body.semanticUnits.some((u) => u.relations.some((r) => r.type === 'requires_context' && r.to.unitId === cell('1', 'A2').id))
          ).toBe(true)
        } else if (sample.name === 'wide-csv') {
          expect(terminal.projections).toBeGreaterThan(2)
          for (const fact of ['FIRST_WIDE_FACT', 'FIELD_150完整', 'LAST_WIDE_FACT'])
            expect(
              texts.some((text) => text.includes(fact)),
              fact
            ).toBe(true)
        } else {
          for (let i = 1; i < 260; i++)
            expect(
              texts.some((text) => new RegExp(`\\bROW_${i}(?![0-9])`).test(text)),
              `row ${i}`
            ).toBe(true)
          for (const fact of ['LAST_CSV_FACT', 'LAST_LINE_A😀', 'LAST_LINE_B'])
            expect(
              texts.some((text) => text.includes(fact)),
              fact
            ).toBe(true)
        }
        for (const encoded of result.wire.embeddings) {
          expect(encoded.status).toBe(200)
          expect(encoded.dimensions.every((d) => d === 768)).toBe(true)
          expect(result.wire.tokens.some((c) => c.hash === encoded.hash && c.count === encoded.tokens)).toBe(true)
        }
      }
      await writeFile(
        test.info().outputPath('table-projection-receipt.json'),
        JSON.stringify(
          {
            material: 'generated table engineering input; not human gold',
            sample: sample.name,
            sourceHash,
            sourceBytes: bytes.length,
            profile: prepared.profile,
            recipe: prepared.recipe,
            job: result.job,
            counts: result.wire.tokens,
            embeddings: result.wire.embeddings.map(({ text: _text, ...metadata }) => metadata),
            writesBefore: before.writes,
            writesAfter: result.writes,
            remoteSends: result.wire.remote,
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
        owner.releaseProjectionWire()
        owner.stopProjectionWire()
        owner.stopNativeEvidence()
      }, helper)
    }
  })
}
