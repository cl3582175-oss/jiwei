import { z } from 'zod'
import { BudgetSchema, DomainIdSchema, SourceRefSchema, type Measured, type SourceSpanRef } from './ragCore'
import type { PageResult, WorkRequest } from './knowledgeHealth'
import type { AuxiliaryField } from './auxiliaryFields'
export { AuxiliaryFieldSchema } from './auxiliaryFields'

const page = { pageSize: z.number().int().min(1).max(50).default(20), cursor: z.string().min(1).max(4000).optional() }
export const StrategyVersionRefSchema = z.strictObject({ revisionId: DomainIdSchema, manifestId: DomainIdSchema.nullable() })
export const ListStrategiesInputSchema = z.strictObject({ ref: SourceRefSchema, ...page })
export const StrategyQueryBudgetSchema = BudgetSchema.refine(
  (value) =>
    value.currency === 'USD' &&
    value.maxCost === 0 &&
    value.maxModelCalls <= 64 &&
    value.maxTokens <= 524288 &&
    value.maxDurationMs >= 1 &&
    value.maxDurationMs <= 120000,
  'Local bounded comparison budget'
)
export const StrategyComparisonInputSchema = z
  .strictObject({
    ref: SourceRefSchema,
    left: StrategyVersionRefSchema,
    right: StrategyVersionRefSchema,
    pageSize: page.pageSize,
    leftCursor: page.cursor,
    rightCursor: page.cursor,
    query: z.string().trim().min(1).max(8000).optional(),
    budget: StrategyQueryBudgetSchema.optional()
  })
  .refine((value) => !!value.query === !!value.budget, 'An explicit local query budget accompanies the query')
export const AuxiliaryMetadataInputSchema = z.strictObject({ ref: SourceRefSchema, revisionId: DomainIdSchema, unitId: DomainIdSchema })
export const StrategyBuildContextInputSchema = z.strictObject({ ref: SourceRefSchema })
export type StrategyBuildContext = {
  ref: z.infer<typeof SourceRefSchema>
  state: 'ready' | 'blocked'
  sourceFamily: string | null
  sourceEpoch: Measured<number>
  reasonCodes: string[]
  options: {
    id: string
    kind: 'registered' | 'structural_from_registered'
    recipe: Extract<StrategyVersion['recipe'], { state: 'available' }>
    request: Extract<WorkRequest, { type: 'reprocess' }>
  }[]
}
export type StrategyVersionRef = z.infer<typeof StrategyVersionRefSchema>
export type StrategyVersion = {
  ref: StrategyVersionRef
  role: 'active' | 'candidate' | 'history' | 'legacy'
  origin: string
  createdAt: number
  sourceEpoch: number
  current: boolean
  manifestState: string | null
  recipe:
    | {
        state: 'available'
        id: string
        hash: string
        algorithm: string
        version: number
        parserProfileId: string | null
        embeddingProfileId: string | null
        semanticSourceFamilies: string[]
      }
    | { state: 'unavailable'; reasonCode: string }
  activation: 'separate_gate_required' | 'legacy_diagnostic_only'
}
export type StrategyUnit = {
  unitId: string
  kind: string
  basis: 'format' | 'structure' | 'semantic' | 'human'
  semanticBoundary: {
    state: 'unrecorded' | 'unavailable' | 'not_applicable' | 'suggested' | 'partial'
    reasonCode: string | null
    decisionN: number | null
  }
  enabled: boolean
  parentId: string | null
  childN: number
  contextRelations: { type: string; targetUnitId: string; validationState: string }[]
  contextRelationN: number
  spans: SourceSpanRef[]
  spanN: number
  textPreview: string | null
  textCharacterN: Measured<number>
  previewComplete: boolean
  projectionN: number
  projectionContextN: number
}
export type StrategySide = {
  version: StrategyVersion
  originalHash: string | null
  formatFamily: string | null
  units: PageResult<StrategyUnit>
  projectionN: Measured<number>
}
export type StrategyQueryResult = {
  state: 'complete' | 'partial' | 'blocked'
  availability: string | null
  method: string | null
  reasonCodes: string[]
  hits: { rank: number; unitId: string | null; textPreview: string; previewComplete: boolean; spans: SourceSpanRef[]; spanN: number }[]
  hitN: Measured<number>
  queryModelCalls: Measured<number>
  queryInputTokens: Measured<number>
}
export type StrategyComparison = {
  left: StrategySide
  right: StrategySide
  comparability: { state: 'same_original' | 'incomparable'; reasonCode: string | null }
  query: {
    kind: 'local_retrieval_diagnostic'
    left: StrategyQueryResult
    right: StrategyQueryResult
    actualModelUsd: Measured<number>
  } | null
  publication: 'separate_gate_required'
}
export type AuxiliaryMetadataView = {
  revisionId: string
  unitId: string
  revisionCreatedAt: number
  fields: {
    semanticUnitId: string
    field: AuxiliaryField
    value: string
    origin: 'human' | 'model'
    authorRef: string
    revisionId: string
    constraintRef: string | null
    recordedAt: Measured<number>
    draftEditSequence: Measured<number>
  }[]
}
