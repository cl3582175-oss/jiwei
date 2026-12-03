import { afterEach, beforeEach, expect, it, vi, type Mock } from 'vitest'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { parseHTML } from 'linkedom'
import { defaultHealthLocationPrefs, type AnswerFeedback, type FeedbackEvaluationDraftView } from '@shared/knowledgeHealth'
import { healthLocation } from './location'
import { collectSessionManualDrafts } from './manualDraftSession'
vi.mock('./useHealthText', () => ({ useHealthText: () => (key: string) => key }))

const record: AnswerFeedback = {
  feedbackId: 'feedback',
  issueId: 'issue',
  runRef: null,
  type: 'other',
  note: 'A user report',
  evidenceRefs: [],
  createdAt: 1,
  state: 'available',
  persistence: 'local'
}
const available: FeedbackEvaluationDraftView = {
  state: 'available',
  draft: {
    datasetId: 'dataset',
    versionId: 'version',
    caseId: 'case',
    feedbackId: 'feedback',
    version: 1,
    question: 'PRIVATE_REVIEW_QUESTION',
    expectedAnswer: 'PRIVATE_EXPECTED_ANSWER',
    evidenceRefs: ['evidence'],
    confirmation: 'pending',
    state: 'draft',
    annotationProvenance: 'user_draft',
    scope: [],
    contentHash: 'a'.repeat(64)
  }
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
let root: Root, container: HTMLElement
let FeedbackEvaluationDraft: typeof import('./FeedbackEvaluationDraft').FeedbackEvaluationDraft
let FeedbackForm: typeof import('./FeedbackForm').FeedbackForm
let read: Mock<(...args: unknown[]) => Promise<{ ok: true; data: FeedbackEvaluationDraftView }>>
let submit: Mock<(...args: unknown[]) => Promise<{ ok: true; data: { feedbackId: string; issueId: string; runRef: null } }>>
beforeEach(async () => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.document)
  vi.stubGlobal('navigator', dom.window.navigator)
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  // Synthetic geometry only; these tests exercise the actual React draft owner,
  // not layout, browser authorization, or native source retention.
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
  Object.defineProperty(dom.window, 'requestAnimationFrame', {
    configurable: true,
    value: (run: (time: number) => void) => setTimeout(() => run(0), 0)
  })
  Object.defineProperty(dom.window, 'cancelAnimationFrame', {
    configurable: true,
    value: (timer: ReturnType<typeof setTimeout>) => clearTimeout(timer)
  })
  read = vi.fn(async () => ({ ok: true as const, data: available }))
  submit = vi.fn(async () => ({ ok: true as const, data: { feedbackId: 'submitted', issueId: 'issue', runRef: null } }))
  Object.defineProperty(dom.window, 'jiwei', {
    configurable: true,
    value: {
      vaults: { list: async () => [{ id: 'vault', active: true }] },
      knowledgeHealth: {
        getLocationPrefs: async () => ({ ok: true, data: { prefs: defaultHealthLocationPrefs(), notice: null } }),
        feedbackEvaluationDraft: (...args: unknown[]) => read(...args),
        submitFeedback: (...args: unknown[]) => submit(...args)
      }
    }
  })
  Object.defineProperty(dom.window, 'platform', { configurable: true, value: { os: 'darwin' } })
  await healthLocation.hydrate(undefined, () => true)
  FeedbackEvaluationDraft = (await import('./FeedbackEvaluationDraft')).FeedbackEvaluationDraft
  FeedbackForm = (await import('./FeedbackForm')).FeedbackForm
  container = document.getElementById('root')!
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  healthLocation.invalidateSession()
  vi.unstubAllGlobals()
})
const render = (feedback = record, disabled = false, writeDisabled = false) =>
  act(async () =>
    root.render(
      createElement(FeedbackEvaluationDraft, {
        vaultId: 'vault',
        messageId: 'message',
        record: feedback,
        references: [],
        disabled,
        writeDisabled
      })
    )
  )
const clickOpen = () =>
  act(async () => {
    container.querySelector('button')!.dispatchEvent(new window.Event('click', { bubbles: true }))
  })
const values = () => [...container.querySelectorAll('textarea')].map((element) => element.value).join('\n')

it('registers actual answer feedback input without making a backend submission', async () => {
  await act(async () =>
    root.render(
      createElement(FeedbackForm, {
        vaultId: 'vault',
        messageId: 'message',
        choices: [],
        records: [],
        disabled: false,
        onSaved: vi.fn()
      })
    )
  )
  await act(async () => {
    const select = container.querySelector('select')!
    Object.defineProperty(select, 'value', { configurable: true, value: 'other' })
    select.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
  expect(collectSessionManualDrafts(healthLocation.getSnapshot().session)).toMatchObject([
    {
      kind: 'form',
      value: {
        bucket: 'feedbackDrafts',
        key: 'message',
        selector: { kind: 'feedback', vaultId: 'vault', messageId: 'message' },
        data: { type: 'other', note: '', evidenceRefs: [] }
      }
    }
  ])
  expect(submit).not.toHaveBeenCalled()
})
it('binds prefilled case input to the exact loaded seed and never rebases it to a later saved version', async () => {
  const feedbackId = '00000000-0000-7000-8000-000000000001',
    versionId = '00000000-0000-7000-8000-000000000002',
    evidenceId = '00000000-0000-7000-8000-000000000003',
    seeded = { ...available.draft!, versionId, feedbackId, evidenceRefs: [evidenceId] }
  read.mockResolvedValue({ ok: true, data: { state: 'available', draft: seeded } })
  await act(async () =>
    root.render(
      createElement(FeedbackEvaluationDraft, {
        vaultId: 'vault',
        messageId: 'message',
        record: { ...record, feedbackId, evidenceRefs: [evidenceId] },
        references: [{ id: evidenceId, number: 1, title: 'Actual reference' }],
        disabled: false
      })
    )
  )
  await clickOpen()
  const toggle = () =>
    act(async () => container.querySelector('[role="checkbox"]')!.dispatchEvent(new window.Event('click', { bubbles: true })))
  await toggle()
  expect(healthLocation.getSnapshot().session.manualFormSelectors?.feedbackCaseDrafts?.[feedbackId]).toMatchObject({
    kind: 'feedbackCase',
    seed: { versionId, contentHash: seeded.contentHash }
  })
  read.mockResolvedValue({
    ok: true,
    data: { state: 'available', draft: { ...seeded, versionId: '00000000-0000-7000-8000-000000000004', contentHash: 'b'.repeat(64) } }
  })
  await clickOpen()
  await clickOpen()
  await toggle()
  expect(collectSessionManualDrafts(healthLocation.getSnapshot().session)).toMatchObject([
    {
      kind: 'form',
      value: {
        bucket: 'feedbackCaseDrafts',
        key: feedbackId,
        selector: {
          kind: 'feedbackCase',
          vaultId: 'vault',
          messageId: 'message',
          feedbackId,
          seed: { versionId, contentHash: seeded.contentHash }
        },
        data: { question: seeded.question }
      }
    }
  ])
  expect(submit).not.toHaveBeenCalled()
})

it('keeps local evaluation fields mounted while a parent refresh blocks a programmatic save', async () => {
  const save = vi.fn(async () => ({ ok: true, data: available }))
  Object.defineProperty(window.jiwei.knowledgeHealth, 'saveFeedbackEvaluationDraft', { configurable: true, value: save })
  await render()
  await clickOpen()
  const question = container.querySelector('textarea')!
  await render(record, false, true)
  expect(container.querySelector('textarea')).toBe(question)
  expect(question.disabled).toBe(false)
  expect(container.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true)
  await act(async () => container.querySelector('form')!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })))
  expect(save).not.toHaveBeenCalled()
})

it('redacts already loaded evaluation text immediately when this feedback becomes restricted', async () => {
  await render()
  await clickOpen()
  expect(values()).toContain('PRIVATE_REVIEW_QUESTION')
  expect(values()).toContain('PRIVATE_EXPECTED_ANSWER')
  await render({ ...record, state: 'restricted', note: null, evidenceRefs: [] })
  expect(values()).not.toMatch(/PRIVATE_REVIEW_QUESTION|PRIVATE_EXPECTED_ANSWER/)
})

it('never restores a delayed draft read after the owning authority is invalidated in the same vault', async () => {
  const pending = deferred<{ ok: true; data: FeedbackEvaluationDraftView }>()
  read.mockImplementation(() => pending.promise)
  await render()
  await clickOpen()
  expect(read).toHaveBeenCalledTimes(1)
  await act(async () => {
    healthLocation.invalidateSession()
  })
  await render({ ...record, state: 'restricted', note: null, evidenceRefs: [] }, true)
  await act(async () => {
    pending.resolve({ ok: true, data: available })
  })
  expect(values()).not.toMatch(/PRIVATE_REVIEW_QUESTION|PRIVATE_EXPECTED_ANSWER/)
})

it('hides an unsent local case draft when the answer becomes unavailable', async () => {
  healthLocation.updateSession({
    feedbackCaseDrafts: {
      feedback: { question: 'PRIVATE_LOCAL_CASE', expectedAnswer: 'PRIVATE_LOCAL_EXPECTATION', evidenceRefs: ['evidence'], retained: false }
    }
  })
  await render()
  expect(values()).toContain('PRIVATE_LOCAL_CASE')
  await render(record, true)
  expect(values()).not.toMatch(/PRIVATE_LOCAL_CASE|PRIVATE_LOCAL_EXPECTATION/)
})

it('redacts an unsent feedback note while the answer is unavailable without losing a still-authorized draft', async () => {
  const form = (disabled: boolean) =>
    act(async () =>
      root.render(
        createElement(FeedbackForm, {
          vaultId: 'vault',
          messageId: 'message',
          choices: [],
          records: [],
          disabled,
          onSaved: () => {}
        })
      )
    )
  await form(false)
  await act(async () => {
    healthLocation.updateSession({
      feedbackDrafts: { message: { type: 'other', note: 'PRIVATE_UNSENT_NOTE', evidenceRefs: [], retained: false } }
    })
  })
  expect(values()).toContain('PRIVATE_UNSENT_NOTE')
  await form(true)
  expect(values()).not.toContain('PRIVATE_UNSENT_NOTE')
  await form(false)
  expect(values()).toContain('PRIVATE_UNSENT_NOTE')
})

it('does not let an old feedback save erase a new draft created in a later authority generation', async () => {
  const pending = deferred<{ ok: true; data: { feedbackId: string; issueId: string; runRef: null } }>(),
    saved = vi.fn()
  submit.mockImplementation(() => pending.promise)
  healthLocation.updateSession({ feedbackDrafts: { message: { type: 'other', note: 'OLD_NOTE', evidenceRefs: [], retained: false } } })
  await act(async () =>
    root.render(
      createElement(FeedbackForm, {
        vaultId: 'vault',
        messageId: 'message',
        choices: [],
        records: [],
        disabled: false,
        onSaved: saved
      })
    )
  )
  await act(async () => {
    container.querySelector('form')!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
  })
  expect(submit).toHaveBeenCalledTimes(1)
  await act(async () => {
    healthLocation.invalidateSession()
    healthLocation.updateSession({
      feedbackDrafts: { message: { type: 'other', note: 'NEW_AUTHORITY_NOTE', evidenceRefs: [], retained: false } }
    })
  })
  await act(async () => {
    pending.resolve({ ok: true, data: { feedbackId: 'submitted', issueId: 'issue', runRef: null } })
  })
  expect(healthLocation.getSnapshot().session.feedbackDrafts.message?.note).toBe('NEW_AUTHORITY_NOTE')
  expect(saved).not.toHaveBeenCalled()
})

it('does not revive an old evaluation save after a restricted record is made readable again', async () => {
  const pending = deferred<{ ok: true; data: FeedbackEvaluationDraftView }>()
  Object.assign(window.jiwei.knowledgeHealth, { saveFeedbackEvaluationDraft: () => pending.promise })
  healthLocation.updateSession({
    feedbackCaseDrafts: {
      feedback: { question: 'LOCAL_PENDING_CASE', expectedAnswer: 'LOCAL_PENDING_EXPECTATION', evidenceRefs: ['evidence'], retained: false }
    }
  })
  await render()
  await act(async () => {
    container.querySelector('form')!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
  })
  await render({ ...record, state: 'restricted', note: null, evidenceRefs: [] })
  read.mockResolvedValue({ ok: true, data: { state: 'none', draft: null } })
  await render()
  expect(values()).not.toMatch(/LOCAL_PENDING|PRIVATE_REVIEW_QUESTION|PRIVATE_EXPECTED_ANSWER/)
  await act(async () => {
    pending.resolve({ ok: true, data: available })
  })
  expect(values()).not.toMatch(/LOCAL_PENDING|PRIVATE_REVIEW_QUESTION|PRIVATE_EXPECTED_ANSWER/)
})
