import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { parseHTML } from 'linkedom'
import { createHash } from 'node:crypto'
import { defaultHealthLocationPrefs, type RepresentationView } from '@shared/knowledgeHealth'
import type { JiweiEvents } from '@shared/types'
import type { IndependentMediaReferencePreparation, IndependentMediaReferenceSummary } from '@shared/knowledgeIndependentMediaReference'
import { manualDraftKey, type ManualDraftEntry } from '@shared/knowledgeManualDrafts'
import { healthLocation, healthSessionDraftField } from './location'
import { settingsTransition } from '@/lib/settingsTransition'

// Native audio/PDF surfaces have separate integration coverage. Keep the
// actual source-reader controller and the new human-reference form here.
vi.mock('../workspace/SourceViewer', () => ({ SourceViewer: () => null }))
vi.mock('react-i18next', async () => {
  const { healthTranslationFixture } = await import('./translationFixture')
  return healthTranslationFixture('zh-CN')
})

const ref = { vaultId: 'vault', entityType: 'source' as const, entityId: 'original-audio' },
  originalHash = 'a'.repeat(64),
  summary: IndependentMediaReferenceSummary = {
    referenceId: '00000000-0000-7000-8000-000000000001',
    ref,
    format: 'wav',
    originalHash,
    range: { startMs: 0, endMs: 5861.6875 },
    coverage: 'full_source',
    transcriptHash: 'b'.repeat(64),
    referenceHash: 'c'.repeat(64),
    humanOrigin: { authorRef: 'actual-main-author', confirmedAt: 1794800000000 }
  },
  preparation: IndependentMediaReferencePreparation = {
    schemaVersion: 'independent-media-reference-preparation-v1',
    ref,
    format: 'wav',
    originalHash,
    range: summary.range,
    coverage: 'full_source',
    existingReference: null
  }
let root: Root, container: HTMLElement, Panel: typeof import('./IndependentMediaReferencePanel').IndependentMediaReferencePanel
let prepare: ReturnType<typeof vi.fn>, save: ReturnType<typeof vi.fn>, read: ReturnType<typeof vi.fn>
let listeners: Map<string, Set<(payload: unknown) => void>>, unregister: () => void
let retainedEntries: ManualDraftEntry[]
beforeEach(async () => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.document)
  vi.stubGlobal('navigator', dom.window.navigator)
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('getComputedStyle', () => ({ display: 'block', animationName: 'none', getPropertyValue: () => '' }))
  vi.stubGlobal('HTMLInputElement', dom.window.HTMLInputElement)
  vi.stubGlobal('Event', dom.window.Event)
  Object.defineProperty(dom.window, 'platform', { configurable: true, value: { os: 'darwin' } })
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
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
  prepare = vi.fn(async () => ({ ok: true, data: preparation }))
  save = vi.fn(async (input) => ({ ok: true, data: { ...summary, referenceId: input.referenceId } }))
  read = vi.fn(async (input) => ({
    ok: true,
    data: {
      ...summary,
      referenceId: input.referenceId,
      schemaVersion: 'independent-human-media-reference-v1',
      transcript: 'Literal independent listening input.',
      humanOrigin: { ...summary.humanOrigin, basis: 'I listened to the entire original.' }
    }
  }))
  listeners = new Map()
  retainedEntries = []
  Object.defineProperty(dom.window, 'jiweiEvents', {
    configurable: true,
    value: {
      on: (name: string, handler: (payload: unknown) => void) => {
        const group = listeners.get(name) ?? new Set()
        group.add(handler)
        listeners.set(name, group)
        return () => group.delete(handler)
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
        readManualDrafts: async () => ({ ok: true, data: { vaultId: 'vault', entries: retainedEntries, unavailableCount: 0 } }),
        saveManualDrafts: async ({ entries }: { entries: ManualDraftEntry[] }) => {
          retainedEntries = structuredClone(entries)
          return {
            ok: true,
            data: {
              vaultId: 'vault',
              saved: entries.map((entry) => ({
                id: summary.referenceId,
                key: manualDraftKey(entry),
                contentHash: createHash('sha256').update(JSON.stringify(entry)).digest('hex')
              })),
              snapshotHash: createHash('sha256').update(JSON.stringify(entries)).digest('hex')
            }
          }
        },
        prepareIndependentMediaReference: prepare,
        saveIndependentMediaReference: save,
        readIndependentMediaReference: read
      }
    }
  })
  await healthLocation.hydrate(undefined, () => true)
  unregister = settingsTransition.register('independent-reference-session-test', healthSessionDraftField)
  const module = await import('./IndependentMediaReferencePanel')
  expect(module?.IndependentMediaReferencePanel).toBeTypeOf('function')
  Panel = module!.IndependentMediaReferencePanel
  container = document.getElementById('root')!
  root = createRoot(container)
})
afterEach(async () => {
  if (root) await act(async () => root.unmount())
  unregister?.()
  settingsTransition.continueEditing()
  healthLocation.invalidateSession()
  vi.unstubAllGlobals()
})
const emit = <K extends keyof JiweiEvents>(name: K, payload: JiweiEvents[K]) =>
  act(async () => [...(listeners.get(name) ?? [])].forEach((handler) => handler(payload)))
const click = (element: Element) => act(async () => element.dispatchEvent(new window.Event('click', { bubbles: true })))
const element = (name: string) => container.querySelector(`[data-testid="${name}"]`)!
async function transition(run: () => Promise<boolean>) {
  let result = false
  await act(async () => {
    result = await run()
  })
  return result
}
async function render() {
  await act(async () => root.render(createElement(Panel, { source: ref, originalHash, advanced: true })))
  await click(element('health-independent-media-open'))
}
async function input(name: string, value: string) {
  const field = element(name) as HTMLTextAreaElement
  await act(async () => {
    field.value = value
    field.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
}
async function fill() {
  await input('health-independent-media-transcript', 'Literal independent listening input.')
  await input('health-independent-media-basis', 'I listened to the entire original.')
  await click(element('health-independent-media-confirmed'))
}

it('starts with independent blank fields and requires a separate listening confirmation', async () => {
  await render()
  expect(container.textContent).toContain('5861.6875')
  expect((element('health-independent-media-transcript') as HTMLTextAreaElement).value).toBe('')
  expect((element('health-independent-media-basis') as HTMLTextAreaElement).value).toBe('')
  expect(element('health-independent-media-confirmed').getAttribute('aria-checked')).toBe('false')
  expect((element('health-independent-media-save') as HTMLButtonElement).disabled).toBe(true)
  await input('health-independent-media-transcript', 'Literal independent listening input.')
  await input('health-independent-media-basis', 'I listened to the entire original.')
  expect((element('health-independent-media-save') as HTMLButtonElement).disabled).toBe(true)
  expect(save).not.toHaveBeenCalled()
})

it('sends only explicit human input and displays the actual Main receipt and read-back text', async () => {
  await render()
  await fill()
  expect(save).not.toHaveBeenCalled()
  await click(element('health-independent-media-save'))
  expect(save).toHaveBeenCalledTimes(1)
  expect(save.mock.calls[0][0]).toEqual({
    ref,
    referenceId: expect.any(String),
    originalHash,
    range: { startMs: 0, endMs: 5861.6875 },
    coverage: 'full_source',
    transcript: 'Literal independent listening input.',
    basis: 'I listened to the entire original.',
    confirmedIndependentListening: true
  })
  expect(element('health-independent-media-receipt').textContent).toContain('actual-main-author')
  expect(element('health-independent-media-reference').textContent).toContain('Literal independent listening input.')
  expect(healthLocation.getSnapshot().session.independentMediaReferenceDrafts).toEqual({})
})

it('keeps an unsaved draft on a same-session retain without treating it as a listening receipt', async () => {
  await render()
  await fill()
  const leave = vi.fn()
  expect(await transition(() => settingsTransition.request('leave-original-reader', leave))).toBe(false)
  expect(settingsTransition.getSnapshot().manualDecision).toBe(true)
  expect(await transition(() => settingsTransition.retainManualDraft())).toBe(true)
  expect(leave).toHaveBeenCalledOnce()
  expect(save).not.toHaveBeenCalled()
  expect(container.querySelector('[data-testid="health-independent-media-receipt"]')).toBeNull()
  expect(Object.values(healthLocation.getSnapshot().session.independentMediaReferenceDrafts ?? {})).toMatchObject([
    { transcript: 'Literal independent listening input.', retained: true }
  ])
})

it('retains unfinished listening text across a vault or renderer-session exit and restores it unchecked', async () => {
  await render()
  await fill()
  const leave = vi.fn()
  expect(await transition(() => settingsTransition.request('end-listening-session', leave, { sessionRetention: 'end' }))).toBe(false)
  expect(await transition(() => settingsTransition.retainManualDraft())).toBe(true)
  expect(leave).toHaveBeenCalledOnce()
  expect(retainedEntries).toHaveLength(1)
  expect(JSON.stringify(retainedEntries)).not.toContain('confirmedIndependentListening')
  expect(JSON.stringify(retainedEntries)).not.toContain('pendingSubmission')
  await act(async () => {
    healthLocation.invalidateSession()
    await healthLocation.hydrate(undefined, () => true)
  })
  expect((element('health-independent-media-transcript') as HTMLTextAreaElement).value).toBe('Literal independent listening input.')
  expect((element('health-independent-media-basis') as HTMLTextAreaElement).value).toBe('I listened to the entire original.')
  expect(element('health-independent-media-confirmed').getAttribute('aria-checked')).toBe('false')
  expect((element('health-independent-media-save') as HTMLButtonElement).disabled).toBe(true)
  expect(container.querySelector('[data-testid="health-independent-media-receipt"]')).toBeNull()
  expect(element('health-independent-media-draft-status').textContent).toContain('未确认草稿')
  expect(save).not.toHaveBeenCalled()
})

it('clears revoked listening text and ignores a late save receipt', async () => {
  let finish!: (value: unknown) => void
  save.mockImplementation(() => new Promise((resolve) => (finish = resolve)))
  await render()
  await fill()
  await click(element('health-independent-media-save'))
  prepare.mockResolvedValue({ ok: false, error: { code: 'RESTRICTED' } })
  await emit('sources:changed', { id: ref.entityId })
  await act(async () => finish({ ok: true, data: summary }))
  expect(container.textContent).not.toContain('Literal independent listening input.')
  expect(container.querySelector('[data-testid="health-independent-media-receipt"]')).toBeNull()
  expect(healthLocation.getSnapshot().session.independentMediaReferenceDrafts).toEqual({})
  expect(read).not.toHaveBeenCalled()
})

it('reopens an existing confirmed reference as read-only instead of initializing a new listening declaration', async () => {
  prepare.mockResolvedValue({ ok: true, data: { ...preparation, existingReference: summary } })
  await render()
  expect(element('health-independent-media-receipt').textContent).toContain('actual-main-author')
  expect(container.querySelector('[data-testid="health-independent-media-transcript"]')).toBeNull()
  await click(element('health-independent-media-read'))
  expect(element('health-independent-media-reference').textContent).toContain('Literal independent listening input.')
  expect(save).not.toHaveBeenCalled()
})

it('preserves handwritten draft text when another confirmed reference appears before reopening', async () => {
  await render()
  await fill()
  await click(element('health-independent-media-open'))
  expect(await transition(() => settingsTransition.retainManualDraft())).toBe(true)
  prepare.mockResolvedValue({ ok: true, data: { ...preparation, existingReference: summary } })
  await click(element('health-independent-media-open'))
  expect(Object.values(healthLocation.getSnapshot().session.independentMediaReferenceDrafts ?? {})).toMatchObject([
    { transcript: 'Literal independent listening input.', basis: 'I listened to the entire original.' }
  ])
  expect(element('health-independent-media-pending-draft').textContent).toContain('Literal independent listening input.')
  expect(save).not.toHaveBeenCalled()
})

it('refuses a preparation whose original bytes differ from the displayed original reader', async () => {
  prepare.mockResolvedValue({ ok: true, data: { ...preparation, originalHash: 'd'.repeat(64) } })
  await render()
  expect(container.textContent).toContain('STALE_INPUT')
  expect(container.querySelector('[data-testid="health-independent-media-transcript"]')).toBeNull()
  expect(save).not.toHaveBeenCalled()
})

it('retries the exact confirmed submission after an uncertain reply and a same-session reopen', async () => {
  save.mockRejectedValueOnce(new Error('IPC_UNAVAILABLE'))
  await render()
  await fill()
  await click(element('health-independent-media-save'))
  const first = save.mock.calls[0][0]
  await click(element('health-independent-media-open'))
  expect(await transition(() => settingsTransition.retainManualDraft())).toBe(true)
  await click(element('health-independent-media-open'))
  expect(element('health-independent-media-confirmed').getAttribute('aria-checked')).toBe('false')
  expect((element('health-independent-media-save') as HTMLButtonElement).disabled).toBe(true)
  await click(element('health-independent-media-confirmed'))
  expect((element('health-independent-media-save') as HTMLButtonElement).disabled).toBe(false)
  await click(element('health-independent-media-save'))
  expect(save).toHaveBeenCalledTimes(2)
  expect(save.mock.calls[1][0]).toEqual(first)
  expect(element('health-independent-media-receipt').textContent).toContain('actual-main-author')
})

it('removes previously read reference text when a fresh Main read denies access', async () => {
  prepare.mockResolvedValue({ ok: true, data: { ...preparation, existingReference: summary } })
  await render()
  await click(element('health-independent-media-read'))
  expect(element('health-independent-media-reference').textContent).toContain('Literal independent listening input.')
  read.mockResolvedValueOnce({ ok: false, error: { code: 'RESTRICTED' } })
  await click(element('health-independent-media-read'))
  expect(container.querySelector('[data-testid="health-independent-media-reference"]')).toBeNull()
  expect(container.querySelector('[data-testid="health-independent-media-receipt"]')).toBeNull()
  expect(container.textContent).toContain('RESTRICTED')
})

async function renderComparison() {
  const view: RepresentationView = {
    ref,
    revisionId: null,
    identity: { kind: 'captured_current', captureId: summary.referenceId, snapshotHash: originalHash },
    previewId: summary.referenceId,
    reading: {
      title: 'Controlled original WAV',
      format: 'file',
      rows: [],
      original: { state: 'available', url: 'jiwei://health-preview/controlled-original', mime: 'audio/wav', size: 2044 }
    },
    view: 'original',
    state: 'available',
    capabilities: {
      parse: { status: 'unavailable', reasonCode: 'ASR_UNAVAILABLE' },
      preview: { status: 'supported' },
      locate: { status: 'unknown', reasonCode: 'NO_REPRESENTATION' },
      edit: { status: 'unavailable', reasonCode: 'READ_ONLY_VIEW' }
    },
    precision: 'unknown',
    units: { items: [], nextCursor: null, total: { state: 'unknown', value: null, reasonCode: 'NO_REPRESENTATION' } },
    projections: [],
    sourceIR: null,
    coverage: [],
    reasonCode: 'CURRENT_ORIGINAL_BYTES'
  }
  const load = vi.fn(async () => ({ ok: true, data: view }))
  const verify = vi.fn(async () => ({ ok: true, data: { valid: true } }))
  Object.assign(window.jiwei.knowledgeHealth, {
    loadRepresentation: load,
    releaseSourcePreview: async () => ({ ok: true, data: { released: true } }),
    verifySourcePreview: verify
  })
  const { SourceComparison } = await import('./SourceComparison')
  await act(async () => root.render(createElement(SourceComparison, { ref, allowIndependentReference: true, onReturn() {} })))
  return { load, verify, view, SourceComparison }
}

it('opens the public form from a current WAV original whose source format is the production file kind', async () => {
  const { SourceComparison } = await renderComparison()
  expect(element('health-independent-media-open')).not.toBeNull()
  await click(element('health-independent-media-open'))
  expect(element('health-independent-media-transcript')).not.toBeNull()
  await act(async () => root.render(createElement(SourceComparison, { ref, allowIndependentReference: false, onReturn() {} })))
  expect(container.querySelector('[data-testid="health-independent-media-open"]')).toBeNull()
})

it.each(['sources:changed', 'recording:changed'] as const)(
  'ignores an unrelated %s event through the real source-reader parent',
  async (event) => {
    await renderComparison()
    await click(element('health-independent-media-open'))
    await fill()
    await emit(event, { id: 'another-source' })
    expect((element('health-independent-media-transcript') as HTMLTextAreaElement | null)?.value).toBe(
      'Literal independent listening input.'
    )
    expect((element('health-independent-media-basis') as HTMLTextAreaElement).value).toBe('I listened to the entire original.')
    expect(element('health-independent-media-confirmed').getAttribute('aria-checked')).toBe('true')
    expect(save).not.toHaveBeenCalled()
  }
)

it.each(['sources:changed', 'recording:changed', 'knowledgeHealth:changed'] as const)(
  'hides and revalidates a draft on %s without discarding unchanged original text',
  async (event) => {
    await render()
    await fill()
    let finish!: (value: unknown) => void
    prepare.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
    if (event === 'knowledgeHealth:changed') await emit(event, { vaultId: ref.vaultId, kind: 'run', ids: ['another-run'], sequence: 1 })
    else await emit(event, { id: ref.entityId })
    expect(container.querySelector('[data-testid="health-independent-media-transcript"]')).toBeNull()
    expect(Object.values(healthLocation.getSnapshot().session.independentMediaReferenceDrafts ?? {})).toMatchObject([
      { transcript: 'Literal independent listening input.', basis: 'I listened to the entire original.' }
    ])
    await act(async () => finish({ ok: true, data: preparation }))
    expect((element('health-independent-media-transcript') as HTMLTextAreaElement).value).toBe('Literal independent listening input.')
    expect((element('health-independent-media-basis') as HTMLTextAreaElement).value).toBe('I listened to the entire original.')
    expect(element('health-independent-media-confirmed').getAttribute('aria-checked')).toBe('false')
    expect((element('health-independent-media-save') as HTMLButtonElement).disabled).toBe(true)
    expect(save).not.toHaveBeenCalled()
  }
)

it('renews an expired Main preview without losing the handwritten draft in the source-reader parent', async () => {
  const { verify, view, load } = await renderComparison()
  await click(element('health-independent-media-open'))
  await fill()
  verify.mockResolvedValueOnce({ ok: false, error: { code: 'STALE_INPUT' } } as never)
  load.mockResolvedValueOnce({ ok: true, data: { ...view, previewId: 'renewed-main-preview' } })
  await act(async () => window.dispatchEvent(new window.Event('focus')))
  expect((element('health-independent-media-transcript') as HTMLTextAreaElement | null)?.value).toBe('Literal independent listening input.')
  expect(element('health-independent-media-confirmed').getAttribute('aria-checked')).toBe('false')
  expect(save).not.toHaveBeenCalled()
})

it('clears a draft only after Main confirms that its original bytes have changed', async () => {
  await render()
  await fill()
  prepare.mockResolvedValueOnce({ ok: true, data: { ...preparation, originalHash: 'd'.repeat(64) } })
  await emit('sources:changed', { id: ref.entityId })
  expect(container.querySelector('[data-testid="health-independent-media-transcript"]')).toBeNull()
  expect(healthLocation.getSnapshot().session.independentMediaReferenceDrafts).toEqual({})
  expect(save).not.toHaveBeenCalled()
})

it('keeps the parent reader and listening text hidden until the fresh preview also authorizes them', async () => {
  const { load, view } = await renderComparison()
  await click(element('health-independent-media-open'))
  await fill()
  let finish!: (value: unknown) => void
  load.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)) as never)
  await emit('knowledgeHealth:changed', { vaultId: ref.vaultId, kind: 'run', ids: ['another-run'], sequence: 1 })
  expect(container.querySelector('[data-testid="health-independent-media-transcript"]')).toBeNull()
  expect(container.textContent).not.toContain('Controlled original WAV')
  expect(Object.values(healthLocation.getSnapshot().session.independentMediaReferenceDrafts ?? {})).toMatchObject([
    { transcript: 'Literal independent listening input.' }
  ])
  await act(async () => finish({ ok: true, data: { ...view, previewId: 'fresh-preview' } }))
  expect((element('health-independent-media-transcript') as HTMLTextAreaElement).value).toBe('Literal independent listening input.')
  expect(element('health-independent-media-confirmed').getAttribute('aria-checked')).toBe('false')
  expect(save).not.toHaveBeenCalled()
})

it('clears a revoked draft through the real parent while keeping the denied preview hidden', async () => {
  const { load } = await renderComparison()
  await click(element('health-independent-media-open'))
  await fill()
  load.mockResolvedValueOnce({ ok: false, error: { code: 'RESTRICTED' } } as never)
  prepare.mockResolvedValue({ ok: false, error: { code: 'RESTRICTED' } })
  await emit('knowledgeHealth:changed', { vaultId: ref.vaultId, kind: 'permission', ids: [ref.entityId], sequence: 1 })
  expect(container.querySelector('[data-testid="health-independent-media-transcript"]')).toBeNull()
  expect(container.textContent).not.toContain('Controlled original WAV')
  expect(healthLocation.getSnapshot().session.independentMediaReferenceDrafts).toEqual({})
  expect(save).not.toHaveBeenCalled()
})

it('removes the previous byte-bound draft when the parent reads a changed original', async () => {
  const { load, view } = await renderComparison()
  await click(element('health-independent-media-open'))
  await fill()
  const changedHash = 'd'.repeat(64)
  load.mockResolvedValueOnce({
    ok: true,
    data: { ...view, identity: { kind: 'captured_current', captureId: 'changed-preview', snapshotHash: changedHash } }
  })
  prepare.mockResolvedValue({ ok: true, data: { ...preparation, originalHash: changedHash } })
  await emit('sources:changed', { id: ref.entityId })
  expect(healthLocation.getSnapshot().session.independentMediaReferenceDrafts).toEqual({})
  expect((element('health-independent-media-transcript') as HTMLTextAreaElement).value).toBe('')
  expect(element('health-independent-media-confirmed').getAttribute('aria-checked')).toBe('false')
  expect(save).not.toHaveBeenCalled()
})

it('retains text after a transient revalidation failure and restores it unchecked after retry', async () => {
  await render()
  await fill()
  prepare.mockRejectedValueOnce(new Error('IPC_UNAVAILABLE'))
  await emit('sources:changed', { id: ref.entityId })
  expect(container.querySelector('[data-testid="health-independent-media-transcript"]')).toBeNull()
  expect(Object.values(healthLocation.getSnapshot().session.independentMediaReferenceDrafts ?? {})).toMatchObject([
    { transcript: 'Literal independent listening input.' }
  ])
  const retry = Array.from(container.querySelectorAll('button')).find((button) => button.textContent === '重新核对原音绑定')!
  await click(retry)
  expect((element('health-independent-media-transcript') as HTMLTextAreaElement).value).toBe('Literal independent listening input.')
  expect(element('health-independent-media-confirmed').getAttribute('aria-checked')).toBe('false')
  expect(save).not.toHaveBeenCalled()
})

it('ignores a late preparation after the actual session authority is invalidated', async () => {
  await render()
  await fill()
  let finish!: (value: unknown) => void
  prepare.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
  await emit('sources:changed', { id: ref.entityId })
  await act(async () => healthLocation.invalidateSession())
  await emit('knowledge:invalidated', { reason: 'authority_changed' })
  await act(async () => finish({ ok: true, data: preparation }))
  expect(container.querySelector('[data-testid="health-independent-media-transcript"]')).toBeNull()
  expect(healthLocation.getSnapshot().session.independentMediaReferenceDrafts).toEqual({})
  expect(save).not.toHaveBeenCalled()
})
