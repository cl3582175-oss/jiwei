import { z } from 'zod'
const id = z.uuid({ version: 'v7' }),
  hash = z.string().regex(/^[a-f0-9]{64}$/),
  count = z.number().int().nonnegative().safe()
const invocationOwner = {
    id,
    vaultId: z.string().min(1),
    requestId: id,
    manifestId: id,
    scopeHash: hash,
    profileId: id,
    compatibilityEpoch: id,
    profileHash: hash
  },
  invocationInput = { inputHash: hash, purpose: z.literal('query_embedding') },
  invocationPhase = {
    status: z.enum(['prepared', 'started', 'complete', 'failed', 'canceled']),
    startedAt: count.nullable(),
    finishedAt: count.nullable()
  }
export const QueryEmbeddingInvocationSchema = z
  .discriminatedUnion('sink', [
    z.strictObject({
      ...invocationOwner,
      artifactHash: hash,
      runtimeHash: hash,
      inputHash: hash,
      inputTokens: count.positive(),
      purpose: invocationInput.purpose,
      sink: z.literal('local'),
      ...invocationPhase
    }),
    z.strictObject({
      ...invocationOwner,
      ...invocationInput,
      sink: z.literal('cloud'),
      providerId: z.string().min(1),
      endpointIdentity: hash,
      model: z.string().min(1),
      operation: z.enum(['tokenize', 'embedding']),
      reservedInputTokens: count.positive(),
      observedInputTokens: count.positive().nullable(),
      reservedCostUsd: z.number().finite().nonnegative(),
      ...invocationPhase
    })
  ])
  .superRefine((value, ctx) => {
    if (
      (value.status === 'prepared' && (value.startedAt !== null || value.finishedAt !== null)) ||
      (value.status === 'started' && (value.startedAt === null || value.finishedAt !== null)) ||
      (['complete', 'failed', 'canceled'].includes(value.status) &&
        (value.startedAt === null || value.finishedAt === null || value.finishedAt < value.startedAt))
    )
      ctx.addIssue({ code: 'custom', message: 'Query invocation phase contradicts its actual boundary' })
    if (
      value.sink === 'cloud' &&
      ((value.finishedAt === null && value.observedInputTokens !== null) ||
        (value.status === 'complete' && (value.observedInputTokens === null || value.observedInputTokens > value.reservedInputTokens)))
    )
      ctx.addIssue({ code: 'custom', message: 'Remote query usage contradicts its reservation or response' })
  })
export type QueryEmbeddingInvocationRecord = z.infer<typeof QueryEmbeddingInvocationSchema>

export function observedQueryEmbeddingTokens(invocations: readonly QueryEmbeddingInvocationRecord[]): number | null {
  let total = 0
  for (const invocation of invocations) {
    if (invocation.startedAt === null) continue
    const tokens = invocation.sink === 'local' ? invocation.inputTokens : invocation.observedInputTokens
    if (tokens === null) return null
    total += tokens
  }
  return total
}

export const QueryEmbeddingObservationSchema = z
  .strictObject({
    schemaVersion: z.literal('query-embedding-invocation-observation-v1'),
    state: z.enum(['complete', 'unknown']),
    requestId: id,
    invocations: z.array(QueryEmbeddingInvocationSchema).max(256),
    physicalInvocationCount: count.nullable(),
    inputTokens: count.nullable()
  })
  .superRefine((value, ctx) => {
    const started = value.invocations.filter((item) => item.startedAt !== null),
      inputTokens = observedQueryEmbeddingTokens(started),
      complete = value.state === 'complete'
    if (
      new Set(value.invocations.map((item) => item.id)).size !== value.invocations.length ||
      value.invocations.some((item) => item.requestId !== value.requestId)
    )
      ctx.addIssue({ code: 'custom', message: 'Query embedding invocation owner mismatch' })
    if (
      complete &&
      (started.some((item) => item.status === 'started') ||
        value.physicalInvocationCount !== started.length ||
        inputTokens === null ||
        value.inputTokens !== inputTokens)
    )
      ctx.addIssue({ code: 'custom', message: 'Complete query observation must retain every invocation' })
    if (!complete && (value.physicalInvocationCount !== null || value.inputTokens !== null))
      ctx.addIssue({ code: 'custom', message: 'Unknown query observation has no total' })
  })
export type QueryEmbeddingObservation = z.infer<typeof QueryEmbeddingObservationSchema>
/** v2 counts LLM and query-embedding attempts and retains observed input
 * tokens. Reservations travel with the individual remote requests. */
export const EvaluationAuthorizationObservationV2Schema = z
  .strictObject({
    schemaVersion: z.literal('evaluation-authorization-observation-v2'),
    state: z.enum(['complete', 'unknown']),
    planId: id,
    runId: id,
    matrixCellId: id,
    executionAttemptId: id,
    controlHash: hash,
    sourceBindingsHash: hash,
    violationCount: count.nullable(),
    physicalAttemptCount: count.nullable(),
    llmHttpAttemptCount: count.nullable(),
    queryEmbeddingInvocationCount: count.nullable(),
    queryEmbeddingInputTokens: count.nullable(),
    queryEmbeddingObservationHash: hash.nullable(),
    reasonCodes: z.array(z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/))
  })
  .superRefine((value, ctx) => {
    const complete = value.state === 'complete',
      counts = [
        value.violationCount,
        value.physicalAttemptCount,
        value.llmHttpAttemptCount,
        value.queryEmbeddingInvocationCount,
        value.queryEmbeddingInputTokens
      ]
    if (
      counts.some((item) => (item !== null) !== complete) ||
      (complete &&
        (!value.queryEmbeddingObservationHash ||
          value.reasonCodes.length ||
          value.physicalAttemptCount !== value.llmHttpAttemptCount! + value.queryEmbeddingInvocationCount!)) ||
      (!complete && !value.reasonCodes.length)
    )
      ctx.addIssue({ code: 'custom', message: 'Only complete v2 observation has reconciled model counts' })
  })
