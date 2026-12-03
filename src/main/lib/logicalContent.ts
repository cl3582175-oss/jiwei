import {
  SourceIRSchema,
  SemanticUnitSchema,
  sameSource,
  semanticUnitSourceSpans,
  type SourceIR,
  type SemanticUnit,
  type SourceSpanRef
} from '../../shared/ragCore'
import { createSourceTextMap } from './sourceSpans'
import { validateNativeCellFields, nativeCellRefKey } from './nativeCellFields'

export type LogicalPart = { span: SourceSpanRef; anchors: SourceSpanRef[]; start: number; end: number }
type Part = LogicalPart

/** Shared, validated content ownership. A native/inline alias is never another
 * source occurrence; explicit content and navigation roles remain authoritative.
 * Pure source mapping only, with no model, edit, queue or persistence grant. */
export function createLogicalContentLayout(input: SourceIR, supplied: readonly SemanticUnit[], revisionId: string) {
  const ir = SourceIRSchema.parse(input),
    units = supplied.map((unit) => SemanticUnitSchema.parse(unit)),
    nodes = new Map(ir.nodes.map((node) => [node.id, node])),
    sourceMaps = new Map(ir.sourceMaps.map((map) => [map.nativeSpan.unitId, map])),
    byId = new Map(units.map((unit) => [unit.unitId, unit])),
    textMap = createSourceTextMap(ir),
    starts = new Map(ir.sourceMaps.map((map) => [map.nativeSpan.unitId, map.canonicalStart]))
  const nativeCells = new Map(units.map((unit) => [unit.unitId, validateNativeCellFields(ir, unit, nodes)])),
    nativeCellFieldsByRef = new Map([...nativeCells.values()].flat().map((item) => [nativeCellRefKey(item.nativeRef), item])),
    disabledCellIds = new Set(
      units
        .filter((unit) => !unit.enabled && unit.projectionRole !== 'navigation')
        .flatMap((unit) => unit.orderedSpans.filter((span) => nodes.get(span.unitId)?.cell).map((span) => span.unitId))
    )
  if (units.length > 100000 || byId.size !== units.length) throw new Error('PROJECTION_UNIT_LIMIT_OR_DUPLICATE')
  for (const unit of units) {
    if (unit.revisionId !== revisionId) throw new Error('PROJECTION_UNIT_IDENTITY_MISMATCH')
    for (const span of semanticUnitSourceSpans(unit)) {
      if (
        !sameSource(span.rootRef, ir.rootRef) ||
        span.sourceSnapshotHash !== ir.snapshotHash ||
        span.revisionId !== revisionId ||
        !nodes.has(span.unitId)
      )
        throw new Error('PROJECTION_UNIT_IDENTITY_MISMATCH')
      if (span.textRange) textMap.resolve(span)
    }
  }
  const inlinePairs = new Set<string>(),
    inlinePairKey = (left: string, right: string) => JSON.stringify([left, right])
  const content = (parts: readonly Part[]) =>
    parts
      .map((part, index) => {
        const previous = parts[index - 1],
          sameView = previous?.span.view === part.span.view && ['original', 'corrected'].includes(part.span.view),
          adjacent =
            ir.formatFamily === 'native' &&
            sameView &&
            (previous.span.unitId === part.span.unitId
              ? previous.end === part.start
              : previous.end === textMap.length(previous.span.unitId) &&
                part.start === 0 &&
                inlinePairs.has(inlinePairKey(previous.span.unitId, part.span.unitId)))
        return (index && !adjacent ? '\n' : '') + textMap.slice(part.span.unitId, part.start, part.end).text
      })
      .join('')
  const spans = (parts: readonly Part[]) =>
    parts.flatMap((part) => {
      const sliced = textMap.slice(part.span.unitId, part.start, part.end)
      return part.anchors.map((anchor) => ({ ...structuredClone(anchor), textRange: sliced.span.textRange }))
    })
  const anchorKey = (span: SourceSpanRef) => JSON.stringify({ ...span, textRange: undefined })
  const partsFor = (refs: readonly SourceSpanRef[], mergeContext = false): Part[] => {
    const result: Part[] = [],
      exact = new Map<string, Part>(),
      byNode = new Map<string, Part[]>()
    for (const span of refs) {
      const node = nodes.get(span.unitId)!
      if (node.text === null || node.text === '') continue
      const text = textMap.resolve(span),
        start = text.span.textRange.start - starts.get(span.unitId)!,
        end = start + [...text.text].length,
        nodeKey = `${span.unitId}:${span.view}`,
        key = `${nodeKey}:${start}:${end}`,
        previous = mergeContext ? undefined : exact.get(key)
      if (previous) {
        if (!previous.anchors.some((anchor) => anchorKey(anchor) === anchorKey(span))) previous.anchors.push(span)
        continue
      }
      const ranges = byNode.get(nodeKey) ?? []
      if (mergeContext) {
        const overlaps = ranges.filter((part) => start <= part.end && part.start <= end),
          part: Part = { span, anchors: [span], start, end }
        for (const existing of overlaps) {
          part.start = Math.min(part.start, existing.start)
          part.end = Math.max(part.end, existing.end)
          for (const anchor of existing.anchors)
            if (!part.anchors.some((value) => anchorKey(value) === anchorKey(anchor))) part.anchors.push(anchor)
        }
        const index = overlaps.length ? result.indexOf(overlaps[0]) : result.length
        for (const existing of overlaps) result.splice(result.indexOf(existing), 1)
        result.splice(index, 0, part)
        byNode.set(nodeKey, [...ranges.filter((part) => !overlaps.includes(part)), part])
        continue
      }
      if (ranges.some((part) => start < part.end && part.start < end)) throw new Error('PROJECTION_PRIMARY_RANGE_OVERLAP')
      const part: Part = { span, anchors: [span], start, end }
      ranges.push(part)
      byNode.set(nodeKey, ranges)
      exact.set(key, part)
      result.push(part)
    }
    return result
  }
  const bodies = new Map(units.map((unit) => [unit.unitId, partsFor(unit.orderedSpans)])),
    disabled = new Map<string, { start: number; end: number }[]>()
  const nativeCoordinates = new Map<string, { start: number; byteToPoint: Map<number, number> }>(),
    coordinatesCache = new Map<string, { key: string; start: number; end: number }>()
  for (const node of ir.nodes) {
    const code = node.nativeRefs.find((ref) => ref.location.kind === 'code' && ref.location.validationStatus === 'verified')?.location
    if (
      !code ||
      code.kind !== 'code' ||
      code.fileIdentity !== ir.snapshotHash ||
      code.byteStart === undefined ||
      code.byteEnd === undefined ||
      node.text === null ||
      code.byteEnd - code.byteStart !== Buffer.byteLength(node.text) ||
      sourceMaps.get(node.id)?.newlineNormalization !== 'none'
    )
      continue
    const byteToPoint = new Map<number, number>([[code.byteStart, 0]])
    let byte = code.byteStart,
      point = 0
    for (const char of node.text) {
      byte += Buffer.byteLength(char)
      byteToPoint.set(byte, ++point)
    }
    nativeCoordinates.set(node.id, { start: code.byteStart, byteToPoint })
  }
  const coordinates = (part: Part) => {
    const cacheKey = `${part.span.unitId}:${part.span.view}:${part.start}:${part.end}`,
      previous = coordinatesCache.get(cacheKey)
    if (previous) return previous
    const native = nativeCoordinates.get(part.span.unitId),
      map = sourceMaps.get(part.span.unitId)!,
      range = native ? textMap.slice(part.span.unitId, part.start, part.end).leafEncoding : null,
      result =
        native && range
          ? {
              key: `code:${part.span.view}:${ir.snapshotHash}`,
              start: native.start + range.utf8Start - map.utf8Start,
              end: native.start + range.utf8End - map.utf8Start
            }
          : { key: `${part.span.unitId}:${part.span.view}`, start: part.start, end: part.end }
    coordinatesCache.set(cacheKey, result)
    return result
  }
  let ancestryWork = 0
  const tick = () => {
    if (++ancestryWork > 4000000) throw new Error('PROJECTION_STRUCTURE_RESOURCE_LIMIT')
  }
  if (ir.formatFamily === 'native') {
    const hasChildren = new Set(ir.nodes.flatMap((node) => (node.parentId ? [node.parentId] : []))),
      inlineBlocks = new Map<string, string | null>(),
      blockRoles = new Set(['paragraph', 'title', 'section_header', 'code_block', 'caption', 'footnote'])
    const inlineBlock = (id: string): string | null => {
      let node = nodes.get(id),
        block: string | null = null
      const path: string[] = [],
        seen = new Set<string>()
      while (node) {
        tick()
        if (seen.has(node.id)) throw new Error('PROJECTION_UNIT_PARENT_CYCLE')
        seen.add(node.id)
        if (inlineBlocks.has(node.id)) {
          block = inlineBlocks.get(node.id)!
          break
        }
        path.push(node.id)
        if (
          node.kind === 'paragraph' ||
          node.kind === 'code' ||
          byId.get(node.id)?.kind === 'paragraph' ||
          blockRoles.has(node.document?.role ?? '')
        ) {
          block = node.id
          break
        }
        node = node.parentId === null ? undefined : nodes.get(node.parentId)
      }
      for (const item of path) inlineBlocks.set(item, block)
      return block
    }
    let previous: { id: string; block: string | null } | undefined
    // Native adapters retain source-tree order. Inline runs in the same text
    // block are adjacent; a real hardBreak is already its own newline leaf.
    // An opaque leaf interrupts adjacency, as do paragraphs and table cells.
    for (const node of [...ir.nodes].sort((a, b) => a.order - b.order)) {
      tick()
      if (hasChildren.has(node.id)) continue
      if (!node.nativeRefs.some((span) => span.view === 'original' || span.view === 'corrected') || node.text === null) {
        previous = undefined
        continue
      }
      if (node.text === '') continue
      const block = inlineBlock(node.id)
      if (previous && block !== null && previous.block === block) inlinePairs.add(inlinePairKey(previous.id, node.id))
      previous = { id: node.id, block }
    }
  }
  for (const unit of units)
    if (!unit.enabled && unit.projectionRole !== 'navigation')
      for (const part of bodies.get(unit.unitId)!) {
        const range = coordinates(part),
          ranges = disabled.get(range.key) ?? []
        ranges.push({ start: range.start, end: range.end })
        disabled.set(range.key, ranges)
      }
  for (const [key, ranges] of disabled) {
    const merged: typeof ranges = []
    for (const range of ranges.sort((a, b) => a.start - b.start)) {
      const last = merged.at(-1)
      if (last && range.start <= last.end) last.end = Math.max(last.end, range.end)
      else merged.push({ ...range })
    }
    disabled.set(key, merged)
  }
  const overlapsDisabled = (part: Part) => {
    const position = coordinates(part),
      ranges = disabled.get(position.key) ?? []
    let low = 0,
      high = ranges.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if (ranges[middle].end <= position.start) low = middle + 1
      else high = middle
    }
    return low < ranges.length && ranges[low].start < position.end
  }
  for (const unit of units)
    if (
      unit.enabled &&
      unit.projectionRole !== 'navigation' &&
      (bodies.get(unit.unitId)!.some(overlapsDisabled) || unit.orderedSpans.some((span) => disabledCellIds.has(span.unitId)))
    )
      throw new Error('PROJECTION_UNIT_ENABLE_CONFLICT')
  const bodyContains = (owner: readonly Part[], child: readonly Part[]) =>
    child.every((part) =>
      owner.some((candidate) => {
        tick()
        const parent = coordinates(candidate),
          child = coordinates(part)
        if (parent.key !== child.key || parent.start > child.start || parent.end < child.end) return false
        if (candidate.span.unitId === part.span.unitId)
          return part.anchors.every((anchor) => candidate.anchors.some((value) => anchorKey(value) === anchorKey(anchor)))
        // A matching original range must also bind the exact original bytes.
        // Similar or identical text at a different location is not an alias.
        // Compare only the child's range inside the already verified parent.
        // Copying the whole parent for every statement makes long CST trees
        // quadratic. Native byte boundaries must map to real code points.
        const nativeParent = nativeCoordinates.get(candidate.span.unitId),
          start = nativeParent?.byteToPoint.get(child.start),
          end = nativeParent?.byteToPoint.get(child.end)
        if (start === undefined || end === undefined) throw new Error('PROJECTION_ORIGINAL_RANGE_TEXT_MISMATCH')
        const raw = Buffer.from(textMap.slice(candidate.span.unitId, start, end).rawText),
          childRaw = Buffer.from(textMap.slice(part.span.unitId, part.start, part.end).rawText)
        if (!raw.equals(childRaw)) throw new Error('PROJECTION_ORIGINAL_RANGE_TEXT_MISMATCH')
        return true
      })
    )
  const owners = new Map<string, string>(),
    groups = new Map<string, SemanticUnit[]>()
  for (const unit of units) {
    const body = bodies.get(unit.unitId)!,
      seen = new Set([unit.unitId])
    let owner = unit.unitId,
      parent = unit.parent
    while (parent !== null) {
      tick()
      if (seen.has(parent)) throw new Error('PROJECTION_UNIT_PARENT_CYCLE')
      seen.add(parent)
      const ancestor = byId.get(parent)
      if (!ancestor) {
        if (!nodes.has(parent)) throw new Error('PROJECTION_UNIT_PARENT_MISSING')
        break // A native navigation node is not invented as a logical content owner.
      }
      const parentBody = bodies.get(parent)!
      if (
        unit.projectionRole !== 'content' &&
        unit.projectionRole !== 'navigation' &&
        ancestor.projectionRole !== 'navigation' &&
        body.length &&
        parentBody.length &&
        bodyContains(parentBody, body)
      )
        owner = parent
      parent = ancestor.parent
    }
    owners.set(unit.unitId, owner)
    const members = groups.get(owner) ?? []
    members.push(unit)
    groups.set(owner, members)
  }
  return {
    ir,
    units,
    nodes,
    nativeCells,
    nativeCellFieldsByRef,
    disabledCellIds,
    byId,
    textMap,
    bodies,
    owners,
    groups,
    partsFor,
    spans,
    content,
    canonicalContent: (parts: readonly Part[]) => parts.map((part) => textMap.slice(part.span.unitId, part.start, part.end).text).join(''),
    coordinates,
    nativeCoordinates,
    overlapsDisabled,
    tick
  }
}
export type LogicalContentLayout = ReturnType<typeof createLogicalContentLayout>
