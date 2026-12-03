import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider, notifyManager } from '@tanstack/react-query'
import { parseHTML } from 'linkedom'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import { defaultHealthLocationPrefs, type DatasetDetail, type EvaluationDefinitionConfiguration } from '@shared/knowledgeHealth'
import type { JudgeStudySummary } from '@shared/knowledgeJudgeCalibration'
import { healthLocation } from './location'
import { settingsTransition } from '@/lib/settingsTransition'
import { collectSessionManualDrafts } from './manualDraftSession'
import { gateOwnerKey } from './gateOwner'
import { judgeStudyFormKey, judgeHumanReviewFormKey } from './judgeCalibrationForms'
import { JudgeHumanReviewSchema } from '@shared/knowledgeJudgeCalibration'
vi.mock('./useHealthText', () => ({ useHealthText: () => (key: string) => key }))

const fixture = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  read: vi.fn(),
  prepare: vi.fn(),
  submit: vi.fn(),
  history: vi.fn(),
  events: new Map<string, Set<() => void>>()
}))
const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`,
  budget = { maxTokens: 2000, maxModelCalls: 1, maxDurationMs: 60000, maxCost: 0, currency: 'USD' }
const definition: EvaluationDefinitionConfiguration = {
  configurationId: id(10),
  configurationHash: 'a'.repeat(64),
  metricBaseVersion: 'independent-answer-quality-v1',
  metricVersion: 'independent-answer-quality-v1:config:' + 'a'.repeat(64),
  judgePromptHash: 'b'.repeat(64),
  judgeParserHash: 'c'.repeat(64),
  evaluationMode: 'answer',
  resultKind: 'normal_chain_answer',
  dimension: 'answer_quality',
  unit: 'ratio',
  judgeTarget: { providerId: 'explicit-judge', model: 'deepseek-flash', effort: 'high' },
  generationBudget: budget,
  judgeBudget: budget,
  createdAt: 1,
  registration: { state: 'registered', reasonCode: null }
}
function dataset(): DatasetDetail {
  return {
    datasetId: id(1),
    versionId: id(2),
    name: 'Engineering UI fixture',
    version: 1,
    state: 'frozen',
    caseCount: 2,
    contentHash: 'd'.repeat(64),
    annotationProvenance: 'human_confirmed',
    frozenAt: 1,
    confirmation: { actor: 'device', confirmedAt: 1, basis: 'UI protocol fixture; no actual quality acceptance.' },
    latestVersion: 1,
    versions: [{ versionId: id(2), version: 1, state: 'frozen' }],
    metricDefinitionVersions: [],
    cases: {
      items: [3, 4].map((n) => ({
        caseId: id(n),
        availability: 'available',
        reasonCode: null,
        value: {
          id: id(n),
          question: 'Frozen question ' + n,
          scenario: 'pressure',
          format: 'text',
          scope: [],
          expectedAnswer: '12 kPa',
          expectedEvidence: [],
          requiresEvidence: false,
          pendingEvidence: [],
          mustPass: false,
          authorRef: 'device',
          annotationStatus: 'human_confirmed',
          rubric: {
            version: 'v1',
            criteria: [{ id: id(n + 10), description: 'Use the correct pressure and unit.', required: true, weight: 1 }]
          }
        }
      })),
      nextCursor: null,
      total: { state: 'known', value: 2, unit: 'cases' }
    }
  }
}
const study: JudgeStudySummary = {
  id: id(20),
  datasetVersionId: id(2),
  datasetHash: 'd'.repeat(64),
  metricVersion: definition.metricVersion,
  judgeIdentityHash: 'e'.repeat(64),
  calibrationCaseIds: [id(3)],
  holdoutCaseIds: [id(4)],
  minimumCalibrationCases: 1,
  minimumHoldoutCases: 1,
  scoreTolerance: 0,
  authorRef: 'device',
  createdAt: 1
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
  fixture.list
    .mockReset()
    .mockResolvedValue({ ok: true, data: { items: [], nextCursor: null, total: { state: 'known', value: 0, unit: 'studies' } } })
  fixture.create.mockReset().mockResolvedValue({ ok: true, data: study })
  fixture.read.mockReset().mockResolvedValue({ ok: false, error: { code: 'NOT_FOUND' } })
  fixture.prepare.mockReset()
  fixture.submit.mockReset()
  fixture.history
    .mockReset()
    .mockResolvedValue({ ok: true, data: { items: [], nextCursor: null, total: { state: 'known', value: 0, unit: 'reviews' } } })
  Object.defineProperty(dom.window, 'jiwei', {
    configurable: true,
    value: {
      vaults: { list: async () => [{ id: 'vault', active: true }] },
      knowledgeHealth: {
        getLocationPrefs: async () => ({ ok: true, data: { prefs: defaultHealthLocationPrefs(), notice: null } }),
        listJudgeStudies: fixture.list,
        createJudgeStudy: fixture.create,
        readJudgeStudy: fixture.read,
        prepareJudgeHumanReview: fixture.prepare,
        submitJudgeHumanReview: fixture.submit,
        listJudgeHumanReviews: fixture.history
      }
    }
  })
  Object.defineProperty(dom.window, 'jiweiEvents', {
    configurable: true,
    value: {
      on: (event: string, callback: () => void) => {
        const callbacks = fixture.events.get(event) ?? new Set()
        callbacks.add(callback)
        fixture.events.set(event, callbacks)
        return () => callbacks.delete(callback)
      }
    }
  })
  await healthLocation.hydrate(undefined, () => true)
  healthLocation.invalidateSession()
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
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
async function mount(detail = dataset()) {
  const { JudgeCalibrationPanel } = await import('./JudgeCalibrationPanel')
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(JudgeCalibrationPanel, { vaultId: 'vault', dataset: detail, definition })
      )
    )
  })
}
async function click(testId: string) {
  await act(async () => {
    ;(container.querySelector(`[data-testid="${testId}"]`) as HTMLButtonElement).click()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}
async function filled() {
  await act(async () =>
    healthLocation.updateSession({
      judgeStudyDrafts: {
        [judgeStudyFormKey(gateOwnerKey(), id(2), definition.metricVersion)]: {
          groups: { [id(3)]: 'calibration', [id(4)]: 'holdout' },
          minimumCalibrationCases: '1',
          minimumHoldoutCases: '1',
          scoreTolerance: '0',
          basis: 'Actual user-entered fixture explanation.',
          confirmed: true,
          retained: false
        }
      }
    })
  )
}
it('requires explicit independent confirmation and never creates a study just by opening it', async () => {
  await mount()
  await click('judge-calibration-open')
  await click('judge-study-new')
  expect((container.querySelector('[data-testid="judge-study-save"]') as HTMLButtonElement).disabled).toBe(true)
  expect(fixture.create).not.toHaveBeenCalled()
  expect(fixture.submit).not.toHaveBeenCalled()
  expect(fixture.list).toHaveBeenCalledWith({
    vaultId: 'vault',
    input: { datasetVersionId: id(2), metricVersion: definition.metricVersion, pageSize: 20 }
  })
})
it('submits the full frozen partition and real form input once, without any model request', async () => {
  await mount()
  await click('judge-calibration-open')
  await click('judge-study-new')
  await filled()
  await click('judge-study-save')
  expect(fixture.create).toHaveBeenCalledTimes(1)
  expect(fixture.create).toHaveBeenCalledWith({
    vaultId: 'vault',
    input: {
      datasetVersionId: id(2),
      metricVersion: definition.metricVersion,
      calibrationCaseIds: [id(3)],
      holdoutCaseIds: [id(4)],
      minimumCalibrationCases: 1,
      minimumHoldoutCases: 1,
      scoreTolerance: 0,
      basis: 'Actual user-entered fixture explanation.',
      confirmedUntunedHoldout: true
    }
  })
  expect(fixture.prepare).not.toHaveBeenCalled()
  expect(fixture.submit).not.toHaveBeenCalled()
})
it('refuses to freeze a browse page as though it were the complete dataset', async () => {
  const partial = dataset()
  partial.cases = { ...partial.cases, items: partial.cases.items.slice(0, 1), nextCursor: 'more' }
  await mount(partial)
  await click('judge-calibration-open')
  await click('judge-study-new')
  await filled()
  expect((container.querySelector('[data-testid="judge-study-save"]') as HTMLButtonElement).disabled).toBe(true)
  expect(fixture.create).not.toHaveBeenCalled()
})
function reviewFixture(withExecution = true) {
  const detail = dataset()
  fixture.list.mockResolvedValue({
    ok: true,
    data: { items: [{ ...study, availability: 'available' }], nextCursor: null, total: { state: 'known', value: 1, unit: 'studies' } }
  })
  fixture.read.mockResolvedValue({
    ok: true,
    data: {
      study,
      assessment: {
        state: 'incomplete',
        reasons: ['JUDGE_STUDY_INCOMPLETE'],
        calibration: { assigned: 1, minimum: 1, reviewed: 0, scored: 0, agreements: 0, disagreements: 0, unknown: 1 },
        holdout: { assigned: 1, minimum: 1, reviewed: 0, scored: 0, agreements: 0, disagreements: 0, unknown: 1 }
      },
      attestation: { version: 'evaluation-judge-study-v1', confirmedUntunedHoldout: true, basis: 'A frozen fixture split.' },
      samples: [{ caseId: id(3), executionAttemptId: withExecution ? id(30) : null, review: null, modelResultId: null }]
    }
  })
  fixture.prepare.mockResolvedValue({
    ok: true,
    data: {
      reviewToken: id(31),
      expiresAt: Date.now() + 60000,
      studyId: study.id,
      executionAttemptId: id(30),
      caseId: id(3),
      expectedVersion: 0,
      answerHash: 'f'.repeat(64),
      question: 'Frozen question 3',
      previousQuestion: null,
      answer: 'Actual retained answer.',
      expectedAnswer: '12 kPa',
      rubric: detail.cases.items[0].value!.rubric,
      gold: [],
      references: [
        {
          id: 'ref-1',
          sourceId: 'original',
          text: 'Verified original fixture pressure 12 kPa.',
          referenceSha256: 'a'.repeat(64),
          coverage: 'full_body'
        }
      ],
      group: 'calibration',
      modelScore: 1,
      modelJudgment: 'MODEL_MUST_STAY_HIDDEN'
    }
  })
  return detail
}
async function openHumanReview() {
  await click('judge-calibration-open')
  await click('judge-study-select')
  await click('judge-human-select')
}
async function fillHumanReview() {
  await act(async () =>
    healthLocation.updateSession({
      judgeHumanReviewDrafts: {
        [judgeHumanReviewFormKey(gateOwnerKey(), study.id, id(30))]: {
          humanScore: '0',
          humanVerdict: 'fail',
          basis: 'Independent fixture review of the retained answer.',
          confirmed: true,
          retained: false
        }
      }
    })
  )
}
it('retains a complete study form under stable actual dataset and metric identities', async () => {
  await mount()
  await click('judge-calibration-open')
  await click('judge-study-new')
  await filled()
  expect(await settingsTransition.request('leave-judge-study', () => {})).toBe(false)
  await act(async () => {
    expect(await settingsTransition.retainManualDraft()).toBe(true)
  })
  expect(collectSessionManualDrafts(healthLocation.getSnapshot().session)).toMatchObject([
    {
      kind: 'form',
      value: {
        bucket: 'judgeStudyDrafts',
        key: { remap: 'gateOwner', parts: [id(2), definition.metricVersion] },
        selector: { kind: 'judgeStudy', vaultId: 'vault', datasetVersionId: id(2), metricVersion: definition.metricVersion },
        data: { basis: 'Actual user-entered fixture explanation.', retained: true }
      }
    }
  ])
  expect(fixture.create).not.toHaveBeenCalled()
})
it('requires an independent human verdict and submits a valid immutable review request rather than copying a model score', async () => {
  const detail = reviewFixture()
  fixture.submit.mockImplementation(async (raw) => {
    JudgeHumanReviewSchema.parse(raw.input)
    return {
      ok: true,
      data: {
        id: id(32),
        studyId: study.id,
        executionAttemptId: id(30),
        version: 1,
        humanScore: 0,
        humanVerdict: 'fail',
        authorRef: 'device',
        createdAt: 2
      }
    }
  })
  await mount(detail)
  await openHumanReview()
  await click('judge-human-prepare')
  expect(container.textContent).not.toContain('MODEL_MUST_STAY_HIDDEN')
  expect((container.querySelector('#judge-human-score') as HTMLInputElement).value).toBe('')
  expect((container.querySelector('[data-testid="judge-human-save"]') as HTMLButtonElement).disabled).toBe(true)
  expect(fixture.submit).not.toHaveBeenCalled()
  await fillHumanReview()
  await click('judge-human-save')
  expect(fixture.submit).toHaveBeenCalledTimes(1)
  expect(JudgeHumanReviewSchema.safeParse(fixture.submit.mock.calls[0][0].input).success).toBe(true)
  expect(fixture.submit.mock.calls[0][0].input).toMatchObject({
    reviewToken: id(31),
    humanScore: 0,
    humanVerdict: 'fail',
    confirmedIndependentReview: true
  })
})
it('clears authority-owned inputs and ignores a late create receipt after authority invalidation', async () => {
  let resolve!: (value: unknown) => void
  fixture.create.mockReturnValue(
    new Promise((done) => {
      resolve = done
    })
  )
  await mount()
  await click('judge-calibration-open')
  await click('judge-study-new')
  await filled()
  await click('judge-study-save')
  expect(fixture.create).toHaveBeenCalledTimes(1)
  await act(async () => healthLocation.invalidateSession())
  expect(healthLocation.getSnapshot().session.judgeStudyDrafts).toEqual({})
  await act(async () => resolve({ ok: true, data: study }))
  expect(container.querySelector('[data-testid="judge-study-report"]')).toBeNull()
  expect(container.textContent).not.toContain('saved')
  expect(fixture.read).not.toHaveBeenCalled()
})
it('reports expired review materials and preserves unsubmitted input instead of silently ignoring the save', async () => {
  await mount(reviewFixture())
  await openHumanReview()
  await click('judge-human-prepare')
  await fillHumanReview()
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120000)
  await click('judge-human-save')
  expect(fixture.submit).not.toHaveBeenCalled()
  expect(container.textContent).toContain('STALE_PREVIEW')
  expect(
    healthLocation.getSnapshot().session.judgeHumanReviewDrafts?.[judgeHumanReviewFormKey(gateOwnerKey(), study.id, id(30))]
  ).toMatchObject({
    humanVerdict: 'fail',
    basis: 'Independent fixture review of the retained answer.'
  })
})
it('retries the exact unconfirmed submission after remount instead of refreshing a token and appending a second review', async () => {
  const detail = reviewFixture()
  fixture.submit.mockRejectedValueOnce(new Error('IPC_RECEIPT_LOST')).mockResolvedValue({ ok: true, data: { id: id(32) } })
  await mount(detail)
  await openHumanReview()
  await click('judge-human-prepare')
  await fillHumanReview()
  await click('judge-human-save')
  const submitted = fixture.submit.mock.calls[0][0]
  expect(collectSessionManualDrafts(healthLocation.getSnapshot().session)).toMatchObject([
    {
      kind: 'form',
      value: {
        bucket: 'judgeHumanReviewDrafts',
        key: { remap: 'gateOwner', parts: [study.id, id(30)] },
        selector: {
          kind: 'judgeHumanReview',
          vaultId: 'vault',
          studyId: study.id,
          executionAttemptId: id(30),
          expectedVersion: submitted.input.expectedVersion
        },
        data: { pendingSubmission: submitted.input }
      }
    }
  ])
  expect((container.querySelector('[data-testid="judge-human-prepare"]') as HTMLButtonElement).disabled).toBe(true)
  await act(async () => root.render(null))
  await mount(detail)
  await openHumanReview()
  await click('judge-human-retry-receipt')
  expect(fixture.prepare).toHaveBeenCalledTimes(1)
  expect(fixture.submit).toHaveBeenCalledTimes(2)
  expect(fixture.submit.mock.calls[1][0]).toEqual(submitted)
  expect(
    healthLocation.getSnapshot().session.judgeHumanReviewDrafts?.[judgeHumanReviewFormKey(gateOwnerKey(), study.id, id(30))]
  ).toBeUndefined()
})
it('reads bounded independent review history on request and preserves old bases without inventing a restricted judgment', async () => {
  const metadata = { studyId: study.id, executionAttemptId: id(30), authorRef: 'device', createdAt: 1 },
    detail = reviewFixture()
  fixture.history.mockResolvedValue({
    ok: true,
    data: {
      items: [
        {
          ...metadata,
          id: id(40),
          version: 2,
          availability: 'available',
          value: {
            humanScore: 0,
            humanVerdict: 'fail',
            basis: 'Independent second-version basis.',
            answerHash: 'a'.repeat(64),
            confirmedIndependentReview: true
          }
        },
        { ...metadata, id: id(41), version: 1, availability: 'restricted', value: null }
      ],
      nextCursor: 'actual-history-next',
      total: { state: 'known', value: 3, unit: 'reviews' }
    }
  })
  await mount(detail)
  await openHumanReview()
  expect(fixture.history).not.toHaveBeenCalled()
  await click('judge-human-history-open')
  expect(fixture.history).toHaveBeenCalledWith({ vaultId: 'vault', input: { studyId: study.id, executionAttemptId: id(30), pageSize: 20 } })
  expect(container.textContent).toContain('Independent second-version basis.')
  const rows = container.querySelectorAll('[data-testid="judge-human-history-item"]')
  expect(rows).toHaveLength(2)
  expect(rows[1].textContent).toContain('restricted')
  expect(rows[1].textContent).not.toContain('fail')
  fixture.history.mockResolvedValue({
    ok: true,
    data: { items: [], nextCursor: null, total: { state: 'known', value: 3, unit: 'reviews' } }
  })
  await click('judge-human-history-next')
  expect(fixture.history).toHaveBeenLastCalledWith({
    vaultId: 'vault',
    input: { studyId: study.id, executionAttemptId: id(30), pageSize: 20, cursor: 'actual-history-next' }
  })
})
it('refreshes a frozen study after actual executions become available without creating a new study or answer', async () => {
  await mount(reviewFixture(false))
  await click('judge-calibration-open')
  await click('judge-study-select')
  expect((container.querySelector('[data-testid="judge-human-select"]') as HTMLButtonElement).disabled).toBe(true)
  reviewFixture(true)
  await click('judge-study-refresh')
  expect((container.querySelector('[data-testid="judge-human-select"]') as HTMLButtonElement).disabled).toBe(false)
  expect(fixture.create).not.toHaveBeenCalled()
  expect(fixture.prepare).not.toHaveBeenCalled()
  expect(fixture.submit).not.toHaveBeenCalled()
})
it('hides retained study and review materials when a same-key refresh refuses access', async () => {
  await mount(reviewFixture())
  await openHumanReview()
  await click('judge-human-prepare')
  expect(container.textContent).toContain('Verified original fixture pressure')
  fixture.read.mockResolvedValue({ ok: false, error: { code: 'RESTRICTED' } })
  await act(async () => client.refetchQueries({ predicate: (query) => query.queryKey[2] === 'judge-study' }))
  expect(container.textContent).not.toContain('A frozen fixture split.')
  expect(container.textContent).not.toContain('Verified original fixture pressure')
  expect(container.querySelector('[data-testid="judge-human-review"]')).toBeNull()
})
