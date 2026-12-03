import type { CandidateBuild, ChangePreview, DraftInfo, DraftView, HealthPatch, HealthResult, SourceRef } from '@shared/knowledgeHealth'
import type { HealthInput } from '@shared/knowledgeHealthSchemas'
import type { PersonReference } from '@shared/personReference'
import type { AuxiliaryField } from '@shared/auxiliaryFields'

type DraftApi = Pick<
  Window['jiwei']['knowledgeHealth'],
  'loadDraft' | 'saveDraft' | 'editDraft' | 'discardDraft' | 'previewChange' | 'confirmChange'
>
type State = {
  draft: DraftInfo | null
  patches: HealthPatch[]
  history: { canUndo: boolean; canRedo: boolean } | null
  pending: boolean
  error: string | null
  invalidated: boolean
  preview: ChangePreview | null
  stalePreviewToken: string | null
  candidate: CandidateBuild | null
}
export type TableFieldInput = { kind: 'string' | 'number' | 'boolean' | 'null'; raw: string }
export type ChunkFieldInput = {
  splitAt: string
  mergeId: string
  relationType: 'requires_context' | 'requires_header' | 'defines' | 'exception' | 'refers_to'
  target: string
  basis: string
}
export type StructureFieldInput = { parent: string; position: 'first' | 'last' | 'before' | 'after'; neighbor: string }
export type AuxiliaryEditorInput = { open: boolean; field: AuxiliaryField }
export type OcrRegionFieldInput = { x: string; y: string; width: string; height: string }[]
export type MediaAnnotationFieldInput = {
  startMs: string
  endMs: string
  speakerKind: 'label' | 'person'
  label: string
  personRef: PersonReference | null
}
const emptyChunkInput = (): ChunkFieldInput => ({ splitAt: '1', mergeId: '', relationType: 'requires_context', target: '', basis: '' })
const emptyStructureInput = (parent: string): StructureFieldInput => ({ parent, position: 'last', neighbor: '' })
const code = (cause: unknown) => (cause instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(cause.message) ? cause.message : 'INTERNAL')

/** One mounted source/revision owns its working intent. Main remains the only
 * validator, durable draft owner, preview authority and candidate producer. */
export function createParsingDraft(source: SourceRef, revisionId: string, initial: DraftView | null, api: DraftApi) {
  let saved = initial?.patches ?? [],
    epoch = 0,
    workingVersion = 0
  let state: State = {
    draft: initial,
    patches: saved,
    history: initial,
    pending: false,
    error: null,
    invalidated: false,
    preview: null,
    stalePreviewToken: null,
    candidate: null
  }
  const listeners = new Set<() => void>(),
    keys = new Map<string, string>(),
    // Local typing survives an authorized same-revision reader replacement.
    // It never enters patches, save receipts or durable draft history.
    tableFields = new Map<string, { identity: string; input: TableFieldInput }>(),
    chunkFields = new Map<string, ChunkFieldInput>(),
    structureFields = new Map<string, StructureFieldInput>(),
    auxiliaryEditors = new Map<string, AuxiliaryEditorInput>()
  const ocrRegionFields = new Map<string, { identity: string; input: OcrRegionFieldInput }>()
  const mediaFields = new Map<string, { identity: string; input: MediaAnnotationFieldInput }>()
  const publish = (patch: Partial<State>) => {
    state = { ...state, ...patch }
    listeners.forEach((listener) => listener())
  }
  const dirty = () => JSON.stringify(state.patches) !== JSON.stringify(saved)
  const current = (captured: number) => {
    if (epoch !== captured || state.invalidated) throw new Error('STALE_INPUT')
  }
  const read = async <T>(captured: number, call: () => Promise<HealthResult<T>>) => {
    current(captured)
    const result = await call()
    current(captured)
    if (!result.ok) throw new Error(result.error.code)
    return result.data
  }
  const accept = (view: DraftView | null) => {
    workingVersion++
    saved = view?.patches ?? []
    publish({ draft: view, patches: saved, history: view, preview: null, error: null })
  }
  const reload = async (captured: number) => {
    const view = await read(captured, () => api.loadDraft({ ref: source, baseRevisionId: revisionId }))
    if (!view || (state.draft && (view.draftId !== state.draft.draftId || view.editSequence !== state.draft.editSequence)))
      throw new Error('DRAFT_CONFLICT')
    accept(view)
    return view
  }
  const persist = async (captured: number): Promise<DraftInfo | null> => {
    if (!dirty()) {
      if (state.draft && !state.history) await reload(captured)
      return state.draft
    }
    const patches = state.patches,
      binding = state.draft
    const input: HealthInput<'saveDraft'> = {
      ref: source,
      baseRevisionId: revisionId,
      patches,
      expectedEditSequence: binding?.editSequence ?? 0,
      ...(binding ? { draftId: binding.draftId } : {})
    }
    const info = await read(captured, () => api.saveDraft(input))
    // The real save receipt already proves this sequence persisted, even if a
    // subsequent read fails. Retrying must not use the old optimistic sequence.
    saved = patches
    publish({ draft: info, patches, history: null, preview: null })
    await reload(captured)
    return info
  }
  const run = async <T>(work: (captured: number) => Promise<T>): Promise<T | undefined> => {
    if (state.pending || state.invalidated) throw new Error(state.invalidated ? 'STALE_INPUT' : 'DRAFT_BUSY')
    const captured = epoch
    workingVersion++
    publish({ pending: true, error: null })
    try {
      return await work(captured)
    } catch (cause) {
      if (captured === epoch) publish({ error: code(cause) })
      throw cause
    } finally {
      if (captured === epoch) publish({ pending: false })
    }
  }
  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    dirty,
    /** Local async form work is not a durable or source grant. Reset/history,
     * another edit or a save retires it without erasing unrelated form fields. */
    captureWorkingIntent(): () => void {
      const captured = epoch,
        version = workingVersion
      current(captured)
      if (state.pending) throw new Error('DRAFT_BUSY')
      return () => {
        current(captured)
        if (state.pending || workingVersion !== version) throw new Error('STALE_INPUT')
      }
    },
    readChunkFieldInput(unitId: string): ChunkFieldInput {
      if (state.invalidated) return emptyChunkInput()
      let input = chunkFields.get(unitId)
      if (!input) {
        input = emptyChunkInput()
        chunkFields.set(unitId, input)
      }
      return { ...input }
    },
    updateChunkFieldInput(unitId: string, input: ChunkFieldInput): boolean {
      if (state.invalidated || !chunkFields.has(unitId)) return false
      chunkFields.set(unitId, { ...input })
      return true
    },
    readStructureFieldInput(nodeId: string, originalParent: string): StructureFieldInput {
      if (state.invalidated) return emptyStructureInput(originalParent)
      let input = structureFields.get(nodeId)
      if (!input) {
        input = emptyStructureInput(originalParent)
        structureFields.set(nodeId, input)
      }
      return { ...input }
    },
    updateStructureFieldInput(nodeId: string, input: StructureFieldInput): boolean {
      if (state.invalidated || !structureFields.has(nodeId)) return false
      structureFields.set(nodeId, { ...input })
      return true
    },
    readAuxiliaryEditorInput(nodeId: string): AuxiliaryEditorInput {
      const initial: AuxiliaryEditorInput = { open: false, field: 'label' }
      if (state.invalidated) return initial
      const input = auxiliaryEditors.get(nodeId) ?? initial
      auxiliaryEditors.set(nodeId, input)
      return { ...input }
    },
    updateAuxiliaryEditorInput(nodeId: string, input: AuxiliaryEditorInput): boolean {
      if (state.invalidated || !auxiliaryEditors.has(nodeId)) return false
      auxiliaryEditors.set(nodeId, { ...input })
      return true
    },
    readTableFieldInput(key: string, identity: string, initial: TableFieldInput): TableFieldInput {
      if (state.invalidated) return { ...initial }
      let entry = tableFields.get(key)
      if (!entry || entry.identity !== identity) {
        entry = { identity, input: { ...initial } }
        tableFields.set(key, entry)
      }
      return { ...entry.input }
    },
    updateTableFieldInput(key: string, identity: string, input: TableFieldInput): boolean {
      if (state.invalidated || tableFields.get(key)?.identity !== identity) return false
      tableFields.set(key, { identity, input: { ...input } })
      return true
    },
    readOcrRegionInput(key: string, identity: string, initial: OcrRegionFieldInput): OcrRegionFieldInput {
      if (state.invalidated) return structuredClone(initial)
      let entry = ocrRegionFields.get(key)
      if (!entry || entry.identity !== identity) {
        entry = { identity, input: structuredClone(initial) }
        ocrRegionFields.set(key, entry)
      }
      return structuredClone(entry.input)
    },
    updateOcrRegionInput(key: string, identity: string, input: OcrRegionFieldInput): boolean {
      if (state.pending || state.invalidated || ocrRegionFields.get(key)?.identity !== identity) return false
      ocrRegionFields.set(key, { identity, input: structuredClone(input) })
      publish({})
      return true
    },
    readMediaAnnotationInput(key: string, identity: string, initial: MediaAnnotationFieldInput): MediaAnnotationFieldInput {
      if (state.invalidated) return structuredClone(initial)
      let entry = mediaFields.get(key)
      if (!entry || entry.identity !== identity) {
        entry = { identity, input: structuredClone(initial) }
        mediaFields.set(key, entry)
      }
      return structuredClone(entry.input)
    },
    updateMediaAnnotationInput(key: string, identity: string, input: MediaAnnotationFieldInput): boolean {
      if (state.pending || state.invalidated || mediaFields.get(key)?.identity !== identity) return false
      mediaFields.set(key, { identity, input: structuredClone(input) })
      publish({})
      return true
    },
    needsLeaveDecision: () =>
      !state.invalidated &&
      (dirty() ||
        state.patches.length > 0 ||
        !!state.draft?.conflicts.length ||
        !!state.draft?.rebase?.discardedConstraintIds.length ||
        !!state.draft?.rebase?.supersededConstraintIds.length),
    acceptIncoming(view: DraftView | null) {
      if (state.invalidated) return
      if (view && state.draft && view.draftId === state.draft.draftId) {
        if (view.editSequence < state.draft.editSequence) return
        if (view.editSequence === state.draft.editSequence) {
          if (JSON.stringify(view.patches) !== JSON.stringify(saved)) {
            publish({ error: 'DRAFT_CONFLICT', preview: null })
            return
          }
          const previous = state.draft.rebase,
            incoming = view.rebase
          if (previous && (!incoming || incoming.rebaseId !== previous.rebaseId || incoming.currentVersion < previous.currentVersion))
            return
          const metadata = (draft: DraftInfo) => JSON.stringify([draft.validity, draft.conflicts, draft.rebase])
          if (metadata(view) !== metadata(state.draft)) {
            // Decisions can change without editing the draft. Retire any old
            // response while retaining the user's unsaved multi-unit form.
            epoch++
            publish({
              draft: view,
              history: view,
              preview: null,
              pending: false,
              error: view.validity === 'valid' ? null : 'DRAFT_CONFLICT'
            })
          }
          return
        }
      }
      if (state.pending) return
      if (dirty() || (state.draft && !view)) {
        publish({ error: 'DRAFT_CONFLICT', preview: null })
        return
      }
      accept(view)
    },
    invalidate() {
      epoch++
      saved = []
      tableFields.clear()
      chunkFields.clear()
      structureFields.clear()
      auxiliaryEditors.clear()
      ocrRegionFields.clear()
      mediaFields.clear()
      publish({
        draft: null,
        patches: [],
        history: null,
        pending: false,
        preview: null,
        stalePreviewToken: null,
        candidate: null,
        error: 'STALE_INPUT',
        invalidated: true
      })
    },
    replace(match: (patch: HealthPatch) => boolean, patch: HealthPatch | null) {
      if (state.pending || state.invalidated) return
      const old = state.patches.find(match),
        patches = state.patches.filter((value) => !match(value))
      if (patch) patches.push({ ...patch, operationId: old?.operationId ?? patch.operationId })
      workingVersion++
      publish({ patches, error: null, preview: null })
    },
    resetLocal() {
      if (!state.pending && !state.invalidated) {
        workingVersion++
        ocrRegionFields.clear()
        mediaFields.clear()
        publish({ patches: saved, preview: null, error: null })
      }
    },
    save: () => run(persist),
    async discard() {
      return run(async (captured) => {
        if (state.draft)
          await read(captured, () => api.discardDraft({ draftId: state.draft!.draftId, expectedEditSequence: state.draft!.editSequence }))
        ocrRegionFields.clear()
        mediaFields.clear()
        accept(null)
      })
    },
    edit(action: 'undo' | 'redo') {
      return run(async (captured) => {
        if (dirty() || !state.draft) throw new Error('DRAFT_CONFLICT')
        const info = await read(captured, () =>
          api.editDraft({ draftId: state.draft!.draftId, expectedEditSequence: state.draft!.editSequence, action })
        )
        publish({ draft: info, history: null, preview: null })
        return reload(captured)
      })
    },
    preview() {
      return run(async (captured) => {
        const info = await persist(captured)
        if (!info) throw new Error('INVALID_INPUT')
        const preview = await read(captured, () => api.previewChange({ draftId: info.draftId, expectedEditSequence: info.editSequence }))
        publish({ preview })
        return preview
      })
    },
    closePreview() {
      if (!state.pending) publish({ preview: null })
    },
    confirm() {
      return run(async (captured) => {
        const preview = state.preview
        if (!preview || preview.previewToken === state.stalePreviewToken || dirty()) throw new Error('STALE_PREVIEW')
        let key = keys.get(preview.previewToken)
        if (!key) {
          key = 'health-correction-' + crypto.randomUUID()
          keys.set(preview.previewToken, key)
        }
        let candidate: CandidateBuild
        try {
          candidate = await read(captured, () => api.confirmChange({ previewToken: preview.previewToken, idempotencyKey: key! }))
        } catch (cause) {
          // run() clears transient errors. A rejected token stays retired until
          // the user explicitly obtains another preview, even across that reset.
          if (captured === epoch && !state.invalidated && cause instanceof Error && cause.message === 'STALE_PREVIEW')
            publish({ stalePreviewToken: preview.previewToken })
          throw cause
        }
        publish({ candidate, preview: null })
        return candidate
      })
    }
  }
}
export type ParsingDraftOwner = ReturnType<typeof createParsingDraft>
