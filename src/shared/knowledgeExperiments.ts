import { z } from 'zod'
import { BudgetSchema, DomainIdSchema, ModelTargetSchema, ReasonSchema } from './ragCore'
import type { EvaluationMetricComparison } from './ragEvaluationAnalysis'
import type { PageResult } from './knowledgeHealth'

const vaultId = z.string().min(1).max(128)
export const CloneExperimentInputSchema = z.strictObject({
  vaultId,
  sourceRunId: DomainIdSchema,
  change: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('none') }),
    z.strictObject({ type: z.literal('manifest'), configurationId: DomainIdSchema, manifestId: DomainIdSchema }),
    z.strictObject({ type: z.literal('generation'), modelTarget: ModelTargetSchema })
  ])
})
export type CloneExperimentInput = z.infer<typeof CloneExperimentInputSchema>
export const ExperimentSelectionSchema = z.strictObject({ evalRunId: DomainIdSchema, configurationId: DomainIdSchema })
export const ReadExperimentComparisonInputSchema = z.strictObject({
  vaultId,
  left: ExperimentSelectionSchema,
  right: ExperimentSelectionSchema,
  pageSize: z.number().int().min(1).max(100).default(20),
  cursor: z.string().min(1).max(2048).optional()
})
export type ReadExperimentComparisonInput = z.input<typeof ReadExperimentComparisonInputSchema>
export const ExperimentVariableSchema = z.enum(['generation', 'strategy', 'revision', 'parser', 'recipe', 'embedding'])
export type ExperimentVariable = z.infer<typeof ExperimentVariableSchema>
export const ExperimentControlSchema = z.enum([
  'dataset',
  'source_originals',
  'case_matrix',
  'mode',
  'scorer',
  'execution',
  'judge',
  'budget',
  'selection',
  ...ExperimentVariableSchema.options
])
export type ExperimentControls = {
  state: 'single_variable' | 'incomparable'
  variable: ExperimentVariable | null
  changedVariables: ExperimentVariable[]
  checks: { control: z.infer<typeof ExperimentControlSchema>; state: 'same' | 'changed' | 'unknown' }[]
  basisHash: string | null
  reasonCodes: z.infer<typeof ReasonSchema>[]
}
export type CloneExperimentPreview = {
  state: 'ready' | 'incomparable'
  vaultId: string
  previewToken: string | null
  expiresAt: number | null
  source: { evalRunId: string; planId: string; planHash: string; matrixHash: string }
  proposed: {
    planId: string
    planHash: string
    matrixHash: string
    datasetVersionId: string
    configurationCount: number
    caseCount: number
    repetitions: number
    frozenN: number
    budget: z.infer<typeof BudgetSchema>
  } | null
  controls: ExperimentControls
  execution: 'not_started'
  actualCost: { state: 'unknown'; value: null; reasonCode: 'EVALUATION_NOT_EXECUTED' }
}
export type ExperimentOutcome = {
  status: 'not_run' | 'blocked' | 'failed' | 'unscored' | 'invalidated' | 'complete'
  resultId: string | null
  runId: string | null
  executionAttemptId: string | null
  scoringAttemptId: string | null
  effectiveScore: number | null
  caseVerdict: 'pass' | 'fail' | 'unscored' | 'invalidated' | null
  reasonCode: string | null
}
export type ExperimentCaseComparison = {
  caseId: string
  caseOrdinal: number | null
  repetition: number
  left: ExperimentOutcome | null
  right: ExperimentOutcome | null
  state: 'regressed' | 'improved' | 'unchanged' | 'unmeasured' | 'incomparable'
  delta: number | null
  reasonCode: string | null
}
export type ExperimentComparison = {
  vaultId: string
  left: { evalRunId: string; planId: string; configurationId: string }
  right: { evalRunId: string; planId: string; configurationId: string }
  controls: ExperimentControls
  overall: EvaluationMetricComparison
  denominatorScope: 'both_complete_frozen_matrices'
  counts: {
    leftFrozenN: number
    rightFrozenN: number
    pairSlots: number
    comparableN: number
    regressedN: number
    improvedN: number
    unchangedN: number
    unmeasuredN: number
    incomparableN: number
  }
  rows: PageResult<ExperimentCaseComparison>
}
