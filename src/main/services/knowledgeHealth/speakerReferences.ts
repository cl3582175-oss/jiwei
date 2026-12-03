import { isDeepStrictEqual } from 'node:util'
import type { HealthPatch } from '@shared/knowledgeHealth'
import type { SourceIR } from '@shared/ragCore'
import { capturePersonReference } from '../peopleReferences'

/** Reuse the person owner for every final reference. Clearing/replacing an
 * unavailable reference does not require resurrecting the old personal row. */
export function captureSpeakerReferenceState(ir: SourceIR, patches: readonly HealthPatch[]) {
  const values = new Map(
    ir.nodes.flatMap((node) => (node.speakerReferenceOverride ? [[node.id, node.speakerReferenceOverride.reference] as const] : []))
  )
  for (const patch of patches)
    if (patch.type === 'speaker_reference') {
      if (patch.reference === null) values.delete(patch.unitRef.unitId)
      else values.set(patch.unitRef.unitId, patch.reference)
    }
  const leases: ReturnType<typeof capturePersonReference>[] = []
  try {
    for (const value of values.values()) if (value.kind === 'person') leases.push(capturePersonReference(value.personRef))
  } catch {
    throw new Error('DRAFT_CONFLICT')
  }
  return {
    assertCurrent() {
      try {
        for (const lease of leases) lease.assertCurrent()
      } catch {
        throw new Error('DRAFT_CONFLICT')
      }
    }
  }
}

/** Data-only remapping. The durable override/draft owner must still obtain
 * actual cue authority and current profile leases before accepting this patch. */
export function remapSpeakerReference(patch: Extract<HealthPatch, { type: 'speaker_reference' }>, ir: SourceIR) {
  if (patch.mediaRef.sourceSnapshotHash !== ir.snapshotHash) throw new Error('SPEAKER_REFERENCE_SOURCE_CHANGED')
  const node = ir.nodes.find((node) => node.id === patch.unitRef.unitId),
    location = patch.mediaRef.location
  if (!node || location.kind !== 'media') throw new Error('SPEAKER_REFERENCE_CUE_CHANGED')
  const refs = node.nativeRefs.filter(
    (ref) =>
      ref.location.kind === 'media' &&
      ref.location.startMs === location.startMs &&
      ref.location.endMs === location.endMs &&
      (ref.location.speakerRef ?? null) === (location.speakerRef ?? null) &&
      (ref.location.segmentId ?? null) === (location.segmentId ?? null) &&
      ['unit', 'exact'].includes(ref.location.precision)
  )
  if (refs.length !== 1 || !isDeepStrictEqual({ ...refs[0], textRange: undefined }, { ...patch.mediaRef, textRange: undefined }))
    throw new Error('SPEAKER_REFERENCE_CUE_CHANGED')
  return {
    ...patch,
    mediaRef: structuredClone(refs[0]),
    beforeReference: structuredClone(node.speakerReferenceOverride?.reference ?? null)
  }
}
