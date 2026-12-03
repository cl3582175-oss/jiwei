import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, copyFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, payloadScopeKey, putDerivedPayload, readDerivedPayload, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { purgeDerivedScope } from '../../../db/vectorIndexes'
import { validateRagStorageUpgrade } from '../../../db/ragStorageIntegrity'
import { jsonToYState } from '../../../lib/yjson'
import { createSourceTextMap } from '../../../lib/sourceSpans'
import { createLogicalContentLayout } from '../../../lib/logicalContent'
import { createNativeNoteArtifact, buildNativeUnits } from '../../parsers/nativeUnits'
import { RepresentationStore, type RevisionBundle } from '../../ai/representationStore'
import { deriveLogicalUnits } from '../../parsers/logicalUnits'
import { createOverrideAnchorMapper } from '../overrideAnchors'
import { createOverrideRelationReplay } from '../overrideRelations'
import { parseCode } from '../../parsers/code'
import { buildCodeUnits } from '../../parsers/codeUnits'
import { readNativeArtifact, createNativeArtifact } from '../../parsers/nativeDocument'
import { actualCst } from '../../parsers/__tests__/cstFixture'
import { SourceSpanRefSchema } from '@shared/ragCore'
import { healthInputs } from '@shared/knowledgeHealthSchemas'
import { readOverridePlan, readOverrideSnapshot } from '../overrideSnapshots'
import type { ManualBoundaryConstraint, SourceSpanRef } from '@shared/ragCore'
import type { HealthPatch } from '@shared/knowledgeHealth'

// The Electron shell is unavailable in Vitest. Actual source bytes, native
// parsers, authorization, migrated SQLite and immutable storage remain real.
const environment = vi.hoisted(() => ({ directory: '' }))
vi.mock('electron', () => ({
  app: { getPath: () => environment.directory, getAppPath: () => process.cwd(), getLocale: () => 'en', on() {}, once() {} },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))

let connection: Database.Database
let original: RevisionBundle
const vaultId = 'override-engineering-vault'
const actor = 'engineering-user'
const texts = ['原始😀证据甲', '原始证据乙', '原始证据丙']
const ref = { vaultId, entityType: 'note' as const, entityId: 'note' }
async function drafts(forActor = actor) {
  const module = await vi.importActual<typeof import('../drafts')>('../drafts')
  return new module.RepresentationDrafts(connection, vaultId, forActor)
}
async function api(forActor = actor) {
  const module = await vi.importActual<typeof import('../overrides')>('../overrides')
  expect(module?.RepresentationOverrides, 'durable authorized override rebase owner must exist').toBeTypeOf('function')
  return new module!.RepresentationOverrides(connection, vaultId, forActor)
}
function open() {
  connection = openKnowledgeConnection(join(environment.directory, 'vault', 'jiwei.db'))
  connection.loadExtension(getLoadablePath())
  connection.pragma('foreign_keys=ON')
  registerPayloadFunctions(connection)
  migrate(drizzle(connection), { migrationsFolder: 'resources/migrations' })
}
function revision(parent: RevisionBundle | null, _contents = texts, state?: Uint8Array, persist = true): RevisionBundle {
  const bytes = state ?? (connection.prepare("SELECT state FROM note_docs WHERE note_id='note'").get() as { state: Buffer }).state,
    artifact = createNativeNoteArtifact('note', bytes),
    parserProfileId = uuidv7(),
    revisionId = uuidv7(),
    parsed = buildNativeUnits(artifact, { rootRef: ref, snapshotHash: payloadHash(bytes), parserProfileId, revisionId }),
    textMap = createSourceTextMap(parsed.sourceIR)
  connection
    .prepare(
      "INSERT INTO parser_profiles(id,engine,package_version,runtime_capabilities,profile_hash,created_at) VALUES(?,'jiwei-native-input','native-v2','{}',?,1)"
    )
    .run(parserProfileId, payloadHash(parserProfileId))
  const epoch = connection.prepare("SELECT epoch FROM source_input_epochs WHERE root_type='note' AND root_id='note'").get() as {
    epoch: number
  }
  const value: RevisionBundle = {
    revision: { vaultId, id: revisionId },
    parentRevision: parent?.revision ?? null,
    sourceIR: parsed.sourceIR,
    artifactBytes: artifact.bytes,
    scope: { rootType: 'note', rootId: 'note', lifecycle: JSON.stringify(['source', 'note', null]) },
    origin: 'machine',
    sourceEpoch: epoch.epoch,
    recipeId: uuidv7(),
    author: 'machine',
    reasonCode: 'SOURCE_INGEST',
    units: parsed.semanticUnits.map((unit) => {
      const text = unit.orderedSpans
        .map((span) => {
          const node = parsed.sourceIR.nodes.find((node) => node.id === span.unitId)!
          return node.text === null ? '' : textMap.resolve(span).text
        })
        .join('')
      return { unit, chunkId: uuidv7(), text, contentHash: payloadHash(text), stableOwner: { type: 'semantic_unit', id: unit.unitId } }
    }),
    projections: [],
    nativeMappings: []
  }
  if (persist) new RepresentationStore({ connection, vaultId }).writeRevision(value)
  return value
}
function changeSource(contents: string[], ids = contents.map((_, index) => 'block-' + index)) {
  const state = jsonToYState({
    type: 'doc',
    content: contents.map((text, index) => ({
      type: 'paragraph',
      attrs: { id: ids[index] },
      content: [{ type: 'text', text }]
    }))
  })
  connection.prepare("UPDATE note_docs SET state=?,updated_at=updated_at+1 WHERE note_id='note'").run(Buffer.from(state))
  return revision(original, contents, state)
}
function span(bundle = original, index = 0, textMap?: ReturnType<typeof createSourceTextMap>) {
  const node = bundle.sourceIR.nodes.find(
    (node) =>
      node.text !== null &&
      node.text !== '' &&
      node.nativeRefs.some((ref) => ref.location.kind === 'native' && ref.location.blockId === 'block-' + index)
  )!
  return (textMap ?? createSourceTextMap(bundle.sourceIR)).slice(node.id, 0, [...node.text!].length).span
}
function correction(): Extract<HealthPatch, { type: 'text_correct' }> {
  const anchor = span()
  return {
    type: 'text_correct',
    operationId: uuidv7(),
    baseRevisionId: original.revision.id,
    anchor,
    beforeHash: payloadHash(texts[0]),
    targetSpan: anchor,
    replacementText: '人工核对的证据',
    reason: 'HUMAN_CORRECTION'
  }
}
async function saved(patches: HealthPatch[] = [correction()]) {
  return (await drafts()).save({ ref, baseRevisionId: original.revision.id, expectedEditSequence: 0, patches })
}
function merge(): HealthPatch {
  const anchor = span()
  return {
    type: 'chunk_merge',
    operationId: uuidv7(),
    baseRevisionId: original.revision.id,
    anchor,
    beforeHash: payloadHash(texts[0]),
    semanticUnitRefs: [anchor, span(original, 1)],
    structuralDisposition: 'same_structure'
  }
}
function split(): HealthPatch {
  const anchor = span(),
    { textRange: _range, ...native } = anchor
  return {
    type: 'chunk_split',
    operationId: uuidv7(),
    baseRevisionId: original.revision.id,
    anchor,
    beforeHash: payloadHash(texts[0]),
    semanticUnitRef: anchor,
    splitAnchor: {
      ...native,
      location: {
        kind: 'text',
        unitId: anchor.unitId,
        start: 3,
        end: 3,
        revisionId: original.revision.id,
        precision: 'exact',
        validationStatus: 'verified'
      }
    }
  }
}
function alias(bundle = original, value = '未发布的私人工作稿'): Extract<HealthPatch, { type: 'aux_edit' }> {
  const anchor = span(bundle)
  return {
    type: 'aux_edit',
    operationId: uuidv7(),
    baseRevisionId: bundle.revision.id,
    anchor,
    beforeHash: payloadHash(texts[0]),
    unitRef: anchor,
    field: 'label',
    value,
    origin: 'human',
    reason: 'HUMAN_AUXILIARY_EDIT'
  }
}
it('saves, undoes, redoes and materializes all extended auxiliary fields through the actual draft owner', async () => {
  const fields = ['title_path', 'aliases', 'applicable_objects', 'common_questions', 'temporal_context', 'source_context'] as const,
    owner = await drafts(),
    patches = fields.map((field) => ({ ...alias(original, 'Human ' + field), field })),
    saved = owner.save({ ref, baseRevisionId: original.revision.id, expectedEditSequence: 0, patches }),
    undone = owner.edit({ draftId: saved.draftId, expectedEditSequence: saved.editSequence, action: 'undo' })
  expect(owner.load({ ref, baseRevisionId: original.revision.id, draftId: saved.draftId })?.patches).toEqual([])
  const redone = owner.edit({ draftId: saved.draftId, expectedEditSequence: undone.editSequence, action: 'redo' }),
    loaded = owner.load({ ref, baseRevisionId: original.revision.id, draftId: saved.draftId }),
    materialized = await owner.materialize({ draftId: saved.draftId, expectedEditSequence: redone.editSequence }),
    metadata = materialized.units.flatMap((unit) => unit.auxiliary ?? [])
  expect(loaded?.patches.map((patch) => (patch.type === 'aux_edit' ? patch.field : null))).toEqual(fields)
  for (const field of fields)
    expect(metadata).toContainEqual(
      expect.objectContaining({
        field,
        value: 'Human ' + field,
        origin: 'human',
        authorRef: actor,
        revisionId: materialized.revisionId,
        constraintRef: expect.any(String)
      })
    )
  expect(materialized.sourceIR.nodes.filter((node) => node.text && texts.includes(node.text)).map((node) => node.text)).toEqual(texts)
})
/** Applies actual saved normalized boundaries to a real parser representation.
 * This creates a materialized immutable parent, not a publication/gate receipt. */
async function materializedBoundaryParent(
  sourceDraft: { draftId: string; editSequence: number; constraintIds: string[] },
  sourceAuthor: string,
  parent = original,
  persist = true
) {
  const owner = await drafts(sourceAuthor),
    target = revision(parent, texts, undefined, false),
    saved = connection.transaction(() => owner.readRebaseDraft(sourceDraft.draftId, sourceDraft.editSequence))(),
    mapper = createOverrideAnchorMapper(saved.base.revision.sourceIR!, target.sourceIR),
    mapped = (span: SourceSpanRef) => {
      const result = mapper(span)
      if (result.state !== 'mapped') throw new Error('fixture boundary could not map')
      return result.candidate
    },
    constraints = saved.constraints
      .filter((item) => sourceDraft.constraintIds.includes(item.constraintId))
      .flatMap((item) => item.boundaries)
      .map((boundary): ManualBoundaryConstraint => ({
        ...boundary,
        baseRevisionId: target.revision.id,
        anchors: boundary.anchors.map(mapped),
        intent:
          boundary.intent.type === 'must_link'
            ? { ...boundary.intent, spans: boundary.intent.spans.map(mapped) }
            : { ...boundary.intent, left: mapped(boundary.intent.left), right: mapped(boundary.intent.right) }
      })),
    planned = await deriveLogicalUnits(
      {
        sourceIR: target.sourceIR,
        semanticUnits: target.units.map((item) => item.unit),
        recipeId: target.recipeId,
        revisionId: target.revision.id,
        constraints
      },
      {
        assertCurrent() {
          if (!connection.open) throw new Error('CLOSED')
        }
      }
    )
  if (planned.status !== 'ready') throw new Error('fixture boundary application failed')
  const textMap = createSourceTextMap(target.sourceIR)
  target.origin = 'human'
  target.author = sourceAuthor
  target.reasonCode = 'BOUNDARY_APPLICATION_FIXTURE'
  target.units = planned.units.map((unit) => {
    const text = unit.orderedSpans
      .map((span) => (target.sourceIR.nodes.find((node) => node.id === span.unitId)!.text === null ? '' : textMap.resolve(span).text))
      .join('')
    return { unit, chunkId: uuidv7(), text, contentHash: payloadHash(text), stableOwner: { type: 'semantic_unit', id: unit.unitId } }
  })
  if (persist) new RepresentationStore({ connection, vaultId }).writeRevision(target)
  return target
}
function originals() {
  return {
    docs: connection.prepare('SELECT * FROM note_docs').all(),
    revisions: connection.prepare('SELECT * FROM representation_revisions ORDER BY id').all(),
    active: connection.prepare('SELECT * FROM active_index').all(),
    drafts: connection.prepare('SELECT * FROM representation_drafts ORDER BY id').all()
  }
}
beforeEach(() => {
  environment.directory = mkdtempSync(join(tmpdir(), 'jiwei-overrides-'))
  mkdirSync(join(environment.directory, 'vault'))
  writeFileSync(
    join(environment.directory, 'jiwei-config.json'),
    JSON.stringify({
      dataDir: join(environment.directory, 'vault'),
      vaults: [{ id: vaultId, name: 'Engineering', path: join(environment.directory, 'vault') }]
    })
  )
  open()
  connection.prepare("INSERT INTO notes(id,title,learned_at,edited_at,created_at,updated_at) VALUES('note','原始笔记',1,1,1,1)").run()
  const state = jsonToYState({
    type: 'doc',
    content: texts.map((text, index) => ({
      type: 'paragraph',
      attrs: { id: 'block-' + index },
      content: [{ type: 'text', text }]
    }))
  })
  connection.prepare('INSERT INTO note_docs(note_id,state,updated_at) VALUES(?,?,1)').run('note', Buffer.from(state))
  original = revision(null, texts, state)
})
afterEach(() => {
  if (connection?.open) connection.close()
  rmSync(environment.directory, { recursive: true, force: true })
})

it('discovers real revision lineage and only the current author drafts without creating or adopting work', async () => {
  const sourceDraft = await saved(),
    foreign = await drafts('other-author')
  foreign.save({ ref, baseRevisionId: original.revision.id, expectedEditSequence: 0, patches: [correction()] })
  const target = changeSource(['原始😀证据甲（更新）', ...texts.slice(1)]),
    owner = await drafts(),
    before = originals(),
    workspace = owner.workspace({ ref, pageSize: 1 })
  expect(workspace.activeRevisionId).toBeNull()
  expect(workspace.revisions.total).toEqual({ state: 'known', value: 2 })
  expect(workspace.revisions.items).toEqual([
    expect.objectContaining({
      revisionId: target.revision.id,
      parentRevisionId: original.revision.id,
      current: true,
      draft: null,
      parentDraft: { draftId: sourceDraft.draftId, editSequence: 1 }
    })
  ])
  const next = owner.workspace({ ref, pageSize: 1, cursor: workspace.revisions.nextCursor! })
  expect(next.revisions.items).toEqual([
    expect.objectContaining({ revisionId: original.revision.id, current: false, draft: { draftId: sourceDraft.draftId, editSequence: 1 } })
  ])
  expect(next.revisions.nextCursor).toBeNull()
  expect(originals()).toEqual(before)
  expect(
    (await drafts('third-author')).workspace({ ref, pageSize: 50 }).revisions.items.every((item) => !item.draft && !item.parentDraft)
  ).toBe(true)
  connection.prepare("UPDATE notes SET ai_excluded=1 WHERE id='note'").run()
  expect(() => owner.workspace({ ref, pageSize: 1, cursor: workspace.revisions.nextCursor! })).toThrow('RESTRICTED')
})

it('prepares and adopts exactly selected saved intent atomically and preserves an existing target draft on failure', async () => {
  const sourceDraft = await saved(),
    target = changeSource(['新证据改变了原文', ...texts.slice(1)]),
    owner = await api(),
    input = {
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: sourceDraft.draftId, expectedEditSequence: 1 }
    },
    adopted = owner.prepareAndAdopt(input)
  expect(adopted).toMatchObject({ baseRevisionId: target.revision.id, validity: 'conflicted', rebase: { state: 'conflicted', version: 0 } })
  expect(adopted.conflicts).toHaveLength(1)
  expect(owner.conflicts({ ref, candidateRevisionId: target.revision.id, rebaseId: adopted.rebase!.rebaseId }).items[0]).toMatchObject({
    sourceAuthor: actor,
    originalPatch: { type: 'text_correct', replacementText: '人工核对的证据' },
    originalTexts: [{ text: '原始😀证据甲' }]
  })
  const before = originals(),
    planCount = connection.prepare('SELECT count(*) n FROM override_rebase_plans').get()
  expect(owner.prepareAndAdopt(input)).toEqual(adopted)
  expect(originals()).toEqual(before)
  expect(() => owner.prepareAndAdopt({ ...input, sourceDraft: undefined })).toThrow('DRAFT_CONFLICT')
  expect(connection.prepare('SELECT count(*) n FROM override_rebase_plans').get()).toEqual(planCount)
  expect(originals()).toEqual(before)
})

it('persists verified reparse inheritance across restart without changing the source, draft or active revision', async () => {
  const draft = await saved(),
    state = connection.prepare("SELECT state FROM note_docs WHERE note_id='note'").get() as { state: Buffer },
    target = revision(original, texts, state.state),
    owner = await api(),
    before = originals(),
    input = { ref, candidateRevisionId: target.revision.id, sourceDraft: { draftId: draft.draftId, expectedEditSequence: 1 } },
    prepared = owner.prepare(input)
  expect(prepared).toMatchObject({ candidateRevisionId: target.revision.id, state: 'mapped', constraintCount: 1 })
  expect(owner.conflicts({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId }).items).toMatchObject([
    {
      constraintId: draft.constraintIds[0],
      state: 'mapped',
      candidateRevisionId: target.revision.id,
      candidateAnchors: [{ revisionId: target.revision.id }]
    }
  ])
  expect(owner.prepare(input).rebaseId).toBe(prepared.rebaseId)
  connection.close()
  open()
  const ready = (await api()).assertReady({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId })
  expect(ready.patches).toMatchObject([{ type: 'text_correct', replacementText: '人工核对的证据', baseRevisionId: target.revision.id }])
  expect(ready.sourceConstraintIds).toEqual(draft.constraintIds)
  expect(originals()).toEqual(before)
})

it('records an actually checked empty draft and refuses to treat absent rebase evidence as zero conflicts', async () => {
  const draft = await saved([]),
    target = revision(original),
    owner = await api()
  expect(() => owner.assertReady({ ref, candidateRevisionId: target.revision.id })).toThrow('NOT_FOUND')
  const prepared = owner.prepare({
    ref,
    candidateRevisionId: target.revision.id,
    sourceDraft: { draftId: draft.draftId, expectedEditSequence: 1 }
  })
  expect(prepared).toMatchObject({ state: 'mapped', constraintCount: 0 })
  expect(owner.assertReady({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId }).patches).toEqual([])
  expect(connection.prepare('SELECT count(*) n FROM override_rebase_plans').get()).toEqual({ n: 1 })
})

it('restores real draft and rebase payloads from a SQLite backup without inventing new mapping evidence', async () => {
  const draft = await saved(),
    target = revision(original),
    owner = await api(),
    prepared = owner.prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: draft.draftId, expectedEditSequence: 1 }
    }),
    backup = join(environment.directory, 'isolated-backup.db')
  await connection.backup(backup)
  connection.close()
  copyFileSync(backup, join(environment.directory, 'vault', 'jiwei.db'))
  open()
  expect(() => validateRagStorageUpgrade(connection)).not.toThrow()
  expect((await api()).assertReady({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId }).patches).toMatchObject([
    { replacementText: '人工核对的证据', baseRevisionId: target.revision.id }
  ])
  expect(connection.prepare('SELECT count(*) n FROM override_rebase_decisions').get()).toEqual({ n: 1 })
})

it('prevents rewriting audit snapshots or attaching bytes from another lifecycle of the same root', async () => {
  const draft = await saved(),
    target = revision(original),
    owner = await api(),
    prepared = owner.prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: draft.draftId, expectedEditSequence: 1 }
    })
  expect(() =>
    connection.prepare('UPDATE override_rebase_plans SET binding_hash=? WHERE id=?').run(payloadHash('changed'), prepared.rebaseId)
  ).toThrow('OVERRIDE_REBASE_IMMUTABLE')
  expect(() => connection.prepare('DELETE FROM override_rebase_plans WHERE id=?').run(prepared.rebaseId)).toThrow(
    'OVERRIDE_REBASE_IMMUTABLE'
  )
  expect(() => connection.prepare('UPDATE override_rebase_edits SET version=2 WHERE rebase_id=?').run(prepared.rebaseId)).toThrow(
    'OVERRIDE_REBASE_IMMUTABLE'
  )
  expect(() => connection.prepare('DELETE FROM override_rebase_edits WHERE rebase_id=?').run(prepared.rebaseId)).toThrow(
    'OVERRIDE_REBASE_IMMUTABLE'
  )
  const scope = { ...target.scope, lifecycle: JSON.stringify(['source', 'note', Date.now() + 100000]) },
    payload = putDerivedPayload(connection, scope, Buffer.from('different-lifecycle-body'))
  expect(() =>
    connection
      .prepare(
        `INSERT INTO override_rebase_edits(id,rebase_id,version,action,payload_scope_key,payload_id,content_hash,availability,actor,created_at)
    VALUES(?,?,1,'retain',?,?,?,'available',?,1)`
      )
      .run(uuidv7(), prepared.rebaseId, payloadScopeKey(scope), payload, payloadHash('different-lifecycle-body'), actor)
  ).toThrow('PAYLOAD_OWNER_OR_HASH_MISMATCH')
})

it("inherits only another author's explicitly materialized intent after their working draft is discarded and the app restarts", async () => {
  const sourceAuthor = 'original-author',
    ownerA = await drafts(sourceAuthor),
    draftA = ownerA.save({ ref, baseRevisionId: original.revision.id, expectedEditSequence: 0, patches: [merge(), alias()] }),
    appliedId = draftA.constraintIds[0],
    parent = await materializedBoundaryParent({ ...draftA, constraintIds: [appliedId] }, sourceAuthor),
    target = revision(parent)
  expect([...new Set(parent.units.flatMap((item) => item.unit.manualConstraintRefs))]).toEqual([appliedId])
  ownerA.discard({ draftId: draftA.draftId, expectedEditSequence: 1 })
  connection.close()
  open()
  const ownerB = await api(),
    prepared = ownerB.prepare({ ref, candidateRevisionId: target.revision.id }),
    ready = ownerB.assertReady({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId })
  expect(prepared).toMatchObject({ state: 'mapped', constraintCount: 1 })
  expect(ready.sourceConstraintIds).toEqual([appliedId])
  expect(ready.patches.map((patch) => patch.type)).toEqual(['chunk_merge'])
  expect(ready.validated.flatMap((item) => item.boundaries)).toMatchObject([{ id: appliedId, intent: { type: 'must_link' } }])
  const audit = connection
    .prepare('SELECT actor,validation FROM override_rebase_decisions WHERE original_constraint_id=?')
    .get(appliedId) as { actor: string; validation: string }
  expect(audit.actor).toBe(actor)
  expect(JSON.parse(audit.validation).sourceAuthor).toBe(sourceAuthor)
  const bytes = connection.prepare('SELECT payload_id FROM override_rebase_edits WHERE rebase_id=?').get(prepared.rebaseId) as {
    payload_id: string
  }
  expect(readDerivedPayload(connection, bytes.payload_id, target.scope)!.toString()).not.toContain('未发布的私人工作稿')
})

it('does not make an applied constraint depend on an unrelated foreign private constraint payload', async () => {
  const sourceAuthor = 'original-author',
    draftA = (await drafts(sourceAuthor)).save({
      ref,
      baseRevisionId: original.revision.id,
      expectedEditSequence: 0,
      patches: [merge(), alias()]
    }),
    parent = await materializedBoundaryParent({ ...draftA, constraintIds: [draftA.constraintIds[0]] }, sourceAuthor),
    target = revision(parent)
  connection
    .prepare('DELETE FROM derived_payloads WHERE id=(SELECT patch_payload_id FROM manual_unit_constraints WHERE id=?)')
    .run(draftA.constraintIds[1])
  const owner = await api(),
    prepared = owner.prepare({ ref, candidateRevisionId: target.revision.id })
  expect(owner.assertReady({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId }).sourceConstraintIds).toEqual([
    draftA.constraintIds[0]
  ])
})

it('refuses missing applied bytes instead of dropping the actual parent constraint', async () => {
  const sourceAuthor = 'original-author',
    draftA = (await drafts(sourceAuthor)).save({ ref, baseRevisionId: original.revision.id, expectedEditSequence: 0, patches: [merge()] }),
    parent = await materializedBoundaryParent(draftA, sourceAuthor),
    target = revision(parent)
  connection
    .prepare('DELETE FROM derived_payloads WHERE id=(SELECT patch_payload_id FROM manual_unit_constraints WHERE id=?)')
    .run(draftA.constraintIds[0])
  const owner = await api()
  expect(() => owner.prepare({ ref, candidateRevisionId: target.revision.id })).toThrow('NO_PAYLOAD')
  expect(connection.prepare('SELECT count(*) n FROM override_rebase_plans').get()).toEqual({ n: 0 })
})

it('refuses a persisted applied reference whose genuine original revision is a sibling rather than an ancestor', async () => {
  const sourceAuthor = 'original-author',
    sibling = revision(null),
    draftA = (await drafts(sourceAuthor)).save({
      ref,
      baseRevisionId: sibling.revision.id,
      expectedEditSequence: 0,
      patches: [alias(sibling)]
    }),
    parent = revision(original, texts, undefined, false)
  // Deliberately inconsistent stored-reference fixture. Native SourceIR remains
  // actual parser output; this does not pretend a boundary was applied.
  parent.origin = 'human'
  parent.units[0].unit.manualConstraintRefs = draftA.constraintIds
  new RepresentationStore({ connection, vaultId }).writeRevision(parent)
  const target = revision(parent),
    owner = await api()
  expect(() => owner.prepare({ ref, candidateRevisionId: target.revision.id })).toThrow('NO_PAYLOAD')
  expect(connection.prepare('SELECT count(*) n FROM override_rebase_plans').get()).toEqual({ n: 0 })
})

it('does not collapse a current private operation onto an applied operation with a reused ID', async () => {
  const sourceAuthor = 'original-author',
    merged = merge(),
    draftA = (await drafts(sourceAuthor)).save({ ref, baseRevisionId: original.revision.id, expectedEditSequence: 0, patches: [merged] }),
    parent = await materializedBoundaryParent(draftA, sourceAuthor),
    own = (await drafts()).save({
      ref,
      baseRevisionId: parent.revision.id,
      expectedEditSequence: 0,
      patches: [{ ...alias(parent), operationId: merged.operationId }]
    }),
    target = revision(parent),
    owner = await api()
  expect(() =>
    owner.prepare({ ref, candidateRevisionId: target.revision.id, sourceDraft: { draftId: own.draftId, expectedEditSequence: 1 } })
  ).toThrow('DRAFT_CONFLICT')
  expect(connection.prepare('SELECT count(*) n FROM override_rebase_plans').get()).toEqual({ n: 0 })
})

it("combines older-origin applied constraints with the current author's explicit private draft without reading later foreign edits", async () => {
  const sourceAuthor = 'original-author',
    ownerA = await drafts(sourceAuthor),
    draftA = ownerA.save({ ref, baseRevisionId: original.revision.id, expectedEditSequence: 0, patches: [merge()] }),
    first = await materializedBoundaryParent(draftA, sourceAuthor),
    second = await materializedBoundaryParent(draftA, sourceAuthor, first),
    draftB = (await drafts()).save({
      ref,
      baseRevisionId: second.revision.id,
      expectedEditSequence: 0,
      patches: [alias(second, '本次自己的草稿')]
    }),
    target = revision(second)
  ownerA.save({
    ref,
    baseRevisionId: original.revision.id,
    draftId: draftA.draftId,
    expectedEditSequence: 1,
    patches: [alias(original, '他人后来保存但未物化的内容')]
  })
  const ownerB = await api(),
    prepared = ownerB.prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: draftB.draftId, expectedEditSequence: 1 }
    }),
    ready = ownerB.assertReady({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId })
  expect(ready.sourceConstraintIds).toEqual([draftA.constraintIds[0], draftB.constraintIds[0]])
  expect(ready.patches.map((patch) => patch.type)).toEqual(['chunk_merge', 'aux_edit'])
  expect(ready.patches[1]).toMatchObject({ value: '本次自己的草稿' })
  expect(
    ownerB.prepare({ ref, candidateRevisionId: target.revision.id, sourceDraft: { draftId: draftB.draftId, expectedEditSequence: 1 } })
      .rebaseId
  ).toBe(prepared.rebaseId)
})

it('never discovers unmaterialized foreign working drafts when no source draft is explicitly selected', async () => {
  const sourceAuthor = 'original-author',
    foreign = (await drafts(sourceAuthor)).save({ ref, baseRevisionId: original.revision.id, expectedEditSequence: 0, patches: [alias()] }),
    target = revision(original),
    owner = await api(),
    prepared = owner.prepare({ ref, candidateRevisionId: target.revision.id })
  expect(prepared).toMatchObject({ state: 'mapped', constraintCount: 0 })
  expect(owner.assertReady({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId }).patches).toEqual([])
  expect(() =>
    owner.prepare({ ref, candidateRevisionId: target.revision.id, sourceDraft: { draftId: foreign.draftId, expectedEditSequence: 1 } })
  ).toThrow('RESTRICTED')
  expect(connection.prepare('SELECT count(*) n FROM override_rebase_plans').get()).toEqual({ n: 1 })
})

it('rejects a target without the actual source revision lineage before writing mapping evidence', async () => {
  const draft = await saved(),
    target = revision(null),
    owner = await api()
  expect(() =>
    owner.prepare({ ref, candidateRevisionId: target.revision.id, sourceDraft: { draftId: draft.draftId, expectedEditSequence: 1 } })
  ).toThrow('STALE_INPUT')
  expect(connection.prepare('SELECT count(*) n FROM override_rebase_plans').get()).toEqual({ n: 0 })
})

it('keeps overlapping source edits as durable conflicts and leaves the old human draft intact', async () => {
  const draft = await saved(),
    target = changeSource(['新证据改变了原文', ...texts.slice(1)]),
    owner = await api(),
    before = originals(),
    prepared = owner.prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: draft.draftId, expectedEditSequence: 1 }
    })
  expect(prepared).toMatchObject({ state: 'conflicted', constraintCount: 1 })
  connection.close()
  open()
  const restarted = await api()
  expect(restarted.conflicts({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId }).items).toMatchObject([
    { state: 'conflicted', reasonCode: 'ANCHOR_CONTENT_CHANGED', candidateAnchors: [] }
  ])
  expect(() => restarted.assertReady({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId })).toThrow(
    'DRAFT_CONFLICT'
  )
  expect((await drafts()).load({ ref, baseRevisionId: original.revision.id, draftId: draft.draftId })).toMatchObject({
    validity: 'conflicted',
    patches: [{ replacementText: '人工核对的证据' }]
  })
  expect(originals()).toEqual(before)
})

it('maps stable original block identities across a genuine source insertion without matching another equal paragraph', async () => {
  const draft = await saved(),
    target = changeSource([texts[0], ...texts], ['new-block', 'block-0', 'block-1', 'block-2']),
    owner = await api(),
    prepared = owner.prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: draft.draftId, expectedEditSequence: 1 }
    }),
    ready = owner.assertReady({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId })
  expect(prepared.state).toBe('mapped')
  expect(ready.patches[0].anchor.location).toMatchObject({ kind: 'native', blockId: 'block-0' })
  expect(ready.patches[0].anchor.unitId).not.toBe(span().unitId)
})

it('invalidates prepared inheritance when the source changes again or the source draft is edited concurrently', async () => {
  const draft = await saved(),
    target = revision(original),
    owner = await api(),
    prepared = owner.prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: draft.draftId, expectedEditSequence: 1 }
    })
  ;(await drafts()).save({
    ref,
    baseRevisionId: original.revision.id,
    draftId: draft.draftId,
    expectedEditSequence: 1,
    patches: [{ ...correction(), replacementText: '后续编辑' }]
  })
  expect(() => owner.assertReady({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId })).toThrow('DRAFT_CONFLICT')
  const current = (await drafts()).load({ ref, baseRevisionId: original.revision.id, draftId: draft.draftId })!
  const second = owner.prepare({
    ref,
    candidateRevisionId: target.revision.id,
    sourceDraft: { draftId: draft.draftId, expectedEditSequence: current.editSequence }
  })
  expect(() => owner.assertReady({ ref, candidateRevisionId: target.revision.id })).toThrow('DRAFT_CONFLICT')
  changeSource([...texts, '后续原件更新'])
  expect(() => owner.assertReady({ ref, candidateRevisionId: target.revision.id, rebaseId: second.rebaseId })).toThrow('STALE_INPUT')
})

it('rejects wrong-target rebase IDs and rechecks live source access before exposing decision bodies', async () => {
  const draft = await saved(),
    target = revision(original),
    other = revision(original),
    owner = await api(),
    prepared = owner.prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: draft.draftId, expectedEditSequence: 1 }
    })
  expect(() => owner.conflicts({ ref, candidateRevisionId: other.revision.id, rebaseId: prepared.rebaseId })).toThrow('NOT_FOUND')
  const before = connection.prepare('SELECT count(*) n FROM override_rebase_decisions').get()
  connection.prepare("UPDATE notes SET deleted_at=10 WHERE id='note'").run()
  expect(() => owner.conflicts({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId })).toThrow('RESTRICTED')
  expect(connection.prepare('SELECT count(*) n FROM override_rebase_decisions').get()).toEqual(before)
})

it('keeps rebase audit identities while actual root-scope revocation erases every attached byte', async () => {
  const draft = await saved(),
    target = revision(original),
    owner = await api(),
    prepared = owner.prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: draft.draftId, expectedEditSequence: 1 }
    })
  purgeDerivedScope(connection, target.scope)
  expect(() => owner.assertReady({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId })).toThrow('NO_PAYLOAD')
  expect(connection.prepare('SELECT payload_id,availability FROM override_rebase_edits').all()).toEqual([
    { payload_id: null, availability: 'unavailable' }
  ])
  expect(connection.prepare('SELECT count(*) n FROM override_rebase_decisions').get()).toEqual({ n: 1 })
  expect(() => validateRagStorageUpgrade(connection)).not.toThrow()
  expect(() => connection.prepare("UPDATE override_rebase_edits SET availability='available'").run()).toThrow('OVERRIDE_REBASE_IMMUTABLE')
})

it("cancels a prepared rebase durably without discarding or modifying the author's original draft", async () => {
  const draft = await saved(),
    target = revision(original),
    owner = await api(),
    prepared = owner.prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: draft.draftId, expectedEditSequence: 1 }
    }),
    before = originals(),
    input = {
      ref,
      candidateRevisionId: target.revision.id,
      rebaseId: prepared.rebaseId,
      expectedVersion: 0,
      reason: '保留原稿，取消本次构建'
    }
  expect(owner.cancel(input)).toMatchObject({ state: 'canceled', version: 1 })
  connection.close()
  open()
  const restarted = await api()
  expect(() => restarted.assertReady({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId })).toThrow('CANCELED')
  expect(() => restarted.cancel(input)).toThrow('DRAFT_CONFLICT')
  expect(
    (await api()).prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: draft.draftId, expectedEditSequence: 1 }
    })
  ).toMatchObject({ state: 'canceled' })
  expect(connection.prepare('SELECT version,action FROM override_rebase_edits ORDER BY version').all()).toEqual([
    { version: 0, action: 'prepare' },
    { version: 1, action: 'cancel' }
  ])
  expect(originals()).toEqual(before)
})

it.each(['source', 'draft'] as const)(
  'can cancel an exact obsolete rebase after the %s changes without undoing the newer work',
  async (changed) => {
    const draft = await saved(),
      target = revision(original),
      owner = await api(),
      prepared = owner.prepare({
        ref,
        candidateRevisionId: target.revision.id,
        sourceDraft: { draftId: draft.draftId, expectedEditSequence: 1 }
      })
    if (changed === 'source') changeSource([...texts, '后来的原件'])
    else
      (await drafts()).save({
        ref,
        baseRevisionId: original.revision.id,
        draftId: draft.draftId,
        expectedEditSequence: 1,
        patches: [{ ...correction(), replacementText: '后来保存的人工稿' }]
      })
    const before = originals()
    expect(
      owner.cancel({
        ref,
        candidateRevisionId: target.revision.id,
        rebaseId: prepared.rebaseId,
        expectedVersion: 0,
        reason: '取消已过期的构建'
      })
    ).toMatchObject({ state: 'canceled', version: 1 })
    expect(originals()).toEqual(before)
    expect(connection.prepare('SELECT version,action FROM override_rebase_edits ORDER BY version').all()).toEqual([
      { version: 0, action: 'prepare' },
      { version: 1, action: 'cancel' }
    ])
  }
)

it('reconstructs a split point from its persisted two-sided source ranges rather than treating a UI point as native identity', async () => {
  const draft = await saved([split()]),
    target = revision(original),
    owner = await api(),
    prepared = owner.prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: draft.draftId, expectedEditSequence: 1 }
    }),
    ready = owner.assertReady({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId })
  expect(prepared.state).toBe('mapped')
  expect(ready.validated[0].boundaries).toMatchObject([{ id: draft.constraintIds[0], intent: { type: 'must_separate' } }])
  expect(ready.patches[0]).toMatchObject({ type: 'chunk_split', splitAnchor: { location: { kind: 'text', start: 3, end: 3 } } })
})

it('retains a genuine saved must-link even when the next representation already has a single logical owner', async () => {
  const draft = await saved([merge()]),
    target = revision(original, texts, undefined, false),
    sourceOwner = await drafts(),
    old = connection.transaction(() => sourceOwner.readRebaseDraft(draft.draftId, 1))(),
    map = createOverrideAnchorMapper(original.sourceIR, target.sourceIR),
    mapped = (value: SourceSpanRef) => {
      const result = map(value)
      if (result.state !== 'mapped') throw new Error('fixture mapping failed')
      return result.candidate
    },
    constraints: ManualBoundaryConstraint[] = old.constraints
      .flatMap((item) => item.boundaries)
      .map((boundary) => ({
        ...boundary,
        baseRevisionId: target.revision.id,
        anchors: boundary.anchors.map(mapped),
        intent:
          boundary.intent.type === 'must_link'
            ? { ...boundary.intent, spans: boundary.intent.spans.map(mapped) }
            : { ...boundary.intent, left: mapped(boundary.intent.left), right: mapped(boundary.intent.right) }
      })),
    plan = await deriveLogicalUnits(
      {
        sourceIR: target.sourceIR,
        semanticUnits: target.units.map((item) => item.unit),
        recipeId: target.recipeId,
        revisionId: target.revision.id,
        constraints
      },
      {
        assertCurrent() {
          if (!connection.open) throw new Error('CLOSED')
        }
      }
    )
  expect(plan.status).toBe('ready')
  if (plan.status !== 'ready') throw new Error('fixture derivation failed')
  const textMap = createSourceTextMap(target.sourceIR)
  target.origin = 'human'
  target.units = plan.units.map((unit) => {
    const text = unit.orderedSpans
      .map((span) => (target.sourceIR.nodes.find((node) => node.id === span.unitId)!.text === null ? '' : textMap.resolve(span).text))
      .join('')
    return { unit, chunkId: uuidv7(), text, contentHash: payloadHash(text), stableOwner: { type: 'semantic_unit', id: unit.unitId } }
  })
  new RepresentationStore({ connection, vaultId }).writeRevision(target)
  const owner = await api(),
    prepared = owner.prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: draft.draftId, expectedEditSequence: 1 }
    }),
    ready = owner.assertReady({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId })
  expect(prepared.state).toBe('mapped')
  expect(ready.validated.flatMap((item) => item.boundaries)).toMatchObject([
    { id: draft.constraintIds[0], beforeHash: payloadHash(texts[0] + texts[1]), intent: { type: 'must_link', spans: [{}, {}] } }
  ])
  expect(ready.sourceConstraintIds).toEqual(draft.constraintIds)
})

async function joinedOwnerTopology(parent: RevisionBundle) {
  const target = revision(parent, texts, undefined, false),
    a = span(target),
    b = span(target, 1),
    plan = await deriveLogicalUnits(
      {
        sourceIR: target.sourceIR,
        semanticUnits: target.units.map((item) => item.unit),
        recipeId: target.recipeId,
        revisionId: target.revision.id,
        constraints: [
          {
            id: uuidv7(),
            operationId: uuidv7(),
            baseRevisionId: target.revision.id,
            anchors: [a, b],
            beforeHash: payloadHash(texts[0] + texts[1]),
            intent: { type: 'must_link', spans: [a, b] }
          }
        ]
      },
      {
        assertCurrent() {
          if (!connection.open) throw new Error('CLOSED')
        }
      }
    )
  if (plan.status !== 'ready') throw new Error('topology fixture derivation failed')
  const map = createSourceTextMap(target.sourceIR)
  // Engineering owner topology, not a parser/model receipt: the real parsed
  // source stays unchanged while this stored machine fixture has a coarser owner.
  target.units = plan.units.map((value) => {
    const { boundaryEvidence: _evidence, ...data } = value,
      unit = { ...data, basis: 'structure' as const, manualConstraintRefs: [] },
      text = unit.orderedSpans
        .map((span) => (target.sourceIR.nodes.find((node) => node.id === span.unitId)!.text === null ? '' : map.resolve(span).text))
        .join('')
    return { unit, chunkId: uuidv7(), text, contentHash: payloadHash(text), stableOwner: { type: 'semantic_unit', id: unit.unitId } }
  })
  new RepresentationStore({ connection, vaultId }).writeRevision(target)
  return target
}

it.each(['expanded', 'narrowed', 'unchanged'] as const)(
  'does not silently change the complete saved toggle range when its logical owner is %s',
  async (topology) => {
    if (topology === 'narrowed') original = await joinedOwnerTopology(original)
    const anchor = span(),
      toggle: HealthPatch = {
        type: 'chunk_toggle',
        operationId: uuidv7(),
        baseRevisionId: original.revision.id,
        anchor,
        beforeHash: payloadHash(texts[0]),
        semanticUnitRef: anchor,
        enabled: false,
        reason: 'USER_EXCLUSION'
      },
      draft = await saved([toggle]),
      target = topology === 'expanded' ? await joinedOwnerTopology(original) : revision(original),
      owner = await api(),
      prepared = owner.prepare({
        ref,
        candidateRevisionId: target.revision.id,
        sourceDraft: { draftId: draft.draftId, expectedEditSequence: 1 }
      })
    expect(prepared.state).toBe(topology === 'unchanged' ? 'mapped' : 'conflicted')
    if (topology === 'unchanged') {
      const ready = owner.assertReady({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId })
      expect(ready.validated[0].anchors.map((span) => createSourceTextMap(target.sourceIR).resolve(span).text).join('')).toBe(texts[0])
    } else
      expect(() => owner.assertReady({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId })).toThrow(
        'DRAFT_CONFLICT'
      )
  }
)

const codeRef = { vaultId, entityType: 'source' as const, entityId: 'code-source' }
async function storedCode(text: string, parent: RevisionBundle | null, extension: 'ts' | 'py' = 'ts') {
  const bytes = Buffer.from(text),
    hash = payloadHash(bytes),
    directory = mkdtempSync(join(environment.directory, hash + '-')),
    path = join(directory, 'source.' + extension)
  writeFileSync(path, bytes)
  connection.prepare('INSERT OR IGNORE INTO assets(id,ext,size,created_at) VALUES(?,?,?,1)').run(hash, extension, bytes.length)
  if (!parent)
    connection
      .prepare(
        "INSERT INTO sources(id,title,kind,space,asset_id,original_name,accessed_at,created_at,updated_at) VALUES('code-source','Code','document','library',?,?,1,1,1)"
      )
      .run(hash, 'source.' + extension)
  else connection.prepare("UPDATE sources SET asset_id=?,updated_at=updated_at+1 WHERE id='code-source'").run(hash)
  const parserProfileId = uuidv7(),
    revisionId = uuidv7(),
    parsed = await parseCode(path, extension, { nativeArtifact: true }),
    payload = readNativeArtifact(parsed.nativeArtifact),
    artifact = createNativeArtifact('code', bytes, payload.engine, payload.nodes, {
      ...(payload.raw as Record<string, unknown>),
      syntax: actualCst(bytes, extension === 'py' ? 'python' : 'typescript', path)
    }),
    units = buildCodeUnits(artifact, { rootRef: codeRef, snapshotHash: hash, parserProfileId, revisionId }),
    map = createSourceTextMap(units.sourceIR)
  connection
    .prepare(
      "INSERT INTO parser_profiles(id,engine,package_version,runtime_capabilities,profile_hash,created_at) VALUES(?,'jiwei-code-input','native-v2','{}',?,1)"
    )
    .run(parserProfileId, payloadHash(parserProfileId))
  const epoch = connection.prepare("SELECT epoch FROM source_input_epochs WHERE root_type='source' AND root_id='code-source'").get() as {
      epoch: number
    },
    result: RevisionBundle = {
      revision: { vaultId, id: revisionId },
      parentRevision: parent?.revision ?? null,
      sourceIR: units.sourceIR,
      artifactBytes: artifact.bytes,
      scope: { rootType: 'source', rootId: 'code-source', lifecycle: JSON.stringify(['source', 'code-source', null]) },
      origin: 'machine',
      sourceEpoch: epoch.epoch,
      recipeId: uuidv7(),
      author: 'machine',
      reasonCode: 'SOURCE_INGEST',
      units: units.semanticUnits.map((unit) => {
        const text = unit.orderedSpans
          .map((span) => (units.sourceIR.nodes.find((node) => node.id === span.unitId)!.text ? map.resolve(span).text : ''))
          .join('')
        return { unit, chunkId: uuidv7(), text, contentHash: payloadHash(text), stableOwner: { type: 'semantic_unit', id: unit.unitId } }
      }),
      projections: [],
      nativeMappings: []
    }
  new RepresentationStore({ connection, vaultId }).writeRevision(result)
  return result
}

it('inherits a verified file constraint when malformed CST contains an empty missing-node relation', async () => {
  const text = 'def invalid(:\n    return BROKEN_CODE_FACT\n',
    old = await storedCode(text, null, 'py'),
    missing = old.sourceIR.nodes.filter((node) => node.text === ''),
    endpoints = old.units.flatMap((item) => item.unit.relations).flatMap((edge) => [edge.from.unitId, edge.to.unitId])
  expect(missing.length).toBeGreaterThan(0)
  expect(missing.some((node) => endpoints.includes(node.id))).toBe(true)
  const forged = structuredClone(old.units.map((item) => item.unit)),
    emptyId = missing[0].id,
    emptyEdge = forged.flatMap((unit) => unit.relations).find((edge) => edge.to.unitId === emptyId || edge.from.unitId === emptyId)!,
    endpoint = emptyEdge.from.unitId === emptyId ? emptyEdge.from : emptyEdge.to
  endpoint.textRange = { start: 0, end: 1, rangeHash: payloadHash('') }
  expect(() => createOverrideRelationReplay(old.sourceIR, forged)).toThrow('SOURCE_TEXT_RANGE_INVALID')
  const node = old.sourceIR.nodes.find((node) => node.text === text)!,
    anchor = createSourceTextMap(old.sourceIR).slice(node.id, 0, [...text].length).span,
    operationId = uuidv7(),
    draft = (await drafts()).save({
      ref: codeRef,
      baseRevisionId: old.revision.id,
      expectedEditSequence: 0,
      patches: [
        {
          type: 'aux_edit',
          operationId,
          baseRevisionId: old.revision.id,
          anchor,
          unitRef: anchor,
          beforeHash: payloadHash(text),
          field: 'label',
          value: 'Human reviewed malformed source',
          origin: 'human',
          reason: 'HUMAN_AUXILIARY_EDIT'
        }
      ]
    }),
    target = await storedCode(text, old, 'py'),
    owner = await api(),
    adopted = owner.prepareAndAdopt({
      ref: codeRef,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: draft.draftId, expectedEditSequence: draft.editSequence }
    }),
    view = (await drafts()).load({ ref: codeRef, baseRevisionId: target.revision.id, draftId: adopted.draftId })
  expect(view).toMatchObject({ validity: 'valid', patches: [{ operationId, type: 'aux_edit', value: 'Human reviewed malformed source' }] })
  expect(
    owner.assertReady({ ref: codeRef, candidateRevisionId: target.revision.id, rebaseId: adopted.rebase!.rebaseId }).patches
  ).toHaveLength(1)
  const reader = await drafts()
  expect(connection.transaction(() => reader.readRebaseRevision(old.revision.id, codeRef).revision.sourceIR)()).toEqual(old.sourceIR)
})

it.each(['First', 'Second'] as const)('reads actual stored CST artifacts when rebasing into namespace %s', async (namespace) => {
  const old = await storedCode('namespace First { export function target() { return 1; } }\n', null),
    node = old.sourceIR.nodes.find((node) =>
      node.nativeRefs.some((span) => span.location.kind === 'code' && span.location.symbol === 'target')
    )!,
    anchor = createSourceTextMap(old.sourceIR).slice(node.id, 0, [...node.text!].length).span
  expect(createSourceTextMap(old.sourceIR).resolve(anchor).text).toBe('function target() { return 1; }')
  const draft = (await drafts()).save({
      ref: codeRef,
      baseRevisionId: old.revision.id,
      expectedEditSequence: 0,
      patches: [
        {
          type: 'text_correct',
          operationId: uuidv7(),
          baseRevisionId: old.revision.id,
          anchor,
          beforeHash: payloadHash('function target() { return 1; }'),
          targetSpan: anchor,
          replacementText: 'function target() { return 2; }',
          reason: 'HUMAN_CORRECTION'
        }
      ]
    }),
    target = await storedCode('// actual insertion\nnamespace ' + namespace + ' { export function target() { return 1; } }\n', old),
    owner = await api(),
    prepared = owner.prepare({
      ref: codeRef,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: draft.draftId, expectedEditSequence: 1 }
    })
  if (namespace === 'First')
    expect(owner.assertReady({ ref: codeRef, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId }).patches).toMatchObject(
      [{ replacementText: 'function target() { return 2; }' }]
    )
  else
    expect(() => owner.assertReady({ ref: codeRef, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId })).toThrow(
      'DRAFT_CONFLICT'
    )
})

it('does not replay a mapped must-link across a newly introduced hard structural boundary', async () => {
  const draft = await saved([merge()]),
    state = jsonToYState({
      type: 'doc',
      content: [
        { type: 'paragraph', attrs: { id: 'block-0' }, content: [{ type: 'text', text: texts[0] }] },
        { type: 'heading', attrs: { id: 'new-heading', level: 1 }, content: [{ type: 'text', text: '新增章节' }] },
        ...texts
          .slice(1)
          .map((text, index) => ({ type: 'paragraph', attrs: { id: 'block-' + (index + 1) }, content: [{ type: 'text', text }] }))
      ]
    })
  connection.prepare("UPDATE note_docs SET state=?,updated_at=updated_at+1 WHERE note_id='note'").run(Buffer.from(state))
  const target = revision(original, texts, state),
    owner = await api(),
    prepared = owner.prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: draft.draftId, expectedEditSequence: 1 }
    })
  expect(prepared.state).toBe('conflicted')
  expect(() => owner.assertReady({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId })).toThrow('DRAFT_CONFLICT')
})

it('records exact-plan discard with CAS and keeps old snapshots and original constraints after restart', async () => {
  const draft = await saved(),
    target = changeSource(['已更新证据甲', ...texts.slice(1)]),
    owner = await api(),
    prepared = owner.prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: draft.draftId, expectedEditSequence: 1 }
    }),
    before = originals(),
    originalRows = connection.prepare('SELECT * FROM manual_unit_constraints').all(),
    input = {
      ref,
      candidateRevisionId: target.revision.id,
      rebaseId: prepared.rebaseId,
      constraintId: draft.constraintIds[0],
      expectedVersion: 0,
      decision: 'discard' as const,
      reason: '人工核对后放弃旧修正'
    }
  const resolved = owner.resolve(input)
  expect(resolved).toMatchObject({ rebaseId: prepared.rebaseId, version: 1, state: 'mapped' })
  expect(() => owner.resolve(input)).toThrow('DRAFT_CONFLICT')
  expect(owner.conflicts({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId }).items).toMatchObject([
    { constraintId: draft.constraintIds[0], state: 'discarded', version: 1, reasonCode: 'HUMAN_DISCARDED' }
  ])
  connection.close()
  open()
  const ready = (await api()).assertReady({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId })
  expect(ready.patches).toEqual([])
  expect(connection.prepare('SELECT * FROM manual_unit_constraints').all()).toEqual(originalRows)
  expect(connection.prepare('SELECT version,action FROM override_rebase_edits ORDER BY version').all()).toEqual([
    { version: 0, action: 'prepare' },
    { version: 1, action: 'discard' }
  ])
  expect(originals()).toEqual(before)
})

it('requires an exact current plan for every decision, including discard, without changing a sibling plan', async () => {
  const draft = await saved(),
    a = revision(original),
    b = revision(original),
    owner = await api(),
    pa = owner.prepare({ ref, candidateRevisionId: a.revision.id, sourceDraft: { draftId: draft.draftId, expectedEditSequence: 1 } }),
    pb = owner.prepare({ ref, candidateRevisionId: b.revision.id, sourceDraft: { draftId: draft.draftId, expectedEditSequence: 1 } }),
    input = {
      ref,
      candidateRevisionId: a.revision.id,
      rebaseId: pb.rebaseId,
      constraintId: draft.constraintIds[0],
      expectedVersion: 0,
      decision: 'discard' as const,
      reason: '核对后放弃'
    }
  expect(() => owner.resolve(input)).toThrow('NOT_FOUND')
  expect(() => owner.resolve({ ...input, rebaseId: pa.rebaseId, constraintId: uuidv7() })).toThrow('NOT_FOUND')
  for (const patch of [{ rebaseId: undefined }, { ref: undefined }, { candidateRevisionId: undefined }])
    expect(() => owner.resolve({ ...input, ...patch })).toThrow('INVALID_INPUT')
  expect(connection.prepare('SELECT count(*) n FROM override_rebase_edits').get()).toEqual({ n: 2 })
  expect(owner.assertReady({ ref, candidateRevisionId: b.revision.id, rebaseId: pb.rebaseId }).version).toBe(0)
})

it('retains only the live verified correspondence and refuses a content conflict without writing a decision', async () => {
  const draft = await saved(),
    target = changeSource(['原件已改变', ...texts.slice(1)]),
    owner = await api(),
    prepared = owner.prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: draft.draftId, expectedEditSequence: 1 }
    }),
    input = {
      ref,
      candidateRevisionId: target.revision.id,
      rebaseId: prepared.rebaseId,
      constraintId: draft.constraintIds[0],
      expectedVersion: 0,
      decision: 'retain' as const,
      verifiedTargetAnchors: [span(target)],
      reason: '保留不能跳过核验'
    }
  expect(() => owner.resolve(input)).toThrow('DRAFT_CONFLICT')
  expect(connection.prepare('SELECT count(*) n FROM override_rebase_decisions').get()).toEqual({ n: 1 })
  expect(connection.prepare('SELECT count(*) n FROM override_rebase_edits').get()).toEqual({ n: 1 })
})

it('stores explicit changed-text remapping as a new human decision while preserving original author and beforeHash', async () => {
  const draft = await saved(),
    target = changeSource(['人工重定位后的当前证据😀', ...texts.slice(1)]),
    owner = await api(),
    prepared = owner.prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: draft.draftId, expectedEditSequence: 1 }
    }),
    rows = connection.prepare('SELECT * FROM manual_unit_constraints').all(),
    conflicts = owner.conflicts({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId }).items
  expect(conflicts[0].remapAnchors).toHaveLength(1)
  const resolved = owner.resolve({
    ref,
    candidateRevisionId: target.revision.id,
    rebaseId: prepared.rebaseId,
    constraintId: draft.constraintIds[0],
    expectedVersion: 0,
    decision: 'remap',
    verifiedTargetAnchors: [span(target)],
    reason: '逐字核对新位置后采用旧修正'
  })
  expect(resolved).toMatchObject({ version: 1, state: 'mapped' })
  connection.close()
  open()
  const ready = (await api()).assertReady({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId })
  expect(ready.patches).toMatchObject([
    { type: 'text_correct', replacementText: '人工核对的证据', beforeHash: payloadHash('人工重定位后的当前证据😀') }
  ])
  expect(connection.prepare('SELECT * FROM manual_unit_constraints').all()).toEqual(rows)
  const audits = connection.prepare('SELECT state,validation FROM override_rebase_decisions ORDER BY created_at,id').all() as {
    state: string
    validation: string
  }[]
  expect(audits).toHaveLength(2)
  expect(JSON.parse(audits[1].validation)).toMatchObject({ sourceAuthor: actor, reasonCode: 'HUMAN_REMAPPED' })
})

it('retains a verified mapping only for exactly reviewed anchors, including an explicit reversal of discard', async () => {
  const draft = await saved(),
    target = revision(original),
    owner = await api(),
    prepared = owner.prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: draft.draftId, expectedEditSequence: 1 }
    }),
    anchors = owner.conflicts({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId }).items[0].candidateAnchors,
    input = {
      ref,
      candidateRevisionId: target.revision.id,
      rebaseId: prepared.rebaseId,
      constraintId: draft.constraintIds[0],
      expectedVersion: 0,
      decision: 'retain' as const,
      verifiedTargetAnchors: anchors,
      reason: '核对后明确保留'
    }
  expect(() => owner.resolve({ ...input, verifiedTargetAnchors: [span(target, 1)] })).toThrow('DRAFT_CONFLICT')
  expect(owner.resolve(input)).toMatchObject({ state: 'mapped', version: 1 })
  const { verifiedTargetAnchors: _anchors, ...binding } = input
  owner.resolve({ ...binding, decision: 'discard', expectedVersion: 1 })
  expect(owner.resolve({ ...input, expectedVersion: 2 })).toMatchObject({ state: 'mapped', version: 3 })
  expect(owner.assertReady({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId }).retainedConstraintIds).toEqual(
    draft.constraintIds
  )
})

it('remaps a split using explicit two-sided native ranges and preserves its normalized boundary across restart', async () => {
  const draft = await saved([split()]),
    targetText = '更新😀证据内容甲',
    target = changeSource([targetText, ...texts.slice(1)]),
    owner = await api(),
    prepared = owner.prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: draft.draftId, expectedEditSequence: 1 }
    }),
    conflict = owner.conflicts({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId }).items[0],
    sourceMap = createSourceTextMap(target.sourceIR),
    targetSpan = span(target),
    targets = conflict.remapAnchors!.map((old) =>
      old.textRange!.end === [...texts[0]].length && old.textRange!.start === 0
        ? targetSpan
        : old.textRange!.start === 0
          ? sourceMap.slice(targetSpan.unitId, 0, 4).span
          : sourceMap.slice(targetSpan.unitId, 4, [...targetText].length).span
    )
  expect(conflict.state).toBe('conflicted')
  expect(conflict.remapAnchors).toHaveLength(3)
  owner.resolve({
    ref,
    candidateRevisionId: target.revision.id,
    rebaseId: prepared.rebaseId,
    constraintId: draft.constraintIds[0],
    expectedVersion: 0,
    decision: 'remap',
    verifiedTargetAnchors: targets,
    reason: '重新核对新原文中的拆分位置'
  })
  connection.close()
  open()
  const ready = (await api()).assertReady({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId })
  expect(ready.patches[0]).toMatchObject({
    type: 'chunk_split',
    beforeHash: payloadHash(targetText),
    splitAnchor: { location: { start: 4, end: 4 } }
  })
  expect(ready.validated[0].boundaries).toMatchObject([
    {
      id: draft.constraintIds[0],
      beforeHash: payloadHash(targetText),
      intent: { type: 'must_separate', left: { textRange: { end: 4 } }, right: { textRange: { start: 4 } } }
    }
  ])
})

it('discards only the selected compound boundary and actually derives the remaining intent without resurrecting it', async () => {
  const a = span(),
    b = span(original, 1),
    map = createSourceTextMap(original.sourceIR),
    left = map.slice(a.unitId, 0, 3).span,
    right = map.slice(a.unitId, 3, [...texts[0]].length).span,
    patch: HealthPatch = {
      type: 'chunk_boundary',
      operationId: uuidv7(),
      baseRevisionId: original.revision.id,
      anchor: a,
      beforeHash: payloadHash(texts[0]),
      unitRefs: [a, b],
      newSpanSet: [left, right, b],
      coverageExplanation: '保留原文并设置两处边界'
    },
    draft = await saved([patch]),
    target = revision(original),
    owner = await api(),
    prepared = owner.prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: draft.draftId, expectedEditSequence: 1 }
    })
  expect(draft.constraintIds).toHaveLength(2)
  owner.resolve({
    ref,
    candidateRevisionId: target.revision.id,
    rebaseId: prepared.rebaseId,
    constraintId: draft.constraintIds[0],
    expectedVersion: 0,
    decision: 'discard',
    reason: '只放弃第一处切分边界'
  })
  const ready = owner.assertReady({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId })
  expect(ready.retainedConstraintIds).toEqual([draft.constraintIds[1]])
  expect(ready.discardedConstraintIds).toEqual([draft.constraintIds[0]])
  expect(ready.validated.flatMap((item) => item.boundaries).map((boundary) => boundary.id)).toEqual([draft.constraintIds[1]])
  const planned = await deriveLogicalUnits(
    {
      sourceIR: target.sourceIR,
      semanticUnits: target.units.map((item) => item.unit),
      recipeId: target.recipeId,
      revisionId: target.revision.id,
      constraints: ready.validated.flatMap((item) => item.boundaries)
    },
    {
      assertCurrent() {
        if (!connection.open) throw new Error('CLOSED')
      }
    }
  )
  expect(planned.status).toBe('ready')
  if (planned.status !== 'ready') throw new Error('actual remaining boundary derivation failed')
  const source = span(target),
    layout = createLogicalContentLayout(target.sourceIR, planned.units, target.revision.id),
    bodyUnits = planned.units.filter(
      (unit) =>
        layout.owners.get(unit.unitId) === unit.unitId && layout.bodies.get(unit.unitId)?.some((part) => part.span.unitId === source.unitId)
    )
  expect(bodyUnits).toHaveLength(1)
})

it.each(['source', 'draft', 'policy', 'cancel'] as const)(
  'rejects decisions after %s changed and leaves all plan history untouched',
  async (change) => {
    const draft = await saved(),
      target = revision(original),
      owner = await api(),
      prepared = owner.prepare({
        ref,
        candidateRevisionId: target.revision.id,
        sourceDraft: { draftId: draft.draftId, expectedEditSequence: 1 }
      })
    if (change === 'source') changeSource(['后续变化', ...texts.slice(1)])
    if (change === 'draft')
      (await drafts()).save({ ref, baseRevisionId: original.revision.id, draftId: draft.draftId, expectedEditSequence: 1, patches: [] })
    if (change === 'policy') connection.prepare("UPDATE notes SET ai_excluded=1 WHERE id='note'").run()
    if (change === 'cancel')
      owner.cancel({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId, expectedVersion: 0, reason: '取消候选' })
    const before = {
      edits: connection.prepare('SELECT * FROM override_rebase_edits').all(),
      decisions: connection.prepare('SELECT * FROM override_rebase_decisions').all()
    }
    expect(() =>
      owner.resolve({
        ref,
        candidateRevisionId: target.revision.id,
        rebaseId: prepared.rebaseId,
        constraintId: draft.constraintIds[0],
        expectedVersion: 0,
        decision: 'discard',
        reason: '旧页面上的决定'
      })
    ).toThrow()
    expect({
      edits: connection.prepare('SELECT * FROM override_rebase_edits').all(),
      decisions: connection.prepare('SELECT * FROM override_rebase_decisions').all()
    }).toEqual(before)
  }
)

it.each(['aux_edit', 'chunk_toggle', 'chunk_merge'] as const)(
  'explicitly remaps %s with changed source bytes while retaining its human value and intent',
  async (type) => {
    const a = span(),
      patch: HealthPatch =
        type === 'aux_edit'
          ? alias(original, '原有人工标记')
          : type === 'chunk_merge'
            ? merge()
            : {
                type: 'chunk_toggle',
                operationId: uuidv7(),
                baseRevisionId: original.revision.id,
                anchor: a,
                beforeHash: payloadHash(texts[0]),
                semanticUnitRef: a,
                enabled: false,
                reason: '人工停用噪声'
              },
      draft = await saved([patch]),
      target = changeSource(['已核对的新证据甲', ...texts.slice(1)]),
      owner = await api(),
      prepared = owner.prepare({
        ref,
        candidateRevisionId: target.revision.id,
        sourceDraft: { draftId: draft.draftId, expectedEditSequence: 1 }
      }),
      conflict = owner.conflicts({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId }).items[0],
      targets = conflict.remapAnchors!.map((old) => {
        if (old.location.kind !== 'native') throw new Error('fixture native anchor')
        const block = old.location.blockId,
          index = ['block-0', 'block-1', 'block-2'].indexOf(block!)
        if (index < 0) throw new Error('fixture block identity')
        return span(target, index)
      })
    owner.resolve({
      ref,
      candidateRevisionId: target.revision.id,
      rebaseId: prepared.rebaseId,
      constraintId: draft.constraintIds[0],
      expectedVersion: 0,
      decision: 'remap',
      verifiedTargetAnchors: targets,
      reason: '人工重新核对该操作的全部源跨度'
    })
    const ready = owner.assertReady({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId })
    expect(ready.patches[0]).toMatchObject({ type, operationId: patch.operationId, beforeHash: payloadHash('已核对的新证据甲') })
    if (type === 'aux_edit') expect(ready.patches[0]).toMatchObject({ value: '原有人工标记', origin: 'human' })
    if (type === 'chunk_toggle') expect(ready.patches[0]).toMatchObject({ enabled: false })
    if (type === 'chunk_merge')
      expect(ready.validated[0].boundaries).toMatchObject([{ id: draft.constraintIds[0], intent: { type: 'must_link' } }])
  }
)

it('materializes a genuine inherited target draft with new constraint IDs and preserved source authorship', async () => {
  const draft = await saved([merge()]),
    target = revision(original),
    owner = await api(),
    prepared = owner.prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: draft.draftId, expectedEditSequence: 1 }
    }),
    before = originals(),
    adopted = owner.adoptDraft({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId, expectedVersion: 0 })
  expect(adopted).toMatchObject({
    ref,
    baseRevisionId: target.revision.id,
    editSequence: 1,
    validity: 'valid',
    rebase: { rebaseId: prepared.rebaseId, version: 0, state: 'ready' }
  })
  expect(adopted.constraintIds).toHaveLength(1)
  expect(adopted.constraintIds[0]).not.toBe(draft.constraintIds[0])
  const reader = await drafts(),
    loaded = connection.transaction(() => reader.readRebaseDraft(adopted.draftId, adopted.editSequence))()
  expect(loaded.constraints[0]).toMatchObject({
    author: actor,
    reason: 'INHERITED_CONSTRAINT',
    provenance: { rebaseId: prepared.rebaseId, sourceConstraintId: draft.constraintIds[0], originalAuthor: actor }
  })
  const { drafts: beforeDrafts, ...beforeFacts } = before,
    { drafts: afterDrafts, ...afterFacts } = originals()
  expect(afterFacts).toEqual(beforeFacts)
  expect(afterDrafts.filter((row) => (row as { id: string }).id === draft.draftId)).toEqual(beforeDrafts)
})

it('keeps adopted normalized intent after clearing and undo/redo, despite later changes to the original private draft', async () => {
  const sourceOwner = await drafts(),
    sourceDraft = await saved([merge()]),
    target = revision(original),
    owner = await api(),
    prepared = owner.prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: sourceDraft.draftId, expectedEditSequence: 1 }
    }),
    adopted = owner.adoptDraft({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId, expectedVersion: 0 })
  sourceOwner.save({ ref, baseRevisionId: original.revision.id, draftId: sourceDraft.draftId, expectedEditSequence: 1, patches: [alias()] })
  sourceOwner.discard({ draftId: sourceDraft.draftId, expectedEditSequence: 2 })
  const cleared = sourceOwner.save({
    ref,
    baseRevisionId: target.revision.id,
    draftId: adopted.draftId,
    expectedEditSequence: 1,
    patches: []
  })
  expect(cleared.constraintIds).toEqual([])
  connection.close()
  open()
  const restarted = await drafts(),
    undone = restarted.edit({ draftId: adopted.draftId, expectedEditSequence: 2, action: 'undo' }),
    restored = connection.transaction(() => restarted.readRebaseDraft(adopted.draftId, undone.editSequence))()
  expect(restored.constraints[0].boundaries).toMatchObject([{ intent: { type: 'must_link' } }])
  expect(restored.constraints[0].provenance?.sourceConstraintId).toBe(sourceDraft.constraintIds[0])
  const redone = restarted.edit({ draftId: adopted.draftId, expectedEditSequence: 3, action: 'redo' })
  expect(redone.constraintIds).toEqual([])
  expect(restarted.load({ ref, baseRevisionId: target.revision.id, draftId: adopted.draftId })?.patches).toEqual([])
})

it('materializes unresolved rebase as an explicitly conflicted target draft instead of a valid empty draft', async () => {
  const sourceDraft = await saved(),
    target = changeSource(['原件变化后的内容', ...texts.slice(1)]),
    owner = await api(),
    prepared = owner.prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: sourceDraft.draftId, expectedEditSequence: 1 }
    }),
    adopted = owner.adoptDraft({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId, expectedVersion: 0 })
  expect(adopted).toMatchObject({ validity: 'conflicted', rebase: { state: 'conflicted', rebaseId: prepared.rebaseId } })
  expect(adopted.conflicts).toMatchObject([{ constraintId: sourceDraft.constraintIds[0], state: 'conflicted' }])
  expect((await drafts()).load({ ref, baseRevisionId: target.revision.id, draftId: adopted.draftId })).toMatchObject({
    validity: 'conflicted',
    patches: []
  })
  const preview = await (await drafts()).previewChange({ draftId: adopted.draftId, expectedEditSequence: adopted.editSequence })
  expect(preview.patches).toEqual([])
  expect(preview.draftValidity).toBe('conflicted')
  expect(preview.impact.overrideConflicts.map((item) => item.constraintId)).toEqual(sourceDraft.constraintIds)
})

it('previews every mapped action and original unresolved intent without granting a conflicted draft candidate authority', async () => {
  const second: HealthPatch = {
      ...correction(),
      operationId: uuidv7(),
      anchor: span(original, 1),
      targetSpan: span(original, 1),
      beforeHash: payloadHash(texts[1]),
      replacementText: '第二项完整人工修正'
    },
    sourceDraft = await saved([correction(), second]),
    target = changeSource(['原件变化后的内容', ...texts.slice(1)]),
    owner = await api(),
    adopted = owner.prepareAndAdopt({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: sourceDraft.draftId, expectedEditSequence: 1 }
    }),
    reader = await drafts(),
    before = originals(),
    preview = await reader.previewChange({ draftId: adopted.draftId, expectedEditSequence: adopted.editSequence })
  expect(preview.draftValidity).toBe('conflicted')
  expect(preview.patches).toMatchObject([{ operationId: second.operationId, replacementText: '第二项完整人工修正' }])
  expect(preview.impact.overrideConflicts).toMatchObject([
    {
      constraintId: sourceDraft.constraintIds[0],
      state: 'conflicted',
      reasonCode: 'ANCHOR_CONTENT_CHANGED',
      originalPatch: { replacementText: correction().replacementText },
      originalTexts: [{ text: texts[0] }]
    }
  ])
  expect(preview.logicalChanges).toContainEqual(expect.objectContaining({ beforeText: texts[1], afterText: '第二项完整人工修正' }))
  expect(preview.projectionChanges).toMatchObject({ state: 'unavailable', reasonCode: 'DRAFT_CONFLICT' })
  expect(preview.encodingChanges.every((item) => item.state === 'unavailable' && item.reasonCode === 'DRAFT_CONFLICT')).toBe(true)
  const changes = connection.prepare('SELECT total_changes() n').get()
  await expect(reader.confirmChange({ previewToken: preview.previewToken, idempotencyKey: 'conflicted-preview-key' })).rejects.toThrow(
    'DRAFT_CONFLICT'
  )
  expect(connection.prepare('SELECT total_changes() n').get()).toEqual(changes)
  expect(originals()).toEqual(before)
  expect(connection.prepare("SELECT count(*) n FROM jobs WHERE kind='health.correction'").get()).toEqual({ n: 0 })
})

it('never replaces an unrelated working target draft or adopts a stale plan version', async () => {
  const sourceDraft = await saved(),
    target = revision(original),
    owner = await api(),
    prepared = owner.prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: sourceDraft.draftId, expectedEditSequence: 1 }
    }),
    targetOwner = await drafts(),
    existing = targetOwner.save({
      ref,
      baseRevisionId: target.revision.id,
      expectedEditSequence: 0,
      patches: [alias(target, '目标现有工作')]
    }),
    before = connection.prepare('SELECT * FROM representation_draft_edits').all()
  expect(() => owner.adoptDraft({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId, expectedVersion: 1 })).toThrow(
    'DRAFT_CONFLICT'
  )
  expect(() => owner.adoptDraft({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId, expectedVersion: 0 })).toThrow(
    'DRAFT_CONFLICT'
  )
  expect(connection.prepare('SELECT * FROM representation_draft_edits').all()).toEqual(before)
  expect(targetOwner.load({ ref, baseRevisionId: target.revision.id, draftId: existing.draftId })?.patches).toMatchObject([
    { value: '目标现有工作' }
  ])
})

it('adopts actual native Cornell coalescing and preserves the inherited must-link through unrelated saves and undo', async () => {
  const sourceDraft = await saved([merge()]),
    state = jsonToYState({
      type: 'doc',
      content: [
        {
          type: 'cornellRow',
          attrs: { id: 'cornell-row' },
          content: [
            { type: 'cornellCue', attrs: { id: 'cue' }, content: [{ type: 'paragraph', attrs: { id: 'cue-empty' } }] },
            {
              type: 'cornellBody',
              attrs: { id: 'body' },
              content: texts
                .slice(0, 2)
                .map((text, index) => ({ type: 'paragraph', attrs: { id: 'block-' + index }, content: [{ type: 'text', text }] }))
            }
          ]
        },
        { type: 'paragraph', attrs: { id: 'block-2' }, content: [{ type: 'text', text: texts[2] }] }
      ]
    })
  connection.prepare("UPDATE note_docs SET state=?,updated_at=updated_at+1 WHERE note_id='note'").run(Buffer.from(state))
  const target = revision(original, texts, state),
    owner = await api(),
    prepared = owner.prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: sourceDraft.draftId, expectedEditSequence: 1 }
    }),
    adopted = owner.adoptDraft({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId, expectedVersion: 0 }),
    targetOwner = await drafts(),
    loaded = targetOwner.load({ ref, baseRevisionId: target.revision.id, draftId: adopted.draftId })!
  expect(prepared.state).toBe('mapped')
  const layout = createLogicalContentLayout(
      target.sourceIR,
      target.units.map((item) => item.unit),
      target.revision.id
    ),
    firstOwners = target.units.filter(
      (item) =>
        layout.owners.get(item.unit.unitId) === item.unit.unitId &&
        layout.bodies.get(item.unit.unitId)?.some((part) => [span(target, 0).unitId, span(target, 1).unitId].includes(part.span.unitId))
    )
  expect(firstOwners).toHaveLength(1)
  const extra = alias(target, '核对后的辅助标记')
  targetOwner.save({
    ref,
    baseRevisionId: target.revision.id,
    draftId: adopted.draftId,
    expectedEditSequence: 1,
    patches: [...loaded.patches, extra]
  })
  const read = () =>
    connection.transaction(() =>
      targetOwner.readRebaseDraft(
        adopted.draftId,
        targetOwner.load({ ref, baseRevisionId: target.revision.id, draftId: adopted.draftId })!.editSequence
      )
    )()
  expect(read().constraints.find((item) => item.patch.type === 'chunk_merge')?.boundaries).toMatchObject([
    { intent: { type: 'must_link' } }
  ])
  targetOwner.edit({ draftId: adopted.draftId, expectedEditSequence: 2, action: 'undo' })
  expect(read().patches.map((patch) => patch.type)).toEqual(['chunk_merge'])
  expect(read().constraints[0].provenance?.sourceConstraintId).toBe(sourceDraft.constraintIds[0])
})

it("keeps another author's adopted original provenance without depending on an unrelated lost private payload", async () => {
  const sourceAuthor = 'original-author',
    sourceOwner = await drafts(sourceAuthor),
    sourceDraft = sourceOwner.save({
      ref,
      baseRevisionId: original.revision.id,
      expectedEditSequence: 0,
      patches: [merge(), alias(original, 'PRIVATE_UNAPPLIED_VALUE')]
    }),
    parent = await materializedBoundaryParent({ ...sourceDraft, constraintIds: [sourceDraft.constraintIds[0]] }, sourceAuthor),
    target = revision(parent),
    owner = await api(),
    prepared = owner.prepare({ ref, candidateRevisionId: target.revision.id }),
    adopted = owner.adoptDraft({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId, expectedVersion: 0 })
  sourceOwner.discard({ draftId: sourceDraft.draftId, expectedEditSequence: 1 })
  connection
    .prepare('DELETE FROM derived_payloads WHERE id=(SELECT patch_payload_id FROM manual_unit_constraints WHERE id=?)')
    .run(sourceDraft.constraintIds[1])
  connection.close()
  open()
  const targetOwner = await drafts(),
    loaded = targetOwner.load({ ref, baseRevisionId: target.revision.id, draftId: adopted.draftId })!,
    inherited = connection.transaction(() => targetOwner.readRebaseDraft(adopted.draftId, loaded.editSequence))().constraints[0]
  expect(inherited).toMatchObject({
    author: sourceAuthor,
    reason: 'INHERITED_CONSTRAINT',
    provenance: {
      originalAuthor: sourceAuthor,
      sourceConstraintId: sourceDraft.constraintIds[0],
      originalConstraintId: sourceDraft.constraintIds[0]
    }
  })
  expect(JSON.stringify(loaded)).not.toContain('PRIVATE_UNAPPLIED_VALUE')
})

it('does not label a same-ID human edit as inherited and restores the original provenance only on undo', async () => {
  const sourceDraft = await saved([alias(original, '原人工标记')]),
    target = revision(original),
    owner = await api(),
    prepared = owner.prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: sourceDraft.draftId, expectedEditSequence: 1 }
    }),
    adopted = owner.adoptDraft({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId, expectedVersion: 0 }),
    targetOwner = await drafts(),
    initial = targetOwner.load({ ref, baseRevisionId: target.revision.id, draftId: adopted.draftId })!,
    patch = initial.patches[0]
  if (patch.type !== 'aux_edit') throw new Error('fixture auxiliary patch')
  targetOwner.save({
    ref,
    baseRevisionId: target.revision.id,
    draftId: adopted.draftId,
    expectedEditSequence: 1,
    patches: [{ ...patch, value: '新人工标记' }]
  })
  const edited = connection.transaction(() => targetOwner.readRebaseDraft(adopted.draftId, 2))().constraints[0]
  expect(edited.reason).toBe('HUMAN_DRAFT')
  expect(edited.provenance).toBeUndefined()
  targetOwner.edit({ draftId: adopted.draftId, expectedEditSequence: 2, action: 'undo' })
  expect(
    connection.transaction(() => targetOwner.readRebaseDraft(adopted.draftId, 3))().constraints[0].provenance?.sourceConstraintId
  ).toBe(sourceDraft.constraintIds[0])
})

it('commits a real conflict decision and target draft together with an actual audit ID', async () => {
  const sourceDraft = await saved(),
    target = changeSource(['新证据甲', ...texts.slice(1)]),
    owner = await api(),
    prepared = owner.prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: sourceDraft.draftId, expectedEditSequence: 1 }
    }),
    initial = owner.adoptDraft({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId, expectedVersion: 0 }),
    resolved = owner.resolveAndAdopt({
      ref,
      candidateRevisionId: target.revision.id,
      rebaseId: prepared.rebaseId,
      constraintId: sourceDraft.constraintIds[0],
      expectedVersion: 0,
      decision: 'discard',
      reason: '核对后明确放弃旧修正'
    })
  expect(initial.validity).toBe('conflicted')
  expect(resolved).toMatchObject({
    constraintId: sourceDraft.constraintIds[0],
    version: 1,
    decision: 'discard',
    draft: { draftId: initial.draftId, editSequence: 2, validity: 'valid', rebase: { version: 1, state: 'ready' } }
  })
  expect(connection.prepare('SELECT original_constraint_id,state FROM override_rebase_decisions WHERE id=?').get(resolved.auditId)).toEqual(
    { original_constraint_id: sourceDraft.constraintIds[0], state: 'discarded' }
  )
  expect((await drafts()).load({ ref, baseRevisionId: target.revision.id, draftId: initial.draftId })).toMatchObject({
    editSequence: 2,
    patches: [],
    validity: 'valid'
  })
})

it('rolls back the decision, audit and payloads when existing target edits prevent materialization', async () => {
  const sourceDraft = await saved(),
    target = changeSource(['变化后的来源甲', ...texts.slice(1)]),
    owner = await api(),
    prepared = owner.prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: sourceDraft.draftId, expectedEditSequence: 1 }
    }),
    adopted = owner.adoptDraft({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId, expectedVersion: 0 }),
    targetOwner = await drafts()
  const a = span(target),
    extra: HealthPatch = {
      type: 'aux_edit',
      operationId: uuidv7(),
      baseRevisionId: target.revision.id,
      anchor: a,
      beforeHash: payloadHash('变化后的来源甲'),
      unitRef: a,
      field: 'label',
      value: '目标仍有人工工作',
      origin: 'human',
      reason: 'HUMAN_AUXILIARY_EDIT'
    }
  targetOwner.save({ ref, baseRevisionId: target.revision.id, draftId: adopted.draftId, expectedEditSequence: 1, patches: [extra] })
  const before = {
    decisions: connection.prepare('SELECT * FROM override_rebase_decisions').all(),
    rebaseEdits: connection.prepare('SELECT * FROM override_rebase_edits').all(),
    draftEdits: connection.prepare('SELECT * FROM representation_draft_edits').all(),
    payloads: connection.prepare('SELECT * FROM derived_payloads').all()
  }
  expect(() =>
    owner.resolveAndAdopt({
      ref,
      candidateRevisionId: target.revision.id,
      rebaseId: prepared.rebaseId,
      constraintId: sourceDraft.constraintIds[0],
      expectedVersion: 0,
      decision: 'discard',
      reason: '该决定不能覆盖目标工作'
    })
  ).toThrow('DRAFT_CONFLICT')
  expect({
    decisions: connection.prepare('SELECT * FROM override_rebase_decisions').all(),
    rebaseEdits: connection.prepare('SELECT * FROM override_rebase_edits').all(),
    draftEdits: connection.prepare('SELECT * FROM representation_draft_edits').all(),
    payloads: connection.prepare('SELECT * FROM derived_payloads').all()
  }).toEqual(before)
  expect(targetOwner.load({ ref, baseRevisionId: target.revision.id, draftId: adopted.draftId })?.patches).toMatchObject([
    { value: '目标仍有人工工作' }
  ])
})

it('keeps a partially resolved adopted draft conflicted until the last actual conflict is resolved', async () => {
  const firstPatch = correction(),
    second: HealthPatch = {
      ...correction(),
      operationId: uuidv7(),
      anchor: span(original, 1),
      targetSpan: span(original, 1),
      beforeHash: payloadHash(texts[1]),
      replacementText: '第二项人工修正'
    },
    sourceDraft = await saved([firstPatch, second]),
    target = changeSource(['变更甲', '变更乙', texts[2]]),
    owner = await api(),
    prepared = owner.prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: sourceDraft.draftId, expectedEditSequence: 1 }
    }),
    initial = owner.adoptDraft({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId, expectedVersion: 0 }),
    first = owner.resolveAndAdopt({
      ref,
      candidateRevisionId: target.revision.id,
      rebaseId: prepared.rebaseId,
      constraintId: sourceDraft.constraintIds[0],
      expectedVersion: 0,
      decision: 'discard',
      reason: '仅放弃第一项'
    })
  expect(first.draft).toMatchObject({ draftId: initial.draftId, validity: 'conflicted', rebase: { version: 1, state: 'conflicted' } })
  expect(first.draft.conflicts.map((item) => item.constraintId)).toEqual([sourceDraft.constraintIds[1]])
  const last = owner.resolveAndAdopt({
    ref,
    candidateRevisionId: target.revision.id,
    rebaseId: prepared.rebaseId,
    constraintId: sourceDraft.constraintIds[1],
    expectedVersion: 1,
    decision: 'discard',
    reason: '再放弃第二项'
  })
  expect(last.draft).toMatchObject({
    draftId: initial.draftId,
    editSequence: 3,
    validity: 'valid',
    conflicts: [],
    rebase: { version: 2, state: 'ready' }
  })
  const preview = await (await drafts()).previewChange({ draftId: last.draft.draftId, expectedEditSequence: last.draft.editSequence })
  expect(preview.draftValidity).toBe('valid')
  expect(preview.patches).toEqual([])
  expect(preview.overrideChanges.map((item) => item.state)).toEqual(['discarded', 'discarded'])
  expect(preview.overrideChanges.map((item) => item.originalPatch?.operationId)).toEqual([firstPatch.operationId, second.operationId])
  owner.cancel({
    ref,
    candidateRevisionId: target.revision.id,
    rebaseId: prepared.rebaseId,
    expectedVersion: 2,
    reason: '取消已放弃全部项的计划'
  })
  const changes = connection.prepare('SELECT total_changes() n').get()
  await expect(
    (await drafts()).previewChange({ draftId: last.draft.draftId, expectedEditSequence: last.draft.editSequence })
  ).rejects.toThrow('DRAFT_CONFLICT')
  expect(connection.prepare('SELECT total_changes() n').get()).toEqual(changes)
})

it('requires applied parent intent to be reviewed before a fresh correction on a machine reparse can become a candidate', async () => {
  const savedDraft = await saved([merge()]),
    parent = await materializedBoundaryParent(savedDraft, actor),
    target = revision(parent),
    reader = await drafts(),
    anchor = span(target, 2),
    savedTarget = reader.save({
      ref,
      baseRevisionId: target.revision.id,
      expectedEditSequence: 0,
      patches: [
        {
          ...alias(target, '新增标签不能抹掉父版人工合并'),
          anchor,
          unitRef: anchor,
          beforeHash: anchor.textRange!.rangeHash
        }
      ]
    }),
    preview = await reader.previewChange({ draftId: savedTarget.draftId, expectedEditSequence: savedTarget.editSequence })
  expect(preview.draftValidity).toBe('conflicted')
  expect(preview.impact.overrideConflicts.map((item) => item.constraintId)).toEqual(savedDraft.constraintIds)
  expect(preview.impact.overrideConflicts.every((item) => item.reasonCode === 'REBASE_REQUIRED')).toBe(true)
  expect(preview.overrideChanges.every((item) => item.originalPatch?.type === 'chunk_merge')).toBe(true)
  await expect(reader.materialize({ draftId: savedTarget.draftId, expectedEditSequence: savedTarget.editSequence })).rejects.toThrow(
    'DRAFT_CONFLICT'
  )
  await expect(reader.confirmChange({ previewToken: preview.previewToken, idempotencyKey: 'missing-inheritance-confirm' })).rejects.toThrow(
    'DRAFT_CONFLICT'
  )
})

it('reopening the same adopted version preserves subsequent user edits without appending or overwriting', async () => {
  const sourceDraft = await saved(),
    target = revision(original),
    owner = await api(),
    prepared = owner.prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: sourceDraft.draftId, expectedEditSequence: 1 }
    }),
    input = { ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId, expectedVersion: 0 },
    adopted = owner.adoptDraft(input),
    targetOwner = await drafts(),
    loaded = targetOwner.load({ ref, baseRevisionId: target.revision.id, draftId: adopted.draftId })!
  targetOwner.save({
    ref,
    baseRevisionId: target.revision.id,
    draftId: adopted.draftId,
    expectedEditSequence: 1,
    patches: [...loaded.patches, alias(target, '后续人工标记')]
  })
  const before = connection.prepare('SELECT * FROM representation_draft_edits').all()
  expect(owner.adoptDraft(input)).toMatchObject({ draftId: adopted.draftId, editSequence: 2 })
  expect(connection.prepare('SELECT * FROM representation_draft_edits').all()).toEqual(before)
  expect(targetOwner.load({ ref, baseRevisionId: target.revision.id, draftId: adopted.draftId })?.patches).toMatchObject([
    { type: 'text_correct' },
    { value: '后续人工标记' }
  ])
})

it('reports cancellation of an adopted plan as canceled after reopening, without losing its saved intent', async () => {
  const sourceDraft = await saved(),
    target = revision(original),
    owner = await api(),
    prepared = owner.prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: sourceDraft.draftId, expectedEditSequence: 1 }
    }),
    adopted = owner.adoptDraft({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId, expectedVersion: 0 })
  owner.cancel({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId, expectedVersion: 0, reason: '取消这次候选' })
  connection.close()
  open()
  const loaded = (await drafts()).load({ ref, baseRevisionId: target.revision.id, draftId: adopted.draftId })!
  expect(loaded).toMatchObject({
    editSequence: 1,
    validity: 'conflicted',
    rebase: { version: 0, currentVersion: 1, state: 'canceled', reasonCode: 'REBASE_CANCELED' }
  })
  expect(loaded.patches).toMatchObject([{ replacementText: '人工核对的证据' }])
})

it('restores adopted normalized intent and provenance from an actual SQLite backup', async () => {
  const sourceDraft = await saved([merge()]),
    target = revision(original),
    owner = await api(),
    prepared = owner.prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: sourceDraft.draftId, expectedEditSequence: 1 }
    }),
    adopted = owner.adoptDraft({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId, expectedVersion: 0 }),
    backup = join(environment.directory, 'adopted-backup.db')
  await connection.backup(backup)
  connection.close()
  copyFileSync(backup, join(environment.directory, 'vault', 'jiwei.db'))
  open()
  expect(() => validateRagStorageUpgrade(connection)).not.toThrow()
  const targetOwner = await drafts(),
    loaded = targetOwner.load({ ref, baseRevisionId: target.revision.id, draftId: adopted.draftId })!,
    inherited = connection.transaction(() => targetOwner.readRebaseDraft(adopted.draftId, loaded.editSequence))().constraints[0]
  expect(inherited).toMatchObject({
    reason: 'INHERITED_CONSTRAINT',
    provenance: { sourceConstraintId: sourceDraft.constraintIds[0] },
    boundaries: [{ intent: { type: 'must_link' } }]
  })
})

it.each(['delete', 'payload', 'purge'] as const)('fails closed for an adopted draft when its actual %s authority is lost', async (loss) => {
  const sourceDraft = await saved(),
    target = revision(original),
    owner = await api(),
    prepared = owner.prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: sourceDraft.draftId, expectedEditSequence: 1 }
    }),
    adopted = owner.adoptDraft({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId, expectedVersion: 0 })
  if (loss === 'delete') connection.prepare("UPDATE notes SET deleted_at=10 WHERE id='note'").run()
  else if (loss === 'payload')
    connection
      .prepare('DELETE FROM derived_payloads WHERE id=(SELECT patch_payload_id FROM manual_unit_constraints WHERE id=?)')
      .run(sourceDraft.constraintIds[0])
  else purgeDerivedScope(connection, target.scope)
  expect(() =>
    owner.adoptDraft({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId, expectedVersion: 0 })
  ).toThrow()
  const targetOwner = await drafts()
  expect(() => targetOwner.load({ ref, baseRevisionId: target.revision.id, draftId: adopted.draftId })).toThrow(
    loss === 'delete' ? 'RESTRICTED' : 'NO_PAYLOAD'
  )
})

it('bounds repeated live root checks within one synchronous draft save and rechecks revocation on the next save', async () => {
  original = changeSource(Array.from({ length: 20 }, (_, i) => '原件段落' + i))
  const module = await vi.importActual<typeof import('../access')>('../access'),
    create = module.createKnowledgeAccess
  let checks = 0
  const observe = vi.spyOn(module, 'createKnowledgeAccess').mockImplementation((...args) => {
    const real = create(...args)
    return {
      ...real,
      authorize(...input) {
        checks++
        return real.authorize(...input)
      }
    }
  })
  try {
    const full = Array.from({ length: 20 }, (_, i) => span(original, i)),
      patch: HealthPatch = {
        type: 'chunk_boundary',
        operationId: uuidv7(),
        baseRevisionId: original.revision.id,
        anchor: full[0],
        beforeHash: payloadHash('原件段落0'),
        unitRefs: full,
        newSpanSet: full,
        coverageExplanation: '核对相邻边界'
      },
      owner = await drafts(),
      value = owner.save({ ref, baseRevisionId: original.revision.id, expectedEditSequence: 0, patches: [patch] })
    expect(value.constraintIds).toHaveLength(19)
    // A single same-root transaction has no asynchronous permission boundary.
    // The budget catches boundary-count squared registry/policy reads, while
    // all actual authorization responses above still come from the real owner.
    expect(checks).toBeLessThan(100)
    connection.prepare("UPDATE notes SET deleted_at=10 WHERE id='note'").run()
    expect(() =>
      owner.save({ ref, baseRevisionId: original.revision.id, draftId: value.draftId, expectedEditSequence: 1, patches: [patch] })
    ).toThrow('RESTRICTED')
  } finally {
    observe.mockRestore()
  }
})

it('reads a shared immutable source edit a bounded number of times while adopting all of its actual constraints', async () => {
  original = changeSource(Array.from({ length: 10 }, (_, i) => '来源段落' + i))
  const full = Array.from({ length: 10 }, (_, i) => span(original, i)),
    patch: HealthPatch = {
      type: 'chunk_boundary',
      operationId: uuidv7(),
      baseRevisionId: original.revision.id,
      anchor: full[0],
      beforeHash: payloadHash('来源段落0'),
      unitRefs: full,
      newSpanSet: full,
      coverageExplanation: '人工核验九处相邻边界'
    },
    sourceDraft = await saved([patch]),
    target = revision(original),
    owner = await api(),
    prepared = owner.prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: sourceDraft.draftId, expectedEditSequence: 1 }
    }),
    sourceEdit = (
      connection
        .prepare('SELECT patches_payload_id FROM representation_draft_edits WHERE draft_id=? AND edit_sequence=1')
        .get(sourceDraft.draftId) as { patches_payload_id: string }
    ).patches_payload_id,
    module = await vi.importActual<typeof import('../../../db/derivedPayloads')>('../../../db/derivedPayloads'),
    observe = vi.spyOn(module, 'readDerivedPayload')
  try {
    const adopted = owner.adoptDraft({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId, expectedVersion: 0 })
    expect(adopted.constraintIds).toHaveLength(9)
    expect(observe.mock.calls.filter((args) => args[1] === sourceEdit).length).toBeLessThanOrEqual(4)
    expect(
      connection
        .prepare("SELECT count(*) n FROM manual_unit_constraints WHERE draft_id=? AND reason='INHERITED_CONSTRAINT'")
        .get(adopted.draftId)
    ).toEqual({ n: 9 })
  } finally {
    observe.mockRestore()
  }
})

it('decodes shared operation and remap values once per stored snapshot read while checking every actual audit row', async () => {
  const payloadModule = await vi.importActual<typeof import('../../../db/derivedPayloads')>('../../../db/derivedPayloads'),
    payloadReads = vi.spyOn(payloadModule, 'readDerivedPayload'),
    count = 8,
    phaseStats: Record<
      string,
      {
        ms: number
        payloadReads: number
        payloadBytes: number
        distinctPayloads: number
        maxReadsPerPayload: number
        hotPayloads: { kind: string; reads: number; bytes: number }[]
      }
    > = {},
    measure = <T>(phase: string, operation: () => T): T => {
      const started = performance.now(),
        offset = payloadReads.mock.results.length,
        result = operation(),
        ms = Math.round(performance.now() - started)
      let bytes = 0
      for (const read of payloadReads.mock.results.slice(offset)) if (read.type === 'return' && read.value) bytes += read.value.byteLength
      const counts = new Map<string, number>()
      for (const [, id] of payloadReads.mock.calls.slice(offset)) counts.set(id, (counts.get(id) ?? 0) + 1)
      const hotPayloads = [...counts]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([id, reads]) => {
          const kind = connection
              .prepare(
                `SELECT 'source_ir' kind FROM parser_artifacts WHERE source_ir_payload_id=?
          UNION ALL SELECT 'native_artifact' FROM parser_artifacts WHERE body_payload_id=?
          UNION ALL SELECT 'unit_metadata' FROM retrieval_chunk_revisions WHERE aux_payload_id=?
          UNION ALL SELECT 'unit_body' FROM retrieval_chunk_revisions WHERE body_payload_id=?
          UNION ALL SELECT 'draft_edit' FROM representation_draft_edits WHERE patches_payload_id=?
          UNION ALL SELECT 'constraint' FROM manual_unit_constraints WHERE patch_payload_id=?
          UNION ALL SELECT 'rebase_edit' FROM override_rebase_edits WHERE payload_id=? LIMIT 1`
              )
              .get(...Array(7).fill(id)) as { kind: string } | undefined,
            size = connection.prepare('SELECT length(bytes) n FROM derived_payloads WHERE id=?').get(id) as { n: number }
          return { kind: kind?.kind ?? 'other', reads, bytes: size.n }
        })
      phaseStats[phase] = {
        ms,
        payloadReads: payloadReads.mock.results.length - offset,
        payloadBytes: bytes,
        distinctPayloads: counts.size,
        maxReadsPerPayload: Math.max(0, ...counts.values()),
        hotPayloads
      }
      return result
    }
  try {
    original = changeSource(Array.from({ length: count }, (_, i) => '第' + String(i).padStart(3, '0') + '段原始证据内容'.repeat(3)))
    const sourceMap = createSourceTextMap(original.sourceIR),
      full = Array.from({ length: count }, (_, i) => {
        const node = original.sourceIR.nodes.find(
          (node) =>
            node.text !== null &&
            node.text !== '' &&
            node.nativeRefs.some((ref) => ref.location.kind === 'native' && ref.location.blockId === 'block-' + i)
        )!
        return sourceMap.slice(node.id, 0, sourceMap.length(node.id)).span
      }),
      anchor = sourceMap.slice(full[0].unitId, 3, 7).span,
      patch: HealthPatch = {
        type: 'chunk_boundary',
        operationId: uuidv7(),
        baseRevisionId: original.revision.id,
        anchor,
        beforeHash: payloadHash(sourceMap.resolve(anchor).text),
        unitRefs: full.map((span) => sourceMap.slice(span.unitId, 2, 8).span),
        newSpanSet: full,
        coverageExplanation: '核对所有相邻边界和完整的源引用'
      },
      sourceDraft = await saved([patch]),
      target = measure('persistTarget', () => revision(original)),
      owner = await api(),
      prepared = measure('prepare', () =>
        owner.prepare({
          ref,
          candidateRevisionId: target.revision.id,
          sourceDraft: { draftId: sourceDraft.draftId, expectedEditSequence: 1 }
        })
      ),
      conflict = measure('conflicts', () => owner.conflicts({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId }))
        .items[0],
      mapper = createOverrideAnchorMapper(original.sourceIR, target.sourceIR),
      targets = conflict.remapAnchors!.map((span) => {
        const result = mapper(span)
        if (result.state !== 'mapped') throw new Error('fixture requires exact native mapping')
        return result.candidate
      })
    measure('resolve', () =>
      owner.resolve({
        ref,
        candidateRevisionId: target.revision.id,
        rebaseId: prepared.rebaseId,
        constraintId: sourceDraft.constraintIds[0],
        expectedVersion: 0,
        decision: 'remap',
        verifiedTargetAnchors: targets,
        reason: '逐个核对全部源引用且不截断任何位置'
      })
    )
    const plan = readOverridePlan(connection, target.revision.id, actor, prepared.rebaseId),
      patchReads = vi.spyOn(healthInputs.saveDraft, 'parse'),
      spanReads = vi.spyOn(SourceSpanRefSchema, 'parse'),
      statements = vi.spyOn(connection, 'prepare'),
      started = performance.now()
    try {
      const result = connection.transaction(() => readOverrideSnapshot(connection, vaultId, plan, target.scope))(),
        evidence = {
          constraints: count - 1,
          slots: targets.length,
          patchDecodes: patchReads.mock.calls.length,
          spanDecodes: spanReads.mock.calls.length,
          auditReads: statements.mock.calls.filter(([sql]) =>
            sql.includes('SELECT original_constraint_id,new_revision_id,state,validation')
          ).length,
          elapsedMs: Math.round(performance.now() - started),
          phaseStats,
          snapshotBytes: (
            connection
              .prepare(
                'SELECT length(p.bytes) n FROM override_rebase_edits e JOIN derived_payloads p ON p.id=e.payload_id WHERE e.rebase_id=? AND e.version=?'
              )
              .get(plan.id, result.version) as { n: number }
          ).n
        }
      process.stdout.write('OVERRIDE_SNAPSHOT_DECODE ' + JSON.stringify(evidence) + '\n')
      expect(result.snapshot.entries).toHaveLength(count - 1)
      expect(result.snapshot.entries.every((entry) => entry.candidateAnchors.length === targets.length)).toBe(true)
      expect(evidence.auditReads).toBe(count - 1)
      expect(evidence.patchDecodes).toBe(1)
      expect(evidence.spanDecodes).toBe(targets.length)
      expect(result.snapshot.entries[0].patch).not.toBe(result.snapshot.entries[1].patch)
      expect(result.snapshot.entries[0].candidateAnchors[0]).not.toBe(result.snapshot.entries[1].candidateAnchors[0])
      const intact = structuredClone(result.snapshot.entries[1])
      result.snapshot.entries[0].patch!.anchor.location.revisionId = uuidv7()
      result.snapshot.entries[0].candidateAnchors[0].location.revisionId = uuidv7()
      expect(result.snapshot.entries[1]).toEqual(intact)
      const fresh = connection.transaction(() => readOverrideSnapshot(connection, vaultId, plan, target.scope))()
      expect(fresh.snapshot.entries[0].patch!.anchor.location.revisionId).toBe(target.revision.id)
      expect(fresh.snapshot.entries[0].candidateAnchors[0].location.revisionId).toBe(target.revision.id)
      expect(patchReads).toHaveBeenCalledTimes(2)
      expect(spanReads).toHaveBeenCalledTimes(2 * targets.length)
      expect(() => readOverrideSnapshot(connection, vaultId, plan, { ...target.scope, lifecycle: 'foreign' })).toThrow('NO_PAYLOAD')

      const edit = connection
          .prepare('SELECT payload_id FROM override_rebase_edits WHERE rebase_id=? AND version=?')
          .get(plan.id, fresh.version) as { payload_id: string },
        raw = JSON.parse(readDerivedPayload(connection, edit.payload_id, target.scope)!.toString()),
        originalBytes = JSON.stringify(raw)
      let nextVersion = fresh.version
      const corrupt = (mutate: (value: typeof raw) => void) => {
        const value = JSON.parse(originalBytes)
        mutate(value)
        const bytes = Buffer.from(JSON.stringify(value)),
          version = ++nextVersion,
          id = putDerivedPayload(connection, target.scope, bytes)
        connection
          .prepare(
            'INSERT INTO override_rebase_edits(id,rebase_id,version,action,payload_scope_key,payload_id,content_hash,availability,actor,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)'
          )
          .run(uuidv7(), plan.id, version, 'remap', payloadScopeKey(target.scope), id, payloadHash(bytes), 'available', actor, Date.now())
        expect(() => connection.transaction(() => readOverrideSnapshot(connection, vaultId, plan, target.scope, version))()).toThrow(
          'NO_PAYLOAD'
        )
      }
      corrupt((value) => {
        value.entries[1].patch.unexpected = true
      })
      corrupt((value) => {
        value.entries[1].candidateAnchors[0].location.precision = 'forged'
      })
      corrupt((value) => {
        value.entries.at(-1).auditId = uuidv7()
      })
      expect(
        connection.transaction(() => readOverrideSnapshot(connection, vaultId, plan, target.scope, fresh.version))().snapshot.entries[1]
      ).toEqual(intact)
    } finally {
      patchReads.mockRestore()
      spanReads.mockRestore()
      statements.mockRestore()
    }
  } finally {
    payloadReads.mockRestore()
  }
})

it('remaps all 401 distinct source slots of a maximum native boundary gesture without dropping references', async () => {
  // The genuine native producer creates 200 paragraph owners. All 200 source
  // representatives, 200 normalized/full spans and a separate primary anchor
  // must survive an explicit remap of this valid 199-boundary gesture.
  original = changeSource(Array.from({ length: 200 }, (_, i) => '第' + String(i).padStart(3, '0') + '段原始证据内容'.repeat(3)))
  const sourceMap = createSourceTextMap(original.sourceIR),
    full = Array.from({ length: 200 }, (_, i) => span(original, i, sourceMap)),
    representatives = full.map((source) => sourceMap.slice(source.unitId, 2, 8).span),
    anchor = sourceMap.slice(full[0].unitId, 3, 7).span,
    patch: HealthPatch = {
      type: 'chunk_boundary',
      operationId: uuidv7(),
      baseRevisionId: original.revision.id,
      anchor,
      beforeHash: payloadHash(sourceMap.resolve(anchor).text),
      unitRefs: representatives,
      newSpanSet: full,
      coverageExplanation: '完整保留200段原件并人工确认全部相邻边界'
    }
  const sourceDraft = await saved([patch])
  const target = revision(original),
    owner = await api(),
    prepared = owner.prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: sourceDraft.draftId, expectedEditSequence: 1 }
    })
  const conflict = owner.conflicts({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId }).items[0],
    mapper = createOverrideAnchorMapper(original.sourceIR, target.sourceIR),
    targets = conflict.remapAnchors!.map((source) => {
      const mapped = mapper(source)
      if (mapped.state !== 'mapped') throw new Error('fixture requires exact native mapping')
      return mapped.candidate
    })
  expect(sourceDraft.constraintIds).toHaveLength(199)
  expect(targets).toHaveLength(401)
  const resolved = owner.resolveAndAdopt({
    ref,
    candidateRevisionId: target.revision.id,
    rebaseId: prepared.rebaseId,
    constraintId: sourceDraft.constraintIds[0],
    expectedVersion: 0,
    decision: 'remap',
    verifiedTargetAnchors: targets,
    reason: '逐个核对全部源引用且不截断任何位置'
  })
  expect(resolved.draft).toMatchObject({ validity: 'valid', rebase: { state: 'ready' } })
  expect(resolved.draft.constraintIds).toHaveLength(199)
  const targetOwner = await drafts(),
    read = connection.transaction(() => targetOwner.readRebaseDraft(resolved.draft.draftId, resolved.draft.editSequence))()
  expect(read.constraints).toHaveLength(199)
  if (read.patches[0].type !== 'chunk_boundary') throw new Error('fixture boundary patch')
  expect(read.patches[0].unitRefs).toHaveLength(200)
  expect(read.patches[0].newSpanSet).toHaveLength(200)
}, 120000)

it.each(['kept', 'discarded'] as const)(
  'keeps multi-generation selected inheritance independent of an unrelated private origin when the original draft is %s',
  async (sourceState) => {
    const sourceAuthor = 'multi-generation-author',
      sourceOwner = await drafts(sourceAuthor),
      sourceDraft = sourceOwner.save({
        ref,
        baseRevisionId: original.revision.id,
        expectedEditSequence: 0,
        patches: [merge(), alias(original, 'PRIVATE_UNMATERIALIZED_ORIGIN')]
      }),
      middle = revision(original),
      sourceOverrides = await api(sourceAuthor),
      middlePlan = sourceOverrides.prepare({
        ref,
        candidateRevisionId: middle.revision.id,
        sourceDraft: { draftId: sourceDraft.draftId, expectedEditSequence: 1 }
      }),
      middleDraft = sourceOverrides.adoptDraft({
        ref,
        candidateRevisionId: middle.revision.id,
        rebaseId: middlePlan.rebaseId,
        expectedVersion: 0
      }),
      parent = await materializedBoundaryParent({ ...middleDraft, constraintIds: [middleDraft.constraintIds[0]] }, sourceAuthor, middle),
      target = revision(parent)
    expect([...new Set(parent.units.flatMap((item) => item.unit.manualConstraintRefs))]).toEqual([middleDraft.constraintIds[0]])
    if (sourceState === 'discarded') sourceOwner.discard({ draftId: sourceDraft.draftId, expectedEditSequence: 1 })
    connection
      .prepare('DELETE FROM derived_payloads WHERE id=(SELECT patch_payload_id FROM manual_unit_constraints WHERE id=?)')
      .run(sourceDraft.constraintIds[1])
    connection.close()
    open()
    const owner = await api(),
      plan = owner.prepare({ ref, candidateRevisionId: target.revision.id }),
      ready = owner.assertReady({ ref, candidateRevisionId: target.revision.id, rebaseId: plan.rebaseId }),
      targetDraft = owner.adoptDraft({ ref, candidateRevisionId: target.revision.id, rebaseId: plan.rebaseId, expectedVersion: 0 }),
      targetOwner = await drafts(),
      inherited = connection.transaction(() => targetOwner.readRebaseDraft(targetDraft.draftId, 1))().constraints
    expect(ready.sourceConstraintIds).toEqual([middleDraft.constraintIds[0]])
    expect(ready.patches.map((patch) => patch.type)).toEqual(['chunk_merge'])
    expect(inherited).toHaveLength(1)
    expect(inherited[0]).toMatchObject({
      author: sourceAuthor,
      provenance: {
        sourceConstraintId: middleDraft.constraintIds[0],
        originalConstraintId: sourceDraft.constraintIds[0],
        originalAuthor: sourceAuthor
      }
    })
    expect(JSON.stringify({ ready, inherited })).not.toContain('PRIVATE_UNMATERIALIZED_ORIGIN')
    connection
      .prepare('DELETE FROM derived_payloads WHERE id=(SELECT patch_payload_id FROM manual_unit_constraints WHERE id=?)')
      .run(sourceDraft.constraintIds[0])
    expect(() => targetOwner.load({ ref, baseRevisionId: target.revision.id, draftId: targetDraft.draftId })).toThrow('NO_PAYLOAD')
  }
)

async function pagedRebase() {
  const contents = Array.from({ length: 55 }, (_, index) => '分页来源段落' + index)
  original = changeSource(contents)
  const map = createSourceTextMap(original.sourceIR),
    patches: HealthPatch[] = original.sourceIR.sourceMaps.map((entry, index) => {
      const anchor = map.slice(entry.nativeSpan.unitId, 0, map.length(entry.nativeSpan.unitId)).span
      return {
        type: 'aux_edit',
        operationId: uuidv7(),
        baseRevisionId: original.revision.id,
        anchor,
        beforeHash: payloadHash(contents[index]),
        unitRef: anchor,
        field: 'label',
        value: '人工标记' + index,
        origin: 'human',
        reason: 'HUMAN_AUXILIARY_EDIT'
      }
    }),
    sourceDraft = await saved(patches),
    target = revision(original),
    owner = await api(),
    prepared = owner.prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: sourceDraft.draftId, expectedEditSequence: 1 }
    })
  return { sourceDraft, target, owner, query: { ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId } }
}

it('pages the actual conflict plan in stable groups of 50 across owner instances without losing or repeating constraints', async () => {
  const { sourceDraft, owner, query } = await pagedRebase(),
    first = owner.conflicts(query)
  expect(first).toMatchObject({ total: { state: 'known', value: 55 } })
  expect(first.items).toHaveLength(50)
  expect(first.nextCursor).toBeTypeOf('string')
  const next = { ...query, cursor: first.nextCursor! },
    last = (await api()).conflicts(next)
  expect(last.items).toHaveLength(5)
  expect(last.nextCursor).toBeNull()
  expect(last.total).toEqual({ state: 'known', value: 55 })
  expect([...first.items, ...last.items].map((item) => item.constraintId)).toEqual(sourceDraft.constraintIds)
  expect(owner.conflicts(next)).toEqual(last)
})

it('binds conflict cursors to the live actor, candidate, connection, plan version and five-minute lifetime', async () => {
  const { sourceDraft, target, owner, query } = await pagedRebase(),
    first = owner.conflicts(query)
  expect(first.nextCursor).toBeTypeOf('string')
  const next = { ...query, cursor: first.nextCursor! },
    foreign = await api('other-cursor-actor'),
    foreignPlan = foreign.prepare({ ref, candidateRevisionId: target.revision.id }),
    other = revision(original),
    otherPlan = owner.prepare({
      ref,
      candidateRevisionId: other.revision.id,
      sourceDraft: { draftId: sourceDraft.draftId, expectedEditSequence: 1 }
    })
  expect(() => foreign.conflicts({ ...next, rebaseId: foreignPlan.rebaseId })).toThrow('STALE_INPUT')
  expect(() => owner.conflicts({ ...next, candidateRevisionId: other.revision.id, rebaseId: otherPlan.rebaseId })).toThrow('STALE_INPUT')
  const now = Date.now()
  vi.useFakeTimers()
  try {
    vi.setSystemTime(now + 300001)
    expect(() => owner.conflicts(next)).toThrow('STALE_INPUT')
  } finally {
    vi.useRealTimers()
  }
  const connectionCursor = owner.conflicts(query).nextCursor!
  connection.close()
  open()
  const reopened = await api()
  expect(() => reopened.conflicts({ ...query, cursor: connectionCursor })).toThrow('STALE_INPUT')
  const versionCursor = reopened.conflicts(query).nextCursor!
  reopened.resolve({
    ...query,
    constraintId: sourceDraft.constraintIds[0],
    expectedVersion: 0,
    decision: 'discard',
    reason: '游标后明确修改计划'
  })
  expect(() => reopened.conflicts({ ...query, cursor: versionCursor })).toThrow('STALE_INPUT')
  const cancelCursor = reopened.conflicts(query).nextCursor!
  reopened.cancel({ ...query, expectedVersion: 1, reason: '取消该计划' })
  expect(() => reopened.conflicts({ ...query, cursor: cancelCursor })).toThrow('CANCELED')
  connection.prepare("UPDATE notes SET deleted_at=10 WHERE id='note'").run()
  for (const cursor of [cancelCursor, 'invented-but-bounded-cursor'])
    expect(() => reopened.conflicts({ ...query, cursor })).toThrow('RESTRICTED')
})

async function unitMaps(forActor = actor) {
  const module = await vi.importActual<typeof import('../unitMap')>('../unitMap')
  return new module.RepresentationUnitMaps(connection, vaultId, forActor)
}

it('reads the real immutable unit map in stable pages with canonical source ranges and no persistent writes', async () => {
  const owner = await unitMaps(),
    before = originals(),
    beforeChanges = connection.prepare('SELECT total_changes() AS n').get(),
    input = { ref, revisionId: original.revision.id, pageSize: 2 },
    first = owner.read(input)
  expect(first.units.items).toHaveLength(2)
  // The native producer retains the document, three paragraph owners and
  // three original text leaves; structural aliases are not extra chunks.
  expect(first.units.total).toEqual({ state: 'known', value: 7 })
  expect(first.units.nextCursor).toBeTypeOf('string')
  const second = (await unitMaps()).read({ ...input, cursor: first.units.nextCursor! })
  expect(second.units.items).toHaveLength(2)
  const third = owner.read({ ...input, cursor: second.units.nextCursor! }),
    fourth = owner.read({ ...input, cursor: third.units.nextCursor! })
  expect(third.units.items).toHaveLength(2)
  expect(fourth.units.items).toHaveLength(1)
  expect(fourth.units.nextCursor).toBeNull()
  expect([...first.units.items, ...second.units.items, ...third.units.items, ...fourth.units.items].map((item) => item.unitId)).toEqual(
    original.units.map((item) => item.unit.unitId)
  )
  expect(first.spans.find((item) => item.textRange?.rangeHash === payloadHash(texts[0]))).toMatchObject({
    rootRef: ref,
    revisionId: original.revision.id,
    sourceSnapshotHash: original.sourceIR.snapshotHash,
    textRange: { start: 0, end: [...texts[0]].length }
  })
  expect(first.texts).toContainEqual({ span: span(), text: '原始😀证据甲' })
  expect(originals()).toEqual(before)
  expect(connection.prepare('SELECT total_changes() AS n').get()).toEqual(beforeChanges)
})

it('filters a unit map by actual semantic identity and permits human local viewing of excluded sources without granting persistence', async () => {
  const id = span().unitId,
    owner = await unitMaps(),
    input = { ref, revisionId: original.revision.id, semanticUnitId: id, pageSize: 1 }
  const selected = owner.read(input)
  expect(selected.units.items.map((item) => item.unitId)).toEqual([id])
  expect(selected.units.total).toEqual({ state: 'known', value: 1 })
  expect(selected.units.nextCursor).toBeNull()
  expect(selected.projections).toEqual([])
  expect(selected.relations).toEqual([])
  expect(() => owner.read({ ...input, semanticUnitId: uuidv7() })).toThrow('NOT_FOUND')
  const page = { ref, revisionId: original.revision.id, pageSize: 1 },
    cursor = owner.read(page).units.nextCursor!
  connection.prepare("UPDATE notes SET ai_excluded=1 WHERE id='note'").run()
  expect(() => owner.read({ ...page, cursor })).toThrow('STALE_INPUT')
  expect(owner.read(input).units.items.map((item) => item.unitId)).toEqual([id])
  expect(() => owner.read({ ...input, ref: { ...ref, vaultId: 'wrong-vault' } })).toThrow('WRONG_VAULT')
  const writer = await drafts()
  expect(() => writer.save({ ref, baseRevisionId: original.revision.id, expectedEditSequence: 0, patches: [correction()] })).toThrow(
    'RESTRICTED'
  )
})

it('binds unit-map paging to purpose, actor, filter, page size, connection and live source epoch', async () => {
  const { target, owner, query } = await pagedRebase(),
    maps = await unitMaps(),
    input = { ref, revisionId: target.revision.id, pageSize: 1 },
    first = maps.read(input),
    conflict = owner.conflicts(query)
  expect(first.units.nextCursor).toBeTypeOf('string')
  expect(() => maps.read({ ...input, cursor: conflict.nextCursor! })).toThrow('STALE_INPUT')
  expect(() => owner.conflicts({ ...query, cursor: first.units.nextCursor! })).toThrow('STALE_INPUT')
  expect(() => maps.read({ ...input, pageSize: 2, cursor: first.units.nextCursor! })).toThrow('STALE_INPUT')
  expect(() => maps.read({ ...input, semanticUnitId: target.units[0].unit.unitId, cursor: first.units.nextCursor! })).toThrow('STALE_INPUT')
  const foreign = await unitMaps('other-reader')
  expect(() => foreign.read({ ...input, cursor: first.units.nextCursor! })).toThrow('STALE_INPUT')
  connection.close()
  open()
  const reopened = await unitMaps()
  expect(() => reopened.read({ ...input, cursor: first.units.nextCursor! })).toThrow('STALE_INPUT')
  const current = reopened.read(input)
  changeSource(['当前来源后来发生变化', ...texts.slice(1)])
  expect(() => reopened.read({ ...input, cursor: current.units.nextCursor! })).toThrow('STALE_INPUT')
  expect(reopened.read(input).revisionId).toBe(target.revision.id)
})

it('refuses a unit map with missing captured unit metadata and authorizes before exposing any cursor validity', async () => {
  const owner = await unitMaps(),
    input = { ref, revisionId: original.revision.id, pageSize: 1 },
    page = owner.read(input)
  connection
    .prepare('DELETE FROM derived_payloads WHERE id=(SELECT aux_payload_id FROM retrieval_chunk_revisions WHERE revision_id=? LIMIT 1)')
    .run(original.revision.id)
  expect(() => owner.read(input)).toThrow('NO_PAYLOAD')
  connection.prepare("UPDATE notes SET deleted_at=10 WHERE id='note'").run()
  for (const cursor of [page.units.nextCursor!, 'invented-cursor']) expect(() => owner.read({ ...input, cursor })).toThrow('RESTRICTED')
})

it('maps an inline alias to its actual owner projection and retains required-context edges from either endpoint', async () => {
  const from = span(),
    to = span(original, 1),
    operationId = uuidv7(),
    writer = await drafts(),
    patch: HealthPatch = {
      type: 'relation_edit',
      operationId,
      baseRevisionId: original.revision.id,
      anchor: from,
      beforeHash: payloadHash(texts[0]),
      edit: { action: 'add', from, to, relationType: 'requires_context', reason: '受控映射回归的明确关系', basis: '工程夹具，不是质量金标' }
    },
    saved = writer.save({ ref, baseRevisionId: original.revision.id, expectedEditSequence: 0, patches: [patch] }),
    relation = connection.transaction(() => writer.readRebaseDraft(saved.draftId, 1))().constraints[0].relationEdit!.relation,
    target = revision(original, texts, undefined, false),
    targetFrom = span(target),
    targetTo = span(target, 1),
    layout = createLogicalContentLayout(
      target.sourceIR,
      target.units.map((item) => item.unit),
      target.revision.id
    ),
    ownerId = layout.owners.get(targetFrom.unitId)!,
    contentOwner = target.units.find((item) => item.unit.unitId === ownerId)!,
    profileId = uuidv7(),
    controlHash = payloadHash('unit-map controlled metadata'),
    profile = JSON.stringify({
      id: profileId,
      model: { mode: 'local', artifactHash: controlHash, modelId: 'unit-map-engineering-control' },
      adapter: 'unit-map-control',
      adapterVersion: 'v1',
      normalizationVersion: 'v1',
      serializationVersion: 'v1',
      queryInstruction: '',
      documentInstruction: '',
      titleTemplate: '',
      contextTemplate: '',
      tokenizer: { id: 'not-executed', version: 'v1', artifactHash: null, specialTokenRules: 'control-only' },
      maxInputTokens: { state: 'unknown', value: null, reasonCode: 'CONTROLLED_NO_TOKENIZER' },
      outputDimension: 2,
      distanceMetric: 'cosine',
      normalize: true,
      mrl: { enabled: false }
    })
  connection
    .prepare('INSERT INTO embedding_profiles(id,profile,profile_hash,output_dimension,distance_metric,created_at) VALUES(?,?,?,2,?,1)')
    .run(profileId, profile, payloadHash(profile), 'cosine')
  target.origin = 'human'
  target.author = actor
  target.reasonCode = 'UNIT_MAP_ENGINEERING_MATERIALIZATION'
  contentOwner.unit.basis = 'human'
  contentOwner.unit.manualConstraintRefs = saved.constraintIds
  contentOwner.unit.relations = [{ ...relation, from: targetFrom, to: targetTo }]
  const actualInput = Buffer.from(texts[0] + '\n' + texts[1]),
    projectionId = uuidv7()
  target.projections = [
    {
      projection: {
        projectionId,
        semanticUnitId: ownerId,
        revisionId: target.revision.id,
        orderedSourceSpans: [targetFrom],
        contextRefs: [targetTo],
        profileId,
        serializationVersion: 'v1',
        actualInputHash: payloadHash(actualInput),
        tokenMeasurement: { state: 'unknown', reasonCode: 'TOKENIZER_NOT_RUN' },
        coverageState: 'unknown',
        indexState: 'pending',
        reasonCode: 'CONTROLLED_METADATA_NOT_INDEXED'
      },
      actualInput,
      representationContextHash: controlHash
    }
  ]
  new RepresentationStore({ connection, vaultId }).writeRevision(target)
  const maps = await unitMaps(),
    fromMap = maps.read({ ref, revisionId: target.revision.id, semanticUnitId: targetFrom.unitId })
  expect(ownerId).not.toBe(targetFrom.unitId)
  expect(fromMap.projections.map((item) => item.projectionId)).toEqual([projectionId])
  expect(fromMap.relations.map((item) => item.id)).toEqual([operationId])
  const toMap = maps.read({ ref, revisionId: target.revision.id, semanticUnitId: targetTo.unitId })
  expect(toMap.relations.map((item) => item.id)).toEqual([operationId])
  expect(toMap.spans.some((item) => item.textRange?.rangeHash === payloadHash(texts[0]))).toBe(true)
  connection
    .prepare('DELETE FROM derived_payloads WHERE id=(SELECT metadata_payload_id FROM retrieval_projections WHERE id=?)')
    .run(projectionId)
  expect(() => maps.read({ ref, revisionId: target.revision.id, semanticUnitId: targetFrom.unitId })).toThrow('NO_PAYLOAD')
})

it('uses the actual split body for incoming unit-map relations without expanding to its full native leaf or traversing the graph', async () => {
  const from = span(original, 2),
    to = createSourceTextMap(original.sourceIR).slice(span().unitId, 0, 3).span,
    operationId = uuidv7(),
    relationPatch: HealthPatch = {
      type: 'relation_edit',
      operationId,
      baseRevisionId: original.revision.id,
      anchor: from,
      beforeHash: payloadHash(texts[2]),
      edit: { action: 'add', from, to, relationType: 'requires_context', reason: '局部范围关系回归', basis: '受控工程关系' }
    },
    writer = await drafts(),
    saved = writer.save({ ref, baseRevisionId: original.revision.id, expectedEditSequence: 0, patches: [split(), relationPatch] }),
    relation = connection
      .transaction(() => writer.readRebaseDraft(saved.draftId, 1))()
      .constraints.find((item) => item.relationEdit)!.relationEdit!.relation,
    target = await materializedBoundaryParent(saved, actor, original, false),
    mapper = createOverrideAnchorMapper(original.sourceIR, target.sourceIR),
    mapped = (span: SourceSpanRef) => {
      const result = mapper(span)
      if (result.state !== 'mapped') throw new Error('actual relation could not map')
      return result.candidate
    },
    edge = { ...relation, from: mapped(relation.from), to: mapped(relation.to) },
    owner = target.units.find((item) => item.unit.unitId === span(target, 2).unitId)!,
    otherId = uuidv7(),
    otherEdge = { ...edge, id: otherId, from: mapped(span(original, 1)), to: mapped(span(original, 2)) }
  owner.unit.relations = [edge, otherEdge]
  new RepresentationStore({ connection, vaultId }).writeRevision(target)
  const content = target.units.filter(
      (item) => item.unit.projectionRole === 'content' && item.unit.orderedSpans.some((value) => value.unitId === edge.to.unitId)
    ),
    first = content.find((item) => item.unit.orderedSpans.some((value) => value.textRange?.end === edge.to.textRange!.end))!,
    second = content.find((item) => item.unit.unitId !== first.unit.unitId)!,
    maps = await unitMaps()
  expect(content).toHaveLength(2)
  expect(first.unit.unitId).not.toBe(edge.to.unitId)
  expect(maps.read({ ref, revisionId: target.revision.id, semanticUnitId: first.unit.unitId }).relations.map((value) => value.id)).toEqual([
    operationId
  ])
  expect(maps.read({ ref, revisionId: target.revision.id, semanticUnitId: second.unit.unitId }).relations).toEqual([])
})
