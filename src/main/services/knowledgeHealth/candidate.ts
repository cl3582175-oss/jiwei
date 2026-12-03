import { IndexCandidateReceiptSchema, RetrievalProjectionSchema, type IndexCandidateReceipt, type SourceRef } from '@shared/ragCore'
import { RepresentationStore, type OpenedRepresentationVault, type VaultRef, type RevisionBundle } from '../ai/representationStore'
import type { JobContext } from '../jobs'
import { createKnowledgeAccess } from './access'
import { JobInputGuard, assertParserJobInput, jobConfigurationHash } from './jobInput'
import { readRecipeSelection } from './processingRecipe'
import {
  indexPermissionHash,
  indexStrategyHash,
  stageIngestCandidate,
  stageCorrectionCandidate,
  validateIndexMembership,
  type IngestVector
} from './ingestCandidate'
import { notifyHealthCommit } from './notifications'
import { assertCorrectionCurrent, type CorrectionBuildLease } from './draftCorrectionAuthority'
import { payloadHash, payloadScopeKey, readDerivedPayload } from '../../db/derivedPayloads'
import { selectedPhysicalIndex } from '../../db/vectorIndexes'
import { normalizeEmbeddingVector } from '../ai/embeddingResponse'
import { qualifyProjection } from '../ai/representationEncoding'
import { nativeObservationRevisionCurrent } from './nativeObservationInput'

/** Build-only machine candidate. Human patch application and its preview remain
 * with the correction workflow; this does not convert human work to ingest. */
export function buildIndexCandidate(
  opened: OpenedRepresentationVault,
  ctx: JobContext,
  bundle: RevisionBundle,
  vectors: readonly IngestVector[]
): Promise<IndexCandidateReceipt> {
  return stageIngestCandidate(opened, ctx, bundle, vectors)
}

export function buildCorrectionCandidate(
  opened: OpenedRepresentationVault,
  ctx: JobContext,
  bundle: RevisionBundle,
  vectors: readonly IngestVector[],
  correction: CorrectionBuildLease
) {
  return stageCorrectionCandidate(opened, ctx, bundle, vectors, correction)
}

/** Same-root retained vectors remain usable only for the exact full serialized
 * input, context, profile and epoch. Neither a hash nor a physical row is a grant. */
export function readReusableCorrectionVectors(
  opened: OpenedRepresentationVault,
  ctx: JobContext,
  correction: CorrectionBuildLease
): Map<string, number[]> {
  if (!ctx.executionLease || !ctx.inputGuard?.proof.persistenceScope) throw new Error('CORRECTION_JOB_AUTHORITY_REQUIRED')
  const frozen = assertCorrectionCurrent(correction, opened, ctx.executionLease),
    result = new Map<string, number[]>(),
    active = frozen.active,
    profile = frozen.profile!,
    scope = ctx.inputGuard.proof.persistenceScope,
    root = frozen.original.root
  if (!active) return result
  const store = new RepresentationStore(opened),
    manifest = store.getManifest(active.manifest)
  if (
    manifest.embeddingProfileId !== profile.id ||
    manifest.compatibilityEpoch !== frozen.compatibilityEpoch ||
    manifest.vectorBinding.state !== 'available'
  )
    return result
  const physical = selectedPhysicalIndex(opened.connection, manifest.vectorBinding),
    rows = opened.connection
      .prepare(
        `SELECT p.id,p.revision_id,p.actual_input_hash,p.representation_context_hash,p.metadata_payload_id,p.metadata_hash,r.original_content_hash,
      p.payload_scope_key,e.vec_rowid FROM manifest_projection_members m JOIN index_revision_entries e ON e.id=m.index_entry_id
      JOIN retrieval_projections p ON p.id=e.projection_id JOIN representation_revisions r ON r.id=p.revision_id
      WHERE m.manifest_id=? AND r.root_type=? AND r.root_id=? AND r.availability='available' AND p.availability='available'
      AND p.embedding_profile_id=? AND e.embedding_profile_id=? AND e.compatibility_epoch=? AND e.physical_index_id=? AND e.state='ready'
      AND e.actual_input_hash=p.actual_input_hash ORDER BY p.id`
      )
      .all(active.manifest.id, root.entityType, root.entityId, profile.id, profile.id, frozen.compatibilityEpoch, physical.id) as {
      id: string
      revision_id: string
      original_content_hash: string
      actual_input_hash: string
      representation_context_hash: string
      metadata_payload_id: string | null
      metadata_hash: string | null
      payload_scope_key: string | null
      vec_rowid: number
    }[]
  const wanted = new Set(
    frozen.projectionPlan!.inputs.map((item) => `${item.input.actualInputHash}:${item.input.representationContextHash}`)
  )
  for (const row of rows) {
    const key = `${row.actual_input_hash}:${row.representation_context_hash}`
    if (!wanted.has(key) || result.has(key) || row.payload_scope_key !== payloadScopeKey(scope) || !row.metadata_payload_id) continue
    const bytes = readDerivedPayload(opened.connection, row.metadata_payload_id, scope)
    if (!bytes || payloadHash(bytes) !== row.metadata_hash) continue
    const metadata = JSON.parse(bytes.toString())
    if (metadata.serializationVersion !== 'projection-json-v1') continue
    if (JSON.stringify(qualifyProjection(metadata.projection, '')) !== JSON.stringify(metadata.projection)) continue
    const parsed = RetrievalProjectionSchema.safeParse(qualifyProjection(metadata.projection, opened.vaultId))
    if (!parsed.success) continue
    const projection = parsed.data
    if (
      projection.projectionId !== row.id ||
      projection.revisionId !== row.revision_id ||
      projection.actualInputHash !== row.actual_input_hash ||
      projection.profileId !== profile.id ||
      projection.coverageState !== 'complete' ||
      projection.tokenMeasurement.state !== 'exact' ||
      [...projection.orderedSourceSpans, ...projection.contextRefs].some(
        (span) =>
          span.rootRef.vaultId !== opened.vaultId ||
          span.rootRef.entityType !== root.entityType ||
          span.rootRef.entityId !== root.entityId ||
          span.sourceSnapshotHash !== row.original_content_hash
      )
    )
      continue
    const vector = opened.connection.prepare(`SELECT embedding FROM ${physical.table_name} WHERE rowid=?`).get(row.vec_rowid) as
      { embedding: Buffer } | undefined
    if (!vector || vector.embedding.length !== profile.outputDimension * 4) continue
    const copy = Uint8Array.from(vector.embedding),
      values = Array.from(new Float32Array(copy.buffer))
    result.set(key, normalizeEmbeddingVector(values, profile.outputDimension))
  }
  assertCorrectionCurrent(correction, opened, ctx.executionLease)
  return result
}

/** Scheduling optimization only: a receipt never authorizes publication. Keep
 * a pending current candidate instead of rebuilding it on every source edit. */
export function findReusableIndexCandidate(
  opened: OpenedRepresentationVault,
  root: SourceRef,
  recipeId: string,
  selector: string
): IndexCandidateReceipt | null {
  const db = opened.connection,
    active = new RepresentationStore(opened).active(),
    policy = createKnowledgeAccess(db, opened.vaultId).policyStamp(),
    configuration = jobConfigurationHash(db),
    selected = readRecipeSelection(db, selector)
  if (root.vaultId !== opened.vaultId || selected.id !== recipeId) return null
  const rows = db
    .prepare(
      `SELECT j.result,m.id,m.member_hash,m.strategy_hash FROM jobs j
    JOIN index_manifests m ON m.id=json_extract(CASE WHEN json_valid(j.result) THEN j.result ELSE 'null' END,'$.manifest.id')
    JOIN embedding_compatibility_epochs e ON e.id=m.compatibility_epoch
    WHERE j.dedupe_key IN (?,?) AND j.kind='ingest.project' AND j.status='done'
      AND m.purpose='health_correction' AND m.state IN ('candidate_ready','evaluating','gate_passed','gate_blocked','unconfigured')
      AND m.base_manifest_id IS ? AND m.embedding_profile_id=? AND e.state='verified'
      AND (e.lease_expires_at IS NULL OR e.lease_expires_at>?)
      AND e.id=(SELECT id FROM embedding_compatibility_epochs WHERE profile_id=m.embedding_profile_id ORDER BY epoch DESC LIMIT 1)
    ORDER BY j.updated_at DESC`
    )
    .all(
      `ingest:${root.entityType}:${root.entityId}`,
      `candidate:${root.entityType}:${root.entityId}`,
      active?.manifest.id ?? null,
      selected.config.embeddingProfileId,
      Date.now()
    ) as {
    result: string
    id: string
    member_hash: string
    strategy_hash: string
  }[]
  for (const row of rows) {
    const parsed = IndexCandidateReceiptSchema.safeParse(JSON.parse(row.result))
    if (!parsed.success) continue
    const r = parsed.data
    const epochs = new Map(r.sourceEpochs.map((e) => [e.revisionId, e.epoch]))
    if (
      r.manifest.vaultId !== opened.vaultId ||
      r.manifest.id !== row.id ||
      r.memberHash !== row.member_hash ||
      r.strategyHash !== row.strategy_hash ||
      r.builtRoot.entityType !== root.entityType ||
      r.builtRoot.entityId !== root.entityId ||
      r.recipeId !== recipeId ||
      r.recipeRevision !== selected.revision ||
      r.policyEpoch !== policy.epoch ||
      r.configurationHash !== configuration ||
      r.expectedActive?.manifest.id !== active?.manifest.id ||
      (r.expectedActive?.sequence ?? 0) !== (active?.sequence ?? 0)
    )
      continue
    const roots = db
      .prepare(
        `SELECT r.id,r.root_type,r.root_id,r.source_epoch,e.epoch,r.availability FROM index_manifest_entries m
      JOIN representation_revisions r ON r.id=m.revision_id
      JOIN source_input_epochs e ON e.root_type=r.root_type AND e.root_id=r.root_id WHERE m.manifest_id=?`
      )
      .all(row.id) as {
      id: string
      root_type: 'source' | 'note'
      root_id: string
      source_epoch: number
      epoch: number
      availability: string
    }[]
    if (
      roots.length === r.sourceEpochs.length &&
      roots.every(
        (root) =>
          root.availability === 'available' &&
          root.source_epoch === root.epoch &&
          epochs.get(root.id) === root.epoch &&
          nativeObservationRevisionCurrent(opened, { vaultId: opened.vaultId, entityType: root.root_type, entityId: root.root_id }, root.id)
      )
    )
      return r
  }
  return null
}

/** Publication runs in a new live queue execution, even after a build/restart.
 * The serialized receipt is metadata only. It cannot replace source authority,
 * persisted evaluation results or the single-use explicit publication preview. */
export async function publishIndexCandidate(
  opened: OpenedRepresentationVault,
  ctx: JobContext,
  input: IndexCandidateReceipt,
  approval: { gateRun: VaultRef | null; preview: VaultRef | null }
) {
  const receipt = IndexCandidateReceiptSchema.parse(input),
    primary = ctx.inputGuard,
    execution = ctx.executionLease,
    db = opened.connection
  if (!primary || !execution || !ctx.commit) throw new Error('INGEST_JOB_AUTHORITY_REQUIRED')
  assertParserJobInput(primary, db, opened.vaultId, execution)
  const store = new RepresentationStore(opened),
    manifest = store.getManifest(receipt.manifest),
    producer = primary.proof.original.root,
    strategy = db.prepare('SELECT strategy_hash FROM index_manifests WHERE id=?').get(manifest.ref.id) as { strategy_hash: string }
  if (
    receipt.manifest.vaultId !== opened.vaultId ||
    manifest.purpose !== 'health_correction' ||
    receipt.memberHash !== manifest.memberHash ||
    receipt.strategyHash !== strategy.strategy_hash ||
    receipt.configurationHash !== primary.proof.configurationHash ||
    receipt.policyEpoch !== primary.proof.policyEpoch ||
    producer.vaultId !== receipt.builtRoot.vaultId ||
    producer.entityType !== receipt.builtRoot.entityType ||
    producer.entityId !== receipt.builtRoot.entityId ||
    (primary.proof.recipe as { id: string }).id !== receipt.recipeId ||
    (primary.proof.recipe as { revision: number }).revision !== receipt.recipeRevision ||
    manifest.baseManifestId !== (receipt.expectedActive?.manifest.id ?? null)
  )
    throw new Error('STALE_CANDIDATE')
  const guards: JobInputGuard[] = [],
    access = createKnowledgeAccess(db, opened.vaultId)
  try {
    for (const root of manifest.roots) {
      guards.push(
        await JobInputGuard.captureRetained(opened, root.revisionId, ctx.signal, execution, {
          manifestProfileId: manifest.embeddingProfileId
        })
      )
    }
    const permissionHash = () =>
      indexPermissionHash(
        access,
        manifest.roots.map((r) => ({
          vaultId: opened.vaultId,
          entityType: r.rootType as 'source' | 'note',
          entityId: r.rootId
        }))
      )
    if (permissionHash() !== receipt.permissionHash || indexStrategyHash(primary, guards) !== receipt.strategyHash)
      throw new Error('STALE_CANDIDATE')
    const result = ctx.commit(() => {
      // A passing candidate score against another baseline does not authorize
      // replacement of this serving generation. The store checks the remaining
      // persisted plan/gate/preview bindings and consumes the preview atomically.
      if (
        !approval.gateRun ||
        !approval.preview ||
        !db
          .prepare(
            `SELECT 1 FROM quality_gate_runs g
        JOIN eval_runs r ON r.id=g.eval_run_id JOIN eval_plans p ON p.id=r.eval_plan_id
        WHERE g.id=? AND p.baseline_manifest_id=?`
          )
          .get(approval.gateRun.id, receipt.expectedActive?.manifest.id ?? null)
      )
        throw new Error('HEALTH_GATE_REQUIRED')
      return store.activateGuarded(
        {
          publication: { vaultId: opened.vaultId, id: ctx.jobId! },
          manifest: receipt.manifest,
          expectedActive: receipt.expectedActive,
          proof: {
            memberHash: receipt.memberHash,
            strategyHash: receipt.strategyHash,
            policyEpoch: receipt.policyEpoch,
            permissionHash: receipt.permissionHash,
            sourceEpochs: receipt.sourceEpochs
          },
          actor: 'knowledge-candidate',
          reasonCode: 'CANDIDATE_PUBLISH',
          gateRun: approval.gateRun,
          preview: approval.preview,
          rollbackOf: null
        },
        guards,
        {
          validate: () =>
            permissionHash() === receipt.permissionHash &&
            access.policyStamp().epoch === receipt.policyEpoch &&
            indexStrategyHash(primary, guards) === receipt.strategyHash &&
            validateIndexMembership(opened, manifest)
        },
        execution
      )
    })
    notifyHealthCommit('publication', opened.vaultId, [result.manifest.id])
    return result
  } finally {
    for (const guard of guards) guard.dispose()
  }
}
