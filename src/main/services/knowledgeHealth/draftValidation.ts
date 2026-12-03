import { payloadHash } from '../../db/derivedPayloads'
import { isDeepStrictEqual } from 'node:util'
import { createSourceTextMap } from '../../lib/sourceSpans'
import { createLogicalContentLayout } from '../../lib/logicalContent'
import { validateManualBoundaryIntent } from '../parsers/logicalUnits'
import { v7 as uuidv7 } from 'uuid'
import type { HealthPatch } from '@shared/knowledgeHealth'
import {
  SourceLocationSchema,
  sameSource,
  type SourceIR,
  type SourceSpanRef,
  type SemanticUnit,
  type ManualBoundaryConstraint
} from '@shared/ragCore'
import { isRequiredReadRelation } from '../ai/requiredReadRelations'
import { createDraftSourceValues, draftTableText } from './draftSourceValues'
import { authorizeHumanMediaCue, type HumanMediaCueAuthority } from './humanMediaCue'

export { mapPatchSpans } from './patchSpans'

export interface ValidatedDraftPatch {
  patch: HealthPatch
  anchors: SourceSpanRef[]
  affectedUnitIds: string[]
  afterHash: string
  boundaries: ManualBoundaryConstraint[]
  parentEdits?: { unitId: string; parentId: string }[]
  /** Actual pre-operation state derived while validating the complete saved
   * script. This is not a new persisted confirmation or a caller receipt. */
  relationBefore?: SemanticUnit['relations'][number]
  relationEdit?: { action: Extract<HealthPatch, { type: 'relation_edit' }>['edit']['action']; relation: SemanticUnit['relations'][number] }
}

/** Decode the requested editing area, then let the existing public location
 * contract validate A1 syntax/bounds. This transient request is not a native
 * source anchor, and importing the offline parser bundle is unnecessary. */
function requestedSheetArea(region: string, reference: SourceSpanRef['location']) {
  if (reference.kind !== 'sheet') return null
  const match = /^\$?([A-Z]+)\$?([1-9]\d*)(?::\$?([A-Z]+)\$?([1-9]\d*))?$/.exec(region)
  if (!match) return null
  const column = (letters: string) => [...letters].reduce((value, char) => value * 26 + char.charCodeAt(0) - 64, 0),
    parsed = SourceLocationSchema.safeParse({
      ...reference,
      region,
      rowStart: Number(match[2]),
      rowEnd: Number(match[4] ?? match[2]),
      columnStart: column(match[1]),
      columnEnd: column(match[3] ?? match[1])
    })
  return parsed.success && parsed.data.kind === 'sheet' ? parsed.data : null
}

/** Pure validation against the genuine immutable base, never a renderer-supplied IR or grant. */
export function validateDraftPatches(
  ir: SourceIR,
  units: SemanticUnit[],
  patches: HealthPatch[],
  authorize: (span: SourceSpanRef) => void,
  recipeId: string,
  mediaAuthority?: HumanMediaCueAuthority
): ValidatedDraftPatch[] {
  return validatePatches(ir, units, patches, authorize, recipeId, new Map(), mediaAuthority)
}

/** Pure normalized replay, not persistence authority. Only the durable main
 * owner supplies replays after rereading their actual saved source records. */
export function validateInheritedDraftPatches(
  ir: SourceIR,
  units: SemanticUnit[],
  patches: HealthPatch[],
  authorize: (span: SourceSpanRef) => void,
  recipeId: string,
  replays: readonly { patch: HealthPatch; boundaries: ManualBoundaryConstraint[] }[],
  mediaAuthority?: HumanMediaCueAuthority
): ValidatedDraftPatch[] {
  return validatePatches(
    ir,
    units,
    patches,
    authorize,
    recipeId,
    new Map(replays.map((item) => [item.patch.operationId, item])),
    mediaAuthority
  )
}

function validatePatches(
  ir: SourceIR,
  units: SemanticUnit[],
  patches: HealthPatch[],
  authorize: (span: SourceSpanRef) => void,
  recipeId: string,
  replays: ReadonlyMap<string, { patch: HealthPatch; boundaries: ManualBoundaryConstraint[] }>,
  mediaAuthority?: HumanMediaCueAuthority
): ValidatedDraftPatch[] {
  const textMap = createSourceTextMap(ir),
    sourceValues = createDraftSourceValues(
      ir,
      units,
      textMap,
      () => tick(),
      (span) => resolve(span).text
    ),
    nodes = new Map(ir.nodes.map((node) => [node.id, node])),
    revisionId = ir.nodes[0]?.nativeRefs[0].revisionId,
    layout = createLogicalContentLayout(ir, units, revisionId),
    nativeParents = new Map(ir.nodes.map((node) => [node.id, node.parentId] as const)),
    unitParents = new Map(units.map((unit) => [unit.unitId, unit.parent] as const)),
    requiredKinds = new Set(['image', 'table', 'row', 'cell', 'code', 'field', 'media', 'slide', 'message']),
    hardRoles = new Set(['list_item', 'list_container', 'section_header', 'title', 'table_header', 'caption', 'footnote']),
    edits: { start: number; end: number }[] = [],
    tableTextEdits = new Set<string>(),
    enabledStates = new Map(units.map((unit) => [unit.unitId, unit.enabled])),
    exclusive = new Set<string>(),
    hasChildren = new Set(ir.nodes.flatMap((node) => (node.parentId ? [node.parentId] : []))),
    normalizedCache = new Map<string, SourceSpanRef[]>(),
    placements: {
      unitId: string
      parentId: string
      position: Extract<HealthPatch, { type: 'layout_order' | 'structure_move' }>['position']
    }[] = []
  let work = 0,
    currentMediaPatch: HealthPatch | undefined
  const tick = () => {
    if (++work > 4_000_000) throw new Error('INVALID_INPUT')
  }
  const native = (span: SourceSpanRef) => {
    authorize(span)
    const node = nodes.get(span.unitId)
    if (
      !node ||
      span.revisionId !== revisionId ||
      !sameSource(span.rootRef, ir.rootRef) ||
      span.sourceSnapshotHash !== ir.snapshotHash ||
      (span.location.validationStatus !== 'verified' && !currentMediaPatch) ||
      !['exact', 'unit'].includes(span.location.precision)
    )
      throw new Error('INVALID_INPUT')
    if (currentMediaPatch) authorizeHumanMediaCue(mediaAuthority, ir, currentMediaPatch, span)
    const identity = (ref: SourceSpanRef) => JSON.stringify({ ...ref, textRange: undefined })
    if (!node.nativeRefs.some((ref) => identity(span) === identity(ref))) throw new Error('INVALID_INPUT')
    if (span.textRange) {
      try {
        textMap.resolve(span)
      } catch {
        throw new Error('INVALID_INPUT')
      }
    }
    return node
  }
  const resolve = (span: SourceSpanRef) => {
    native(span)
    try {
      return textMap.resolve(span)
    } catch {
      throw new Error('INVALID_INPUT')
    }
  }
  const rawText = (span: SourceSpanRef): string => {
    native(span)
    return sourceValues.text(span)
  }
  const normalized = (unit: SemanticUnit): SourceSpanRef[] => {
    const cached = normalizedCache.get(unit.unitId)
    if (cached) return cached
    const result = (layout.bodies.get(unit.unitId) ?? []).map((part) => ({
      ...part.span,
      textRange: textMap.slice(part.span.unitId, part.start, part.end).span.textRange
    }))
    if (!result.length) throw new Error('INVALID_INPUT')
    normalizedCache.set(unit.unitId, result)
    return result
  }
  const owner = (ref: SourceSpanRef): SemanticUnit => {
    native(ref)
    let selected = layout.byId.get(ref.unitId)
    if (selected) selected = layout.byId.get(layout.owners.get(selected.unitId)!) ?? selected
    if (selected?.projectionRole === 'navigation') selected = undefined
    if (!selected) {
      const range = resolve(ref).span.textRange,
        candidates = new Set<string>()
      for (const unit of units) {
        tick()
        if (unit.projectionRole === 'navigation') continue
        if (
          (layout.bodies.get(unit.unitId) ?? []).some((part) => {
            tick()
            if (part.span.unitId !== ref.unitId) return false
            const source = textMap.slice(part.span.unitId, part.start, part.end).span.textRange!
            return source.start <= range.start && range.end <= source.end
          })
        )
          candidates.add(layout.owners.get(unit.unitId)!)
      }
      if (candidates.size !== 1) throw new Error('INVALID_INPUT')
      selected = layout.byId.get([...candidates][0])
    }
    if (!selected || selected.projectionRole === 'navigation') throw new Error('INVALID_INPUT')
    return selected
  }
  const contentOwners = [
    ...new Set(
      units
        .filter((unit) => unit.projectionRole !== 'navigation' && layout.bodies.get(unit.unitId)!.length)
        .map((unit) => layout.owners.get(unit.unitId)!)
    )
  ]
    .map((id) => layout.byId.get(id)!)
    .sort((a, b) => {
      const aa = normalized(a)[0],
        bb = normalized(b)[0]
      return nodes.get(aa.unitId)!.order - nodes.get(bb.unitId)!.order || aa.textRange!.start - bb.textRange!.start
    })
  const adjacent = (refs: SourceSpanRef[]) => {
    const selected = refs.map(owner),
      indices = selected.map((unit) => contentOwners.indexOf(unit))
    if (
      new Set(selected.map((unit) => unit.unitId)).size !== selected.length ||
      indices.some((index, i) => index < 0 || (i > 0 && index !== indices[i - 1] + 1))
    )
      throw new Error('INVALID_INPUT')
    const left = normalized(selected[0])[0],
      right = normalized(selected.at(-1)!).at(-1)!,
      from = nodes.get(left.unitId)!.order,
      to = nodes.get(right.unitId)!.order
    if (
      ir.nodes.some(
        (node) =>
          node.order > from &&
          node.order < to &&
          (node.kind === 'image' || (node.text === null && !hasChildren.has(node.id) && !selected.some((unit) => unit.unitId === node.id)))
      )
    )
      throw new Error('INVALID_INPUT')
    return selected
  }
  const anchorWithin = (primary: SourceSpanRef, refs: SourceSpanRef[]) => {
    const range = primary.textRange
    if (
      !refs.some(
        (ref) =>
          ref.unitId === primary.unitId &&
          ref.view === primary.view &&
          (!range || !ref.textRange || (ref.textRange.start <= range.start && range.end <= ref.textRange.end))
      )
    )
      throw new Error('INVALID_INPUT')
  }
  const unique = (key: string) => {
    if (exclusive.has(key)) throw new Error('DRAFT_CONFLICT')
    exclusive.add(key)
  }
  const boundary = (
    patch: HealthPatch,
    anchors: SourceSpanRef[],
    intent: ManualBoundaryConstraint['intent']
  ): ManualBoundaryConstraint => ({
    id: uuidv7(),
    operationId: patch.operationId,
    baseRevisionId: patch.baseRevisionId,
    anchors,
    beforeHash: payloadHash(anchors.map((span) => resolve(span).text).join('')),
    intent
  })
  const graph = new Map<string, SemanticUnit['relations'][number]>()
  for (const unit of units)
    for (const edge of unit.relations) {
      const existing = graph.get(edge.id)
      if (existing && JSON.stringify(existing) !== JSON.stringify(edge)) throw new Error('INVALID_INPUT')
      graph.set(edge.id, structuredClone(edge))
    }
  const result = patches.map((patch): ValidatedDraftPatch => {
    currentMediaPatch = ['media_time', 'speaker_reference'].includes(patch.type) ? patch : undefined
    if (currentMediaPatch) authorizeHumanMediaCue(mediaAuthority, ir, patch, patch.anchor)
    // beforeHash binds the primary original anchor. Every other ref is separately
    // checked against this exact immutable snapshot, not against card order.
    const primaryText = rawText(patch.anchor)
    if (payloadHash(primaryText) !== patch.beforeHash) throw new Error('STALE_INPUT')
    const item: ValidatedDraftPatch = {
        patch,
        anchors: [patch.anchor],
        affectedUnitIds: [],
        afterHash: payloadHash(JSON.stringify(patch)),
        boundaries: []
      },
      affect = (refs: SourceSpanRef[]) => {
        item.anchors = refs
        item.affectedUnitIds = [
          ...new Set(
            refs.flatMap((ref) =>
              units
                .filter((unit) =>
                  unit.orderedSpans.some(
                    (span) =>
                      span.unitId === ref.unitId &&
                      span.view === ref.view &&
                      (!span.textRange ||
                        !ref.textRange ||
                        (span.textRange.start < ref.textRange.end && ref.textRange.start < span.textRange.end))
                  )
                )
                .map((unit) => unit.unitId)
            )
          )
        ]
      }
    const replay = replays.get(patch.operationId)
    if (
      replay &&
      replay.boundaries.length &&
      isDeepStrictEqual(replay.patch, patch) &&
      (patch.type === 'chunk_split' ||
        patch.type === 'chunk_boundary' ||
        (patch.type === 'chunk_merge' && patch.structuralDisposition === 'same_structure'))
    ) {
      // The old intent may now lie inside one new content owner. Check exact
      // source ranges and the shared hard-boundary graph, without inventing
      // two different current owners merely to repeat the original UI gesture.
      for (const boundary of replay.boundaries) {
        if (
          boundary.operationId !== patch.operationId ||
          boundary.baseRevisionId !== revisionId ||
          payloadHash(boundary.anchors.map((span) => resolve(span).text).join('')) !== boundary.beforeHash
        )
          throw new Error('STALE_INPUT')
        const intent = boundary.intent
        if (intent.type === 'must_link') intent.spans.forEach((span) => resolve(span))
        else {
          resolve(intent.left)
          resolve(intent.right)
        }
      }
      item.boundaries = structuredClone(replay.boundaries)
      affect([...new Map(replay.boundaries.flatMap((boundary) => boundary.anchors).map((span) => [JSON.stringify(span), span])).values()])
      return item
    }
    switch (patch.type) {
      case 'speaker_reference': {
        const node = native(patch.unitRef),
          media = native(patch.mediaRef),
          location = patch.mediaRef.location
        if (
          ir.formatFamily !== 'media' ||
          node.id !== media.id ||
          patch.anchor.unitId !== node.id ||
          !isDeepStrictEqual(patch.anchor, patch.unitRef) ||
          node.text === null ||
          location.kind !== 'media' ||
          patch.mediaRef.textRange ||
          !isDeepStrictEqual(node.speakerReferenceOverride?.reference ?? null, patch.beforeReference)
        )
          throw new Error('STALE_INPUT')
        unique('speaker-reference:' + node.id)
        affect([patch.unitRef, patch.mediaRef])
        item.afterHash = payloadHash(
          JSON.stringify({
            sourceHash: ir.snapshotHash,
            nativeRange: { startMs: location.startMs, endMs: location.endMs },
            originalSpeakerRef: location.speakerRef ?? null,
            reference: patch.reference
          })
        )
        break
      }
      case 'media_time': {
        const node = native(patch.unitRef),
          media = native(patch.mediaRef),
          location = patch.mediaRef.location
        if (
          ir.formatFamily !== 'media' ||
          node.id !== media.id ||
          patch.anchor.unitId !== node.id ||
          !isDeepStrictEqual(patch.anchor, patch.unitRef) ||
          node.text === null ||
          location.kind !== 'media' ||
          patch.mediaRef.textRange ||
          !isDeepStrictEqual(node.mediaTimeOverride?.range ?? null, patch.beforeRange)
        )
          throw new Error('STALE_INPUT')
        unique('media-time:' + node.id)
        affect([patch.unitRef, patch.mediaRef])
        item.afterHash = payloadHash(
          JSON.stringify({
            sourceHash: ir.snapshotHash,
            nativeRange: { startMs: location.startMs, endMs: location.endMs },
            segmentId: location.segmentId ?? null,
            range: patch.range
          })
        )
        break
      }
      case 'ocr_region': {
        const node = native(patch.unitRef),
          pageNode = native(patch.pageRef),
          location = patch.pageRef.location
        if (
          pageNode.id !== node.id ||
          patch.anchor.unitId !== node.id ||
          !isDeepStrictEqual(patch.anchor, patch.unitRef) ||
          node.text === null ||
          !node.ocrPageFrame ||
          !isDeepStrictEqual(node.ocrPageFrame, patch.frame) ||
          location.kind !== 'page' ||
          location.page !== patch.frame.page ||
          location.rects?.length ||
          !isDeepStrictEqual(node.ocrRegionOverride?.rects ?? null, patch.beforeRects)
        )
          throw new Error('STALE_INPUT')
        unique('ocr-region:' + node.id)
        affect([patch.unitRef, patch.pageRef])
        item.afterHash = payloadHash(JSON.stringify({ frame: patch.frame, rects: patch.rects }))
        break
      }
      case 'text_correct': {
        const target = resolve(patch.targetSpan),
          primary = resolve(patch.anchor)
        if (JSON.stringify(primary.span) !== JSON.stringify(target.span)) throw new Error('INVALID_INPUT')
        const node = nodes.get(patch.targetSpan.unitId)!
        if (node.cell) {
          if (exclusive.has('cell:' + node.id + ':text')) throw new Error('DRAFT_CONFLICT')
          // The unit annotation has its own typed edit. Treating it as cell
          // text would duplicate/erase the independently stored unit field.
          const map = ir.sourceMaps.find((map) => map.nativeSpan.unitId === node.id)!
          if (target.span.textRange.end - map.canonicalStart > [...draftTableText(node)].length) throw new Error('INVALID_INPUT')
          tableTextEdits.add(node.id)
        }
        if (edits.some((range) => target.span.textRange.start < range.end && range.start < target.span.textRange.end))
          throw new Error('DRAFT_CONFLICT')
        edits.push(target.span.textRange)
        affect([target.span])
        item.afterHash = payloadHash(patch.replacementText)
        break
      }
      case 'layout_order':
      case 'structure_move': {
        const unit = native(patch.unitRef),
          parent = native(patch.targetParentRef)
        let ancestor: string | null = patch.anchor.unitId
        while (ancestor && ancestor !== unit.id) {
          tick()
          ancestor = nodes.get(ancestor)?.parentId ?? null
        }
        if (!ancestor || unit.id === parent.id || (parent.text !== null && !hasChildren.has(parent.id))) throw new Error('INVALID_INPUT')
        unique('move:' + unit.id)
        if ('adjacentRef' in patch.position) {
          const neighbor = native(patch.position.adjacentRef)
          if (neighbor.id === unit.id) throw new Error('INVALID_INPUT')
        }
        if (patch.type === 'layout_order' && nativeParents.get(unit.id) !== parent.id) throw new Error('INVALID_INPUT')
        nativeParents.set(unit.id, parent.id)
        if (unitParents.has(unit.id)) unitParents.set(unit.id, parent.id)
        placements.push({ unitId: unit.id, parentId: parent.id, position: patch.position })
        affect([patch.unitRef, patch.targetParentRef, patch.anchor])
        break
      }
      case 'chunk_split': {
        const unit = owner(patch.semanticUnitRef),
          spans = normalized(unit),
          point = patch.splitAnchor.location
        anchorWithin(patch.anchor, spans)
        authorize(patch.splitAnchor)
        if (
          !['paragraph', 'section', 'native_block', 'record'].includes(unit.kind) ||
          (unit.kind === 'record' && ir.formatFamily !== 'native') ||
          point.kind !== 'text' ||
          point.start !== point.end ||
          patch.splitAnchor.textRange ||
          patch.splitAnchor.unitId !== patch.anchor.unitId
        )
          throw new Error('INVALID_INPUT')
        const full = spans.find(
          (span) => span.unitId === patch.splitAnchor.unitId && span.textRange!.start < point.start && point.start < span.textRange!.end
        )
        if (!full) throw new Error('INVALID_INPUT')
        let ancestor = nodes.get(full.unitId)
        while (ancestor) {
          tick()
          if (requiredKinds.has(ancestor.kind) || hardRoles.has(ancestor.document?.role ?? '')) throw new Error('INVALID_INPUT')
          ancestor = ancestor.parentId ? nodes.get(ancestor.parentId) : undefined
        }
        const map = ir.sourceMaps.find((map) => map.nativeSpan.unitId === full.unitId)!,
          range = full.textRange!,
          left = textMap.slice(full.unitId, range.start - map.canonicalStart, point.start - map.canonicalStart).span,
          right = textMap.slice(full.unitId, point.start - map.canonicalStart, range.end - map.canonicalStart).span
        item.boundaries = [boundary(patch, spans, { type: 'must_separate', left, right })]
        affect(spans)
        break
      }
      case 'chunk_merge': {
        const selected = adjacent(patch.semanticUnitRefs),
          spans = selected.flatMap(normalized)
        anchorWithin(patch.anchor, spans)
        // Explicit parenting preserves source roles: a list item/title/caption
        // does not become prose merely by naming the surrounding document.
        const roleScopes = selected.map((unit) => {
          const roles = new Set<string>()
          for (const span of normalized(unit)) {
            let node = nodes.get(span.unitId)
            while (node) {
              tick()
              if (hardRoles.has(node.document?.role ?? '')) roles.add(node.id)
              node = node.parentId ? nodes.get(node.parentId) : undefined
            }
          }
          return [...roles].sort().join(',')
        })
        if (roleScopes.some((scope) => scope !== roleScopes[0])) throw new Error('INVALID_INPUT')
        if (patch.structuralDisposition === 'same_structure') {
          if (
            selected.some(
              (unit) =>
                unit.parent !== selected[0].parent ||
                (unit.kind !== selected[0].kind && !['paragraph', 'section', 'native_block'].includes(unit.kind))
            )
          )
            throw new Error('INVALID_INPUT')
        } else {
          const parent = native(patch.targetParentRef!)
          if (parent.text !== null && !hasChildren.has(parent.id)) throw new Error('INVALID_INPUT')
          item.parentEdits = selected.map((unit) => ({ unitId: unit.unitId, parentId: parent.id }))
          for (const unit of selected) {
            unitParents.set(unit.unitId, parent.id)
            if (nativeParents.has(unit.unitId)) nativeParents.set(unit.unitId, parent.id)
          }
        }
        item.boundaries = [boundary(patch, spans, { type: 'must_link', spans })]
        affect(spans)
        break
      }
      case 'chunk_boundary': {
        const selected = adjacent(patch.unitRefs),
          current = selected.flatMap(normalized),
          spans = patch.newSpanSet.map((span) => resolve(span).span)
        anchorWithin(patch.anchor, current)
        const union = (refs: SourceSpanRef[]) => {
          const sorted = refs
              .map((ref) => ({ unitId: ref.unitId, view: ref.view, ...resolve(ref).span.textRange }))
              .sort((a, b) => a.start - b.start || a.end - b.end),
            merged: typeof sorted = []
          for (const range of sorted) {
            const last = merged.at(-1)
            if (last && range.start < last.end) throw new Error('INVALID_INPUT')
            if (last && last.unitId === range.unitId && last.view === range.view && last.end === range.start) last.end = range.end
            else merged.push({ ...range, rangeHash: '' })
          }
          return merged.map(({ rangeHash: _hash, ...range }) => range)
        }
        if (
          JSON.stringify(union(current)) !== JSON.stringify(union(spans)) ||
          spans.some((span, index) => index > 0 && spans[index - 1].textRange!.end > span.textRange!.start)
        )
          throw new Error('INVALID_INPUT')
        const groups = patch.newUnitSpanSets?.map((group) => group.map((span) => resolve(span).span)) ?? spans.map((span) => [span])
        for (const group of groups)
          if (group.length > 1) item.boundaries.push(boundary(patch, current, { type: 'must_link', spans: group }))
        for (let i = 1; i < groups.length; i++)
          item.boundaries.push(boundary(patch, current, { type: 'must_separate', left: groups[i - 1].at(-1)!, right: groups[i][0] }))
        affect(current)
        break
      }
      case 'chunk_toggle': {
        const unit = owner(patch.semanticUnitRef)
        unique('enabled:' + unit.unitId)
        enabledStates.set(unit.unitId, patch.enabled)
        affect(normalized(unit))
        anchorWithin(patch.anchor, item.anchors)
        break
      }
      case 'aux_edit': {
        const node = native(patch.unitRef)
        unique('aux:' + node.id + ':' + patch.field)
        affect([patch.unitRef])
        if (node.id !== patch.anchor.unitId) anchorWithin(patch.anchor, normalized(owner(patch.unitRef)))
        item.afterHash = payloadHash(patch.value)
        break
      }
      case 'relation_edit': {
        const edit = patch.edit
        native(edit.from)
        native(edit.to)
        if (edit.from.unitId === edit.to.unitId) throw new Error('INVALID_INPUT')
        if (JSON.stringify(patch.anchor) !== JSON.stringify(edit.from)) throw new Error('INVALID_INPUT')
        const edgeId = edit.action === 'add' ? patch.operationId : edit.edgeId,
          existing = graph.get(edgeId)
        if (edit.action === 'add' ? !!existing : !existing) throw new Error('INVALID_INPUT')
        if (edit.action !== 'add' && existing!.version !== edit.expectedVersion) throw new Error('DRAFT_CONFLICT')
        if (edit.action === 'remove' || edit.action === 'confirm') {
          if (
            existing!.type !== edit.relationType ||
            JSON.stringify(existing!.from) !== JSON.stringify(edit.from) ||
            JSON.stringify(existing!.to) !== JSON.stringify(edit.to)
          )
            throw new Error('INVALID_INPUT')
        }
        if (existing) item.relationBefore = structuredClone(existing)
        const relation: SemanticUnit['relations'][number] = {
          id: edgeId,
          from: edit.from,
          to: edit.to,
          type: edit.relationType,
          basis: 'human',
          validationState: 'confirmed',
          version: (existing?.version ?? 0) + 1
        }
        if (!Number.isSafeInteger(relation.version)) throw new Error('DRAFT_CONFLICT')
        item.relationEdit = { action: edit.action, relation }
        item.afterHash = payloadHash(JSON.stringify(item.relationEdit))
        if (edit.action === 'remove') graph.delete(edgeId)
        else graph.set(edgeId, relation)
        affect([edit.from, edit.to])
        break
      }
      case 'table_correct': {
        if (ir.formatFamily !== 'table') throw new Error('INVALID_INPUT')
        const region = requestedSheetArea(patch.region, patch.cellRefs[0].location),
          selected = new Set<string>()
        if (!region) throw new Error('INVALID_INPUT')
        const refs = patch.cellRefs.map((ref) => {
          const node = native(ref),
            location = ref.location
          if (
            !node.cell ||
            location.kind !== 'sheet' ||
            location.sheetId !== patch.sheetId ||
            selected.has(node.id) ||
            location.rowStart < region.rowStart ||
            location.rowEnd > region.rowEnd ||
            location.columnStart < region.columnStart ||
            location.columnEnd > region.columnEnd
          )
            throw new Error('INVALID_INPUT')
          selected.add(node.id)
          if (patch.field === 'text' && tableTextEdits.has(node.id)) throw new Error('DRAFT_CONFLICT')
          unique('cell:' + node.id + ':' + patch.field)
          const machine = sourceValues.table(ref, patch.field)
          if (machine !== patch.machineValue) throw new Error('STALE_INPUT')
          const human = patch.humanValue
          if (
            (patch.field === 'header' && typeof human !== 'boolean') ||
            (patch.field === 'text' && typeof human !== 'string') ||
            (['display', 'declared_unit'].includes(patch.field) && human !== null && typeof human !== 'string')
          )
            throw new Error('INVALID_INPUT')
          return ref
        })
        anchorWithin(patch.anchor, refs)
        affect(refs)
        item.afterHash = payloadHash(JSON.stringify(patch.humanValue))
        break
      }
    }
    currentMediaPatch = undefined
    return item
  })
  const validateParentChains = (ids: Iterable<string>, parentOf: (id: string) => string | null | undefined) => {
    const complete = new Set<string>()
    for (const id of ids) {
      const seen = new Set<string>()
      let current: string | null = id
      while (current !== null && !complete.has(current)) {
        tick()
        const parent = parentOf(current)
        if (parent === undefined || seen.has(current)) throw new Error('INVALID_INPUT')
        seen.add(current)
        current = parent
      }
      for (const visited of seen) complete.add(visited)
    }
  }
  // A native block and its projected chunk can share an ID and have different parents.
  validateParentChains(nativeParents.keys(), (id) => nativeParents.get(id))
  validateParentChains(unitParents.keys(), (id) => (unitParents.has(id) ? unitParents.get(id) : nativeParents.get(id)))
  const assertAcyclic = (edges: ReadonlyMap<string, readonly string[]>) => {
    const colors = new Map<string, number>()
    for (const root of edges.keys()) {
      if (colors.get(root) === 2) continue
      const pending: { id: string; done: boolean }[] = [{ id: root, done: false }]
      while (pending.length) {
        tick()
        const { id, done } = pending.pop()!
        if (done) {
          colors.set(id, 2)
          continue
        }
        if (colors.get(id) === 1) throw new Error('INVALID_INPUT')
        if (colors.get(id) === 2) continue
        colors.set(id, 1)
        pending.push({ id, done: true })
        for (const next of edges.get(id) ?? []) pending.push({ id: next, done: false })
      }
    }
  }
  const orderEdges = new Map<string, string[]>(),
    addOrder = (from: string, to: string) => {
      const list = orderEdges.get(from) ?? []
      list.push(to)
      orderEdges.set(from, list)
    }
  for (const placement of placements) {
    if ('adjacentRef' in placement.position) {
      const neighbor = placement.position.adjacentRef.unitId
      if (nativeParents.get(neighbor) !== placement.parentId) throw new Error('INVALID_INPUT')
      if (placement.position.type === 'before') addOrder(placement.unitId, neighbor)
      else addOrder(neighbor, placement.unitId)
    } else
      for (const [id, parent] of nativeParents) {
        tick()
        if (parent === placement.parentId && id !== placement.unitId) {
          if (placement.position.type === 'first') addOrder(placement.unitId, id)
          else addOrder(id, placement.unitId)
        }
      }
  }
  assertAcyclic(orderEdges)
  const links = new Map<string, string[]>()
  for (const edge of graph.values())
    if (isRequiredReadRelation(edge.type) && ['verified', 'confirmed'].includes(edge.validationState)) {
      native(edge.from)
      native(edge.to)
      const next = links.get(edge.from.unitId) ?? []
      next.push(edge.to.unitId)
      links.set(edge.from.unitId, next)
    }
  assertAcyclic(links)
  const all = result.flatMap((item) => item.boundaries)
  const boundaryOwners = new Set<string>()
  for (const item of all) {
    const refs = item.intent.type === 'must_link' ? item.intent.spans : [item.intent.left, item.intent.right],
      owners = refs.map((span) => owner(span).unitId)
    owners.forEach((id) => boundaryOwners.add(id))
    if (item.intent.type === 'must_link' && new Set(owners.map((id) => enabledStates.get(id))).size > 1) throw new Error('DRAFT_CONFLICT')
  }
  if (result.reduce((count, item) => count + Math.max(1, item.boundaries.length), 0) > 200) throw new Error('INVALID_INPUT')
  for (const split of all)
    if (split.intent.type === 'must_separate')
      for (const link of all)
        if (link.intent.type === 'must_link') {
          const at = resolve(split.intent.left).span.textRange.end,
            ranges = link.intent.spans.map((span) => resolve(span).span.textRange)
          if (ranges[0].start < at && at < ranges.at(-1)!.end) throw new Error('DRAFT_CONFLICT')
        }
  if (all.length) {
    // Apply explicit hierarchy disposition only to a transient validation view.
    // Source bytes, native identities and immutable stored base remain untouched.
    const adjustedIR = { ...ir, nodes: ir.nodes.map((node) => ({ ...node, parentId: nativeParents.get(node.id)! })) },
      adjustedUnits = units.map((unit) => ({
        ...unit,
        // Boundaries describe source structure even when its final chunks are
        // explicitly disabled. Activation is applied after the complete plan.
        enabled: boundaryOwners.has(unit.unitId) ? true : unit.enabled,
        parent: unitParents.get(unit.unitId)!,
        children: units.filter((child) => unitParents.get(child.unitId) === unit.unitId).map((child) => child.unitId)
      })),
      conflicts = validateManualBoundaryIntent({
        sourceIR: adjustedIR,
        semanticUnits: adjustedUnits,
        recipeId,
        revisionId,
        constraints: all
      })
    if (conflicts.length)
      throw new Error(
        conflicts.some((conflict) => conflict.reasonCode === 'MANUAL_BOUNDARY_CONTRADICTION') ? 'DRAFT_CONFLICT' : 'INVALID_INPUT'
      )
  }
  return result
}
