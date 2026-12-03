import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { parseHTML } from 'linkedom'
import type { CandidateBuild, ChangePreview, DraftView, HealthPatch } from '@shared/knowledgeHealth'
import type { SourceSpanRef } from '@shared/ragCore'
import { createParsingDraft } from './parsingDraft'
import { knowledgeHealthEn, knowledgeHealthZh } from './messages'

type DraftApi = Parameters<typeof createParsingDraft>[3]
const ref = { vaultId: 'preview-recovery', entityType: 'note' as const, entityId: 'note' },
  revisionId = 'revision',
  anchor: SourceSpanRef = {
    rootRef: ref,
    sourceSnapshotHash: 'a'.repeat(64),
    revisionId,
    unitId: 'native-unit',
    view: 'original',
    location: { kind: 'native', recordId: ref.entityId, blockId: 'block', revisionId, precision: 'exact', validationStatus: 'verified' }
  },
  patch: HealthPatch = {
    type: 'aux_edit',
    operationId: 'operation',
    baseRevisionId: revisionId,
    anchor,
    beforeHash: 'b'.repeat(64),
    unitRef: anchor,
    field: 'label',
    value: 'saved human value',
    origin: 'human',
    reason: 'HUMAN_REVIEW'
  },
  draft: DraftView = {
    draftId: 'draft',
    ref,
    baseRevisionId: revisionId,
    editSequence: 1,
    constraintIds: ['constraint'],
    affectedUnitIds: [anchor.unitId],
    validity: 'valid',
    conflicts: [],
    patches: [patch],
    canUndo: true,
    canRedo: false
  },
  candidate: CandidateBuild = {
    candidateManifestId: 'candidate',
    purpose: 'health_correction',
    state: 'building',
    job: { vaultId: ref.vaultId, jobId: 'job', status: 'queued', actualTargets: [ref], unprocessed: [] },
    baseManifestId: 'base-manifest'
  }

function preview(previewToken = 'old-preview'): ChangePreview {
  return {
    previewToken,
    expiresAt: Date.now() + 60_000,
    vaultId: ref.vaultId,
    scopeHash: 'scope',
    baseManifestId: 'base-manifest',
    permissionHash: 'permissions',
    configurationHash: 'configuration',
    draftId: draft.draftId,
    editSequence: draft.editSequence,
    patches: [patch],
    impact: {
      sourceRefs: [ref],
      semanticUnitIds: [anchor.unitId],
      projectionIds: [],
      indexIds: [],
      evidenceBundleIds: [],
      caseIds: [],
      citationCount: { state: 'known', value: 0 },
      unencodedSpans: [],
      overrideConflicts: []
    },
    baseRevisionId: revisionId,
    draftValidity: 'valid',
    rebase: null,
    overrideChanges: [],
    logicalChanges: [],
    beforeProjections: [],
    plannedProjections: [],
    projectionChanges: { state: 'ready', count: { state: 'known', value: 0 }, projections: [] },
    encodingChanges: []
  }
}

function setup() {
  const unavailable = async (): Promise<never> => {
    throw new Error('UNEXPECTED_BRIDGE_CALL')
  }
  const bridge = {
    loadDraft: vi.fn<DraftApi['loadDraft']>(async () => ({ ok: true, data: draft })),
    saveDraft: vi.fn<DraftApi['saveDraft']>(unavailable),
    editDraft: unavailable,
    discardDraft: unavailable,
    previewChange: vi.fn<DraftApi['previewChange']>(async () => ({ ok: true, data: preview() })),
    confirmChange: vi.fn<DraftApi['confirmChange']>(async () => ({ ok: true, data: candidate }))
  }
  return { bridge, owner: createParsingDraft(ref, revisionId, draft, bridge) }
}

it('retires the exact preview rejected by Main even after another action clears its displayed error', async () => {
  const { bridge, owner } = setup()
  owner.readChunkFieldInput('unapplied-unit')
  owner.updateChunkFieldInput('unapplied-unit', { ...owner.readChunkFieldInput('unapplied-unit'), basis: 'unsaved form input' })
  await owner.preview()
  const before = owner.getSnapshot()
  bridge.confirmChange.mockResolvedValue({
    ok: false,
    error: { code: 'STALE_PREVIEW', message: 'Preview binding changed', retryable: false }
  })
  await expect(owner.confirm()).rejects.toThrow('STALE_PREVIEW')
  expect(owner.getSnapshot()).toMatchObject({
    draft: before.draft,
    patches: before.patches,
    preview: before.preview,
    candidate: null,
    error: 'STALE_PREVIEW',
    pending: false
  })
  await owner.save()
  expect(owner.getSnapshot().error).toBeNull()
  await expect(owner.confirm()).rejects.toThrow('STALE_PREVIEW')
  expect(bridge.confirmChange).toHaveBeenCalledTimes(1)
  expect(bridge.previewChange).toHaveBeenCalledTimes(1)
  expect(bridge.saveDraft).not.toHaveBeenCalled()
  expect(owner.readChunkFieldInput('unapplied-unit').basis).toBe('unsaved form input')
  owner.invalidate()
  expect(owner.getSnapshot()).toMatchObject({ preview: null, stalePreviewToken: null, error: 'STALE_INPUT' })
})

it('retains a previous candidate when a later preview is rejected and only confirms a fresh explicit preview', async () => {
  const { bridge, owner } = setup()
  await owner.preview()
  await owner.confirm()
  bridge.previewChange.mockResolvedValueOnce({ ok: true, data: preview('later-preview') })
  await owner.preview()
  bridge.confirmChange.mockResolvedValueOnce({
    ok: false,
    error: { code: 'STALE_PREVIEW', message: 'Preview binding changed', retryable: false }
  })
  await expect(owner.confirm()).rejects.toThrow('STALE_PREVIEW')
  expect(owner.getSnapshot()).toMatchObject({ draft, patches: [patch], candidate, preview: { previewToken: 'later-preview' } })
  owner.closePreview()
  expect(owner.getSnapshot()).toMatchObject({ draft, patches: [patch], candidate, preview: null })
  expect(bridge.previewChange).toHaveBeenCalledTimes(2)
  expect(bridge.confirmChange).toHaveBeenCalledTimes(2)
  bridge.previewChange.mockResolvedValueOnce({ ok: true, data: preview('fresh-preview') })
  await owner.preview()
  await owner.confirm()
  expect(bridge.confirmChange).toHaveBeenLastCalledWith({ previewToken: 'fresh-preview', idempotencyKey: expect.any(String) })
  expect(owner.getSnapshot()).toMatchObject({ draft, patches: [patch], candidate, preview: null, error: null })
})

it('does not mutate an invalidated owner when a late confirmation rejects with a stale-preview error', async () => {
  const { bridge, owner } = setup()
  await owner.preview()
  let reject!: (cause: Error) => void
  bridge.confirmChange.mockImplementationOnce(
    () =>
      new Promise((_resolve, fail) => {
        reject = fail
      })
  )
  const confirming = owner.confirm()
  owner.invalidate()
  const revoked = owner.getSnapshot()
  reject(new Error('STALE_PREVIEW'))
  await expect(confirming).rejects.toThrow('STALE_PREVIEW')
  expect(owner.getSnapshot()).toBe(revoked)
})

it.each(['RESTRICTED', 'PERMISSION_CHANGED', 'INTERNAL', 'STALE_PREVIEW_UNKNOWN', 'OTHER_STALE_PREVIEW'])(
  'preserves %s without treating the preview as stale or changing its idempotency key',
  async (error) => {
    const { bridge, owner } = setup()
    await owner.preview()
    bridge.confirmChange.mockRejectedValueOnce(new Error(error))
    await expect(owner.confirm()).rejects.toThrow(error)
    expect(owner.getSnapshot()).toMatchObject({ error, candidate: null, preview: { previewToken: 'old-preview' } })
    const firstKey = bridge.confirmChange.mock.calls[0][0].idempotencyKey
    await owner.confirm()
    expect(bridge.confirmChange).toHaveBeenLastCalledWith({ previewToken: 'old-preview', idempotencyKey: firstKey })
    expect(owner.getSnapshot()).toMatchObject({ candidate, preview: null, error: null })
  }
)

describe('the real impact dialog actions', () => {
  let root: Root, container: HTMLElement, Actions: typeof import('./ParsingPreviewActions').ParsingPreviewActions
  beforeEach(async () => {
    const dom = parseHTML('<html><body><div id="root"></div></body></html>')
    vi.stubGlobal('window', dom.window)
    vi.stubGlobal('document', dom.document)
    vi.stubGlobal('React', React)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    Object.defineProperty(dom.window, 'platform', { configurable: true, value: { os: 'darwin' } })
    container = document.getElementById('root')!
    root = createRoot(container)
    Actions = (await import('./ParsingPreviewActions')).ParsingPreviewActions
  })
  afterEach(async () => {
    await act(async () => root.unmount())
    vi.unstubAllGlobals()
  })
  const button = (label: string) => {
    const found = Array.from(container.querySelectorAll('button')).find((item) => item.textContent === label)
    expect(found, label).toBeDefined()
    return found!
  }
  async function click(label: string) {
    await act(async () => button(label).click())
  }
  async function render(owner: ReturnType<typeof createParsingDraft>, language = 'en', advanced = false) {
    await act(async () =>
      root.render(
        createElement(Actions, {
          owner,
          now: Date.now(),
          m: (language === 'zh-CN' ? knowledgeHealthZh : knowledgeHealthEn).parsingEditor,
          advanced
        })
      )
    )
  }

  it.each([
    { language: 'zh-CN', cancel: '取消预览', confirm: '确认并构建候选', help: /取消预览.*重新.*预览/ },
    { language: 'en', cancel: 'Cancel preview', confirm: 'Confirm and build candidate', help: /cancel.*preview.*preview again/i }
  ])('explains a stale preview in $language and recovers only after cancellation and explicit repreview', async (labels) => {
    const { bridge, owner } = setup()
    await render(owner, labels.language)
    expect(container.textContent).toBe('')
    expect(bridge.previewChange).not.toHaveBeenCalled()
    expect(bridge.confirmChange).not.toHaveBeenCalled()
    await act(async () => {
      await owner.preview()
    })
    expect(button(labels.confirm).disabled).toBe(false)
    bridge.confirmChange.mockResolvedValueOnce({
      ok: false,
      error: { code: 'STALE_PREVIEW', message: 'Preview binding changed', retryable: false }
    })
    await click(labels.confirm)
    expect(container.querySelector('[role="alert"]')?.textContent).toMatch(labels.help)
    expect(button(labels.confirm).disabled).toBe(true)
    expect(button(labels.cancel).disabled).toBe(false)
    await act(async () => {
      await owner.save()
    })
    expect(owner.getSnapshot().error).toBeNull()
    expect(container.querySelector('[role="alert"]')?.textContent).toMatch(labels.help)
    expect(button(labels.confirm).disabled).toBe(true)
    await click(labels.confirm)
    expect(bridge.confirmChange).toHaveBeenCalledTimes(1)
    expect(bridge.previewChange).toHaveBeenCalledTimes(1)
    expect(owner.getSnapshot()).toMatchObject({ draft, patches: [patch], candidate: null })
    await click(labels.cancel)
    expect(container.textContent).toBe('')
    expect(owner.getSnapshot()).toMatchObject({ draft, patches: [patch], preview: null, candidate: null })
    expect(bridge.previewChange).toHaveBeenCalledTimes(1)
    expect(bridge.confirmChange).toHaveBeenCalledTimes(1)
    bridge.previewChange.mockResolvedValueOnce({ ok: true, data: preview('fresh-preview') })
    await act(async () => {
      await owner.preview()
    })
    expect(button(labels.confirm).disabled).toBe(false)
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(bridge.confirmChange).toHaveBeenCalledTimes(1)
    await click(labels.confirm)
    expect(bridge.confirmChange).toHaveBeenLastCalledWith({ previewToken: 'fresh-preview', idempotencyKey: expect.any(String) })
    expect(bridge.confirmChange).toHaveBeenCalledTimes(2)
    expect(owner.getSnapshot()).toMatchObject({ draft, patches: [patch], candidate, preview: null, error: null })
    expect(container.textContent).toBe('')
  })

  it.each([
    ['RESTRICTED', /permission to confirm/i],
    ['PERMISSION_CHANGED', /source permissions changed/i],
    ['INTERNAL', /could not be confirmed/i],
    ['STALE_PREVIEW_UNKNOWN', /could not be confirmed/i]
  ])('explains %s and keeps the same confirmation available in either mode', async (error, message) => {
    const { bridge, owner } = setup()
    await owner.preview()
    await render(owner)
    bridge.confirmChange.mockRejectedValueOnce(new Error(error))
    await click('Confirm and build candidate')
    expect(container.querySelector('[role="alert"]')?.textContent).toMatch(message)
    expect(container.textContent).not.toContain(error)
    expect(button('Confirm and build candidate').disabled).toBe(false)
    expect(owner.getSnapshot()).toMatchObject({ draft, patches: [patch], candidate: null, error })
    expect(bridge.previewChange).toHaveBeenCalledTimes(1)
    expect(bridge.confirmChange).toHaveBeenCalledTimes(1)
    await render(owner, 'en', true)
    const technical = container.querySelector('[role="alert"] details')!
    expect(technical.hasAttribute('open')).toBe(false)
    expect(technical.textContent).toContain(error)
    await click('Confirm and build candidate')
    expect(owner.getSnapshot()).toMatchObject({ candidate, preview: null, error: null })
    expect(bridge.confirmChange).toHaveBeenCalledTimes(2)
    expect(bridge.confirmChange.mock.calls[1][0]).toEqual(bridge.confirmChange.mock.calls[0][0])
  })
})
