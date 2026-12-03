import { build } from 'esbuild'
import { join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import { jsonToYState } from '../src/main/lib/yjson'
import { test, expect } from './fixtures/knowledgeHealthApp'

test('real generated bridge retains a strict draft across restart, CAS, undo/redo and discard without changing effective knowledge', async ({
  health
}) => {
  test.setTimeout(120_000)
  const helper = join(health.directory, 'draft-evidence.cjs')
  await build({
    entryPoints: ['e2e/fixtures/knowledgeHealthDraftEvidence.ts'],
    outfile: helper,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@shared': join(process.cwd(), 'src/shared') },
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(join(process.cwd(), 'package.json'))});` }
  })
  const note = await health.page.evaluate(() => window.jiwei.notes.create({ title: 'Durable draft engineering' })),
    state = jsonToYState({
      type: 'doc',
      content: [
        { type: 'paragraph', attrs: { id: 'draft-original-block' }, content: [{ type: 'text', text: 'ORIGINAL_DRAFT_FACT 甲😀乙丙' }] }
      ]
    })
  await health.page.evaluate(({ noteId, state }) => window.jiwei.notes.pushUpdate(noteId, Uint8Array.from(state)), {
    noteId: note.id,
    state: [...state]
  })
  const prepared = (await health.app.evaluate(
    ({ app }, input) => {
      const fs = process.getBuiltinModule('node:fs'),
        path = process.getBuiltinModule('node:path'),
        config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8')),
        vault = config.vaults.find((vault: { id: string; path: string }) => vault.path === config.dataDir),
        dbPath = path.join(config.dataDir, 'jiwei.db'),
        fixture = process.getBuiltinModule('node:module').createRequire(input.helper)(input.helper)
      return { ...fixture.prepareDraftEvidence(dbPath, vault.id, input.noteId), dbPath }
    },
    { helper, noteId: note.id }
  )) as ReturnType<(typeof import('./fixtures/knowledgeHealthDraftEvidence'))['prepareDraftEvidence']> & { dbPath: string }
  const patch = {
      type: 'text_correct' as const,
      operationId: uuidv7(),
      baseRevisionId: prepared.revisionId,
      anchor: prepared.anchor,
      beforeHash: prepared.beforeHash,
      targetSpan: prepared.anchor,
      replacementText: 'HUMAN_DRAFT_ONLY',
      reason: 'HUMAN_CORRECTION'
    },
    input = { ref: prepared.ref, baseRevisionId: prepared.revisionId, expectedEditSequence: 0, patches: [patch] },
    saved = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.saveDraft(input), input)
  expect(saved).toMatchObject({ ok: true, data: { editSequence: 1, validity: 'valid' } })
  if (!saved.ok) throw new Error('Draft not saved')
  expect(saved.data.constraintIds).toHaveLength(1)
  const stale = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.saveDraft(input), {
    ...input,
    draftId: saved.data.draftId
  })
  expect(stale).toMatchObject({ ok: false, error: { code: 'DRAFT_CONFLICT' } })
  await health.restart()
  const restored = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.loadDraft(input), {
    ref: prepared.ref,
    baseRevisionId: prepared.revisionId
  })
  expect(restored).toMatchObject({
    ok: true,
    data: {
      draftId: saved.data.draftId,
      editSequence: 1,
      patches: [{ replacementText: 'HUMAN_DRAFT_ONLY' }],
      canUndo: true,
      canRedo: false
    }
  })
  const undone = await health.page.evaluate(
    (draftId) => window.jiwei.knowledgeHealth.editDraft({ draftId, expectedEditSequence: 1, action: 'undo' }),
    saved.data.draftId
  )
  expect(undone).toMatchObject({ ok: true, data: { editSequence: 2, constraintIds: [] } })
  const empty = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.loadDraft(input), {
    ref: prepared.ref,
    baseRevisionId: prepared.revisionId
  })
  expect(empty).toMatchObject({ ok: true, data: { patches: [], constraintIds: [], canRedo: true } })
  const redone = await health.page.evaluate(
    (draftId) => window.jiwei.knowledgeHealth.editDraft({ draftId, expectedEditSequence: 2, action: 'redo' }),
    saved.data.draftId
  )
  expect(redone).toMatchObject({ ok: true, data: { editSequence: 3 } })
  const discarded = await health.page.evaluate(
    (draftId) => window.jiwei.knowledgeHealth.discardDraft({ draftId, expectedEditSequence: 3 }),
    saved.data.draftId
  )
  expect(discarded).toMatchObject({ ok: true, data: { state: 'discarded', editSequence: 4 } })
  expect(
    await health.page.evaluate((input) => window.jiwei.knowledgeHealth.loadDraft(input), {
      ref: prepared.ref,
      baseRevisionId: prepared.revisionId
    })
  ).toEqual({ ok: true, data: null })
  const inspected = (await health.app.evaluate(
    (_electron, input) =>
      process
        .getBuiltinModule('node:module')
        .createRequire(input.helper)(input.helper)
        .inspectSavedDraftEvidence(input.dbPath, input.noteId),
    { helper, dbPath: prepared.dbPath, noteId: note.id }
  )) as ReturnType<(typeof import('./fixtures/knowledgeHealthDraftEvidence'))['inspectSavedDraftEvidence']>
  expect(inspected.originals).toEqual(prepared.baseline)
  expect(inspected.edits).toEqual([
    { edit_sequence: 0, action: 'initial' },
    { edit_sequence: 1, action: 'save' },
    { edit_sequence: 2, action: 'undo' },
    { edit_sequence: 3, action: 'redo' },
    { edit_sequence: 4, action: 'discard' }
  ])
  // Fresh authorization still governs stored drafts after the native restart.
  const second = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.saveDraft(input), input)
  expect(second.ok).toBe(true)
  await health.page.evaluate((id) => window.jiwei.notes.update(id, { aiExcluded: true }), note.id)
  expect(
    await health.page.evaluate((input) => window.jiwei.knowledgeHealth.loadDraft(input), {
      ref: prepared.ref,
      baseRevisionId: prepared.revisionId
    })
  ).toMatchObject({ ok: false, error: { code: 'RESTRICTED' } })
})
