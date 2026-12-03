import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { parseHTML } from 'linkedom'
import { settingsTransition } from '@/lib/settingsTransition'
import { initialDuplicateDraft, type DuplicateDraftSnapshot } from './duplicateDraft'
import type { DuplicateGroupsApi, DuplicateGroupsProps } from './DuplicateGroups'
import type { DuplicateMembersPage, DuplicatePreview } from '@shared/knowledgeDuplicates'
vi.mock('react-i18next', async () => {
  const { healthTranslationFixture } = await import('./translationFixture')
  return healthTranslationFixture('en')
})
const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`
const label = (n: number) => ({
  memberId: id(n),
  role: 'unassigned' as const,
  version: { state: 'unknown' as const, reasonCode: 'NOT_REVIEWED' },
  condition: { state: 'unknown' as const, reasonCode: 'NOT_REVIEWED' },
  effectiveTime: { state: 'unknown' as const, reasonCode: 'NOT_REVIEWED' }
})
const unit = (n: number) => ({
  selection: {
    ref: { vaultId: 'vault', entityType: 'source' as const, entityId: 'actual-' + n },
    revisionId: id(10 + n),
    chunkId: id(20 + n)
  },
  unitId: id(30 + n),
  ordinal: n,
  sourceTitle: '<script>Actual source ' + n + '</script>',
  kind: 'paragraph',
  origin: 'machine' as const,
  textLength: 5,
  preview: 'Body.',
  previewComplete: true,
  comparisonExtent: 'selected_unit_text_only' as const
})
const page = (cursor: string | null, nextCursor: string | null) => ({ cursor, nextCursor, pageSize: 10, returned: 1, byteLimited: false })
const members = (n: number): DuplicateMembersPage => ({
  groupId: id(40),
  state: 'available',
  version: 0,
  members: [
    {
      memberId: id(n),
      unit: unit(n),
      label: label(n),
      preferred: false,
      nativeRefCount: 1,
      primaryNativeRef: null,
      contextRelationCount: 0
    }
  ],
  page: page(n === 1 ? null : 'members-2', n === 1 ? 'members-2' : null),
  reasonCodes: []
})
const draft = (): DuplicateDraftSnapshot => ({
  ...initialDuplicateDraft('vault', 'owner'),
  selections: [unit(1).selection, unit(2).selection],
  reviews: [
    {
      groupId: id(40),
      expectedVersion: 0,
      review: {
        decision: 'duplicate',
        labels: [
          {
            ...label(1),
            role: 'template',
            version: { state: 'known', text: 'Human v3', origin: 'human' },
            condition: { state: 'known', text: 'Country A only', origin: 'human' }
          },
          label(2)
        ],
        note: 'Preserve my complete human explanation',
        preferredMemberId: id(1),
        keepAllReferences: true
      }
    }
  ],
  dirty: true
})
const ready = (): DuplicatePreview => ({
  state: 'ready',
  previewToken: id(50),
  expiresAt: Date.now() + 600000,
  action: 'create_groups',
  groups: [],
  groupId: null,
  expectedVersion: 0,
  before: null,
  after: null,
  requiresConfirmation: true,
  reasonCodes: []
})
let root: Root,
  container: HTMLElement,
  client: QueryClient,
  api: DuplicateGroupsApi,
  listeners: Map<string, Set<() => void>>,
  Component: (typeof import('./DuplicateGroups'))['DuplicateGroups']
beforeEach(async () => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.document)
  vi.stubGlobal('HTMLElement', dom.window.HTMLElement)
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Object.defineProperty(dom.window, 'platform', { configurable: true, value: { os: 'darwin' } })
  Object.defineProperty(dom.window.HTMLTextAreaElement.prototype, 'defaultValue', {
    configurable: true,
    get() {
      return this.textContent ?? ''
    },
    set(v: string) {
      this.textContent = v
    }
  })
  Object.defineProperty(dom.window.HTMLInputElement.prototype, 'checked', {
    configurable: true,
    get() {
      return this.hasAttribute('checked')
    },
    set(v: boolean) {
      if (v) this.setAttribute('checked', '')
      else this.removeAttribute('checked')
    }
  })
  listeners = new Map()
  Object.assign(dom.window, {
    jiweiEvents: {
      on: (event: string, fn: () => void) => {
        let set = listeners.get(event)
        if (!set) {
          set = new Set()
          listeners.set(event, set)
        }
        set.add(fn)
        return () => set!.delete(fn)
      }
    },
    jiwei: { knowledgeHealth: { loadParsingWorkspace: vi.fn() } }
  })
  api = {
    readDuplicateGroups: vi.fn<DuplicateGroupsApi['readDuplicateGroups']>(async () => ({
      ok: true,
      data: {
        vaultId: 'vault',
        items: [
          {
            groupId: id(40),
            state: 'available',
            version: 0,
            kind: 'exact',
            algorithm: {
              method: 'exact-bytes-v1',
              threshold: null,
              grouping: 'identical_unit_bytes',
              semanticSupport: 'unverified',
              pairwiseScore: null
            },
            memberCount: 2,
            decision: 'unreviewed',
            preferredMemberId: null,
            latestEventId: null,
            reasonCodes: []
          }
        ],
        page: page(null, null),
        reasonCodes: []
      }
    })),
    readDuplicateGroupMembers: vi.fn<DuplicateGroupsApi['readDuplicateGroupMembers']>(async (input) => ({
      ok: true,
      data: members(input.cursor ? 2 : 1)
    })),
    readDuplicateReviewHistory: vi.fn<DuplicateGroupsApi['readDuplicateReviewHistory']>(async () => ({
      ok: true,
      data: { groupId: id(40), state: 'available', version: 0, events: [], page: { ...page(null, null), returned: 0 }, reasonCodes: [] }
    })),
    readDuplicateUnits: vi.fn<DuplicateGroupsApi['readDuplicateUnits']>(),
    readDuplicateUnitText: vi.fn<DuplicateGroupsApi['readDuplicateUnitText']>(),
    previewDuplicateReview: vi.fn<DuplicateGroupsApi['previewDuplicateReview']>(async () => ({ ok: true, data: ready() })),
    confirmDuplicateReview: vi.fn<DuplicateGroupsApi['confirmDuplicateReview']>(async () => ({
      ok: false,
      error: { code: 'INTERNAL', message: 'Controlled retryable transport failure', retryable: true }
    }))
  }
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  container = dom.document.getElementById('root') as unknown as HTMLElement
  root = createRoot(container)
  Component = (await import('./DuplicateGroups')).DuplicateGroups
})
afterEach(async () => {
  settingsTransition.continueEditing()
  await act(async () => root.unmount())
  client.clear()
  vi.unstubAllGlobals()
})
const props = (extra: Partial<DuplicateGroupsProps> = {}): DuplicateGroupsProps => ({
  vaultId: 'vault',
  ownerKey: 'owner',
  writable: true,
  sourceOptions: [],
  api,
  initialDraft: draft(),
  ...extra
})
async function mount(input: DuplicateGroupsProps, key = 'owner') {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client }, createElement(Component, { ...input, key })))
    await new Promise((resolve) => setTimeout(resolve, 10))
  })
  await settle()
}
const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 15))
  })
const click = async (selector: string) => {
  const element = container.querySelector(selector)
  expect(element).not.toBeNull()
  await act(async () => {
    element!.dispatchEvent(new window.Event('click', { bubbles: true }))
  })
  await settle()
}
it('shows a recorded version label and opens its exact stored revision for comparison', async () => {
  const selected = unit(1),
    source = { ref: selected.selection.ref, title: 'Actual comparison source' },
    revisionId = selected.selection.revisionId
  vi.mocked(window.jiwei.knowledgeHealth.loadParsingWorkspace).mockResolvedValue({
    ok: true,
    data: {
      ref: source.ref,
      activeRevisionId: revisionId,
      revisions: {
        items: [
          {
            revisionId,
            parentRevisionId: null,
            origin: 'machine',
            sourceEpoch: 1,
            current: true,
            createdAt: Date.UTC(2024, 0, 15, 12),
            draft: null,
            parentDraft: null
          }
        ],
        nextCursor: null,
        total: { state: 'known', value: 1 }
      }
    }
  })
  vi.mocked(api.readDuplicateUnits).mockResolvedValue({
    ok: true,
    data: { vaultId: 'vault', ref: source.ref, revisionId, items: [selected], page: page(null, null), reasonCodes: [] }
  })
  await mount(props({ sourceOptions: [source], initialDraft: undefined }))
  const select = async (name: string, value: string) => {
    const control = container.querySelector<HTMLSelectElement>(`[aria-label="${name}"]`)!
    await act(async () => {
      ;[...control.querySelectorAll('option')].find((option) => option.value === value)!.selected = true
      control.dispatchEvent(new window.Event('change', { bubbles: true }))
    })
    await settle()
  }
  await select('Duplicate source', JSON.stringify(['vault', 'source', source.ref.entityId]))
  const oldId = container.querySelector(`[aria-label="Duplicate revision"] option[value="${revisionId}"]`)!
  expect(oldId.textContent).toContain('Automatic version')
  expect(oldId.textContent).toContain('2024')
  expect(oldId.textContent).toContain('Current version')
  expect(oldId.textContent).not.toContain(revisionId)
  await select('Duplicate revision', revisionId)
  expect(api.readDuplicateUnits).toHaveBeenCalledExactlyOnceWith({ vaultId: 'vault', ref: source.ref, revisionId, pageSize: 10 })
  expect(container.textContent).toContain(selected.sourceTitle)
  expect(container.textContent).not.toContain(revisionId)
})

it('preserves off-page human annotations and preferred source and sends the complete review to preview only', async () => {
  await mount(props())
  await click('[aria-label="Expand group 1"]')
  expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toContain('complete human explanation')
  expect(container.textContent).toContain('<script>Actual source 1</script>')
  expect(container.querySelector('script')).toBeNull()
  await click('[aria-label="Next duplicate members"]')
  expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toContain('complete human explanation')
  await click('[data-testid="duplicate-review-preview"]')
  expect(api.previewDuplicateReview).toHaveBeenCalledWith({
    vaultId: 'vault',
    action: { action: 'review_group', groupId: id(40), expectedVersion: 0, review: draft().reviews[0].review }
  })
  expect(api.confirmDuplicateReview).not.toHaveBeenCalled()
})
it('shows the authorized location of an off-page preferred source in review preview and history', async () => {
  const { sourceTitle, ordinal } = unit(2),
    location = { sourceTitle, ordinal },
    state = { ...draft().reviews[0].review, preferredMemberId: id(2) },
    historyEvent = {
      id: id(70),
      version: 1,
      actor: 'test-user',
      kind: 'review' as const,
      createdAt: 1,
      undoOf: null,
      state: 'available' as const,
      review: state,
      preferredUnit: location,
      reasonCodes: []
    },
    preview = {
      ...ready(),
      action: 'review_group' as const,
      groupId: id(40),
      before: state,
      after: state,
      reviewMembers: [
        { memberId: id(1), sourceTitle: unit(1).sourceTitle, ordinal: unit(1).ordinal },
        { memberId: id(2), ...location }
      ]
    }
  vi.mocked(api.readDuplicateGroupMembers).mockResolvedValue({ ok: true, data: { ...members(1), version: 1 } })
  vi.mocked(api.readDuplicateReviewHistory).mockResolvedValue({
    ok: true,
    data: {
      groupId: id(40),
      state: 'available',
      version: 1,
      events: [historyEvent],
      page: page(null, null),
      reasonCodes: []
    }
  })
  vi.mocked(api.previewDuplicateReview).mockResolvedValue({ ok: true, data: preview })
  await mount(props({ initialDraft: { ...draft(), reviews: [{ groupId: id(40), expectedVersion: 1, review: state }] } }))
  await click('[aria-label="Expand group 1"]')
  expect(container.textContent).not.toContain(sourceTitle)
  await click('[data-testid="duplicate-review-preview"]')
  const previewText = container.querySelector('[data-testid="duplicate-preview"]')!.textContent
  expect(previewText).toContain(`Preferred source: ${sourceTitle} · Unit 3`)
  expect(previewText).not.toContain(id(2))
  const historyButton = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Toggle history')!
  await act(async () => historyButton.dispatchEvent(new window.Event('click', { bubbles: true })))
  await settle()
  const historyText = container.querySelector('ol')!.textContent
  expect(historyText).toContain(`Preferred source: ${sourceTitle} · Unit 3`)
  expect(historyText).not.toContain(id(2))
  expect(historyText).not.toContain(historyEvent.actor)
  expect(api.readDuplicateGroupMembers).toHaveBeenCalledExactlyOnceWith({ vaultId: 'vault', groupId: id(40), pageSize: 10 })
})
it('requires a distinct confirmation and keeps the idempotency key stable when retrying the same preview', async () => {
  await mount(props())
  expect(api.previewDuplicateReview).not.toHaveBeenCalled()
  expect(api.confirmDuplicateReview).not.toHaveBeenCalled()
  await click('[data-testid="duplicate-create-preview"]')
  expect(container.querySelector('[data-testid="duplicate-preview"]')).not.toBeNull()
  expect(api.confirmDuplicateReview).not.toHaveBeenCalled()
  await click('[data-testid="duplicate-confirm"]')
  await click('[data-testid="duplicate-confirm"]')
  const calls = vi.mocked(api.confirmDuplicateReview).mock.calls
  expect(calls).toHaveLength(2)
  expect(calls[0]).toEqual(calls[1])
  expect(calls[0][0]).toMatchObject({ vaultId: 'vault', previewToken: id(50), idempotencyKey: expect.any(String) })
})
it('retires sensitive forms on fresh permission denial and does not resurrect the discarded human snapshot', async () => {
  const changes = vi.fn()
  await mount(props({ onDraftChange: changes }))
  await click('[aria-label="Expand group 1"]')
  expect(
    (
      container.querySelector(
        `[aria-label="Version annotation (blank means unknown) · ${unit(1).sourceTitle} · Unit 2"]`
      ) as HTMLInputElement
    ).value
  ).toBe('Human v3')
  vi.mocked(api.readDuplicateGroupMembers).mockResolvedValue({
    ok: false,
    error: { code: 'RESTRICTED', message: 'Controlled authority loss', retryable: false }
  })
  await act(async () => {
    for (const fn of listeners.get('knowledge:invalidated') ?? []) fn()
  })
  await settle()
  await settle()
  expect(container.querySelector('textarea')).toBeNull()
  expect(container.textContent).not.toContain('Country A only')
  expect(container.querySelector('[data-testid="duplicate-preview"]')).toBeNull()
  const last = changes.mock.calls.at(-1)![0] as DuplicateDraftSnapshot
  expect(last.selections).toEqual([])
  expect(last.reviews).toEqual([])
  vi.mocked(api.readDuplicateGroupMembers).mockImplementation(async (input) => ({ ok: true, data: members(input.cursor ? 2 : 1) }))
  await act(async () => {
    for (const fn of listeners.get('knowledge:invalidated') ?? []) fn()
  })
  await settle()
  await settle()
  expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('')
  expect(container.textContent).not.toContain('Country A only')
})
it('flushes the complete manual snapshot before retaining a session and suppresses a preview resolved after owner unmount', async () => {
  const change = vi.fn(),
    retain = vi.fn(async () => {
      expect(change.mock.calls.at(-1)![0]).toEqual(draft())
    })
  await mount(props({ onDraftChange: change, onRetainDraft: retain }))
  const destination = vi.fn()
  expect(await settingsTransition.request('controlled-leave', destination)).toBe(false)
  expect(settingsTransition.getSnapshot().manualDecision).toBe(true)
  expect(await settingsTransition.retainManualDraft()).toBe(true)
  expect(retain).toHaveBeenCalledOnce()
  expect(destination).toHaveBeenCalledOnce()
  let resolve!: (value: { ok: true; data: DuplicatePreview }) => void
  vi.mocked(api.previewDuplicateReview).mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done
      })
  )
  await click('[data-testid="duplicate-create-preview"]')
  await mount(props({ ownerKey: 'new-owner', initialDraft: initialDuplicateDraft('vault', 'new-owner') }), 'new-owner')
  await act(async () => resolve({ ok: true, data: ready() }))
  await settle()
  expect(container.querySelector('[data-testid="duplicate-preview"]')).toBeNull()
  expect(api.confirmDuplicateReview).not.toHaveBeenCalled()
})

it('keeps a conflicting old human draft until explicit discard, then rehydrates the current full annotation', async () => {
  const currentReview = { ...draft().reviews[0].review, note: 'Current committed review from another window' }
  vi.mocked(api.readDuplicateGroupMembers).mockImplementation(async (input) => ({
    ok: true,
    data: { ...members(input.cursor ? 2 : 1), version: 1 }
  }))
  vi.mocked(api.readDuplicateReviewHistory).mockResolvedValue({
    ok: true,
    data: {
      groupId: id(40),
      state: 'available',
      version: 1,
      events: [
        {
          id: id(70),
          version: 1,
          actor: 'another window',
          kind: 'review',
          createdAt: 1,
          undoOf: null,
          state: 'available',
          review: currentReview,
          reasonCodes: []
        }
      ],
      page: page(null, null),
      reasonCodes: []
    }
  })
  await mount(props())
  await click('[aria-label="Expand group 1"]')
  expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe(draft().reviews[0].review.note)
  expect(container.textContent).toContain('newer review')
  const discard = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === 'Discard this old draft and read current state'
  )!
  await act(async () => discard.dispatchEvent(new window.Event('click', { bubbles: true })))
  await settle()
  await settle()
  expect(container.querySelector('textarea')).not.toBeNull()
  expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe(currentReview.note)
  expect(container.textContent).not.toContain('newer review')
})
