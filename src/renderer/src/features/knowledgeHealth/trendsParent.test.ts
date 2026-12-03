import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { parseHTML } from 'linkedom'
import { defaultHealthLocationPrefs, type HealthScope, type SourceRef } from '@shared/knowledgeHealth'
import { QualityTrendsViewSchema } from '@shared/knowledgeTrends'

const f = vi.hoisted(() => ({
  trends: vi.fn(),
  detail: vi.fn(),
  subscribers: new Set<() => void>(),
  location: null as unknown as {
    vaultId: string
    authorityGeneration: number
    prefs: ReturnType<typeof defaultHealthLocationPrefs>
    session: {
      scope: HealthScope
      search: string
      sourceCursors: (string | undefined)[]
      issueCursors: (string | undefined)[]
      selected: SourceRef | null
      gateTarget: { ref: null; manifestId: string; evalRunId: string } | null
      evaluationAttributionDrafts: Record<string, never>
    }
  }
}))
vi.mock('react-i18next', async () => {
  const { healthTranslationFixture } = await import('./translationFixture')
  return healthTranslationFixture('en')
})
vi.mock('./location', () => ({
  healthLocation: {
    getSnapshot: () => f.location,
    subscribe: (cb: () => void) => {
      f.subscribers.add(cb)
      return () => f.subscribers.delete(cb)
    },
    scrollKey: () => 'test-scroll',
    updateSession: vi.fn()
  },
  changeHealthLocation: vi.fn()
}))
vi.mock('./overviewScroll', () => ({ useOverviewScroll: () => {} }))
vi.mock('./SourceList', () => ({
  SourceList: () => null,
  HealthPagination: () => null,
  useOverviewText: () => ({
    text: (key: string) => key,
    status: (key: string) => key,
    label: (key: string) => key,
    reason: () => '',
    measured: () => 'unknown'
  })
}))
vi.mock('./CapabilityFacts', () => ({ CapabilityFacts: () => null }))
vi.mock('./NativeRiskMap', () => ({ NativeRiskMap: () => null }))
vi.mock('./SourceComparison', () => ({ SourceComparison: () => null }))
vi.mock('./GatePublicationActions', () => ({ GatePublicationActions: () => null }))
vi.mock('./GatePolicyEditor', () => ({ GatePolicyEditor: () => null }))
vi.mock('./EvaluationReportPanel', () => ({ EvaluationReportPanel: () => null }))
vi.mock('./EvaluationAnalysisPanel', () => ({ EvaluationAnalysisPanel: () => null }))
vi.mock('./EvaluationJobProgress', () => ({ EvaluationJobProgress: () => null }))
vi.mock('@/store/app', () => ({ useApp: { getState: () => ({ openHealthObject: vi.fn() }) } }))
vi.mock('@/components/ui/sheet', () => ({
  Sheet: ({ open, children }: { open: boolean; children: React.ReactNode }) => (open ? createElement('section', {}, children) : null),
  SheetContent: ({ children }: { children: React.ReactNode }) => createElement('div', {}, children),
  SheetHeader: ({ children }: { children: React.ReactNode }) => createElement('div', {}, children),
  SheetTitle: ({ children }: { children: React.ReactNode }) => createElement('h2', {}, children),
  SheetDescription: ({ children }: { children: React.ReactNode }) => createElement('p', {}, children),
  SheetFooter: ({ children }: { children: React.ReactNode }) => createElement('footer', {}, children)
}))
const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`,
  ref: SourceRef = { vaultId: 'vault', entityType: 'source', entityId: 'selected-source' }
let root: Root, client: QueryClient, container: HTMLElement
beforeEach(() => {
  notifyManager.setNotifyFunction((cb) => cb())
  notifyManager.setScheduler((cb) => cb())
  const dom = parseHTML('<html><body><div id="root"></div></body></html>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.document)
  vi.stubGlobal('navigator', dom.window.navigator)
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Object.defineProperty(dom.window, 'platform', { configurable: true, value: { os: 'darwin' } })
  f.subscribers.clear()
  f.trends.mockReset()
  f.detail.mockReset()
  f.location = {
    vaultId: 'vault',
    authorityGeneration: 0,
    prefs: defaultHealthLocationPrefs(),
    session: {
      scope: { type: 'current' },
      search: '',
      sourceCursors: [undefined],
      issueCursors: [undefined],
      selected: null,
      gateTarget: null,
      evaluationAttributionDrafts: {}
    }
  }
  f.trends.mockImplementation(async (input: { vaultId: string; range: { from: number; to: number } }) => ({
    ok: true,
    data: QualityTrendsViewSchema.parse({
      vaultId: input.vaultId,
      range: input.range,
      collectionStartedAt: null,
      sampling: 'event_observations',
      historicalBackfill: false,
      series: [],
      unavailableSamples: 0,
      nextSequence: null,
      emptyReason: 'NOT_COLLECTED',
      diskScope: 'registered_sqlite_main_and_wal_only',
      costScope: 'vault_usage_ledger_unattributed_estimate',
      billingKnown: false
    })
  }))
  f.detail.mockResolvedValue({
    ok: true,
    data: {
      ref,
      title: 'Selected source',
      format: 'text',
      privacy: 'ai_allowed',
      status: 'ready',
      issueCount: { state: 'unknown', value: null, reasonCode: 'NOT_COLLECTED' },
      stages: [],
      coverageMeasurements: [],
      inventory: [],
      projectionTokenMeasurements: [],
      actions: []
    }
  })
  Object.defineProperty(dom.window, 'jiwei', {
    configurable: true,
    value: {
      vaults: { list: async () => [{ id: 'vault', name: 'Current library', active: true }] },
      knowledgeHealth: {
        readTrends: f.trends,
        summary: async () => ({ ok: true, data: { vaults: [], unavailableVaults: [] } }),
        listSources: async () => ({
          ok: true,
          data: { items: [], total: { state: 'unknown', value: null, reasonCode: 'NOT_COLLECTED' }, nextCursor: null }
        }),
        listIssues: async () => ({
          ok: true,
          data: { items: [], total: { state: 'unknown', value: null, reasonCode: 'NOT_COLLECTED' }, nextCursor: null }
        }),
        sourceDetail: f.detail,
        gateContext: async () => ({
          ok: true,
          data: {
            vaultId: 'vault',
            candidate: { manifestId: id(1), purpose: 'ingest', state: 'ready', version: 1 },
            active: null,
            evaluations: { items: [], nextCursor: null },
            selectedEvaluation: {
              evalRunId: id(2),
              evalPlanId: id(3),
              datasetVersionId: id(4),
              policyVersion: null,
              status: 'partial',
              createdAt: 1
            },
            frozenPolicy: null,
            currentPolicyVersion: null
          }
        }),
        evaluationDetail: async () => ({ ok: true, data: { evalRunId: id(2), evalPlanId: id(3), jobId: null, plan: null } })
      }
    }
  })
  Object.defineProperty(dom.window, 'jiweiEvents', { configurable: true, value: { on: () => () => {} } })
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  container = document.getElementById('root')!
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => {
    await client.cancelQueries()
    root.unmount()
    client.clear()
  })
  notifyManager.setNotifyFunction((cb) => cb())
  notifyManager.setScheduler((cb) => setTimeout(cb, 0))
  vi.unstubAllGlobals()
})
async function ready(check: () => void) {
  await vi.waitFor(async () => {
    await act(async () => {})
    check()
  })
}
async function render(element: React.ReactElement) {
  await act(async () => root.render(createElement(QueryClientProvider, { client }, element)))
}
it('opens current-vault trends from the actual overview without inventing previous observations', async () => {
  const { OverviewTab } = await import('./OverviewTab')
  await render(createElement(OverviewTab, { scrollElement: null }))
  expect(f.trends).not.toHaveBeenCalled()
  await act(async () => {
    f.location = { ...f.location, prefs: { ...f.location.prefs, mode: 'advanced' } }
    for (const subscriber of f.subscribers) subscriber()
  })
  await ready(() => expect(f.trends).toHaveBeenCalledOnce())
  expect(f.trends.mock.calls[0][0]).toMatchObject({ vaultId: 'vault', limit: 100 })
  expect(f.trends.mock.calls[0][0].source).toBeUndefined()
  expect(f.trends.mock.calls[0][0].planId).toBeUndefined()
  expect(container.textContent).toContain('Not collected. No numeric values are available.')
})
it('opens source-specific trends from the actual source detail using only the selected active-vault reference', async () => {
  const { SourceDetail } = await import('./SourceDetail')
  const props = {
    vaultId: 'vault',
    scope: { type: 'current' as const },
    selected: ref,
    vaultName: () => 'Current library',
    busy: false,
    actionError: null,
    actionNotice: null,
    onClose: vi.fn(),
    onReview: vi.fn(),
    onCheck: vi.fn(),
    onJump: vi.fn()
  }
  await render(createElement(SourceDetail, { ...props, advanced: false }))
  await ready(() => expect(container.textContent).toContain('Selected source'))
  expect(f.trends).not.toHaveBeenCalled()
  await render(createElement(SourceDetail, { ...props, advanced: true }))
  await ready(() => expect(f.trends).toHaveBeenCalledOnce())
  expect(f.trends.mock.calls[0][0]).toMatchObject({ vaultId: 'vault', source: ref })
  expect(f.trends.mock.calls[0][0].planId).toBeUndefined()
})
it('binds plan trends to the actual selected evaluation report rather than deriving a plan from the run id', async () => {
  f.location = { ...f.location, session: { ...f.location.session, gateTarget: { ref: null, manifestId: id(1), evalRunId: id(2) } } }
  const { GatePanel } = await import('./GatePanel')
  await render(createElement(GatePanel, { dataset: null }))
  await ready(() => expect(container.querySelector('[data-testid="gate-evaluation-report"]')).not.toBeNull())
  expect(f.trends).not.toHaveBeenCalled()
  await act(async () => {
    f.location = { ...f.location, prefs: { ...f.location.prefs, mode: 'advanced' } }
    for (const subscriber of f.subscribers) subscriber()
  })
  await ready(() => expect(f.trends).toHaveBeenCalledOnce())
  expect(f.trends.mock.calls[0][0]).toMatchObject({ vaultId: 'vault', planId: id(3) })
  expect(f.trends.mock.calls[0][0].source).toBeUndefined()
})
it('does not route all-accessible overview or another vault source detail into the active-vault-only trend reader', async () => {
  f.location = { ...f.location, session: { ...f.location.session, scope: { type: 'all-accessible' } } }
  const { OverviewTab } = await import('./OverviewTab')
  await render(createElement(OverviewTab, { scrollElement: null }))
  await ready(() => expect(container.querySelector('[data-testid="health-overview"]')).not.toBeNull())
  expect(f.trends).not.toHaveBeenCalled()
  const { SourceDetail } = await import('./SourceDetail')
  await render(
    createElement(SourceDetail, {
      vaultId: 'vault',
      scope: { type: 'vault', vaultId: 'another' },
      selected: { ...ref, vaultId: 'another' },
      advanced: true,
      vaultName: (id) => (id === 'vault' ? 'Current library' : 'Other library'),
      busy: false,
      actionError: null,
      actionNotice: null,
      onClose: vi.fn(),
      onReview: vi.fn(),
      onCheck: vi.fn(),
      onJump: vi.fn()
    })
  )
  await ready(() => expect(f.detail).toHaveBeenCalled())
  expect(f.trends).not.toHaveBeenCalled()
})
it('removes the source trend entry and old source title when the selected source detail freshly denies reading', async () => {
  const { SourceDetail } = await import('./SourceDetail')
  await render(
    createElement(SourceDetail, {
      vaultId: 'vault',
      scope: { type: 'current' },
      selected: ref,
      advanced: true,
      vaultName: () => 'Current library',
      busy: false,
      actionError: null,
      actionNotice: null,
      onClose: vi.fn(),
      onReview: vi.fn(),
      onCheck: vi.fn(),
      onJump: vi.fn()
    })
  )
  await ready(() => expect(container.querySelector('[data-testid="quality-trend-body"]')).not.toBeNull())
  f.detail.mockResolvedValueOnce({ ok: false, error: { code: 'RESTRICTED' } })
  await act(async () => {
    await client.refetchQueries({ predicate: (query) => query.queryKey[2] === 'detail' })
  })
  expect(container.querySelector('[data-testid="quality-trend-body"]')).toBeNull()
  expect(container.textContent).not.toContain('Selected source')
})
