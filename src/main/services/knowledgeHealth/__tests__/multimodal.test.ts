import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { v7 as uuidv7 } from 'uuid'
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { closeProfileDb, profileDb } from '../../../db/profile'
import { payloadHash, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { jsonToYState } from '../../../lib/yjson'
import { createSourceTextMap } from '../../../lib/sourceSpans'
import { createLogicalContentLayout } from '../../../lib/logicalContent'
import { RepresentationStore, type RevisionBundle } from '../../ai/representationStore'
import { createNativeNoteArtifact, createRecognitionArtifact, buildNativeUnits } from '../../parsers/nativeUnits'
import { createMediaArtifact, buildMediaUnits } from '../../parsers/mediaUnits'
import { readNativeArtifact, type NativeDocumentArtifact } from '../../parsers/nativeDocument'
import { storedAssetPath } from '../../assetPaths'
import { personReferenceChoice } from '../../peopleReferences'
import { MultimodalReader } from '../multimodal'
import { RepresentationDrafts } from '../drafts'
import { MultimodalVerificationSchema, SpeakerReferenceChoicesInputSchema } from '@shared/knowledgeMultimodal'
import type { HealthPatch } from '@shared/knowledgeHealth'
import type { SourceRef, SourceSpanRef } from '@shared/ragCore'
const env = vi.hoisted(() => ({ directory: '', connection: null as Database.Database | null }))
vi.mock('../../../db', async (original) => ({
  ...(await original<object>()),
  getSqlite: () => env.connection,
  getDb: () => drizzle(env.connection!)
}))
vi.mock('electron', () => ({
  app: {
    getPath: () => env.directory,
    getAppPath: () => process.cwd(),
    getVersion: () => '0.14.22',
    getLocale: () => 'en',
    on() {},
    once() {},
    isPackaged: false
  },
  BrowserWindow: { getAllWindows: () => [] }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
const vaultId = 'multimodal-read-vault',
  actor = 'multimodal-reviewer',
  source = { vaultId, entityType: 'source' as const, entityId: 'source' },
  note = { vaultId, entityType: 'note' as const, entityId: 'note' },
  noteState = jsonToYState({
    type: 'doc',
    content: [{ type: 'paragraph', attrs: { id: 'formula-block' }, content: [{ type: 'inlineMath', attrs: { latex: 'x^2+1' } }] }]
  })
let db: Database.Database
beforeEach(() => {
  closeProfileDb()
  env.directory = mkdtempSync(join(tmpdir(), 'jiwei-multimodal-'))
  mkdirSync(join(env.directory, 'vault'))
  writeFileSync(
    join(env.directory, 'jiwei-config.json'),
    JSON.stringify({ dataDir: join(env.directory, 'vault'), vaults: [{ id: vaultId, path: join(env.directory, 'vault') }] })
  )
  db = openKnowledgeConnection(join(env.directory, 'vault', 'jiwei.db'))
  env.connection = db
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
  db.prepare(
    "INSERT INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES('source','Observed source','file','library',1,1,1)"
  ).run()
  db.prepare("INSERT INTO notes(id,title,learned_at,edited_at,created_at,updated_at) VALUES('note','Formula note',1,1,1,1)").run()
  db.prepare("INSERT INTO note_docs(note_id,state,updated_at) VALUES('note',?,1)").run(noteState)
})
afterEach(() => {
  vi.restoreAllMocks()
  closeProfileDb()
  if (db.open) db.close()
  env.connection = null
  rmSync(env.directory, { recursive: true, force: true })
})
function retain(artifact: NativeDocumentArtifact, ref: SourceRef) {
  const payload = readNativeArtifact(artifact),
    revisionId = uuidv7(),
    parserProfileId = uuidv7(),
    context = { rootRef: ref, snapshotHash: artifact.sourceHash, parserProfileId, revisionId },
    built = artifact.format === 'media' ? buildMediaUnits(artifact, context) : buildNativeUnits(artifact, context),
    map = createSourceTextMap(built.sourceIR)
  db.prepare(
    "INSERT INTO parser_profiles(id,engine,package_version,runtime_capabilities,profile_hash,created_at) VALUES(?,?,?,'{}',?,1)"
  ).run(parserProfileId, payload.engine.name, payload.engine.version, payloadHash(JSON.stringify(payload.engine)))
  const bundle: RevisionBundle = {
    revision: { vaultId, id: revisionId },
    parentRevision: null,
    sourceIR: built.sourceIR,
    artifactBytes: artifact.bytes,
    scope: {
      rootType: ref.entityType as 'note' | 'source',
      rootId: ref.entityId,
      lifecycle: JSON.stringify(['source', ref.entityId, null])
    },
    origin: 'machine',
    author: 'machine',
    reasonCode: 'SOURCE_INGEST',
    recipeId: uuidv7(),
    sourceEpoch: (
      db.prepare('SELECT epoch FROM source_input_epochs WHERE root_type=? AND root_id=?').get(ref.entityType, ref.entityId) as {
        epoch: number
      }
    ).epoch,
    projections: [],
    nativeMappings: [],
    units: built.semanticUnits.map((unit) => {
      const text = unit.orderedSpans
        .map((span) => (built.sourceIR.nodes.find((node) => node.id === span.unitId)?.text ? map.resolve(span).text : ''))
        .join('')
      return { unit, text, contentHash: payloadHash(text), chunkId: uuidv7(), stableOwner: { type: 'semantic_unit', id: unit.unitId } }
    })
  }
  new RepresentationStore({ connection: db, vaultId }).writeRevision(bundle)
  return bundle
}
const owner = (connection = db) => new MultimodalReader({ connection, vaultId }, actor)
const mediaBytes = Buffer.from('retained original media fixture bytes'),
  mediaText = 'Actual retained transcript'
function media(modelSpeaker = true, duplicate = false) {
  const hash = payloadHash(mediaBytes),
    path = storedAssetPath(join(env.directory, 'vault', 'assets'), hash, 'wav')
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, mediaBytes)
  db.prepare('INSERT INTO assets(id,ext,size,created_at) VALUES(?,?,?,1)').run(hash, 'wav', mediaBytes.length)
  db.prepare("UPDATE sources SET kind='audio',asset_id=? WHERE id='source'").run(hash)
  const cue = {
    key: 'exact-original-cue',
    text: mediaText,
    startMs: 1000,
    endMs: 2400,
    timePrecision: 'segment',
    ...(modelSpeaker ? { speaker: { ref: 'opaque-model-speaker', basis: 'model' } } : {})
  }
  return retain(
    createMediaArtifact(mediaBytes, {
      origin: 'asr',
      engine: { name: 'retained-test-observation', version: '1' },
      capabilities: { audio: 'available', transcript: 'available', frames: 'unavailable' },
      cues: [cue, ...(duplicate ? [{ ...cue, key: 'duplicated-clock-and-text' }] : [])]
    }),
    source
  )
}
function mediaTarget(bundle: RevisionBundle) {
  const node = bundle.sourceIR.nodes.find((node) => node.text === mediaText)!,
    mediaRef = node.nativeRefs.find((span) => span.location.kind === 'media')!,
    anchor = createSourceTextMap(bundle.sourceIR).resolve(mediaRef).span
  return { node, mediaRef, anchor }
}
async function retainHumanMedia(bundle: RevisionBundle, reference: Extract<HealthPatch, { type: 'speaker_reference' }>['reference']) {
  const { mediaRef, anchor } = mediaTarget(bundle),
    common = {
      baseRevisionId: bundle.revision.id,
      anchor,
      unitRef: anchor,
      beforeHash: anchor.textRange.rangeHash,
      mediaRef,
      reason: 'EXPLICIT_HUMAN_MEDIA_CORRECTION'
    },
    patches: HealthPatch[] = [
      { ...common, operationId: uuidv7(), type: 'media_time', beforeRange: null, range: { startMs: 1100, endMs: 2300 } },
      { ...common, operationId: uuidv7(), type: 'speaker_reference', beforeReference: null, reference }
    ],
    drafts = new RepresentationDrafts(db, vaultId, actor),
    saved = drafts.save({ ref: source, baseRevisionId: bundle.revision.id, expectedEditSequence: 0, patches })
  expect(saved.validity).toBe('valid')
  const plan = await drafts.materialize({ draftId: saved.draftId, expectedEditSequence: saved.editSequence }),
    layout = createLogicalContentLayout(plan.sourceIR, plan.units, plan.revisionId),
    human: RevisionBundle = {
      ...bundle,
      revision: { vaultId, id: plan.revisionId },
      parentRevision: bundle.revision,
      sourceIR: plan.sourceIR,
      origin: 'human',
      author: actor,
      reasonCode: 'HUMAN_CORRECTION',
      units: plan.units.map((unit) => {
        const text = layout.content(layout.bodies.get(unit.unitId)!)
        return { unit, text, contentHash: payloadHash(text), chunkId: uuidv7(), stableOwner: { type: 'semantic_unit', id: unit.unitId } }
      })
    }
  new RepresentationStore({ connection: db, vaultId }).writeRevision(human)
  return human
}
function recognition(frame = true) {
  const bytes = Buffer.from('observed original image bytes'),
    inputFrame = {
      version: 1 as const,
      sourceHash: payloadHash(bytes),
      page: 1,
      renderer: 'electron-native-image-v1' as const,
      raster: { sha256: 'a'.repeat(64), width: 10, height: 10 }
    }
  return retain(
    createRecognitionArtifact('source', bytes, {
      pages: [
        {
          page: 1,
          need: 'scan',
          status: 'done',
          engine: 'retained OCR observation',
          text: 'OCR extracted text',
          blocks: null,
          inputFrame: frame ? JSON.stringify(inputFrame) : null,
          updatedAt: 1
        },
        {
          page: 1,
          need: 'figure',
          status: 'done',
          engine: 'retained model observation',
          text: 'A proposed figure description',
          blocks: null,
          inputFrame: frame ? JSON.stringify(inputFrame) : null,
          updatedAt: 1
        }
      ]
    }),
    source
  )
}
it('keeps actual cached OCR extraction and model figure description separate without claiming an installed engine', () => {
  const bundle = recognition(),
    before = db.prepare('SELECT total_changes() n').get(),
    view = owner().read({ ref: source, revisionId: bundle.revision.id })
  expect(view.state).toBe('available')
  expect(view.records.find((item) => item.text === 'OCR extracted text')).toMatchObject({ basis: 'extracted', kinds: ['image'] })
  expect(view.records.find((item) => item.text === 'A proposed figure description')).toMatchObject({
    basis: 'model',
    kinds: expect.arrayContaining(['description'])
  })
  expect(view.summaries.every((summary) => summary.engineState === 'not_checked')).toBe(true)
  expect(view.records.filter((item) => item.text).every((item) => item.edit?.operations.includes('ocr_region'))).toBe(true)
  expect(
    view.records
      .filter((item) => item.text)
      .every((item) => item.navigation?.location.kind === 'page' && item.navigation.location.validationStatus === 'verified')
  ).toBe(true)
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
})
it('does not grant a region correction from an unverified original frame or promote model boxes', () => {
  const bundle = recognition(false),
    view = owner().read({ ref: source, revisionId: bundle.revision.id })
  expect(view.records.filter((item) => item.text).every((item) => !item.edit?.operations.includes('ocr_region'))).toBe(true)
  expect(
    view.records
      .flatMap((item) => item.nativeRefs)
      .filter((span) => span.location.kind === 'page')
      .every((span) => span.location.validationStatus === 'unverified')
  ).toBe(true)
})
it('retains ASR text, actual segment time and model speaker basis separately, and never reads copied voice profiles', () => {
  const bundle = retain(
    createMediaArtifact(Buffer.from('captured media bytes'), {
      origin: 'asr',
      engine: { name: 'observed-asr', version: '1' },
      capabilities: { audio: 'available', transcript: 'available', frames: 'unavailable' },
      cues: [
        {
          key: 'cue-a',
          text: 'Retained transcript',
          startMs: 1200,
          endMs: 2400,
          timePrecision: 'segment',
          speaker: { ref: 'speaker-local-1', basis: 'model' }
        }
      ]
    }),
    source
  )
  expect(
    db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('recording_speakers','voiceprints','people')").all()
  ).toEqual([])
  const spy = vi.spyOn(db, 'prepare'),
    view = owner().read({ ref: source, revisionId: bundle.revision.id })
  expect(view.records.find((item) => item.text === 'Retained transcript')).toMatchObject({
    basis: 'extracted',
    speakerBasis: 'model',
    kinds: expect.arrayContaining(['transcript', 'time_range', 'speaker'])
  })
  expect(view.records.find((item) => item.text === 'speaker-local-1')).toMatchObject({ basis: 'model', speakerBasis: 'model' })
  expect(view.summaries.find((item) => item.kind === 'keyframe')).toMatchObject({
    state: 'unavailable',
    recordCount: { state: 'unknown', value: null }
  })
  expect(JSON.stringify(view)).not.toMatch(/centroid|voiceprint/)
  expect(spy.mock.calls.every(([sql]) => !/(?:voiceprints|recording_speakers|people)/i.test(sql))).toBe(true)
})
it('identifies native LaTeX through its retained actual Yjs node and sends edits through the existing draft and impact path', async () => {
  const bundle = retain(createNativeNoteArtifact('note', noteState), note),
    view = owner().read({ ref: note, revisionId: bundle.revision.id }),
    formula = view.records.find((item) => item.kinds.includes('formula'))!,
    before = db.prepare("SELECT state FROM note_docs WHERE note_id='note'").get(),
    edit = formula.edit!,
    drafts = new RepresentationDrafts(db, vaultId, actor),
    saved = drafts.save({
      ref: note,
      baseRevisionId: bundle.revision.id,
      expectedEditSequence: 0,
      patches: [
        {
          operationId: uuidv7(),
          baseRevisionId: edit.revisionId,
          anchor: edit.anchor,
          beforeHash: edit.beforeHash,
          type: 'text_correct',
          targetSpan: edit.anchor,
          replacementText: 'x^2+2',
          reason: 'HUMAN_CORRECTION'
        }
      ]
    })
  expect(formula).toMatchObject({ basis: 'direct', text: 'x^2+1', edit: { operations: expect.arrayContaining(['text_correct']) } })
  expect(saved.validity).toBe('valid')
  const impact = await drafts.previewChange({ draftId: saved.draftId, expectedEditSequence: saved.editSequence })
  expect(impact.impact.sourceRefs).toEqual([note])
  expect(impact.logicalChanges.length).toBeGreaterThan(0)
  expect(db.prepare("SELECT state FROM note_docs WHERE note_id='note'").get()).toEqual(before)
  expect(new RepresentationStore({ connection: db, vaultId }).active()).toBeNull()
})
it('reads the selected immutable revision on a readonly reopen and never substitutes a later observation', () => {
  const old = recognition(),
    next = retain(
      createRecognitionArtifact('source', Buffer.from('new original'), {
        pages: [{ page: 1, need: 'scan', status: 'done', engine: 'new', text: 'NEW OCR', blocks: null, updatedAt: 2 }]
      }),
      source
    ),
    readonly = openKnowledgeConnection(join(env.directory, 'vault', 'jiwei.db'), { readonly: true })
  try {
    const before = readonly.prepare('SELECT total_changes() n').get(),
      view = owner(readonly).read({ ref: source, revisionId: old.revision.id })
    expect(view.snapshotHash).toBe(old.sourceIR.snapshotHash)
    expect(view.records.some((item) => item.text === 'NEW OCR')).toBe(false)
    expect(next.revision.id).not.toBe(view.revisionId)
    expect(readonly.prepare('SELECT total_changes() n').get()).toEqual(before)
  } finally {
    readonly.close()
  }
})
it('binds pagination to the exact revision/filter and leaves missing modality measurements unknown', () => {
  const bundle = recognition(),
    input = { ref: source, revisionId: bundle.revision.id, pageSize: 1 },
    first = owner().read(input)
  expect(first.records).toHaveLength(1)
  const second = owner().read({ ...input, cursor: first.nextCursor! })
  expect(second.records[0].nodeId).not.toBe(first.records[0].nodeId)
  expect(() => owner().read({ ...input, kinds: ['formula'], cursor: first.nextCursor! })).toThrow()
  expect(first.summaries.find((item) => item.kind === 'formula')).toMatchObject({ recordCount: { state: 'unknown', value: null } })
})
it('returns no record bodies or counts after source deletion and rejects other vaults before lookup', () => {
  const bundle = recognition()
  expect(() => owner().read({ ref: { ...source, vaultId: 'other' }, revisionId: bundle.revision.id })).toThrow('WRONG_VAULT')
  db.prepare("UPDATE sources SET deleted_at=10 WHERE id='source'").run()
  expect(owner().read({ ref: source, revisionId: bundle.revision.id })).toMatchObject({
    state: 'restricted',
    snapshotHash: null,
    records: [],
    total: { state: 'unknown', value: null },
    parser: null
  })
})
it('rejects voice-profile additions and foreign or relabeled edit references at the DTO boundary', () => {
  const bundle = recognition(),
    view = owner().read({ ref: source, revisionId: bundle.revision.id })
  expect(MultimodalVerificationSchema.safeParse({ ...view, voiceprint: 'arbitrary' }).success).toBe(false)
  expect(
    MultimodalVerificationSchema.safeParse({
      ...view,
      state: 'restricted',
      records: [],
      snapshotHash: null,
      parser: null,
      nextCursor: null,
      total: { state: 'unknown', value: null, reasonCode: 'RESTRICTED' }
    }).success
  ).toBe(false)
  if (view.state !== 'available') throw new Error('Expected retained results')
  const record = view.records.find((item) => item.edit)!
  expect(
    MultimodalVerificationSchema.safeParse({
      ...view,
      records: [{ ...record, edit: { ...record.edit!, anchor: { ...record.edit!.anchor, unitId: uuidv7() } } }]
    }).success
  ).toBe(false)
  expect(
    MultimodalVerificationSchema.safeParse({
      ...view,
      records: [{ ...record, edit: { ...record.edit!, ref: { ...source, vaultId: 'other' } } }]
    }).success
  ).toBe(false)
})
it('offers only dedicated time/person operations for a uniquely retained model-speaker cue without creating drafts or a personal profile', () => {
  const bundle = media(),
    before = db.prepare('SELECT total_changes() n').get(),
    view = owner().read({ ref: source, revisionId: bundle.revision.id }),
    transcript = view.records.find((item) => item.text === mediaText)!
  expect(transcript).toMatchObject({
    speakerBasis: 'model',
    edit: { operation: 'media_time', operations: ['media_time', 'speaker_reference'] },
    humanTime: null,
    humanSpeaker: null,
    speakerReadability: { state: 'not_applicable' }
  })
  expect(transcript.nativeRefs[0].location).toMatchObject({ validationStatus: 'unverified', startMs: 1000, endMs: 2400 })
  expect(transcript.edit!.mediaRef).toEqual(mediaTarget(bundle).mediaRef)
  expect(transcript.reasonCodes).not.toContain('MULTIMODAL_DRAFT_ANCHOR_UNAVAILABLE')
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
  expect(db.prepare('SELECT id FROM representation_drafts').all()).toEqual([])
  expect(existsSync(join(env.directory, 'profile'))).toBe(false)
})
it('keeps an ambiguous duplicate clock/text cue unavailable for typed edits and rejects its picker before opening the profile', () => {
  const bundle = media(true, true),
    view = owner().read({ ref: source, revisionId: bundle.revision.id }),
    transcript = view.records.filter((record) => record.text === mediaText)
  expect(transcript).toHaveLength(2)
  expect(transcript.every((record) => record.edit === null && record.reasonCodes.includes('MULTIMODAL_TYPED_CUE_UNAVAILABLE'))).toBe(true)
  expect(
    owner().listSpeakerReferenceChoices({ ref: source, revisionId: bundle.revision.id, mediaRef: mediaTarget(bundle).mediaRef })
  ).toMatchObject({
    state: 'unavailable',
    choices: []
  })
  expect(existsSync(join(env.directory, 'profile'))).toBe(false)
})
it('authorizes exact cue selection before reading metadata-only person choices and never persists their display names', () => {
  const bundle = media(),
    { mediaRef } = mediaTarget(bundle),
    input = { ref: source, revisionId: bundle.revision.id, mediaRef },
    forged = { ...mediaRef, location: { ...mediaRef.location, startMs: 1001 } } as SourceSpanRef
  expect(owner().listSpeakerReferenceChoices({ ...input, mediaRef: forged })).toMatchObject({ state: 'unavailable', choices: [] })
  expect(existsSync(join(env.directory, 'profile'))).toBe(false)
  const personal = profileDb()
  personal
    .prepare("INSERT INTO people(id,name,note,created_at,updated_at) VALUES('person','TRANSIENT PICKER NAME','PRIVATE PERSONAL NOTE',1,1)")
    .run()
  const prepare = vi.spyOn(personal, 'prepare'),
    before = db.prepare('SELECT total_changes() n').get(),
    choices = owner().listSpeakerReferenceChoices(input)
  expect(choices).toMatchObject({
    state: 'available',
    nodeId: mediaRef.unitId,
    choices: [{ name: 'TRANSIENT PICKER NAME', personRef: { personId: 'person' } }]
  })
  expect(prepare.mock.calls.every(([sql]) => !/voiceprint|centroid|\bnote\b|SELECT \*/i.test(sql))).toBe(true)
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
  const retained = (db.prepare('SELECT bytes FROM derived_payloads').all() as { bytes: Buffer }[])
    .map((row) => row.bytes.toString())
    .join('\n')
  expect(retained).not.toMatch(/TRANSIENT PICKER NAME|PRIVATE PERSONAL NOTE/)
  expect(JSON.stringify(owner().read({ ref: source, revisionId: bundle.revision.id }))).not.toMatch(
    /TRANSIENT PICKER NAME|PRIVATE PERSONAL NOTE/
  )
})
it('does not query any open personal profile for a plain inventory and does not grant typed editing to a readonly connection', () => {
  const bundle = media(),
    personal = profileDb(),
    prepare = vi.spyOn(personal, 'prepare'),
    readonly = openKnowledgeConnection(join(env.directory, 'vault', 'jiwei.db'), { readonly: true })
  try {
    owner().read({ ref: source, revisionId: bundle.revision.id })
    const view = owner(readonly).read({ ref: source, revisionId: bundle.revision.id })
    expect(view.records.find((record) => record.text === mediaText)!.edit).toBeNull()
    expect(
      owner(readonly).listSpeakerReferenceChoices({ ref: source, revisionId: bundle.revision.id, mediaRef: mediaTarget(bundle).mediaRef })
    ).toMatchObject({
      state: 'unavailable',
      reasonCodes: ['CURRENT_WRITABLE_OWNER_REQUIRED'],
      choices: []
    })
    expect(prepare).not.toHaveBeenCalled()
  } finally {
    readonly.close()
  }
})
it('rejects private or deleted sources and missing artifact bytes before the person picker can initialize any profile', () => {
  const bundle = media(),
    input = { ref: source, revisionId: bundle.revision.id, mediaRef: mediaTarget(bundle).mediaRef }
  db.prepare('DELETE FROM derived_payloads WHERE id=(SELECT body_payload_id FROM parser_artifacts WHERE revision_id=?)').run(
    bundle.revision.id
  )
  expect(owner().listSpeakerReferenceChoices(input)).toMatchObject({ state: 'unavailable', choices: [] })
  db.prepare("UPDATE sources SET space='attachment' WHERE id='source'").run()
  expect(owner().listSpeakerReferenceChoices(input)).toMatchObject({ state: 'restricted', choices: [] })
  db.prepare("UPDATE sources SET deleted_at=10 WHERE id='source'").run()
  expect(owner().listSpeakerReferenceChoices(input)).toMatchObject({ state: 'restricted', choices: [] })
  expect(existsSync(join(env.directory, 'profile'))).toBe(false)
})
it('shows durable human time/person overlays separately, reads only opaque identity availability and preserves the original bytes after profile deletion', async () => {
  const bundle = media(),
    personal = profileDb()
  personal
    .prepare("INSERT INTO people(id,name,note,created_at,updated_at) VALUES('person','PRIVATE DISPLAY NAME','PRIVATE PROFILE NOTE',1,1)")
    .run()
  const reference = { kind: 'person' as const, personRef: personReferenceChoice('person')!.personRef },
    human = await retainHumanMedia(bundle, reference),
    before = db.prepare('SELECT total_changes() n').get(),
    prepare = vi.spyOn(personal, 'prepare'),
    result = owner().read({ ref: source, revisionId: human.revision.id }),
    transcript = result.records.find((record) => record.text === mediaText)!
  expect(transcript).toMatchObject({
    basis: 'human_revision',
    humanTime: { origin: 'human', range: { startMs: 1100, endMs: 2300 }, nativeRange: { startMs: 1000, endMs: 2400 } },
    humanSpeaker: { origin: 'human', reference, originalSpeakerRef: 'opaque-model-speaker' },
    speakerReadability: { state: 'available' },
    edit: { humanSpeaker: { reference }, speakerReadability: { state: 'available' }, operations: ['media_time', 'speaker_reference'] }
  })
  expect(transcript.nativeRefs[0].location).toMatchObject({
    startMs: 1000,
    endMs: 2400,
    speakerRef: 'opaque-model-speaker',
    validationStatus: 'unverified'
  })
  expect(prepare.mock.calls.every(([sql]) => !/\bname\b|\bnote\b|voiceprint|centroid|INSERT|UPDATE/i.test(sql))).toBe(true)
  expect(JSON.stringify(result)).not.toMatch(/PRIVATE DISPLAY NAME|PRIVATE PROFILE NOTE/)
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
  personal.prepare("UPDATE people SET deleted_at=2 WHERE id='person'").run()
  const unavailable = owner()
    .read({ ref: source, revisionId: human.revision.id })
    .records.find((record) => record.text === mediaText)!
  expect(unavailable.humanSpeaker).toEqual(transcript.humanSpeaker)
  expect(unavailable.speakerReadability).toMatchObject({ state: 'unavailable' })
  vi.restoreAllMocks()
  closeProfileDb()
  const closed = owner()
    .read({ ref: source, revisionId: human.revision.id })
    .records.find((record) => record.text === mediaText)!
  expect(closed.speakerReadability.state).toBe('unknown')
  expect(closed.humanTime).toEqual(transcript.humanTime)
  expect(
    new MultimodalReader({ connection: db, vaultId }, 'other-person').listSpeakerReferenceChoices({
      ref: source,
      revisionId: human.revision.id,
      mediaRef: mediaTarget(human).mediaRef
    })
  ).toMatchObject({ state: 'restricted', choices: [] })
  expect(readFileSync(storedAssetPath(join(env.directory, 'vault', 'assets'), payloadHash(mediaBytes), 'wav'))).toEqual(mediaBytes)
  expect(new RepresentationStore({ connection: db, vaultId }).active()).toBeNull()
})
it('shows an explicitly authored human speaker label even if the original cue had no speaker, without opening the personal profile', async () => {
  const bundle = media(false),
    human = await retainHumanMedia(bundle, { kind: 'label', label: 'Explicit human label' }),
    transcript = owner()
      .read({ ref: source, revisionId: human.revision.id })
      .records.find((record) => record.text === mediaText)!
  expect(transcript.kinds).toContain('speaker')
  expect(transcript.humanSpeaker).toMatchObject({ originalSpeakerRef: null, reference: { kind: 'label', label: 'Explicit human label' } })
  expect(transcript.speakerReadability).toEqual({ state: 'not_applicable' })
  expect(transcript.nativeRefs[0].location).not.toHaveProperty('speakerRef')
  expect(existsSync(join(env.directory, 'profile'))).toBe(false)
})
it('rejects forged media targets, inconsistent selections and profile display data at the DTO boundary', () => {
  const bundle = media(),
    view = owner().read({ ref: source, revisionId: bundle.revision.id }),
    transcript = view.records.find((record) => record.text === mediaText)!,
    input = { ref: source, revisionId: bundle.revision.id, mediaRef: mediaTarget(bundle).mediaRef }
  expect(SpeakerReferenceChoicesInputSchema.safeParse({ ...input, mediaRef: transcript.edit!.anchor }).success).toBe(false)
  expect(SpeakerReferenceChoicesInputSchema.safeParse({ ...input, revisionId: uuidv7() }).success).toBe(false)
  expect(SpeakerReferenceChoicesInputSchema.safeParse({ ...input, ref: note }).success).toBe(false)
  for (const edit of [
    { ...transcript.edit!, operation: 'text_correct' },
    { ...transcript.edit!, mediaRef: transcript.edit!.anchor },
    { ...transcript.edit!, mediaRef: { ...input.mediaRef, location: { ...input.mediaRef.location, startMs: 1 } } }
  ])
    expect(MultimodalVerificationSchema.safeParse({ ...view, records: [{ ...transcript, edit }] }).success).toBe(false)
  expect(
    MultimodalVerificationSchema.safeParse({
      ...view,
      records: [{ ...transcript, humanSpeaker: { name: 'copied profile display name' } }]
    }).success
  ).toBe(false)
})
