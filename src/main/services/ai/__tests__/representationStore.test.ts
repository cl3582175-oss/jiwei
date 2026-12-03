import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { authorizePreviewRevision } from '../../knowledgeHealth/previewPolicy'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { v7 as uuidv7 } from 'uuid'
import { RepresentationStore, type ManifestInput } from '../representationStore'
import { requiresIndexCandidate } from '../../knowledgeHealth/ingestCandidate'
import { representationBundle } from './representationFixture'
import { backfillLexicalSearchFields, payloadHash, putDerivedPayload, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { qualifyProjection, qualifyUnit, structuralSpan } from '../representationEncoding'
import { serializeManifestMembership, storedManifestMembership, validateRagStorageUpgrade } from '../../../db/ragStorageIntegrity'
let conn: Database.Database
let store: RepresentationStore
const vaultId = 'fixture-vault'
const ref = (id = uuidv7()) => ({ vaultId, id })
const hash = payloadHash('fixture')
function openStorage(migrationsFolder: string) {
  conn = new Database(':memory:')
  conn.loadExtension(getLoadablePath())
  conn.pragma('foreign_keys=ON')
  registerPayloadFunctions(conn)
  migrate(drizzle(conn), { migrationsFolder })
  store = new RepresentationStore({ vaultId, connection: conn })
}
beforeEach(() => openStorage('resources/migrations'))
afterEach(() => {
  if (conn.open) conn.close()
})
function manifestInput(serializationVersion = 'v1', schemaHash = hash): ManifestInput {
  const lexical = uuidv7()
  conn
    .prepare(
      "INSERT INTO lexical_index_catalog(id,generation,schema_hash,serialization_version,state,created_at) VALUES(?,1,?,?,'building',1)"
    )
    .run(lexical, schemaHash, serializationVersion)
  return {
    id: ref(),
    baseManifest: null,
    roots: [],
    projectionEntries: [],
    lexicalEntries: [],
    lexicalBinding: { lexicalIndexId: lexical, generation: 1, schemaHash, serializationVersion, memberHash: payloadHash('[]') },
    vectorBinding: { state: 'vector_unavailable', reasonCode: 'NO_MODEL' },
    embeddingProfileId: null,
    compatibilityEpoch: null,
    strategyHash: hash,
    purpose: 'ingest'
  }
}
function revision(rootId: string): string {
  const id = uuidv7()
  conn
    .prepare(
      "INSERT INTO representation_revisions(id,root_type,root_id,origin,source_epoch,content_hash,author,reason,created_at,updated_at,availability) VALUES(?,'note',?,'machine',1,?,'machine','FIXTURE',1,1,'available')"
    )
    .run(id, rootId, hash)
  return id
}
describe('RepresentationStore on actual SQLite and sqlite-vec', () => {
  it('uses exactly the immutable SQL membership envelope including Unicode BINARY order', () => {
    const input = manifestInput()
    input.roots = ['😀', '\uE000', 'a'].map((entityId) => ({
      root: { vaultId, entityType: 'note' as const, entityId },
      revision: ref(revision(entityId))
    }))
    const stored = store.createManifest(input)
    expect(storedManifestMembership(conn, input.id.id)).toBe(
      serializeManifestMembership({
        lexicalBinding: input.lexicalBinding,
        vectorBinding: input.vectorBinding,
        roots: input.roots.map((r) => ({ rootType: r.root.entityType, rootId: r.root.entityId, revisionId: r.revision.id })),
        projections: [],
        lexical: []
      })
    )
    expect(stored.memberHash).toBe(payloadHash(storedManifestMembership(conn, input.id.id)))
    expect(() => conn.prepare("UPDATE index_manifests SET state='building' WHERE id=?").run(input.id.id)).toThrow()
  })
  it('rejects other-vault references and duplicate root revisions atomically', () => {
    const input = manifestInput(),
      root = { vaultId, entityType: 'note' as const, entityId: 'note' }
    input.roots = [
      { root, revision: ref(revision('note')) },
      { root, revision: ref(revision('note')) }
    ]
    expect(() => store.createManifest(input)).toThrow('DUPLICATE_MANIFEST_MEMBER')
    expect(conn.prepare('SELECT * FROM index_manifests').all()).toHaveLength(0)
    input.roots = [{ root, revision: { vaultId: 'other', id: input.roots[0].revision.id } }]
    expect(() => store.createManifest(input)).toThrow('CROSS_VAULT_REFERENCE')
  })
  it('freezes honest null-model reader context and pins idempotently', () => {
    const input = manifestInput(),
      manifest = store.createManifest(input),
      requestId = uuidv7()
    const reader = store.acquireReader(manifest.ref, {
      requestId,
      effectiveScopeRef: uuidv7(),
      scopeHash: hash,
      conversationId: null,
      projectId: null,
      purpose: 'generation',
      sink: { type: 'local' },
      retentionClass: 'source',
      policyEpoch: 1
    })
    expect(reader.context.effectiveEmbeddingProfileId).toBeNull()
    expect(reader.context.compatibilityEpoch).toBeNull()
    expect(Object.isFrozen(reader.context.vectorBinding)).toBe(true)
    expect(Object.isFrozen(reader.manifest.roots)).toBe(true)
    expect(store.pin(manifest.ref, 'reader', requestId)).toBe(reader.pinId)
    store.releasePin(manifest.ref, 'reader', requestId)
    store.releasePin(manifest.ref, 'reader', requestId)
    expect(conn.prepare("SELECT * FROM index_pins WHERE owner_type='reader'").all()).toHaveLength(0)
    expect(conn.prepare("SELECT * FROM index_pins WHERE owner_type='candidate'").all()).toHaveLength(1)
  })
})

import type { RevisionBundle, ActivationRequest } from '../representationStore'
import { purgeDerivedScope } from '../../../db/vectorIndexes'
function bundle(): RevisionBundle {
  return representationBundle(conn, vaultId)
}
function storeBundle(input: RevisionBundle) {
  store.writeRevision(input)
  const manifest = manifestInput()
  manifest.roots = [{ root: input.sourceIR.rootRef, revision: input.revision }]
  const stored = store.createManifest(manifest)
  const reader = store.acquireReader(stored.ref, {
    requestId: uuidv7(),
    effectiveScopeRef: uuidv7(),
    scopeHash: hash,
    conversationId: null,
    projectId: null,
    purpose: 'generation',
    sink: { type: 'local' },
    retentionClass: 'source',
    policyEpoch: 1
  })
  return { manifest: stored, reader }
}
function activation(manifest: ReturnType<RepresentationStore['getManifest']>): ActivationRequest {
  return {
    publication: ref(),
    manifest: manifest.ref,
    expectedActive: store.active(),
    proof: {
      memberHash: manifest.memberHash,
      strategyHash: hash,
      permissionHash: hash,
      policyEpoch: 1,
      sourceEpochs: manifest.roots.map((r) => ({ revisionId: r.revisionId, epoch: 1 }))
    },
    actor: 'fixture',
    reasonCode: 'SOURCE_INGEST',
    gateRun: null,
    preview: null,
    rollbackOf: null
  }
}
describe('complete revision persistence and publication', () => {
  it.each([{ headerOverride: false }, { textOverride: '' }])(
    'refuses machine output claiming explicit human table decisions %j',
    (decision) => {
      const input = bundle()
      input.sourceIR.nodes[0].cell = {
        address: 'A1',
        formula: null,
        cachedValue: 0,
        display: null,
        declaredUnit: null,
        mergeRange: null,
        ...decision
      }
      expect(() => store.writeRevision(input)).toThrow('CORRECTION_REQUIRES_HUMAN_REVISION')
      expect(conn.prepare('SELECT * FROM representation_revisions').all()).toEqual([])
      expect(conn.prepare('SELECT * FROM derived_payloads').all()).toEqual([])
    }
  )
  it('roundtrips lossless SourceIR, raw bytes, native mapping and SemanticUnit body without mutating originals', () => {
    const input = bundle(),
      { reader } = storeBundle(input)
    const read = store.readRevision(reader.context, input.revision, input.scope)
    expect(read.sourceIR).toEqual(input.sourceIR)
    expect(read.artifactBytes).toEqual(input.artifactBytes)
    expect(read.units[0].unit).toEqual(input.units[0].unit)
    expect(read.units[0].text).toBe('完整正文')
    expect(store.nativeMapping(reader.context, input.sourceIR.rootRef, 'block', 'native-block')[0].unitId).toBe(input.sourceIR.nodes[0].id)
    expect(conn.prepare('SELECT text FROM blocks WHERE id=?').get('native-block')).toEqual({ text: 'unchanged original' })
    expect(() => conn.prepare('UPDATE representation_revisions SET content_hash=? WHERE id=?').run(hash, input.revision.id)).toThrow()
  })
  it('rolls back invalid native mapping and rejects modified body, raw bytes and cross-root spans', () => {
    const input = bundle()
    input.nativeMappings[0].id = 'missing'
    expect(() => store.writeRevision(input)).toThrow('NATIVE_OWNER_MISMATCH')
    expect(conn.prepare('SELECT * FROM representation_revisions').all()).toHaveLength(0)
    expect(conn.prepare('SELECT * FROM derived_payloads').all()).toHaveLength(0)
    input.nativeMappings[0].id = 'native-block'
    input.units[0].text = 'tampered'
    expect(() => store.writeRevision(input)).toThrow('UNIT_BODY_OR_REVISION_MISMATCH')
    input.units[0].text = '完整正文'
    input.artifactBytes = Buffer.from('changed raw')
    expect(() => store.writeRevision(input)).toThrow('ARTIFACT_HASH_MISMATCH')
    input.artifactBytes = Buffer.from('immutable raw parser bytes')
    input.sourceIR.nodes[0].nativeRefs[0].rootRef = { vaultId: 'foreign', entityType: 'note', entityId: 'native-note' }
    expect(() => store.writeRevision(input)).toThrow()
  })
  it('does not let pins retain erased bodies or revive old artifact sidecars', () => {
    const input = bundle(),
      { reader } = storeBundle(input)
    const old = conn.prepare('SELECT source_ir_payload_id FROM parser_artifacts').get() as { source_ir_payload_id: string }
    purgeDerivedScope(conn, input.scope)
    const read = store.readRevision(reader.context, input.revision, input.scope)
    expect(read.sourceIR).toBeNull()
    expect(read.artifactBytes).toBeNull()
    expect(read.units).toHaveLength(0)
    expect(read.availability).toBe('unavailable')
    expect(conn.prepare('SELECT * FROM index_pins').all()).toHaveLength(2)
    expect(() => conn.prepare('UPDATE parser_artifacts SET source_ir_payload_id=?').run(old.source_ir_payload_id)).toThrow()
  })
  it('publishes with CAS, audit and active pin atomically while old reader remains frozen', () => {
    const input = bundle(),
      first = storeBundle(input),
      request = activation(first.manifest)
    expect(() => store.activate(request, { validate: () => false })).toThrow('ACTIVATION_DENIED')
    expect(store.active()).toBeNull()
    const active = store.activate(request, { validate: () => true })
    expect(store.activate(request, { validate: () => true })).toEqual(active)
    const secondInput = manifestInput()
    secondInput.baseManifest = first.manifest.ref
    secondInput.roots = [{ root: input.sourceIR.rootRef, revision: input.revision }]
    const second = store.createManifest(secondInput),
      secondRequest = activation(second)
    expect(() => store.activate({ ...secondRequest, expectedActive: null }, { validate: () => true })).toThrow('ACTIVE_CAS_CONFLICT')
    store.activate(secondRequest, { validate: () => true })
    expect(first.reader.context.manifestId).toBe(first.manifest.ref.id)
    expect(store.readRevision(first.reader.context, input.revision, input.scope).units[0].text).toBe('完整正文')
    expect(store.active()?.sequence).toBe(2)
    expect(conn.prepare('SELECT * FROM index_publications').all()).toHaveLength(2)
    expect(conn.prepare("SELECT * FROM index_pins WHERE owner_type='active'").all()).toHaveLength(1)
  })
})

describe('portable scoped storage and SQL binding guards', () => {
  it('requalifies a copied DB into its trusted new vault without changing native field data', () => {
    const input = bundle(),
      { manifest } = storeBundle(input)
    const copy = new Database(conn.serialize())
    registerPayloadFunctions(copy)
    copy.loadExtension(getLoadablePath())
    copy.pragma('foreign_keys=ON')
    try {
      const copied = new RepresentationStore({ vaultId: 'copied-vault', connection: copy })
      const reader = copied.acquireReader(
        { vaultId: 'copied-vault', id: manifest.ref.id },
        {
          requestId: uuidv7(),
          effectiveScopeRef: uuidv7(),
          scopeHash: hash,
          conversationId: null,
          projectId: null,
          purpose: 'generation',
          sink: { type: 'local' },
          retentionClass: 'source',
          policyEpoch: 1
        }
      )
      const result = copied.readRevision(reader.context, { vaultId: 'copied-vault', id: input.revision.id }, input.scope)
      expect(result.sourceIR?.rootRef.vaultId).toBe('copied-vault')
      expect(result.sourceIR?.nodes[0].nativeRefs[0].rootRef.vaultId).toBe('copied-vault')
      expect(result.sourceIR?.nodes[0].field).toEqual(input.sourceIR.nodes[0].field)
      expect(result.artifactBytes).toEqual(input.artifactBytes)
      expect(() => copied.readRevision(reader.context, input.revision, input.scope)).toThrow('CROSS_VAULT_REFERENCE')
    } finally {
      copy.close()
    }
  })
  it('accepts a real configured profile with unknown epoch only for vector-unavailable bindings', () => {
    const { profileId } = profile()
    const input = manifestInput()
    input.embeddingProfileId = profileId
    expect(store.createManifest(input).embeddingProfileId).toBe(profileId)
    const invalid = manifestInput()
    invalid.compatibilityEpoch = uuidv7()
    expect(() => store.createManifest(invalid)).toThrow('MANIFEST_MODEL_BINDING_MISMATCH')
    expect(() =>
      conn
        .prepare(
          "INSERT INTO index_manifests(id,member_hash,compatibility_epoch,lexical_binding,vector_binding,strategy_hash,purpose,state,created_at) VALUES(?,?,?,'{}','{\"state\":\"vector_unavailable\"}',?,'ingest','building',1)"
        )
        .run(uuidv7(), hash, uuidv7(), hash)
    ).toThrow()
  })
  it('requires a policy validator, rejects exceptions and health-correction ingest masquerading', () => {
    const input = bundle()
    input.origin = 'human'
    input.units[0].unit.basis = 'human'
    input.sourceIR.nodes[0].nativeRefs[0].view = 'corrected'
    const { manifest } = storeBundle(input),
      request = activation(manifest)
    expect(() => store.activate(request, { validate: () => true })).toThrow('CORRECTION_CANNOT_ACTIVATE_AS_INGEST')
    expect(store.active()).toBeNull()
    expect(conn.prepare('SELECT * FROM index_publications').all()).toHaveLength(0)
  })
})

function profile(): { profileId: string; epochId: string } {
  const profileId = uuidv7(),
    epochId = uuidv7()
  const frozen = JSON.stringify({
    id: profileId,
    model: { mode: 'local', artifactHash: hash, modelId: 'fixture' },
    adapter: 'fixture',
    adapterVersion: 'v1',
    normalizationVersion: 'v1',
    serializationVersion: 'v1',
    queryInstruction: '',
    documentInstruction: '',
    titleTemplate: '',
    contextTemplate: '',
    tokenizer: { id: 'fixture', version: 'v1', artifactHash: null, specialTokenRules: 'fixture' },
    maxInputTokens: { state: 'known', value: 512 },
    outputDimension: 2,
    distanceMetric: 'cosine',
    normalize: true,
    mrl: { enabled: false }
  })
  conn
    .prepare('INSERT INTO embedding_profiles(id,profile,profile_hash,output_dimension,distance_metric,created_at) VALUES(?,?,?,2,?,1)')
    .run(profileId, frozen, payloadHash(frozen), 'cosine')
  conn
    .prepare(
      "INSERT INTO embedding_compatibility_epochs(id,profile_id,policy_version,epoch,served_identity,state,reason_code,created_at) VALUES(?,?,'fixture',1,'{}','verified','FIXTURE',1)"
    )
    .run(epochId, profileId)
  return { profileId, epochId }
}

import { createPhysicalIndex } from '../../../db/vectorIndexes'
import { backfillLegacyRepresentations } from '../../../db/legacyRepresentationBackfill'
function withProjection(input: RevisionBundle, profileId: string): void {
  const actualInput = Buffer.from('the complete model input including its untruncated tail')
  input.projections = [
    {
      projection: {
        projectionId: uuidv7(),
        semanticUnitId: input.units[0].unit.unitId,
        revisionId: input.revision.id,
        orderedSourceSpans: input.units[0].unit.orderedSpans,
        contextRefs: [],
        profileId,
        serializationVersion: 'v1',
        actualInputHash: payloadHash(actualInput),
        tokenMeasurement: { state: 'unknown', reasonCode: 'TOKENIZER_NOT_RUN' },
        coverageState: 'unknown',
        indexState: 'pending',
        reasonCode: 'NOT_INDEXED'
      },
      actualInput,
      representationContextHash: hash
    }
  ]
}
describe('projection privacy, generations and legacy limits', () => {
  function scoreEvidence(input: RevisionBundle) {
    input.recipeId = uuidv7()
    const unit = input.units[0].unit,
      native = unit.orderedSpans[0]
    unit.basis = 'semantic'
    unit.boundaryEvidence = {
      version: 'logical-boundaries-v1',
      recipeId: input.recipeId,
      sourceUnitIds: [unit.unitId],
      semantic: {
        state: 'suggested',
        policyRef: {
          policyHash: hash,
          sourceFamily: 'native_note',
          profileId: uuidv7(),
          profileHash: hash,
          datasetVersionId: uuidv7(),
          collectionHash: hash,
          labelManifestHash: hash,
          segmentationHash: hash
        },
        decisions: [
          {
            left: {
              spans: [{ ...native, textRange: { start: 0, end: 2, rangeHash: payloadHash('完整') } }],
              actualInputHash: hash,
              tokens: 2
            },
            right: {
              spans: [{ ...native, textRange: { start: 2, end: 4, rangeHash: payloadHash('正文') } }],
              actualInputHash: hash,
              tokens: 2
            },
            similarity: 0.1,
            proposal: 'split',
            action: 'split',
            manualConstraintRefs: []
          }
        ]
      }
    }
  }
  it('roundtrips exact source-bound model decision evidence without leaking the vault namespace into its stored unit payload', () => {
    const input = bundle()
    scoreEvidence(input)
    const { reader } = storeBundle(input),
      row = conn.prepare('SELECT p.bytes FROM retrieval_chunk_revisions c JOIN derived_payloads p ON p.id=c.aux_payload_id').get() as {
        bytes: Buffer
      },
      stored = JSON.parse(row.bytes.toString())
    expect(stored.unit.boundaryEvidence.semantic.decisions[0].left.spans[0].rootRef.vaultId).toBe('')
    const reopened = new RepresentationStore({ vaultId, connection: conn }),
      read = reopened.readRevision(reader.context, input.revision, input.scope)
    expect(read.units[0].unit.boundaryEvidence).toEqual(input.units[0].unit.boundaryEvidence)
  })
  it('rejects a forged model-decision window hash before any representation body is persisted', () => {
    const input = bundle()
    scoreEvidence(input)
    const semantic = input.units[0].unit.boundaryEvidence!.semantic
    if (semantic.state !== 'suggested') throw new Error('expected model decision fixture')
    semantic.decisions[0].left.spans[0].textRange!.rangeHash = 'f'.repeat(64)
    expect(() => store.writeRevision(input)).toThrow('SOURCE_TEXT_RANGE_HASH_MISMATCH')
    expect(conn.prepare('SELECT count(*) AS n FROM representation_revisions').get()).toEqual({ n: 0 })
    expect(conn.prepare('SELECT count(*) AS n FROM derived_payloads').get()).toEqual({ n: 0 })
  })
  it('rejects a forged model-decision window in independently supplied persisted metadata on read', () => {
    const input = bundle()
    scoreEvidence(input)
    const { reader } = storeBundle(input),
      unit = structuredClone(input.units[0].unit),
      original = conn.prepare('SELECT * FROM retrieval_chunk_revisions').get() as Record<string, string | number | null>,
      semantic = unit.boundaryEvidence!.semantic
    if (semantic.state !== 'suggested') throw new Error('expected model decision fixture')
    unit.unitId = uuidv7()
    semantic.decisions[0].right.spans[0].textRange!.rangeHash = 'f'.repeat(64)
    const row = {
        ...original,
        id: uuidv7(),
        logical_unit_id: unit.unitId,
        aux_payload_id: putDerivedPayload(
          conn,
          input.scope,
          Buffer.from(JSON.stringify({ serializationVersion: 'semantic-unit-v1', unit: qualifyUnit(unit, '') }))
        )
      },
      columns = Object.keys(row)
    conn
      .prepare(
        `INSERT INTO retrieval_chunk_revisions(${columns.map((column) => `"${column}"`).join(',')}) VALUES(${columns.map(() => '?').join(',')})`
      )
      .run(...columns.map((column) => row[column as keyof typeof row]))
    expect(() => store.readRevision(reader.context, input.revision, input.scope)).toThrow('SOURCE_TEXT_RANGE_HASH_MISMATCH')
  })
  it('roundtrips a canonical projection subrange through SQLite and safe reopen without changing its native anchor', () => {
    const input = bundle(),
      { profileId } = profile()
    withProjection(input, profileId)
    const native = input.units[0].unit.orderedSpans[0],
      textRange = { start: 2, end: 4, rangeHash: payloadHash('正文') }
    input.projections[0].projection.orderedSourceSpans = [{ ...native, textRange }]
    input.projections[0].actualInput = Buffer.from('正文')
    input.projections[0].projection.actualInputHash = payloadHash('正文')
    const { reader } = storeBundle(input)
    expect(() => new RepresentationStore({ vaultId, connection: conn })).not.toThrow()
    const read = store.readRevision(reader.context, input.revision, input.scope)
    expect(read.projections[0].orderedSourceSpans[0]).toMatchObject({ textRange, location: native.location })
    const metadata = conn.prepare('SELECT ordered_source_spans FROM retrieval_projections').get() as { ordered_source_spans: string }
    expect(JSON.parse(metadata.ordered_source_spans)[0].textRange).toEqual(textRange)
    expect(metadata.ordered_source_spans).not.toContain('正文')
  })
  it('rejects a forged canonical range hash before persisting any revision or projection body', () => {
    const input = bundle(),
      { profileId } = profile()
    withProjection(input, profileId)
    input.projections[0].projection.orderedSourceSpans = [
      { ...input.units[0].unit.orderedSpans[0], textRange: { start: 2, end: 4, rangeHash: 'f'.repeat(64) } }
    ]
    expect(() => store.writeRevision(input)).toThrow('SOURCE_TEXT_RANGE_HASH_MISMATCH')
    expect(conn.prepare('SELECT * FROM representation_revisions').all()).toHaveLength(0)
    expect(conn.prepare('SELECT * FROM derived_payloads').all()).toHaveLength(0)
  })
  it('rejects support-group members outside the source revision before any representation write', () => {
    const input = bundle(),
      { profileId } = profile()
    withProjection(input, profileId)
    input.projections[0].projection.supportGroup = { id: uuidv7(), semanticUnitIds: [input.units[0].unit.unitId, uuidv7()] }
    expect(() => store.writeRevision(input)).toThrow('PROJECTION_SUPPORT_GROUP_INVALID')
    expect(conn.prepare('SELECT * FROM representation_revisions').all()).toHaveLength(0)
    expect(conn.prepare('SELECT * FROM derived_payloads').all()).toHaveLength(0)
  })
  it.each(['canonical-range', 'support-group'] as const)(
    'revalidates canonical hashes and support groups in persisted metadata: %s',
    (fault) => {
      const input = bundle(),
        { profileId } = profile()
      withProjection(input, profileId)
      const { reader } = storeBundle(input),
        original = conn.prepare('SELECT * FROM retrieval_projections').get() as Record<string, string | number | null>,
        badSpan = {
          ...input.units[0].unit.orderedSpans[0],
          textRange: { start: 2, end: 4, rangeHash: fault === 'canonical-range' ? 'f'.repeat(64) : payloadHash('正文') }
        },
        bad = {
          ...input.projections[0].projection,
          projectionId: uuidv7(),
          orderedSourceSpans: [badSpan],
          ...(fault === 'support-group' ? { supportGroup: { id: uuidv7(), semanticUnitIds: [input.units[0].unit.unitId, uuidv7()] } } : {})
        },
        metadata = JSON.stringify({ serializationVersion: 'projection-json-v1', projection: qualifyProjection(bad, '') })
      // An independently supplied old/imported record can be structurally valid
      // without having passed the current writer. Do not trust its range hash.
      const row: Record<string, string | number | null> = {
        ...original,
        id: bad.projectionId,
        ordered_source_spans: JSON.stringify([structuralSpan(badSpan)]),
        metadata_payload_id: putDerivedPayload(conn, input.scope, Buffer.from(metadata), 1),
        metadata_hash: payloadHash(metadata)
      }
      const columns = Object.keys(row)
      conn
        .prepare(
          `INSERT INTO retrieval_projections(${columns.map((name) => `"${name}"`).join(',')}) VALUES(${columns.map(() => '?').join(',')})`
        )
        .run(...columns.map((name) => row[name]))
      expect(() => store.readRevision(reader.context, input.revision, input.scope)).toThrow(
        fault === 'canonical-range' ? 'SOURCE_TEXT_RANGE_HASH_MISMATCH' : 'PROJECTION_SUPPORT_GROUP_INVALID'
      )
    }
  )
  it('preserves private locators losslessly only in scoped payloads and purges them despite pins', () => {
    const input = bundle(),
      { profileId } = profile()
    const span = input.sourceIR.nodes[0].nativeRefs[0]
    span.location = {
      kind: 'text',
      start: 0,
      end: 4,
      precision: 'exact',
      revisionId: input.revision.id,
      validationStatus: 'verified',
      quote: 'PRIVATE_QUOTE',
      prefix: 'PRIVATE_PREFIX',
      suffix: 'PRIVATE_SUFFIX',
      chapterPath: ['PRIVATE_CHAPTER']
    }
    input.nativeMappings = []
    withProjection(input, profileId)
    const { reader } = storeBundle(input)
    expect(store.readRevision(reader.context, input.revision, input.scope).projections).toEqual(input.projections.map((p) => p.projection))
    for (const table of ['retrieval_chunk_revisions', 'retrieval_projections', 'source_content_inventory'])
      expect(JSON.stringify(conn.prepare(`SELECT * FROM ${table}`).all())).not.toContain('PRIVATE_')
    const retained = JSON.stringify(conn.prepare('SELECT bytes FROM derived_payloads').all())
    expect(retained).not.toBe('[]')
    purgeDerivedScope(conn, input.scope)
    expect(conn.prepare('SELECT * FROM derived_payloads').all()).toHaveLength(0)
    expect(store.readRevision(reader.context, input.revision, input.scope).projections).toEqual([])
    expect(conn.prepare('SELECT availability FROM retrieval_projections').get()).toEqual({ availability: 'unavailable' })
  })
  it('keeps same projection members in independent physical generations and exact reader bindings', () => {
    const input = bundle(),
      { profileId, epochId } = profile()
    withProjection(input, profileId)
    store.writeRevision(input)
    const secondEpoch = uuidv7()
    conn
      .prepare(
        "INSERT INTO embedding_compatibility_epochs(id,profile_id,policy_version,epoch,served_identity,state,reason_code,created_at) VALUES(?,?,'fixture',2,'{}','verified','FIXTURE',1)"
      )
      .run(secondEpoch, profileId)
    const catalogs = [
      createPhysicalIndex(conn, profileId, epochId, 1),
      createPhysicalIndex(conn, profileId, epochId, 2),
      createPhysicalIndex(conn, profileId, secondEpoch, 1)
    ]
    const manifests = catalogs.map((c) => {
      const entryId = uuidv7(),
        p = input.projections[0].projection
      conn.prepare(`INSERT INTO ${c.table_name}(rowid,embedding) VALUES(1,?)`).run(Buffer.from(new Float32Array([1, 0]).buffer))
      conn
        .prepare(
          "INSERT INTO index_revision_entries(id,projection_id,chunk_revision_id,embedding_profile_id,compatibility_epoch,physical_index_id,actual_input_hash,vec_rowid,state,created_at) VALUES(?,?,?,?,?,?,?,1,'ready',1)"
        )
        .run(entryId, p.projectionId, input.units[0].chunkId, profileId, c.compatibility_epoch, c.id, p.actualInputHash)
      const manifest = manifestInput()
      manifest.roots = [{ root: input.sourceIR.rootRef, revision: input.revision }]
      manifest.embeddingProfileId = profileId
      manifest.compatibilityEpoch = c.compatibility_epoch
      manifest.projectionEntries = [ref(entryId)]
      manifest.vectorBinding = {
        state: 'available',
        profileId,
        compatibilityEpoch: c.compatibility_epoch,
        physicalIndexId: c.id,
        generation: c.generation,
        schemaHash: c.schema_hash,
        memberHash: payloadHash(JSON.stringify([entryId]))
      }
      return manifest
    })
    const first = store.createManifest(manifests[0]),
      firstActivation = activation(first)
    store.activate(firstActivation, { validate: () => true })
    const reader = store.acquireReader(first.ref, {
      requestId: uuidv7(),
      effectiveScopeRef: uuidv7(),
      scopeHash: hash,
      conversationId: null,
      projectId: null,
      purpose: 'generation',
      sink: { type: 'local' },
      retentionClass: 'source',
      policyEpoch: 1
    })
    manifests[1].baseManifest = first.ref
    const second = store.createManifest(manifests[1])
    manifests[2].baseManifest = second.ref
    const third = store.createManifest(manifests[2])
    expect(third.compatibilityEpoch).toBe(secondEpoch)
    store.activate(activation(second), { validate: () => true })
    expect(reader.context.vectorBinding).toEqual(manifests[0].vectorBinding)
    expect(store.getManifest(second.ref).vectorBinding).toEqual(manifests[1].vectorBinding)
    expect(conn.prepare('SELECT * FROM index_revision_entries').all()).toHaveLength(3)
    expect(
      (conn.prepare("SELECT physical_index_id FROM index_pins WHERE owner_type='reader'").get() as { physical_index_id: string })
        .physical_index_id
    ).toBe(catalogs[0].id)
    purgeDerivedScope(conn, input.scope)
    for (const c of catalogs) expect(conn.prepare(`SELECT rowid FROM ${c.table_name}`).all()).toHaveLength(0)
  })
  it('legacy compatibility reads current captured text but never manufactures historical SourceIR', () => {
    bundle() // native originals only, no new representation yet
    conn
      .prepare(
        "INSERT INTO chunks(owner_type,owner_id,parent_type,parent_id,hash,model,created_at) VALUES('block','native-block','note','native-note',?,'unknown',1)"
      )
      .run(hash)
    backfillLegacyRepresentations(conn)
    const row = conn.prepare("SELECT id FROM representation_revisions WHERE origin='legacy'").get() as { id: string }
    const input = manifestInput()
    input.roots = [{ root: { vaultId, entityType: 'note', entityId: 'native-note' }, revision: ref(row.id) }]
    const m = store.createManifest(input),
      reader = store.acquireReader(m.ref, {
        requestId: uuidv7(),
        effectiveScopeRef: uuidv7(),
        scopeHash: hash,
        conversationId: null,
        projectId: null,
        purpose: 'generation',
        sink: { type: 'local' },
        retentionClass: 'source',
        policyEpoch: 1
      })
    const scope = { rootType: 'note' as const, rootId: 'native-note', lifecycle: 'legacy-durable' }
    const result = store.readRevision(reader.context, ref(row.id), scope)
    expect(result.legacy).toBe(true)
    expect(result.sourceIR).toBeNull()
    expect(result.artifactBytes).toBeNull()
    const chunk = store.readCompatibilityChunk(reader.context, { vaultId, legacyChunkId: '1' }, scope)
    expect(chunk.text).toBe('unchanged original')
    expect(chunk.provenance).toBe('legacy_current_only')
    expect(chunk.historicalOriginalAvailable).toBe(false)
    expect(conn.prepare('SELECT * FROM active_index').all()).toHaveLength(0)
  })
})

describe('revision history and preview transactions', () => {
  it('keeps old revision and native mapping readable after a new immutable revision is published', () => {
    const original = bundle(),
      first = storeBundle(original)
    store.activate(activation(first.manifest), { validate: () => true })
    const next = bundle()
    next.parentRevision = original.revision
    next.sourceEpoch = 2
    next.sourceIR.nodes[0].text = '新版完整正文'
    next.units[0].text = '新版完整正文'
    next.units[0].contentHash = payloadHash(next.units[0].text)
    store.writeRevision(next)
    const candidate = manifestInput()
    candidate.baseManifest = first.manifest.ref
    candidate.roots = [{ root: next.sourceIR.rootRef, revision: next.revision }]
    const second = store.createManifest(candidate),
      req = activation(second)
    req.proof.sourceEpochs[0].epoch = 2
    store.activate(req, { validate: () => true })
    expect(store.readRevision(first.reader.context, original.revision, original.scope).units[0].text).toBe('完整正文')
    expect(() => store.readRevision(first.reader.context, next.revision, next.scope)).toThrow('REVISION_OUTSIDE_MANIFEST')
    expect(conn.prepare('SELECT * FROM representation_revisions').all()).toHaveLength(2)
    expect(
      conn.prepare("SELECT * FROM representation_units WHERE json_extract(legacy_identity,'$.nativeMappings[0].id')='native-block'").all()
    ).toHaveLength(2)
    expect(conn.prepare('SELECT text FROM blocks').get()).toEqual({ text: 'unchanged original' })
  })
  it('rolls back preview consumption on validator error and consumes once on success', () => {
    const m = store.createManifest(manifestInput()),
      req = activation(m),
      previewId = uuidv7(),
      now = Date.now()
    conn
      .prepare(
        "INSERT INTO change_previews(id,action,content_hash,permission_hash,config_hash,expires_at,availability,created_at) VALUES(?,'publish',?,?,?,?, 'available',?)"
      )
      .run(previewId, m.memberHash, hash, hash, now + 600000, now)
    req.preview = ref(previewId)
    expect(() =>
      store.activate(req, {
        validate: () => {
          throw new Error('CURRENT_POLICY_DENIED')
        }
      })
    ).toThrow('CURRENT_POLICY_DENIED')
    expect(conn.prepare('SELECT consumed_at FROM change_previews').get()).toEqual({ consumed_at: null })
    expect(store.active()).toBeNull()
    store.activate(req, { validate: () => true })
    expect((conn.prepare('SELECT consumed_at FROM change_previews').get() as { consumed_at: number }).consumed_at).toBeGreaterThanOrEqual(
      now
    )
    expect(store.activate(req, { validate: () => true }).sequence).toBe(1)
    expect(conn.prepare('SELECT * FROM index_publications').all()).toHaveLength(1)
    expect(() => store.activate({ ...req, proof: { ...req.proof, memberHash: payloadHash('wrong') } }, { validate: () => true })).toThrow(
      'PUBLICATION_IDEMPOTENCY_CONFLICT'
    )
  })
  it('rejects expired previews and health publication without a persisted matching pass', () => {
    const i = manifestInput()
    i.purpose = 'health_correction'
    const m = store.createManifest(i),
      req = activation(m)
    expect(() => store.activate(req, { validate: () => true })).toThrow('HEALTH_GATE_REQUIRED')
    expect(store.active()).toBeNull()
    const ingest = store.createManifest(manifestInput()),
      r = activation(ingest),
      id = uuidv7()
    conn
      .prepare(
        "INSERT INTO change_previews(id,action,content_hash,permission_hash,config_hash,expires_at,availability,created_at) VALUES(?,'publish',?,?,?,600001,'available',1)"
      )
      .run(id, ingest.memberHash, hash, hash)
    r.preview = ref(id)
    expect(() => store.activate(r, { validate: () => true })).toThrow('PREVIEW_STALE_OR_CONSUMED')
    expect(store.active()).toBeNull()
  })
})

describe('immutable sidecar ownership and terminal lifecycle', () => {
  it('rejects SQL sidecar cross-root attachment and declared hash mismatch', () => {
    const input = bundle()
    storeBundle(input)
    const other = revision('other-root')
    const columns = (conn.pragma('table_info(parser_artifacts)') as { name: string }[]).map((c) => c.name)
    const copy = (targetRevision: string, irHash: string) =>
      conn
        .prepare(
          `INSERT INTO parser_artifacts(${columns.join(',')}) SELECT ${columns.map((c) => (c === 'id' || c === 'revision_id' || c === 'source_ir_hash' ? '?' : c)).join(',')} FROM parser_artifacts LIMIT 1`
        )
        .run(uuidv7(), targetRevision, irHash)
    const row = conn.prepare('SELECT source_ir_hash FROM parser_artifacts').get() as { source_ir_hash: string }
    expect(() => copy(other, row.source_ir_hash)).toThrow()
    expect(() => copy(input.revision.id, payloadHash('modified IR'))).toThrow()
    expect(conn.prepare('SELECT * FROM parser_artifacts').all()).toHaveLength(1)
  })
  it('releases terminal candidate pins idempotently but preserves reader pins and sealed content', () => {
    const m = store.createManifest(manifestInput())
    store.pin(m.ref, 'reader', 'running-reader')
    expect(() => store.releaseCandidatePin(m.ref)).toThrow('CANDIDATE_STILL_LIVE')
    conn.prepare("UPDATE index_manifests SET state='failed' WHERE id=?").run(m.ref.id)
    store.releaseCandidatePin(m.ref)
    store.releaseCandidatePin(m.ref)
    expect(conn.prepare("SELECT * FROM index_pins WHERE owner_type='reader'").all()).toHaveLength(1)
    expect(conn.prepare("SELECT * FROM index_pins WHERE owner_type='candidate'").all()).toHaveLength(0)
    expect(() => conn.prepare("UPDATE index_manifests SET state='building' WHERE id=?").run(m.ref.id)).toThrow()
  })
  it('rolls back through CAS and records a new immutable publication without retargeting existing readers', () => {
    const first = store.createManifest(manifestInput())
    store.activate(activation(first), { validate: () => true })
    const input = manifestInput()
    input.baseManifest = first.ref
    const second = store.createManifest(input),
      secondRequest = activation(second)
    store.activate(secondRequest, { validate: () => true })
    const rollback = activation(store.getManifest(first.ref))
    rollback.rollbackOf = secondRequest.publication
    rollback.reasonCode = 'ROLLBACK'
    expect(store.activate(rollback, { validate: () => true }).sequence).toBe(3)
    expect(store.active()?.manifest.id).toBe(first.ref.id)
    expect(conn.prepare('SELECT * FROM index_publications').all()).toHaveLength(3)
  })
  it('resolves any prior serving generation through the contiguous immutable publication sequence', () => {
    const first = store.createManifest(manifestInput())
    store.activate(activation(first), { validate: () => true })
    let latestPublication = ref()
    for (let i = 0; i < 2; i++) {
      const next = store.createManifest({ ...manifestInput(), baseManifest: store.active()!.manifest }),
        request = activation(next)
      latestPublication = request.publication
      store.activate(request, { validate: () => true })
    }
    expect(store.rollbackProvenance(first.ref).publication).toEqual(latestPublication)
    const rollback = activation(store.getManifest(first.ref))
    rollback.rollbackOf = latestPublication
    expect(store.activate(rollback, { validate: () => true }).sequence).toBe(4)
    expect(store.active()!.manifest.id).toBe(first.ref.id)
  })
  it('refuses a historical target if its real serving chain contains an unavailable audit', () => {
    const first = store.createManifest(manifestInput()),
      firstRequest = activation(first)
    store.activate(firstRequest, { validate: () => true })
    const second = store.createManifest({ ...manifestInput(), baseManifest: first.ref }),
      secondRequest = activation(second)
    store.activate(secondRequest, { validate: () => true })
    const third = store.createManifest({ ...manifestInput(), baseManifest: second.ref }),
      thirdRequest = activation(third)
    store.activate(thirdRequest, { validate: () => true })
    conn.prepare("UPDATE index_publications SET availability='unavailable' WHERE id=?").run(secondRequest.publication.id)
    const rollback = activation(store.getManifest(first.ref)),
      active = store.active()
    rollback.rollbackOf = thirdRequest.publication
    expect(() => store.activate(rollback, { validate: () => true })).toThrow('ROLLBACK_PUBLICATION_MISMATCH')
    expect(store.active()).toEqual(active)
    expect(conn.prepare('SELECT count(*) n FROM index_publications').get()).toEqual({ n: 3 })
  })
  it('does not accept an earlier publication flag in place of the actual current serving audit', () => {
    const first = store.createManifest(manifestInput()),
      firstRequest = activation(first)
    store.activate(firstRequest, { validate: () => true })
    const second = store.createManifest({ ...manifestInput(), baseManifest: first.ref })
    store.activate(activation(second), { validate: () => true })
    const rollback = activation(store.getManifest(first.ref))
    rollback.rollbackOf = firstRequest.publication
    expect(() => store.activate(rollback, { validate: () => true })).toThrow('ROLLBACK_PUBLICATION_MISMATCH')
    expect(store.active()!.manifest.id).toBe(second.ref.id)
  })
})

describe('native split identity', () => {
  it('returns all ordered native matches within the selected revision and never falls back to an earlier revision', () => {
    const input = bundle(),
      second = structuredClone(input.sourceIR.nodes[0])
    second.id = uuidv7()
    second.order = 1
    second.nativeRefs[0].unitId = second.id
    input.sourceIR.nodes.push(second)
    input.nativeMappings.push({ nodeId: second.id, type: 'block', id: 'native-block' })
    const first = storeBundle(input)
    expect(store.nativeMapping(first.reader.context, input.sourceIR.rootRef, 'block', 'native-block').map((m) => m.unitId)).toEqual(
      input.sourceIR.nodes.map((n) => n.id)
    )
    const next = bundle()
    next.parentRevision = input.revision
    next.nativeMappings = []
    const newer = storeBundle(next)
    expect(store.nativeMapping(newer.reader.context, next.sourceIR.rootRef, 'block', 'native-block')).toEqual([])
  })
})

function fixtureRow(table: string, values: Record<string, unknown>): string {
  const row = { id: uuidv7(), created_at: 1, ...values }
  conn
    .prepare(
      `INSERT INTO ${table}(${Object.keys(row)
        .map((k) => `"${k}"`)
        .join(',')}) VALUES(${Object.keys(row)
        .map(() => '?')
        .join(',')})`
    )
    .run(...Object.values(row))
  return row.id as string
}
it.each([
  ['none', 'valid'],
  ['unreviewed_machine', 'valid'],
  ['human', 'valid'],
  ['none', 'wrong_role'],
  ['none', 'wrong_manifest'],
  ['none', 'wrong_strategy'],
  ['none', 'legacy']
] as const)(
  'requires the persisted gate without allowing a machine reparse to erase human ancestry (manual ancestor: %s, binding: %s)',
  (manualAncestor, binding) => {
    const recipeId = uuidv7()
    const candidate = manifestInput()
    candidate.purpose = 'health_correction'
    if (manualAncestor !== 'none') {
      const parent = uuidv7(),
        child = uuidv7()
      conn
        .prepare(
          `INSERT INTO representation_revisions(id,root_type,root_id,origin,recipe_id,source_epoch,content_hash,author,reason,created_at,updated_at,availability)
      VALUES(?,'note','protected-note','human',?,1,?,'human','ENGINEERING_MANUAL_ANCESTOR',1,1,'available')`
        )
        .run(parent, recipeId, hash)
      if (manualAncestor === 'unreviewed_machine')
        conn
          .prepare(
            `INSERT INTO representation_revisions(id,root_type,root_id,parent_revision_id,origin,source_epoch,content_hash,author,reason,created_at,updated_at,availability)
      VALUES(?,'note','protected-note',?,'machine',1,?,'machine','ENGINEERING_UNREVIEWED_REPARSE',1,1,'available')`
          )
          .run(child, parent, hash)
      candidate.roots = [
        { root: { vaultId, entityType: 'note', entityId: 'protected-note' }, revision: ref(manualAncestor === 'human' ? parent : child) }
      ]
    }
    const manifest = store.createManifest(candidate),
      req = activation(manifest)
    const dataset = fixtureRow('eval_datasets', { name: 'storage-fixture', updated_at: 1 })
    const version = fixtureRow('eval_dataset_versions', {
      dataset_id: dataset,
      version: 1,
      collection_hash: hash,
      state: 'draft',
      annotation_provenance: '{}'
    })
    const caseId = fixtureRow('eval_cases', {
      version_id: version,
      scenario: 'storage',
      format: 'text',
      scope: '{}',
      expected_atom_refs: '[]',
      must_pass: 1,
      author: 'fixture',
      status: 'confirmed',
      availability: 'unavailable'
    })
    conn.prepare("UPDATE eval_dataset_versions SET frozen_at=1,state='frozen' WHERE id=?").run(version)
    const policy = fixtureRow('quality_gate_policies', {
      policy_version: 'fixture',
      mandatory_checks: '[]',
      must_pass_case_rules: '{}',
      scenario_thresholds: '{}',
      sample_rules: '{}'
    })
    // Storage protocol only: the collection strategy digest is distinct from
    // the actual candidate configuration's immutable manifest strategy. These
    // SQL admission/score rows are not formal-run or provider-quality evidence.
    const admission = fixtureRow('change_previews', {
      action: 'evaluate',
      content_hash: hash,
      permission_hash: hash,
      config_hash: hash,
      expires_at: 600001,
      consumed_at: 1,
      availability: 'available'
    })
    const configurationId = uuidv7(),
      plan = fixtureRow('eval_plans', {
        dataset_version_id: version,
        configurations: JSON.stringify([
          {
            id: configurationId,
            role: binding === 'wrong_role' ? 'baseline' : 'candidate',
            manifestId: binding === 'wrong_manifest' ? uuidv7() : manifest.ref.id,
            strategyHash: binding === 'wrong_strategy' ? payloadHash('other-strategy') : hash,
            modelProfileId: null,
            controlHash: hash
          }
        ]),
        baseline_manifest_id: manifest.ref.id,
        candidate_manifest_id: manifest.ref.id,
        model_hash: null,
        strategy_hash: binding === 'legacy' ? hash : payloadHash(JSON.stringify([hash])),
        control_hash: hash,
        repetitions: 1,
        budget: '{}',
        matrix_hash: hash,
        result_selection_policy: '{"selection":"first_valid_completion"}',
        model_profile_id: null,
        metric_version: 'fixture',
        gate_policy_id: policy,
        judge_prompt_hash: hash,
        judge_parser_hash: hash,
        plan_hash: hash,
        ...(binding === 'legacy'
          ? {}
          : {
              evaluation_mode: 'retrieval',
              result_kind: 'retrieval_only',
              dataset_hash: hash,
              rubric_hash: hash,
              confirmation_actor: 'fixture',
              confirmation_key: 'controlled-storage-key',
              confirmation_preview_id: admission,
              confirmation_request_hash: hash
            })
      })
    fixtureRow('eval_expected_matrix', {
      plan_id: plan,
      dataset_version_id: version,
      case_id: caseId,
      configuration_id: configurationId,
      repetition: 1,
      source_bindings: '[]'
    })
    const matrix = [{ planId: plan, caseId, configurationId, repetition: 1 }]
    conn.prepare('UPDATE eval_plans SET matrix_hash=?,frozen_at=1 WHERE id=?').run(payloadHash(JSON.stringify(matrix)), plan)
    const run = fixtureRow('eval_runs', {
      eval_plan_id: plan,
      parser_version: 'fixture',
      metric_version: 'fixture',
      status: 'complete',
      budget: '{}',
      updated_at: 1,
      ...(binding === 'legacy' ? {} : { result_kind: 'retrieval_only', control_hash: hash, rubric_hash: hash })
    })
    const gate = fixtureRow('quality_gate_runs', {
      policy_id: policy,
      eval_run_id: run,
      values: '{}',
      denominators: '{}',
      decision: 'pass',
      reasons: '[]'
    })
    conn.prepare("UPDATE index_manifests SET state='evaluating' WHERE id=?").run(manifest.ref.id)
    conn.prepare("UPDATE index_manifests SET state='gate_passed' WHERE id=?").run(manifest.ref.id)
    const now = Date.now(),
      preview = fixtureRow('change_previews', {
        action: 'publish',
        content_hash: manifest.memberHash,
        permission_hash: hash,
        config_hash: hash,
        expires_at: now + 600000,
        availability: 'available',
        created_at: now
      })
    req.preview = ref(preview)
    req.gateRun = ref(gate)
    if (manualAncestor === 'unreviewed_machine') {
      expect(() => store.activate(req, { validate: () => true })).toThrow('CORRECTION_REQUIRES_HUMAN_REVISION')
      expect(store.active()).toBeNull()
      expect(conn.prepare('SELECT consumed_at FROM change_previews WHERE id=?').get(preview)).toEqual({ consumed_at: null })
      expect(conn.prepare('SELECT count(*) n FROM index_publications').get()).toEqual({ n: 0 })
      return
    }
    if (binding !== 'valid') {
      expect(() => store.activate(req, { validate: () => true })).toThrow('HEALTH_GATE_REQUIRED')
      expect(store.active()).toBeNull()
      expect(conn.prepare('SELECT consumed_at FROM change_previews WHERE id=?').get(preview)).toEqual({ consumed_at: null })
      expect(conn.prepare('SELECT count(*) n FROM index_publications').get()).toEqual({ n: 0 })
      return
    }
    conn.prepare("UPDATE eval_runs SET status='invalidated' WHERE id=?").run(run)
    expect(() => store.activate(req, { validate: () => true })).toThrow('HEALTH_GATE_REQUIRED')
    conn.prepare("UPDATE eval_runs SET status='complete' WHERE id=?").run(run)
    expect(store.activate(req, { validate: ({ manifest: m }) => m.purpose === 'health_correction' }).sequence).toBe(1)
    expect(conn.prepare('SELECT gate_run_id,preview_id FROM index_publications').get()).toEqual({ gate_run_id: gate, preview_id: preview })
    if (manualAncestor === 'human') {
      const proposed = representationBundle(conn, vaultId, {
        root: { vaultId, entityType: 'note', entityId: 'protected-note' },
        nativeId: 'protected-block'
      })
      proposed.recipeId = recipeId
      expect(requiresIndexCandidate({ connection: conn, vaultId }, proposed)).toBe(true)
    }
  }
)

describe('review regressions: projection provenance and reader lifecycle', () => {
  it.each(['block', 'range', 'order'] as const)('rejects projection %s outside ordered native coverage without writes', (mode) => {
    const input = bundle(),
      { profileId } = profile()
    withProjection(input, profileId)
    const projection = input.projections[0].projection
    projection.orderedSourceSpans = structuredClone(projection.orderedSourceSpans)
    const location = projection.orderedSourceSpans[0].location
    if (location.kind !== 'block') throw new Error('fixture')
    if (mode === 'block') location.blockId = 'different-native-block'
    if (mode === 'range') {
      location.start = 100
      location.end = 104
    }
    if (mode === 'order') {
      const later = structuredClone(projection.orderedSourceSpans[0]),
        earlier = structuredClone(later)
      if (later.location.kind !== 'block' || earlier.location.kind !== 'block') throw new Error('fixture')
      later.location.start = 2
      later.location.end = 4
      earlier.location.start = 0
      earlier.location.end = 2
      projection.orderedSourceSpans = [later, earlier]
    }
    expect(() => store.writeRevision(input)).toThrow('PROJECTION_OUTSIDE_SEMANTIC_UNIT')
    expect(conn.prepare('SELECT * FROM representation_revisions').all()).toEqual([])
    expect(conn.prepare('SELECT * FROM derived_payloads').all()).toEqual([])
  })
  it('preserves a verified physical subrange without changing the logical owner', () => {
    const input = bundle(),
      { profileId } = profile()
    withProjection(input, profileId)
    input.projections[0].projection.orderedSourceSpans = structuredClone(input.units[0].unit.orderedSpans)
    const location = input.projections[0].projection.orderedSourceSpans[0].location
    if (location.kind !== 'block') throw new Error('fixture')
    location.start = 1
    location.end = 3
    const { reader } = storeBundle(input),
      read = store.readRevision(reader.context, input.revision, input.scope)
    expect(read.projections[0].orderedSourceSpans[0].location).toEqual(location)
    expect(read.units[0].unit.orderedSpans).toEqual(input.units[0].unit.orderedSpans)
  })
  it('requires matching frozen bindings and an acquired live pin for native mappings', () => {
    const input = bundle(),
      { reader, manifest } = storeBundle(input)
    const mapping = (context: typeof reader.context) => store.nativeMapping(context, input.sourceIR.rootRef, 'block', 'native-block')
    expect(mapping(reader.context)).toHaveLength(1)
    expect(() => mapping({ ...reader.context, lexicalBinding: { ...reader.context.lexicalBinding, generation: 99 } })).toThrow(
      'READ_CONTEXT_BINDING_MISMATCH'
    )
    expect(() => mapping({ ...reader.context, effectiveEmbeddingProfileId: uuidv7() })).toThrow('READ_CONTEXT_BINDING_MISMATCH')
    expect(() => mapping({ ...reader.context, vectorBinding: { state: 'vector_unavailable', reasonCode: 'CHANGED_BINDING' } })).toThrow(
      'READ_CONTEXT_BINDING_MISMATCH'
    )
    expect(() => mapping({ ...reader.context, effectiveEmbeddingProfileId: uuidv7(), compatibilityEpoch: uuidv7() })).toThrow(
      'READ_CONTEXT_BINDING_MISMATCH'
    )
    expect(() => mapping({ ...reader.context, requestId: uuidv7() })).toThrow('READER_PIN_RELEASED')
    store.releasePin(manifest.ref, 'reader', reader.context.requestId)
    expect(() => mapping(reader.context)).toThrow('READER_PIN_RELEASED')
  })
})

describe('versioned lexical physical storage', () => {
  it('upgrades a populated catalog and reuses its terms only across compatible formats', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'jiwei-pre-lexical-reuse-'))
    try {
      mkdirSync(join(folder, 'meta'))
      const journal = JSON.parse(readFileSync('resources/migrations/meta/_journal.json', 'utf8'))
      journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx < 81)
      writeFileSync(join(folder, 'meta/_journal.json'), JSON.stringify(journal))
      for (const entry of journal.entries) copyFileSync(`resources/migrations/${entry.tag}.sql`, join(folder, `${entry.tag}.sql`))
      conn.close()
      openStorage(folder)

      const source = bundle(),
        previous = manifestInput('chunk-body-v1'),
        entry = ref(),
        modern = manifestInput('chunk-fields-v3'),
        modernEntry = ref()
      store.writeRevision(source)
      store.writeLexicalEntry({
        id: entry,
        lexicalIndex: ref(previous.lexicalBinding.lexicalIndexId),
        chunkRevision: ref(source.units[0].chunkId),
        scope: source.scope
      })
      store.writeLexicalEntry({
        id: modernEntry,
        lexicalIndex: ref(modern.lexicalBinding.lexicalIndexId),
        chunkRevision: ref(source.units[0].chunkId),
        scope: source.scope
      })
      const withMember = (input: ManifestInput): ManifestInput => ({
        ...input,
        roots: [{ root: source.sourceIR.rootRef, revision: source.revision }],
        lexicalEntries: [entry],
        lexicalBinding: { ...input.lexicalBinding, memberHash: payloadHash(JSON.stringify([entry.id])) }
      })
      const base = store.createManifest(withMember(previous)),
        compatible = { ...withMember(manifestInput('chunk-body-v1')), baseManifest: base.ref },
        terms = () => conn.prepare("SELECT rowid FROM rag_lexical_fts WHERE rag_lexical_fts MATCH '完整正文'").all(),
        before = terms(),
        modernInputHash = conn.prepare('SELECT actual_input_hash FROM lexical_index_entries WHERE id=?').pluck().get(modernEntry.id),
        scopedBytes = () => conn.prepare('SELECT id,scope_key,content_hash,bytes FROM derived_payloads ORDER BY id').all(),
        storedBytes = scopedBytes()
      expect(before).toHaveLength(2)
      expect(modernInputHash).not.toBe(source.units[0].contentHash)
      expect(() => store.createManifest(compatible)).toThrow('RAG_STORAGE_INVARIANT')

      validateRagStorageUpgrade(conn)
      migrate(drizzle(conn), { migrationsFolder: 'resources/migrations' })
      await backfillLexicalSearchFields(conn)
      const searchFields = (id: string) =>
        conn
          .prepare('SELECT search_text,exact_fields,actual_input_hash,reason_code FROM lexical_search_fields WHERE lexical_entry_id=?')
          .get(id)
      expect(searchFields(entry.id)).toEqual({
        search_text: '完整正文\n',
        exact_fields: '["完整正文"]',
        actual_input_hash: source.units[0].contentHash,
        reason_code: null
      })
      expect(searchFields(modernEntry.id)).toEqual({
        search_text: '完整正文\n',
        exact_fields: '["完整正文"]',
        actual_input_hash: modernInputHash,
        reason_code: null
      })
      await backfillLexicalSearchFields(conn)
      expect(scopedBytes()).toEqual(storedBytes)
      expect(store.getManifest(base.ref)).toEqual(base)
      expect(store.createManifest(compatible).lexicalEntries).toEqual([entry.id])
      expect(terms()).toEqual(before)
      expect(() => store.createManifest(withMember(manifestInput('chunk-body-v1', payloadHash('different schema'))))).toThrow(
        'RAG_STORAGE_INVARIANT'
      )
      expect(() => store.createManifest(withMember(manifestInput('chunk-fields-v2')))).toThrow('RAG_STORAGE_INVARIANT')
      expect(conn.prepare('SELECT COUNT(*) AS n FROM index_manifests').get()).toEqual({ n: 2 })
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })

  it('rejects a global FTS rowid alias across independent lexical catalogs', () => {
    const input = bundle()
    store.writeRevision(input)
    const a = manifestInput('chunk-body-v1'),
      b = manifestInput('chunk-body-v1'),
      entry = ref()
    store.writeLexicalEntry({
      id: entry,
      lexicalIndex: ref(a.lexicalBinding.lexicalIndexId),
      chunkRevision: ref(input.units[0].chunkId),
      scope: input.scope
    })
    const row = conn.prepare('SELECT fts_rowid FROM lexical_index_entries WHERE id=?').get(entry.id) as { fts_rowid: number }
    expect(() =>
      conn
        .prepare(
          "INSERT INTO lexical_index_entries(id,lexical_index_id,chunk_revision_id,serialization_version,actual_input_hash,fts_rowid,state,created_at) VALUES(?,?,?,'chunk-body-v1',?,?,'ready',1)"
        )
        .run(uuidv7(), b.lexicalBinding.lexicalIndexId, input.units[0].chunkId, input.units[0].contentHash, row.fts_rowid)
    ).toThrow()
  })

  it('rejects foreign payload scopes and exhausted global IDs without leaving searchable terms', () => {
    const input = bundle(),
      catalog = manifestInput('chunk-body-v1'),
      entry = ref()
    store.writeRevision(input)
    const write = {
      id: entry,
      lexicalIndex: ref(catalog.lexicalBinding.lexicalIndexId),
      chunkRevision: ref(input.units[0].chunkId),
      scope: input.scope
    }
    expect(() => store.writeLexicalEntry({ ...write, scope: { ...input.scope, lifecycle: 'other-owner' } })).toThrow(
      'LEXICAL_INPUT_UNAVAILABLE'
    )
    const other = manifestInput('chunk-body-v1'),
      retained = uuidv7()
    conn
      .prepare(
        "INSERT INTO lexical_index_entries(id,lexical_index_id,chunk_revision_id,serialization_version,actual_input_hash,fts_rowid,state,created_at) VALUES(?,?,?,'chunk-body-v1',?,?,'unavailable',1)"
      )
      .run(retained, other.lexicalBinding.lexicalIndexId, input.units[0].chunkId, input.units[0].contentHash, Number.MAX_SAFE_INTEGER)
    expect(() => conn.prepare('DELETE FROM lexical_index_entries WHERE id=?').run(retained)).toThrow()
    expect(() => store.writeLexicalEntry(write)).toThrow('LEXICAL_ROWID_EXHAUSTED')
    expect(conn.prepare("SELECT rowid FROM rag_lexical_fts WHERE rag_lexical_fts MATCH '完整正文'").all()).toEqual([])
    expect(conn.prepare('SELECT id FROM lexical_index_entries WHERE id=?').get(entry.id)).toBeUndefined()
  })
  it('does not reuse a globally owned FTS rowid after erasure', () => {
    const first = bundle(),
      catalog = manifestInput('chunk-body-v1'),
      a = ref()
    store.writeRevision(first)
    store.writeLexicalEntry({
      id: a,
      lexicalIndex: ref(catalog.lexicalBinding.lexicalIndexId),
      chunkRevision: ref(first.units[0].chunkId),
      scope: first.scope
    })
    const before = conn.prepare('SELECT fts_rowid FROM lexical_index_entries WHERE id=?').get(a.id) as { fts_rowid: number }
    purgeDerivedScope(conn, first.scope)
    const second = bundle(),
      b = ref()
    store.writeRevision(second)
    store.writeLexicalEntry({
      id: b,
      lexicalIndex: ref(catalog.lexicalBinding.lexicalIndexId),
      chunkRevision: ref(second.units[0].chunkId),
      scope: second.scope
    })
    const after = conn.prepare('SELECT fts_rowid FROM lexical_index_entries WHERE id=?').get(b.id) as { fts_rowid: number }
    expect(after.fts_rowid).toBeGreaterThan(before.fts_rowid)
  })
  it.each(['scope', 'auxiliary'] as const)('erases cached search fields and FTS terms for a pinned revision on %s erasure', (erasure) => {
    const input = bundle()
    store.writeRevision(input)
    const manifest = manifestInput('chunk-body-v1'),
      entry = uuidv7()
    store.writeLexicalEntry({
      id: ref(entry),
      lexicalIndex: ref(manifest.lexicalBinding.lexicalIndexId),
      chunkRevision: ref(input.units[0].chunkId),
      scope: input.scope
    })
    manifest.roots = [{ root: input.sourceIR.rootRef, revision: input.revision }]
    manifest.lexicalEntries = [ref(entry)]
    manifest.lexicalBinding = { ...manifest.lexicalBinding, memberHash: payloadHash(JSON.stringify([entry])) }
    store.createManifest(manifest)
    const match = () => conn.prepare('SELECT rowid FROM rag_lexical_fts WHERE rag_lexical_fts MATCH ?').all('完整正文')
    expect(match()).toHaveLength(1)
    conn.prepare("UPDATE blocks SET text='mutated sentinel' WHERE id='native-block'").run()
    expect(match()).toHaveLength(1)
    expect(conn.prepare('SELECT actual_input_hash FROM lexical_index_entries WHERE id=?').get(entry)).toEqual({
      actual_input_hash: input.units[0].contentHash
    })
    const searchFields = () => conn.prepare('SELECT search_text FROM lexical_search_fields WHERE lexical_entry_id=?').get(entry)
    expect(searchFields()).toEqual({ search_text: '完整正文\n' })
    expect(() => conn.prepare("UPDATE lexical_search_fields SET search_text='bogus' WHERE lexical_entry_id=?").run(entry)).toThrow(
      'RAG_STORAGE_INVARIANT'
    )
    if (erasure === 'scope') purgeDerivedScope(conn, input.scope)
    else
      conn
        .prepare('DELETE FROM derived_payloads WHERE id=(SELECT aux_payload_id FROM retrieval_chunk_revisions WHERE id=?)')
        .run(input.units[0].chunkId)
    expect(match()).toEqual([])
    expect(searchFields()).toBeUndefined()
    expect(conn.prepare('SELECT state FROM lexical_index_entries WHERE id=?').get(entry)).toEqual({ state: 'unavailable' })
    expect(conn.prepare("SELECT * FROM index_pins WHERE owner_type='candidate'").all()).toHaveLength(1)
  })
})

describe('readonly representation snapshots for controlled local readers', () => {
  let directory: string
  beforeEach(() => {
    conn.close()
    directory = mkdtempSync(join(tmpdir(), 'jiwei-preview-revision-'))
    conn = openKnowledgeConnection(join(directory, 'jiwei.db'))
    conn.loadExtension(getLoadablePath())
    conn.pragma('foreign_keys=ON')
    registerPayloadFunctions(conn)
    migrate(drizzle(conn), { migrationsFolder: 'resources/migrations' })
    store = new RepresentationStore({ vaultId, connection: conn })
  })
  afterEach(() => {
    if (conn.open) conn.close()
    rmSync(directory, { recursive: true, force: true })
  })
  function authorizedBundle() {
    const input = bundle()
    input.scope.lifecycle = JSON.stringify(['source', input.scope.rootId, null])
    store.writeRevision(input)
    return { input, authority: authorizePreviewRevision(conn, vaultId, input.sourceIR.rootRef, input.revision.id) }
  }
  it('reads exact immutable bodies in a query_only transaction without adding reader pins', () => {
    const { input, authority } = authorizedBundle()
    const before = conn.prepare('SELECT * FROM index_pins').all()
    conn.pragma('query_only=ON')
    const read = conn.transaction(() => store.readSnapshotRevision(input.revision, authority))()
    expect(read.sourceIR).toEqual(input.sourceIR)
    expect(read.units.map((u) => u.text)).toEqual(input.units.map((u) => u.text))
    expect(read.artifactBytes).toEqual(Buffer.from(input.artifactBytes))
    expect(conn.prepare('SELECT * FROM index_pins').all()).toEqual(before)
  })
  it('requires a snapshot and genuine root/revision/connection authority', () => {
    const { input, authority } = authorizedBundle()
    expect(() => store.readSnapshotRevision(input.revision, authority)).toThrow('READ_SNAPSHOT_REQUIRED')
    expect(() => authorizePreviewRevision(conn, vaultId, { ...input.sourceIR.rootRef, entityId: 'other' }, input.revision.id)).toThrow(
      'RESTRICTED'
    )
    expect(() => conn.transaction(() => store.readSnapshotRevision(input.revision, { revisionId: input.revision.id }))()).toThrow(
      'RESTRICTED'
    )
    expect(() => conn.transaction(() => store.readSnapshotRevision({ ...input.revision, vaultId: 'other' }, authority))()).toThrow(
      'CROSS_VAULT_REFERENCE'
    )
    conn.prepare('UPDATE notes SET deleted_at=1 WHERE id=?').run(input.scope.rootId)
    expect(() => conn.transaction(() => store.readSnapshotRevision(input.revision, authority))()).toThrow()
  })
})
