import { z } from 'zod'
import { DomainIdSchema, ReasonSchema, Sha256Schema, SourceRefSchema } from './ragCore'
import type { ReexecutionRequest } from './knowledgeHealth'

/** Known describes a recorded annotation, not factual verification. */
export const ClaimFieldSchema = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('known'), text: z.string().trim().min(1).max(8000), origin: z.enum(['human', 'model']) }),
  z.strictObject({ state: z.literal('unknown'), reasonCode: ReasonSchema })
])
export const ClaimEffectiveTimeSchema = z
  .discriminatedUnion('state', [
    z.strictObject({ state: z.literal('unknown'), reasonCode: ReasonSchema }),
    z.strictObject({ state: z.literal('all_time'), origin: z.enum(['human', 'model']) }),
    z.strictObject({
      state: z.literal('range'),
      from: z.iso.date().nullable(),
      to: z.iso.date().nullable(),
      origin: z.enum(['human', 'model'])
    })
  ])
  .refine(
    (value) =>
      value.state !== 'range' || ((value.from !== null || value.to !== null) && (!value.from || !value.to || value.from <= value.to)),
    'Recorded inclusive dates must be valid, bounded and ordered'
  )
export const ClaimContextSchema = z.strictObject({
  entity: ClaimFieldSchema,
  field: ClaimFieldSchema,
  value: ClaimFieldSchema,
  condition: ClaimFieldSchema,
  version: ClaimFieldSchema,
  effectiveTime: ClaimEffectiveTimeSchema
})
export type ClaimContext = z.infer<typeof ClaimContextSchema>
export const ClaimConditionComparisonSchema = z.strictObject({
  state: z.enum([
    'potential_conflict',
    'different_subjects',
    'conditions_differ',
    'versions_differ',
    'times_disjoint',
    'same_recorded_value',
    'pending'
  ]),
  axes: z
    .array(
      z.strictObject({
        axis: z.enum(['entity', 'field', 'value', 'condition', 'version', 'effective_time']),
        relation: z.enum(['same', 'different', 'overlap', 'disjoint', 'unknown'])
      })
    )
    .length(6),
  basis: z.literal('recorded_annotations'),
  semanticSupport: z.literal('unverified'),
  requiresHumanReview: z.literal(true),
  automaticResolution: z.null(),
  reasonCodes: z.array(ReasonSchema).min(1).max(16)
})
export type ClaimConditionComparison = z.infer<typeof ClaimConditionComparisonSchema>

/** Half-open UTF-16 offsets, matching a renderer text selection. These are
 * message/snapshot-local offsets, never SourceIR canonical coordinates. */
export const ClaimTextRangeSchema = z
  .strictObject({ start: z.number().int().nonnegative().max(1000000), end: z.number().int().positive().max(1000000) })
  .refine((v) => v.start < v.end)
export const ClaimVerdictSchema = z.enum(['supported', 'contradicted', 'not_found', 'pending'])
export const ClaimSubjectSchema = z.strictObject({ kind: z.enum(['claim', 'conflict']), id: DomainIdSchema })
const version = z.number().int().nonnegative().safe()
export const ClaimEvidenceSelectionSchema = z.strictObject({
  citationNo: z.number().int().min(1).max(10000),
  quoteRange: ClaimTextRangeSchema
})
export const CLAIM_REVIEW_LIMITS = Object.freeze({
  responseBytes: 1024 * 1024,
  claimPageBytes: 448 * 1024,
  conflictPageBytes: 128 * 1024,
  evidencePageBytes: 128 * 1024,
  historyPageBytes: 256 * 1024,
  contentBytes: 128 * 1024,
  bindingBytes: 256 * 1024,
  requestReadBytes: 16 * 1024 * 1024,
  snapshotBytes: 8 * 1024 * 1024,
  snapshotRanges: 64,
  answerWindowUnits: 16384,
  answerWindowOverlap: 8000,
  evidenceWindowUnits: 2048,
  evidenceTextUnits: 1000000
})
const pageSize = z.number().int().min(1).max(100).default(50)
const cursor = z.string().min(1).max(2048)
export const ClaimReviewReadInputSchema = z.strictObject({
  messageId: DomainIdSchema,
  pageSize,
  claimsCursor: cursor.optional(),
  conflictsCursor: cursor.optional(),
  evidenceCursor: cursor.optional(),
  answerCursor: cursor.optional()
})
export const ClaimReviewHistoryInputSchema = z.strictObject({
  messageId: DomainIdSchema,
  subject: ClaimSubjectSchema,
  pageSize,
  cursor: cursor.optional()
})
export const ClaimReviewPageSchema = z.strictObject({
  cursor: cursor.nullable(),
  nextCursor: cursor.nullable(),
  returned: z.number().int().nonnegative().safe(),
  pageSize: z.number().int().min(1).max(100),
  byteLimited: z.boolean()
})
export const ClaimModelWorkInputSchema = z.strictObject({ claimId: DomainIdSchema })
export const ClaimReviewActionSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('create_claim'),
    messageId: DomainIdSchema,
    answerHash: Sha256Schema,
    range: ClaimTextRangeSchema,
    context: ClaimContextSchema,
    evidence: z.array(ClaimEvidenceSelectionSchema).max(32)
  }),
  z.strictObject({
    action: z.literal('compare_claims'),
    claimIds: z.tuple([DomainIdSchema, DomainIdSchema]).refine(([a, b]) => a !== b)
  }),
  z.strictObject({
    action: z.literal('human_conclusion'),
    subject: ClaimSubjectSchema,
    expectedVersion: version,
    verdict: ClaimVerdictSchema,
    note: z.string().trim().min(1).max(8000)
  }),
  z.strictObject({
    action: z.literal('model_suggestion'),
    claimId: DomainIdSchema,
    expectedVersion: version,
    jobId: DomainIdSchema
  })
])
export const ClaimReviewConfirmInputSchema = z.strictObject({
  previewToken: DomainIdSchema,
  idempotencyKey: z.string().min(16).max(128)
})
export const ClaimEvidenceViewSchema = z.strictObject({
  citationNo: z.number().int().positive(),
  rootRef: SourceRefSchema,
  evidenceId: DomainIdSchema,
  quote: z.string().min(1).max(64000),
  quoteRange: ClaimTextRangeSchema,
  basis: z.literal('retained_accepted_range'),
  semanticSupport: z.literal('unverified')
})
export const ClaimReviewEventViewSchema = z.strictObject({
  id: DomainIdSchema,
  version,
  actor: z.string().min(1).max(128),
  kind: z.enum(['human_conclusion', 'model_suggestion']),
  verdict: ClaimVerdictSchema,
  note: z.string().max(64000),
  jobId: DomainIdSchema.nullable(),
  runId: DomainIdSchema.nullable(),
  createdAt: z.number().int().nonnegative().safe(),
  semanticSupport: z.literal('unverified')
})
const claimContent = z.strictObject({
  text: z.string().min(1).max(8000),
  context: ClaimContextSchema,
  range: ClaimTextRangeSchema,
  evidence: z.array(ClaimEvidenceViewSchema).max(32)
})
export const ClaimReviewItemSchema = z.strictObject({
  id: DomainIdSchema,
  state: z.enum(['available', 'unavailable']),
  version,
  content: claimContent.nullable(),
  humanConclusions: z.array(ClaimReviewEventViewSchema).max(1),
  modelSuggestions: z.array(ClaimReviewEventViewSchema).max(1),
  conclusion: ClaimVerdictSchema,
  reasonCodes: z.array(ReasonSchema)
})
export const ClaimConflictItemSchema = z.strictObject({
  id: DomainIdSchema,
  claimIds: z.array(DomainIdSchema).max(2),
  state: z.enum(['available', 'unavailable']),
  version,
  comparison: ClaimConditionComparisonSchema.nullable(),
  humanConclusions: z.array(ClaimReviewEventViewSchema).max(1),
  reasonCodes: z.array(ReasonSchema)
})
export const ClaimReviewViewSchema = z.strictObject({
  messageId: DomainIdSchema,
  state: z.enum(['available', 'unavailable']),
  answer: z.string().max(1000000).nullable(),
  answerHash: Sha256Schema.nullable(),
  answerRange: z
    .strictObject({ start: z.number().int().nonnegative(), end: z.number().int().nonnegative(), total: z.number().int().nonnegative() })
    .nullable(),
  evidenceOptions: z.array(ClaimEvidenceViewSchema).max(100),
  claims: z.array(ClaimReviewItemSchema).max(100),
  conflicts: z.array(ClaimConflictItemSchema).max(100),
  partial: z.boolean(),
  pages: z.strictObject({
    claims: ClaimReviewPageSchema,
    conflicts: ClaimReviewPageSchema,
    evidence: ClaimReviewPageSchema,
    answer: ClaimReviewPageSchema
  }),
  reasonCodes: z.array(ReasonSchema)
})
export const ClaimReviewHistoryEventSchema = z.strictObject({
  id: DomainIdSchema,
  version,
  kind: z.enum(['human_conclusion', 'model_suggestion']),
  actor: z.string().min(1).max(128),
  createdAt: z.number().int().nonnegative().safe(),
  state: z.enum(['available', 'unavailable']),
  event: ClaimReviewEventViewSchema.nullable(),
  reasonCodes: z.array(ReasonSchema)
})
export const ClaimReviewHistoryPageSchema = z.strictObject({
  messageId: DomainIdSchema,
  subject: ClaimSubjectSchema,
  state: z.enum(['available', 'unavailable']),
  currentVersion: version,
  events: z.array(ClaimReviewHistoryEventSchema).max(100),
  page: ClaimReviewPageSchema,
  reasonCodes: z.array(ReasonSchema)
})
export const ClaimModelJobsReadInputSchema = z.strictObject({
  messageId: DomainIdSchema,
  claimId: DomainIdSchema,
  pageSize,
  cursor: cursor.optional()
})
const claimModelJobsPage = {
  messageId: DomainIdSchema,
  claimId: DomainIdSchema,
  currentVersion: version,
  page: ClaimReviewPageSchema,
  reasonCodes: z.array(ReasonSchema)
}
export const ClaimModelJobsPageSchema = z.discriminatedUnion('state', [
  z.strictObject({
    ...claimModelJobsPage,
    state: z.literal('available'),
    jobs: z
      .array(
        z.strictObject({
          claimId: DomainIdSchema,
          jobId: DomainIdSchema,
          status: z.enum(['queued', 'running', 'paused', 'complete', 'partial', 'failed', 'canceled']),
          runId: DomainIdSchema.nullable(),
          parentRunId: DomainIdSchema.nullable(),
          reasonCodes: z.array(ReasonSchema),
          imported: z.boolean()
        })
      )
      .max(100)
  }),
  z.strictObject({
    ...claimModelJobsPage,
    state: z.literal('unavailable'),
    jobs: z.array(z.never()).max(0),
    reasonCode: ReasonSchema,
    total: z.strictObject({ state: z.literal('unknown'), value: z.null(), reasonCode: ReasonSchema })
  })
])
export const ClaimReviewPreviewSchema = z.strictObject({
  previewToken: DomainIdSchema,
  messageIds: z.array(DomainIdSchema).min(1).max(2),
  expiresAt: z.number().int().nonnegative().safe(),
  action: z.enum(['create_claim', 'compare_claims', 'human_conclusion', 'model_suggestion']),
  subject: ClaimSubjectSchema,
  expectedVersion: version,
  content: claimContent.nullable(),
  comparison: ClaimConditionComparisonSchema.nullable(),
  conclusion: ClaimReviewEventViewSchema.nullable(),
  requiresConfirmation: z.literal(true),
  automaticResolution: z.null(),
  reasonCodes: z.array(ReasonSchema)
})
export const ClaimReviewReceiptSchema = z.strictObject({
  subject: ClaimSubjectSchema,
  version,
  auditId: DomainIdSchema,
  createdAt: z.number().int().nonnegative().safe()
})
export type ClaimReviewAction = z.infer<typeof ClaimReviewActionSchema>
export type ClaimReviewView = z.infer<typeof ClaimReviewViewSchema>
export type ClaimReviewItem = z.infer<typeof ClaimReviewItemSchema>
export type ClaimConflictItem = z.infer<typeof ClaimConflictItemSchema>
export type ClaimReviewPreview = z.infer<typeof ClaimReviewPreviewSchema>
export type ClaimReviewReceipt = z.infer<typeof ClaimReviewReceiptSchema>
export type ClaimEvidenceView = z.infer<typeof ClaimEvidenceViewSchema>
export type ClaimReviewEventView = z.infer<typeof ClaimReviewEventViewSchema>
export type ClaimSubject = z.infer<typeof ClaimSubjectSchema>
export type ClaimReviewPage = z.infer<typeof ClaimReviewPageSchema>
export type ClaimPageKind = keyof ClaimReviewView['pages']
export type ClaimReviewHistoryPage = z.infer<typeof ClaimReviewHistoryPageSchema>
export type ClaimReviewHistoryEvent = z.infer<typeof ClaimReviewHistoryEventSchema>
export type ClaimModelJobsPage = z.infer<typeof ClaimModelJobsPageSchema>
export type ClaimModelWork =
  { state: 'ready'; request: ReexecutionRequest; reasonCodes: string[] } | { state: 'blocked'; request: null; reasonCodes: string[] }
