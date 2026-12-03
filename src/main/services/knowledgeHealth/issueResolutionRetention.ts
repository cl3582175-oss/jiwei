import type { OpenedRepresentationVault } from '../ai/representationStore'
import { getSqlite } from '../../db'
import { payloadHash, parsePayloadScopeKey } from '../../db/derivedPayloads'
import { purgeDerivedScope } from '../../db/vectorIndexes'
import { assertRegisteredKnowledgeConnection } from './vault'
import { createKnowledgeAccess, authorizedPayloadScope } from './access'
import { payloadScopeKey } from '../../db/derivedPayloads'
import type Database from 'better-sqlite3'
import type { z } from 'zod'
import type { frozenIssueResolutionSchema } from './issueResolutionRecord'
import { captureManualFeedbackRecord } from './feedback'
import { readChatTrace } from './traces'
import { traceRetentionPolicy } from './retention'
import { issueResolutionScope, readIssueResolutionRecord, type IssueResolutionPreviewRow } from './issueResolutionRecord'
import { captureIssueResolutionQuestion } from './issueResolutionQuestion'

export function issueResolutionBasisRows(
  db: Database.Database,
  row: IssueResolutionPreviewRow,
  record: z.infer<typeof frozenIssueResolutionSchema>
) {
  const proof = record.proof
  const required = (sql: string, ...args: unknown[]) => {
    const values = db.prepare(sql).all(...args)
    if (!values.length) throw new Error('RESTRICTED')
    return values
  }
  const messages = required(
      'SELECT * FROM messages WHERE id IN (?,?) ORDER BY id',
      proof.originalMessageId,
      proof.verificationMessageId
    ) as { id: string; context: string | null; conversation_id: string }[],
    relatedIds = [
      ...new Set(
        messages.flatMap((message) => {
          const meta = JSON.parse(message.context ?? '{}')
          return [message.id, meta.userMessageId, meta.previousUserMessageId].filter((id): id is string => typeof id === 'string')
        })
      )
    ].sort()
  return [
    required('SELECT * FROM health_issue_resolution_previews WHERE id=?', row.id),
    db.prepare('SELECT * FROM health_issue_resolution_receipts WHERE preview_id=? ORDER BY id').all(row.id),
    required('SELECT * FROM answer_feedback WHERE id=?', row.feedback_id),
    required('SELECT * FROM rag_runs WHERE id IN (?,?) ORDER BY id', proof.originalRunId, proof.verificationRunId),
    relatedIds.map((id) => required('SELECT * FROM messages WHERE id=?', id)),
    [...new Set(messages.map((message) => message.conversation_id))]
      .sort()
      .map((id) => required('SELECT * FROM conversations WHERE id=?', id)),
    required('SELECT * FROM eval_plans WHERE id=?', proof.evalPlanId),
    required('SELECT * FROM eval_expected_matrix WHERE plan_id=? ORDER BY id', proof.evalPlanId),
    required('SELECT * FROM eval_dataset_versions WHERE id=?', proof.datasetVersionId),
    required('SELECT d.* FROM eval_datasets d JOIN eval_dataset_versions v ON v.dataset_id=d.id WHERE v.id=?', proof.datasetVersionId),
    required('SELECT * FROM eval_cases WHERE id=?', proof.caseId),
    required('SELECT * FROM eval_evidence_atoms WHERE dataset_version_id=? ORDER BY id', proof.datasetVersionId),
    required('SELECT * FROM index_publications WHERE id=?', proof.publicationId),
    proof.resultIds.map((id) => required('SELECT * FROM eval_case_results WHERE id=?', id))
  ]
}

/** Historical comparison content has its own scope. A new active index or
 * changed score does not erase a valid historical human note; loss of its real
 * source/message/trace lifetime does. Erased references never reconstruct. */
export function captureIssueResolutionRetention(opened: OpenedRepresentationVault, row: IssueResolutionPreviewRow) {
  const read = () => {
    if (getSqlite() !== opened.connection) throw new Error('WRONG_VAULT')
    assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
    if (!traceRetentionPolicy(opened.connection, opened.vaultId).enabled) throw new Error('RESTRICTED')
    const value = readIssueResolutionRecord(opened.connection, row)
    if (value.selection.vaultId !== opened.vaultId) throw new Error('WRONG_VAULT')
    captureManualFeedbackRecord(opened.connection, opened.vaultId, value.selection.messageId, value.selection.feedbackId).assertCurrent()
    const traces = [value.proof.originalRunId, value.proof.verificationRunId].map((id) =>
      readChatTrace(opened.connection, opened.vaultId, id)
    )
    if (traces.some((trace) => trace.state !== 'available' || trace.retention !== 'persistent')) throw new Error('RESTRICTED')
    const questions = traces.map((trace, index) => {
      if (trace.state !== 'available' || trace.payload.retention.schemaVersion !== 'knowledge-trace-retention-v1')
        throw new Error('RESTRICTED')
      const messageId = index === 0 ? value.proof.originalMessageId : value.proof.verificationMessageId
      if (trace.payload.retention.messageId !== messageId) throw new Error('RESTRICTED')
      const owner = captureIssueResolutionQuestion(opened.connection, trace, messageId)
      if (owner.answerHash !== (index === 0 ? value.proof.originalAnswerHash : value.proof.verificationAnswerHash))
        throw new Error('STALE_INPUT')
      owner.assertCurrent()
      return owner.identity
    })
    const access = createKnowledgeAccess(opened.connection, opened.vaultId)
    for (const original of value.proof.originals)
      for (const purpose of ['semantic_judgment', 'persistence'] as const) {
        const grant = access.authorize({ rootRef: original.root, purpose, sink: { type: 'local' } })
        if (grant.decision !== 'allowed' || grant.retention.class !== 'source' || grant.retention.bodyStorage !== 'persistent')
          throw new Error('RESTRICTED')
      }
    const validUntil = Math.min(
      row.consumed_at === null ? row.expires_at : Infinity,
      ...traces.map((trace) =>
        trace.state === 'available'
          ? Math.min(
              trace.payload.retention.expiresAt,
              trace.payload.retention.createdAt + traceRetentionPolicy(opened.connection, opened.vaultId).maxAgeDays * 86400000
            )
          : 0
      )
    )
    return { value, validUntil, identity: payloadHash(JSON.stringify([value, traces, questions, access.policyStamp().epoch])) }
  }
  const captured = read()
  const capturedBasis = payloadHash(JSON.stringify(issueResolutionBasisRows(opened.connection, row, captured.value)))
  const db = opened.connection,
    value = captured.value,
    traceRows = db
      .prepare('SELECT * FROM rag_runs WHERE id IN (?,?) ORDER BY id')
      .all(value.proof.originalRunId, value.proof.verificationRunId) as {
      id: string
      query_payload_id: string | null
      trace_payload_id: string | null
    }[],
    feedback = db.prepare('SELECT * FROM answer_feedback WHERE id=?').get(row.feedback_id) as { note_payload_id: string | null },
    version = db
      .prepare(
        'SELECT v.*,d.deleted_at dataset_deleted_at FROM eval_dataset_versions v JOIN eval_datasets d ON d.id=v.dataset_id WHERE v.id=?'
      )
      .get(value.proof.datasetVersionId) as { dataset_deleted_at: number | null } | undefined,
    testCase = db.prepare('SELECT * FROM eval_cases WHERE id=? AND version_id=?').get(value.proof.caseId, value.proof.datasetVersionId) as
      { question_payload_id: string | null; expected_answer_payload_id: string | null; availability: string } | undefined,
    atoms = db.prepare('SELECT * FROM eval_evidence_atoms WHERE dataset_version_id=? ORDER BY id').all(value.proof.datasetVersionId) as {
      assertion_payload_id: string | null
      required_context_payload_id: string | null
      equivalence_payload_id: string | null
      human_basis_payload_id: string | null
      availability: string
    }[]
  if (
    !version ||
    version.dataset_deleted_at !== null ||
    !testCase?.question_payload_id ||
    !testCase.expected_answer_payload_id ||
    testCase.availability !== 'available' ||
    atoms.some((atom) => atom.availability !== 'available' || !atom.assertion_payload_id)
  )
    throw new Error('RESTRICTED')
  const parentIds = [
    ...new Set(
      [
        row.data_payload_id!,
        feedback.note_payload_id,
        testCase.question_payload_id,
        testCase.expected_answer_payload_id,
        ...traceRows.flatMap((trace) => [trace.query_payload_id, trace.trace_payload_id]),
        ...atoms.flatMap((atom) => [
          atom.assertion_payload_id,
          atom.required_context_payload_id,
          atom.equivalence_payload_id,
          atom.human_basis_payload_id
        ])
      ].filter((id): id is string => !!id)
    )
  ]
  if (parentIds.some((id) => !db.prepare('SELECT 1 FROM derived_payloads WHERE id=? AND rag_sha256(bytes)=content_hash').get(id)))
    throw new Error('NO_PAYLOAD')
  const access = createKnowledgeAccess(db, opened.vaultId),
    retainedRoots = value.proof.originals.map((original) => {
      const retained = authorizedPayloadScope(access.authorize({ rootRef: original.root, purpose: 'persistence', sink: { type: 'local' } }))
      if (!retained) throw new Error('RESTRICTED')
      return { ref: original.root, scopeKey: payloadScopeKey(retained) }
    })
  return {
    record: captured.value,
    parentIds,
    roots: retainedRoots,
    validUntil: captured.validUntil,
    assertCurrent: () => {
      const current = read()
      if (Date.now() >= current.validUntil || current.identity !== captured.identity) throw new Error('STALE_INPUT')
      if (payloadHash(JSON.stringify(issueResolutionBasisRows(db, row, current.value))) !== capturedBasis) throw new Error('STALE_INPUT')
      for (const id of parentIds)
        if (!db.prepare('SELECT 1 FROM derived_payloads WHERE id=? AND rag_sha256(bytes)=content_hash').get(id))
          throw new Error('NO_PAYLOAD')
    }
  }
}
export function enforceIssueResolutionLifetime(opened: OpenedRepresentationVault) {
  if (getSqlite() !== opened.connection) throw new Error('WRONG_VAULT')
  assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
  const rows = opened.connection
    .prepare('SELECT * FROM health_issue_resolution_previews WHERE data_payload_id IS NOT NULL')
    .all() as IssueResolutionPreviewRow[]
  for (const row of rows) {
    try {
      captureIssueResolutionRetention(opened, row).assertCurrent()
    } catch {
      purgeDerivedScope(opened.connection, issueResolutionScope(row.id))
    }
  }
}
const namespacePayloads = (db: Database.Database) =>
  db
    .prepare(
      `SELECT id,scope_key,content_hash,length(bytes) byte_count FROM derived_payloads
  WHERE json_extract(scope_key,'$[0]')='artifact' AND json_extract(scope_key,'$[1]') GLOB 'issue_resolution:?*' ORDER BY id`
    )
    .all() as { id: string; scope_key: string }[]
export function issueResolutionNamespaceStamp(db: Database.Database) {
  return payloadHash(
    JSON.stringify([
      db.prepare('SELECT * FROM health_issue_resolution_previews WHERE data_payload_id IS NOT NULL ORDER BY id').all(),
      namespacePayloads(db)
    ])
  )
}
/** A protected snapshot cannot carry comparison bytes with no concrete owner. */
export function purgeOrphanIssueResolutionScopes(db: Database.Database) {
  for (const key of new Set(namespacePayloads(db).map((row) => row.scope_key))) {
    if (
      !db
        .prepare(
          `SELECT 1 FROM derived_payloads d WHERE d.scope_key=? AND NOT EXISTS(
      SELECT 1 FROM health_issue_resolution_previews p WHERE p.data_payload_id=d.id AND p.payload_scope_key=d.scope_key) LIMIT 1`
        )
        .get(key)
    )
      continue
    const [, owner, lifecycle] = parsePayloadScopeKey(key)
    purgeDerivedScope(db, { ...issueResolutionScope(owner.slice('issue_resolution:'.length)), lifecycle })
  }
}
/** Append this aggregate to the backup owner's existing retentionProofs. Its
 * synchronous final check belongs before that owner's unchanged publish barrier. */
export function captureIssueResolutionRetentionProofs(opened: OpenedRepresentationVault) {
  if (getSqlite() !== opened.connection) throw new Error('WRONG_VAULT')
  assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
  purgeOrphanIssueResolutionScopes(opened.connection)
  enforceIssueResolutionLifetime(opened)
  const rows = opened.connection
      .prepare('SELECT * FROM health_issue_resolution_previews WHERE data_payload_id IS NOT NULL')
      .all() as IssueResolutionPreviewRow[],
    proofs = rows.map((row) => captureIssueResolutionRetention(opened, row)),
    identity = issueResolutionNamespaceStamp(opened.connection)
  return {
    validUntil: proofs.length ? Math.min(...proofs.map((proof) => proof.validUntil)) : Infinity,
    assertCurrent: () => {
      if (getSqlite() !== opened.connection || issueResolutionNamespaceStamp(opened.connection) !== identity) throw new Error('STALE_INPUT')
      proofs.forEach((proof) => proof.assertCurrent())
    }
  }
}
