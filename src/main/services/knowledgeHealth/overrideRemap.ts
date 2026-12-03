import type { HealthPatch } from '@shared/knowledgeHealth'
import type { SourceSpanRef, ManualBoundaryConstraint } from '@shared/ragCore'
import { payloadHash } from '../../db/derivedPayloads'
import { mapPatchSpans, type ValidatedDraftPatch } from './draftValidation'
import { createDraftSourceValues } from './draftSourceValues'
import { createOverrideRelationReplay } from './overrideRelations'
import type { RebaseRevision, SavedDraftConstraint } from './drafts'
import type { ReplayedPatch } from './overridePatches'
import { remapOcrRegion } from './ocrRegions'
import { remapMediaTime } from './mediaTimes'
import { remapSpeakerReference } from './speakerReferences'

/** Stable order of every distinct editable source ref, including normalized
 * compound intent and the original relation pre-image. Synthetic split points
 * are derived from the two explicitly chosen adjacent ranges. */
export function overrideRemapAnchors(sources: readonly SavedDraftConstraint[]): SourceSpanRef[] {
  const refs = new Map<string, SourceSpanRef>(),
    original = sources[0]?.patch
  if (!original) throw new Error('NO_PAYLOAD')
  const add = (span: SourceSpanRef) => {
    refs.set(JSON.stringify(span), span)
    return span
  }
  mapPatchSpans(original, (span) => (original.type === 'chunk_split' && span === original.splitAnchor ? span : add(span)))
  for (const source of sources) {
    source.anchors.forEach(add)
    for (const boundary of source.boundaries) {
      boundary.anchors.forEach(add)
      if (boundary.intent.type === 'must_link') boundary.intent.spans.forEach(add)
      else {
        add(boundary.intent.left)
        add(boundary.intent.right)
      }
    }
    if (source.relationBefore) {
      add(source.relationBefore.from)
      add(source.relationBefore.to)
    }
  }
  return [...refs.values()]
}

/** Data-only construction of an explicit human remap. The main owner must
 * authorize the real plan, validate the complete result and append its audit. */
export function remapOverridePatch(
  sources: readonly SavedDraftConstraint[],
  targets: readonly SourceSpanRef[],
  target: RebaseRevision,
  priorRelations: readonly NonNullable<ValidatedDraftPatch['relationEdit']>[] = []
): ReplayedPatch {
  const anchors = overrideRemapAnchors(sources),
    original = sources[0].patch
  if (
    (original.type === 'media_time' || original.type === 'speaker_reference') &&
    original.mediaRef.sourceSnapshotHash !== target.revision.sourceIR!.snapshotHash
  )
    throw new Error('MEDIA_TIME_SOURCE_CHANGED')
  if (
    targets.length !== anchors.length ||
    targets.some(
      (span) =>
        span.revisionId !== target.revision.revision.id ||
        span.rootRef.vaultId !== target.ref.vaultId ||
        span.rootRef.entityType !== target.ref.entityType ||
        span.rootRef.entityId !== target.ref.entityId ||
        span.sourceSnapshotHash !== target.revision.sourceIR!.snapshotHash
    )
  )
    throw new Error('INVALID_INPUT')
  const mapping = new Map(anchors.map((span, index) => [JSON.stringify(span), targets[index]])),
    map = (span: SourceSpanRef) => {
      const mapped = mapping.get(JSON.stringify(span))
      if (!mapped) throw new Error('INVALID_INPUT')
      return mapped
    },
    values = createDraftSourceValues(
      target.revision.sourceIR!,
      target.revision.units.map((item) => item.unit)
    ),
    boundaries = sources
      .flatMap((source) => source.boundaries)
      .map((boundary): ManualBoundaryConstraint => ({
        ...boundary,
        baseRevisionId: target.revision.revision.id,
        anchors: boundary.anchors.map(map),
        beforeHash: payloadHash(boundary.anchors.map((span) => values.text(map(span))).join('')),
        intent:
          boundary.intent.type === 'must_link'
            ? { ...boundary.intent, spans: boundary.intent.spans.map(map) }
            : { ...boundary.intent, left: map(boundary.intent.left), right: map(boundary.intent.right) }
      }))
  let point: SourceSpanRef | undefined
  if (original.type === 'chunk_split') {
    const split = boundaries.find((boundary) => boundary.intent.type === 'must_separate')?.intent
    if (
      !split ||
      split.type !== 'must_separate' ||
      !split.left.textRange ||
      !split.right.textRange ||
      split.left.unitId !== split.right.unitId ||
      split.left.view !== split.right.view ||
      split.left.textRange.end !== split.right.textRange.start
    )
      throw new Error('INVALID_INPUT')
    const { textRange: _range, ...native } = split.left
    point = {
      ...native,
      location: {
        kind: 'text',
        unitId: native.unitId,
        start: split.left.textRange.end,
        end: split.left.textRange.end,
        precision: 'exact',
        validationStatus: 'verified',
        revisionId: target.revision.revision.id
      }
    }
  }
  let patch: HealthPatch = mapPatchSpans(original, (span) =>
    original.type === 'chunk_split' && span === original.splitAnchor ? point! : map(span)
  )
  patch.baseRevisionId = target.revision.revision.id
  patch.beforeHash = payloadHash(values.text(patch.anchor))
  if (patch.type === 'ocr_region') patch = remapOcrRegion(patch, target.revision.sourceIR!, true)
  if (patch.type === 'media_time') patch = remapMediaTime(patch, target.revision.sourceIR!, true)
  if (patch.type === 'speaker_reference') patch = remapSpeakerReference(patch, target.revision.sourceIR!)
  if (patch.type === 'table_correct') {
    const cells = patch.cellRefs.map((span) => span.location)
    if (cells.some((cell) => cell.kind !== 'sheet')) throw new Error('INVALID_INPUT')
    const sheets = cells.filter((cell) => cell.kind === 'sheet'),
      first = sheets[0],
      column = (n: number) => {
        let result = ''
        for (; n > 0; n = Math.floor((n - 1) / 26)) result = String.fromCharCode(65 + ((n - 1) % 26)) + result
        return result
      }
    patch.sheetId = first.sheetId
    patch.region =
      column(Math.min(...sheets.map((cell) => cell.columnStart))) +
      Math.min(...sheets.map((cell) => cell.rowStart)) +
      ':' +
      column(Math.max(...sheets.map((cell) => cell.columnEnd))) +
      Math.max(...sheets.map((cell) => cell.rowEnd))
    patch.machineValue = values.table(patch.cellRefs[0], patch.field)
  }
  if (patch.type === 'relation_edit' && original.type === 'relation_edit') {
    const replay = createOverrideRelationReplay(
      target.revision.sourceIR!,
      target.revision.units.map((item) => item.unit),
      priorRelations
    )(original, patch, sources[0].relationBefore, (span) => ({ state: 'mapped', candidate: map(span) }))
    if (replay.state !== 'mapped') throw new Error('DRAFT_CONFLICT')
    patch = replay.patch
  }
  return { patch, boundaries }
}
