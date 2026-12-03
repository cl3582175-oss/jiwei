import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { parseHTML } from 'linkedom'
import type { EvaluationReport, EvaluationReportCell } from '@shared/knowledgeHealth'
vi.mock('react-i18next', async () => {
  const { healthTranslationFixture } = await import('./translationFixture')
  return healthTranslationFixture('en')
})

const fixture = vi.hoisted(() => ({ filter: vi.fn(), previous: vi.fn(), next: vi.fn(), open: vi.fn() }))
const id = (value: number) => `00000000-0000-7000-8000-${String(value).padStart(12, '0')}`,
  hash = 'a'.repeat(64)
const cell: EvaluationReportCell = {
  matrixCellId: id(8),
  cell: { planId: id(1), caseId: id(2), configurationId: id(3), repetition: 1 },
  caseOrdinal: 1,
  scenario: 'boundary',
  format: 'text',
  mustPass: true,
  outcome: {
    resultId: id(9),
    attributionVersion: 0,
    cell: { planId: id(1), caseId: id(2), configurationId: id(3), repetition: 1 },
    runId: id(4),
    executionAttemptId: id(10),
    scoringAttemptId: id(11),
    resultKind: 'retrieval_only',
    status: 'complete',
    rawScore: 0,
    effectiveScore: 0,
    caseVerdict: 'fail',
    reasonCode: 'MISSING_CONDITION',
    traceRefs: [id(12)],
    judgeType: 'deterministic'
  },
  attribution: { candidates: [], human: { state: 'none', version: 0, review: null } },
  executionAttempts: [
    { executionAttemptId: id(13), evalRunId: id(4), attempt: 1, status: 'failed', traceRefs: [id(14)], messageId: null },
    { executionAttemptId: id(10), evalRunId: id(4), attempt: 2, status: 'complete', traceRefs: [id(12)], messageId: 'actual-message' }
  ],
  scoringAttempts: [
    {
      scoringAttemptId: id(11),
      executionAttemptId: id(10),
      attempt: 1,
      status: 'complete',
      judgeType: 'deterministic',
      metricVersion: 'v1',
      rubricHash: hash,
      expiresAt: null,
      resultIds: [id(9)]
    }
  ]
}
const metric = {
  definitionVersion: 'v1',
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
}
const report: EvaluationReport = {
  evalRunId: id(4),
  evalPlanId: id(1),
  datasetId: id(5),
  jobId: null,
  runStatus: 'partial',
  plan: {
    id: id(1),
    datasetVersionId: id(6),
    evaluationMode: 'retrieval',
    resultKind: 'retrieval_only',
    executionPolicy: null,
    judgeBinding: null,
    datasetHash: hash,
    rubricHash: hash,
    configurations: [
      {
        id: id(3),
        manifestId: id(7),
        role: 'baseline',
        modelProfileId: null,
        strategyHash: hash,
        parserProfileId: id(15),
        parserBindingN: 1,
        controlHash: hash,
        changedVariables: []
      }
    ],
    caseCount: 100,
    repetitions: 1,
    modelProfileId: null,
    modelBinding: null,
    metricVersion: 'v1',
    gatePolicyVersion: id(16),
    controlHash: hash,
    judgePromptHash: hash,
    judgeParserHash: hash,
    budget: { maxTokens: 0, maxModelCalls: 0, maxDurationMs: 1000, maxCost: 0, currency: 'USD' },
    planHash: hash,
    matrixHash: hash,
    frozenAt: 1,
    resultSelection: 'first_valid_completion'
  },
  matrix: { planId: id(1), matrixHash: hash, caseCount: 100, configurationCount: 1, repetitions: 1, frozenN: 100 },
  metrics: { planId: id(1), matrixHash: hash, resultKind: 'retrieval_only', overall: metric, byConfiguration: { [id(3)]: metric } },
  cells: { items: [cell], nextCursor: 'main-issued-cursor', total: { state: 'known', value: 100 } },
  reasonCode: null
}
let domRoot: Root, container: HTMLElement
beforeEach(() => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.document)
  vi.stubGlobal('navigator', dom.window.navigator)
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Object.defineProperty(dom.window, 'platform', { configurable: true, value: { os: 'darwin' } })
  container = document.getElementById('root')!
  domRoot = createRoot(container)
})
afterEach(async () => {
  await act(async () => domRoot.unmount())
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})
async function render(value = report, advanced = true) {
  const api = await import('./EvaluationReportPanel').catch(() => null)
  expect(api?.EvaluationReportPanel, 'the report must render the actual paged owner projection').toBeTypeOf('function')
  await act(async () =>
    domRoot.render(
      createElement(api!.EvaluationReportPanel, {
        vaultId: 'vault',
        report: value,
        filters: {},
        advanced,
        loading: false,
        previous: false,
        onFilter: fixture.filter,
        onPrevious: fixture.previous,
        onNext: fixture.next,
        onOpenDataset: fixture.open
      })
    )
  )
}
it('keeps the full frozen denominator and a measured zero independent of the one-cell display page', async () => {
  await render()
  expect(container.querySelector('[data-testid="evaluation-frozen-count"]')?.textContent).toBe('100')
  expect(container.querySelector('[data-testid="evaluation-official-value"]')?.textContent).toBe('No official value')
  expect(container.querySelector('[data-testid="evaluation-partial-value"]')?.textContent).toBe('0 ratio')
  expect(container.querySelectorAll('[data-testid="evaluation-cell-row"]')).toHaveLength(1)
  expect(container.querySelector('[data-testid="evaluation-cell-score"]')?.textContent).toBe('0 ratio')
  expect(container.textContent).toContain('MISSING_CONDITION')
  expect(container.textContent).toContain(id(13))
  expect(container.textContent).toContain(id(14))
  expect(container.textContent).toContain('actual-message')
})
it('uses the frozen case order and readable outcomes in Simple while retaining authorized identifiers in Advanced details', async () => {
  const ordered = { ...report, cells: { ...report.cells, items: [{ ...cell, caseOrdinal: 7 }] } }
  await render(ordered, false)
  const row = container.querySelector('[data-testid="evaluation-cell-row"]')!
  expect(row.textContent).toContain('Case 7')
  expect(row.textContent).toContain('A required condition is missing.')
  for (const raw of [cell.cell.caseId, cell.cell.configurationId, 'MISSING_CONDITION', id(9), 'actual-message']) {
    expect(row.textContent).not.toContain(raw)
  }
  await render(ordered, true)
  const details = [...container.querySelectorAll('details:not([open])')]
  expect(details.some((node) => node.textContent?.includes('MISSING_CONDITION') && node.textContent.includes(cell.cell.caseId))).toBe(true)
})
it('uses the separate Main metrics for baseline and candidate even when the page contains only a baseline cell', async () => {
  await render({
    ...report,
    plan: {
      ...report.plan!,
      configurations: [
        report.plan!.configurations[0],
        { ...report.plan!.configurations[0], id: id(20), manifestId: id(21), role: 'candidate' }
      ]
    },
    matrix: { ...report.matrix!, configurationCount: 2, frozenN: 200 },
    metrics: {
      ...report.metrics!,
      overall: { ...metric, eligibleN: 200, frozenN: 200, attemptedN: 101, completedN: 101, validN: 101, diagnosticPartial: 0.99 },
      byConfiguration: {
        [id(3)]: metric,
        [id(20)]: {
          ...metric,
          attemptedN: 100,
          completedN: 100,
          validN: 100,
          unscoredN: 0,
          officialValue: 1,
          diagnosticPartial: 1,
          reason: null
        }
      }
    },
    cells: { ...report.cells, total: { state: 'known', value: 200 } }
  })
  const baseline = container.querySelector(`[data-testid="evaluation-configuration-metrics"][data-configuration-id="${id(3)}"]`),
    candidate = container.querySelector(`[data-testid="evaluation-configuration-metrics"][data-configuration-id="${id(20)}"]`)
  expect(baseline?.querySelector('[data-testid="evaluation-configuration-official"]')?.textContent).toBe('No official value')
  expect(candidate?.querySelector('[data-testid="evaluation-configuration-official"]')?.textContent).toBe('1 ratio')
  expect(candidate?.textContent).toContain('100')
  expect(container.querySelectorAll('[data-testid="evaluation-cell-row"]')).toHaveLength(1)
  expect(container.querySelector('[data-testid="evaluation-frozen-count"]')?.textContent).toBe('200')
})
it('does not turn an unavailable outcome or legacy matrix into an unstarted case, a zero score or a fake result identity', async () => {
  await render({ ...report, cells: { ...report.cells, items: [{ ...cell, outcome: null, executionAttempts: [], scoringAttempts: [] }] } })
  expect(container.querySelector('[data-testid="evaluation-cell-status"]')?.textContent).toBe('Not collected')
  expect(container.querySelector('[data-testid="evaluation-cell-score"]')?.textContent).toBe('Unknown')
  expect(container.querySelector('[data-testid="evaluation-result-id"]')).toBeNull()
  await render({
    ...report,
    datasetId: null,
    plan: null,
    matrix: null,
    metrics: null,
    cells: { items: [], nextCursor: null, total: { state: 'unknown', value: null, reasonCode: 'NOT_COLLECTED' } },
    reasonCode: 'NOT_COLLECTED'
  })
  expect(container.querySelector('[data-testid="evaluation-frozen-count"]')?.textContent).toBe('Unknown')
  expect(container.querySelector('[data-testid="evaluation-open-dataset"]')).toBeNull()
})
it('passes actual filters, server cursors and dataset/version/case identities to the owning reader without computing a smaller metric', async () => {
  await render()
  const select = container.querySelector<HTMLSelectElement>('[data-testid="evaluation-status-filter"]')!
  await act(async () => {
    select.querySelector<HTMLOptionElement>('option[value="failed"]')!.selected = true
    select.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
  expect(fixture.filter).toHaveBeenCalledWith({ status: 'failed' })
  await act(async () =>
    container.querySelector('[data-testid="evaluation-next"]')!.dispatchEvent(new window.Event('click', { bubbles: true }))
  )
  expect(fixture.next).toHaveBeenCalledWith('main-issued-cursor')
  await act(async () =>
    container.querySelector('[data-testid="evaluation-open-dataset"]')!.dispatchEvent(new window.Event('click', { bubbles: true }))
  )
  expect(fixture.open).toHaveBeenCalledWith({ datasetId: id(5), versionId: id(6), caseId: id(2) })
  expect(container.querySelector('[data-testid="evaluation-frozen-count"]')?.textContent).toBe('100')
})
