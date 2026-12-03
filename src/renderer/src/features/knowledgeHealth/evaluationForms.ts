import type { Budget, JobHandle } from '@shared/knowledgeHealth'
import type { ModelTarget } from '@shared/ragCore'
import type { ModelChoice } from '../ai/ModelPicker'

export type EvaluationBudgetForm = { tokens: string; calls: string; seconds: string; cost: string }
export type EvaluationDefinitionFormDraft = {
  target: ModelChoice
  effort: ModelTarget['effort']
  generation: EvaluationBudgetForm
  judge: EvaluationBudgetForm
  retained: boolean
}
export type EvaluationRunFormDraft = {
  mode?: 'answer' | 'retrieval'
  target: ModelChoice
  effort: ModelTarget['effort']
  repetitions: string
  budget: EvaluationBudgetForm
  retained: boolean
}
export type EvaluationRunJob = { handle: JobHandle; evalPlanId: string }
export const emptyEvaluationBudget = (): EvaluationBudgetForm => ({ tokens: '', calls: '', seconds: '', cost: '' })
const numeric = (value: string) => (value.trim() ? Number(value) : NaN)
export function evaluationBudget(value: EvaluationBudgetForm): Budget {
  return {
    maxTokens: numeric(value.tokens),
    maxModelCalls: numeric(value.calls),
    maxDurationMs: numeric(value.seconds) * 1000,
    maxCost: numeric(value.cost),
    currency: 'USD'
  }
}
