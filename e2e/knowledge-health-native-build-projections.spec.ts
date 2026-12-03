import { test, expect } from './fixtures/knowledgeHealthApp'
import { projectionEmbeddingFixture } from './fixtures/knowledgeHealthAssets'
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { jsonToYState } from '../src/main/lib/yjson'
import type { inspectProjectionEvidence } from './fixtures/knowledgeHealthProjectionEvidence'
import type { inspectProjectionBuildABA } from './fixtures/knowledgeHealthBuildEvidence'

test.skip(!projectionEmbeddingFixture(), 'Uses existing named local resources; no download or human quality claim')
for (const mode of ['unchanged', 'worker-aba', 'styled'] as const) {
  const fault = mode === 'worker-aba'
  // A native parser build must remain current after parsing, throughout actual
  // model waits; missing that guard must allow encodes and fail the ABA case.
  test(`native projection build lease: ${mode}`, async ({ health }) => {
    test.setTimeout(180_000)
    const helper = join(health.directory, 'native-build-owner.cjs')
    await build({
      entryPoints: ['e2e/fixtures/knowledgeHealthBuildEvidence.ts'],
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
    const note = await health.page.evaluate(() => window.jiwei.notes.create({ title: 'Native build engineering source' })),
      update = jsonToYState({
        type: 'doc',
        content: [
          {
            type: 'cornellSummary',
            attrs: { id: 'native-build-summary' },
            content: ['FIRST_NATIVE_FACT😀', 'MIDDLE_NATIVE_FACT', 'LAST_NATIVE_FACT'].map((text, i) => ({
              type: 'paragraph',
              attrs: { id: `native-build-${i}` },
              content:
                mode === 'styled' && i === 0
                  ? [
                      { type: 'text', text: 'FIRST_NATIVE_' },
                      { type: 'text', text: 'FACT😀', marks: [{ type: 'bold' }] },
                      { type: 'hardBreak' },
                      { type: 'text', text: '12' },
                      { type: 'text', text: '34', marks: [{ type: 'bold' }] },
                      { type: 'text', text: ' XJ-' },
                      { type: 'text', text: '017', marks: [{ type: 'italic' }] }
                    ]
                  : [{ type: 'text', text }]
            }))
          }
        ]
      })
    await health.page.evaluate(({ id, bytes }) => window.jiwei.notes.pushUpdate(id, Uint8Array.from(bytes)), {
      id: note.id,
      bytes: Array.from(update)
    })
    await expect
      .poll(() =>
        health.app.evaluate(
          (_electron, p) =>
            process
              .getBuiltinModule('module')
              .createRequire(p.helper)(p.helper)
              .projectionDerivationReady(p.dbPath, p.id, 'native-build-2', 'LAST_NATIVE_FACT'),
          { helper, ...location, id: note.id }
        )
      )
      .toBe(true)
    const original = await health.page.evaluate((id) => window.jiwei.notes.loadDoc(id).then((v) => Array.from(v)), note.id),
      originalHash = createHash('sha256').update(Buffer.from(original)).digest('hex'),
      prepared = await health.app.evaluate(
        async (_electron, p) =>
          process
            .getBuiltinModule('module')
            .createRequire(p.helper)(p.helper)
            .prepareProjectionEvidence(p.directory, p.dbPath, p.vaultId, p.id),
        { helper, directory: health.directory, ...location, id: note.id }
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
        owner.observeProjectionWire(p.dbPath, p.id, null)
        owner.observeProjectionBuildABA(p.fault)
      },
      { helper, ...location, id: note.id, fault }
    )
    try {
      await health.page.evaluate((id) => window.jiwei.jobs.retry(id), prepared.jobId)
      await expect.poll(async () => ['done', 'failed'].includes((await inspect()).job.status), { timeout: 120_000 }).toBe(true)
      const result = await inspect(),
        witness: ReturnType<typeof inspectProjectionBuildABA> = await health.app.evaluate(
          (_electron, helper) => process.getBuiltinModule('module').createRequire(helper)(helper).inspectProjectionBuildABA(),
          helper
        ),
        metadata = {
          fault,
          mode,
          originalHash,
          job: result.job,
          witness,
          counts: result.wire.tokens,
          embeddings: result.wire.embeddings.map(({ text: _text, ...row }) => row),
          writesBefore: before.writes,
          writesAfter: result.writes,
          remote: result.wire.remote
        }
      await writeFile(test.info().outputPath('native-build-observation.json'), JSON.stringify(metadata, null, 2), {
        mode: 0o600,
        flag: 'wx'
      })
      expect(result.job.status, result.job.error ?? 'actual native build lease').toBe(fault ? 'failed' : 'done')
      expect(result.writes).toEqual(before.writes)
      expect(result.wire.remote).toBe(0)
      if (fault) {
        expect(witness.applied).toBe(true)
        expect(witness.beforeHash).toMatch(/^[a-f0-9]{64}$/)
        expect(witness.afterHash).toBe(witness.beforeHash)
        expect(result.job.error).toBe('WORKER_BUILD_CHANGED')
        expect(result.job.result).toBeNull()
        expect(result.wire.tokens).toHaveLength(1)
        expect(result.wire.embeddings).toEqual([])
      } else {
        expect(result.wire.embeddings).toHaveLength(3)
        for (const row of result.wire.embeddings) {
          expect(row.dimensions).toEqual([768])
          expect(row.hash).toBe(createHash('sha256').update(row.text).digest('hex'))
          expect(result.wire.tokens.some((c) => c.hash === row.hash && c.count === row.tokens)).toBe(true)
        }
        for (const fact of ['FIRST_NATIVE_FACT😀', 'MIDDLE_NATIVE_FACT', 'LAST_NATIVE_FACT'])
          expect(result.wire.embeddings.some((row) => row.text.includes(fact))).toBe(true)
        if (mode === 'styled') expect(result.wire.embeddings[0].text.endsWith('FIRST_NATIVE_FACT😀\n1234 XJ-017')).toBe(true)
      }
      const after = await health.page.evaluate((id) => window.jiwei.notes.loadDoc(id).then((v) => Array.from(v)), note.id)
      expect(createHash('sha256').update(Buffer.from(after)).digest('hex')).toBe(originalHash)
      await writeFile(
        test.info().outputPath('native-build-receipt.json'),
        JSON.stringify({ ...metadata, originalUnchanged: true }, null, 2),
        { mode: 0o600, flag: 'wx' }
      )
    } finally {
      await health.app.evaluate((_electron, helper) => {
        const owner = process.getBuiltinModule('module').createRequire(helper)(helper)
        owner.stopProjectionBuildABA()
        owner.stopProjectionWire()
      }, helper)
    }
  })
}
