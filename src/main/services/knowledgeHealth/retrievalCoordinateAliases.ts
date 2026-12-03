import type { GoldAtom, OriginalAnchor, SemanticUnit, SourceIR, SourceSpanRef } from '@shared/ragCore'
import { isDeepStrictEqual } from 'node:util'
import { createSourceTextMap } from '../../lib/sourceSpans'

export const RETRIEVAL_COORDINATE_ALIAS_POLICY = 'whole-source-map-text-native-alias-v1'

/** Coordinate equivalence only, over the scorer's already-owned immutable IR.
 * The existing text-map owner checks membership, canonical ranges and hashes.
 * No location, selected span, gold, read authority or score is invented here. */
export function createRetrievalCoordinateAliases(ir: SourceIR) {
  const bounded = ir.nodes.length <= 100000 && ir.sourceMaps.length <= 100000,
    nodes = new Map(bounded ? ir.nodes.map((node) => [node.id, node]) : []),
    maps = new Map(bounded ? ir.sourceMaps.map((map) => [map.nativeSpan.unitId, map]) : [])
  let textMap: ReturnType<typeof createSourceTextMap> | null | undefined
  const withoutRange = (span: SourceSpanRef) => {
    const { textRange: _range, ...ref } = span
    return ref
  }
  const sameRef = (left: SourceSpanRef, right: SourceSpanRef) => isDeepStrictEqual(withoutRange(left), withoutRange(right))
  return {
    forUnit(unit: SemanticUnit): ReadonlySet<SourceSpanRef> {
      const result = new Set<SourceSpanRef>()
      if (
        !bounded ||
        nodes.size !== ir.nodes.length ||
        maps.size !== ir.sourceMaps.length ||
        !unit.enabled ||
        unit.projectionRole === 'navigation' ||
        unit.nativeRefs.length + unit.orderedSpans.length > 8192
      )
        return result
      if (textMap === undefined)
        try {
          textMap = createSourceTextMap(ir)
        } catch {
          textMap = null
        }
      if (!textMap) return result
      // A partial range, foreign alias or additional coordinate frame anywhere
      // in this selected unit prevents this narrow whole-node proof.
      for (const span of [...unit.nativeRefs, ...unit.orderedSpans]) {
        const map = maps.get(span.unitId)
        if (
          !map ||
          !isDeepStrictEqual(span.rootRef, ir.rootRef) ||
          span.sourceSnapshotHash !== ir.snapshotHash ||
          span.revisionId !== unit.revisionId ||
          span.location.revisionId !== unit.revisionId ||
          span.view !== map.nativeSpan.view ||
          !['text', 'native'].includes(span.location.kind)
        )
          return result
        try {
          const resolved = textMap.resolve(span).span.textRange
          if (resolved.start !== map.canonicalStart || resolved.end !== map.canonicalEnd) return result
        } catch {
          return result
        }
      }
      const groups = new Map<string, SourceSpanRef[]>()
      for (const span of unit.orderedSpans) {
        const group = groups.get(span.unitId) ?? []
        group.push(span)
        groups.set(span.unitId, group)
      }
      for (const [id, spans] of groups) {
        const node = nodes.get(id),
          map = maps.get(id)
        if (!node?.text || !map || node.nativeRefs.length !== 2) continue
        const text = node.nativeRefs.find((span) => span.location.kind === 'text'),
          native = node.nativeRefs.find((span) => span.location.kind === 'native')
        if (
          !text ||
          !native ||
          text.location.kind !== 'text' ||
          text.location.precision !== 'exact' ||
          text.location.validationStatus !== 'verified' ||
          native.location.precision !== 'unit' ||
          native.location.validationStatus !== 'verified' ||
          text.view !== native.view ||
          !sameRef(map.nativeSpan, text) ||
          !spans.every((span) => sameRef(span, text) || sameRef(span, native)) ||
          !spans.some((span) => sameRef(span, text))
        )
          continue
        for (const span of spans) if (sameRef(span, native)) result.add(span)
      }
      return result
    }
  }
}

export function retrievalAnchorsForGold(
  atom: GoldAtom,
  anchors: readonly OriginalAnchor[],
  redundantNative: ReadonlySet<OriginalAnchor>
): readonly OriginalAnchor[] {
  // Preserve the original complete evidence set for native and mixed gold.
  // Even text-only gold retains every unproved or independently framed alias.
  return [...atom.nativeSpans, ...atom.requiredContext.flatMap((context) => context.spans)].every((span) => span.location.kind === 'text')
    ? anchors.filter((anchor) => !redundantNative.has(anchor))
    : anchors
}
