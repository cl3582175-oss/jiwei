import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider, notifyManager } from '@tanstack/react-query'
import { parseHTML } from 'linkedom'
import { defaultHealthLocationPrefs, type AnswerEvidenceView, type AnswerFeedback } from '@shared/knowledgeHealth'
import { healthLocation } from './location'
import { settingsTransition } from '@/lib/settingsTransition'

// Only the actual answer/feedback rendering is under test. Independent claim,
// source-preview and Markdown behavior has its own owner tests.
vi.mock('./useHealthText', () => ({ useHealthText: () => (key: string) => key }))
vi.mock('./ClaimWorkspace', () => ({ ClaimWorkspace: () => null }))
vi.mock('./SourceComparison', () => ({ SourceComparison: () => null }))
vi.mock('streamdown', () => ({ Streamdown: ({ children }: { children: React.ReactNode }) => createElement('div', null, children) }))
vi.mock('@/store/app', () => ({ useApp: { getState: () => ({ returnToAnswer: vi.fn() }) } }))
vi.mock('@/features/chat/citationNavigation', () => ({ openCitation: vi.fn() }))
const reads = vi.hoisted(() => ({
  answer: vi.fn(),
  submit: vi.fn(),
  caseDraft: vi.fn(),
  resolution: vi.fn(),
  saveManual: vi.fn(),
  readManual: vi.fn()
}))
const messageId = 'same-message',
  feedback: AnswerFeedback = {
    feedbackId: 'foreign-feedback',
    issueId: 'foreign-issue',
    runRef: 'foreign-run',
    type: 'incomplete_answer',
    note: 'AUTHORIZED_FOREIGN_FEEDBACK_NOTE',
    evidenceRefs: [],
    createdAt: 1,
    state: 'available',
    persistence: 'local'
  }
function answer(records: AnswerFeedback[] = [feedback]): AnswerEvidenceView {
  return {
    messageId,
    conversationId: 'selected-conversation',
    messageStatus: 'done',
    runId: null,
    answer: 'AUTHORIZED_ANSWER',
    state: 'available',
    supportState: 'unverified',
    citations: [],
    bundles: [],
    assessment: null,
    readingInspection: null,
    evidence: [],
    ledger: null,
    attempts: [],
    reasonCodes: [],
    feedback: records,
    coverage: []
  }
}
let root: Root, container: HTMLElement, client: QueryClient
let EvidenceTab: typeof import('./EvidenceTab').EvidenceTab
beforeEach(async () => {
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
  vi.stubGlobal('HTMLInputElement', dom.window.HTMLInputElement)
  vi.stubGlobal('Event', dom.window.Event)
  reads.answer.mockReset().mockResolvedValue({ ok: true, data: answer() })
  for (const read of [reads.submit, reads.caseDraft, reads.resolution, reads.saveManual, reads.readManual]) read.mockReset()
  Object.defineProperty(dom.window, 'jiwei', {
    configurable: true,
    value: {
      vaults: { list: async () => [{ id: 'current', active: true }] },
      knowledgeHealth: {
        getLocationPrefs: async () => ({ ok: true, data: { prefs: defaultHealthLocationPrefs(), notice: null } }),
        answerEvidence: (...args: unknown[]) => reads.answer(...args),
        submitFeedback: (...args: unknown[]) => reads.submit(...args),
        feedbackEvaluationDraft: (...args: unknown[]) => reads.caseDraft(...args),
        readIssueResolution: (...args: unknown[]) => reads.resolution(...args),
        saveManualDrafts: (...args: unknown[]) => reads.saveManual(...args),
        readManualDrafts: (...args: unknown[]) => reads.readManual(...args)
      }
    }
  })
  Object.defineProperty(dom.window, 'platform', { configurable: true, value: { os: 'darwin' } })
  await healthLocation.hydrate(undefined, () => true)
  // Current-owner startup hydration is independent of the later read-only
  // answer view. Observe draft reads only after that setup has completed.
  reads.readManual.mockClear()
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  notifyManager.setScheduler((run) => run())
  EvidenceTab = (await import('./EvidenceTab')).EvidenceTab
  container = document.getElementById('root')!
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  client.clear()
  healthLocation.invalidateSession()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
async function ready(check: () => void) {
  await act(async () => {
    await vi.waitFor(check, { interval: 1, timeout: 1000 })
  })
}
async function mount(scope: 'foreign' | 'all-accessible', targetVaultId = 'foreign') {
  healthLocation.updateSession({
    scope: scope === 'foreign' ? { type: 'vault', vaultId: targetVaultId } : { type: 'all-accessible' },
    answerTarget: { vaultId: targetVaultId, messageId, conversationId: 'selected-conversation', citationNo: null },
    feedbackDrafts: { [messageId]: { type: 'other', note: 'CURRENT_PRIVATE_UNSENT_NOTE', evidenceRefs: [], retained: false } },
    feedbackCaseDrafts: {
      [feedback.feedbackId]: { question: 'CURRENT_PRIVATE_CASE', expectedAnswer: '', evidenceRefs: [], retained: false }
    },
    issueResolutionDrafts: {
      [feedback.feedbackId]: { note: 'CURRENT_PRIVATE_RESOLUTION', originalsCompared: false, newAnswerCompared: false, retained: false }
    }
  })
  // A same-ID foreign history must not even read the current owner's draft
  // bucket. Throwing getters distinguish an unmounted editor from disabled UI.
  const session = healthLocation.getSnapshot().session,
    probes = ['feedbackDrafts', 'feedbackCaseDrafts', 'issueResolutionDrafts'].map((key) => {
      const property = key as 'feedbackDrafts' | 'feedbackCaseDrafts' | 'issueResolutionDrafts',
        value = session[property],
        probe = vi.fn(() => {
          throw new Error('CURRENT_DRAFT_BUCKET_READ_BY_READONLY_HISTORY')
        })
      Object.defineProperty(session, property, { configurable: true, get: probe })
      return { property, value, probe }
    }),
    register = vi.spyOn(settingsTransition, 'register')
  await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(EvidenceTab))))
  await ready(() => expect(reads.answer).toHaveBeenCalled())
  return { probes, register }
}

it.each([
  ['foreign', 'foreign'],
  ['all-accessible', 'foreign'],
  ['all-accessible', 'current']
] as const)('shows actual authorized feedback in %s/%s without mounting any current-vault editor', async (scope, target) => {
  const { probes, register } = await mount(scope, target)
  await ready(() => expect(container.textContent).toContain(feedback.note))
  expect(reads.answer).toHaveBeenCalledWith({ vaultId: target, messageId })
  const history = container.querySelector('[data-testid="health-feedback-history"]')!
  expect(history.textContent).toContain(feedback.feedbackId)
  expect(history.textContent).toContain(feedback.issueId)
  expect(history.textContent).toContain('available')
  expect(history.textContent).toContain('local')
  expect(history.querySelector('button,form,input,textarea,select')).toBeNull()
  expect(container.querySelector('[data-testid="health-feedback-form"]')).toBeNull()
  expect(container.querySelector('[data-testid="feedback-evaluation-section"]')).toBeNull()
  expect(container.querySelector('[data-testid="health-issue-resolution"]')).toBeNull()
  expect(container.textContent).not.toMatch(/CURRENT_PRIVATE/)
  for (const { probe } of probes) expect(probe).not.toHaveBeenCalled()
  expect(register).not.toHaveBeenCalled()
  for (const read of [reads.submit, reads.caseDraft, reads.resolution, reads.saveManual, reads.readManual])
    expect(read).not.toHaveBeenCalled()
})
it.each(['restricted', 'unavailable'] as const)(
  'uses the %s record availability to redact its note while retaining identity and persistence',
  async (state) => {
    reads.answer.mockResolvedValue({ ok: true, data: answer([{ ...feedback, state, note: 'MUST_NOT_RENDER_RESTRICTED_NOTE' }]) })
    await mount('foreign')
    await ready(() => expect(container.textContent).toContain(feedback.feedbackId))
    expect(container.textContent).toContain(state)
    expect(container.textContent).toContain('local')
    expect(container.textContent).toContain(feedback.issueId)
    expect(container.textContent).not.toContain('MUST_NOT_RENDER_RESTRICTED_NOTE')
  }
)
it.each(['rejected', 'restricted'] as const)(
  'clears already loaded readonly feedback when the answer authority becomes %s',
  async (state) => {
    await mount('foreign')
    await ready(() => expect(container.textContent).toContain(feedback.note))
    reads.answer.mockResolvedValue(
      state === 'rejected'
        ? { ok: false, error: { code: 'RESTRICTED' } }
        : {
            ok: true,
            data: { ...answer(), state: 'restricted', answer: null }
          }
    )
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['knowledgeHealth'] })
    })
    await ready(() => expect(container.textContent).not.toContain(feedback.note))
    expect(container.querySelector('[data-testid="health-feedback-history"]')).toBeNull()
    expect(reads.submit).not.toHaveBeenCalled()
    expect(reads.resolution).not.toHaveBeenCalled()
  }
)

it('keeps the current-vault writable feedback form and its existing record actions', async () => {
  healthLocation.updateSession({
    scope: { type: 'current' },
    answerTarget: { vaultId: 'current', messageId, conversationId: 'selected-conversation', citationNo: null },
    feedbackDrafts: { [messageId]: { type: 'other', note: 'CURRENT_OWNER_DRAFT', evidenceRefs: [], retained: false } }
  })
  await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(EvidenceTab))))
  await ready(() => expect(container.textContent).toContain(feedback.note))
  expect(container.querySelector('[data-testid="health-feedback-form"]')).not.toBeNull()
  expect(container.querySelector('[data-testid="feedback-evaluation-section"]')).not.toBeNull()
  expect(container.querySelector('[data-testid="health-issue-resolution"]')).not.toBeNull()
  expect(container.querySelector('textarea')!.value).toBe('CURRENT_OWNER_DRAFT')
  expect(container.querySelector('button[type="submit"]')).not.toBeNull()
  expect(reads.submit).not.toHaveBeenCalled()
})
