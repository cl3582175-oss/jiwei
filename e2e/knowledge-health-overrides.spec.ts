import { build } from 'esbuild'
import { join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import * as Y from 'yjs'
import { jsonToYState } from '../src/main/lib/yjson'
import { DOC_FIELD } from '../src/shared/types'
import type { HealthPatch } from '../src/shared/knowledgeHealth'
import type { HealthInput } from '../src/shared/knowledgeHealthSchemas'
import { test, expect } from './fixtures/knowledgeHealthApp'

test('real override IPC pages, atomically adopts, preserves target work and reauthorizes after restart', async ({ health }) => {
  test.setTimeout(120_000)
  expect(await health.page.evaluate(() => typeof window.jiwei.knowledgeHealth.overrideConflicts)).toBe('function')
  expect(await health.page.evaluate(() => typeof window.jiwei.knowledgeHealth.resolveOverrideConflict)).toBe('function')
  const helper = join(health.directory, 'override-evidence.cjs')
  await build({
    entryPoints: ['e2e/fixtures/knowledgeHealthOverrideEvidence.ts'],
    outfile: helper,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@shared': join(process.cwd(), 'src/shared') },
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(join(process.cwd(), 'package.json'))});` }
  })
  const note = await health.page.evaluate(() => window.jiwei.notes.create({ title: 'Override IPC engineering' })),
    contents = Array.from({ length: 55 }, (_, i) => `ORIGINAL_DRAFT_FACT-${i} 原始证据`),
    state = (texts: string[]) =>
      jsonToYState({
        type: 'doc',
        content: texts.map((text, i) => ({
          type: 'paragraph',
          attrs: { id: 'override-block-' + i },
          content: [{ type: 'text', text }]
        }))
      })
  await health.page.evaluate(({ id, bytes }) => window.jiwei.notes.pushUpdate(id, Uint8Array.from(bytes)), {
    id: note.id,
    bytes: [...state(contents)]
  })
  const source = (await health.app.evaluate(
    ({ app }, input) => {
      const fs = process.getBuiltinModule('node:fs'),
        path = process.getBuiltinModule('node:path'),
        config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8')),
        vault = config.vaults.find((item: { id: string; path: string }) => item.path === config.dataDir),
        dbPath = path.join(config.dataDir, 'jiwei.db'),
        fixture = process.getBuiltinModule('node:module').createRequire(input.helper)(input.helper)
      return { ...fixture.prepareDraftEvidence(dbPath, vault.id, input.noteId), dbPath }
    },
    { helper, noteId: note.id }
  )) as ReturnType<(typeof import('./fixtures/knowledgeHealthOverrideEvidence'))['prepareDraftEvidence']> & { dbPath: string }
  const patches: HealthPatch[] = source.editableSpans.map((anchor, i) => ({
    type: 'aux_edit',
    operationId: uuidv7(),
    baseRevisionId: source.revisionId,
    anchor,
    beforeHash: anchor.textRange!.rangeHash,
    unitRef: anchor,
    field: 'label',
    value: 'PUBLIC_LABEL_' + i,
    origin: 'human',
    reason: 'HUMAN_AUXILIARY_EDIT'
  }))
  expect(patches).toHaveLength(55)
  const saved = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.saveDraft(input), {
    ref: source.ref,
    baseRevisionId: source.revisionId,
    expectedEditSequence: 0,
    patches
  })
  if (!saved.ok) throw new Error('Actual source draft failed: ' + saved.error.code)
  const existing = await health.page.evaluate(async (id) => [...(await window.jiwei.notes.loadDoc(id))], note.id),
    ydoc = new Y.Doc()
  Y.applyUpdate(ydoc, Uint8Array.from(existing))
  const beforeEdit = Y.encodeStateVector(ydoc),
    block = ydoc
      .getXmlFragment(DOC_FIELD)
      .toArray()
      .find((value): value is Y.XmlElement => value instanceof Y.XmlElement && value.getAttribute('id') === 'override-block-0'),
    text = block?.toArray().find((value): value is Y.XmlText => value instanceof Y.XmlText)
  if (!text) throw new Error('Existing original Yjs block missing')
  ydoc.transact(() => {
    text.delete(0, text.length)
    text.insert(0, 'ORIGINAL_DRAFT_FACT-0 已更新的证据')
  })
  const update = Y.encodeStateAsUpdate(ydoc, beforeEdit)
  ydoc.destroy()
  await health.page.evaluate(({ id, bytes }) => window.jiwei.notes.pushUpdate(id, Uint8Array.from(bytes)), {
    id: note.id,
    bytes: [...update]
  })
  const target = (await health.app.evaluate(
    (_electron, input) => {
      const fixture = process.getBuiltinModule('node:module').createRequire(input.helper)(input.helper),
        target = fixture.prepareDraftEvidence(input.dbPath, input.ref.vaultId, input.ref.entityId, input.parentRevisionId),
        plan = fixture.prepareOverrideEvidence(input.dbPath, input.ref, target.revisionId, input.sourceDraft)
      return { ...target, plan }
    },
    {
      helper,
      dbPath: source.dbPath,
      ref: source.ref,
      parentRevisionId: source.revisionId,
      sourceDraft: { draftId: saved.data.draftId, expectedEditSequence: 1 }
    }
  )) as ReturnType<(typeof import('./fixtures/knowledgeHealthOverrideEvidence'))['prepareDraftEvidence']> & {
    plan: ReturnType<(typeof import('./fixtures/knowledgeHealthOverrideEvidence'))['prepareOverrideEvidence']>
  }
  const query = { ref: source.ref, candidateRevisionId: target.revisionId, rebaseId: target.plan.rebaseId },
    first = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.overrideConflicts(input), query)
  expect(first).toMatchObject({ ok: true, data: { total: { state: 'known', value: 55 } } })
  if (!first.ok) throw new Error('Actual conflicts query failed')
  expect(first.data.items).toHaveLength(50)
  expect(['conflicted', 'orphaned']).toContain(first.data.items[0].state)
  const last = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.overrideConflicts(input), {
    ...query,
    cursor: first.data.nextCursor!
  })
  if (!last.ok) throw new Error('Actual continuation failed')
  expect(last.data.items).toHaveLength(5)
  expect(last.data.nextCursor).toBeNull()
  expect([...first.data.items, ...last.data.items].map((item) => item.constraintId)).toEqual(saved.data.constraintIds)

  const resolve = (input: HealthInput<'resolveOverrideConflict'>) =>
    health.page.evaluate(async (input) => {
      const events: unknown[] = [],
        off = window.jiweiEvents.on('knowledgeHealth:changed', (event) => {
          if (event.kind === 'draft') events.push(event)
        })
      try {
        const result = await window.jiwei.knowledgeHealth.resolveOverrideConflict(input)
        await new Promise((done) => setTimeout(done, 25))
        return { result, draftNotifications: events.length }
      } finally {
        off()
      }
    }, input)
  const resolved = await resolve({
    ...query,
    constraintId: saved.data.constraintIds[0],
    expectedVersion: 0,
    decision: 'discard',
    reason: '真实接口明确放弃已变化修正'
  })
  expect(resolved).toMatchObject({
    draftNotifications: 1,
    result: {
      ok: true,
      data: { version: 1, decision: 'discard', draft: { editSequence: 1, validity: 'valid', rebase: { version: 1, state: 'ready' } } }
    }
  })
  if (!resolved.result.ok) throw new Error('Actual atomic resolution failed')
  const adopted = resolved.result.data
  expect(adopted.draft.constraintIds).toHaveLength(54)
  expect(
    await health.page.evaluate((input) => window.jiwei.knowledgeHealth.overrideConflicts(input), {
      ...query,
      cursor: first.data.nextCursor!
    })
  ).toMatchObject({ ok: false, error: { code: 'STALE_INPUT' } })
  const inspect = () =>
    health.app.evaluate(
      (_electron, input) =>
        process.getBuiltinModule('node:module').createRequire(input.helper)(input.helper).inspectOverrideEvidence(input.dbPath),
      { helper, dbPath: source.dbPath }
    ) as Promise<ReturnType<(typeof import('./fixtures/knowledgeHealthOverrideEvidence'))['inspectOverrideEvidence']>>
  expect((await inspect()).decisions).toContainEqual({
    id: adopted.auditId,
    original_constraint_id: saved.data.constraintIds[0],
    state: 'discarded'
  })
  const loadInput = { ref: source.ref, baseRevisionId: target.revisionId, draftId: adopted.draft.draftId },
    loaded = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.loadDraft(input), loadInput)
  if (!loaded.ok || !loaded.data) throw new Error('Real adopted draft missing')
  expect(loaded.data.patches).toHaveLength(54)
  const anchor = target.editableSpans[0],
    protectedPatch: HealthPatch = {
      type: 'aux_edit',
      operationId: uuidv7(),
      baseRevisionId: target.revisionId,
      anchor,
      beforeHash: anchor.textRange!.rangeHash,
      unitRef: anchor,
      field: 'label',
      value: 'PROTECTED_TARGET_WORK',
      origin: 'human',
      reason: 'HUMAN_AUXILIARY_EDIT'
    }
  expect(
    await health.page.evaluate((input) => window.jiwei.knowledgeHealth.saveDraft(input), {
      ...loadInput,
      expectedEditSequence: 1,
      patches: [...loaded.data.patches, protectedPatch]
    })
  ).toMatchObject({ ok: true, data: { editSequence: 2 } })
  await health.page.waitForTimeout(25)
  const beforeConflict = await inspect(),
    rejected = await resolve({
      ...query,
      constraintId: saved.data.constraintIds[1],
      expectedVersion: 1,
      decision: 'discard',
      reason: '不能覆盖目标工作稿'
    })
  expect(rejected).toMatchObject({ draftNotifications: 0, result: { ok: false, error: { code: 'DRAFT_CONFLICT' } } })
  expect(await inspect()).toEqual(beforeConflict)
  const restartPage = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.overrideConflicts(input), query)
  if (!restartPage.ok) throw new Error('Actual current page missing')
  await health.restart()
  expect(
    await health.page.evaluate((input) => window.jiwei.knowledgeHealth.overrideConflicts(input), {
      ...query,
      cursor: restartPage.data.nextCursor!
    })
  ).toMatchObject({ ok: false, error: { code: 'STALE_INPUT' } })
  expect(await health.page.evaluate((input) => window.jiwei.knowledgeHealth.loadDraft(input), loadInput)).toMatchObject({
    ok: true,
    data: { editSequence: 2, validity: 'valid', patches: expect.arrayContaining([{ ...protectedPatch }]) }
  })
  const originals = await health.app.evaluate(
    (_electron, input) =>
      process
        .getBuiltinModule('node:module')
        .createRequire(input.helper)(input.helper)
        .inspectSavedDraftEvidence(input.dbPath, input.noteId).originals,
    { helper, dbPath: source.dbPath, noteId: note.id }
  )
  expect(originals).toEqual(target.baseline)
  await health.page.evaluate((id) => window.jiwei.notes.update(id, { aiExcluded: true }), note.id)
  expect(await health.page.evaluate((input) => window.jiwei.knowledgeHealth.overrideConflicts(input), query)).toMatchObject({
    ok: false,
    error: { code: 'RESTRICTED' }
  })
  expect(await health.page.evaluate((input) => window.jiwei.knowledgeHealth.loadDraft(input), loadInput)).toMatchObject({
    ok: false,
    error: { code: 'RESTRICTED' }
  })
})
