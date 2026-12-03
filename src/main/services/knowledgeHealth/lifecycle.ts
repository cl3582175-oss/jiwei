import { openEvidenceLifetimeIn } from './evidenceLifetimeRead'
import { purgeDerivedScope } from '../../db/vectorIndexes'
import { createKnowledgeAccess, authorizedPayloadScope } from './access'
import { assertKnowledgeConnection } from '../../db/knowledgeConnection'
import { parsePayloadScopeKey, payloadScopeKey, payloadHash } from '../../db/derivedPayloads'
import { chatStorage } from '../ai/chatStorage'
import type Database from 'better-sqlite3'
import { onDatabaseClosing } from '../../db'
import { emit, onMainEvent } from '../../events'
import { enforceTraceRetention, ensureTraceRetention, TraceRetentionSchema } from './retention'
import { readChatTrace } from './traces'
import type { EvidenceRef } from '@shared/ragCore'
import { enforceFeedbackLifetime } from './feedback'
import { enforceFeedbackEvaluationDraftLifetime } from './datasets'
import { getSettings } from '../settings'
import { enforceWebEvidenceLifetime } from './webEvidenceAccess'
import { enforceJobAttemptDiagnosticLifetime } from '../jobAttemptDiagnostics'
import log from 'electron-log/main'
import { enforceJudgeCalibrationLifetime } from './judgeCalibration'
import { observePersonReferenceChanges } from '../peopleReferences'
import { activeEvaluationRuns, settlingEvaluationRuns } from './evaluationExecution'
import { retainedEvaluationRuns } from './evaluation'
import { enforceClaimReviewLifetime } from './claims'
import { enforceQualityTrendLifetime } from './trends'
import { enforceDuplicateGovernanceLifetime } from './duplicates'
import { enforceKnowledgeGapLifetime } from './gaps'
import { enforceManualDraftLifetime } from './manualDrafts'
import { enforceIssueResolutionLifetime } from './issueResolutionRetention'
import { enforceIndependentMediaReferenceLifetime } from './independentMediaReferences'

/** Revalidate an existing owner immediately at real mutation notifications.
 * This subscription grants no authority: the owner must still check its captured
 * connection, permissions and lifetime before every read/send/commit. */
export function observeKnowledgeLifetime(connection: Database.Database, assertCurrent: () => void, invalidate: () => void): () => void {
  let stopped = false
  const stops: (() => void)[] = []
  const stop = (): void => {
    if (stopped) return
    stopped = true
    stops.splice(0).forEach((off) => off())
  }
  const invalidateOnce = (): void => {
    stop()
    invalidate()
  }
  const check = (): void => {
    if (stopped) return
    try {
      assertCurrent()
    } catch {
      invalidateOnce()
    }
  }
  for (const event of [
    'sources:changed',
    'notes:changed',
    'attachments:changed',
    'chatProjects:changed',
    'chat:done',
    'chat:conversations-ended',
    'settings:changed',
    'providers:changed'
  ] as const)
    stops.push(onMainEvent(event, check))
  stops.push(
    onDatabaseClosing((closing) => {
      if (closing === connection) invalidateOnce()
    })
  )
  return stop
}

/** Installed once by the actual database owner, and never redirected to getSqlite
 * for writes. Future producers must add their own integration assertions here. */
export function installKnowledgeLifecycle(connection: Database.Database, vaultId: string): () => void {
  ensureTraceRetention(connection, vaultId)
  connection.transaction(() => {
    enforceWebEvidenceLifetime(connection, vaultId)
    enforceFeedbackLifetime(connection, vaultId)
    enforceFeedbackEvaluationDraftLifetime(connection, vaultId)
    enforceJudgeCalibrationLifetime(connection, vaultId)
  })()
  const maintainDiagnostics = (): void => {
    try {
      connection.transaction(() => enforceIndependentMediaReferenceLifetime({ connection, vaultId }))()
    } catch {
      log.warn('[knowledge]', 'INDEPENDENT_MEDIA_REFERENCE_CLEANUP_DEFERRED')
    }
    try {
      connection.transaction(() => enforceIssueResolutionLifetime({ connection, vaultId }))()
    } catch {
      log.warn('[knowledge]', 'ISSUE_RESOLUTION_CLEANUP_DEFERRED')
    }
    try {
      connection.transaction(() => enforceManualDraftLifetime({ connection, vaultId }))()
    } catch {
      log.warn('[knowledge]', 'MANUAL_DRAFT_CLEANUP_DEFERRED')
    }
    try {
      connection.transaction(() => enforceKnowledgeGapLifetime({ connection, vaultId }))()
    } catch {
      log.warn('[knowledge]', 'KNOWLEDGE_GAP_CLEANUP_DEFERRED')
    }
    try {
      connection.transaction(() => enforceDuplicateGovernanceLifetime(connection, vaultId))()
    } catch {
      log.warn('[knowledge]', 'DUPLICATE_GOVERNANCE_CLEANUP_DEFERRED')
    }
    try {
      connection.transaction(() => enforceQualityTrendLifetime({ connection, vaultId }))()
    } catch {
      log.warn('[knowledge]', 'QUALITY_TREND_CLEANUP_DEFERRED')
    }
    try {
      connection.transaction(() => enforceClaimReviewLifetime(connection, vaultId))()
    } catch {
      log.warn('[knowledge]', 'CLAIM_REVIEW_CLEANUP_DEFERRED')
    }
    try {
      connection.transaction(() => enforceJudgeCalibrationLifetime(connection, vaultId))()
    } catch {
      log.warn('[knowledge]', 'JUDGE_CALIBRATION_CLEANUP_DEFERRED')
    }
    try {
      // A separate transaction/savepoint keeps optional namespace maintenance
      // from rolling back existing protected-body cleanup or its invalidation.
      connection.transaction(() => enforceJobAttemptDiagnosticLifetime(connection, vaultId))()
    } catch {
      // No body/fingerprint/error detail is logged. Bytes were not proven erased;
      // the next lifetime event or cold open retries the same authorization check.
      log.warn('[knowledge]', 'JOB_DIAGNOSTIC_CLEANUP_DEFERRED')
    }
  }
  maintainDiagnostics()
  const access = createKnowledgeAccess(connection, vaultId)
  const stamp = () => ({
    policyEpoch: access.policyStamp().epoch,
    inputs: payloadHash(
      JSON.stringify([
        connection.prepare('SELECT * FROM source_input_epochs ORDER BY root_type,root_id').all(),
        connection.prepare("SELECT key,value FROM settings WHERE key IN ('ai','retrieval') ORDER BY key").all(),
        getSettings(connection).browser?.aiBlockedSites ?? [],
        connection.prepare('SELECT id,base_url,enabled,deleted_at FROM providers ORDER BY id').all()
      ])
    )
  })
  let previous = stamp()
  const stops: (() => void)[] = []
  let closed = false
  stops.push(
    observePersonReferenceChanges(() => {
      if (!closed) emit('knowledge:invalidated', { reason: 'authority_changed' })
    })
  )
  const stop = (): void => {
    if (closed) return
    closed = true
    stops.splice(0).forEach((off) => off())
  }
  const refresh = (ownerEnded = false, chatSettlement = false): void => {
    if (closed) return
    assertKnowledgeConnection(connection)
    const next = stamp()
    if (!ownerEnded && next.policyEpoch === previous.policyEpoch && next.inputs === previous.inputs) {
      // Clock-based expiry also matters when a mutation stamp did not change.
      maintainDiagnostics()
      return
    }
    // Cache revocation must not depend on successful best-effort durable cleanup.
    emit('knowledge:invalidated', { reason: 'authority_changed' })
    connection.transaction(() => {
      // A live cell must prove its current queue/input lease, and a chat
      // settlement must additionally prove its concrete committed output.
      // Completed history reauthorizes its actual first-valid scoring,
      // original and trace owners even when a queue notification arrives
      // before chat:done. Input changes and ended owners stay conservative.
      const settling =
        !ownerEnded && next.inputs === previous.inputs
          ? [
              ...(chatSettlement ? settlingEvaluationRuns(connection, vaultId) : activeEvaluationRuns(connection, vaultId)),
              ...retainedEvaluationRuns({ connection, vaultId })
            ]
          : []
      connection
        .prepare(
          "UPDATE eval_runs SET status='invalidated',updated_at=? WHERE status<>'invalidated' AND id NOT IN (SELECT value FROM json_each(?))"
        )
        .run(Date.now(), JSON.stringify(settling))
      // Known chat traces have complete producer-owned dependency descriptors
      // and are reauthorized below. Historical unknown formats still fail closed.
      for (const row of connection.prepare("SELECT id,retention FROM rag_runs WHERE availability='available'").all() as {
        id: string
        retention: string
      }[]) {
        let known = false
        try {
          known = TraceRetentionSchema.safeParse(JSON.parse(row.retention)).success
        } catch {
          /* Unknown does not authorize. */
        }
        if (!known) connection.prepare("UPDATE rag_runs SET availability='restricted',updated_at=? WHERE id=?").run(Date.now(), row.id)
      }
      const contexts = [
        null,
        ...connection
          .prepare(
            'SELECT id FROM conversations WHERE deleted_at IS NULL AND incognito=0 UNION SELECT id FROM decisions WHERE deleted_at IS NULL'
          )
          .all()
          .map((r) => (r as { id: string }).id)
      ]
      const payloads = connection.prepare('SELECT DISTINCT scope_key FROM derived_payloads').all() as { scope_key: string }[]
      for (const { scope_key: scopeKey } of payloads) {
        const [kind, id, lifecycle] = parsePayloadScopeKey(scopeKey)
        if (kind === 'run') {
          const run = connection.prepare('SELECT conversation_id FROM rag_runs WHERE id=?').get(id) as
            { conversation_id: string | null } | undefined
          // Run retention encoding is not defined yet. No reads are authorized by
          // its text. A disappeared real owner does authorize destruction of its bytes.
          if (run?.conversation_id && !chatStorage(connection).conversation(run.conversation_id))
            purgeDerivedScope(connection, { ownerType: 'run', ownerId: id, lifecycle })
          continue
        }
        if (kind !== 'note' && kind !== 'source') continue
        const root = { vaultId, entityType: kind, entityId: id } as const
        const row = connection
          .prepare(kind === 'note' ? 'SELECT deleted_at FROM notes WHERE id=?' : 'SELECT deleted_at FROM sources WHERE id=?')
          .get(id) as { deleted_at: number | null } | undefined
        let knownScope = false
        try {
          const value: unknown = JSON.parse(lifecycle)
          knownScope =
            Array.isArray(value) &&
            value.length === 3 &&
            ['source', 'conversation', 'project'].includes(value[0]) &&
            typeof value[1] === 'string' &&
            (value[2] === null || Number.isSafeInteger(value[2]))
        } catch {
          /* Unknown encoding never grants retention; current source authority is checked below. */
        }
        const retained =
          row &&
          row.deleted_at === null &&
          contexts.some((conversationId) => {
            const scope = authorizedPayloadScope(
              access.authorize({ rootRef: root, conversationId, purpose: 'persistence', sink: { type: 'local' } })
            )
            return scope && (!knownScope || payloadScopeKey(scope) === scopeKey)
          })
        if (!retained) {
          // FK SET NULL preserves immutable identities and shared bytes in other scopes.
          purgeDerivedScope(connection, { rootType: kind, rootId: id, lifecycle })
        }
      }
      // Message history pins are independent of diagnostic expiry. Ending a
      // message retires its numbering and releases its pin; root-owned bytes
      // still shared with indexes/artifacts follow the root's actual grant.
      if (ownerEnded) {
        // Native/web captures intentionally have no fabricated manifest/pin. Their
        // message namespaces still retire when the actual output owner ends.
        const capturedMessages = connection
          .prepare(
            `SELECT DISTINCT c.scope_id FROM citation_entries c
          JOIN evidence_snapshots e ON e.id=c.evidence_id WHERE c.scope_type='message' AND c.retired=0
          AND (e.native_binding IS NOT NULL OR e.web_binding IS NOT NULL)`
          )
          .all() as { scope_id: string }[]
        for (const { scope_id: messageId } of capturedMessages) {
          const message = chatStorage(connection).message(messageId)
          if (!message || message.role !== 'assistant')
            connection.prepare("UPDATE citation_entries SET retired=1 WHERE scope_type='message' AND scope_id=?").run(messageId)
        }
      }
      for (const pin of connection
        .prepare("SELECT DISTINCT owner_id FROM index_pins WHERE owner_type='history' AND owner_id LIKE 'citation:%'")
        .all() as { owner_id: string }[]) {
        const messageId = pin.owner_id.slice('citation:'.length),
          message = chatStorage(connection).message(messageId)
        if (!message || message.role !== 'assistant')
          connection.prepare("UPDATE citation_entries SET retired=1 WHERE scope_type='message' AND scope_id=?").run(messageId)
        const available = connection
          .prepare(
            `SELECT 1 FROM citation_entries c
          LEFT JOIN evidence_snapshots e ON e.id=c.evidence_id
          LEFT JOIN evidence_bundle_members m ON m.bundle_id=c.bundle_id
          LEFT JOIN evidence_snapshots b ON b.id=m.evidence_id
          WHERE c.scope_type='message' AND c.scope_id=? AND
          ((e.availability='available' AND e.body_payload_id IS NOT NULL) OR (b.availability='available' AND b.body_payload_id IS NOT NULL)) LIMIT 1`
          )
          .get(messageId)
        if (!message || !available) connection.prepare("DELETE FROM index_pins WHERE owner_type='history' AND owner_id=?").run(pin.owner_id)
      }
      enforceTraceRetention(connection, vaultId)
      enforceWebEvidenceLifetime(connection, vaultId)
      enforceFeedbackLifetime(connection, vaultId)
      enforceFeedbackEvaluationDraftLifetime(connection, vaultId)
    })()
    previous = next
    maintainDiagnostics()
  }
  for (const event of [
    'sources:changed',
    'notes:changed',
    'attachments:changed',
    'chatProjects:changed',
    'chat:done',
    'settings:changed',
    'providers:changed'
  ] as const)
    stops.push(onMainEvent(event, () => refresh(false, event === 'chat:done')))
  // Memory-only conversation ownership can end without changing any SQL stamp.
  stops.push(onMainEvent('chat:conversations-ended', () => refresh(true)))
  stops.push(
    onDatabaseClosing((closing) => {
      if (closing !== connection) return
      stop()
      emit('knowledge:invalidated', { reason: 'connection_closed' })
    })
  )
  return stop
}

/** Metadata-only projection until the evaluation producer proves complete
 * bindings. It never reads source_bindings or manufactures execution facts. */
export function readEvaluationLifetime(connection: Database.Database, vaultId: string, runId: string) {
  createKnowledgeAccess(connection, vaultId).policyStamp()
  const run = connection.prepare('SELECT eval_plan_id,status FROM eval_runs WHERE id=?').get(runId) as
    { eval_plan_id: string; status: string } | undefined
  if (!run) return null
  const cells = connection
    .prepare('SELECT id,configuration_id,repetition FROM eval_expected_matrix WHERE plan_id=? ORDER BY id')
    .all(run.eval_plan_id) as { id: string; configuration_id: string; repetition: number }[]
  const reason = run.status === 'invalidated' ? 'RUN_INVALIDATED' : 'DEPENDENCIES_UNPROVEN'
  return {
    runId,
    status: run.status,
    frozenN: cells.length,
    officialValue: null,
    cells: cells.map((cell) => ({
      id: cell.id,
      configurationId: cell.configuration_id,
      repetition: cell.repetition,
      effectiveScore: null,
      rawScore: null,
      reason
    })),
    reason
  }
}

/** Live boundary for T015 and later real trace producers. No unknown retention
 * string or caller-supplied allow flag can turn a trace into exportable evidence. */
export function assertTraceExportable(connection: Database.Database, vaultId: string, runId: string): void {
  createKnowledgeAccess(connection, vaultId).policyStamp()
  const trace = readChatTrace(connection, vaultId, runId)
  if (trace.state === 'available' && trace.retention === 'persistent') return
  if (trace.state === 'expired') throw new Error('TRACE_EXPIRED')
  if (trace.state === 'restricted') throw new Error('TRACE_RESTRICTED')
  const run = connection.prepare('SELECT availability FROM rag_runs WHERE id=?').get(runId) as { availability: string } | undefined
  throw new Error(
    !run
      ? 'TRACE_UNAVAILABLE'
      : run.availability === 'expired'
        ? 'TRACE_EXPIRED'
        : run.availability !== 'available'
          ? 'TRACE_RESTRICTED'
          : 'TRACE_DEPENDENCIES_UNPROVEN'
  )
}

/** Leased reads of real T005 evidence. Returned buffers are owned by the lease
 * and zeroed on revocation; consumers must assertCurrent again at every sink. */
export function openEvidenceLifetime(
  connection: Database.Database,
  vaultId: string,
  evidence: string | EvidenceRef,
  request: Omit<import('./access').AccessRequest, 'rootRef'>,
  exportGrant?: import('./access').NativeExportGrant
) {
  return openEvidenceLifetimeIn(connection, vaultId, evidence, request, {
    access: createKnowledgeAccess(connection, vaultId, exportGrant),
    observe: observeKnowledgeLifetime
  })
}
