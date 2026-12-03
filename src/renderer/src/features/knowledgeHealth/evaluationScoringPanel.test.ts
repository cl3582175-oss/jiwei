import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { parseHTML } from 'linkedom'
import { defaultHealthLocationPrefs, type WorkPreview } from '@shared/knowledgeHealth'
import { healthLocation } from './location'
import { settingsTransition } from '@/lib/settingsTransition'

vi.mock('./useHealthText', () => ({ useHealthText: () => (key: string) => key }))
vi.mock('./EvaluationJobProgress', () => ({
  EvaluationJobProgress: ({ jobId }: { jobId: string }) => createElement('p', { 'data-testid': 'actual-scoring-job' }, jobId)
}))
const fixture = vi.hoisted(() => ({ preview: vi.fn(), confirm: vi.fn(), events: new Map<string, Set<() => void>>() }))
const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`
const budget = { maxTokens: 16384, maxModelCalls: 2, maxDurationMs: 120000, maxCost: 0.5, currency: 'USD' }
const preview = () => ({
  previewToken: id(2),
  expiresAt: Date.now() + 600000,
  vaultId: 'vault',
  work: { type: 'evaluate', plan: { type: 'score_existing', evalPlanId: id(1) } },
  budgetScope: 'evaluation_judge',
  budgetState: 'within',
  budget,
  cost: { state: 'known', value: 0.5, unit: 'USD' },
  requiredCapabilities: [],
  unprocessed: [],
  evaluation: {
    plan: { id: id(1) },
    matrix: { frozenN: 4 },
    scoring: {
      mode: 'score_existing',
      generationPipelineHash: 'a'.repeat(64),
      scoringPipelineHash: 'b'.repeat(64),
      existingExecutionN: 4,
      pendingScoringN: 2,
      controlHash: 'c'.repeat(64)
    }
  }
})
let root: Root, container: HTMLElement
beforeEach(async () => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.document)
  vi.stubGlobal('navigator', dom.window.navigator)
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Object.defineProperty(dom.window, 'platform', { configurable: true, value: { os: 'darwin' } })
  fixture.events.clear()
  fixture.preview.mockResolvedValue({ ok: true, data: preview() })
  fixture.confirm.mockResolvedValue({
    ok: true,
    data: { vaultId: 'vault', jobId: id(3), status: 'queued', actualTargets: [], unprocessed: [] }
  })
  Object.defineProperty(dom.window, 'jiwei', {
    configurable: true,
    value: {
      vaults: { list: async () => [{ id: 'vault', active: true }] },
      knowledgeHealth: {
        getLocationPrefs: async () => ({ ok: true, data: { prefs: defaultHealthLocationPrefs(), notice: null } }),
        previewWork: fixture.preview,
        confirmWork: fixture.confirm
      }
    }
  })
  Object.defineProperty(dom.window, 'jiweiEvents', {
    configurable: true,
    value: {
      on: (name: string, callback: () => void) => {
        const callbacks = fixture.events.get(name) ?? new Set()
        callbacks.add(callback)
        fixture.events.set(name, callbacks)
        return () => callbacks.delete(callback)
      }
    }
  })
  await healthLocation.hydrate(undefined, () => true)
  container = document.getElementById('root')!
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  healthLocation.invalidateSession()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})
async function render(options: { disabled?: boolean; suspended?: boolean } = {}) {
  const module = await import('./EvaluationScoringPanel')
  expect(module?.EvaluationScoringPanel, 'historical answers need a real judge-only preview and confirmation entry').toBeTypeOf('function')
  await act(async () => root.render(createElement(module!.EvaluationScoringPanel, { vaultId: 'vault', evalPlanId: id(1), ...options })))
}
const click = (name: string) =>
  act(async () => container.querySelector(`[data-testid="${name}"]`)!.dispatchEvent(new window.Event('click', { bubbles: true })))

it('requests only the selected plan and waits for a separate confirmation before creating work', async () => {
  await render()
  expect(fixture.preview).not.toHaveBeenCalled()
  expect(fixture.confirm).not.toHaveBeenCalled()
  await click('evaluation-scoring-prepare')
  expect(fixture.preview).toHaveBeenCalledExactlyOnceWith({ type: 'evaluate', plan: { type: 'score_existing', evalPlanId: id(1) } })
  expect(container.querySelector('[data-testid="evaluation-scoring-preview"]')?.textContent).toContain('4')
  expect(container.querySelector('[data-testid="evaluation-scoring-preview"]')?.textContent).toContain('2')
  expect(container.querySelector('[data-testid="evaluation-scoring-preview"]')?.textContent).toContain('0.5 USD')
  expect(fixture.confirm).not.toHaveBeenCalled()
  await click('evaluation-scoring-confirm')
  expect(fixture.confirm).toHaveBeenCalledOnce()
  expect(fixture.confirm.mock.calls[0][0].previewToken).toBe(id(2))
  expect(container.querySelector('[data-testid="actual-scoring-job"]')?.textContent).toBe(id(3))
})

it.each(['vault', 'plan', 'generation', 'scope', 'count'] as const)('rejects a Main preview with the wrong %s binding', async (fault) => {
  const value = preview()
  if (fault === 'vault') value.vaultId = 'other'
  if (fault === 'plan') value.evaluation.plan.id = id(9)
  if (fault === 'generation') value.work.plan.type = 'frozen'
  if (fault === 'scope') value.budgetScope = 'generation'
  if (fault === 'count') value.evaluation.scoring.existingExecutionN = 3
  fixture.preview.mockResolvedValueOnce({ ok: true, data: value })
  await render()
  await click('evaluation-scoring-prepare')
  expect(container.querySelector('[data-testid="evaluation-scoring-preview"]')).toBeNull()
  expect(fixture.confirm).not.toHaveBeenCalled()
})

it.each(['unknown-cost', 'unavailable', 'expired'] as const)('does not confirm %s work', async (fault) => {
  const value = preview() as unknown as WorkPreview
  if (fault === 'unknown-cost') value.cost = { state: 'unknown', value: null, reasonCode: 'NOT_COLLECTED' }
  if (fault === 'unavailable') value.requiredCapabilities = [{ kind: 'model', id: 'judge', state: 'missing', reasonCode: 'MISSING' }]
  if (fault === 'expired') value.expiresAt = Date.now() - 1
  fixture.preview.mockResolvedValueOnce({ ok: true, data: value })
  await render()
  await click('evaluation-scoring-prepare')
  expect(container.querySelector<HTMLButtonElement>('[data-testid="evaluation-scoring-confirm"]')?.disabled).toBe(true)
  expect(fixture.confirm).not.toHaveBeenCalled()
})

it('keeps the same idempotency key after an unknown confirmation transport result', async () => {
  fixture.confirm.mockRejectedValueOnce(new Error('transport failed'))
  await render()
  await click('evaluation-scoring-prepare')
  await click('evaluation-scoring-confirm')
  expect(container.querySelector<HTMLButtonElement>('[data-testid="evaluation-scoring-prepare"]')?.disabled).toBe(true)
  await click('evaluation-scoring-confirm')
  expect(fixture.confirm.mock.calls[0][0]).toEqual(fixture.confirm.mock.calls[1][0])
  expect(fixture.preview).toHaveBeenCalledOnce()
})

it('protects leaving while the confirmation result is unknown, then releases after the same-key lookup', async () => {
  fixture.confirm.mockRejectedValueOnce(new Error('transport failed'))
  await render()
  await click('evaluation-scoring-prepare')
  await click('evaluation-scoring-confirm')
  let left = false
  await act(async () => {
    expect(
      await settingsTransition.request('leave-unknown-score', () => {
        left = true
      })
    ).toBe(false)
  })
  expect(left).toBe(false)
  await act(async () => {
    expect(await settingsTransition.discard()).toBe(false)
  })
  expect(left).toBe(false)
  await click('evaluation-scoring-confirm')
  expect(fixture.confirm.mock.calls[0][0]).toEqual(fixture.confirm.mock.calls[1][0])
  await act(async () => {
    expect(
      await settingsTransition.request('leave-known-score', () => {
        left = true
      })
    ).toBe(true)
  })
  expect(left).toBe(true)
})

it('allows a fresh preview only after Main explicitly proves the confirmation was not applied', async () => {
  fixture.confirm.mockResolvedValueOnce({
    ok: false,
    error: { code: 'CONFIRMATION_NOT_APPLIED', message: 'CONFIRMATION_NOT_APPLIED', retryable: true }
  })
  await render()
  await click('evaluation-scoring-prepare')
  await click('evaluation-scoring-confirm')
  const old = fixture.confirm.mock.calls[0][0]
  expect(container.querySelector('[data-testid="evaluation-scoring-preview"]')).toBeNull()
  expect(container.querySelector<HTMLButtonElement>('[data-testid="evaluation-scoring-prepare"]')?.disabled).toBe(false)
  expect(fixture.preview).toHaveBeenCalledOnce()
  await click('evaluation-scoring-prepare')
  await click('evaluation-scoring-confirm')
  expect(fixture.confirm.mock.calls[1][0].idempotencyKey).not.toBe(old.idempotencyKey)
  expect(container.querySelector('[data-testid="actual-scoring-job"]')?.textContent).toBe(id(3))
})

it('looks up an unknown confirmation even when the report no longer needs new scoring', async () => {
  fixture.confirm.mockRejectedValueOnce(new Error('response lost after Main committed'))
  await render()
  await click('evaluation-scoring-prepare')
  await click('evaluation-scoring-confirm')
  await render({ disabled: true })
  expect(container.querySelector<HTMLButtonElement>('[data-testid="evaluation-scoring-confirm"]')?.disabled).toBe(false)
  await click('evaluation-scoring-confirm')
  expect(fixture.confirm.mock.calls[0][0]).toEqual(fixture.confirm.mock.calls[1][0])
  expect(container.querySelector('[data-testid="actual-scoring-job"]')?.textContent).toBe(id(3))
})

it('retains a pending confirmation privately while the selected report is temporarily unavailable', async () => {
  fixture.confirm.mockRejectedValueOnce(new Error('transport failed'))
  await render()
  await click('evaluation-scoring-prepare')
  await click('evaluation-scoring-confirm')
  await render({ suspended: true })
  expect(container.querySelector('[data-testid="evaluation-scoring-panel"]')).toBeNull()
  await render()
  await click('evaluation-scoring-confirm')
  expect(fixture.confirm.mock.calls[0][0]).toEqual(fixture.confirm.mock.calls[1][0])
})

it('retires an unconfirmed preview after a background change', async () => {
  await render()
  await click('evaluation-scoring-prepare')
  await act(async () => fixture.events.get('knowledgeHealth:changed')?.forEach((callback) => callback()))
  expect(container.querySelector('[data-testid="evaluation-scoring-preview"]')).toBeNull()
  expect(fixture.confirm).not.toHaveBeenCalled()
})

it('does not accept a late preview after a background invalidation', async () => {
  let done!: (value: unknown) => void
  fixture.preview.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        done = resolve
      })
  )
  await render()
  await click('evaluation-scoring-prepare')
  await act(async () => fixture.events.get('knowledgeHealth:changed')?.forEach((callback) => callback()))
  await act(async () => done({ ok: true, data: preview() }))
  expect(container.querySelector('[data-testid="evaluation-scoring-preview"]')).toBeNull()
  expect(fixture.confirm).not.toHaveBeenCalled()
})

it('preserves its confirmation when the commit notification arrives before the receipt', async () => {
  fixture.confirm.mockImplementationOnce(async () => {
    fixture.events.get('knowledgeHealth:changed')?.forEach((callback) => callback())
    throw new Error('transport failed after notification')
  })
  await render()
  await click('evaluation-scoring-prepare')
  await click('evaluation-scoring-confirm')
  await click('evaluation-scoring-confirm')
  expect(fixture.confirm.mock.calls[0][0]).toEqual(fixture.confirm.mock.calls[1][0])
  expect(container.querySelector('[data-testid="actual-scoring-job"]')?.textContent).toBe(id(3))
})

it('does not publish a late job receipt after authority changes', async () => {
  let done!: (value: unknown) => void
  fixture.confirm.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        done = resolve
      })
  )
  await render()
  await click('evaluation-scoring-prepare')
  await click('evaluation-scoring-confirm')
  await act(async () => {
    healthLocation.invalidateSession()
    fixture.events.get('knowledge:invalidated')?.forEach((callback) => callback())
  })
  await act(async () => done({ ok: true, data: { vaultId: 'vault', jobId: id(3), status: 'queued', actualTargets: [], unprocessed: [] } }))
  expect(container.querySelector('[data-testid="actual-scoring-job"]')).toBeNull()
  expect(Object.keys(healthLocation.getSnapshot().session.evaluationRunJobs)).toHaveLength(0)
})

it('settles its in-flight confirmation before leaving the settings owner', async () => {
  let done!: (value: unknown) => void
  fixture.confirm.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        done = resolve
      })
  )
  await render()
  await click('evaluation-scoring-prepare')
  await click('evaluation-scoring-confirm')
  let left = false
  const leaving = settingsTransition.request('leave-score', () => {
    left = true
  })
  await act(async () => {})
  expect(left).toBe(false)
  await act(async () => done({ ok: true, data: { vaultId: 'vault', jobId: id(3), status: 'queued', actualTargets: [], unprocessed: [] } }))
  await act(async () => {
    expect(await leaving).toBe(true)
  })
  expect(left).toBe(true)
  expect(fixture.confirm).toHaveBeenCalledOnce()
})
