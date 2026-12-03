import { v7 as uuidv7 } from 'uuid'
import { healthInputs, type HealthInput } from '@shared/knowledgeHealthSchemas'
import {
  IssueResolutionSelectionSchema,
  type IssueResolutionReceipt,
  type IssueResolutionView,
  type IssueResolutionPreview,
  type IssueResolutionResult
} from '@shared/knowledgeIssueResolution'
import type { OpenedRepresentationVault } from '../ai/representationStore'
import { payloadScopeKey, putDerivedPayload } from '../../db/derivedPayloads'
import { assertIssueResolutionOwner, prepareIssueResolutionProof } from './issueResolutionProof'
import { notifyHealthCommit } from './notifications'
import {
  frozenIssueResolutionSchema as frozenSchema,
  issueResolutionScope as scope,
  type IssueResolutionPreviewRow as PreviewRow
} from './issueResolutionRecord'
import { captureIssueResolutionRetention, enforceIssueResolutionLifetime } from './issueResolutionRetention'
import { consumeChangePreview } from './previewConfirm'

type ReceiptRow = {
  id: string
  preview_id: string
  issue_id: string
  actor: string
  idempotency_key: string
  issue_version: number
  audit_id: string
  created_at: number
}

/** User comparison is a separate authored local decision. It never supplies a
 * machine score or replaces an absent semantic result, gate or real chat. */
export class IssueResolutionOwner {
  constructor(
    private readonly opened: OpenedRepresentationVault,
    private readonly actor: string
  ) {}
  private current(vaultId = this.opened.vaultId) {
    assertIssueResolutionOwner(this.opened, this.actor, vaultId)
  }
  private frozen(row: PreviewRow) {
    if (row.actor !== this.actor) throw new Error('RESTRICTED')
    try {
      const owner = captureIssueResolutionRetention(this.opened, row)
      owner.assertCurrent()
      return owner.record
    } catch (cause) {
      enforceIssueResolutionLifetime(this.opened)
      throw cause
    }
  }
  private receipt(row: ReceiptRow, preview: PreviewRow): IssueResolutionReceipt {
    const value = this.frozen(preview)
    return {
      receiptId: row.id,
      issueId: row.issue_id,
      issueVersion: row.issue_version,
      actor: row.actor,
      confirmedAt: row.created_at,
      comparison: value.comparison,
      proof: value.proof as IssueResolutionReceipt['proof'],
      proofAvailability: 'available'
    }
  }
  private retainedReceipt(row: ReceiptRow, preview: PreviewRow): IssueResolutionReceipt {
    try {
      return this.receipt(row, preview)
    } catch {
      return {
        receiptId: row.id,
        issueId: row.issue_id,
        issueVersion: row.issue_version,
        actor: row.actor,
        confirmedAt: row.created_at,
        comparison: null,
        proof: null,
        proofAvailability: 'unavailable'
      }
    }
  }
  private committedReceipt(preview: PreviewRow, key: string): IssueResolutionReceipt | null {
    this.current()
    const row = this.opened.connection
      .prepare('SELECT * FROM health_issue_resolution_receipts WHERE actor=? AND idempotency_key=?')
      .get(this.actor, key) as ReceiptRow | undefined
    if (!row) return null
    if (row.preview_id !== preview.id) throw new Error('INVALID_INPUT')
    return this.retainedReceipt(row, preview)
  }
  async read(raw: HealthInput<'readIssueResolution'>): Promise<IssueResolutionView> {
    const input = healthInputs.readIssueResolution.parse(raw)
    this.current(input.vaultId)
    const prepared = await prepareIssueResolutionProof(this.opened, this.actor, input),
      db = this.opened.connection
    this.current()
    const receipt =
      prepared.view.issue &&
      (db
        .prepare('SELECT * FROM health_issue_resolution_receipts WHERE issue_id=? ORDER BY created_at DESC,id DESC LIMIT 1')
        .get(prepared.view.issue.id) as ReceiptRow | undefined)
    if (!receipt) return prepared.view
    const preview = db.prepare('SELECT * FROM health_issue_resolution_previews WHERE id=?').get(receipt.preview_id) as
      PreviewRow | undefined
    if (!preview) return prepared.view
    return { ...prepared.view, state: 'resolved', receipt: this.retainedReceipt(receipt, preview) }
  }
  async preview(raw: HealthInput<'previewIssueResolution'>): Promise<IssueResolutionPreview> {
    const input = healthInputs.previewIssueResolution.parse(raw)
    this.current(input.vaultId)
    const selection = IssueResolutionSelectionSchema.parse({
        vaultId: input.vaultId,
        messageId: input.messageId,
        feedbackId: input.feedbackId,
        evalRunId: input.evalRunId,
        caseId: input.caseId,
        verificationRunId: input.verificationRunId
      }),
      prepared = await prepareIssueResolutionProof(this.opened, this.actor, selection)
    if (prepared.view.state !== 'ready' || !prepared.view.proof || !prepared.proofHash)
      return { state: 'blocked', reasonCodes: prepared.view.reasonCodes }
    if (prepared.view.issue?.resolution === 'resolved') return { state: 'blocked', reasonCodes: ['ISSUE_ALREADY_RESOLVED'] }
    if (prepared.view.issue?.version !== input.expectedIssueVersion) throw new Error('DRAFT_CONFLICT')
    const db = this.opened.connection,
      token = uuidv7(),
      now = Date.now(),
      expiresAt = now + 600000,
      frozen = frozenSchema.parse({
        schemaVersion: 'issue-resolution-v1',
        actor: this.actor,
        selection,
        issueId: prepared.view.issue.id,
        issueIdentity: prepared.issueIdentity,
        expectedIssueVersion: input.expectedIssueVersion,
        proofHash: prepared.proofHash,
        proof: prepared.view.proof,
        comparison: input.humanReview
      })
    db.transaction(() => {
      this.current()
      prepared.assertCurrent()
      const bytes = Buffer.from(JSON.stringify(frozen))
      try {
        const data = putDerivedPayload(db, scope(token), bytes, now)
        db.prepare(
          'INSERT INTO health_issue_resolution_previews(id,feedback_id,issue_id,actor,expected_version,proof_hash,payload_scope_key,data_payload_id,expires_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)'
        ).run(
          token,
          input.feedbackId,
          frozen.issueId,
          this.actor,
          input.expectedIssueVersion,
          frozen.proofHash,
          payloadScopeKey(scope(token)),
          data,
          expiresAt,
          now
        )
      } finally {
        bytes.fill(0)
      }
    }).immediate()
    return { state: 'ready', previewToken: token, expiresAt, proof: prepared.view.proof, comparison: input.humanReview }
  }
  async confirm(raw: HealthInput<'confirmIssueResolution'>): Promise<IssueResolutionResult> {
    const input = healthInputs.confirmIssueResolution.parse(raw)
    this.current(input.vaultId)
    const db = this.opened.connection,
      row = db.prepare('SELECT * FROM health_issue_resolution_previews WHERE id=?').get(input.previewToken) as PreviewRow | undefined
    if (!row) throw new Error('STALE_PREVIEW')
    if (row.actor !== this.actor) throw new Error('RESTRICTED')
    const prior = this.committedReceipt(row, input.idempotencyKey)
    if (prior) return { state: 'resolved', receipt: prior }
    const frozen = this.frozen(row)
    let prepared: Awaited<ReturnType<typeof prepareIssueResolutionProof>>
    try {
      prepared = await prepareIssueResolutionProof(this.opened, this.actor, frozen.selection)
    } catch (cause) {
      const committed = this.committedReceipt(row, input.idempotencyKey)
      if (committed) return { state: 'resolved', receipt: committed }
      throw cause
    }
    this.current()
    const committed = this.committedReceipt(row, input.idempotencyKey)
    if (committed) return { state: 'resolved', receipt: committed }
    if (prepared.view.state !== 'ready' || !prepared.proofHash) return { state: 'blocked', reasonCodes: prepared.view.reasonCodes }
    if (prepared.proofHash !== frozen.proofHash || prepared.issueIdentity !== frozen.issueIdentity) throw new Error('STALE_PREVIEW')
    if (row.expires_at <= Date.now() || row.consumed_at !== null) throw new Error('STALE_PREVIEW')
    if (prepared.view.issue?.version !== frozen.expectedIssueVersion || prepared.view.issue.resolution === 'resolved')
      throw new Error('DRAFT_CONFLICT')
    const result = db
      .transaction(() => {
        this.current()
        const winner = this.committedReceipt(row, input.idempotencyKey)
        if (winner) return winner
        prepared.assertCurrent()
        const now = Date.now()
        const live = db
          .prepare('SELECT consumed_at,expires_at,data_payload_id FROM health_issue_resolution_previews WHERE id=?')
          .get(row.id) as PreviewRow | undefined
        if (!live || live.consumed_at !== null || live.expires_at <= now || live.data_payload_id !== row.data_payload_id)
          throw new Error('STALE_PREVIEW')
        const receiptId = uuidv7(),
          auditId = uuidv7(),
          issueVersion = frozen.expectedIssueVersion + 1
        db.prepare(
          "INSERT INTO safe_audit_payloads(id,schema_version,action,result,count,safe_ref,created_at) VALUES(?,'safe-audit-v1','resolve_issue','user_compared',1,?,?)"
        ).run(auditId, JSON.stringify(['health_issue', frozen.issueId]), now)
        db.prepare(
          'INSERT INTO health_issue_resolution_receipts(id,preview_id,issue_id,actor,idempotency_key,issue_version,audit_id,created_at) VALUES(?,?,?,?,?,?,?,?)'
        ).run(receiptId, row.id, frozen.issueId, this.actor, input.idempotencyKey, issueVersion, auditId, now)
        consumeChangePreview(db, { actor: this.actor, dataPayloadId: row.data_payload_id }, row.id, now)
        if (
          db
            .prepare(
              "UPDATE health_issues SET resolution='resolved',version=?,updated_at=? WHERE id=? AND identity_key=? AND version=? AND deleted_at IS NULL AND resolution<>'resolved'"
            )
            .run(issueVersion, now, frozen.issueId, frozen.issueIdentity, frozen.expectedIssueVersion).changes !== 1
        )
          throw new Error('DRAFT_CONFLICT')
        return {
          receiptId,
          issueId: frozen.issueId,
          issueVersion,
          actor: this.actor,
          confirmedAt: now,
          comparison: frozen.comparison,
          proof: prepared.view.proof,
          proofAvailability: 'available' as const
        }
      })
      .immediate()
    try {
      notifyHealthCommit('issue', this.opened.vaultId, [result.issueId])
    } catch {
      /* The resolution is already durable. */
    }
    return { state: 'resolved', receipt: result }
  }
}
