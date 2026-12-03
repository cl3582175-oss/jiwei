import { createHash } from 'node:crypto'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import {
  retrievalTracePayloads as payloads,
  retrievalTraceEnvelope as envelope,
  retrievalSummaryStages,
  type RetrievalTraceEvent,
  type RetrievalTraceInput
} from '@shared/retrievalDiagnostics'
export { parseRetrievalTraceEvent } from '@shared/retrievalDiagnostics'
export type { RetrievalTraceEvent, RetrievalTraceInput, RetrievalTraceStage } from '@shared/retrievalDiagnostics'

export interface RetrievalTraceSink {
  /** Explicit diagnostic consumers collect details unless they request a summary. */
  detail?: 'summary' | 'detailed'
  /** Synchronous delivery. A persistent service owns its own queue and faults. */
  emit(event: RetrievalTraceEvent): void
}
export interface RetrievalTraceReceipt {
  runId: string
  requestId: string
  /** Emitted means delivered to the supplied sink, not persisted or accepted. */
  captureState: 'emitted' | 'not_collected'
  emittedEvents: number
  reasonCode?: 'TRACE_PAYLOAD_INVALID' | 'TRACE_SINK_FAILED'
}
export interface RetrievalTrace {
  readonly detail: 'summary' | 'detailed'
  emit(event: RetrievalTraceInput, durationMs?: number | null): void
  receipt(): RetrievalTraceReceipt
}
function freeze(value: unknown): void {
  if (!value || typeof value !== 'object') return
  for (const child of Object.values(value)) freeze(child)
  Object.freeze(value)
}
export const traceDigest = (value: string): string => createHash('sha256').update(value).digest('hex')

/** A single explicit request owns its sequence, immutable snapshots and fault
 * state. The caller must still check live authority around diagnostic callbacks.
 * No sink means no collector, UUID, event copying or added result metadata. */
export function createRetrievalTrace(requestId: string, sink?: RetrievalTraceSink): RetrievalTrace | undefined {
  if (!sink) return undefined
  const runId = uuidv7(),
    detail = sink.detail ?? 'detailed'
  let sequence = 0,
    emittedEvents = 0
  let failure: RetrievalTraceReceipt['reasonCode']
  return {
    detail,
    emit(input, durationMs = 0) {
      if (failure || (detail === 'summary' && !retrievalSummaryStages.has(input.stage))) return
      const parsed = envelope.safeParse(input)
      const duration = z.number().finite().nonnegative().nullable().safeParse(durationMs)
      if (!parsed.success || !duration.success) {
        failure = 'TRACE_PAYLOAD_INVALID'
        return
      }
      const data = payloads[parsed.data.stage].safeParse(parsed.data.data)
      if (!data.success) {
        failure = 'TRACE_PAYLOAD_INVALID'
        return
      }
      const event = {
        schemaVersion: 'retrieval-trace-v1',
        runId,
        requestId,
        sequence: ++sequence,
        stage: parsed.data.stage,
        status: parsed.data.status,
        durationMs,
        ...(detail === 'summary' ? { detail } : {}),
        data: data.data
      } as RetrievalTraceEvent
      freeze(event)
      try {
        const delivery: unknown = sink.emit(event)
        if (
          delivery &&
          (typeof delivery === 'object' || typeof delivery === 'function') &&
          'then' in delivery &&
          typeof delivery.then === 'function'
        ) {
          failure = 'TRACE_SINK_FAILED'
          void Promise.resolve(delivery).catch(() => {})
          return
        }
        emittedEvents++
      } catch {
        failure = 'TRACE_SINK_FAILED'
      }
    },
    receipt: () => ({
      runId,
      requestId,
      captureState: failure ? 'not_collected' : 'emitted',
      emittedEvents,
      ...(failure ? { reasonCode: failure } : {})
    })
  }
}
