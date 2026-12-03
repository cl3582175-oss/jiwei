import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { parseHTML } from 'linkedom'
import {
  defaultHealthLocationPrefs,
  type GateContext,
  type GateDecision,
  type EvaluationReport,
  type EvaluationReportCell,
  type DatasetDetail,
  type HealthChanged,
  type WorkPreview
} from '@shared/knowledgeHealth'
import { healthLocation, type GatePolicyFormDraft } from './location'
import { subscribeKnowledgeCache } from '@/lib/knowledgeCache'
import { settingsTransition } from '@/lib/settingsTransition'
import { collectSessionManualDrafts, manualDraftSnapshotHash } from './manualDraftSession'
import { ManualDraftEntriesSchema, manualDraftKey, type ManualDraftEntry } from '@shared/knowledgeManualDrafts'
import { QualityTrendsViewSchema } from '@shared/knowledgeTrends'

vi.mock('./useHealthText', () => ({ useHealthText: () => (key: string) => key }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'en' }, t: (key: string) => key }) }))
const fixture = vi.hoisted(() => ({
  context: vi.fn(),
  gate: vi.fn(),
  savePolicy: vi.fn(),
  evaluation: vi.fn(),
  attribution: vi.fn(),
  catalog: vi.fn(),
  experimentPreview: vi.fn(),
  previewWork: vi.fn(),
  confirmWork: vi.fn(),
  events: new Map<string, Set<(payload?: HealthChanged) => void>>()
}))
const id = (value: number) => `00000000-0000-7000-8000-${String(value).padStart(12, '0')}`,
  context: GateContext = {
    vaultId: 'vault',
    candidate: {
      manifestId: id(1),
      baseManifestId: id(2),
      purpose: 'health_correction',
      state: 'candidate_ready',
      version: 3,
      currentness: { state: 'current', reasonCodes: [] }
    },
    active: { manifestId: id(2), sequence: 7 },
    evaluations: { items: [], nextCursor: null, total: { state: 'known', value: 0 } },
    selectedEvaluation: {
      evalRunId: id(3),
      evalPlanId: id(4),
      datasetVersionId: id(5),
      policyVersion: id(6),
      status: 'complete',
      resultKind: 'normal_chain_answer',
      evaluationMode: 'answer',
      createdAt: 1,
      reasonCode: null
    },
    frozenPolicy: {
      id: id(6),
      vaultId: 'vault',
      createdAt: 1,
      basePolicyVersion: null,
      rules: { mandatoryChecks: ['integrity', 'authorization', 'coverage'], mustPassCaseRules: [], scenarioThresholds: [] }
    },
    currentPolicyVersion: id(7),
    policyReasonCode: null
  },
  pass: GateDecision = { decision: 'pass', policyVersion: id(6), reasons: [], caseVerdicts: [], rules: [] },
  report: EvaluationReport = {
    evalRunId: id(3),
    evalPlanId: id(4),
    datasetId: null,
    jobId: null,
    runStatus: 'complete',
    plan: null,
    matrix: null,
    metrics: null,
    cells: { items: [], nextCursor: null, total: { state: 'known', value: 0 } },
    reasonCode: 'NOT_COLLECTED'
  },
  dataset: DatasetDetail = {
    datasetId: id(8),
    versionId: id(5),
    version: 1,
    name: 'Actual collection',
    state: 'frozen',
    caseCount: 1,
    contentHash: 'a'.repeat(64),
    annotationProvenance: 'human_confirmed',
    latestVersion: 1,
    frozenAt: 1,
    confirmation: null,
    metricDefinitionVersions: ['quality-v1'],
    versions: [],
    cases: {
      nextCursor: null,
      total: { state: 'known', value: 1 },
      items: [
        {
          caseId: id(9),
          availability: 'available',
          reasonCode: null,
          value: {
            id: id(9),
            question: 'A mandatory question',
            expectedAnswer: 'Expected answer',
            format: 'text',
            scenario: 'lookup',
            scope: null,
            expectedEvidence: [],
            mustPass: true,
            authorRef: null,
            annotationStatus: 'human_confirmed',
            requiresEvidence: false,
            pendingEvidence: [],
            rubric: { version: 'rubric-v1', criteria: [] }
          }
        }
      ]
    }
  },
  draft = (): GatePolicyFormDraft => ({
    basePolicyVersion: id(6),
    mandatoryChecks: ['integrity', 'authorization', 'coverage'],
    caseRules: [{ caseId: id(9), metric: 'answer_quality', direction: 'at_least', threshold: '0.8', minimumSamples: '1' }],
    scenarioRules: [],
    retained: false
  }),
  policyKey = `vault:${id(5)}`
let root: Root, client: QueryClient, container: HTMLElement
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
  fixture.context.mockResolvedValue({ ok: true, data: context })
  fixture.gate.mockResolvedValue({ ok: true, data: pass })
  fixture.evaluation.mockResolvedValue({ ok: true, data: report })
  fixture.attribution.mockReset()
  fixture.experimentPreview.mockReset()
  fixture.previewWork.mockReset()
  fixture.confirmWork.mockReset()
  fixture.catalog.mockResolvedValue({ ok: true, data: { items: [], nextCursor: null, total: { state: 'known', value: 0 } } })
  Object.defineProperty(dom.window, 'jiwei', {
    configurable: true,
    value: {
      vaults: { list: async () => [{ id: 'vault', active: true }] },
      providers: { list: async () => [] },
      knowledgeHealth: {
        getLocationPrefs: async () => ({ ok: true, data: { prefs: { ...defaultHealthLocationPrefs(), tab: 'evaluation' }, notice: null } }),
        readManualDrafts: async ({ vaultId }: { vaultId: string }) => ({ ok: true, data: { vaultId, entries: [], unavailableCount: 0 } }),
        saveManualDrafts: async ({ vaultId, entries: raw }: { vaultId: string; entries: ManualDraftEntry[] }) => {
          const entries = ManualDraftEntriesSchema.parse(raw)
          return {
            ok: true,
            data: {
              vaultId,
              snapshotHash: await manualDraftSnapshotHash(entries),
              saved: await Promise.all(
                entries.map(async (entry, i) => ({
                  id: id(50 + i),
                  key: manualDraftKey(entry),
                  contentHash: await manualDraftSnapshotHash([entry])
                }))
              )
            }
          }
        },
        gateContext: fixture.context,
        gate: fixture.gate,
        saveGatePolicy: fixture.savePolicy,
        evaluationDetail: fixture.evaluation,
        reviewAttribution: fixture.attribution,
        listEvaluationDefinitions: fixture.catalog,
        previewCloneExperiment: fixture.experimentPreview,
        previewWork: fixture.previewWork,
        confirmWork: fixture.confirmWork,
        workStatus: vi.fn(async () => ({
          ok: true,
          data: {
            kind: 'evaluate',
            jobId: id(33),
            evalRunId: id(34),
            evalPlanId: id(4),
            status: 'complete',
            allowedActions: [],
            reasonCodes: []
          }
        })),
        readTrends: async (input: { vaultId: string; range: { from: number; to: number } }) => ({
          ok: true,
          data: QualityTrendsViewSchema.parse({
            vaultId: input.vaultId,
            range: input.range,
            collectionStartedAt: null,
            sampling: 'event_observations',
            historicalBackfill: false,
            series: [],
            unavailableSamples: 0,
            nextSequence: null,
            emptyReason: 'NOT_COLLECTED',
            diskScope: 'registered_sqlite_main_and_wal_only',
            costScope: 'vault_usage_ledger_unattributed_estimate',
            billingKnown: false
          })
        }),
        readEvaluationBreakdown: async () => ({ ok: true, data: { items: [], nextCursor: null, total: { state: 'known', value: 0 } } }),
        readEvaluationCost: async () => ({
          ok: true,
          data: {
            scope: 'all_plan_attempts',
            reservationIsActualCost: false,
            actualModelUsd: { state: 'unknown', value: null, reasonCode: 'NOT_COLLECTED' },
            reservationUpperBoundUsd: { state: 'unknown', value: null, reasonCode: 'NOT_COLLECTED' },
            reservedPhysicalCalls: { state: 'unknown', value: null, reasonCode: 'NOT_COLLECTED' }
          }
        })
      }
    }
  })
  Object.defineProperty(dom.window, 'jiweiEvents', {
    configurable: true,
    value: {
      on: (event: string, listener: (payload?: HealthChanged) => void) => {
        const listeners = fixture.events.get(event) ?? new Set()
        listeners.add(listener)
        fixture.events.set(event, listeners)
        return () => listeners.delete(listener)
      }
    }
  })
  await healthLocation.hydrate(undefined, () => true)
  healthLocation.updateSession({
    gateTarget: { ref: { vaultId: 'vault', entityType: 'source', entityId: 'source' }, manifestId: id(1), evalRunId: id(3) }
  })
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
const rendered = (check: () => void) =>
  vi.waitFor(async () => {
    await act(async () => {})
    check()
  })
async function render(stage?: 'publish') {
  const { GatePanel } = await import('./GatePanel')
  await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(GatePanel, { stage }))))
  await rendered(() => expect(container.querySelector<HTMLButtonElement>('[data-testid="gate-check"]')?.disabled).toBe(false))
}
it('checks the selected run against its frozen policy and never substitutes the current policy version', async () => {
  await render()
  await click('[data-testid="gate-check"]')
  expect(fixture.gate).toHaveBeenCalledWith({ vaultId: 'vault', candidateManifestId: id(1), evalRunId: id(3), policyVersion: id(6) })
  expect(container.querySelector('[data-testid="gate-decision"]')?.getAttribute('data-decision')).toBe('pass')
})
it('explains a partial assessment in the guided release step without exposing its policy identity', async () => {
  const incomplete = 'EVALUATION_RUN_INCOMPLETE'
  fixture.gate.mockResolvedValueOnce({ ok: true, data: { ...pass, decision: 'blocked', reasons: [incomplete] } })
  await render('publish')
  await click('[data-testid="gate-check"]')
  const view = container.querySelector('[data-testid="gate-decision"]')!
  expect(view.getAttribute('data-decision')).toBe('blocked')
  expect(view.textContent).toContain('knowledgeHealth.gateReasons.EVALUATION_RUN_INCOMPLETE')
  expect(view.textContent).not.toContain(pass.policyVersion)
  expect([...view.querySelectorAll('li')].map((row) => row.textContent)).not.toContain(incomplete)
})
it('clears a previous pass when a new gate check fails instead of retaining a successful badge', async () => {
  await render()
  await click('[data-testid="gate-check"]')
  fixture.gate.mockResolvedValueOnce({ ok: false, error: { code: 'STALE_INPUT', message: 'STALE_INPUT', retryable: false } })
  await click('[data-testid="gate-check"]')
  expect(container.querySelector('[data-testid="gate-decision"]')?.getAttribute('data-decision')).toBe('not_collected')
  expect(container.textContent).toContain('STALE_INPUT')
})
it('does not restore an older pass after a health change invalidates an in-flight gate check', async () => {
  let resolve!: (value: unknown) => void
  fixture.gate.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done
      })
  )
  await render()
  await click('[data-testid="gate-check"]')
  await act(async () => {
    ;[...(fixture.events.get('knowledgeHealth:changed') ?? [])].forEach((listener) => listener())
  })
  await act(async () => resolve({ ok: true, data: pass }))
  expect(container.querySelector('[data-testid="gate-decision"]')?.getAttribute('data-decision')).toBe('not_collected')
})
it('retains the exact checked result when its own committed gate notification precedes the IPC response', async () => {
  let resolve!: (value: unknown) => void
  fixture.gate.mockImplementationOnce(() => new Promise((done) => (resolve = done)))
  await render()
  await click('[data-testid="gate-check"]')
  await act(async () => {
    fixture.events
      .get('knowledgeHealth:changed')
      ?.forEach((listener) => listener({ kind: 'gate', vaultId: 'vault', ids: [id(1), id(3)], sequence: 1 } as HealthChanged))
  })
  await act(async () => resolve({ ok: true, data: pass }))
  expect(container.querySelector('[data-testid="gate-decision"]')?.getAttribute('data-decision')).toBe('pass')
  // Native IPC can deliver the same commit after the response too. It records
  // a gate result; it changes neither the frozen basis nor publication rights.
  await act(async () => {
    fixture.events
      .get('knowledgeHealth:changed')
      ?.forEach((listener) => listener({ kind: 'gate', vaultId: 'vault', ids: [id(1), id(3)], sequence: 2 } as HealthChanged))
  })
  expect(container.querySelector('[data-testid="gate-decision"]')?.getAttribute('data-decision')).toBe('pass')
})
it.each(['candidate', 'another-run', 'another-vault'] as const)(
  'still retires an in-flight gate result after a distinct %s event',
  async (change) => {
    let resolve!: (value: unknown) => void
    fixture.gate.mockImplementationOnce(() => new Promise((done) => (resolve = done)))
    await render()
    await click('[data-testid="gate-check"]')
    await act(async () => {
      fixture.events.get('knowledgeHealth:changed')?.forEach((listener) =>
        listener({
          kind: change === 'candidate' ? 'candidate' : 'gate',
          vaultId: change === 'another-vault' ? 'other' : 'vault',
          ids: [id(1), change === 'another-run' ? id(30) : id(3)],
          sequence: 1
        } as HealthChanged)
      )
    })
    await act(async () => resolve({ ok: true, data: pass }))
    expect(container.querySelector('[data-testid="gate-decision"]')?.getAttribute('data-decision')).toBe('not_collected')
  }
)
it('mounts experiment cloning from the actual selected report plan and retires its preview on a fresh report error', async () => {
  const hash = 'a'.repeat(64),
    plan: NonNullable<EvaluationReport['plan']> = {
      id: id(4),
      datasetVersionId: id(5),
      evaluationMode: 'retrieval',
      resultKind: 'retrieval_only',
      executionPolicy: null,
      judgeBinding: null,
      datasetHash: hash,
      rubricHash: hash,
      configurations: [
        {
          id: id(24),
          manifestId: id(1),
          role: 'candidate',
          modelProfileId: null,
          strategyHash: hash,
          parserProfileId: id(25),
          parserBindingN: 1,
          controlHash: hash,
          changedVariables: []
        }
      ],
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
  fixture.evaluation.mockResolvedValue({ ok: true, data: { ...report, plan } })
  fixture.experimentPreview.mockResolvedValue({
    ok: true,
    data: {
      state: 'ready',
      vaultId: 'vault',
      previewToken: id(26),
      expiresAt: Date.now() + 600000,
      source: { evalRunId: id(3), planId: plan.id, planHash: hash, matrixHash: hash },
      proposed: {
        planId: id(27),
        planHash: 'b'.repeat(64),
        matrixHash: 'c'.repeat(64),
        datasetVersionId: plan.datasetVersionId,
        configurationCount: 1,
        caseCount: 2,
        repetitions: 1,
        frozenN: 2,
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
  })
  await render()
  await rendered(() => expect(container.querySelector('[data-testid="experiment-workspace"]')).not.toBeNull())
  expect(fixture.experimentPreview).not.toHaveBeenCalled()
  await click('[data-testid="experiment-clone-prepare"]')
  await rendered(() => expect(container.querySelector('[data-testid="experiment-clone-preview"]')).not.toBeNull())
  expect(fixture.experimentPreview).toHaveBeenCalledExactlyOnceWith({ vaultId: 'vault', sourceRunId: id(3), change: { type: 'none' } })
  fixture.evaluation.mockResolvedValueOnce({ ok: false, error: { code: 'INTERNAL', message: 'INTERNAL', retryable: false } })
  await act(async () => fixture.events.get('knowledgeHealth:changed')?.forEach((listener) => listener()))
  await rendered(() => expect(container.querySelector('[data-testid="experiment-workspace"]')).toBeNull())
  await act(async () => fixture.events.get('knowledgeHealth:changed')?.forEach((listener) => listener()))
  await rendered(() => expect(container.querySelector('[data-testid="experiment-workspace"]')).not.toBeNull())
  expect(container.querySelector('[data-testid="experiment-clone-preview"]')).toBeNull()
  expect(fixture.experimentPreview).toHaveBeenCalledOnce()
})

async function renderPolicy() {
  const { GatePolicyEditor } = await import('./GatePolicyEditor')
  await act(async () =>
    root.render(
      createElement(GatePolicyEditor, {
        vaultId: 'vault',
        dataset,
        currentPolicyVersion: id(7),
        frozenPolicy: context.frozenPolicy,
        mayCopy: true
      })
    )
  )
}
it('retains the actual dataset and original null policy base without silently adopting the current policy', async () => {
  await renderPolicy()
  await act(async () => healthLocation.updateSession({ gatePolicyDrafts: { [policyKey]: { ...draft(), basePolicyVersion: null } } }))
  expect(await settingsTransition.request('leave-policy', () => {})).toBe(false)
  await act(async () => {
    const retained = await settingsTransition.retainManualDraft()
    expect(retained, String(settingsTransition.getSnapshot().error)).toBe(true)
  })
  expect(collectSessionManualDrafts(healthLocation.getSnapshot().session)).toMatchObject([
    {
      kind: 'form',
      value: {
        bucket: 'gatePolicyDrafts',
        key: policyKey,
        selector: {
          kind: 'gatePolicy',
          vaultId: 'vault',
          datasetId: dataset.datasetId,
          datasetVersionId: dataset.versionId,
          basePolicyVersion: null
        },
        data: { basePolicyVersion: null, retained: true }
      }
    }
  ])
  expect(fixture.savePolicy).not.toHaveBeenCalled()
})
it('leaves new policy thresholds empty and requires an explicit choice of a later save base', async () => {
  await renderPolicy()
  expect(container.querySelector<HTMLButtonElement>('[data-testid="gate-policy-save"]')?.disabled).toBe(true)
  await click('[data-testid="gate-policy-add-case"]')
  expect(container.querySelector<HTMLInputElement>('[data-testid="gate-policy-threshold"]')?.value).toBe('')
  expect(container.querySelector<HTMLButtonElement>('[data-testid="gate-policy-save"]')?.disabled).toBe(true)
  expect(fixture.savePolicy).not.toHaveBeenCalled()
  await act(async () => healthLocation.updateSession({ gatePolicyDrafts: { [policyKey]: draft() } }))
  expect(container.querySelector<HTMLButtonElement>('[data-testid="gate-policy-save"]')?.disabled).toBe(true)
  fixture.savePolicy.mockImplementation(async (input) => ({
    ok: true,
    data: { id: id(10), vaultId: 'vault', rules: input.rules, basePolicyVersion: input.basePolicyVersion, createdAt: 2 }
  }))
  await click('[data-testid="gate-policy-use-current-base"]')
  await click('[data-testid="gate-policy-save"]')
  expect(fixture.savePolicy).toHaveBeenCalledWith({
    vaultId: 'vault',
    basePolicyVersion: id(7),
    rules: {
      mandatoryChecks: ['integrity', 'authorization', 'coverage'],
      mustPassCaseRules: [{ caseId: id(9), metric: 'answer_quality', direction: 'at_least', threshold: 0.8, minimumSamples: 1 }],
      scenarioThresholds: []
    }
  })
  expect(context.frozenPolicy?.id).toBe(id(6))
  expect(container.querySelector('[data-testid="gate-policy-saved"]')?.textContent).toContain(id(10))
})
it('ignores an old policy save after authority changes and retains the replacement owner draft', async () => {
  let resolve!: (value: unknown) => void
  fixture.savePolicy.mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done
      })
  )
  healthLocation.updateSession({ gatePolicyDrafts: { [policyKey]: { ...draft(), basePolicyVersion: id(7) } } })
  await renderPolicy()
  await click('[data-testid="gate-policy-save"]')
  await act(async () => {
    healthLocation.invalidateSession()
    healthLocation.updateSession({ gatePolicyDrafts: { [policyKey]: { ...draft(), basePolicyVersion: id(7), retained: true } } })
  })
  await act(async () =>
    resolve({
      ok: true,
      data: { id: id(10), vaultId: 'vault', rules: context.frozenPolicy!.rules, basePolicyVersion: id(7), createdAt: 2 }
    })
  )
  expect(container.querySelector('[data-testid="gate-policy-saved"]')).toBeNull()
  expect(healthLocation.getSnapshot().session.gatePolicyDrafts[policyKey]?.retained).toBe(true)
})

it('keeps an attribution receipt owner mounted when the commit notification precedes its IPC response', async () => {
  const resultId = id(22),
    key = JSON.stringify(['vault', id(3), resultId]),
    row: EvaluationReportCell = {
      matrixCellId: id(23),
      cell: { planId: id(4), caseId: id(9), configurationId: id(24), repetition: 1 },
      caseOrdinal: 1,
      scenario: 'lookup',
      format: 'text',
      mustPass: true,
      outcome: {
        resultId,
        attributionVersion: 0,
        cell: { planId: id(4), caseId: id(9), configurationId: id(24), repetition: 1 },
        runId: id(3),
        executionAttemptId: id(25),
        scoringAttemptId: id(26),
        resultKind: 'normal_chain_answer',
        status: 'complete',
        rawScore: 0,
        effectiveScore: 0,
        caseVerdict: 'fail',
        reasonCode: null,
        traceRefs: [],
        judgeType: 'model'
      },
      attribution: { candidates: [], human: { state: 'none', version: 0, review: null } },
      executionAttempts: [],
      scoringAttempts: []
    },
    review = {
      resultId,
      category: 'retrieval' as const,
      note: 'A separate actual receipt test note',
      version: 1,
      author: 'human' as const,
      auditId: id(27)
    }
  let resolve!: (value: unknown) => void
  fixture.attribution.mockReturnValue(
    new Promise((done) => {
      resolve = done
    })
  )
  fixture.evaluation.mockResolvedValue({ ok: true, data: { ...report, cells: { ...report.cells, items: [row] } } })
  await render()
  await rendered(() => expect(container.querySelector('[data-testid="evaluation-attribution"]')).not.toBeNull())
  await act(async () =>
    healthLocation.updateSession({
      evaluationAttributionDrafts: {
        [key]: {
          evalRunId: id(3),
          resultId,
          category: 'retrieval',
          note: review.note,
          expectedVersion: 0,
          retained: false
        }
      }
    })
  )
  await click('[data-testid="evaluation-attribution-save"]')
  fixture.evaluation.mockResolvedValue({
    ok: true,
    data: {
      ...report,
      cells: {
        ...report.cells,
        items: [{ ...row, attribution: { ...row.attribution, human: { state: 'available', version: 1, review } } }]
      }
    }
  })
  await act(async () => fixture.events.get('knowledgeHealth:changed')?.forEach((listener) => listener()))
  await rendered(() => expect(container.querySelector('[data-testid="evaluation-human-attribution"]')?.textContent).toContain(review.note))
  await act(async () => resolve({ ok: true, data: review }))
  expect(fixture.attribution).toHaveBeenCalledTimes(1)
  expect(healthLocation.getSnapshot().session.evaluationAttributionDrafts).toEqual({})
  expect(container.querySelector('[data-testid="evaluation-attribution-form"]')).toBeNull()
})

it('keeps an opened definition editor mounted through catalog and context settling and ordinary scroll-session updates', async () => {
  let catalogReady!: (value: unknown) => void, contextReady!: (value: unknown) => void
  fixture.catalog.mockReturnValueOnce(
    new Promise((done) => {
      catalogReady = done
    })
  )
  await render()
  await click('[data-testid="evaluation-definition-open"]')
  await rendered(() => expect(fixture.catalog).toHaveBeenCalledTimes(1))
  await click('[data-testid="evaluation-definition-new"]')
  const editor = container.querySelector('[data-testid="evaluation-definition-save"]')
  expect(editor).not.toBeNull()
  fixture.context.mockReturnValueOnce(
    new Promise((done) => {
      contextReady = done
    })
  )
  await act(async () => {
    void client.refetchQueries({ queryKey: ['knowledgeHealth', 'vault', 'gate-context'] })
  })
  await act(async () => healthLocation.captureScroll(healthLocation.scrollKey(), 40))
  expect(container.querySelector('[data-testid="evaluation-definition-save"]')).toBe(editor)
  await act(async () => {
    catalogReady({ ok: true, data: { items: [], nextCursor: null, total: { state: 'known', value: 0 } } })
    contextReady({ ok: true, data: context })
  })
  await rendered(() => expect(container.querySelector<HTMLButtonElement>('[data-testid="gate-check"]')?.disabled).toBe(false))
  expect(container.querySelector('[data-testid="evaluation-definition-save"]')).toBe(editor)
  expect(fixture.catalog).toHaveBeenCalledTimes(1)
})
it('keeps the actual editor mounted with the App cache subscription while a job notification refreshes the gate', async () => {
  await render()
  await click('[data-testid="evaluation-definition-open"]')
  await click('[data-testid="evaluation-definition-new"]')
  const editor = container.querySelector('[data-testid="evaluation-definition-save"]')
  expect(editor).not.toBeNull()
  let ready!: (value: unknown) => void
  fixture.context.mockReturnValueOnce(
    new Promise((done) => {
      ready = done
    })
  )
  const stop = subscribeKnowledgeCache(client, window.jiweiEvents, {
    onInvalidated: healthLocation.invalidateSession,
    onHealthChange: healthLocation.resetPages
  })
  try {
    await act(async () => fixture.events.get('jobs:changed')?.forEach((listener) => listener()))
    expect(container.querySelector('[data-testid="evaluation-definition-save"]')).toBe(editor)
    await act(async () => ready({ ok: true, data: context }))
    expect(container.querySelector('[data-testid="evaluation-definition-save"]')).toBe(editor)
  } finally {
    stop()
    await act(async () => {
      await client.cancelQueries()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
})

it('keeps the unknown scoring confirmation through an outer context error and recovers the same request after context returns', async () => {
  const hash = 'a'.repeat(64),
    budget = { maxTokens: 16384, maxModelCalls: 2, maxDurationMs: 120000, maxCost: 0.5, currency: 'USD' },
    plan: NonNullable<EvaluationReport['plan']> = {
      id: id(4),
      datasetVersionId: id(5),
      evaluationMode: 'answer',
      resultKind: 'normal_chain_answer',
      executionPolicy: null,
      judgeBinding: null,
      datasetHash: hash,
      rubricHash: hash,
      configurations: (['baseline', 'candidate'] as const).map((role, index) => ({
        id: id(24 + index),
        manifestId: id(role === 'baseline' ? 2 : 1),
        role,
        modelProfileId: null,
        strategyHash: hash,
        parserProfileId: null,
        parserBindingN: 1,
        controlHash: hash,
        changedVariables: []
      })),
      caseCount: 2,
      repetitions: 1,
      modelProfileId: null,
      modelBinding: null,
      metricVersion: 'quality-v1',
      gatePolicyVersion: id(6),
      controlHash: hash,
      judgePromptHash: hash,
      judgeParserHash: hash,
      budget,
      planHash: hash,
      matrixHash: hash,
      frozenAt: 1,
      resultSelection: 'first_valid_completion'
    },
    quote: WorkPreview = {
      previewToken: id(32),
      expiresAt: Date.now() + 600000,
      vaultId: 'vault',
      scopeHash: hash,
      baseManifestId: id(2),
      permissionHash: hash,
      configurationHash: hash,
      work: { type: 'evaluate', plan: { type: 'score_existing', evalPlanId: id(4) } },
      budgetScope: 'evaluation_judge',
      budgetState: 'within',
      budget,
      cost: { state: 'known', value: 0.5, unit: 'USD' },
      actualTargets: [],
      requiredCapabilities: [],
      unprocessed: [],
      authorizations: [],
      evaluation: {
        plan,
        planHash: hash,
        matrixHash: hash,
        matrix: { planId: id(4), matrixHash: hash, caseCount: 2, configurationCount: 2, repetitions: 1, frozenN: 4 },
        scoring: {
          mode: 'score_existing',
          generationPipelineHash: hash,
          scoringPipelineHash: 'b'.repeat(64),
          controlHash: 'c'.repeat(64),
          existingExecutionN: 4,
          pendingScoringN: 2
        }
      }
    }
  fixture.evaluation.mockResolvedValue({ ok: true, data: { ...report, plan, matrix: quote.evaluation!.matrix, runStatus: 'partial' } })
  fixture.previewWork.mockResolvedValue({ ok: true, data: quote })
  fixture.confirmWork.mockRejectedValueOnce(new Error('confirmation reply lost after Main committed'))
  fixture.confirmWork.mockResolvedValue({
    ok: true,
    data: { vaultId: 'vault', jobId: id(33), status: 'queued', actualTargets: [], unprocessed: [] }
  })
  await render()
  await rendered(() => expect(container.querySelector('[data-testid="evaluation-scoring-prepare"]')).not.toBeNull())
  await click('[data-testid="evaluation-scoring-prepare"]')
  await click('[data-testid="evaluation-scoring-confirm"]')
  const originalRequest = fixture.confirmWork.mock.calls[0][0]
  fixture.context.mockResolvedValueOnce({ ok: false, error: { code: 'INTERNAL', message: 'INTERNAL', retryable: false } })
  await act(async () => fixture.events.get('knowledgeHealth:changed')?.forEach((listener) => listener()))
  await rendered(() => expect(container.querySelector('[data-testid="evaluation-scoring-panel"]')).toBeNull())
  expect(container.textContent).toContain('INTERNAL')
  let left = false
  await act(async () => {
    expect(
      await settingsTransition.request('leave-scoring-context-error', () => {
        left = true
      })
    ).toBe(false)
    expect(await settingsTransition.discard()).toBe(false)
  })
  expect(left).toBe(false)
  await act(async () => fixture.events.get('knowledgeHealth:changed')?.forEach((listener) => listener()))
  await rendered(() => expect(container.querySelector('[data-testid="evaluation-scoring-confirm"]')).not.toBeNull())
  await click('[data-testid="evaluation-scoring-confirm"]')
  expect(fixture.confirmWork.mock.calls[1][0]).toEqual(originalRequest)
  expect(fixture.previewWork).toHaveBeenCalledOnce()
  await rendered(() => expect(window.jiwei.knowledgeHealth.workStatus).toHaveBeenCalledWith({ vaultId: 'vault', jobId: id(33) }))
  expect(container.querySelector('[data-testid="evaluation-job-status"]')?.textContent).not.toContain(id(33))
  await act(async () => {
    expect(
      await settingsTransition.request('leave-scoring-context-recovered', () => {
        left = true
      })
    ).toBe(true)
  })
  expect(left).toBe(true)
})
