import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider, notifyManager } from '@tanstack/react-query'
import { parseHTML } from 'linkedom'
import { createHash } from 'node:crypto'
import { SourceIRSchema, type SourceSpanRef } from '@shared/ragCore'
import { MultimodalKindSchema, MultimodalVerificationSchema, type MultimodalEditTarget } from '@shared/knowledgeMultimodal'
import type { DraftView, HealthPatch } from '@shared/knowledgeHealth'
import { createParsingDraft, type ParsingDraftOwner } from './parsingDraft'
import { PatchSchema } from '@shared/knowledgeHealthSchemas'
vi.mock('react-i18next', async () => {
  const { healthTranslationFixture } = await import('./translationFixture')
  return healthTranslationFixture('en')
})
const fixture = vi.hoisted(() => ({ read: vi.fn(), people: vi.fn(), edit: vi.fn(), events: new Map<string, Set<() => void>>() }))
const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`,
  hash = (text: string) => createHash('sha256').update(text).digest('hex'),
  ref = { vaultId: 'vault', entityType: 'source' as const, entityId: 'media-source' },
  revisionId = id(1),
  body = 'Cue words',
  sourceHash = hash('retained-media-fixture'),
  beforeHash = hash(body),
  mediaRef: SourceSpanRef = {
    rootRef: ref,
    sourceSnapshotHash: sourceHash,
    revisionId,
    unitId: id(2),
    view: 'machine',
    location: {
      kind: 'media',
      revisionId,
      startMs: 1000,
      endMs: 2000,
      segmentId: 'cue-1',
      speakerRef: 'model-speaker',
      precision: 'unit',
      validationStatus: 'unverified'
    }
  },
  target: MultimodalEditTarget = {
    ref,
    revisionId,
    nodeId: id(2),
    anchor: { ...mediaRef, textRange: { start: 0, end: body.length, rangeHash: beforeHash } },
    beforeHash,
    operation: 'media_time',
    mediaRef,
    operations: ['media_time', 'speaker_reference'],
    humanTime: null,
    humanSpeaker: null,
    speakerReadability: { state: 'not_applicable' }
  },
  ir = SourceIRSchema.parse({
    rootRef: ref,
    snapshotHash: sourceHash,
    parserProfileId: id(3),
    artifactHash: hash('artifact-fixture'),
    formatFamily: 'media',
    capabilities: {
      parse: { status: 'supported' },
      preview: { status: 'supported' },
      locate: { status: 'partial', reasonCode: 'MODEL_SPEAKER_UNVERIFIED' },
      edit: { status: 'partial', reasonCode: 'TYPED_MEDIA_INTENTS_ONLY' }
    },
    nodes: [{ id: id(2), parentId: null, order: 0, kind: 'media', nativeRefs: [mediaRef], text: body }],
    sourceMaps: [
      {
        nativeSpan: mediaRef,
        canonicalStart: 0,
        canonicalEnd: body.length,
        utf8Start: 0,
        utf8End: body.length,
        utf16Start: 0,
        utf16End: body.length,
        newlineNormalization: 'none'
      }
    ],
    contentInventory: {
      unit: 'ms',
      basis: 'CONTROLLED_SCHEMA_FIXTURE',
      expected: { state: 'known', value: [mediaRef] },
      represented: { spans: [mediaRef] },
      lexicalIndexed: { spans: [] },
      vectorIndexed: { spans: [] },
      explicitlyExcluded: { spans: [] },
      unavailable: { spans: [] },
      unknown: { spans: [] }
    },
    issues: [{ code: 'MODEL_SPEAKER_UNVERIFIED', spans: [mediaRef], severity: 'warning' }]
  }),
  view = () =>
    MultimodalVerificationSchema.parse({
      state: 'available',
      ref,
      revisionId,
      snapshotHash: sourceHash,
      parser: { profileId: id(3), engine: 'retained-engineering-observation', version: '1' },
      records: [
        {
          nodeId: id(2),
          kinds: ['transcript', 'speaker', 'time_range'],
          basis: 'extracted',
          speakerBasis: 'model',
          structureBasis: null,
          text: body,
          nativeRefs: [mediaRef],
          navigation: null,
          edit: target,
          cell: null,
          pageFrame: null,
          humanRegion: null,
          humanTime: null,
          humanSpeaker: null,
          speakerReadability: { state: 'not_applicable' },
          auxiliary: [],
          reasonCodes: ['MODEL_SPEAKER_UNVERIFIED']
        }
      ],
      summaries: MultimodalKindSchema.options.map((kind) => ({
        kind,
        state: 'unknown',
        recordCount: { state: 'unknown', value: null, reasonCode: 'NOT_COLLECTED' },
        engineState: 'not_checked',
        reasonCodes: ['RETAINED_RESULTS_ONLY']
      })),
      nextCursor: 'actual-owner-next',
      total: { state: 'known', value: 2 },
      coverage: 'recorded_results_only',
      reasonCodes: ['RESULTS_ONLY']
    }),
  personRef = { profileRef: id(4), personId: 'selected-person-fixture', creationRef: hash('profile-creation-fixture') }
let root: Root,
  client: QueryClient,
  container: HTMLElement,
  owner: ParsingDraftOwner,
  bridge: ReturnType<typeof api>,
  saved: DraftView | null
function api() {
  return {
    loadDraft: vi.fn(async () => ({ ok: true as const, data: saved })),
    saveDraft: vi.fn(async (input: { patches: HealthPatch[] }) => {
      saved = {
        draftId: id(5),
        ref,
        baseRevisionId: revisionId,
        editSequence: 1,
        constraintIds: [],
        affectedUnitIds: [id(2)],
        validity: 'valid',
        conflicts: [],
        patches: structuredClone(input.patches),
        canUndo: true,
        canRedo: false
      }
      return { ok: true as const, data: saved }
    }),
    editDraft: vi.fn(async (): Promise<never> => {
      throw new Error('UNEXPECTED_EDIT')
    }),
    discardDraft: vi.fn(async (): Promise<never> => {
      throw new Error('UNEXPECTED_DISCARD')
    }),
    previewChange: vi.fn(async (): Promise<never> => {
      throw new Error('UNEXPECTED_PREVIEW')
    }),
    confirmChange: vi.fn(async (): Promise<never> => {
      throw new Error('UNEXPECTED_CONFIRM')
    })
  }
}
beforeEach(() => {
  notifyManager.setNotifyFunction((callback) => callback())
  notifyManager.setScheduler((callback) => callback())
  const dom = parseHTML('<html><body><div id="root"></div></body></html>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.document)
  vi.stubGlobal('navigator', dom.window.navigator)
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Object.defineProperty(dom.window, 'platform', { configurable: true, value: { os: 'darwin' } })
  fixture.read.mockReset()
  fixture.people.mockReset()
  fixture.edit.mockReset()
  fixture.events.clear()
  fixture.read.mockResolvedValue({ ok: true, data: view() })
  fixture.people.mockResolvedValue({
    ok: true,
    data: {
      state: 'available',
      ref,
      revisionId,
      nodeId: id(2),
      choices: [{ personRef, name: 'PRIVATE_DISPLAY_NAME' }],
      reasonCodes: ['EXPLICIT_PICKER']
    }
  })
  Object.defineProperty(dom.window, 'jiwei', {
    configurable: true,
    value: {
      knowledgeHealth: {
        readMultimodalVerification: fixture.read,
        listSpeakerReferenceChoices: fixture.people
      }
    }
  })
  Object.defineProperty(dom.window, 'jiweiEvents', {
    configurable: true,
    value: {
      on: (event: string, listener: () => void) => {
        const callbacks = fixture.events.get(event) ?? new Set()
        callbacks.add(listener)
        fixture.events.set(event, callbacks)
        return () => callbacks.delete(listener)
      }
    }
  })
  saved = null
  bridge = api()
  owner = createParsingDraft(ref, revisionId, null, bridge)
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  container = document.getElementById('root')!
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => {
    await client.cancelQueries()
    root.unmount()
    client.clear()
    owner.invalidate()
  })
  notifyManager.setNotifyFunction((callback) => callback())
  notifyManager.setScheduler((callback) => setTimeout(callback, 0))
  vi.unstubAllGlobals()
})
async function mount(disabled = false) {
  const { MultimodalWorkspace } = await import('./MultimodalWorkspace')
  await act(async () =>
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(MultimodalWorkspace, {
          source: ref,
          revisionId,
          ir,
          owner,
          disabled,
          onEdit: fixture.edit
        })
      )
    )
  )
}
async function ready(check: () => void) {
  await vi.waitFor(async () => {
    await act(async () => {})
    check()
  })
}
async function click(testId: string) {
  await act(async () => (container.querySelector(`[data-testid="${testId}"]`) as HTMLButtonElement).click())
}
async function opened() {
  await mount()
  expect(fixture.read).not.toHaveBeenCalled()
  await click('health-multimodal-open')
  await ready(() => expect(container.querySelector('[data-testid="multimodal-verifier"]')).not.toBeNull())
}
it('reads the selected revision on demand and stages an exact typed time intent through the existing draft and save API', async () => {
  await opened()
  expect(fixture.read).toHaveBeenCalledWith({ ref, revisionId, pageSize: 20 })
  await click('multimodal-media-time-edit')
  expect(fixture.edit).toHaveBeenCalledWith(target)
  await click('health-media-stage')
  const patch = owner.getSnapshot().patches[0]
  expect(PatchSchema.safeParse(patch).success).toBe(true)
  expect(patch).toMatchObject({ type: 'media_time', beforeRange: null, range: { startMs: 1000, endMs: 2000 }, mediaRef, beforeHash })
  expect(bridge.saveDraft).not.toHaveBeenCalled()
  await act(async () => {
    await owner.save()
  })
  expect(bridge.saveDraft.mock.calls[0][0].patches[0]).toEqual(patch)
  expect(mediaRef.location).toMatchObject({ startMs: 1000, endMs: 2000, validationStatus: 'unverified' })
})
it('requires an explicit person read and stores only the chosen opaque reference without display names', async () => {
  await opened()
  await click('multimodal-speaker-reference-edit')
  expect(fixture.people).not.toHaveBeenCalled()
  await act(async () => {
    const select = container.querySelector<HTMLSelectElement>('[data-testid="health-media-speaker-kind"]')!
    select.querySelector<HTMLOptionElement>('option[value="person"]')!.selected = true
    select.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
  await click('health-media-people-load')
  await ready(() => expect(container.textContent).toContain('PRIVATE_DISPLAY_NAME'))
  expect(fixture.people).toHaveBeenCalledWith({ ref, revisionId, mediaRef })
  expect(container.querySelector<HTMLButtonElement>('[data-testid="health-media-stage"]')!.disabled).toBe(true)
  await act(async () => {
    const select = container.querySelector<HTMLSelectElement>('[data-testid="health-media-person-choice"]')!
    select.querySelectorAll<HTMLOptionElement>('option')[1].selected = true
    select.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
  await click('health-media-stage')
  expect(owner.getSnapshot().patches[0]).toMatchObject({
    type: 'speaker_reference',
    reference: { kind: 'person', personRef },
    beforeReference: null
  })
  await act(async () => {
    await owner.save()
  })
  expect(JSON.stringify(bridge.saveDraft.mock.calls)).not.toContain('PRIVATE_DISPLAY_NAME')
  expect(JSON.stringify(owner.getSnapshot())).not.toContain('PRIVATE_DISPLAY_NAME')
})
it('keeps retained results readable in read-only mode and sends the actual page cursor without granting editing', async () => {
  await mount(true)
  await click('health-multimodal-open')
  await ready(() => expect(container.textContent).toContain(body))
  expect(container.querySelector<HTMLButtonElement>('[data-testid="multimodal-media-time-edit"]')!.disabled).toBe(true)
  await click('multimodal-media-time-edit')
  expect(fixture.edit).not.toHaveBeenCalled()
  await click('multimodal-next')
  await ready(() => expect(fixture.read).toHaveBeenCalledTimes(2))
  expect(fixture.read.mock.calls[1][0]).toEqual({ ref, revisionId, pageSize: 20, cursor: 'actual-owner-next' })
  expect(owner.getSnapshot().patches).toEqual([])
})
it('removes bodies and actions immediately on owner invalidation and suppresses late retained-result responses', async () => {
  await opened()
  let resolve!: (value: unknown) => void
  fixture.read.mockReturnValueOnce(
    new Promise((done) => {
      resolve = done
    })
  )
  await act(async () => fixture.events.get('knowledgeHealth:changed')?.forEach((listener) => listener()))
  await act(async () => {
    owner.invalidate()
    fixture.events.get('knowledge:invalidated')?.forEach((listener) => listener())
  })
  await act(async () => resolve({ ok: true, data: view() }))
  expect(container.textContent).not.toContain(body)
  expect(container.querySelector('[data-testid="multimodal-verifier"]')).toBeNull()
  expect(owner.getSnapshot().patches).toEqual([])
})

it('keeps the selected typed form and explicit picker mounted during an ordinary retained-result refresh', async () => {
  await opened()
  await click('multimodal-speaker-reference-edit')
  await act(async () => {
    const select = container.querySelector<HTMLSelectElement>('[data-testid="health-media-speaker-kind"]')!
    select.querySelector<HTMLOptionElement>('option[value="person"]')!.selected = true
    select.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
  await click('health-media-people-load')
  await ready(() => expect(container.textContent).toContain('PRIVATE_DISPLAY_NAME'))
  const form = container.querySelector('[data-testid="health-media-annotation-editor"]'),
    picker = container.querySelector('[data-testid="health-media-person-choice"]')
  let resolve!: (value: unknown) => void
  fixture.read.mockReturnValueOnce(
    new Promise((done) => {
      resolve = done
    })
  )
  await act(async () => fixture.events.get('knowledgeHealth:changed')?.forEach((listener) => listener()))
  expect(container.querySelector('[data-testid="health-media-annotation-editor"]')).toBe(form)
  expect(container.querySelector('[data-testid="health-media-person-choice"]')).toBe(picker)
  await act(async () => resolve({ ok: true, data: view() }))
  expect(container.querySelector('[data-testid="health-media-person-choice"]')).toBe(picker)
  expect(owner.getSnapshot().patches).toEqual([])
})

it.each(['restricted', 'error'])(
  'removes the retained form when fresh verification returns %s without a preceding event',
  async (state) => {
    await opened()
    await click('multimodal-media-time-edit')
    expect(container.querySelector('[data-testid="health-media-annotation-editor"]')).not.toBeNull()
    fixture.read.mockResolvedValueOnce(
      state === 'error'
        ? { ok: false, error: { code: 'RESTRICTED' } }
        : {
            ok: true,
            data: MultimodalVerificationSchema.parse({
              ...view(),
              state: 'restricted',
              snapshotHash: null,
              parser: null,
              records: [],
              nextCursor: null,
              total: { state: 'unknown', value: null, reasonCode: 'RESTRICTED' },
              reasonCodes: ['RESTRICTED']
            })
          }
    )
    await act(async () => fixture.events.get('knowledgeHealth:changed')?.forEach((listener) => listener()))
    await ready(() => expect(container.querySelector('[data-testid="health-media-annotation-editor"]')).toBeNull())
    expect(container.textContent).not.toContain(body)
    expect(owner.getSnapshot().patches).toEqual([])
  }
)
