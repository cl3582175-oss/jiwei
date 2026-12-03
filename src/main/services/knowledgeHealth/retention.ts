import type Database from 'better-sqlite3'
import { z } from 'zod'
import { v7 as uuidv7 } from 'uuid'
import type { EvaluationResult, SourceRef } from '@shared/ragCore'
import type { Citation } from '@shared/types'
import { TraceRetentionPolicySchema } from '@shared/knowledgeTraceRetention'
export { TraceRetentionPolicySchema } from '@shared/knowledgeTraceRetention'
import { createKnowledgeAccess, readKnowledgeContextOwner, type KnowledgeAccess } from './access'
import { chatStorage } from '../ai/chatStorage'
import { hasPrivateAttachmentHistory } from '../attachmentsAccess'
import { assertOwnedReadSession, type RequestReadSession } from '../ai/requestReadSession'
import { payloadHash, payloadScopeKey, readDerivedPayload } from '../../db/derivedPayloads'
import { purgeDerivedScope } from '../../db/vectorIndexes'
import { emit } from '../../events'
import { onMainEvent } from '../../events'
import { getSqlite, onDatabaseClosing } from '../../db'
import { assertEvaluationTraceOwnerIn } from './evaluationJobRead'
import { assertRegisteredKnowledgeConnection } from './vault'
import { assertJobExecution, type JobExecutionLease } from '../jobExecutionAuthority'
import { assertEvaluationReadRequest, assertEvaluationJobOwner, type EvaluationCellLease } from './evaluationExecution'
import { assertOriginalRetentionBinding } from './sourceInput'
import { readRetainedCitation } from './evidenceStore'
import { invalidateEvaluationResult } from './evalMatrix'
import { enforceAttributionReviewLifetime } from './attribution'
import { enforceClaimReviewLifetime } from './claims'
import { enforceDuplicateGovernanceLifetime } from './duplicates'
import { enforceKnowledgeGapLifetime } from './gaps'
import { enforceManualDraftLifetime } from './manualDrafts'
import { enforceIssueResolutionLifetime } from './issueResolutionRetention'
import {
  TraceRetentionSchema,
  EvaluationScoringRetentionSchema,
  traceExpired,
  tracePayloadScope,
  tracePinned,
  readRetentionPolicy,
  boundTraceDescriptor,
  assertTraceReadAuthorityIn,
  persistentChatOwnerIn,
  TRACE_RETENTION_SETTINGS_KEY as SETTINGS_KEY,
  type TraceRetention,
  type RetainedTraceRow
} from './traceRetentionRead'
export {
  TraceRetentionSchema,
  EvaluationScoringRetentionSchema,
  DEFAULT_TRACE_RETENTION,
  traceExpired,
  tracePayloadScope,
  tracePinned
} from './traceRetentionRead'
export type { TraceRetention, RetainedTraceRow } from './traceRetentionRead'

export function traceRetentionPolicy(connection: Database.Database, vaultId: string) {
  createKnowledgeAccess(connection, vaultId).policyStamp()
  return readRetentionPolicy(connection)
}
const rootKey = (root: SourceRef) => JSON.stringify([root.vaultId, root.entityType, root.entityId])

/** A transient read representation is not a retention grant. Only an actual
 * ordinary, persisted chat owner may retain diagnostics, with each source
 * independently authorized below. Private history stays within its lifetime. */
function persistentChatOwner(connection: Database.Database, conversationId: string, messageId: string): boolean {
  return persistentChatOwnerIn(connection, conversationId, messageId, {
    contextOwner: (id) => readKnowledgeContextOwner(connection, id),
    privateHistory: (id) => hasPrivateAttachmentHistory(id, connection)
  })
}

/** Only an owned actual reader and its real chat output can originate this
 * descriptor. Its stored grants are observations; reads always authorize anew. */
export function createTraceRetention(
  session: RequestReadSession,
  messageId: string,
  extraRoots: readonly SourceRef[] = [],
  now = Date.now()
): TraceRetention {
  assertOwnedReadSession(session)
  const storage = chatStorage(session.connection),
    message = storage.message(messageId)
  if (!message || message.role !== 'assistant' || message.conversationId !== session.conversationId) throw new Error('TRACE_OWNER_MISMATCH')
  const conversation = storage.conversation(message.conversationId)
  if (!conversation || !readKnowledgeContextOwner(session.connection, message.conversationId)) throw new Error('TRACE_OWNER_ENDED')
  const access = createKnowledgeAccess(session.connection, session.vaultId)
  let persistent = persistentChatOwner(session.connection, message.conversationId, messageId)
  const roots = [...new Map([...session.domainRoots, ...extraRoots].map((root) => [rootKey(root), root])).values()].map((rootRef) => {
    if (rootRef.vaultId !== session.vaultId) throw new Error('TRACE_VAULT_MISMATCH')
    const input = { rootRef, conversationId: message.conversationId, sink: { type: 'local' as const } }
    const authorized = access.authorize({ ...input, purpose: 'semantic_judgment' })
    if (authorized.decision !== 'allowed') throw new Error('TRACE_ROOT_RESTRICTED')
    const persistence = access.authorize({ ...input, purpose: 'persistence' })
    if (persistence.decision !== 'allowed' || persistence.retention.bodyStorage !== 'persistent') persistent = false
    return { rootRef, grant: authorized.retention }
  })
  const policy = traceRetentionPolicy(session.connection, session.vaultId)
  return TraceRetentionSchema.parse({
    schemaVersion: 'knowledge-trace-retention-v1',
    vaultId: session.vaultId,
    conversationId: message.conversationId,
    messageId,
    lifecycle: 'trace-v1:' + uuidv7(),
    mode: persistent ? 'persistent' : 'memory_only',
    manifestId: session.durable?.context.manifestId ?? null,
    roots,
    createdAt: now,
    expiresAt: now + policy.maxAgeDays * 86400000
  })
}

/** The real queue capability and its durable confirmation own a work trace.
 * A job ID, caller-supplied actor or structural lease copy grants no authority. */
export function createWorkTraceRetention(
  session: RequestReadSession,
  owner: { executionLease: JobExecutionLease; actor: string; parentRunId: string | null },
  now = Date.now()
): TraceRetention {
  assertOwnedReadSession(session)
  assertJobExecution(owner.executionLease, session.connection, session.vaultId, 'metadata')
  const access = createKnowledgeAccess(session.connection, session.vaultId),
    policy = traceRetentionPolicy(session.connection, session.vaultId)
  let persistent = true
  if (session.conversationId) {
    const conversation = chatStorage(session.connection).conversation(session.conversationId)
    if (!conversation || !readKnowledgeContextOwner(session.connection, session.conversationId)) throw new Error('TRACE_OWNER_ENDED')
    if (conversation.incognito || hasPrivateAttachmentHistory(session.conversationId, session.connection)) persistent = false
  }
  const roots = session.domainRoots.map((rootRef) => {
    const input = { rootRef, conversationId: session.conversationId, sink: { type: 'local' as const } },
      authorized = access.authorize({ ...input, purpose: 'semantic_judgment' }),
      persistence = access.authorize({ ...input, purpose: 'persistence' })
    if (authorized.decision !== 'allowed') throw new Error('TRACE_ROOT_RESTRICTED')
    if (persistence.decision !== 'allowed' || persistence.retention.bodyStorage !== 'persistent') persistent = false
    return { rootRef, grant: authorized.retention }
  })
  const retention = TraceRetentionSchema.parse({
    schemaVersion: 'knowledge-work-retention-v1',
    vaultId: session.vaultId,
    conversationId: session.conversationId,
    messageId: null,
    jobId: owner.executionLease.jobId,
    actor: owner.actor,
    parentRunId: owner.parentRunId,
    lifecycle: 'trace-v1:' + uuidv7(),
    mode: persistent ? 'persistent' : 'memory_only',
    manifestId: session.durable?.context.manifestId ?? null,
    roots,
    createdAt: now,
    expiresAt: now + policy.maxAgeDays * 86400000
  })
  assertCurrentTraceAuthority(session.connection, session.vaultId, retention, access, !persistent)
  return retention
}

/** A real retrieval-only cell owns this trace; it borrows neither an ordinary
 * message nor a reexecution receipt and grants no model-send authority. */
export function createEvaluationTraceRetention(session: RequestReadSession, lease: EvaluationCellLease, now = Date.now()): TraceRetention {
  assertOwnedReadSession(session)
  const opened = { connection: session.connection, vaultId: session.vaultId },
    cell = assertEvaluationReadRequest(lease, opened, {
      conversationId: session.conversationId,
      requestedHardScope: session.requestedScope.hardScope
    }),
    owner = assertEvaluationJobOwner(opened, cell.jobId),
    access = createKnowledgeAccess(session.connection, session.vaultId),
    policy = traceRetentionPolicy(session.connection, session.vaultId),
    mode = session.connection.prepare('SELECT evaluation_mode FROM eval_plans WHERE id=?').get(cell.evalPlanId) as
      { evaluation_mode: string } | undefined
  if (
    cell.modelBinding ||
    session.conversationId !== null ||
    mode?.evaluation_mode !== 'retrieval' ||
    !session.queryInput ||
    payloadHash(session.queryInput.text) !== cell.queryHash
  )
    throw new Error('TRACE_EVALUATION_OWNER_MISMATCH')
  const roots = [...new Map([...session.domainRoots, ...cell.questionDependencyRoots].map((root) => [rootKey(root), root])).values()].map(
    (rootRef) => {
      const authorized = access.authorize({ rootRef, conversationId: null, purpose: 'semantic_judgment', sink: { type: 'local' } }),
        persistence = access.authorize({ rootRef, conversationId: null, purpose: 'persistence', sink: { type: 'local' } })
      if (authorized.decision !== 'allowed' || persistence.decision !== 'allowed' || persistence.retention.bodyStorage !== 'persistent')
        throw new Error('TRACE_ROOT_RESTRICTED')
      return { rootRef, grant: authorized.retention }
    }
  )
  const retention = TraceRetentionSchema.parse({
    schemaVersion: 'knowledge-evaluation-retention-v1',
    vaultId: session.vaultId,
    conversationId: null,
    messageId: null,
    jobId: cell.jobId,
    actor: owner.actor,
    evalPlanId: cell.evalPlanId,
    evalRunId: cell.evalRunId,
    matrixCellId: cell.matrixCellId,
    executionAttemptId: cell.executionAttemptId,
    controlHash: cell.controlHash,
    queryHash: cell.queryHash,
    lifecycle: 'trace-v1:' + uuidv7(),
    mode: 'persistent',
    manifestId: cell.manifestId,
    roots,
    createdAt: now,
    expiresAt: now + policy.maxAgeDays * 86400000
  })
  assertTraceAuthority(session.connection, session.vaultId, retention)
  return retention
}
function assertEvaluationTraceOwner(
  connection: Database.Database,
  vaultId: string,
  retention: Extract<TraceRetention, { schemaVersion: 'knowledge-evaluation-retention-v1' }>
): void {
  assertEvaluationTraceOwnerIn(
    {
      connection,
      vaultId,
      assertNamespace: () => {
        if (getSqlite() !== connection) throw new Error('WRONG_VAULT')
        return assertRegisteredKnowledgeConnection(connection, vaultId)
      },
      createAccess: () => createKnowledgeAccess(connection, vaultId)
    },
    retention
  )
}

export function assertTraceAuthority(connection: Database.Database, vaultId: string, retention: TraceRetention, memory = false): void {
  const access = createKnowledgeAccess(connection, vaultId)
  assertCurrentTraceAuthority(connection, vaultId, retention, access, memory)
}
/** A caller cannot supply a policy to the public entrypoints. The maintenance
 * pass alone shares its freshly validated owner during synchronous iteration;
 * every record still rereads the live owner, policy and root grants. */
function assertCurrentTraceAuthority(
  connection: Database.Database,
  vaultId: string,
  retention: TraceRetention,
  access: KnowledgeAccess,
  memory = false,
  ancestors = new Set<string>()
): void {
  assertTraceReadAuthorityIn(
    connection,
    vaultId,
    retention,
    {
      access,
      contextOwner: (id) => readKnowledgeContextOwner(connection, id),
      conversation: (id) => chatStorage(connection).conversation(id),
      message: (id) => chatStorage(connection).message(id),
      privateHistory: (id) => hasPrivateAttachmentHistory(id, connection),
      assertEvaluationTraceOwner: (descriptor) => assertEvaluationTraceOwner(connection, vaultId, descriptor)
    },
    memory,
    ancestors
  )
}

export function retainedTraceDescriptor(connection: Database.Database, vaultId: string, row: RetainedTraceRow): TraceRetention {
  const retention = boundTraceDescriptor(row)
  assertTraceAuthority(connection, vaultId, retention)
  return retention
}
export function purgeTrace(
  connection: Database.Database,
  row: RetainedTraceRow,
  retention: Pick<TraceRetention, 'lifecycle'>,
  state: 'expired' | 'restricted',
  now = Date.now()
): void {
  connection.transaction(() => {
    purgeDerivedScope(connection, tracePayloadScope(row.id, retention))
    connection
      .prepare("DELETE FROM index_pins WHERE owner_type='history' AND owner_id IN (?,?)")
      .run('trace:' + row.id, 'trace-user:' + row.id)
    connection.prepare('UPDATE rag_runs SET availability=?,pinned=0,updated_at=? WHERE id=?').run(state, now, row.id)
  })()
}

/** Counts/bytes apply to available diagnostic payloads, not identity tombstones.
 * A pin can exceed the configured capacity; it never overrides live authority
 * or disabling retention. Unknown historical formats grant no read permission. */
export function enforceTraceRetention(connection: Database.Database, vaultId: string, now = Date.now()) {
  // Attest the current namespace even for a no-op. Only a populated trace
  // namespace needs the representation policy and per-record authorizations.
  assertRegisteredKnowledgeConnection(connection, vaultId)
  enforceWorkPreviewRetention(connection, vaultId, now)
  enforceEvaluationScoringRetention(connection, vaultId, now)
  enforceClaimReviewLifetime(connection, vaultId)
  enforceDuplicateGovernanceLifetime(connection, vaultId)
  enforceKnowledgeGapLifetime({ connection, vaultId })
  enforceManualDraftLifetime({ connection, vaultId })
  enforceAttributionReviewLifetime(connection, vaultId)
  enforceIssueResolutionLifetime({ connection, vaultId })
  const rows = connection
    .prepare(
      'SELECT * FROM rag_runs WHERE trace_hash IS NOT NULL AND (query_payload_id IS NOT NULL OR trace_payload_id IS NOT NULL) ORDER BY created_at,id'
    )
    .all() as RetainedTraceRow[]
  if (rows.length === 0) return { retained: 0, bytes: 0, overCapacity: false }
  const access = createKnowledgeAccess(connection, vaultId)
  access.policyStamp()
  const policy = readRetentionPolicy(connection),
    available: { row: RetainedTraceRow; retention: TraceRetention; bytes: number; pinned: boolean }[] = []
  for (const row of rows) {
    const parsed = TraceRetentionSchema.safeParse(
      (() => {
        try {
          return JSON.parse(row.retention)
        } catch {
          return null
        }
      })()
    )
    if (!parsed.success || parsed.data.vaultId !== vaultId) continue
    const retention = parsed.data
    try {
      assertCurrentTraceAuthority(connection, vaultId, boundTraceDescriptor(row), access)
    } catch {
      purgeTrace(connection, row, retention, 'restricted', now)
      continue
    }
    const pinned = tracePinned(connection, row.id)
    if (!policy.enabled || (!pinned && traceExpired(retention, policy, now))) {
      purgeTrace(connection, row, retention, 'expired', now)
      continue
    }
    const bytes = (
      connection.prepare('SELECT COALESCE(sum(length(bytes)),0) n FROM derived_payloads WHERE scope_key=?').get(row.payload_scope_key) as {
        n: number
      }
    ).n
    available.push({ row, retention, bytes, pinned })
  }
  let count = available.length,
    bytes = available.reduce((sum, item) => sum + item.bytes, 0)
  for (const item of available) {
    if (count <= policy.maxRecords && bytes <= policy.maxBytes) break
    if (item.pinned) continue
    purgeTrace(connection, item.row, item.retention, 'expired', now)
    count--
    bytes -= item.bytes
  }
  access.policyStamp()
  return { retained: count, bytes, overCapacity: count > policy.maxRecords || bytes > policy.maxBytes }
}

/** Judge bodies include protected gold and answer text. Their own scope and
 * independent live dependencies expire even after the queue has completed. */
interface ScoringRetentionRow {
  id: string
  raw_judgment_payload_id: string | null
  raw_judgment_hash: string
  payload_scope_key: string
  expires_at: number | null
}

/** Shared producer-owned validation. Maintenance and restore use identical
 * payload, queue, frozen plan/case, current grant, original and trace checks. */
function readScoringRetentionOwner(
  connection: Database.Database,
  vaultId: string,
  row: ScoringRetentionRow,
  policy: ReturnType<typeof readRetentionPolicy>,
  access: KnowledgeAccess,
  now: number
) {
  const scope = { ownerType: 'run' as const, ownerId: row.id, lifecycle: 'evaluation-scoring-v1' },
    bytes = row.raw_judgment_payload_id ? readDerivedPayload(connection, row.raw_judgment_payload_id, scope) : null
  if (!bytes || payloadScopeKey(scope) !== row.payload_scope_key || payloadHash(bytes) !== row.raw_judgment_hash)
    throw new Error('SCORING_PAYLOAD_UNAVAILABLE')
  const payload = JSON.parse(bytes.toString()),
    retention = EvaluationScoringRetentionSchema.parse(payload.retention)
  if (payload.schemaVersion !== 'evaluation-scoring-payload-v1' || retention.scoringAttemptId !== row.id || retention.vaultId !== vaultId)
    throw new Error('SCORING_PAYLOAD_INVALID')
  if (
    !policy.enabled ||
    now >= Math.min(retention.expiresAt, retention.createdAt + policy.maxAgeDays * 86400000) ||
    row.expires_at === null ||
    row.expires_at <= now
  )
    return { retention, bytes: bytes.length, expired: true, validUntil: null }
  let validUntil = Math.min(retention.expiresAt, retention.createdAt + policy.maxAgeDays * 86400000, row.expires_at)
  const owner = assertEvaluationJobOwner({ connection, vaultId }, retention.jobId)
  if (owner.actor !== retention.actor || owner.evalPlanId !== retention.planId || owner.evalRunId !== retention.ownerRunId)
    throw new Error('SCORING_OWNER_ENDED')
  const actual = connection
    .prepare(
      `SELECT p.plan_hash,p.dataset_version_id,p.dataset_hash,r.eval_plan_id,s.execution_attempt_id,e.run_id,e.matrix_cell_id,e.message_id,e.answer_hash,m.source_bindings
    FROM eval_scoring_attempts s JOIN eval_runs r ON r.id=s.owner_run_id JOIN eval_plans p ON p.id=r.eval_plan_id
    JOIN eval_execution_attempts e ON e.id=s.execution_attempt_id JOIN eval_expected_matrix m ON m.id=e.matrix_cell_id
    WHERE s.id=? AND s.owner_run_id=? AND e.status='complete'`
    )
    .get(row.id, retention.ownerRunId) as
    | {
        plan_hash: string
        dataset_version_id: string
        dataset_hash: string
        eval_plan_id: string
        execution_attempt_id: string
        run_id: string
        matrix_cell_id: string
        message_id: string | null
        answer_hash: string | null
        source_bindings: string
      }
    | undefined
  if (
    !actual ||
    actual.plan_hash !== retention.planHash ||
    actual.eval_plan_id !== retention.planId ||
    actual.dataset_version_id !== retention.datasetVersionId ||
    actual.dataset_hash !== retention.datasetHash ||
    actual.execution_attempt_id !== retention.executionAttemptId ||
    actual.run_id !== retention.executionRunId ||
    actual.matrix_cell_id !== retention.matrixCellId ||
    actual.message_id !== retention.messageId ||
    actual.answer_hash !== retention.answerHash ||
    payloadHash(actual.source_bindings) !== retention.sourceBindingsHash
  )
    throw new Error('SCORING_OWNER_ENDED')
  const caseRow = connection
    .prepare('SELECT * FROM eval_cases WHERE id=? AND version_id=?')
    .get(retention.caseId, retention.datasetVersionId) as { availability: string } | undefined
  if (!caseRow || caseRow.availability !== 'available' || payloadHash(JSON.stringify(caseRow)) !== retention.caseMetadataHash)
    throw new Error('SCORING_DATASET_UNAVAILABLE')
  if (retention.messageId) {
    const message = connection
      .prepare(
        `SELECT m.content,m.status,c.incognito,c.deleted_at FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE m.id=? AND m.role='assistant'`
      )
      .get(retention.messageId) as { content: string; status: string; incognito: number; deleted_at: number | null } | undefined
    if (
      !message ||
      message.status !== 'done' ||
      message.incognito ||
      message.deleted_at !== null ||
      payloadHash(message.content) !== retention.answerHash
    )
      throw new Error('SCORING_ANSWER_CHANGED')
  }
  for (const item of retention.roots) {
    const grant = access.authorize({ rootRef: item.rootRef, purpose: 'persistence', sink: { type: 'local' } })
    // Reauthorize the actual retention terms. A later independent turn can
    // advance the global policy epoch while this source grant stays valid.
    if (
      grant.decision !== 'allowed' ||
      grant.retention.class !== item.grant.class ||
      grant.retention.grantRef !== item.grant.grantRef ||
      grant.retention.bodyStorage !== item.grant.bodyStorage ||
      grant.retention.expiresAt !== item.grant.expiresAt
    )
      throw new Error('SCORING_RESTRICTED')
    if (item.grant.expiresAt !== null) validUntil = Math.min(validUntil, item.grant.expiresAt)
  }
  for (const proof of retention.originals) {
    const { assetIdentity, ...original } = proof
    assertOriginalRetentionBinding({ connection, vaultId }, { proof: original, assetIdentity })
  }
  for (const traceId of retention.traceRefs) {
    const trace = connection.prepare('SELECT * FROM rag_runs WHERE id=?').get(traceId) as RetainedTraceRow | undefined
    if (!trace || trace.availability !== 'available' || !trace.query_payload_id || !trace.trace_payload_id)
      throw new Error('SCORING_TRACE_UNAVAILABLE')
    const descriptor = retainedTraceDescriptor(connection, vaultId, trace)
    if (traceExpired(descriptor, policy, now)) throw new Error('SCORING_TRACE_EXPIRED')
    validUntil = Math.min(validUntil, descriptor.expiresAt, descriptor.createdAt + policy.maxAgeDays * 86400000)
  }
  return { retention, bytes: bytes.length, expired: false, validUntil, rawJudgment: payload.rawJudgment as unknown }
}

const retainedCitationCheck = z.object({
  citationCheck: z.strictObject({ citationsHash: z.string().regex(/^[0-9a-f]{64}$/), passed: z.boolean() })
})

/** Read the actual selected score and the source evidence behind its citation
 * check. A historic number or a caller-provided dimension cannot certify it. */
export function readEvaluationCitationCheck(connection: Database.Database, vaultId: string, result: EvaluationResult) {
  if (result.judgeType !== 'model' || !result.scoringAttemptId || !result.executionAttemptId) return null
  try {
    const row = connection
      .prepare("SELECT * FROM eval_scoring_attempts WHERE id=? AND execution_attempt_id=? AND judge_type='model' AND status='complete'")
      .get(result.scoringAttemptId, result.executionAttemptId) as ScoringRetentionRow | undefined
    if (!row) return null
    const owner = readScoringRetentionOwner(
        connection,
        vaultId,
        row,
        readRetentionPolicy(connection),
        createKnowledgeAccess(connection, vaultId),
        Date.now()
      ),
      proof = retainedCitationCheck.safeParse(owner.rawJudgment),
      messageId = owner.retention.messageId
    if (
      owner.expired ||
      !proof.success ||
      !messageId ||
      owner.retention.planId !== result.cell.planId ||
      owner.retention.executionRunId !== result.runId ||
      owner.retention.caseId !== result.cell.caseId
    )
      return null
    const message = chatStorage(connection).message(messageId),
      stored = message?.citations ?? '[]'
    if (!message || payloadHash(stored) !== proof.data.citationCheck.citationsHash) return null
    if (proof.data.citationCheck.passed) {
      const citations = JSON.parse(stored) as Citation[]
      if (
        !Array.isArray(citations) ||
        citations.some((citation) => readRetainedCitation(connection, messageId, citation).sendCertification !== 'formal_send_members')
      )
        return null
    }
    return { passed: proof.data.citationCheck.passed, evidenceHash: row.raw_judgment_hash }
  } catch {
    return null
  }
}

/** Main-only destruction preflight; returns no judgment, gold, answer or grant. */
export function captureEvaluationScoringRetentionOwner(connection: Database.Database, vaultId: string, id: string, now = Date.now()) {
  assertRegisteredKnowledgeConnection(connection, vaultId)
  const row = connection.prepare('SELECT * FROM eval_scoring_attempts WHERE id=?').get(id) as ScoringRetentionRow | undefined
  if (!row) throw new Error('SCORING_PAYLOAD_UNAVAILABLE')
  const owner = readScoringRetentionOwner(
    connection,
    vaultId,
    row,
    readRetentionPolicy(connection),
    createKnowledgeAccess(connection, vaultId),
    now
  )
  if (owner.expired) throw new Error('SCORING_EXPIRED')
  const rowHash = payloadHash(JSON.stringify(row))
  return {
    rowHash,
    retention: owner.retention,
    validUntil: owner.validUntil,
    assertCurrent(): void {
      const current = captureEvaluationScoringRetentionOwner(connection, vaultId, id)
      if (current.rowHash !== rowHash) throw new Error('SCORING_OWNER_ENDED')
    }
  }
}

export function enforceEvaluationScoringRetention(connection: Database.Database, vaultId: string, now = Date.now()): void {
  assertRegisteredKnowledgeConnection(connection, vaultId)
  const rows = connection
    .prepare(
      `SELECT s.id,s.raw_judgment_payload_id,s.raw_judgment_hash,s.payload_scope_key,s.expires_at
    FROM eval_scoring_attempts s WHERE s.owner_run_id IS NOT NULL AND s.raw_judgment_hash IS NOT NULL
    AND (s.raw_judgment_payload_id IS NOT NULL OR EXISTS(SELECT 1 FROM eval_case_results v WHERE v.scoring_attempt_id=s.id AND v.attribution_of IS NULL
      AND v.status='complete' AND NOT EXISTS(SELECT 1 FROM eval_case_results a WHERE a.attribution_of=v.id))) ORDER BY s.created_at,s.id`
    )
    .all() as ScoringRetentionRow[]
  if (!rows.length) return
  const policy = readRetentionPolicy(connection),
    access = createKnowledgeAccess(connection, vaultId),
    retained: { row: (typeof rows)[number]; bytes: number }[] = [],
    purge = (row: (typeof rows)[number], reason: string) =>
      connection.transaction(() => {
        purgeDerivedScope(connection, { ownerType: 'run', ownerId: row.id, lifecycle: 'evaluation-scoring-v1' })
        const results = connection
          .prepare('SELECT id FROM eval_case_results WHERE scoring_attempt_id=? AND attribution_of IS NULL')
          .all(row.id) as { id: string }[]
        for (const result of results) invalidateEvaluationResult(connection, result.id, reason, now)
      })()
  for (const row of rows) {
    try {
      const owner = readScoringRetentionOwner(connection, vaultId, row, policy, access, now)
      if (owner.expired) {
        purge(row, 'SCORING_EXPIRED')
        continue
      }
      retained.push({ row, bytes: owner.bytes })
    } catch {
      purge(row, 'SCORING_DEPENDENCY_UNAVAILABLE')
    }
  }
  let count = retained.length,
    bytes = retained.reduce((sum, item) => sum + item.bytes, 0)
  for (const item of retained) {
    if (count <= policy.maxRecords && bytes <= policy.maxBytes) break
    purge(item.row, 'SCORING_EXPIRED')
    count--
    bytes -= item.bytes
  }
}

/** Work previews use the same diagnostic lifetime clock and revocation events.
 * Query bytes never remain in a completed job's unscoped JSON result. */
function enforceWorkPreviewRetention(connection: Database.Database, vaultId: string, now: number): void {
  const rows = connection
    .prepare(
      `SELECT p.*,j.status job_status FROM change_previews p
    LEFT JOIN knowledge_work_confirmations c ON c.preview_id=p.id LEFT JOIN jobs j ON j.id=c.job_id
    WHERE p.action='reexecute' AND p.impact_payload_id IS NOT NULL`
    )
    .all() as {
    id: string
    impact_payload_id: string
    payload_scope_key: string
    content_hash: string
    expires_at: number
    consumed_at: number | null
    job_status: string | null
  }[]
  if (!rows.length) return
  const access = createKnowledgeAccess(connection, vaultId),
    policy = readRetentionPolicy(connection)
  for (const row of rows) {
    const scope = { ownerType: 'artifact' as const, ownerId: `change_preview:${row.id}` as const, lifecycle: 'work-preview-v1' }
    if (row.payload_scope_key !== payloadScopeKey(scope)) continue
    let state: 'expired' | 'restricted' | null = null
    if (
      !policy.enabled ||
      (!row.consumed_at && now >= row.expires_at) ||
      (row.consumed_at !== null && !['queued', 'running', 'paused'].includes(row.job_status ?? ''))
    )
      state = 'expired'
    try {
      const bytes = readDerivedPayload(connection, row.impact_payload_id, scope)
      if (!bytes || payloadHash(bytes) !== row.content_hash) throw new Error('WORK_PREVIEW_UNAVAILABLE')
      const frozen = JSON.parse(bytes.toString()) as {
        version: string
        vaultId: string
        parentRunId: string | null
        request: { scope: { conversationId: string | null } }
        snapshot: { roots: { ref: SourceRef; authorizations: { purpose: string; retention: unknown }[] }[] }
      }
      if (frozen.version !== 'knowledge-reexecution-v1' || frozen.vaultId !== vaultId) throw new Error('WORK_PREVIEW_UNAVAILABLE')
      const conversationId = frozen.request.scope.conversationId
      if (
        conversationId &&
        (!readKnowledgeContextOwner(connection, conversationId) || hasPrivateAttachmentHistory(conversationId, connection))
      )
        throw new Error('TRACE_OWNER_ENDED')
      for (const root of frozen.snapshot.roots) {
        const current = access.authorize({ rootRef: root.ref, conversationId, purpose: 'persistence', sink: { type: 'local' } }),
          retained = root.authorizations.find((item) => item.purpose === 'persistence')
        if (
          current.decision !== 'allowed' ||
          current.retention.bodyStorage !== 'persistent' ||
          JSON.stringify(current.retention) !== JSON.stringify(retained?.retention)
        )
          throw new Error('TRACE_ROOT_RESTRICTED')
      }
      if (frozen.parentRunId) {
        const parent = connection.prepare('SELECT * FROM rag_runs WHERE id=?').get(frozen.parentRunId) as RetainedTraceRow | undefined
        if (!parent || parent.availability !== 'available' || !parent.query_payload_id || !parent.trace_payload_id)
          throw new Error('TRACE_OWNER_ENDED')
        const descriptor = boundTraceDescriptor(parent)
        if (!tracePinned(connection, parent.id) && traceExpired(descriptor, policy, now)) throw new Error('TRACE_OWNER_ENDED')
        assertCurrentTraceAuthority(connection, vaultId, descriptor, access)
      }
    } catch {
      state = 'restricted'
    }
    if (!state) continue
    connection.transaction(() => {
      purgeDerivedScope(connection, scope)
      connection.prepare('UPDATE change_previews SET availability=? WHERE id=?').run(state, row.id)
    })()
  }
}
export function setTraceRetention(
  connection: Database.Database,
  vaultId: string,
  patch: Partial<z.infer<typeof TraceRetentionPolicySchema>>,
  expectedPolicyHash?: string
) {
  const result = connection.transaction(() => {
    const current = traceRetentionPolicy(connection, vaultId)
    if (expectedPolicyHash !== undefined && traceRetentionPolicyHash(current) !== expectedPolicyHash) throw new Error('STALE_INPUT')
    const policy = TraceRetentionPolicySchema.parse({ ...current, ...patch })
    connection
      .prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(SETTINGS_KEY, JSON.stringify(policy))
    return { policy, ...enforceTraceRetention(connection, vaultId) }
  })()
  try {
    emit('knowledge:invalidated', { reason: 'authority_changed' })
  } catch {
    // A committed policy/erasure cannot be reported as failed because a window
    // disappeared during notification. Reads independently enforce this policy.
  }
  return result
}
export const traceRetentionPolicyHash = (policy: z.infer<typeof TraceRetentionPolicySchema>): string =>
  payloadHash(JSON.stringify(TraceRetentionPolicySchema.parse(policy)))
const installed = new WeakMap<Database.Database, { vaultId: string; stop(): void }>()
/** One attested connection owns its retention clock. No process-global current run. */
export function ensureTraceRetention(connection: Database.Database, vaultId: string): void {
  const previous = installed.get(connection)
  if (previous) {
    if (previous.vaultId !== vaultId) throw new Error('TRACE_VAULT_MISMATCH')
    return
  }
  createKnowledgeAccess(connection, vaultId).policyStamp()
  const stops: (() => void)[] = []
  const clean = () => {
    try {
      enforceTraceRetention(connection, vaultId)
    } catch {
      /* Reads independently deny unverifiable retention. */
    }
  }
  const timer = setInterval(clean, 60000)
  timer.unref()
  const stop = () => {
    clearInterval(timer)
    stops.splice(0).forEach((off) => off())
    installed.delete(connection)
  }
  for (const event of [
    'sources:changed',
    'notes:changed',
    'attachments:changed',
    'chatProjects:changed',
    'chat:conversations-ended',
    'settings:changed',
    'providers:changed',
    'jobs:changed'
  ] as const)
    stops.push(onMainEvent(event, clean))
  stops.push(
    onDatabaseClosing((closing) => {
      if (closing === connection) stop()
    })
  )
  installed.set(connection, { vaultId, stop })
  clean()
}
