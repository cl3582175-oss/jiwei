import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { parseHTML } from 'linkedom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { CandidateBuild, DraftView, RepresentationView } from '@shared/knowledgeHealth'
import { createParsingDraft } from './parsingDraft'
import { useParsingPreview } from './useParsingPreview'

const ref = { vaultId: 'preview-vault', entityType: 'source' as const, entityId: 'source' },
  revisionId = 'original-revision',
  hash = 'a'.repeat(64)

function capture(id: string): RepresentationView {
  const unknown = { status: 'unknown' as const, reasonCode: 'NOT_MEASURED' }
  return {
    ref,
    revisionId,
    identity: { kind: 'captured_current', captureId: id, snapshotHash: hash },
    previewId: id,
    reading: null,
    view: 'original',
    state: 'available',
    capabilities: { parse: unknown, preview: unknown, locate: unknown, edit: unknown },
    precision: 'unknown',
    units: { items: [], nextCursor: null, total: { state: 'known', value: 0, unit: 'unit' } },
    projections: [],
    sourceIR: null,
    coverage: [],
    reasonCode: 'CURRENT_ORIGINAL_BYTES'
  }
}

async function confirmedOwner() {
  const draft: DraftView = {
      draftId: 'draft',
      ref,
      baseRevisionId: revisionId,
      editSequence: 1,
      constraintIds: [],
      affectedUnitIds: [],
      validity: 'valid',
      conflicts: [],
      patches: [],
      canUndo: false,
      canRedo: false
    },
    candidate: CandidateBuild = {
      candidateManifestId: 'candidate',
      purpose: 'health_correction',
      state: 'building',
      baseManifestId: 'active',
      job: { vaultId: ref.vaultId, jobId: 'job', status: 'queued', actualTargets: [ref], unprocessed: [] }
    },
    unexpected = async (): Promise<never> => {
      throw new Error('Unexpected draft write')
    },
    owner = createParsingDraft(ref, revisionId, draft, {
      loadDraft: unexpected,
      saveDraft: unexpected,
      editDraft: unexpected,
      discardDraft: unexpected,
      previewChange: vi.fn().mockResolvedValue({ ok: true, data: { previewToken: 'confirmed-preview' } }),
      confirmChange: vi.fn().mockResolvedValue({ ok: true, data: candidate })
    })
  await owner.preview()
  await owner.confirm()
  owner.updateChunkFieldInput('other-unit', { ...owner.readChunkFieldInput('other-unit'), splitAt: '7', basis: 'Unapplied human input' })
  return { owner, candidate }
}

let root: Root | undefined,
  current: ReturnType<typeof useParsingPreview>,
  initial: RepresentationView,
  fresh: RepresentationView,
  workspaceCurrent: boolean,
  listeners: Map<string, () => void>,
  bridge: {
    loadRepresentation: ReturnType<typeof vi.fn>
    verifySourcePreview: ReturnType<typeof vi.fn>
    loadParsingWorkspace: ReturnType<typeof vi.fn>
    releaseSourcePreview: ReturnType<typeof vi.fn>
  }

beforeEach(() => {
  vi.useFakeTimers()
  const dom = parseHTML('<html><body><div id="reader"></div></body></html>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  initial = capture('old-capture')
  fresh = capture('new-capture')
  workspaceCurrent = true
  listeners = new Map()
  bridge = {
    loadRepresentation: vi
      .fn()
      .mockImplementation(async () => ({ ok: true, data: bridge.loadRepresentation.mock.calls.length === 1 ? initial : fresh })),
    verifySourcePreview: vi.fn().mockResolvedValue({ ok: false, error: { code: 'STALE_INPUT' } }),
    loadParsingWorkspace: vi.fn().mockImplementation(async () => ({
      ok: true,
      data: { ref, activeRevisionId: revisionId, revisions: { items: [{ revisionId, current: workspaceCurrent }], nextCursor: null } }
    })),
    releaseSourcePreview: vi.fn().mockResolvedValue({ ok: true, data: null })
  }
  Object.assign(window, {
    jiwei: { knowledgeHealth: bridge },
    jiweiEvents: {
      on: (event: string, callback: () => void) => {
        listeners.set(event, callback)
        return () => listeners.delete(event)
      }
    }
  })
})

afterEach(async () => {
  await act(async () => root?.unmount())
  root = undefined
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function mount(onInvalidated: () => void) {
  function Reader() {
    current = useParsingPreview(ref, revisionId, onInvalidated)
    return createElement('p', null, current.view?.previewId ?? current.error ?? 'loading')
  }
  root = createRoot(document.getElementById('reader')!)
  await act(async () => root!.render(createElement(Reader)))
  expect(current.view).toEqual(initial)
}

const verifyRetiredLease = () => act(async () => void (await vi.advanceTimersByTimeAsync(3000)))

it('refreshes an unchanged current original capture without discarding its confirmed candidate or unapplied form', async () => {
  const { owner, candidate } = await confirmedOwner(),
    invalidated = vi.fn(() => owner.invalidate())
  await mount(invalidated)
  await verifyRetiredLease()
  expect(invalidated).not.toHaveBeenCalled()
  expect(owner.getSnapshot().candidate).toEqual(candidate)
  expect(owner.readChunkFieldInput('other-unit')).toMatchObject({ splitAt: '7', basis: 'Unapplied human input' })
  expect(current.view).toEqual(fresh)
  expect(current.view!.identity.kind).toBe('captured_current')
  expect(bridge.loadParsingWorkspace).toHaveBeenCalledWith({ ref, pageSize: 100, cursor: undefined })
})

it('still refreshes the same authorized immutable revision', async () => {
  initial.identity = { kind: 'immutable_revision', revisionId, snapshotHash: hash }
  fresh.identity = { kind: 'immutable_revision', revisionId, snapshotHash: hash }
  const invalidated = vi.fn()
  await mount(invalidated)
  await verifyRetiredLease()
  expect(invalidated).not.toHaveBeenCalled()
  expect(current.view).toEqual(fresh)
})

it.each(['initial', 'fresh'] as const)('rejects an immutable %s identity bound to a different revision', async (changed) => {
  initial.identity = { kind: 'immutable_revision', revisionId: changed === 'initial' ? 'other-revision' : revisionId, snapshotHash: hash }
  fresh.identity = { kind: 'immutable_revision', revisionId: changed === 'fresh' ? 'other-revision' : revisionId, snapshotHash: hash }
  const invalidated = vi.fn()
  await mount(invalidated)
  await verifyRetiredLease()
  expect(invalidated).toHaveBeenCalledOnce()
  expect(current.view).toBeNull()
  expect(bridge.releaseSourcePreview).toHaveBeenCalledWith({ previewId: fresh.previewId })
})

it.each(['hash', 'source', 'revision', 'kind', 'current', 'unavailable'] as const)(
  'rejects a fresh original whose %s no longer proves the same current source and revision',
  async (changed) => {
    if (changed === 'hash') fresh.identity = { kind: 'captured_current', captureId: 'new-capture', snapshotHash: 'b'.repeat(64) }
    else if (changed === 'source') fresh.ref = { ...ref, entityId: 'other-source' }
    else if (changed === 'revision') fresh.revisionId = 'new-machine-revision'
    else if (changed === 'kind') fresh.identity = { kind: 'immutable_revision', revisionId, snapshotHash: hash }
    else if (changed === 'current') workspaceCurrent = false
    else fresh.identity = { kind: 'unavailable' }
    const invalidated = vi.fn()
    await mount(invalidated)
    await verifyRetiredLease()
    expect(invalidated).toHaveBeenCalledOnce()
    expect(current.view).toBeNull()
    expect(current.error).toBe('STALE_INPUT')
    expect(bridge.releaseSourcePreview).toHaveBeenCalledWith({ previewId: fresh.previewId })
  }
)

it('rejects denied reauthorization instead of reviving the old capture', async () => {
  const invalidated = vi.fn()
  await mount(invalidated)
  bridge.loadRepresentation.mockResolvedValue({ ok: false, error: { code: 'RESTRICTED' } })
  await verifyRetiredLease()
  expect(invalidated).toHaveBeenCalledOnce()
  expect(current.view).toBeNull()
})

it('retires a late replacement when source authority changes while it is being reacquired', async () => {
  const invalidated = vi.fn()
  await mount(invalidated)
  let finish!: (result: { ok: true; data: RepresentationView }) => void
  bridge.loadRepresentation.mockImplementation(() => new Promise((resolve) => (finish = resolve)))
  await act(async () => {
    void listeners.get('sources:changed')!()
  })
  expect(current.view).toBeNull()
  await act(async () => {
    listeners.get('knowledge:invalidated')!()
  })
  await act(async () => finish({ ok: true, data: fresh }))
  expect(invalidated).toHaveBeenCalledOnce()
  expect(current.view).toBeNull()
  expect(bridge.releaseSourcePreview).toHaveBeenCalledWith({ previewId: fresh.previewId })
})
