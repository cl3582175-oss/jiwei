import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { jsonToYState } from '../../../lib/yjson'
import { createSourceTextMap } from '../../../lib/sourceSpans'
import { createNativeNoteArtifact, buildNativeUnits } from '../../parsers/nativeUnits'
import { RepresentationStore, type RevisionBundle } from '../../ai/representationStore'
import { validateDraftPatches } from '../draftValidation'
import type { HealthPatch } from '@shared/knowledgeHealth'

const environment = vi.hoisted(() => ({ directory: '' }))
vi.mock('electron', () => ({ app: { getPath: () => environment.directory }, BrowserWindow: {} }))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
let connection: Database.Database, original: RevisionBundle
const vaultId = 'relation-rebase-engineering',
  actor = 'relation-editor',
  ref = { vaultId, entityType: 'note' as const, entityId: 'note' }
const state = (answer = 'Answer') =>
  jsonToYState({
    type: 'doc',
    content: [
      {
        type: 'cornellRow',
        attrs: { id: 'row' },
        content: [
          {
            type: 'cornellCue',
            attrs: { id: 'cue' },
            content: [{ type: 'paragraph', attrs: { id: 'cue-text' }, content: [{ type: 'text', text: 'Question' }] }]
          },
          {
            type: 'cornellBody',
            attrs: { id: 'body' },
            content: [{ type: 'paragraph', attrs: { id: 'body-text' }, content: [{ type: 'text', text: answer }] }]
          }
        ]
      }
    ]
  })
function revision(parent: RevisionBundle | null, transform?: (bundle: RevisionBundle) => void) {
  const bytes = (connection.prepare("SELECT state FROM note_docs WHERE note_id='note'").get() as { state: Buffer }).state,
    artifact = createNativeNoteArtifact('note', bytes),
    parserProfileId = uuidv7(),
    revisionId = uuidv7(),
    parsed = buildNativeUnits(artifact, { rootRef: ref, snapshotHash: payloadHash(bytes), parserProfileId, revisionId }),
    map = createSourceTextMap(parsed.sourceIR)
  connection
    .prepare(
      "INSERT INTO parser_profiles(id,engine,package_version,runtime_capabilities,profile_hash,created_at) VALUES(?,'jiwei-native-input','native-v2','{}',?,1)"
    )
    .run(parserProfileId, payloadHash(parserProfileId))
  const epoch = connection.prepare("SELECT epoch FROM source_input_epochs WHERE root_type='note' AND root_id='note'").get() as {
      epoch: number
    },
    bundle: RevisionBundle = {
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
          .map((span) => (parsed.sourceIR.nodes.find((node) => node.id === span.unitId)!.text === null ? '' : map.resolve(span).text))
          .join('')
        return { unit, chunkId: uuidv7(), text, contentHash: payloadHash(text), stableOwner: { type: 'semantic_unit', id: unit.unitId } }
      }),
      projections: [],
      nativeMappings: []
    }
  transform?.(bundle)
  new RepresentationStore({ connection, vaultId }).writeRevision(bundle)
  return bundle
}
function edge(bundle: RevisionBundle) {
  const edges = [...new Map(bundle.units.flatMap((item) => item.unit.relations).map((edge) => [edge.id, edge])).values()].filter(
    (edge) => edge.type === 'requires_context'
  )
  expect(edges).toHaveLength(1)
  return edges[0]
}
async function owners(author = actor) {
  const drafts = await vi.importActual<typeof import('../drafts')>('../drafts'),
    overrides = await vi.importActual<typeof import('../overrides')>('../overrides')
  return {
    drafts: new drafts.RepresentationDrafts(connection, vaultId, author),
    overrides: new overrides.RepresentationOverrides(connection, vaultId, author)
  }
}
type RelationPatch = Extract<HealthPatch, { type: 'relation_edit' }>
function edit(action: 'confirm' | 'remove'): RelationPatch & { edit: Extract<RelationPatch['edit'], { edgeId: string }> } {
  const before = edge(original),
    common = {
      edgeId: before.id,
      expectedVersion: 1,
      from: before.from,
      to: before.to,
      relationType: 'requires_context' as const,
      reason: 'HUMAN_RELATION_REVIEW',
      basis: '核对原件的提示栏与正文阅读依赖'
    }
  expect(before).toMatchObject({ basis: 'parser', validationState: 'verified', version: 1 })
  return {
    type: 'relation_edit',
    operationId: uuidv7(),
    baseRevisionId: original.revision.id,
    anchor: before.from,
    beforeHash: payloadHash('QuestionAnswer'),
    edit: action === 'confirm' ? { ...common, action: 'confirm' } : { ...common, action: 'remove' }
  }
}
function stored() {
  return {
    docs: connection.prepare('SELECT * FROM note_docs').all(),
    revisions: connection.prepare('SELECT * FROM representation_revisions ORDER BY id').all(),
    units: connection.prepare('SELECT * FROM retrieval_chunk_revisions ORDER BY id').all(),
    active: connection.prepare('SELECT * FROM active_index').all()
  }
}
beforeEach(() => {
  environment.directory = mkdtempSync(join(tmpdir(), 'jiwei-override-relations-'))
  mkdirSync(join(environment.directory, 'vault'))
  writeFileSync(
    join(environment.directory, 'jiwei-config.json'),
    JSON.stringify({
      dataDir: join(environment.directory, 'vault'),
      vaults: [{ id: vaultId, name: 'Engineering', path: join(environment.directory, 'vault') }]
    })
  )
  connection = openKnowledgeConnection(join(environment.directory, 'vault', 'jiwei.db'))
  connection.loadExtension(getLoadablePath())
  connection.pragma('foreign_keys=ON')
  registerPayloadFunctions(connection)
  migrate(drizzle(connection), { migrationsFolder: 'resources/migrations' })
  connection
    .prepare("INSERT INTO notes(id,title,learned_at,edited_at,created_at,updated_at) VALUES('note','Cornell relation fixture',1,1,1,1)")
    .run()
  connection.prepare("INSERT INTO note_docs(note_id,state,updated_at) VALUES('note',?,1)").run(Buffer.from(state()))
  original = revision(null)
})
afterEach(() => {
  if (connection?.open) connection.close()
  rmSync(environment.directory, { recursive: true, force: true })
})

it.each(['confirm', 'remove'] as const)('replays human %s against the actual regenerated parser edge ID and version', async (action) => {
  const { drafts, overrides } = await owners(),
    patch = edit(action),
    draft = drafts.save({ ref, baseRevisionId: original.revision.id, expectedEditSequence: 0, patches: [patch] }),
    target = revision(original),
    current = edge(target),
    before = stored()
  expect(current.id).not.toBe(edge(original).id)
  const prepared = overrides.prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: draft.draftId, expectedEditSequence: 1 }
    }),
    ready = overrides.assertReady({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId })
  expect(prepared.state).toBe('mapped')
  expect(ready.patches[0]).toMatchObject({
    type: 'relation_edit',
    edit: { action, edgeId: current.id, expectedVersion: 1, from: { unitId: current.from.unitId }, to: { unitId: current.to.unitId } }
  })
  expect(ready.validated[0].relationEdit).toMatchObject({
    action,
    relation: { id: current.id, version: 2, basis: 'human', validationState: 'confirmed' }
  })
  expect(ready.sourceConstraintIds).toEqual(draft.constraintIds)
  expect(stored()).toEqual(before)
})

it('blocks a human relation when just one unchanged-native endpoint has overlapping source edits', async () => {
  const { drafts, overrides } = await owners(),
    from = original.sourceIR.nodes.find((node) => node.text === 'Question')!,
    to = original.sourceIR.nodes.find((node) => node.text === 'Answer')!,
    map = createSourceTextMap(original.sourceIR),
    a = map.slice(from.id, 0, 8).span,
    b = map.slice(to.id, 0, 6).span,
    draft = drafts.save({
      ref,
      baseRevisionId: original.revision.id,
      expectedEditSequence: 0,
      patches: [
        {
          type: 'relation_edit',
          operationId: uuidv7(),
          baseRevisionId: original.revision.id,
          anchor: a,
          beforeHash: payloadHash('Question'),
          edit: { action: 'add', from: a, to: b, relationType: 'refers_to', reason: 'HUMAN_REVIEW', basis: '核对原件的关联' }
        }
      ]
    })
  connection
    .prepare("UPDATE note_docs SET state=?,updated_at=updated_at+1 WHERE note_id='note'")
    .run(Buffer.from(state('Revised evidence')))
  const target = revision(original),
    prepared = overrides.prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: draft.draftId, expectedEditSequence: 1 }
    })
  expect(prepared.state).toBe('conflicted')
  expect(() => overrides.assertReady({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId })).toThrow(
    'DRAFT_CONFLICT'
  )
})

function alterEdges(bundle: RevisionBundle, transform: (relation: ReturnType<typeof edge>) => ReturnType<typeof edge>[]) {
  for (const item of bundle.units) item.unit.relations = item.unit.relations.flatMap(transform)
}

it.each(['confirm', 'remove'] as const)(
  'binds %s to the actual new graph version without rewriting the original constraint',
  async (action) => {
    const { drafts, overrides } = await owners(),
      patch = edit(action),
      draft = drafts.save({ ref, baseRevisionId: original.revision.id, expectedEditSequence: 0, patches: [patch] }),
      source = connection.prepare('SELECT * FROM manual_unit_constraints ORDER BY id').all(),
      target = revision(original, (bundle) => alterEdges(bundle, (edge) => [{ ...edge, version: 7 }])),
      prepared = overrides.prepare({
        ref,
        candidateRevisionId: target.revision.id,
        sourceDraft: { draftId: draft.draftId, expectedEditSequence: 1 }
      }),
      ready = overrides.assertReady({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId })
    expect(ready.patches[0]).toMatchObject({ edit: { action, edgeId: edge(target).id, expectedVersion: 7 } })
    expect(ready.validated[0].relationEdit).toMatchObject({ action, relation: { version: 8 } })
    expect(connection.prepare('SELECT * FROM manual_unit_constraints ORDER BY id').all()).toEqual(source)
  }
)

it('replays relation updates using the original edge identity before changing its type and endpoints', async () => {
  const { drafts, overrides } = await owners(),
    before = edit('confirm'),
    patch: HealthPatch = {
      ...before,
      edit: { ...before.edit, action: 'update', relationType: 'refers_to', from: before.edit.to, to: before.edit.from },
      anchor: before.edit.to,
      beforeHash: payloadHash('Question')
    },
    draft = drafts.save({ ref, baseRevisionId: original.revision.id, expectedEditSequence: 0, patches: [patch] }),
    target = revision(original),
    prepared = overrides.prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: draft.draftId, expectedEditSequence: 1 }
    }),
    ready = overrides.assertReady({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId })
  expect(ready.patches[0]).toMatchObject({
    edit: {
      action: 'update',
      edgeId: edge(target).id,
      relationType: 'refers_to',
      from: { unitId: edge(target).to.unitId },
      to: { unitId: edge(target).from.unitId }
    }
  })
  expect(ready.validated[0].relationEdit?.relation).toMatchObject({ basis: 'human', validationState: 'confirmed', version: 2 })
})

it.each(['missing', 'changed_type', 'changed_endpoint', 'duplicate', 'unverified'] as const)(
  'blocks %s target edge evidence instead of guessing a replacement',
  async (caseId) => {
    const { drafts, overrides } = await owners(),
      patch = edit('remove'),
      draft = drafts.save({ ref, baseRevisionId: original.revision.id, expectedEditSequence: 0, patches: [patch] }),
      duplicateId = uuidv7(),
      target = revision(original, (bundle) =>
        alterEdges(bundle, (edge) => {
          switch (caseId) {
            case 'missing':
              return []
            case 'changed_type':
              return [{ ...edge, type: 'refers_to' }]
            case 'changed_endpoint':
              return [
                {
                  ...edge,
                  to: bundle.sourceIR.nodes.find((node) =>
                    node.nativeRefs.some((ref) => 'blockId' in ref.location && ref.location.blockId === 'body')
                  )!.nativeRefs[0]
                }
              ]
            case 'duplicate':
              return [edge, { ...edge, id: duplicateId }]
            case 'unverified':
              return [{ ...edge, validationState: 'suggested' }]
          }
        })
      ),
      prepared = overrides.prepare({
        ref,
        candidateRevisionId: target.revision.id,
        sourceDraft: { draftId: draft.draftId, expectedEditSequence: 1 }
      }),
      conflicts = overrides.conflicts({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId })
    expect(prepared.state).toBe('conflicted')
    expect(conflicts.items[0].reasonCode).toBe(
      caseId === 'duplicate' ? 'RELATION_EDGE_AMBIGUOUS' : caseId === 'unverified' ? 'RELATION_EDGE_UNVERIFIED' : 'RELATION_EDGE_MISSING'
    )
    expect(() => overrides.assertReady({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId })).toThrow(
      'DRAFT_CONFLICT'
    )
  }
)

it('replays ordered confirm, update and remove operations against successive actual graph versions', async () => {
  const { drafts, overrides } = await owners(),
    confirm = edit('confirm'),
    update: HealthPatch = {
      ...confirm,
      operationId: uuidv7(),
      edit: { ...confirm.edit, action: 'update', expectedVersion: 2, relationType: 'refers_to' }
    },
    remove: HealthPatch = {
      ...confirm,
      operationId: uuidv7(),
      edit: { ...confirm.edit, action: 'remove', expectedVersion: 3, relationType: 'refers_to' }
    },
    draft = drafts.save({ ref, baseRevisionId: original.revision.id, expectedEditSequence: 0, patches: [confirm, update, remove] }),
    target = revision(original, (bundle) => alterEdges(bundle, (edge) => [{ ...edge, version: 5 }])),
    prepared = overrides.prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: draft.draftId, expectedEditSequence: 1 }
    }),
    ready = overrides.assertReady({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId })
  expect(
    ready.patches.map((patch) => (patch.type === 'relation_edit' && patch.edit.action !== 'add' ? patch.edit.expectedVersion : null))
  ).toEqual([5, 6, 7])
  expect(ready.validated.map((patch) => patch.relationEdit?.relation.version)).toEqual([6, 7, 8])
  expect(ready.sourceConstraintIds).toEqual(draft.constraintIds)
})

it.each([false, true])('keeps human add provenance and checks the whole forced-read graph (new cycle=%s)', async (cycle) => {
  const { drafts, overrides } = await owners(),
    before = edge(original),
    patch: HealthPatch = {
      type: 'relation_edit',
      operationId: uuidv7(),
      baseRevisionId: original.revision.id,
      anchor: before.to,
      beforeHash: payloadHash('Question'),
      edit: {
        action: 'add',
        from: before.to,
        to: before.from,
        relationType: 'requires_context',
        basis: '人工核验的阅读依赖',
        reason: 'HUMAN_RELATION_REVIEW'
      }
    }
  // The old immutable graph has no edge; the new parser adds the reverse edge.
  const withoutEdge = revision(original, (bundle) => alterEdges(bundle, () => []))
  const blockId = (span: typeof before.from) => ('blockId' in span.location ? span.location.blockId : undefined),
    from = withoutEdge.sourceIR.nodes.find((node) => node.nativeRefs.some((ref) => blockId(ref) === blockId(before.to)))!,
    to = withoutEdge.sourceIR.nodes.find((node) => node.nativeRefs.some((ref) => blockId(ref) === blockId(before.from)))!,
    rebasedPatch: HealthPatch = {
      ...patch,
      baseRevisionId: withoutEdge.revision.id,
      anchor: from.nativeRefs[0],
      edit: { ...patch.edit, from: from.nativeRefs[0], to: to.nativeRefs[0] }
    }
  expect(blockId(from.nativeRefs[0])).toBe('cue')
  expect(blockId(to.nativeRefs[0])).toBe('row')
  const draft = drafts.save({ ref, baseRevisionId: withoutEdge.revision.id, expectedEditSequence: 0, patches: [rebasedPatch] }),
    target = revision(withoutEdge, (bundle) => {
      if (!cycle) alterEdges(bundle, () => [])
    }),
    prepared = overrides.prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: draft.draftId, expectedEditSequence: 1 }
    })
  if (cycle) {
    expect(prepared.state).toBe('conflicted')
    expect(() => overrides.assertReady({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId })).toThrow(
      'DRAFT_CONFLICT'
    )
  } else {
    const ready = overrides.assertReady({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId })
    expect(ready.patches[0]).toMatchObject({
      operationId: patch.operationId,
      edit: { action: 'add', basis: '人工核验的阅读依赖', reason: 'HUMAN_RELATION_REVIEW' }
    })
    expect(ready.validated[0].relationEdit?.relation).toMatchObject({
      id: patch.operationId,
      version: 1,
      basis: 'human',
      validationState: 'confirmed'
    })
  }
})

it.each(['confirm', 'remove'] as const)(
  "preserves another author's applied %s intent across discarded private edits and restart",
  async (action) => {
    const sourceAuthor = 'original-relation-author',
      { drafts } = await owners(sourceAuthor),
      patch = edit(action),
      privatePatch: HealthPatch = {
        type: 'aux_edit',
        operationId: uuidv7(),
        baseRevisionId: original.revision.id,
        anchor: patch.anchor,
        beforeHash: patch.beforeHash,
        unitRef: patch.anchor,
        field: 'label',
        value: 'PRIVATE_UNAPPLIED_RELATION_LABEL',
        origin: 'human',
        reason: 'HUMAN_AUXILIARY_EDIT'
      },
      draft = drafts.save({ ref, baseRevisionId: original.revision.id, expectedEditSequence: 0, patches: [patch, privatePatch] }),
      appliedId = draft.constraintIds[0],
      before = connection.prepare('SELECT * FROM manual_unit_constraints WHERE id=?').get(appliedId),
      parent = revision(original, (bundle) => {
        const current = edge(bundle),
          mapped: HealthPatch = {
            ...patch,
            baseRevisionId: bundle.revision.id,
            anchor: current.from,
            edit: { ...patch.edit, edgeId: current.id, expectedVersion: current.version, from: current.from, to: current.to }
          },
          validated = validateDraftPatches(
            bundle.sourceIR,
            bundle.units.map((item) => item.unit),
            [mapped],
            (span) => {
              if (span.rootRef.vaultId !== vaultId || span.rootRef.entityId !== ref.entityId) throw new Error('RESTRICTED')
            },
            bundle.recipeId
          ),
          effect = validated[0].relationEdit!
        // A genuine parsed parent with the actual validator's human relation
        // effect. This fixture is not a publication or activation receipt.
        for (const item of bundle.units) {
          item.unit.relations = item.unit.relations.flatMap((relation) =>
            relation.id !== current.id ? [relation] : effect.action === 'remove' ? [] : [effect.relation]
          )
        }
        bundle.units.find((item) => item.unit.unitId === current.from.unitId)!.unit.manualConstraintRefs = [appliedId]
        bundle.origin = 'human'
        bundle.author = sourceAuthor
        bundle.reasonCode = 'RELATION_APPLICATION_FIXTURE'
      }),
      target = revision(parent)
    drafts.discard({ draftId: draft.draftId, expectedEditSequence: 1 })
    connection.close()
    connection = openKnowledgeConnection(join(environment.directory, 'vault', 'jiwei.db'))
    connection.loadExtension(getLoadablePath())
    connection.pragma('foreign_keys=ON')
    registerPayloadFunctions(connection)
    const { overrides } = await owners(),
      prepared = overrides.prepare({ ref, candidateRevisionId: target.revision.id }),
      ready = overrides.assertReady({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId })
    expect(prepared).toMatchObject({ state: 'mapped', constraintCount: 1 })
    expect(ready.sourceConstraintIds).toEqual([appliedId])
    expect(ready.patches[0]).toMatchObject({ operationId: patch.operationId, edit: { action, edgeId: edge(target).id } })
    expect(connection.prepare('SELECT * FROM manual_unit_constraints WHERE id=?').get(appliedId)).toEqual(before)
    const audit = connection
      .prepare('SELECT actor,validation FROM override_rebase_decisions WHERE original_constraint_id=?')
      .get(appliedId) as { actor: string; validation: string }
    expect(audit.actor).toBe(actor)
    expect(JSON.parse(audit.validation).sourceAuthor).toBe(sourceAuthor)
    expect(JSON.stringify(ready)).not.toContain('PRIVATE_UNAPPLIED_RELATION_LABEL')
  }
)

it.each([false, true])(
  'recovers only a selected applied removal using its genuine historical pre-state (unselected payload lost=%s)',
  async (lost) => {
    const sourceAuthor = 'historical-relation-author',
      { drafts } = await owners(sourceAuthor),
      confirm = edit('confirm'),
      remove = edit('remove')
    remove.edit.expectedVersion = 2
    const draft = drafts.save({ ref, baseRevisionId: original.revision.id, expectedEditSequence: 0, patches: [confirm, remove] }),
      appliedId = draft.constraintIds[1],
      parent = revision(original, (bundle) => {
        const current = edge(bundle),
          materialized: HealthPatch = {
            ...remove,
            baseRevisionId: bundle.revision.id,
            anchor: current.from,
            edit: { ...remove.edit, edgeId: current.id, expectedVersion: current.version, from: current.from, to: current.to }
          },
          validated = validateDraftPatches(
            bundle.sourceIR,
            bundle.units.map((item) => item.unit),
            [materialized],
            (span) => {
              if (span.rootRef.vaultId !== vaultId || span.rootRef.entityId !== ref.entityId) throw new Error('RESTRICTED')
            },
            bundle.recipeId
          )
        expect(validated[0].relationEdit?.action).toBe('remove')
        for (const item of bundle.units) item.unit.relations = item.unit.relations.filter((relation) => relation.id !== current.id)
        bundle.units.find((item) => item.unit.unitId === current.from.unitId)!.unit.manualConstraintRefs = [appliedId]
        bundle.origin = 'human'
        bundle.author = sourceAuthor
        bundle.reasonCode = 'SELECTED_REMOVAL_APPLICATION_FIXTURE'
      }),
      target = revision(parent)
    if (lost)
      connection
        .prepare('DELETE FROM derived_payloads WHERE id=(SELECT patch_payload_id FROM manual_unit_constraints WHERE id=?)')
        .run(draft.constraintIds[0])
    const { overrides } = await owners(),
      prepared = overrides.prepare({ ref, candidateRevisionId: target.revision.id }),
      ready = overrides.assertReady({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId })
    expect(prepared).toMatchObject({ state: 'mapped', constraintCount: 1 })
    expect(ready.sourceConstraintIds).toEqual([appliedId])
    expect(ready.patches).toHaveLength(1)
    expect(ready.patches[0]).toMatchObject({
      operationId: remove.operationId,
      edit: { action: 'remove', expectedVersion: 1, edgeId: edge(target).id }
    })
    expect(ready.validated[0].relationEdit?.relation).toMatchObject({ version: 2, basis: 'human', validationState: 'confirmed' })
    expect(connection.prepare('SELECT original_constraint_id FROM override_rebase_decisions').all()).toEqual([
      { original_constraint_id: appliedId }
    ])
  }
)

it.each(['confirm', 'remove'] as const)(
  'explicitly remaps human %s after changed endpoint content using the actual new edge version',
  async (action) => {
    const { drafts, overrides } = await owners(),
      patch = edit(action),
      draft = drafts.save({ ref, baseRevisionId: original.revision.id, expectedEditSequence: 0, patches: [patch] }),
      originalRows = connection.prepare('SELECT * FROM manual_unit_constraints').all()
    connection
      .prepare("UPDATE note_docs SET state=?,updated_at=updated_at+1 WHERE note_id='note'")
      .run(Buffer.from(state('Revised evidence')))
    const target = revision(original, (bundle) => alterEdges(bundle, (relation) => [{ ...relation, version: 9 }])),
      current = edge(target),
      prepared = overrides.prepare({
        ref,
        candidateRevisionId: target.revision.id,
        sourceDraft: { draftId: draft.draftId, expectedEditSequence: 1 }
      }),
      conflict = overrides.conflicts({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId }).items[0]
    expect(conflict.state).toBe('conflicted')
    expect(conflict.remapAnchors).toHaveLength(2)
    overrides.resolve({
      ref,
      candidateRevisionId: target.revision.id,
      rebaseId: prepared.rebaseId,
      constraintId: draft.constraintIds[0],
      expectedVersion: 0,
      decision: 'remap',
      verifiedTargetAnchors: conflict.remapAnchors!.map((span) => {
        if (!('blockId' in span.location)) throw new Error('fixture native block')
        return span.location.blockId === 'row' ? current.from : current.to
      }),
      reason: '核对当前关系两端后重新采用人工决定'
    })
    const ready = overrides.assertReady({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId })
    expect(ready.patches[0]).toMatchObject({
      beforeHash: payloadHash('QuestionRevised evidence'),
      edit: { action, edgeId: current.id, expectedVersion: 9 }
    })
    expect(ready.validated[0].relationEdit).toMatchObject({
      action,
      relation: { id: current.id, version: 10, basis: 'human', validationState: 'confirmed' }
    })
    expect(connection.prepare('SELECT * FROM manual_unit_constraints').all()).toEqual(originalRows)
  }
)

it('rejects a collapsed explicit relation remap without appending history and keeps the original plan readable and cancelable', async () => {
  const { drafts, overrides } = await owners(),
    before = edge(original),
    patch: HealthPatch = {
      type: 'relation_edit',
      operationId: uuidv7(),
      baseRevisionId: original.revision.id,
      anchor: before.from,
      beforeHash: payloadHash('QuestionAnswer'),
      edit: {
        action: 'add',
        from: before.from,
        to: before.to,
        relationType: 'refers_to',
        reason: 'HUMAN_REVIEW',
        basis: 'Actual source relation'
      }
    },
    draft = drafts.save({ ref, baseRevisionId: original.revision.id, expectedEditSequence: 0, patches: [patch] }),
    target = revision(original),
    prepared = overrides.prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: draft.draftId, expectedEditSequence: 1 }
    }),
    current = edge(target).from,
    history = {
      edits: connection.prepare('SELECT * FROM override_rebase_edits').all(),
      decisions: connection.prepare('SELECT * FROM override_rebase_decisions').all()
    }
  expect(() =>
    overrides.resolve({
      ref,
      candidateRevisionId: target.revision.id,
      rebaseId: prepared.rebaseId,
      constraintId: draft.constraintIds[0],
      expectedVersion: 0,
      decision: 'remap',
      verifiedTargetAnchors: [current, current],
      reason: 'Both endpoints selected at one current source unit'
    })
  ).toThrow('INVALID_INPUT')
  expect({
    edits: connection.prepare('SELECT * FROM override_rebase_edits').all(),
    decisions: connection.prepare('SELECT * FROM override_rebase_decisions').all()
  }).toEqual(history)
  expect(overrides.conflicts({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId }).items[0]).toMatchObject({
    state: 'mapped',
    version: 0
  })
  expect(overrides.assertReady({ ref, candidateRevisionId: target.revision.id, rebaseId: prepared.rebaseId }).version).toBe(0)
  expect(
    overrides.cancel({
      ref,
      candidateRevisionId: target.revision.id,
      rebaseId: prepared.rebaseId,
      expectedVersion: 0,
      reason: 'Failure leaves plan recoverable'
    }).state
  ).toBe('canceled')
})

it('rejects a self relation in the pure draft validator even if a main caller omitted strict IPC parsing', () => {
  const before = edge(original),
    patch: HealthPatch = {
      type: 'relation_edit',
      operationId: uuidv7(),
      baseRevisionId: original.revision.id,
      anchor: before.from,
      beforeHash: payloadHash('QuestionAnswer'),
      edit: {
        action: 'add',
        from: before.from,
        to: before.from,
        relationType: 'refers_to',
        reason: 'HUMAN_REVIEW',
        basis: 'Actual source relation'
      }
    }
  expect(() =>
    validateDraftPatches(
      original.sourceIR,
      original.units.map((item) => item.unit),
      [patch],
      (span) => {
        if (span.rootRef.vaultId !== vaultId || span.rootRef.entityId !== ref.entityId) throw new Error('RESTRICTED')
      },
      original.recipeId
    )
  ).toThrow('INVALID_INPUT')
})
