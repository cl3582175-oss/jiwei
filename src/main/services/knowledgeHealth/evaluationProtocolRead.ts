import type { EvaluationPlan } from '@shared/ragCore'
import type { SourceOriginalReadRuntime } from './evaluationReadRuntime'
import { loadEvaluationDefinitionCatalogIn } from './evaluationDefinitionRead'
import { retrievalEvaluationMetadata } from './retrievalEvaluationMetadata'
import { INDEPENDENT_JUDGE_METRIC } from './judgeInput'

export interface EvaluationReadDefinition {
  metricVersion: string
  dimension: string
  unit: string
}
/** Protocol metadata is not an evaluator registration or model-send capability. */
export function readStoredEvaluationProtocolIn(runtime: SourceOriginalReadRuntime, plan: EvaluationPlan): EvaluationReadDefinition {
  runtime.assertNamespace()
  const retrieval = retrievalEvaluationMetadata()
  if (
    plan.evaluationMode === retrieval.evaluationMode &&
    plan.resultKind === retrieval.resultKind &&
    plan.metricVersion === retrieval.metricVersion &&
    plan.judgePromptHash === retrieval.judgePromptHash &&
    plan.judgeParserHash === retrieval.judgeParserHash
  )
    return retrieval
  // Historical metadata is bound by the saved catalog's canonical identity and
  // the exact frozen plan hashes. A child bundle cannot attest Main's current
  // scorer implementation; function text hashes also differ across bundles.
  // Main's registration/execution owner still checks its current protocol.
  const record = loadEvaluationDefinitionCatalogIn(runtime).configurations.find((value) => value.metricVersion === plan.metricVersion)
  if (
    !record ||
    plan.evaluationMode !== 'answer' ||
    plan.resultKind !== record.resultKind ||
    record.metricBaseVersion !== INDEPENDENT_JUDGE_METRIC ||
    plan.judgePromptHash !== record.judgePromptHash ||
    plan.judgeParserHash !== record.judgeParserHash
  )
    throw new Error('EVALUATION_SCORER_UNCONFIGURED')
  return { metricVersion: record.metricVersion, dimension: 'answer_quality', unit: 'ratio' }
}
