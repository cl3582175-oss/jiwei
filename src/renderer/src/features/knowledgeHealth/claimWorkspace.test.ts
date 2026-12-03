import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { parseHTML } from 'linkedom'
import {
  ClaimReviewViewSchema,
  ClaimReviewHistoryPageSchema,
  ClaimModelJobsPageSchema,
  type ClaimReviewPreview
} from '@shared/knowledgeClaims'
import type { ReexecutionRequest, WorkPreview, HealthScope, AnswerEvidenceView } from '@shared/knowledgeHealth'
import { subscribeKnowledgeCache } from '../../lib/knowledgeCache'
import { settingsTransition } from '../../lib/settingsTransition'
import { initialClaimReviewDraft, claimHumanDraftKey } from './claimReviewDraft'
import { claimReviewFormKey, type ClaimReviewSessionDraft } from './claimReviewForms'
import type { AnswerTarget } from './location'
const f = vi.hoisted(() => ({
  read: vi.fn(),
  history: vi.fn(),
  modelJobs: vi.fn(),
  preview: vi.fn(),
  confirm: vi.fn(),
  model: vi.fn(),
  workPreview: vi.fn(),
  workConfirm: vi.fn(),
  status: vi.fn(),
  answer: vi.fn(),
  navigate: vi.fn(),
  events: new Map<string, Set<() => void>>(),
  subscribers: new Set<() => void>(),
  location: {
    vaultId: 'vault' as string | null,
    generation: 0,
    authorityGeneration: 0,
    prefs: { restore: { type: 'message', messageId: '00000000-0000-7000-8000-000000000001' } },
    session: {
      scope: { type: 'current' } as HealthScope,
      answerTarget: null as AnswerTarget | null,
      feedbackDrafts: {},
      claimReviewDrafts: {} as Record<string, ClaimReviewSessionDraft>
    }
  }
}))
vi.mock('react-i18next', async () => {
  const { healthTranslationFixture } = await import('./translationFixture')
  return healthTranslationFixture('en')
})
vi.mock('./location', () => ({
  healthLocation: {
    getSnapshot: () => f.location,
    subscribe: (cb: () => void) => {
      f.subscribers.add(cb)
      return () => f.subscribers.delete(cb)
    },
    updateSession: vi.fn((patch: Record<string, unknown>) => {
      f.location = { ...f.location, session: { ...f.location.session, ...patch } }
      f.subscribers.forEach((cb) => cb())
    })
  },
  changeHealthLocation: f.navigate
}))
vi.mock('./SourceComparison', () => ({ SourceComparison: () => null }))
vi.mock('streamdown', () => ({ Streamdown: ({ children }: { children: React.ReactNode }) => createElement('pre', {}, children) }))
vi.mock('@/store/app', () => ({ useApp: { getState: () => ({ returnToAnswer: vi.fn() }) } }))
vi.mock('@/features/chat/citationNavigation', () => ({ openCitation: vi.fn() }))
const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`,
  unknown = { state: 'unknown', reasonCode: 'NOT_RECORDED' },
  claimContext = { entity: unknown, field: unknown, value: unknown, condition: unknown, version: unknown, effectiveTime: unknown },
  answerText = 'Retained answer for independent claim review.',
  modelRequest: ReexecutionRequest = {
    type: 'reexecute',
    origin: { type: 'query', query: 'Actual canonical review request for claim ' + id(2) },
    scope: {
      vaultId: 'vault',
      hardScope: [{ vaultId: 'vault', entityType: 'source', entityId: 'original' }],
      conversationId: 'conversation',
      projectId: null
    },
    configuration: {
      manifestId: id(10),
      embeddingProfileId: null,
      modelProfileId: null,
      strategyHash: 'b'.repeat(64),
      modelTarget: { providerId: 'configured-provider', model: 'configured-model', effort: 'off' }
    },
    includeAnswer: true
  }
function view() {
  const page = { cursor: null, nextCursor: null, returned: 0, pageSize: 50, byteLimited: false }
  return ClaimReviewViewSchema.parse({
    messageId: id(1),
    state: 'available',
    answer: answerText,
    answerHash: 'a'.repeat(64),
    answerRange: { start: 0, end: answerText.length, total: answerText.length },
    pages: { claims: { ...page, returned: 2 }, conflicts: page, evidence: page, answer: { ...page, returned: answerText.length } },
    evidenceOptions: [],
    partial: false,
    reasonCodes: [],
    claims: [2, 3].map((n) => ({
      id: id(n),
      state: 'available',
      version: 0,
      content: { text: `Actual claim ${n}`, context: claimContext, range: { start: 0, end: 8 }, evidence: [] },
      humanConclusions: [],
      modelSuggestions: [],
      conclusion: 'pending',
      reasonCodes: []
    })),
    conflicts: []
  })
}
function answerView(answer = answerText, conversationId = 'conversation'): AnswerEvidenceView {
  return {
    messageId: id(1),
    conversationId,
    state: 'available',
    messageStatus: 'done',
    answer,
    runId: null,
    supportState: 'unverified',
    citations: [],
    bundles: [],
    assessment: null,
    readingInspection: null,
    evidence: [],
    ledger: null,
    attempts: [],
    reasonCodes: [],
    feedback: [],
    coverage: []
  }
}
function preview(): ClaimReviewPreview {
  return {
    previewToken: id(5),
    messageIds: [id(1)],
    expiresAt: Date.now() + 600000,
    action: 'compare_claims',
    subject: { kind: 'conflict', id: id(6) },
    expectedVersion: 0,
    content: null,
    comparison: {
      state: 'pending',
      axes: ['entity', 'field', 'value', 'condition', 'version', 'effective_time'].map((axis) => ({
        axis,
        relation: 'unknown'
      })) as NonNullable<ClaimReviewPreview['comparison']>['axes'],
      basis: 'recorded_annotations',
      semanticSupport: 'unverified',
      requiresHumanReview: true,
      automaticResolution: null,
      reasonCodes: ['CONDITIONS_NOT_RECORDED']
    },
    conclusion: null,
    requiresConfirmation: true,
    automaticResolution: null,
    reasonCodes: []
  }
}
function existingModelJobs(imported = false) {
  return ClaimModelJobsPageSchema.parse({
    messageId: id(1),
    claimId: id(2),
    state: 'available',
    currentVersion: imported ? 1 : 0,
    jobs: [
      { claimId: id(2), jobId: id(12), status: 'partial', runId: id(13), parentRunId: null, reasonCodes: ['GENERATION_UNSCORED'], imported }
    ],
    page: { cursor: null, nextCursor: null, returned: 1, pageSize: 50, byteLimited: false },
    reasonCodes: ['EXISTING_CONFIRMED_WORK_ONLY']
  })
}
function suggestionPreview(): ClaimReviewPreview {
  return {
    ...preview(),
    action: 'model_suggestion',
    subject: { kind: 'claim', id: id(2) },
    content: view().claims[0].content,
    comparison: null,
    conclusion: {
      id: id(14),
      version: 1,
      actor: 'device',
      kind: 'model_suggestion',
      verdict: 'pending',
      note: 'Actual retained suggestion fixture',
      jobId: id(12),
      runId: id(13),
      createdAt: 1,
      semanticSupport: 'unverified'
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
  // Match the browser's textarea defaultValue reflection for React's initial
  // controlled value. Linkedom omits this DOM property.
  Object.defineProperty(dom.window.HTMLTextAreaElement.prototype, 'defaultValue', {
    configurable: true,
    get() {
      return this.textContent ?? ''
    },
    set(value: string) {
      this.textContent = value
    }
  })
  Object.defineProperty(dom.window.HTMLInputElement.prototype, 'checked', {
    configurable: true,
    get() {
      return this.hasAttribute('checked')
    },
    set(value: boolean) {
      if (value) this.setAttribute('checked', '')
      else this.removeAttribute('checked')
    }
  })
  for (const mock of [
    f.read,
    f.history,
    f.modelJobs,
    f.preview,
    f.confirm,
    f.model,
    f.workPreview,
    f.workConfirm,
    f.status,
    f.answer,
    f.navigate
  ])
    mock.mockReset()
  settingsTransition.continueEditing()
  f.events.clear()
  f.subscribers.clear()
  f.location = {
    vaultId: 'vault',
    generation: 0,
    authorityGeneration: 0,
    prefs: { restore: { type: 'message', messageId: id(1) } },
    session: { scope: { type: 'current' }, answerTarget: null, claimReviewDrafts: {}, feedbackDrafts: {} }
  }
  f.read.mockResolvedValue({ ok: true, data: view() })
  f.modelJobs.mockResolvedValue({ ok: true, data: existingModelJobs() })
  f.preview.mockImplementation(async () => ({ ok: true, data: preview() }))
  f.confirm.mockResolvedValue({ ok: true, data: { subject: { kind: 'conflict', id: id(6) }, version: 1, auditId: id(7), createdAt: 1 } })
  f.answer.mockResolvedValue({
    ok: true,
    data: answerView()
  })
  f.model.mockResolvedValue({ ok: true, data: { state: 'ready', request: modelRequest, reasonCodes: [] } })
  const workPreview: WorkPreview = {
    previewToken: id(11),
    expiresAt: Date.now() + 600000,
    vaultId: 'vault',
    scopeHash: 'c'.repeat(64),
    baseManifestId: id(10),
    permissionHash: 'd'.repeat(64),
    configurationHash: 'e'.repeat(64),
    work: modelRequest,
    actualTargets: modelRequest.scope.hardScope!,
    requiredCapabilities: [],
    unprocessed: [],
    authorizations: [],
    cost: { state: 'unknown', value: null, reasonCode: 'NOT_MEASURED' },
    budget: { maxTokens: 8192, maxModelCalls: 2, maxDurationMs: 60000, maxCost: 1, currency: 'USD' },
    budgetState: 'within',
    evaluation: null
  }
  f.workPreview.mockResolvedValue({ ok: true, data: workPreview })
  f.workConfirm.mockResolvedValue({
    ok: true,
    data: { vaultId: 'vault', jobId: id(12), status: 'queued', actualTargets: modelRequest.scope.hardScope, unprocessed: [] }
  })
  f.status.mockResolvedValue({
    ok: true,
    data: { jobId: id(12), status: 'partial', runId: id(13), parentRunId: null, reasonCodes: ['GENERATION_UNSCORED'] }
  })
  Object.defineProperty(dom.window, 'jiwei', {
    configurable: true,
    value: {
      knowledgeHealth: {
        readClaimReview: f.read,
        readClaimReviewHistory: f.history,
        readClaimModelJobs: f.modelJobs,
        previewClaimReview: f.preview,
        confirmClaimReview: f.confirm,
        prepareClaimModelWork: f.model,
        previewWork: f.workPreview,
        confirmWork: f.workConfirm,
        workStatus: f.status,
        answerEvidence: f.answer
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
    onInvalidated: () => {
      f.location = {
        ...f.location,
        authorityGeneration: f.location.authorityGeneration + 1,
        session: { ...f.location.session, claimReviewDrafts: {} }
      }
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
  settingsTransition.continueEditing()
  vi.unstubAllGlobals()
})
async function ready(check: () => void) {
  await vi.waitFor(async () => {
    await act(async () => {})
    check()
  })
}
async function click(label: string) {
  await act(async () =>
    [...container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === label)!.click()
  )
}
async function mount() {
  const { EvidenceTab } = await import('./EvidenceTab')
  await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(EvidenceTab, { advanced: true }))))
  await ready(() => expect(container.querySelector('[data-testid="claim-review"]')).not.toBeNull())
}
async function compare() {
  for (const input of container.querySelectorAll<HTMLInputElement>('[data-testid="claim-review-item"] input[type="checkbox"]'))
    await act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'checked')!.set!.call(input, true)
      input.dispatchEvent(new window.Event('click', { bubbles: true }))
    })
  await click('Preview condition and time comparison')
  await ready(() => expect(container.querySelector('[data-testid="claim-review-preview"]')).not.toBeNull())
}
async function clickTest(testId: string) {
  await act(async () => container.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)!.click())
}
function seedDraft() {
  const owner = JSON.stringify([JSON.stringify(['vault', 0, { type: 'current' }, id(1)]), 0]),
    value = initialClaimReviewDraft(view(), null, owner),
    subject = { kind: 'claim' as const, id: id(2) }
  value.fields.entity = 'UNSAVED ENTITY'
  value.selection = { range: { start: 0, end: 8 }, text: answerText.slice(0, 8) }
  value.human[claimHumanDraftKey(subject)] = { subject, expectedVersion: 0, verdict: 'pending', note: 'PRIVATE UNSAVED HUMAN NOTE' }
  value.dirty = true
  const key = claimReviewFormKey(owner, id(1), value.answerHash)
  f.location.session.claimReviewDrafts[key] = { value, retained: false }
  return { key, value }
}
it('mounts the actual review leaf for the current answer and previews selected claims before separately confirming an appended record', async () => {
  await mount()
  expect(f.read).toHaveBeenCalledWith({ vaultId: 'vault', messageId: id(1), pageSize: 50 })
  await compare()
  expect(f.preview).toHaveBeenCalledExactlyOnceWith({ vaultId: 'vault', action: { action: 'compare_claims', claimIds: [id(2), id(3)] } })
  expect(f.confirm).not.toHaveBeenCalled()
  await click('Confirm appended record')
  expect(f.confirm).toHaveBeenCalledExactlyOnceWith({ vaultId: 'vault', previewToken: id(5), idempotencyKey: expect.any(String) })
  await ready(() => expect(f.read.mock.calls.length).toBeGreaterThan(1))
  expect(f.workPreview).not.toHaveBeenCalled()
  expect(f.workConfirm).not.toHaveBeenCalled()
})
it('prepares actual model work metadata before the existing answer preview and confirmation, then imports only that observed job as a separately reviewed suggestion', async () => {
  await mount()
  await click('Prepare model review work')
  await ready(() =>
    expect(container.querySelector('[data-testid="claim-model-work"] [data-testid="health-reexecution-mode"]')).not.toBeNull()
  )
  expect(f.model).toHaveBeenCalledExactlyOnceWith({ vaultId: 'vault', claimId: id(2) })
  expect(f.workPreview).not.toHaveBeenCalled()
  expect(f.workConfirm).not.toHaveBeenCalled()
  expect(f.preview).not.toHaveBeenCalled()
  expect(
    container.querySelector<HTMLSelectElement>('[data-testid="claim-model-work"] [data-testid="health-reexecution-mode"]')!.value
  ).toBe('answer')
  await act(async () =>
    container
      .querySelector<HTMLButtonElement>('[data-testid="claim-model-work"] [data-testid="health-reexecution-preview-button"]')!
      .click()
  )
  expect(f.workPreview).toHaveBeenCalledExactlyOnceWith(modelRequest)
  expect(f.workConfirm).not.toHaveBeenCalled()
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[data-testid="claim-model-work"] [data-testid="health-reexecution-confirm"]')!.click()
  )
  expect(f.workConfirm).toHaveBeenCalledExactlyOnceWith({ previewToken: id(11), idempotencyKey: expect.any(String) })
  await ready(() =>
    expect(
      [...container.querySelectorAll('button')].some((button) => button.textContent === 'Preview importing this work suggestion')
    ).toBe(true)
  )
  f.preview.mockImplementationOnce(async () => ({
    ok: true,
    data: {
      ...preview(),
      action: 'model_suggestion',
      subject: { kind: 'claim', id: id(2) },
      content: view().claims[0].content,
      comparison: null,
      conclusion: {
        id: id(14),
        version: 1,
        actor: 'device',
        kind: 'model_suggestion',
        verdict: 'pending',
        note: 'Actual retained suggestion fixture',
        jobId: id(12),
        runId: id(13),
        createdAt: 1,
        semanticSupport: 'unverified'
      }
    }
  }))
  await click('Preview importing this work suggestion')
  expect(f.preview).toHaveBeenCalledExactlyOnceWith({
    vaultId: 'vault',
    action: { action: 'model_suggestion', claimId: id(2), expectedVersion: 0, jobId: id(12) }
  })
  expect(f.confirm).not.toHaveBeenCalled()
  await click('Confirm appended record')
  expect(f.confirm).toHaveBeenCalledExactlyOnceWith({ vaultId: 'vault', previewToken: id(5), idempotencyKey: expect.any(String) })
})
it('rediscovers confirmed model work after the authority barrier and separately imports it without preparing or sending new work', async () => {
  f.preview.mockImplementationOnce(async () => ({ ok: true, data: suggestionPreview() }))
  await mount()
  expect(f.modelJobs).not.toHaveBeenCalled()
  await act(async () => f.events.get('knowledge:invalidated')?.forEach((cb) => cb()))
  await ready(() => expect(container.querySelector('[data-testid="claim-review-item"]')).not.toBeNull())
  await click('View existing model work')
  await ready(() => expect(container.textContent).toContain('Preview importing this work suggestion'))
  expect(f.modelJobs).toHaveBeenCalledExactlyOnceWith({ vaultId: 'vault', messageId: id(1), claimId: id(2), pageSize: 50 })
  await click('Preview importing this work suggestion')
  expect(f.preview).toHaveBeenCalledExactlyOnceWith({
    vaultId: 'vault',
    action: { action: 'model_suggestion', claimId: id(2), expectedVersion: 0, jobId: id(12) }
  })
  expect(f.confirm).not.toHaveBeenCalled()
  f.confirm.mockImplementationOnce(async () => {
    const data = view()
    data.claims[0].version = 1
    f.read.mockResolvedValue({ ok: true, data })
    f.modelJobs.mockResolvedValue({ ok: true, data: existingModelJobs(true) })
    return { ok: true, data: { subject: { kind: 'claim', id: id(2) }, version: 1, auditId: id(7), createdAt: 1 } }
  })
  await click('Confirm appended record')
  await ready(() => expect(container.querySelector('[data-testid="claim-review-preview"]')).toBeNull())
  await click('View existing model work')
  await ready(() => expect(container.textContent).toContain('This work suggestion is already imported'))
  expect(
    [...container.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent === 'This work suggestion is already imported'
    )!.disabled
  ).toBe(true)
  expect(container.textContent).not.toContain('Preview importing this work suggestion')
  expect(f.confirm).toHaveBeenCalledOnce()
  expect(f.model).not.toHaveBeenCalled()
  expect(f.workPreview).not.toHaveBeenCalled()
  expect(f.workConfirm).not.toHaveBeenCalled()
  expect(f.status).not.toHaveBeenCalled()
})
it('keeps the actual next cursor for an empty model-work page and replaces it with the next Main page', async () => {
  f.modelJobs.mockImplementation(async (input: { cursor?: string }) => {
    const data = existingModelJobs()
    if (!input.cursor) {
      data.jobs = []
      data.page.returned = 0
      data.page.nextCursor = 'actual-model-jobs-cursor'
    } else data.page.cursor = input.cursor
    return { ok: true, data }
  })
  await mount()
  await click('View existing model work')
  await ready(() => expect(container.textContent).toContain('This page has no readable matching work.'))
  expect(
    [...container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Next existing work page')!
      .disabled
  ).toBe(false)
  await click('Next existing work page')
  await ready(() => expect(container.textContent).toContain('Preview importing this work suggestion'))
  expect(f.modelJobs).toHaveBeenLastCalledWith({
    vaultId: 'vault',
    messageId: id(1),
    claimId: id(2),
    pageSize: 50,
    cursor: 'actual-model-jobs-cursor'
  })
  expect(container.textContent).not.toContain('This page has no readable matching work.')
  expect(f.model).not.toHaveBeenCalled()
  expect(f.workPreview).not.toHaveBeenCalled()
  expect(f.workConfirm).not.toHaveBeenCalled()
})
it('retires discovered model work and its import preview on fresh denial and requires explicit rediscovery after recovery', async () => {
  f.preview.mockImplementationOnce(async () => ({ ok: true, data: suggestionPreview() }))
  await mount()
  await click('View existing model work')
  await ready(() => expect(container.textContent).toContain('Preview importing this work suggestion'))
  await click('Preview importing this work suggestion')
  f.modelJobs.mockResolvedValueOnce({ ok: false, error: { code: 'RESTRICTED' } })
  await act(async () => f.events.get('knowledgeHealth:changed')?.forEach((cb) => cb()))
  await ready(() => {
    expect(container.textContent).not.toContain('Preview importing this work suggestion')
    expect(container.querySelector('[data-testid="claim-review-preview"]')).toBeNull()
  })
  const readsAfterDenial = f.modelJobs.mock.calls.length
  await act(async () => f.events.get('knowledgeHealth:changed')?.forEach((cb) => cb()))
  await ready(() => expect(container.querySelector('[data-testid="claim-review-item"]')).not.toBeNull())
  expect(f.modelJobs).toHaveBeenCalledTimes(readsAfterDenial)
  expect(container.textContent).not.toContain('Preview importing this work suggestion')
  await click('View existing model work')
  await ready(() => expect(container.textContent).toContain('Preview importing this work suggestion'))
  expect(f.confirm).not.toHaveBeenCalled()
  expect(f.model).not.toHaveBeenCalled()
  expect(f.workConfirm).not.toHaveBeenCalled()
})
it.each(['preview', 'confirm'] as const)('blocks existing model-work %s while the parent claim read is pending', async (operation) => {
  await mount()
  await click('Prepare model review work')
  await ready(() => expect(container.querySelector('[data-testid="claim-model-work"]')).not.toBeNull())
  if (operation === 'confirm') await clickTest('health-reexecution-preview-button')
  const testId = operation === 'preview' ? 'health-reexecution-preview-button' : 'health-reexecution-confirm',
    button = () => container.querySelector<HTMLButtonElement>(`[data-testid="claim-model-work"] [data-testid="${testId}"]`)!,
    previewsBefore = f.workPreview.mock.calls.length,
    confirmationsBefore = f.workConfirm.mock.calls.length
  expect(button().disabled).toBe(false)
  let resolve!: (value: unknown) => void
  f.read.mockReturnValueOnce(new Promise((done) => (resolve = done)))
  await act(async () => f.events.get('jobs:changed')?.forEach((cb) => cb()))
  await ready(() => expect(button().disabled).toBe(true))
  await clickTest(testId)
  expect(f.workPreview).toHaveBeenCalledTimes(previewsBefore)
  expect(f.workConfirm).toHaveBeenCalledTimes(confirmationsBefore)
  await act(async () => resolve({ ok: true, data: view() }))
  await ready(() => expect(button().disabled).toBe(false))
})
it('retires a model plan and import preview when a successful read reports its model-work owner unavailable', async () => {
  f.preview.mockImplementationOnce(async () => ({ ok: true, data: suggestionPreview() }))
  await mount()
  await click('Prepare model review work')
  await ready(() => expect(container.querySelector('[data-testid="claim-model-work"]')).not.toBeNull())
  await click('View existing model work')
  await ready(() => expect(container.textContent).toContain('Preview importing this work suggestion'))
  await click('Preview importing this work suggestion')
  await ready(() => expect(container.querySelector('[data-testid="claim-review-preview"]')).not.toBeNull())
  f.modelJobs.mockResolvedValue({
    ok: true,
    data: {
      messageId: id(1),
      claimId: id(2),
      state: 'unavailable',
      currentVersion: 0,
      jobs: [],
      page: { cursor: null, nextCursor: null, returned: 0, pageSize: 50, byteLimited: false },
      reasonCode: 'CLAIM_MODEL_JOB_OWNER_UNAVAILABLE',
      total: { state: 'unknown', value: null, reasonCode: 'CLAIM_MODEL_JOB_OWNER_UNAVAILABLE' },
      reasonCodes: ['CLAIM_MODEL_JOB_OWNER_UNAVAILABLE']
    }
  })
  await act(async () => f.events.get('knowledgeHealth:changed')?.forEach((cb) => cb()))
  await ready(() => {
    expect(container.textContent).toContain('Existing model work is unavailable; its total is unknown.')
    expect(container.textContent).not.toContain('This page has no readable matching work.')
    expect(container.textContent).not.toContain('Preview importing this work suggestion')
    expect(container.querySelector('[data-testid="claim-review-preview"]')).toBeNull()
    expect(container.querySelector('[data-testid="claim-model-work"]')).toBeNull()
  })
  expect(f.confirm).not.toHaveBeenCalled()
  expect(f.workPreview).not.toHaveBeenCalled()
  expect(f.workConfirm).not.toHaveBeenCalled()
})
it('retires a model-work cursor invalidated by its own import notification and rediscovers the imported result from the first page', async () => {
  let committed = false
  f.modelJobs.mockImplementation(async (input: { cursor?: string }) => {
    if (committed && input.cursor) return { ok: false, error: { code: 'STALE_INPUT' } }
    const data = existingModelJobs(committed)
    if (!committed && !input.cursor) {
      data.jobs = []
      data.page.returned = 0
      data.page.nextCursor = 'actual-model-jobs-cursor'
    } else data.page.cursor = input.cursor ?? null
    return { ok: true, data }
  })
  f.preview.mockImplementationOnce(async () => ({ ok: true, data: suggestionPreview() }))
  f.confirm.mockImplementationOnce(async () => {
    committed = true
    const data = view()
    data.claims[0].version = 1
    f.read.mockResolvedValue({ ok: true, data })
    f.events.get('knowledgeHealth:changed')?.forEach((cb) => cb())
    await new Promise((resolve) => setTimeout(resolve, 0))
    return { ok: true, data: { subject: { kind: 'claim', id: id(2) }, version: 1, auditId: id(7), createdAt: 1 } }
  })
  await mount()
  await click('View existing model work')
  await ready(() => expect(container.textContent).toContain('This page has no readable matching work.'))
  await click('Next existing work page')
  await ready(() => expect(container.textContent).toContain('Preview importing this work suggestion'))
  await click('Preview importing this work suggestion')
  await click('Confirm appended record')
  await ready(() => {
    expect(container.querySelector('[data-testid="claim-review-item"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="claim-review-preview"]')).toBeNull()
  })
  await click('View existing model work')
  await ready(() => expect(container.textContent).toContain('This work suggestion is already imported'))
  expect(f.modelJobs).toHaveBeenLastCalledWith({ vaultId: 'vault', messageId: id(1), claimId: id(2), pageSize: 50 })
  expect(f.confirm).toHaveBeenCalledOnce()
  expect(f.model).not.toHaveBeenCalled()
  expect(f.workPreview).not.toHaveBeenCalled()
  expect(f.workConfirm).not.toHaveBeenCalled()
})
it('suppresses a late discovered model-work page after its authority owner is invalidated', async () => {
  let resolve!: (value: unknown) => void
  f.modelJobs.mockReturnValueOnce(
    new Promise((done) => {
      resolve = done
    })
  )
  await mount()
  await click('View existing model work')
  await ready(() => expect(f.modelJobs).toHaveBeenCalledOnce())
  await act(async () => f.events.get('knowledge:invalidated')?.forEach((cb) => cb()))
  await ready(() => expect(container.querySelector('[data-testid="claim-review-item"]')).not.toBeNull())
  await act(async () => resolve({ ok: true, data: existingModelJobs() }))
  expect(container.textContent).not.toContain('Preview importing this work suggestion')
  expect(f.modelJobs).toHaveBeenCalledOnce()
  expect(f.preview).not.toHaveBeenCalled()
  expect(f.model).not.toHaveBeenCalled()
  expect(f.workConfirm).not.toHaveBeenCalled()
})
it.each(['unavailable', 'error'] as const)(
  'clears claim bodies, previews and model plans on fresh %s and does not restore the retired selection after recovery',
  async (state) => {
    await mount()
    await compare()
    await click('Prepare model review work')
    await ready(() => expect(container.querySelector('[data-testid="claim-model-work"]')).not.toBeNull())
    f.read.mockResolvedValueOnce(
      state === 'error'
        ? { ok: false, error: { code: 'RESTRICTED' } }
        : {
            ok: true,
            data: { ...view(), state: 'unavailable', answer: null, answerHash: null, evidenceOptions: [], claims: [], conflicts: [] }
          }
    )
    await act(async () => f.events.get('knowledgeHealth:changed')?.forEach((cb) => cb()))
    await ready(() => {
      expect(container.querySelector('[data-testid="claim-review-item"]')).toBeNull()
      expect(container.querySelector('[data-testid="claim-review-preview"]')).toBeNull()
      expect(container.querySelector('[data-testid="claim-model-work"]')).toBeNull()
    })
    await act(async () => f.events.get('knowledgeHealth:changed')?.forEach((cb) => cb()))
    await ready(() => expect(container.querySelector('[data-testid="claim-review-item"]')).not.toBeNull())
    expect(container.querySelector('[data-testid="claim-review-preview"]')).toBeNull()
    expect(container.querySelector('[data-testid="claim-model-work"]')).toBeNull()
    expect(f.confirm).not.toHaveBeenCalled()
    expect(f.workPreview).not.toHaveBeenCalled()
  }
)
it('keeps an edited form mounted through a normal job notification and answer-query generation refresh', async () => {
  await mount()
  const input = container.querySelector<HTMLInputElement>('[data-testid="claim-review-item"] input[type="checkbox"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'checked')!.set!.call(input, true)
    input.dispatchEvent(new window.Event('click', { bubbles: true }))
  })
  let resolve!: (value: unknown) => void
  f.read.mockReturnValueOnce(
    new Promise((done) => {
      resolve = done
    })
  )
  await act(async () => {
    f.location = { ...f.location, generation: 1 }
    f.subscribers.forEach((cb) => cb())
    f.events.get('jobs:changed')?.forEach((cb) => cb())
  })
  expect(container.querySelector('[data-testid="claim-review-item"] input[type="checkbox"]')).toBe(input)
  expect(input.checked).toBe(true)
  await act(async () => resolve({ ok: true, data: view() }))
  expect(container.querySelector('[data-testid="claim-review-item"] input[type="checkbox"]')).toBe(input)
  expect(input.checked).toBe(true)
})
it('keeps local claim fields editable while blocking submission during a deferred cache job-event read', async () => {
  // Controlled IPC data isolates UI/query state; this does not attest source
  // provenance or reproduce native browser focus behavior.
  const snapshot = {
    ...view(),
    evidenceOptions: [
      {
        citationNo: 1,
        rootRef: { vaultId: 'vault', entityType: 'source' as const, entityId: 'original' },
        evidenceId: id(20),
        quote: 'Controlled retained source excerpt.',
        quoteRange: { start: 0, end: 35 },
        basis: 'retained_accepted_range' as const,
        semanticSupport: 'unverified' as const
      }
    ]
  }
  seedDraft()
  f.read.mockResolvedValueOnce({ ok: true, data: snapshot })
  await mount()
  const evidence = container.querySelector<HTMLInputElement>('[data-testid="claim-evidence-option"] input[type="checkbox"]')!,
    humanNote = container.querySelector<HTMLTextAreaElement>('[data-testid="claim-review-item"] textarea')!,
    disabledAncestor = (element: HTMLElement) => element.closest('fieldset[disabled]'),
    humanPreview = () =>
      [...container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Preview human conclusion')!,
    priorReads = f.read.mock.calls.length
  expect(evidence).not.toBeNull()
  expect(humanNote).not.toBeNull()
  expect(disabledAncestor(evidence)).toBeNull()
  expect(disabledAncestor(humanNote)).toBeNull()
  expect(humanNote.value).toBe('PRIVATE UNSAVED HUMAN NOTE')
  expect(humanPreview().disabled).toBe(false)
  let resolve!: (value: unknown) => void
  f.read.mockReturnValueOnce(
    new Promise((done) => {
      resolve = done
    })
  )
  await act(async () => f.events.get('jobs:changed')?.forEach((cb) => cb()))
  await ready(() => {
    expect(f.read).toHaveBeenCalledTimes(priorReads + 1)
    expect(container.querySelector('[data-testid="claim-evidence-option"] input[type="checkbox"]')).toBe(evidence)
    expect(container.querySelector('[data-testid="claim-review-item"] textarea')).toBe(humanNote)
    expect(disabledAncestor(evidence)).toBeNull()
    expect(disabledAncestor(humanNote)).toBeNull()
    expect(humanNote.value).toBe('PRIVATE UNSAVED HUMAN NOTE')
    expect(humanPreview().disabled).toBe(true)
  })
  await click('Preview human conclusion')
  expect(f.preview).not.toHaveBeenCalled()
  await act(async () => resolve({ ok: true, data: snapshot }))
  await ready(() => {
    expect(container.querySelector('[data-testid="claim-evidence-option"] input[type="checkbox"]')).toBe(evidence)
    expect(container.querySelector('[data-testid="claim-review-item"] textarea')).toBe(humanNote)
    expect(disabledAncestor(evidence)).toBeNull()
    expect(disabledAncestor(humanNote)).toBeNull()
    expect(humanNote.value).toBe('PRIVATE UNSAVED HUMAN NOTE')
    expect(humanPreview().disabled).toBe(false)
  })
  // Linkedom cannot establish native focus loss or identify v4's active DIV.
  // This regression covers the real cache subscription -> query -> form path.
})
it('retires pending review and model-work replies on same-key authority invalidation', async () => {
  await mount()
  let resolve!: (value: unknown) => void
  f.model.mockReturnValueOnce(
    new Promise((done) => {
      resolve = done
    })
  )
  await click('Prepare model review work')
  await ready(() => expect(f.model).toHaveBeenCalledTimes(1))
  await act(async () => f.events.get('knowledge:invalidated')?.forEach((cb) => cb()))
  await act(async () => resolve({ ok: true, data: { state: 'ready', request: modelRequest, reasonCodes: [] } }))
  expect(container.querySelector('[data-testid="claim-model-work"]')).toBeNull()
  expect(f.workPreview).not.toHaveBeenCalled()
})
it('hides the existing answer panel on its own fresh error instead of retaining query data as readable', async () => {
  await mount()
  expect(container.querySelector('[data-testid="health-evidence-answer"]')).not.toBeNull()
  f.answer.mockResolvedValueOnce({ ok: false, error: { code: 'RESTRICTED' } })
  await act(async () => {
    await client.refetchQueries({ predicate: (query) => query.queryKey[2] === 'answer' })
  })
  expect(container.querySelector('[data-testid="health-evidence-answer"]')).toBeNull()
})
it('preserves the complete human form through the real leave retain barrier and remount without applying a review', async () => {
  const saved = seedDraft(),
    destination = vi.fn()
  await mount()
  expect(container.querySelector<HTMLTextAreaElement>('[aria-label="Human review rationale"]')!.value).toBe('PRIVATE UNSAVED HUMAN NOTE')
  let left = true
  await act(async () => {
    left = await settingsTransition.request('claim-test:leave', destination)
  })
  expect(left).toBe(false)
  expect(settingsTransition.getSnapshot().manualDecision).toBe(true)
  expect(destination).not.toHaveBeenCalled()
  await act(async () => {
    left = await settingsTransition.retainManualDraft()
  })
  expect(left).toBe(true)
  expect(destination).toHaveBeenCalledOnce()
  expect(f.location.session.claimReviewDrafts[saved.key]).toEqual({ value: saved.value, retained: true })
  await act(async () => root.render(null))
  await mount()
  expect(container.querySelector<HTMLTextAreaElement>('[aria-label="Human review rationale"]')!.value).toBe('PRIVATE UNSAVED HUMAN NOTE')
  expect(container.querySelector<HTMLInputElement>('[aria-label="Entity"]')!.value).toBe('UNSAVED ENTITY')
  expect(f.confirm).not.toHaveBeenCalled()
  expect(f.workConfirm).not.toHaveBeenCalled()
})
it('explicit discard clears all cached human inputs and the pending preview through the same barrier', async () => {
  seedDraft()
  await mount()
  await compare()
  const destination = vi.fn()
  await act(async () => {
    await settingsTransition.request('claim-test:discard', destination)
  })
  expect(settingsTransition.getSnapshot().manualDecision).toBe(true)
  await act(async () => {
    await settingsTransition.discard()
  })
  expect(destination).toHaveBeenCalledOnce()
  expect(f.location.session.claimReviewDrafts).toEqual({})
  expect(container.querySelector<HTMLTextAreaElement>('[aria-label="Human review rationale"]')!.value).toBe('')
  expect(container.querySelector<HTMLInputElement>('[aria-label="Entity"]')!.value).toBe('')
  expect(container.querySelector('[data-testid="claim-review-preview"]')).toBeNull()
  expect(f.confirm).not.toHaveBeenCalled()
})
it('drops cached review text at the real authority owner barrier and cannot restore it from a previous owner', async () => {
  seedDraft()
  await mount()
  await act(async () => f.events.get('knowledge:invalidated')?.forEach((cb) => cb()))
  await ready(() => expect(container.querySelector('[data-testid="claim-review-item"]')).not.toBeNull())
  expect(f.location.session.claimReviewDrafts).toEqual({})
  expect(container.textContent).not.toContain('PRIVATE UNSAVED HUMAN NOTE')
  expect(container.querySelector<HTMLTextAreaElement>('[aria-label="Human review rationale"]')!.value).toBe('')
  expect(settingsTransition.isClean()).toBe(true)
})
it('forwards independent actual claim, conflict, evidence and answer cursors while preserving the whole form', async () => {
  seedDraft()
  f.read.mockImplementation(async (input: Record<string, string>) => {
    const data = view()
    for (const kind of ['claims', 'conflicts', 'evidence', 'answer'] as const) {
      const cursor = input[`${kind}Cursor`]
      data.pages[kind] = { ...data.pages[kind], cursor: cursor ?? null, nextCursor: cursor ? null : `actual-${kind}-cursor` }
    }
    return { ok: true, data }
  })
  await mount()
  for (const kind of ['claims', 'conflicts', 'evidence', 'answer'] as const) {
    await clickTest(`claim-page-${kind}-next`)
    await ready(() => expect(f.read.mock.calls.at(-1)?.[0][`${kind}Cursor`]).toBe(`actual-${kind}-cursor`))
  }
  expect(f.read).toHaveBeenLastCalledWith({
    vaultId: 'vault',
    messageId: id(1),
    pageSize: 50,
    claimsCursor: 'actual-claims-cursor',
    conflictsCursor: 'actual-conflicts-cursor',
    evidenceCursor: 'actual-evidence-cursor',
    answerCursor: 'actual-answer-cursor'
  })
  expect(container.querySelector<HTMLTextAreaElement>('[aria-label="Human review rationale"]')!.value).toBe('PRIVATE UNSAVED HUMAN NOTE')
  expect(settingsTransition.getSnapshot().manualDecision).toBe(false)
  await clickTest('claim-page-claims-first')
  await ready(() => expect(f.read.mock.calls.at(-1)?.[0].claimsCursor).toBeUndefined())
  expect(f.read.mock.calls.at(-1)?.[0].evidenceCursor).toBe('actual-evidence-cursor')
  expect(f.confirm).not.toHaveBeenCalled()
})
it('reads one selected subject history page at a time and removes its old notes when the same read is denied', async () => {
  const data = view()
  data.claims[0].version = 2
  f.read.mockResolvedValue({ ok: true, data })
  f.history.mockImplementation(async (input: { cursor?: string }) => {
    const note = input.cursor ? 'EARLIER RETAINED HUMAN NOTE' : 'LATEST RETAINED HUMAN NOTE',
      event = {
        id: id(input.cursor ? 21 : 22),
        version: input.cursor ? 1 : 2,
        actor: 'current reviewer',
        kind: 'human_conclusion',
        verdict: 'pending',
        note,
        jobId: null,
        runId: null,
        createdAt: 1,
        semanticSupport: 'unverified'
      }
    return {
      ok: true,
      data: ClaimReviewHistoryPageSchema.parse({
        messageId: id(1),
        subject: { kind: 'claim', id: id(2) },
        state: 'available',
        currentVersion: 2,
        events: [
          {
            id: event.id,
            version: event.version,
            kind: event.kind,
            actor: event.actor,
            createdAt: 1,
            state: 'available',
            event,
            reasonCodes: []
          }
        ],
        page: {
          cursor: input.cursor ?? null,
          nextCursor: input.cursor ? null : 'actual-history-cursor',
          returned: 1,
          pageSize: 50,
          byteLimited: false
        },
        reasonCodes: []
      })
    }
  })
  await mount()
  expect(f.history).not.toHaveBeenCalled()
  await click('Open complete history')
  await ready(() => expect(container.textContent).toContain('LATEST RETAINED HUMAN NOTE'))
  expect(f.history).toHaveBeenCalledExactlyOnceWith({
    vaultId: 'vault',
    messageId: id(1),
    subject: { kind: 'claim', id: id(2) },
    pageSize: 50
  })
  await clickTest('claim-history-next')
  await ready(() => expect(container.textContent).toContain('EARLIER RETAINED HUMAN NOTE'))
  expect(f.history).toHaveBeenLastCalledWith({
    vaultId: 'vault',
    messageId: id(1),
    subject: { kind: 'claim', id: id(2) },
    pageSize: 50,
    cursor: 'actual-history-cursor'
  })
  expect(container.textContent).not.toContain('LATEST RETAINED HUMAN NOTE')
  f.history.mockResolvedValueOnce({ ok: false, error: { code: 'RESTRICTED' } })
  await act(async () => f.events.get('knowledgeHealth:changed')?.forEach((cb) => cb()))
  await ready(() => expect(container.textContent).not.toContain('EARLIER RETAINED HUMAN NOTE'))
})
it('resets a stale cursor after its own real commit notification arrives before the confirmation receipt', async () => {
  let committed = false
  f.read.mockImplementation(async (input: { claimsCursor?: string }) => {
    if (committed && input.claimsCursor) return { ok: false, error: { code: 'STALE_INPUT' } }
    const data = view()
    data.pages.claims = {
      ...data.pages.claims,
      cursor: input.claimsCursor ?? null,
      nextCursor: input.claimsCursor ? null : 'actual-claims-cursor'
    }
    return { ok: true, data }
  })
  f.confirm.mockImplementation(async () => {
    committed = true
    f.events.get('knowledgeHealth:changed')?.forEach((cb) => cb())
    await new Promise((resolve) => setTimeout(resolve, 0))
    return { ok: true, data: { subject: { kind: 'conflict', id: id(6) }, version: 1, auditId: id(7), createdAt: 1 } }
  })
  await mount()
  await clickTest('claim-page-claims-next')
  await ready(() => expect(f.read.mock.calls.at(-1)?.[0].claimsCursor).toBe('actual-claims-cursor'))
  await compare()
  await click('Confirm appended record')
  await ready(() => {
    expect(f.read.mock.calls.at(-1)?.[0].claimsCursor).toBeUndefined()
    expect(container.querySelector('[data-testid="claim-review-item"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="claim-review-preview"]')).toBeNull()
  })
  expect(f.confirm).toHaveBeenCalledOnce()
  expect(f.workPreview).not.toHaveBeenCalled()
})

it.each(['foreign', 'all-accessible'] as const)(
  'keeps %s claim pages, human history and existing work readable while disabling writes',
  async (scope) => {
    const vaultId = scope === 'foreign' ? 'foreign-vault' : 'vault',
      data = view()
    f.location = {
      ...f.location,
      session: { ...f.location.session, scope: scope === 'foreign' ? { type: 'vault', vaultId } : { type: 'all-accessible' } }
    }
    f.read.mockImplementation(async (input: { claimsCursor?: string }) => ({
      ok: true,
      data: {
        ...data,
        pages: {
          ...data.pages,
          claims: {
            ...data.pages.claims,
            cursor: input.claimsCursor ?? null,
            nextCursor: input.claimsCursor ? null : 'actual-read-only-claims-page'
          }
        }
      }
    }))
    f.history.mockImplementation(async (input: { subject: { kind: 'claim'; id: string }; cursor?: string }) => ({
      ok: true,
      data: ClaimReviewHistoryPageSchema.parse({
        messageId: id(1),
        subject: input.subject,
        state: 'available',
        currentVersion: 0,
        events: [],
        page: {
          cursor: input.cursor ?? null,
          nextCursor: input.cursor ? null : 'actual-read-only-history-page',
          returned: 0,
          pageSize: 50,
          byteLimited: false
        },
        reasonCodes: []
      })
    }))
    const { ClaimWorkspace } = await import('./ClaimWorkspace')
    await act(async () =>
      root.render(createElement(QueryClientProvider, { client }, createElement(ClaimWorkspace, { vaultId, messageId: id(1) })))
    )
    await ready(() => expect(container.querySelector('[data-testid="claim-review-item"]')).not.toBeNull())
    const button = (text: string) =>
      [...container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === text)!
    expect(button('Next claims page').disabled).toBe(false)
    expect(button('Open complete history').disabled).toBe(false)
    expect(button('Prepare model review work').disabled).toBe(true)
    expect(container.querySelector<HTMLInputElement>('[aria-label="Entity"]')!.disabled).toBe(true)
    expect(
      container.querySelector<HTMLTextAreaElement>('[aria-label="Human review rationale"]')!.closest('fieldset')!.hasAttribute('disabled')
    ).toBe(true)
    await click('Next claims page')
    await ready(() =>
      expect(f.read).toHaveBeenLastCalledWith({ vaultId, messageId: id(1), pageSize: 50, claimsCursor: 'actual-read-only-claims-page' })
    )
    await click('Open complete history')
    await ready(() => expect(button('Earlier history page').disabled).toBe(false))
    await click('Earlier history page')
    expect(f.history).toHaveBeenLastCalledWith({
      vaultId,
      messageId: id(1),
      subject: { kind: 'claim', id: id(2) },
      pageSize: 50,
      cursor: 'actual-read-only-history-page'
    })
    await click('View existing model work')
    await ready(() => expect(button('Preview importing this work suggestion')).toBeDefined())
    expect(button('Preview importing this work suggestion').disabled).toBe(true)
    expect(f.modelJobs).toHaveBeenLastCalledWith({ vaultId, messageId: id(1), claimId: id(2), pageSize: 50 })
    expect(f.preview).not.toHaveBeenCalled()
    expect(f.confirm).not.toHaveBeenCalled()
    expect(f.model).not.toHaveBeenCalled()
    expect(f.workConfirm).not.toHaveBeenCalled()
  }
)

it('routes the actual EvidenceTab to a foreign answer and its readable claim history/work without current-vault feedback or chat navigation', async () => {
  f.location = {
    ...f.location,
    session: {
      ...f.location.session,
      scope: { type: 'vault', vaultId: 'foreign-vault' },
      answerTarget: { vaultId: 'foreign-vault', messageId: id(1), conversationId: 'foreign-conversation', citationNo: null }
    }
  }
  f.answer.mockResolvedValue({ ok: true, data: answerView('FOREIGN ANSWER', 'foreign-conversation') })
  f.history.mockImplementation(async ({ subject }: { subject: { kind: 'claim'; id: string } }) => ({
    ok: true,
    data: {
      messageId: id(1),
      subject,
      state: 'available',
      currentVersion: 0,
      events: [],
      page: { cursor: null, nextCursor: null, returned: 0, pageSize: 50, byteLimited: false },
      reasonCodes: []
    }
  }))
  await mount()
  await ready(() => expect(container.querySelector('[data-testid="claim-review-item"]')).not.toBeNull())
  expect(f.answer).toHaveBeenCalledWith({ vaultId: 'foreign-vault', messageId: id(1) })
  expect(f.read).toHaveBeenCalledWith({ vaultId: 'foreign-vault', messageId: id(1), pageSize: 50 })
  expect(container.textContent).toContain('FOREIGN ANSWER')
  expect(container.querySelector('[data-testid="health-feedback-form"]')).toBeNull()
  expect([...container.querySelectorAll('button')].some((button) => button.textContent === 'Return to answer')).toBe(false)
  await click('Open complete history')
  expect(f.history).toHaveBeenLastCalledWith({
    vaultId: 'foreign-vault',
    messageId: id(1),
    subject: { kind: 'claim', id: id(2) },
    pageSize: 50
  })
  await click('View existing model work')
  await ready(() => expect(container.textContent).toContain('Preview importing this work suggestion'))
  expect(f.modelJobs).toHaveBeenCalledWith({ vaultId: 'foreign-vault', messageId: id(1), claimId: id(2), pageSize: 50 })
  expect(f.preview).not.toHaveBeenCalled()
  expect(f.confirm).not.toHaveBeenCalled()
})

it('rejects a same-ID answer from another conversation before rendering its body, claims or feedback', async () => {
  f.location = {
    ...f.location,
    session: {
      ...f.location.session,
      answerTarget: { vaultId: 'vault', messageId: id(1), conversationId: 'expected-owner', citationNo: null }
    }
  }
  f.answer.mockResolvedValue({ ok: true, data: answerView('WRONG CONVERSATION BODY', 'another-owner') })
  const { EvidenceTab } = await import('./EvidenceTab')
  await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(EvidenceTab, { advanced: true }))))
  await ready(() => expect(f.answer).toHaveBeenCalled())
  expect(container.textContent).not.toContain('WRONG CONVERSATION BODY')
  expect(container.querySelector('[data-testid="claim-review-item"]')).toBeNull()
  expect(f.read).not.toHaveBeenCalled()
})

it('retires an old foreign answer read across a same-ID target switch and a later authority barrier', async () => {
  let resolveFirst!: (value: unknown) => void
  f.answer.mockImplementation(({ vaultId }: { vaultId: string }) =>
    vaultId === 'first-foreign'
      ? new Promise((resolve) => {
          resolveFirst = resolve
        })
      : Promise.resolve({ ok: true, data: answerView('SECOND FOREIGN ANSWER', 'second-conversation') })
  )
  f.location = {
    ...f.location,
    session: {
      ...f.location.session,
      scope: { type: 'vault', vaultId: 'first-foreign' },
      answerTarget: { vaultId: 'first-foreign', messageId: id(1), conversationId: 'first-conversation', citationNo: null }
    }
  }
  const { EvidenceTab } = await import('./EvidenceTab')
  await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(EvidenceTab, { advanced: true }))))
  await ready(() => expect(resolveFirst).toBeDefined())
  await act(async () => {
    f.location = {
      ...f.location,
      session: {
        ...f.location.session,
        scope: { type: 'vault', vaultId: 'second-foreign' },
        answerTarget: { vaultId: 'second-foreign', messageId: id(1), conversationId: 'second-conversation', citationNo: null }
      }
    }
    f.subscribers.forEach((callback) => callback())
  })
  await ready(() => expect(container.textContent).toContain('SECOND FOREIGN ANSWER'))
  await act(async () => resolveFirst({ ok: true, data: answerView('LATE FIRST FOREIGN BODY', 'first-conversation') }))
  expect(container.textContent).not.toContain('LATE FIRST FOREIGN BODY')
  expect(f.read.mock.calls.every(([request]) => request.vaultId === 'second-foreign')).toBe(true)
  await act(async () => {
    f.location = {
      ...f.location,
      authorityGeneration: f.location.authorityGeneration + 1,
      session: { ...f.location.session, answerTarget: null }
    }
    f.subscribers.forEach((callback) => callback())
    f.events.get('knowledge:invalidated')?.forEach((callback) => callback())
  })
  expect(container.textContent).not.toContain('SECOND FOREIGN ANSWER')
  expect(container.querySelector('[data-testid="claim-review-item"]')).toBeNull()
})
