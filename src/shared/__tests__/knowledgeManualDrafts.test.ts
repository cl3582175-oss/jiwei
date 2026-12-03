import { expect, it } from 'vitest'
import { ManualDraftEntriesSchema, SaveManualDraftsInputSchema, manualDraftKey, manualDraftSelector } from '../knowledgeManualDrafts'
import { initialDuplicateDraft } from '../knowledgeDuplicateDraft'
it('uses a stable duplicate workspace and rejects duplicate complete snapshots or unknown fields', () => {
  const entry = { kind: 'duplicate' as const, value: initialDuplicateDraft('vault', 'old-session') }
  expect(manualDraftKey(entry)).toBe(manualDraftKey({ ...entry, value: { ...entry.value, ownerKey: 'new-session' } }))
  expect(manualDraftSelector(entry)).toEqual({ kind: 'duplicate', selections: [], groupIds: [] })
  expect(ManualDraftEntriesSchema.safeParse([entry]).success).toBe(true)
  expect(ManualDraftEntriesSchema.safeParse([entry, entry]).success).toBe(false)
  expect(ManualDraftEntriesSchema.safeParse([{ ...entry, permission: 'approved' }]).success).toBe(false)
  expect(SaveManualDraftsInputSchema.safeParse({ vaultId: 'vault', entries: [], extra: true }).success).toBe(false)
})
