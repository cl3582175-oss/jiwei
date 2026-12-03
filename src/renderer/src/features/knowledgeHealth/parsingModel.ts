import { sameSource, type SemanticUnit, type SourceIR, type SourceSpanRef } from '@shared/ragCore'
import type { HealthPatch } from '@shared/knowledgeHealth'
export type ParsingNode = SourceIR['nodes'][number]
/** Display-only human overlay; native/source anchors remain immutable. */
export function parsingOcrRegion(node: ParsingNode, patches: readonly HealthPatch[]) {
  const patch = patches.find(
    (value): value is Extract<HealthPatch, { type: 'ocr_region' }> => value.type === 'ocr_region' && value.unitRef.unitId === node.id
  )
  if (patch) return patch.rects ? { frame: patch.frame, rects: patch.rects, working: true } : null
  return node.ocrRegionOverride ? { frame: node.ocrRegionOverride.frame, rects: node.ocrRegionOverride.rects, working: false } : null
}
/** Automatic source/structure linkage chooses the editable body before an
 * equally narrow navigation parent. Explicit chunk selection stays intact. */
export function parsingUnitForNode(units: SemanticUnit[], nodeId: string | undefined): SemanticUnit | null {
  return (
    units
      .filter((unit) => unit.orderedSpans.some((span) => span.unitId === nodeId))
      .sort(
        (a, b) =>
          Number(a.projectionRole === 'navigation') - Number(b.projectionRole === 'navigation') ||
          Number(b.kind === 'paragraph') - Number(a.kind === 'paragraph') ||
          a.orderedSpans.length - b.orderedSpans.length
      )[0] ?? null
  )
}
/** A captured original-page receipt can navigate the reader without claiming
 * that the model's box was verified. Editing keeps its own record anchor. */
export function parsingPreviewAnchor(node: Pick<ParsingNode, 'nativeRefs'>): SourceSpanRef {
  return (
    node.nativeRefs.find(
      (ref) =>
        ref.location.kind === 'page' && ref.location.validationStatus === 'verified' && ['exact', 'unit'].includes(ref.location.precision)
    ) ?? node.nativeRefs[0]
  )
}

export function verifiedParsingSpan(node: Pick<ParsingNode, 'nativeRefs'>, requested = node.nativeRefs[0]): SourceSpanRef | undefined {
  const verified = (span: SourceSpanRef): boolean =>
    span.location.validationStatus === 'verified' && ['exact', 'unit'].includes(span.location.precision)
  return verified(requested) ? requested : node.nativeRefs.find((ref) => ref.view === requested.view && verified(ref))
}

type ModelIndex = {
  nodes: Map<string, ParsingNode>
  maps: Map<string, SourceIR['sourceMaps'][number]>
  children: Map<string, string[]>
  text: Map<string, string>
  characters: Map<string, string[]>
}
const indexes = new WeakMap<SourceIR, ModelIndex>()
function index(ir: SourceIR): ModelIndex {
  let value = indexes.get(ir)
  if (value) return value
  const children = new Map<string, string[]>()
  for (const node of ir.nodes)
    if (node.parentId) {
      const list = children.get(node.parentId) ?? []
      list.push(node.id)
      children.set(node.parentId, list)
    }
  value = {
    nodes: new Map(ir.nodes.map((node) => [node.id, node])),
    maps: new Map(ir.sourceMaps.map((map) => [map.nativeSpan.unitId, map])),
    children,
    text: new Map(),
    characters: new Map()
  }
  indexes.set(ir, value)
  return value
}
export const normalizeParsingText = (text: string) => text.replace(/\r\n?/g, '\n')
export async function parsingHash(text: string) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}
export function parsingNodeText(ir: SourceIR, node: ParsingNode): string {
  const lookup = index(ir),
    cached = lookup.text.get(node.id)
  if (cached !== undefined) return cached
  const nativeText = (value: ParsingNode) =>
    lookup.maps.get(value.id)?.newlineNormalization === 'lf' ? normalizeParsingText(value.text!) : value.text!
  if (node.text !== null) {
    const text = nativeText(node)
    lookup.text.set(node.id, text)
    return text
  }
  const selected = new Set<string>(),
    pending = [node.id]
  while (pending.length) {
    const id = pending.pop()!
    if (selected.has(id)) throw new Error('INVALID_INPUT')
    selected.add(id)
    for (const child of lookup.children.get(id) ?? []) pending.push(child)
  }
  const text = ir.nodes
    .filter((value) => selected.has(value.id) && value.text !== null)
    .sort((a, b) => a.order - b.order)
    .map(nativeText)
    .join('')
  lookup.text.set(node.id, text)
  return text
}
export function parsingSpanText(ir: SourceIR, span: SourceSpanRef): string {
  const lookup = index(ir),
    node = lookup.nodes.get(span.unitId)
  if (!node) throw new Error('NO_PAYLOAD')
  const text = parsingNodeText(ir, node)
  if (!span.textRange) return text
  const map = lookup.maps.get(node.id)
  if (!map) throw new Error('NO_PAYLOAD')
  let chars = lookup.characters.get(node.id)
  if (!chars) {
    chars = [...text]
    lookup.characters.set(node.id, chars)
  }
  return chars.slice(span.textRange.start - map.canonicalStart, span.textRange.end - map.canonicalStart).join('')
}
export async function parsingAnchor(ir: SourceIR, value: ParsingNode | SourceSpanRef) {
  const node = 'id' in value ? value : index(ir).nodes.get(value.unitId)!
  if (!node) throw new Error('NO_PAYLOAD')
  const requested = 'id' in value ? value.nativeRefs[0] : value,
    trusted = verifiedParsingSpan(node, requested),
    raw = trusted ? { ...requested, location: trusted.location } : requested,
    text = parsingSpanText(ir, raw),
    beforeHash = await parsingHash(text),
    map = index(ir).maps.get(node.id),
    span: SourceSpanRef = {
      ...raw,
      ...(!raw.textRange && text && node.text !== null && map
        ? { textRange: { start: map.canonicalStart, end: map.canonicalEnd, rangeHash: beforeHash } }
        : {})
    }
  return { span, text, beforeHash }
}

/** Build an original-range intent. The main process still checks adjacency,
 * protected structures, permissions and the complete draft before saving. */
export async function parsingBoundary(ir: SourceIR, left: SemanticUnit, right: SemanticUnit, leftCharacters?: number) {
  if (
    left.unitId === right.unitId ||
    left.revisionId !== right.revisionId ||
    [left, right].some((unit) => unit.projectionRole === 'navigation')
  )
    throw new Error('INVALID_INPUT')
  const groups = await Promise.all(
    [left, right].map(async (unit) => {
      if (!unit.orderedSpans.length) throw new Error('BOUNDARY_RANGE_UNAVAILABLE')
      const parts = await Promise.all(
        unit.orderedSpans.map(async (ref) => {
          const map = index(ir).maps.get(ref.unitId)
          if (!map) throw new Error('BOUNDARY_RANGE_UNAVAILABLE')
          if (ref.revisionId !== left.revisionId || ref.sourceSnapshotHash !== ir.snapshotHash || !sameSource(ref.rootRef, ir.rootRef))
            throw new Error('INVALID_INPUT')
          const { span, text, beforeHash } = await parsingAnchor(ir, ref),
            range = span.textRange
          if (
            !range ||
            !text ||
            range.start < map.canonicalStart ||
            range.end > map.canonicalEnd ||
            range.end - range.start !== [...text].length ||
            span.location.validationStatus !== 'verified' ||
            !['exact', 'unit'].includes(span.location.precision)
          )
            throw new Error('BOUNDARY_RANGE_UNAVAILABLE')
          if (range.rangeHash !== beforeHash) throw new Error('INVALID_INPUT')
          return { span, text, beforeHash }
        })
      )
      // Multiple native locations can name the same canonical source range.
      // Validate every alias above before counting that range exactly once.
      const ranges = new Map<string, (typeof parts)[number]>()
      for (const part of parts) {
        const range = part.span.textRange!,
          key = JSON.stringify([part.span.unitId, part.span.view, range.start, range.end, range.rangeHash])
        if (!ranges.has(key)) ranges.set(key, part)
      }
      return [...ranges.values()]
    })
  )
  const parts = groups.flat(),
    originalBoundary = groups[0].reduce((length, part) => length + [...part.text].length, 0),
    totalCharacters = parts.reduce((length, part) => length + [...part.text].length, 0),
    at = leftCharacters ?? originalBoundary
  if (!Number.isSafeInteger(at) || at <= 0 || at >= totalCharacters) throw new Error('INVALID_INPUT')
  if (parts.some((part, i) => i > 0 && parts[i - 1].span.textRange!.end > part.span.textRange!.start)) throw new Error('INVALID_INPUT')
  const newUnitSpanSets: SourceSpanRef[][] = [[], []],
    after = ['', '']
  let offset = 0
  for (const part of parts) {
    const chars = [...part.text],
      cut = Math.max(0, Math.min(chars.length, at - offset))
    for (const [group, start, end] of [
      [0, 0, cut],
      [1, cut, chars.length]
    ]) {
      if (start === end) continue
      const text = chars.slice(start, end).join('')
      newUnitSpanSets[group].push({
        ...part.span,
        textRange: {
          start: part.span.textRange!.start + start,
          end: part.span.textRange!.start + end,
          rangeHash: await parsingHash(text)
        }
      })
      after[group] += text
    }
    offset += chars.length
  }
  return {
    anchor: parts[0].span,
    beforeHash: parts[0].beforeHash,
    unitRefs: groups.map((group) => group[0].span),
    newSpanSet: newUnitSpanSets.flat(),
    newUnitSpanSets,
    originalBoundary,
    totalCharacters,
    before: groups.map((group) => group.map((part) => part.text).join('')),
    after
  }
}
export function draftText(ir: SourceIR, node: ParsingNode, patches: readonly HealthPatch[]): string {
  const raw = parsingNodeText(ir, node),
    map = index(ir).maps.get(node.id)
  let chars = [...raw]
  if (!map) return raw
  const edits = patches
    .filter(
      (patch): patch is Extract<HealthPatch, { type: 'text_correct' }> =>
        patch.type === 'text_correct' && patch.targetSpan.unitId === node.id
    )
    .sort((a, b) => (b.targetSpan.textRange?.start ?? map.canonicalStart) - (a.targetSpan.textRange?.start ?? map.canonicalStart))
  for (const patch of edits) {
    const range = patch.targetSpan.textRange ?? { start: map.canonicalStart, end: map.canonicalEnd }
    chars = chars
      .slice(0, range.start - map.canonicalStart)
      .concat([...normalizeParsingText(patch.replacementText)], chars.slice(range.end - map.canonicalStart))
  }
  return chars.join('')
}

/** Unique original codepoints shared with other content units. Navigation
 * ancestry is not duplicated evidence; missing canonical maps remain unknown. */
export function parsingOverlap(ir: SourceIR, selected: SemanticUnit, units: readonly SemanticUnit[]): number | null {
  if (selected.projectionRole === 'navigation') return null
  type Interval = { start: number; end: number }
  const lookup = index(ir),
    before = new Map<string, Interval[]>(),
    after = new Map<string, Interval[]>()
  const collect = (unit: SemanticUnit, groups: Map<string, Interval[]>) => {
    for (const span of unit.orderedSpans) {
      const map = lookup.maps.get(span.unitId)
      if (!map || span.revisionId !== selected.revisionId || span.sourceSnapshotHash !== ir.snapshotHash) return false
      const range = span.textRange ?? { start: map.canonicalStart, end: map.canonicalEnd }
      if (range.start < map.canonicalStart || range.end > map.canonicalEnd || range.end < range.start) return false
      const key = span.unitId + ':' + span.view,
        ranges = groups.get(key) ?? []
      ranges.push(range)
      groups.set(key, ranges)
    }
    return true
  }
  if (!collect(selected, before)) return null
  for (const unit of units) {
    if (unit.unitId !== selected.unitId && unit.projectionRole !== 'navigation' && !collect(unit, after)) return null
  }
  const union = (ranges: Interval[]) => {
    const result: Interval[] = []
    for (const range of ranges.sort((a, b) => a.start - b.start || a.end - b.end)) {
      const previous = result.at(-1)
      if (previous && range.start <= previous.end) previous.end = Math.max(previous.end, range.end)
      else result.push({ ...range })
    }
    return result
  }
  let overlap = 0
  for (const [key, ranges] of before) {
    const a = union(ranges),
      b = union(after.get(key) ?? [])
    let left = 0,
      right = 0
    while (left < a.length && right < b.length) {
      overlap += Math.max(0, Math.min(a[left].end, b[right].end) - Math.max(a[left].start, b[right].start))
      if (a[left].end < b[right].end) left++
      else right++
    }
  }
  return overlap
}
