import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider, notifyManager } from '@tanstack/react-query'
import { parseHTML } from 'linkedom'
import { defaultHealthLocationPrefs, type EvaluationDefinitionConfiguration } from '@shared/knowledgeHealth'
import { healthLocation } from './location'
import { settingsTransition } from '@/lib/settingsTransition'
import { collectSessionManualDrafts } from './manualDraftSession'
vi.mock('./useHealthText', () => ({ useHealthText: () => (key: string) => key }))

const fixture = vi.hoisted(() => ({ list: vi.fn(), save: vi.fn(), selected: vi.fn(), events: new Map<string, Set<() => void>>() }))
const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`,
  budget = { maxTokens: 2000, maxModelCalls: 2, maxDurationMs: 60000, maxCost: 0, currency: 'USD' },
  configuration: EvaluationDefinitionConfiguration = {
    configurationId: id(1),
    configurationHash: 'a'.repeat(64),
    metricBaseVersion: 'independent',
    metricVersion: 'independent:config:actual',
    judgePromptHash: 'b'.repeat(64),
    judgeParserHash: 'c'.repeat(64),
    resultKind: 'normal_chain_answer',
    evaluationMode: 'answer',
    dimension: 'answer_quality',
    unit: 'ratio',
    judgeTarget: { providerId: 'provider', model: 'explicit-judge', effort: 'off' },
    generationBudget: budget,
    judgeBudget: budget,
    createdAt: 1,
    registration: { state: 'registered', reasonCode: null }
  },
  draft = () => ({
    target: { providerId: 'provider', model: 'explicit-judge' },
    effort: 'off' as const,
    generation: { tokens: '2000', calls: '2', seconds: '60', cost: '0' },
    judge: { tokens: '2000', calls: '2', seconds: '60', cost: '0' },
    retained: false
  })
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
  fixture.list.mockResolvedValue({ ok: true, data: { items: [configuration], total: { state: 'known', value: 1 }, nextCursor: null } })
  fixture.save.mockResolvedValue({ ok: true, data: configuration })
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
            models: ['explicit-judge']
          }
        ]
      },
      knowledgeHealth: {
        getLocationPrefs: async () => ({ ok: true, data: { prefs: defaultHealthLocationPrefs(), notice: null } }),
        listEvaluationDefinitions: fixture.list,
        configureEvaluationDefinition: fixture.save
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
async function render(advanced = false) {
  const module = await import('./EvaluationDefinitionPanel').catch(() => null)
  expect(module?.EvaluationDefinitionPanel, 'saved definitions need an actual selection and explicit configuration surface').toBeTypeOf(
    'function'
  )
  await act(async () =>
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(module!.EvaluationDefinitionPanel, { vaultId: 'vault', onSelected: fixture.selected, advanced })
      )
    )
  )
  await click('[data-testid="evaluation-definition-open"]')
  await vi.waitFor(async () => {
    await act(async () => {})
    expect(container.querySelector('[data-testid="evaluation-definition-select"]')).not.toBeNull()
  })
}
it('selects the exact saved configuration without equating registration with availability or quality', async () => {
  await render()
  expect(fixture.selected).not.toHaveBeenCalled()
  await click('[data-testid="evaluation-definition-select"]')
  expect(fixture.selected).toHaveBeenCalledWith(configuration)
  expect(container.querySelector('[data-testid="evaluation-definition-select"]')?.textContent).toBe('select')
  expect(container.textContent).toContain('registrationHelp')
  expect(fixture.save).not.toHaveBeenCalled()
})
it('shows a usable explanation for an unavailable configuration in simple mode', async () => {
  fixture.list.mockResolvedValue({
    ok: true,
    data: {
      items: [{ ...configuration, registration: { state: 'unconfigured', reasonCode: 'EVALUATION_PROTOCOL_UNAVAILABLE' } }],
      total: { state: 'known', value: 1 },
      nextCursor: null
    }
  })
  await render()
  expect(container.textContent).toContain('explicit-judge')
  expect(container.textContent).toContain('protocolUnavailable')
  expect(container.textContent).not.toContain(configuration.configurationId)
  expect(container.textContent).not.toContain(configuration.metricVersion)
  expect(container.textContent).not.toContain('EVALUATION_PROTOCOL_UNAVAILABLE')
  const select = container.querySelector<HTMLButtonElement>('[data-testid="evaluation-definition-select"]')!
  expect(select.disabled).toBe(true)
})
it('keeps immutable configuration identifiers in a closed professional disclosure', async () => {
  await render(true)
  const technical = container.querySelector('details')!
  expect(technical.hasAttribute('open')).toBe(false)
  expect(technical.textContent).toContain(configuration.configurationId)
  expect(technical.textContent).toContain(configuration.metricVersion)
})
it('keeps both budgets and the independent judge target empty until the user supplies them', async () => {
  await render()
  await click('[data-testid="evaluation-definition-new"]')
  expect(container.querySelector<HTMLButtonElement>('[data-testid="evaluation-definition-save"]')?.disabled).toBe(true)
  expect([...container.querySelectorAll<HTMLInputElement>('input[type="number"]')].every((input) => input.value === '')).toBe(true)
  expect(fixture.save).not.toHaveBeenCalled()
})
it('registers the complete unfinished definition with its actual vault before retaining it', async () => {
  await render()
  await act(async () =>
    healthLocation.updateSession({ evaluationDefinitionDrafts: { vault: { ...draft(), judge: { ...draft().judge, cost: '' } } } })
  )
  await click('[data-testid="evaluation-definition-new"]')
  expect(await settingsTransition.request('leave-definition', () => {})).toBe(false)
  await act(async () => {
    expect(await settingsTransition.retainManualDraft()).toBe(true)
  })
  expect(collectSessionManualDrafts(healthLocation.getSnapshot().session)).toMatchObject([
    {
      kind: 'form',
      value: {
        bucket: 'evaluationDefinitionDrafts',
        key: 'vault',
        selector: { kind: 'evaluationDefinition', vaultId: 'vault' },
        data: { judge: { cost: '' }, retained: true }
      }
    }
  ])
  expect(fixture.save).not.toHaveBeenCalled()
})
it('saves only the explicit target and separate budgets and keeps the actual returned immutable identity', async () => {
  await render()
  await act(async () => healthLocation.updateSession({ evaluationDefinitionDrafts: { vault: draft() } }))
  await click('[data-testid="evaluation-definition-new"]')
  await click('[data-testid="evaluation-definition-save"]')
  expect(fixture.save).toHaveBeenCalledWith({
    vaultId: 'vault',
    judgeTarget: configuration.judgeTarget,
    generationBudget: budget,
    judgeBudget: budget
  })
  expect(fixture.selected).toHaveBeenCalledWith(configuration)
  expect(healthLocation.getSnapshot().session.evaluationDefinitionDrafts.vault).toBeUndefined()
})
it('ignores a delayed save after authority invalidation instead of installing its configuration or clearing a new draft', async () => {
  let resolve!: (value: unknown) => void
  fixture.save.mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done
      })
  )
  await render()
  await act(async () => healthLocation.updateSession({ evaluationDefinitionDrafts: { vault: draft() } }))
  await click('[data-testid="evaluation-definition-new"]')
  await click('[data-testid="evaluation-definition-save"]')
  await act(async () => {
    healthLocation.invalidateSession()
    healthLocation.updateSession({ evaluationDefinitionDrafts: { vault: { ...draft(), retained: true } } })
  })
  await act(async () => resolve({ ok: true, data: configuration }))
  expect(fixture.selected).not.toHaveBeenCalled()
  expect(healthLocation.getSnapshot().session.evaluationDefinitionDrafts.vault?.retained).toBe(true)
})

it('submits the same official model effort shown by the selector', async () => {
  const target = { providerId: 'provider', model: 'gpt-6-astra' }
  await render()
  await act(async () => healthLocation.updateSession({ evaluationDefinitionDrafts: { vault: { ...draft(), target } } }))
  await click('[data-testid="evaluation-definition-new"]')
  // Use the configured provider inventory already consumed by ModelPicker.
  await act(async () => {
    client.setQueryData(
      ['providers'],
      [
        {
          id: target.providerId,
          kind: 'openai',
          name: 'Official OpenAI',
          baseUrl: 'https://api.openai.com/v1',
          sendEffort: true,
          enabled: true,
          models: [target.model]
        }
      ]
    )
  })
  const select = container.querySelector<HTMLSelectElement>('#evaluation-judge-effort')!
  await vi.waitFor(() =>
    expect(Array.from(select.querySelectorAll('option'), (option) => option.value)).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'openai-max'
    ])
  )
  await click('[data-testid="evaluation-definition-save"]')
  expect(fixture.save).toHaveBeenCalledWith({
    vaultId: 'vault',
    judgeTarget: { ...target, effort: 'low' },
    generationBudget: budget,
    judgeBudget: budget
  })
})
