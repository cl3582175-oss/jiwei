import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { parseHTML } from 'linkedom'
import { createHash } from 'node:crypto'
import { defaultHealthLocationPrefs, type AnswerFeedback } from '@shared/knowledgeHealth'
import type { IssueResolutionProof, IssueResolutionView } from '@shared/knowledgeIssueResolution'
import { healthLocation, healthSessionDraftField } from './location'
import { settingsTransition } from '@/lib/settingsTransition'
vi.mock('./useHealthText', () => ({ useHealthText: () => (key: string) => key }))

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
const view: IssueResolutionView = {
  state: 'ready',
  reasonCodes: [],
  issue: { id: 'issue', version: 0, resolution: 'open' },
  original: {
    runId: 'original',
    messageId: 'answer',
    conversationId: 'chat',
    question: 'PRIVATE_ORIGINAL_QUESTION',
    previousQuestion: null
  },
  evaluations: [{ evalRunId: 'evaluation', createdAt: 1, resultKind: 'normal_chain_answer' }],
  cases: [{ caseId: 'case', scenario: 'original', format: 'text' }],
  verifications: [{ runId: 'verification', messageId: 'new-answer', conversationId: 'chat', createdAt: 2 }],
  newAnswer: { messageId: 'new-answer', conversationId: 'chat', text: 'PRIVATE_NEW_ANSWER' },
  gold: [],
  proof,
  receipt: null
}
const record: AnswerFeedback = {
  feedbackId: 'feedback',
  issueId: 'issue',
  runRef: 'original',
  type: 'other',
  note: 'User feedback',
  evidenceRefs: [],
  createdAt: 1,
  state: 'available',
  persistence: 'local'
}
let root: Root, container: HTMLElement, Panel: typeof import('./IssueResolutionPanel').IssueResolutionPanel
let read: ReturnType<typeof vi.fn>, preview: ReturnType<typeof vi.fn>, confirm: ReturnType<typeof vi.fn>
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
  Object.defineProperty(dom.window.HTMLTextAreaElement.prototype, 'defaultValue', {
    configurable: true,
    get() {
      return this.textContent
    },
    set(value: string) {
      this.textContent = value
    }
  })
  Object.defineProperty(dom.window, 'requestAnimationFrame', { configurable: true, value: (run: () => void) => setTimeout(run, 0) })
  Object.defineProperty(dom.window, 'cancelAnimationFrame', { configurable: true, value: clearTimeout })
  Object.defineProperty(dom.window, 'platform', { configurable: true, value: { os: 'darwin' } })
  read = vi.fn(async () => ({ ok: true, data: view }))
  preview = vi.fn(async () => ({
    ok: true,
    data: {
      state: 'ready',
      previewToken: 'token',
      expiresAt: Date.now() + 600000,
      proof,
      comparison: { originalsCompared: true, newAnswerCompared: true, note: 'Independent comparison' }
    }
  }))
  confirm = vi.fn(async () => {
    const receipt = {
      receiptId: 'receipt',
      issueId: 'issue',
      issueVersion: 1,
      actor: 'reviewer',
      confirmedAt: 3,
      comparison: { originalsCompared: true as const, newAnswerCompared: true as const, note: 'Independent comparison' },
      proof,
      proofAvailability: 'available' as const
    }
    read.mockResolvedValue({ ok: true, data: { ...view, state: 'resolved', receipt } })
    return { ok: true, data: { state: 'resolved', receipt } }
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
        saveManualDrafts: async () => ({
          ok: true,
          data: { vaultId: 'vault', saved: [], snapshotHash: createHash('sha256').update('[]').digest('hex') }
        }),
        readIssueResolution: read,
        previewIssueResolution: preview,
        confirmIssueResolution: confirm
      }
    }
  })
  await healthLocation.hydrate(undefined, () => true)
  Panel = (await import('./IssueResolutionPanel')).IssueResolutionPanel
  container = document.getElementById('root')!
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  settingsTransition.continueEditing()
  healthLocation.invalidateSession()
  vi.unstubAllGlobals()
})
const render = (value = record, disabled = false, writeDisabled = false) =>
  act(async () =>
    root.render(createElement(Panel, { vaultId: 'vault', messageId: 'answer', record: value, disabled, writeDisabled, onSaved() {} }))
  )
const button = (name: string) => [...container.querySelectorAll('button')].find((value) => value.textContent === name)
const click = (element: Element) => act(async () => element.dispatchEvent(new window.Event('click', { bubbles: true })))
async function draft(complete = true) {
  await act(async () =>
    healthLocation.updateSession({
      issueResolutionDrafts: {
        feedback: {
          evalRunId: 'evaluation',
          caseId: 'case',
          verificationRunId: 'verification',
          note: 'Independent comparison',
          originalsCompared: complete,
          newAnswerCompared: complete,
          retained: false
        }
      }
    })
  )
}

it('keeps a blocked real panel without a close action or implicit comparison submission', async () => {
  read.mockResolvedValue({
    ok: true,
    data: { ...view, state: 'blocked', reasonCodes: ['ORIGINAL_QUESTION_TRACE_UNAVAILABLE'], proof: null }
  })
  await render()
  await click(button('title')!)
  expect(container.textContent).toContain('ORIGINAL_QUESTION_TRACE_UNAVAILABLE')
  expect(button('preview')).toBeUndefined()
  expect(button('confirm')).toBeUndefined()
  expect(preview).not.toHaveBeenCalled()
  expect(confirm).not.toHaveBeenCalled()
})
it('requires the separate comparison and an explicit second action before showing closure', async () => {
  await draft(false)
  await render()
  expect(button('preview')!.disabled).toBe(true)
  const checks = container.querySelectorAll('[role="checkbox"]')
  await click(checks[0])
  expect(button('preview')!.disabled).toBe(true)
  await click(checks[1])
  expect(button('preview')!.disabled).toBe(false)
  await click(button('preview')!)
  expect(preview).toHaveBeenCalledExactlyOnceWith({
    vaultId: 'vault',
    messageId: 'answer',
    feedbackId: 'feedback',
    evalRunId: 'evaluation',
    caseId: 'case',
    verificationRunId: 'verification',
    expectedIssueVersion: 0,
    humanReview: { originalsCompared: true, newAnswerCompared: true, note: 'Independent comparison' }
  })
  expect(container.textContent).not.toContain('resolved')
  expect(confirm).not.toHaveBeenCalled()
  await click(button('confirm')!)
  expect(container.textContent).toContain('resolved')
  expect(container.textContent).toContain('reviewer')
  expect(healthLocation.getSnapshot().session.issueResolutionDrafts).toEqual({})
})
it('keeps local comparison controls mounted while blocking new preview and a retained confirmation during a parent refresh', async () => {
  await draft(false)
  await render()
  for (const check of container.querySelectorAll('[role="checkbox"]')) await click(check)
  const note = container.querySelector('textarea')!
  await render(record, false, true)
  expect(container.querySelector('textarea')).toBe(note)
  expect(note.disabled).toBe(false)
  expect(button('preview')!.disabled).toBe(true)
  await click(button('preview')!)
  expect(preview).not.toHaveBeenCalled()
  await render(record, false, false)
  await click(button('preview')!)
  expect(preview).toHaveBeenCalledTimes(1)
  const confirmation = button('confirm')!
  await render(record, false, true)
  expect(button('confirm')).toBe(confirmation)
  expect(confirmation.disabled).toBe(true)
  await click(confirmation)
  expect(confirm).not.toHaveBeenCalled()
})

it.each(['evaluation', 'case', 'verification'] as const)(
  'requires renewed human comparison after the %s selection changes',
  async (selection) => {
    await draft()
    await render()
    for (const check of container.querySelectorAll('[role="checkbox"]')) await click(check)
    expect(button('preview')!.disabled).toBe(false)
    const index = selection === 'evaluation' ? 0 : selection === 'case' ? 1 : 2
    await act(async () => {
      const select = container.querySelectorAll('select')[index]
      Object.defineProperty(select, 'value', { configurable: true, value: `different-${selection}` })
      select.dispatchEvent(new window.Event('change', { bubbles: true }))
    })
    expect(healthLocation.getSnapshot().session.issueResolutionDrafts.feedback).toMatchObject({
      originalsCompared: false,
      newAnswerCompared: false,
      note: 'Independent comparison'
    })
    expect(button('preview')?.disabled).toBe(true)
    expect(preview).not.toHaveBeenCalled()
    expect(confirm).not.toHaveBeenCalled()
  }
)
it('removes a previously loaded proof while a fresh read is pending and after rejection', async () => {
  await draft()
  await render()
  expect(container.textContent).toContain('PRIVATE_NEW_ANSWER')
  let reject!: (error: Error) => void
  read.mockImplementation(
    () =>
      new Promise((_done, fail) => {
        reject = fail
      })
  )
  await click(button('refresh')!)
  expect(container.textContent).not.toMatch(/PRIVATE_NEW_ANSWER|PRIVATE_ORIGINAL_QUESTION/)
  await act(async () => reject(new Error('Read transport failed')))
  expect(container.textContent).not.toMatch(/PRIVATE_NEW_ANSWER|PRIVATE_ORIGINAL_QUESTION/)
  expect(button('preview')).toBeUndefined()
})
it.each(['authority', 'restricted'] as const)('ignores a late proof after %s changes', async (change) => {
  let resolve!: (value: unknown) => void
  read.mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done
      })
  )
  await render()
  await click(button('title')!)
  const originalResponse = resolve
  if (change === 'authority') await act(async () => healthLocation.invalidateSession())
  else await render({ ...record, state: 'restricted', note: null }, true)
  await act(async () => originalResponse({ ok: true, data: view }))
  expect(container.textContent).not.toMatch(/PRIVATE_NEW_ANSWER|PRIVATE_ORIGINAL_QUESTION/)
  expect(button('preview')).toBeUndefined()
})
it('keeps the session-only explanation protected after the editor is unmounted', async () => {
  await draft()
  await render()
  await act(async () => root.render(null))
  const unregister = settingsTransition.register('issue-test-unmounted-session', healthSessionDraftField),
    leave = vi.fn()
  try {
    expect(await settingsTransition.request('leave-vault', leave, { sessionRetention: 'end' })).toBe(false)
    expect(settingsTransition.getSnapshot().manualDecision).toBe(true)
    expect(await settingsTransition.retainManualDraft()).toBe(false)
    expect(leave).not.toHaveBeenCalled()
    expect(healthLocation.getSnapshot().session.issueResolutionDrafts.feedback.note).toBe('Independent comparison')
    expect(await settingsTransition.discard()).toBe(true)
    expect(leave).toHaveBeenCalledTimes(1)
  } finally {
    unregister()
  }
})
it('opens the current original while retaining an unfinished comparison only in this session', async () => {
  read.mockResolvedValue({
    ok: true,
    data: {
      ...view,
      gold: [
        {
          id: 'atom',
          datasetSourceKey: 'original',
          rootRef: { vaultId: 'vault', entityType: 'source', entityId: 'source' },
          originalHash: 'a'.repeat(64),
          nativeSpans: [],
          fact: 'Current original',
          fieldAssertions: [],
          requiredContext: [],
          equivalencePolicy: { version: 'strict-v1', acceptedExpressions: [] },
          humanOrigin: { authorRef: 'reviewer', confirmedAt: 1, basis: 'Engineering UI transport only' }
        }
      ]
    }
  })
  await draft()
  await render()
  const unregister = settingsTransition.register('issue-test-preserve-session', healthSessionDraftField)
  try {
    await click(button('openOriginal')!)
    expect(settingsTransition.getSnapshot().manualDecision).toBe(true)
    expect(await settingsTransition.retainManualDraft()).toBe(true)
    expect(healthLocation.getSnapshot().prefs).toMatchObject({
      tab: 'parsing',
      restore: { type: 'source', ref: { vaultId: 'vault', entityType: 'source', entityId: 'source' } }
    })
    expect(healthLocation.getSnapshot().session.issueResolutionDrafts.feedback.note).toBe('Independent comparison')
    expect(healthSessionDraftField.retentionScope).toBe('session')
    expect(confirm).not.toHaveBeenCalled()
  } finally {
    unregister()
  }
})
