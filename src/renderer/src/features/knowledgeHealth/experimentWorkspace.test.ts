import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { parseHTML } from 'linkedom'
import type { CloneExperimentPreview, ExperimentComparison } from '@shared/knowledgeExperiments'
import type { EvaluationPlanSummary, HealthScope, SourceRef } from '@shared/knowledgeHealth'
import { subscribeKnowledgeCache } from '../../lib/knowledgeCache'

const f = vi.hoisted(() => ({
  preview: vi.fn(),
  compare: vi.fn(),
  confirm: vi.fn(),
  status: vi.fn(),
  versions: vi.fn(),
  openCase: vi.fn(),
  openEvaluationSetup: vi.fn(),
  openSettings: vi.fn(),
  changeLocation: vi.fn(),
  subscribers: new Set<() => void>(),
  events: new Map<string, Set<() => void>>(),
  location: {
    vaultId: 'vault',
    authorityGeneration: 0,
    prefs: { mode: 'advanced' },
    session: { scope: { type: 'current' } as HealthScope }
  }
}))
vi.mock('react-i18next', async () => {
  const { healthTranslationFixture } = await import('./translationFixture')
  return healthTranslationFixture('en')
})
vi.mock('@/store/app', () => ({ useApp: { getState: () => ({ openSettings: f.openSettings }) } }))
vi.mock('./location', () => ({
  changeHealthLocation: f.changeLocation,
  healthLocation: {
    getSnapshot: () => f.location,
    subscribe: (cb: () => void) => {
      f.subscribers.add(cb)
      return () => f.subscribers.delete(cb)
    }
  }
}))
const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`,
  hash = 'a'.repeat(64),
  ref: SourceRef = { vaultId: 'vault', entityType: 'source', entityId: 'selected-source' },
  plan: EvaluationPlanSummary = {
    id: id(4),
    datasetVersionId: id(5),
    evaluationMode: 'retrieval',
    resultKind: 'retrieval_only',
    executionPolicy: null,
    judgeBinding: null,
    datasetHash: hash,
    rubricHash: hash,
    configurations: [2, 3].map((n) => ({
      id: id(n),
      manifestId: id(20 + n),
      role: n === 2 ? 'baseline' : 'candidate',
      modelProfileId: null,
      strategyHash: hash,
      parserProfileId: id(21),
      parserBindingN: 1,
      controlHash: hash,
      changedVariables: []
    })),
    caseCount: 2,
    repetitions: 1,
    modelProfileId: null,
    modelBinding: null,
    metricVersion: 'lexical-v1',
    gatePolicyVersion: id(6),
    controlHash: hash,
    judgePromptHash: hash,
    judgeParserHash: hash,
    budget: { maxTokens: 4096, maxModelCalls: 4, maxDurationMs: 120000, maxCost: 0, currency: 'USD' },
    planHash: hash,
    matrixHash: hash,
    frozenAt: 1,
    resultSelection: 'first_valid_completion'
  }
function clone(): CloneExperimentPreview {
  return {
    state: 'ready',
    vaultId: 'vault',
    previewToken: id(8),
    expiresAt: Date.now() + 600000,
    source: { evalRunId: id(1), planId: plan.id, planHash: plan.planHash, matrixHash: plan.matrixHash },
    proposed: {
      planId: id(7),
      planHash: 'b'.repeat(64),
      matrixHash: 'c'.repeat(64),
      datasetVersionId: plan.datasetVersionId,
      configurationCount: 2,
      caseCount: 2,
      repetitions: 1,
      frozenN: 4,
      budget: plan.budget
    },
    controls: {
      state: 'incomparable',
      variable: null,
      changedVariables: [],
      checks: [{ control: 'dataset', state: 'same' }],
      basisHash: null,
      reasonCodes: ['NO_CHANGED_VARIABLE']
    },
    execution: 'not_started',
    actualCost: { state: 'unknown', value: null, reasonCode: 'EVALUATION_NOT_EXECUTED' }
  }
}
function comparison(input: {
  left: { evalRunId: string; configurationId: string }
  right: { evalRunId: string; configurationId: string }
  cursor?: string
}): ExperimentComparison {
  const outcome = {
      status: 'complete' as const,
      resultId: id(41),
      runId: id(42),
      executionAttemptId: id(43),
      scoringAttemptId: null,
      effectiveScore: 0.75,
      caseVerdict: 'pass' as const,
      reasonCode: null
    },
    metric = {
      definitionVersion: 'lexical-v1',
      unit: 'ratio',
      eligibleN: 2,
      frozenN: 2,
      attemptedN: 2,
      completedN: 2,
      validN: 2,
      failedN: 0,
      unscoredN: 0,
      invalidatedN: 0,
      excludedByPolicyN: 0,
      officialValue: 0.75,
      diagnosticPartial: 0.75,
      reason: null
    }
  return {
    vaultId: 'vault',
    left: { ...input.left, planId: plan.id },
    right: { ...input.right, planId: input.right.evalRunId === id(1) ? plan.id : id(7) },
    controls: {
      state: 'single_variable',
      variable: 'strategy',
      changedVariables: ['strategy'],
      checks: [
        { control: 'strategy', state: 'changed' },
        { control: 'dataset', state: 'same' }
      ],
      basisHash: hash,
      reasonCodes: []
    },
    overall: {
      state: 'comparable',
      delta: -0.25,
      reasonCode: null,
      left: metric,
      right: { ...metric, officialValue: 0.5, diagnosticPartial: 0.5 }
    },
    denominatorScope: 'both_complete_frozen_matrices',
    counts: {
      leftFrozenN: 2,
      rightFrozenN: 2,
      pairSlots: 2,
      comparableN: 2,
      regressedN: 1,
      improvedN: 0,
      unchangedN: 1,
      unmeasuredN: 0,
      incomparableN: 0
    },
    rows: {
      items: [
        {
          caseId: input.cursor ? id(32) : id(31),
          caseOrdinal: input.cursor ? 2 : 1,
          repetition: 1,
          left: outcome,
          right: { ...outcome, effectiveScore: input.cursor ? 0.75 : 0.5 },
          state: input.cursor ? 'unchanged' : 'regressed',
          delta: input.cursor ? 0 : -0.25,
          reasonCode: null
        }
      ],
      nextCursor: input.cursor ? null : 'actual-pair-cursor',
      total: { state: 'known', value: 2, unit: 'case_repetitions' }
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
  vi.stubGlobal('navigator', dom.window.navigator)
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Object.defineProperty(dom.window, 'platform', { configurable: true, value: { os: 'darwin' } })
  for (const mock of [
    f.preview,
    f.compare,
    f.confirm,
    f.status,
    f.versions,
    f.openCase,
    f.openEvaluationSetup,
    f.openSettings,
    f.changeLocation
  ])
    mock.mockReset()
  f.location = { vaultId: 'vault', authorityGeneration: 0, prefs: { mode: 'advanced' }, session: { scope: { type: 'current' } } }
  f.events.clear()
  f.subscribers.clear()
  f.preview.mockImplementation(async () => ({ ok: true, data: clone() }))
  f.confirm.mockResolvedValue({
    ok: true,
    data: { vaultId: 'vault', jobId: id(9), status: 'queued', actualTargets: [ref], unprocessed: [] }
  })
  f.status.mockResolvedValue({
    ok: true,
    data: { kind: 'evaluate', jobId: id(9), evalPlanId: id(7), evalRunId: id(10), status: 'complete', allowedActions: [], reasonCodes: [] }
  })
  f.compare.mockImplementation(async (input) => ({ ok: true, data: comparison(input) }))
  f.versions.mockResolvedValue({ ok: true, data: { items: [], nextCursor: null, total: { state: 'known', value: 0 } } })
  Object.defineProperty(dom.window, 'jiwei', {
    configurable: true,
    value: {
      providers: { list: async () => [] },
      knowledgeHealth: {
        previewCloneExperiment: f.preview,
        readExperimentComparison: f.compare,
        confirmWork: f.confirm,
        workStatus: f.status,
        strategyVersions: f.versions
      }
    }
  })
  Object.defineProperty(dom.window, 'jiweiEvents', {
    configurable: true,
    value: {
      on: (event: string, cb: () => void) => {
        const list = f.events.get(event) ?? new Set()
        list.add(cb)
        f.events.set(event, list)
        return () => list.delete(cb)
      }
    }
  })
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  stopCache = subscribeKnowledgeCache(client, window.jiweiEvents, {
    onInvalidated() {
      f.location = { ...f.location, authorityGeneration: f.location.authorityGeneration + 1 }
      f.subscribers.forEach((cb) => cb())
    },
    onHealthChange() {}
  })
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
async function mount(runId = id(1), sourcePlan = plan) {
  const { ExperimentWorkspace } = await import('./ExperimentWorkspace')
  await act(async () =>
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(ExperimentWorkspace, {
          vaultId: 'vault',
          evalRunId: runId,
          plan: sourcePlan,
          sourceRef: ref,
          onOpenCase: f.openCase,
          onOpenEvaluationSetup: f.openEvaluationSetup
        })
      )
    )
  )
}
async function click(testId: string) {
  await act(async () => container.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)!.click())
}
async function change(testId: string, value: string) {
  await act(async () => {
    const select = container.querySelector<HTMLSelectElement>(`[data-testid="${testId}"]`)!
    ;[...select.querySelectorAll('option')].find((option) => option.value === value)!.selected = true
    select.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
}
it('keeps the experiment preview when switching between ordinary and professional modes', async () => {
  await mount()
  await click('experiment-clone-prepare')
  await ready(() => expect(container.querySelector('[data-testid="experiment-clone-preview"]')).not.toBeNull())
  const workspace = container.querySelector('[data-testid="experiment-workspace"]')!
  expect(workspace.closest('[hidden]')).toBeNull()
  const setMode = (mode: string) =>
    act(async () => {
      f.location = { ...f.location, prefs: { mode } }
      f.subscribers.forEach((callback) => callback())
    })
  await setMode('simple')
  expect(workspace.closest('[hidden]')).not.toBeNull()
  await setMode('advanced')
  expect(workspace.closest('[hidden]')).toBeNull()
  expect(container.querySelector('[data-testid="experiment-clone-preview"]')).not.toBeNull()
  expect(f.preview).toHaveBeenCalledOnce()
})

it('opens evaluation setup when a retrieval-only run cannot compare generation models', async () => {
  await mount()
  await change('experiment-change', 'generation')
  expect(container.textContent).toContain('Run an answer evaluation before comparing generation models.')
  expect(container.querySelector<HTMLButtonElement>('[data-testid="experiment-clone-prepare"]')!.disabled).toBe(true)
  await click('experiment-open-evaluation-setup')
  expect(f.openEvaluationSetup).toHaveBeenCalledOnce()
  expect(f.preview).not.toHaveBeenCalled()
})

it('opens AI settings from the generation model prerequisite', async () => {
  await mount(id(1), { ...plan, evaluationMode: 'answer' })
  await change('experiment-change', 'generation')
  expect(container.querySelector<HTMLButtonElement>('[data-testid="experiment-clone-prepare"]')!.disabled).toBe(true)
  await click('experiment-open-ai-settings')
  expect(f.openSettings).toHaveBeenCalledExactlyOnceWith('ai')
  expect(f.preview).not.toHaveBeenCalled()
})

it('opens the chosen source in parsing when a different index version is unavailable', async () => {
  await mount(id(1), { ...plan, configurations: [plan.configurations[0]] })
  await change('experiment-change', 'manifest')
  await ready(() => expect(container.textContent).toContain('Create another index version for this source before comparing versions.'))
  await click('experiment-open-source-parsing')
  expect(f.changeLocation).toHaveBeenCalledExactlyOnceWith({ tab: 'parsing', restore: { type: 'source', ref } })
  expect(f.preview).not.toHaveBeenCalled()
})

it('reads an explicitly selected pair of actual frozen configurations and keeps full denominators while paging and opening a case', async () => {
  await mount()
  expect(f.compare).not.toHaveBeenCalled()
  expect(f.preview).not.toHaveBeenCalled()
  expect(f.status).not.toHaveBeenCalled()
  await click('experiment-compare')
  await ready(() => expect(container.querySelector('[data-testid="experiment-case-row"]')).not.toBeNull())
  expect(f.compare).toHaveBeenCalledExactlyOnceWith({
    vaultId: 'vault',
    left: { evalRunId: id(1), configurationId: id(2) },
    right: { evalRunId: id(1), configurationId: id(3) },
    pageSize: 20
  })
  const denominator = container.querySelector('[data-testid="experiment-denominators"]')!.textContent
  await click('experiment-case-open')
  expect(f.openCase).toHaveBeenCalledExactlyOnceWith(id(31))
  await click('experiment-next')
  await ready(() => expect(f.compare.mock.calls.at(-1)?.[0].cursor).toBe('actual-pair-cursor'))
  expect(container.querySelector('[data-testid="experiment-denominators"]')!.textContent).toBe(denominator)
  expect(f.confirm).not.toHaveBeenCalled()
})
it('previews a new immutable plan before existing confirmation and pairs only the actual job status run', async () => {
  f.confirm.mockImplementationOnce(async () => {
    f.events.get('knowledgeHealth:changed')?.forEach((cb) => cb())
    await new Promise((resolve) => setTimeout(resolve, 0))
    return { ok: true, data: { vaultId: 'vault', jobId: id(9), status: 'queued', actualTargets: [ref], unprocessed: [] } }
  })
  await mount()
  await click('experiment-clone-prepare')
  await ready(() => expect(container.querySelector('[data-testid="experiment-clone-preview"]')).not.toBeNull())
  expect(f.preview).toHaveBeenCalledExactlyOnceWith({ vaultId: 'vault', sourceRunId: id(1), change: { type: 'none' } })
  expect(f.confirm).not.toHaveBeenCalled()
  expect(f.status).not.toHaveBeenCalled()
  expect(f.compare).not.toHaveBeenCalled()
  await click('experiment-clone-confirm')
  await ready(() => expect(f.compare).toHaveBeenCalled())
  expect(f.confirm).toHaveBeenCalledExactlyOnceWith({ previewToken: id(8), idempotencyKey: expect.any(String) })
  expect(f.status).toHaveBeenCalledWith({ vaultId: 'vault', jobId: id(9) })
  expect(f.compare).toHaveBeenLastCalledWith({
    vaultId: 'vault',
    left: { evalRunId: id(1), configurationId: id(2) },
    right: { evalRunId: id(10), configurationId: id(2) },
    pageSize: 20
  })
  expect(container.querySelector('[data-testid="evaluation-job-status"]')).not.toBeNull()
  await act(async () => f.events.get('jobs:changed')?.forEach((cb) => cb()))
  await ready(() => expect(container.querySelector('[data-testid="experiment-case-row"]')).not.toBeNull())
  expect(container.querySelector('[data-testid="evaluation-job-status"]')).not.toBeNull()
  expect(f.confirm).toHaveBeenCalledOnce()
  f.compare.mockResolvedValueOnce({ ok: false, error: { code: 'RESTRICTED' } })
  await click('experiment-refresh')
  await ready(() => expect(container.querySelector('[data-testid="experiment-case-row"]')).toBeNull())
  expect(container.querySelector('[data-testid="evaluation-job-status"]')).not.toBeNull()
  await click('experiment-another-clone')
  expect(container.querySelector('[data-testid="evaluation-job-status"]')).toBeNull()
  expect(container.querySelector<HTMLButtonElement>('[data-testid="experiment-clone-prepare"]')!.disabled).toBe(false)
})
it('never pairs a claimed clone run when the actual job status does not prove the previewed plan', async () => {
  f.status.mockResolvedValue({
    ok: true,
    data: { kind: 'evaluate', jobId: id(9), evalPlanId: id(99), evalRunId: id(10), status: 'complete', allowedActions: [], reasonCodes: [] }
  })
  await mount()
  await click('experiment-clone-prepare')
  await ready(() => expect(container.querySelector('[data-testid="experiment-clone-preview"]')).not.toBeNull())
  await click('experiment-clone-confirm')
  await ready(() => expect(container.textContent).toContain('STALE_INPUT'))
  expect(f.status).toHaveBeenCalledWith({ vaultId: 'vault', jobId: id(9) })
  expect(f.compare).not.toHaveBeenCalled()
  expect(container.querySelector('[data-testid="experiment-case-row"]')).toBeNull()
})
it('keeps the real confirmed clone handle when its own notification retires an older comparison cursor before the receipt', async () => {
  let committed = false
  f.compare.mockImplementation(async (input) =>
    committed && input.right.evalRunId === id(1) ? { ok: false, error: { code: 'STALE_INPUT' } } : { ok: true, data: comparison(input) }
  )
  f.confirm.mockImplementationOnce(async () => {
    committed = true
    f.events.get('knowledgeHealth:changed')?.forEach((cb) => cb())
    await new Promise((resolve) => setTimeout(resolve, 0))
    return { ok: true, data: { vaultId: 'vault', jobId: id(9), status: 'queued', actualTargets: [ref], unprocessed: [] } }
  })
  await mount()
  await click('experiment-compare')
  await ready(() => expect(container.querySelector('[data-testid="experiment-case-row"]')).not.toBeNull())
  await click('experiment-next')
  await ready(() => expect(f.compare.mock.calls.at(-1)?.[0].cursor).toBe('actual-pair-cursor'))
  await click('experiment-clone-prepare')
  await ready(() => expect(container.querySelector('[data-testid="experiment-clone-preview"]')).not.toBeNull())
  await click('experiment-clone-confirm')
  await ready(() => expect(container.querySelector('[data-testid="evaluation-job-status"]')).not.toBeNull())
  expect(f.status).toHaveBeenCalledWith({ vaultId: 'vault', jobId: id(9) })
  expect(f.confirm).toHaveBeenCalledOnce()
  expect(f.preview).toHaveBeenCalledOnce()
  expect(container.querySelector('[data-testid="experiment-clone-preview"]')).toBeNull()
})
it('offers only actual manifest identities and retires an earlier clone preview when the chosen change is edited', async () => {
  await mount()
  await click('experiment-clone-prepare')
  await ready(() => expect(container.querySelector('[data-testid="experiment-clone-preview"]')).not.toBeNull())
  await change('experiment-change', 'manifest')
  await ready(() => expect(f.versions).toHaveBeenCalled())
  expect(container.querySelector('[data-testid="experiment-clone-preview"]')).toBeNull()
  const choices = [...container.querySelectorAll<HTMLOptionElement>('[data-testid="experiment-manifest"] option')]
  expect(choices.map((option) => option.value)).toEqual(['', id(22), id(23)])
  expect(choices.map((option) => option.textContent)).toEqual(['Choose a version', 'Frozen index 1', 'Frozen index 2'])
  await change('experiment-manifest', id(23))
  await click('experiment-clone-prepare')
  expect(f.preview).toHaveBeenLastCalledWith({
    vaultId: 'vault',
    sourceRunId: id(1),
    change: { type: 'manifest', configurationId: id(2), manifestId: id(23) }
  })
  expect(f.confirm).not.toHaveBeenCalled()
})
it('hides a fresh denied comparison and pending clone without restoring them from an ordinary notification', async () => {
  await mount()
  await click('experiment-compare')
  await click('experiment-clone-prepare')
  await ready(() => expect(container.querySelector('[data-testid="experiment-clone-preview"]')).not.toBeNull())
  f.compare.mockResolvedValueOnce({ ok: false, error: { code: 'RESTRICTED' } })
  await click('experiment-refresh')
  await ready(() => {
    expect(container.querySelector('[data-testid="experiment-case-row"]')).toBeNull()
    expect(container.querySelector('[data-testid="experiment-clone-preview"]')).toBeNull()
  })
  const reads = f.compare.mock.calls.length
  await act(async () => f.events.get('knowledgeHealth:changed')?.forEach((cb) => cb()))
  expect(f.compare).toHaveBeenCalledTimes(reads)
  expect(f.confirm).not.toHaveBeenCalled()
  await click('experiment-compare')
  await ready(() => expect(container.querySelector('[data-testid="experiment-case-row"]')).not.toBeNull())
  expect(container.querySelector('[data-testid="experiment-clone-preview"]')).toBeNull()
})
it('suppresses a late clone preview after the real authority barrier and a late pair from a replaced source run', async () => {
  let resolvePreview!: (value: unknown) => void, resolvePair!: (value: unknown) => void
  f.preview.mockReturnValueOnce(
    new Promise((done) => {
      resolvePreview = done
    })
  )
  await mount()
  await click('experiment-clone-prepare')
  await act(async () => f.events.get('knowledge:invalidated')?.forEach((cb) => cb()))
  await act(async () => resolvePreview({ ok: true, data: clone() }))
  expect(container.querySelector('[data-testid="experiment-clone-preview"]')).toBeNull()
  expect(f.confirm).not.toHaveBeenCalled()
  f.compare.mockReturnValueOnce(
    new Promise((done) => {
      resolvePair = done
    })
  )
  await click('experiment-compare')
  const old = f.compare.mock.calls.at(-1)![0]
  await mount(id(11))
  await act(async () => resolvePair({ ok: true, data: comparison(old) }))
  expect(container.querySelector('[data-testid="experiment-case-row"]')).toBeNull()
  expect(f.compare).toHaveBeenCalledOnce()
})
