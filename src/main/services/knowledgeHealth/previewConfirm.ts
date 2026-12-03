import type Database from 'better-sqlite3'

/** Consume the already validated preview in its domain's confirmation
 * transaction. The transition and its associated writes commit together. */
export function consumeChangePreview(
  connection: Database.Database,
  identity: string | { actor: string; dataPayloadId: string | null },
  previewId: string,
  now: number,
  staleCode = 'STALE_PREVIEW'
): void {
  const consumed =
    typeof identity === 'string'
      ? connection
          .prepare(
            "UPDATE change_previews SET consumed_at=? WHERE id=? AND action=? AND consumed_at IS NULL AND availability='available' AND expires_at>?"
          )
          .run(now, previewId, identity, now)
      : connection
          .prepare(
            `UPDATE health_issue_resolution_previews SET consumed_at=?
             WHERE id=? AND actor=? AND data_payload_id=? AND consumed_at IS NULL AND expires_at>?`
          )
          .run(now, previewId, identity.actor, identity.dataPayloadId, now)
  if (consumed.changes !== 1) throw new Error(staleCode)
}

type ConfirmationRecord = {
  id: string
  previewId: string
  actor: string
  idempotencyKey: string
  createdAt: number
} & (
  | { recordType: 'work_confirmation'; jobId: string; requestHash: string; receipt: string }
  | { recordType: 'draft_confirmation'; jobId: string; receipt: string }
  | { recordType: 'semantic_confirmation'; bindingId: string; requestHash: string; receipt: string }
  | { recordType: 'similarity_confirmation'; requestHash: string; receipt: string }
  | {
      recordType: 'gap_confirmation'
      gapId: string
      fromVersion: number
      toVersion: number
      fromStatus: string
      toStatus: string
      safeAuditId: string
    }
)

/** Store the replay identity with its domain result in the same transaction. */
export function storeChangeConfirmation(connection: Database.Database, record: ConfirmationRecord): Database.RunResult {
  return connection
    .prepare(
      `INSERT INTO governance_actions(record_type,id,preview_id,actor,idempotency_key,created_at,job_id,request_hash,receipt,
        binding_id,gap_id,from_version,to_version,from_status,to_status,safe_audit_id)
      VALUES(@recordType,@id,@previewId,@actor,@idempotencyKey,@createdAt,@jobId,@requestHash,@receipt,
        @bindingId,@gapId,@fromVersion,@toVersion,@fromStatus,@toStatus,@safeAuditId)`
    )
    .run({
      jobId: null,
      requestHash: null,
      receipt: null,
      bindingId: null,
      gapId: null,
      fromVersion: null,
      toVersion: null,
      fromStatus: null,
      toStatus: null,
      safeAuditId: null,
      ...record
    })
}

/** Key collisions take priority over token recovery. Only owners that already
 * support recovering by token may accept a different, otherwise unused key. */
export function replayChangeReceipt(
  connection: Database.Database,
  recordType: Exclude<ConfirmationRecord['recordType'], 'gap_confirmation'>,
  actor: string,
  input: { previewToken: string; idempotencyKey: string },
  options: { recoverByToken?: boolean; conflictCode?: string } = {}
): string | null {
  const [saved, other] = connection
    .prepare(
      `SELECT preview_id,idempotency_key,receipt FROM governance_actions
      WHERE record_type=? AND actor=? AND (idempotency_key=? OR preview_id=?)
      ORDER BY idempotency_key=? DESC LIMIT 2`
    )
    .all(recordType, actor, input.idempotencyKey, input.previewToken, input.idempotencyKey) as {
    preview_id: string
    idempotency_key: string
    receipt: string
  }[]
  if (!saved) return null
  if (saved.preview_id !== input.previewToken || (!options.recoverByToken && (other || saved.idempotency_key !== input.idempotencyKey)))
    throw new Error(options.conflictCode ?? 'IDEMPOTENCY_CONFLICT')
  return saved.receipt
}
