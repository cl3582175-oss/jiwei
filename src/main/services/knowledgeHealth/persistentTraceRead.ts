import type Database from 'better-sqlite3'
import { payloadHash, payloadScopeKey, readDerivedPayload } from '../../db/derivedPayloads'
import { tracePayloadScope, tracePinned, traceExpired, type RetainedTraceRow, type TraceRetention } from './traceRetentionRead'
import { parseTracePayload, MAX_TRACE_RUN_BYTES, type TracePayload } from './tracePayloadRead'

export type ChatTraceRead =
  | { state: 'available'; retention: 'persistent' | 'memory_only'; query: string; payload: TracePayload; retrievalCalls: 0; modelCalls: 0 }
  | { state: 'expired' | 'restricted' | 'not_collected'; retrievalCalls: 0; modelCalls: 0 }
export interface PersistentTraceReadRuntime {
  policy(): { enabled: boolean; maxAgeDays: number }
  descriptor(row: RetainedTraceRow): TraceRetention
  assertAuthority(retention: TraceRetention): void
}

/** The same persistent replay for Main and attested readers. No live registry,
 * collector, maintenance, provider, job or renderer-supplied body is reachable. */
export function readPersistentChatTrace(
  connection: Database.Database,
  runId: string,
  runtime: PersistentTraceReadRuntime,
  policy = runtime.policy()
): ChatTraceRead {
  const row = connection.prepare('SELECT * FROM rag_runs WHERE id=?').get(runId) as RetainedTraceRow | undefined
  if (!row) return { state: 'not_collected' as const, retrievalCalls: 0 as const, modelCalls: 0 as const }
  if (row.availability === 'expired' || row.availability === 'restricted')
    return { state: row.availability, retrievalCalls: 0 as const, modelCalls: 0 as const }
  try {
    const retention = runtime.descriptor(row)
    if (!policy.enabled) return { state: 'expired' as const, retrievalCalls: 0 as const, modelCalls: 0 as const }
    if (!row.query_payload_id || !row.trace_payload_id || !row.trace_hash) throw new Error('TRACE_NOT_COLLECTED')
    if (!tracePinned(connection, runId) && traceExpired(retention, policy))
      return { state: 'expired' as const, retrievalCalls: 0 as const, modelCalls: 0 as const }
    const scope = tracePayloadScope(runId, retention)
    const sizes = connection
      .prepare('SELECT id,length(bytes) n FROM derived_payloads WHERE scope_key=? AND id IN (?,?)')
      .all(payloadScopeKey(scope), row.query_payload_id, row.trace_payload_id) as { id: string; n: number }[]
    const lengths = [row.query_payload_id, row.trace_payload_id].map((id) => sizes.find((item) => item.id === id)?.n)
    if (
      lengths.some((size) => size === undefined || !Number.isSafeInteger(size) || size < 0 || size > MAX_TRACE_RUN_BYTES) ||
      lengths.reduce<number>((sum, size) => sum + (size ?? 0), 0) > MAX_TRACE_RUN_BYTES
    )
      throw new Error('TRACE_NOT_COLLECTED')
    const query = readDerivedPayload(connection, row.query_payload_id, scope),
      bytes = readDerivedPayload(connection, row.trace_payload_id, scope)
    if (!query || !bytes || payloadHash(query) !== row.original_query_hash || payloadHash(bytes) !== row.trace_hash)
      throw new Error('TRACE_NOT_COLLECTED')
    const payload = parseTracePayload(JSON.parse(bytes.toString()))
    if (
      payload.runId !== row.id ||
      payload.queryHash !== row.original_query_hash ||
      payload.scopeHash !== row.scope_hash ||
      payload.configHash !== row.config_hash ||
      (payload.schemaVersion === 'knowledge-work-trace-v1') !== (retention.schemaVersion === 'knowledge-work-retention-v1') ||
      (payload.schemaVersion === 'knowledge-evaluation-trace-v1') !== (retention.schemaVersion === 'knowledge-evaluation-retention-v1') ||
      JSON.stringify(payload.retention) !== JSON.stringify(retention)
    )
      throw new Error('TRACE_BINDING_INVALID')
    runtime.assertAuthority(retention)
    return {
      state: 'available' as const,
      retention: 'persistent' as const,
      query: query.toString(),
      payload,
      retrievalCalls: 0 as const,
      modelCalls: 0 as const
    }
  } catch (error) {
    const restricted = error instanceof Error && ['TRACE_RESTRICTED', 'TRACE_ROOT_RESTRICTED', 'TRACE_OWNER_ENDED'].includes(error.message)
    return { state: restricted ? ('restricted' as const) : ('not_collected' as const), retrievalCalls: 0 as const, modelCalls: 0 as const }
  }
}
