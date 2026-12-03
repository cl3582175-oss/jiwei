import { useCallback, useMemo, useSyncExternalStore } from 'react'
import type { HealthResult, SourceRef } from '@shared/knowledgeHealth'
import type { DuplicateUnitRef } from '@shared/knowledgeDuplicates'
import { DuplicateGroups, type DuplicateGroupsApi } from './DuplicateGroups'
import { DuplicateDraftSnapshotSchema, duplicateDraftWithinBudget, type DuplicateDraftSnapshot } from './duplicateDraft'
import { healthLocation } from './location'
import { currentGovernanceOwner } from './governanceOwner'
import { pendingDuplicateDraft } from './manualDraftSession'
export function DuplicateWorkspace({
  vaultId,
  ownerKey,
  sourceOptions,
  onInspect
}: {
  vaultId: string
  ownerKey: string
  sourceOptions: { ref: SourceRef; title: string }[]
  onInspect?(selection: DuplicateUnitRef): void
}) {
  const health = useSyncExternalStore(healthLocation.subscribe, healthLocation.getSnapshot),
    current = useCallback(() => currentGovernanceOwner(ownerKey, vaultId), [ownerKey, vaultId]),
    call = useCallback(
      async <T,>(read: () => Promise<HealthResult<T>>): Promise<HealthResult<T>> => {
        const denied = (): HealthResult<T> => ({ ok: false, error: { code: 'RESTRICTED', message: 'RESTRICTED', retryable: false } })
        if (!current()) return denied()
        const result = await read()
        return current() ? result : denied()
      },
      [current]
    ),
    api = useMemo<DuplicateGroupsApi>(
      () => ({
        readDuplicateUnits: (input) => call(() => window.jiwei.knowledgeHealth.readDuplicateUnits(input)),
        readDuplicateUnitText: (input) => call(() => window.jiwei.knowledgeHealth.readDuplicateUnitText(input)),
        readDuplicateGroups: (input) => call(() => window.jiwei.knowledgeHealth.readDuplicateGroups(input)),
        readDuplicateGroupMembers: (input) => call(() => window.jiwei.knowledgeHealth.readDuplicateGroupMembers(input)),
        readDuplicateReviewHistory: (input) => call(() => window.jiwei.knowledgeHealth.readDuplicateReviewHistory(input)),
        previewDuplicateReview: (input) => call(() => window.jiwei.knowledgeHealth.previewDuplicateReview(input)),
        confirmDuplicateReview: (input) => call(() => window.jiwei.knowledgeHealth.confirmDuplicateReview(input))
      }),
      [call]
    ),
    record = useCallback(
      (raw: DuplicateDraftSnapshot) => {
        if (!current()) return
        const parsed = DuplicateDraftSnapshotSchema.safeParse(raw)
        if (
          !parsed.success ||
          parsed.data.vaultId !== vaultId ||
          parsed.data.ownerKey !== ownerKey ||
          !duplicateDraftWithinBudget(parsed.data)
        )
          return
        const previous = healthLocation.getSnapshot().session.duplicateReviewDrafts ?? {},
          entry = previous[ownerKey]
        if (entry && JSON.stringify(entry.value) === JSON.stringify(parsed.data)) return
        if (!entry && !parsed.data.dirty) return
        const next = { ...previous }
        if (parsed.data.dirty) next[ownerKey] = { value: structuredClone(parsed.data), retained: false }
        else delete next[ownerKey]
        healthLocation.updateSession({
          duplicateReviewDrafts: next,
          pendingManualDrafts: healthLocation.getSnapshot().session.pendingManualDrafts?.filter((entry) => entry.kind !== 'duplicate')
        })
      },
      [current, vaultId, ownerKey]
    ),
    retain = useCallback(async () => {
      const entries = healthLocation.getSnapshot().session.duplicateReviewDrafts ?? {},
        entry = entries[ownerKey],
        parsed = DuplicateDraftSnapshotSchema.safeParse(entry?.value)
      if (
        !current() ||
        !parsed.success ||
        parsed.data.vaultId !== vaultId ||
        parsed.data.ownerKey !== ownerKey ||
        !duplicateDraftWithinBudget(parsed.data)
      )
        throw new Error('DUPLICATE_DRAFT_RETAIN_UNAVAILABLE')
      healthLocation.updateSession({ duplicateReviewDrafts: { ...entries, [ownerKey]: { value: parsed.data, retained: true } } })
    }, [current, vaultId, ownerKey])
  if (!current()) return null
  return (
    <DuplicateGroups
      key={ownerKey}
      vaultId={vaultId}
      ownerKey={ownerKey}
      writable
      advanced={health.prefs.mode === 'advanced'}
      durableRetention
      sourceOptions={sourceOptions}
      api={api}
      initialDraft={health.session.duplicateReviewDrafts?.[ownerKey]?.value ?? pendingDuplicateDraft(health.session, vaultId, ownerKey)}
      onDraftChange={record}
      onRetainDraft={retain}
      onInspect={
        onInspect
          ? (selection) => {
              if (current() && selection.ref.vaultId === vaultId) onInspect(selection)
            }
          : undefined
      }
    />
  )
}
