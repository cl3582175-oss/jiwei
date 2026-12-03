import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { settingsTransition } from '../lib/settingsTransition'
import { useApp } from './app'
import { healthLocation } from '../features/knowledgeHealth/location'
import { manualDraftSnapshotHash } from '../features/knowledgeHealth/manualDraftSession'

// This navigation host contains no manual form bodies. Keep the protected
// draft API complete, and refuse rather than pretend to persist any new body.
const readEmptyManualDrafts = async ({ vaultId }: { vaultId: string }) => ({
  ok: true as const,
  data: { vaultId, entries: [], unavailableCount: 0 }
})
const saveEmptyManualDrafts = async ({ vaultId, entries }: { vaultId: string; entries: unknown[] }) => {
  if (entries.length) throw new Error('UNEXPECTED_MANUAL_BODY_IN_NAVIGATION_HOST')
  return { ok: true as const, data: { vaultId, snapshotHash: await manualDraftSnapshotHash([]), saved: [] } }
}
let unregister: (() => void) | undefined
beforeEach(() => {
  healthLocation.invalidateSession()
  vi.stubGlobal('window', { dispatchEvent: () => true })
  settingsTransition.continueEditing()
  useApp.setState({ settingsOpen: true, settingsTab: 'me', view: 'today', modelSetupOpen: false })
})
afterEach(() => {
  unregister?.()
  unregister = undefined
  settingsTransition.continueEditing()
  vi.unstubAllGlobals()
})
it('protects an already retained health session form after its page owner has unmounted', async () => {
  const { healthLocation } = await import('../features/knowledgeHealth/location')
  vi.stubGlobal('window', {
    jiwei: {
      vaults: { list: async () => [{ id: 'owner', active: true }] },
      knowledgeHealth: {
        getLocationPrefs: async () => ({
          ok: true,
          data: { prefs: (await import('@shared/knowledgeHealth')).defaultHealthLocationPrefs(), notice: null }
        }),
        readManualDrafts: readEmptyManualDrafts,
        saveManualDrafts: saveEmptyManualDrafts
      }
    }
  })
  await healthLocation.hydrate(undefined, () => true)
  const body = { type: 'other' as const, note: 'RETAINED HUMAN FEEDBACK', evidenceRefs: [], retained: true }
  healthLocation.updateSession({ feedbackDrafts: { message: body } })
  const generation = healthLocation.getSnapshot().authorityGeneration
  let commits = 0
  const leave = () =>
    settingsTransition.request(
      'actual-session-exit',
      () => {
        commits++
        healthLocation.invalidateSession()
      },
      { sessionRetention: 'end' }
    )
  expect(await leave()).toBe(false)
  expect(await settingsTransition.retainManualDraft()).toBe(false)
  expect(healthLocation.getSnapshot().session.feedbackDrafts.message).toEqual(body)
  expect(healthLocation.getSnapshot().authorityGeneration).toBe(generation)
  expect(commits).toBe(0)
  const discarded = await settingsTransition.discard()
  expect(discarded, String(settingsTransition.getSnapshot().error)).toBe(true)
  expect(commits).toBe(1)
  expect(healthLocation.getSnapshot().session.feedbackDrafts).toEqual({})
})

it('T061 opens an answer only after the Settings barrier and keeps conversation/citation targets out of durable preferences', async () => {
  const { healthLocation } = await import('../features/knowledgeHealth/location')
  const reads = vi.fn(async () => ({ ok: true, data: { messageId: 'm', conversationId: 'c', state: 'partial' } }))
  const saves = vi.fn(async ({ prefs }) => ({ ok: true, data: { prefs, notice: null } }))
  vi.stubGlobal('window', {
    jiwei: {
      vaults: { list: async () => [{ id: 'v', active: true }] },
      knowledgeHealth: {
        answerEvidence: reads,
        readManualDrafts: readEmptyManualDrafts,
        saveManualDrafts: saveEmptyManualDrafts,
        getLocationPrefs: async () => ({
          ok: true,
          data: { prefs: (await import('@shared/knowledgeHealth')).defaultHealthLocationPrefs(), notice: null }
        }),
        saveLocationPrefs: saves
      }
    }
  })
  await healthLocation.hydrate(undefined, () => true)
  let fail = true
  unregister = settingsTransition.register('before-answer', {
    dirty: () => fail,
    flush: async () => {
      if (fail) throw new Error('SAVE')
    }
  })
  const target = {
    tab: 'knowledge-health' as const,
    location: { tab: 'evidence' as const },
    answerTarget: { messageId: 'm', conversationId: 'c', citationNo: 7 }
  }
  expect(await useApp.getState().openSettings(target)).toBe(false)
  expect(reads).not.toHaveBeenCalled()
  fail = false
  expect(await settingsTransition.retry()).toBe(true)
  expect(healthLocation.getSnapshot().session.answerTarget).toEqual({ ...target.answerTarget, vaultId: 'v' })
  expect(healthLocation.getSnapshot().prefs.tab).toBe('evidence')
  expect(JSON.stringify(saves.mock.calls)).not.toContain('conversationId')
  expect(JSON.stringify(saves.mock.calls)).not.toContain('citationNo')
  healthLocation.invalidateSession()
})

it('opens an explicitly owned registered foreign answer without substituting an active-vault answer with the same ID', async () => {
  const { healthLocation } = await import('../features/knowledgeHealth/location')
  healthLocation.invalidateSession()
  const reads = vi.fn(async ({ vaultId }: { vaultId: string }) => ({
      ok: true,
      data: {
        messageId: 'same-message',
        conversationId: vaultId === 'foreign' ? 'foreign-conversation' : 'active-conversation',
        state: 'available',
        answer: 'Actual scoped answer'
      }
    })),
    get = vi.fn(async () => ({
      ok: true,
      data: { prefs: (await import('@shared/knowledgeHealth')).defaultHealthLocationPrefs(), notice: null }
    })),
    saves = vi.fn(async ({ prefs }) => ({ ok: true, data: { prefs, notice: null } }))
  vi.stubGlobal('window', {
    jiwei: {
      vaults: {
        list: async () => [
          { id: 'active', active: true },
          { id: 'foreign', active: false }
        ]
      },
      knowledgeHealth: {
        answerEvidence: reads,
        readManualDrafts: readEmptyManualDrafts,
        saveManualDrafts: saveEmptyManualDrafts,
        getLocationPrefs: get,
        saveLocationPrefs: saves
      }
    }
  })
  await healthLocation.hydrate(undefined, () => true)
  const answerTarget = { vaultId: 'foreign', messageId: 'same-message', conversationId: 'foreign-conversation', citationNo: 3 }
  expect(await useApp.getState().openSettings({ tab: 'knowledge-health', location: { tab: 'evidence' }, answerTarget })).toBe(true)
  expect(reads).toHaveBeenLastCalledWith({ vaultId: 'foreign', messageId: 'same-message' })
  expect(healthLocation.getSnapshot()).toMatchObject({
    vaultId: 'active',
    session: { scope: { type: 'vault', vaultId: 'foreign' }, answerTarget }
  })
  expect(JSON.stringify(saves.mock.calls)).not.toMatch(/foreign-conversation|same-message|citationNo/)
  healthLocation.invalidateSession()
})

it.each(
  (['answer-read', 'preferences-hydration', 'hydration-publication'] as const).flatMap((phase) =>
    (['scope', 'authority', 'scope-roundtrip'] as const).map((change) => ({ phase, change }))
  )
)('retires a foreign answer intent after $change changes during $phase', async ({ phase, change }) => {
  const { defaultHealthLocationPrefs } = await import('@shared/knowledgeHealth')
  let navigating = false,
    release!: () => void,
    entered!: () => void
  const paused = new Promise<void>((resolve) => {
      release = resolve
    }),
    started = new Promise<void>((resolve) => {
      entered = resolve
    }),
    wait = async () => {
      entered()
      await paused
    }
  vi.stubGlobal('window', {
    jiwei: {
      vaults: {
        list: async () => [
          { id: 'active', active: true },
          { id: 'foreign', active: false }
        ]
      },
      knowledgeHealth: {
        answerEvidence: async () => {
          if (phase === 'answer-read') await wait()
          return {
            ok: true,
            data: {
              messageId: 'same-message',
              conversationId: 'foreign-conversation',
              state: 'available',
              messageStatus: 'done',
              answer: 'Foreign answer must not revive a retired route',
              runId: null,
              supportState: 'unverified',
              citations: [],
              bundles: [],
              assessment: null,
              readingInspection: null,
              evidence: [],
              ledger: null,
              attempts: [],
              reasonCodes: [],
              feedback: [],
              coverage: []
            }
          }
        },
        readManualDrafts: readEmptyManualDrafts,
        saveManualDrafts: saveEmptyManualDrafts,
        getLocationPrefs: async () => {
          if (navigating && phase === 'preferences-hydration') await wait()
          return { ok: true, data: { prefs: defaultHealthLocationPrefs(), notice: null } }
        },
        saveLocationPrefs: async ({ prefs }: { prefs: import('@shared/knowledgeHealth').HealthLocationPrefs }) => ({
          ok: true,
          data: { prefs, notice: null }
        })
      }
    }
  })
  await healthLocation.hydrate(undefined, () => true)
  healthLocation.updateSession({ scope: { type: 'all-accessible' } })
  const changeOwner = () => {
    if (change === 'authority') healthLocation.invalidateSession()
    else {
      healthLocation.updateSession({ scope: { type: 'current' } })
      if (change === 'scope-roundtrip') healthLocation.updateSession({ scope: { type: 'all-accessible' } })
    }
  }
  let published = false
  const stop = healthLocation.subscribe(() => {
    if (phase === 'hydration-publication' && navigating && !published && healthLocation.getSnapshot().prefs.tab === 'evidence') {
      published = true
      changeOwner()
    }
  })
  navigating = true
  const navigation = useApp.getState().openSettings({
    tab: 'knowledge-health',
    location: { tab: 'evidence' },
    answerTarget: { vaultId: 'foreign', messageId: 'same-message', conversationId: 'foreign-conversation', citationNo: null }
  })
  if (phase !== 'hydration-publication') {
    await started
    changeOwner()
    release()
  }
  const success = await navigation
  stop()
  expect(success).toBe(false)
  expect(healthLocation.getSnapshot().session.answerTarget).toBeNull()
  expect(healthLocation.getSnapshot().session.scope).toEqual({ type: change === 'scope-roundtrip' ? 'all-accessible' : 'current' })
  expect(useApp.getState().settingsTab).toBe('me')
})

it('T061 rejects a mismatched answer owner without installing a Settings destination', async () => {
  vi.stubGlobal('window', {
    jiwei: {
      vaults: { list: async () => [{ id: 'v', active: true }] },
      knowledgeHealth: { answerEvidence: async () => ({ ok: true, data: { messageId: 'm', conversationId: 'wrong' } }) }
    }
  })
  useApp.setState({ settingsOpen: false, settingsTab: 'general' })
  expect(
    await useApp.getState().openSettings({
      tab: 'knowledge-health',
      location: { tab: 'evidence' },
      answerTarget: { messageId: 'm', conversationId: 'c', citationNo: null }
    })
  ).toBe(false)
  expect(useApp.getState()).toMatchObject({ settingsOpen: false, settingsTab: 'general' })
})

it('T061 returning to the exact answer waits for pending saves and rechecks the message and vault', async () => {
  const { healthLocation } = await import('../features/knowledgeHealth/location')
  vi.stubGlobal('window', {
    jiwei: {
      vaults: { list: async () => [{ id: 'v', active: true }] },
      knowledgeHealth: {
        readManualDrafts: readEmptyManualDrafts,
        saveManualDrafts: saveEmptyManualDrafts,
        getLocationPrefs: async () => ({
          ok: true,
          data: { prefs: (await import('@shared/knowledgeHealth')).defaultHealthLocationPrefs(), notice: null }
        }),
        answerEvidence: async () => ({ ok: true, data: { messageId: 'm', conversationId: 'c', state: 'available' } })
      }
    }
  })
  await healthLocation.hydrate(undefined, () => true)
  let fail = true
  unregister = settingsTransition.register('before-return', {
    dirty: () => fail,
    flush: async () => {
      if (fail) throw new Error('SAVE')
    }
  })
  useApp.setState({ settingsOpen: true, settingsTab: 'knowledge-health', view: 'today' })
  expect(await useApp.getState().returnToAnswer({ vaultId: 'v', messageId: 'm', conversationId: 'c' })).toBe(false)
  expect(useApp.getState()).toMatchObject({ settingsOpen: true, view: 'today' })
  fail = false
  expect(await settingsTransition.retry()).toBe(true)
  expect(useApp.getState()).toMatchObject({ settingsOpen: false, view: 'chat', conversationId: 'c', chatMessageId: 'm' })
  healthLocation.invalidateSession()
})

it('T061 allows an exact answer return when harmless health progress refreshes while its owner is rechecked', async () => {
  const { healthLocation } = await import('../features/knowledgeHealth/location')
  vi.stubGlobal('window', {
    jiwei: {
      vaults: { list: async () => [{ id: 'v', active: true }] },
      knowledgeHealth: {
        readManualDrafts: readEmptyManualDrafts,
        saveManualDrafts: saveEmptyManualDrafts,
        getLocationPrefs: async () => ({
          ok: true,
          data: {
            prefs: (await import('@shared/knowledgeHealth')).defaultHealthLocationPrefs(),
            notice: null
          }
        }),
        answerEvidence: async () => {
          healthLocation.resetPages()
          return { ok: true, data: { messageId: 'm', conversationId: 'c', state: 'available' } }
        }
      }
    }
  })
  await healthLocation.hydrate(undefined, () => true)
  useApp.setState({ settingsOpen: true, settingsTab: 'knowledge-health', view: 'today' })
  expect(await useApp.getState().returnToAnswer({ vaultId: 'v', messageId: 'm', conversationId: 'c' })).toBe(true)
  expect(useApp.getState()).toMatchObject({ settingsOpen: false, view: 'chat', conversationId: 'c', chatMessageId: 'm' })
  healthLocation.invalidateSession()
})

it('T061 still rejects an answer return if authority changes during its owner recheck', async () => {
  const { healthLocation } = await import('../features/knowledgeHealth/location')
  vi.stubGlobal('window', {
    jiwei: {
      vaults: { list: async () => [{ id: 'v', active: true }] },
      knowledgeHealth: {
        readManualDrafts: readEmptyManualDrafts,
        saveManualDrafts: saveEmptyManualDrafts,
        getLocationPrefs: async () => ({
          ok: true,
          data: {
            prefs: (await import('@shared/knowledgeHealth')).defaultHealthLocationPrefs(),
            notice: null
          }
        }),
        answerEvidence: async () => {
          healthLocation.invalidateSession()
          return { ok: true, data: { messageId: 'm', conversationId: 'c', state: 'available' } }
        }
      }
    }
  })
  await healthLocation.hydrate(undefined, () => true)
  useApp.setState({ settingsOpen: true, settingsTab: 'knowledge-health', view: 'today' })
  expect(await useApp.getState().returnToAnswer({ vaultId: 'v', messageId: 'm', conversationId: 'c' })).toBe(false)
  expect(useApp.getState()).toMatchObject({ settingsOpen: true, view: 'today' })
  healthLocation.invalidateSession()
})

describe('settings store leave entries', () => {
  it('does not directly close settings before the registered save finishes', async () => {
    let release!: () => void
    unregister = settingsTransition.register('test', {
      dirty: () => true,
      flush: () =>
        new Promise<void>((resolve) => {
          release = resolve
        })
    })
    const closed = useApp.getState().setSettingsOpen(false)
    expect(useApp.getState().settingsOpen).toBe(true)
    while (!release) await Promise.resolve()
    release()
    await closed
    expect(useApp.getState().settingsOpen).toBe(false)
  })

  it('keeps settings and the current route on a failed usage navigation, then retries the same destination', async () => {
    let fail = true
    unregister = settingsTransition.register('test', {
      dirty: () => true,
      flush: async () => {
        if (fail) throw new Error('offline')
      }
    })
    await useApp.getState().openUsage()
    expect(useApp.getState()).toMatchObject({ settingsOpen: true, settingsTab: 'me', view: 'today' })
    fail = false
    await settingsTransition.retry()
    expect(useApp.getState()).toMatchObject({ settingsOpen: false, view: 'usage' })
  })

  it('waits before external settings-tab and model-setup requests can replace a dirty group', async () => {
    unregister = settingsTransition.register('test', { dirty: () => true, validate: () => 'invalid draft', flush: async () => {} })
    await useApp.getState().openSettings('ai')
    expect(useApp.getState()).toMatchObject({ settingsOpen: true, settingsTab: 'me', modelSetupOpen: false })
    await useApp.getState().openModelSetup()
    expect(useApp.getState()).toMatchObject({ settingsOpen: true, settingsTab: 'me', modelSetupOpen: false })
    unregister()
    unregister = undefined
    await settingsTransition.retry()
    expect(useApp.getState()).toMatchObject({ settingsOpen: false, modelSetupOpen: true })
  })

  it('routes ordinary navigation through the same barrier', async () => {
    unregister = settingsTransition.register('test', { dirty: () => true, validate: () => 'invalid', flush: async () => {} })
    useApp.getState().setView('notes')
    await Promise.resolve()
    await Promise.resolve()
    expect(useApp.getState()).toMatchObject({ settingsOpen: true, view: 'today' })
  })
})

it('late health hydration cannot reopen a closed dialog or override a newer settings destination', async () => {
  let release!: () => void
  const get = vi.fn(async () => {
    await new Promise<void>((resolve) => {
      release = resolve
    })
    return {
      ok: true,
      data: {
        prefs: {
          tab: 'parsing',
          mode: 'advanced',
          filters: {},
          columnLayout: { source: 40, structure: 30, chunks: 30 },
          restore: { type: 'list' }
        },
        notice: null
      }
    }
  })
  vi.stubGlobal('window', {
    jiwei: {
      vaults: { list: async () => [{ id: 'v', active: true }] },
      knowledgeHealth: { getLocationPrefs: get, readManualDrafts: readEmptyManualDrafts, saveManualDrafts: saveEmptyManualDrafts }
    }
  })
  useApp.setState({ settingsOpen: false, settingsTab: 'general' })
  const opening = useApp.getState().openSettings('knowledge-health')
  while (!release) await Promise.resolve()
  const close = useApp.getState().setSettingsOpen(false)
  release()
  await Promise.all([opening, close])
  expect(useApp.getState().settingsOpen).toBe(false)
  const reopen = useApp.getState().openSettings('knowledge-health')
  const previous = release
  while (release === previous) await Promise.resolve()
  const ai = useApp.getState().openSettings('ai')
  expect(useApp.getState().settingsOpen).toBe(false)
  release()
  await Promise.all([reopen, ai])
  expect(useApp.getState()).toMatchObject({ settingsOpen: true, settingsTab: 'ai' })
})

it('opens a clean closed legacy destination synchronously for menu-to-dialog first-ready focus', async () => {
  useApp.setState({ settingsOpen: false, settingsTab: 'about' })
  const opening = useApp.getState().openSettings('search')
  // Menu selection and Dialog mount must share the same event turn.
  expect(useApp.getState()).toMatchObject({ settingsOpen: true, settingsTab: 'search' })
  expect(await opening).toBe(true)
})

it('does not bypass retained registered dirty fields when a legacy entry starts closed', async () => {
  useApp.setState({ settingsOpen: false, settingsTab: 'about' })
  let fail = true
  unregister = settingsTransition.register('retained-draft', {
    dirty: () => true,
    flush: async () => {
      if (fail) throw new Error('save failed')
    }
  })
  expect(await useApp.getState().openSettings('search')).toBe(false)
  expect(useApp.getState()).toMatchObject({ settingsOpen: false, settingsTab: 'about' })
  fail = false
  expect(await settingsTransition.retry()).toBe(true)
  expect(useApp.getState()).toMatchObject({ settingsOpen: true, settingsTab: 'search' })
})

it('does not synchronously bypass a failed transition intent even after its field becomes clean', async () => {
  useApp.setState({ settingsOpen: false, settingsTab: 'about' })
  let dirty = true
  unregister = settingsTransition.register('failed-owner', {
    dirty: () => dirty,
    flush: async () => {
      if (dirty) throw new Error('save failed')
    }
  })
  expect(await useApp.getState().openSettings('ai')).toBe(false)
  dirty = false
  const opening = useApp.getState().openSettings('search')
  expect(useApp.getState()).toMatchObject({ settingsOpen: false, settingsTab: 'about' })
  expect(await opening).toBe(true)
  expect(useApp.getState()).toMatchObject({ settingsOpen: true, settingsTab: 'search' })
})

it.each(['source', 'note'] as const)(
  'health %s navigation waits for save, revalidates and returns through Settings without serializing search',
  async (entityType) => {
    const { healthLocation } = await import('../features/knowledgeHealth/location')
    const { defaultHealthLocationPrefs } = await import('@shared/knowledgeHealth')
    const ref = { vaultId: 'health-vault', entityType, entityId: 'same-id' }
    const prefs = { ...defaultHealthLocationPrefs(), filters: { format: ['pdf'] }, restore: { type: 'source' as const, ref } }
    let fail = true
    const detail = vi.fn(async () => ({ ok: true, data: { ref } }))
    vi.stubGlobal('window', {
      dispatchEvent: () => true,
      jiwei: {
        vaults: { list: async () => [{ active: true, id: ref.vaultId }] },
        knowledgeHealth: {
          sourceDetail: detail,
          readManualDrafts: readEmptyManualDrafts,
          saveManualDrafts: saveEmptyManualDrafts,
          getLocationPrefs: async () => ({ ok: true, data: { prefs, notice: null } }),
          saveLocationPrefs: async (input: { prefs: import('@shared/knowledgeHealth').HealthLocationPrefs }) => ({
            ok: true,
            data: { prefs: input.prefs, notice: null }
          })
        }
      }
    })
    await healthLocation.hydrate(undefined, () => true)
    healthLocation.updateSession({ search: 'session-only body', sourceCursors: [undefined, 'cursor'] })
    unregister = settingsTransition.register('health-save-test', {
      dirty: () => true,
      flush: async () => {
        if (fail) throw new Error('disk')
      }
    })
    useApp.setState({ settingsOpen: true, settingsTab: 'knowledge-health', sourceId: null, noteId: null, healthReturn: null })
    expect(await useApp.getState().openHealthObject(ref, { type: 'current' })).toBe(false)
    expect(useApp.getState().settingsOpen).toBe(true)
    expect(detail).not.toHaveBeenCalled()
    fail = false
    expect(await settingsTransition.retry()).toBe(true)
    expect(useApp.getState()).toMatchObject({
      settingsOpen: false,
      view: 'notes',
      [entityType === 'note' ? 'noteId' : 'sourceId']: ref.entityId
    })
    expect(JSON.stringify(useApp.getState().healthReturn)).not.toContain('session-only body')
    expect(JSON.stringify(useApp.getState().history)).not.toContain('session-only body')
    expect(await useApp.getState().returnToHealth()).toBe(true)
    expect(useApp.getState()).toMatchObject({ settingsOpen: true, settingsTab: 'knowledge-health', healthReturn: null })
    expect(healthLocation.getSnapshot().session.search).toBe('session-only body')
    expect(healthLocation.getSnapshot().prefs).toMatchObject({ filters: { format: ['pdf'] }, restore: { ref } })
    expect(await useApp.getState().openHealthObject(ref, { type: 'all-accessible' })).toBe(false)
    expect(await useApp.getState().openHealthObject({ ...ref, vaultId: 'cloned-other-vault' }, { type: 'current' })).toBe(false)
    // Leave global location owner clean for following store tests.
    healthLocation.invalidateSession()
  }
)

it('does not apply a late health source jump after a newer Settings intent', async () => {
  const { healthLocation } = await import('../features/knowledgeHealth/location')
  const { defaultHealthLocationPrefs } = await import('@shared/knowledgeHealth')
  let resolve!: (value: unknown) => void
  vi.stubGlobal('window', {
    dispatchEvent: () => true,
    jiwei: {
      vaults: { list: async () => [{ active: true, id: 'v' }] },
      knowledgeHealth: {
        sourceDetail: () =>
          new Promise((done) => {
            resolve = done
          }),
        readManualDrafts: readEmptyManualDrafts,
        saveManualDrafts: saveEmptyManualDrafts,
        getLocationPrefs: async () => ({ ok: true, data: { prefs: defaultHealthLocationPrefs(), notice: null } })
      }
    }
  })
  await healthLocation.hydrate(undefined, () => true)
  useApp.setState({ settingsOpen: true, settingsTab: 'knowledge-health', sourceId: null, noteId: null })
  const jumping = useApp.getState().openHealthObject({ vaultId: 'v', entityType: 'source', entityId: 'late' }, { type: 'current' })
  while (!resolve) await Promise.resolve()
  const newer = useApp.getState().openSettings('about')
  resolve({ ok: true, data: {} })
  await jumping
  await newer
  expect(useApp.getState()).toMatchObject({ settingsOpen: true, settingsTab: 'about', sourceId: null })
})

it('health return captures the saved owner after explicit discard, never reviving discarded filters', async () => {
  const { healthLocation } = await import('../features/knowledgeHealth/location')
  const { defaultHealthLocationPrefs } = await import('@shared/knowledgeHealth')
  const saved = defaultHealthLocationPrefs()
  const writes: unknown[] = []
  let fail = false
  vi.stubGlobal('window', {
    dispatchEvent: () => true,
    jiwei: {
      vaults: { list: async () => [{ active: true, id: 'v' }] },
      knowledgeHealth: {
        sourceDetail: async () => ({ ok: true, data: {} }),
        readManualDrafts: readEmptyManualDrafts,
        saveManualDrafts: saveEmptyManualDrafts,
        getLocationPrefs: async () => ({ ok: true, data: { prefs: saved, notice: null } }),
        saveLocationPrefs: async (input: { prefs: import('@shared/knowledgeHealth').HealthLocationPrefs }) => {
          writes.push(input)
          if (fail) throw new Error('disk')
          return { ok: true, data: { prefs: input.prefs, notice: null } }
        }
      }
    }
  })
  await healthLocation.hydrate(undefined, () => true)
  healthLocation.update({ filters: { format: ['pdf'] } })
  fail = true
  useApp.setState({ settingsOpen: true, settingsTab: 'knowledge-health', healthReturn: null })
  expect(await useApp.getState().openHealthObject({ vaultId: 'v', entityType: 'source', entityId: 's' }, { type: 'current' })).toBe(false)
  const before = writes.length
  expect(await settingsTransition.discard()).toBe(true)
  expect(writes).toHaveLength(before)
  expect(useApp.getState().healthReturn?.location.filters).toEqual({})
  fail = false
  expect(await useApp.getState().returnToHealth()).toBe(true)
  expect(healthLocation.getSnapshot().prefs.filters).toEqual({})
  expect(writes.slice(before).every((write) => !JSON.stringify(write).includes('pdf'))).toBe(true)
})

it('rejects a health jump invalidated while its final current-vault read is pending', async () => {
  const { healthLocation } = await import('../features/knowledgeHealth/location')
  const { defaultHealthLocationPrefs } = await import('@shared/knowledgeHealth')
  let calls = 0
  let resolve!: (value: { active: boolean; id: string }[]) => void
  vi.stubGlobal('window', {
    dispatchEvent: () => true,
    jiwei: {
      vaults: {
        list: async () => {
          calls++
          if (calls === 4)
            return new Promise((done) => {
              resolve = done
            })
          return [{ active: true, id: 'v' }]
        }
      },
      knowledgeHealth: {
        sourceDetail: async () => ({ ok: true, data: {} }),
        readManualDrafts: readEmptyManualDrafts,
        saveManualDrafts: saveEmptyManualDrafts,
        getLocationPrefs: async () => ({ ok: true, data: { prefs: defaultHealthLocationPrefs(), notice: null } })
      }
    }
  })
  await healthLocation.hydrate(undefined, () => true)
  useApp.setState({ settingsOpen: true, settingsTab: 'knowledge-health', sourceId: null, healthReturn: null })
  const jumping = useApp.getState().openHealthObject({ vaultId: 'v', entityType: 'source', entityId: 'revoked' }, { type: 'current' })
  while (!resolve) await Promise.resolve()
  healthLocation.invalidateSession()
  resolve([{ active: true, id: 'v' }])
  expect(await jumping).toBe(false)
  expect(useApp.getState()).toMatchObject({ settingsOpen: true, sourceId: null, healthReturn: null })
})
it.each(['retry', 'discard'] as const)('retires a failed health return target when %s commits that same intent', async (recovery) => {
  const { healthLocation } = await import('../features/knowledgeHealth/location')
  const { defaultHealthLocationPrefs } = await import('@shared/knowledgeHealth')
  const saved = defaultHealthLocationPrefs()
  let fail = true
  vi.stubGlobal('window', {
    dispatchEvent: () => true,
    jiwei: {
      vaults: { list: async () => [{ active: true, id: 'v' }] },
      knowledgeHealth: {
        readManualDrafts: readEmptyManualDrafts,
        saveManualDrafts: saveEmptyManualDrafts,
        getLocationPrefs: async () => ({ ok: true, data: { prefs: saved, notice: null } }),
        saveLocationPrefs: async (input: { prefs: import('@shared/knowledgeHealth').HealthLocationPrefs }) => {
          if (fail) throw new Error('disk')
          return { ok: true, data: { prefs: input.prefs, notice: null } }
        }
      }
    }
  })
  await healthLocation.hydrate(undefined, () => true)
  const target = {
    vaultId: 'v',
    ref: { vaultId: 'v', entityType: 'source' as const, entityId: 's' },
    location: { ...saved, filters: { format: ['pdf'] } }
  }
  useApp.setState({ settingsOpen: false, settingsTab: 'knowledge-health', healthReturn: target })
  expect(await useApp.getState().returnToHealth()).toBe(false)
  expect(useApp.getState().healthReturn).toBe(target)
  if (recovery === 'retry') fail = false
  expect(await settingsTransition[recovery]()).toBe(true)
  expect(useApp.getState()).toMatchObject({ settingsOpen: true, healthReturn: null })
  expect(healthLocation.getSnapshot().prefs.filters).toEqual(recovery === 'retry' ? { format: ['pdf'] } : {})
})

it.each(['unregistered', 'owner-changed', 'authority-changed'] as const)(
  'refuses an explicit foreign answer when its %s boundary fails instead of falling back to an active same-ID message',
  async (failure) => {
    const { healthLocation } = await import('../features/knowledgeHealth/location')
    healthLocation.invalidateSession()
    let reads = 0
    const answerEvidence = vi.fn(async (_input: { vaultId: string; messageId: string }) => {
      reads++
      if (failure === 'authority-changed' && reads === 2) healthLocation.invalidateSession()
      return {
        ok: true,
        data: {
          messageId: 'same-message',
          conversationId: failure === 'owner-changed' && reads === 2 ? 'another-owner' : 'foreign-owner',
          state: 'available',
          answer: 'Scoped answer'
        }
      }
    })
    vi.stubGlobal('window', {
      jiwei: {
        vaults: {
          list: async () => [{ id: 'active', active: true }, ...(failure === 'unregistered' ? [] : [{ id: 'foreign', active: false }])]
        },
        knowledgeHealth: {
          answerEvidence,
          readManualDrafts: readEmptyManualDrafts,
          saveManualDrafts: saveEmptyManualDrafts,
          getLocationPrefs: async () => ({
            ok: true,
            data: { prefs: (await import('@shared/knowledgeHealth')).defaultHealthLocationPrefs(), notice: null }
          }),
          saveLocationPrefs: async ({ prefs }: { prefs: import('@shared/knowledgeHealth').HealthLocationPrefs }) => ({
            ok: true,
            data: { prefs, notice: null }
          })
        }
      }
    })
    await healthLocation.hydrate(undefined, () => true)
    expect(
      await useApp.getState().openSettings({
        tab: 'knowledge-health',
        location: { tab: 'evidence' },
        answerTarget: { vaultId: 'foreign', messageId: 'same-message', conversationId: 'foreign-owner', citationNo: null }
      })
    ).toBe(false)
    expect(healthLocation.getSnapshot().session.answerTarget).toBeNull()
    expect(useApp.getState().settingsTab).toBe('me')
    if (failure === 'unregistered') expect(answerEvidence).not.toHaveBeenCalled()
    else expect(answerEvidence.mock.calls.every(([request]) => request.vaultId === 'foreign')).toBe(true)
    healthLocation.invalidateSession()
  }
)
