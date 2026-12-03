import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider, notifyManager } from '@tanstack/react-query'
import { parseHTML } from 'linkedom'
import { defaultHealthLocationPrefs, type EvaluationDefinitionConfiguration, type WorkPreview } from '@shared/knowledgeHealth'
import { EvaluationModelBindingSchema } from '@shared/ragCore'
import { RETRIEVAL_EVALUATION_METRIC } from '@shared/ragRetrievalEvaluation'
import { healthLocation } from './location'
import { settingsTransition } from '@/lib/settingsTransition'
import { collectSessionManualDrafts } from './manualDraftSession'
vi.mock('./useHealthText', () => ({ useHealthText: () => (key: string) => key }))
vi.mock('@/store/app', () => ({ useApp: { getState: () => ({ openSettings: fixture.openSettings }) } }))
const fixture = vi.hoisted(() => ({
  preview: vi.fn(),
  retrieval: vi.fn(),
  confirm: vi.fn(),
  status: vi.fn(),
  task: vi.fn(),
  open: vi.fn(),
  settingsGet: vi.fn(),
  settingsSet: vi.fn(),
  openSettings: vi.fn(),
  events: new Map<string, Set<() => void>>()
}))
const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`,
  hash = 'a'.repeat(64),
  budget = { maxTokens: 8000, maxModelCalls: 4, maxDurationMs: 120000, maxCost: 0, currency: 'USD' },
  target = { providerId: 'provider', model: 'generation-model', effort: 'off' as const },
  judge = { ...target, model: 'independent-judge' },
  definition: EvaluationDefinitionConfiguration = {
    configurationId: id(3),
    configurationHash: hash,
    metricBaseVersion: 'independent',
    metricVersion: 'configured-v1',
    judgePromptHash: hash,
    judgeParserHash: hash,
    resultKind: 'normal_chain_answer',
    evaluationMode: 'answer',
    dimension: 'answer_quality',
    unit: 'ratio',
    judgeTarget: judge,
    generationBudget: budget,
    judgeBudget: budget,
    createdAt: 1,
    registration: { state: 'registered', reasonCode: null }
  },
  props = { vaultId: 'vault', candidateManifestId: id(1), datasetVersionId: id(2), definition, policyVersion: id(4), onRun: fixture.open },
  key = JSON.stringify(['vault', id(1), id(2), id(3)]),
  draft = {
    target: { providerId: target.providerId, model: target.model },
    effort: 'off' as const,
    repetitions: '1',
    budget: { tokens: '8000', calls: '4', seconds: '120', cost: '0' },
    retained: false
  },
  binding = (model: typeof target) =>
    EvaluationModelBindingSchema.parse({
      id: id(model.model === target.model ? 8 : 9),
      target: model,
      providerKind: 'deepseek',
      endpointIdentity: hash,
      configurationHash: hash,
      profile: {
        model: model.model,
        context: 32000,
        contextSource: 'manual',
        calibrationHash: null,
        imageTokens: null,
        reasoning: 'included-in-output'
      },
      capabilities: {
        vision: false,
        tools: false,
        tier: 'basic',
        context: 32000,
        contextSource: 'manual',
        auto: { vision: false, tools: false, tier: 'basic', context: 32000, contextSource: 'builtin' }
      },
      maxCost: 0,
      currency: 'USD'
    }),
  preview: WorkPreview = {
    previewToken: id(5),
    expiresAt: Date.now() + 600000,
    vaultId: 'vault',
    scopeHash: hash,
    baseManifestId: id(6),
    permissionHash: hash,
    configurationHash: hash,
    work: { type: 'evaluate', plan: { type: 'frozen', evalPlanId: id(7) } },
    actualTargets: [],
    requiredCapabilities: [],
    unprocessed: [],
    authorizations: [],
    cost: { state: 'unknown', value: null, reasonCode: 'ACTUAL_COST_NOT_COLLECTED' },
    budget,
    budgetState: 'within',
    evaluation: {
      planHash: hash,
      matrixHash: hash,
      matrix: { planId: id(7), matrixHash: hash, caseCount: 2, configurationCount: 2, repetitions: 1, frozenN: 4 },
      plan: {
        id: id(7),
        datasetVersionId: id(2),
        evaluationMode: 'answer',
        resultKind: 'normal_chain_answer',
        executionPolicy: null,
        datasetHash: hash,
        rubricHash: hash,
        configurations: [
          {
            id: id(10),
            manifestId: id(1),
            role: 'candidate',
            modelProfileId: id(8),
            strategyHash: hash,
            parserProfileId: null,
            parserBindingN: 0,
            controlHash: hash,
            changedVariables: ['correction']
          }
        ],
        caseCount: 2,
        repetitions: 1,
        modelProfileId: id(8),
        modelBinding: binding(target),
        judgeBinding: {
          version: 'evaluation-model-judge-v1',
          purpose: 'evaluation_judge',
          modelBinding: binding(judge),
          perCellBudget: budget,
          budget
        },
        metricVersion: definition.metricVersion,
        gatePolicyVersion: id(4),
        controlHash: hash,
        judgePromptHash: hash,
        judgeParserHash: hash,
        budget,
        planHash: hash,
        matrixHash: hash,
        frozenAt: null,
        resultSelection: 'first_valid_completion'
      }
    }
  }
const retrievalBudget = { maxTokens: 262144, maxModelCalls: 32, maxDurationMs: 600000, maxCost: 0, currency: 'USD' },
  retrievalPreview: WorkPreview = {
    ...preview,
    budget: retrievalBudget,
    cost: { state: 'known', value: 0, unit: 'USD' },
    evaluation: {
      ...preview.evaluation!,
      matrix: { ...preview.evaluation!.matrix, configurationCount: 1, frozenN: 2 },
      plan: {
        ...preview.evaluation!.plan,
        evaluationMode: 'retrieval',
        resultKind: 'retrieval_only',
        metricVersion: RETRIEVAL_EVALUATION_METRIC,
        modelBinding: null,
        modelProfileId: null,
        judgeBinding: null,
        budget: retrievalBudget,
        configurations: preview.evaluation!.plan.configurations.map((configuration) => ({
          ...configuration,
          role: 'baseline',
          changedVariables: [],
          modelProfileId: null
        }))
      }
    }
  },
  retrievalDraft = {
    ...draft,
    mode: 'retrieval' as const,
    target: { providerId: null, model: null },
    budget: { tokens: '262144', calls: '32', seconds: '600', cost: '0' }
  }
let root: Root, container: HTMLElement, client: QueryClient
beforeAll(async () => {
  await i18n.use(initReactI18next).init({ lng: 'en', fallbackLng: 'en', resources: { en: { translation: {} } } })
})
beforeEach(async () => {
  notifyManager.setScheduler((callback) => queueMicrotask(callback))
  notifyManager.setNotifyFunction((callback) => {
    void act(callback)
  })
  const dom = parseHTML('<html><body><div id="root"></div></body></html>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.document)
  vi.stubGlobal('navigator', dom.window.navigator)
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('getComputedStyle', () => ({ display: 'block', animationName: 'none', getPropertyValue: () => '' }))
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  Object.defineProperty(dom.window, 'platform', { configurable: true, value: { os: 'darwin' } })
  fixture.events.clear()
  fixture.preview.mockResolvedValue({ ok: true, data: preview })
  fixture.retrieval.mockResolvedValue({ ok: true, data: retrievalPreview })
  fixture.settingsGet.mockResolvedValue({ ai: { chat: { providerId: target.providerId, model: target.model }, effort: 'high' } })
  fixture.settingsSet.mockReset()
  fixture.confirm.mockResolvedValue({
    ok: true,
    data: { vaultId: 'vault', jobId: id(11), status: 'queued', actualTargets: [], unprocessed: [] }
  })
  fixture.status.mockResolvedValue({
    ok: true,
    data: { kind: 'evaluate', jobId: id(11), evalRunId: id(12), evalPlanId: id(7), status: 'paused', allowedActions: [], reasonCodes: [] }
  })
  Object.defineProperty(dom.window, 'jiwei', {
    configurable: true,
    value: {
      vaults: { list: async () => [{ id: 'vault', active: true }] },
      providers: {
        list: async () => [
          {
            id: 'provider',
            kind: 'custom',
            name: 'Engineering provider',
            baseUrl: 'https://test.invalid/v1',
            sendEffort: true,
            enabled: true,
            models: ['generation-model', 'independent-judge']
          }
        ]
      },
      settings: { get: fixture.settingsGet, set: fixture.settingsSet },
      knowledgeHealth: {
        getLocationPrefs: async () => ({ ok: true, data: { prefs: defaultHealthLocationPrefs(), notice: null } }),
        previewConfiguredEvaluation: fixture.preview,
        previewRetrievalEvaluation: fixture.retrieval,
        confirmWork: fixture.confirm,
        workStatus: fixture.status,
        taskAction: fixture.task
      }
    }
  })
  Object.defineProperty(dom.window, 'jiweiEvents', {
    configurable: true,
    value: {
      on: (event: string, cb: () => void) => {
        const callbacks = fixture.events.get(event) ?? new Set()
        callbacks.add(cb)
        fixture.events.set(event, callbacks)
        return () => callbacks.delete(cb)
      }
    }
  })
  await healthLocation.hydrate(undefined, () => true)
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
  notifyManager.setNotifyFunction((callback) => callback())
  notifyManager.setScheduler((callback) => setTimeout(callback, 0))
  healthLocation.invalidateSession()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})
const click = (selector: string) =>
  act(async () => container.querySelector(selector)!.dispatchEvent(new window.Event('click', { bubbles: true })))
async function render(populate = true, selectedDefinition: EvaluationDefinitionConfiguration | null = definition) {
  if (populate) healthLocation.updateSession({ evaluationRunDrafts: { [key]: draft } })
  const module = await import('./EvaluationRunPanel').catch(() => null)
  expect(module?.EvaluationRunPanel, 'configured evaluation must expose a real preview and separate confirmation').toBeTypeOf('function')
  await act(async () =>
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(module!.EvaluationRunPanel, { ...props, definition: selectedDefinition })
      )
    )
  )
}
it('registers the actual candidate, dataset, definition and policy while preserving literal run input', async () => {
  await render()
  expect(await settingsTransition.request('leave-run', () => {})).toBe(false)
  await act(async () => {
    expect(await settingsTransition.retainManualDraft()).toBe(true)
  })
  expect(collectSessionManualDrafts(healthLocation.getSnapshot().session)).toMatchObject([
    {
      kind: 'form',
      value: {
        bucket: 'evaluationRunDrafts',
        key,
        selector: {
          kind: 'evaluationRun',
          vaultId: 'vault',
          candidateManifestId: id(1),
          datasetVersionId: id(2),
          configurationId: id(3),
          gatePolicyVersion: id(4)
        },
        data: { repetitions: '1', budget: draft.budget, retained: true }
      }
    }
  ])
  expect(fixture.preview).not.toHaveBeenCalled()
  expect(fixture.confirm).not.toHaveBeenCalled()
})
it('requires explicit generation choices and sends only selectors to the Main preview owner', async () => {
  await render(false)
  expect(container.querySelector<HTMLButtonElement>('[data-testid="evaluation-run-preview"]')?.disabled).toBe(true)
  await act(async () => healthLocation.updateSession({ evaluationRunDrafts: { [key]: draft } }))
  await click('[data-testid="evaluation-run-preview"]')
  expect(fixture.preview).toHaveBeenCalledWith({
    vaultId: 'vault',
    datasetVersionId: id(2),
    candidateManifestId: id(1),
    configurationId: id(3),
    generationTarget: target,
    repetitions: 1,
    budget,
    gatePolicyVersion: id(4)
  })
  expect(fixture.confirm).not.toHaveBeenCalled()
  expect(container.querySelector('[data-testid="evaluation-preview-denominator"]')?.textContent).toBe('4')
  expect(container.querySelector('[data-testid="evaluation-preview-cost"]')?.textContent).toBe('unknown')
  expect(container.querySelector<HTMLButtonElement>('[data-testid="evaluation-run-confirm"]')?.disabled).toBe(true)
})
it('blocks an answer preview without the ordinary chat target and opens AI settings without changing global configuration', async () => {
  fixture.settingsGet.mockResolvedValue({ ai: { chat: { providerId: null, model: null } } })
  await render()
  expect(container.querySelector<HTMLButtonElement>('[data-testid="evaluation-run-preview"]')?.disabled).toBe(true)
  expect(container.querySelector('[data-testid="evaluation-generation-preflight"]')?.getAttribute('data-state')).toBe('unconfigured')
  await click('[data-testid="evaluation-open-ai-settings"]')
  expect(fixture.openSettings).toHaveBeenCalledWith('ai')
  expect(fixture.settingsSet).not.toHaveBeenCalled()
  expect(fixture.preview).not.toHaveBeenCalled()
  await act(async () => healthLocation.updateSession({ evaluationRunDrafts: { [key]: retrievalDraft } }))
  await click('[data-testid="evaluation-run-preview"]')
  expect(fixture.retrieval).toHaveBeenCalledTimes(1)
})
it('explains a generation-target mismatch and only copies the real chat target into the local run draft on explicit choice', async () => {
  const current = { providerId: 'other-provider', model: 'other-chat-model' }
  fixture.settingsGet.mockResolvedValue({ ai: { chat: current } })
  await render()
  expect(container.querySelector<HTMLButtonElement>('[data-testid="evaluation-run-preview"]')?.disabled).toBe(true)
  expect(container.querySelector('[data-testid="evaluation-generation-preflight"]')?.getAttribute('data-state')).toBe('mismatch')
  await click('[data-testid="evaluation-use-chat-target"]')
  expect(healthLocation.getSnapshot().session.evaluationRunDrafts[key].target).toEqual(current)
  expect(container.querySelector('[data-testid="evaluation-generation-preflight"]')?.getAttribute('data-state')).toBe('ready')
  expect(definition.judgeTarget.model).toBe('independent-judge')
  expect(fixture.settingsSet).not.toHaveBeenCalled()
})
it('rechecks actual chat settings before preparing an answer and stops a stale matching cached target from reaching Main preview', async () => {
  await render()
  fixture.settingsGet.mockResolvedValueOnce({ ai: { chat: { providerId: 'changed', model: 'changed-model' } } })
  await click('[data-testid="evaluation-run-preview"]')
  expect(fixture.preview).not.toHaveBeenCalled()
  expect(container.querySelector('[data-testid="evaluation-generation-preflight"]')?.getAttribute('data-state')).toBe('mismatch')
  expect(fixture.settingsSet).not.toHaveBeenCalled()
})
it('shows a settings read failure without private error details and recovers through the actual settings reader', async () => {
  fixture.settingsGet.mockRejectedValueOnce(new Error('PRIVATE_SETTINGS_ERROR_DETAIL'))
  await render()
  expect(container.querySelector('[data-testid="evaluation-generation-preflight"]')?.getAttribute('data-state')).toBe('unavailable')
  expect(container.textContent).not.toContain('PRIVATE_SETTINGS_ERROR_DETAIL')
  expect(container.querySelector<HTMLButtonElement>('[data-testid="evaluation-run-preview"]')?.disabled).toBe(true)
  await click('[data-testid="evaluation-refresh-chat-settings"]')
  expect(container.querySelector('[data-testid="evaluation-generation-preflight"]')?.getAttribute('data-state')).toBe('ready')
  await click('[data-testid="evaluation-run-preview"]')
  expect(fixture.preview).toHaveBeenCalledTimes(1)
  expect(fixture.settingsSet).not.toHaveBeenCalled()
})
it('rechecks the actual ordinary chat target again before confirming a previously valid quote', async () => {
  fixture.preview.mockResolvedValueOnce({ ok: true, data: { ...preview, cost: { state: 'known', value: 0, unit: 'USD' } } })
  await render()
  await click('[data-testid="evaluation-run-preview"]')
  expect(container.querySelector<HTMLButtonElement>('[data-testid="evaluation-run-confirm"]')?.disabled).toBe(false)
  fixture.settingsGet.mockResolvedValueOnce({ ai: { chat: { providerId: 'changed', model: 'changed-model' } } })
  await click('[data-testid="evaluation-run-confirm"]')
  expect(fixture.confirm).not.toHaveBeenCalled()
  expect(container.querySelector('[data-testid="evaluation-generation-preflight"]')?.getAttribute('data-state')).toBe('mismatch')
  expect(container.querySelector('[data-testid="evaluation-run-quote"]')).toBeNull()
})
it('previews and confirms actual retrieval without a judge configuration or an answer target', async () => {
  const retrievalKey = JSON.stringify(['vault', id(1), id(2), null])
  await render(false, null)
  expect(container.querySelector<HTMLSelectElement>('[data-testid="evaluation-run-mode"]')?.value).toBe('retrieval')
  expect(container.querySelector('#evaluation-generation-effort')).toBeNull()
  expect(container.textContent).toContain('retrievalHelp')
  await act(async () => healthLocation.updateSession({ evaluationRunDrafts: { [retrievalKey]: retrievalDraft } }))
  await click('[data-testid="evaluation-run-preview"]')
  expect(fixture.retrieval).toHaveBeenCalledWith({
    vaultId: 'vault',
    datasetVersionId: id(2),
    candidateManifestId: id(1),
    repetitions: 1,
    budget: retrievalBudget,
    gatePolicyVersion: id(4)
  })
  expect(fixture.preview).not.toHaveBeenCalled()
  expect(fixture.confirm).not.toHaveBeenCalled()
  expect(container.querySelector<HTMLButtonElement>('[data-testid="evaluation-run-confirm"]')?.disabled).toBe(false)
  await click('[data-testid="evaluation-run-confirm"]')
  expect(fixture.confirm).toHaveBeenCalledTimes(1)
  expect(healthLocation.getSnapshot().session.evaluationRunJobs[retrievalKey]).toMatchObject({ evalPlanId: id(7) })
  await click('[data-testid="evaluation-run-new"]')
  expect(healthLocation.getSnapshot().session.evaluationRunJobs[retrievalKey]).toBeUndefined()
  expect(container.querySelector('[data-testid="evaluation-run-mode"]')).not.toBeNull()
  expect(fixture.confirm).toHaveBeenCalledTimes(1)
  expect(fixture.task).not.toHaveBeenCalled()
})
it('invalidates an answer preview when changing modes and refuses a retrieval quote for a different metric protocol', async () => {
  await render()
  await click('[data-testid="evaluation-run-preview"]')
  expect(container.querySelector('[data-testid="evaluation-run-quote"]')).not.toBeNull()
  await act(async () => {
    const select = container.querySelector<HTMLSelectElement>('[data-testid="evaluation-run-mode"]')!
    select.querySelector<HTMLOptionElement>('option[value="retrieval"]')!.selected = true
    select.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
  expect(container.querySelector('[data-testid="evaluation-run-quote"]')).toBeNull()
  await act(async () => healthLocation.updateSession({ evaluationRunDrafts: { [key]: retrievalDraft } }))
  fixture.retrieval.mockResolvedValueOnce({
    ok: true,
    data: {
      ...retrievalPreview,
      evaluation: {
        ...retrievalPreview.evaluation,
        plan: { ...retrievalPreview.evaluation!.plan, metricVersion: 'an-unrelated-answer-metric' }
      }
    }
  })
  await click('[data-testid="evaluation-run-preview"]')
  expect(container.textContent).toContain('STALE_INPUT')
  expect(container.querySelector('[data-testid="evaluation-run-confirm"]')).toBeNull()
  expect(fixture.confirm).not.toHaveBeenCalled()
})
it('confirms separately, retains its idempotency key on retry and opens only the actual returned run', async () => {
  fixture.preview.mockResolvedValue({ ok: true, data: { ...preview, cost: { state: 'known', value: 0, unit: 'USD' } } })
  fixture.confirm.mockRejectedValueOnce(new Error('transport failed'))
  await render()
  await click('[data-testid="evaluation-run-preview"]')
  await click('[data-testid="evaluation-run-confirm"]')
  await click('[data-testid="evaluation-run-confirm"]')
  expect(fixture.confirm.mock.calls[0][0]).toEqual(fixture.confirm.mock.calls[1][0])
  expect(fixture.confirm.mock.calls[0][0].previewToken).toBe(id(5))
  await vi.waitFor(async () => {
    await act(async () => {})
    expect(container.querySelector('[data-testid="evaluation-job-open-run"]')).not.toBeNull()
  })
  await click('[data-testid="evaluation-job-open-run"]')
  expect(fixture.open).toHaveBeenCalledWith(id(12))
  expect(healthLocation.getSnapshot().session.evaluationRunDrafts[key]).toBeUndefined()
})
it('does not install an outdated preview after a health change invalidates it', async () => {
  let resolve!: (value: unknown) => void
  fixture.preview.mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done
      })
  )
  await render()
  await click('[data-testid="evaluation-run-preview"]')
  await act(async () => {
    ;[...(fixture.events.get('knowledgeHealth:changed') ?? [])].forEach((cb) => cb())
  })
  await act(async () => resolve({ ok: true, data: preview }))
  expect(container.querySelector('[data-testid="evaluation-run-confirm"]')).toBeNull()
})

it('offers only task actions explicitly returned by the real evaluation status owner', async () => {
  const { EvaluationJobProgress } = await import('./EvaluationJobProgress')
  fixture.status.mockResolvedValueOnce({
    ok: true,
    data: {
      kind: 'evaluate',
      jobId: id(11),
      evalRunId: id(12),
      evalPlanId: id(7),
      status: 'paused',
      allowedActions: ['cancel'],
      reasonCodes: []
    }
  })
  fixture.task.mockResolvedValue({ ok: true, data: { jobId: id(11), action: 'cancel', status: 'canceled', checkpointId: null } })
  await act(async () =>
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(EvaluationJobProgress, { vaultId: 'vault', jobId: id(11), evalPlanId: id(7) })
      )
    )
  )
  await vi.waitFor(async () => {
    await act(async () => {})
    expect(container.querySelector('[data-testid="evaluation-job-cancel"]')).not.toBeNull()
  })
  expect(container.querySelector('[data-testid="evaluation-job-resume"]')).toBeNull()
  await click('[data-testid="evaluation-job-cancel"]')
  expect(fixture.task).toHaveBeenCalledWith({ vaultId: 'vault', jobId: id(11), action: 'cancel' })
})
