import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { parseHTML } from 'linkedom'
import { defaultHealthLocationPrefs, type EvaluationReportCell } from '@shared/knowledgeHealth'
import { healthLocation } from './location'
import { settingsTransition } from '@/lib/settingsTransition'
import { evaluationAttributionFormKey } from './evaluationAttributionForms'
import { collectSessionManualDrafts } from './manualDraftSession'
vi.mock('./useHealthText', async () => {
  const { knowledgeHealthZh } = await import('./messages'),
    reasons: Record<string, string> = knowledgeHealthZh.evaluationReasons
  return {
    useHealthText:
      (section: string, fallback = '') =>
      (key: string) =>
        section === 'evaluationReasons' ? (reasons[key] ?? reasons[fallback]) : key
  }
})

const fixture = vi.hoisted(() => ({ save: vi.fn(), refresh: vi.fn(), events: new Map<string, Set<() => void>>() }))
const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`,
  runId = id(1),
  resultId = id(2),
  key = evaluationAttributionFormKey('vault', runId, resultId),
  cell: EvaluationReportCell = {
    matrixCellId: id(3),
    cell: { planId: id(4), caseId: id(5), configurationId: id(6), repetition: 1 },
    caseOrdinal: 1,
    scenario: 'boundary',
    format: 'text',
    mustPass: false,
    outcome: {
      resultId,
      attributionVersion: 0,
      cell: { planId: id(4), caseId: id(5), configurationId: id(6), repetition: 1 },
      runId,
      executionAttemptId: id(7),
      scoringAttemptId: id(8),
      resultKind: 'retrieval_only',
      status: 'complete',
      rawScore: 0,
      effectiveScore: 0,
      caseVerdict: 'fail',
      reasonCode: null,
      traceRefs: [],
      judgeType: 'deterministic'
    },
    attribution: {
      candidates: [
        {
          category: 'retrieval',
          basis: 'observed',
          reasonCode: 'TRACE_READ_FAILED',
          evidenceRef: { kind: 'trace', id: id(9), stage: 'read' }
        }
      ],
      human: { state: 'none', version: 0, review: null }
    },
    executionAttempts: [],
    scoringAttempts: []
  },
  draft = () => ({
    evalRunId: runId,
    resultId,
    category: 'ranking' as const,
    note: 'INDEPENDENT_PRIVATE_BASIS',
    expectedVersion: 0,
    retained: false
  })
let root: Root, container: HTMLElement, runtime: typeof import('./EvaluationAttributionPanel')
function Host({ row, advanced }: { row: EvaluationReportCell; advanced: boolean }) {
  runtime.useEvaluationAttributionDrafts('vault', runId)
  return createElement(runtime.EvaluationAttributionPanel, {
    vaultId: 'vault',
    evalRunId: runId,
    row,
    advanced,
    onRefresh: fixture.refresh
  })
}
beforeEach(async () => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.document)
  vi.stubGlobal('navigator', dom.window.navigator)
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Object.defineProperty(dom.window, 'platform', { configurable: true, value: { os: 'darwin' } })
  fixture.events.clear()
  fixture.save.mockReset()
  fixture.refresh.mockReset()
  fixture.save.mockImplementation(async (input) => ({
    ok: true,
    data: {
      resultId: input.resultId,
      category: input.category,
      note: input.note,
      version: input.expectedVersion + 1,
      author: 'human',
      auditId: id(10)
    }
  }))
  Object.defineProperty(dom.window, 'jiwei', {
    configurable: true,
    value: {
      vaults: { list: async () => [{ id: 'vault', active: true }] },
      knowledgeHealth: {
        getLocationPrefs: async () => ({ ok: true, data: { prefs: defaultHealthLocationPrefs(), notice: null } }),
        reviewAttribution: fixture.save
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
  runtime = await import('./EvaluationAttributionPanel')
  container = document.getElementById('root')!
  root = createRoot(container)
})
afterEach(async () => {
  settingsTransition.continueEditing()
  await act(async () => root.unmount())
  healthLocation.invalidateSession()
  vi.unstubAllGlobals()
})
async function mount(row = cell, advanced = false) {
  await act(async () => root.render(createElement(Host, { row, advanced })))
}
async function fill() {
  await act(async () => healthLocation.updateSession({ evaluationAttributionDrafts: { [key]: draft() } }))
}
async function click(testId: string) {
  await act(async () => (container.querySelector(`[data-testid="${testId}"]`) as HTMLButtonElement).click())
}
it('keeps attribution codes and evidence identifiers in collapsed professional details', async () => {
  await mount()
  expect(container.textContent).toContain('cause_retrieval')
  expect(container.textContent).not.toContain('TRACE_READ_FAILED')
  expect(container.textContent).not.toContain(id(9))

  await mount(cell, true)
  const details = container.querySelector('[data-testid="evaluation-attribution-candidates"] details')!
  expect(details.hasAttribute('open')).toBe(false)
  expect(details.textContent).toContain('TRACE_READ_FAILED')
  expect(details.textContent).toContain(id(9))
})
it('keeps candidates separate from explicit human input and never changes the measured score when saving', async () => {
  await mount()
  await click('evaluation-attribution-edit')
  expect(container.textContent).toContain('cause_retrieval')
  expect(container.querySelector<HTMLSelectElement>('[data-testid="evaluation-attribution-category"]')!.value).toBe('')
  expect(container.querySelector<HTMLButtonElement>('[data-testid="evaluation-attribution-save"]')!.disabled).toBe(true)
  expect(fixture.save).not.toHaveBeenCalled()
  await fill()
  await click('evaluation-attribution-save')
  expect(fixture.save).toHaveBeenCalledWith({
    vaultId: 'vault',
    resultId,
    category: 'ranking',
    note: 'INDEPENDENT_PRIVATE_BASIS',
    expectedVersion: 0
  })
  expect(fixture.refresh).toHaveBeenCalledTimes(1)
  expect(healthLocation.getSnapshot().session.evaluationAttributionDrafts).toEqual({})
  expect(cell.outcome).toMatchObject({ rawScore: 0, effectiveScore: 0, caseVerdict: 'fail' })
})
it('uses the existing leave choice and keeps drafts even when their result is temporarily hidden by a refreshed page', async () => {
  await mount()
  await fill()
  await act(async () =>
    root.render(
      createElement(function Hidden() {
        runtime.useEvaluationAttributionDrafts('vault', runId)
        return null
      })
    )
  )
  const leave = vi.fn()
  expect(await settingsTransition.request('another-page', leave)).toBe(false)
  expect(settingsTransition.getSnapshot().manualDecision).toBe(true)
  expect(fixture.save).not.toHaveBeenCalled()
  await act(async () => {
    expect(await settingsTransition.retainManualDraft()).toBe(true)
  })
  expect(healthLocation.getSnapshot().session.evaluationAttributionDrafts?.[key].retained).toBe(true)
  expect(collectSessionManualDrafts(healthLocation.getSnapshot().session)).toMatchObject([
    {
      kind: 'form',
      value: {
        bucket: 'evaluationAttributionDrafts',
        key,
        selector: { kind: 'evaluationAttribution', vaultId: 'vault', evalRunId: runId, resultId, expectedVersion: 0 },
        data: { note: 'INDEPENDENT_PRIVATE_BASIS', expectedVersion: 0, retained: true }
      }
    }
  ])
  await fill()
  expect(await settingsTransition.request('discard-page', leave)).toBe(false)
  await act(async () => {
    expect(await settingsTransition.discard()).toBe(true)
  })
  expect(healthLocation.getSnapshot().session.evaluationAttributionDrafts).toEqual({})
  expect(fixture.save).not.toHaveBeenCalled()
  expect(healthLocation.getSnapshot().session.manualFormSelectors?.evaluationAttributionDrafts).toEqual({})
})
it('preserves a conflicting note until the user explicitly adopts the displayed current version', async () => {
  fixture.save.mockResolvedValueOnce({ ok: false, error: { code: 'DRAFT_CONFLICT' } })
  await mount()
  await fill()
  await click('evaluation-attribution-save')
  expect(container.textContent).toContain('attributionConflict')
  expect(container.textContent).not.toContain('DRAFT_CONFLICT')
  const newer: EvaluationReportCell = {
    ...cell,
    attribution: {
      ...cell.attribution,
      human: {
        state: 'available',
        version: 1,
        review: {
          resultId,
          category: 'gold',
          note: 'A separately recorded current conclusion',
          version: 1,
          author: 'human',
          auditId: id(11)
        }
      }
    }
  }
  await mount(newer)
  expect(container.querySelector<HTMLTextAreaElement>('[data-testid="evaluation-attribution-note"]')!.value).toBe(
    'INDEPENDENT_PRIVATE_BASIS'
  )
  expect(container.querySelector<HTMLButtonElement>('[data-testid="evaluation-attribution-save"]')!.disabled).toBe(true)
  await click('evaluation-attribution-rebase')
  await click('evaluation-attribution-save')
  expect(fixture.save.mock.calls[1][0]).toMatchObject({ expectedVersion: 1, note: 'INDEPENDENT_PRIVATE_BASIS' })
})
it('clears revoked drafts and ignores a late write receipt after the authority owner changes', async () => {
  let resolve!: (value: unknown) => void
  fixture.save.mockReturnValue(
    new Promise((done) => {
      resolve = done
    })
  )
  await mount()
  await fill()
  await click('evaluation-attribution-save')
  await act(async () => healthLocation.invalidateSession())
  expect(container.textContent).not.toContain('INDEPENDENT_PRIVATE_BASIS')
  await act(async () =>
    resolve({
      ok: true,
      data: { resultId, category: 'ranking', note: 'INDEPENDENT_PRIVATE_BASIS', version: 1, author: 'human', auditId: id(10) }
    })
  )
  expect(fixture.refresh).not.toHaveBeenCalled()
  expect(healthLocation.getSnapshot().session.evaluationAttributionDrafts).toEqual({})
})
it('immediately hides old human bodies when the write owner reports restriction without a prior UI event', async () => {
  fixture.save.mockResolvedValue({ ok: false, error: { code: 'RESTRICTED' } })
  await mount({
    ...cell,
    attribution: {
      ...cell.attribution,
      human: {
        state: 'available',
        version: 1,
        review: { resultId, category: 'gold', note: 'OLD_PRIVATE_HUMAN_BODY', version: 1, author: 'human', auditId: id(11) }
      }
    }
  })
  await act(async () => healthLocation.updateSession({ evaluationAttributionDrafts: { [key]: { ...draft(), expectedVersion: 1 } } }))
  await click('evaluation-attribution-save')
  expect(container.textContent).toContain('当前权限无法读取这条评测记录。')
  expect(container.textContent).not.toContain('RESTRICTED')
  expect(container.textContent).not.toMatch(/OLD_PRIVATE_HUMAN_BODY|INDEPENDENT_PRIVATE_BASIS/)
  expect(healthLocation.getSnapshot().session.evaluationAttributionDrafts).toEqual({})
})
