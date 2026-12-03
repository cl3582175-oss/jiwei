import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider, notifyManager } from '@tanstack/react-query'
import { parseHTML } from 'linkedom'
import { defaultHealthLocationPrefs } from '@shared/knowledgeHealth'
import { healthLocation } from './location'
vi.mock('react-i18next', async () => {
  const { healthTranslationFixture } = await import('./translationFixture')
  return healthTranslationFixture('en')
})

const fixture = vi.hoisted(() => ({ breakdown: vi.fn(), cost: vi.fn(), events: new Map<string, Set<() => void>>() }))
const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`,
  metric = {
    definitionVersion: 'observed-v1',
    unit: 'ratio',
    eligibleN: 100,
    frozenN: 100,
    attemptedN: 1,
    completedN: 1,
    validN: 1,
    failedN: 0,
    unscoredN: 99,
    invalidatedN: 0,
    excludedByPolicyN: 0,
    officialValue: null,
    diagnosticPartial: 0,
    reason: 'INCOMPLETE_EXPECTED_MATRIX'
  },
  page = (scenario: string, cursor: string | null = null) => ({
    ok: true,
    data: {
      items: [{ scenario, format: null, metric, byConfiguration: { [id(2)]: metric } }],
      nextCursor: cursor,
      total: { state: 'known', value: 50 }
    }
  })
let root: Root, client: QueryClient, container: HTMLElement
beforeEach(async () => {
  notifyManager.setNotifyFunction((callback) => callback())
  notifyManager.setScheduler((callback) => callback())
  const dom = parseHTML('<html><body><div id="root"></div></body></html>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.document)
  vi.stubGlobal('navigator', dom.window.navigator)
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Object.defineProperty(dom.window, 'platform', { configurable: true, value: { os: 'darwin' } })
  fixture.events.clear()
  fixture.breakdown.mockReset()
  fixture.cost.mockReset()
  fixture.breakdown.mockResolvedValue(page('ACTUAL_SCENARIO', 'issued-next-page'))
  fixture.cost.mockResolvedValue({
    ok: true,
    data: {
      scope: 'all_plan_attempts',
      reservationIsActualCost: false,
      actualModelUsd: { state: 'unknown', value: null, reasonCode: 'ACTUAL_MODEL_COST_NOT_BOUND' },
      reservationUpperBoundUsd: { state: 'known', value: 0.4, unit: 'USD' },
      reservedPhysicalCalls: { state: 'known', value: 6, unit: 'requests' }
    }
  })
  Object.defineProperty(dom.window, 'jiwei', {
    configurable: true,
    value: {
      vaults: { list: async () => [{ id: 'vault', active: true }] },
      knowledgeHealth: {
        getLocationPrefs: async () => ({ ok: true, data: { prefs: defaultHealthLocationPrefs(), notice: null } }),
        readEvaluationBreakdown: fixture.breakdown,
        readEvaluationCost: fixture.cost
      }
    }
  })
  Object.defineProperty(dom.window, 'jiweiEvents', {
    configurable: true,
    value: {
      on: (event: string, listener: () => void) => {
        const callbacks = fixture.events.get(event) ?? new Set()
        callbacks.add(listener)
        fixture.events.set(event, callbacks)
        return () => callbacks.delete(listener)
      }
    }
  })
  healthLocation.invalidateSession()
  await healthLocation.hydrate(undefined, () => true)
  healthLocation.update({ mode: 'advanced' })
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
  vi.unstubAllGlobals()
})
async function mount() {
  const { EvaluationAnalysisPanel } = await import('./EvaluationAnalysisPanel')
  await act(async () =>
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(EvaluationAnalysisPanel, {
          vaultId: 'vault',
          evalRunId: id(1),
          configurations: []
        })
      )
    )
  )
}
async function ready(check: () => void) {
  await vi.waitFor(async () => {
    await act(async () => {})
    check()
  })
}
it('starts neither the analysis reader nor the cost reader in ordinary mode', async () => {
  healthLocation.update({ mode: 'simple' })
  await mount()
  expect(container.querySelector('[data-testid="evaluation-analysis"]')).toBeNull()
  expect(fixture.breakdown).not.toHaveBeenCalled()
  expect(fixture.cost).not.toHaveBeenCalled()
  await act(async () => healthLocation.update({ mode: 'advanced' }))
  await ready(() => expect(fixture.breakdown).toHaveBeenCalledOnce())
  expect(fixture.cost).toHaveBeenCalledOnce()
})
it('shows Main denominators and actual unknown cost separately from reservations without estimating a page score', async () => {
  await mount()
  await ready(() => expect(container.querySelectorAll('[data-testid="evaluation-group-row"]')).toHaveLength(1))
  expect(container.querySelector('[data-testid="evaluation-group-denominator"]')?.textContent).toBe('100')
  const actualCost = container.querySelector('[data-testid="evaluation-actual-cost"]')!
  expect(actualCost.textContent).toContain('Actual provider costs are unavailable for these attempts.')
  expect(actualCost.querySelector('details:not([open])')?.textContent).toContain('ACTUAL_MODEL_COST_NOT_BOUND')
  expect(container.querySelector('[data-testid="evaluation-reserved-cost"]')?.textContent).toBe('0.4 USD')
  expect(container.textContent).toContain('INCOMPLETE_EXPECTED_MATRIX')
  expect(container.textContent).toContain('0 ratio')
  expect(fixture.breakdown).toHaveBeenCalledWith({ vaultId: 'vault', evalRunId: id(1), groupBy: 'scenario', pageSize: 20 })
})
it('uses the exact server cursor and resets it when the user changes the grouping', async () => {
  await mount()
  await ready(() => expect(container.querySelectorAll('[data-testid="evaluation-group-row"]')).toHaveLength(1))
  fixture.breakdown.mockResolvedValueOnce(page('SECOND_ACTUAL_SCENARIO'))
  await act(async () => (container.querySelector('[data-testid="evaluation-group-next"]') as HTMLButtonElement).click())
  await ready(() => expect(container.textContent).toContain('SECOND_ACTUAL_SCENARIO'))
  expect(fixture.breakdown.mock.calls[1][0]).toMatchObject({ cursor: 'issued-next-page', groupBy: 'scenario', pageSize: 20 })
  await act(async () => {
    const select = container.querySelector<HTMLSelectElement>('[data-testid="evaluation-group-by"]')!
    select.querySelector<HTMLOptionElement>('option[value="scenario_format"]')!.selected = true
    select.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
  await ready(() => expect(fixture.breakdown).toHaveBeenCalledTimes(3))
  expect(fixture.breakdown.mock.calls[2][0]).toEqual({ vaultId: 'vault', evalRunId: id(1), groupBy: 'scenario_format', pageSize: 20 })
})
it('removes old free-form group labels during invalidation and suppresses a late reply after authority changes', async () => {
  await mount()
  await ready(() => expect(container.textContent).toContain('ACTUAL_SCENARIO'))
  let resolve!: (value: unknown) => void
  fixture.breakdown.mockReturnValueOnce(
    new Promise((done) => {
      resolve = done
    })
  )
  await act(async () => fixture.events.get('knowledge:invalidated')?.forEach((listener) => listener()))
  expect(container.textContent).not.toContain('ACTUAL_SCENARIO')
  await act(async () => healthLocation.invalidateSession())
  await act(async () => resolve(page('MUST_NOT_REAPPEAR')))
  expect(container.textContent).not.toContain('MUST_NOT_REAPPEAR')
  expect(container.querySelector('[data-testid="evaluation-analysis"]')).toBeNull()
})
