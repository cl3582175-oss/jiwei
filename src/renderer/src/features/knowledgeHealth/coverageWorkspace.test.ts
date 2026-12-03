import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { parseHTML } from 'linkedom'
import { subscribeKnowledgeCache } from '../../lib/knowledgeCache'
import type { HealthScope, ReexecutionRequest, WorkPreview } from '@shared/knowledgeHealth'
import {
  CoverageMatrixSchema,
  CoverageWitnessViewSchema,
  ResourceWaterfallSchema,
  type CoverageReadInput,
  type CoverageWitnessInput
} from '@shared/knowledgeCoverage'

const f = vi.hoisted(() => ({
  matrix: vi.fn(),
  resources: vi.fn(),
  witness: vi.fn(),
  supplement: vi.fn(),
  list: vi.fn(),
  detail: vi.fn(),
  preview: vi.fn(),
  confirm: vi.fn(),
  status: vi.fn(),
  events: new Map<string, Set<() => void>>(),
  subscribers: new Set<() => void>(),
  location: {
    vaultId: 'vault' as string | null,
    authorityGeneration: 0,
    prefs: { restore: { type: 'run', runId: '00000000-0000-7000-8000-000000000001' }, filters: {} },
    session: {
      scope: { type: 'current' } as HealthScope,
      search: '',
      traceTarget: { messageId: 'message', conversationId: 'conversation' }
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

const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`,
  unknown = { state: 'unknown' as const, value: null, reasonCode: 'NOT_COLLECTED' },
  ref = { vaultId: 'vault', entityType: 'source' as const, entityId: 'first-source' },
  other = { ...ref, entityId: 'selected-source' },
  witness = {
    evidenceRef: { type: 'evidence' as const, evidenceId: id(4), contentHash: 'b'.repeat(64) },
    rootRef: ref,
    versionId: 'legacy-version',
    unitId: 'legacy-unit',
    textView: 'plain_text' as const,
    textRange: { start: 7, end: 24 },
    originalTextHash: 'c'.repeat(64),
    nativeRefs: []
  },
  retained = '<script>exact retained range</script>',
  request: ReexecutionRequest = {
    type: 'reexecute',
    origin: { type: 'run', originRunId: id(1) },
    scope: { vaultId: 'vault', hardScope: [other], conversationId: 'conversation', projectId: null },
    configuration: { manifestId: id(9), embeddingProfileId: null, modelProfileId: null, strategyHash: 'a'.repeat(64) },
    includeAnswer: false
  }
function matrix(input: CoverageReadInput = { vaultId: 'vault', runId: id(1) }) {
  return CoverageMatrixSchema.parse({
    state: 'available',
    vaultId: input.vaultId,
    runId: input.runId,
    queryPlanId: id(2),
    scopeHash: 'a'.repeat(64),
    cells: [1, 2].map((n) => ({
      key: String(n).repeat(64),
      facetId: id(n + 2),
      objectKey: String(n + 3).repeat(64),
      objectLabel: `Object ${n}`,
      objectBasis: 'explicit_identifier',
      field: 'response time',
      fieldState: 'literal_witness',
      reading: 'read',
      readingBasis: 'accepted_transport_ranges',
      lookup: 'hit',
      lookupBasis: 'recorded_facet_queries',
      witnesses: [witness],
      sourceAbsence: 'unverified',
      reasonCodes: ['ACCEPTED_RANGES_ONLY']
    })),
    total: { state: 'known', value: 4 },
    nextCursor: input.cursor ? null : 'actual-matrix-cursor',
    sources: [ref, other].map((ref) => ({ ref, title: ref.entityId, reading: 'read', lookup: 'hit' })),
    sourceTotal: { state: 'known', value: 2 },
    sourceCompleteness: 'partial',
    answerSupport: 'unverified',
    sourceAbsence: 'unverified',
    reasonCodes: ['BOUNDED_EVIDENCE_ONLY']
  })
}
function resources(input: CoverageReadInput = { vaultId: 'vault', runId: id(1) }) {
  return ResourceWaterfallSchema.parse({
    state: 'available',
    vaultId: input.vaultId,
    runId: input.runId,
    rows: [],
    total: { state: 'known', value: 2 },
    nextCursor: input.cursor ? null : 'actual-resource-cursor',
    elapsedMs: unknown,
    cost: unknown,
    cpu: unknown,
    memoryBytes: unknown,
    reasonCodes: ['NOT_ADDITIVE']
  })
}
function witnessView(input: CoverageWitnessInput, state: 'available' | 'restricted' | 'expired' | 'not_collected' = 'available') {
  return CoverageWitnessViewSchema.parse({
    state,
    vaultId: input.vaultId,
    runId: input.runId,
    cellKey: input.cellKey,
    witness: state === 'available' ? input.witness : null,
    text: state === 'available' ? retained : null,
    textBasis: 'retained_registered_range',
    sourceCompleteness: 'unknown',
    reasonCodes: ['ONLY_RETAINED_REGISTERED_RANGE']
  })
}
function preview(): WorkPreview {
  return {
    previewToken: id(7),
    expiresAt: Date.now() + 600000,
    vaultId: 'vault',
    scopeHash: 'a'.repeat(64),
    baseManifestId: id(9),
    permissionHash: 'a'.repeat(64),
    configurationHash: 'a'.repeat(64),
    work: request,
    actualTargets: [other],
    requiredCapabilities: [],
    unprocessed: [],
    authorizations: [],
    cost: unknown,
    budget: { maxTokens: 0, maxModelCalls: 0, maxDurationMs: 1, maxCost: 0, currency: 'USD' },
    budgetState: 'within',
    evaluation: null
  }
}
let root: Root, client: QueryClient, container: HTMLElement, stopCache: () => void
beforeEach(() => {
  notifyManager.setNotifyFunction((callback) => callback())
  notifyManager.setScheduler((callback) => callback())
  const dom = parseHTML('<html><body><div id="root"></div></body></html>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.document)
  vi.stubGlobal('HTMLElement', dom.window.HTMLElement)
  vi.stubGlobal('HTMLFormElement', dom.window.HTMLFormElement)
  vi.stubGlobal('HTMLInputElement', dom.window.HTMLInputElement)
  vi.stubGlobal('navigator', dom.window.navigator)
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Object.defineProperty(dom.window, 'platform', { configurable: true, value: { os: 'darwin' } })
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
  for (const mock of [f.matrix, f.resources, f.witness, f.supplement, f.list, f.detail, f.preview, f.confirm, f.status]) mock.mockReset()
  f.events.clear()
  f.subscribers.clear()
  f.location = {
    vaultId: 'vault',
    authorityGeneration: 0,
    prefs: { restore: { type: 'run', runId: id(1) }, filters: {} },
    session: { scope: { type: 'current' }, search: '', traceTarget: { messageId: 'message', conversationId: 'conversation' } }
  }
  f.list.mockResolvedValue({
    ok: true,
    data: { items: [{ id: id(1), createdAt: 1, query: 'Run one', retentionState: 'available', intent: 'chat' }], nextCursor: null }
  })
  f.detail.mockImplementation(async (input: CoverageReadInput) => ({
    ok: true,
    data: {
      state: 'available',
      run: { id: input.runId, query: 'Run one', parentRunId: null, manifestId: id(9), intent: 'chat' },
      captureState: 'partial',
      lexicalBinding: null,
      vectorBinding: { state: 'not_collected' },
      stages: [],
      candidates: { items: [], nextCursor: null }
    }
  }))
  f.matrix.mockImplementation(async (input: CoverageReadInput) => ({ ok: true, data: matrix(input) }))
  f.resources.mockImplementation(async (input: CoverageReadInput) => ({ ok: true, data: resources(input) }))
  f.witness.mockImplementation(async (input: CoverageWitnessInput) => ({ ok: true, data: witnessView(input) }))
  f.supplement.mockImplementation(async (input: { cellKey: string }) => ({
    ok: true,
    data: { state: 'ready', cellKey: input.cellKey, request, reasonCodes: [] }
  }))
  f.preview.mockImplementation(async () => ({ ok: true, data: preview() }))
  f.confirm.mockResolvedValue({
    ok: true,
    data: { vaultId: 'vault', jobId: id(7), status: 'queued', actualTargets: [other], unprocessed: [] }
  })
  f.status.mockResolvedValue({ ok: true, data: { jobId: id(7), status: 'complete', runId: id(8), parentRunId: id(1), reasonCodes: [] } })
  Object.defineProperty(dom.window, 'jiwei', {
    configurable: true,
    value: {
      knowledgeHealth: {
        listRuns: f.list,
        runDetail: f.detail,
        readCoverageMatrix: f.matrix,
        readResourceWaterfall: f.resources,
        readCoverageWitness: f.witness,
        readCoverageSupplement: f.supplement,
        previewWork: f.preview,
        confirmWork: f.confirm,
        workStatus: f.status
      }
    }
  })
  Object.defineProperty(dom.window, 'jiweiEvents', {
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
  notifyManager.setNotifyFunction((callback) => callback())
  notifyManager.setScheduler((callback) => setTimeout(callback, 0))
  vi.unstubAllGlobals()
})
async function ready(check: () => void) {
  await vi.waitFor(async () => {
    await act(async () => {})
    check()
  })
}
async function click(selector: string) {
  await act(async () => container.querySelector(selector)!.dispatchEvent(new window.Event('click', { bubbles: true })))
}
async function mount() {
  const { RetrievalTab } = await import('./RetrievalTab')
  await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(RetrievalTab, { advanced: false }))))
  await ready(() => expect(container.querySelector('[data-testid="coverage-matrix-table"]')).not.toBeNull())
}
const secondCell = `[data-cell-key="${'2'.repeat(64)}"]`
async function openWitness() {
  await click(`${secondCell} [data-testid="coverage-witness"]`)
  await ready(() => expect(container.textContent).toContain(retained))
}
async function selectSource() {
  await act(async () => {
    const input = container.querySelectorAll<HTMLInputElement>('[data-testid="coverage-source-picker"] input')[1]
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'checked')!.set!.call(input, true)
    input.dispatchEvent(new window.Event('click', { bubbles: true }))
  })
}
it('mounts actual coverage readers in the selected run and drills into the clicked cell exact retained range without native coordinates', async () => {
  await mount()
  expect(f.matrix).toHaveBeenCalledWith({ vaultId: 'vault', runId: id(1), conversationId: 'conversation', pageSize: 50 })
  expect(f.resources).toHaveBeenCalledWith({ vaultId: 'vault', runId: id(1), conversationId: 'conversation', pageSize: 50 })
  expect(f.witness).not.toHaveBeenCalled()
  await openWitness()
  expect(f.witness).toHaveBeenCalledExactlyOnceWith({
    vaultId: 'vault',
    runId: id(1),
    conversationId: 'conversation',
    cellKey: '2'.repeat(64),
    witness
  })
  expect(container.querySelector('[data-testid="coverage-witness-text"]')?.textContent).toBe(retained)
  expect(container.querySelector('script')).toBeNull()
  expect(f.preview).not.toHaveBeenCalled()
  expect(f.confirm).not.toHaveBeenCalled()
})
it('keeps matrix and resource cursors independent and can return to their previous page', async () => {
  await mount()
  await click('[data-testid="coverage-next"]')
  await ready(() =>
    expect(f.matrix).toHaveBeenLastCalledWith({
      vaultId: 'vault',
      runId: id(1),
      conversationId: 'conversation',
      pageSize: 50,
      cursor: 'actual-matrix-cursor'
    })
  )
  expect(f.resources).toHaveBeenCalledTimes(1)
  await click('[data-testid="resource-next"]')
  await ready(() =>
    expect(f.resources).toHaveBeenLastCalledWith({
      vaultId: 'vault',
      runId: id(1),
      conversationId: 'conversation',
      pageSize: 50,
      cursor: 'actual-resource-cursor'
    })
  )
  await click('[data-testid="coverage-previous"]')
  await click('[data-testid="resource-previous"]')
  await ready(() => {
    expect(f.matrix.mock.calls.at(-1)?.[0].cursor).toBeUndefined()
    expect(f.resources.mock.calls.at(-1)?.[0].cursor).toBeUndefined()
  })
})
it('reads only the clicked cell selected source subset before using the existing explicit preview, confirm, status and new-run path', async () => {
  await mount()
  await selectSource()
  await click(`${secondCell} [data-testid="coverage-supplement"]`)
  await ready(() =>
    expect(
      container.querySelector('[data-testid="coverage-supplement-panel"] [data-testid="health-reexecution-preview-button"]')
    ).not.toBeNull()
  )
  expect(f.supplement).toHaveBeenCalledExactlyOnceWith({
    vaultId: 'vault',
    runId: id(1),
    conversationId: 'conversation',
    cellKey: '2'.repeat(64),
    sourceRefs: [other]
  })
  expect(f.preview).not.toHaveBeenCalled()
  expect(f.confirm).not.toHaveBeenCalled()
  expect(container.querySelector('[data-testid="coverage-supplement-panel"] option[value="answer"]')).toBeNull()
  await click('[data-testid="coverage-supplement-panel"] [data-testid="health-reexecution-preview-button"]')
  expect(f.preview).toHaveBeenCalledExactlyOnceWith(request)
  expect(f.confirm).not.toHaveBeenCalled()
  await click('[data-testid="coverage-supplement-panel"] [data-testid="health-reexecution-confirm"]')
  expect(f.confirm).toHaveBeenCalledExactlyOnceWith({ previewToken: id(7), idempotencyKey: expect.any(String) })
  await ready(() =>
    expect(
      container.querySelector('[data-testid="coverage-supplement-panel"] [data-testid="health-reexecution-status"]')?.textContent
    ).toContain('Open the new run')
  )
  const open = [...container.querySelectorAll<HTMLButtonElement>('[data-testid="coverage-supplement-panel"] button')].find(
    (button) => button.textContent === 'Open the new run'
  )!
  await act(async () => open.click())
  await ready(() =>
    expect(f.detail).toHaveBeenLastCalledWith({ vaultId: 'vault', runId: id(8), conversationId: undefined, cursor: undefined })
  )
  expect(f.list.mock.calls.length).toBeGreaterThan(1)
})
it.each(['restricted', 'expired', 'not_collected', 'error'] as const)(
  'removes the old retained witness when the same query key freshly returns %s',
  async (state) => {
    await mount()
    await openWitness()
    f.witness.mockImplementationOnce(async (input: CoverageWitnessInput) =>
      state === 'error' ? { ok: false, error: { code: 'RESTRICTED' } } : { ok: true, data: witnessView(input, state) }
    )
    await act(async () => f.events.get('knowledgeHealth:changed')?.forEach((listener) => listener()))
    await ready(() => {
      expect(f.witness).toHaveBeenCalledTimes(2)
      expect(container.querySelector('[data-testid="coverage-witness-text"]')).toBeNull()
      expect(container.textContent).not.toContain(retained)
    })
    expect(f.preview).not.toHaveBeenCalled()
  }
)
it('removes child evidence and supplementary actions when the current matrix becomes restricted', async () => {
  await mount()
  await openWitness()
  await selectSource()
  await click(`${secondCell} [data-testid="coverage-supplement"]`)
  await ready(() =>
    expect(
      container.querySelector('[data-testid="coverage-supplement-panel"] [data-testid="health-reexecution-preview-button"]')
    ).not.toBeNull()
  )
  f.matrix.mockImplementationOnce(async (input: CoverageReadInput) => ({
    ok: true,
    data: CoverageMatrixSchema.parse({
      ...matrix(input),
      state: 'restricted',
      queryPlanId: null,
      scopeHash: null,
      cells: [],
      sources: [],
      nextCursor: null,
      total: unknown,
      sourceTotal: unknown
    })
  }))
  await act(async () => f.events.get('knowledgeHealth:changed')?.forEach((listener) => listener()))
  await ready(() => {
    expect(container.querySelector('[data-testid="coverage-matrix-table"]')).toBeNull()
    expect(container.querySelector('[data-testid="coverage-witness-panel"]')).toBeNull()
    expect(container.querySelector('[data-testid="coverage-supplement-panel"]')).toBeNull()
    expect(container.textContent).not.toContain(retained)
  })
  expect(f.preview).not.toHaveBeenCalled()
  const witnessReads = f.witness.mock.calls.length,
    supplementReads = f.supplement.mock.calls.length
  await act(async () => f.events.get('knowledgeHealth:changed')?.forEach((listener) => listener()))
  await ready(() => expect(container.querySelector('[data-testid="coverage-matrix-table"]')).not.toBeNull())
  expect(container.querySelector('[data-testid="coverage-witness-panel"]')).toBeNull()
  expect(container.querySelector('[data-testid="coverage-supplement-panel"]')).toBeNull()
  expect(f.witness).toHaveBeenCalledTimes(witnessReads)
  expect(f.supplement).toHaveBeenCalledTimes(supplementReads)
})
it('cancels pending witness and supplementary metadata on same-key authority invalidation so late replies cannot revive them', async () => {
  await mount()
  let resolveWitness!: (value: unknown) => void, resolveSupplement!: (value: unknown) => void
  f.witness.mockReturnValueOnce(
    new Promise((resolve) => {
      resolveWitness = resolve
    })
  )
  f.supplement.mockReturnValueOnce(
    new Promise((resolve) => {
      resolveSupplement = resolve
    })
  )
  await click(`${secondCell} [data-testid="coverage-witness"]`)
  await selectSource()
  await click(`${secondCell} [data-testid="coverage-supplement"]`)
  await ready(() => {
    expect(f.witness).toHaveBeenCalledTimes(1)
    expect(f.supplement).toHaveBeenCalledTimes(1)
  })
  const witnessInput = f.witness.mock.calls[0][0]
  await act(async () => f.events.get('knowledge:invalidated')?.forEach((listener) => listener()))
  expect(container.querySelector('[data-testid="coverage-witness-panel"]')).toBeNull()
  expect(container.querySelector('[data-testid="coverage-supplement-panel"]')).toBeNull()
  await act(async () => {
    resolveWitness({ ok: true, data: witnessView(witnessInput) })
    resolveSupplement({ ok: true, data: { state: 'ready', cellKey: '2'.repeat(64), request, reasonCodes: [] } })
  })
  expect(container.textContent).not.toContain(retained)
  expect(container.querySelector('[data-testid="coverage-supplement-panel"]')).toBeNull()
  expect(f.preview).not.toHaveBeenCalled()
  expect(
    JSON.stringify(
      client
        .getQueryCache()
        .getAll()
        .map((query) => query.state.data)
    )
  ).not.toContain(retained)
})
it.each(['authority', 'scope', 'conversation', 'vault'] as const)(
  'clears a retained witness on %s owner change and rejects a late old-owner response',
  async (kind) => {
    await mount()
    await openWitness()
    let resolve!: (value: unknown) => void
    f.witness.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done
      })
    )
    await act(async () => {
      void client.refetchQueries({ predicate: (query) => query.queryKey.includes('coverage-witness') })
    })
    await ready(() => expect(f.witness).toHaveBeenCalledTimes(2))
    const original = f.witness.mock.calls[0][0]
    await act(async () => {
      f.location = {
        ...f.location,
        ...(kind === 'authority' ? { authorityGeneration: 1 } : {}),
        ...(kind === 'vault' ? { vaultId: null } : {}),
        session: {
          ...f.location.session,
          ...(kind === 'scope' ? { scope: { type: 'vault', vaultId: 'vault' } as HealthScope } : {}),
          ...(kind === 'conversation' ? { traceTarget: { messageId: 'another-message', conversationId: 'another-conversation' } } : {})
        }
      }
      f.subscribers.forEach((listener) => listener())
    })
    expect(container.textContent).not.toContain(retained)
    await act(async () => resolve({ ok: true, data: witnessView(original) }))
    expect(container.textContent).not.toContain(retained)
    expect(container.querySelector('[data-testid="coverage-witness-panel"]')).toBeNull()
    if (kind === 'conversation') await ready(() => expect(f.matrix.mock.calls.at(-1)?.[0].conversationId).toBe('another-conversation'))
  }
)
it('does not accept a ready supplementary request for a different source subset', async () => {
  f.supplement.mockResolvedValueOnce({
    ok: true,
    data: {
      state: 'ready',
      cellKey: '2'.repeat(64),
      request: { ...request, scope: { ...request.scope, hardScope: [ref, other] } },
      reasonCodes: []
    }
  })
  await mount()
  await selectSource()
  await click(`${secondCell} [data-testid="coverage-supplement"]`)
  await ready(() => expect(container.querySelector('[data-testid="coverage-supplement-panel"] [role="alert"]')).not.toBeNull())
  expect(container.querySelector('[data-testid="coverage-supplement-panel"] [data-testid="health-reexecution-preview-button"]')).toBeNull()
  expect(f.preview).not.toHaveBeenCalled()
})
