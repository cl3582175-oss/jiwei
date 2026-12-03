import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { parseHTML } from 'linkedom'
import {
  MultimodalVerificationSchema,
  MultimodalKindSchema,
  type MultimodalVerification,
  type MultimodalRecord
} from '@shared/knowledgeMultimodal'
import type { SourceSpanRef } from '@shared/ragCore'
import type { PersonReferenceReadability, SpeakerReferenceValue } from '@shared/personReference'
vi.mock('react-i18next', async () => {
  const { healthTranslationFixture } = await import('./translationFixture')
  return healthTranslationFixture('en')
})
const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`,
  ref = { vaultId: 'vault', entityType: 'source' as const, entityId: 'source' },
  revisionId = id(1),
  span: SourceSpanRef = {
    rootRef: ref,
    revisionId,
    unitId: id(2),
    sourceSnapshotHash: 'a'.repeat(64),
    view: 'machine',
    location: { kind: 'page', page: 1, revisionId, precision: 'unit', validationStatus: 'verified' }
  },
  record: MultimodalRecord = {
    nodeId: id(2),
    kinds: ['image'],
    basis: 'extracted',
    speakerBasis: null,
    structureBasis: null,
    text: 'Retained OCR text',
    nativeRefs: [span],
    navigation: span,
    edit: {
      ref,
      revisionId,
      nodeId: id(2),
      anchor: span,
      beforeHash: 'b'.repeat(64),
      operations: ['text_correct', 'aux_edit'],
      operation: 'text_correct',
      mediaRef: null,
      humanTime: null,
      humanSpeaker: null,
      speakerReadability: { state: 'not_applicable' }
    },
    cell: null,
    pageFrame: null,
    humanRegion: null,
    humanTime: null,
    humanSpeaker: null,
    speakerReadability: { state: 'not_applicable' },
    auxiliary: [],
    reasonCodes: []
  }
const view = (): MultimodalVerification =>
  MultimodalVerificationSchema.parse({
    ref,
    revisionId,
    state: 'available',
    snapshotHash: 'a'.repeat(64),
    parser: { profileId: id(3), engine: 'retained observation', version: '1' },
    records: [record],
    nextCursor: 'owned-next-cursor',
    total: { state: 'known', value: 2 },
    summaries: MultimodalKindSchema.options.map((kind) => ({
      kind,
      state: kind === 'image' ? 'observed' : 'unknown',
      recordCount: kind === 'image' ? { state: 'known', value: 1 } : { state: 'unknown', value: null, reasonCode: 'NOT_COLLECTED' },
      engineState: 'not_checked',
      reasonCodes: ['RESULTS_ONLY']
    })),
    coverage: 'recorded_results_only',
    reasonCodes: ['RESULTS_DO_NOT_ATTEST_INSTALLED_ENGINES']
  })
function mediaView(
  reference: SpeakerReferenceValue = {
    kind: 'person',
    personRef: { profileRef: id(4), personId: 'opaque-person-id', creationRef: 'c'.repeat(64) }
  },
  speakerReadability: PersonReferenceReadability = { state: 'available' }
) {
  const data = view()
  if (data.state !== 'available') throw new Error('Expected fixture')
  const mediaRef: SourceSpanRef = {
      ...span,
      location: {
        kind: 'media',
        startMs: 1000,
        endMs: 2400,
        segmentId: 'actual-native-cue',
        speakerRef: 'original-model-speaker',
        revisionId,
        precision: 'unit',
        validationStatus: 'unverified'
      }
    },
    common = {
      origin: 'human' as const,
      nativeRange: { startMs: 1000, endMs: 2400 },
      sourceHash: 'a'.repeat(64),
      cueHash: 'd'.repeat(64),
      authorRef: 'reviewer',
      revisionId,
      constraintRef: id(5)
    },
    humanTime = { ...common, segmentId: 'actual-native-cue', range: { startMs: 1100, endMs: 2300 } },
    humanSpeaker = { ...common, originalSpeakerRef: 'original-model-speaker', reference },
    item: MultimodalRecord = {
      ...record,
      kinds: ['transcript', 'speaker', 'time_range'],
      basis: 'human_revision',
      speakerBasis: 'model',
      nativeRefs: [mediaRef],
      navigation: null,
      humanTime,
      humanSpeaker,
      speakerReadability,
      edit: {
        ...record.edit!,
        anchor: { ...mediaRef, textRange: { start: 0, end: 17, rangeHash: 'b'.repeat(64) } },
        mediaRef,
        operation: 'media_time',
        operations: ['media_time', 'speaker_reference'],
        humanTime,
        humanSpeaker,
        speakerReadability
      }
    }
  return MultimodalVerificationSchema.parse({ ...data, records: [item] })
}
let container: HTMLElement, root: Root
let MultimodalVerifier: (typeof import('./MultimodalVerifier'))['MultimodalVerifier']
beforeEach(async () => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.document)
  vi.stubGlobal('HTMLElement', dom.window.HTMLElement)
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Object.defineProperty(dom.window, 'platform', { configurable: true, value: { os: 'darwin' } })
  MultimodalVerifier = (await import('./MultimodalVerifier')).MultimodalVerifier
  container = dom.document.getElementById('root') as unknown as HTMLElement
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})
const click = (selector: string) =>
  act(async () => {
    container.querySelector(selector)!.dispatchEvent(new window.Event('click', { bubbles: true }))
  })
it('shows retained provenance and unknown measurements without presenting engines or whole-source coverage as verified', async () => {
  await act(async () => root.render(createElement(MultimodalVerifier, { view: view() })))
  expect(container.textContent).toContain('Retained output does not attest')
  expect(container.textContent).toContain('not verification of the whole original')
  expect(container.querySelector('[data-testid="multimodal-text-basis"]')!.textContent).toBe('Extracted text')
  expect(container.querySelector('[data-testid="multimodal-summaries"]')!.textContent).toContain('Unknown')
  expect((container.querySelector('[data-testid="multimodal-edit"]') as HTMLButtonElement).disabled).toBe(true)
})
it('shows readable media locations in Simple and keeps record identifiers in closed Advanced details', async () => {
  const data = mediaView(undefined, { state: 'unknown', reasonCode: 'PERSON_PROFILE_NOT_OPEN_OR_INITIALIZED' })
  await act(async () => root.render(createElement(MultimodalVerifier, { view: data })))
  expect(container.textContent).toContain('1000–2400 ms')
  expect(container.textContent).toContain('Current person readability is unknown')
  for (const raw of [revisionId, 'opaque-person-id', 'original-model-speaker', 'PERSON_PROFILE_NOT_OPEN_OR_INITIALIZED']) {
    expect(container.textContent).not.toContain(raw)
  }
  await act(async () => root.render(createElement(MultimodalVerifier, { view: data, advanced: true })))
  const technical = [...container.querySelectorAll('details:not([open])')].map((node) => node.textContent).join(' ')
  for (const raw of [revisionId, 'opaque-person-id', 'original-model-speaker', 'PERSON_PROFILE_NOT_OPEN_OR_INITIALIZED']) {
    expect(technical).toContain(raw)
  }
})
it('passes only the exact recorded location, existing draft anchor and opaque page cursor to parent owners', async () => {
  const onLocate = vi.fn(),
    onEdit = vi.fn(),
    onNext = vi.fn(),
    data = view()
  await act(async () => root.render(createElement(MultimodalVerifier, { view: data, onLocate, onEdit, onNext })))
  await click('[data-testid="multimodal-locate"]')
  await click('[data-testid="multimodal-edit"]')
  await click('[data-testid="multimodal-next"]')
  expect(onLocate).toHaveBeenCalledExactlyOnceWith(span)
  expect(onEdit).toHaveBeenCalledExactlyOnceWith(record.edit)
  expect(onNext).toHaveBeenCalledExactlyOnceWith('owned-next-cursor')
  expect(container.textContent).toContain('same draft, difference/impact preview and confirmation')
})
it('keeps model description and human auxiliary values distinct and renders source text as inert text', async () => {
  const data = view()
  if (data.state !== 'available') throw new Error('Expected fixture')
  data.records = [
    {
      ...record,
      kinds: ['description'],
      basis: 'model',
      text: '<script>source literal</script>',
      auxiliary: [
        { field: 'description', value: 'Human correction', origin: 'human' },
        { field: 'label', value: 'Model proposal', origin: 'model' }
      ]
    }
  ]
  await act(async () => root.render(createElement(MultimodalVerifier, { view: data })))
  expect(container.textContent).toContain('Model inference (unverified)')
  expect(container.textContent).toContain('Human auxiliary field')
  expect(container.textContent).toContain('Model auxiliary field (unverified)')
  expect(container.querySelector('script')).toBeNull()
  expect(container.querySelector('[data-testid="multimodal-text"]')!.textContent).toBe('<script>source literal</script>')
})
it('does not relabel extracted text as model description when only its structure was inferred', async () => {
  const data = view()
  if (data.state !== 'available') throw new Error('Expected fixture')
  data.records = [{ ...record, kinds: ['formula'], basis: 'extracted', structureBasis: 'model' }]
  await act(async () => root.render(createElement(MultimodalVerifier, { view: data })))
  expect(container.querySelector('[data-testid="multimodal-text-basis"]')!.textContent).toBe('Extracted text')
  expect(container.textContent).toContain('Structure relations are model suggestions')
})
it.each([0, false])('retains an actual %s cached value without recalculation or numeric fallbacks', async (value) => {
  const data = view()
  if (data.state !== 'available') throw new Error('Expected fixture')
  data.records = [
    {
      ...record,
      kinds: ['formula'],
      cell: {
        address: 'A1',
        formula: '=A2',
        cachedValue: value,
        cacheState: 'present',
        display: String(value),
        declaredUnit: null,
        mergeRange: null
      }
    }
  ]
  await act(async () => root.render(createElement(MultimodalVerifier, { view: data })))
  expect(container.textContent).toContain('Source formula (not recalculated)')
  expect(container.querySelector('[data-testid="multimodal-cached-value"]')!.textContent).toBe(String(value))
})
it('keeps native model speaker provenance and explicitly disables unavailable dedicated media edits', async () => {
  const data = view()
  if (data.state !== 'available') throw new Error('Expected fixture')
  data.records = [{ ...record, kinds: ['speaker', 'time_range', 'transcript'], speakerBasis: 'model', basis: 'extracted' }]
  await act(async () => root.render(createElement(MultimodalVerifier, { view: data, onEdit: vi.fn() })))
  expect(container.textContent).toContain('Model speaker reference (unconfirmed)')
  expect(container.textContent).toContain('Time or person editing is unavailable for this segment')
  expect((container.querySelector('[data-testid="multimodal-media-time-edit"]') as HTMLButtonElement).disabled).toBe(true)
  expect((container.querySelector('[data-testid="multimodal-speaker-reference-edit"]') as HTMLButtonElement).disabled).toBe(true)
})
it('shows human overlays independently from original native time and model speaker without resolving profile display names', async () => {
  const data = mediaView()
  await act(async () => root.render(createElement(MultimodalVerifier, { view: data, advanced: true })))
  expect(container.textContent).toContain('1000–2400 ms')
  expect(container.textContent).toContain('original-model-speaker')
  expect(container.textContent).toContain('Unverified location')
  expect(container.textContent).toContain('Model speaker reference (unconfirmed)')
  expect(container.querySelector('[data-testid="multimodal-human-time"]')!.textContent).toContain('1100–2300 ms')
  expect(container.querySelector('[data-testid="multimodal-human-speaker"]')!.textContent).toContain(
    'Opaque person reference: opaque-person-id'
  )
  expect(container.querySelector('[data-testid="multimodal-person-readability"]')!.textContent).toBe(
    'Current person reference is available'
  )
  expect(container.querySelector('[data-testid="multimodal-edit"]')).toBeNull()
  expect((container.querySelector('[data-testid="multimodal-media-time-edit"]') as HTMLButtonElement).disabled).toBe(true)
  expect((container.querySelector('[data-testid="multimodal-speaker-reference-edit"]') as HTMLButtonElement).disabled).toBe(true)
  expect(container.textContent).not.toContain('not yet available')
})
it('passes dedicated single operations with the exact immutable target to the same parent draft callback without mutating the result', async () => {
  const data = mediaView(),
    before = JSON.stringify(data),
    onEdit = vi.fn(),
    target = data.records[0].edit!
  await act(async () => root.render(createElement(MultimodalVerifier, { view: data, onEdit })))
  await click('[data-testid="multimodal-media-time-edit"]')
  await click('[data-testid="multimodal-speaker-reference-edit"]')
  expect(onEdit.mock.calls).toEqual([[{ ...target, operation: 'media_time' }], [{ ...target, operation: 'speaker_reference' }]])
  expect(JSON.stringify(data)).toBe(before)
  expect(container.textContent).toContain('same draft, difference/impact preview and confirmation')
})
it.each([
  [{ state: 'unavailable', reasonCode: 'PERSON_REFERENCE_UNAVAILABLE' }, 'Person reference is unavailable'],
  [{ state: 'unknown', reasonCode: 'PERSON_PROFILE_NOT_OPEN_OR_INITIALIZED' }, 'Current person readability is unknown']
] as const)('keeps saved attribution and native values visible while current person readability is %s', async (readability, expected) => {
  const data = mediaView(undefined, readability)
  await act(async () => root.render(createElement(MultimodalVerifier, { view: data, advanced: true, onEdit: vi.fn() })))
  expect(container.querySelector('[data-testid="multimodal-person-readability"]')!.textContent).toContain(expected)
  expect(container.querySelector('[data-testid="multimodal-human-speaker"]')!.textContent).toContain('opaque-person-id')
  expect(container.textContent).toContain('1000–2400 ms')
  expect(container.textContent).toContain('Retained OCR text')
})
it('labels explicitly authored speaker text as a human label and renders it inertly without personal-profile readability', async () => {
  const data = mediaView({ kind: 'label', label: '<script>Human label</script>' }, { state: 'not_applicable' })
  await act(async () => root.render(createElement(MultimodalVerifier, { view: data, advanced: true, onEdit: vi.fn() })))
  expect(container.querySelector('[data-testid="multimodal-human-speaker"]')!.textContent).toContain(
    'Explicit human label: <script>Human label</script>'
  )
  expect(container.querySelector('[data-testid="multimodal-person-readability"]')).toBeNull()
  expect(container.querySelector('script')).toBeNull()
  expect(container.textContent).toContain('original-model-speaker')
})
it('clears old bodies and actions when the current result becomes restricted', async () => {
  const data = mediaView()
  await act(async () => root.render(createElement(MultimodalVerifier, { view: data, advanced: true, onEdit: vi.fn() })))
  const restricted: MultimodalVerification = MultimodalVerificationSchema.parse({
    ...data,
    state: 'restricted',
    snapshotHash: null,
    parser: null,
    records: [],
    nextCursor: null,
    summaries: data.summaries.map((summary) => ({
      ...summary,
      state: 'unknown',
      recordCount: { state: 'unknown', value: null, reasonCode: 'RESTRICTED' }
    })),
    total: { state: 'unknown', value: null, reasonCode: 'RESTRICTED' }
  })
  await act(async () => root.render(createElement(MultimodalVerifier, { view: restricted, advanced: true, onEdit: vi.fn() })))
  expect(container.textContent).not.toContain('Retained OCR text')
  expect(container.querySelector('[data-testid="multimodal-summaries"]')!.textContent).not.toContain('Retained results')
  expect(container.querySelector('[data-testid="multimodal-edit"]')).toBeNull()
  expect(container.querySelector('[data-testid="multimodal-locate"]')).toBeNull()
  expect(container.querySelector('[data-testid="multimodal-media-time-edit"]')).toBeNull()
  expect(container.querySelector('[data-testid="multimodal-speaker-reference-edit"]')).toBeNull()
  expect(container.querySelector('[data-testid="multimodal-human-speaker"]')).toBeNull()
  expect(container.querySelector('[data-testid="multimodal-human-time"]')).toBeNull()
  expect(container.textContent).not.toContain('opaque-person-id')
})
