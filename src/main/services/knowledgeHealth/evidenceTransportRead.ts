import type Database from 'better-sqlite3'
import { isDeepStrictEqual } from 'node:util'
import { ModelEvidenceAttemptSchema } from '@shared/modelDiagnostics'
import { ContextPlanSchema, type EvidenceRef } from '@shared/ragCore'
import { AnswerReadingInspectionSchema } from '@shared/answerEvidence'
import type { SelectedSearchEvidence } from '@shared/types'
import type { ModelEvidenceAttempt } from '../ai/evidenceCapture'
import { payloadHash } from '../../db/derivedPayloads'

/** Source authorization and body verification are owned by the caller. This
 * checks immutable associations, including the original ordered wire digest. */
export function hasFormalCitationSend(connection: Database.Database, messageId: string, citationNo: number, ref: EvidenceRef) {
  return hasFormalSend(connection, messageId, citationNo, ref, true)
}

/** Accepted transport membership only. It deliberately cannot certify a final
 * answer citation or its semantic support. This has no renderer/tool exposure. */
export function hasFormalAcceptedSendIn(
  connection: Database.Database,
  messageId: string,
  citationNo: number,
  ref: EvidenceRef,
  selected: SelectedSearchEvidence,
  messageContext: (id: string) => string | null | undefined
) {
  return hasFormalSend(connection, messageId, citationNo, ref, false, selected, messageContext)
}

function hasFormalSend(
  connection: Database.Database,
  messageId: string,
  citationNo: number,
  ref: EvidenceRef,
  requireAnswerLink: boolean,
  selected?: SelectedSearchEvidence,
  messageContext?: (id: string) => string | null | undefined
) {
  let inspection: import('@shared/knowledgeHealth').AnswerReadingInspection | null = null
  if (selected) {
    try {
      const metadata = JSON.parse(messageContext?.(messageId) ?? '{}'),
        coverage = metadata.evidenceCoverage ?? metadata.modelTransport?.evaluationEvidenceCoverage
      if (coverage?.inputBasis !== 'accepted_transport') return false
      inspection = AnswerReadingInspectionSchema.parse(coverage.readingInspection)
    } catch {
      return false
    }
  }
  const answerJoins = requireAnswerLink
    ? `JOIN answer_evidence_links l ON l.citation_entry_id=c.id AND l.attempt_id=a.id AND l.run_id=a.run_id AND l.message_id=c.scope_id
      LEFT JOIN evidence_snapshots e ON e.id=c.evidence_id AND e.revision_id IS l.revision_id
      LEFT JOIN evidence_bundles b ON b.id=c.bundle_id AND b.revision_id=l.revision_id`
    : `LEFT JOIN evidence_snapshots e ON e.id=c.evidence_id
      LEFT JOIN evidence_bundles b ON b.id=c.bundle_id`
  const rows = connection
    .prepare(
      `SELECT a.*,p.model_profile context_profile,p.evidence_selection context_selection,r.scope_hash run_scope_hash,
      e.vault_id snapshot_vault_id,e.root_type snapshot_root_type,e.root_id snapshot_root_id,e.provenance snapshot_provenance FROM citation_entries c
      JOIN citation_send_members s ON s.citation_entry_id=c.id
      JOIN model_evidence_attempts a ON a.id=s.attempt_id
      JOIN rag_context_plans p ON p.id=a.context_plan_id AND p.run_id=a.run_id
      JOIN rag_runs r ON r.id=a.run_id AND r.message_id=c.scope_id
      ${answerJoins}
      WHERE c.scope_type='message' AND c.scope_id=? AND c.citation_no=? AND c.evidence_id IS ? AND c.bundle_id IS ? AND c.content_hash=? AND c.retired=0
      AND s.content_hash=c.content_hash AND coalesce(e.content_hash,b.content_hash)=c.content_hash AND s.step=a.step AND s.send_state='accepted'
      AND a.send_status='accepted' AND a.capture_state='complete' ${requireAnswerLink ? "AND l.availability='available'" : ''}`
    )
    .all(
      messageId,
      citationNo,
      ref.type === 'evidence' ? ref.evidenceId : null,
      ref.type === 'bundle' ? ref.bundleId : null,
      ref.contentHash
    ) as {
    id: string
    attempt: number
    step: number
    protocol: string
    context_plan_id: string
    evidence_digest: string
    ordered_evidence_refs: string
    budget: string
    truncation: string
    http_status: number
    context_profile: string
    context_selection: string
    run_scope_hash: string
    snapshot_vault_id: string | null
    snapshot_root_type: string | null
    snapshot_root_id: string | null
    snapshot_provenance: string | null
  }[]
  return rows.some((row) => {
    try {
      const recorded = JSON.parse(row.truncation)
      ModelEvidenceAttemptSchema.parse(recorded)
      // The wire digest binds the captured JSON member representation. Schema
      // parsing validates it but must not reorder its object keys before hashing.
      const attempt = recorded as ModelEvidenceAttempt,
        profile = JSON.parse(row.context_profile)
      if (selected) {
        const contextSelection = ContextPlanSchema.shape.evidenceSelection.parse(JSON.parse(row.context_selection)),
          originalTextHash = JSON.parse(row.snapshot_provenance ?? '{}').originalTextHash
        if (
          !inspection ||
          !inspection.scope.queryPlanId ||
          inspection.scope.requestId !== selected.requestId ||
          inspection.scope.scopeHash !== row.run_scope_hash ||
          !selected.textRange ||
          selected.fieldSelection ||
          !contextSelection.some(
            (member) =>
              member.included && isDeepStrictEqual(member.evidenceRef, ref) && isDeepStrictEqual(member.sourceSpans, selected.nativeRefs)
          ) ||
          !inspection.checks.some(
            (check) =>
              isDeepStrictEqual(check.evidenceRef, ref) &&
              check.rootRef.vaultId === row.snapshot_vault_id &&
              check.rootRef.entityType === row.snapshot_root_type &&
              check.rootRef.entityId === row.snapshot_root_id &&
              check.versionId === selected.versionId &&
              check.unitId === selected.unitId &&
              check.textView === (selected.textView ?? 'plain_text') &&
              isDeepStrictEqual(check.textRange, selected.textRange) &&
              check.originalTextHash === originalTextHash
          )
        )
          return false
      }
      return (
        attempt.id === row.id &&
        attempt.sequence === row.attempt &&
        attempt.step === row.step &&
        attempt.protocol === row.protocol &&
        attempt.contextPlanId === row.context_plan_id &&
        attempt.runId === profile.plannerRunId &&
        attempt.modelProfileId === profile.id &&
        attempt.httpStatus === row.http_status &&
        attempt.sendStatus === 'accepted' &&
        attempt.captureState === 'complete' &&
        attempt.citationScopeId === messageId &&
        attempt.evidenceDigest === row.evidence_digest &&
        payloadHash(JSON.stringify(attempt.evidence)) === row.evidence_digest &&
        JSON.stringify(attempt.budget) === row.budget &&
        JSON.stringify(attempt.evidence.map((member) => member.evidenceRef)) === row.ordered_evidence_refs &&
        attempt.evidence.some(
          (member) =>
            member.citationNo === citationNo &&
            member.contentHash === ref.contentHash &&
            (!selected || (member.versionId === selected.versionId && member.unitId === selected.unitId)) &&
            (member.evidenceRef?.type === 'evidence' && ref.type === 'evidence'
              ? member.evidenceRef.evidenceId === ref.evidenceId
              : member.evidenceRef?.type === 'bundle' && ref.type === 'bundle' && member.evidenceRef.bundleId === ref.bundleId)
        )
      )
    } catch {
      return false
    }
  })
}
