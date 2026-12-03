import { z } from 'zod'
import { DomainIdSchema } from './ragCore'
import type { Measured, GovernancePreview, PageResult } from './knowledgeHealth'

const vaultId = z.string().min(1).max(128)
export const KnowledgeGapStatusSchema = z.enum(['unreviewed', 'confirmed', 'dismissed', 'resolved', 'deferred'])
export type KnowledgeGapStatus = z.infer<typeof KnowledgeGapStatusSchema>
export const CollectKnowledgeGapsInputSchema = z.strictObject({
  vaultId,
  runIds: z
    .array(DomainIdSchema)
    .min(1)
    .max(50)
    .refine((ids) => new Set(ids).size === ids.length, 'Select each actual trace once')
})
export type CollectKnowledgeGapsInput = z.infer<typeof CollectKnowledgeGapsInputSchema>
export const ReadKnowledgeGapsInputSchema = z.strictObject({
  vaultId,
  status: KnowledgeGapStatusSchema.optional(),
  pageSize: z.number().int().min(1).max(50).default(20),
  cursor: z.string().min(1).max(2048).optional()
})
export type ReadKnowledgeGapsInput = z.input<typeof ReadKnowledgeGapsInputSchema>
export const KnowledgeGapBasisSchema = z.enum(['facet_unmatched', 'facet_budget_exhausted', 'retrieval_zero'])
export type KnowledgeGapBasis = z.infer<typeof KnowledgeGapBasisSchema>
export type KnowledgeGapObservation = {
  runId: string
  queryPlanId: string
  retrievalRunId: string
  eventSequence: number
  facetId: string | null
  basis: KnowledgeGapBasis
  /** Resolved from this currently readable parent trace, never persisted here. */
  facetQuestion: string | null
  sourceQuery: 'current' | 'previous' | null
  requiredFields: string[]
  fieldCoverage: Measured<number>
  candidateCount: Measured<number>
  selectedCount: Measured<number>
  returnedCount: Measured<number>
  retrievalAvailability: 'empty_domain' | 'ready' | 'partial' | 'not_ready' | 'skipped' | null
  retrievalReasonCodes: string[]
}
export type KnowledgeGapCandidate = {
  id: string
  version: number
  createdAt: number
  status: KnowledgeGapStatus
  assertion: 'unverified_candidate'
  availability: 'available' | 'unavailable'
  /** Live projection only. Loss of any parent suppresses the whole group. */
  question: string | null
  observations: KnowledgeGapObservation[]
  observedRuns: Measured<number>
  reasonCode: string | null
}
export type KnowledgeGapsView = {
  vaultId: string
  aggregation: 'explicit_batch_exact_question_and_context'
  source: 'authorized_retained_traces_only'
  items: PageResult<KnowledgeGapCandidate>
  modelCalls: 0
  retrievalCalls: 0
}
export type CollectKnowledgeGapsResult = {
  vaultId: string
  scope: 'explicit_trace_batch'
  aggregation: 'exact_question_and_context_within_this_batch'
  createdIds: string[]
  existingIds: string[]
  traces: {
    runId: string
    state: 'collected' | 'no_candidate_observation' | 'unavailable' | 'unknown'
    signalCount: Measured<number>
    reasonCode: string | null
  }[]
  modelCalls: 0
  retrievalCalls: 0
}
/** A native question trace need not have a manifest. No synthetic index is
 * created to satisfy the generic governance preview's historical field. */
export type KnowledgeGapGovernancePreview = Omit<GovernancePreview, 'baseManifestId'> & { baseManifestId: string | null }
