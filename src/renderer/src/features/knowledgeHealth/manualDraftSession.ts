import { ManualDraftEntriesSchema, manualDraftKey, type ManualDraftEntry } from '@shared/knowledgeManualDrafts'
import { ManualFormSnapshotSchema, type ManualFormBucket, type ManualFormSelector } from '@shared/knowledgeManualForms'
import type { HealthSession } from './location'

export const manualFormBuckets = [
  'independentMediaReferenceDrafts',
  'gatePolicyDrafts',
  'evaluationDefinitionDrafts',
  'evaluationRunDrafts',
  'judgeStudyDrafts',
  'judgeHumanReviewDrafts',
  'evaluationAttributionDrafts',
  'feedbackDrafts',
  'feedbackCaseDrafts',
  'datasetFormDrafts'
] as const satisfies readonly ManualFormBucket[]
function formSnapshot(bucket: ManualFormBucket, key: string, selector: ManualFormSelector, data: unknown) {
  const stableKey =
    selector.kind === 'judgeStudy'
      ? { remap: 'gateOwner', parts: [selector.datasetVersionId, selector.metricVersion] }
      : selector.kind === 'judgeHumanReview'
        ? { remap: 'gateOwner', parts: [selector.studyId, selector.executionAttemptId] }
        : key
  if (bucket === 'independentMediaReferenceDrafts') {
    const value = data as NonNullable<HealthSession['independentMediaReferenceDrafts']>[string]
    // An unfinished draft retains literal text and its source binding, never
    // the listening checkbox or an already-confirmed submission envelope.
    data = {
      originalHash: value.originalHash,
      referenceId: value.referenceId,
      transcript: value.transcript,
      basis: value.basis,
      retained: value.retained
    }
  }
  return ManualFormSnapshotSchema.parse({ bucket, key: stableKey, selector, data })
}
/** A complete snapshot includes pages that are currently unmounted. UI owner
 * keys are replaced only after Main has re-authorized the stable target. */
export function collectSessionManualDrafts(session: HealthSession): ManualDraftEntry[] {
  const entries = new Map<string, ManualDraftEntry>()
  const add = (raw: ManualDraftEntry) => {
    const entry =
      raw.kind === 'form'
        ? structuredClone(raw)
        : ({ ...raw, value: { ...raw.value, ownerKey: 'retained-manual-form' } } as ManualDraftEntry)
    const key = manualDraftKey(entry),
      previous = entries.get(key)
    if (previous && JSON.stringify(previous) !== JSON.stringify(entry)) throw new Error('MANUAL_DRAFT_TARGET_CONFLICT')
    entries.set(key, entry)
  }
  for (const entry of session.pendingManualDrafts ?? []) add(entry)
  for (const draft of Object.values(session.claimReviewDrafts ?? {})) if (draft.value.dirty) add({ kind: 'claim', value: draft.value })
  for (const draft of Object.values(session.duplicateReviewDrafts ?? {}))
    if (draft.value.dirty) add({ kind: 'duplicate', value: draft.value })
  for (const bucket of manualFormBuckets) {
    for (const [key, data] of Object.entries(session[bucket] ?? {})) {
      const selector = session.manualFormSelectors?.[bucket]?.[key]
      if (!selector) throw new Error('MANUAL_DRAFT_TARGET_UNAVAILABLE')
      add({ kind: 'form', value: formSnapshot(bucket, key, selector, data) })
    }
  }
  return ManualDraftEntriesSchema.parse([...entries.values()].sort((a, b) => manualDraftKey(a).localeCompare(manualDraftKey(b))))
}
export function sessionManualDraftsCanPersist(session: HealthSession): boolean {
  if (Object.keys(session.issueResolutionDrafts ?? {}).length) return false
  try {
    collectSessionManualDrafts(session)
    return true
  } catch {
    return false
  }
}
export function sessionHasManualDrafts(session: HealthSession): boolean {
  return (
    !!session.pendingManualDrafts?.length ||
    !!Object.keys(session.issueResolutionDrafts ?? {}).length ||
    !!Object.keys(session.independentMediaReferenceDrafts ?? {}).length ||
    !!Object.keys(session.claimReviewDrafts ?? {}).length ||
    !!Object.keys(session.duplicateReviewDrafts ?? {}).length ||
    manualFormBuckets.some((bucket) => Object.keys(session[bucket] ?? {}).length > 0)
  )
}
export async function manualDraftSnapshotHash(entries: ManualDraftEntry[]): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(entries)),
    digest = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, '0')).join('')
}
export function restoreSessionManualDrafts(
  session: HealthSession,
  raw: ManualDraftEntry[],
  vaultId: string,
  authorityGeneration: number
): HealthSession {
  const entries = ManualDraftEntriesSchema.parse(raw),
    next = structuredClone(session),
    owner = JSON.stringify([vaultId, authorityGeneration, next.scope]),
    pending = new Map((next.pendingManualDrafts ?? []).map((entry) => [manualDraftKey(entry), entry]))
  for (const entry of entries) {
    if (entry.kind !== 'form') {
      pending.set(manualDraftKey(entry), entry)
      continue
    }
    const value = entry.value
    if (value.selector.vaultId !== vaultId) throw new Error('MANUAL_DRAFT_WRONG_VAULT')
    const key = typeof value.key === 'string' ? value.key : JSON.stringify([owner, ...value.key.parts]),
      data = {
        ...value.data,
        ...(value.bucket === 'independentMediaReferenceDrafts' ? { confirmedIndependentListening: false } : {}),
        retained: true
      },
      records = next as unknown as Record<ManualFormBucket, Record<string, unknown>>
    const existing = records[value.bucket]?.[key]
    if (existing && JSON.stringify(existing) !== JSON.stringify(data)) throw new Error('MANUAL_DRAFT_TARGET_CONFLICT')
    records[value.bucket] = { ...records[value.bucket], [key]: data }
    next.manualFormSelectors = {
      ...next.manualFormSelectors,
      [value.bucket]: { ...next.manualFormSelectors?.[value.bucket], [key]: value.selector }
    }
  }
  next.pendingManualDrafts = [...pending.values()]
  return next
}
export function pendingClaimDraft(session: HealthSession, messageId: string, answerHash: string, ownerKey: string) {
  const entry = session.pendingManualDrafts?.find(
    (item) => item.kind === 'claim' && item.value.messageId === messageId && item.value.answerHash === answerHash
  )
  return entry?.kind === 'claim' ? { ...structuredClone(entry.value), ownerKey } : undefined
}
export function pendingDuplicateDraft(session: HealthSession, vaultId: string, ownerKey: string) {
  const entry = session.pendingManualDrafts?.find((item) => item.kind === 'duplicate' && item.value.vaultId === vaultId)
  return entry?.kind === 'duplicate' ? { ...structuredClone(entry.value), ownerKey } : undefined
}
