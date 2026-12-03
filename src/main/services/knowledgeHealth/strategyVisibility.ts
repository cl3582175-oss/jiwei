import type Database from 'better-sqlite3'
import { IndexCandidateReceiptSchema, SourceRefSchema, sameSource, type SourceRef, type IndexCandidateReceipt } from '@shared/ragCore'
import type { StrategyVersionRef } from '@shared/knowledgeStrategies'
import { payloadHash, payloadScopeKey, readDerivedPayload } from '../../db/derivedPayloads'

function confirmedStrategyCandidateOwned(
  db: Database.Database,
  actor: string,
  manifestId: string,
  revisionId?: string,
  expected?: IndexCandidateReceipt
): boolean {
  const records = db
    .prepare(
      `SELECT c.preview_id,c.request_hash,c.receipt,j.id job_id,j.payload,j.result,p.payload_scope_key,p.impact_payload_id,p.content_hash
    FROM knowledge_work_confirmations c JOIN jobs j ON j.id=c.job_id JOIN change_previews p ON p.id=c.preview_id
    WHERE c.actor=? AND j.kind='knowledge.reprocess' AND j.status='done' AND p.action='reprocess'
    AND p.consumed_at IS NOT NULL AND p.availability='available' AND p.impact_payload_id IS NOT NULL AND c.request_hash=p.content_hash
    AND json_extract(CASE WHEN json_valid(j.result) THEN j.result ELSE 'null' END,'$.manifest.id')=?`
    )
    .all(actor, manifestId) as {
    preview_id: string
    request_hash: string
    receipt: string
    job_id: string
    payload: string
    result: string
    payload_scope_key: string
    impact_payload_id: string
    content_hash: string
  }[]
  for (const row of records)
    try {
      const scope = { ownerType: 'artifact' as const, ownerId: `change_preview:${row.preview_id}` as const, lifecycle: 'work-preview-v1' }
      if (row.payload_scope_key !== payloadScopeKey(scope)) continue
      const bytes = readDerivedPayload(db, row.impact_payload_id, scope)
      if (!bytes || payloadHash(bytes) !== row.content_hash) continue
      const plan = JSON.parse(bytes.toString()),
        job = JSON.parse(row.payload),
        confirmed = JSON.parse(row.receipt),
        receipt = IndexCandidateReceiptSchema.parse(JSON.parse(row.result)),
        root = SourceRefSchema.parse(plan.root)
      if (expected && JSON.stringify(receipt) !== JSON.stringify(IndexCandidateReceiptSchema.parse(expected))) continue
      if (
        plan.version !== 'strategy-reprocess-v1' ||
        plan.actor !== actor ||
        plan.vaultId !== root.vaultId ||
        plan.preview?.previewToken !== row.preview_id ||
        job.actor !== actor ||
        job.vaultId !== plan.vaultId ||
        job.previewId !== row.preview_id ||
        confirmed.jobId !== row.job_id ||
        confirmed.vaultId !== plan.vaultId ||
        receipt.manifest.id !== manifestId ||
        receipt.manifest.vaultId !== plan.vaultId ||
        receipt.recipeId !== plan.request?.recipeId ||
        !sameSource(receipt.builtRoot, root)
      )
        continue
      const member = db
        .prepare(
          `SELECT e.revision_id FROM index_manifest_entries e JOIN index_manifests m ON m.id=e.manifest_id
      JOIN representation_revisions r ON r.id=e.revision_id AND r.root_type=e.root_type AND r.root_id=e.root_id
      WHERE e.manifest_id=? AND e.root_type=? AND e.root_id=? AND (? IS NULL OR e.revision_id=?)
      AND m.purpose='health_correction' AND m.member_hash=? AND m.strategy_hash=? AND r.recipe_id=? AND r.author=? AND r.origin='machine'`
        )
        .get(
          manifestId,
          root.entityType,
          root.entityId,
          revisionId ?? null,
          revisionId ?? null,
          receipt.memberHash,
          receipt.strategyHash,
          receipt.recipeId,
          actor
        )
      if (member) return true
    } catch {
      /* Malformed or retired receipts never grant another read path. */
    }
  return false
}
/** Publication routing may use an alternate slot only for this exact genuine
 * receipt, rather than another manifest, member or a copied recipe ID. */
export function strategyRecipeCandidateOwned(db: Database.Database, actor: string, expected: IndexCandidateReceipt): boolean {
  return confirmedStrategyCandidateOwned(db, actor, expected.manifest.id, undefined, expected)
}

export function strategyCandidateOwned(db: Database.Database, actor: string, manifestId: string, revisionId?: string): boolean {
  return (
    !!db
      .prepare(
        `SELECT 1 FROM draft_change_plans p
    JOIN representation_drafts d ON d.id=p.draft_id JOIN representation_revisions base ON base.id=d.base_revision_id
    JOIN index_manifest_entries e ON e.manifest_id=p.candidate_manifest_id AND e.revision_id=p.revision_id
    WHERE p.candidate_manifest_id=? AND p.actor=? AND d.author=? AND (? IS NULL OR p.revision_id=?)
    AND p.base_revision_id=d.base_revision_id AND base.root_type=e.root_type AND base.root_id=e.root_id
    AND p.availability='available' AND d.availability='available' AND d.deleted_at IS NULL LIMIT 1`
      )
      .get(manifestId, actor, actor, revisionId ?? null, revisionId ?? null) ||
    confirmedStrategyCandidateOwned(db, actor, manifestId, revisionId)
  )
}
/** The same author/publication boundary as multimodal and governance readers.
 * A caller cannot drop the manifest ID to reveal an unpublished candidate body. */
export function strategyRevisionVisible(db: Database.Database, actor: string, ref: SourceRef, revisionId: string): boolean {
  if (!actor.trim() || actor.length > 128) return false
  const row = db
    .prepare('SELECT origin,author FROM representation_revisions WHERE id=? AND root_type=? AND root_id=?')
    .get(revisionId, ref.entityType, ref.entityId) as { origin: string; author: string } | undefined
  if (!row) return false
  const published = !!db
    .prepare(
      `SELECT 1 FROM index_manifest_entries e JOIN index_publications p ON p.to_manifest_id=e.manifest_id
    WHERE e.revision_id=? AND p.availability='available' LIMIT 1`
    )
    .get(revisionId)
  if (row.origin === 'human' && row.author !== actor && !published) return false
  if (published) return true
  const candidates = db
    .prepare(
      `SELECT m.id FROM index_manifest_entries e JOIN index_manifests m ON m.id=e.manifest_id
    WHERE e.revision_id=? AND m.purpose='health_correction'`
    )
    .all(revisionId) as { id: string }[]
  return !candidates.length || candidates.some((candidate) => strategyCandidateOwned(db, actor, candidate.id, revisionId))
}
export function strategySelectionVisible(db: Database.Database, actor: string, ref: SourceRef, selection: StrategyVersionRef): boolean {
  if (!strategyRevisionVisible(db, actor, ref, selection.revisionId)) return false
  if (!selection.manifestId) return true
  const manifest = db
    .prepare(
      `SELECT m.purpose FROM index_manifest_entries e JOIN index_manifests m ON m.id=e.manifest_id
    WHERE e.manifest_id=? AND e.revision_id=? AND e.root_type=? AND e.root_id=?`
    )
    .get(selection.manifestId, selection.revisionId, ref.entityType, ref.entityId) as { purpose: string } | undefined
  return (
    !!manifest &&
    (manifest.purpose !== 'health_correction' ||
      !!db
        .prepare("SELECT 1 FROM index_publications WHERE to_manifest_id=? AND availability='available' LIMIT 1")
        .get(selection.manifestId) ||
      strategyCandidateOwned(db, actor, selection.manifestId, selection.revisionId))
  )
}
