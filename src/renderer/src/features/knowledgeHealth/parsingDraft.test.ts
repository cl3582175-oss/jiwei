import { expect, it, vi } from 'vitest'
import { createParsingDraft } from './parsingDraft'
import type { ChangePreview, DraftView, HealthPatch, HealthResult } from '@shared/knowledgeHealth'
import type { SourceSpanRef } from '@shared/ragCore'

const ref = { vaultId: 'renderer-draft', entityType: 'note' as const, entityId: 'note' },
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
    affectedUnitIds: ['unit'],
    validity: 'valid',
    conflicts: [],
    patches: [patch],
    canUndo: true,
    canRedo: false
  }

function api() {
  const unavailable = async (): Promise<never> => {
    throw new Error('Unexpected API call')
  }
  return {
    loadDraft: vi.fn(async (): Promise<HealthResult<DraftView | null>> => ({ ok: true, data: draft })),
    saveDraft: vi.fn(async () => ({ ok: true as const, data: draft })),
    editDraft: unavailable,
    discardDraft: unavailable,
    previewChange: unavailable,
    confirmChange: unavailable
  }
}

it('retains unapplied chunk operation fields per unit without entering patches, dirty state or save calls', async () => {
  const bridge = api(),
    owner = createParsingDraft(ref, revisionId, null, bridge),
    initial = owner.readChunkFieldInput('first')
  expect(
    owner.updateChunkFieldInput('first', {
      ...initial,
      splitAt: '7',
      mergeId: 'second',
      relationType: 'defines',
      target: 'fourth',
      basis: 'Human source review'
    })
  ).toBe(true)
  expect(owner.readChunkFieldInput('second')).toEqual(initial)
  owner.acceptIncoming(null)
  expect(owner.readChunkFieldInput('first')).toMatchObject({
    splitAt: '7',
    mergeId: 'second',
    relationType: 'defines',
    target: 'fourth',
    basis: 'Human source review'
  })
  expect(owner.dirty()).toBe(false)
  expect(owner.needsLeaveDecision()).toBe(false)
  await owner.save()
  expect(bridge.saveDraft).not.toHaveBeenCalled()
  expect(owner.getSnapshot().patches).toEqual([])
})

it('clears chunk form fields on owner invalidation and rejects late input writes', () => {
  const owner = createParsingDraft(ref, revisionId, null, api()),
    initial = owner.readChunkFieldInput('unit'),
    changed = { ...initial, basis: 'Temporary human input' }
  expect(owner.updateChunkFieldInput('unit', changed)).toBe(true)
  owner.invalidate()
  expect(owner.readChunkFieldInput('unit')).toEqual(initial)
  expect(owner.updateChunkFieldInput('unit', changed)).toBe(false)
})

it('retains unstaged media inputs through same-owner reads while reset and authority loss erase them without saving', async () => {
  const bridge = api(),
    owner = createParsingDraft(ref, revisionId, null, bridge),
    initial = { startMs: '1000', endMs: '2000', speakerKind: 'label' as const, label: '', personRef: null },
    changed = { ...initial, startMs: '1200', label: 'PRIVATE_UNSTAGED_LABEL' }
  owner.readMediaAnnotationInput('cue', 'actual-retained-identity', initial)
  expect(owner.updateMediaAnnotationInput('cue', 'actual-retained-identity', changed)).toBe(true)
  owner.acceptIncoming(null)
  expect(owner.readMediaAnnotationInput('cue', 'actual-retained-identity', initial)).toEqual(changed)
  await owner.save()
  expect(bridge.saveDraft).not.toHaveBeenCalled()
  expect(owner.getSnapshot().patches).toEqual([])
  owner.resetLocal()
  expect(owner.readMediaAnnotationInput('cue', 'actual-retained-identity', initial)).toEqual(initial)
  owner.updateMediaAnnotationInput('cue', 'actual-retained-identity', changed)
  owner.invalidate()
  expect(owner.readMediaAnnotationInput('cue', 'actual-retained-identity', initial)).toEqual(initial)
  expect(owner.updateMediaAnnotationInput('cue', 'actual-retained-identity', changed)).toBe(false)
})

it('retains unapplied structure parent, position and neighbor per node without entering patches, dirty state or save calls', async () => {
  const bridge = api(),
    owner = createParsingDraft(ref, revisionId, null, bridge),
    initial = owner.readStructureFieldInput('first', 'original-parent'),
    changed = { parent: 'chosen-parent', position: 'before' as const, neighbor: 'chosen-neighbor' }
  expect(initial).toEqual({ parent: 'original-parent', position: 'last', neighbor: '' })
  expect(owner.updateStructureFieldInput('first', changed)).toBe(true)
  expect(owner.readStructureFieldInput('second', 'second-parent')).toEqual({ parent: 'second-parent', position: 'last', neighbor: '' })
  owner.acceptIncoming(null)
  owner.resetLocal()
  expect(owner.readStructureFieldInput('first', 'original-parent')).toEqual(changed)
  expect(owner.dirty()).toBe(false)
  expect(owner.needsLeaveDecision()).toBe(false)
  await owner.save()
  expect(bridge.saveDraft).not.toHaveBeenCalled()
  expect(owner.getSnapshot().patches).toEqual([])
})

it('clears structure fields on invalidation, refuses late writes and keeps a new revision owner isolated', () => {
  const owner = createParsingDraft(ref, revisionId, null, api()),
    initial = owner.readStructureFieldInput('first', 'original-parent'),
    changed = { parent: 'private-parent', position: 'after' as const, neighbor: 'private-neighbor' }
  expect(owner.updateStructureFieldInput('first', changed)).toBe(true)
  owner.invalidate()
  expect(owner.readStructureFieldInput('first', 'original-parent')).toEqual(initial)
  expect(owner.updateStructureFieldInput('first', changed)).toBe(false)
  const other = createParsingDraft(ref, 'new-revision', null, api())
  expect(other.readStructureFieldInput('first', 'new-original-parent')).toEqual({
    parent: 'new-original-parent',
    position: 'last',
    neighbor: ''
  })
})

it.each(['reset', 'edit', 'invalidate', 'incoming'] as const)(
  'retires async local intents after %s without clearing independent unit input',
  (change) => {
    const owner = createParsingDraft(ref, revisionId, null, api()),
      initial = owner.readChunkFieldInput('other'),
      check = owner.captureWorkingIntent()
    owner.updateChunkFieldInput('other', { ...initial, basis: 'Independent input' })
    expect(check).not.toThrow()
    if (change === 'reset') owner.resetLocal()
    else if (change === 'edit') owner.replace(() => false, patch)
    else if (change === 'invalidate') owner.invalidate()
    else owner.acceptIncoming(draft)
    expect(check).toThrow('STALE_INPUT')
    if (change !== 'invalidate') expect(owner.readChunkFieldInput('other').basis).toBe('Independent input')
  }
)

it('retires an async local intent through a complete save even when no patch was written', async () => {
  const owner = createParsingDraft(ref, revisionId, null, api()),
    check = owner.captureWorkingIntent()
  const saving = owner.save()
  expect(() => owner.captureWorkingIntent()).toThrow('DRAFT_BUSY')
  await saving
  expect(check).toThrow('STALE_INPUT')
})

it('keeps the saved human form when an older empty query response arrives after persistence', () => {
  const owner = createParsingDraft(ref, revisionId, draft, api())
  owner.acceptIncoming(null)
  expect(owner.getSnapshot()).toMatchObject({ draft, patches: [patch], error: 'DRAFT_CONFLICT' })
  expect(owner.needsLeaveDecision()).toBe(true)
})

it('recovers history after a successful save and a failed read without repeating the write', async () => {
  const bridge = api(),
    owner = createParsingDraft(ref, revisionId, null, bridge)
  bridge.loadDraft.mockResolvedValueOnce({ ok: false, error: { code: 'INTERNAL', message: 'transient read failure', retryable: true } })
  owner.replace(() => false, patch)
  await expect(owner.save()).rejects.toThrow('INTERNAL')
  expect(owner.getSnapshot()).toMatchObject({ draft: { draftId: 'draft', editSequence: 1 }, history: null })
  expect(owner.dirty()).toBe(false)
  await owner.save()
  expect(bridge.saveDraft).toHaveBeenCalledTimes(1)
  expect(owner.getSnapshot()).toMatchObject({ history: { canUndo: true }, patches: [patch], error: null })
})

it('does not replace unsaved multi-unit intent with a background draft refresh', () => {
  const owner = createParsingDraft(ref, revisionId, draft, api()),
    added = { ...patch, operationId: 'second-operation', value: 'new human value' }
  owner.replace(() => false, added)
  owner.acceptIncoming({ ...draft, editSequence: 2, patches: [] })
  expect(owner.getSnapshot()).toMatchObject({ patches: [patch, added], error: 'DRAFT_CONFLICT' })
  expect(owner.dirty()).toBe(true)
})

it('refreshes external rebase decisions at the same edit sequence while preserving unsaved intent and refusing older decision metadata', () => {
  const inherited: DraftView = {
      ...draft,
      rebase: {
        rebaseId: 'rebase',
        version: 1,
        currentVersion: 1,
        state: 'ready',
        reasonCode: null,
        supersededConstraintIds: [],
        discardedConstraintIds: []
      }
    },
    owner = createParsingDraft(ref, revisionId, inherited, api()),
    added = { ...patch, operationId: 'unsaved-operation', value: 'retain this unsaved correction' },
    canceled: DraftView = {
      ...inherited,
      validity: 'conflicted',
      rebase: { ...inherited.rebase!, currentVersion: 2, state: 'canceled', reasonCode: 'REBASE_CANCELED' }
    }
  owner.replace(() => false, added)
  owner.acceptIncoming(canceled)
  expect(owner.getSnapshot()).toMatchObject({ draft: { rebase: { state: 'canceled', currentVersion: 2 } }, patches: [patch, added] })
  expect(owner.dirty()).toBe(true)
  owner.acceptIncoming(inherited)
  expect(owner.getSnapshot().draft?.rebase?.state).toBe('canceled')
})

it('retires a pending preview when external decision metadata changes without replacing the working form', async () => {
  const inherited: DraftView = {
    ...draft,
    rebase: {
      rebaseId: 'rebase',
      version: 1,
      currentVersion: 1,
      state: 'ready',
      reasonCode: null,
      supersededConstraintIds: [],
      discardedConstraintIds: []
    }
  }
  let finish!: (value: HealthResult<ChangePreview>) => void
  const reply = new Promise<HealthResult<ChangePreview>>((resolve) => {
      finish = resolve
    }),
    owner = createParsingDraft(ref, revisionId, inherited, { ...api(), previewChange: () => reply }),
    request = owner.preview()
  await Promise.resolve()
  owner.acceptIncoming({
    ...inherited,
    validity: 'conflicted',
    rebase: { ...inherited.rebase!, currentVersion: 2, state: 'canceled', reasonCode: 'REBASE_CANCELED' }
  })
  finish({ ok: false, error: { code: 'UNSUPPORTED', message: 'old preview reply', retryable: false } })
  await expect(request).rejects.toThrow('STALE_INPUT')
  expect(owner.getSnapshot()).toMatchObject({
    draft: { rebase: { state: 'canceled' } },
    patches: [patch],
    preview: null,
    pending: false,
    error: 'DRAFT_CONFLICT'
  })
})

it('keeps the leave decision for a saved explicit discard even when no patch remains', () => {
  const disposition: DraftView = {
      ...draft,
      patches: [],
      constraintIds: [],
      affectedUnitIds: [],
      rebase: {
        rebaseId: 'rebase',
        version: 2,
        currentVersion: 2,
        state: 'ready',
        reasonCode: null,
        supersededConstraintIds: [],
        discardedConstraintIds: ['original-constraint']
      }
    },
    owner = createParsingDraft(ref, revisionId, disposition, api())
  expect(owner.dirty()).toBe(false)
  expect(owner.needsLeaveDecision()).toBe(true)
})

it('keeps unapplied table inputs local to one source/revision owner and never saves them as patches', async () => {
  const bridge = api(),
    owner = createParsingDraft(ref, revisionId, null, bridge),
    initial = { kind: 'number' as const, raw: '13' }
  expect(owner.readTableFieldInput('cell:cached_value', 'machine', initial)).toEqual(initial)
  expect(owner.updateTableFieldInput('cell:cached_value', 'machine', { kind: 'number', raw: '31' })).toBe(true)
  await owner.save()
  expect(owner.getSnapshot()).toMatchObject({ draft: null, patches: [] })
  expect(owner.dirty()).toBe(false)
  expect(bridge.saveDraft).not.toHaveBeenCalled()
  owner.replace(() => false, patch)
  expect(owner.readTableFieldInput('cell:cached_value', 'machine', initial)).toEqual({ kind: 'number', raw: '31' })
  const other = createParsingDraft(ref, revisionId, null, bridge)
  expect(other.readTableFieldInput('cell:cached_value', 'machine', initial)).toEqual(initial)
})

it('rejects late table typing after that field intent changes or the source/revision owner is invalidated', () => {
  const owner = createParsingDraft(ref, revisionId, null, api()),
    machine = { kind: 'number' as const, raw: '13' },
    human = { kind: 'boolean' as const, raw: 'true' }
  owner.readTableFieldInput('cell:cached_value', 'machine', machine)
  owner.updateTableFieldInput('cell:cached_value', 'machine', { kind: 'number', raw: '31' })
  expect(owner.readTableFieldInput('cell:cached_value', 'human', human)).toEqual(human)
  expect(owner.updateTableFieldInput('cell:cached_value', 'machine', { kind: 'number', raw: 'late old input' })).toBe(false)
  expect(owner.readTableFieldInput('cell:cached_value', 'human', human)).toEqual(human)
  owner.invalidate()
  expect(owner.updateTableFieldInput('cell:cached_value', 'human', { kind: 'string', raw: 'late revoked input' })).toBe(false)
  expect(owner.readTableFieldInput('cell:cached_value', 'human', machine)).toEqual(machine)
  // Reading after invalidation cannot recreate an input entry for a late event.
  expect(owner.updateTableFieldInput('cell:cached_value', 'human', human)).toBe(false)
  expect(owner.readTableFieldInput('cell:cached_value', 'human', human)).toEqual(human)
})

it('keeps region coordinate typing with its draft owner across reader remounts and retires it on reset or revocation', () => {
  const owner = createParsingDraft(ref, revisionId, null, api()),
    initial = [{ x: '0', y: '0', width: '1', height: '1' }],
    changed = [{ x: '0.15', y: '0.2', width: '0.6', height: '0.4' }]
  owner.readOcrRegionInput('ocr-node', 'machine', initial)
  expect(owner.updateOcrRegionInput('ocr-node', 'machine', changed)).toBe(true)
  owner.acceptIncoming(null)
  expect(owner.readOcrRegionInput('ocr-node', 'machine', initial)).toEqual(changed)
  expect(owner.readOcrRegionInput('other-node', 'machine', initial)).toEqual(initial)
  expect(owner.getSnapshot().patches).toEqual([])
  owner.resetLocal()
  expect(owner.updateOcrRegionInput('ocr-node', 'machine', changed)).toBe(false)
  expect(owner.readOcrRegionInput('ocr-node', 'machine', initial)).toEqual(initial)
  owner.readOcrRegionInput('ocr-node', 'human', changed)
  expect(owner.updateOcrRegionInput('ocr-node', 'machine', initial)).toBe(false)
  owner.invalidate()
  expect(owner.readOcrRegionInput('ocr-node', 'human', initial)).toEqual(initial)
  expect(owner.updateOcrRegionInput('ocr-node', 'human', changed)).toBe(false)
})
