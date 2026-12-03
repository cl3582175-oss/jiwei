import { z } from 'zod'
import { DomainIdSchema, LegacyIdSchema } from '@shared/ragCore'
import {
  DuplicateReviewStateSchema,
  DuplicateUnitRefSchema,
  type DuplicateReviewState,
  type DuplicateMembersPage
} from '@shared/knowledgeDuplicates'
export const DuplicateDraftSnapshotSchema = z
  .strictObject({
    schemaVersion: z.literal('duplicate-draft-v1'),
    vaultId: LegacyIdSchema,
    ownerKey: z.string().min(1).max(2048),
    selections: z.array(DuplicateUnitRefSchema).max(100),
    reviews: z
      .array(
        z.strictObject({
          groupId: DomainIdSchema,
          expectedVersion: z.number().int().nonnegative().safe(),
          review: DuplicateReviewStateSchema
        })
      )
      .max(32),
    dirty: z.boolean()
  })
  .refine(
    (value) =>
      value.selections.every((s) => s.ref.vaultId === value.vaultId) &&
      new Set(value.selections.map(duplicateSelectionKey)).size === value.selections.length &&
      new Set(value.reviews.map((r) => r.groupId)).size === value.reviews.length &&
      value.reviews.every(
        (r) =>
          new Set(r.review.labels.map((l) => l.memberId)).size === r.review.labels.length &&
          (r.review.preferredMemberId === null || r.review.labels.some((l) => l.memberId === r.review.preferredMemberId))
      )
  )
export type DuplicateDraftSnapshot = z.infer<typeof DuplicateDraftSnapshotSchema>
export const DUPLICATE_DRAFT_BYTE_LIMIT = 1024 * 1024
export const duplicateDraftWithinBudget = (value: DuplicateDraftSnapshot) =>
  new TextEncoder().encode(JSON.stringify(value)).byteLength <= DUPLICATE_DRAFT_BYTE_LIMIT
export const duplicateSelectionKey = (value: z.infer<typeof DuplicateUnitRefSchema>) =>
  JSON.stringify([value.ref.vaultId, value.ref.entityType, value.ref.entityId, value.revisionId, value.chunkId])
export function initialDuplicateDraft(vaultId: string, ownerKey: string, raw?: unknown): DuplicateDraftSnapshot {
  const parsed = DuplicateDraftSnapshotSchema.safeParse(raw)
  return parsed.success && parsed.data.vaultId === vaultId && parsed.data.ownerKey === ownerKey && duplicateDraftWithinBudget(parsed.data)
    ? structuredClone(parsed.data)
    : { schemaVersion: 'duplicate-draft-v1', vaultId, ownerKey, selections: [], reviews: [], dirty: false }
}
/** The full latest annotation is the base. Visiting another member page adds
 * unknown labels only; it cannot overwrite an already edited off-page member. */
export function mergeDuplicateMemberLabels(
  current: DuplicateReviewState | undefined,
  page: DuplicateMembersPage,
  base?: DuplicateReviewState
): DuplicateReviewState {
  const value = structuredClone(
    current ??
      base ??
      ({ decision: 'unreviewed', labels: [], preferredMemberId: null, note: '', keepAllReferences: true } satisfies DuplicateReviewState)
  )
  for (const member of page.members)
    if (!value.labels.some((label) => label.memberId === member.memberId)) value.labels.push(structuredClone(member.label))
  return value
}

/** Bounded read cache. Edited/restored human snapshots are protected; visiting
 * more groups may evict only a form that this session has never edited. */
export function cacheDuplicateMemberPage(
  snapshot: DuplicateDraftSnapshot,
  page: DuplicateMembersPage,
  base: DuplicateReviewState | undefined,
  protectedGroupIds: ReadonlySet<string>
): { snapshot: DuplicateDraftSnapshot; capacityBlocked: boolean } {
  const existing = snapshot.reviews.find((r) => r.groupId === page.groupId)
  if (existing && existing.expectedVersion !== page.version) return { snapshot, capacityBlocked: false }
  const review = mergeDuplicateMemberLabels(existing?.review, page, base)
  if (existing && JSON.stringify(existing.review) === JSON.stringify(review)) return { snapshot, capacityBlocked: false }
  const next = {
    ...snapshot,
    reviews: [
      ...snapshot.reviews.filter((r) => r.groupId !== page.groupId),
      { groupId: page.groupId, expectedVersion: page.version, review }
    ]
  }
  while (next.reviews.length > 32 || !duplicateDraftWithinBudget(next)) {
    const at = next.reviews.findIndex((r) => r.groupId !== page.groupId && !protectedGroupIds.has(r.groupId))
    if (at < 0) return { snapshot, capacityBlocked: true }
    next.reviews.splice(at, 1)
  }
  return DuplicateDraftSnapshotSchema.safeParse(next).success
    ? { snapshot: next, capacityBlocked: false }
    : { snapshot, capacityBlocked: true }
}
