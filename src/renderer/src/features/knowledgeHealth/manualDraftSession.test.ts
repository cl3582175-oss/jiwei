import { expect, it } from 'vitest'
import { createHealthLocationOwner } from './location'
import { defaultHealthLocationPrefs } from '@shared/knowledgeHealth'
import { initialDuplicateDraft } from '@shared/knowledgeDuplicateDraft'
import type { ManualDraftEntry } from '@shared/knowledgeManualDrafts'
import {
  collectSessionManualDrafts,
  restoreSessionManualDrafts,
  pendingDuplicateDraft,
  sessionHasManualDrafts,
  sessionManualDraftsCanPersist
} from './manualDraftSession'
const id = '00000000-0000-7000-8000-000000000001'
async function session() {
  const owner = createHealthLocationOwner({
    activeVault: async () => 'vault',
    get: async () => ({ ok: true, data: { prefs: defaultHealthLocationPrefs(), notice: null } }),
    save: async ({ prefs }) => ({ ok: true, data: { prefs, notice: null } })
  })
  await owner.hydrate(undefined, () => true)
  return owner.getSnapshot().session
}
it('restores unmounted complete forms under a new UI owner without changing the original target or unfinished inputs', async () => {
  const stored: ManualDraftEntry = {
    kind: 'form',
    value: {
      bucket: 'judgeStudyDrafts',
      key: { remap: 'gateOwner', parts: [id, 'metric-v1'] },
      selector: { kind: 'judgeStudy', vaultId: 'vault', datasetVersionId: id, metricVersion: 'metric-v1' },
      data: {
        groups: {},
        minimumCalibrationCases: '',
        minimumHoldoutCases: 'unfinished',
        scoreTolerance: '',
        basis: 'Unsubmitted human basis',
        confirmed: false,
        retained: false
      }
    }
  }
  const restored = restoreSessionManualDrafts(await session(), [stored], 'vault', 7),
    key = JSON.stringify([JSON.stringify(['vault', 7, { type: 'current' }]), id, 'metric-v1'])
  expect(restored.judgeStudyDrafts?.[key]).toMatchObject({
    minimumHoldoutCases: 'unfinished',
    basis: 'Unsubmitted human basis',
    retained: true
  })
  const captured = collectSessionManualDrafts(restored)
  expect(captured[0]).toMatchObject({ kind: 'form', value: { key: stored.value.key, selector: stored.value.selector } })
  expect(JSON.stringify(captured)).not.toContain('authorityGeneration')
  expect(() => restoreSessionManualDrafts(restored, [stored], 'another-vault', 8)).toThrow('MANUAL_DRAFT_WRONG_VAULT')
})
it('keeps full pending duplicate drafts through unmount, rebinds only UI identity, and refuses an ambiguous second draft', async () => {
  const value = { ...initialDuplicateDraft('vault', 'old-window'), dirty: true },
    restored = restoreSessionManualDrafts(await session(), [{ kind: 'duplicate', value }], 'vault', 4),
    current = pendingDuplicateDraft(restored, 'vault', 'current-window')!
  expect(current).toMatchObject({ ...value, ownerKey: 'current-window' })
  expect(collectSessionManualDrafts(restored)).toHaveLength(1)
  restored.duplicateReviewDrafts = { current: { value: { ...current, dirty: false }, retained: false } }
  expect(collectSessionManualDrafts(restored)).toHaveLength(1)
  restored.duplicateReviewDrafts.current.value = {
    ...current,
    selections: [{ ref: { vaultId: 'vault', entityType: 'source', entityId: 'source' }, revisionId: id, chunkId: id }]
  }
  expect(() => collectSessionManualDrafts(restored)).toThrow('MANUAL_DRAFT_TARGET_CONFLICT')
})
it('blocks a session ending rather than dropping manual text whose actual selector was never captured', async () => {
  const value = await session()
  value.feedbackDrafts.answer = { type: 'other', note: 'Unsubmitted text', evidenceRefs: [], retained: true }
  expect(sessionManualDraftsCanPersist(value)).toBe(false)
  expect(value.feedbackDrafts.answer.note).toBe('Unsubmitted text')
})
it('keeps unmounted issue comparisons visible to the session-ending guard without pretending durable storage', async () => {
  const value = await session()
  value.issueResolutionDrafts.feedback = {
    note: 'Independent unsent comparison',
    originalsCompared: true,
    newAnswerCompared: false,
    retained: true
  }
  expect(sessionHasManualDrafts(value)).toBe(true)
  expect(sessionManualDraftsCanPersist(value)).toBe(false)
  expect(collectSessionManualDrafts(value)).toEqual([])
  expect(value.issueResolutionDrafts.feedback.note).toBe('Independent unsent comparison')
})

it('durably captures listening draft text and restores it under a fresh authority with listening confirmation cleared', async () => {
  const value = await session(),
    ref = { vaultId: 'vault', entityType: 'source' as const, entityId: 'audio' },
    originalHash = 'a'.repeat(64),
    key = JSON.stringify(['vault', 'source', 'audio', originalHash])
  value.independentMediaReferenceDrafts = {
    [key]: {
      originalHash,
      referenceId: id,
      transcript: 'Unfinished independent listening text',
      basis: 'Partial listening notes',
      confirmedIndependentListening: true,
      retained: false,
      pendingSubmission: {
        ref,
        referenceId: id,
        originalHash,
        range: { startMs: 0, endMs: 62.5 },
        coverage: 'full_source',
        transcript: 'Unfinished independent listening text',
        basis: 'Partial listening notes',
        confirmedIndependentListening: true
      }
    }
  }
  value.manualFormSelectors = {
    independentMediaReferenceDrafts: {
      [key]: { kind: 'independentMediaReference', vaultId: 'vault', ref, originalHash, referenceId: id }
    }
  }
  expect(sessionManualDraftsCanPersist(value)).toBe(true)
  const entries = collectSessionManualDrafts(value)
  expect(entries).toHaveLength(1)
  expect(JSON.stringify(entries)).not.toContain('confirmedIndependentListening')
  expect(JSON.stringify(entries)).not.toContain('pendingSubmission')
  const restored = restoreSessionManualDrafts(await session(), entries, 'vault', 8)
  expect(restored.independentMediaReferenceDrafts?.[key]).toEqual({
    originalHash,
    referenceId: id,
    transcript: 'Unfinished independent listening text',
    basis: 'Partial listening notes',
    confirmedIndependentListening: false,
    retained: true
  })
})
