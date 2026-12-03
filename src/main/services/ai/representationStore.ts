import { assertJobExecution, runInWorker, type JobExecutionLease } from '../jobs'
import {
  assertOwnedJobInput,
  assertWritableJobInput,
  assertRetainedRevisionBinding,
  assertRetainedJobInput,
  type JobInputGuard
} from '../knowledgeHealth/jobInput'
import type { RevisionBundle, RevisionRead } from './representationRevisions'
import type Database from 'better-sqlite3'
import { v7 as uuidv7 } from 'uuid'
import {
  DomainIdSchema,
  RetrievalProjectionSchema,
  Sha256Schema,
  FrozenLexicalBindingSchema,
  FrozenVectorBindingSchema,
  VectorUnavailableSchema,
  RetrievalReadContextSchema,
  type RetrievalReadContext,
  type FrozenLexicalBinding,
  type FrozenVectorBinding,
  type VectorUnavailable,
  type SourceRef,
  type RetrievalProjection
} from '@shared/ragCore'
import { readRetrievalDataStamp, validateRepresentationMetadata, writeRepresentationReaderPin } from '../../db/representationMetadata'
import { knowledgeConnectionIdentity } from '../../db/knowledgeConnection'
import { payloadHash, payloadScopeKey, readDerivedPayload, type RootPayloadScope } from '../../db/derivedPayloads'
import { RepresentationRevisions } from './representationRevisions'
import { freeze } from './representationEncoding'
export type { RevisionBundle, RevisionRead, RevisionChunkRead } from './representationRevisions'
import { serializeManifestMembership, storedManifestMembership } from '../../db/ragStorageIntegrity'
import { serializeLexicalInput } from '../../lib/lexical'
import { assertCorrectionRevision, type CorrectionBuildLease } from '../knowledgeHealth/draftCorrectionAuthority'
import { readRevisionNativeObservation } from '../knowledgeHealth/nativeObservationInput'
import { selectedPhysicalIndex, type CatalogRow } from '../../db/vectorIndexes'
import { createLogicalContentLayout } from '../../lib/logicalContent'
import { getSettings } from '../settings'
import { readVerifiedEmbeddingSpace } from './embeddingProfile'
import { reconstructNativeProjectionInput } from './projectionSerialization'
import { projectionWithinOwner } from './representationLocations'
import type { LookupManifestReply, LookupManifestRequest } from '../../../worker/evidenceChunks'

/** Only trusted main-process callers holding the opened vault may construct a store.
 * vaultId comes from the boot-config vault entry that opened connection, never renderer input.
 * This is storage ownership, not a current permission or purpose/sink grant.
 */
export interface OpenedRepresentationVault {
  readonly vaultId: string
  readonly connection: Database.Database
}
export interface VaultRef {
  readonly vaultId: string
  readonly id: string
}
export interface ManifestInput {
  id: VaultRef
  baseManifest: VaultRef | null
  roots: { root: SourceRef; revision: VaultRef }[]
  projectionEntries: VaultRef[]
  lexicalEntries: VaultRef[]
  lexicalBinding: FrozenLexicalBinding
  vectorBinding: FrozenVectorBinding | VectorUnavailable
  embeddingProfileId: string | null
  compatibilityEpoch: string | null
  strategyHash: string
  purpose: 'ingest' | 'health_correction'
}
export interface LexicalEntryInput {
  id: VaultRef
  lexicalIndex: VaultRef
  chunkRevision: VaultRef
  scope: RootPayloadScope
}
export interface RetainedVectorPlan {
  title: string
  projections: readonly { projection: RetrievalProjection; contextHash: string }[]
}
export interface StoredManifest {
  readonly ref: VaultRef
  readonly memberHash: string
  readonly baseManifestId: string | null
  readonly lexicalBinding: FrozenLexicalBinding
  readonly vectorBinding: FrozenVectorBinding | VectorUnavailable
  readonly embeddingProfileId: string | null
  readonly compatibilityEpoch: string | null
  readonly purpose: 'ingest' | 'health_correction'
  readonly state: string
  readonly roots: readonly { rootType: string; rootId: string; revisionId: string }[]
  readonly projectionEntries: readonly string[]
  readonly lexicalEntries: readonly string[]
}
export interface ActivationProof {
  memberHash: string
  strategyHash: string
  policyEpoch: number
  permissionHash: string
  sourceEpochs: { revisionId: string; epoch: number }[]
}
export interface ActivationRequest {
  publication: VaultRef
  manifest: VaultRef
  expectedActive: { manifest: VaultRef; sequence: number } | null
  proof: ActivationProof
  actor: string
  reasonCode: string
  gateRun: VaultRef | null
  preview: VaultRef | null
  rollbackOf: VaultRef | null
  /** Main-owned durable confirmation binding; legacy producers remain NULL. */
  idempotencyKeyHash?: string
}
/** T007/T035/T078 must supply a real synchronous policy service. No default implementation. */
export interface ActivationValidator {
  validate(input: Readonly<{ manifest: StoredManifest; request: ActivationRequest; now: number }>): boolean
}

// Only a completed read of the same committed database can seed this cache.
// A matching stamp carries storage integrity only. Each reader still needs
// its own effective scope, live authorization and pin.
const lookupManifests = new WeakMap<Database.Database, { stamp: string; manifest: StoredManifest; receipt: string }>()

function preparedLookupManifest(conn: Database.Database, ref: VaultRef) {
  const previous = lookupManifests.get(conn)
  if (
    previous?.manifest.ref.id === ref.id &&
    previous.manifest.ref.vaultId === ref.vaultId &&
    previous.stamp === readRetrievalDataStamp(conn)
  )
    return previous
}

export function preparedLookupManifestReceipt(conn: Database.Database, ref: VaultRef): string | undefined {
  return preparedLookupManifest(conn, ref)?.receipt
}

export class RepresentationStore extends RepresentationRevisions {
  constructor(opened: OpenedRepresentationVault) {
    if (!opened.vaultId || !opened.connection.open) throw new Error('OPENED_VAULT_REQUIRED')
    validateRepresentationMetadata(opened.connection)
    super(opened.connection, opened.vaultId)
  }
  override getManifest(ref: VaultRef): StoredManifest {
    this.local(ref)
    return preparedLookupManifest(this.conn, ref)?.manifest ?? super.getManifest(ref)
  }
  async prepareLookupManifest(ref: VaultRef, signal?: AbortSignal): Promise<void> {
    const id = this.local(ref)
    if (this.conn.inTransaction) throw new Error('KNOWLEDGE_READ_CHANGED')
    signal?.throwIfAborted()
    if (preparedLookupManifest(this.conn, ref)) return
    const stamp = readRetrievalDataStamp(this.conn)
    if (stamp === null) return
    const request: LookupManifestRequest = { file: knowledgeConnectionIdentity(this.conn), ref: { vaultId: this.vaultId, id } }
    const reply = await runInWorker<LookupManifestReply | null>('lookupManifest', request, undefined, signal)
    signal?.throwIfAborted()
    if (this.conn.inTransaction || readRetrievalDataStamp(this.conn) !== stamp) throw new Error('KNOWLEDGE_READ_CHANGED')
    knowledgeConnectionIdentity(this.conn)
    if (reply !== null) {
      const { packed, receipt } = reply
      const manifest = JSON.parse(Buffer.from(packed.buffer, packed.byteOffset, packed.byteLength).toString()) as StoredManifest
      if (manifest.ref.vaultId !== this.vaultId || manifest.ref.id !== id) throw new Error('MANIFEST_MEMBERSHIP_MISMATCH')
      lookupManifests.set(this.conn, { stamp, manifest: freeze(manifest), receipt })
    }
  }
  /** The same lossless decoder, under a live retained AI job capability. This
   * neither grants parser writes nor borrows human local-preview authority. */
  readRetainedJobRevision(
    revision: VaultRef,
    guard: JobInputGuard,
    executionLease: JobExecutionLease,
    projectionIndexId: string | null = null
  ): RevisionRead {
    const id = this.local(revision)
    return this.conn.transaction(() => {
      assertRetainedJobInput(guard, this.conn, this.vaultId, executionLease, id)
      const value = this.readRevisionPayload(revision, guard.proof.persistenceScope!, undefined, projectionIndexId)
      assertRetainedJobInput(guard, this.conn, this.vaultId, executionLease, id)
      return value
    })()
  }
  /** The vector plan belongs to a building index. The retained revision and its authored projections remain sealed. */
  writeRetainedVectorPlan(
    physical: CatalogRow,
    guard: JobInputGuard,
    executionLease: JobExecutionLease,
    plan: RetainedVectorPlan | null
  ): void {
    const proof = guard.proof,
      revisionId = proof.retainedRevisionId
    if (!this.conn.inTransaction || !revisionId) throw new Error('RETAINED_PROJECTION_AUTHORITY_REQUIRED')
    assertOwnedJobInput(guard, this.conn, this.vaultId, executionLease)
    const profileId = physical.embedding_profile_id,
      lexicalFor = assertRetainedRevisionBinding(guard, revisionId)
    if (
      plan
        ? proof.embedding?.id !== profileId || proof.embedding.epoch !== physical.compatibility_epoch
        : lexicalFor !== profileId || proof.embedding
    )
      throw new Error('RETAINED_PROJECTION_TARGET_MISMATCH')
    this.conn
      .prepare('INSERT INTO vector_revision_plans(physical_index_id,revision_id,projection_index_id,state) VALUES(?,?,?,?)')
      .run(physical.id, revisionId, physical.id, plan ? 'projected' : 'restricted')
    if (!plan) return
    const { profile } = readVerifiedEmbeddingSpace(this.conn, profileId, physical.compatibility_epoch),
      revision = this.readRetainedJobRevision({ vaultId: this.vaultId, id: revisionId }, guard, executionLease)
    if (!revision.sourceIR || !revision.artifactBytes) throw new Error('REBUILD_MEMBER_UNAVAILABLE')
    const layout = createLogicalContentLayout(
        revision.sourceIR,
        revision.units.map(({ unit }) => unit),
        revisionId
      ),
      owners = new Map(revision.units.map((item) => [item.unit.unitId, item])),
      now = Date.now()
    for (const item of plan.projections) {
      const projection = RetrievalProjectionSchema.parse(item.projection),
        owner = owners.get(projection.semanticUnitId)
      if (
        !owner?.unit.enabled ||
        projection.revisionId !== revisionId ||
        projection.profileId !== profileId ||
        projection.tokenMeasurement.state !== 'exact' ||
        projection.coverageState !== 'complete' ||
        !projectionWithinOwner(owner.unit.orderedSpans, projection.orderedSourceSpans)
      )
        throw new Error('RETAINED_PROJECTION_INPUT_MISMATCH')
      const input = reconstructNativeProjectionInput(layout, projection, profile, plan.title)
      if (input.actualInputHash !== projection.actualInputHash || input.representationContextHash !== item.contextHash)
        throw new Error('RETAINED_PROJECTION_INPUT_MISMATCH')
      this.insertProjection(projection, owner.chunkId, item.contextHash, proof.persistenceScope!, now, physical.id)
    }
  }
  /** Guarded builder boundary. Legacy storage remains available to migration/read fixtures;
   * T035 must use this path and never substitute caller epoch assertions. */
  writeGuardedRevision(
    input: RevisionBundle,
    guard: JobInputGuard,
    executionLease: JobExecutionLease,
    correction?: CorrectionBuildLease
  ): VaultRef {
    return this.conn.transaction(() => {
      assertWritableJobInput(guard, this.conn, this.vaultId, executionLease)
      if (input.origin === 'human' || correction)
        assertCorrectionRevision(correction, { connection: this.conn, vaultId: this.vaultId }, executionLease, input)
      const proof = guard.proof,
        recipe = proof.recipe as { id?: string; config?: { parserProfileId: string | null } }
      if (
        !proof.persistenceScope ||
        payloadScopeKey(input.scope) !== payloadScopeKey(proof.persistenceScope) ||
        !recipe.id ||
        recipe.id !== input.recipeId ||
        recipe.config?.parserProfileId !== input.sourceIR.parserProfileId ||
        proof.original.sourceEpoch !== input.sourceEpoch ||
        proof.original.snapshotHash !== input.sourceIR.snapshotHash ||
        proof.original.root.entityType !== input.sourceIR.rootRef.entityType ||
        proof.original.root.entityId !== input.sourceIR.rootRef.entityId ||
        input.projections.some((p) => p.projection.profileId !== proof.embedding?.id)
      )
        throw new Error('STALE_INPUT')
      const observation =
        proof.observation ??
        (input.origin === 'human' && input.parentRevision
          ? readRevisionNativeObservation({ connection: this.conn, vaultId: this.vaultId }, input.sourceIR.rootRef, input.parentRevision.id)
          : null)
      return this.writeRevision({ ...input, scope: proof.persistenceScope! }, observation ?? undefined)
    })()
  }
  /** Physical terms, immutable metadata and derived search fields commit together.
   * Original bytes stay in the scoped payload owner. */
  writeLexicalEntry(input: LexicalEntryInput): VaultRef {
    const id = this.local(input.id),
      lexicalIndexId = this.local(input.lexicalIndex),
      chunkId = this.local(input.chunkRevision)
    return this.conn.transaction(() => {
      const catalog = this.conn.prepare('SELECT serialization_version,state FROM lexical_index_catalog WHERE id=?').get(lexicalIndexId) as
        { serialization_version: string; state: string } | undefined
      const chunk = this.conn
        .prepare(
          'SELECT body_payload_id,aux_payload_id,logical_unit_id,revision_id,payload_scope_key,content_hash,availability FROM retrieval_chunk_revisions WHERE id=?'
        )
        .get(chunkId) as
        | {
            body_payload_id: string | null
            aux_payload_id: string | null
            logical_unit_id: string
            revision_id: string
            payload_scope_key: string | null
            content_hash: string
            availability: string
          }
        | undefined
      if (
        !catalog ||
        catalog.state !== 'building' ||
        !chunk ||
        chunk.availability !== 'available' ||
        !chunk.body_payload_id ||
        chunk.payload_scope_key !== payloadScopeKey(input.scope)
      )
        throw new Error('LEXICAL_INPUT_UNAVAILABLE')
      const body = readDerivedPayload(this.conn, chunk.body_payload_id, input.scope)
      if (!body || payloadHash(body) !== chunk.content_hash) throw new Error('LEXICAL_INPUT_INVALID')
      const aux = chunk.aux_payload_id ? readDerivedPayload(this.conn, chunk.aux_payload_id, input.scope) : null,
        serialized = serializeLexicalInput(catalog.serialization_version, body.toString(), aux?.toString() ?? null, {
          unitId: chunk.logical_unit_id,
          revisionId: chunk.revision_id
        })
      const old = this.conn
        .prepare(
          'SELECT id,actual_input_hash,fts_rowid,state FROM lexical_index_entries WHERE lexical_index_id=? AND chunk_revision_id=? AND serialization_version=?'
        )
        .get(lexicalIndexId, chunkId, catalog.serialization_version) as
        { id: string; actual_input_hash: string; fts_rowid: number | null; state: string } | undefined
      if (old) {
        if (
          old.id !== id ||
          old.actual_input_hash !== serialized.inputHash ||
          old.state !== 'ready' ||
          old.fts_rowid === null ||
          !this.conn.prepare('SELECT rowid FROM rag_lexical_fts WHERE rowid=?').get(old.fts_rowid)
        )
          throw new Error('LEXICAL_ENTRY_CONFLICT')
        return freeze({ vaultId: this.vaultId, id })
      }
      const row = this.conn.prepare('SELECT COALESCE(MAX(fts_rowid),0)+1 AS rowid FROM lexical_index_entries').get() as { rowid: number }
      if (!Number.isSafeInteger(row.rowid) || row.rowid < 1) throw new Error('LEXICAL_ROWID_EXHAUSTED')
      this.conn
        .prepare('INSERT INTO rag_lexical_fts(rowid,text,identifiers,fields) VALUES(?,?,?,?)')
        .run(row.rowid, serialized.text, serialized.identifiers, serialized.fields)
      this.conn
        .prepare(
          "INSERT INTO lexical_index_entries(id,lexical_index_id,chunk_revision_id,serialization_version,actual_input_hash,fts_rowid,state,created_at) VALUES(?,?,?,?,?,?,'ready',?)"
        )
        .run(id, lexicalIndexId, chunkId, catalog.serialization_version, serialized.inputHash, row.rowid, Date.now())
      return freeze({ vaultId: this.vaultId, id })
    })()
  }
  writeGuardedLexicalEntry(input: LexicalEntryInput, guard: JobInputGuard, executionLease: JobExecutionLease): VaultRef {
    return this.conn.transaction(() => {
      assertOwnedJobInput(guard, this.conn, this.vaultId, executionLease)
      const scope = guard.proof.persistenceScope
      const row = this.conn
        .prepare(
          'SELECT r.id revision_id,r.root_type,r.root_id,r.source_epoch,r.original_content_hash,r.recipe_id,r.parser_profile_id FROM retrieval_chunk_revisions c JOIN representation_revisions r ON r.id=c.revision_id WHERE c.id=?'
        )
        .get(this.local(input.chunkRevision)) as
        | {
            root_type: string
            revision_id: string
            root_id: string
            source_epoch: number
            original_content_hash: string
            recipe_id: string
            parser_profile_id: string
          }
        | undefined
      const original = guard.proof.original
      const recipe = guard.proof.recipe as { id?: string; config?: { parserProfileId: string | null } }
      if (
        !scope ||
        payloadScopeKey(scope) !== payloadScopeKey(input.scope) ||
        !row ||
        row.root_type !== original.root.entityType ||
        row.root_id !== original.root.entityId ||
        row.source_epoch !== original.sourceEpoch ||
        row.original_content_hash !== original.snapshotHash ||
        row.recipe_id !== recipe.id ||
        row.parser_profile_id !== recipe.config?.parserProfileId
      )
        throw new Error('STALE_INPUT')
      assertRetainedRevisionBinding(guard, row.revision_id)
      return this.writeLexicalEntry({ ...input, scope })
    })()
  }
  /** Check every selected original inside the same synchronous active-pointer CAS. */
  activateGuarded(
    request: ActivationRequest,
    guards: readonly JobInputGuard[],
    validator: ActivationValidator,
    executionLease: JobExecutionLease
  ): { manifest: VaultRef; sequence: number } {
    return this.conn.transaction(() => {
      const manifest = this.getManifest(request.manifest)
      this.assertGuardedManifest(manifest, guards, executionLease, request.proof.policyEpoch)
      return this.activate(request, validator)
    })()
  }
  /** Lexical ingest may carry the current verified vectors while cloud work is
   * pending. This observes an existing space and grants no embedding sends. */
  retainableServingVectors(base: StoredManifest): FrozenVectorBinding | null {
    const binding = base.vectorBinding
    if (getSettings(this.conn).ai.embedding.mode === 'off' || binding.state !== 'available') return null
    try {
      readVerifiedEmbeddingSpace(this.conn, binding.profileId, binding.compatibilityEpoch)
      return selectedPhysicalIndex(this.conn, binding).state === 'ready' ? binding : null
    } catch {
      return null
    }
  }
  private retainsActiveVectors(manifest: StoredManifest): boolean {
    const next = manifest.vectorBinding
    if (manifest.purpose !== 'ingest' || next.state !== 'available') return false
    const active = this.active()
    if (!active || active.manifest.id !== manifest.baseManifestId) return false
    const base = this.getManifest(active.manifest),
      binding = this.retainableServingVectors(base)
    if (
      !binding ||
      next.profileId !== binding.profileId ||
      next.compatibilityEpoch !== binding.compatibilityEpoch ||
      next.physicalIndexId !== binding.physicalIndexId ||
      next.generation !== binding.generation ||
      next.schemaHash !== binding.schemaHash
    )
      return false
    const inherited = new Set(base.projectionEntries)
    return manifest.projectionEntries.every((entry) => inherited.has(entry))
  }
  private assertGuardedManifest(
    manifest: StoredManifest,
    guards: readonly JobInputGuard[],
    executionLease: JobExecutionLease,
    policyEpoch?: number
  ): void {
    assertJobExecution(executionLease, this.conn, this.vaultId)
    if (guards.length !== manifest.roots.length) throw new Error('STALE_INPUT')
    const matched = new Set<string>(),
      roots = new Map(manifest.roots.map((root) => [root.rootType + ':' + root.rootId, root]))
    const retainedVectors =
      manifest.embeddingProfileId !== null && guards.every((guard) => !guard.proof.embedding) && this.retainsActiveVectors(manifest)
    let embeddingVerified = manifest.embeddingProfileId === null || retainedVectors
    for (const guard of guards) {
      assertOwnedJobInput(guard, this.conn, this.vaultId, executionLease)
      const proof = guard.proof,
        original = proof.original
      const root = roots.get(original.root.entityType + ':' + original.root.entityId)
      if (!root || matched.has(root.revisionId) || (policyEpoch !== undefined && policyEpoch !== proof.policyEpoch))
        throw new Error('STALE_INPUT')
      const lexicalForProfile = assertRetainedRevisionBinding(guard, root.revisionId)
      matched.add(root.revisionId)
      const revision = this.conn
        .prepare(
          'SELECT source_epoch,original_content_hash,recipe_id,parser_profile_id,payload_scope_key FROM representation_revisions WHERE id=?'
        )
        .get(root.revisionId) as {
        source_epoch: number
        original_content_hash: string
        recipe_id: string
        parser_profile_id: string
        payload_scope_key: string | null
      }
      const recipe = proof.recipe as { id?: string; config?: { parserProfileId: string | null } }
      const embeddingMatches =
        manifest.embeddingProfileId === (proof.embedding?.id ?? null) && manifest.compatibilityEpoch === (proof.embedding?.epoch ?? null)
      embeddingVerified ||= embeddingMatches
      if (
        !proof.persistenceScope ||
        revision.payload_scope_key !== payloadScopeKey(proof.persistenceScope) ||
        !recipe.id ||
        recipe.id !== revision.recipe_id ||
        recipe.config?.parserProfileId !== revision.parser_profile_id ||
        revision.source_epoch !== original.sourceEpoch ||
        revision.original_content_hash !== original.snapshotHash ||
        (!embeddingMatches && lexicalForProfile !== manifest.embeddingProfileId && !retainedVectors)
      )
        throw new Error('STALE_INPUT')
    }
    if (!embeddingVerified) throw new Error('STALE_INPUT')
  }
  createGuardedManifest(input: ManifestInput, guards: readonly JobInputGuard[], executionLease: JobExecutionLease): StoredManifest {
    return this.conn.transaction(() => {
      assertJobExecution(executionLease, this.conn, this.vaultId)
      for (const guard of guards) assertOwnedJobInput(guard, this.conn, this.vaultId, executionLease)
      const manifest = this.createManifest(input)
      this.assertGuardedManifest(manifest, guards, executionLease)
      return manifest
    })()
  }
  /** Terminal sealed membership is never reopened. T035 retries use a new linked ID. */
  createRetryManifest(
    previous: VaultRef,
    input: ManifestInput,
    guards: readonly JobInputGuard[],
    executionLease: JobExecutionLease
  ): StoredManifest {
    return this.conn.transaction(() => {
      assertJobExecution(executionLease, this.conn, this.vaultId)
      const old = this.getManifest(previous)
      if (!['failed', 'canceled', 'rejected'].includes(old.state) || previous.id === input.id.id) throw new Error('TERMINAL_RETRY_REQUIRED')
      const next = this.createGuardedManifest(input, guards, executionLease)
      this.conn.prepare('INSERT INTO manifest_retry_links(manifest_id,previous_manifest_id) VALUES(?,?)').run(next.ref.id, old.ref.id)
      return next
    })()
  }
  createManifest(input: ManifestInput): StoredManifest {
    const id = this.local(input.id)
    Sha256Schema.parse(input.strategyHash)
    if (input.embeddingProfileId !== null) DomainIdSchema.parse(input.embeddingProfileId)
    if (input.compatibilityEpoch !== null) DomainIdSchema.parse(input.compatibilityEpoch)
    if (input.baseManifest) this.local(input.baseManifest)
    const lexicalBinding = FrozenLexicalBindingSchema.parse(input.lexicalBinding)
    const vectorBinding =
      input.vectorBinding.state === 'available'
        ? FrozenVectorBindingSchema.parse(input.vectorBinding)
        : VectorUnavailableSchema.parse(input.vectorBinding)
    if (
      (input.compatibilityEpoch !== null && input.embeddingProfileId === null) ||
      (vectorBinding.state === 'available' &&
        (vectorBinding.profileId !== input.embeddingProfileId || vectorBinding.compatibilityEpoch !== input.compatibilityEpoch))
    )
      throw new Error('MANIFEST_MODEL_BINDING_MISMATCH')
    const roots = input.roots.map(({ root, revision }) => {
      if (root.vaultId !== this.vaultId || !['source', 'note'].includes(root.entityType)) throw new Error('CROSS_VAULT_OR_INVALID_ROOT')
      return { rootType: root.entityType, rootId: root.entityId, revisionId: this.local(revision) }
    })
    const projections = input.projectionEntries.map((ref) => this.local(ref))
    const lexical = input.lexicalEntries.map((ref) => this.local(ref))
    if (
      new Set(roots.map((r) => JSON.stringify([r.rootType, r.rootId]))).size !== roots.length ||
      new Set(projections).size !== projections.length ||
      new Set(lexical).size !== lexical.length
    )
      throw new Error('DUPLICATE_MANIFEST_MEMBER')
    if (
      lexicalBinding.memberHash !== payloadHash(JSON.stringify([...lexical].sort())) ||
      (vectorBinding.state === 'available' && vectorBinding.memberHash !== payloadHash(JSON.stringify([...projections].sort()))) ||
      (vectorBinding.state !== 'available' && projections.length)
    )
      throw new Error('BINDING_MEMBER_HASH_MISMATCH')
    const memberHash = payloadHash(serializeManifestMembership({ lexicalBinding, vectorBinding, roots, projections, lexical }))
    return this.conn
      .transaction(() => {
        const now = Date.now()
        if (input.baseManifest) this.getManifest(input.baseManifest)
        this.conn
          .prepare(
            `INSERT INTO index_manifests(id,base_manifest_id,member_hash,embedding_profile_id,compatibility_epoch,lexical_index_id,lexical_binding,vector_binding,strategy_hash,purpose,state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,'building',?)`
          )
          .run(
            id,
            input.baseManifest?.id ?? null,
            memberHash,
            input.embeddingProfileId,
            input.compatibilityEpoch,
            lexicalBinding.lexicalIndexId,
            JSON.stringify(lexicalBinding),
            JSON.stringify(vectorBinding),
            input.strategyHash,
            input.purpose,
            now
          )
        const insertRoot = this.conn.prepare(
            'INSERT INTO index_manifest_entries(id,manifest_id,root_type,root_id,revision_id,created_at) VALUES(?,?,?,?,?,?)'
          ),
          insertProjection = this.conn.prepare(
            'INSERT INTO manifest_projection_members(id,manifest_id,index_entry_id,created_at) VALUES(?,?,?,?)'
          ),
          insertLexical = this.conn.prepare(
            'INSERT INTO manifest_lexical_members(id,manifest_id,lexical_entry_id,created_at) VALUES(?,?,?,?)'
          )
        for (const root of roots) insertRoot.run(uuidv7(), id, root.rootType, root.rootId, root.revisionId, now)
        for (const entry of projections) insertProjection.run(uuidv7(), id, entry, now)
        for (const entry of lexical) insertLexical.run(uuidv7(), id, entry, now)
        if (payloadHash(storedManifestMembership(this.conn, id)) !== memberHash) throw new Error('MANIFEST_MEMBERSHIP_MISMATCH')
        this.conn.prepare("UPDATE index_manifests SET state='candidate_ready' WHERE id=?").run(id)
        this.pin(input.id, 'candidate', id)
        return this.getManifest(input.id)
      })
      .immediate()
  }
  /** Follow the actual immutable serving sequence, including earlier rollbacks.
   * A superseded state or a caller-supplied audit ID is not publication proof. */
  rollbackProvenance(ref: VaultRef): { publication: VaultRef; targetPublication: VaultRef; gateRun: VaultRef | null } {
    const id = this.local(ref),
      manifest = this.getManifest(ref),
      active = this.active()
    if (!active || manifest.state !== 'superseded' || active.manifest.id === id) throw new Error('ROLLBACK_PUBLICATION_MISMATCH')
    let expected: string | null = active.manifest.id,
      publication: string | null = null,
      visited = 0
    for (const row of this.conn
      .prepare('SELECT id,from_manifest_id,to_manifest_id,gate_run_id,availability FROM index_publications ORDER BY rowid DESC')
      .iterate() as Iterable<{
      id: string
      from_manifest_id: string | null
      to_manifest_id: string
      gate_run_id: string | null
      availability: string
    }>) {
      if (++visited > 100000) throw new Error('ROLLBACK_HISTORY_LIMIT')
      if (row.to_manifest_id !== expected || row.availability !== 'available') throw new Error('ROLLBACK_PUBLICATION_MISMATCH')
      publication ??= row.id
      if (row.to_manifest_id === id)
        return freeze({
          publication: { vaultId: this.vaultId, id: publication },
          targetPublication: { vaultId: this.vaultId, id: row.id },
          gateRun: row.gate_run_id ? { vaultId: this.vaultId, id: row.gate_run_id } : null
        })
      expected = row.from_manifest_id
      if (expected === null) break
    }
    throw new Error('ROLLBACK_PUBLICATION_MISMATCH')
  }
  activate(request: ActivationRequest, validator: ActivationValidator): { manifest: VaultRef; sequence: number } {
    const id = this.local(request.manifest),
      publicationId = this.local(request.publication)
    if (request.expectedActive) this.local(request.expectedActive.manifest)
    for (const ref of [request.gateRun, request.preview, request.rollbackOf]) if (ref) this.local(ref)
    if (!validator || typeof validator.validate !== 'function') throw new Error('ACTIVATION_VALIDATOR_REQUIRED')
    if (
      !/^[A-Z0-9_]+$/.test(request.reasonCode) ||
      !request.actor ||
      !Number.isSafeInteger(request.proof.policyEpoch) ||
      request.proof.policyEpoch < 0
    )
      throw new Error('ACTIVATION_PROOF_INVALID')
    Sha256Schema.parse(request.proof.permissionHash)
    if (request.idempotencyKeyHash !== undefined) Sha256Schema.parse(request.idempotencyKeyHash)
    return this.conn
      .transaction(() => {
        const now = Date.now(),
          manifest = this.getManifest(request.manifest),
          active = this.active()
        const existing = this.conn
          .prepare(
            'SELECT to_manifest_id,from_manifest_id,gate_run_id,preview_id,actor,reason,rollback_of,idempotency_key_hash FROM index_publications WHERE id=?'
          )
          .get(publicationId) as
          | {
              to_manifest_id: string
              from_manifest_id: string | null
              gate_run_id: string | null
              preview_id: string | null
              actor: string
              reason: string
              rollback_of: string | null
              idempotency_key_hash: string | null
            }
          | undefined
        if (
          existing &&
          (request.proof.memberHash !== manifest.memberHash ||
            request.proof.strategyHash !==
              (this.conn.prepare('SELECT strategy_hash FROM index_manifests WHERE id=?').get(id) as { strategy_hash: string })
                .strategy_hash)
        )
          throw new Error('PUBLICATION_IDEMPOTENCY_CONFLICT')
        if (existing) {
          if (
            existing.to_manifest_id !== id ||
            existing.from_manifest_id !== (request.expectedActive?.manifest.id ?? null) ||
            existing.gate_run_id !== (request.gateRun?.id ?? null) ||
            existing.preview_id !== (request.preview?.id ?? null) ||
            existing.actor !== request.actor ||
            existing.reason !== request.reasonCode ||
            existing.rollback_of !== (request.rollbackOf?.id ?? null) ||
            existing.idempotency_key_hash !== (request.idempotencyKeyHash ?? null) ||
            active?.manifest.id !== id
          )
            throw new Error('PUBLICATION_IDEMPOTENCY_CONFLICT')
          return active
        }
        if (
          (active?.manifest.id ?? null) !== (request.expectedActive?.manifest.id ?? null) ||
          (active?.sequence ?? 0) !== (request.expectedActive?.sequence ?? 0)
        )
          throw new Error('ACTIVE_CAS_CONFLICT')
        if (manifest.memberHash !== request.proof.memberHash) throw new Error('STALE_MEMBERSHIP_PROOF')
        const stored = this.conn.prepare('SELECT strategy_hash FROM index_manifests WHERE id=?').get(id) as { strategy_hash: string }
        if (stored.strategy_hash !== request.proof.strategyHash) throw new Error('STALE_CONFIGURATION_PROOF')
        if (
          request.proof.sourceEpochs.length !== manifest.roots.length ||
          new Set(request.proof.sourceEpochs.map((s) => s.revisionId)).size !== manifest.roots.length
        )
          throw new Error('SOURCE_EPOCH_PROOF_INVALID')
        if (request.rollbackOf) {
          if (this.rollbackProvenance(request.manifest).publication.id !== request.rollbackOf.id)
            throw new Error('ROLLBACK_PUBLICATION_MISMATCH')
        } else if (
          manifest.baseManifestId !== (active?.manifest.id ?? null) ||
          !['candidate_ready', 'gate_passed'].includes(manifest.state)
        )
          throw new Error('MANIFEST_NOT_ACTIVATABLE')
        for (const root of manifest.roots) {
          const rev = this.conn.prepare('SELECT source_epoch,origin FROM representation_revisions WHERE id=?').get(root.revisionId) as {
            source_epoch: number
            origin: string
          }
          if (request.proof.sourceEpochs.find((s) => s.revisionId === root.revisionId)?.epoch !== rev.source_epoch)
            throw new Error('STALE_SOURCE_PROOF')
          const humanAncestry = this.conn
            .prepare(
              `WITH RECURSIVE parents(id,parent_revision_id,origin) AS (
              SELECT id,parent_revision_id,origin FROM representation_revisions WHERE id=?
              UNION SELECT r.id,r.parent_revision_id,r.origin FROM representation_revisions r JOIN parents p ON r.id=p.parent_revision_id
            ) SELECT 1 FROM parents WHERE origin='human' LIMIT 1`
            )
            .get(root.revisionId)
          if (manifest.purpose === 'ingest' && !request.rollbackOf && (rev.origin !== 'machine' || humanAncestry)) {
            const alreadyServing =
              active &&
              this.conn
                .prepare('SELECT 1 FROM index_manifest_entries WHERE manifest_id=? AND revision_id=?')
                .get(active.manifest.id, root.revisionId)
            if (!alreadyServing) throw new Error('CORRECTION_CANNOT_ACTIVATE_AS_INGEST')
          }
          // A passing retrieval score does not prove that a machine reparse
          // retained human intent. It must first be materialized as a human
          // revision by the correction owner, including explicit discard.
          if (manifest.purpose === 'health_correction' && rev.origin === 'machine' && humanAncestry)
            throw new Error('CORRECTION_REQUIRES_HUMAN_REVISION')
        }
        if (manifest.purpose === 'health_correction') {
          if (
            !request.gateRun ||
            !request.preview ||
            !this.conn
              .prepare(
                `SELECT 1 FROM quality_gate_runs g JOIN eval_runs r ON r.id=g.eval_run_id JOIN eval_plans p ON p.id=r.eval_plan_id
                JOIN json_each(p.configurations) c
                JOIN eval_expected_matrix m ON m.plan_id=p.id AND m.configuration_id=json_extract(c.value,'$.id') AND m.dataset_version_id=p.dataset_version_id
                WHERE g.id=? AND g.decision='pass' AND r.status='complete' AND p.frozen_at IS NOT NULL
                AND p.gate_policy_id=g.policy_id AND p.candidate_manifest_id=?
                AND json_extract(c.value,'$.role')='candidate' AND json_extract(c.value,'$.manifestId')=p.candidate_manifest_id
                AND json_extract(c.value,'$.strategyHash')=?
                AND p.result_kind IN ('real_format_parse','retrieval_only','normal_chain_answer')
                AND r.result_kind=p.result_kind AND r.control_hash=p.control_hash AND r.rubric_hash=p.rubric_hash AND r.metric_version=p.metric_version
                AND p.dataset_hash IS NOT NULL AND p.rubric_hash IS NOT NULL AND p.confirmation_actor IS NOT NULL AND p.confirmation_preview_id IS NOT NULL
                AND json_extract(p.result_selection_policy,'$.selection')='first_valid_completion'
                AND (SELECT count(*) FROM eval_expected_matrix x WHERE x.plan_id=p.id)=
                  (SELECT count(*) FROM eval_cases x WHERE x.version_id=p.dataset_version_id)*json_array_length(p.configurations)*p.repetitions`
              )
              .get(request.gateRun.id, id, request.proof.strategyHash)
          )
            throw new Error('HEALTH_GATE_REQUIRED')
          if (!request.rollbackOf && manifest.state !== 'gate_passed') throw new Error('HEALTH_GATE_REQUIRED')
        }
        if (request.preview) {
          const result = this.conn
            .prepare(
              `UPDATE change_previews SET consumed_at=? WHERE id=? AND consumed_at IS NULL AND expires_at>? AND base_manifest_id IS ? AND content_hash=? AND permission_hash=? AND config_hash=? AND action=?`
            )
            .run(
              now,
              request.preview.id,
              now,
              active?.manifest.id ?? null,
              manifest.memberHash,
              request.proof.permissionHash,
              request.proof.strategyHash,
              request.rollbackOf ? 'rollback' : 'publish'
            )
          if (result.changes !== 1) throw new Error('PREVIEW_STALE_OR_CONSUMED')
        }
        // Runs under the same write transaction after all immutable proof checks and before CAS.
        // A Promise, undefined, exception or false is a rejection, never a successful placeholder.
        if (validator.validate(freeze({ manifest, request: structuredClone(request), now })) !== true) throw new Error('ACTIVATION_DENIED')
        if (active) this.conn.prepare("UPDATE index_manifests SET state='superseded' WHERE id=?").run(active.manifest.id)
        this.conn.prepare("UPDATE index_manifests SET state='active' WHERE id=?").run(id)
        const sequence = (active?.sequence ?? 0) + 1
        if (active) {
          if (
            this.conn
              .prepare("UPDATE active_index SET manifest_id=?,sequence=? WHERE key='retrieval' AND manifest_id=? AND sequence=?")
              .run(id, sequence, active.manifest.id, active.sequence).changes !== 1
          )
            throw new Error('ACTIVE_CAS_CONFLICT')
        } else this.conn.prepare("INSERT INTO active_index(key,manifest_id,sequence) VALUES('retrieval',?,?)").run(id, sequence)
        this.conn
          .prepare(
            `INSERT INTO index_publications(id,from_manifest_id,to_manifest_id,gate_run_id,preview_id,actor,reason,rollback_of,created_at,availability,idempotency_key_hash) VALUES(?,?,?,?,?,?,?,?,?,'available',?)`
          )
          .run(
            publicationId,
            active?.manifest.id ?? null,
            id,
            request.gateRun?.id ?? null,
            request.preview?.id ?? null,
            request.actor,
            request.reasonCode,
            request.rollbackOf?.id ?? null,
            now,
            request.idempotencyKeyHash ?? null
          )
        this.pin(request.manifest, 'active', 'retrieval')
        this.conn.prepare("DELETE FROM index_pins WHERE manifest_id=? AND owner_type='candidate'").run(id)
        if (active)
          this.conn
            .prepare("DELETE FROM index_pins WHERE manifest_id=? AND owner_type='active' AND owner_id='retrieval'")
            .run(active.manifest.id)
        return freeze({ manifest: { vaultId: this.vaultId, id }, sequence })
      })
      .immediate()
  }
  active(): { manifest: VaultRef; sequence: number } | null {
    const row = this.conn.prepare("SELECT manifest_id,sequence FROM active_index WHERE key='retrieval'").get() as
      { manifest_id: string; sequence: number } | undefined
    return row ? freeze({ manifest: { vaultId: this.vaultId, id: row.manifest_id }, sequence: row.sequence }) : null
  }
  pin(ref: VaultRef, ownerType: 'candidate' | 'reader' | 'history' | 'evaluation' | 'active', ownerId: string): string {
    this.local(ref)
    if (!ownerId) throw new Error('PIN_OWNER_REQUIRED')
    return this.pinManifest(this.getManifest(ref), ownerType, ownerId)
  }
  private pinManifest(
    manifest: StoredManifest,
    ownerType: 'candidate' | 'reader' | 'history' | 'evaluation' | 'active',
    ownerId: string
  ): string {
    const id = manifest.ref.id
    const existing = this.conn
      .prepare('SELECT id FROM index_pins WHERE manifest_id=? AND owner_type=? AND owner_id=?')
      .get(id, ownerType, ownerId) as { id: string } | undefined
    if (existing) return existing.id
    const pinId = uuidv7(),
      physicalIndexId = manifest.vectorBinding.state === 'available' ? manifest.vectorBinding.physicalIndexId : null,
      createdAt = Date.now()
    if (ownerType === 'reader')
      writeRepresentationReaderPin(this.conn, { type: 'acquire', id: pinId, manifestId: id, physicalIndexId, ownerId, createdAt })
    else
      this.conn
        .prepare('INSERT INTO index_pins(id,manifest_id,physical_index_id,owner_type,owner_id,created_at) VALUES(?,?,?,?,?,?)')
        .run(pinId, id, physicalIndexId, ownerType, ownerId, createdAt)
    return pinId
  }
  releaseCandidatePin(ref: VaultRef): void {
    const manifest = this.getManifest(ref)
    if (!['rejected', 'failed', 'canceled'].includes(manifest.state)) throw new Error('CANDIDATE_STILL_LIVE')
    this.conn
      .prepare("DELETE FROM index_pins WHERE manifest_id=? AND owner_type='candidate' AND owner_id=?")
      .run(manifest.ref.id, manifest.ref.id)
  }
  releasePin(ref: VaultRef, ownerType: 'reader' | 'history' | 'evaluation', ownerId: string): void {
    const manifestId = this.local(ref)
    if (ownerType === 'reader') writeRepresentationReaderPin(this.conn, { type: 'release', manifestId, ownerId })
    else this.conn.prepare('DELETE FROM index_pins WHERE manifest_id=? AND owner_type=? AND owner_id=?').run(manifestId, ownerType, ownerId)
  }
  acquireReader(
    ref: VaultRef,
    request: Omit<
      RetrievalReadContext,
      'vaultId' | 'manifestId' | 'effectiveEmbeddingProfileId' | 'compatibilityEpoch' | 'lexicalBinding' | 'vectorBinding'
    >
  ): { context: RetrievalReadContext; manifest: StoredManifest; pinId: string } {
    return this.conn
      .transaction(() => {
        const manifest = this.getManifest(ref)
        if (
          !['candidate_ready', 'evaluating', 'gate_passed', 'gate_blocked', 'unconfigured', 'active', 'superseded'].includes(manifest.state)
        )
          throw new Error('MANIFEST_NOT_SEALED')
        const context = RetrievalReadContextSchema.parse({
          ...request,
          vaultId: this.vaultId,
          manifestId: manifest.ref.id,
          effectiveEmbeddingProfileId: manifest.embeddingProfileId,
          compatibilityEpoch: manifest.compatibilityEpoch,
          lexicalBinding: manifest.lexicalBinding,
          vectorBinding: manifest.vectorBinding
        })
        return freeze({ context, manifest, pinId: this.pinManifest(manifest, 'reader', context.requestId) })
      })
      .immediate()
  }
}
