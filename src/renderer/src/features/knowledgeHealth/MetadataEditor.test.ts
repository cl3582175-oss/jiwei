import { act, createElement, useSyncExternalStore } from 'react'
import * as React from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { parseHTML } from 'linkedom'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import type { AuxiliaryMetadataView } from '@shared/knowledgeStrategies'
import type { SourceSpanRef, SemanticUnit } from '@shared/ragCore'
import { createParsingDraft } from './parsingDraft'
import { knowledgeHealthEn } from './messages'
let MetadataEditor: typeof import('./MetadataEditor').MetadataEditor
vi.mock('react-i18next', async () => {
  const { healthTranslationFixture } = await import('./translationFixture')
  return healthTranslationFixture('en')
})
const source = { vaultId: 'metadata-ui', entityType: 'source' as const, entityId: 'original' },
  span: SourceSpanRef = {
    rootRef: source,
    revisionId: 'revision',
    unitId: 'native',
    sourceSnapshotHash: 'a'.repeat(64),
    view: 'machine',
    location: { kind: 'native', recordId: 'native', revisionId: 'revision', precision: 'unit', validationStatus: 'verified' }
  },
  applied: NonNullable<SemanticUnit['auxiliary']> = [
    { field: 'aliases', value: 'Original auxiliary alias', origin: 'model', authorRef: 'model-author', revisionId: 'revision' }
  ]
let root: Root, container: HTMLElement, client: QueryClient, owner: ReturnType<typeof createParsingDraft>, read: ReturnType<typeof vi.fn>
const record = (): AuxiliaryMetadataView => ({
  revisionId: 'revision',
  unitId: 'native',
  revisionCreatedAt: 1000,
  fields: [
    {
      ...applied[0],
      semanticUnitId: 'semantic',
      constraintRef: null,
      recordedAt: { state: 'unknown', value: null, reasonCode: 'AUXILIARY_TIMESTAMP_UNRECORDED' },
      draftEditSequence: { state: 'unknown', value: null, reasonCode: 'NO_HUMAN_CONSTRAINT' }
    }
  ]
})
beforeEach(async () => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.document)
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  read = vi.fn().mockResolvedValue({ ok: true, data: record() })
  Object.assign(window, { platform: { os: 'darwin' }, jiwei: { knowledgeHealth: { auxiliaryMetadata: read } } })
  MetadataEditor = (await import('./MetadataEditor')).MetadataEditor
  const unavailable = async (): Promise<never> => {
    throw new Error('UNEXPECTED_DRAFT_WRITE')
  }
  owner = createParsingDraft(source, 'revision', null, {
    loadDraft: unavailable,
    saveDraft: unavailable,
    editDraft: unavailable,
    discardDraft: unavailable,
    previewChange: unavailable,
    confirmChange: unavailable
  })
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  container = document.getElementById('root')!
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  client.clear()
  vi.unstubAllGlobals()
})
function Editor() {
  const state = useSyncExternalStore(owner.subscribe, owner.getSnapshot)
  return createElement(MetadataEditor, {
    source,
    anchor: { span, beforeHash: 'b'.repeat(64), text: 'Original' },
    patches: state.patches,
    applied,
    owner,
    disabled: state.invalidated || state.pending,
    m: knowledgeHealthEn.parsingEditor
  })
}
async function render() {
  await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(Editor))))
}
async function choose(field: string) {
  await act(async () => {
    const select = container.querySelector<HTMLSelectElement>('#health-aux-field')!
    select.querySelector<HTMLOptionElement>(`option[value="${field}"]`)!.selected = true
    select.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
}
async function open() {
  await act(async () => {
    const details = container.querySelector('details')!
    details.open = true
    details.dispatchEvent(new window.Event('toggle'))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5))
  })
}
it('offers all fields and sends a clear as an attributed auxiliary draft edit while preserving the original value', async () => {
  await render()
  await open()
  await choose('aliases')
  expect([...container.querySelectorAll('option')].map((option) => option.value)).toEqual([
    'summary',
    'keywords',
    'description',
    'label',
    'title_path',
    'aliases',
    'applicable_objects',
    'common_questions',
    'temporal_context',
    'source_context'
  ])
  expect(container.textContent).toContain('model-author')
  expect(container.textContent).toContain('Not recorded')
  await act(async () => container.querySelector('button')!.dispatchEvent(new window.Event('click', { bubbles: true })))
  expect(owner.getSnapshot().patches).toMatchObject([
    { type: 'aux_edit', field: 'aliases', value: '', origin: 'human', baseRevisionId: 'revision' }
  ])
  expect(owner.dirty()).toBe(true)
  expect(applied[0].value).toBe('Original auxiliary alias')
  await choose('temporal_context')
  expect(container.textContent).toContain('Original timing, source facts and person references use their own verification controls')
  expect(owner.getSnapshot().patches).toHaveLength(1)
})
it('hides attributed values immediately when the draft owner is invalidated and ignores a late provenance reply', async () => {
  let resolve!: (value: unknown) => void
  read.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done
      })
  )
  await render()
  await open()
  await choose('aliases')
  expect(read).toHaveBeenCalledWith({ ref: source, revisionId: 'revision', unitId: 'native' })
  await act(async () => owner.invalidate())
  await act(async () => {
    const late = record()
    late.fields[0].authorRef = 'LATE_PRIVATE_AUTHOR'
    resolve({ ok: true, data: late })
    await new Promise((done) => setTimeout(done, 5))
  })
  expect(container.textContent).toContain('STALE_INPUT')
  expect(container.textContent).not.toContain('LATE_PRIVATE_AUTHOR')
  expect(container.textContent).not.toContain('Original auxiliary alias')
})
it('keeps the selected auxiliary field across an authorized reader replacement without retaining source text in the controls', async () => {
  await render()
  await open()
  await choose('aliases')
  expect(container.querySelector<HTMLTextAreaElement>('#health-aux-value')!.value).toBe('Original auxiliary alias')
  await act(async () => root.render(null))
  await render()
  expect(container.querySelector<HTMLSelectElement>('#health-aux-field')!.value).toBe('aliases')
  expect(container.querySelector('details')!.hasAttribute('open')).toBe(true)
  expect(container.textContent).toContain('Original auxiliary alias')
  expect(owner.getSnapshot().patches).toEqual([])
  expect(owner.dirty()).toBe(false)
  await act(async () => owner.invalidate())
  await act(async () => root.render(null))
  await render()
  expect(container.textContent).toContain('STALE_INPUT')
  expect(container.textContent).not.toContain('Original auxiliary alias')
})
