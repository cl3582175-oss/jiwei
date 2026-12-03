import { z } from 'zod'
import { DomainIdSchema, Sha256Schema } from '@shared/ragCore'
import {
  ClaimEvidenceViewSchema,
  ClaimSubjectSchema,
  ClaimTextRangeSchema,
  ClaimVerdictSchema,
  type ClaimReviewView
} from '@shared/knowledgeClaims'

const text = z.string().max(8000)
export const ClaimHumanDraftSchema = z.strictObject({
  subject: ClaimSubjectSchema,
  expectedVersion: z.number().int().nonnegative().safe(),
  verdict: ClaimVerdictSchema,
  note: text
})
export const ClaimReviewDraftSchema = z.strictObject({
  ownerKey: z.string().min(1).max(2048),
  messageId: DomainIdSchema,
  answerHash: Sha256Schema,
  fields: z.strictObject({
    entity: text,
    field: text,
    value: text,
    condition: text,
    version: text,
    from: z.string().max(10),
    to: z.string().max(10),
    allTime: z.boolean()
  }),
  selection: z.strictObject({ range: ClaimTextRangeSchema, text: z.string().min(1).max(8000) }).nullable(),
  evidence: z.array(ClaimEvidenceViewSchema).max(32),
  compare: z.array(z.strictObject({ id: DomainIdSchema, label: z.string().max(8000) })).max(2),
  human: z.record(z.string().min(1).max(200), ClaimHumanDraftSchema),
  dirty: z.boolean()
})
export type ClaimReviewDraft = z.infer<typeof ClaimReviewDraftSchema>
export type ClaimHumanDraft = z.infer<typeof ClaimHumanDraftSchema>
export const claimHumanDraftKey = (subject: ClaimHumanDraft['subject']) => JSON.stringify([subject.kind, subject.id])
export const claimEvidenceDraftKey = (value: ClaimReviewDraft['evidence'][number]) =>
  JSON.stringify([value.citationNo, value.quoteRange.start, value.quoteRange.end])
/** The parent keeps this serializable snapshot in its current health-session
 * draft owner. A retained marker alone cannot recover text after unmount. */
export const CLAIM_DRAFT_BYTE_LIMIT = 1024 * 1024
export const claimDraftWithinBudget = (value: ClaimReviewDraft) =>
  new TextEncoder().encode(JSON.stringify(value)).byteLength <= CLAIM_DRAFT_BYTE_LIMIT
export function initialClaimReviewDraft(view: ClaimReviewView, raw: unknown, ownerKey?: string): ClaimReviewDraft {
  const parsed = ClaimReviewDraftSchema.safeParse(raw)
  if (
    ownerKey &&
    parsed.success &&
    parsed.data.ownerKey === ownerKey &&
    parsed.data.messageId === view.messageId &&
    parsed.data.answerHash === view.answerHash &&
    claimDraftWithinBudget(parsed.data)
  )
    return structuredClone(parsed.data)
  return {
    ownerKey: ownerKey ?? 'unbound',
    messageId: view.messageId,
    answerHash: view.answerHash!,
    fields: { entity: '', field: '', value: '', condition: '', version: '', from: '', to: '', allTime: false },
    selection: null,
    evidence: [],
    compare: [],
    human: {},
    dirty: false
  }
}
