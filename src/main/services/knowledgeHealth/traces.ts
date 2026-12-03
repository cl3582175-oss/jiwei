import type Database from 'better-sqlite3'
import type { z } from 'zod'
import { readRecordedQueryEmbeddingObservation } from '../ai/embedding'
import { v7 as uuidv7 } from 'uuid'
import type { SourceRef } from '@shared/ragCore'
import { ContextObservationSchema as contextObservation, ModelEvidenceAttemptSchema as modelAttempt } from '@shared/modelDiagnostics'
import type { JobExecutionLease } from '../jobs'
import { assertEvaluationReadRequest, type EvaluationCellLease } from './evaluationExecution'
import { payloadHash, payloadScopeKey, putDerivedPayload } from '../../db/derivedPayloads'
import { chatStorage } from '../ai/chatStorage'
import { RepresentationStore } from '../ai/representationStore'
import { assertOwnedReadSession, type RequestReadSession } from '../ai/requestReadSession'
import { parseRetrievalTraceEvent, type RetrievalTraceEvent } from '../ai/retrievalTrace'
import { assertPreparedContextPlan, type ContextPlanRecord } from '../ai/contextPlan'
import { assertCapturedModelEvidence, type ModelEvidenceAttempt } from '../ai/evidenceCapture'
import { retainRecordedTransport } from './evidenceTransportStore'
import { readRetainedCitationLedger } from './citationLedgerReadModel'
import { notifyHealthCommit } from './notifications'
import { onDatabaseClosing } from '../../db'
import { onMainEvent } from '../../events'
import {
  assertTraceAuthority,
  createTraceRetention,
  createWorkTraceRetention,
  createEvaluationTraceRetention,
  ensureTraceRetention,
  enforceTraceRetention,
  traceRetentionPolicy,
  tracePayloadScope,
  retainedTraceDescriptor,
  traceExpired,
  type TraceRetention
} from './retention'

import {
  parseTracePayload as parsePayload,
  TracePayloadHashSchema as hash,
  MAX_TRACE_RUN_BYTES as MAX_RUN_BYTES,
  type TracePayload
} from './tracePayloadRead'
import { readPersistentChatTrace, type ChatTraceRead } from './persistentTraceRead'

interface LiveTrace {
  retention: TraceRetention
  query: Buffer
  bytes(): number
  capture(): TracePayload
  clear(reasonCode?: string): void
}
const live = new WeakMap<Database.Database, Map<string, LiveTrace>>()
function enforceLiveLimit(runs: Map<string, LiveTrace>): void {
  let bytes = [...runs.values()].reduce((sum, item) => sum + item.bytes(), 0)
  for (const [key, item] of runs) {
    if (runs.size <= 64 && bytes <= 64 * 1024 * 1024) break
    bytes -= item.bytes()
    item.clear('TRACE_CAPTURE_LIMIT')
    runs.delete(key)
  }
}
function liveRegistry(connection: Database.Database, vaultId: string): Map<string, LiveTrace> {
  const existing = live.get(connection)
  if (existing) return existing
  const runs = new Map<string, LiveTrace>(),
    stops: (() => void)[] = []
  live.set(connection, runs)
  const check = () => {
    for (const [key, item] of runs) {
      try {
        assertTraceAuthority(connection, vaultId, item.retention, true)
        const policy = traceRetentionPolicy(connection, vaultId)
        if (traceExpired(item.retention, policy) || !policy.enabled) throw new Error('TRACE_EXPIRED')
      } catch {
        item.clear()
        runs.delete(key)
      }
    }
  }
  for (const event of [
    'sources:changed',
    'notes:changed',
    'attachments:changed',
    'chatProjects:changed',
    'chat:conversations-ended',
    'settings:changed',
    'knowledge:invalidated'
  ] as const)
    stops.push(onMainEvent(event, check))
  const timer = setInterval(check, 60000)
  timer.unref()
  stops.push(() => clearInterval(timer))
  stops.push(
    onDatabaseClosing((closing) => {
      if (closing !== connection) return
      for (const item of runs.values()) item.clear()
      runs.clear()
      live.delete(connection)
      stops.splice(0).forEach((off) => off())
    })
  )
  return runs
}

/** One real chat reader/output owns this capture. Full records are immutable and
 * source-scoped; a storage/capture fault does not change the model's outcome. */
export function beginChatTrace(session: RequestReadSession, messageId: string, configHash: string, currentRoots: () => SourceRef[] | null) {
  return beginTrace(session, { type: 'chat', messageId }, configHash, currentRoots)
}
export function beginWorkTrace(
  session: RequestReadSession,
  owner: { executionLease: JobExecutionLease; actor: string; parentRunId: string | null; query: string },
  configHash: string,
  currentRoots: () => SourceRef[] | null
) {
  return beginTrace(session, { type: 'work', ...owner }, configHash, currentRoots)
}
export function beginEvaluationTrace(session: RequestReadSession, lease: EvaluationCellLease) {
  const cell = assertEvaluationReadRequest(
    lease,
    { connection: session.connection, vaultId: session.vaultId },
    { conversationId: session.conversationId, requestedHardScope: session.requestedScope.hardScope }
  )
  if (
    !session.queryInput ||
    session.queryInput.ref !== cell.caseId ||
    JSON.stringify(session.queryInput.previous ? [session.queryInput.previous.text] : []) !== JSON.stringify(cell.previousQuestions) ||
    (session.queryInput.previous && session.queryInput.previous.ref !== cell.caseId)
  )
    throw new Error('TRACE_EVALUATION_OWNER_MISMATCH')
  return beginTrace(session, { type: 'evaluation', lease, query: session.queryInput.text }, cell.controlHash, () => [
    ...session.domainRoots,
    ...cell.questionDependencyRoots
  ])
}

function beginTrace(
  session: RequestReadSession,
  origin:
    | { type: 'chat'; messageId: string }
    | { type: 'work'; executionLease: JobExecutionLease; actor: string; parentRunId: string | null; query: string }
    | { type: 'evaluation'; lease: EvaluationCellLease; query: string },
  configHash: string,
  currentRoots: () => SourceRef[] | null
) {
  const runId = uuidv7(),
    connection = session.connection,
    vaultId = session.vaultId,
    scopeHash = session.scopeHash
  let retention: TraceRetention | null = null,
    query = Buffer.alloc(0),
    failed = false,
    ended = false,
    cleared = false
  let retrieval: RetrievalTraceEvent[] = [],
    contexts: z.infer<typeof contextObservation>[] = [],
    attempts: ModelEvidenceAttempt[] = []
  let answer: string | undefined,
    completedPayload: Buffer | null = null
  const ownedContexts = new Map<string, ContextPlanRecord>(),
    ownedAttempts = new Map<string, ModelEvidenceAttempt>()
  const reasons = new Set<string>(['EVIDENCE_SNAPSHOT_UNAVAILABLE', 'CITATION_LEDGER_UNAVAILABLE'])
  let bytes = 0
  const fail = (code: string) => {
    failed = true
    reasons.add(code)
  }
  const registry = liveRegistry(connection, vaultId)
  const capture = (): TracePayload => {
    if (completedPayload) return parsePayload(JSON.parse(completedPayload.toString()))
    return parsePayload({
      schemaVersion:
        origin.type === 'chat'
          ? 'knowledge-chat-trace-v1'
          : origin.type === 'evaluation'
            ? 'knowledge-evaluation-trace-v1'
            : 'knowledge-work-trace-v1',
      runId,
      requestId: session.requestId,
      scopeHash,
      configHash,
      queryHash: payloadHash(query),
      retention,
      queryPlan: session.queryPlan,
      ...(session.queryInput ? { queryInput: session.queryInput } : {}),
      requestedScope: session.requestedScope,
      scopeContextHash: session.scopeContextHash,
      ...(answer !== undefined ? { answer } : {}),
      lexicalBinding: session.durable?.context.lexicalBinding ?? null,
      vectorBinding: session.durable?.context.vectorBinding ?? { state: 'vector_unavailable', reasonCode: 'DURABLE_READER_UNAVAILABLE' },
      bindings: session.bindings.map((binding) => ({
        rootRef: binding.rootRef,
        kind: binding.kind,
        revisionId: binding.kind === 'durable_manifest' ? binding.revisionId : null,
        manifestId: binding.kind === 'durable_manifest' ? binding.manifestId : null,
        textSnapshotHash: binding.kind === 'transient_snapshot' ? binding.textSnapshotHash : null
      })),
      retrieval,
      contexts,
      attempts,
      queryEmbeddingObservation: readRecordedQueryEmbeddingObservation(session),
      captureState: failed ? 'not_collected' : 'partial',
      reasonCodes: [
        ...reasons,
        ...(origin.type !== 'evaluation' && !contexts.length ? ['CONTEXT_PLANS_NOT_COLLECTED'] : []),
        ...(origin.type !== 'evaluation' && !attempts.length ? ['MODEL_ATTEMPTS_NOT_COLLECTED'] : [])
      ]
    })
  }
  const releaseMutableCapture = () => {
    retrieval = []
    contexts = []
    attempts = []
    answer = undefined
    ownedContexts.clear()
    ownedAttempts.clear()
  }
  const clear = (reasonCode?: string) => {
    if (reasonCode) fail(reasonCode)
    cleared = true
    query.fill(0)
    completedPayload?.fill(0)
    completedPayload = null
    releaseMutableCapture()
    bytes = 0
  }
  const withinLimit = (value: unknown) => {
    if (ended || cleared || failed) return false
    const nextBytes = bytes + Buffer.byteLength(JSON.stringify(value))
    if (nextBytes > MAX_RUN_BYTES) {
      fail('TRACE_CAPTURE_LIMIT')
      return false
    }
    bytes = nextBytes
    // Runs grow after registration; initialization-only accounting would allow
    // 64 simultaneous captures to retain up to 512 MiB.
    enforceLiveLimit(registry)
    return !cleared
  }
  try {
    assertOwnedReadSession(session)
    hash.parse(configHash)
    ensureTraceRetention(connection, vaultId)
    if (!traceRetentionPolicy(connection, vaultId).enabled) throw new Error('TRACE_RETENTION_DISABLED')
    if (origin.type === 'chat') {
      retention = createTraceRetention(session, origin.messageId)
      const message = chatStorage(connection).message(origin.messageId)!,
        parentId = JSON.parse(message.context ?? '{}').userMessageId
      const parent = typeof parentId === 'string' ? chatStorage(connection).message(parentId) : undefined
      if (!parent || parent.role !== 'user' || parent.conversationId !== session.conversationId)
        throw new Error('TRACE_QUERY_OWNER_MISMATCH')
      query = Buffer.from(parent.content)
    } else if (origin.type === 'evaluation') {
      retention = createEvaluationTraceRetention(session, origin.lease)
      query = Buffer.from(origin.query)
      reasons.delete('EVIDENCE_SNAPSHOT_UNAVAILABLE')
      reasons.delete('CITATION_LEDGER_UNAVAILABLE')
    } else {
      retention = createWorkTraceRetention(session, origin)
      query = Buffer.from(origin.query)
    }
    bytes = query.length + (session.queryInput ? Buffer.byteLength(JSON.stringify(session.queryInput)) : 0)
    if (bytes > MAX_RUN_BYTES) {
      clear('TRACE_CAPTURE_LIMIT')
      throw new Error('TRACE_CAPTURE_LIMIT')
    }
    registry.set(runId, { retention, query, capture, clear, bytes: () => bytes })
    // Volatile traces have a separate bounded owner and disappear on owner end.
    enforceLiveLimit(registry)
  } catch (error) {
    fail(
      error instanceof Error && error.message === 'TRACE_RETENTION_DISABLED' ? 'TRACE_RETENTION_DISABLED' : 'TRACE_INITIALIZATION_FAILED'
    )
  }
  return {
    runId,
    answer(value: string) {
      if (origin.type !== 'work' || ended || !withinLimit(value)) throw new Error('TRACE_ANSWER_UNAVAILABLE')
      answer = value
    },
    retrieval(event: RetrievalTraceEvent) {
      try {
        if (event.requestId !== session.requestId) throw new Error('TRACE_REQUEST_MISMATCH')
        const value = parseRetrievalTraceEvent(event)
        if (retrieval.length >= 4000) {
          fail('TRACE_CAPTURE_LIMIT')
          return
        }
        if (withinLimit(value)) retrieval.push(value)
      } catch {
        fail('TRACE_CAPTURE_FAILED')
      }
    },
    context(record: ContextPlanRecord) {
      try {
        assertPreparedContextPlan(record)
        const plan = record.plan
        const value = contextObservation.parse({
          planId: plan.id,
          plannerRunId: plan.runId,
          modelProfileId: plan.modelProfileId,
          attempt: plan.attempt,
          step: plan.step,
          model: record.model,
          inputHash: record.inputHash,
          manifestId: record.manifestId,
          contextCapacity: plan.contextCapacity,
          tokenLedger: plan.tokenLedger,
          ...(plan.inputTotal ? { inputTotal: plan.inputTotal } : {}),
          ...(record.providerInputCount ? { providerInputCount: record.providerInputCount } : {}),
          budgetState: plan.budgetState,
          capabilitySource: plan.capabilitySource,
          facetCoverage: plan.facetCoverage,
          stopReason: plan.stopReason,
          evidence: record.evidence.map((item, index) => ({
            keyHash: payloadHash(item.key),
            contentHash: item.contentHash,
            versionId: item.versionId,
            unitId: item.unitId,
            included: item.included,
            sourceSpans: plan.evidenceSelection[index]?.sourceSpans ?? [],
            ...(item.citation ? { evidenceRef: item.citation.evidenceRef, citationNo: item.citation.n } : {})
          })),
          evidenceBinding: record.evidence.some((item) => !!item.citation)
            ? record.evidence.every((item) => !!item.citation)
              ? 'bound'
              : 'partial'
            : 'snapshot_unavailable'
        })
        if (contexts.length >= 256) {
          fail('TRACE_CAPTURE_LIMIT')
          return
        }
        if (withinLimit(value)) {
          contexts.push(value)
          ownedContexts.set(record.plan.id, record)
        }
      } catch {
        fail('TRACE_CAPTURE_FAILED')
      }
    },
    model(attempt: ModelEvidenceAttempt) {
      try {
        assertCapturedModelEvidence(attempt)
        const value = modelAttempt.parse(attempt),
          index = attempts.findIndex((item) => item.id === value.id)
        if (index < 0 && attempts.length >= 256) {
          fail('TRACE_CAPTURE_LIMIT')
          return
        }
        if (!withinLimit(value)) return
        if (index < 0) attempts.push(value)
        else attempts[index] = value
        ownedAttempts.set(attempt.id, attempt)
      } catch {
        fail('TRACE_CAPTURE_FAILED')
      }
    },
    finish(status: 'done' | 'error' | 'stopped', finalCitationNos: readonly number[] = []) {
      if (ended)
        return { runId, captureState: failed ? ('not_collected' as const) : ('partial' as const), retentionState: 'not_collected' as const }
      ended = true
      try {
        if (!traceRetentionPolicy(connection, vaultId).enabled) {
          registry.delete(runId)
          clear()
          return {
            runId,
            captureState: 'not_collected' as const,
            retentionState: 'not_collected' as const,
            reasonCode: 'TRACE_RETENTION_DISABLED'
          }
        }
        if (!retention || cleared)
          return {
            runId,
            captureState: 'not_collected' as const,
            retentionState: 'not_collected' as const,
            reasonCode: reasons.has('TRACE_CAPTURE_LIMIT') ? 'TRACE_CAPTURE_LIMIT' : 'TRACE_NOT_RETAINED'
          }
        const extra = currentRoots()
        if (extra === null) {
          retention.mode = 'memory_only'
          reasons.add('EXTERNAL_DEPENDENCIES_UNVERIFIED')
        } else {
          const seen = new Set(retention.roots.map((item) => JSON.stringify(item.rootRef)))
          for (const root of extra) {
            if (seen.has(JSON.stringify(root))) continue
            // This obtains the real grant; it never accepts a caller allow flag.
            const access = session.authorize(root, 'semantic_judgment', { type: 'local' })
            if (access.decision !== 'allowed') throw new Error('TRACE_ROOT_RESTRICTED')
            retention.roots.push({ rootRef: root, grant: access.retention })
            seen.add(JSON.stringify(root))
            if (access.retention.bodyStorage !== 'persistent') retention.mode = 'memory_only'
          }
        }
        assertTraceAuthority(connection, vaultId, retention, retention.mode === 'memory_only')
        if (retention.mode === 'memory_only') {
          // Complete the actual observation while the real request reader is
          // still owned. Replays authorize retention afresh, then decode these
          // sealed facts; they never reacquire or resurrect a released reader.
          const completed = Buffer.from(JSON.stringify(capture()))
          if (completed.length + query.length > MAX_RUN_BYTES) {
            completed.fill(0)
            registry.delete(runId)
            clear('TRACE_CAPTURE_LIMIT')
            return {
              runId,
              captureState: 'not_collected' as const,
              retentionState: 'not_collected' as const,
              reasonCode: 'TRACE_CAPTURE_LIMIT'
            }
          }
          completedPayload = completed
          releaseMutableCapture()
          bytes = completed.length + query.length
          enforceLiveLimit(registry)
          if (cleared || !registry.has(runId))
            return {
              runId,
              captureState: 'not_collected' as const,
              retentionState: 'not_collected' as const,
              reasonCode: 'TRACE_CAPTURE_LIMIT'
            }
          return { runId, captureState: failed ? ('not_collected' as const) : ('partial' as const), retentionState: 'memory_only' as const }
        }
        const refs = [
          ...new Map(
            attempts.flatMap((attempt) =>
              attempt.evidence.flatMap((item) =>
                item.evidenceRef
                  ? [
                      [
                        item.evidenceRef.type === 'evidence' ? item.evidenceRef.evidenceId : item.evidenceRef.bundleId,
                        item.evidenceRef
                      ] as const
                    ]
                  : []
              )
            )
          ).values()
        ]
        if (
          origin.type === 'chat' &&
          refs.length &&
          refs.every((ref) =>
            connection
              .prepare(
                ref.type === 'evidence'
                  ? `SELECT 1 FROM evidence_snapshots e JOIN citation_entries c ON c.evidence_id=e.id
          WHERE e.id=? AND e.content_hash=? AND e.vault_id=? AND e.availability='available' AND e.body_payload_id IS NOT NULL AND e.auxiliary_payload_id IS NOT NULL
          AND c.scope_type='message' AND c.scope_id=? AND c.content_hash=e.content_hash`
                  : `SELECT 1 FROM evidence_bundles b JOIN citation_entries c ON c.bundle_id=b.id
          JOIN evidence_bundle_members m ON m.bundle_id=b.id AND m.ordinal=0 JOIN evidence_snapshots e ON e.id=m.evidence_id
          WHERE b.id=? AND b.content_hash=? AND e.vault_id=? AND b.availability='available' AND b.body_payload_id IS NOT NULL AND b.auxiliary_payload_id IS NOT NULL
          AND c.scope_type='message' AND c.scope_id=? AND c.content_hash=b.content_hash
          AND NOT EXISTS (SELECT 1 FROM evidence_bundle_members bm JOIN evidence_snapshots be ON be.id=bm.evidence_id
            WHERE bm.bundle_id=b.id AND (be.availability!='available' OR be.body_payload_id IS NULL OR be.auxiliary_payload_id IS NULL))`
              )
              .get(ref.type === 'evidence' ? ref.evidenceId : ref.bundleId, ref.contentHash, vaultId, origin.messageId)
          )
        )
          reasons.delete('EVIDENCE_SNAPSHOT_UNAVAILABLE')
        if (origin.type === 'chat' && readRetainedCitationLedger(connection, origin.messageId).state === 'available')
          reasons.delete('CITATION_LEDGER_UNAVAILABLE')
        const payload = capture(),
          scope = tracePayloadScope(runId, retention),
          encoded = Buffer.from(JSON.stringify(payload))
        let evidenceAssociations:
          ReturnType<typeof retainRecordedTransport> | { state: 'not_retained'; reasonCode: 'EVIDENCE_ASSOCIATION_FAILED' }
        try {
          if (encoded.length + query.length > MAX_RUN_BYTES) throw new Error('TRACE_CAPTURE_LIMIT')
          connection.transaction(() => {
            assertTraceAuthority(connection, vaultId, retention!)
            const queryId = putDerivedPayload(connection, scope, query),
              traceId = putDerivedPayload(connection, scope, encoded)
            connection
              .prepare(
                `INSERT INTO rag_runs(id,payload_scope_key,conversation_id,message_id,parent_run_id,query_payload_id,original_query_hash,
              trace_payload_id,trace_hash,scope_hash,manifest_id,config_hash,intent,status,retention,availability,created_at,updated_at)
              VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?, ?,?,'available',?,?)`
              )
              .run(
                runId,
                payloadScopeKey(scope),
                retention!.conversationId,
                retention!.messageId,
                origin.type === 'work' ? origin.parentRunId : null,
                queryId,
                payloadHash(query),
                traceId,
                payloadHash(encoded),
                scopeHash,
                retention!.manifestId,
                configHash,
                origin.type === 'chat' ? 'chat' : origin.type === 'evaluation' ? 'evaluation' : 'reexecute',
                status === 'error' ? 'failed' : status === 'stopped' ? 'canceled' : 'partial',
                JSON.stringify(retention),
                retention!.createdAt,
                Date.now()
              )
            // Native-scope diagnostics have no retrieval manifest. Retaining
            // their actual observation must not manufacture an index or pin.
            if (retention!.manifestId)
              new RepresentationStore({ connection, vaultId }).pin({ vaultId, id: retention!.manifestId }, 'history', 'trace:' + runId)
            try {
              evidenceAssociations =
                origin.type === 'chat'
                  ? retainRecordedTransport(
                      session,
                      origin.messageId,
                      runId,
                      [...ownedContexts.values()],
                      [...ownedAttempts.values()],
                      finalCitationNos
                    )
                  : { state: 'not_retained', reasonCode: 'EVIDENCE_ASSOCIATION_FAILED' }
            } catch {
              // The formal association savepoint can fail independently of the
              // actual trace and source snapshot. Never expose SQL/error bodies.
              evidenceAssociations = { state: 'not_retained', reasonCode: 'EVIDENCE_ASSOCIATION_FAILED' }
            }
          })()
        } finally {
          encoded.fill(0)
        }
        registry.delete(runId)
        clear()
        enforceTraceRetention(connection, vaultId)
        const row = connection.prepare('SELECT availability FROM rag_runs WHERE id=?').get(runId) as { availability: string }
        if (row.availability === 'available') {
          try {
            notifyHealthCommit('run', vaultId, [runId])
          } catch {
            // Refresh transport failure cannot undo or relabel this committed run.
          }
        }
        return {
          runId,
          captureState: failed ? ('not_collected' as const) : ('partial' as const),
          retentionState: row.availability,
          evidenceAssociations: evidenceAssociations!
        }
      } catch {
        fail('TRACE_STORAGE_FAILED')
        registry.delete(runId)
        clear()
        return {
          runId,
          captureState: 'not_collected' as const,
          retentionState: 'not_collected' as const,
          reasonCode: 'TRACE_STORAGE_FAILED'
        }
      }
    },
    abandon() {
      if (!ended) {
        registry.delete(runId)
        clear()
        ended = true
      }
    }
  }
}
export type ChatTraceOwner = ReturnType<typeof beginChatTrace>

export type { ChatTraceRead } from './persistentTraceRead'
export function readChatTrace(connection: Database.Database, vaultId: string, runId: string): ChatTraceRead {
  // Replay is read-only: maintenance is owned by begin/startup/event/timer,
  // never by opening a historical record or a read-only backup connection.
  const policy = traceRetentionPolicy(connection, vaultId)
  const memory = live.get(connection)?.get(runId)
  if (memory) {
    try {
      assertTraceAuthority(connection, vaultId, memory.retention, true)
      if (!policy.enabled || traceExpired(memory.retention, policy)) {
        memory.clear()
        live.get(connection)?.delete(runId)
        return { state: 'expired' as const, retrievalCalls: 0 as const, modelCalls: 0 as const }
      }
      return {
        state: 'available' as const,
        retention: 'memory_only' as const,
        query: memory.query.toString(),
        payload: memory.capture(),
        retrievalCalls: 0 as const,
        modelCalls: 0 as const
      }
    } catch {
      memory.clear()
      live.get(connection)?.delete(runId)
      return { state: 'restricted' as const, retrievalCalls: 0 as const, modelCalls: 0 as const }
    }
  }
  return readPersistentChatTrace(
    connection,
    runId,
    {
      policy: () => traceRetentionPolicy(connection, vaultId),
      descriptor: (row) => retainedTraceDescriptor(connection, vaultId, row),
      assertAuthority: (retention) => assertTraceAuthority(connection, vaultId, retention)
    },
    policy
  )
}

export function pinChatTrace(connection: Database.Database, vaultId: string, runId: string, pinned: boolean): void {
  connection.transaction(() => {
    const value = readChatTrace(connection, vaultId, runId)
    if (value.state !== 'available' || value.retention !== 'persistent') throw new Error('TRACE_UNAVAILABLE')
    const retention = value.payload.retention,
      result = connection
        .prepare("UPDATE rag_runs SET pinned=?,updated_at=? WHERE id=? AND availability='available'")
        .run(pinned ? 1 : 0, Date.now(), runId)
    if (result.changes !== 1) throw new Error('TRACE_UNAVAILABLE')
    // A native run pins its own retained observation. Only a real retrieval
    // manifest also needs an index reader pin to keep its index available.
    if (retention.manifestId) {
      const ref = { vaultId, id: retention.manifestId },
        store = new RepresentationStore({ connection, vaultId })
      if (pinned) store.pin(ref, 'history', 'trace-user:' + runId)
      else store.releasePin(ref, 'history', 'trace-user:' + runId)
    }
    assertTraceAuthority(connection, vaultId, retention)
  })()
}
