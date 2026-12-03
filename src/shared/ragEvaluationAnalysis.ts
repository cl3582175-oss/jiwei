import { z } from 'zod'
import { DomainIdSchema, EpochSchema, MetricResultSchema } from './ragCore'
import type { Measured, MetricResult } from './ragCore'
import type { EvaluationMetricGroup, ExpectedMetricOutcome } from './ragMetrics'
import type { AttributionResult } from './knowledgeHealth'

/** The domain body stays independent of the active-vault IPC envelope. */
export const AttributionReviewSchema = z.strictObject({
  resultId: DomainIdSchema,
  category: z.enum(['parsing', 'scope', 'retrieval', 'ranking', 'context', 'generation', 'citation', 'gold', 'environment', 'unknown']),
  note: z.string().max(8000),
  expectedVersion: EpochSchema
})

export type EvaluationBreakdown = EvaluationMetricGroup
export type EvaluationCostSummary = {
  scope: 'all_plan_attempts'
  actualModelUsd: Measured<number>
  reservationUpperBoundUsd: Measured<number>
  reservedPhysicalCalls: Measured<number>
  reservationIsActualCost: false
}
export type EvaluationMetricComparison = {
  state: 'comparable' | 'incomparable'
  delta: number | null
  reasonCode: string | null
  left: MetricResult | null
  right: MetricResult | null
}
/** Suggestions retain the actual observation that prompted them. A stage
 * failure identifies a place to investigate, never a proven root cause. */
export type EvaluationAttributionCandidate = {
  category: AttributionResult['category']
  basis: 'observed' | 'unknown'
  reasonCode: string
  evidenceRef: { kind: 'result' | 'execution_attempt' | 'scoring_attempt' | 'trace'; id: string; stage?: string } | null
}
export type EvaluationHumanAttribution = {
  state: 'none' | 'available' | 'unavailable'
  version: number
  review: AttributionResult | null
}
export type EvaluationCellAttribution = {
  candidates: EvaluationAttributionCandidate[]
  human: EvaluationHumanAttribution
}

type StageObservation = { traceId: string; stage: string; status: string; reasonCodes: readonly string[] }
/** Pure projection of already-owned facts. A failing stage suggests an
 * investigation category; it never changes the score or claims causation. */
export function evaluationFailureCandidates(
  outcome: ExpectedMetricOutcome | null,
  observations: readonly StageObservation[]
): EvaluationAttributionCandidate[] {
  if (outcome?.status === 'complete' && outcome.resultId !== null && outcome.caseVerdict === 'pass') return []
  const categories: Record<string, EvaluationAttributionCandidate['category']> = {
      query: 'retrieval',
      scope: 'scope',
      channel: 'retrieval',
      rrf: 'ranking',
      weight: 'ranking',
      rerank: 'ranking',
      selection: 'ranking',
      dedup: 'retrieval',
      read: 'retrieval',
      supplement: 'retrieval',
      execution: 'environment',
      finish: 'environment'
    },
    found = new Map<EvaluationAttributionCandidate['category'], EvaluationAttributionCandidate>()
  for (const observation of observations) {
    const category = categories[observation.stage]
    if (!category || observation.status !== 'failed' || found.has(category)) continue
    found.set(category, {
      category,
      basis: 'observed',
      reasonCode: observation.reasonCodes[0] ?? 'OBSERVED_TRACE_STAGE_FAILURE',
      evidenceRef: { kind: 'trace', id: observation.traceId, stage: observation.stage }
    })
  }
  if (found.size) return [...found.values()]
  const reasonCode = outcome?.reasonCode ?? (outcome?.status === 'complete' ? 'QUALITY_FAILURE_CAUSE_UNDETERMINED' : 'NOT_RUN'),
    known: Record<string, EvaluationAttributionCandidate['category']> = {
      EXECUTION_INTERRUPTED: 'environment',
      SCORING_INTERRUPTED: 'environment',
      SCORING_EXPIRED: 'environment',
      EVALUATION_SCORING_DURATION_EXCEEDED: 'environment',
      EVALUATION_SCORING_RETENTION_DISABLED: 'environment',
      EVALUATION_CONTROL_CHANGED: 'environment',
      EVALUATION_SOURCE_BINDINGS_INVALID: 'gold',
      EVALUATION_DATASET_BINDING_INVALID: 'gold',
      EVALUATION_SOURCE_UNAUTHORIZED: 'scope',
      EVALUATION_CHAT_PERMISSION_CHANGED: 'scope',
      EVALUATION_CHAT_SCOPE_INVALID: 'scope'
    },
    category = known[reasonCode] ?? 'unknown',
    evidenceRef: EvaluationAttributionCandidate['evidenceRef'] = outcome?.resultId
      ? { kind: 'result', id: outcome.resultId }
      : outcome?.scoringAttemptId
        ? { kind: 'scoring_attempt', id: outcome.scoringAttemptId }
        : outcome?.executionAttemptId
          ? { kind: 'execution_attempt', id: outcome.executionAttemptId }
          : null
  return [{ category, basis: category === 'unknown' ? 'unknown' : 'observed', reasonCode, evidenceRef }]
}
/** This compares recorded metric values, never authorizes a gate/publication.
 * Missing/zero denominators and partial diagnostics have no numeric delta. */
export function compareEvaluationMetricValues(
  left: MetricResult | null,
  right: MetricResult | null,
  leftBasis: string | null,
  rightBasis: string | null
): EvaluationMetricComparison {
  const a = MetricResultSchema.safeParse(left),
    b = MetricResultSchema.safeParse(right),
    result = (reasonCode: string): EvaluationMetricComparison => ({
      state: 'incomparable',
      delta: null,
      reasonCode,
      left: a.success ? a.data : null,
      right: b.success ? b.data : null
    })
  if (!a.success || !b.success) return result('METRIC_NOT_COLLECTED')
  if (a.data.frozenN === 0 || b.data.frozenN === 0) return result('ZERO_EXPECTED_DENOMINATOR')
  if (
    !leftBasis ||
    !rightBasis ||
    leftBasis !== rightBasis ||
    a.data.definitionVersion !== b.data.definitionVersion ||
    a.data.unit !== b.data.unit ||
    a.data.frozenN !== b.data.frozenN
  )
    return result('INCOMPATIBLE_METRIC_BASIS')
  if (a.data.officialValue === null || b.data.officialValue === null) return result('INCOMPLETE_OR_DIAGNOSTIC_METRIC')
  const delta = b.data.officialValue - a.data.officialValue
  if (!Number.isFinite(delta)) return result('METRIC_DELTA_OUT_OF_RANGE')
  return { state: 'comparable', delta, reasonCode: null, left: a.data, right: b.data }
}
