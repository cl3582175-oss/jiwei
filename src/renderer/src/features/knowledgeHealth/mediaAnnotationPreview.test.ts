import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { parseHTML } from 'linkedom'
import type { ChangePreview } from '@shared/knowledgeHealth'
import type { SourceSpanRef } from '@shared/ragCore'
vi.mock('./useHealthText', () => ({ useHealthText: () => (key: string) => key }))

const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`,
  nativeRef: SourceSpanRef = {
    rootRef: { vaultId: 'vault', entityType: 'source', entityId: 'media' },
    revisionId: id(1),
    unitId: id(2),
    sourceSnapshotHash: 'a'.repeat(64),
    view: 'machine',
    location: {
      kind: 'media',
      revisionId: id(1),
      precision: 'unit',
      validationStatus: 'unverified',
      startMs: 1000,
      endMs: 2000,
      segmentId: 'cue',
      speakerRef: 'original-speaker'
    }
  },
  common = {
    origin: 'human' as const,
    revisionId: id(1),
    sourceHash: 'a'.repeat(64),
    nativeRange: { startMs: 1000, endMs: 2000 },
    authorRef: 'author',
    constraintRef: id(3),
    cueHash: 'b'.repeat(64)
  },
  preview: Pick<ChangePreview, 'patches' | 'mediaTimeChanges' | 'speakerReferenceChanges'> = {
    patches: [],
    mediaTimeChanges: [
      {
        nodeId: id(2),
        nativeRef,
        before: null,
        after: { ...common, segmentId: 'cue', range: { startMs: 1100, endMs: 1900 } },
        durationMs: { state: 'unknown', value: null, reasonCode: 'MEDIA_DURATION_NOT_COLLECTED' }
      }
    ],
    speakerReferenceChanges: [
      {
        nodeId: id(2),
        nativeRef,
        before: {
          ...common,
          originalSpeakerRef: 'original-speaker',
          reference: {
            kind: 'person',
            personRef: { profileRef: id(4), personId: 'opaque-person-id', creationRef: 'c'.repeat(64) }
          }
        },
        after: { ...common, originalSpeakerRef: 'original-speaker', reference: { kind: 'label', label: '<b>Human label</b>' } }
      }
    ]
  }
let root: Root, container: HTMLElement
beforeEach(() => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.document)
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  container = document.getElementById('root')!
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  vi.unstubAllGlobals()
})
async function render(value = preview, advanced = false) {
  const { MediaAnnotationPreview } = await import('./MediaAnnotationPreview')
  await act(async () => root.render(createElement(MediaAnnotationPreview, { preview: value, advanced })))
}
it('keeps an unknown media duration distinct from the recorded cue clock and displays only explicit Main observations', async () => {
  await render()
  expect(container.querySelector('[data-testid="health-media-time-preview"]')?.textContent).toContain('1000–2000 ms')
  expect(container.querySelector('[data-testid="health-media-time-preview"]')?.textContent).toContain('1100–1900 ms')
  expect(container.querySelector('[data-testid="health-media-preview-duration"]')?.textContent).toBe('duration: unknown')
  expect(container.textContent).not.toContain('MEDIA_DURATION_NOT_COLLECTED')
  await render({
    ...preview,
    mediaTimeChanges: [{ ...preview.mediaTimeChanges![0], durationMs: { state: 'known', value: 3000, unit: 'ms' } }]
  })
  expect(container.querySelector('[data-testid="health-media-preview-duration"]')?.textContent).toBe('duration: 3000 ms')
})
it('describes the recorded speaker and person association in simple mode and renders handwritten labels as text', async () => {
  await render()
  const speaker = container.querySelector('[data-testid="health-media-speaker-preview"]')!
  expect(speaker.textContent).toContain('speakerRecorded')
  expect(speaker.textContent).toContain('personLinked')
  expect(speaker.textContent).not.toContain('original-speaker')
  expect(speaker.textContent).not.toContain('opaque-person-id')
  expect(speaker.textContent).toContain('<b>Human label</b>')
  expect(speaker.querySelector('b')).toBeNull()
})
it('places exact speaker references and the duration reason in closed technical details in professional mode', async () => {
  await render(preview, true)
  const speaker = container.querySelector('[data-testid="health-media-speaker-preview"] details')!
  expect(speaker.hasAttribute('open')).toBe(false)
  expect(speaker.textContent).toContain('original-speaker')
  expect(speaker.textContent).toContain('opaque-person-id')
  expect(speaker.textContent).toContain('c'.repeat(64))
  const duration = container.querySelector('[data-testid="health-media-time-preview"] details')!
  expect(duration.hasAttribute('open')).toBe(false)
  expect(duration.textContent).toContain('MEDIA_DURATION_NOT_COLLECTED')
})
