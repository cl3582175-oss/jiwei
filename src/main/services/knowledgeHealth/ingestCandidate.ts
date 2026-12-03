import { v7 as uuidv7 } from 'uuid'
import { setImmediate as yieldToEventLoop } from 'node:timers/promises'
import type { JobContext, JobExecutionLease } from '../jobs'
import { JobInputGuard, assertParserJobInput, assertOwnedJobInput, readNativeParserInput } from './jobInput'
import { createNativeNoteArtifact } from '../parsers/nativeUnits'
import { readNativeArtifact } from '../parsers/nativeDocument'
import { createKnowledgeAccess } from './access'
import { withRegisteredKnowledgeWrite } from './vault'
import { payloadHash } from '../../db/derivedPayloads'
import { copyVectorRevisionPlan, createPhysicalIndex, selectedPhysicalIndex } from '../../db/vectorIndexes'
import { normalizeEmbeddingVector } from '../ai/embeddingResponse'
import { LEXICAL_SERIALIZATION, LEXICAL_NORMALIZATION } from '../../lib/lexical'
import { IndexCandidateReceiptSchema, type IndexCandidateReceipt, type SourceRef } from '@shared/ragCore'
import { notifyHealthCommit } from './notifications'
import { RepresentationOverrides } from './overrides'
import { userId } from '../device'
import { assertCorrectionRevision, assertCorrectionCurrent, type CorrectionBuildLease } from './draftCorrectionAuthority'
import {
  RepresentationStore,
  type OpenedRepresentationVault,
  type RevisionBundle,
  type ActivationRequest,
  type StoredManifest
} from '../ai/representationStore'

export interface IngestVector {
  projectionId: string
  actualInputHash: string
  vector: number[]
}

const ingestPublicationQueue = new WeakMap<OpenedRepresentationVault['connection'], Promise<void>>()
const PREPARATION_SLICE_MS = 16

/** Ordinary machine ingestion only. Human corrections still require their own
 * preview and quality gate. The queue attempt and each selected original are
 * revalidated inside the same transaction as the active-pointer CAS. */
export async function publishIngestRevision(
  opened: OpenedRepresentationVault,
  ctx: JobContext,
  bundle: RevisionBundle,
  vectors: readonly IngestVector[]
) {
  // Parsing can proceed concurrently. Serialize ordinary publication from
  // the moment it reads the active manifest through sibling capture and CAS.
  const db = opened.connection,
    previous = ingestPublicationQueue.get(db) ?? Promise.resolve(),
    operation = previous.then(() => produceRevision(opened, ctx, bundle, vectors, 'ingest')),
    tail = operation.then(
      () => undefined,
      () => undefined
    )
  ingestPublicationQueue.set(db, tail)
  try {
    return await operation
  } finally {
    if (ingestPublicationQueue.get(db) === tail) ingestPublicationQueue.delete(db)
  }
}

export function stageIngestCandidate(
  opened: OpenedRepresentationVault,
  ctx: JobContext,
  bundle: RevisionBundle,
  vectors: readonly IngestVector[]
): Promise<IndexCandidateReceipt> {
  return produceRevision(opened, ctx, bundle, vectors, 'health_correction')
}

export function stageCorrectionCandidate(
  opened: OpenedRepresentationVault,
  ctx: JobContext,
  bundle: RevisionBundle,
  vectors: readonly IngestVector[],
  correction: CorrectionBuildLease
): Promise<IndexCandidateReceipt> {
  return produceRevision(opened, ctx, bundle, vectors, 'health_correction', correction)
}

/** Changed strategy or inherited human intent requires a separate candidate,
 * even when the parser recipe itself stayed unchanged. */
export function requiresIndexCandidate(opened: OpenedRepresentationVault, bundle: RevisionBundle): boolean {
  const store = new RepresentationStore(opened),
    active = store.active()
  if (!active) return false
  const root = bundle.sourceIR.rootRef,
    prior = store.getManifest(active.manifest).roots.find((r) => r.rootType === root.entityType && r.rootId === root.entityId)
  if (!prior) return false
  const db = opened.connection
  const revision = db.prepare('SELECT recipe_id FROM representation_revisions WHERE id=?').get(prior.revisionId) as {
    recipe_id: string
  }
  if (revision.recipe_id !== bundle.recipeId) {
    // Toggling vector projection keeps the structural recipe intact. Human
    // lineage and any change to the parser or structural rules still require review.
    const sameStructure = db
      .prepare(
        `SELECT 1 FROM processing_recipes previous JOIN processing_recipes next ON next.id=?
      WHERE previous.id=?
        AND ((json_type(previous.config,'$.embeddingProfileId')='null')<>(json_type(next.config,'$.embeddingProfileId')='null')
          OR EXISTS (SELECT 1 FROM vector_revision_plans p JOIN index_manifests m ON m.id=?
            WHERE p.revision_id=? AND p.physical_index_id=json_extract(m.vector_binding,'$.physicalIndexId')))
        AND json_remove(previous.config,'$.embeddingProfileId')=json_remove(next.config,'$.embeddingProfileId')`
      )
      .get(bundle.recipeId, revision.recipe_id, active.manifest.id, prior.revisionId)
    if (!sameStructure) return true
  }
  return !!db
    .prepare(
      `WITH RECURSIVE parents(id,parent_revision_id,origin) AS (
    SELECT id,parent_revision_id,origin FROM representation_revisions WHERE id=?
    UNION SELECT r.id,r.parent_revision_id,r.origin FROM representation_revisions r JOIN parents p ON r.id=p.parent_revision_id
  ) SELECT 1 FROM parents WHERE origin='human' LIMIT 1`
    )
    .get(prior.revisionId)
}

type Publication = { manifest: { vaultId: string; id: string }; sequence: number }

function retainedVectorManifest(
  opened: OpenedRepresentationVault,
  store: RepresentationStore,
  previous: StoredManifest,
  binding: NonNullable<JobInputGuard['proof']['embedding']>
): StoredManifest | null {
  if (previous.vectorBinding.state === 'available') return previous
  if (!previous.baseManifestId) return null
  // Keyword-only generations keep their archived ancestors for rollback.
  // An unchanged original can reuse a ready row from that same model epoch.
  const retained = opened.connection
    .prepare(
      `WITH RECURSIVE lineage(id, depth) AS (
      SELECT ?, 0
      UNION ALL
      SELECT m.base_manifest_id, l.depth + 1 FROM lineage l JOIN index_manifests m ON m.id=l.id
      WHERE m.base_manifest_id IS NOT NULL
    )
    SELECT m.id FROM lineage l JOIN index_manifests m ON m.id=l.id
    JOIN vector_index_catalog v ON v.id=json_extract(m.vector_binding,'$.physicalIndexId')
    WHERE m.state='superseded' AND m.embedding_profile_id=? AND m.compatibility_epoch=?
      AND json_extract(m.vector_binding,'$.state')='available' AND v.state='ready'
    ORDER BY l.depth LIMIT 1`
    )
    .get(previous.baseManifestId, binding.id, binding.epoch) as { id: string } | undefined
  return retained ? store.getManifest({ vaultId: opened.vaultId, id: retained.id }) : null
}

/** A parser returning no projections cannot certify an empty original. Rebuild
 * the existing native adapter from this execution owner's actual Yjs snapshot
 * and supplements; uncertain/image-only or nonempty inputs still fail closed. */
function emptyNativeNoteInput(
  opened: OpenedRepresentationVault,
  guard: JobInputGuard,
  execution: JobExecutionLease,
  bundle: RevisionBundle
): boolean {
  const ir = bundle.sourceIR
  if (
    guard.proof.original.root.entityType !== 'note' ||
    ir.formatFamily !== 'native' ||
    ir.nodes.some((node) => !!node.text?.trim()) ||
    bundle.units.some((unit) => !!unit.text.trim()) ||
    ir.contentInventory.unavailable.spans.length ||
    ir.contentInventory.unknown.spans.length
  )
    return false
  const snapshot = readNativeParserInput(guard, opened.connection, opened.vaultId, execution)
  if (snapshot.kind !== 'note') return false
  const artifact = createNativeNoteArtifact(snapshot.noteId, snapshot.state, snapshot.supplements),
    actual = readNativeArtifact(artifact)
  return (
    artifact.hash === ir.artifactHash &&
    actual.nodes.length > 0 &&
    bundle.units.length === actual.nodes.length &&
    actual.nodes.every((node) => !node.unavailable && !node.issues.length && !node.text?.trim())
  )
}

function produceRevision(
  opened: OpenedRepresentationVault,
  ctx: JobContext,
  bundle: RevisionBundle,
  vectors: readonly IngestVector[],
  purpose: 'ingest'
): Promise<Publication>
function produceRevision(
  opened: OpenedRepresentationVault,
  ctx: JobContext,
  bundle: RevisionBundle,
  vectors: readonly IngestVector[],
  purpose: 'health_correction',
  correction?: CorrectionBuildLease
): Promise<IndexCandidateReceipt>
async function produceRevision(
  opened: OpenedRepresentationVault,
  ctx: JobContext,
  bundle: RevisionBundle,
  vectors: readonly IngestVector[],
  purpose: 'ingest' | 'health_correction',
  correction?: CorrectionBuildLease
) {
  const db = opened.connection,
    primary = ctx.inputGuard,
    execution = ctx.executionLease
  if (!primary || !execution || !ctx.commit) throw new Error('INGEST_JOB_AUTHORITY_REQUIRED')
  assertParserJobInput(primary, db, opened.vaultId, execution)
  if (correction) assertCorrectionRevision(correction, opened, execution, bundle)
  else if (bundle.origin !== 'machine' || bundle.units.some((u) => u.unit.basis === 'human' || u.unit.manualConstraintRefs.length))
    throw new Error('CORRECTION_CANNOT_ACTIVATE_AS_INGEST')
  const binding = primary.proof.embedding,
    store = new RepresentationStore(opened),
    expectedActive = store.active(),
    previous = expectedActive ? store.getManifest(expectedActive.manifest) : null,
    addedGuards: JobInputGuard[] = [],
    staleSiblings: { type: 'source' | 'note'; id: string }[] = [],
    roots = [{ root: primary.proof.original.root, revision: bundle.revision, guard: primary }],
    access = createKnowledgeAccess(db, opened.vaultId)
  if (purpose === 'ingest' && requiresIndexCandidate(opened, bundle)) throw new Error('CANDIDATE_GATE_REQUIRED')
  // The serving root is the inherited baseline. A transient parser result has
  // no authority to drop that lineage or choose a sibling/private draft as its
  // parent. Freeze it alongside the expected active generation used by CAS.
  const parent = previous?.roots.find(
      (root) => root.rootType === primary.proof.original.root.entityType && root.rootId === primary.proof.original.root.entityId
    ),
    parentRevision = correction ? bundle.parentRevision : parent ? { vaultId: opened.vaultId, id: parent.revisionId } : null
  if (
    !correction &&
    bundle.parentRevision &&
    (bundle.parentRevision.vaultId !== opened.vaultId || bundle.parentRevision.id !== parentRevision?.id)
  )
    throw new Error('INGEST_PARENT_REVISION_MISMATCH')
  // A source builder may retain unchanged revisions only after the real guard
  // owner captures those originals for this live execution as well. No stored
  // proof or caller-supplied epoch is a substitute for those capabilities.
  try {
    // A different serving vector space remains selected until its full rebuild.
    // A lexical generation can add vectors while retaining all selected terms.
    if (
      previous?.roots.length &&
      previous.embeddingProfileId !== null &&
      binding &&
      (previous.embeddingProfileId !== binding.id || previous.compatibilityEpoch !== binding.epoch)
    )
      throw new Error('INGEST_REBUILD_REQUIRED')
    let yieldAfter = performance.now() + PREPARATION_SLICE_MS
    for (const old of previous?.roots ?? []) {
      // Retained notes can resolve entirely in microtasks. Let Main service
      // input between preparation slices before the synchronous publication.
      if (performance.now() >= yieldAfter) {
        await yieldToEventLoop(undefined, { signal: ctx.signal })
        yieldAfter = performance.now() + PREPARATION_SLICE_MS
      }
      if (old.rootType === primary.proof.original.root.entityType && old.rootId === primary.proof.original.root.entityId) continue
      const root = { vaultId: opened.vaultId, entityType: old.rootType as 'source' | 'note', entityId: old.rootId },
        policy = access.policyStamp()
      if (
        access.authorize({ rootRef: root, purpose: 'semantic_judgment', sink: { type: 'local' } }, policy).decision !== 'allowed' ||
        access.authorize({ rootRef: root, purpose: 'persistence', sink: { type: 'local' } }, policy).decision !== 'allowed'
      )
        continue
      let guard: JobInputGuard
      try {
        guard = await JobInputGuard.captureRetained(opened, old.revisionId, ctx.signal, execution, {
          ...(binding
            ? { projectionTarget: { profileId: binding.id, epochId: binding.epoch, profileHash: binding.hash } }
            : { manifestProfileId: null })
        })
      } catch (error) {
        // One changed or revoked sibling must not block every other source's
        // publication. Its revision leaves this generation and its own ingest
        // request rebuilds it from the current original.
        if (ctx.signal?.aborted || !(error instanceof Error) || !/STALE|SOURCE_|CHANGED|UNAVAILABLE/.test(error.message)) throw error
        staleSiblings.push({ type: root.entityType, id: root.entityId })
        continue
      }
      addedGuards.push(guard)
      roots.push({ root, revision: { vaultId: opened.vaultId, id: old.revisionId }, guard })
    }
    ctx.signal?.throwIfAborted()
    const guards = roots.map(({ guard }) => guard)
    const profile = binding
        ? (db.prepare('SELECT output_dimension FROM embedding_profiles WHERE id=?').get(binding.id) as { output_dimension: number })
        : null,
      supplied = new Map(vectors.map((v) => [v.projectionId, v]))
    const emptyNote = purpose === 'ingest' && !bundle.projections.length && emptyNativeNoteInput(opened, primary, execution, bundle)
    if (
      (binding && !correction && !bundle.projections.length && !emptyNote) ||
      (!binding && bundle.projections.length) ||
      supplied.size !== vectors.length ||
      supplied.size !== bundle.projections.length
    )
      throw new Error('INGEST_VECTOR_COVERAGE_MISMATCH')
    const encoded = bundle.projections.map(({ projection, actualInput }) => {
      const item = supplied.get(projection.projectionId)
      if (
        !binding ||
        !profile ||
        !item ||
        item.actualInputHash !== projection.actualInputHash ||
        payloadHash(actualInput) !== item.actualInputHash ||
        projection.profileId !== binding.id ||
        projection.tokenMeasurement.state !== 'exact' ||
        projection.coverageState !== 'complete'
      )
        throw new Error('INGEST_VECTOR_BINDING_MISMATCH')
      return { projection, bytes: Buffer.from(new Float32Array(normalizeEmbeddingVector(item.vector, profile.output_dimension)).buffer) }
    })
    const permissionHash = () =>
      indexPermissionHash(
        access,
        roots.map(({ root }) => root)
      )
    const strategyHash = indexStrategyHash(primary, guards),
      inheritedBinding = !binding && purpose === 'ingest' && previous ? store.retainableServingVectors(previous) : null,
      vectorBase = previous && binding ? retainedVectorManifest(opened, store, previous, binding) : inheritedBinding ? previous : null,
      profileId = binding?.id ?? inheritedBinding?.profileId,
      compatibilityEpoch = binding?.epoch ?? inheritedBinding?.compatibilityEpoch
    const write = () => {
      for (const guard of guards) assertOwnedJobInput(guard, db, opened.vaultId, execution)
      const permission = permissionHash()
      const ref = (id = uuidv7()) => ({ vaultId: opened.vaultId, id }),
        now = Date.now(),
        generation = (db.prepare('SELECT COALESCE(MAX(generation),0)+1 n FROM vector_index_catalog').get() as { n: number }).n,
        priorVector = vectorBase?.vectorBinding,
        priorPhysical =
          priorVector?.state === 'available' && priorVector.profileId === profileId && priorVector.compatibilityEpoch === compatibilityEpoch
            ? selectedPhysicalIndex(db, priorVector)
            : null,
        sharedPhysical = purpose === 'ingest' && priorPhysical?.state === 'ready' ? priorPhysical : null,
        physical = sharedPhysical ?? (binding ? createPhysicalIndex(db, binding.id, binding.epoch, generation) : null),
        lexical = ref(),
        schemaHash = payloadHash(`rag_lexical_fts(text,identifiers,fields)/${LEXICAL_SERIALIZATION}/${LEXICAL_NORMALIZATION}`),
        projectionEntries: { vaultId: string; id: string }[] = [],
        lexicalEntries: { vaultId: string; id: string }[] = []
      store.writeGuardedRevision({ ...bundle, parentRevision }, primary, execution, correction)
      if (
        !correction &&
        parentRevision &&
        db
          .prepare('SELECT 1 FROM retrieval_chunk_revisions WHERE revision_id=? AND json_array_length(manual_constraint_refs)>0 LIMIT 1')
          .get(parentRevision.id)
      ) {
        // Reparse correspondence belongs to the current UI user; only the
        // serving parent's applied refs are read, never a private working draft.
        // Keep machine bytes intact. Adoption and human candidate construction
        // still require the existing explicit review/confirmation path.
        new RepresentationOverrides(db, opened.vaultId, userId()).prepare({
          ref: primary.proof.original.root,
          candidateRevisionId: bundle.revision.id
        })
      }
      db.prepare(
        `INSERT INTO lexical_index_catalog(id,generation,schema_hash,serialization_version,state,created_at)
        VALUES(?,?,?,?,'building',?)`
      ).run(lexical.id, generation, schemaHash, LEXICAL_SERIALIZATION, now)
      const insert = physical ? db.prepare(`INSERT INTO ${physical.table_name}(rowid,embedding) VALUES(?,?)`) : null,
        entry = db.prepare(`INSERT INTO index_revision_entries(id,projection_id,chunk_revision_id,embedding_profile_id,
          compatibility_epoch,physical_index_id,actual_input_hash,vec_rowid,state,created_at) VALUES(?,?,?,?,?,?,?,?,'ready',?)`)
      // Metadata survives physical erasure. Allocate after every committed row
      // identity, including tombstones that a historical manifest still names.
      let rowid = sharedPhysical
        ? (db
            .prepare('SELECT COALESCE(MAX(vec_rowid),0) FROM index_revision_entries WHERE physical_index_id=?')
            .pluck()
            .get(sharedPhysical.id) as number)
        : 0
      const addVector = (projectionId: string, chunkId: string, actualInputHash: string, bytes: Buffer) => {
        if (!insert || !physical || !binding) throw new Error('INGEST_VECTOR_BINDING_MISMATCH')
        const id = ref()
        rowid++
        insert.run(BigInt(rowid), bytes)
        entry.run(id.id, projectionId, chunkId, binding.id, binding.epoch, physical.id, actualInputHash, rowid, now)
        projectionEntries.push(id)
      }
      for (const item of encoded) {
        const chunk = bundle.units.find((u) => u.unit.unitId === item.projection.semanticUnitId)
        if (!chunk?.unit.enabled) throw new Error('INGEST_PROJECTION_OWNER_INVALID')
        addVector(item.projection.projectionId, chunk.chunkId, item.projection.actualInputHash, item.bytes)
      }
      if (priorPhysical && vectorBase) {
        const members = db.prepare(
          `SELECT e.id,e.projection_id,e.chunk_revision_id,e.actual_input_hash,e.vec_rowid
          FROM manifest_projection_members m JOIN index_revision_entries e ON e.id=m.index_entry_id
          JOIN retrieval_projections p ON p.id=e.projection_id
          WHERE m.manifest_id=? AND p.revision_id=? AND e.physical_index_id=? AND e.state='ready'`
        )
        const readVector = sharedPhysical ? null : db.prepare(`SELECT embedding FROM ${priorPhysical.table_name} WHERE rowid=?`)
        for (const selected of roots.slice(1)) {
          if (readVector && physical) copyVectorRevisionPlan(db, priorPhysical.id, physical.id, selected.revision.id)
          const entries = members.all(vectorBase.ref.id, selected.revision.id, priorPhysical.id) as {
            id: string
            projection_id: string
            chunk_revision_id: string
            actual_input_hash: string
            vec_rowid: number
          }[]
          for (const e of entries) {
            if (!readVector) {
              projectionEntries.push(ref(e.id))
              continue
            }
            const v = readVector.get(e.vec_rowid) as { embedding: Buffer } | undefined
            if (!v || !profile || v.embedding.length !== profile.output_dimension * 4) throw new Error('INGEST_REUSED_VECTOR_UNAVAILABLE')
            addVector(e.projection_id, e.chunk_revision_id, e.actual_input_hash, v.embedding)
          }
        }
      }
      const chunks = membershipByRevision(
        enabledRevisionChunks(
          db,
          roots.map(({ revision }) => revision.id)
        )
      )
      const retainedLexical =
        previous?.lexicalBinding.schemaHash === schemaHash && previous.lexicalBinding.serializationVersion === LEXICAL_SERIALIZATION
          ? membershipByRevision(
              db
                .prepare(
                  `SELECT c.revision_id,e.id FROM manifest_lexical_members m JOIN lexical_index_entries e ON e.id=m.lexical_entry_id
                  JOIN retrieval_chunk_revisions c ON c.id=e.chunk_revision_id
                  WHERE m.manifest_id=? AND c.enabled=1 AND e.state='ready' AND e.serialization_version=?`
                )
                .all(previous.ref.id, LEXICAL_SERIALIZATION) as RevisionMember[]
            )
          : null
      for (const selected of roots) {
        const chunkIds = chunks.get(selected.revision.id) ?? [],
          reused = retainedLexical?.get(selected.revision.id) ?? []
        if (selected !== roots[0] && retainedLexical && reused.length === chunkIds.length) {
          for (const id of reused) lexicalEntries.push(ref(id))
          continue
        }
        for (const chunkId of chunkIds)
          lexicalEntries.push(
            store.writeGuardedLexicalEntry(
              { id: ref(), lexicalIndex: lexical, chunkRevision: ref(chunkId), scope: selected.guard.proof.persistenceScope! },
              selected.guard,
              execution
            )
          )
      }
      if (physical && !sharedPhysical) db.prepare("UPDATE vector_index_catalog SET state='ready' WHERE id=?").run(physical.id)
      db.prepare("UPDATE lexical_index_catalog SET state='ready' WHERE id=?").run(lexical.id)
      const selectedVectors =
        physical && profileId && compatibilityEpoch && (binding || inheritedBinding)
          ? {
              state: 'available' as const,
              physicalIndexId: physical.id,
              generation: physical.generation,
              schemaHash: physical.schema_hash,
              profileId,
              compatibilityEpoch,
              memberHash: payloadHash(JSON.stringify(projectionEntries.map((e) => e.id).sort()))
            }
          : { state: 'vector_unavailable' as const, reasonCode: 'EMBEDDING_MODEL_NOT_INSTALLED' }
      const stage = db.transaction((vectorBinding: StoredManifest['vectorBinding'], entries: typeof projectionEntries) => {
        const manifest = store.createGuardedManifest(
          {
            id: ref(correction ? assertCorrectionCurrent(correction, opened, execution).candidateManifestId : undefined),
            baseManifest: expectedActive?.manifest ?? null,
            roots,
            projectionEntries: entries,
            lexicalEntries,
            lexicalBinding: {
              lexicalIndexId: lexical.id,
              generation,
              schemaHash,
              serializationVersion: LEXICAL_SERIALIZATION,
              memberHash: payloadHash(JSON.stringify(lexicalEntries.map((e) => e.id).sort()))
            },
            vectorBinding,
            embeddingProfileId: vectorBinding.state === 'available' ? vectorBinding.profileId : null,
            compatibilityEpoch: vectorBinding.state === 'available' ? vectorBinding.compatibilityEpoch : null,
            strategyHash,
            purpose
          },
          guards,
          execution
        )
        if (!validateIndexMembership(opened, manifest)) throw new Error('INGEST_INDEX_COVERAGE_MISMATCH')
        return manifest
      })
      let manifest: StoredManifest
      try {
        manifest = stage(selectedVectors, projectionEntries)
      } catch (error) {
        if (!inheritedBinding || !(error instanceof Error) || error.message !== 'INGEST_INDEX_COVERAGE_MISMATCH') throw error
        // The savepoint removed the invalid candidate. The newly indexed
        // lexical data can still publish without the damaged old vectors.
        manifest = stage({ state: 'vector_unavailable', reasonCode: 'SELECTED_VECTOR_INDEX_UNAVAILABLE' }, [])
      }
      const request: ActivationRequest = {
        publication: ref(),
        manifest: manifest.ref,
        expectedActive,
        proof: {
          memberHash: manifest.memberHash,
          strategyHash,
          policyEpoch: primary.proof.policyEpoch,
          permissionHash: permission,
          sourceEpochs: roots.map(({ revision, guard }) => ({ revisionId: revision.id, epoch: guard.proof.original.sourceEpoch }))
        },
        actor: 'ordinary-ingest',
        reasonCode: 'SOURCE_INGEST',
        gateRun: null,
        preview: null,
        rollbackOf: null
      }
      if (purpose === 'health_correction')
        return IndexCandidateReceiptSchema.parse({
          state: 'candidate_ready',
          purpose,
          manifest: manifest.ref,
          expectedActive,
          builtRoot: primary.proof.original.root,
          recipeId: bundle.recipeId,
          recipeRevision: (primary.proof.recipe as { revision: number }).revision,
          memberHash: manifest.memberHash,
          strategyHash,
          configurationHash: primary.proof.configurationHash,
          permissionHash: permission,
          policyEpoch: primary.proof.policyEpoch,
          sourceEpochs: request.proof.sourceEpochs
        })
      return store.activateGuarded(
        request,
        guards,
        {
          validate: ({ manifest: selected, request: proof }) => {
            if (
              selected.purpose !== 'ingest' ||
              permissionHash() !== proof.proof.permissionHash ||
              access.policyStamp().epoch !== proof.proof.policyEpoch
            )
              return false
            return validateIndexMembership(opened, selected)
          }
        },
        execution
      )
    }
    const processing = purpose === 'ingest' ? ctx.processing : undefined
    const buildsLexical = bundle.units.some(({ unit }) => unit.enabled),
      buildsVectors = !!binding && encoded.length > 0
    if (buildsLexical) processing?.('lexical_index', 'running')
    if (buildsVectors) processing?.('vector_index', 'running')
    const result = ctx.commit(() =>
      withRegisteredKnowledgeWrite(db, opened.vaultId, () => {
        const publication = write()
        // The terminal facts and the serving pointer share the same commit.
        if (buildsLexical) processing?.('lexical_index', 'ready')
        else processing?.('lexical_index', 'skipped', undefined, 'NO_ENABLED_INDEX_UNITS')
        if (buildsVectors) processing?.('vector_index', 'ready')
        else if (primary.proof.lexicalOnly) processing?.('vector_index', 'skipped', undefined, 'LEXICAL_ONLY_INGEST')
        return publication
      })
    )
    notifyHealthCommit(purpose === 'ingest' ? 'ingest_publication' : 'candidate', opened.vaultId, [result.manifest.id])
    if (staleSiblings.length) setTimeout(() => void import('../ai/indexer').then((m) => m.requestIndex()), 1000)
    return result
  } finally {
    for (const guard of addedGuards) guard.dispose()
  }
}

export function indexPermissionHash(access: ReturnType<typeof createKnowledgeAccess>, roots: readonly SourceRef[]): string {
  const policy = access.policyStamp()
  return payloadHash(
    JSON.stringify({
      policy: policy.epoch,
      roots: roots
        .map((root) => [
          [root.vaultId, root.entityType, root.entityId],
          access.authorize({ rootRef: root, purpose: 'semantic_judgment', sink: { type: 'local' } }, policy),
          access.authorize({ rootRef: root, purpose: 'persistence', sink: { type: 'local' } }, policy)
        ])
        .sort((a, b) => JSON.stringify(a[0]).localeCompare(JSON.stringify(b[0])))
    })
  )
}

export function indexStrategyHash(primary: JobInputGuard, guards: readonly JobInputGuard[]): string {
  return payloadHash(
    JSON.stringify({
      pipeline: 'ordinary-structural-ingest-v1',
      lexical: { serialization: LEXICAL_SERIALIZATION, normalization: LEXICAL_NORMALIZATION },
      profile: primary.proof.embedding,
      configuration: primary.proof.configurationHash,
      // Include the producer selection revision (including change/restore), while
      // retained originals remain bound to their own immutable recipes.
      producer: primary.proof.recipe,
      recipes: guards
        .map((g) => {
          const recipe = g.proof.recipe as { id: string; hash: string }
          return {
            root: [g.proof.original.root.entityType, g.proof.original.root.entityId],
            id: recipe.id,
            hash: recipe.hash,
            parserHash: g.proof.parserHash,
            ...(g.proof.observation ? { observation: g.proof.observation } : {})
          }
        })
        .sort((a, b) => JSON.stringify(a.root).localeCompare(JSON.stringify(b.root)))
    })
  )
}

type RevisionMember = { revision_id: string; id: string }

function enabledRevisionChunks(db: OpenedRepresentationVault['connection'], revisions: readonly string[]): RevisionMember[] {
  return db
    .prepare(
      `SELECT c.revision_id,c.id FROM json_each(?) requested CROSS JOIN retrieval_chunk_revisions c
       WHERE c.revision_id=requested.value AND c.enabled=1 ORDER BY requested.key,c.ordinal,c.id`
    )
    .all(JSON.stringify(revisions)) as RevisionMember[]
}

function membershipByRevision(rows: readonly RevisionMember[]): Map<string, string[]> {
  const entries = new Map<string, string[]>()
  for (const { revision_id, id } of rows) {
    const ids = entries.get(revision_id)
    if (ids) ids.push(id)
    else entries.set(revision_id, [id])
  }
  return entries
}

/** Complete selected membership, not a nonzero count or a model-success flag. */
export function validateIndexMembership(opened: OpenedRepresentationVault, manifest: StoredManifest): boolean {
  const db = opened.connection,
    vectorBinding = manifest.vectorBinding
  // A lexical-only manifest is complete when every enabled chunk is lexically
  // indexed and no projection is claimed.
  const physical = vectorBinding.state === 'available' ? selectedPhysicalIndex(db, vectorBinding) : null,
    chunks = enabledRevisionChunks(
      db,
      manifest.roots.map((r) => r.revisionId)
    ),
    lexicalChunks = db
      .prepare(
        `SELECT e.chunk_revision_id id FROM manifest_lexical_members m JOIN lexical_index_entries e
      ON e.id=m.lexical_entry_id WHERE m.manifest_id=? AND e.state='ready'`
      )
      .all(manifest.ref.id) as { id: string }[]
  const ids = (rows: { id: string }[]) => JSON.stringify(rows.map((r) => r.id).sort())
  if (!chunks.length || ids(chunks) !== ids(lexicalChunks)) return false
  if (!physical) return !manifest.projectionEntries.length
  const expectedProjections = db
    .prepare(
      `SELECT p.id FROM index_manifest_entries r JOIN retrieval_projections p ON p.revision_id=r.revision_id
     JOIN retrieval_chunk_revisions c ON c.id=p.chunk_revision_id
     LEFT JOIN vector_revision_plans plan ON plan.physical_index_id=? AND plan.revision_id=r.revision_id
     WHERE r.manifest_id=? AND p.embedding_profile_id=? AND c.enabled=1 AND p.projection_index_id IS plan.projection_index_id`
    )
    .all(physical.id, manifest.ref.id, manifest.embeddingProfileId) as { id: string }[]
  const physicalProjections = db
    .prepare(
      `SELECT e.projection_id id FROM manifest_projection_members m JOIN index_revision_entries e ON e.id=m.index_entry_id
      WHERE m.manifest_id=? AND e.physical_index_id=? AND e.state='ready'
      AND EXISTS (SELECT 1 FROM ${physical.table_name} v WHERE v.rowid=e.vec_rowid)`
    )
    .all(manifest.ref.id, physical.id) as { id: string }[]
  return physicalProjections.length === manifest.projectionEntries.length && ids(expectedProjections) === ids(physicalProjections)
}
