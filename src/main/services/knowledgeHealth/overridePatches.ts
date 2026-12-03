import type { HealthPatch } from '@shared/knowledgeHealth'
import type { ManualBoundaryConstraint, SourceIR, SourceSpanRef } from '@shared/ragCore'
import type { SavedDraftConstraint, RebaseConstraintGroup, RebaseRevision } from './drafts'
import { createOverrideAnchorMapper, type OverrideArtifactPair } from './overrideAnchors'
import { mapPatchSpans } from './draftValidation'
import { createOverrideRelationReplay } from './overrideRelations'
import { mapOcrRegionRecord, ocrRegionFrameChanged, remapOcrRegion } from './ocrRegions'
import { mapMediaTimeRecord, mediaTimeFrameConflict, remapMediaTime } from './mediaTimes'
import { remapSpeakerReference } from './speakerReferences'

export type ReplayedPatch = { patch: HealthPatch; boundaries: ManualBoundaryConstraint[] }
export type PatchMapping =
  | ({ state: 'mapped'; reasonCode: 'UNIQUE_VERIFIED_MAPPING' | 'UNIQUE_RETAINED_CUE_MAPPING' } & ReplayedPatch)
  | { state: 'conflicted' | 'orphaned'; reasonCode: string; patch: null; boundaries: [] }

/** Pure correspondence prepared for each actual historical source frame. The
 * caller owns all revision/record authorization; this data is not a receipt. */
export function prepareConstraintReplay(groups: readonly RebaseConstraintGroup[], target: RebaseRevision) {
  const mappers = new Map<string, ReturnType<typeof createOverrideAnchorMapper>>(),
    mappings = new Map<string, PatchMapping>(),
    replayRelation = createOverrideRelationReplay(
      target.revision.sourceIR!,
      target.revision.units.map((item) => item.unit)
    )
  for (const group of groups) {
    const revisionId = group.base.revision.revision.id,
      artifacts =
        group.base.revision.artifactBytes && target.revision.artifactBytes
          ? { oldArtifactBytes: group.base.revision.artifactBytes, newArtifactBytes: target.revision.artifactBytes }
          : undefined
    let mapper = mappers.get(revisionId)
    if (!mapper) {
      mapper = createOverrideAnchorMapper(group.base.revision.sourceIR!, target.revision.sourceIR!, artifacts)
      mappers.set(revisionId, mapper)
    }
    for (const patch of group.patches) {
      if (mappings.has(patch.operationId)) throw new Error('DRAFT_CONFLICT')
      const constraints = group.constraints.filter((item) => item.patch.operationId === patch.operationId)
      let replay = replaySavedPatch(group.base.revision.sourceIR!, target.revision.sourceIR!, constraints, artifacts, mapper)
      if (patch.type === 'relation_edit') {
        if (replay.state === 'mapped' && replay.patch.type === 'relation_edit') {
          // The selected operation may follow private operations which were
          // never materialized. Its real historical pre-image comes from the
          // complete saved-script validator; those private operations are not
          // imported into the target graph or made public constraints.
          const relation = replayRelation(patch, replay.patch, constraints[0]?.relationBefore, mapper)
          replay = relation.state === 'mapped' ? { ...replay, patch: relation.patch } : { ...relation, patch: null, boundaries: [] }
        }
      }
      mappings.set(patch.operationId, replay)
    }
  }
  return { mappers, mappings }
}

/** Data-only correspondence of already verified persisted intent. The owner
 * must read real constraints and recheck current permission/lineage itself. */
export function replaySavedPatch(
  oldIR: SourceIR,
  newIR: SourceIR,
  sources: readonly SavedDraftConstraint[],
  artifacts?: OverrideArtifactPair,
  preparedMapper?: ReturnType<typeof createOverrideAnchorMapper>
): PatchMapping {
  if (!sources.length) return { state: 'conflicted', reasonCode: 'ORIGINAL_CONSTRAINT_MISSING', patch: null, boundaries: [] }
  const original = sources[0].patch,
    map = preparedMapper ?? createOverrideAnchorMapper(oldIR, newIR, artifacts),
    revisionId = newIR.nodes[0]?.nativeRefs[0].revisionId,
    boundaries = sources.flatMap((item) => item.boundaries)
  if (original.type === 'ocr_region' && ocrRegionFrameChanged(original, oldIR, newIR))
    return { state: 'conflicted', reasonCode: 'OCR_REGION_FRAME_CHANGED', patch: null, boundaries: [] }
  if (original.type === 'media_time' || original.type === 'speaker_reference') {
    const reasonCode = mediaTimeFrameConflict(original, oldIR, newIR)
    if (reasonCode) return { state: 'conflicted', reasonCode, patch: null, boundaries: [] }
  }
  let failure: { state: 'conflicted' | 'orphaned'; reasonCode: string } | null = null
  const mapped = (span: SourceSpanRef): SourceSpanRef => {
    const result = map(span)
    if (result.state === 'mapped') return result.candidate
    const record =
      original.type === 'media_time' || original.type === 'speaker_reference'
        ? mapMediaTimeRecord(span, oldIR, newIR)
        : original.type === 'ocr_region' &&
            ['STABLE_NATIVE_IDENTITY_UNAVAILABLE', 'STABLE_NATIVE_IDENTITY_MISSING'].includes(result.reasonCode)
          ? mapOcrRegionRecord(span, oldIR, newIR)
          : null
    if (record) return record
    // A later missing ref cannot downgrade an earlier ambiguity.
    if (!failure || result.state === 'conflicted') failure = { state: result.state, reasonCode: result.reasonCode }
    return span
  }
  let point: SourceSpanRef | undefined
  if (original.type === 'chunk_split') {
    const split = boundaries.find((boundary) => boundary.intent.type === 'must_separate')
    if (!split || split.intent.type !== 'must_separate')
      return { state: 'conflicted', reasonCode: 'ORIGINAL_CONSTRAINT_MISSING', patch: null, boundaries: [] }
    const left = mapped(split.intent.left),
      right = mapped(split.intent.right)
    if (
      !failure &&
      left.unitId === right.unitId &&
      left.view === right.view &&
      left.textRange &&
      right.textRange &&
      left.textRange.end === right.textRange.start
    ) {
      const { textRange: _range, ...native } = left
      point = {
        ...native,
        location: {
          kind: 'text',
          unitId: left.unitId,
          start: left.textRange.end,
          end: left.textRange.end,
          precision: 'exact',
          validationStatus: 'verified',
          revisionId
        }
      }
    } else if (!failure) failure = { state: 'conflicted', reasonCode: 'SPLIT_POINT_NO_LONGER_CONTIGUOUS' }
  }
  let patch = mapPatchSpans(original, (span) =>
    original.type === 'chunk_split' && span === original.splitAnchor
      ? (point ?? span)
      : original.type === 'ocr_region' && span === original.pageRef
        ? span
        : mapped(span)
  )
  patch.baseRevisionId = revisionId
  const normalized = boundaries.map((boundary) => ({
    ...boundary,
    baseRevisionId: revisionId,
    anchors: boundary.anchors.map(mapped),
    intent:
      boundary.intent.type === 'must_link'
        ? { ...boundary.intent, spans: boundary.intent.spans.map(mapped) }
        : { ...boundary.intent, left: mapped(boundary.intent.left), right: mapped(boundary.intent.right) }
  }))
  if (failure) return { ...(failure as { state: 'conflicted' | 'orphaned'; reasonCode: string }), patch: null, boundaries: [] }
  if (patch.type === 'ocr_region') {
    try {
      patch = remapOcrRegion(patch, newIR)
    } catch {
      return { state: 'conflicted', reasonCode: 'OCR_REGION_FRAME_CHANGED', patch: null, boundaries: [] }
    }
  }
  if (patch.type === 'media_time') {
    try {
      patch = remapMediaTime(patch, newIR)
    } catch (error) {
      return {
        state: 'conflicted',
        reasonCode:
          error instanceof Error && error.message === 'MEDIA_TIME_SOURCE_CHANGED' ? error.message : 'MEDIA_TIME_NATIVE_FRAME_CHANGED',
        patch: null,
        boundaries: []
      }
    }
  }
  if (patch.type === 'speaker_reference') {
    try {
      patch = remapSpeakerReference(patch, newIR)
    } catch {
      return { state: 'conflicted', reasonCode: 'SPEAKER_REFERENCE_CUE_CHANGED', patch: null, boundaries: [] }
    }
  }
  return {
    state: 'mapped',
    reasonCode: ['media_time', 'speaker_reference'].includes(patch.type) ? 'UNIQUE_RETAINED_CUE_MAPPING' : 'UNIQUE_VERIFIED_MAPPING',
    patch,
    boundaries: normalized
  }
}
