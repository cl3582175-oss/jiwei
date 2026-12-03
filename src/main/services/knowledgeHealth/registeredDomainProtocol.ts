import type { HealthInput } from '@shared/knowledgeHealthSchemas'
import type { HealthOutputs } from '@shared/knowledgeHealth'
import type { ClaimReadChannel } from './claimReadEngine'

export const registeredDomainOperations = [
  'readDuplicateUnits',
  'readDuplicateUnitText',
  'readDuplicateGroups',
  'readDuplicateGroupMembers',
  'readDuplicateReviewHistory',
  'readKnowledgeGaps',
  'readClaimReview',
  'readClaimReviewHistory',
  'readClaimModelJobs',
  'evaluationDetail',
  'readEvaluationBreakdown',
  'readEvaluationCost',
  'listEvaluationDefinitions',
  'answerEvidence'
] as const
export type RegisteredDomainOperation = (typeof registeredDomainOperations)[number]
export const isRegisteredDomainOperation = (value: string): value is RegisteredDomainOperation =>
  registeredDomainOperations.some((operation) => operation === value)
export type RegisteredDomainSelection = {
  [K in RegisteredDomainOperation]: { operation: K; input: HealthInput<K> }
}[RegisteredDomainOperation]
export type RegisteredDomainRequest = RegisteredDomainSelection & {
  actor: string
  offset: number
  offsets?: Partial<Record<ClaimReadChannel, number>>
  expectedSnapshot?: string
}
export type RegisteredDomainResult = {
  operation: RegisteredDomainOperation
  value: HealthOutputs[RegisteredDomainOperation]
  snapshot: string
  nextOffset: number | null
  nextOffsets?: Partial<Record<ClaimReadChannel, number | null>>
}
