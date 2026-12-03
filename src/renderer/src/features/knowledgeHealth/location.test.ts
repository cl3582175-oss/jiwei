import { expect, it, vi } from 'vitest'
import { createHealthLocationOwner } from './location'
import { defaultHealthLocationPrefs } from '@shared/knowledgeHealth'
import { initialDuplicateDraft } from '@shared/knowledgeDuplicateDraft'
import { manualDraftKey, type ManualDraftEntry } from '@shared/knowledgeManualDrafts'
import { manualDraftSnapshotHash } from './manualDraftSession'
const result = () => ({ ok: true as const, data: { prefs: defaultHealthLocationPrefs(), notice: null } })
it('persists a complete unmounted manual snapshot through the protected API and restores it only to its original vault', async () => {
  let vault = 'v',
    stored: ManualDraftEntry[] = []
  const save = vi.fn(async ({ prefs }) => ({ ok: true as const, data: { prefs, notice: null } })),
    saveManual = vi.fn(async ({ vaultId, entries }: { vaultId: string; entries: ManualDraftEntry[] }) => {
      stored = structuredClone(entries)
      return {
        ok: true as const,
        data: {
          vaultId,
          snapshotHash: await manualDraftSnapshotHash(entries),
          saved: entries.map((entry) => ({
            id: '00000000-0000-7000-8000-000000000001',
            key: manualDraftKey(entry),
            contentHash: 'a'.repeat(64)
          }))
        }
      }
    }),
    api = {
      activeVault: async () => vault,
      get: async () => result(),
      save,
      saveManual,
      readManual: async ({ vaultId }: { vaultId: string }) => ({
        ok: true as const,
        data: { vaultId, entries: vaultId === 'v' ? structuredClone(stored) : [], unavailableCount: 0 }
      })
    },
    owner = createHealthLocationOwner(api)
  await owner.hydrate(undefined, () => true)
  owner.updateSession({ duplicateReviewDrafts: { old: { value: { ...initialDuplicateDraft('v', 'old'), dirty: true }, retained: false } } })
  await owner.flushManualDrafts()
  expect(stored).toMatchObject([{ kind: 'duplicate', value: { ownerKey: 'retained-manual-form', dirty: true } }])
  expect(save).not.toHaveBeenCalled()
  vault = 'another'
  await owner.hydrate(undefined, () => true)
  expect(owner.getSnapshot().session.pendingManualDrafts).toEqual([])
  vault = 'v'
  await owner.hydrate(undefined, () => true)
  expect(owner.getSnapshot().session.pendingManualDrafts).toEqual(stored)
  expect(owner.getSnapshot().session.manualDraftNotice).toEqual({ restored: 1, unavailable: 0 })
})
it('refuses a late restoration instead of overwriting newly entered manual text', async () => {
  let release!: () => void
  const old = { ...initialDuplicateDraft('v', 'old-window'), dirty: true },
    current = { ...initialDuplicateDraft('v', 'current-window'), dirty: true },
    owner = createHealthLocationOwner({
      activeVault: async () => 'v',
      get: async () => result(),
      save: async () => result(),
      readManual: async () => {
        await new Promise<void>((resolve) => {
          release = resolve
        })
        return { ok: true, data: { vaultId: 'v', entries: [{ kind: 'duplicate', value: old }], unavailableCount: 0 } }
      }
    })
  const hydration = owner.hydrate(undefined, () => true)
  while (!release) await Promise.resolve()
  owner.updateSession({ duplicateReviewDrafts: { current: { value: current, retained: false } } })
  release()
  await hydration
  expect(owner.getSnapshot().session.duplicateReviewDrafts?.current.value).toEqual(current)
  expect(owner.getSnapshot().session.pendingManualDrafts).toEqual([])
  expect(owner.getSnapshot().session.manualDraftLoadState).toBe('failed')
})
it('does not let a late manual save receipt approve newer input, and preserves the new text for retry', async () => {
  let release!: () => void
  const owner = createHealthLocationOwner({
    activeVault: async () => 'v',
    get: async () => result(),
    save: async () => result(),
    readManual: async () => ({ ok: true, data: { vaultId: 'v', entries: [], unavailableCount: 0 } }),
    saveManual: async ({ entries }) => {
      await new Promise<void>((resolve) => {
        release = resolve
      })
      return {
        ok: true,
        data: {
          vaultId: 'v',
          snapshotHash: await manualDraftSnapshotHash(entries),
          saved: entries.map((entry) => ({
            id: '00000000-0000-7000-8000-000000000001',
            key: manualDraftKey(entry),
            contentHash: 'a'.repeat(64)
          }))
        }
      }
    }
  })
  await owner.hydrate(undefined, () => true)
  const draft = { ...initialDuplicateDraft('v', 'old'), dirty: true }
  owner.updateSession({ duplicateReviewDrafts: { old: { value: draft, retained: false } } })
  const pending = owner.flushManualDrafts()
  while (!release) await Promise.resolve()
  owner.updateSession({ duplicateReviewDrafts: { old: { value: { ...draft, dirty: false }, retained: false } } })
  release()
  await expect(pending).rejects.toThrow('MANUAL_DRAFT_CHANGED_DURING_SAVE')
  expect(owner.getSnapshot().session.duplicateReviewDrafts?.old.value.dirty).toBe(false)
})
it('T061 keeps answer navigation and feedback drafts transient, preserving harmless refreshes and clearing authority/vault changes', async () => {
  let vault = 'v'
  const save = vi.fn(async (input) => ({ ok: true as const, data: { prefs: input.prefs, notice: null } }))
  const owner = createHealthLocationOwner({ activeVault: async () => vault, get: async () => result(), save })
  await owner.hydrate(undefined, () => true)
  const transient = {
    answerTarget: { vaultId: 'v', messageId: 'm', conversationId: 'private-c', citationNo: 3 },
    feedbackDrafts: { m: { type: 'other' as const, note: 'UNSENT_PRIVATE_BODY', evidenceRefs: [], retained: false } }
  }
  owner.updateSession(transient)
  owner.update({ tab: 'evidence' })
  await owner.flush()
  expect(JSON.stringify(save.mock.calls)).not.toMatch(/UNSENT_PRIVATE_BODY|private-c|citationNo|feedbackDrafts/)
  owner.resetPages()
  expect(owner.getSnapshot().session.feedbackDrafts).toEqual(transient.feedbackDrafts)
  owner.invalidateSession()
  expect(owner.getSnapshot().session.answerTarget).toBeNull()
  expect(owner.getSnapshot().session.feedbackDrafts).toEqual({})
  owner.updateSession(transient)
  vault = 'another'
  await owner.hydrate(undefined, () => true)
  expect(owner.getSnapshot().session.answerTarget).toBeNull()
  expect(owner.getSnapshot().session.feedbackDrafts).toEqual({})
})
it('retires an explicitly owned answer target on scope changes without guessing another vault from a repeated message ID', async () => {
  const owner = createHealthLocationOwner({ activeVault: async () => 'active', get: async () => result(), save: async () => result() }),
    target = { vaultId: 'foreign', messageId: 'same-message', conversationId: 'foreign-conversation', citationNo: 2 }
  await owner.hydrate(undefined, () => true)
  owner.updateSession({ scope: { type: 'vault', vaultId: 'foreign' }, answerTarget: target })
  owner.resetPages()
  expect(owner.getSnapshot().session.answerTarget).toEqual(target)
  owner.updateSession({ scope: { type: 'vault', vaultId: 'another' } })
  expect(owner.getSnapshot().session.answerTarget).toBeNull()
  owner.updateSession({ scope: { type: 'all-accessible' }, answerTarget: target })
  expect(owner.getSnapshot().session.answerTarget).toEqual(target)
  owner.invalidateSession()
  expect(owner.getSnapshot().session.answerTarget).toBeNull()
})
it('strips session search on the renderer boundary and preserves dirty save failure for retry', async () => {
  let fail = true
  const save = vi.fn(async (input) => {
    if (fail) throw new Error('sensitive raw failure')
    return { ok: true as const, data: { prefs: input.prefs, notice: null } }
  })
  const owner = createHealthLocationOwner({ activeVault: async () => 'v', get: async () => result(), save })
  await owner.hydrate(undefined, () => true)
  owner.update({ mode: 'advanced', filters: { search: 'question body', format: ['pdf'] } })
  expect(owner.dirty()).toBe(true)
  await expect(owner.flush()).rejects.toThrow('HEALTH_PREFERENCES_SAVE_FAILED')
  expect(owner.dirty()).toBe(true)
  expect(JSON.stringify(save.mock.calls)).not.toContain('question body')
  fail = false
  await owner.flush()
  expect(owner.dirty()).toBe(false)
})
it('does not install a late hydration, refuses owner change on save, and discards to last saved preferences', async () => {
  let vault = 'v',
    current = true
  let release!: () => void
  const owner = createHealthLocationOwner({
    activeVault: async () => vault,
    get: async () => {
      await new Promise<void>((r) => {
        release = r
      })
      return result()
    },
    save: async () => result()
  })
  const hydration = owner.hydrate(undefined, () => current)
  while (!release) await Promise.resolve()
  current = false
  release()
  await hydration
  expect(owner.getSnapshot().vaultId).toBeNull()
  current = true
  const loaded = owner.hydrate(undefined, () => current)
  await Promise.resolve()
  await Promise.resolve()
  release()
  await loaded
  owner.update({ mode: 'advanced' })
  vault = 'new'
  await expect(owner.flush()).rejects.toThrow('HEALTH_PREFERENCES_OWNER_CHANGED')
  expect(owner.dirty()).toBe(true)
  owner.discard()
  expect(owner.getSnapshot().prefs.mode).toBe('simple')
})
it('explicit destinations override saved metadata after read-only authorization, and old save cannot mark a newer edit clean', async () => {
  let release!: () => void
  const get = vi.fn(async () => ({
    ...result(),
    data: { prefs: { ...defaultHealthLocationPrefs(), tab: 'parsing' as const }, notice: null }
  }))
  const save = vi.fn(async (input) => {
    await new Promise<void>((r) => {
      release = r
    })
    return { ok: true as const, data: { prefs: input.prefs, notice: null } }
  })
  const owner = createHealthLocationOwner({ activeVault: async () => 'v', get, save })
  await owner.hydrate({ tab: 'evaluation', mode: 'advanced', restore: { type: 'message', messageId: 'missing' } }, () => true)
  expect(get).toHaveBeenCalledWith({ vaultId: 'v', restore: { type: 'message', messageId: 'missing' } })
  expect(save).not.toHaveBeenCalled()
  expect(owner.getSnapshot().prefs).toMatchObject({ tab: 'evaluation', mode: 'advanced', restore: { type: 'list' } })
  const writing = owner.flush()
  while (!release) await Promise.resolve()
  owner.update({ tab: 'governance' })
  release()
  await writing
  expect(owner.getSnapshot().prefs.tab).toBe('governance')
  expect(owner.dirty()).toBe(true)
})
it('integrates failed saves with the existing transition retry/discard owner and latest destination', async () => {
  const { createSettingsTransition } = await import('../../lib/settingsTransition')
  let fail = true,
    destination = 'health'
  const save = vi.fn(async (input) => {
    if (fail) return { ok: false as const, error: { code: 'INTERNAL' as const, message: 'INTERNAL', retryable: true } }
    return { ok: true as const, data: { prefs: input.prefs, notice: null } }
  })
  const owner = createHealthLocationOwner({ activeVault: async () => 'v', get: async () => result(), save })
  const transition = createSettingsTransition()
  transition.register('health', owner)
  await owner.hydrate(undefined, () => true)
  owner.update({ tab: 'parsing' })
  expect(
    await transition.request('close', () => {
      destination = 'closed'
    })
  ).toBe(false)
  expect(destination).toBe('health')
  expect(owner.dirty()).toBe(true)
  fail = false
  expect(await transition.retry()).toBe(true)
  expect(destination).toBe('closed')
  expect(owner.dirty()).toBe(false)
  fail = true
  destination = 'health'
  owner.update({ mode: 'advanced' })
  expect(
    await transition.request('ai', () => {
      destination = 'ai'
    })
  ).toBe(false)
  const writes = save.mock.calls.length
  expect(await transition.discard()).toBe(true)
  expect(destination).toBe('ai')
  expect(owner.getSnapshot().prefs.mode).toBe('simple')
  expect(save).toHaveBeenCalledTimes(writes)
})
it('does not overwrite a replacement owner or its clean baseline with an old save response', async () => {
  let release!: () => void
  let vault = 'first'
  const owner = createHealthLocationOwner({
    activeVault: async () => vault,
    get: async () => result(),
    save: async (input) => {
      await new Promise<void>((resolve) => {
        release = resolve
      })
      return { ok: true, data: { prefs: input.prefs, notice: null } }
    }
  })
  await owner.hydrate(undefined, () => true)
  owner.update({ mode: 'advanced' })
  const pending = owner.flush()
  while (!release) await Promise.resolve()
  vault = 'second'
  await owner.hydrate(undefined, () => true)
  release()
  await expect(pending).rejects.toThrow('HEALTH_PREFERENCES_OWNER_CHANGED')
  expect(owner.getSnapshot()).toMatchObject({ vaultId: 'second', prefs: { mode: 'simple' } })
  expect(owner.dirty()).toBe(false)
})
it('native control changes persist before success and discard never reapplies a failed one-shot preference', async () => {
  const { createSettingsTransition } = await import('../../lib/settingsTransition')
  const { persistHealthLocationChange } = await import('./location')
  let fail = false
  const save = vi.fn(async (input) => {
    if (fail) throw new Error('raw database failure')
    return { ok: true as const, data: { prefs: input.prefs, notice: null } }
  })
  const owner = createHealthLocationOwner({ activeVault: async () => 'v', get: async () => result(), save })
  const transition = createSettingsTransition()
  transition.register('health', owner)
  await owner.hydrate(undefined, () => true)
  expect(await persistHealthLocationChange(owner, transition, { tab: 'parsing' })).toBe(true)
  expect(owner.dirty()).toBe(false)
  expect(save.mock.calls.at(-1)?.[0].prefs.tab).toBe('parsing')
  fail = true
  expect(await persistHealthLocationChange(owner, transition, { mode: 'advanced' })).toBe(false)
  expect(owner.dirty()).toBe(true)
  expect(owner.getSnapshot().prefs.mode).toBe('advanced')
  const calls = save.mock.calls.length
  expect(await transition.discard()).toBe(true)
  expect(owner.getSnapshot().prefs.mode).toBe('simple')
  expect(owner.dirty()).toBe(false)
  expect(save).toHaveBeenCalledTimes(calls)
  expect(await persistHealthLocationChange(owner, transition, { mode: 'advanced' })).toBe(false)
  fail = false
  expect(await transition.retry()).toBe(true)
  expect(owner.dirty()).toBe(false)
  expect(owner.getSnapshot().prefs.mode).toBe('advanced')
})
it('discard after failed explicit-object persistence restores the prior stored ID, not the reauthorized destination', async () => {
  const oldRestore = { type: 'message' as const, messageId: 'previous' }
  const newRestore = { type: 'message' as const, messageId: 'requested' }
  const owner = createHealthLocationOwner({
    activeVault: async () => 'v',
    get: async (input) => ({
      ok: true,
      data: { prefs: { ...defaultHealthLocationPrefs(), restore: input.restore ?? oldRestore }, notice: null }
    }),
    save: async () => {
      throw new Error('disk unavailable')
    }
  })
  await owner.hydrate({ tab: 'evidence', restore: newRestore }, () => true)
  expect(owner.getSnapshot().prefs.restore).toEqual(newRestore)
  await expect(owner.flush()).rejects.toThrow('HEALTH_PREFERENCES_SAVE_FAILED')
  owner.discard()
  expect(owner.getSnapshot().prefs.restore).toEqual(oldRestore)
  expect(owner.getSnapshot().prefs.tab).toBe('overview')
})
it('a newer intent invalidates the second explicit-target authorization read before installing either location', async () => {
  let current = true,
    release!: () => void
  const owner = createHealthLocationOwner({
    activeVault: async () => 'v',
    get: async (input) => {
      if (input.restore)
        await new Promise<void>((resolve) => {
          release = resolve
        })
      return {
        ok: true,
        data: { prefs: { ...defaultHealthLocationPrefs(), ...(input.restore ? { restore: input.restore } : {}) }, notice: null }
      }
    },
    save: async () => result()
  })
  const pending = owner.hydrate({ restore: { type: 'message', messageId: 'requested' } }, () => current)
  while (!release) await Promise.resolve()
  current = false
  release()
  await pending
  expect(owner.getSnapshot().vaultId).toBeNull()
  expect(owner.dirty()).toBe(false)
})

it('keeps overview text and page cursors in the UI session only and clears them when vault authority changes', async () => {
  let vault = 'one'
  const save = vi.fn(async (input) => ({ ok: true as const, data: { prefs: input.prefs, notice: null } }))
  const owner = createHealthLocationOwner({ activeVault: async () => vault, get: async () => result(), save })
  await owner.hydrate(undefined, () => true)
  owner.updateSession({
    search: 'private search text',
    sourceCursors: [undefined, 'opaque-cursor'],
    traceTarget: { messageId: 'private-message', conversationId: 'private-conversation' }
  })
  owner.update({ mode: 'advanced' })
  await owner.flush()
  expect(JSON.stringify(save.mock.calls)).not.toContain('private search text')
  expect(JSON.stringify(save.mock.calls)).not.toContain('opaque-cursor')
  expect(JSON.stringify(save.mock.calls)).not.toContain('private-message')
  expect(JSON.stringify(save.mock.calls)).not.toContain('private-conversation')
  await owner.hydrate(undefined, () => true)
  expect(owner.getSnapshot().session.search).toBe('private search text')
  vault = 'two'
  await owner.hydrate(undefined, () => true)
  expect(owner.getSnapshot().session).toMatchObject({ search: '', sourceCursors: [undefined], traceTarget: null })
  owner.updateSession({ search: 'other text' })
  owner.invalidateSession()
  expect(owner.getSnapshot().session.search).toBe('')
  expect(owner.getSnapshot().session.traceTarget).toBeNull()
})
it('explicit restored destinations replace stale session selection without serializing search or losing compatible pages', async () => {
  let restricted = false
  const owner = createHealthLocationOwner({
    activeVault: async () => 'v',
    get: async (input) => ({
      ok: true,
      data: {
        prefs: { ...defaultHealthLocationPrefs(), restore: restricted ? { type: 'list' } : (input.restore ?? { type: 'list' }) },
        notice: restricted ? 'target_restricted' : null
      }
    }),
    save: async () => result()
  })
  await owner.hydrate(undefined, () => true)
  owner.updateSession({
    search: 'session text',
    scope: { type: 'vault', vaultId: 'foreign' },
    selected: { vaultId: 'foreign', entityType: 'source', entityId: 'old' },
    sourceCursors: [undefined, 'foreign-cursor']
  })
  const restore = { type: 'source' as const, ref: { vaultId: 'v', entityType: 'source' as const, entityId: 'requested' } }
  await owner.hydrate({ restore }, () => true)
  expect(owner.getSnapshot()).toMatchObject({
    prefs: { restore },
    session: { search: 'session text', scope: { type: 'current' }, selected: undefined, sourceCursors: [undefined] }
  })
  owner.updateSession({ sourceCursors: [undefined, 'current-cursor'] })
  await owner.hydrate({ restore }, () => true)
  expect(owner.getSnapshot().session.sourceCursors).toEqual([undefined, 'current-cursor'])
  restricted = true
  await owner.hydrate({ restore }, () => true)
  expect(owner.getSnapshot()).toMatchObject({
    notice: 'target_restricted',
    prefs: { restore: { type: 'list' } },
    session: { selected: null }
  })
})
it('captures only compatible transient list scroll and clears on filters/cursor/scope/authority/vault changes', async () => {
  let vault = 'v'
  const save = vi.fn(async (input) => ({ ok: true as const, data: { prefs: input.prefs, notice: null } }))
  const owner = createHealthLocationOwner({
    activeVault: async () => vault,
    get: async (input) => ({
      ok: true,
      data: { prefs: { ...defaultHealthLocationPrefs(), restore: input.restore ?? { type: 'list' } }, notice: null }
    }),
    save
  })
  await owner.hydrate(undefined, () => true)
  const key = owner.scrollKey()
  owner.captureScroll(key, 830)
  const restore = { type: 'source' as const, ref: { vaultId: 'v', entityType: 'note' as const, entityId: 'n' } }
  await owner.hydrate({ restore }, () => true)
  expect(owner.getSnapshot().session.scroll).toEqual({ key, top: 830 })
  owner.update({ restore: { type: 'list' }, mode: 'advanced' })
  await owner.flush()
  expect(owner.getSnapshot().session.scroll?.top).toBe(830)
  expect(JSON.stringify(save.mock.calls)).not.toContain('830')
  owner.updateSession({ sourceCursors: [undefined, 'next'] })
  expect(owner.getSnapshot().session.scroll).toBeNull()
  owner.captureScroll(key, 900) // late old DOM event cannot reinstall scroll
  expect(owner.getSnapshot().session.scroll).toBeNull()
  for (const patch of [{ search: 'new' }, { scope: { type: 'all-accessible' as const } }, { issueCursors: [undefined, 'next'] }]) {
    owner.captureScroll(owner.scrollKey(), 830)
    owner.updateSession(patch)
    expect(owner.getSnapshot().session.scroll).toBeNull()
  }
  owner.captureScroll(owner.scrollKey(), 830)
  owner.update({ filters: { status: ['failed'] } })
  expect(owner.getSnapshot().session.scroll).toBeNull()
  owner.captureScroll(owner.scrollKey(), 830)
  const beforeRefresh = owner.scrollKey()
  owner.resetPages()
  owner.captureScroll(beforeRefresh, 900)
  expect(owner.getSnapshot().session.scroll).toBeNull()
  owner.captureScroll(owner.scrollKey(), 830)
  owner.invalidateSession()
  expect(owner.getSnapshot().session.scroll).toBeNull()
  owner.captureScroll(owner.scrollKey(), 830)
  vault = 'other'
  await owner.hydrate(undefined, () => true)
  expect(owner.getSnapshot().session.scroll).toBeNull()
})

it('applies a gate destination and its tab atomically and restores both when a failed preference write is discarded', async () => {
  const { createSettingsTransition } = await import('../../lib/settingsTransition')
  const { persistHealthLocationChange } = await import('./location')
  const oldTarget = { ref: null, manifestId: 'old' },
    target = { ref: null, manifestId: 'requested' }
  const owner = createHealthLocationOwner({
    activeVault: async () => 'v',
    get: async () => result(),
    save: async () => {
      throw new Error('disk unavailable')
    }
  })
  const transition = createSettingsTransition()
  transition.register('health', owner)
  await owner.hydrate(undefined, () => true)
  owner.updateSession({ gateTarget: oldTarget })
  const observed: { tab: string; target: unknown }[] = []
  owner.subscribe(() => {
    const value = owner.getSnapshot()
    observed.push({ tab: value.prefs.tab, target: value.session.gateTarget })
  })
  expect(await persistHealthLocationChange(owner, transition, { tab: 'evaluation' }, { gateTarget: target })).toBe(false)
  expect(observed.filter((value) => value.tab === 'evaluation').every((value) => value.target === target)).toBe(true)
  expect(await transition.discard()).toBe(true)
  expect(owner.getSnapshot()).toMatchObject({ prefs: { tab: 'overview' }, session: { gateTarget: oldTarget } })
})

it('does not restore an obsolete transient destination over a later same-vault authority owner', async () => {
  const { createSettingsTransition } = await import('../../lib/settingsTransition')
  const { persistHealthLocationChange } = await import('./location')
  const owner = createHealthLocationOwner({
    activeVault: async () => 'v',
    get: async () => result(),
    save: async () => {
      throw new Error('disk unavailable')
    }
  })
  const transition = createSettingsTransition()
  transition.register('health', owner)
  await owner.hydrate(undefined, () => true)
  await persistHealthLocationChange(owner, transition, { tab: 'evaluation' }, { gateTarget: { ref: null, manifestId: 'requested' } })
  owner.invalidateSession()
  const replacement = { ref: null, manifestId: 'newly-authorized' }
  owner.updateSession({ gateTarget: replacement })
  expect(await transition.discard()).toBe(false)
  expect(owner.getSnapshot().session.gateTarget).toEqual(replacement)
})

it('keeps manual calibration drafts off disk, retains harmless refreshes and clears them when scope or authority changes', async () => {
  const { emptyJudgeStudyForm, emptyJudgeHumanReviewForm } = await import('./judgeCalibrationForms')
  let vault = 'v'
  const save = vi.fn(async (input) => ({ ok: true as const, data: { prefs: input.prefs, notice: null } }))
  const owner = createHealthLocationOwner({ activeVault: async () => vault, get: async () => result(), save })
  await owner.hydrate(undefined, () => true)
  const drafts = {
    judgeStudyDrafts: { study: { ...emptyJudgeStudyForm(), basis: 'PRIVATE_PARTITION_BASIS' } },
    judgeHumanReviewDrafts: { review: { ...emptyJudgeHumanReviewForm(), basis: 'PRIVATE_BLIND_REVIEW' } }
  }
  const cleared = () => {
    expect(owner.getSnapshot().session.judgeStudyDrafts).toEqual({})
    expect(owner.getSnapshot().session.judgeHumanReviewDrafts).toEqual({})
  }
  owner.updateSession(drafts)
  owner.update({ mode: 'advanced' })
  await owner.flush()
  expect(JSON.stringify(save.mock.calls)).not.toMatch(
    /PRIVATE_PARTITION_BASIS|PRIVATE_BLIND_REVIEW|judgeStudyDrafts|judgeHumanReviewDrafts/
  )
  owner.resetPages()
  expect(owner.getSnapshot().session.judgeHumanReviewDrafts).toEqual(drafts.judgeHumanReviewDrafts)
  owner.updateSession({ scope: { type: 'all-accessible' } })
  cleared()
  owner.updateSession({ scope: { type: 'current' }, ...drafts })
  cleared()
  owner.updateSession(drafts)
  owner.update({ tab: 'evaluation' }, { scope: { type: 'vault', vaultId: 'v' } })
  cleared()
  owner.updateSession(drafts)
  owner.invalidateSession()
  cleared()
  owner.updateSession(drafts)
  vault = 'another'
  await owner.hydrate(undefined, () => true)
  cleared()
})

it('erases blind-review drafts when rehydration itself reports a restricted target', async () => {
  const { emptyJudgeHumanReviewForm } = await import('./judgeCalibrationForms')
  let restricted = false
  const owner = createHealthLocationOwner({
    activeVault: async () => 'v',
    get: async () => ({ ok: true, data: { prefs: defaultHealthLocationPrefs(), notice: restricted ? 'target_restricted' : null } }),
    save: async () => result()
  })
  await owner.hydrate(undefined, () => true)
  owner.updateSession({ judgeHumanReviewDrafts: { old: { ...emptyJudgeHumanReviewForm(), basis: 'PRIVATE_HUMAN_REVIEW' } } })
  restricted = true
  await owner.hydrate(undefined, () => true)
  expect(owner.getSnapshot().session.judgeHumanReviewDrafts).toEqual({})
})

it('keeps independent attribution drafts out of saved preferences and clears them on scope, authority or restricted-target changes', async () => {
  let restricted = false
  const save = vi.fn(async (input) => ({ ok: true as const, data: { prefs: input.prefs, notice: null } })),
    owner = createHealthLocationOwner({
      activeVault: async () => 'v',
      get: async () => ({ ok: true, data: { prefs: defaultHealthLocationPrefs(), notice: restricted ? 'target_restricted' : null } }),
      save
    }),
    drafts = {
      result: {
        evalRunId: 'run',
        resultId: 'result',
        category: 'unknown' as const,
        note: 'PRIVATE_ATTRIBUTION_NOTE',
        expectedVersion: 0,
        retained: false
      }
    }
  await owner.hydrate(undefined, () => true)
  owner.updateSession({ evaluationAttributionDrafts: drafts })
  owner.update({ mode: 'advanced' })
  await owner.flush()
  expect(JSON.stringify(save.mock.calls)).not.toMatch(/PRIVATE_ATTRIBUTION_NOTE|evaluationAttributionDrafts/)
  owner.resetPages()
  expect(owner.getSnapshot().session.evaluationAttributionDrafts).toEqual(drafts)
  owner.updateSession({ scope: { type: 'all-accessible' } })
  expect(owner.getSnapshot().session.evaluationAttributionDrafts).toEqual({})
  owner.updateSession({ scope: { type: 'current' } })
  owner.updateSession({ evaluationAttributionDrafts: drafts })
  owner.invalidateSession()
  expect(owner.getSnapshot().session.evaluationAttributionDrafts).toEqual({})
  owner.updateSession({ evaluationAttributionDrafts: drafts })
  restricted = true
  await owner.hydrate(undefined, () => true)
  expect(owner.getSnapshot().session.evaluationAttributionDrafts).toEqual({})
})
