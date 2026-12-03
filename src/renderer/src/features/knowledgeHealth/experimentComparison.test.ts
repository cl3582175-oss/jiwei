import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { parseHTML } from 'linkedom'
import type { CloneExperimentPreview, ExperimentComparison } from '@shared/knowledgeExperiments'
import type { MetricResult } from '@shared/ragCore'
vi.mock('react-i18next', async () => {
  const { healthTranslationFixture } = await import('./translationFixture')
  return healthTranslationFixture('zh-CN')
})
const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`
const metric = (value: number): MetricResult => ({
  definitionVersion: 'actual-v1',
  unit: 'ratio',
  eligibleN: 17,
  frozenN: 17,
  attemptedN: 17,
  completedN: 17,
  validN: 14,
  failedN: 0,
  unscoredN: 3,
  invalidatedN: 0,
  excludedByPolicyN: 0,
  officialValue: null,
  diagnosticPartial: value,
  reason: 'INCOMPLETE_EXPECTED_MATRIX'
})
function comparison(): ExperimentComparison {
  const recorded = (score: number) => ({
    status: 'complete' as const,
    resultId: id(7),
    runId: id(1),
    executionAttemptId: id(8),
    scoringAttemptId: id(9),
    effectiveScore: score,
    caseVerdict: 'pass' as const,
    reasonCode: null
  })
  return {
    vaultId: 'vault',
    left: { evalRunId: id(1), planId: id(2), configurationId: id(3) },
    right: { evalRunId: id(4), planId: id(5), configurationId: id(3) },
    controls: {
      state: 'single_variable',
      variable: 'strategy',
      changedVariables: ['strategy'],
      checks: [
        { control: 'dataset', state: 'same' },
        { control: 'strategy', state: 'changed' },
        { control: 'source_originals', state: 'same' }
      ],
      basisHash: 'a'.repeat(64),
      reasonCodes: []
    },
    overall: { state: 'incomparable', delta: null, reasonCode: 'INCOMPLETE_OR_DIAGNOSTIC_METRIC', left: metric(0.75), right: metric(0.5) },
    denominatorScope: 'both_complete_frozen_matrices',
    counts: {
      leftFrozenN: 17,
      rightFrozenN: 17,
      pairSlots: 17,
      comparableN: 14,
      regressedN: 2,
      improvedN: 0,
      unchangedN: 12,
      unmeasuredN: 3,
      incomparableN: 0
    },
    rows: {
      items: [
        {
          caseId: id(10),
          caseOrdinal: 1,
          repetition: 1,
          left: recorded(0.75),
          right: recorded(0.5),
          state: 'regressed',
          delta: -0.25,
          reasonCode: null
        },
        {
          caseId: id(11),
          caseOrdinal: 2,
          repetition: 1,
          left: recorded(1),
          right: {
            ...recorded(0),
            status: 'unscored',
            resultId: null,
            effectiveScore: null,
            caseVerdict: 'unscored',
            reasonCode: 'NOT_SCORED'
          },
          state: 'unmeasured',
          delta: null,
          reasonCode: 'PAIR_NOT_MEASURED'
        }
      ],
      nextCursor: 'ACTUAL_OPAQUE_NEXT_CURSOR',
      total: { state: 'known', value: 17, unit: 'case_repetitions' }
    }
  }
}
function clone(): CloneExperimentPreview {
  return {
    state: 'ready',
    vaultId: 'vault',
    previewToken: id(20),
    expiresAt: Date.now() + 60000,
    source: { evalRunId: id(1), planId: id(2), planHash: 'a'.repeat(64), matrixHash: 'b'.repeat(64) },
    proposed: {
      planId: id(5),
      planHash: 'c'.repeat(64),
      matrixHash: 'd'.repeat(64),
      datasetVersionId: id(21),
      configurationCount: 1,
      caseCount: 17,
      repetitions: 1,
      frozenN: 17,
      budget: { maxTokens: 100, maxModelCalls: 1, maxDurationMs: 1000, maxCost: 0, currency: 'USD' }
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
let root: Root, container: HTMLElement, runtime: typeof import('./ExperimentComparison')
const callbacks = { onConfirm: vi.fn(), onFirst: vi.fn(), onNext: vi.fn(), onRefresh: vi.fn(), onOpenCase: vi.fn() }
beforeEach(async () => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.document)
  vi.stubGlobal('navigator', dom.window.navigator)
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Object.defineProperty(window, 'platform', { configurable: true, value: { os: 'darwin' } })
  Object.defineProperty(window, 'jiwei', { configurable: true, value: {} })
  for (const cb of Object.values(callbacks)) cb.mockReset()
  runtime = await import('./ExperimentComparison')
  container = document.getElementById('root')!
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  vi.unstubAllGlobals()
})
async function render(props: Partial<React.ComponentProps<typeof runtime.ExperimentComparison>> = {}) {
  await act(async () =>
    root.render(
      createElement(runtime.ExperimentComparison, {
        comparison: comparison(),
        clone: clone(),
        busy: false,
        canConfirm: true,
        ...callbacks,
        ...props
      })
    )
  )
}
async function click(testId: string) {
  await act(async () => (container.querySelector(`[data-testid="${testId}"]`) as HTMLButtonElement).click())
}
it('shows complete frozen counts, actual clone identities and caps while keeping partial and unmeasured values distinct', async () => {
  await render({ children: createElement('p', { 'data-testid': 'real-job-child' }, 'REAL_OWNER_JOB_STATE') })
  expect(container.querySelector('[data-testid="experiment-denominators"]')!.textContent).toContain('17')
  expect(container.querySelectorAll('[data-testid="experiment-case-row"]')).toHaveLength(2)
  expect(container.querySelector('[data-testid="experiment-clone-preview"]')!.textContent).toContain(id(21))
  expect(container.querySelector('[data-testid="experiment-clone-preview"]')!.textContent).toContain('100')
  expect(container.querySelector('[data-testid="experiment-actual-cost"]')!.textContent).toContain('未知')
  expect(container.querySelector('[data-testid="experiment-overall-delta"]')!.textContent).toContain('不可比较')
  expect(container.textContent).toContain('仅诊断')
  expect(container.textContent).toContain('PAIR_NOT_MEASURED')
  expect(container.textContent).toContain('REAL_OWNER_JOB_STATE')
  const defaultView = container.cloneNode(true) as HTMLElement
  for (const details of defaultView.querySelectorAll('details:not([open])')) details.remove()
  expect(defaultView.querySelector('[data-testid="experiment-case-open"]')!.textContent).toBe('第 1 题')
  expect(defaultView.textContent).toContain('两侧都需要有效评分才能比较。')
  for (const technicalValue of [id(21), id(10), 'a'.repeat(64), 'PAIR_NOT_MEASURED', 'EVALUATION_NOT_EXECUTED'])
    expect(defaultView.textContent).not.toContain(technicalValue)
  await click('experiment-clone-confirm')
  expect(callbacks.onConfirm).toHaveBeenCalledTimes(1)
  await click('experiment-next')
  expect(callbacks.onNext).toHaveBeenCalledWith('ACTUAL_OPAQUE_NEXT_CURSOR')
  await click('experiment-first')
  expect(callbacks.onFirst).toHaveBeenCalledTimes(1)
  await click('experiment-case-open')
  expect(callbacks.onOpenCase).toHaveBeenCalledWith(id(10))
})
it('never presents an incompatible numeric delta or permits an expired or denied clone', async () => {
  const incompatible = comparison()
  incompatible.controls = {
    ...incompatible.controls,
    state: 'incomparable',
    variable: null,
    basisHash: null,
    reasonCodes: ['FIXED_CONTROL_CHANGED']
  }
  incompatible.overall = { ...incompatible.overall, state: 'comparable', delta: 0.125 }
  await render({ comparison: incompatible, clone: { ...clone(), expiresAt: Date.now() - 1 } })
  expect(container.querySelector('[data-testid="experiment-overall-delta"]')!.textContent).not.toContain('0.125')
  expect((container.querySelector('[data-testid="experiment-clone-confirm"]') as HTMLButtonElement).disabled).toBe(true)
  await render({ clone: { ...clone(), state: 'incomparable', previewToken: null, proposed: null }, canConfirm: true })
  expect((container.querySelector('[data-testid="experiment-clone-confirm"]') as HTMLButtonElement).disabled).toBe(true)
  await render({ canConfirm: false })
  expect((container.querySelector('[data-testid="experiment-clone-confirm"]') as HTMLButtonElement).disabled).toBe(true)
})
it('removes stale results on an error and forwards only the controller refresh action', async () => {
  await render({ error: 'RESTRICTED' })
  expect(container.querySelector('[data-testid="experiment-clone-preview"]')).toBeNull()
  expect(container.querySelectorAll('[data-testid="experiment-case-row"]')).toHaveLength(0)
  expect(container.textContent).toContain('RESTRICTED')
  await click('experiment-refresh')
  expect(callbacks.onRefresh).toHaveBeenCalledTimes(1)
})
it('keeps a real comparable zero distinct from unknown and disables actions while the controller is busy', async () => {
  const measured = comparison()
  measured.overall = { ...measured.overall, state: 'comparable', delta: 0, reasonCode: null }
  await render({ comparison: measured, clone: null })
  expect(container.querySelector('[data-testid="experiment-overall-delta"]')!.textContent).toContain('0')
  expect(container.querySelector('[data-testid="experiment-overall-delta"]')!.textContent).not.toContain('不可比较')
  await render({ busy: true })
  expect((container.querySelector('[data-testid="experiment-clone-confirm"]') as HTMLButtonElement).disabled).toBe(true)
  expect((container.querySelector('[data-testid="experiment-next"]') as HTMLButtonElement).disabled).toBe(true)
})
