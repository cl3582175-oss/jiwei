import { z } from 'zod'
import { SourceRefSchema } from './ragCore'

const status = z.enum(['started', 'completed', 'partial', 'not_executed', 'unavailable', 'failed', 'unknown'])
const count = z.number().int().nonnegative().safe()
const score = z.number().finite()
const hash = z.string().regex(/^[a-f0-9]{64}$/)
const reasons = z.array(z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/)).default([])
const keyedScore = z.strictObject({ key: z.string(), score })
const channel = z.enum(['keyword', 'short', 'exact', 'title', 'vector'])
const stages = [
  'query',
  'scope',
  'channel',
  'rrf',
  'weight',
  'rerank',
  'selection',
  'selection_summary',
  'dedup',
  'read',
  'supplement',
  'execution',
  'finish'
] as const
const selectionFacts = z.strictObject({
  strategyVersion: z.string(),
  budget: count,
  facets: z.array(
    z.strictObject({
      id: z.string(),
      candidateCount: count,
      selectedCount: count,
      state: z.enum(['covered', 'unmatched', 'budget_exhausted'])
    })
  )
})
export const retrievalSummaryStages: ReadonlySet<(typeof stages)[number]> = new Set([
  'query',
  'scope',
  'selection_summary',
  'supplement',
  'execution',
  'finish'
])

// Only diagnostic facts cross this boundary. No SearchHit, document body,
// system prompt, provider exception, header or arbitrary metadata is accepted.
export const retrievalTracePayloads = {
  query: z.strictObject({
    originalQuery: z.string(),
    issuedQuery: z.string(),
    normalizedQuery: z.string(),
    scopeHash: hash,
    planId: z.string()
  }),
  scope: z.strictObject({
    scopeHash: hash,
    candidateScopeHash: hash.nullable(),
    scopeKind: z.enum(['all', 'none', 'items']),
    selectedRoots: count.nullable(),
    selectedMembers: count.nullable(),
    unavailableRoots: count.nullable(),
    roots: z.array(z.strictObject({ rootRef: SourceRefSchema, versionId: z.string(), manifestId: z.string().nullable() })).nullable(),
    manifestIds: z.array(z.string()),
    reasonCodes: reasons
  }),
  channel: z.strictObject({
    channel,
    operation: z.enum(['lexical', 'knn', 'merge']),
    partition: z.enum(['selected', 'priority', 'merged']),
    queryHash: hash.nullable(),
    queryText: z.string().nullable().default(null),
    queryIndex: count.optional(),
    expression: z.string().nullable().default(null),
    terms: z.array(z.string()).default([]),
    timingBasis: z.enum(['shared_lexical_batch', 'knn_query', 'channel_merge']).optional(),
    aggregation: z.enum(['round_robin_facets', 'priority_before_selected']).optional(),
    candidateScopeHash: hash.nullable(),
    facetIds: z.array(z.string()).default([]),
    facet: z.string().optional(),
    budget: count.nullable(),
    candidateTotal: count.nullable(),
    candidates: z.array(z.strictObject({ key: z.string(), rank: z.number().int().positive(), score: score.nullable() })).nullable(),
    omitted: z.array(z.strictObject({ key: z.string(), reason: z.enum(['channel_budget', 'exact_facet_budget', 'duplicate_in_channel']) })),
    physicalIndexId: z.string().optional(),
    selectedRows: count.optional(),
    vectorMetric: z.string().optional(),
    physicalCandidates: z
      .array(z.strictObject({ rowId: z.string(), key: z.string(), rank: z.number().int().positive(), score }))
      .optional(),
    truncated: z.boolean().nullable(),
    reasonCodes: reasons
  }),
  rrf: z.strictObject({
    constant: count,
    aggregation: z.enum(['best_rank_per_channel', 'best_rank_by_signal']),
    votes: z.array(
      z.strictObject({
        key: z.string(),
        channel,
        queryIndex: count,
        rank: z.number().int().positive(),
        index: count,
        weight: score,
        contribution: score
      })
    ),
    scores: z.array(keyedScore)
  }),
  weight: z.strictObject({
    candidates: z.array(
      z.strictObject({
        key: z.string(),
        baseScore: score,
        factor: score,
        weightedScore: score,
        factors: z.strictObject({ metadata: score, project: score, preferred: score, title: score })
      })
    )
  }),
  rerank: z.strictObject({
    state: z.enum(['available', 'reranker_unavailable']),
    profileHash: hash.nullable(),
    calibrationHash: hash.nullable(),
    candidates: z.array(keyedScore).nullable(),
    reasonCodes: reasons
  }),
  selection: selectionFacts.extend({
    selected: z.array(z.strictObject({ key: z.string(), rank: z.number().int().positive() })),
    omitted: z.array(z.strictObject({ key: z.string(), reason: z.enum(['result_budget', 'invalid_score']) }))
  }),
  selection_summary: selectionFacts.extend({ selectedCount: count }),
  dedup: z.strictObject({
    state: z.enum(['complete', 'partial']),
    groups: z.array(
      z.strictObject({
        id: z.string(),
        kind: z.enum(['single', 'exact', 'near']),
        method: z.enum(['exact-bytes-v1', 'character-trigrams-v1']),
        members: z.array(z.strictObject({ key: z.string(), selected: z.boolean() }))
      })
    ),
    eliminatedKeys: z.array(z.string()),
    reasonCodes: reasons
  }),
  read: z.strictObject({
    operation: z.enum(['hydrate', 'source_view']),
    candidateScopeHash: hash,
    rootRef: SourceRefSchema.optional(),
    versionId: z.string().optional(),
    returnedUnitCount: count.optional(),
    unavailableUnitCount: count.optional(),
    requestedKeys: z.array(z.string()).nullable(),
    returnedKeys: z.array(z.string()).nullable(),
    unavailableKeys: z.array(z.string()).nullable(),
    reasonCodes: reasons
  }),
  supplement: z.strictObject({
    phase: z.enum(['started', 'finished']),
    facetIds: z.array(z.string()),
    budget: count,
    returnedCount: count.nullable(),
    reasonCodes: reasons
  }),
  execution: z.strictObject({
    stages: z.array(z.enum(stages)),
    channel: channel.optional(),
    scope: z.enum(['stage', 'queries']).default('stage'),
    queryIndices: z.array(count).default([]),
    facetIds: z.array(z.string()).default([]),
    reasonCodes: reasons
  }),
  finish: z.strictObject({
    availability: z.enum(['empty_domain', 'ready', 'partial', 'not_ready', 'skipped']).nullable(),
    method: z.enum(['none', 'lexical', 'hybrid']).nullable(),
    returnedCount: count.nullable(),
    reasonCodes: reasons
  })
}

export type RetrievalTraceStage = keyof typeof retrievalTracePayloads
export type RetrievalTraceInput = {
  [S in RetrievalTraceStage]: { stage: S; status: z.infer<typeof status>; data: z.input<(typeof retrievalTracePayloads)[S]> }
}[RetrievalTraceStage]
export type RetrievalTraceEvent = {
  [S in RetrievalTraceStage]: Readonly<{
    schemaVersion: 'retrieval-trace-v1'
    runId: string
    requestId: string
    sequence: number
    durationMs: number | null
    detail?: 'summary'
    stage: S
    status: z.infer<typeof status>
    data: z.output<(typeof retrievalTracePayloads)[S]>
  }>
}[RetrievalTraceStage]
export const retrievalTraceEnvelope = z.strictObject({ stage: z.enum(stages), status, data: z.unknown() })
const storedEnvelope = retrievalTraceEnvelope.extend({
  schemaVersion: z.literal('retrieval-trace-v1'),
  runId: z.string().min(1).max(128),
  requestId: z.string().min(1).max(128),
  sequence: count,
  durationMs: z.number().finite().nonnegative().nullable(),
  detail: z.literal('summary').optional()
})
/** Revalidate the same white list when an immutable trace is retained/read. */
export function parseRetrievalTraceEvent(value: unknown): RetrievalTraceEvent {
  const parsed = storedEnvelope.parse(value)
  if (parsed.detail === 'summary' && !retrievalSummaryStages.has(parsed.stage)) throw new Error('INVALID_RETRIEVAL_SUMMARY_STAGE')
  const event = { ...parsed, data: retrievalTracePayloads[parsed.stage].parse(parsed.data) } as RetrievalTraceEvent
  freeze(event)
  return event
}
function freeze(value: unknown): void {
  if (!value || typeof value !== 'object') return
  for (const child of Object.values(value)) freeze(child)
  Object.freeze(value)
}
