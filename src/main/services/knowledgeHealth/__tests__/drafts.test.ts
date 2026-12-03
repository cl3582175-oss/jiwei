import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions, readDerivedPayload } from '../../../db/derivedPayloads'
import { purgeDerivedScope } from '../../../db/vectorIndexes'
import { validateRagStorageUpgrade } from '../../../db/ragStorageIntegrity'
import { jsonToYState } from '../../../lib/yjson'
import { createSourceTextMap } from '../../../lib/sourceSpans'
import { createLogicalContentLayout } from '../../../lib/logicalContent'
import { LEXICAL_NORMALIZATION, LEXICAL_SERIALIZATION } from '../../../lib/lexical'
import { createNativeNoteArtifact, buildNativeUnits } from '../../parsers/nativeUnits'
import { RepresentationStore, type RevisionBundle } from '../../ai/representationStore'
import { deriveLogicalUnits } from '../../parsers/logicalUnits'
import { qualifySpan } from '../../ai/representationEncoding'
import JSZip from 'jszip'
import { parseXlsx } from '../../parsers/xlsx'
import { parseCode } from '../../parsers/code'
import { createNativeArtifact, readNativeArtifact } from '../../parsers/nativeDocument'
import { buildCodeUnits } from '../../parsers/codeUnits'
import { actualCst } from '../../parsers/__tests__/cstFixture'
import { readRecipeSelection, registerRecipe, selectRecipe } from '../processingRecipe'
import { freezeEmbeddingSpace, invalidateEmbeddingSpace, localEmbeddingProfile } from '../../ai/embeddingProfile'
import type { LocalEmbeddingSession } from '../../ai/localEmbedding'
import type { ManualBoundaryConstraint } from '@shared/ragCore'
import type { HealthPatch } from '@shared/knowledgeHealth'
import type { HealthInput } from '@shared/knowledgeHealthSchemas'

// Only Electron's process shell is replaced. Sources, access policy, SQLite,
// Yjs, parsers, immutable revisions and scoped payloads are real isolated owners.
const environment = vi.hoisted(() => ({ directory: '' }))
vi.mock('electron', () => ({ app: { getPath: () => environment.directory }, BrowserWindow: {} }))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))

let connection: Database.Database
let bundle: RevisionBundle
const vaultId = 'draft-engineering-vault'
const paragraphs = ['甲😀乙丙', '第二段原始内容', '第三段原始内容']
async function api() {
  const value = await vi.importActual<typeof import('../drafts')>('../drafts')
  expect(value?.RepresentationDrafts, 'durable authorized draft owner must exist').toBeTypeOf('function')
  return new value!.RepresentationDrafts(connection, vaultId, 'engineering-user')
}
function source() {
  const rootRef = { vaultId, entityType: 'note' as const, entityId: 'note' },
    state = jsonToYState({
      type: 'doc',
      content: paragraphs.map((text, index) => ({ type: 'paragraph', attrs: { id: 'block-' + index }, content: [{ type: 'text', text }] }))
    })
  connection.prepare("INSERT INTO notes(id,title,learned_at,edited_at,created_at,updated_at) VALUES('note','原始笔记',1,1,1,1)").run()
  connection.prepare('INSERT INTO note_docs(note_id,state,updated_at) VALUES(?,?,1)').run('note', Buffer.from(state))
  for (const [index, text] of paragraphs.entries())
    connection
      .prepare(
        "INSERT INTO blocks(id,note_id,kind,section,position,text,hash,created_at,updated_at) VALUES(?,'note','paragraph','body',?,?,?,1,1)"
      )
      .run('block-' + index, index, text, payloadHash(text))
  const artifact = createNativeNoteArtifact('note', state),
    parserProfileId = uuidv7(),
    revisionId = uuidv7(),
    parsed = buildNativeUnits(artifact, { rootRef, snapshotHash: payloadHash(state), parserProfileId, revisionId }),
    textMap = createSourceTextMap(parsed.sourceIR)
  connection
    .prepare(
      "INSERT INTO parser_profiles(id,engine,package_version,runtime_capabilities,profile_hash,created_at) VALUES(?,'jiwei-native-input','native-v2','{}',?,1)"
    )
    .run(parserProfileId, payloadHash('native-v2'))
  const epoch = connection.prepare("SELECT epoch FROM source_input_epochs WHERE root_type='note' AND root_id='note'").get() as {
    epoch: number
  }
  bundle = {
    revision: { vaultId, id: revisionId },
    parentRevision: null,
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
  new RepresentationStore({ connection, vaultId }).writeRevision(bundle)
}
function span(index = 0) {
  const node = bundle.sourceIR.nodes.find((node) => node.text === paragraphs[index])!
  return createSourceTextMap(bundle.sourceIR).slice(node.id, 0, [...paragraphs[index]].length).span
}
function correction(text = '人工修正'): HealthPatch {
  const anchor = span()
  return {
    type: 'text_correct',
    operationId: uuidv7(),
    baseRevisionId: bundle.revision.id,
    anchor,
    beforeHash: payloadHash(paragraphs[0]),
    targetSpan: anchor,
    replacementText: text,
    reason: 'HUMAN_CORRECTION'
  }
}
function request(patches: HealthPatch[], extra: Partial<HealthInput<'saveDraft'>> = {}): HealthInput<'saveDraft'> {
  return { ref: bundle.sourceIR.rootRef, baseRevisionId: bundle.revision.id, expectedEditSequence: 0, patches, ...extra }
}
function originals() {
  return {
    docs: connection.prepare('SELECT * FROM note_docs').all(),
    blocks: connection.prepare('SELECT * FROM blocks ORDER BY id').all(),
    revisions: connection.prepare('SELECT * FROM representation_revisions').all(),
    units: connection.prepare('SELECT * FROM retrieval_chunk_revisions ORDER BY id').all(),
    active: connection.prepare('SELECT * FROM active_index').all()
  }
}
function reparseNative(state: Uint8Array, decorate?: (parsed: RevisionBundle) => void) {
  connection.prepare("UPDATE note_docs SET state=?,updated_at=updated_at+1 WHERE note_id='note'").run(Buffer.from(state))
  const revisionId = uuidv7(),
    artifact = createNativeNoteArtifact('note', state),
    parsed = buildNativeUnits(artifact, {
      rootRef: bundle.sourceIR.rootRef,
      snapshotHash: payloadHash(state),
      parserProfileId: bundle.sourceIR.parserProfileId,
      revisionId
    }),
    map = createSourceTextMap(parsed.sourceIR),
    sourceEpoch = (
      connection.prepare("SELECT epoch FROM source_input_epochs WHERE root_type='note' AND root_id='note'").get() as { epoch: number }
    ).epoch
  bundle = {
    ...bundle,
    revision: { vaultId, id: revisionId },
    parentRevision: bundle.revision,
    sourceIR: parsed.sourceIR,
    artifactBytes: artifact.bytes,
    sourceEpoch,
    units: parsed.semanticUnits.map((unit) => {
      const text = unit.orderedSpans
        .map((span) => (parsed.sourceIR.nodes.find((node) => node.id === span.unitId)?.text ? map.resolve(span).text : ''))
        .join('')
      return { unit, chunkId: uuidv7(), text, contentHash: payloadHash(text), stableOwner: { type: 'semantic_unit', id: unit.unitId } }
    })
  }
  decorate?.(bundle)
  new RepresentationStore({ connection, vaultId }).writeRevision(bundle)
}

function historicalProjection() {
  // Stored historical metadata only: no tokenizer, verified embedding epoch,
  // vector or model execution is invented by this fixture.
  const profile = localEmbeddingProfile({
      artifactHash: 'a'.repeat(64),
      runtimeHash: 'b'.repeat(64),
      configurationIdentity: 'historical-metadata-only',
      maxInputTokens: { state: 'unknown', value: null, reasonCode: 'TOKENIZER_NOT_RUN' }
    } as LocalEmbeddingSession),
    json = JSON.stringify(profile),
    projectionId = uuidv7(),
    state = (connection.prepare("SELECT state FROM note_docs WHERE note_id='note'").get() as { state: Buffer }).state
  connection
    .prepare('INSERT INTO embedding_profiles(id,profile,profile_hash,output_dimension,distance_metric,created_at) VALUES(?,?,?,?,?,1)')
    .run(profile.id, json, payloadHash(json), profile.outputDimension, profile.distanceMetric)
  reparseNative(state, (parsed) => {
    const layout = createLogicalContentLayout(
        parsed.sourceIR,
        parsed.units.map((item) => item.unit),
        parsed.revision.id
      ),
      owner = parsed.units.find(
        (item) =>
          item.unit.projectionRole !== 'navigation' &&
          layout.owners.get(item.unit.unitId) === item.unit.unitId &&
          item.text === paragraphs[2]
      )!,
      actualInput = Buffer.from(owner.text)
    parsed.projections = [
      {
        projection: {
          projectionId,
          semanticUnitId: owner.unit.unitId,
          revisionId: parsed.revision.id,
          orderedSourceSpans: owner.unit.orderedSpans,
          contextRefs: [],
          profileId: profile.id,
          serializationVersion: 'historical-metadata-v1',
          actualInputHash: payloadHash(actualInput),
          tokenMeasurement: { state: 'unknown', reasonCode: 'TOKENIZER_NOT_RUN' },
          coverageState: 'unknown',
          indexState: 'pending',
          reasonCode: 'CONTROLLED_METADATA_NOT_INDEXED'
        },
        actualInput,
        representationContextHash: payloadHash('historical metadata context')
      }
    ]
  })
  return projectionId
}

it('keeps adjacent native inline runs and hard breaks lossless in the corrected view', async () => {
  reparseNative(
    jsonToYState({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          attrs: { id: 'inline-block' },
          content: [
            { type: 'text', text: '原始' },
            { type: 'text', marks: [{ type: 'bold' }], text: '😀重点' },
            { type: 'hardBreak' },
            { type: 'text', text: '尾部条件' }
          ]
        }
      ]
    })
  )
  const drafts = await api(),
    first = bundle.sourceIR.nodes.find((node) => node.text === '原始')!.nativeRefs[0],
    saved = drafts.save(
      request([
        {
          type: 'aux_edit',
          operationId: uuidv7(),
          baseRevisionId: bundle.revision.id,
          anchor: first,
          unitRef: first,
          beforeHash: payloadHash('原始'),
          field: 'label',
          value: '仅辅助标签',
          origin: 'human',
          reason: 'HUMAN_LABEL'
        }
      ])
    ),
    plan = await drafts.materialize({ draftId: saved.draftId, expectedEditSequence: 1 }),
    layout = createLogicalContentLayout(plan.sourceIR, plan.units, plan.revisionId)
  expect(
    plan.units
      .filter(
        (unit) =>
          unit.enabled &&
          unit.projectionRole !== 'navigation' &&
          layout.owners.get(unit.unitId) === unit.unitId &&
          layout.bodies.get(unit.unitId)!.length
      )
      .map((unit) => layout.content(layout.bodies.get(unit.unitId)!))
  ).toEqual(['原始😀重点\n尾部条件'])
})
it('plans all saved manual changes against real source ranges without changing originals or publishing a revision', async () => {
  const drafts = await api(),
    first = span(),
    second = span(1),
    third = span(2),
    part = createSourceTextMap(bundle.sourceIR).slice(first.unitId, 1, 2).span,
    saved = drafts.save(
      request([
        { ...correction(), anchor: part, targetSpan: part, beforeHash: payloadHash('😀'), replacementText: '新😀证据' } as HealthPatch,
        {
          type: 'aux_edit',
          operationId: uuidv7(),
          baseRevisionId: bundle.revision.id,
          anchor: second,
          beforeHash: second.textRange!.rangeHash,
          unitRef: second,
          field: 'label',
          value: '人工核对标签',
          origin: 'human',
          reason: 'HUMAN_AUXILIARY_EDIT'
        },
        {
          type: 'chunk_toggle',
          operationId: uuidv7(),
          baseRevisionId: bundle.revision.id,
          anchor: third,
          beforeHash: third.textRange!.rangeHash,
          semanticUnitRef: third,
          enabled: false,
          reason: '人工停用噪声'
        }
      ])
    ),
    before = originals(),
    changed = connection.prepare('SELECT total_changes() n').get(),
    plan = await drafts.materialize({ draftId: saved.draftId, expectedEditSequence: 1 })
  expect(plan.sourceIR.nodes.find((node) => node.id === first.unitId)?.text).toBe('甲新😀证据乙丙')
  expect(plan.sourceIR.nodes.find((node) => node.id === second.unitId)?.text).toBe('第二段原始内容')
  expect(plan.sourceIR.snapshotHash).toBe(bundle.sourceIR.snapshotHash)
  expect(plan.sourceIR.artifactHash).toBe(bundle.sourceIR.artifactHash)
  const layout = createLogicalContentLayout(plan.sourceIR, plan.units, plan.revisionId),
    label = plan.units.find((unit) => unit.auxiliary?.some((value) => value.value === '人工核对标签'))
  expect(label?.auxiliary).toContainEqual(
    expect.objectContaining({ field: 'label', value: '人工核对标签', origin: 'human', authorRef: 'engineering-user' })
  )
  expect(layout.canonicalContent(layout.bodies.get(label!.unitId)!)).not.toContain('人工核对标签')
  const thirdUnits = plan.units.filter((unit) => unit.orderedSpans.some((anchor) => anchor.unitId === third.unitId))
  expect(thirdUnits.length).toBeGreaterThan(0)
  expect(thirdUnits.every((unit) => !unit.enabled || unit.projectionRole === 'navigation')).toBe(true)
  expect(new Set(plan.units.flatMap((unit) => unit.manualConstraintRefs))).toEqual(new Set(saved.constraintIds))
  expect(plan.unencodedSpans.some((anchor) => anchor.unitId === first.unitId)).toBe(true)
  expect(plan.unencodedSpans.some((anchor) => anchor.unitId === third.unitId)).toBe(false)
  expect(originals()).toEqual(before)
  expect(connection.prepare('SELECT total_changes() n').get()).toEqual(changed)
})

it('materializes saved must-separate intent into complete corrected units and retains its actual constraint identity', async () => {
  const drafts = await api(),
    saved = drafts.save(
      request([
        split(),
        {
          type: 'aux_edit',
          operationId: uuidv7(),
          baseRevisionId: bundle.revision.id,
          anchor: span(),
          unitRef: span(),
          beforeHash: payloadHash(paragraphs[0]),
          field: 'label',
          value: '同一原段的人工标签',
          origin: 'human',
          reason: 'HUMAN_LABEL'
        }
      ])
    ),
    before = originals(),
    plan = await drafts.materialize({ draftId: saved.draftId, expectedEditSequence: 1 }),
    layout = createLogicalContentLayout(plan.sourceIR, plan.units, plan.revisionId),
    children = plan.units.filter((unit) => unit.projectionRole === 'content' && unit.manualConstraintRefs.includes(saved.constraintIds[0]))
  expect(children.map((unit) => layout.canonicalContent(layout.bodies.get(unit.unitId)!))).toEqual(['甲😀', '乙丙'])
  expect(
    children.every((unit) =>
      unit.auxiliary?.some((value) => value.value === '同一原段的人工标签' && value.constraintRef === saved.constraintIds[1])
    )
  ).toBe(true)
  expect(
    children.flatMap((unit) => unit.orderedSpans).every((anchor) => anchor.revisionId === plan.revisionId && anchor.view === 'corrected')
  ).toBe(true)
  expect(originals()).toEqual(before)
})

function constraints() {
  return (
    connection.prepare('SELECT patch_payload_id FROM manual_unit_constraints ORDER BY created_at,id').all() as {
      patch_payload_id: string
    }[]
  ).map((row) => JSON.parse(readDerivedPayload(connection, row.patch_payload_id, bundle.scope)!.toString()))
}
it('replaces a previously applied auxiliary field while retaining its original revision and constraint history', async () => {
  const drafts = await api(),
    anchor = span(1),
    patch: HealthPatch = {
      type: 'aux_edit',
      operationId: uuidv7(),
      baseRevisionId: bundle.revision.id,
      anchor,
      unitRef: anchor,
      beforeHash: payloadHash(paragraphs[1]),
      field: 'summary',
      value: '旧人工摘要',
      origin: 'human',
      reason: 'HUMAN_AUXILIARY_EDIT'
    },
    saved = drafts.save(request([patch])),
    first = await drafts.materialize({ draftId: saved.draftId, expectedEditSequence: 1 }),
    layout = createLogicalContentLayout(first.sourceIR, first.units, first.revisionId),
    originalConstraints = constraints(),
    parent = bundle.revision
  bundle = {
    ...bundle,
    revision: { vaultId, id: first.revisionId },
    parentRevision: parent,
    sourceIR: first.sourceIR,
    origin: 'human',
    author: 'engineering-user',
    reasonCode: 'HUMAN_CORRECTION',
    units: first.units.map((unit) => {
      const text = layout.content(layout.bodies.get(unit.unitId)!)
      return { unit, chunkId: uuidv7(), text, contentHash: payloadHash(text), stableOwner: { type: 'semantic_unit', id: unit.unitId } }
    })
  }
  new RepresentationStore({ connection, vaultId }).writeRevision(bundle)
  const current = first.sourceIR.nodes.find((node) => node.id === anchor.unitId)!.nativeRefs[0],
    edited = drafts.save(
      request([
        { ...patch, operationId: uuidv7(), baseRevisionId: first.revisionId, anchor: current, unitRef: current, value: '新的核对摘要' }
      ])
    ),
    updated = await drafts.materialize({ draftId: edited.draftId, expectedEditSequence: 1 }),
    fields = updated.units.filter((unit) => unit.auxiliary?.length)
  expect(fields.length).toBeGreaterThan(0)
  expect(
    fields.every(
      (unit) =>
        unit
          .auxiliary!.filter((item) => item.field === 'summary')
          .map((item) => item.value)
          .join() === '新的核对摘要'
    )
  ).toBe(true)
  expect(
    fields.every(
      (unit) => !unit.manualConstraintRefs.includes(saved.constraintIds[0]) && unit.manualConstraintRefs.includes(edited.constraintIds[0])
    )
  ).toBe(true)
  expect(first.units.some((unit) => unit.auxiliary?.some((item) => item.value === '旧人工摘要'))).toBe(true)
  expect(constraints().filter((value) => value.patch.operationId === patch.operationId)).toEqual(originalConstraints)
})
it('rejects expanded whole-source auxiliary fanout before packaging or persisting a partial preview', async () => {
  const texts = Array.from({ length: 40 }, (_, index) => '真实原段-' + index)
  reparseNative(
    jsonToYState({
      type: 'doc',
      content: texts.map((text, index) => ({ type: 'paragraph', attrs: { id: 'fanout-' + index }, content: [{ type: 'text', text }] }))
    })
  )
  const drafts = await api(),
    anchor = bundle.sourceIR.nodes.find((node) => node.parentId === null)!.nativeRefs[0],
    saved = drafts.save(
      request([
        {
          type: 'aux_edit',
          operationId: uuidv7(),
          baseRevisionId: bundle.revision.id,
          anchor,
          unitRef: anchor,
          beforeHash: payloadHash(texts.join('')),
          field: 'summary',
          value: 'a'.repeat(700_000),
          origin: 'human',
          reason: 'HUMAN_AUXILIARY_EDIT'
        }
      ])
    ),
    before = originals()
  await expect(drafts.previewChange({ draftId: saved.draftId, expectedEditSequence: 1 })).rejects.toThrow('RESOURCE_LIMIT')
  expect(connection.prepare('SELECT count(*) n FROM draft_change_plans').get()).toEqual({ n: 0 })
  expect(connection.prepare('SELECT count(*) n FROM change_previews').get()).toEqual({ n: 0 })
  expect(drafts.load({ ref: bundle.sourceIR.rootRef, baseRevisionId: bundle.revision.id })?.patches).toHaveLength(1)
  expect(originals()).toEqual(before)
})
it('freezes a whole-draft impact preview with honest unavailable projection measurements and source-scoped plan bytes', async () => {
  const drafts = await api(),
    label: HealthPatch = {
      type: 'aux_edit',
      operationId: uuidv7(),
      baseRevisionId: bundle.revision.id,
      anchor: span(1),
      unitRef: span(1),
      beforeHash: payloadHash(paragraphs[1]),
      field: 'label',
      value: '第二单元人工标签',
      origin: 'human',
      reason: 'HUMAN_LABEL'
    },
    saved = drafts.save(request([correction(), label])),
    original = originals(),
    preview = await drafts.previewChange({ draftId: saved.draftId, expectedEditSequence: 1 })
  expect(preview.patches).toHaveLength(2)
  expect(preview.baseRevisionId).toBe(bundle.revision.id)
  expect(preview.baseManifestId).toBeNull()
  expect(preview.impact.sourceRefs).toEqual([bundle.sourceIR.rootRef])
  expect(preview.logicalChanges.some((change) => change.after?.auxiliary?.some((item) => item.value === '第二单元人工标签'))).toBe(true)
  expect(preview.logicalChanges.some((change) => change.beforeTextHash !== change.afterTextHash)).toBe(true)
  expect(preview.logicalChanges).toContainEqual(expect.objectContaining({ beforeText: paragraphs[0], afterText: '人工修正' }))
  expect(preview.projectionChanges).toMatchObject({ state: 'unavailable', count: { state: 'unknown', reasonCode: 'RECIPE_UNCONFIGURED' } })
  expect(preview.impact.citationCount).toMatchObject({ state: 'unknown' })
  expect(preview.impact.observedCitationCount).toBe(0)
  expect(preview.impact.caseCount).toEqual({ state: 'unavailable', value: null, reasonCode: 'EVALUATION_CASES_UNAVAILABLE' })
  expect(preview.impact.unencodedSpans.length).toBeGreaterThan(0)
  expect(preview.draftValidity).toBe('valid')
  expect(preview.beforeProjections).toEqual([])
  expect(preview.encodingChanges).toContainEqual(
    expect.objectContaining({ text: '人工修正', state: 'unavailable', reasonCode: 'RECIPE_UNCONFIGURED' })
  )
  expect(preview.encodingChanges.map((item) => item.span)).toEqual(preview.impact.unencodedSpans)
  expect(preview.expiresAt - Date.now()).toBeGreaterThan(599_000)
  expect(preview.expiresAt - Date.now()).toBeLessThanOrEqual(600_000)
  const row = connection
    .prepare('SELECT plan_payload_id,payload_scope_key FROM draft_change_plans WHERE preview_id=?')
    .get(preview.previewToken) as { plan_payload_id: string; payload_scope_key: string }
  expect(row.payload_scope_key).toBe(JSON.stringify([bundle.scope.rootType, bundle.scope.rootId, bundle.scope.lifecycle]))
  expect(readDerivedPayload(connection, row.plan_payload_id, bundle.scope)!.toString()).toContain('人工修正')
  expect(() => connection.prepare('UPDATE draft_change_plans SET id=? WHERE preview_id=?').run(uuidv7(), preview.previewToken)).toThrow(
    'DRAFT_CHANGE_IMMUTABLE'
  )
  const artifact = connection
      .prepare('SELECT impact_payload_id,payload_scope_key FROM change_previews WHERE id=?')
      .get(preview.previewToken) as { impact_payload_id: string; payload_scope_key: string },
    metadata = (
      connection.prepare('SELECT bytes FROM derived_payloads WHERE id=?').get(artifact.impact_payload_id) as { bytes: Buffer }
    ).bytes.toString()
  expect(JSON.parse(artifact.payload_scope_key).slice(0, 2)).toEqual(['artifact', `change_preview:${preview.previewToken}`])
  expect(metadata).not.toContain('人工修正')
  const writes = connection.prepare('SELECT total_changes() n').get()
  await expect(drafts.confirmChange({ previewToken: preview.previewToken, idempotencyKey: 'engineering-confirm-key' })).rejects.toThrow(
    'UNSUPPORTED'
  )
  expect(connection.prepare('SELECT total_changes() n').get()).toEqual(writes)
  expect(originals()).toEqual(original)
  purgeDerivedScope(connection, bundle.scope)
  expect(
    connection.prepare('SELECT plan_payload_id,availability FROM draft_change_plans WHERE preview_id=?').get(preview.previewToken)
  ).toEqual({ plan_payload_id: null, availability: 'unavailable' })
  expect(() => validateRagStorageUpgrade(connection)).not.toThrow()
})

it('refuses a whole-draft preview when an unedited unit loses its stored metadata instead of silently omitting that unit', async () => {
  const drafts = await api(),
    saved = drafts.save(request([correction()])),
    layout = createLogicalContentLayout(
      bundle.sourceIR,
      bundle.units.map((item) => item.unit),
      bundle.revision.id
    ),
    unedited = bundle.units.find(
      (item) =>
        item.unit.projectionRole !== 'navigation' &&
        layout.owners.get(item.unit.unitId) === item.unit.unitId &&
        item.unit.orderedSpans.some((anchor) => anchor.unitId === span(2).unitId)
    )!
  expect(unedited.unit.orderedSpans.some((anchor) => anchor.unitId === span(0).unitId)).toBe(false)
  connection
    .prepare('DELETE FROM derived_payloads WHERE id=(SELECT aux_payload_id FROM retrieval_chunk_revisions WHERE id=?)')
    .run(unedited.chunkId)
  expect(connection.transaction(() => drafts.readRebaseRevision(bundle.revision.id))().revision.units.length).toBeLessThan(
    bundle.units.length
  )
  const before = originals(),
    writes = connection.prepare('SELECT total_changes() n').get()
  await expect(drafts.previewChange({ draftId: saved.draftId, expectedEditSequence: saved.editSequence })).rejects.toThrow('NO_PAYLOAD')
  expect(connection.prepare('SELECT total_changes() n').get()).toEqual(writes)
  expect(connection.prepare('SELECT count(*) n FROM change_previews').get()).toEqual({ n: 0 })
  expect(originals()).toEqual(before)
})

it('refuses a whole-draft preview when an unedited historical projection loses metadata instead of reporting no before projections', async () => {
  const projectionId = historicalProjection(),
    drafts = await api(),
    saved = drafts.save(request([correction()])),
    beforeRead = connection.transaction(() => drafts.readRebaseRevision(bundle.revision.id))().revision
  expect(beforeRead.projections.map((projection) => projection.projectionId)).toEqual([projectionId])
  connection
    .prepare('DELETE FROM derived_payloads WHERE id=(SELECT metadata_payload_id FROM retrieval_projections WHERE id=?)')
    .run(projectionId)
  expect(connection.transaction(() => drafts.readRebaseRevision(bundle.revision.id))().revision.projections).toEqual([])
  const before = originals(),
    writes = connection.prepare('SELECT total_changes() n').get()
  await expect(drafts.previewChange({ draftId: saved.draftId, expectedEditSequence: saved.editSequence })).rejects.toThrow('NO_PAYLOAD')
  expect(connection.prepare('SELECT total_changes() n').get()).toEqual(writes)
  expect(connection.prepare('SELECT count(*) n FROM change_previews').get()).toEqual({ n: 0 })
  expect(originals()).toEqual(before)
})

it('retains every logical unit and available historical projection in a whole-draft preview while token measurements remain unknown', async () => {
  const projectionId = historicalProjection(),
    drafts = await api(),
    saved = drafts.save(request([correction()])),
    before = originals(),
    preview = await drafts.previewChange({ draftId: saved.draftId, expectedEditSequence: saved.editSequence })
  expect(bundle.units.every((item) => !item.unit.auxiliary?.length)).toBe(true)
  expect(new Set(preview.logicalChanges.flatMap((change) => (change.before ? [change.before.unitId] : [])))).toEqual(
    new Set(bundle.units.map((item) => item.unit.unitId))
  )
  expect(preview.beforeProjections.map((projection) => projection.projectionId)).toEqual([projectionId])
  expect(preview.beforeProjections[0].tokenMeasurement).toEqual({ state: 'unknown', reasonCode: 'TOKENIZER_NOT_RUN' })
  expect(preview.encodingChanges.some((change) => change.text === paragraphs[2])).toBe(true)
  expect(preview.encodingChanges.some((change) => change.text === '人工修正')).toBe(true)
  expect(preview.projectionChanges.state).toBe('unavailable')
  expect(originals()).toEqual(before)
})

it('permits complete empty unit/projection collections for a genuinely empty original without inventing a correction preview', async () => {
  reparseNative(jsonToYState({ type: 'doc', content: [] }), (parsed) => {
    expect(parsed.sourceIR.nodes.every((node) => !node.text)).toBe(true)
    parsed.units = []
    parsed.projections = []
  })
  const drafts = await api(),
    saved = drafts.save(request([])),
    before = originals(),
    writes = connection.prepare('SELECT total_changes() n').get(),
    plan = await drafts.materialize({ draftId: saved.draftId, expectedEditSequence: saved.editSequence })
  expect(plan.units).toEqual([])
  expect(plan.unencodedSpans).toEqual([])
  await expect(drafts.previewChange({ draftId: saved.draftId, expectedEditSequence: saved.editSequence })).rejects.toThrow('INVALID_INPUT')
  expect(connection.prepare('SELECT total_changes() n').get()).toEqual(writes)
  expect(connection.prepare('SELECT count(*) n FROM change_previews').get()).toEqual({ n: 0 })
  expect(originals()).toEqual(before)
})

it('does not create a human correction preview when the saved draft has no manual actions', async () => {
  const drafts = await api(),
    saved = drafts.save(request([])),
    writes = connection.prepare('SELECT total_changes() n').get()
  await expect(drafts.previewChange({ draftId: saved.draftId, expectedEditSequence: 1 })).rejects.toThrow('INVALID_INPUT')
  expect(connection.prepare('SELECT total_changes() n').get()).toEqual(writes)
  expect(connection.prepare('SELECT count(*) n FROM change_previews').get()).toEqual({ n: 0 })
})

it('reports a revoked embedding capability as unavailable without turning an absent engine into zero projections', async () => {
  // Configuration/epoch metadata only. No engineering attestation is used to
  // call a model; the revoked space must stop before any installed session.
  const profile = localEmbeddingProfile({
      artifactHash: 'a'.repeat(64),
      runtimeHash: 'b'.repeat(64),
      configurationIdentity: 'engineering-no-inference',
      maxInputTokens: { state: 'known', value: 8192 }
    } as LocalEmbeddingSession),
    space = freezeEmbeddingSpace(connection, profile),
    recipe = registerRecipe(connection, {
      algorithm: 'native-structure',
      version: 1,
      parserProfileId: bundle.sourceIR.parserProfileId,
      embeddingProfileId: space.profile.id
    })
  // A genuine immutable parsed revision names the selected recipe. Reparse the
  // actual same note after configuring metadata rather than rewriting a row.
  bundle = { ...bundle, recipeId: recipe.id }
  selectRecipe(connection, 'native-projection-v1', recipe.id)
  reparseNative((connection.prepare("SELECT state FROM note_docs WHERE note_id='note'").get() as { state: Uint8Array }).state)
  invalidateEmbeddingSpace(connection, space)
  const drafts = await api(),
    saved = drafts.save(request([correction()])),
    preview = await drafts.previewChange({ draftId: saved.draftId, expectedEditSequence: 1 })
  expect(preview.projectionChanges).toMatchObject({
    state: 'unavailable',
    count: { state: 'unknown' },
    reasonCode: 'EMBEDDING_SPACE_UNVERIFIED'
  })
})

it('plans a retained correction across embedding changes only when its structural recipe still matches', async () => {
  const profile = localEmbeddingProfile({
      artifactHash: 'a'.repeat(64),
      runtimeHash: 'b'.repeat(64),
      configurationIdentity: 'engineering-no-inference',
      maxInputTokens: { state: 'known', value: 8192 }
    } as LocalEmbeddingSession),
    { profile: embedding } = freezeEmbeddingSpace(connection, profile),
    structure = { algorithm: 'native-structure', version: 1, parserProfileId: bundle.sourceIR.parserProfileId },
    retained = registerRecipe(connection, { ...structure, embeddingProfileId: embedding.id })
  bundle = { ...bundle, recipeId: retained.id }
  reparseNative((connection.prepare("SELECT state FROM note_docs WHERE note_id='note'").get() as { state: Uint8Array }).state)
  const drafts = await api(),
    saved = drafts.save(request([correction()])),
    previewInput = { draftId: saved.draftId, expectedEditSequence: saved.editSequence },
    before = originals()
  selectRecipe(connection, 'native-projection-v1', registerRecipe(connection, { ...structure, version: 2, embeddingProfileId: null }).id)
  const incompatible = await drafts.previewChange(previewInput)
  expect(incompatible.projectionChanges).toMatchObject({ state: 'unavailable', reasonCode: 'RECIPE_UNCONFIGURED' })

  const keyword = registerRecipe(connection, { ...structure, embeddingProfileId: null })
  selectRecipe(connection, 'native-projection-v1', keyword.id)
  const compatible = await drafts.previewChange(previewInput)
  expect(compatible.baseRevisionId).toBe(bundle.revision.id)
  expect(compatible.projectionChanges).toMatchObject({ state: 'keyword_only', count: { state: 'known', value: 0 } })
  expect(originals()).toEqual(before)
})

it('keeps the retained media parser when the keyword recipe removes its historical worker identity', async () => {
  const { readDraftCorrectionRecipe } = await import('../draftChanges'),
    { nativeObservationBaseSelector } = await import('../nativeObservationInput'),
    speech = { hash: 'a'.repeat(64), runtimeHash: 'b'.repeat(64) },
    parser = (protectedSpeech: typeof speech, workerBuildHash?: string) => {
      const id = uuidv7(),
        capabilities = JSON.stringify({
          protocol: 'jiwei-native-pipeline-v1',
          family: 'media',
          ...(workerBuildHash ? { workerBuildHash } : {}),
          speech: protectedSpeech
        })
      connection
        .prepare(
          "INSERT INTO parser_profiles(id,engine,package_version,model_hash,runtime_capabilities,profile_hash,created_at) VALUES(?,'jiwei-native-pipeline','1',?,?,?,1)"
        )
        .run(id, protectedSpeech.hash, capabilities, payloadHash(capabilities))
      return id
    },
    oldParser = parser(speech, 'c'.repeat(64)),
    currentParser = parser(speech),
    { profile } = freezeEmbeddingSpace(
      connection,
      localEmbeddingProfile({
        artifactHash: 'd'.repeat(64),
        runtimeHash: 'e'.repeat(64),
        configurationIdentity: 'retained-media-recipe',
        maxInputTokens: { state: 'known', value: 8192 }
      } as LocalEmbeddingSession)
    ),
    structure = { algorithm: 'media-structure', version: 2 },
    retained = registerRecipe(connection, { ...structure, parserProfileId: oldParser, embeddingProfileId: profile.id }),
    keyword = registerRecipe(connection, { ...structure, parserProfileId: currentParser, embeddingProfileId: null })
  selectRecipe(connection, 'media-projection-v1', keyword.id)
  const selected = readRecipeSelection(connection, 'media-projection-v1'),
    prepared = readDraftCorrectionRecipe(connection, retained.id, oldParser, { prepare: true })
  expect(prepared.recipe.config).toEqual({ ...structure, parserProfileId: oldParser, embeddingProfileId: null })
  expect(nativeObservationBaseSelector(prepared.selector)).toBe('media-v1')
  expect(readDraftCorrectionRecipe(connection, retained.id, oldParser)).toEqual(prepared)
  expect(readRecipeSelection(connection, 'media-projection-v1')).toEqual(selected)

  const changedParser = parser({ ...speech, runtimeHash: 'f'.repeat(64) }),
    changed = registerRecipe(connection, { ...structure, parserProfileId: changedParser, embeddingProfileId: null })
  selectRecipe(connection, 'media-projection-v1', changed.id)
  expect(() => readDraftCorrectionRecipe(connection, retained.id, oldParser, { prepare: true })).toThrow('RECIPE_UNCONFIGURED')
})

it('keeps observed citation registrations separate from an unknown historical total and re-previews new registrations', async () => {
  // Historical metadata only. Missing bodies and send/answer receipts are not
  // fabricated to make a registered or retired number look like a final citation.
  const evidence = [0, 1].map((index) => {
      const id = uuidv7(),
        contentHash = payloadHash(paragraphs[index])
      connection
        .prepare(
          `INSERT INTO evidence_snapshots(id,vault_id,root_type,root_id,revision_id,view,spans,content_hash,trust,provenance,navigation_target,availability,created_at)
        VALUES(?,?,'note','note',?,'plain_text',?,?,'data','{}','{}','unavailable',1)`
        )
        .run(id, vaultId, bundle.revision.id, JSON.stringify([span(index)]), contentHash)
      return { id, contentHash }
    }),
    bundleId = uuidv7(),
    bundleHash = payloadHash(JSON.stringify({ relations: [], members: evidence.map((item) => item.id) })),
    citationScope = uuidv7()
  connection.prepare("INSERT INTO evidence_bundles(id,content_hash,relations,created_at) VALUES(?,?,'[]',1)").run(bundleId, bundleHash)
  evidence.forEach((item, ordinal) =>
    connection
      .prepare('INSERT INTO evidence_bundle_members(id,bundle_id,evidence_id,ordinal,created_at) VALUES(?,?,?,?,1)')
      .run(uuidv7(), bundleId, item.id, ordinal)
  )
  const register = (number: number, target: { evidenceId?: string; bundleId?: string; contentHash: string }) =>
    connection
      .prepare(
        `INSERT INTO citation_entries(id,scope_type,scope_id,citation_no,evidence_id,bundle_id,content_hash,retired,created_at)
      VALUES(?,'message',?,?,?,?,?,0,1)`
      )
      .run(uuidv7(), citationScope, number, target.evidenceId ?? null, target.bundleId ?? null, target.contentHash)
  evidence.forEach((item, index) => register(index + 1, { evidenceId: item.id, contentHash: item.contentHash }))
  register(3, { bundleId, contentHash: bundleHash })
  connection.prepare('UPDATE citation_entries SET retired=1 WHERE scope_id=? AND citation_no=1').run(citationScope)
  const drafts = await api(),
    saved = drafts.save(request([correction()])),
    before = originals(),
    preview = await drafts.previewChange({ draftId: saved.draftId, expectedEditSequence: saved.editSequence })
  expect(preview.impact.observedCitationCount).toBe(3)
  expect(preview.impact.evidenceBundleIds).toEqual([bundleId])
  expect(preview.impact.citationCount).toEqual({ state: 'unknown', value: null, reasonCode: 'CITATION_CAPTURE_INCOMPLETE' })
  expect(connection.prepare('SELECT count(*) n FROM citation_send_members').get()).toEqual({ n: 0 })
  expect(connection.prepare('SELECT count(*) n FROM answer_evidence_links').get()).toEqual({ n: 0 })
  register(4, { evidenceId: evidence[0].id, contentHash: evidence[0].contentHash })
  const writes = connection.prepare('SELECT total_changes() n').get()
  await expect(drafts.confirmChange({ previewToken: preview.previewToken, idempotencyKey: 'registered-citation-change' })).rejects.toThrow(
    'STALE_PREVIEW'
  )
  expect(connection.prepare('SELECT total_changes() n').get()).toEqual(writes)
  expect(connection.prepare('SELECT consumed_at FROM change_previews WHERE id=?').get(preview.previewToken)).toEqual({ consumed_at: null })
  const fresh = await drafts.previewChange({ draftId: saved.draftId, expectedEditSequence: saved.editSequence })
  expect(fresh.impact.observedCitationCount).toBe(4)
  expect(fresh.impact.citationCount.state).toBe('unknown')
  expect(originals()).toEqual(before)
})

it('requires a new preview when an associated evaluation case changes after the impact snapshot', async () => {
  const drafts = await api(),
    saved = drafts.save(request([correction()])),
    preview = await drafts.previewChange({ draftId: saved.draftId, expectedEditSequence: 1 }),
    dataset = uuidv7(),
    version = uuidv7(),
    caseId = uuidv7()
  connection.prepare("INSERT INTO eval_datasets(id,name,created_at,updated_at) VALUES(?,'关联用例',1,1)").run(dataset)
  connection
    .prepare(
      "INSERT INTO eval_dataset_versions(id,dataset_id,version,collection_hash,state,annotation_provenance,created_at) VALUES(?,?,1,?,'draft','{}',1)"
    )
    .run(version, dataset, payloadHash('[]'))
  connection
    .prepare(
      "INSERT INTO eval_cases(id,version_id,scenario,format,scope,expected_atom_refs,must_pass,author,status,availability,created_at) VALUES(?,?,'lookup','native',?,'[]',0,'engineering-user','user_draft','available',1)"
    )
    .run(caseId, version, JSON.stringify([bundle.sourceIR.rootRef]))
  const writes = connection.prepare('SELECT total_changes() n').get()
  await expect(drafts.confirmChange({ previewToken: preview.previewToken, idempotencyKey: 'engineering-case-change' })).rejects.toThrow(
    'STALE_PREVIEW'
  )
  expect(connection.prepare('SELECT total_changes() n').get()).toEqual(writes)
  const fresh = await drafts.previewChange({ draftId: saved.draftId, expectedEditSequence: 1 })
  expect(fresh.impact.caseIds).toContain(caseId)
  expect(fresh.impact.caseCount).toEqual({ state: 'known', value: 1 })
})

it('reports known zero associated cases only after an available case collection exists and invalidates the absent-collection preview', async () => {
  const drafts = await api(),
    saved = drafts.save(request([correction()])),
    preview = await drafts.previewChange({ draftId: saved.draftId, expectedEditSequence: saved.editSequence }),
    dataset = uuidv7(),
    version = uuidv7(),
    caseId = uuidv7(),
    otherRoot = { ...bundle.sourceIR.rootRef, entityId: 'unrelated-note' }
  expect(preview.impact.caseIds).toEqual([])
  expect(preview.impact.caseCount).toEqual({ state: 'unavailable', value: null, reasonCode: 'EVALUATION_CASES_UNAVAILABLE' })
  connection
    .prepare("INSERT INTO notes(id,title,learned_at,edited_at,created_at,updated_at) VALUES(?,'其他来源',1,1,1,1)")
    .run(otherRoot.entityId)
  connection.prepare("INSERT INTO eval_datasets(id,name,created_at,updated_at) VALUES(?,'已登记题集',1,1)").run(dataset)
  connection
    .prepare(
      "INSERT INTO eval_dataset_versions(id,dataset_id,version,collection_hash,state,annotation_provenance,created_at) VALUES(?,?,1,?,'draft','{}',1)"
    )
    .run(version, dataset, payloadHash('[]'))
  connection
    .prepare(
      "INSERT INTO eval_cases(id,version_id,scenario,format,scope,expected_atom_refs,must_pass,author,status,availability,created_at) VALUES(?,?,'lookup','native',?,'[]',0,'engineering-user','user_draft','available',1)"
    )
    .run(caseId, version, JSON.stringify([otherRoot]))
  const writes = connection.prepare('SELECT total_changes() n').get()
  await expect(drafts.confirmChange({ previewToken: preview.previewToken, idempotencyKey: 'available-case-collection' })).rejects.toThrow(
    'STALE_PREVIEW'
  )
  expect(connection.prepare('SELECT total_changes() n').get()).toEqual(writes)
  const fresh = await drafts.previewChange({ draftId: saved.draftId, expectedEditSequence: saved.editSequence })
  expect(fresh.impact.caseIds).toEqual([])
  expect(fresh.impact.caseCount).toEqual({ state: 'known', value: 0 })
})

/** Raw machine-index fixture with real source-owned lexical rows. It does not
 * attest an embedding model, approve a human candidate or change a draft. */
function lexicalManifest(version: RevisionBundle, generation: number) {
  const store = new RepresentationStore({ connection, vaultId }),
    lexical = { vaultId, id: uuidv7() },
    schemaHash = payloadHash(`rag_lexical_fts(text,identifiers,fields)/${LEXICAL_SERIALIZATION}/${LEXICAL_NORMALIZATION}`)
  connection
    .prepare(
      "INSERT INTO lexical_index_catalog(id,generation,schema_hash,serialization_version,state,created_at) VALUES(?,?,?,?,'building',1)"
    )
    .run(lexical.id, generation, schemaHash, LEXICAL_SERIALIZATION)
  const entries = version.units
      .filter((item) => item.unit.enabled)
      .map((item) =>
        store.writeLexicalEntry({
          id: { vaultId, id: uuidv7() },
          lexicalIndex: lexical,
          chunkRevision: { vaultId, id: item.chunkId },
          scope: version.scope
        })
      ),
    serving = store.createManifest({
      id: { vaultId, id: uuidv7() },
      baseManifest: null,
      roots: [{ root: version.sourceIR.rootRef, revision: version.revision }],
      projectionEntries: [],
      lexicalEntries: entries,
      lexicalBinding: {
        lexicalIndexId: lexical.id,
        generation,
        schemaHash,
        serializationVersion: LEXICAL_SERIALIZATION,
        memberHash: payloadHash(JSON.stringify(entries.map((entry) => entry.id).sort()))
      },
      vectorBinding: { state: 'vector_unavailable', reasonCode: 'ENGINEERING_LEXICAL_BASELINE' },
      embeddingProfileId: null,
      compatibilityEpoch: null,
      strategyHash: payloadHash('engineering serving index'),
      purpose: 'ingest'
    })
  connection.prepare("UPDATE lexical_index_catalog SET state='ready' WHERE id=?").run(lexical.id)
  return serving
}

it('includes the actual serving index when an unchanged source is served by a newer revision than the edited draft base', async () => {
  const drafts = await api(),
    base = bundle,
    saved = drafts.save(request([correction()])),
    bytes = (connection.prepare("SELECT state FROM note_docs WHERE note_id='note'").get() as { state: Buffer }).state
  reparseNative(bytes)
  expect(bundle.revision.id).not.toBe(base.revision.id)
  expect(bundle.sourceEpoch).toBe(base.sourceEpoch)
  expect(bundle.sourceIR.snapshotHash).toBe(base.sourceIR.snapshotHash)
  const history = lexicalManifest(base, 1),
    serving = lexicalManifest(bundle, 2),
    pending = lexicalManifest(bundle, 3)
  connection.prepare("UPDATE index_manifests SET state='active' WHERE id=?").run(serving.ref.id)
  connection.prepare("INSERT INTO active_index(key,manifest_id,sequence) VALUES('retrieval',?,1)").run(serving.ref.id)
  const before = originals(),
    preview = await drafts.previewChange({ draftId: saved.draftId, expectedEditSequence: saved.editSequence })
  expect(preview.baseRevisionId).toBe(base.revision.id)
  expect(preview.baseManifestId).toBe(serving.ref.id)
  expect(preview.impact.indexIds).toEqual([history.ref.id, serving.ref.id].sort())
  expect(preview.impact.indexIds).not.toContain(pending.ref.id)
  expect(originals()).toEqual(before)
})

it('includes an older same-root serving snapshot for a current draft while rejecting the source-updated old draft without writes', async () => {
  const drafts = await api(),
    old = bundle,
    oldDraft = drafts.save(request([correction()]))
  reparseNative(
    jsonToYState({
      type: 'doc',
      content: paragraphs.map((text, index) => ({
        type: 'paragraph',
        attrs: { id: 'block-' + index },
        content: [{ type: 'text', text: index === 1 ? text + '（原件已更新）' : text }]
      }))
    })
  )
  expect(bundle.sourceEpoch).toBeGreaterThan(old.sourceEpoch)
  expect(bundle.sourceIR.snapshotHash).not.toBe(old.sourceIR.snapshotHash)
  const saved = drafts.save(request([correction()])),
    serving = lexicalManifest(old, 1)
  connection.prepare("UPDATE index_manifests SET state='active' WHERE id=?").run(serving.ref.id)
  connection.prepare("INSERT INTO active_index(key,manifest_id,sequence) VALUES('retrieval',?,1)").run(serving.ref.id)
  const before = originals(),
    writes = connection.prepare('SELECT total_changes() n').get()
  await expect(drafts.previewChange({ draftId: oldDraft.draftId, expectedEditSequence: oldDraft.editSequence })).rejects.toThrow(
    'STALE_INPUT'
  )
  expect(connection.prepare('SELECT total_changes() n').get()).toEqual(writes)
  const preview = await drafts.previewChange({ draftId: saved.draftId, expectedEditSequence: saved.editSequence })
  expect(preview.baseRevisionId).toBe(bundle.revision.id)
  expect(preview.impact.indexIds).toEqual([serving.ref.id])
  expect(originals()).toEqual(before)
})

it('does not add an unrelated serving root to the draft impact or discard its exact-base index dependency', async () => {
  const drafts = await api(),
    saved = drafts.save(request([correction()])),
    rootRef = { ...bundle.sourceIR.rootRef, entityId: 'unrelated-note' },
    state = jsonToYState({
      type: 'doc',
      content: [{ type: 'paragraph', attrs: { id: 'other-block' }, content: [{ type: 'text', text: '无关来源事实' }] }]
    })
  connection
    .prepare("INSERT INTO notes(id,title,learned_at,edited_at,created_at,updated_at) VALUES(?,'无关来源',1,1,1,1)")
    .run(rootRef.entityId)
  connection.prepare('INSERT INTO note_docs(note_id,state,updated_at) VALUES(?,?,1)').run(rootRef.entityId, Buffer.from(state))
  const revisionId = uuidv7(),
    artifact = createNativeNoteArtifact(rootRef.entityId, state),
    parsed = buildNativeUnits(artifact, {
      rootRef,
      snapshotHash: payloadHash(state),
      parserProfileId: bundle.sourceIR.parserProfileId,
      revisionId
    }),
    layout = createLogicalContentLayout(parsed.sourceIR, parsed.semanticUnits, revisionId),
    other: RevisionBundle = {
      ...bundle,
      revision: { vaultId, id: revisionId },
      parentRevision: null,
      sourceIR: parsed.sourceIR,
      artifactBytes: artifact.bytes,
      scope: { rootType: 'note', rootId: rootRef.entityId, lifecycle: JSON.stringify(['source', rootRef.entityId, null]) },
      sourceEpoch: (
        connection.prepare("SELECT epoch FROM source_input_epochs WHERE root_type='note' AND root_id=?").get(rootRef.entityId) as {
          epoch: number
        }
      ).epoch,
      units: parsed.semanticUnits.map((unit) => {
        const text = layout.content(layout.bodies.get(unit.unitId)!)
        return { unit, chunkId: uuidv7(), text, contentHash: payloadHash(text), stableOwner: { type: 'semantic_unit', id: unit.unitId } }
      })
    },
    store = new RepresentationStore({ connection, vaultId })
  store.writeRevision(other)
  const history = lexicalManifest(bundle, 1),
    serving = lexicalManifest(other, 2)
  connection.prepare("UPDATE index_manifests SET state='active' WHERE id=?").run(serving.ref.id)
  connection.prepare("INSERT INTO active_index(key,manifest_id,sequence) VALUES('retrieval',?,1)").run(serving.ref.id)
  const before = originals(),
    preview = await drafts.previewChange({ draftId: saved.draftId, expectedEditSequence: saved.editSequence })
  expect(preview.baseManifestId).toBe(serving.ref.id)
  expect(preview.impact.indexIds).toEqual([history.ref.id])
  expect(preview.impact.indexIds).not.toContain(serving.ref.id)
  expect(originals()).toEqual(before)
})

it.each(['expired', 'draft', 'source', 'active', 'permission', 'configuration', 'actor', 'restart'] as const)(
  'refuses a %s preview without enqueuing or changing source/index state',
  async (change) => {
    const drafts = await api(),
      saved = drafts.save(request([correction()])),
      preview = await drafts.previewChange({ draftId: saved.draftId, expectedEditSequence: 1 })
    if (change === 'draft') drafts.save(request([correction('下一轮')], { draftId: saved.draftId, expectedEditSequence: 1 }))
    if (change === 'source')
      connection
        .prepare("UPDATE note_docs SET state=?,updated_at=2 WHERE note_id='note'")
        .run(Buffer.from(jsonToYState({ type: 'doc', content: [] })))
    if (change === 'active') {
      const serving = lexicalManifest(bundle, 1)
      connection.prepare("UPDATE index_manifests SET state='active' WHERE id=?").run(serving.ref.id)
      connection.prepare("INSERT INTO active_index(key,manifest_id,sequence) VALUES('retrieval',?,1)").run(serving.ref.id)
    }
    if (change === 'permission') connection.prepare("UPDATE notes SET ai_excluded=1 WHERE id='note'").run()
    if (change === 'configuration')
      connection.prepare("INSERT INTO settings(key,value) VALUES('retrieval','{}') ON CONFLICT(key) DO UPDATE SET value='{}'").run()
    let confirming = drafts
    if (change === 'actor')
      confirming = new (await vi.importActual<typeof import('../drafts')>('../drafts')).RepresentationDrafts(
        connection,
        vaultId,
        'another-user'
      )
    if (change === 'restart') {
      const path = connection.name
      connection.close()
      connection = openKnowledgeConnection(path)
      connection.loadExtension(getLoadablePath())
      registerPayloadFunctions(connection)
      confirming = await api()
    }
    const before = originals(),
      writes = connection.prepare('SELECT total_changes() n').get(),
      time = change === 'expired' ? vi.spyOn(Date, 'now').mockReturnValue(preview.expiresAt + 1) : null,
      reason = {
        expired: 'STALE_PREVIEW',
        draft: 'DRAFT_CONFLICT',
        source: 'STALE_INPUT',
        active: 'STALE_PREVIEW',
        permission: 'RESTRICTED',
        configuration: 'STALE_PREVIEW',
        actor: 'RESTRICTED',
        restart: 'STALE_PREVIEW'
      }[change]
    try {
      await expect(
        confirming.confirmChange({ previewToken: preview.previewToken, idempotencyKey: 'engineering-confirm-key' })
      ).rejects.toThrow(reason)
      expect(connection.prepare('SELECT total_changes() n').get()).toEqual(writes)
      expect(connection.prepare("SELECT count(*) n FROM jobs WHERE kind='health.correction'").get()).toEqual({ n: 0 })
      expect(connection.prepare('SELECT count(*) n FROM draft_change_confirmations').get()).toEqual({ n: 0 })
      expect(connection.prepare('SELECT consumed_at FROM change_previews WHERE id=?').get(preview.previewToken)).toEqual({
        consumed_at: null
      })
      expect(originals()).toEqual(before)
    } finally {
      time?.mockRestore()
    }
  }
)
it.runIf(process.env.JIWEI_SYNTAX_INTEGRATION === '1')(
  'materializes a real CST correction through enclosing aliases without duplicating embeddings or changing original code bytes',
  async () => {
    const text = '# Original 😀\r\ndef rule(value):\r\n    marker = "😀中"\r\n    value += 1\r\n    return value\r\n',
      bytes = Buffer.from(text),
      path = join(environment.directory, 'source.py'),
      revisionId = uuidv7(),
      parserProfileId = uuidv7(),
      rootRef = { vaultId, entityType: 'source' as const, entityId: 'code-source' }
    writeFileSync(path, bytes)
    const native = await parseCode(path, 'py', { nativeArtifact: true }),
      payload = readNativeArtifact(native.nativeArtifact),
      artifact = createNativeArtifact('code', bytes, payload.engine, payload.nodes, {
        ...(payload.raw as Record<string, unknown>),
        syntax: actualCst(bytes, 'python', path)
      }),
      parsed = buildCodeUnits(artifact, { rootRef, snapshotHash: payloadHash(bytes), parserProfileId, revisionId }),
      map = createSourceTextMap(parsed.sourceIR)
    connection
      .prepare(
        "INSERT INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES('code-source','Code','document','library',1,1,1)"
      )
      .run()
    connection
      .prepare(
        "INSERT INTO parser_profiles(id,engine,package_version,runtime_capabilities,profile_hash,created_at) VALUES(?,'jiwei-code','native-v2','{}',?,1)"
      )
      .run(parserProfileId, payloadHash('native-v2'))
    bundle = {
      ...bundle,
      revision: { vaultId, id: revisionId },
      parentRevision: null,
      sourceIR: parsed.sourceIR,
      artifactBytes: artifact.bytes,
      scope: { rootType: 'source', rootId: rootRef.entityId, lifecycle: JSON.stringify(['source', rootRef.entityId, null]) },
      sourceEpoch: (
        connection.prepare("SELECT epoch FROM source_input_epochs WHERE root_type='source' AND root_id='code-source'").get() as {
          epoch: number
        }
      ).epoch,
      units: parsed.semanticUnits.map((unit) => {
        const body = unit.orderedSpans
          .map((span) => (parsed.sourceIR.nodes.find((node) => node.id === span.unitId)?.text ? map.resolve(span).text : ''))
          .join('')
        return {
          unit,
          chunkId: uuidv7(),
          text: body,
          contentHash: payloadHash(body),
          stableOwner: { type: 'semantic_unit', id: unit.unitId }
        }
      })
    }
    new RepresentationStore({ connection, vaultId }).writeRevision(bundle)
    const node = parsed.sourceIR.nodes.find((node) => node.text?.trim() === 'marker = "😀中"')!,
      at = [...node.text!.slice(0, node.text!.indexOf('😀中'))].length,
      anchor = map.slice(node.id, at, at + 2).span,
      drafts = await api(),
      saved = drafts.save(
        request([
          {
            type: 'text_correct',
            operationId: uuidv7(),
            baseRevisionId: revisionId,
            anchor,
            targetSpan: anchor,
            beforeHash: payloadHash('😀中'),
            replacementText: '人类😀条件',
            reason: 'HUMAN_CORRECTION'
          }
        ])
      ),
      plan = await drafts.materialize({ draftId: saved.draftId, expectedEditSequence: 1 }),
      layout = createLogicalContentLayout(plan.sourceIR, plan.units, plan.revisionId),
      bodies = plan.units
        .filter((unit) => unit.enabled && unit.projectionRole !== 'navigation' && layout.owners.get(unit.unitId) === unit.unitId)
        .map((unit) => layout.content(layout.bodies.get(unit.unitId)!))
        .join('\n')
    expect(bodies.split('人类😀条件')).toHaveLength(2)
    expect(bodies).toContain('return value')
    expect(bodies).not.toContain('😀中')
    expect(payloadHash(readFileSync(path))).toBe(payloadHash(bytes))
    expect(plan.sourceIR.artifactHash).toBe(parsed.sourceIR.artifactHash)
  }
)
it('materializes final reading order and keeps enabled content in that order', async () => {
  const drafts = await api(),
    third = bundle.sourceIR.nodes.find((node) => node.id === bundle.sourceIR.nodes.find((node) => node.text === paragraphs[2])!.parentId)!,
    root = bundle.sourceIR.nodes.find((node) => node.id === third.parentId)!,
    patch: HealthPatch = {
      type: 'layout_order',
      operationId: uuidv7(),
      baseRevisionId: bundle.revision.id,
      anchor: span(2),
      beforeHash: payloadHash(paragraphs[2]),
      unitRef: third.nativeRefs[0],
      targetParentRef: root.nativeRefs[0],
      position: { type: 'first' }
    },
    saved = drafts.save(request([patch])),
    plan = await drafts.materialize({ draftId: saved.draftId, expectedEditSequence: 1 }),
    layout = createLogicalContentLayout(plan.sourceIR, plan.units, plan.revisionId)
  expect(plan.sourceIR.nodes.filter((node) => node.text !== null).map((node) => node.text)).toEqual([
    paragraphs[2],
    paragraphs[0],
    paragraphs[1]
  ])
  expect(
    plan.units
      .filter(
        (unit) =>
          unit.enabled &&
          unit.projectionRole !== 'navigation' &&
          layout.owners.get(unit.unitId) === unit.unitId &&
          layout.bodies.get(unit.unitId)!.length
      )
      .map((unit) => layout.canonicalContent(layout.bodies.get(unit.unitId)!))
  ).toEqual([paragraphs[2], paragraphs[0], paragraphs[1]])
})

it.each(['source', 'draft', 'permission', 'unit_metadata'] as const)(
  'rejects %s changes across asynchronous whole-draft planning without writes',
  async (change) => {
    const drafts = await api(),
      saved = drafts.save(request([split()])),
      pending =
        change === 'unit_metadata'
          ? drafts.previewChange({ draftId: saved.draftId, expectedEditSequence: 1 })
          : drafts.materialize({ draftId: saved.draftId, expectedEditSequence: 1 })
    if (change === 'source')
      connection.prepare("UPDATE note_docs SET state=?,updated_at=2 WHERE note_id='note'").run(
        Buffer.from(
          jsonToYState({
            type: 'doc',
            content: [{ type: 'paragraph', attrs: { id: 'block-0' }, content: [{ type: 'text', text: '已更新' }] }]
          })
        )
      )
    if (change === 'draft') drafts.save(request([correction()], { draftId: saved.draftId, expectedEditSequence: 1 }))
    if (change === 'permission') connection.prepare("UPDATE notes SET ai_excluded=1 WHERE id='note'").run()
    if (change === 'unit_metadata') {
      const layout = createLogicalContentLayout(
          bundle.sourceIR,
          bundle.units.map((item) => item.unit),
          bundle.revision.id
        ),
        unit = bundle.units.find(
          (item) =>
            item.unit.projectionRole !== 'navigation' &&
            layout.owners.get(item.unit.unitId) === item.unit.unitId &&
            item.text === paragraphs[2]
        )!
      connection
        .prepare('DELETE FROM derived_payloads WHERE id=(SELECT aux_payload_id FROM retrieval_chunk_revisions WHERE id=?)')
        .run(unit.chunkId)
    }
    const changes = connection.prepare('SELECT total_changes() n').get()
    await expect(pending).rejects.toThrow(change === 'unit_metadata' ? 'NO_PAYLOAD' : 'STALE_INPUT')
    expect(connection.prepare('SELECT total_changes() n').get()).toEqual(changes)
    expect(connection.prepare('SELECT count(*) n FROM representation_revisions').get()).toEqual({ n: 1 })
    expect(connection.prepare('SELECT count(*) n FROM change_previews').get()).toEqual({ n: 0 })
  }
)
it('materializes only the final relation graph and permits a removed relation target to be explicitly cleared', async () => {
  const drafts = await api(),
    add = relation(0, 1)
  if (add.type !== 'relation_edit') throw new Error('test setup')
  const saved = drafts.save(request([add])),
    linked = await drafts.materialize({ draftId: saved.draftId, expectedEditSequence: 1 }),
    sourceUnits = linked.units.filter((unit) => unit.orderedSpans.some((span) => span.unitId === add.edit.from.unitId)),
    targetUnits = linked.units.filter((unit) => unit.orderedSpans.some((span) => span.unitId === add.edit.to.unitId))
  expect(
    sourceUnits.some((unit) =>
      unit.relations.some((edge) => edge.id === add.operationId && edge.basis === 'human' && edge.validationState === 'confirmed')
    )
  ).toBe(true)
  expect(targetUnits.every((unit) => unit.relations.every((edge) => edge.from.unitId !== add.edit.from.unitId))).toBe(true)
  const clear: HealthPatch = {
    ...correction(''),
    anchor: span(1),
    targetSpan: span(1),
    beforeHash: payloadHash(paragraphs[1])
  } as HealthPatch
  drafts.save(
    request(
      [add, { ...add, operationId: uuidv7(), edit: { ...add.edit, action: 'remove', edgeId: add.operationId, expectedVersion: 1 } }, clear],
      { draftId: saved.draftId, expectedEditSequence: 1 }
    )
  )
  const cleared = await drafts.materialize({ draftId: saved.draftId, expectedEditSequence: 2 })
  expect(cleared.units.flatMap((unit) => unit.relations)).toEqual([])
  expect(cleared.sourceIR.nodes.find((node) => node.id === span(1).unitId)?.text).toBe('')
  expect(
    cleared.units.filter((unit) => unit.orderedSpans.some((span) => span.unitId === add.edit.to.unitId)).every((unit) => !unit.enabled)
  ).toBe(true)
  expect(cleared.sourceIR.contentInventory.explicitlyExcluded.spans.some((span) => span.unitId === add.edit.to.unitId)).toBe(true)
})
function split(): HealthPatch {
  const anchor = span(),
    { textRange: _range, ...native } = anchor
  return {
    type: 'chunk_split',
    operationId: uuidv7(),
    baseRevisionId: bundle.revision.id,
    anchor,
    beforeHash: payloadHash(paragraphs[0]),
    semanticUnitRef: anchor,
    splitAnchor: {
      ...native,
      location: {
        kind: 'text',
        unitId: anchor.unitId,
        start: 2,
        end: 2,
        revisionId: bundle.revision.id,
        precision: 'exact',
        validationStatus: 'verified'
      }
    }
  }
}
function merge(first = 0, last = 1): HealthPatch {
  const anchor = span(first)
  return {
    type: 'chunk_merge',
    operationId: uuidv7(),
    baseRevisionId: bundle.revision.id,
    anchor,
    beforeHash: payloadHash(paragraphs[first]),
    semanticUnitRefs: [anchor, span(last)],
    structuralDisposition: 'same_structure'
  }
}
it('materializes an explicit merge parent across adjacent native containers', async () => {
  reparseNative(
    jsonToYState({
      type: 'doc',
      content: [
        ...paragraphs.slice(0, 2).map((text, i) => ({
          type: 'blockquote',
          content: [{ type: 'paragraph', attrs: { id: 'nested-' + i }, content: [{ type: 'text', text }] }]
        })),
        { type: 'paragraph', attrs: { id: 'tail' }, content: [{ type: 'text', text: paragraphs[2] }] }
      ]
    })
  )
  const drafts = await api(),
    root = bundle.sourceIR.nodes.find((node) => node.parentId === null)!,
    patch = { ...merge(), structuralDisposition: 'explicit_reparent', targetParentRef: root.nativeRefs[0] } as HealthPatch,
    saved = drafts.save(request([patch])),
    before = originals(),
    plan = await drafts.materialize({ draftId: saved.draftId, expectedEditSequence: 1 }),
    layout = createLogicalContentLayout(plan.sourceIR, plan.units, plan.revisionId),
    merged = plan.units.find((unit) => unit.projectionRole === 'content' && unit.manualConstraintRefs.includes(saved.constraintIds[0]))!
  expect(merged).toBeDefined()
  expect(merged.parent).toBe(root.id)
  expect(layout.canonicalContent(layout.bodies.get(merged.unitId)!)).toBe(paragraphs[0] + paragraphs[1])
  expect(plan.units.find((unit) => unit.unitId === root.id)?.children).toContain(merged.unitId)
  expect(originals()).toEqual(before)
})

it.each(['split', 'merge'] as const)('retains explicit disable intent after whole-draft %s planning', async (kind) => {
  const drafts = await api(),
    toggles = (kind === 'split' ? [span()] : [span(), span(1)]).map((anchor): HealthPatch => ({
      type: 'chunk_toggle',
      operationId: uuidv7(),
      baseRevisionId: bundle.revision.id,
      anchor,
      beforeHash: anchor.textRange!.rangeHash,
      semanticUnitRef: anchor,
      enabled: false,
      reason: 'HUMAN_EXCLUDED_CONTENT'
    })),
    saved = drafts.save(request([kind === 'split' ? split() : merge(), ...toggles])),
    plan = await drafts.materialize({ draftId: saved.draftId, expectedEditSequence: 1 }),
    layout = createLogicalContentLayout(plan.sourceIR, plan.units, plan.revisionId),
    changed = plan.units.filter((unit) => unit.projectionRole === 'content' && unit.manualConstraintRefs.includes(saved.constraintIds[0]))
  expect(changed).toHaveLength(kind === 'split' ? 2 : 1)
  expect(changed.every((unit) => !unit.enabled)).toBe(true)
  expect(changed.map((unit) => layout.canonicalContent(layout.bodies.get(unit.unitId)!)).join('')).toBe(
    kind === 'split' ? paragraphs[0] : paragraphs[0] + paragraphs[1]
  )
  expect(plan.unencodedSpans.some((anchor) => toggles.some((patch) => patch.anchor.unitId === anchor.unitId))).toBe(false)
})

it('requires an explicit common enabled state before merging enabled and disabled source content', async () => {
  const drafts = await api(),
    anchor = span(),
    toggle: HealthPatch = {
      type: 'chunk_toggle',
      operationId: uuidv7(),
      baseRevisionId: bundle.revision.id,
      anchor,
      beforeHash: anchor.textRange!.rangeHash,
      semanticUnitRef: anchor,
      enabled: false,
      reason: 'HUMAN_EXCLUDED_CONTENT'
    }
  expect(() => drafts.save(request([merge(), toggle]))).toThrow('DRAFT_CONFLICT')
  expect(connection.prepare('SELECT count(*) n FROM representation_drafts').get()).toEqual({ n: 0 })
})
function relation(from: number, to: number, relationType: 'requires_context' | 'refers_to' = 'requires_context'): HealthPatch {
  const anchor = span(from)
  return {
    type: 'relation_edit',
    operationId: uuidv7(),
    baseRevisionId: bundle.revision.id,
    anchor,
    beforeHash: payloadHash(paragraphs[from]),
    edit: { action: 'add', from: anchor, to: span(to), relationType, reason: 'HUMAN_REVIEW', basis: '原件相同概念的必要补充' }
  }
}
beforeEach(() => {
  environment.directory = mkdtempSync(join(tmpdir(), 'jiwei-draft-'))
  mkdirSync(join(environment.directory, 'vault'))
  connection = openKnowledgeConnection(join(environment.directory, 'vault', 'jiwei.db'))
  connection.loadExtension(getLoadablePath())
  connection.pragma('foreign_keys=ON')
  registerPayloadFunctions(connection)
  migrate(drizzle(connection), { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(environment.directory, 'jiwei-config.json'),
    JSON.stringify({
      dataDir: join(environment.directory, 'vault'),
      vaults: [{ id: vaultId, name: 'Engineering', path: join(environment.directory, 'vault') }]
    })
  )
  source()
})
afterEach(() => {
  if (connection?.open) connection.close()
  rmSync(environment.directory, { recursive: true, force: true })
})

it('saves a human draft without rewriting Yjs, stable blocks, machine revision or the active pointer', async () => {
  const drafts = await api(),
    before = originals(),
    patch = correction(),
    saved = drafts.save(request([patch]))
  expect(saved).toMatchObject({ editSequence: 1, baseRevisionId: bundle.revision.id, validity: 'valid' })
  expect(saved.constraintIds).toHaveLength(1)
  expect(drafts.load({ ref: bundle.sourceIR.rootRef, baseRevisionId: bundle.revision.id, draftId: saved.draftId })).toMatchObject({
    ...saved,
    patches: [patch],
    canUndo: true,
    canRedo: false
  })
  expect(originals()).toEqual(before)
})

it('uses durable compare-and-swap and restores undo/redo through new edit sequences after reopening SQLite', async () => {
  let drafts = await api()
  const first = drafts.save(request([correction('第一版')])),
    second = drafts.save(request([correction('第二版')], { draftId: first.draftId, expectedEditSequence: 1 }))
  expect(() => drafts.save(request([], { draftId: first.draftId, expectedEditSequence: 1 }))).toThrow('DRAFT_CONFLICT')
  connection.close()
  connection = openKnowledgeConnection(join(environment.directory, 'vault', 'jiwei.db'))
  connection.loadExtension(getLoadablePath())
  connection.pragma('foreign_keys=ON')
  registerPayloadFunctions(connection)
  drafts = await api()
  const undo = drafts.edit({ draftId: first.draftId, expectedEditSequence: second.editSequence, action: 'undo' })
  expect(undo.editSequence).toBe(3)
  expect(drafts.load({ ref: bundle.sourceIR.rootRef, baseRevisionId: bundle.revision.id, draftId: first.draftId })?.patches).toMatchObject([
    { replacementText: '第一版' }
  ])
  const empty = drafts.edit({ draftId: first.draftId, expectedEditSequence: 3, action: 'undo' })
  expect(empty).toMatchObject({ editSequence: 4, constraintIds: [] })
  expect(drafts.load({ ref: bundle.sourceIR.rootRef, baseRevisionId: bundle.revision.id })?.patches).toEqual([])
  drafts.edit({ draftId: first.draftId, expectedEditSequence: 4, action: 'redo' })
  expect(drafts.load({ ref: bundle.sourceIR.rootRef, baseRevisionId: bundle.revision.id })?.patches).toMatchObject([
    { replacementText: '第一版' }
  ])
  expect(connection.prepare('SELECT edit_sequence FROM representation_draft_edits ORDER BY edit_sequence').all()).toEqual(
    [0, 1, 2, 3, 4, 5].map((edit_sequence) => ({ edit_sequence }))
  )
})

it('rejects an invented location or stale beforeHash atomically', async () => {
  const drafts = await api(),
    before = originals(),
    patch = correction()
  expect(() => drafts.save(request([{ ...patch, beforeHash: '0'.repeat(64) }]))).toThrow('STALE_INPUT')
  const invented = structuredClone(patch)
  invented.anchor.unitId = uuidv7()
  expect(() => drafts.save(request([invented]))).toThrow('INVALID_INPUT')
  expect(connection.prepare('SELECT * FROM representation_drafts').all()).toEqual([])
  expect(originals()).toEqual(before)
})

it('retains a discarded audit state and forbids resurrecting it with save or redo', async () => {
  const drafts = await api(),
    saved = drafts.save(request([correction()])),
    before = originals()
  expect(drafts.discard({ draftId: saved.draftId, expectedEditSequence: 1 })).toEqual({
    draftId: saved.draftId,
    state: 'discarded',
    editSequence: 2
  })
  expect(drafts.load({ ref: bundle.sourceIR.rootRef, baseRevisionId: bundle.revision.id })).toBeNull()
  expect(() => drafts.save(request([], { draftId: saved.draftId, expectedEditSequence: 2 }))).toThrow('DRAFT_CONFLICT')
  expect(() => drafts.edit({ draftId: saved.draftId, expectedEditSequence: 2, action: 'redo' })).toThrow('DRAFT_CONFLICT')
  expect(originals()).toEqual(before)
})

it('normalizes a codepoint split after an emoji into exact native must-separate spans', async () => {
  const drafts = await api(),
    before = originals(),
    saved = drafts.save(request([split()]))
  expect(saved.constraintIds).toHaveLength(1)
  expect(constraints()[0].boundaries).toMatchObject([
    {
      intent: { type: 'must_separate', left: { textRange: { start: 0, end: 2 } }, right: { textRange: { start: 2, end: 4 } } },
      beforeHash: payloadHash('甲😀乙丙')
    }
  ])
  expect(originals()).toEqual(before)
})

it('stores adjacent must-link intent and rejects nonadjacent merges even with explicit reparenting', async () => {
  const drafts = await api()
  expect(() => drafts.save(request([merge(0, 2)]))).toThrow('INVALID_INPUT')
  const invalid = merge(0, 2)
  if (invalid.type === 'chunk_merge') {
    invalid.structuralDisposition = 'explicit_reparent'
    invalid.targetParentRef = bundle.sourceIR.nodes.find((node) => node.parentId === null)!.nativeRefs[0]
  }
  expect(() => drafts.save(request([invalid]))).toThrow('INVALID_INPUT')
  drafts.save(request([merge()]))
  expect(constraints()[0].boundaries).toMatchObject([
    {
      beforeHash: payloadHash(paragraphs[0] + paragraphs[1]),
      intent: { type: 'must_link', spans: [{ unitId: span(0).unitId }, { unitId: span(1).unitId }] }
    }
  ])
})

it('rejects contradictory must-link and must-separate intent instead of using patch order', async () => {
  const drafts = await api()
  expect(() => drafts.save(request([split(), merge()]))).toThrow('DRAFT_CONFLICT')
  expect(() => drafts.save(request([merge(), split()]))).toThrow('DRAFT_CONFLICT')
  expect(connection.prepare('SELECT * FROM representation_drafts').all()).toEqual([])
})

it('validates boundary changes as a lossless union of adjacent original codepoint spans', async () => {
  const drafts = await api(),
    anchor = span(),
    map = createSourceTextMap(bundle.sourceIR),
    patch: HealthPatch = {
      type: 'chunk_boundary',
      operationId: uuidv7(),
      baseRevisionId: bundle.revision.id,
      anchor,
      beforeHash: payloadHash(paragraphs[0]),
      unitRefs: [anchor, span(1)],
      newSpanSet: [map.slice(anchor.unitId, 0, 2).span, map.slice(anchor.unitId, 2, 4).span, span(1)],
      coverageExplanation: 'PRESERVE_ALL_ORIGINAL_CONTENT'
    }
  const gap = { ...patch, newSpanSet: [map.slice(anchor.unitId, 0, 1).span, map.slice(anchor.unitId, 2, 4).span, span(1)] }
  expect(() => drafts.save(request([gap]))).toThrow('INVALID_INPUT')
  const overlap = { ...patch, newSpanSet: [map.slice(anchor.unitId, 0, 3).span, map.slice(anchor.unitId, 2, 4).span, span(1)] }
  expect(() => drafts.save(request([overlap]))).toThrow('INVALID_INPUT')
  expect(drafts.save(request([patch])).validity).toBe('valid')
})

it('checks the final structure graph for cycles across multiple individually legal moves', async () => {
  const drafts = await api(),
    parents = paragraphs.map((text) =>
      bundle.sourceIR.nodes.find((node) => node.id === bundle.sourceIR.nodes.find((n) => n.text === text)!.parentId)!
    ),
    move = (from: number, to: number): HealthPatch => ({
      type: 'structure_move',
      operationId: uuidv7(),
      baseRevisionId: bundle.revision.id,
      anchor: span(from),
      beforeHash: payloadHash(paragraphs[from]),
      unitRef: parents[from].nativeRefs[0],
      targetParentRef: parents[to].nativeRefs[0],
      position: { type: 'last' }
    })
  expect(() => drafts.save(request([move(0, 1), move(1, 0)]))).toThrow('INVALID_INPUT')
  expect(drafts.save(request([move(0, 1)])).validity).toBe('valid')
})

it('saves relation add/update/remove/confirm intent separately and refuses required-read cycles', async () => {
  const drafts = await api(),
    first = relation(0, 1),
    opposite = relation(1, 0)
  expect(() => drafts.save(request([first, opposite]))).toThrow('INVALID_INPUT')
  const add = relation(0, 1, 'refers_to'),
    reverse = relation(1, 0, 'refers_to')
  expect(drafts.save(request([add, reverse])).validity).toBe('valid')
  const saved = drafts.load({ ref: bundle.sourceIR.rootRef, baseRevisionId: bundle.revision.id })!
  if (add.type !== 'relation_edit') throw new Error('test setup')
  const update: HealthPatch = {
    ...add,
    operationId: uuidv7(),
    edit: { ...add.edit, action: 'update', edgeId: add.operationId, expectedVersion: 1, to: span(2) }
  }
  const confirm: HealthPatch = {
    ...add,
    operationId: uuidv7(),
    edit: { ...add.edit, to: span(2), action: 'confirm', edgeId: add.operationId, expectedVersion: 2 }
  }
  const remove: HealthPatch = {
    ...add,
    operationId: uuidv7(),
    edit: { ...add.edit, to: span(2), action: 'remove', edgeId: add.operationId, expectedVersion: 3 }
  }
  expect(drafts.save(request([add, update, confirm, remove], { draftId: saved.draftId, expectedEditSequence: 1 })).editSequence).toBe(2)
  expect(bundle.units.every((item) => item.unit.relations.length === 0)).toBe(true)
  expect(constraints().at(-1)).toMatchObject({ patch: { edit: { action: 'remove' } } })
  expect(constraints().at(-1)).toMatchObject({
    relationEdit: { action: 'remove', relation: { id: add.operationId, version: 4, basis: 'human', validationState: 'confirmed' } }
  })
})

it('rejects stale relation versions, dangling/self/cross-root endpoints and never treats basis text as executable authority', async () => {
  const drafts = await api(),
    add = relation(0, 1)
  if (add.type !== 'relation_edit') throw new Error('test setup')
  for (const invalid of [
    { ...add, edit: { ...add.edit, to: span(0) } },
    { ...add, edit: { ...add.edit, to: { ...span(1), unitId: uuidv7() } } },
    { ...add, edit: { ...add.edit, to: { ...span(1), rootRef: { ...span(1).rootRef, entityId: 'other-source' } } } },
    { ...add, edit: { ...add.edit, action: 'confirm', edgeId: uuidv7(), expectedVersion: 0 } }
  ])
    expect(() => drafts.save(request([invalid as HealthPatch]))).toThrow('INVALID_INPUT')
  const stale: HealthPatch = {
    ...add,
    operationId: uuidv7(),
    edit: { ...add.edit, action: 'update', edgeId: add.operationId, expectedVersion: 0 }
  }
  expect(() => drafts.save(request([add, stale]))).toThrow('DRAFT_CONFLICT')
})

it('stores enable and human auxiliary corrections while keeping auxiliary text out of machine content', async () => {
  const drafts = await api(),
    anchor = span(),
    common = { baseRevisionId: bundle.revision.id, anchor, beforeHash: payloadHash(paragraphs[0]), reason: 'HUMAN_REVIEW' }
  drafts.save(
    request([
      { ...common, operationId: uuidv7(), type: 'chunk_toggle', semanticUnitRef: anchor, enabled: false },
      { ...common, operationId: uuidv7(), type: 'aux_edit', unitRef: anchor, field: 'summary', value: '人工摘要', origin: 'human' }
    ])
  )
  expect(constraints()).toMatchObject([
    { patch: { type: 'chunk_toggle', enabled: false } },
    { patch: { type: 'aux_edit', origin: 'human', value: '人工摘要' } }
  ])
  expect(connection.prepare('SELECT * FROM representation_revisions').all()).toHaveLength(1)
})

it('preserves stale drafts for rebase but rejects new edits after the original Yjs state changes', async () => {
  const drafts = await api(),
    saved = drafts.save(request([correction()]))
  connection.prepare('UPDATE note_docs SET state=?,updated_at=2 WHERE note_id=?').run(
    Buffer.from(
      jsonToYState({
        type: 'doc',
        content: [{ type: 'paragraph', attrs: { id: 'block-0' }, content: [{ type: 'text', text: '源已修改' }] }]
      })
    ),
    'note'
  )
  expect(drafts.load({ ref: bundle.sourceIR.rootRef, baseRevisionId: bundle.revision.id })).toMatchObject({
    validity: 'conflicted',
    canUndo: false,
    canRedo: false,
    patches: [{ replacementText: '人工修正' }]
  })
  expect(() => drafts.save(request([], { draftId: saved.draftId, expectedEditSequence: 1 }))).toThrow('STALE_INPUT')
})

it('rechecks persistence grants and erases history payloads through the same scoped lifecycle', async () => {
  const drafts = await api(),
    saved = drafts.save(request([correction()]))
  connection.prepare("UPDATE notes SET ai_excluded=1 WHERE id='note'").run()
  expect(() => drafts.load({ ref: bundle.sourceIR.rootRef, baseRevisionId: bundle.revision.id })).toThrow('RESTRICTED')
  expect(() => drafts.discard({ draftId: saved.draftId, expectedEditSequence: 1 })).toThrow('RESTRICTED')
  purgeDerivedScope(connection, bundle.scope)
  expect(connection.prepare('SELECT patches_payload_id,availability FROM representation_draft_edits').all()).toEqual([
    { patches_payload_id: null, availability: 'unavailable' },
    { patches_payload_id: null, availability: 'unavailable' }
  ])
  connection.prepare("UPDATE notes SET ai_excluded=0 WHERE id='note'").run()
  expect(() => drafts.edit({ draftId: saved.draftId, expectedEditSequence: 1, action: 'undo' })).toThrow('NO_PAYLOAD')
  expect(() => validateRagStorageUpgrade(connection)).not.toThrow()
})

it('makes history immutable and clearing a draft creates a new empty state with no resurrected constraints', async () => {
  const drafts = await api(),
    saved = drafts.save(request([correction()]))
  expect(() =>
    connection.prepare('UPDATE representation_draft_edits SET content_hash=? WHERE draft_id=?').run('0'.repeat(64), saved.draftId)
  ).toThrow('DRAFT_EDIT_IMMUTABLE')
  expect(() => connection.prepare('DELETE FROM representation_draft_edits WHERE draft_id=?').run(saved.draftId)).toThrow(
    'DRAFT_EDIT_IMMUTABLE'
  )
  expect(drafts.save(request([], { draftId: saved.draftId, expectedEditSequence: 1 }))).toMatchObject({
    editSequence: 2,
    constraintIds: []
  })
  expect(drafts.load({ ref: bundle.sourceIR.rootRef, baseRevisionId: bundle.revision.id })).toMatchObject({
    constraintIds: [],
    patches: []
  })
  expect(() => validateRagStorageUpgrade(connection)).not.toThrow()
})

it('does not report a valid draft after a current constraint payload is lost', async () => {
  const drafts = await api(),
    saved = drafts.save(request([correction()])),
    row = connection.prepare('SELECT patch_payload_id FROM manual_unit_constraints WHERE id=?').get(saved.constraintIds[0]) as {
      patch_payload_id: string
    }
  connection.prepare('DELETE FROM derived_payloads WHERE id=?').run(row.patch_payload_id)
  expect(() => drafts.load({ ref: bundle.sourceIR.rootRef, baseRevisionId: bundle.revision.id })).toThrow('NO_PAYLOAD')
})

it('clears the redo branch when a new edit follows undo and preserves the old immutable history', async () => {
  const drafts = await api(),
    saved = drafts.save(request([correction('first')]))
  drafts.edit({ draftId: saved.draftId, expectedEditSequence: 1, action: 'undo' })
  drafts.save(request([correction('new branch')], { draftId: saved.draftId, expectedEditSequence: 2 }))
  expect(drafts.load({ ref: bundle.sourceIR.rootRef, baseRevisionId: bundle.revision.id })).toMatchObject({
    canRedo: false,
    patches: [{ replacementText: 'new branch' }]
  })
  expect(() => drafts.edit({ draftId: saved.draftId, expectedEditSequence: 3, action: 'redo' })).toThrow('DRAFT_CONFLICT')
  expect(connection.prepare('SELECT count(*) AS count FROM representation_draft_edits').get()).toEqual({ count: 4 })
})

it('feeds saved split, merge and multi-boundary constraints into the actual logical-unit consumer', async () => {
  const drafts = await api(),
    anchor = span(),
    map = createSourceTextMap(bundle.sourceIR),
    boundary: HealthPatch = {
      type: 'chunk_boundary',
      operationId: uuidv7(),
      baseRevisionId: bundle.revision.id,
      anchor,
      beforeHash: payloadHash(paragraphs[0]),
      unitRefs: [anchor, span(1)],
      newSpanSet: [map.slice(anchor.unitId, 0, 2).span, map.slice(anchor.unitId, 2, 4).span, span(1)],
      coverageExplanation: 'PRESERVE_ALL_ORIGINAL_CONTENT'
    }
  for (const patch of [split(), merge(), boundary]) {
    const saved = drafts.save(request([patch])),
      rows = connection
        .prepare('SELECT patch_payload_id FROM manual_unit_constraints WHERE draft_id=? AND edit_sequence=? ORDER BY id')
        .all(saved.draftId, saved.editSequence) as { patch_payload_id: string }[],
      constraints: ManualBoundaryConstraint[] = rows
        .flatMap((row) => JSON.parse(readDerivedPayload(connection, row.patch_payload_id, bundle.scope)!.toString()).boundaries)
        .map((constraint: ManualBoundaryConstraint) => ({
          ...constraint,
          anchors: constraint.anchors.map((span) => qualifySpan(span, vaultId)),
          intent:
            constraint.intent.type === 'must_link'
              ? { ...constraint.intent, spans: constraint.intent.spans.map((span) => qualifySpan(span, vaultId)) }
              : {
                  ...constraint.intent,
                  left: qualifySpan(constraint.intent.left, vaultId),
                  right: qualifySpan(constraint.intent.right, vaultId)
                }
        })),
      plan = await deriveLogicalUnits(
        {
          sourceIR: bundle.sourceIR,
          semanticUnits: bundle.units.map((item) => item.unit),
          revisionId: bundle.revision.id,
          recipeId: bundle.recipeId,
          constraints
        },
        {
          assertCurrent() {
            if (!connection.open) throw new Error('CLOSED')
          }
        }
      )
    expect(plan.status).toBe('ready')
    const materialized = await drafts.materialize({ draftId: saved.draftId, expectedEditSequence: saved.editSequence }),
      layout = createLogicalContentLayout(materialized.sourceIR, materialized.units, materialized.revisionId),
      changed = materialized.units.filter(
        (unit) =>
          unit.projectionRole !== 'navigation' &&
          layout.owners.get(unit.unitId) === unit.unitId &&
          unit.manualConstraintRefs.some((id) => saved.constraintIds.includes(id))
      )
    expect(changed.map((unit) => layout.canonicalContent(layout.bodies.get(unit.unitId)!))).toEqual(
      patch.type === 'chunk_merge'
        ? [paragraphs[0] + paragraphs[1]]
        : patch.type === 'chunk_split'
          ? ['甲😀', '乙丙']
          : ['甲😀', '乙丙', paragraphs[1]]
    )
    drafts.discard({ draftId: saved.draftId, expectedEditSequence: 1 })
  }
})

it('moves a boundary across original leaves while retaining two explicit complete logical groups', async () => {
  const drafts = await api(),
    first = span(),
    second = span(1),
    map = createSourceTextMap(bundle.sourceIR),
    prefix = map.slice(second.unitId, 0, 2).span,
    tail = map.slice(second.unitId, 2, [...paragraphs[1]].length).span,
    patch = {
      type: 'chunk_boundary' as const,
      operationId: uuidv7(),
      baseRevisionId: bundle.revision.id,
      anchor: first,
      beforeHash: payloadHash(paragraphs[0]),
      unitRefs: [first, second],
      newSpanSet: [first, prefix, tail],
      newUnitSpanSets: [[first, prefix], [tail]],
      coverageExplanation: 'MOVE_BOUNDARY_WITHOUT_LOSS'
    }
  const saved = drafts.save(request([patch])),
    rows = connection
      .prepare('SELECT patch_payload_id FROM manual_unit_constraints WHERE draft_id=? AND edit_sequence=1 ORDER BY id')
      .all(saved.draftId) as { patch_payload_id: string }[],
    constraints: ManualBoundaryConstraint[] = rows
      .flatMap((row) => JSON.parse(readDerivedPayload(connection, row.patch_payload_id, bundle.scope)!.toString()).boundaries)
      .map((constraint: ManualBoundaryConstraint) => ({
        ...constraint,
        anchors: constraint.anchors.map((span) => qualifySpan(span, vaultId)),
        intent:
          constraint.intent.type === 'must_link'
            ? { ...constraint.intent, spans: constraint.intent.spans.map((span) => qualifySpan(span, vaultId)) }
            : {
                ...constraint.intent,
                left: qualifySpan(constraint.intent.left, vaultId),
                right: qualifySpan(constraint.intent.right, vaultId)
              }
      })),
    plan = await deriveLogicalUnits(
      {
        sourceIR: bundle.sourceIR,
        semanticUnits: bundle.units.map((item) => item.unit),
        revisionId: bundle.revision.id,
        recipeId: bundle.recipeId,
        constraints
      },
      {
        assertCurrent() {
          if (!connection.open) throw new Error('CLOSED')
        }
      }
    )
  expect(plan.status).toBe('ready')
  if (plan.status === 'ready')
    expect(
      plan.units
        .filter((unit) => unit.projectionRole === 'content')
        .map((unit) => unit.orderedSpans.map((span) => map.resolve(span).text).join(''))
    ).toEqual(['甲😀乙丙第二', '段原始内容'])
})

async function workbook() {
  const zip = new JSZip()
  zip.file(
    'xl/workbook.xml',
    '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Data" sheetId="1" r:id="r1"/></sheets></workbook>'
  )
  zip.file(
    'xl/_rels/workbook.xml.rels',
    '<Relationships><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'
  )
  zip.file(
    'xl/worksheets/sheet1.xml',
    '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Count</t></is></c><c r="B1" t="inlineStr"><is><t>Enabled</t></is></c><c r="C1" t="inlineStr"><is><t>Calculated</t></is></c></row><row r="2"><c r="A2"><v>0</v></c><c r="B2" t="b"><v>0</v></c><c r="C2"><f>SUM(A2)</f></c></row></sheetData></worksheet>'
  )
  const bytes = await zip.generateAsync({ type: 'nodebuffer' }),
    path = join(environment.directory, 'original.xlsx')
  writeFileSync(path, bytes)
  const rootRef = { vaultId, entityType: 'source' as const, entityId: 'sheet-source' },
    parserProfileId = uuidv7(),
    revisionId = uuidv7(),
    parsed = await parseXlsx(path, {
      nativeArtifact: true,
      tableStructure: true,
      sourceIRContext: { rootRef, snapshotHash: payloadHash(bytes), parserProfileId, revisionId }
    }),
    ir = parsed.sourceIR!,
    map = createSourceTextMap(ir)
  connection
    .prepare(
      "INSERT INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES('sheet-source','Sheet','document','library',1,1,1)"
    )
    .run()
  connection
    .prepare(
      "INSERT INTO parser_profiles(id,engine,package_version,runtime_capabilities,profile_hash,created_at) VALUES(?,'jiwei-xlsx','native-v2','{}',?,1)"
    )
    .run(parserProfileId, payloadHash('native-v2'))
  const epoch = connection.prepare("SELECT epoch FROM source_input_epochs WHERE root_type='source' AND root_id='sheet-source'").get() as {
    epoch: number
  }
  bundle = {
    revision: { vaultId, id: revisionId },
    parentRevision: null,
    sourceIR: ir,
    artifactBytes: parsed.nativeArtifact.bytes,
    scope: { rootType: 'source', rootId: rootRef.entityId, lifecycle: JSON.stringify(['source', rootRef.entityId, null]) },
    origin: 'machine',
    sourceEpoch: epoch.epoch,
    recipeId: uuidv7(),
    author: 'machine',
    reasonCode: 'SOURCE_INGEST',
    units: parsed.semanticUnits!.map((unit) => {
      const text = unit.orderedSpans
        .map((span) => (ir.nodes.find((node) => node.id === span.unitId)!.text === null ? '' : map.resolve(span).text))
        .join('')
      return { unit, chunkId: uuidv7(), text, contentHash: payloadHash(text), stableOwner: { type: 'semantic_unit', id: unit.unitId } }
    }),
    projections: [],
    nativeMappings: []
  }
  new RepresentationStore({ connection, vaultId }).writeRevision(bundle)
  return { zip, path, ir, rootRef, revisionId, bytes }
}

function cellCorrection(
  node: RevisionBundle['sourceIR']['nodes'][number],
  field: Extract<HealthPatch, { type: 'table_correct' }>['field'],
  machineValue: string | number | boolean | null,
  humanValue: string | number | boolean | null
): HealthPatch {
  const anchor = node.nativeRefs[0]
  if (anchor.location.kind !== 'sheet') throw new Error('test setup')
  return {
    type: 'table_correct',
    operationId: uuidv7(),
    baseRevisionId: bundle.revision.id,
    anchor,
    beforeHash: payloadHash(node.text ?? ''),
    sheetId: anchor.location.sheetId,
    region: node.cell!.address,
    cellRefs: [anchor],
    field,
    machineValue,
    humanValue,
    reason: 'HUMAN_VERIFIED_VALUE'
  }
}
function retainMaterialization(plan: Awaited<ReturnType<Awaited<ReturnType<typeof api>>['materialize']>>) {
  const layout = createLogicalContentLayout(plan.sourceIR, plan.units, plan.revisionId)
  bundle = {
    ...bundle,
    revision: { vaultId, id: plan.revisionId },
    parentRevision: bundle.revision,
    sourceIR: plan.sourceIR,
    origin: 'human',
    author: 'engineering-user',
    reasonCode: 'HUMAN_CORRECTION',
    units: plan.units.map((unit) => {
      const text = layout.content(layout.bodies.get(unit.unitId)!)
      return { unit, chunkId: uuidv7(), text, contentHash: payloadHash(text), stableOwner: { type: 'semantic_unit', id: unit.unitId } }
    })
  }
  new RepresentationStore({ connection, vaultId }).writeRevision(bundle)
}
it('preserves a text correction when a later table field recomposes the same corrected cell', async () => {
  const { path } = await workbook(),
    original = payloadHash(readFileSync(path)),
    drafts = await api(),
    node = bundle.sourceIR.nodes.find((node) => node.cell?.address === 'A2')!,
    anchor = node.nativeRefs[0],
    saved = drafts.save(
      request([
        {
          type: 'text_correct',
          operationId: uuidv7(),
          baseRevisionId: bundle.revision.id,
          anchor,
          targetSpan: anchor,
          beforeHash: payloadHash('0'),
          replacementText: '人工数值😀',
          reason: 'HUMAN_CORRECTION'
        }
      ])
    ),
    first = await drafts.materialize({ draftId: saved.draftId, expectedEditSequence: 1 })
  expect(first.sourceIR.nodes.find((item) => item.id === node.id)?.cell?.textOverride).toBe('人工数值😀')
  retainMaterialization(first)
  const current = bundle.sourceIR.nodes.find((item) => item.id === node.id)!,
    next = drafts.save(request([cellCorrection(current, 'declared_unit', null, '万元')])),
    updated = await drafts.materialize({ draftId: next.draftId, expectedEditSequence: 1 })
  expect(updated.sourceIR.nodes.find((item) => item.id === node.id)?.text).toBe('人工数值😀\n[声明单位: 万元]')
  expect(updated.sourceIR.nodes.find((item) => item.id === node.id)?.cell).toMatchObject({
    textOverride: '人工数值😀',
    cachedValue: 0,
    declaredUnit: '万元'
  })
  expect(payloadHash(readFileSync(path))).toBe(original)
})
it('combines anchored text and distinct table fields in one complete draft', async () => {
  await workbook()
  const drafts = await api(),
    node = bundle.sourceIR.nodes.find((node) => node.cell?.address === 'A2')!,
    anchor = node.nativeRefs[0],
    text: HealthPatch = {
      type: 'text_correct',
      operationId: uuidv7(),
      baseRevisionId: bundle.revision.id,
      anchor,
      targetSpan: anchor,
      beforeHash: payloadHash('0'),
      replacementText: '人工全文',
      reason: 'HUMAN_CORRECTION'
    },
    saved = drafts.save(
      request([text, cellCorrection(node, 'declared_unit', null, '万元'), cellCorrection(node, 'cached_value', 0, 1200)])
    ),
    plan = await drafts.materialize({ draftId: saved.draftId, expectedEditSequence: 1 })
  expect(plan.sourceIR.nodes.find((item) => item.id === node.id)?.text).toBe('人工全文\n[声明单位: 万元]')
  expect(plan.sourceIR.nodes.find((item) => item.id === node.id)?.cell).toMatchObject({
    textOverride: '人工全文',
    cachedValue: 1200,
    declaredUnit: '万元'
  })
  expect(() =>
    drafts.save(request([text, cellCorrection(node, 'text', '0', '另一个全文')], { draftId: saved.draftId, expectedEditSequence: 1 }))
  ).toThrow('DRAFT_CONFLICT')
})
it('confirms an existing table header and creates new human header dependencies only within its columns', async () => {
  const { path } = await workbook(),
    original = payloadHash(readFileSync(path)),
    drafts = await api(),
    header = bundle.sourceIR.nodes.find((node) => node.cell?.address === 'A1')!,
    existing = drafts.save(request([cellCorrection(header, 'header', true, true)])),
    confirmed = await drafts.materialize({ draftId: existing.draftId, expectedEditSequence: 1 }),
    edges = [...new Map(confirmed.units.flatMap((unit) => unit.relations).map((edge) => [edge.id, edge])).values()].filter(
      (edge) => edge.type === 'requires_header' && edge.to.unitId === header.id
    )
  expect(edges.length).toBeGreaterThan(0)
  expect(edges.every((edge) => edge.basis === 'human' && edge.validationState === 'confirmed' && edge.version === 2)).toBe(true)
  // Remove only the original machine relation to exercise adding a genuinely
  // new header dependency, using the actual saved/historical human revision.
  const without = {
    ...confirmed,
    units: confirmed.units.map((unit) => ({
      ...unit,
      relations: unit.relations.filter((edge) => edge.type !== 'requires_header' || edge.to.unitId !== header.id)
    }))
  }
  retainMaterialization(without)
  const current = bundle.sourceIR.nodes.find((node) => node.id === header.id)!,
    next = drafts.save(request([cellCorrection(current, 'header', true, true)])),
    added = await drafts.materialize({ draftId: next.draftId, expectedEditSequence: 1 }),
    newEdges = [...new Map(added.units.flatMap((unit) => unit.relations).map((edge) => [edge.id, edge])).values()].filter(
      (edge) => edge.type === 'requires_header' && edge.to.unitId === header.id
    )
  expect(newEdges.length).toBeGreaterThan(0)
  expect(
    newEdges.every(
      (edge) =>
        edge.basis === 'human' &&
        edge.validationState === 'confirmed' &&
        edge.version === 1 &&
        edge.from.location.kind === 'sheet' &&
        edge.from.location.columnStart === 1 &&
        edge.from.location.rowStart > 1
    )
  ).toBe(true)
  expect(payloadHash(readFileSync(path))).toBe(original)
})

it('materializes human display, declared-unit and header decisions in the corrected table without changing the workbook', async () => {
  const { ir, path, revisionId } = await workbook(),
    drafts = await api(),
    value = ir.nodes.find((node) => node.cell?.address === 'A2')!,
    header = ir.nodes.find((node) => node.cell?.address === 'A1')!,
    cellPatch = (
      node: typeof value,
      field: 'display' | 'declared_unit' | 'header',
      machineValue: string | boolean | null,
      humanValue: string | boolean | null
    ): HealthPatch => {
      const anchor = node.nativeRefs[0]
      if (anchor.location.kind !== 'sheet') throw new Error('test setup')
      return {
        type: 'table_correct',
        operationId: uuidv7(),
        baseRevisionId: revisionId,
        anchor,
        beforeHash: payloadHash(node.text ?? ''),
        sheetId: anchor.location.sheetId,
        region: node.cell!.address,
        cellRefs: [anchor],
        field,
        machineValue,
        humanValue,
        reason: 'HUMAN_VERIFIED_VALUE'
      }
    },
    saved = drafts.save(
      request([
        cellPatch(value, 'display', value.cell!.display, '1 200,00'),
        cellPatch(value, 'declared_unit', null, '万元'),
        cellPatch(header, 'header', true, false)
      ])
    ),
    original = payloadHash(readFileSync(path)),
    plan = await drafts.materialize({ draftId: saved.draftId, expectedEditSequence: 1 }),
    corrected = plan.sourceIR.nodes.find((node) => node.id === value.id)!,
    correctedHeader = plan.sourceIR.nodes.find((node) => node.id === header.id)!
  expect(corrected.cell).toMatchObject({ cachedValue: 0, display: '1 200,00', declaredUnit: '万元' })
  expect(corrected.text).toBe('1 200,00\n[声明单位: 万元]')
  expect(correctedHeader.cell).toMatchObject({ headerOverride: false })
  expect(plan.units.flatMap((unit) => unit.relations).some((edge) => edge.type === 'requires_header' && edge.to.unitId === header.id)).toBe(
    false
  )
  expect(
    plan.sourceIR.contentInventory.unavailable.spans.some(
      (span) => span.unitId === ir.nodes.find((node) => node.cell?.address === 'C2')!.id
    )
  ).toBe(true)
  expect(payloadHash(readFileSync(path))).toBe(original)
  expect(value.text).toBe('0')
  expect(header.cell).not.toHaveProperty('headerOverride')
})

it('corrects actual XLSX zero/false/missing-cache cells without calculating formulas or mutating original bytes', async () => {
  const { zip, path, ir, rootRef, revisionId } = await workbook()
  const drafts = await api(),
    patches = (['A2', 'B2', 'C2'] as const).map((address, index): HealthPatch => {
      const node = ir.nodes.find((node) => node.cell?.address === address)!,
        anchor = node.nativeRefs[0]
      if (anchor.location.kind !== 'sheet') throw new Error('test setup')
      return {
        type: 'table_correct',
        operationId: uuidv7(),
        baseRevisionId: revisionId,
        anchor,
        beforeHash: payloadHash(node.text ?? ''),
        sheetId: anchor.location.sheetId,
        region: 'A2:C2',
        cellRefs: [anchor],
        field: 'cached_value',
        machineValue: [0, false, null][index],
        humanValue: [1, true, 8][index],
        reason: 'HUMAN_VERIFIED_VALUE'
      }
    })
  expect(patches.map((patch) => (patch.type === 'table_correct' ? patch.machineValue : undefined))).toEqual([0, false, null])
  const before = payloadHash(readFileSync(path))
  const saved = drafts.save(request(patches))
  expect(saved.validity).toBe('valid')
  const plan = await drafts.materialize({ draftId: saved.draftId, expectedEditSequence: saved.editSequence })
  expect(['A2', 'B2', 'C2'].map((address) => plan.sourceIR.nodes.find((node) => node.cell?.address === address)?.text)).toEqual([
    '1',
    'true',
    '8'
  ])
  expect(plan.sourceIR.nodes.find((node) => node.cell?.address === 'C2')?.cell).toMatchObject({ formula: 'SUM(A2)', cachedValue: 8 })
  const correctedMap = createSourceTextMap(plan.sourceIR)
  const formulaCell = plan.sourceIR.nodes.find((node) => node.cell?.address === 'C2')!
  expect(correctedMap.resolve(formulaCell.nativeRefs[0]).text).toBe('8')
  expect(plan.constraintIds).toEqual(saved.constraintIds)
  expect(payloadHash(readFileSync(path))).toBe(before)
  expect(ir.nodes.find((node) => node.cell?.address === 'C2')?.cell).toMatchObject({ formula: 'SUM(A2)', cachedValue: null })
  const wrong = patches[0]
  if (wrong.type !== 'table_correct') throw new Error('test setup')
  expect(() =>
    drafts.save(
      request([{ ...wrong, machineValue: 99 }], {
        draftId: drafts.load({ ref: rootRef, baseRevisionId: revisionId })!.draftId,
        expectedEditSequence: 1
      })
    )
  ).toThrow('STALE_INPUT')
  // Parse a genuine changed workbook as a new immutable child. Remapping may
  // adopt the current cached value as its baseline, never recalculate formulas
  // or overwrite the old human value, original author or source workbook.
  const changedPath = join(environment.directory, 'changed.xlsx'),
    changedProfileId = uuidv7(),
    changedRevisionId = uuidv7()
  const sheetXml = await zip.file('xl/worksheets/sheet1.xml')!.async('string')
  zip.file('xl/worksheets/sheet1.xml', sheetXml.replace('<c r="A2"><v>0</v></c>', '<c r="A2"><v>42</v></c>'))
  const changedBytes = await zip.generateAsync({ type: 'nodebuffer' })
  writeFileSync(changedPath, changedBytes)
  const changed = await parseXlsx(changedPath, {
      nativeArtifact: true,
      tableStructure: true,
      sourceIRContext: {
        rootRef,
        snapshotHash: payloadHash(changedBytes),
        parserProfileId: changedProfileId,
        revisionId: changedRevisionId
      }
    }),
    changedMap = createSourceTextMap(changed.sourceIR!)
  connection
    .prepare(
      "INSERT INTO parser_profiles(id,engine,package_version,runtime_capabilities,profile_hash,created_at) VALUES(?,'jiwei-xlsx','native-v2','{}',?,1)"
    )
    .run(changedProfileId, payloadHash('native-v2'))
  const child: RevisionBundle = {
    ...bundle,
    revision: { vaultId, id: changedRevisionId },
    parentRevision: bundle.revision,
    sourceIR: changed.sourceIR!,
    artifactBytes: changed.nativeArtifact.bytes,
    recipeId: uuidv7(),
    units: changed.semanticUnits!.map((unit) => {
      const text = unit.orderedSpans
        .map((span) =>
          changed.sourceIR!.nodes.find((node) => node.id === span.unitId)!.text === null ? '' : changedMap.resolve(span).text
        )
        .join('')
      return { unit, chunkId: uuidv7(), text, contentHash: payloadHash(text), stableOwner: { type: 'semantic_unit', id: unit.unitId } }
    })
  }
  new RepresentationStore({ connection, vaultId }).writeRevision(child)
  const module = await vi.importActual<typeof import('../overrides')>('../overrides'),
    overrides = new module.RepresentationOverrides(connection, vaultId, 'engineering-user'),
    prepared = overrides.prepare({
      ref: rootRef,
      candidateRevisionId: changedRevisionId,
      sourceDraft: { draftId: saved.draftId, expectedEditSequence: 1 }
    }),
    targetAnchor = changed.sourceIR!.nodes.find((node) => node.cell?.address === 'A2')!.nativeRefs[0],
    originalConstraints = connection.prepare('SELECT * FROM manual_unit_constraints').all()
  expect(prepared.state).toBe('conflicted')
  overrides.resolve({
    ref: rootRef,
    candidateRevisionId: changedRevisionId,
    rebaseId: prepared.rebaseId,
    constraintId: saved.constraintIds[0],
    expectedVersion: 0,
    decision: 'remap',
    verifiedTargetAnchors: [targetAnchor],
    reason: '核对工作簿当前值后重新采用人工值'
  })
  const remaining = overrides.conflicts({ ref: rootRef, candidateRevisionId: changedRevisionId, rebaseId: prepared.rebaseId })
  expect(remaining.items.map((item) => item.state)).toEqual(['mapped', 'mapped', 'conflicted'])
  expect(remaining.items[2].reasonCode).toBe('NON_TEXT_CONTENT_PROOF_UNAVAILABLE')
  expect(() => overrides.assertReady({ ref: rootRef, candidateRevisionId: changedRevisionId, rebaseId: prepared.rebaseId })).toThrow(
    'DRAFT_CONFLICT'
  )
  overrides.resolve({
    ref: rootRef,
    candidateRevisionId: changedRevisionId,
    rebaseId: prepared.rebaseId,
    constraintId: saved.constraintIds[2],
    expectedVersion: 1,
    decision: 'remap',
    verifiedTargetAnchors: [changed.sourceIR!.nodes.find((node) => node.cell?.address === 'C2')!.nativeRefs[0]],
    reason: '另行核对无缓存公式单元格，保留人工声明而不计算公式'
  })
  const ready = overrides.assertReady({ ref: rootRef, candidateRevisionId: changedRevisionId, rebaseId: prepared.rebaseId })
  expect(ready.patches[0]).toMatchObject({ type: 'table_correct', machineValue: 42, humanValue: 1, beforeHash: payloadHash('42') })
  expect(ready.patches[2]).toMatchObject({ type: 'table_correct', machineValue: null, humanValue: 8 })
  expect(connection.prepare('SELECT * FROM manual_unit_constraints').all()).toEqual(originalConstraints)
  expect(payloadHash(readFileSync(path))).toBe(before)
  expect(payloadHash(readFileSync(changedPath))).toBe(payloadHash(changedBytes))
  expect(changed.sourceIR!.nodes.find((node) => node.cell?.address === 'C2')?.cell).toMatchObject({ formula: 'SUM(A2)', cachedValue: null })
  connection.prepare("UPDATE sources SET space='attachment' WHERE id='sheet-source'").run()
  expect(() => drafts.load({ ref: rootRef, baseRevisionId: revisionId })).toThrow('RESTRICTED')
})

it('materializes formula metadata with the corrected revision and refreshed human cache, then retains it in scoped payloads', async () => {
  const { path } = await workbook(),
    originalHash = payloadHash(readFileSync(path)),
    drafts = await api(),
    node = bundle.sourceIR.nodes.find((node) => node.cell?.address === 'C2')!,
    saved = drafts.save(request([cellCorrection(node, 'cached_value', null, 8)])),
    plan = await drafts.materialize({ draftId: saved.draftId, expectedEditSequence: 1 }),
    corrected = plan.sourceIR.nodes.find((item) => item.id === node.id)!,
    record = plan.units.find((unit) => unit.kind === 'record' && unit.orderedSpans.some((span) => span.unitId === node.id))!
  expect(corrected.cell).toMatchObject({ formula: 'SUM(A2)', cachedValue: 8, cacheState: 'present', display: null })
  expect(record.nativeCellFields).toContainEqual({ nativeRef: corrected.nativeRefs[0], cell: corrected.cell })
  expect(
    record.nativeCellFields!.every((item) => item.nativeRef.revisionId === plan.revisionId && item.nativeRef.view === 'corrected')
  ).toBe(true)
  retainMaterialization(plan)
  expect(payloadHash(readFileSync(path))).toBe(originalHash)
})
