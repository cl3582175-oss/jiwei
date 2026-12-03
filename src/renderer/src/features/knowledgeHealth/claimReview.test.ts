import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { parseHTML } from 'linkedom'
import {
  ClaimReviewViewSchema,
  ClaimReviewHistoryPageSchema,
  ClaimModelJobsPageSchema,
  type ClaimReviewPreview
} from '@shared/knowledgeClaims'
import { initialClaimReviewDraft, ClaimReviewDraftSchema, claimHumanDraftKey, type ClaimReviewDraft } from './claimReviewDraft'
vi.mock('react-i18next', async () => {
  const { healthTranslationFixture } = await import('./translationFixture')
  return healthTranslationFixture('en')
})
const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`,
  field = (text: string) => ({ state: 'known' as const, text, origin: 'human' as const }),
  context = {
    entity: field('AAA-1'),
    field: field('response'),
    value: field('4h'),
    condition: field('warranty'),
    version: { state: 'unknown' as const, reasonCode: 'VERSION_NOT_RECORDED' },
    effectiveTime: { state: 'unknown' as const, reasonCode: 'TIME_NOT_RECORDED' }
  },
  machine = {
    id: id(9),
    version: 1,
    actor: 'device',
    kind: 'model_suggestion',
    verdict: 'supported',
    note: '<script>Machine suggestion</script>',
    jobId: id(10),
    runId: id(11),
    createdAt: 1,
    semanticSupport: 'unverified'
  },
  human = {
    id: id(12),
    version: 2,
    actor: 'human reviewer',
    kind: 'human_conclusion',
    verdict: 'pending',
    note: 'Need to inspect the application conditions.',
    jobId: null,
    runId: null,
    createdAt: 2,
    semanticSupport: 'unverified'
  }
const emptyPage = () => ({ cursor: null, nextCursor: null, returned: 0, pageSize: 50, byteLimited: false })
const view = () =>
  ClaimReviewViewSchema.parse({
    messageId: id(1),
    state: 'available',
    answer: 'Actual answer text',
    answerHash: 'a'.repeat(64),
    answerRange: { start: 0, end: 18, total: 18 },
    pages: { claims: emptyPage(), conflicts: emptyPage(), evidence: emptyPage(), answer: emptyPage() },
    evidenceOptions: [],
    partial: false,
    reasonCodes: [],
    claims: [2, 3].map((n) => ({
      id: id(n),
      version: n === 2 ? 2 : 0,
      state: 'available',
      content: { text: 'Answer claim ' + n, context, range: { start: 0, end: 6 }, evidence: [] },
      humanConclusions: n === 2 ? [human] : [],
      modelSuggestions: n === 2 ? [machine] : [],
      conclusion: 'pending',
      reasonCodes: []
    })),
    conflicts: []
  })
const preview = (): ClaimReviewPreview => ({
  previewToken: id(20),
  messageIds: [id(1)],
  expiresAt: Date.now() + 600000,
  action: 'human_conclusion',
  subject: { kind: 'claim', id: id(2) },
  expectedVersion: 2,
  content: view().claims[0].content,
  comparison: null,
  conclusion: { ...ClaimReviewViewSchema.parse(view()).claims[0].humanConclusions[0], id: id(21), version: 3 },
  requiresConfirmation: true,
  automaticResolution: null,
  reasonCodes: []
})
let container: HTMLElement, root: Root, Component: (typeof import('./ClaimReview'))['ClaimReview']
beforeEach(async () => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.document)
  vi.stubGlobal('HTMLElement', dom.window.HTMLElement)
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Object.defineProperty(dom.window, 'platform', { configurable: true, value: { os: 'darwin' } })
  // React initializes a textarea through the DOM defaultValue reflection.
  // Linkedom does not provide this browser property.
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
  Component = (await import('./ClaimReview')).ClaimReview
  container = dom.document.getElementById('root') as unknown as HTMLElement
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  vi.unstubAllGlobals()
})
const callbacks = () => ({ onPreview: vi.fn(), onConfirm: vi.fn(), onDismissPreview: vi.fn(), onModelWork: vi.fn() })
const button = (text: string) => [...container.querySelectorAll('button')].find((button) => button.textContent === text)!
const click = (element: Element) =>
  act(async () => {
    element.dispatchEvent(new window.Event('click', { bubbles: true }))
  })
it('keeps machine suggestion, human history and the pending human conclusion distinct with inert source text', async () => {
  const calls = callbacks()
  await act(async () => root.render(createElement(Component, { view: view(), ...calls })))
  expect(container.textContent).toContain('Latest model suggestion (not factual proof)')
  expect(container.textContent).toContain('Current human conclusion: Pending')
  expect(container.textContent).toContain('Need to inspect the application conditions.')
  expect(container.textContent).toContain('<script>Machine suggestion</script>')
  expect(container.querySelector('script')).toBeNull()
  expect(container.textContent).toContain('Unknown')
  expect(container.textContent).toContain('does not prove source absence')
  for (const callback of Object.values(calls)) expect(callback).not.toHaveBeenCalled()
})
it('forwards only two deliberately selected actual claim identities for a comparison preview', async () => {
  const calls = callbacks()
  await act(async () => root.render(createElement(Component, { view: view(), ...calls })))
  expect((button('Preview condition and time comparison') as HTMLButtonElement).disabled).toBe(true)
  for (const input of container.querySelectorAll('[data-testid="claim-review-item"] input[type="checkbox"]'))
    await act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'checked')!.set!.call(input, true)
      input.dispatchEvent(new window.Event('click', { bubbles: true }))
    })
  await click(button('Preview condition and time comparison'))
  expect(calls.onPreview).toHaveBeenCalledExactlyOnceWith({ action: 'compare_claims', claimIds: [id(2), id(3)] })
  expect(calls.onConfirm).not.toHaveBeenCalled()
})
it('confirms only the current preview with a stable idempotency key and delegates model work without running it', async () => {
  const calls = callbacks(),
    proposal = preview()
  await act(async () => root.render(createElement(Component, { view: view(), preview: proposal, ...calls })))
  await click(button('Confirm appended record'))
  await click(button('Confirm appended record'))
  expect(calls.onConfirm.mock.calls[0]).toEqual(calls.onConfirm.mock.calls[1])
  expect(calls.onConfirm.mock.calls[0][0]).toMatchObject({ previewToken: proposal.previewToken, idempotencyKey: expect.any(String) })
  await click(button('Prepare model review work'))
  expect(calls.onModelWork).toHaveBeenCalledExactlyOnceWith(id(2))
  expect(calls.onPreview).not.toHaveBeenCalled()
})
it('clears retained forms, machine text and a previous preview at authority loss and rejects previews from a different answer', async () => {
  const calls = callbacks(),
    data = view(),
    proposal = preview()
  await act(async () => root.render(createElement(Component, { view: data, preview: proposal, ...calls })))
  expect(container.querySelector('[data-testid="claim-review-preview"]')).not.toBeNull()
  await act(async () =>
    root.render(
      createElement(Component, { view: { ...data, state: 'unavailable', answer: null, answerHash: null }, preview: proposal, ...calls })
    )
  )
  expect(container.querySelector('[data-testid="claim-review-preview"]')).toBeNull()
  expect(container.querySelector('textarea')).toBeNull()
  expect(container.textContent).not.toContain('Machine suggestion')
  await act(async () => root.render(createElement(Component, { view: { ...data, messageId: id(30) }, preview: proposal, ...calls })))
  expect(container.querySelector('[data-testid="claim-review-preview"]')).toBeNull()
  expect(calls.onConfirm).not.toHaveBeenCalled()
})

it('offers independent opaque page continuations and full subject history without executing a mutation', async () => {
  const calls = callbacks(),
    onPage = vi.fn(),
    onHistoryPage = vi.fn(),
    data = view()
  for (const kind of ['claims', 'conflicts', 'evidence', 'answer'] as const)
    data.pages[kind] = { ...emptyPage(), nextCursor: 'opaque-' + kind }
  const history = ClaimReviewHistoryPageSchema.parse({
    messageId: data.messageId,
    subject: { kind: 'claim', id: id(2) },
    state: 'available',
    currentVersion: 2,
    events: [
      {
        id: human.id,
        version: human.version,
        kind: human.kind,
        actor: human.actor,
        createdAt: human.createdAt,
        state: 'available',
        event: human,
        reasonCodes: []
      }
    ],
    page: { ...emptyPage(), nextCursor: 'opaque-older-history' },
    reasonCodes: []
  })
  await act(async () => root.render(createElement(Component, { view: data, histories: [history], onPage, onHistoryPage, ...calls })))
  for (const kind of ['claims', 'conflicts', 'evidence', 'answer']) {
    const next = container.querySelector(`[data-testid="claim-page-${kind}-next"]`)
    expect(next).not.toBeNull()
    await click(next!)
  }
  expect(onPage.mock.calls).toEqual([
    ['claims', 'opaque-claims'],
    ['conflicts', 'opaque-conflicts'],
    ['evidence', 'opaque-evidence'],
    ['answer', 'opaque-answer']
  ])
  await click(container.querySelector('[data-testid="claim-history-next"]')!)
  expect(onHistoryPage).toHaveBeenCalledExactlyOnceWith({ kind: 'claim', id: id(2) }, 'opaque-older-history')
  expect(calls.onPreview).not.toHaveBeenCalled()
  expect(calls.onConfirm).not.toHaveBeenCalled()
  await act(async () =>
    root.render(
      createElement(Component, {
        view: { ...data, state: 'unavailable', answer: null, answerHash: null },
        histories: [history],
        onPage,
        onHistoryPage,
        ...calls
      })
    )
  )
  expect(container.querySelector('[data-testid="claim-history-next"]')).toBeNull()
  expect(container.querySelector('[data-testid="claim-page-claims-next"]')).toBeNull()
})
it('retains complete scoped draft text and exact selected ranges across pages and a genuine unmount/restore', async () => {
  const calls = callbacks(),
    data = view(),
    owner = 'vault/authority/scope/message',
    draft = initialClaimReviewDraft(data, null, owner)
  draft.fields.entity = 'UNSAVED ENTITY'
  draft.selection = { range: { start: 100, end: 106 }, text: 'Actual' }
  draft.human[claimHumanDraftKey({ kind: 'claim', id: id(2) })] = {
    subject: { kind: 'claim', id: id(2) },
    expectedVersion: 2,
    verdict: 'pending',
    note: 'PRIVATE UNSAVED HUMAN NOTE'
  }
  draft.dirty = true
  let saved: ClaimReviewDraft | null = null
  const onDraftChange = (value: ClaimReviewDraft) => {
    saved = structuredClone(value)
  }
  await act(async () =>
    root.render(
      createElement(Component, {
        view: { ...data, answerRange: { start: 100, end: 118, total: 1000 } },
        draftOwnerKey: owner,
        initialDraft: draft,
        onDraftChange,
        ...calls
      })
    )
  )
  await click(button('Preview claim'))
  expect(calls.onPreview).toHaveBeenCalledTimes(1)
  expect(calls.onPreview.mock.calls[0][0]).toMatchObject({
    range: { start: 100, end: 106 },
    context: { entity: { text: 'UNSAVED ENTITY' } }
  })
  const input = container.querySelector('[data-testid="claim-review-item"] input[type="checkbox"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'checked')!.set!.call(input, true)
    input.dispatchEvent(new window.Event('click', { bubbles: true }))
  })
  expect(ClaimReviewDraftSchema.parse(saved).compare).toEqual([{ id: id(2), label: 'Answer claim 2' }])
  await act(async () =>
    root.render(createElement(Component, { view: { ...data, claims: [data.claims[1]] }, draftOwnerKey: owner, onDraftChange, ...calls }))
  )
  expect(ClaimReviewDraftSchema.parse(saved).human[claimHumanDraftKey({ kind: 'claim', id: id(2) })].note).toBe(
    'PRIVATE UNSAVED HUMAN NOTE'
  )
  const retained = ClaimReviewDraftSchema.parse(saved)
  await act(async () => root.render(createElement('div')))
  await act(async () =>
    root.render(createElement(Component, { view: data, draftOwnerKey: owner, initialDraft: retained, onDraftChange, ...calls }))
  )
  expect(ClaimReviewDraftSchema.parse(saved).human[claimHumanDraftKey({ kind: 'claim', id: id(2) })].note).toBe(
    'PRIVATE UNSAVED HUMAN NOTE'
  )
  expect(
    (container.querySelector('[aria-label="Human review rationale"]') as HTMLTextAreaElement).value,
    container.querySelector('[aria-label="Human review rationale"]')!.outerHTML
  ).toBe('PRIVATE UNSAVED HUMAN NOTE')
  expect((container.querySelector('[aria-label="Entity"]') as HTMLInputElement).value).toBe('UNSAVED ENTITY')
  await act(async () =>
    root.render(
      createElement(Component, { view: data, draftOwnerKey: 'different-authority', initialDraft: retained, onDraftChange, ...calls })
    )
  )
  expect((container.querySelector('[aria-label="Human review rationale"]') as HTMLTextAreaElement).value).toBe('')
  expect(container.textContent).not.toContain('PRIVATE UNSAVED HUMAN NOTE')
})
it('keeps separate fragments of the same citation selected across evidence pages', async () => {
  const calls = callbacks(),
    data = view(),
    owner = 'vault/authority/scope/message',
    draft = initialClaimReviewDraft(data, null, owner),
    first = {
      citationNo: 1,
      rootRef: { vaultId: 'vault', entityType: 'source' as const, entityId: 'source' },
      evidenceId: id(60),
      quote: 'first',
      quoteRange: { start: 0, end: 5 },
      basis: 'retained_accepted_range' as const,
      semanticSupport: 'unverified' as const
    },
    second = { ...first, quote: 'second', quoteRange: { start: 2000, end: 2006 } }
  draft.evidence = [first]
  draft.selection = { range: { start: 0, end: 6 }, text: 'Actual' }
  draft.dirty = true
  await act(async () =>
    root.render(
      createElement(Component, { view: { ...data, evidenceOptions: [second] }, draftOwnerKey: owner, initialDraft: draft, ...calls })
    )
  )
  const input = container.querySelector('[data-testid="claim-evidence-option"] input')!
  expect(input).not.toBeNull()
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'checked')!.set!.call(input, true)
    input.dispatchEvent(new window.Event('click', { bubbles: true }))
  })
  await click(button('Preview claim'))
  expect(calls.onPreview.mock.calls[0][0].evidence).toEqual([
    { citationNo: 1, quoteRange: { start: 0, end: 5 } },
    { citationNo: 1, quoteRange: { start: 2000, end: 2006 } }
  ])
})

it('freshly opens and pages existing model work, forwards the actual completed job to preview and disables an already imported suggestion', async () => {
  const calls = callbacks(),
    data = view(),
    onModelJobsPage = vi.fn(),
    page = ClaimModelJobsPageSchema.parse({
      messageId: data.messageId,
      claimId: id(2),
      currentVersion: 2,
      state: 'available',
      jobs: [{ claimId: id(2), jobId: id(70), status: 'partial', runId: id(71), parentRunId: null, reasonCodes: [], imported: false }],
      page: { ...emptyPage(), nextCursor: 'next-owned-work' },
      reasonCodes: []
    })
  if (page.state !== 'available') throw new Error('Expected an available model-work fixture')
  await act(async () => root.render(createElement(Component, { view: data, modelJobPages: [page], onModelJobsPage, ...calls })))
  await click(button('View existing model work'))
  expect(onModelJobsPage).toHaveBeenCalledExactlyOnceWith(id(2), null)
  expect(calls.onModelWork).not.toHaveBeenCalled()
  expect(calls.onPreview).not.toHaveBeenCalled()
  await click(button('Next existing work page'))
  expect(onModelJobsPage).toHaveBeenLastCalledWith(id(2), 'next-owned-work')
  await click(button('Preview importing this work suggestion'))
  expect(calls.onPreview).toHaveBeenCalledExactlyOnceWith({ action: 'model_suggestion', claimId: id(2), expectedVersion: 2, jobId: id(70) })
  await act(async () =>
    root.render(
      createElement(Component, {
        view: data,
        modelJobPages: [{ ...page, jobs: [{ ...page.jobs[0], imported: true }] }],
        onModelJobsPage,
        ...calls
      })
    )
  )
  expect((button('This work suggestion is already imported') as HTMLButtonElement).disabled).toBe(true)
  await act(async () =>
    root.render(
      createElement(Component, {
        view: { ...data, state: 'unavailable', answer: null, answerHash: null },
        modelJobPages: [page],
        onModelJobsPage,
        ...calls
      })
    )
  )
  expect(button('View existing model work')).toBeUndefined()
})

it('shows an unavailable model-work owner as unknown and suppresses stale local jobs and model operations', async () => {
  const calls = callbacks(),
    data = view(),
    page = ClaimModelJobsPageSchema.parse({
      messageId: data.messageId,
      claimId: id(2),
      currentVersion: 2,
      state: 'unavailable',
      jobs: [],
      page: emptyPage(),
      reasonCode: 'CLAIM_MODEL_JOB_OWNER_UNAVAILABLE',
      total: { state: 'unknown', value: null, reasonCode: 'CLAIM_MODEL_JOB_OWNER_UNAVAILABLE' },
      reasonCodes: ['CLAIM_MODEL_JOB_OWNER_UNAVAILABLE']
    })
  await act(async () =>
    root.render(
      createElement(Component, {
        view: data,
        modelJobPages: [page],
        modelJobs: [{ claimId: id(2), jobId: id(70), status: 'partial', runId: id(71), parentRunId: null, reasonCodes: [] }],
        onModelJobsPage: vi.fn(),
        ...calls
      })
    )
  )
  const claim = container.querySelector('[data-testid="claim-review-item"]')!
  expect(claim.textContent).toContain('Existing model work is unavailable; its total is unknown.')
  expect(claim.textContent).not.toContain('This page has no readable matching work.')
  expect(claim.textContent).not.toContain('Model work status')
  expect(claim.textContent).not.toContain('Preview importing this work suggestion')
  expect((button('Prepare model review work') as HTMLButtonElement).disabled).toBe(true)
  expect(calls.onPreview).not.toHaveBeenCalled()
})
