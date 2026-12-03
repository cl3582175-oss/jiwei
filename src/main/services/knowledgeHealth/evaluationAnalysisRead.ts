import { z } from 'zod'
import type { PageResult } from '@shared/knowledgeHealth'
import { DomainIdSchema, EvaluationAuthorizationObservationSchema, type EvaluationPlan, type MetricResult } from '@shared/ragCore'
import type { EvaluationBreakdown, EvaluationCostSummary } from '@shared/ragEvaluationAnalysis'
import { payloadHash } from '../../db/derivedPayloads'
import { freeze } from '../ai/representationEncoding'
import { assertEvaluationJobOwnerIn } from './evaluationJobRead'
import { readEvaluationIn, type EvaluationDetailReadRuntime } from './evaluationRead'
import { readEvaluationBudgetObservation } from './evaluationBudgetRead'

const hash = (value: unknown) => payloadHash(JSON.stringify(value)),
  breakdownInput = z.strictObject({
    vaultId: z.string().min(1),
    evalRunId: DomainIdSchema,
    groupBy: z.enum(['scenario', 'format', 'scenario_format']).default('scenario'),
    pageSize: z.number().int().min(1).max(100).default(50),
    cursor: z.string().min(1).max(4000).optional()
  }),
  costInput = z.strictObject({ vaultId: z.string().min(1), evalRunId: DomainIdSchema })

function owner(opened: EvaluationDetailReadRuntime, actor: string, runId: string) {
  opened.assertNamespace()
  const row = opened.connection
    .prepare('SELECT r.eval_plan_id,r.job_id,p.confirmation_actor FROM eval_runs r JOIN eval_plans p ON p.id=r.eval_plan_id WHERE r.id=?')
    .get(runId) as { eval_plan_id: string; job_id: string | null; confirmation_actor: string | null } | undefined
  if (!row) throw new Error('NOT_FOUND')
  if (row.confirmation_actor !== null && row.confirmation_actor !== actor) throw new Error('RESTRICTED')
  if (!row.job_id || row.confirmation_actor === null) return null
  const actual = assertEvaluationJobOwnerIn(opened, row.job_id)
  if (actual.actor !== actor || actual.evalRunId !== runId || actual.evalPlanId !== row.eval_plan_id) throw new Error('RESTRICTED')
  return row
}
/** Full canonical aggregation precedes this display page. No page or filter
 * creates a smaller experiment or removes a failed/unscored sample. */
export async function readEvaluationBreakdownIn(
  opened: EvaluationDetailReadRuntime,
  raw: unknown
): Promise<PageResult<EvaluationBreakdown>> {
  const input = breakdownInput.parse(raw)
  if (input.vaultId !== opened.vaultId) throw new Error('WRONG_VAULT')
  const actual = owner(opened, opened.actor, input.evalRunId)
  if (!actual) return { items: [], nextCursor: null, total: { state: 'unknown', value: null, reasonCode: 'EVALUATION_PROVENANCE_UNKNOWN' } }
  const snapshot = opened.readSnapshot
      ? await opened.readSnapshot(actual.eval_plan_id)
      : await readEvaluationIn(opened, { planId: actual.eval_plan_id }),
    groups = snapshot.metrics?.groups,
    rows = groups
      ? input.groupBy === 'scenario'
        ? groups.byScenario
        : input.groupBy === 'format'
          ? groups.byFormat
          : groups.byScenarioFormat
      : null
  if (!rows || !snapshot.plan)
    return {
      items: [],
      nextCursor: null,
      total: { state: 'unknown', value: null, reasonCode: snapshot.reasonCode ?? 'EVALUATION_METRICS_UNAVAILABLE' }
    }
  const identity = {
    vaultId: opened.vaultId,
    planId: snapshot.plan.id,
    planHash: snapshot.plan.planHash,
    matrixHash: snapshot.matrix.matrixHash,
    groupBy: input.groupBy,
    pageSize: input.pageSize,
    viewHash: hash(rows)
  }
  let offset = 0
  const pageIdentity = hash(identity)
  if (opened.pagination) offset = opened.pagination.pageStart('evaluation_breakdown', pageIdentity, input.cursor)
  else if (input.cursor) {
    try {
      const cursor = z
        .strictObject({ identity: z.unknown(), offset: z.number().int().positive().max(rows.length) })
        .parse(JSON.parse(Buffer.from(input.cursor, 'base64url').toString()))
      if (
        JSON.stringify(cursor.identity) !== JSON.stringify(identity) ||
        Buffer.from(JSON.stringify(cursor)).toString('base64url') !== input.cursor
      )
        throw new Error('INVALID_INPUT')
      offset = cursor.offset
    } catch {
      throw new Error('INVALID_INPUT')
    }
  }
  return freeze({
    items: rows.slice(offset, offset + input.pageSize),
    nextCursor: opened.pagination
      ? opened.pagination.nextPage('evaluation_breakdown', pageIdentity, { offset, pageSize: input.pageSize, total: rows.length })
      : offset + input.pageSize < rows.length
        ? Buffer.from(JSON.stringify({ identity, offset: offset + input.pageSize })).toString('base64url')
        : null,
    total: { state: 'known', value: rows.length, unit: 'groups' }
  })
}
export function evaluationComparisonBasis(plan: EvaluationPlan, metric: Pick<MetricResult, 'definitionVersion' | 'unit'>): string {
  return hash({
    schemaVersion: 'evaluation-metric-comparison-v1',
    datasetHash: plan.datasetHash,
    rubricHash: plan.rubricHash,
    metricVersion: metric.definitionVersion,
    unit: metric.unit,
    resultKind: plan.resultKind,
    mode: plan.evaluationMode,
    controlHash: plan.controlHash,
    judgePromptHash: plan.judgePromptHash,
    judgeParserHash: plan.judgeParserHash,
    generation: plan.modelBinding?.configurationHash ?? null,
    judge: plan.judgeBinding?.modelBinding.configurationHash ?? null,
    repetitions: plan.repetitions
  })
}
/** Reservations are conservative upper bounds over all plan attempts.
 * Measured cost requires usage from the actual attempt owners. */
export async function readEvaluationCostIn(opened: EvaluationDetailReadRuntime, raw: unknown): Promise<EvaluationCostSummary> {
  const input = costInput.parse(raw),
    unknown = (reasonCode: string) => ({ state: 'unknown' as const, value: null, reasonCode }),
    unavailable = (reasonCode: string): EvaluationCostSummary => ({
      scope: 'all_plan_attempts',
      actualModelUsd: unknown(reasonCode),
      reservationUpperBoundUsd: unknown(reasonCode),
      reservedPhysicalCalls: unknown(reasonCode),
      reservationIsActualCost: false
    })
  if (input.vaultId !== opened.vaultId) throw new Error('WRONG_VAULT')
  const actual = owner(opened, opened.actor, input.evalRunId)
  if (!actual) return unavailable('EVALUATION_PROVENANCE_UNKNOWN')
  const snapshot = opened.readSnapshot
    ? await opened.readSnapshot(actual.eval_plan_id)
    : await readEvaluationIn(opened, { planId: actual.eval_plan_id })
  if (!snapshot.plan) return unavailable('EVALUATION_PROVENANCE_UNKNOWN')
  const observed =
    snapshot.plan.resultKind === 'normal_chain_answer' || snapshot.plan.resultKind === 'retrieval_only'
      ? readEvaluationBudgetObservation(opened, snapshot.plan)
      : null
  const runs = opened.connection
    .prepare('SELECT * FROM eval_runs WHERE eval_plan_id=? ORDER BY created_at,id')
    .all(actual.eval_plan_id) as {
    job_id: string | null
    generation_reserved_calls: number | null
    judge_reserved_calls: number | null
    generation_reserved_usd: number | null
    judge_reserved_usd: number | null
    active_execution_id: string | null
    active_scoring_id: string | null
  }[]
  let reserved = 0,
    calls = 0
  for (const run of runs) {
    if (
      !run.job_id ||
      [run.generation_reserved_calls, run.judge_reserved_calls, run.generation_reserved_usd, run.judge_reserved_usd].some(
        (value) => value === null || !Number.isFinite(value) || value < 0
      )
    )
      return unavailable('RESERVATION_OBSERVATION_UNKNOWN')
    assertEvaluationJobOwnerIn(opened, run.job_id)
    reserved += run.generation_reserved_usd! + run.judge_reserved_usd!
    calls += run.generation_reserved_calls! + run.judge_reserved_calls!
  }
  if (!runs.length || !Number.isFinite(reserved) || !Number.isSafeInteger(calls)) return unavailable('RESERVATION_OBSERVATION_UNKNOWN')
  const attempts = opened.connection
      .prepare(
        `SELECT e.id,e.run_id,e.matrix_cell_id,e.status,e.authorization_observation,m.source_bindings FROM eval_execution_attempts e
    JOIN eval_runs r ON r.id=e.run_id JOIN eval_expected_matrix m ON m.id=e.matrix_cell_id WHERE r.eval_plan_id=?`
      )
      .all(actual.eval_plan_id) as {
      id: string
      run_id: string
      matrix_cell_id: string
      status: string
      authorization_observation: string | null
      source_bindings: string
    }[],
    zero =
      snapshot.reasonCode === null &&
      snapshot.plan.evaluationMode === 'retrieval' &&
      !snapshot.plan.judgeBinding &&
      calls === 0 &&
      attempts.length > 0 &&
      runs.every((row) => row.active_execution_id === null && row.active_scoring_id === null) &&
      snapshot.outcomes?.every((outcome) => outcome.status === 'complete') &&
      attempts.every((attempt) => {
        const parsed = EvaluationAuthorizationObservationSchema.safeParse(
          (() => {
            try {
              return JSON.parse(attempt.authorization_observation ?? 'null')
            } catch {
              return null
            }
          })()
        )
        return (
          attempt.status === 'complete' &&
          parsed.success &&
          parsed.data.state === 'complete' &&
          parsed.data.physicalAttemptCount === 0 &&
          parsed.data.executionAttemptId === attempt.id &&
          parsed.data.runId === attempt.run_id &&
          parsed.data.matrixCellId === attempt.matrix_cell_id &&
          parsed.data.planId === snapshot.plan!.id &&
          parsed.data.controlHash === snapshot.plan!.controlHash &&
          parsed.data.sourceBindingsHash === payloadHash(attempt.source_bindings)
        )
      })
  return {
    scope: 'all_plan_attempts',
    actualModelUsd:
      observed || zero
        ? { state: 'known', value: observed?.actualUsd ?? 0, unit: 'USD' }
        : unknown(calls ? 'ACTUAL_MODEL_COST_NOT_BOUND' : 'EXECUTION_NOT_FULLY_OBSERVED'),
    reservationUpperBoundUsd: { state: 'known', value: reserved, unit: 'USD' },
    reservedPhysicalCalls: { state: 'known', value: calls, unit: 'requests' },
    reservationIsActualCost: false
  }
}

// Preserve the Main API while sharing only the actual pure metric rules.
export { compareEvaluationMetricValues, evaluationFailureCandidates } from '@shared/ragEvaluationAnalysis'
