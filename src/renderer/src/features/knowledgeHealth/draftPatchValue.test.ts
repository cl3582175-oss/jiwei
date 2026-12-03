import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { parseHTML } from 'linkedom'
import { PatchSchema } from '@shared/knowledgeHealthSchemas'
import { knowledgeHealthEn } from './messages'
import { PatchValue } from './DraftPatchValue'
const id = '00000000-0000-7000-8000-000000000001',
  span = {
    rootRef: { vaultId: 'vault', entityType: 'source', entityId: 'source' },
    sourceSnapshotHash: 'a'.repeat(64),
    revisionId: id,
    unitId: id,
    view: 'machine',
    location: {
      kind: 'media',
      segmentId: 'cue',
      startMs: 100,
      endMs: 250,
      precision: 'exact',
      revisionId: id,
      validationStatus: 'verified'
    }
  }
let root: Root, container: HTMLElement
beforeEach(() => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.document)
  vi.stubGlobal('navigator', dom.window.navigator)
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  container = document.getElementById('root')!
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  vi.unstubAllGlobals()
})
it('displays the typed human time range separately from the retained native cue', async () => {
  const patch = PatchSchema.parse({
    type: 'media_time',
    operationId: id,
    baseRevisionId: id,
    anchor: span,
    beforeHash: 'b'.repeat(64),
    unitRef: span,
    mediaRef: span,
    beforeRange: null,
    range: { startMs: 110, endMs: 240 },
    reason: 'Human review'
  })
  await act(async () => root.render(createElement(PatchValue, { patch, m: knowledgeHealthEn.parsingEditor })))
  expect(container.textContent).toContain('110–240 ms')
  expect(container.textContent).toContain('Human time range')
  expect(span.location).toMatchObject({ startMs: 100, endMs: 250 })
})
it('labels null as removal of the human overlay while preserving the native media clock', async () => {
  const patch = PatchSchema.parse({
    type: 'media_time',
    operationId: id,
    baseRevisionId: id,
    anchor: span,
    beforeHash: 'b'.repeat(64),
    unitRef: span,
    mediaRef: span,
    beforeRange: { startMs: 110, endMs: 240 },
    range: null,
    reason: 'Remove only the overlay'
  })
  await act(async () => root.render(createElement(PatchValue, { patch, m: knowledgeHealthEn.parsingEditor })))
  expect(container.textContent).toContain('Remove the human time overlay')
  expect(container.textContent).toContain('The original media clock is retained')
})

it('holds exact person references in professional technical details without loading private profile contents', async () => {
  const patch = PatchSchema.parse({
    type: 'speaker_reference',
    operationId: id,
    baseRevisionId: id,
    anchor: span,
    beforeHash: 'b'.repeat(64),
    unitRef: span,
    mediaRef: span,
    beforeReference: null,
    reference: { kind: 'person', personRef: { profileRef: id, personId: 'opaque-person', creationRef: 'c'.repeat(64) } },
    reason: 'Human reference'
  })
  await act(async () => root.render(createElement(PatchValue, { patch, m: knowledgeHealthEn.parsingEditor })))
  expect(container.textContent).toContain('Human speaker reference')
  expect(container.textContent).not.toContain('opaque-person')
  expect(container.textContent).not.toContain('c'.repeat(64))
  await act(async () => root.render(createElement(PatchValue, { patch, m: knowledgeHealthEn.parsingEditor, advanced: true })))
  const technical = container.querySelector('details')!
  expect(technical.hasAttribute('open')).toBe(false)
  expect(technical.textContent).toContain('opaque-person')
  expect(technical.textContent).toContain('c'.repeat(64))
})
it('keeps a human label and its removal distinct from the native speaker observation', async () => {
  const patch = PatchSchema.parse({
    type: 'speaker_reference',
    operationId: id,
    baseRevisionId: id,
    anchor: span,
    beforeHash: 'b'.repeat(64),
    unitRef: span,
    mediaRef: span,
    beforeReference: { kind: 'label', label: 'A human supplied label' },
    reference: null,
    reason: 'Remove only the human reference'
  })
  await act(async () => root.render(createElement(PatchValue, { patch, m: knowledgeHealthEn.parsingEditor })))
  expect(container.textContent).toContain('A human supplied label')
  expect(container.textContent).toContain('Remove the human speaker reference')
  expect(container.textContent).toContain('The native speaker observation is retained')
})
