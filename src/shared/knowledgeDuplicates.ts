import { z } from 'zod'
import { DomainIdSchema, LegacyIdSchema, ReasonSchema, SourceRefSchema, SourceSpanRefSchema } from './ragCore'
import { ClaimEffectiveTimeSchema } from './knowledgeClaims'

const count = z.number().int().nonnegative().safe(),
  pageSize = z.number().int().min(1).max(100).default(50),
  cursor = z.string().min(1).max(2048)
export const DUPLICATE_LIMITS = Object.freeze({
  responseBytes: 1024 * 1024,
  definitionBytes: 512 * 1024,
  reviewBytes: 256 * 1024,
  pageBytes: 256 * 1024,
  readBytes: 128 * 1024 * 1024,
  sourceIrBytes: 64 * 1024 * 1024,
  unitTextUnits: 64000,
  comparisonTextUnits: 1000000
})
export const DuplicatePageSchema = z.strictObject({
  cursor: cursor.nullable(),
  nextCursor: cursor.nullable(),
  pageSize: z.number().int().min(1).max(100),
  returned: count,
  byteLimited: z.boolean()
})
export const DuplicateUnitRefSchema = z.strictObject({ ref: SourceRefSchema, revisionId: DomainIdSchema, chunkId: DomainIdSchema })
export const DuplicateAnnotationSchema = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('known'), text: z.string().trim().min(1).max(8000), origin: z.literal('human') }),
  z.strictObject({ state: z.literal('unknown'), reasonCode: ReasonSchema })
])
export const DuplicateMemberLabelSchema = z.strictObject({
  memberId: DomainIdSchema,
  role: z.enum(['unassigned', 'template', 'copy', 'variant']),
  version: DuplicateAnnotationSchema,
  condition: DuplicateAnnotationSchema,
  effectiveTime: ClaimEffectiveTimeSchema.refine((v) => v.state === 'unknown' || v.origin === 'human')
})
export const DuplicateReviewStateSchema = z.strictObject({
  decision: z.enum(['unreviewed', 'duplicate', 'similar', 'distinct']),
  labels: z.array(DuplicateMemberLabelSchema).max(100),
  preferredMemberId: DomainIdSchema.nullable(),
  note: z.string().max(8000),
  keepAllReferences: z.literal(true)
})
export const DuplicateUnitsInputSchema = z.strictObject({
  ref: SourceRefSchema,
  revisionId: DomainIdSchema,
  pageSize,
  cursor: cursor.optional()
})
export const DuplicateUnitTextInputSchema = z.strictObject({ selection: DuplicateUnitRefSchema, cursor: cursor.optional() })
export const DuplicateGroupsInputSchema = z.strictObject({
  refs: z.array(SourceRefSchema).min(1).max(200).optional(),
  pageSize,
  cursor: cursor.optional()
})
export const DuplicateGroupInputSchema = z.strictObject({ groupId: DomainIdSchema, pageSize, cursor: cursor.optional() })
export const DuplicateActionSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('create_groups'), members: z.array(DuplicateUnitRefSchema).min(2).max(100) }),
  z.strictObject({
    action: z.literal('review_group'),
    groupId: DomainIdSchema,
    expectedVersion: count,
    review: DuplicateReviewStateSchema.refine((v) => !!v.note.trim() && (v.decision !== 'unreviewed' || v.preferredMemberId !== null))
  }),
  z.strictObject({ action: z.literal('undo_review'), groupId: DomainIdSchema, expectedVersion: count, eventId: DomainIdSchema })
])
export const DuplicateConfirmInputSchema = z.strictObject({ previewToken: DomainIdSchema, idempotencyKey: z.string().min(16).max(128) })
export const DuplicateUnitSummarySchema = z.strictObject({
  selection: DuplicateUnitRefSchema,
  unitId: DomainIdSchema,
  ordinal: count,
  sourceTitle: z.string().max(8000),
  kind: z.string().min(1).max(64),
  origin: z.enum(['machine', 'human']),
  textLength: count,
  preview: z.string().max(2000),
  previewComplete: z.boolean(),
  comparisonExtent: z.literal('selected_unit_text_only')
})
const DuplicateUnitLocationSchema = DuplicateUnitSummarySchema.pick({ sourceTitle: true, ordinal: true })
export const DuplicateAlgorithmSchema = z.strictObject({
  method: z.enum(['exact-bytes-v1', 'character-trigrams-v1']),
  threshold: z.number().min(0).max(1).nullable(),
  grouping: z.enum(['identical_unit_bytes', 'connected_text_resemblance']),
  semanticSupport: z.literal('unverified'),
  pairwiseScore: z.null()
})
export const DuplicateGroupCardSchema = z.strictObject({
  groupId: DomainIdSchema,
  state: z.enum(['available', 'unavailable']),
  version: count,
  kind: z.enum(['exact', 'near']).nullable(),
  algorithm: DuplicateAlgorithmSchema.nullable(),
  memberCount: count.nullable(),
  decision: z.enum(['unreviewed', 'duplicate', 'similar', 'distinct']).nullable(),
  preferredMemberId: DomainIdSchema.nullable(),
  latestEventId: DomainIdSchema.nullable(),
  reasonCodes: z.array(ReasonSchema)
})
export const DuplicateGroupMemberSchema = z.strictObject({
  memberId: DomainIdSchema,
  unit: DuplicateUnitSummarySchema,
  label: DuplicateMemberLabelSchema,
  preferred: z.boolean(),
  nativeRefCount: count,
  primaryNativeRef: SourceSpanRefSchema.nullable(),
  contextRelationCount: count
})
export const DuplicateUnitsPageSchema = z.strictObject({
  vaultId: LegacyIdSchema,
  ref: SourceRefSchema,
  revisionId: DomainIdSchema,
  items: z.array(DuplicateUnitSummarySchema).max(100),
  page: DuplicatePageSchema,
  reasonCodes: z.array(ReasonSchema)
})
export const DuplicateUnitTextSchema = z.strictObject({
  selection: DuplicateUnitRefSchema,
  text: z.string().max(16384),
  range: z.strictObject({ start: count, end: count, total: count }),
  nextCursor: cursor.nullable(),
  reasonCodes: z.array(ReasonSchema)
})
export const DuplicateGroupsPageSchema = z.strictObject({
  vaultId: LegacyIdSchema,
  items: z.array(DuplicateGroupCardSchema).max(100),
  page: DuplicatePageSchema,
  reasonCodes: z.array(ReasonSchema)
})
export const DuplicateMembersPageSchema = z.strictObject({
  groupId: DomainIdSchema,
  state: z.enum(['available', 'unavailable']),
  version: count,
  members: z.array(DuplicateGroupMemberSchema).max(100),
  page: DuplicatePageSchema,
  reasonCodes: z.array(ReasonSchema)
})
export const DuplicateHistoryEventSchema = z.strictObject({
  id: DomainIdSchema,
  version: count,
  actor: z.string().min(1).max(128),
  kind: z.enum(['review', 'undo']),
  createdAt: count,
  undoOf: DomainIdSchema.nullable(),
  state: z.enum(['available', 'unavailable']),
  review: DuplicateReviewStateSchema.nullable(),
  preferredUnit: DuplicateUnitLocationSchema.nullable().optional(),
  reasonCodes: z.array(ReasonSchema)
})
export const DuplicateHistoryPageSchema = z.strictObject({
  groupId: DomainIdSchema,
  state: z.enum(['available', 'unavailable']),
  version: count,
  events: z.array(DuplicateHistoryEventSchema).max(100),
  page: DuplicatePageSchema,
  reasonCodes: z.array(ReasonSchema)
})
const candidateGroup = z.strictObject({
  groupId: DomainIdSchema,
  kind: z.enum(['exact', 'near']),
  algorithm: DuplicateAlgorithmSchema,
  members: z
    .array(z.strictObject({ memberId: DomainIdSchema, unit: DuplicateUnitSummarySchema }))
    .min(2)
    .max(100)
})
export const DuplicatePreviewSchema = z.discriminatedUnion('state', [
  z.strictObject({
    state: z.literal('ready'),
    previewToken: DomainIdSchema,
    expiresAt: count,
    action: z.enum(['create_groups', 'review_group', 'undo_review']),
    groups: z.array(candidateGroup).max(100),
    groupId: DomainIdSchema.nullable(),
    expectedVersion: count,
    before: DuplicateReviewStateSchema.nullable(),
    after: DuplicateReviewStateSchema.nullable(),
    reviewMembers: z
      .array(DuplicateUnitLocationSchema.extend({ memberId: DomainIdSchema }))
      .max(100)
      .optional(),
    requiresConfirmation: z.literal(true),
    reasonCodes: z.array(ReasonSchema)
  }),
  z.strictObject({
    state: z.enum(['no_matches', 'blocked']),
    previewToken: z.null(),
    requiresConfirmation: z.literal(false),
    reasonCodes: z.array(ReasonSchema)
  })
])
export const DuplicateReceiptSchema = z.strictObject({
  auditId: DomainIdSchema,
  changes: z.array(z.strictObject({ groupId: DomainIdSchema, version: count, eventId: DomainIdSchema.nullable() })).max(100),
  createdAt: count
})
export type DuplicateUnitRef = z.infer<typeof DuplicateUnitRefSchema>
export type DuplicateUnitSummary = z.infer<typeof DuplicateUnitSummarySchema>
export type DuplicateUnitLocation = z.infer<typeof DuplicateUnitLocationSchema>
export type DuplicateReviewState = z.infer<typeof DuplicateReviewStateSchema>
export type DuplicateAction = z.infer<typeof DuplicateActionSchema>
export type DuplicatePreview = z.infer<typeof DuplicatePreviewSchema>
export type DuplicateReceipt = z.infer<typeof DuplicateReceiptSchema>
export type DuplicateGroupsPage = z.infer<typeof DuplicateGroupsPageSchema>
export type DuplicateMembersPage = z.infer<typeof DuplicateMembersPageSchema>
export type DuplicateHistoryPage = z.infer<typeof DuplicateHistoryPageSchema>
export type DuplicateUnitsPage = z.infer<typeof DuplicateUnitsPageSchema>
export type DuplicateUnitText = z.infer<typeof DuplicateUnitTextSchema>
