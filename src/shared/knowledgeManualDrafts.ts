import { z } from 'zod'
import { DomainIdSchema, LegacyIdSchema, Sha256Schema } from './ragCore'
import { ClaimReviewDraftSchema } from './knowledgeClaimDraft'
import { DuplicateDraftSnapshotSchema } from './knowledgeDuplicateDraft'
import { ClaimSubjectSchema, ClaimTextRangeSchema } from './knowledgeClaims'
import { DuplicateUnitRefSchema } from './knowledgeDuplicates'
import { ManualFormSnapshotSchema, ManualFormSelectorSchema, manualFormStorageKey } from './knowledgeManualForms'

export const MANUAL_DRAFT_LIMITS = Object.freeze({ entries: 32, entryBytes: 1024 * 1024, batchBytes: 8 * 1024 * 1024 })
export const ManualDraftEntrySchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('claim'), value: ClaimReviewDraftSchema }),
  z.strictObject({ kind: z.literal('duplicate'), value: DuplicateDraftSnapshotSchema }),
  z.strictObject({ kind: z.literal('form'), value: ManualFormSnapshotSchema })
])
export type ManualDraftEntry = z.infer<typeof ManualDraftEntrySchema>
export const ManualDraftSelectorSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('claim'),
    messageId: DomainIdSchema,
    answerHash: Sha256Schema,
    selection: ClaimTextRangeSchema.nullable(),
    evidence: z.array(z.strictObject({ citationNo: z.number().int().positive(), quoteRange: ClaimTextRangeSchema })).max(32),
    compare: z.array(DomainIdSchema).max(2),
    subjects: z.array(ClaimSubjectSchema).max(200)
  }),
  z.strictObject({
    kind: z.literal('duplicate'),
    selections: z.array(DuplicateUnitRefSchema).max(100),
    groupIds: z.array(DomainIdSchema).max(32)
  }),
  z.strictObject({ kind: z.literal('form'), selector: ManualFormSelectorSchema })
])
export type ManualDraftSelector = z.infer<typeof ManualDraftSelectorSchema>
export function manualDraftSelector(entry: ManualDraftEntry): ManualDraftSelector {
  if (entry.kind === 'form') return { kind: 'form', selector: entry.value.selector }
  return entry.kind === 'claim'
    ? {
        kind: 'claim',
        messageId: entry.value.messageId,
        answerHash: entry.value.answerHash,
        selection: entry.value.selection?.range ?? null,
        evidence: entry.value.evidence.map(({ citationNo, quoteRange }) => ({ citationNo, quoteRange })),
        compare: entry.value.compare.map((item) => item.id),
        subjects: Object.values(entry.value.human).map((item) => item.subject)
      }
    : { kind: 'duplicate', selections: entry.value.selections, groupIds: entry.value.reviews.map((item) => item.groupId) }
}
/** UI identity is not authority and never participates in the stable target. */
export const manualDraftKey = (entry: ManualDraftEntry): string =>
  entry.kind === 'claim'
    ? JSON.stringify(['claim', entry.value.messageId, entry.value.answerHash])
    : entry.kind === 'form'
      ? manualFormStorageKey(entry.value)
      : 'duplicate'
export const manualDraftBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength
export const ManualDraftEntriesSchema = z
  .array(ManualDraftEntrySchema)
  .max(MANUAL_DRAFT_LIMITS.entries)
  .superRefine((entries, ctx) => {
    if (new Set(entries.map(manualDraftKey)).size !== entries.length) ctx.addIssue({ code: 'custom', message: 'DUPLICATE_MANUAL_DRAFT' })
    if (
      entries.some((entry) => manualDraftBytes(entry) > MANUAL_DRAFT_LIMITS.entryBytes) ||
      manualDraftBytes(entries) > MANUAL_DRAFT_LIMITS.batchBytes
    )
      ctx.addIssue({ code: 'custom', message: 'MANUAL_DRAFT_LIMIT' })
  })
export const ReadManualDraftsInputSchema = z.strictObject({ vaultId: LegacyIdSchema })
export const SaveManualDraftsInputSchema = z.strictObject({ vaultId: LegacyIdSchema, entries: ManualDraftEntriesSchema })
export const ManualDraftReceiptSchema = z.strictObject({
  vaultId: LegacyIdSchema,
  snapshotHash: Sha256Schema,
  saved: z
    .array(z.strictObject({ id: DomainIdSchema, key: z.string().min(1).max(512), contentHash: Sha256Schema }))
    .max(MANUAL_DRAFT_LIMITS.entries)
})
export const ManualDraftsViewSchema = z.strictObject({
  vaultId: LegacyIdSchema,
  entries: ManualDraftEntriesSchema,
  unavailableCount: z.number().int().nonnegative().safe()
})
export type ManualDraftReceipt = z.infer<typeof ManualDraftReceiptSchema>
export type ManualDraftsView = z.infer<typeof ManualDraftsViewSchema>
