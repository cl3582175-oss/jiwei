import { v7 as uuidv7 } from 'uuid'
import { performance } from 'node:perf_hooks'
import {
  SourceIRSchema,
  SemanticUnitSchema,
  type SourceIR,
  type SemanticUnit,
  type SourceSpanRef,
  type ManualBoundaryConstraint
} from '@shared/ragCore'
import type { HealthPatch } from '@shared/knowledgeHealth'
import { payloadHash } from '../../db/derivedPayloads'
import { createLogicalContentLayout } from '../../lib/logicalContent'
import { createSourceTextMap } from '../../lib/sourceSpans'
import { collectNativeCellFields } from '../../lib/nativeCellFields'
import { deriveLogicalUnits } from '../parsers/logicalUnits'
import { spreadsheetRange } from '../parsers/ooxml'
import { validateInheritedDraftPatches } from './draftValidation'
import type { SavedDraftConstraint, RebaseRevision } from './drafts'
import { draftTableText } from './draftSourceValues'
import { createDraftAuxiliaryBudget } from './draftChangeLimits'
import { authorizeHumanMediaCue, type HumanMediaCueAuthority } from './humanMediaCue'

export type DraftMaterialization = {
  revisionId: string
  sourceIR: SourceIR
  units: SemanticUnit[]
  constraintIds: string[]
  changedUnitIds: string[]
  unencodedSpans: SourceSpanRef[]
}
type Edit = { start: number; end: number; replacement: string }
const normalize = (text: string) => text.replace(/\r\n?/g, '\n')

/** Stable topological order keeps every unrelated native sibling in its
 * original order. Positions constrain the final tree, not patch execution order. */
function orderedNodes(ir: SourceIR, patches: readonly HealthPatch[], parentEdits: readonly { unitId: string; parentId: string }[]) {
  const nodes = new Map(ir.nodes.map((node) => [node.id, structuredClone(node)])),
    moves = patches.filter(
      (patch): patch is Extract<HealthPatch, { type: 'layout_order' | 'structure_move' }> =>
        patch.type === 'layout_order' || patch.type === 'structure_move'
    )
  for (const move of moves) nodes.get(move.unitRef.unitId)!.parentId = move.targetParentRef.unitId
  for (const edit of parentEdits) {
    const node = nodes.get(edit.unitId)
    if (node) node.parentId = edit.parentId
  }
  const children = new Map<string | null, string[]>()
  for (const node of nodes.values()) {
    const list = children.get(node.parentId) ?? []
    list.push(node.id)
    children.set(node.parentId, list)
  }
  let work = 0
  const result: SourceIR['nodes'] = [],
    pending = [...(children.get(null) ?? [])].sort((a, b) => nodes.get(b)!.order - nodes.get(a)!.order)
  const order = (parent: string) => {
    const ids = children.get(parent) ?? [],
      edges = new Map(ids.map((id) => [id, new Set<string>()])),
      degree = new Map(ids.map((id) => [id, 0]))
    const link = (from: string, to: string) => {
      if (++work > 4_000_000 || !edges.has(from) || !edges.has(to) || from === to) throw new Error('DRAFT_CONFLICT')
      if (!edges.get(from)!.has(to)) {
        edges.get(from)!.add(to)
        degree.set(to, degree.get(to)! + 1)
      }
    }
    for (const move of moves.filter((move) => move.targetParentRef.unitId === parent)) {
      const id = move.unitRef.unitId
      if ('adjacentRef' in move.position) {
        if (move.position.type === 'before') link(id, move.position.adjacentRef.unitId)
        else link(move.position.adjacentRef.unitId, id)
      } else
        for (const other of ids)
          if (other !== id) {
            if (move.position.type === 'first') link(id, other)
            else link(other, id)
          }
    }
    const heap: string[] = [],
      rank = (id: string) => nodes.get(id)!.order
    const push = (id: string) => {
      heap.push(id)
      let at = heap.length - 1
      while (at) {
        const p = (at - 1) >>> 1
        if (rank(heap[p]) <= rank(id)) break
        heap[at] = heap[p]
        at = p
      }
      heap[at] = id
    }
    const pop = () => {
      const first = heap[0],
        last = heap.pop()!
      if (heap.length) {
        let at = 0
        while (at * 2 + 1 < heap.length) {
          let child = at * 2 + 1
          if (child + 1 < heap.length && rank(heap[child + 1]) < rank(heap[child])) child++
          if (rank(last) <= rank(heap[child])) break
          heap[at] = heap[child]
          at = child
        }
        heap[at] = last
      }
      return first
    }
    ids.filter((id) => !degree.get(id)).forEach(push)
    const sorted: string[] = []
    while (heap.length) {
      const id = pop()
      sorted.push(id)
      for (const next of edges.get(id)!) {
        const left = degree.get(next)! - 1
        degree.set(next, left)
        if (!left) push(next)
      }
    }
    if (sorted.length !== ids.length) throw new Error('DRAFT_CONFLICT')
    return sorted
  }
  while (pending.length) {
    const id = pending.pop()!,
      node = nodes.get(id)!
    result.push({ ...node, order: result.length })
    const descendants = order(id)
    for (let i = descendants.length - 1; i >= 0; i--) pending.push(descendants[i])
  }
  if (result.length !== nodes.size) throw new Error('DRAFT_CONFLICT')
  return result
}

/** Pure whole-draft materialization. Its input is not a permission or queue
 * capability: the durable draft owner obtains/validates every stored constraint. */
export async function materializeDraft(
  base: RebaseRevision,
  patches: HealthPatch[],
  constraints: SavedDraftConstraint[],
  session: { assertCurrent(): void; authorize(span: SourceSpanRef): void; mediaAuthority?: HumanMediaCueAuthority },
  revisionId = uuidv7()
): Promise<DraftMaterialization> {
  session.assertCurrent()
  let yieldedAt = performance.now()
  const cooperate = async () => {
    if (performance.now() - yieldedAt < 8) return
    await new Promise<void>((resolve) => setImmediate(resolve))
    session.assertCurrent()
    yieldedAt = performance.now()
  }
  const ir = base.revision.sourceIR!,
    oldUnits = base.revision.units.map((item) => item.unit),
    oldLayout = createLogicalContentLayout(ir, oldUnits, base.revision.revision.id),
    textMap = oldLayout.textMap,
    oldMaps = new Map(ir.sourceMaps.map((map) => [map.nativeSpan.unitId, map])),
    oldNodes = oldLayout.nodes,
    byOperation = new Map<string, SavedDraftConstraint[]>()
  for (const constraint of constraints) {
    const list = byOperation.get(constraint.patch.operationId) ?? []
    list.push(constraint)
    byOperation.set(constraint.patch.operationId, list)
  }
  const validated = validateInheritedDraftPatches(
    ir,
    oldUnits,
    patches,
    session.authorize,
    base.row.recipe_id,
    [...byOperation].map(([, values]) => ({ patch: values[0].patch, boundaries: values.flatMap((item) => item.boundaries) })),
    session.mediaAuthority
  )
  const parentEdits = validated.flatMap((item) => item.parentEdits ?? []),
    boundaryOwners = new Set(
      validated
        .filter((item) => item.boundaries.length)
        .flatMap((item) => item.affectedUnitIds)
        .map((id) => oldLayout.owners.get(id)!)
    ),
    enabledStates = new Map<string, boolean>(),
    edits = new Map<string, Edit[]>(),
    tableTextEdits = new Map<string, Edit[]>(),
    tableFields = new Map<string, Set<Extract<HealthPatch, { type: 'table_correct' }>['field']>>(),
    unavailable = new Set<string>(),
    nodes = orderedNodes(ir, patches, parentEdits),
    nodeById = new Map(nodes.map((node) => [node.id, node]))
  const addEdit = (id: string, edit: Edit) => {
    const values = edits.get(id) ?? []
    if (values.some((old) => edit.start < old.end && old.start < edit.end)) throw new Error('DRAFT_CONFLICT')
    values.push(edit)
    edits.set(id, values)
  }
  for (const patch of patches) {
    await cooperate()
    if (patch.type === 'media_time') {
      const node = nodeById.get(patch.unitRef.unitId)!,
        source = byOperation.get(patch.operationId)![0],
        location = patch.mediaRef.location
      if (location.kind !== 'media') throw new Error('DRAFT_CONFLICT')
      if (patch.range === null) delete node.mediaTimeOverride
      else
        node.mediaTimeOverride = {
          origin: 'human',
          range: structuredClone(patch.range),
          nativeRange: { startMs: location.startMs, endMs: location.endMs },
          segmentId: location.segmentId ?? null,
          sourceHash: ir.snapshotHash,
          authorRef: source.provenance?.originalAuthor ?? source.author,
          revisionId,
          constraintRef: source.constraintId,
          cueHash: authorizeHumanMediaCue(session.mediaAuthority, ir, patch, patch.mediaRef).cueHash
        }
    } else if (patch.type === 'speaker_reference') {
      const node = nodeById.get(patch.unitRef.unitId)!,
        source = byOperation.get(patch.operationId)![0],
        cue = authorizeHumanMediaCue(session.mediaAuthority, ir, patch, patch.mediaRef)
      if (patch.reference === null) delete node.speakerReferenceOverride
      else
        node.speakerReferenceOverride = {
          origin: 'human',
          reference: structuredClone(patch.reference),
          nativeRange: cue.nativeRange,
          originalSpeakerRef: cue.originalSpeakerRef,
          sourceHash: ir.snapshotHash,
          cueHash: cue.cueHash,
          authorRef: source.provenance?.originalAuthor ?? source.author,
          revisionId,
          constraintRef: source.constraintId
        }
    } else if (patch.type === 'ocr_region') {
      const node = nodeById.get(patch.unitRef.unitId)!,
        source = byOperation.get(patch.operationId)![0]
      if (patch.rects === null) delete node.ocrRegionOverride
      else
        node.ocrRegionOverride = {
          origin: 'human',
          rects: structuredClone(patch.rects),
          frame: structuredClone(patch.frame),
          authorRef: source.provenance?.originalAuthor ?? source.author,
          revisionId,
          constraintRef: source.constraintId
        }
    } else if (patch.type === 'text_correct') {
      const target = textMap.resolve(patch.targetSpan),
        map = oldMaps.get(patch.targetSpan.unitId)!,
        edit = {
          start: target.span.textRange.start - map.canonicalStart,
          end: target.span.textRange.end - map.canonicalStart,
          replacement: normalize(patch.replacementText)
        }
      if (nodeById.get(patch.targetSpan.unitId)?.cell) {
        const values = tableTextEdits.get(patch.targetSpan.unitId) ?? []
        values.push(edit)
        tableTextEdits.set(patch.targetSpan.unitId, values)
        continue
      }
      addEdit(patch.targetSpan.unitId, edit)
      const parts = oldLayout.partsFor([patch.targetSpan]),
        position = parts.length === 1 ? oldLayout.coordinates(parts[0]) : null
      // CST aliases denote the same original bytes. Rewrite every enclosing
      // alias; a child swallowed by a replacement has no invented new syntax.
      if (position?.key.startsWith('code:'))
        for (const node of ir.nodes) {
          if (node.id === patch.targetSpan.unitId || node.text === null) continue
          const native = oldLayout.nativeCoordinates.get(node.id)
          if (!native) continue
          const location = node.nativeRefs.find((span) => span.location.kind === 'code')!.location
          if (location.kind !== 'code' || location.byteStart >= position.end || location.byteEnd <= position.start) continue
          const start = native.byteToPoint.get(position.start),
            end = native.byteToPoint.get(position.end)
          if (start === undefined || end === undefined) unavailable.add(node.id)
          else addEdit(node.id, { start, end, replacement: edit.replacement })
        }
    } else if (patch.type === 'table_correct') {
      for (const span of patch.cellRefs) {
        const node = nodeById.get(span.unitId)!,
          cell = node.cell!
        const fields = tableFields.get(node.id) ?? new Set()
        fields.add(patch.field)
        tableFields.set(node.id, fields)
        switch (patch.field) {
          case 'text':
            cell.textOverride = normalize(String(patch.humanValue))
            break
          case 'cached_value':
            cell.cachedValue = patch.humanValue
            cell.cacheState = patch.humanValue === null ? 'missing' : 'present'
            break
          case 'display':
            cell.display = patch.humanValue as string | null
            break
          case 'declared_unit':
            cell.declaredUnit = patch.humanValue as string | null
            cell.unitProvenance = { ...cell.unitProvenance, origin: 'human_correction' }
            break
          case 'header':
            cell.headerOverride = patch.humanValue as boolean
            break
        }
      }
    }
  }
  for (const id of new Set([...tableFields.keys(), ...tableTextEdits.keys()])) {
    const fields = tableFields.get(id) ?? new Set(),
      textEdits = tableTextEdits.get(id) ?? []
    tableFields.set(id, fields)
    const node = nodeById.get(id)!,
      cell = node.cell!
    if (textEdits.length) {
      let chars = [...draftTableText(oldNodes.get(id)!)]
      for (const edit of [...textEdits].sort((a, b) => b.start - a.start))
        chars = chars.slice(0, edit.start).concat([...edit.replacement], chars.slice(edit.end))
      cell.textOverride = chars.join('')
      fields.add('text')
    }
    // A changed human cache cannot keep a stale machine display. This does not
    // calculate a formula; its original expression/bytes remain in the parent.
    if (fields.has('cached_value')) {
      if (!fields.has('display')) cell.display = null
      if (!fields.has('text')) delete cell.textOverride
    }
    if (fields.has('text') || fields.has('cached_value') || fields.has('display') || fields.has('declared_unit')) {
      const value = cell.textOverride ?? cell.display ?? (cell.cachedValue === null ? '' : String(cell.cachedValue)),
        replacement = value + (cell.declaredUnit ? `\n[声明单位: ${cell.declaredUnit}]` : '')
      addEdit(id, { start: 0, end: oldMaps.has(id) ? textMap.length(id) : 0, replacement: normalize(replacement) })
    }
  }
  const newMaps = new Map<string, SourceIR['sourceMaps'][number]>(),
    texts = new Map<string, string>(),
    characters = new Map<string, string[]>()
  let cp = 0,
    utf8 = 0,
    utf16 = 0
  for (const node of nodes) {
    await cooperate()
    if (unavailable.has(node.id)) {
      node.text = null
      continue
    }
    if (node.text === null && !edits.has(node.id)) continue
    let chars = [...(!node.text ? '' : textMap.resolve(oldNodes.get(node.id)!.nativeRefs[0]).text)]
    for (const edit of [...(edits.get(node.id) ?? [])].sort((a, b) => b.start - a.start))
      chars = chars.slice(0, edit.start).concat([...edit.replacement], chars.slice(edit.end))
    node.text = chars.join('')
    texts.set(node.id, node.text)
    characters.set(node.id, chars)
    const map = {
      nativeSpan: node.nativeRefs[0],
      canonicalStart: cp,
      canonicalEnd: cp + chars.length,
      utf8Start: utf8,
      utf8End: utf8 + Buffer.byteLength(node.text),
      utf16Start: utf16,
      utf16End: utf16 + node.text.length,
      newlineNormalization: 'none' as const
    }
    newMaps.set(node.id, map)
    cp = map.canonicalEnd
    utf8 = map.utf8End
    utf16 = map.utf16End
  }
  const point = (id: string, at: number) => {
    let delta = 0
    for (const edit of [...(edits.get(id) ?? [])].sort((a, b) => a.start - b.start)) {
      if (at > edit.start && at < edit.end) throw new Error('DRAFT_CONFLICT')
      if (at >= edit.end) delta += [...edit.replacement].length - (edit.end - edit.start)
    }
    return at + delta
  }
  const remap = (span: SourceSpanRef, allowEmpty = true): SourceSpanRef => {
    const location = {
        ...span.location,
        revisionId,
        ...(unavailable.has(span.unitId) ? { validationStatus: 'unverified' as const, precision: 'unit' as const } : {})
      },
      next: SourceSpanRef = { ...span, revisionId, view: 'corrected', location }
    if (span.textRange) {
      const old = oldMaps.get(span.unitId),
        current = newMaps.get(span.unitId)
      if (!old) throw new Error('NO_PAYLOAD')
      if (!current) {
        if (!allowEmpty) throw new Error('DRAFT_CONFLICT')
        delete next.textRange
        return next
      }
      const start = point(span.unitId, span.textRange.start - old.canonicalStart),
        end = point(span.unitId, span.textRange.end - old.canonicalStart),
        text = characters.get(span.unitId)!.slice(start, end).join('')
      if (!text) {
        if (!allowEmpty) throw new Error('DRAFT_CONFLICT')
        delete next.textRange
      } else next.textRange = { start: current.canonicalStart + start, end: current.canonicalStart + end, rangeHash: payloadHash(text) }
    }
    return next
  }
  for (const node of nodes) {
    node.nativeRefs = node.nativeRefs.map((span) => remap(span))
    if (node.ocrRegionOverride) node.ocrRegionOverride.revisionId = revisionId
    if (node.mediaTimeOverride) node.mediaTimeOverride.revisionId = revisionId
    if (node.speakerReferenceOverride) node.speakerReferenceOverride.revisionId = revisionId
  }
  for (const map of newMaps.values()) map.nativeSpan = remap(map.nativeSpan)
  const removed = new Set([...edits.keys()].filter((id) => texts.get(id) === '')),
    resolved = new Set([...tableFields.keys()].filter((id) => !!texts.get(id))),
    inventory = ir.contentInventory,
    part = (value: typeof inventory.represented) => ({ ...value, spans: value.spans.map((span) => remap(span)) }),
    corrected = SourceIRSchema.parse({
      ...ir,
      nodes,
      sourceMaps: [...newMaps.values()],
      contentInventory: {
        ...inventory,
        expected:
          inventory.expected.state === 'known'
            ? { ...inventory.expected, value: inventory.expected.value.map((span) => remap(span)) }
            : inventory.expected,
        represented: {
          ...inventory.represented,
          spans: [
            ...inventory.represented.spans
              .filter((span) => !removed.has(span.unitId) && !unavailable.has(span.unitId))
              .map((span) => remap(span)),
            ...inventory.unavailable.spans.filter((span) => resolved.has(span.unitId)).map((span) => remap(span))
          ]
        },
        lexicalIndexed: { spans: [] },
        vectorIndexed: { spans: [] },
        vectorFieldCoverage: undefined,
        explicitlyExcluded: {
          ...part(inventory.explicitlyExcluded),
          spans: [
            ...inventory.explicitlyExcluded.spans.map((span) => remap(span)),
            ...[...removed].flatMap((id) => nodeById.get(id)!.nativeRefs)
          ],
          ...(removed.size ? { reasonCode: 'HUMAN_TEXT_REMOVAL' } : {})
        },
        unavailable: {
          ...inventory.unavailable,
          spans: [
            ...inventory.unavailable.spans.filter((span) => !resolved.has(span.unitId)).map((span) => remap(span)),
            ...[...unavailable].flatMap((id) => nodeById.get(id)!.nativeRefs)
          ],
          ...(unavailable.size ? { reasonCode: 'HUMAN_CODE_STRUCTURE_UNVERIFIED' } : {})
        },
        unknown: part(inventory.unknown)
      },
      issues: [
        ...ir.issues.map((issue) => ({ ...issue, spans: issue.spans.map((span) => remap(span)) })),
        ...(unavailable.size
          ? [
              {
                code: 'HUMAN_CODE_STRUCTURE_UNVERIFIED',
                spans: [...unavailable].flatMap((id) => nodeById.get(id)!.nativeRefs),
                severity: 'warning'
              }
            ]
          : [])
      ],
      ...(unavailable.size
        ? { capabilities: { ...ir.capabilities, parse: { status: 'partial', reasonCode: 'HUMAN_CODE_STRUCTURE_UNVERIFIED' } } }
        : {})
    })
  const nativeParents = new Map(nodes.map((node) => [node.id, node.parentId])),
    unitIds = new Set(oldUnits.map((unit) => unit.unitId)),
    moved = new Map([
      ...patches
        .filter(
          (patch): patch is Extract<HealthPatch, { type: 'layout_order' | 'structure_move' }> =>
            patch.type === 'layout_order' || patch.type === 'structure_move'
        )
        .map((patch) => [patch.unitRef.unitId, patch.targetParentRef.unitId] as const),
      ...parentEdits.map((edit) => [edit.unitId, edit.parentId] as const)
    ])
  const parent = (unit: SemanticUnit) => {
    let id: string | null = moved.get(unit.unitId) ?? unit.parent
    while (id !== null && !unitIds.has(id)) id = nativeParents.get(id) ?? null
    return id
  }
  const contains = (unit: SemanticUnit, span: SourceSpanRef) =>
    unit.orderedSpans.some((part) => {
      let id: string | null = part.unitId
      while (id !== null) {
        if (id === span.unitId) return true
        id = oldNodes.get(id)?.parentId ?? null
      }
      return false
    })
  // Apply the complete old-identity graph first. Removed/replaced endpoints
  // must not fail remapping merely because an intermediate edit used them.
  const graph = new Map(oldUnits.flatMap((unit) => unit.relations).map((edge) => [edge.id, edge])),
    relationConstraints = new Map<string, Set<string>>()
  const touch = (from: string, ids: string[]) => {
    const refs = relationConstraints.get(from) ?? new Set<string>()
    ids.forEach((id) => refs.add(id))
    relationConstraints.set(from, refs)
  }
  for (const item of validated) {
    await cooperate()
    const ids = byOperation.get(item.patch.operationId)!.map((value) => value.constraintId)
    if (item.relationEdit) {
      const { action, relation } = item.relationEdit
      if (action === 'remove') graph.delete(relation.id)
      else graph.set(relation.id, relation)
      touch(relation.from.unitId, ids)
      if (item.relationBefore) touch(item.relationBefore.from.unitId, ids)
    }
    if (item.patch.type !== 'table_correct' || item.patch.field !== 'header') continue
    for (const header of item.patch.cellRefs) {
      const location = header.location
      if (location.kind !== 'sheet') throw new Error('DRAFT_CONFLICT')
      for (const [id, edge] of graph) {
        oldLayout.tick()
        if (edge.type !== 'requires_header' || edge.to.unitId !== header.unitId) continue
        touch(edge.from.unitId, ids)
        if (!item.patch.humanValue) graph.delete(id)
        else graph.set(id, { ...edge, basis: 'human', validationState: 'confirmed', version: edge.version + 1 })
      }
      if (!item.patch.humanValue) continue
      const regions = oldUnits.filter(
        (unit) => unit.kind === 'table_region' && unit.orderedSpans.some((span) => span.unitId === header.unitId)
      )
      if (regions.length !== 1) throw new Error('DRAFT_CONFLICT')
      const cell = oldNodes.get(header.unitId)!.cell!,
        bounds = cell.mergeRange ? spreadsheetRange(cell.mergeRange) : location
      if (
        !bounds ||
        ir.issues.some(
          (issue) =>
            /MERGE.*AMBIGUOUS|MERGE_LOOKUP_UNAVAILABLE/.test(issue.code) && issue.spans.some((span) => span.unitId === header.unitId)
        )
      )
        throw new Error('DRAFT_CONFLICT')
      for (const span of regions[0].orderedSpans) {
        oldLayout.tick()
        const at = span.location
        if (
          at.kind !== 'sheet' ||
          at.sheetId !== location.sheetId ||
          at.rowStart <= bounds.rowEnd ||
          at.columnStart > bounds.columnEnd ||
          at.columnEnd < bounds.columnStart ||
          nodeById.get(span.unitId)?.cell?.headerOverride === false
        )
          continue
        if (
          [...graph.values()].some(
            (edge) => edge.type === 'requires_header' && edge.from.unitId === span.unitId && edge.to.unitId === header.unitId
          )
        )
          continue
        const id = uuidv7()
        graph.set(id, { id, from: span, to: header, type: 'requires_header', basis: 'human', validationState: 'confirmed', version: 1 })
        touch(span.unitId, ids)
      }
    }
  }
  const relationNodes = new Map<string, SemanticUnit['relations']>()
  for (const edge of graph.values()) {
    const mapped = { ...edge, from: remap(edge.from, false), to: remap(edge.to, false) },
      list = relationNodes.get(edge.from.unitId) ?? []
    list.push(mapped)
    relationNodes.set(edge.from.unitId, list)
  }
  const unitOrder = new Map(
    oldUnits.map((unit) => [
      unit.unitId,
      unit.orderedSpans.reduce((order, span) => Math.min(order, nodeById.get(span.unitId)!.order), Infinity)
    ])
  )
  const consumeAuxiliary = createDraftAuxiliaryBudget(),
    prepared = oldUnits
      .map((unit): SemanticUnit => {
        const refs = [
            ...unit.manualConstraintRefs,
            ...unit.orderedSpans.flatMap((span) => [...(relationConstraints.get(span.unitId) ?? [])])
          ],
          auxiliary = (unit.auxiliary ?? []).map((value) => ({ ...value, revisionId }))
        let enabled = unit.enabled
        for (const item of validated) {
          const patch = item.patch,
            ids = byOperation.get(patch.operationId)!.map((value) => value.constraintId)
          if (item.affectedUnitIds.includes(unit.unitId) || item.anchors.some((span) => contains(unit, span))) refs.push(...ids)
          if (patch.type === 'chunk_toggle' && (item.affectedUnitIds.includes(unit.unitId) || contains(unit, patch.semanticUnitRef)))
            enabled = patch.enabled
          if (patch.type === 'ocr_region' && contains(unit, patch.unitRef)) {
            const previous = oldNodes.get(patch.unitRef.unitId)?.ocrRegionOverride?.constraintRef
            if (previous) for (let at = refs.length - 1; at >= 0; at--) if (refs[at] === previous) refs.splice(at, 1)
          }
          if (patch.type === 'media_time' && contains(unit, patch.unitRef)) {
            const previous = oldNodes.get(patch.unitRef.unitId)?.mediaTimeOverride?.constraintRef
            if (previous) for (let at = refs.length - 1; at >= 0; at--) if (refs[at] === previous) refs.splice(at, 1)
          }
          if (patch.type === 'speaker_reference' && contains(unit, patch.unitRef)) {
            const previous = oldNodes.get(patch.unitRef.unitId)?.speakerReferenceOverride?.constraintRef
            if (previous) for (let at = refs.length - 1; at >= 0; at--) if (refs[at] === previous) refs.splice(at, 1)
          }
          if (patch.type === 'aux_edit' && contains(unit, patch.unitRef)) {
            const source = byOperation.get(patch.operationId)![0]
            // An edit replaces this field's current value. Its old value and
            // author remain in the immutable parent, never in the new index as
            // a second contradictory summary/label.
            for (let i = auxiliary.length - 1; i >= 0; i--) {
              const previous = auxiliary[i]
              if (previous.field !== patch.field) continue
              auxiliary.splice(i, 1)
              if (previous.origin === 'human' && previous.constraintRef)
                for (let at = refs.length - 1; at >= 0; at--) if (refs[at] === previous.constraintRef) refs.splice(at, 1)
            }
            auxiliary.push({
              field: patch.field,
              value: patch.value,
              origin: 'human' as const,
              authorRef: source.provenance?.originalAuthor ?? source.author,
              revisionId,
              constraintRef: source.constraintId
            })
          }
        }
        const owner = oldLayout.owners.get(unit.unitId)!,
          unavailableBody = unit.orderedSpans.every((span) => unavailable.has(span.unitId) || texts.get(span.unitId) === '')
        enabledStates.set(unit.unitId, enabled && !unavailableBody)
        auxiliary.forEach((item) => consumeAuxiliary(item.value))
        const result = {
          ...unit,
          revisionId,
          nativeRefs: unit.nativeRefs.map((span) => remap(span)),
          orderedSpans: unit.orderedSpans
            .map((span) => remap(span))
            .sort(
              (a, b) =>
                nodeById.get(a.unitId)!.order - nodeById.get(b.unitId)!.order || (a.textRange?.start ?? 0) - (b.textRange?.start ?? 0)
            ),
          parent: parent(unit),
          children: [] as string[],
          manualConstraintRefs: [...new Set(refs)],
          relations: [
            ...new Map(unit.orderedSpans.flatMap((span) => relationNodes.get(span.unitId) ?? []).map((edge) => [edge.id, edge])).values()
          ],
          enabled: (unit.enabled || boundaryOwners.has(owner)) && !unavailableBody,
          basis: refs.length ? ('human' as const) : unit.basis,
          ...(auxiliary.length ? { auxiliary } : {}),
          ...(ir.formatFamily === 'code' && owner !== unit.unitId ? { projectionRole: 'navigation' as const } : {})
        }
        delete result.boundaryEvidence // Original semantic evidence remains in the immutable parent.
        // Re-read corrected values and native identities. A cloned machine
        // field/cache is never valid metadata for a human revision.
        const nativeCellFields = collectNativeCellFields(corrected, result.orderedSpans, nodeById)
        if (nativeCellFields.length) result.nativeCellFields = nativeCellFields
        else delete result.nativeCellFields
        return SemanticUnitSchema.parse(result)
      })
      .sort((a, b) => unitOrder.get(a.unitId)! - unitOrder.get(b.unitId)!)
  const unitChildren = new Map<string, string[]>()
  for (const unit of prepared)
    if (unit.parent !== null) {
      const list = unitChildren.get(unit.parent) ?? []
      list.push(unit.unitId)
      unitChildren.set(unit.parent, list)
    }
  for (const unit of prepared) unit.children = unitChildren.get(unit.unitId) ?? []
  const correctedTextMap = createSourceTextMap(corrected)
  const boundaries: ManualBoundaryConstraint[] = constraints.flatMap((item) =>
    item.boundaries.map((boundary) => {
      const anchors = boundary.anchors.map((span) => remap(span, false)),
        mapped = {
          ...boundary,
          id: item.constraintId,
          baseRevisionId: revisionId,
          anchors,
          beforeHash: payloadHash(anchors.map((span) => correctedTextMap.resolve(span).text).join(''))
        }
      return {
        ...mapped,
        intent:
          boundary.intent.type === 'must_link'
            ? { ...boundary.intent, spans: boundary.intent.spans.map((span) => remap(span, false)) }
            : { ...boundary.intent, left: remap(boundary.intent.left, false), right: remap(boundary.intent.right, false) }
      }
    })
  )
  const logical = await deriveLogicalUnits(
    { sourceIR: corrected, semanticUnits: prepared, revisionId, recipeId: base.row.recipe_id, constraints: boundaries },
    session
  )
  session.assertCurrent()
  if (logical.status !== 'ready') throw new Error('DRAFT_CONFLICT')
  const units = logical.units.map((unit) => {
      const sourceIds = enabledStates.has(unit.unitId) ? [unit.unitId] : (unit.boundaryEvidence?.sourceUnitIds ?? []),
        states = [...new Set(sourceIds.map((id) => enabledStates.get(id)))]
      if (!sourceIds.length || states.includes(undefined) || states.length !== 1) throw new Error('DRAFT_CONFLICT')
      return SemanticUnitSchema.parse({ ...unit, enabled: states[0] })
    }),
    layout = createLogicalContentLayout(corrected, units, revisionId),
    unique = new Map<string, SourceSpanRef>()
  for (const unit of units)
    if (unit.enabled && unit.projectionRole !== 'navigation' && layout.owners.get(unit.unitId) === unit.unitId)
      for (const span of layout.spans(layout.bodies.get(unit.unitId)!)) unique.set(JSON.stringify(span), span)
  const constraintIds = new Set(constraints.map((item) => item.constraintId))
  return {
    revisionId,
    sourceIR: corrected,
    units,
    constraintIds: constraints.map((item) => item.constraintId),
    changedUnitIds: units.filter((unit) => unit.manualConstraintRefs.some((id) => constraintIds.has(id))).map((unit) => unit.unitId),
    unencodedSpans: [...unique.values()]
  }
}
