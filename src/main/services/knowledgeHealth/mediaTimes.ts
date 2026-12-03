import { isDeepStrictEqual } from 'node:util'
import type { HealthPatch } from '@shared/knowledgeHealth'
import { sameSource, type SourceIR, type SourceSpanRef } from '@shared/ragCore'
import { createSourceTextMap } from '../../lib/sourceSpans'

type TimePatch = Extract<HealthPatch, { type: 'media_time' }>
const identity = (span: SourceSpanRef) => ({ ...span, textRange: undefined })
const clock = (span: SourceSpanRef) =>
  span.location.kind === 'media' ? { startMs: span.location.startMs, endMs: span.location.endMs } : null

/** The source clock is independent of a human range. A changed original never
 * inherits an old offset, even when text or segment labels happen to match. */
export function mediaTimeFrameConflict(patch: Pick<TimePatch, 'unitRef' | 'mediaRef'>, oldIR: SourceIR, newIR: SourceIR): string | null {
  if (!sameSource(oldIR.rootRef, newIR.rootRef) || patch.mediaRef.sourceSnapshotHash !== newIR.snapshotHash)
    return 'MEDIA_TIME_SOURCE_CHANGED'
  const original = oldIR.nodes.find((node) => node.id === patch.unitRef.unitId),
    originalClock = clock(patch.mediaRef)
  if (!original || !originalClock) return 'MEDIA_TIME_NATIVE_FRAME_CHANGED'
  const candidates = newIR.nodes.filter(
    (node) =>
      node.kind === original.kind &&
      node.text === original.text &&
      node.nativeRefs.some((span) => isDeepStrictEqual(clock(span), originalClock))
  )
  return candidates.length === 1 ? null : candidates.length ? 'MEDIA_TIME_CUE_AMBIGUOUS' : 'MEDIA_TIME_NATIVE_FRAME_CHANGED'
}

/** Corrected views retain original native cue coordinates. This narrow
 * fallback requires the same original, exact unchanged text and unique clock;
 * equal text alone is never correspondence authority. */
export function mapMediaTimeRecord(span: SourceSpanRef, oldIR: SourceIR, newIR: SourceIR): SourceSpanRef | null {
  const old = oldIR.nodes.find((node) => node.id === span.unitId),
    frame = clock(span)
  if (
    !old ||
    !frame ||
    !sameSource(oldIR.rootRef, newIR.rootRef) ||
    oldIR.snapshotHash !== newIR.snapshotHash ||
    span.sourceSnapshotHash !== oldIR.snapshotHash ||
    !['verified', 'unverified'].includes(span.location.validationStatus) ||
    !old.nativeRefs.some((ref) => isDeepStrictEqual(identity(ref), identity(span)))
  )
    return null
  const candidates = newIR.nodes.flatMap((node) =>
    node.kind !== old.kind || node.text !== old.text
      ? []
      : node.nativeRefs.filter(
          (ref) =>
            isDeepStrictEqual(clock(ref), frame) &&
            ['verified', 'unverified'].includes(ref.location.validationStatus) &&
            ['unit', 'exact'].includes(ref.location.precision) &&
            (span.view === 'corrected' || span.view === ref.view)
        )
  )
  if (candidates.length !== 1) return null
  const candidate = candidates[0]
  if (!span.textRange) return structuredClone(candidate)
  try {
    const oldMap = createSourceTextMap(oldIR),
      newMap = createSourceTextMap(newIR),
      map = oldIR.sourceMaps.find((map) => map.nativeSpan.unitId === old.id)!,
      oldText = oldMap.resolve(span),
      selected = newMap.slice(candidate.unitId, span.textRange.start - map.canonicalStart, span.textRange.end - map.canonicalStart)
    return oldText.text === selected.text ? { ...candidate, textRange: selected.span.textRange } : null
  } catch {
    return null
  }
}

/** Rebind only to the selected genuine cue and current human preimage. This
 * grants no write authority and does not infer a duration from observed cues. */
export function remapMediaTime(patch: TimePatch, ir: SourceIR, checkSelected = false): TimePatch {
  const node = ir.nodes.find((node) => node.id === patch.unitRef.unitId),
    frame = clock(patch.mediaRef)
  if (patch.mediaRef.sourceSnapshotHash !== ir.snapshotHash) throw new Error('MEDIA_TIME_SOURCE_CHANGED')
  if (!node || !frame || ir.formatFamily !== 'media') throw new Error('MEDIA_TIME_NATIVE_FRAME_CHANGED')
  const refs = node.nativeRefs.filter(
    (span) =>
      isDeepStrictEqual(clock(span), frame) &&
      ['verified', 'unverified'].includes(span.location.validationStatus) &&
      ['unit', 'exact'].includes(span.location.precision)
  )
  if (refs.length !== 1 || (checkSelected && !isDeepStrictEqual(identity(patch.mediaRef), identity(refs[0]))))
    throw new Error('MEDIA_TIME_NATIVE_FRAME_CHANGED')
  return { ...patch, mediaRef: structuredClone(refs[0]), beforeRange: structuredClone(node.mediaTimeOverride?.range ?? null) }
}
