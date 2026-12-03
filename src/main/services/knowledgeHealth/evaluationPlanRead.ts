import { EvaluationPlanSchema, type EvaluationPlan } from '@shared/ragCore'
import { payloadHash } from '../../db/derivedPayloads'
import { buildExpectedMatrix, type StoredEvaluationPlan } from './evalMatrixRead'

const encoding = 'evaluation-plan-v1',
  hash = (value: unknown) => payloadHash(JSON.stringify(value))
export function evaluationPlanHash(value: Omit<EvaluationPlan, 'planHash' | 'frozenAt'>): string {
  return hash({
    encoding,
    id: value.id,
    datasetVersionId: value.datasetVersionId,
    datasetHash: value.datasetHash,
    rubricHash: value.rubricHash,
    evaluationMode: value.evaluationMode,
    resultKind: value.resultKind,
    ...(value.executionPolicy ? { executionPolicy: value.executionPolicy } : {}),
    ...(value.judgeBinding ? { judgeBinding: value.judgeBinding } : {}),
    configurations: value.configurations,
    caseIds: value.caseIds,
    repetitions: value.repetitions,
    modelProfileId: value.modelProfileId,
    modelBinding: value.modelBinding,
    metricVersion: value.metricVersion,
    gatePolicyVersion: value.gatePolicyVersion,
    controlHash: value.controlHash,
    judgePromptHash: value.judgePromptHash,
    judgeParserHash: value.judgeParserHash,
    budget: value.budget,
    matrixHash: value.matrixHash,
    resultSelection: value.resultSelection
  })
}

export function decodePlan(row: StoredEvaluationPlan, caseIds: string[]): EvaluationPlan {
  const value = EvaluationPlanSchema.parse({
    id: row.id,
    datasetVersionId: row.dataset_version_id,
    evaluationMode: row.evaluation_mode,
    resultKind: row.result_kind,
    datasetHash: row.dataset_hash,
    rubricHash: row.rubric_hash,
    executionPolicy: row.execution_policy ? JSON.parse(row.execution_policy) : null,
    judgeBinding: row.judge_binding ? JSON.parse(row.judge_binding) : null,
    configurations: JSON.parse(row.configurations),
    caseIds,
    repetitions: row.repetitions,
    modelProfileId: row.model_profile_id,
    modelBinding: row.model_binding ? JSON.parse(row.model_binding) : null,
    metricVersion: row.metric_version,
    gatePolicyVersion: row.gate_policy_id,
    controlHash: row.control_hash,
    judgePromptHash: row.judge_prompt_hash,
    judgeParserHash: row.judge_parser_hash,
    budget: JSON.parse(row.budget),
    planHash: row.plan_hash,
    matrixHash: row.matrix_hash,
    frozenAt: row.frozen_at,
    resultSelection: JSON.parse(row.result_selection_policy).selection
  })
  if (evaluationPlanHash(value) !== value.planHash || (value.modelBinding ? hash(value.modelBinding) : null) !== row.model_hash)
    throw new Error('EVALUATION_PLAN_HASH_INVALID')
  return value
}

/** Renderer summaries never contain the Cartesian matrix, case-ID collection
 * or per-root parser binding array. Their authoritative owners remain in Main. */
export function evaluationPlanSummary(
  plan: Omit<EvaluationPlan, 'frozenAt'> & { frozenAt?: number | null }
): import('@shared/knowledgeHealth').EvaluationPlanSummary {
  const { caseIds, configurations, frozenAt, ...fields } = plan
  return {
    ...fields,
    caseCount: caseIds.length,
    frozenAt: frozenAt ?? null,
    configurations: configurations.map(({ parserBindings, ...configuration }) => ({
      ...configuration,
      parserBindingN: parserBindings.length
    }))
  }
}
export function evaluationMatrixSummary(
  matrix: ReturnType<typeof buildExpectedMatrix>
): import('@shared/knowledgeHealth').EvaluationMatrixSummary {
  return {
    planId: matrix.planId,
    matrixHash: matrix.matrixHash,
    caseCount: matrix.caseIds.length,
    configurationCount: matrix.configurationIds.length,
    repetitions: matrix.repetitions,
    frozenN: matrix.cells.length
  }
}
