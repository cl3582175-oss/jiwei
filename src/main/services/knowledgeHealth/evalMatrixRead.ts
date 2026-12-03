import { z } from 'zod'
import type Database from 'better-sqlite3'
import {
  DomainIdSchema,
  EvaluationResultSchema,
  ExpectedCaseMatrixSchema,
  ResultKindSchema,
  type ExpectedCaseMatrix,
  type EvaluationResult
} from '@shared/ragCore'
import { UnmeasuredEvaluationCellSchema, type ExpectedMetricOutcome, type UnmeasuredEvaluationCell } from '@shared/ragMetrics'
import { payloadHash } from '../../db/derivedPayloads'

const dimensions = z
  .strictObject({
    planId: DomainIdSchema,
    caseIds: z.array(DomainIdSchema).min(1),
    configurationIds: z.array(DomainIdSchema).min(1),
    repetitions: z.number().int().positive().safe()
  })
  .refine(
    (value) =>
      new Set(value.caseIds).size === value.caseIds.length && new Set(value.configurationIds).size === value.configurationIds.length,
    'Duplicate matrix dimension'
  )
const binaryOrder = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b))

/** The same property order and SQLite BINARY ordering used by the persisted
 * plan_matrix_hash guard. A retry is an attempt; it never changes this set. */
export function buildExpectedMatrix(input: z.input<typeof dimensions>): ExpectedCaseMatrix {
  const value = dimensions.parse(input),
    caseIds = [...value.caseIds].sort(binaryOrder),
    configurationIds = [...value.configurationIds].sort(binaryOrder),
    size = caseIds.length * configurationIds.length * value.repetitions
  if (!Number.isSafeInteger(size) || size > 1000000) throw new Error('EVALUATION_MATRIX_TOO_LARGE')
  const cells = caseIds.flatMap((caseId) =>
    configurationIds.flatMap((configurationId) =>
      Array.from({ length: value.repetitions }, (_, index) => ({ planId: value.planId, caseId, configurationId, repetition: index + 1 }))
    )
  )
  return ExpectedCaseMatrixSchema.parse({ ...value, caseIds, configurationIds, cells, matrixHash: payloadHash(JSON.stringify(cells)) })
}

export interface StoredEvaluationPlan {
  id: string
  dataset_version_id: string
  configurations: string
  baseline_manifest_id: string
  candidate_manifest_id: string
  model_hash: string | null
  strategy_hash: string
  control_hash: string
  repetitions: number
  budget: string
  matrix_hash: string
  result_selection_policy: string
  frozen_at: number | null
  created_at: number
  model_profile_id: string | null
  metric_version: string
  gate_policy_id: string
  judge_prompt_hash: string
  judge_parser_hash: string
  plan_hash: string
  evaluation_mode: string | null
  result_kind: string | null
  dataset_hash: string | null
  rubric_hash: string | null
  model_binding: string | null
  execution_policy: string | null
  judge_binding: string | null
  confirmation_actor: string | null
  confirmation_key: string | null
  confirmation_preview_id: string | null
  confirmation_request_hash: string | null
}
export interface StoredMatrixCell {
  id: string
  plan_id: string
  dataset_version_id: string
  case_id: string
  configuration_id: string
  repetition: number
  source_bindings: string
  created_at: number
}

/** Metadata owner only. Callers must separately obtain live dataset/source
 * authority. The persisted full Cartesian set is verified before any result or
 * view filter is consulted, including when no attempts have run. */
export function readExpectedMatrix(connection: Database.Database, planId: string) {
  DomainIdSchema.parse(planId)
  const plan = connection.prepare('SELECT * FROM eval_plans WHERE id=?').get(planId) as StoredEvaluationPlan | undefined
  if (!plan || plan.frozen_at === null) throw new Error('EVALUATION_PLAN_NOT_FROZEN')
  try {
    const version = connection.prepare('SELECT state,frozen_at FROM eval_dataset_versions WHERE id=?').get(plan.dataset_version_id) as
      { state: string; frozen_at: number | null } | undefined
    if (
      !version ||
      version.state !== 'frozen' ||
      version.frozen_at === null ||
      JSON.parse(plan.result_selection_policy).selection !== 'first_valid_completion'
    )
      throw new Error('INVALID')
    const configurations = z
        .array(z.object({ id: DomainIdSchema }))
        .min(1)
        .parse(JSON.parse(plan.configurations)),
      caseIds = (
        connection.prepare('SELECT id FROM eval_cases WHERE version_id=? ORDER BY id').all(plan.dataset_version_id) as { id: string }[]
      ).map((value) => value.id),
      matrix = buildExpectedMatrix({
        planId,
        caseIds,
        configurationIds: configurations.map((value) => value.id),
        repetitions: plan.repetitions
      }),
      cells = connection
        .prepare('SELECT * FROM eval_expected_matrix WHERE plan_id=? ORDER BY case_id,configuration_id,repetition')
        .all(planId) as StoredMatrixCell[]
    if (
      plan.matrix_hash !== matrix.matrixHash ||
      cells.length !== matrix.cells.length ||
      cells.some(
        (value, index) =>
          value.dataset_version_id !== plan.dataset_version_id ||
          JSON.stringify({
            planId: value.plan_id,
            caseId: value.case_id,
            configurationId: value.configuration_id,
            repetition: value.repetition
          }) !== JSON.stringify(matrix.cells[index])
      )
    )
      throw new Error('INVALID')
    return { plan, matrix, cells }
  } catch {
    throw new Error('EVALUATION_MATRIX_INVALID')
  }
}

export interface CurrentEvaluationCase {
  availability: 'available' | 'restricted' | 'unavailable'
  reasonCode: string | null
}
interface JoinedOutcome {
  cell_id: string
  execution_id: string | null
  execution_status: string | null
  execution_sequence: number | null
  run_id: string | null
  run_status: string | null
  run_kind: string | null
  run_control: string | null
  run_rubric: string | null
  run_metric: string | null
  scoring_id: string | null
  scoring_attempt: number | null
  scoring_status: string | null
  scoring_metric: string | null
  scoring_rubric: string | null
  scoring_expires: number | null
  result_id: string | null
  completion_sequence: number | null
  result_kind: string | null
  control_hash: string | null
  rubric_hash: string | null
  status: string | null
  raw_score: number | null
  effective_score: number | null
  case_verdict: string | null
  reason_code: string | null
  trace_refs: string | null
  judge_type: string | null
  created_at: number | null
  attribution_of: string | null
  attribution_version: number | null
}

/** Canonical read projection. currentCases must come from the live canonical
 * dataset lease, never a renderer filter or a cached allow flag. Every SQL
 * outcome is left joined from the complete matrix before authoritative
 * selection. No attempt without a stored result acquires a resultId. */
export function readExpectedOutcomesIn(
  connection: Database.Database,
  planId: string,
  input: {
    dimension: string
    currentCases: ReadonlyMap<string, CurrentEvaluationCase>
    now?: number
    /** Main may append a durable terminal attribution. A read-only owner leaves
     * the original immutable result/version intact and reports the loss only. */
    invalidate?: (resultId: string, reasonCode: string, now: number) => { id: string; attribution_version: number }
  }
) {
  z.string().min(1).max(128).parse(input.dimension)
  const now = z
      .number()
      .int()
      .nonnegative()
      .safe()
      .parse(input.now ?? Date.now()),
    frozen = readExpectedMatrix(connection, planId),
    { plan, matrix } = frozen
  if (input.currentCases.size !== matrix.caseIds.length || matrix.caseIds.some((id) => !input.currentCases.has(id)))
    throw new Error('EVALUATION_CASE_AUTHORITY_INCOMPLETE')
  const kind = ResultKindSchema.safeParse(plan.result_kind)
  if (!kind.success || !plan.dataset_hash || !plan.rubric_hash)
    return { ...frozen, resultKind: null, outcomes: null, reasonCode: 'EVALUATION_PROVENANCE_UNKNOWN' } as const
  const rows = connection
    .prepare(
      `SELECT m.id cell_id,e.id execution_id,e.status execution_status,e.rowid execution_sequence,
    r.id run_id,r.status run_status,r.result_kind run_kind,r.control_hash run_control,r.rubric_hash run_rubric,r.metric_version run_metric,
    s.id scoring_id,s.attempt scoring_attempt,s.status scoring_status,s.metric_version scoring_metric,s.rubric_hash scoring_rubric,s.expires_at scoring_expires,
    v.id result_id,v.completion_sequence,v.result_kind,v.control_hash,v.rubric_hash,v.status,v.raw_score,v.effective_score,
    v.case_verdict,v.reason_code,v.trace_refs,v.judge_type,v.created_at,v.attribution_of,v.attribution_version
    FROM eval_expected_matrix m LEFT JOIN eval_execution_attempts e ON e.matrix_cell_id=m.id
    LEFT JOIN eval_runs r ON r.id=e.run_id AND r.eval_plan_id=m.plan_id
    LEFT JOIN eval_scoring_attempts s ON s.execution_attempt_id=e.id
    LEFT JOIN eval_case_results v ON v.scoring_attempt_id=s.id AND v.execution_attempt_id=e.id
      AND v.matrix_cell_id=m.id AND v.run_id=r.id AND v.dimension=?
    WHERE m.plan_id=? ORDER BY m.case_id,m.configuration_id,m.repetition,v.completion_sequence,e.rowid,s.attempt`
    )
    .all(input.dimension, planId) as JoinedOutcome[]
  for (const row of rows) {
    if (
      (row.execution_id &&
        (row.run_kind !== kind.data ||
          row.run_control !== plan.control_hash ||
          row.run_rubric !== plan.rubric_hash ||
          row.run_metric !== plan.metric_version)) ||
      (row.scoring_id && (row.scoring_metric !== plan.metric_version || row.scoring_rubric !== plan.rubric_hash)) ||
      (row.result_id && (row.result_kind !== kind.data || row.control_hash !== plan.control_hash || row.rubric_hash !== plan.rubric_hash))
    )
      throw new Error('EVALUATION_RESULT_PROVENANCE_INVALID')
  }
  const grouped = new Map<string, JoinedOutcome[]>()
  for (const row of rows) {
    const group = grouped.get(row.cell_id) ?? []
    group.push(row)
    grouped.set(row.cell_id, group)
  }
  const outcomes: ExpectedMetricOutcome[] = frozen.cells.map((stored, index) => {
    const cell = matrix.cells[index],
      current = input.currentCases.get(cell.caseId)!,
      group = grouped.get(stored.id) ?? [],
      bases = group
        .filter((row) => row.result_id && row.attribution_of === null)
        .sort((a, b) => a.completion_sequence! - b.completion_sequence!),
      first = bases.find(
        (row) =>
          row.status === 'complete' &&
          row.execution_status === 'complete' &&
          row.scoring_status === 'complete' &&
          ['pass', 'fail'].includes(row.case_verdict ?? '') &&
          ['human', 'model', 'deterministic'].includes(row.judge_type ?? '') &&
          row.effective_score !== null &&
          Number.isFinite(row.effective_score) &&
          row.raw_score !== null &&
          Number.isFinite(row.raw_score) &&
          (row.scoring_expires === null || row.scoring_expires > row.created_at!)
      )
    const measured = (base: JoinedOutcome): EvaluationResult =>
      EvaluationResultSchema.parse({
        resultId: base.result_id,
        attributionVersion: base.attribution_version,
        cell,
        runId: base.run_id,
        executionAttemptId: base.execution_id,
        scoringAttemptId: base.scoring_id,
        resultKind: base.result_kind,
        status: base.status,
        rawScore: base.raw_score,
        effectiveScore: base.effective_score,
        caseVerdict: base.case_verdict,
        reasonCode: base.reason_code,
        traceRefs: JSON.parse(base.trace_refs ?? '[]'),
        judgeType: base.judge_type
      })
    if (first) {
      let attribution = group
        .filter((row) => row.attribution_of === first.result_id)
        .sort((a, b) => b.attribution_version! - a.attribution_version!)[0]
      const invalidation =
        current.availability !== 'available'
          ? (current.reasonCode ?? 'DATASET_CASE_UNAVAILABLE')
          : first.run_status === 'invalidated'
            ? 'RUN_INVALIDATED'
            : first.scoring_expires !== null && first.scoring_expires <= now
              ? 'SCORING_EXPIRED'
              : null
      if (!attribution && invalidation) {
        const appended = input.invalidate?.(first.result_id!, invalidation, now)
        attribution = {
          ...first,
          result_id: appended?.id ?? first.result_id,
          attribution_of: first.result_id,
          attribution_version: appended?.attribution_version ?? first.attribution_version,
          status: 'invalidated',
          raw_score: null,
          effective_score: null,
          case_verdict: 'invalidated',
          reason_code: invalidation
        }
      }
      if (attribution)
        return EvaluationResultSchema.parse({
          ...measured(first),
          attributionVersion: attribution.attribution_version,
          status: 'invalidated',
          rawScore: null,
          effectiveScore: null,
          caseVerdict: 'invalidated',
          reasonCode: attribution.reason_code
        })
      return measured(first)
    }
    const latest = [...group]
      .filter((row) => row.execution_id)
      .sort(
        (a, b) =>
          b.execution_sequence! - a.execution_sequence! ||
          (b.scoring_attempt ?? -1) - (a.scoring_attempt ?? -1) ||
          (b.completion_sequence ?? -1) - (a.completion_sequence ?? -1)
      )[0]
    const lastBase = latest?.attribution_of ? group.find((value) => value.result_id === latest.attribution_of) : latest
    if (
      lastBase?.result_id &&
      current.availability === 'available' &&
      lastBase.run_status !== 'invalidated' &&
      (lastBase.status === 'invalidated' ||
        (lastBase.status === 'unscored' && lastBase.execution_status === 'complete') ||
        (lastBase.status === 'failed' && lastBase.execution_status === 'failed') ||
        (lastBase.status === 'blocked' && lastBase.execution_status === 'blocked'))
    ) {
      const attribution = group
        .filter((value) => value.attribution_of === lastBase.result_id)
        .sort((a, b) => b.attribution_version! - a.attribution_version!)[0]
      return attribution
        ? EvaluationResultSchema.parse({
            ...measured(lastBase),
            attributionVersion: attribution.attribution_version,
            status: 'invalidated',
            rawScore: null,
            effectiveScore: null,
            caseVerdict: 'invalidated',
            reasonCode: attribution.reason_code
          })
        : measured(lastBase)
    }
    let status: UnmeasuredEvaluationCell['status'] = 'not_run',
      reasonCode = 'NOT_RUN'
    const executionState: UnmeasuredEvaluationCell['executionState'] = !latest
      ? 'not_started'
      : latest.execution_status === 'complete'
        ? 'completed'
        : ['failed', 'cancelled', 'canceled', 'interrupted'].includes(latest.execution_status ?? '')
          ? 'failed'
          : 'started'
    if (current.availability !== 'available') {
      status = latest ? 'invalidated' : 'blocked'
      reasonCode = current.reasonCode ?? 'DATASET_CASE_UNAVAILABLE'
    } else if (latest?.run_status === 'invalidated') {
      status = 'invalidated'
      reasonCode = 'RUN_INVALIDATED'
    } else if (executionState === 'failed') {
      status = 'failed'
      reasonCode =
        latest?.execution_status === 'interrupted'
          ? 'EXECUTION_INTERRUPTED'
          : latest?.execution_status === 'canceled'
            ? 'EXECUTION_CANCELED'
            : 'EXECUTION_FAILED'
    } else if (executionState === 'completed') {
      status = 'unscored'
      reasonCode =
        latest?.scoring_expires !== null && latest?.scoring_expires !== undefined && latest.scoring_expires <= now
          ? 'SCORING_EXPIRED'
          : 'SCORING_NOT_COMPLETED'
    } else if (latest) {
      status = 'blocked'
      reasonCode = latest.execution_status === 'blocked' ? 'EXECUTION_BLOCKED' : 'EXECUTION_PENDING'
    }
    return UnmeasuredEvaluationCellSchema.parse({
      resultId: null,
      cell,
      resultKind: kind.data,
      runId: latest?.run_id ?? null,
      executionAttemptId: latest?.execution_id ?? null,
      scoringAttemptId: latest?.scoring_id ?? null,
      executionState,
      status,
      reasonCode
    })
  })
  return { ...frozen, resultKind: kind.data, outcomes, reasonCode: null } as const
}
