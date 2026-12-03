import { isDeepStrictEqual } from 'node:util'
import type { HealthPatch } from '@shared/knowledgeHealth'
import { sameSource, type SourceIR, type SourceSpanRef } from '@shared/ragCore'
import { createSourceTextMap } from '../../lib/sourceSpans'

/** Native text correspondence does not establish that the pixels still use
 * the same page frame. A human rectangle is never transported across frames. */
export function remapOcrRegion(patch: Extract<HealthPatch, { type: 'ocr_region' }>, ir: SourceIR, checkSelectedPage = false) {
  const node = ir.nodes.find((node) => node.id === patch.unitRef.unitId)
  if (!node?.ocrPageFrame || !isDeepStrictEqual(patch.frame, node.ocrPageFrame)) throw new Error('OCR_REGION_FRAME_CHANGED')
  const page = node.nativeRefs.find(
    (span) =>
      span.view === patch.unitRef.view &&
      span.location.kind === 'page' &&
      span.location.page === patch.frame.page &&
      span.location.validationStatus === 'verified' &&
      ['exact', 'unit'].includes(span.location.precision) &&
      !span.location.rects?.length
  )
  if (!page) throw new Error('OCR_REGION_FRAME_CHANGED')
  if (checkSelectedPage && !isDeepStrictEqual({ ...patch.pageRef, textRange: undefined }, { ...page, textRange: undefined }))
    throw new Error('INVALID_INPUT')
  return { ...patch, pageRef: structuredClone(page), beforeRects: structuredClone(node.ocrRegionOverride?.rects ?? null) }
}

/** Diagnostics before a generic native mapper can fail on a changed OCR
 * record identity. This does not turn equal text into mapping authority. */
export function ocrRegionFrameChanged(patch: Extract<HealthPatch, { type: 'ocr_region' }>, oldIR: SourceIR, newIR: SourceIR) {
  if (patch.frame.sourceHash !== newIR.snapshotHash) return true
  const old = oldIR.nodes.find((node) => node.id === patch.unitRef.unitId),
    candidates = newIR.nodes.filter(
      (node) =>
        node.text === old?.text &&
        node.kind === old?.kind &&
        node.nativeRefs.some(
          (ref) =>
            (ref.view === patch.unitRef.view || patch.unitRef.view === 'corrected') &&
            ref.location.kind === 'page' &&
            ref.location.page === patch.frame.page &&
            ref.location.validationStatus === 'verified'
        )
    )
  return candidates.length === 1 && !isDeepStrictEqual(patch.frame, candidates[0].ocrPageFrame)
}

/** A corrected revision retains the actual OCR cache-record identity, even
 * though its view name changes. Reuse only that same uniquely verified record,
 * exact unchanged text and exact input-page frame; never use a model bbox or a
 * text-only page match as correspondence authority. */
export function mapOcrRegionRecord(span: SourceSpanRef, oldIR: SourceIR, newIR: SourceIR): SourceSpanRef | null {
  const old = oldIR.nodes.find((node) => node.id === span.unitId)
  if (
    !sameSource(oldIR.rootRef, newIR.rootRef) ||
    span.location.kind !== 'native' ||
    !old?.ocrPageFrame ||
    oldIR.snapshotHash !== newIR.snapshotHash ||
    span.location.validationStatus !== 'verified' ||
    !old.nativeRefs.some((ref) => isDeepStrictEqual({ ...ref, textRange: undefined }, { ...span, textRange: undefined }))
  )
    return null
  const recordId = span.location.recordId,
    candidates = newIR.nodes.flatMap((node) =>
      node.text !== old.text || node.kind !== old.kind || !isDeepStrictEqual(old.ocrPageFrame, node.ocrPageFrame)
        ? []
        : node.nativeRefs.filter(
            (ref) =>
              ref.location.kind === 'native' &&
              ref.location.recordId === recordId &&
              ref.location.validationStatus === 'verified' &&
              ['unit', 'exact'].includes(ref.location.precision) &&
              (span.location.precision !== 'exact' || ref.location.precision === 'exact')
          )
    )
  if (candidates.length !== 1) return null
  const candidate = candidates[0]
  if (!span.textRange) return structuredClone(candidate)
  try {
    const oldMap = createSourceTextMap(oldIR),
      newMap = createSourceTextMap(newIR),
      map = oldIR.sourceMaps.find((map) => map.nativeSpan.unitId === old.id)!,
      requested = oldMap.resolve(span),
      selected = newMap.slice(candidate.unitId, span.textRange.start - map.canonicalStart, span.textRange.end - map.canonicalStart)
    if (requested.text !== selected.text) return null
    return { ...candidate, textRange: selected.span.textRange }
  } catch {
    return null
  }
}
