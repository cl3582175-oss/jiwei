import { z } from 'zod'
import { DomainIdSchema, LegacyIdSchema, type GoldAtom, type SourceRef } from './ragCore'

const owner = { vaultId: LegacyIdSchema, messageId: LegacyIdSchema, feedbackId: DomainIdSchema }
const selection = { ...owner, evalRunId: DomainIdSchema, caseId: DomainIdSchema, verificationRunId: DomainIdSchema }
export const ReadIssueResolutionInputSchema = z.strictObject({
  ...owner,
  evalRunId: DomainIdSchema.optional(),
  caseId: DomainIdSchema.optional(),
  verificationRunId: DomainIdSchema.optional()
})
export const IssueHumanComparisonSchema = z.strictObject({
  originalsCompared: z.literal(true),
  newAnswerCompared: z.literal(true),
  note: z.string().trim().min(1).max(8000)
})
export const PreviewIssueResolutionInputSchema = z.strictObject({
  ...selection,
  expectedIssueVersion: z.number().int().nonnegative().safe(),
  humanReview: IssueHumanComparisonSchema
})
export const ConfirmIssueResolutionInputSchema = z.strictObject({
  vaultId: LegacyIdSchema,
  previewToken: DomainIdSchema,
  idempotencyKey: z.string().min(16).max(128)
})
export const IssueResolutionSelectionSchema = z.strictObject(selection)
export type IssueResolutionSelection = z.infer<typeof IssueResolutionSelectionSchema>
export type IssueHumanComparison = z.infer<typeof IssueHumanComparisonSchema>
export type IssueResolutionProof = {
  issueId: string
  originalRunId: string
  originalMessageId: string
  originalAnswerHash: string
  evalRunId: string
  evalPlanId: string
  caseId: string
  datasetVersionId: string
  resultIds: string[]
  frozenN: number
  candidateManifestId: string
  publicationId: string
  activeSequence: number
  verificationRunId: string
  verificationMessageId: string
  verificationAnswerHash: string
  originals: { root: SourceRef; originalHash: string }[]
}
export type IssueResolutionReceipt = {
  receiptId: string
  issueId: string
  issueVersion: number
  actor: string
  confirmedAt: number
  comparison: IssueHumanComparison | null
  proof: IssueResolutionProof | null
  proofAvailability: 'available' | 'unavailable'
}
export type IssueResolutionView = {
  state: 'blocked' | 'ready' | 'resolved'
  reasonCodes: string[]
  issue: { id: string; version: number; resolution: 'open' | 'candidate' | 'resolved' } | null
  original: { runId: string; messageId: string; conversationId: string; question: string; previousQuestion: string | null } | null
  evaluations: { evalRunId: string; createdAt: number; resultKind: string }[]
  cases: { caseId: string; scenario: string; format: string }[]
  verifications: { runId: string; messageId: string; conversationId: string; createdAt: number }[]
  newAnswer: { messageId: string; conversationId: string; text: string } | null
  gold: GoldAtom[]
  proof: IssueResolutionProof | null
  receipt: IssueResolutionReceipt | null
}
export type IssueResolutionPreview =
  | { state: 'blocked'; reasonCodes: string[] }
  | { state: 'ready'; previewToken: string; expiresAt: number; proof: IssueResolutionProof; comparison: IssueHumanComparison }
export type IssueResolutionResult = { state: 'blocked'; reasonCodes: string[] } | { state: 'resolved'; receipt: IssueResolutionReceipt }
