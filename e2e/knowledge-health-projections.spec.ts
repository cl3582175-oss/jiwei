import { test, expect } from './fixtures/knowledgeHealthApp'
import { projectionEmbeddingFixture } from './fixtures/knowledgeHealthAssets'
import { build } from 'esbuild'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { jsonToYState } from '../src/main/lib/yjson'
import type { ProjectionFault } from './fixtures/knowledgeHealthProjectionEvidence'

test.skip(!projectionEmbeddingFixture(), 'Opt-in existing named GGUF + runtime; never install/download a model')
const projectionCases: { fault: ProjectionFault; shape: 'cornell' | 'prose' }[] = [
  ...([null, 'revoke', 'recipe', 'cancel'] as const).map((fault) => ({ fault, shape: 'cornell' as const })),
  { fault: null, shape: 'prose' }
]
for (const { fault, shape } of projectionCases) {
  test(`actual managed native projection queue with ${fault ?? 'complete counts and vectors'}${shape === 'prose' ? ' in structure-only prose' : ''}`, async ({
    health
  }) => {
    test.setTimeout(180_000)
    const helper = join(health.directory, 'projection-owner.cjs')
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
    const title = 'Projection queue engineering',
      cue = 'Original rule and exceptions',
      body =
        'FIRST_ORIGINAL_FACT。' +
        '完整原始条件😀。'.repeat(2200) +
        'MIDDLE_ORIGINAL_FACT。' +
        '完整原始例外。'.repeat(2200) +
        'LAST_ORIGINAL_FACT',
      note = await health.page.evaluate((title) => window.jiwei.notes.create({ title }), title),
      update = jsonToYState({
        type: 'doc',
        content:
          shape === 'prose'
            ? [
                {
                  type: 'cornellSummary',
                  attrs: { id: 'projection-summary' },
                  content: [{ type: 'paragraph', attrs: { id: 'projection-body' }, content: [{ type: 'text', text: body }] }]
                }
              ]
            : [
                {
                  type: 'cornellRow',
                  attrs: { id: 'projection-row' },
                  content: [
                    {
                      type: 'cornellCue',
                      content: [{ type: 'paragraph', attrs: { id: 'projection-cue' }, content: [{ type: 'text', text: cue }] }]
                    },
                    {
                      type: 'cornellBody',
                      content: [{ type: 'paragraph', attrs: { id: 'projection-body' }, content: [{ type: 'text', text: body }] }]
                    }
                  ]
                }
              ]
      })
    await health.page.evaluate(({ id, bytes }) => window.jiwei.notes.pushUpdate(id, Uint8Array.from(bytes)), {
      id: note.id,
      bytes: Array.from(update)
    })
    // The real editor owner debounces block derivation. Let it finish while
    // indexing is still explicitly unconfigured, before installing the copied
    // resources; otherwise its separate legacy job contaminates this witness.
    await expect
      .poll(() =>
        health.app.evaluate(
          (_electron, input) =>
            process
              .getBuiltinModule('node:module')
              .createRequire(input.helper)(input.helper)
              .projectionDerivationReady(input.dbPath, input.id, input.blockId),
          { helper, dbPath: location.dbPath, id: note.id, blockId: shape === 'prose' ? 'projection-body' : 'projection-row' }
        )
      )
      .toBe(true)
    const original = await health.page.evaluate((id) => window.jiwei.notes.loadDoc(id).then((bytes) => Array.from(bytes)), note.id),
      beforeHash = createHash('sha256').update(Buffer.from(original)).digest('hex'),
      prepared = await health.app.evaluate(
        async (_electron, input) =>
          process
            .getBuiltinModule('node:module')
            .createRequire(input.helper)(input.helper)
            .prepareProjectionEvidence(input.directory, input.dbPath, input.vaultId, input.id),
        { helper, directory: health.directory, ...location, id: note.id }
      )
    const inspect = () =>
      health.app.evaluate(
        (_electron, input) =>
          process
            .getBuiltinModule('node:module')
            .createRequire(input.helper)(input.helper)
            .inspectProjectionEvidence(input.dbPath, input.jobId),
        { helper, dbPath: location.dbPath, jobId: prepared.jobId }
      )
    const before = await inspect()
    await health.app.evaluate(
      (_electron, input) =>
        process
          .getBuiltinModule('node:module')
          .createRequire(input.helper)(input.helper)
          .observeProjectionWire(input.dbPath, input.id, input.fault),
      { helper, dbPath: location.dbPath, id: note.id, fault }
    )
    try {
      await health.page.evaluate((id) => window.jiwei.jobs.retry(id), prepared.jobId)
      if (fault === 'cancel') {
        await expect.poll(async () => (await inspect()).wire.paused, { timeout: 90_000 }).toBe(true)
        await health.page.evaluate((id) => window.jiwei.jobs.cancel(id), prepared.jobId)
        await health.app.evaluate(
          (_electron, helper) => process.getBuiltinModule('node:module').createRequire(helper)(helper).releaseProjectionWire(),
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
          { timeout: 120_000 }
        )
        .toBe(true)
      const result = await inspect()
      await writeFile(
        test.info().outputPath('model-projection-observation.json'),
        JSON.stringify(
          {
            material: `generated-engineering-${shape}-not-quality-gold`,
            fault,
            job: result.job,
            dispatches: result.wire.dispatches,
            faultAfterSequence: result.wire.faultAfterSequence,
            counts: result.wire.tokens,
            embeddings: result.wire.embeddings.map(
              ({ text: _text, ...metadata }: { text: string; hash: string; tokens: number; dimensions: number[]; status: number }) =>
                metadata
            )
          },
          null,
          2
        ) + '\n',
        { mode: 0o600, flag: 'wx' }
      )
      expect(result.job.status, result.job.error ?? 'expected terminal projection outcome').toBe(
        fault === 'cancel' ? 'canceled' : fault ? 'failed' : 'done'
      )
      expect(result.writes).toEqual(before.writes)
      expect(result.wire.remote).toBe(0)
      expect(result.wire.tokens.length).toBeGreaterThan(0)
      expect(result.proof).toBeDefined()
      const proof = JSON.parse(result.proof!.proof)
      expect(proof.embedding).toMatchObject({ id: prepared.profileId, epoch: prepared.compatibilityEpoch })
      expect(proof.original.snapshotHash).toBe(beforeHash)
      expect(prepared.profile.model).toMatchObject({ mode: 'local', artifactHash: prepared.modelHash })
      expect(prepared.profile.tokenizer.version).toBe(prepared.runtimeHash)
      if (fault) {
        expect(result.wire.faultApplied).toBe(true)
        expect(result.wire.embeddings).toEqual([])
        expect(result.job.result).toBeNull()
        if (fault !== 'cancel') expect(result.job.error).toMatch(/STALE_INPUT|SOURCE_UNAUTHORIZED/)
      } else {
        const metadata = JSON.parse(result.job.result!)
        expect(metadata).toMatchObject({
          status: 'partial',
          profileId: prepared.profileId,
          compatibilityEpoch: prepared.compatibilityEpoch,
          projectionStatus: 'complete',
          logicalBoundaryState: shape === 'prose' ? 'unavailable' : 'not_applicable'
        })
        expect(result.wire.embeddings.length).toBeGreaterThan(1)
        expect(metadata.projections).toBe(result.wire.embeddings.length)
        expect(metadata.vectors).toBe(result.wire.embeddings.length)
        const countByHash = new Map(result.wire.tokens.map((item: { hash: string; count: number }) => [item.hash, item.count])),
          hashes: string[] = [],
          parts: string[] = [],
          prefix = `title: ${title} | text: ` + (shape === 'prose' ? '' : `context:\n${cue}\n\ncontent:\n`)
        for (const item of result.wire.embeddings as {
          text: string
          hash: string
          tokens: number
          dimensions: number[]
          status: number
        }[]) {
          expect(item.status).toBe(200)
          expect(item.dimensions).toEqual([768])
          expect(item.tokens).toBe(countByHash.get(item.hash))
          expect(item.tokens).toBeLessThanOrEqual(8192)
          expect(item.text.startsWith(prefix)).toBe(true)
          expect(item.hash).toBe(createHash('sha256').update(item.text).digest('hex'))
          hashes.push(item.hash)
          parts.push(item.text.slice(prefix.length))
        }
        expect(parts.join('')).toBe((shape === 'prose' ? '' : cue) + body)
        expect(metadata.actualInputsHash).toBe(createHash('sha256').update(JSON.stringify(hashes)).digest('hex'))
        expect(result.job.result).not.toContain('FIRST_ORIGINAL_FACT')
        expect(result.job.result).not.toContain(cue)
      }
      const after = await health.page.evaluate((id) => window.jiwei.notes.loadDoc(id).then((bytes) => Array.from(bytes)), note.id)
      expect(createHash('sha256').update(Buffer.from(after)).digest('hex')).toBe(beforeHash)
      await writeFile(
        test.info().outputPath('model-projection-receipt.json'),
        JSON.stringify(
          {
            material: `generated-engineering-${shape}-not-quality-gold`,
            privateFixturesUsed: false,
            fault,
            helperHash: createHash('sha256')
              .update(await readFile(helper))
              .digest('hex'),
            sourceHash: beforeHash,
            sourceBytes: original.length,
            modelHash: prepared.modelHash,
            runtimeHash: prepared.runtimeHash,
            profile: prepared.profile,
            recipeId: prepared.recipeId,
            job: result.job,
            writesBefore: before.writes,
            writesAfter: result.writes,
            counts: result.wire.tokens,
            embeddings: result.wire.embeddings.map(
              ({ text: _text, ...metadata }: { text: string; hash: string; tokens: number; dimensions: number[]; status: number }) =>
                metadata
            ),
            remoteSends: result.wire.remote,
            dispatches: result.wire.dispatches,
            faultAfterSequence: result.wire.faultAfterSequence,
            faultApplied: result.wire.faultApplied,
            originalUnchanged: true,
            completePrimaryCoverageAsserted: fault === null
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
