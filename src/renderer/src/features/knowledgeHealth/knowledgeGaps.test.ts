import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { parseHTML } from 'linkedom'
import type { GovernancePreview, HealthResult, HealthScope, RagRunSummary } from '@shared/knowledgeHealth'
import type { KnowledgeGapsView } from '@shared/knowledgeGaps'
import type { TraceRetentionPolicyView } from '@shared/knowledgeTraceRetention'
import { defaultHealthLocationPrefs } from '@shared/knowledgeHealth'
import { subscribeKnowledgeCache } from '../../lib/knowledgeCache'

const f = vi.hoisted(() => ({
  list: vi.fn(),
  detail: vi.fn(),
  read: vi.fn(),
  collect: vi.fn(),
  preview: vi.fn(),
  confirm: vi.fn(),
  readPolicy: vi.fn(),
  setPolicy: vi.fn(),
  policy: null as unknown as TraceRetentionPolicyView,
  events: new Map<string, Set<() => void>>(),
  subscribers: new Set<() => void>(),
  location: null as unknown as {
    vaultId: string
    authorityGeneration: number
    prefs: ReturnType<typeof defaultHealthLocationPrefs>
    session: { scope: HealthScope; search: string; traceTarget: null }
  }
}))
vi.mock('react-i18next', async () => {
  const { healthTranslationFixture } = await import('./translationFixture')
  return healthTranslationFixture('en')
})
vi.mock('./location', () => ({
  healthLocation: {
    getSnapshot: () => f.location,
    subscribe: (listener: () => void) => {
      f.subscribers.add(listener)
      return () => f.subscribers.delete(listener)
    },
    updateSession: vi.fn()
  },
  changeHealthLocation: vi.fn()
}))
vi.mock('./StageTimeline', () => ({ StageTimeline: () => null }))
vi.mock('./CandidateTable', () => ({ CandidateTable: () => null }))
vi.mock('./ModelEvidence', () => ({ ModelEvidence: () => null }))
vi.mock('./ExpectedEvidencePanel', () => ({ ExpectedEvidencePanel: () => null }))
vi.mock('./CoverageWorkspace', () => ({ CoverageWorkspace: () => null }))
vi.mock('./ReexecutionPanel', () => ({ ReexecutionPanel: () => null }))

const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`,
  unknown = { state: 'unknown' as const, value: null, reasonCode: 'NOT_COLLECTED' },
  retainedQuestion = '<script>retained gap question</script>'
function run(n: number, patch: Partial<RagRunSummary> = {}): RagRunSummary {
  return {
    id: id(n),
    vaultId: 'vault',
    messageId: null,
    parentRunId: null,
    intent: 'chat',
    query: `Actual run ${n}`,
    status: 'complete',
    manifestId: null,
    configHash: 'a'.repeat(64),
    scopeHash: 'b'.repeat(64),
    createdAt: n,
    retentionState: 'available',
    ...patch
  }
}
function view(): KnowledgeGapsView {
  return {
    vaultId: 'vault',
    aggregation: 'explicit_batch_exact_question_and_context',
    source: 'authorized_retained_traces_only',
    modelCalls: 0,
    retrievalCalls: 0,
    items: {
      total: { state: 'known', value: 2 },
      nextCursor: 'actual-gap-cursor',
      items: [
        {
          id: id(8),
          version: 3,
          createdAt: 1,
          status: 'unreviewed',
          assertion: 'unverified_candidate',
          availability: 'available',
          question: retainedQuestion,
          observedRuns: { state: 'known', value: 1 },
          reasonCode: null,
          observations: [
            {
              runId: id(1),
              queryPlanId: id(2),
              retrievalRunId: id(3),
              eventSequence: 4,
              facetId: id(5),
              basis: 'facet_budget_exhausted',
              facetQuestion: 'Exact failed facet',
              sourceQuery: 'current',
              requiredFields: ['response time'],
              fieldCoverage: unknown,
              candidateCount: { state: 'known', value: 0 },
              selectedCount: unknown,
              returnedCount: unknown,
              retrievalAvailability: 'partial',
              retrievalReasonCodes: ['BUDGET_EXHAUSTED']
            }
          ]
        }
      ]
    }
  }
}
function preview(action: GovernancePreview['action']): GovernancePreview {
  return {
    previewToken: id(9),
    expiresAt: Date.now() + 600000,
    vaultId: 'vault',
    scopeHash: 'a'.repeat(64),
    baseManifestId: null,
    permissionHash: 'b'.repeat(64),
    configurationHash: 'c'.repeat(64),
    action,
    impact: {
      sourceRefs: [],
      semanticUnitIds: [],
      projectionIds: [],
      indexIds: [],
      evidenceBundleIds: [],
      caseIds: [],
      citationCount: unknown,
      unencodedSpans: [],
      overrideConflicts: []
    }
  }
}
let root: Root, client: QueryClient, container: HTMLElement, stopCache: () => void
beforeEach(() => {
  notifyManager.setNotifyFunction((cb) => cb())
  notifyManager.setScheduler((cb) => cb())
  const dom = parseHTML('<html><body><div id="root"></div></body></html>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.document)
  vi.stubGlobal('HTMLElement', dom.window.HTMLElement)
  vi.stubGlobal('HTMLFormElement', dom.window.HTMLFormElement)
  vi.stubGlobal('HTMLInputElement', dom.window.HTMLInputElement)
  vi.stubGlobal('navigator', dom.window.navigator)
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Object.defineProperty(window, 'platform', { configurable: true, value: { os: 'darwin' } })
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
  for (const mock of [f.list, f.detail, f.read, f.collect, f.preview, f.confirm, f.readPolicy, f.setPolicy]) mock.mockReset()
  f.events.clear()
  f.subscribers.clear()
  f.location = {
    vaultId: 'vault',
    authorityGeneration: 0,
    prefs: defaultHealthLocationPrefs(),
    session: { scope: { type: 'current' }, search: '', traceTarget: null }
  }
  f.list.mockResolvedValue({
    ok: true,
    data: {
      items: [run(1), run(2, { vaultId: 'other' }), run(3, { retentionState: 'restricted' }), run(4, { query: null })],
      nextCursor: null
    }
  })
  f.detail.mockResolvedValue({ ok: true, data: { state: 'not_collected', run: null } })
  f.read.mockResolvedValue({ ok: true, data: view() })
  f.collect.mockResolvedValue({
    ok: true,
    data: {
      vaultId: 'vault',
      scope: 'explicit_trace_batch',
      aggregation: 'exact_question_and_context_within_this_batch',
      createdIds: [id(8)],
      existingIds: [],
      traces: [{ runId: id(1), state: 'collected', signalCount: { state: 'known', value: 1 }, reasonCode: null }],
      modelCalls: 0,
      retrievalCalls: 0
    }
  })
  f.preview.mockImplementation(async (action: GovernancePreview['action']) => ({ ok: true, data: preview(action) }))
  f.confirm.mockResolvedValue({ ok: true, data: { auditId: id(10), changedIds: [id(8)], sequence: 1 } })
  f.policy = {
    vaultId: 'vault',
    policy: { enabled: true, maxAgeDays: 30, maxRecords: 5000, maxBytes: 268435456 },
    policyHash: 'd'.repeat(64)
  }
  f.readPolicy.mockImplementation(async () => ({ ok: true, data: structuredClone(f.policy) }))
  f.setPolicy.mockImplementation(async (input: { policy: TraceRetentionPolicyView['policy'] }) => {
    f.policy = { ...f.policy, policy: input.policy, policyHash: 'e'.repeat(64) }
    f.events.get('knowledge:invalidated')?.forEach((fn) => fn())
    return { ok: true, data: { ...f.policy, retained: 0, bytes: 0, overCapacity: false } }
  })
  Object.defineProperty(window, 'jiwei', {
    configurable: true,
    value: {
      knowledgeHealth: {
        listRuns: f.list,
        runDetail: f.detail,
        readKnowledgeGaps: f.read,
        collectKnowledgeGaps: f.collect,
        previewGovernance: f.preview,
        confirmGovernance: f.confirm,
        readTraceRetentionPolicy: f.readPolicy,
        setTraceRetentionPolicy: f.setPolicy
      }
    }
  })
  Object.defineProperty(window, 'jiweiEvents', {
    configurable: true,
    value: {
      on: (event: string, listener: () => void) => {
        const listeners = f.events.get(event) ?? new Set()
        listeners.add(listener)
        f.events.set(event, listeners)
        return () => listeners.delete(listener)
      }
    }
  })
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  stopCache = subscribeKnowledgeCache(client, window.jiweiEvents)
  container = document.getElementById('root')!
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => {
    stopCache()
    await client.cancelQueries()
    root.unmount()
    client.clear()
  })
  notifyManager.setScheduler((cb) => setTimeout(cb, 0))
  vi.unstubAllGlobals()
})
async function ready(check: () => void) {
  await vi.waitFor(async () => {
    await act(async () => {})
    check()
  })
}
async function click(selector: string) {
  const button = container.querySelector<HTMLElement>(selector)
  expect(button, selector).not.toBeNull()
  await act(async () => button!.dispatchEvent(new window.Event('click', { bubbles: true })))
}
async function mount(advanced = false) {
  const { RetrievalTab } = await import('./RetrievalTab')
  await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(RetrievalTab, { advanced }))))
  await ready(() => expect(container.querySelector('[data-testid="knowledge-gaps-open"]')).not.toBeNull())
}
async function open() {
  await mount()
  await click('[data-testid="knowledge-gaps-open"]')
  await ready(() => expect(f.read).toHaveBeenCalled())
}
async function event(name: string) {
  await act(async () => f.events.get(name)?.forEach((fn) => fn()))
}
async function selectRun() {
  await act(async () => {
    const input = container.querySelector<HTMLInputElement>('[data-testid="knowledge-gap-run"] input')!
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'checked')!.set!.call(input, true)
    input.dispatchEvent(new window.Event('click', { bubbles: true }))
  })
}
const candidate = '[data-gap-id="00000000-0000-7000-8000-000000000008"]'

it('opens from the real retrieval parent and collects only explicitly checked actual local records', async () => {
  await mount()
  expect(f.read).not.toHaveBeenCalled()
  expect(f.collect).not.toHaveBeenCalled()
  await click('[data-testid="knowledge-gaps-open"]')
  await ready(() => expect(f.read).toHaveBeenCalledWith({ vaultId: 'vault', pageSize: 20 }))
  expect(container.querySelectorAll('[data-testid="knowledge-gap-run"]')).toHaveLength(1)
  expect(container.querySelector<HTMLButtonElement>('[data-testid="knowledge-gaps-collect"]')?.disabled).toBe(true)
  await selectRun()
  await click('[data-testid="knowledge-gaps-collect"]')
  expect(f.collect).toHaveBeenCalledExactlyOnceWith({ vaultId: 'vault', runIds: [id(1)] })
  expect(f.preview).not.toHaveBeenCalled()
  expect(f.confirm).not.toHaveBeenCalled()
  await ready(() => expect(container.querySelector('[data-testid="knowledge-gaps-collection"]')).not.toBeNull())
  const collection = container.querySelector('[data-testid="knowledge-gaps-collection"]')!
  expect(collection.textContent).toContain('Actual run 1')
  expect(collection.textContent).not.toContain(id(1))
})
it('renders exact retained basis and unknown measurements, then opens the actual originating run', async () => {
  await open()
  await ready(() => expect(container.textContent).toContain(retainedQuestion))
  expect(container.querySelector('script')).toBeNull()
  expect(container.textContent).toContain('Exact failed facet')
  expect(container.textContent).toContain('response time')
  expect(container.textContent).toContain('Bounded retrieval budget exhausted')
  expect(container.textContent).not.toContain('BUDGET_EXHAUSTED')
  expect(container.textContent).not.toContain(id(1))
  expect(container.querySelector('[data-testid="knowledge-gap-selected"]')?.textContent).toContain('Unknown')
  expect(container.querySelector('[data-testid="knowledge-gap-candidates"]')?.textContent).toContain('0')
  expect(container.textContent).toContain('Unverified candidate')
  await mount(true)
  const technical = [...container.querySelectorAll(`${candidate} details:not([open]) div`)].find((body) =>
    body.textContent?.includes('BUDGET_EXHAUSTED')
  )
  expect(technical?.textContent).toContain(id(1))
  await click(`${candidate} [data-testid="knowledge-gap-open-run"]`)
  expect(f.detail).toHaveBeenLastCalledWith({ vaultId: 'vault', runId: id(1), conversationId: undefined, cursor: undefined })
})
it('uses actual empty-page cursors and resets paging when the selected status changes', async () => {
  f.read.mockImplementation(async (input: { cursor?: string }) => ({
    ok: true,
    data: input.cursor ? { ...view(), items: { ...view().items, items: [], nextCursor: 'actual-third-page' } } : view()
  }))
  await open()
  await click('[data-testid="knowledge-gaps-next"]')
  await ready(() => expect(f.read).toHaveBeenLastCalledWith({ vaultId: 'vault', pageSize: 20, cursor: 'actual-gap-cursor' }))
  await click('[data-testid="knowledge-gaps-next"]')
  await ready(() => expect(f.read).toHaveBeenLastCalledWith({ vaultId: 'vault', pageSize: 20, cursor: 'actual-third-page' }))
  await act(async () => {
    const select = container.querySelector<HTMLSelectElement>('[data-testid="knowledge-gaps-status"]')!
    Object.defineProperty(select, 'value', { configurable: true, value: 'resolved' })
    select.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
  await ready(() => expect(f.read).toHaveBeenLastCalledWith({ vaultId: 'vault', pageSize: 20, status: 'resolved' }))
  expect(f.collect).not.toHaveBeenCalled()
})
it('previews the exact current candidate state and confirms separately, preserving a native null manifest and the actual receipt', async () => {
  await open()
  await click(`${candidate} [data-gap-status="resolved"]`)
  expect(f.preview).toHaveBeenCalledExactlyOnceWith({
    type: 'gap_status',
    vaultId: 'vault',
    gapId: id(8),
    status: 'resolved',
    expectedVersion: 3,
    reason: 'HUMAN_MATERIAL_SUPPLIED'
  })
  expect(f.confirm).not.toHaveBeenCalled()
  await ready(() => expect(container.querySelector('[data-testid="knowledge-gap-preview"]')).not.toBeNull())
  expect(container.textContent).toContain('Materials supplied')
  f.confirm.mockImplementationOnce(async () => {
    f.events.get('knowledgeHealth:changed')?.forEach((fn) => fn())
    return { ok: true, data: { auditId: id(10), changedIds: [id(8)], sequence: 1 } }
  })
  await click('[data-testid="knowledge-gap-confirm"]')
  expect(f.confirm).toHaveBeenCalledExactlyOnceWith({ previewToken: id(9), idempotencyKey: expect.any(String) })
  const receipt = '[data-testid="knowledge-gap-receipt"]'
  await ready(() => expect(container.querySelector(receipt)?.textContent).toContain('Human status recorded'))
  expect(container.querySelector(receipt)?.textContent).not.toContain(id(10))
  await mount(true)
  expect(container.querySelector(`${receipt} details:not([open]) div`)?.textContent).toContain(id(10))
  expect(container.querySelector('[data-testid="knowledge-gap-preview"]')).toBeNull()
})
it('clears fresh denials and never revives the old preview after a successful retry', async () => {
  await open()
  await click(`${candidate} [data-gap-status="resolved"]`)
  f.read.mockResolvedValueOnce({ ok: false, error: { code: 'RESTRICTED', message: 'RESTRICTED', retryable: false } })
  await click('[data-testid="knowledge-gaps-refresh"]')
  await ready(() => expect(container.textContent).toContain('Current permissions prevent reading these candidates.'))
  expect(container.textContent).not.toContain(retainedQuestion)
  expect(container.querySelector('[data-testid="knowledge-gap-preview"]')).toBeNull()
  await click('[data-testid="knowledge-gaps-refresh"]')
  await ready(() => expect(container.textContent).toContain(retainedQuestion))
  expect(container.querySelector('[data-testid="knowledge-gap-confirm"]')).toBeNull()
  expect(f.confirm).not.toHaveBeenCalled()
})
it('suppresses late previews after permission invalidation and requires a fresh user action', async () => {
  let resolve!: (value: HealthResult<GovernancePreview>) => void
  f.preview.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done
      })
  )
  await open()
  await click(`${candidate} [data-gap-status="resolved"]`)
  const action = f.preview.mock.calls[0][0]
  await event('knowledge:invalidated')
  await act(async () => resolve({ ok: true, data: preview(action) }))
  expect(container.querySelector('[data-testid="knowledge-gap-preview"]')).toBeNull()
  expect(f.confirm).not.toHaveBeenCalled()
})
it('does not accept an expired or differently bound status preview', async () => {
  f.preview.mockImplementationOnce(async (action: GovernancePreview['action']) => ({
    ok: true,
    data: { ...preview(action), expiresAt: Date.now() - 1 }
  }))
  await open()
  await click(`${candidate} [data-gap-status="resolved"]`)
  await ready(() => expect(container.querySelector<HTMLButtonElement>('[data-testid="knowledge-gap-confirm"]')?.disabled).toBe(true))
  await click('[data-testid="knowledge-gap-cancel"]')
  f.preview.mockImplementationOnce(async (action: GovernancePreview['action']) => ({
    ok: true,
    data: { ...preview(action), vaultId: 'other' }
  }))
  await click(`${candidate} [data-gap-status="resolved"]`)
  await ready(() => expect(container.textContent).toContain('This review preview is no longer valid.'))
  expect(container.querySelector('[data-testid="knowledge-gap-confirm"]')).toBeNull()
  expect(f.confirm).not.toHaveBeenCalled()
})
it('keeps collection and reading unavailable outside the active local vault scope', async () => {
  f.location.session.scope = { type: 'all-accessible' }
  await mount()
  await click('[data-testid="knowledge-gaps-open"]')
  expect(f.read).not.toHaveBeenCalled()
  expect(f.collect).not.toHaveBeenCalled()
})
it('exposes the actual diagnostic policy from retrieval and requires a separate irreversible-cleanup confirmation', async () => {
  await mount()
  expect(f.readPolicy).not.toHaveBeenCalled()
  expect(f.setPolicy).not.toHaveBeenCalled()
  await click('[data-testid="trace-retention-open"]')
  await ready(() => expect(f.readPolicy).toHaveBeenCalledWith({ vaultId: 'vault' }))
  expect(container.querySelector('[data-testid="trace-retention-policy"]')?.getAttribute('data-enabled')).toBe('true')
  await click('[data-testid="trace-retention-prepare"]')
  expect(container.querySelector('[data-testid="trace-retention-confirmation"]')?.textContent).toContain('cannot be restored')
  expect(container.querySelector('[data-testid="trace-retention-confirmation"]')?.textContent).toContain('retained manual drafts')
  expect(f.setPolicy).not.toHaveBeenCalled()
  await click('[data-testid="trace-retention-cancel"]')
  expect(f.setPolicy).not.toHaveBeenCalled()
  await click('[data-testid="trace-retention-prepare"]')
  await click('[data-testid="trace-retention-confirm"]')
  expect(f.setPolicy).toHaveBeenCalledExactlyOnceWith({
    vaultId: 'vault',
    policy: { ...f.policy.policy, enabled: false },
    expectedPolicyHash: 'd'.repeat(64),
    confirmation: 'apply_retention_and_cleanup'
  })
  await ready(() => expect(container.querySelector('[data-testid="trace-retention-policy"]')?.getAttribute('data-enabled')).toBe('false'))
  expect(container.querySelector('[data-testid="trace-retention-confirmation"]')).toBeNull()
  expect(f.collect).not.toHaveBeenCalled()
  expect(f.confirm).not.toHaveBeenCalled()
})
it('keeps the actual prior policy on a failed mutation and retires its pending confirmation after fresh denial', async () => {
  f.setPolicy.mockResolvedValueOnce({ ok: false, error: { code: 'STALE_INPUT', message: 'STALE_INPUT', retryable: false } })
  await mount()
  await click('[data-testid="trace-retention-open"]')
  await ready(() => expect(container.querySelector('[data-testid="trace-retention-prepare"]')).not.toBeNull())
  await click('[data-testid="trace-retention-prepare"]')
  await click('[data-testid="trace-retention-confirm"]')
  await ready(() => expect(container.textContent).toContain('STALE_INPUT'))
  expect(container.querySelector('[data-testid="trace-retention-policy"]')?.getAttribute('data-enabled')).toBe('true')
  f.readPolicy.mockResolvedValueOnce({ ok: false, error: { code: 'RESTRICTED', message: 'RESTRICTED', retryable: false } })
  await click('[data-testid="trace-retention-refresh"]')
  await ready(() => expect(container.textContent).toContain('RESTRICTED'))
  expect(container.querySelector('[data-testid="trace-retention-confirm"]')).toBeNull()
  await click('[data-testid="trace-retention-refresh"]')
  await ready(() => expect(container.querySelector('[data-testid="trace-retention-prepare"]')).not.toBeNull())
  expect(container.querySelector('[data-testid="trace-retention-confirm"]')).toBeNull()
  expect(f.setPolicy).toHaveBeenCalledTimes(1)
})
