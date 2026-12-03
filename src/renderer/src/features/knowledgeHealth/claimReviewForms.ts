import type { ClaimReviewDraft } from './claimReviewDraft'

export type ClaimReviewSessionDraft = { value: ClaimReviewDraft; retained: boolean }
export const claimReviewFormKey = (owner: string, messageId: string, answerHash: string) => JSON.stringify([owner, messageId, answerHash])
