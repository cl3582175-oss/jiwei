import { subscribeKnowledgeCache } from '@/lib/knowledgeCache'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { parseHTML } from 'linkedom'
import {
  defaultHealthLocationPrefs,
  type HealthLocationPrefs,
  type HealthSourceRow,
  type RepresentationView
} from '@shared/knowledgeHealth'
import type { HistoryPage, LineagePage } from '@shared/knowledgeGovernance'
import type { SourceIR, SourceSpanRef } from '@shared/ragCore'
import {
  ManualDraftReceiptSchema,
  ManualDraftsViewSchema,
  SaveManualDraftsInputSchema,
  manualDraftKey
} from '@shared/knowledgeManualDrafts'
import { healthLocation } from './location'
import { settingsTransition } from '@/lib/settingsTransition'
import { initialDuplicateDraft } from './duplicateDraft'
import { useApp } from '@/store/app'

vi.mock('./useHealthText', () => ({ useHealthText: () => (key: string) => key }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'en' }, t: (key: string) => key }) }))
// These are native-text lifecycle tests. No PDF renderer is invoked or certified.
vi.mock('../workspace/PdfReadingSurface', () => ({ openPdfReadingSurface: vi.fn() }))
const fixture = vi.hoisted(() => ({
  lineage: vi.fn(),
  history: vi.fn(),
  detail: vi.fn(),
  load: vi.fn(),
  release: vi.fn(),
  duplicateGroups: vi.fn(),
  duplicateUnits: vi.fn(),
  duplicateMembers: vi.fn(),
  duplicateHistory: vi.fn(),
  duplicatePreview: vi.fn(),
  duplicateConfirm: vi.fn(),
  events: new Map<string, Set<(payload?: unknown) => void>>()
}))
const id = (value: number) => `00000000-0000-7000-8000-${String(value).padStart(12, '0')}`,
  ref = { vaultId: 'vault', entityType: 'source' as const, entityId: 'source' },
  hash = 'a'.repeat(64),
  capabilities = {
    parse: { status: 'supported' as const },
    preview: { status: 'supported' as const },
    locate: { status: 'supported' as const },
    edit: { status: 'unavailable' as const, reasonCode: 'READ_ONLY_VIEW' }
  }
const row: HealthSourceRow = {
  ref,
  title: 'Actual source title',
  format: 'text',
  sourceKind: 'text',
  privacy: 'ai_allowed',
  capabilities,
  stages: [],
  status: 'unknown',
  issueCount: { state: 'unknown', value: null, reasonCode: 'NOT_CHECKED' },
  checkedAt: { state: 'unknown', value: null, reasonCode: 'NOT_CHECKED' }
}
const lineage: LineagePage = {
  subject: { target: { type: 'source', ref }, visibility: 'available', reasonCode: null },
  coverage: { state: 'partial', reasonCodes: ['GOVERNANCE_HISTORY_COMPLETENESS_NOT_ESTABLISHED'] },
  items: [
    {
      id: 'actual-edge',
      from: { type: 'revision', ref, revisionId: id(1) },
      to: { type: 'run', vaultId: 'vault', runId: id(2) },
      relation: 'retrieved_in',
      basis: 'system',
      validation: 'verified',
      visibility: 'available',
      reasonCode: null,
      provenance: [{ table: 'rag_candidates', id: id(3) }]
    }
  ],
  nextCursor: 'actual-main-cursor',
  total: { state: 'unknown', value: null, reasonCode: 'GOVERNANCE_HISTORY_COMPLETENESS_NOT_ESTABLISHED' }
}
const history: HistoryPage = { ...lineage, items: [], nextCursor: null }
const duplicatePage = (returned = 0) => ({ cursor: null, nextCursor: null, pageSize: 10, returned, byteLimited: false }),
  duplicateUnit = (n: number) => ({
    selection: { ref, revisionId: id(1), chunkId: id(60 + n) },
    unitId: id(70 + n),
    ordinal: n - 1,
    sourceTitle: row.title!,
    kind: 'paragraph',
    origin: 'machine' as const,
    textLength: 11,
    preview: `Kept unit ${n}`,
    previewComplete: true,
    comparisonExtent: 'selected_unit_text_only' as const
  }),
  duplicateLabel = (n: number) => ({
    memberId: id(80 + n),
    role: 'unassigned' as const,
    version: { state: 'unknown' as const, reasonCode: 'NOT_REVIEWED' },
    condition: { state: 'unknown' as const, reasonCode: 'NOT_REVIEWED' },
    effectiveTime: { state: 'unknown' as const, reasonCode: 'NOT_REVIEWED' }
  }),
  duplicateCard = {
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
function view(revisionId: string, text: string): RepresentationView {
  const span: SourceSpanRef = {
      rootRef: ref,
      sourceSnapshotHash: hash,
      revisionId,
      unitId: id(10),
      view: 'machine',
      location: { kind: 'native', recordId: 'segment', revisionId, precision: 'unit', validationStatus: 'verified' }
    },
    ir: SourceIR = {
      rootRef: ref,
      snapshotHash: hash,
      parserProfileId: id(11),
      artifactHash: hash,
      formatFamily: 'text',
      capabilities,
      nodes: [{ id: id(10), parentId: null, order: 0, kind: 'paragraph', nativeRefs: [span], text }],
      sourceMaps: [],
      contentInventory: {
        unit: 'unit',
        expected: { state: 'known', value: [span] },
        basis: 'ENGINEERING_COMPONENT_INPUT',
        represented: { spans: [span] },
        lexicalIndexed: { spans: [] },
        vectorIndexed: { spans: [] },
        explicitlyExcluded: { spans: [] },
        unavailable: { spans: [] },
        unknown: { spans: [] }
      },
      issues: []
    }
  return {
    ref,
    revisionId,
    identity: { kind: 'immutable_revision', revisionId, snapshotHash: hash },
    previewId: `preview-${revisionId}`,
    reading: {
      title: 'Actual source title',
      format: 'text',
      rows: [{ id: id(10), kind: 'paragraph', text, location: span.location }],
      original: { state: 'unavailable', reasonCode: 'NO_ORIGINAL' }
    },
    view: 'chunks',
    state: 'available',
    capabilities,
    precision: 'unit',
    units: { items: [], nextCursor: null, total: { state: 'known', value: 0 } },
    projections: [],
    sourceIR: ir,
    coverage: [ir.contentInventory],
    reasonCode: null
  }
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
let root: Root, client: QueryClient, container: HTMLElement
beforeEach(async () => {
  notifyManager.setNotifyFunction((callback) => {
    void act(callback)
  })
  const dom = parseHTML('<html><body><div id="root"></div></body></html>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.document)
  vi.stubGlobal('navigator', dom.window.navigator)
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Object.defineProperty(dom.window, 'platform', { configurable: true, value: { os: 'darwin' } })
  Object.defineProperty(dom.window.HTMLTextAreaElement.prototype, 'defaultValue', {
    configurable: true,
    get() {
      return this.textContent ?? ''
    },
    set(value: string) {
      this.textContent = value
    }
  })
  Object.defineProperty(dom.window.HTMLInputElement.prototype, 'checked', {
    configurable: true,
    get() {
      return this.hasAttribute('checked')
    },
    set(value: boolean) {
      if (value) this.setAttribute('checked', '')
      else this.removeAttribute('checked')
    }
  })
  settingsTransition.continueEditing()
  useApp.setState({ settingsOpen: true, settingsTab: 'knowledge-health' })
  fixture.events.clear()
  fixture.lineage.mockImplementation(async (input) => ({
    ok: true,
    data: input.cursor ? { ...lineage, items: [], nextCursor: null } : lineage
  }))
  fixture.history.mockResolvedValue({ ok: true, data: history })
  fixture.load.mockImplementation(async ({ revisionId }) => ({
    ok: true,
    data: view(revisionId, revisionId === id(1) ? 'Before text\nkept' : 'After text\nkept')
  }))
  fixture.release.mockResolvedValue({ ok: true, data: null })
  for (const mock of [
    fixture.duplicateGroups,
    fixture.duplicateUnits,
    fixture.duplicateMembers,
    fixture.duplicateHistory,
    fixture.duplicatePreview,
    fixture.duplicateConfirm
  ])
    mock.mockReset()
  fixture.duplicateGroups.mockResolvedValue({ ok: true, data: { vaultId: 'vault', items: [], page: duplicatePage(), reasonCodes: [] } })
  fixture.duplicateUnits.mockResolvedValue({
    ok: true,
    data: { vaultId: 'vault', ref, revisionId: id(1), items: [duplicateUnit(1), duplicateUnit(2)], page: duplicatePage(2), reasonCodes: [] }
  })
  fixture.duplicateMembers.mockResolvedValue({
    ok: true,
    data: {
      groupId: id(40),
      state: 'available',
      version: 0,
      members: [1, 2].map((n) => ({
        memberId: id(80 + n),
        unit: duplicateUnit(n),
        label: duplicateLabel(n),
        preferred: false,
        nativeRefCount: 0,
        primaryNativeRef: null,
        contextRelationCount: 0
      })),
      page: duplicatePage(2),
      reasonCodes: []
    }
  })
  fixture.duplicateHistory.mockResolvedValue({
    ok: true,
    data: { groupId: id(40), state: 'available', version: 0, events: [], page: duplicatePage(), reasonCodes: [] }
  })
  fixture.duplicatePreview.mockResolvedValue({
    ok: true,
    data: {
      state: 'ready',
      previewToken: id(90),
      expiresAt: Date.now() + 600000,
      action: 'create_groups',
      groups: [],
      groupId: null,
      expectedVersion: 0,
      before: null,
      after: null,
      requiresConfirmation: true,
      reasonCodes: []
    }
  })
  Object.defineProperty(dom.window, 'jiwei', {
    configurable: true,
    value: {
      vaults: { list: async () => [{ id: 'vault', active: true }] },
      knowledgeHealth: {
        readManualDrafts: async () => ({ ok: true, data: { vaultId: 'vault', entries: [], unavailableCount: 0 } }),
        getLocationPrefs: async () => ({
          ok: true,
          data: { prefs: { ...defaultHealthLocationPrefs(), tab: 'governance', restore: { type: 'source', ref } }, notice: null }
        }),
        saveLocationPrefs: async ({ prefs }: { prefs: HealthLocationPrefs }) => ({ ok: true, data: { prefs, notice: null } }),
        listSources: async () => ({
          ok: true,
          data: { items: [row], nextCursor: null, total: { state: 'known', value: 1 }, filterSnapshotId: 'source-snapshot' }
        }),
        lineage: fixture.lineage,
        history: fixture.history,
        governanceDetail: fixture.detail,
        loadRepresentation: fixture.load,
        releaseSourcePreview: fixture.release,
        verifySourcePreview: async () => ({ ok: true, data: null }),
        loadParsingWorkspace: async () => ({
          ok: true,
          data: {
            ref,
            activeRevisionId: id(1),
            revisions: {
              items: [
                {
                  revisionId: id(1),
                  parentRevisionId: null,
                  origin: 'machine',
                  sourceEpoch: 0,
                  current: true,
                  createdAt: 1,
                  draft: null,
                  parentDraft: null
                }
              ],
              nextCursor: null,
              total: { state: 'known', value: 1 }
            }
          }
        }),
        readDuplicateGroups: fixture.duplicateGroups,
        readDuplicateUnits: fixture.duplicateUnits,
        readDuplicateGroupMembers: fixture.duplicateMembers,
        readDuplicateReviewHistory: fixture.duplicateHistory,
        previewDuplicateReview: fixture.duplicatePreview,
        confirmDuplicateReview: fixture.duplicateConfirm
      }
    }
  })
  Object.defineProperty(dom.window, 'jiweiEvents', {
    configurable: true,
    value: {
      on: (event: string, listener: () => void) => {
        const listeners = fixture.events.get(event) ?? new Set()
        listeners.add(listener)
        fixture.events.set(event, listeners)
        return () => listeners.delete(listener)
      }
    }
  })
  await healthLocation.hydrate(undefined, () => true)
  healthLocation.updateSession({
    scope: { type: 'current' },
    governanceTarget: { ref },
    traceTarget: { messageId: 'unrelated', conversationId: 'unrelated-conversation' },
    answerTarget: { vaultId: 'vault', messageId: 'unrelated', conversationId: 'unrelated-conversation', citationNo: 99 }
  })
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  container = document.getElementById('root')!
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  client.clear()
  notifyManager.setNotifyFunction((callback) => callback())
  healthLocation.invalidateSession()
  vi.clearAllMocks()
  settingsTransition.continueEditing()
  vi.unstubAllGlobals()
})
const emit = (event: string, payload?: unknown) =>
  act(async () => {
    ;[...(fixture.events.get(event) ?? [])].forEach((listener) => listener(payload))
  })
const click = (selector: string) =>
  act(async () => container.querySelector(selector)!.dispatchEvent(new window.Event('click', { bubbles: true })))
const rendered = (check: () => void) =>
  vi.waitFor(async () => {
    await act(async () => {})
    check()
  })
async function renderTab() {
  const { GovernanceTab } = await import('./GovernanceTab')
  await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(GovernanceTab, { advanced: true }))))
  await rendered(() => expect(fixture.history).toHaveBeenCalled())
}
async function renderDiff(advanced = false) {
  const { RevisionDiff } = await import('./RevisionDiff')
  await act(async () =>
    root.render(
      createElement(RevisionDiff, { source: ref, before: { revisionId: id(1), at: 1 }, after: { revisionId: id(4), at: 4 }, advanced })
    )
  )
}
async function selectDuplicate(label: string, value: string) {
  await act(async () => {
    const select = container.querySelector<HTMLSelectElement>(`[aria-label="${label}"]`)!
    ;[...select.querySelectorAll('option')].find((option) => option.value === value)!.selected = true
    select.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
}
it('mounts duplicate governance only after the real parent entry and confirms explicitly selected actual units without remounting on its own notification', async () => {
  fixture.duplicateConfirm.mockImplementationOnce(async () => {
    fixture.duplicateGroups.mockResolvedValue({
      ok: true,
      data: { vaultId: 'vault', items: [duplicateCard], page: duplicatePage(1), reasonCodes: [] }
    })
    fixture.events.get('knowledgeHealth:changed')?.forEach((listener) => listener())
    await new Promise((resolve) => setTimeout(resolve, 0))
    return { ok: true, data: { auditId: id(91), changes: [{ groupId: id(40), version: 0, eventId: null }], createdAt: 1 } }
  })
  await renderTab()
  expect(fixture.duplicateGroups).not.toHaveBeenCalled()
  await click('[data-testid="duplicate-workspace-open"]')
  await rendered(() => expect(fixture.duplicateGroups).toHaveBeenCalledWith({ vaultId: 'vault', pageSize: 10 }))
  const workspace = container.querySelector('[data-testid="duplicate-groups"]')
  await selectDuplicate('Duplicate source', JSON.stringify([ref.vaultId, ref.entityType, ref.entityId]))
  await rendered(() => expect(container.querySelector(`[aria-label="Duplicate revision"] option[value="${id(1)}"]`)).not.toBeNull())
  await selectDuplicate('Duplicate revision', id(1))
  await rendered(() => expect(container.querySelector('[aria-label="Select unit 2"]')).not.toBeNull())
  expect(fixture.duplicateUnits).toHaveBeenCalledWith({ vaultId: 'vault', ref, revisionId: id(1), pageSize: 10 })
  for (const n of [1, 2])
    await act(async () => {
      const input = container.querySelector<HTMLInputElement>(`[aria-label="Select unit ${n}"]`)!
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'checked')!.set!.call(input, true)
      input.dispatchEvent(new window.Event('click', { bubbles: true }))
    })
  await click('[data-testid="duplicate-create-preview"]')
  await rendered(() => expect(container.querySelector('[data-testid="duplicate-preview"]')).not.toBeNull())
  expect(fixture.duplicatePreview).toHaveBeenCalledExactlyOnceWith({
    vaultId: 'vault',
    action: { action: 'create_groups', members: [duplicateUnit(1).selection, duplicateUnit(2).selection] }
  })
  expect(fixture.duplicateConfirm).not.toHaveBeenCalled()
  await click('[data-testid="duplicate-confirm"]')
  await rendered(() => expect(container.querySelector('[data-testid="duplicate-group"] button')).not.toBeNull())
  expect(fixture.duplicateConfirm).toHaveBeenCalledExactlyOnceWith({
    vaultId: 'vault',
    previewToken: id(90),
    idempotencyKey: expect.any(String)
  })
  expect(container.querySelector('[data-testid="duplicate-groups"]')).toBe(workspace)
  expect(container.querySelector('[data-testid="duplicate-preview"]')).toBeNull()
  expect(healthLocation.getSnapshot().session.duplicateReviewDrafts).toEqual({})
})
it('keeps the complete duplicate form on a protected save failure and restores the durable body after session teardown', async () => {
  // This is a controlled bridge boundary, not the Native Main store. Success
  // follows an actual byte snapshot; reads deserialize that stored snapshot.
  const stored = new Map<string, string>(),
    writes = { fail: false },
    digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex'),
    readManualDrafts = vi.fn(async ({ vaultId }: { vaultId: string }) => {
      if (vaultId !== 'vault') throw new Error('WRONG_VAULT')
      return {
        ok: true as const,
        data: ManualDraftsViewSchema.parse({ vaultId, entries: JSON.parse(stored.get(vaultId) ?? '[]'), unavailableCount: 0 })
      }
    }),
    saveManualDrafts = vi.fn(async (raw: unknown) => {
      const { vaultId, entries } = SaveManualDraftsInputSchema.parse(raw)
      if (vaultId !== 'vault') throw new Error('WRONG_VAULT')
      if (writes.fail) return { ok: false as const, error: { code: 'INTERNAL' as const, message: 'INTERNAL', retryable: false } }
      const snapshot = JSON.stringify(entries),
        data = ManualDraftReceiptSchema.parse({
          vaultId,
          snapshotHash: digest(entries),
          saved: entries.map((entry, at) => ({ id: id(200 + at), key: manualDraftKey(entry), contentHash: digest(entry) }))
        })
      stored.set(vaultId, snapshot)
      return { ok: true as const, data }
    })
  Object.assign(window.jiwei.knowledgeHealth, { readManualDrafts, saveManualDrafts })
  const state = healthLocation.getSnapshot(),
    owner = JSON.stringify([state.vaultId, state.authorityGeneration, state.session.scope]),
    value = {
      ...initialDuplicateDraft('vault', owner),
      selections: [duplicateUnit(1).selection, duplicateUnit(2).selection],
      dirty: true,
      reviews: [
        {
          groupId: id(40),
          expectedVersion: 0,
          review: {
            decision: 'duplicate' as const,
            labels: [duplicateLabel(1), duplicateLabel(2)],
            preferredMemberId: id(81),
            keepAllReferences: true as const,
            note: 'COMPLETE UNSUBMITTED HUMAN DUPLICATE NOTE'
          }
        }
      ]
    }
  fixture.duplicateGroups.mockResolvedValue({
    ok: true,
    data: { vaultId: 'vault', items: [duplicateCard], page: duplicatePage(1), reasonCodes: [] }
  })
  healthLocation.updateSession({ duplicateReviewDrafts: { [owner]: { value, retained: false } } })
  await renderTab()
  await click('[data-testid="duplicate-workspace-open"]')
  await rendered(() => expect(container.querySelector('[data-testid="duplicate-group"] button')).not.toBeNull())
  await click('[data-testid="duplicate-group"] button')
  await rendered(() =>
    expect(container.querySelector<HTMLTextAreaElement>('[aria-label="Duplicate review note"]')?.value).toBe(value.reviews[0].review.note)
  )
  await click('[data-testid="duplicate-workspace-open"]')
  expect(settingsTransition.getSnapshot().manualDecision).toBe(true)
  await act(async () => {
    const retained = await settingsTransition.retainManualDraft()
    expect(retained, String(settingsTransition.getSnapshot().error)).toBe(true)
  })
  expect(container.querySelector('[data-testid="duplicate-groups"]')).toBeNull()
  expect(healthLocation.getSnapshot().session.duplicateReviewDrafts?.[owner]).toEqual({ value, retained: true })
  const savedBytes = stored.get('vault')!,
    savedEntry = { kind: 'duplicate', value: { ...value, ownerKey: 'retained-manual-form' } }
  expect(JSON.parse(savedBytes)).toEqual([savedEntry])
  writes.fail = true
  let ended = false
  await act(async () =>
    expect(
      await settingsTransition.request(
        'duplicate-test-exit',
        () => {
          ended = true
          healthLocation.invalidateSession()
        },
        { sessionRetention: 'end' }
      )
    ).toBe(false)
  )
  expect(settingsTransition.getSnapshot().error).toEqual(new Error('MANUAL_DRAFT_SAVE_FAILED'))
  await act(async () => expect(await settingsTransition.retainManualDraft()).toBe(false))
  await act(async () => expect(await settingsTransition.retry()).toBe(false))
  expect(settingsTransition.getSnapshot().error).toEqual(new Error('MANUAL_DRAFT_SAVE_FAILED'))
  expect(ended).toBe(false)
  expect(healthLocation.getSnapshot().session.duplicateReviewDrafts?.[owner]?.value).toEqual(value)
  expect(stored.get('vault')).toBe(savedBytes)
  settingsTransition.continueEditing()
  await click('[data-testid="duplicate-workspace-open"]')
  await rendered(() => expect(container.querySelector('[data-testid="duplicate-group"] button')).not.toBeNull())
  await click('[data-testid="duplicate-group"] button')
  await rendered(() =>
    expect(container.querySelector<HTMLTextAreaElement>('[aria-label="Duplicate review note"]')?.value).toBe(value.reviews[0].review.note)
  )
  expect(healthLocation.getSnapshot().session.duplicateReviewDrafts?.[owner]?.value).toEqual(value)
  writes.fail = false
  await click('[data-testid="duplicate-workspace-open"]')
  expect(settingsTransition.getSnapshot().manualDecision).toBe(true)
  await act(async () => expect(await settingsTransition.retainManualDraft()).toBe(true))
  expect(container.querySelector('[data-testid="duplicate-groups"]')).toBeNull()
  await act(async () =>
    expect(
      await settingsTransition.request(
        'duplicate-test-durable-exit',
        () => {
          ended = true
          healthLocation.invalidateSession()
        },
        { sessionRetention: 'end' }
      )
    ).toBe(true)
  )
  expect(ended).toBe(true)
  expect(healthLocation.getSnapshot().session.duplicateReviewDrafts).toEqual({})
  expect(healthLocation.getSnapshot().session.pendingManualDrafts).toEqual([])
  await act(async () => {
    root.unmount()
    client.clear()
  })
  await healthLocation.hydrate(undefined, () => true)
  expect(readManualDrafts).toHaveBeenCalledExactlyOnceWith({ vaultId: 'vault' })
  expect(healthLocation.getSnapshot().session.pendingManualDrafts).toEqual([savedEntry])
  expect(healthLocation.getSnapshot().session.manualDraftNotice).toEqual({ restored: 1, unavailable: 0 })
  const restoredState = healthLocation.getSnapshot(),
    restoredOwner = JSON.stringify([restoredState.vaultId, restoredState.authorityGeneration, restoredState.session.scope])
  expect(restoredOwner).not.toBe(owner)
  root = createRoot(container)
  await renderTab()
  await click('[data-testid="duplicate-workspace-open"]')
  await rendered(() => expect(container.querySelector('[data-testid="duplicate-group"] button')).not.toBeNull())
  await click('[data-testid="duplicate-group"] button')
  await rendered(() =>
    expect(container.querySelector<HTMLTextAreaElement>('[aria-label="Duplicate review note"]')?.value).toBe(value.reviews[0].review.note)
  )
  expect(healthLocation.getSnapshot().session.duplicateReviewDrafts?.[restoredOwner]?.value).toEqual({ ...value, ownerKey: restoredOwner })
  expect(fixture.duplicatePreview).not.toHaveBeenCalled()
  expect(fixture.duplicateConfirm).not.toHaveBeenCalled()
})
it('retires duplicate discovery and its complete draft on an authority change and suppresses an old late page', async () => {
  const pending = deferred<unknown>()
  fixture.duplicateGroups.mockReturnValueOnce(pending.promise)
  await renderTab()
  await click('[data-testid="duplicate-workspace-open"]')
  await rendered(() => expect(fixture.duplicateGroups).toHaveBeenCalledOnce())
  await act(async () => {
    healthLocation.invalidateSession()
    fixture.events.get('knowledge:invalidated')?.forEach((listener) => listener())
  })
  await act(async () =>
    pending.resolve({ ok: true, data: { vaultId: 'vault', items: [duplicateCard], page: duplicatePage(1), reasonCodes: [] } })
  )
  expect(container.querySelector('[data-testid="duplicate-groups"]')).toBeNull()
  expect(healthLocation.getSnapshot().session.duplicateReviewDrafts).toEqual({})
  expect(fixture.duplicateConfirm).not.toHaveBeenCalled()
})
it('opens a complete session unit target through its actual revision reader and retains its native span identity', async () => {
  const span = view(id(1), 'Original unit text').sourceIR!.nodes[0].nativeRefs[0]
  healthLocation.updateSession({ governanceInspection: { type: 'unit', span } })
  await renderTab()
  await rendered(() => expect(container.querySelector<HTMLButtonElement>('[data-testid="governance-locate-unit"]')?.disabled).toBe(false))
  expect(fixture.load).toHaveBeenCalledWith(expect.objectContaining({ ref, revisionId: id(1) }))
  expect(healthLocation.getSnapshot().session.governanceInspection).toEqual({ type: 'unit', span })
  expect(container.textContent).toContain('Before text')
})
it('keeps the recorded unit control mounted during ordinary ingest publications and retires it on authority change', async () => {
  const span = view(id(1), 'Original unit text').sourceIR!.nodes[0].nativeRefs[0]
  healthLocation.updateSession({ governanceInspection: { type: 'unit', span } })
  const stop = subscribeKnowledgeCache(client, window.jiweiEvents, {
    onInvalidated: healthLocation.invalidateSession,
    onHealthChange: healthLocation.resetPages
  })
  try {
    await renderTab()
    const locate = () => container.querySelector<HTMLButtonElement>('[data-testid="governance-locate-unit"]')
    await rendered(() => expect(locate()?.disabled).toBe(false))
    const button = locate()
    const historyReads = fixture.history.mock.calls.length
    await emit('jobs:changed')
    await emit('knowledgeHealth:changed', { kind: 'ingest_publication', vaultId: ref.vaultId, ids: [id(51)], sequence: 1 })
    await emit('knowledgeHealth:changed', { kind: 'trend', vaultId: ref.vaultId, ids: [id(52)], sequence: 2 })
    await rendered(() => expect(fixture.history.mock.calls.length).toBeGreaterThan(historyReads))
    expect(locate()).toBe(button)
    expect(fixture.load).toHaveBeenCalledOnce()
    expect(fixture.release).not.toHaveBeenCalled()
    await emit('knowledge:invalidated')
    expect(locate()).toBeNull()
    expect(healthLocation.getSnapshot().session.governanceInspection).toBeNull()
    expect(fixture.release).toHaveBeenCalledOnce()
  } finally {
    stop()
  }
})

it('refuses a session inspection from another source or vault instead of reducing it to the selected source', async () => {
  healthLocation.updateSession({ governanceInspection: { type: 'revision', ref: { ...ref, vaultId: 'another' }, revisionId: id(1) } })
  await renderTab()
  expect(fixture.load).not.toHaveBeenCalled()
  expect(container.querySelector('[data-testid="governance-revision-viewer"]')).toBeNull()
  await act(async () =>
    healthLocation.updateSession({
      governanceInspection: { type: 'revision', ref: { ...ref, entityId: 'another-source' }, revisionId: id(1) }
    })
  )
  expect(fixture.load).not.toHaveBeenCalled()
  expect(container.querySelector('[data-testid="governance-revision-viewer"]')).toBeNull()
})
it('retires the complete session inspection on a fresh governance read error and does not reopen it after recovery', async () => {
  healthLocation.updateSession({ governanceInspection: { type: 'revision', ref, revisionId: id(1) } })
  await renderTab()
  await rendered(() => expect(container.querySelector('[data-testid="governance-revision-viewer"]')).not.toBeNull())
  fixture.lineage.mockResolvedValueOnce({ ok: false, error: { code: 'RESTRICTED', message: 'RESTRICTED' } })
  await emit('knowledgeHealth:changed')
  await rendered(() => {
    expect(container.querySelector('[data-testid="governance-revision-viewer"]')).toBeNull()
    expect(healthLocation.getSnapshot().session.governanceInspection).toBeNull()
  })
  const reads = fixture.load.mock.calls.length
  await emit('knowledgeHealth:changed')
  await rendered(() => expect(container.querySelector('[data-testid="governance-edge"]')).not.toBeNull())
  expect(fixture.load).toHaveBeenCalledTimes(reads)
  expect(container.querySelector('[data-testid="governance-revision-viewer"]')).toBeNull()
})

it('keeps independent server cursors and routes an actual retrieval run without an old conversation filter', async () => {
  await renderTab()
  await rendered(() => expect(container.querySelectorAll('[data-testid="governance-target"]')).toHaveLength(2))
  await act(async () =>
    container.querySelectorAll('[data-testid="governance-target"]')[1].dispatchEvent(new window.Event('click', { bubbles: true }))
  )
  expect(healthLocation.getSnapshot().prefs).toMatchObject({ tab: 'retrieval', restore: { type: 'run', runId: id(2) } })
  expect(healthLocation.getSnapshot().session.traceTarget).toBeNull()
  await click('[data-testid="governance-lineage-next"]')
  await rendered(() => expect(fixture.lineage).toHaveBeenLastCalledWith({ ref, cursor: 'actual-main-cursor' }))
  expect(fixture.history).toHaveBeenCalledTimes(1)
  expect(container.querySelector('[data-testid="governance-total"]')?.textContent).toBe('unknown')
})

it('routes a message citation through its actual scope identity without inventing a conversation or citation number', async () => {
  fixture.lineage.mockResolvedValue({
    ok: true,
    data: {
      ...lineage,
      items: [
        {
          ...lineage.items[0],
          to: { type: 'citation', vaultId: 'vault', citationEntryId: id(8), scopeType: 'message', scopeId: 'actual-message' }
        }
      ]
    }
  })
  await renderTab()
  await rendered(() => expect(container.querySelectorAll('[data-testid="governance-target"]')).toHaveLength(2))
  await act(async () =>
    container.querySelectorAll('[data-testid="governance-target"]')[1].dispatchEvent(new window.Event('click', { bubbles: true }))
  )
  expect(healthLocation.getSnapshot().prefs).toMatchObject({ tab: 'evidence', restore: { type: 'message', messageId: 'actual-message' } })
  expect(healthLocation.getSnapshot().session.answerTarget).toBeNull()
})

it('does not reinstall an obsolete identity page after a same-vault authority change', async () => {
  const pending = deferred<{ ok: true; data: LineagePage }>()
  fixture.lineage.mockImplementationOnce(() => pending.promise)
  await renderTab()
  fixture.lineage.mockResolvedValue({
    ok: true,
    data: {
      ...lineage,
      items: [],
      nextCursor: null,
      subject: { ...lineage.subject, visibility: 'restricted' },
      coverage: { state: 'restricted', reasonCodes: ['GOVERNANCE_BODY_RESTRICTED'] }
    }
  })
  await act(async () => healthLocation.invalidateSession())
  await emit('knowledge:invalidated')
  await act(async () => pending.resolve({ ok: true, data: lineage }))
  await rendered(() => expect(container.textContent).toContain('restricted'))
  expect(container.textContent).not.toContain(id(3))
  expect(container.querySelector('[data-testid="governance-target"]')).toBeNull()
})

it('compares only the exact immutable revisions and releases both native preview leases when closed', async () => {
  await renderDiff()
  expect(fixture.load).toHaveBeenCalledWith({ ref, revisionId: id(1), view: 'chunks' })
  expect(fixture.load).toHaveBeenCalledWith({ ref, revisionId: id(4), view: 'chunks' })
  expect(container.querySelector('[data-change="removed"]')?.textContent).toContain('Before text')
  expect(container.querySelector('[data-change="added"]')?.textContent).toContain('After text')
  expect(container.textContent).not.toContain(id(1))
  expect(container.textContent).not.toContain(id(4))
  await renderDiff(true)
  const technical = container.querySelector('details')!
  expect(technical.hasAttribute('open')).toBe(false)
  expect(technical.querySelector('div')?.textContent).toContain(id(1))
  expect(technical.querySelector('div')?.textContent).toContain(id(4))
  await act(async () => root.render(null))
  expect(fixture.release).toHaveBeenCalledWith({ previewId: `preview-${id(1)}` })
  expect(fixture.release).toHaveBeenCalledWith({ previewId: `preview-${id(4)}` })
})

it('rejects captured current content instead of substituting it for a historical revision', async () => {
  fixture.load.mockImplementation(async ({ revisionId }) => ({
    ok: true,
    data: { ...view(revisionId, 'CURRENT_SECRET'), identity: { kind: 'captured_current', captureId: id(9), snapshotHash: hash } }
  }))
  await renderDiff()
  expect(container.textContent).toContain('historicalBodyUnavailable')
  expect(container.textContent).not.toContain('HISTORICAL_BODY_UNAVAILABLE')
  await renderDiff(true)
  expect(container.textContent).toContain('HISTORICAL_BODY_UNAVAILABLE')
  expect(container.textContent).not.toContain('CURRENT_SECRET')
  expect(fixture.release).toHaveBeenCalledTimes(2)
})

it('clears loaded version bodies and releases late reads when authority is invalidated', async () => {
  await renderDiff()
  expect(container.textContent).toContain('Before text')
  await emit('knowledge:invalidated')
  expect(container.textContent).not.toContain('Before text')
  expect(container.textContent).not.toContain('After text')
  const pending = deferred<{ ok: true; data: RepresentationView }>()
  fixture.load.mockImplementation(() => pending.promise)
  await act(async () => root.render(null))
  await renderDiff(true)
  await emit('knowledge:invalidated')
  await act(async () => pending.resolve({ ok: true, data: view(id(1), 'LATE_SECRET') }))
  expect(container.textContent).not.toContain('LATE_SECRET')
  expect(container.textContent).toContain('STALE_INPUT')
})

it('locates a native unit through its actual revision-bound span and rejects a mismatched snapshot', async () => {
  const { GovernanceRevisionViewer } = await import('./GovernanceRevisionViewer'),
    span = view(id(1), 'native').sourceIR!.nodes[0].nativeRefs[0],
    resolve = vi.fn(async () => ({
      ok: true,
      data: {
        status: 'historical',
        target: { ref, revisionId: id(1), location: span.location, displayRowId: span.unitId },
        actualPrecision: 'unit'
      }
    }))
  Object.assign(window.jiwei.knowledgeHealth, { resolveLocation: resolve })
  await act(async () => root.render(createElement(GovernanceRevisionViewer, { source: ref, revisionId: id(1), span, onClose: () => {} })))
  expect(container.textContent).toContain('Before text')
  expect(container.textContent).not.toContain(id(1))
  expect(container.textContent).not.toContain(span.unitId)
  expect(container.textContent).toContain('Actual source title')
  await click('[data-testid="governance-locate-unit"]')
  expect(resolve).toHaveBeenCalledWith({ ref, revisionId: id(1), location: span.location, previewId: `preview-${id(1)}` })
  await act(async () =>
    root.render(createElement(GovernanceRevisionViewer, { source: ref, revisionId: id(1), span, advanced: true, onClose: () => {} }))
  )
  expect(container.querySelector('details:not([open]) div')?.textContent).toContain(id(1))
  expect(container.querySelector('details:not([open]) div')?.textContent).toContain(span.unitId)
  await act(async () =>
    root.render(
      createElement(GovernanceRevisionViewer, {
        source: ref,
        revisionId: id(1),
        span: { ...span, sourceSnapshotHash: 'b'.repeat(64) },
        onClose: () => {}
      })
    )
  )
  expect(container.querySelector<HTMLButtonElement>('[data-testid="governance-locate-unit"]')?.disabled).toBe(true)
})

it('opens actual retained manifest details and carries its exact source and identity into recovery conditions', async () => {
  const target = { type: 'manifest' as const, vaultId: 'vault', manifestId: id(8) }
  fixture.lineage.mockResolvedValue({ ok: true, data: { ...lineage, items: [{ ...lineage.items[0], to: target }] } })
  fixture.detail.mockResolvedValue({
    ok: true,
    data: {
      state: 'available',
      subject: { target, visibility: 'available', reasonCode: null },
      detail: {
        type: 'manifest',
        purpose: 'ingest',
        state: 'superseded',
        memberHash: hash,
        base: null,
        active: null,
        embeddingProfileId: null,
        compatibilityEpoch: null
      },
      items: [],
      nextCursor: null,
      total: { state: 'known', value: 0 },
      coverage: { state: 'partial', reasonCodes: ['LOCAL_TARGET_DETAILS_ONLY'] },
      provenance: [{ table: 'index_manifests', id: id(8) }]
    }
  })
  await renderTab()
  await rendered(() => expect(container.querySelectorAll('[data-testid="governance-target"]')).toHaveLength(2))
  await act(async () =>
    container.querySelectorAll('[data-testid="governance-target"]')[1].dispatchEvent(new window.Event('click', { bubbles: true }))
  )
  expect(fixture.detail).toHaveBeenCalledWith({ ref, target, pageSize: 50 })
  await click('[data-testid="governance-detail-gate"]')
  expect(healthLocation.getSnapshot()).toMatchObject({
    prefs: { tab: 'evaluation' },
    session: { scope: { type: 'current' }, gateTarget: { ref, manifestId: id(8) } }
  })
})

it('offers exact citation record details while preserving the original message navigation', async () => {
  const target = {
    type: 'citation' as const,
    vaultId: 'vault',
    citationEntryId: id(8),
    scopeType: 'message' as const,
    scopeId: 'actual-message'
  }
  fixture.lineage.mockResolvedValue({ ok: true, data: { ...lineage, items: [{ ...lineage.items[0], to: target }] } })
  fixture.detail.mockResolvedValue({
    ok: true,
    data: {
      state: 'available',
      subject: { target, visibility: 'available', reasonCode: null },
      detail: {
        type: 'citation',
        scopeType: 'message',
        scopeId: 'actual-message',
        citationNo: 3,
        retired: false,
        evidenceRef: { type: 'evidence', evidenceId: id(9), contentHash: hash },
        sendCertification: 'message_receipt_only'
      },
      items: [],
      nextCursor: null,
      total: { state: 'known', value: 0 },
      coverage: { state: 'partial', reasonCodes: ['LOCAL_TARGET_DETAILS_ONLY'] },
      provenance: [{ table: 'citation_entries', id: id(8) }]
    }
  })
  await renderTab()
  await rendered(() => expect(container.querySelector('[data-testid="governance-inspect-record"]')).not.toBeNull())
  await click('[data-testid="governance-inspect-record"]')
  expect(healthLocation.getSnapshot().prefs.tab).toBe('governance')
  expect(fixture.detail).toHaveBeenCalledWith({ ref, target, pageSize: 50 })
  await click('[data-testid="governance-detail-answer"]')
  expect(healthLocation.getSnapshot()).toMatchObject({
    prefs: { tab: 'evidence', restore: { type: 'message', messageId: 'actual-message' } },
    session: { answerTarget: null }
  })
})

it.each(['scope', 'authority', 'scope-roundtrip'] as const)(
  'refuses a stale foreign source selection after a %s change before the rendered handler runs',
  async (change) => {
    const foreign = { ...ref, vaultId: 'foreign' }
    Object.assign(window.jiwei.knowledgeHealth, {
      listSources: async () => ({
        ok: true,
        data: { items: [{ ...row, ref: foreign }], nextCursor: null, total: { state: 'known', value: 1 }, filterSnapshotId: 'foreign-list' }
      })
    })
    healthLocation.update({ restore: { type: 'list' } })
    healthLocation.updateSession({ scope: { type: 'all-accessible' }, governanceTarget: null, governanceInspection: null })
    const { GovernanceTab } = await import('./GovernanceTab')
    await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(GovernanceTab, { advanced: true }))))
    await rendered(() => expect(container.querySelector('option[value=\'["foreign","source","source"]\']')).not.toBeNull())
    await act(async () => {
      const select = container.querySelector<HTMLSelectElement>('#health-governance-source')!
      if (change === 'authority') healthLocation.invalidateSession()
      else {
        healthLocation.updateSession({ scope: { type: 'current' } })
        if (change === 'scope-roundtrip') healthLocation.updateSession({ scope: { type: 'all-accessible' } })
      }
      ;[...select.querySelectorAll('option')].find((option) => option.value === '["foreign","source","source"]')!.selected = true
      select.dispatchEvent(new window.Event('change', { bubbles: true }))
    })
    expect(healthLocation.getSnapshot().session.governanceTarget).toBeNull()
    expect(fixture.lineage).not.toHaveBeenCalled()
  }
)

it.each(['none', 'scope', 'authority', 'scope-roundtrip'] as const)(
  'uses the real foreign lineage answer entry after a %s owner change',
  async (change) => {
    const foreign = { ...ref, vaultId: 'foreign' },
      citation = {
        type: 'citation' as const,
        vaultId: 'foreign',
        citationEntryId: id(8),
        scopeType: 'message' as const,
        scopeId: 'same-message'
      },
      foreignLineage = {
        ...lineage,
        subject: { target: { type: 'source' as const, ref: foreign }, visibility: 'available' as const, reasonCode: null },
        items: [{ ...lineage.items[0], from: { type: 'source' as const, ref: foreign }, to: citation }]
      },
      answerEvidence = vi.fn(async ({ vaultId }: { vaultId: string }) => ({
        ok: true,
        data: {
          messageId: 'same-message',
          conversationId: vaultId === 'foreign' ? 'foreign-conversation' : 'active-conversation',
          state: 'available',
          answer: vaultId === 'foreign' ? 'FOREIGN LINEAGE ANSWER' : 'ACTIVE SAME-ID ANSWER',
          messageStatus: 'done',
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
      }))
    Object.assign(window.jiwei.vaults, {
      list: async () => [
        { id: 'vault', active: true },
        { id: 'foreign', active: false }
      ]
    })
    Object.assign(window.jiwei.knowledgeHealth, {
      answerEvidence,
      listSources: async () => ({
        ok: true,
        data: { items: [{ ...row, ref: foreign }], nextCursor: null, total: { state: 'known', value: 1 }, filterSnapshotId: 'foreign-list' }
      }),
      readManualDrafts: async () => ({ ok: true, data: { vaultId: 'vault', entries: [], unavailableCount: 0 } })
    })
    fixture.lineage.mockResolvedValue({ ok: true, data: foreignLineage })
    await healthLocation.loadManualDrafts()
    await act(async () =>
      healthLocation.updateSession({
        scope: { type: 'vault', vaultId: 'foreign' },
        governanceTarget: null,
        governanceInspection: null
      })
    )
    const { GovernanceTab } = await import('./GovernanceTab')
    await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(GovernanceTab, { advanced: true }))))
    await rendered(() => expect(container.querySelector('option[value=\'["foreign","source","source"]\']')).not.toBeNull())
    await act(async () => {
      const select = container.querySelector<HTMLSelectElement>('#health-governance-source')!
      ;[...select.querySelectorAll('option')].find((option) => option.value === '["foreign","source","source"]')!.selected = true
      select.dispatchEvent(new window.Event('change', { bubbles: true }))
    })
    await rendered(() => expect(container.querySelector('[data-testid="governance-edge"]')).not.toBeNull())
    const links = [...container.querySelectorAll<HTMLButtonElement>('[data-testid="governance-target"]')],
      answer = links.find((link) => link.dataset.governanceTargetId === id(8))!
    expect(answer).toBeDefined()
    await act(async () => {
      if (change === 'authority') healthLocation.invalidateSession()
      else if (change !== 'none') {
        healthLocation.updateSession({ scope: { type: 'current' } })
        if (change === 'scope-roundtrip') healthLocation.updateSession({ scope: { type: 'vault', vaultId: 'foreign' } })
      }
      answer.click()
    })
    if (change !== 'none') {
      expect(healthLocation.getSnapshot().session.answerTarget).toBeNull()
      expect(answerEvidence).not.toHaveBeenCalled()
      expect(healthLocation.getSnapshot().prefs.tab).toBe('governance')
      return
    }
    await rendered(() =>
      expect(healthLocation.getSnapshot().session.answerTarget).toMatchObject({
        vaultId: 'foreign',
        messageId: 'same-message',
        conversationId: 'foreign-conversation'
      })
    )
    expect(answerEvidence).toHaveBeenCalledWith({ vaultId: 'foreign', messageId: 'same-message' })
    expect(healthLocation.getSnapshot().prefs.tab).toBe('evidence')
    expect(container.querySelector('[data-testid="duplicate-workspace-open"]')).toBeNull()
    const page = { cursor: null, nextCursor: null, returned: 0, pageSize: 50, byteLimited: false }
    Object.assign(window.jiwei.knowledgeHealth, {
      readClaimReview: async () => ({
        ok: true,
        data: {
          messageId: 'same-message',
          state: 'unavailable',
          answer: null,
          answerHash: null,
          answerRange: null,
          evidenceOptions: [],
          claims: [],
          conflicts: [],
          pages: { claims: page, conflicts: page, evidence: page, answer: page },
          partial: false,
          reasonCodes: ['NO_CLAIMS_IN_ENTRY_FIXTURE']
        }
      })
    })
    const { EvidenceTab } = await import('./EvidenceTab')
    await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(EvidenceTab))))
    await rendered(() => expect(container.textContent).toContain('FOREIGN LINEAGE ANSWER'))
    expect(container.textContent).not.toContain('ACTIVE SAME-ID ANSWER')
    expect(container.querySelector('[data-testid="health-feedback-form"]')).toBeNull()
  }
)
