import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { parseHTML } from 'linkedom'
import { defaultHealthLocationPrefs, type AnswerEvidenceView, type AnswerFeedback, type HealthResult } from '@shared/knowledgeHealth'
import type { IssueResolutionProof, IssueResolutionView } from '@shared/knowledgeIssueResolution'
import { healthLocation } from './location'
import { subscribeKnowledgeCache } from '@/lib/knowledgeCache'
import { settingsTransition } from '@/lib/settingsTransition'

vi.mock('./useHealthText', () => ({ useHealthText: () => (key: string) => key }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'en' } }) }))
vi.mock('./ClaimWorkspace', () => ({ ClaimWorkspace: () => null }))
vi.mock('./SourceComparison', () => ({ SourceComparison: () => null }))
vi.mock('streamdown', () => ({ Streamdown: ({ children }: { children: React.ReactNode }) => createElement('pre', {}, children) }))
vi.mock('@/store/app', () => ({ useApp: { getState: () => ({ returnToAnswer: vi.fn() }) } }))
vi.mock('@/features/chat/citationNavigation', () => ({ openCitation: vi.fn() }))

const record: AnswerFeedback = {
  feedbackId: 'feedback',
  issueId: 'issue',
  runRef: 'original',
  type: 'other',
  note: 'Actual retained feedback',
  evidenceRefs: [],
  createdAt: 1,
  state: 'available',
  persistence: 'local'
}
function answer(): AnswerEvidenceView {
  return {
    messageId: 'answer',
    conversationId: 'chat',
    messageStatus: 'done',
    runId: 'original',
    answer: 'Retained ordinary answer',
    state: 'available',
    ledger: null,
    evidence: [],
    bundles: [],
    attempts: [],
    coverage: [],
    supportState: 'unverified',
    feedback: [record],
    citations: [],
    readingInspection: null,
    assessment: null,
    reasonCodes: []
  }
}
const proof: IssueResolutionProof = {
  issueId: 'issue',
  originalRunId: 'original',
  originalMessageId: 'answer',
  originalAnswerHash: 'a'.repeat(64),
  evalRunId: 'evaluation',
  evalPlanId: 'plan',
  caseId: 'case',
  datasetVersionId: 'dataset',
  resultIds: ['result'],
  frozenN: 2,
  candidateManifestId: 'candidate',
  publicationId: 'publication',
  activeSequence: 2,
  verificationRunId: 'verification',
  verificationMessageId: 'new-answer',
  verificationAnswerHash: 'b'.repeat(64),
  originals: []
}
const resolved: IssueResolutionView = {
  state: 'resolved',
  reasonCodes: [],
  issue: { id: 'issue', version: 1, resolution: 'resolved' },
  original: { runId: 'original', messageId: 'answer', conversationId: 'chat', question: 'Original question', previousQuestion: null },
  evaluations: [],
  cases: [],
  verifications: [],
  newAnswer: null,
  gold: [],
  proof,
  receipt: {
    receiptId: 'receipt',
    issueId: 'issue',
    issueVersion: 1,
    actor: 'actual-reviewer',
    confirmedAt: 3,
    comparison: { originalsCompared: true, newAnswerCompared: true, note: 'Recorded independent comparison' },
    proof,
    proofAvailability: 'available'
  }
}
let root: Root,
  client: QueryClient,
  container: HTMLElement,
  stop: () => void,
  read: ReturnType<typeof vi.fn<() => Promise<HealthResult<AnswerEvidenceView>>>>,
  submit: ReturnType<typeof vi.fn>,
  issuePreview: ReturnType<typeof vi.fn>,
  issueConfirm: ReturnType<typeof vi.fn>
const events = new Map<string, Set<() => void>>()

beforeEach(async () => {
  notifyManager.setNotifyFunction((run) => run())
  notifyManager.setScheduler((run) => run())
  const dom = parseHTML('<html><body><div id="root"></div></body></html>')
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.document,
    navigator: dom.window.navigator,
    React,
    IS_REACT_ACT_ENVIRONMENT: true,
    HTMLInputElement: dom.window.HTMLInputElement,
    Event: dom.window.Event
  }))
    vi.stubGlobal(key, value)
  vi.stubGlobal('getComputedStyle', () => ({ display: 'block', animationName: 'none', getPropertyValue: () => '' }))
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  Object.defineProperty(dom.window.HTMLTextAreaElement.prototype, 'defaultValue', {
    configurable: true,
    get() {
      return this.textContent ?? ''
    },
    set(value: string) {
      this.textContent = value
    }
  })
  Object.defineProperty(dom.window, 'platform', { configurable: true, value: { os: 'darwin' } })
  Object.defineProperty(dom.window, 'requestAnimationFrame', { configurable: true, value: (run: () => void) => setTimeout(run, 0) })
  Object.defineProperty(dom.window, 'cancelAnimationFrame', { configurable: true, value: clearTimeout })
  read = vi.fn(async () => ({ ok: true as const, data: answer() }))
  submit = vi.fn()
  issuePreview = vi.fn()
  issueConfirm = vi.fn()
  events.clear()
  Object.defineProperty(dom.window, 'jiweiEvents', {
    configurable: true,
    value: {
      on(event: string, callback: () => void) {
        const callbacks = events.get(event) ?? new Set()
        callbacks.add(callback)
        events.set(event, callbacks)
        return () => callbacks.delete(callback)
      }
    }
  })
  Object.defineProperty(dom.window, 'jiwei', {
    configurable: true,
    value: {
      vaults: { list: async () => [{ id: 'vault', active: true }] },
      knowledgeHealth: {
        getLocationPrefs: async () => ({ ok: true, data: { prefs: defaultHealthLocationPrefs(), notice: null } }),
        saveLocationPrefs: async ({ prefs }: { prefs: ReturnType<typeof defaultHealthLocationPrefs> }) => ({
          ok: true,
          data: { prefs, notice: null }
        }),
        readManualDrafts: async () => ({ ok: true, data: { vaultId: 'vault', entries: [], unavailableCount: 0 } }),
        answerEvidence: read,
        readIssueResolution: async () => ({ ok: true, data: resolved }),
        submitFeedback: submit,
        previewIssueResolution: issuePreview,
        confirmIssueResolution: issueConfirm
      }
    }
  })
  await healthLocation.hydrate(undefined, () => true)
  healthLocation.updateSession({ answerTarget: { vaultId: 'vault', messageId: 'answer', conversationId: 'chat', citationNo: null } })
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  stop = subscribeKnowledgeCache(client, window.jiweiEvents, {
    onInvalidated: healthLocation.invalidateSession,
    onHealthChange: healthLocation.resetPages
  })
  container = document.getElementById('root')!
  root = createRoot(container)
  const { EvidenceTab } = await import('./EvidenceTab')
  await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(EvidenceTab))))
  await vi.waitFor(async () => {
    await act(async () => {})
    expect(panel()).not.toBeNull()
  })
  await act(async () => entry()!.dispatchEvent(new window.Event('click', { bubbles: true })))
  await vi.waitFor(async () => {
    await act(async () => {})
    expect(panel()!.textContent).toContain('Recorded independent comparison')
  })
})
afterEach(async () => {
  await act(async () => {
    stop()
    await client.cancelQueries()
    root.unmount()
    client.clear()
  })
  healthLocation.invalidateSession()
  settingsTransition.continueEditing()
  notifyManager.setNotifyFunction((run) => run())
  notifyManager.setScheduler((run) => setTimeout(run, 0))
  vi.unstubAllGlobals()
})
const panel = () => container.querySelector<HTMLElement>('[data-testid="health-issue-resolution"]'),
  entry = () => panel()?.querySelector<HTMLButtonElement>('button')
function deferReads() {
  const replies: ((value: HealthResult<AnswerEvidenceView>) => void)[] = []
  read.mockImplementation(() => new Promise((resolve) => replies.push(resolve)))
  return replies
}
const jobEvent = () => act(async () => events.get('jobs:changed')?.forEach((run) => run()))

it('keeps the actual resolved feedback controls connected during a job-triggered parent query generation reset', async () => {
  const originalPanel = panel()!,
    originalEntry = entry()!,
    replies = deferReads()
  await jobEvent()
  expect(replies.length).toBeGreaterThan(0)
  expect(originalEntry.isConnected).toBe(true)
  expect(panel()).toBe(originalPanel)
  expect(entry()).toBe(originalEntry)
  expect(panel()!.textContent).toContain('Recorded independent comparison')
  expect(container.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true)
  // A disabled native button alone is insufficient: the real form handler must
  // also reject a programmatic submission while the owner read is pending.
  await act(async () => container.querySelector('form')!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })))
  expect(submit).not.toHaveBeenCalled()
  await act(async () => replies.forEach((reply) => reply({ ok: true, data: answer() })))
  expect(panel()).toBe(originalPanel)
  expect(entry()).toBe(originalEntry)
  expect(submit).not.toHaveBeenCalled()
  expect(issuePreview).not.toHaveBeenCalled()
  expect(issueConfirm).not.toHaveBeenCalled()
})

it.each(['error', 'restricted', 'owner-mismatch'] as const)(
  'retires retained feedback immediately when the fresh parent response is %s',
  async (kind) => {
    const originalEntry = entry()!,
      replies = deferReads()
    await jobEvent()
    const response: HealthResult<AnswerEvidenceView> =
      kind === 'error'
        ? { ok: false, error: { code: 'RESTRICTED', message: 'Current owner denied', retryable: false } }
        : {
            ok: true,
            data:
              kind === 'restricted' ? { ...answer(), state: 'restricted', answer: null } : { ...answer(), messageId: 'different-answer' }
          }
    await act(async () => replies.forEach((reply) => reply(response)))
    await vi.waitFor(() => expect(client.isFetching()).toBe(0))
    expect(panel()).toBeNull()
    expect(container.querySelector('[data-testid="health-feedback-history"]')).toBeNull()
    expect(originalEntry.isConnected).toBe(false)
    expect(container.textContent).not.toContain(record.note)
  }
)

it('hard-invalidates the actual authority owner and rejects late parent replies instead of restoring old feedback', async () => {
  const originalEntry = entry()!,
    authority = healthLocation.getSnapshot().authorityGeneration,
    replies = deferReads()
  await jobEvent()
  await act(async () => events.get('knowledge:invalidated')?.forEach((run) => run()))
  expect(healthLocation.getSnapshot().authorityGeneration).toBeGreaterThan(authority)
  expect(panel()).toBeNull()
  expect(originalEntry.isConnected).toBe(false)
  await act(async () => replies.forEach((reply) => reply({ ok: true, data: answer() })))
  expect(panel()).toBeNull()
  expect(container.textContent).not.toContain(record.note)
})

it('retires a different answer owner even while the prior authorized projection has a pending refresh', async () => {
  const originalEntry = entry()!,
    replies = deferReads()
  await jobEvent()
  await act(async () =>
    healthLocation.updateSession({
      answerTarget: { vaultId: 'vault', messageId: 'different-answer', conversationId: 'different-chat', citationNo: null }
    })
  )
  expect(panel()).toBeNull()
  expect(originalEntry.isConnected).toBe(false)
  await act(async () => replies.forEach((reply) => reply({ ok: true, data: answer() })))
  expect(panel()).toBeNull()
  expect(container.textContent).not.toContain(record.note)
})
