import type { AttributionResult } from '@shared/knowledgeHealth'

export type EvaluationAttributionFormDraft = {
  evalRunId: string
  resultId: string
  category: AttributionResult['category'] | ''
  note: string
  expectedVersion: number
  retained: boolean
}
export const evaluationAttributionFormKey = (vaultId: string, evalRunId: string, resultId: string) =>
  JSON.stringify([vaultId, evalRunId, resultId])
