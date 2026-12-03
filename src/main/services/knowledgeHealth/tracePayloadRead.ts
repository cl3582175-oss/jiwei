import { z } from 'zod'
import { QueryEmbeddingObservationSchema } from '@shared/evaluationRetrievalObservation'
import {
  FrozenLexicalBindingSchema,
  FrozenVectorBindingSchema,
  VectorUnavailableSchema,
  QueryPlanSchema,
  SourceRefSchema
} from '@shared/ragCore'
import { ContextObservationSchema as contextObservation, ModelEvidenceAttemptSchema as modelAttempt } from '@shared/modelDiagnostics'
import { RequestedRetrievalScopeSchema } from '@shared/knowledgeHealthSchemas'
import { QueryInputSchema } from '../ai/queryPlan'
import { parseRetrievalTraceEvent, type RetrievalTraceEvent } from '@shared/retrievalDiagnostics'
import { TraceRetentionSchema } from './traceRetentionRead'

const id = z.string().min(1).max(256),
  hash = z.string().regex(/^[a-f0-9]{64}$/)
const reason = z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/)
const payloadSchema = z.strictObject({
  schemaVersion: z.enum(['knowledge-chat-trace-v1', 'knowledge-work-trace-v1', 'knowledge-evaluation-trace-v1']),
  runId: id,
  requestId: id,
  scopeHash: hash,
  configHash: hash,
  queryHash: hash,
  retention: z.lazy(() => TraceRetentionSchema),
  queryPlan: QueryPlanSchema.nullable(),
  queryInput: QueryInputSchema.optional(),
  requestedScope: RequestedRetrievalScopeSchema.optional(),
  scopeContextHash: hash.optional(),
  answer: z.string().optional(),
  lexicalBinding: FrozenLexicalBindingSchema.nullable().optional(),
  vectorBinding: z.union([FrozenVectorBindingSchema, VectorUnavailableSchema]).optional(),
  bindings: z.array(
    z.strictObject({
      rootRef: SourceRefSchema,
      kind: z.enum(['durable_manifest', 'transient_snapshot']),
      revisionId: id.nullable(),
      manifestId: id.nullable(),
      textSnapshotHash: hash.nullable()
    })
  ),
  retrieval: z.array(z.unknown()).max(4000),
  contexts: z.array(contextObservation).max(256),
  attempts: z.array(modelAttempt).max(256),
  queryEmbeddingObservation: QueryEmbeddingObservationSchema.optional(),
  captureState: z.enum(['partial', 'not_collected']),
  reasonCodes: z.array(reason)
})
export type TracePayload = Omit<z.infer<typeof payloadSchema>, 'retrieval'> & { retrieval: RetrievalTraceEvent[] }
export function parseTracePayload(value: unknown): TracePayload {
  const parsed = payloadSchema.parse(value)
  return { ...parsed, retrieval: parsed.retrieval.map(parseRetrievalTraceEvent) }
}
export { hash as TracePayloadHashSchema }
export const MAX_TRACE_RUN_BYTES = 8 * 1024 * 1024
