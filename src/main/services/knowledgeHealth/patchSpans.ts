import type { HealthPatch } from '@shared/knowledgeHealth'
import type { SourceSpanRef } from '@shared/ragCore'

/** The only traversal of editable source refs; strings in table/aux values remain opaque. */
export function mapPatchSpans(patch: HealthPatch, map: (span: SourceSpanRef) => SourceSpanRef): HealthPatch {
  const base = { ...patch, anchor: map(patch.anchor) }
  switch (patch.type) {
    case 'text_correct':
      return { ...base, type: patch.type, targetSpan: map(patch.targetSpan), replacementText: patch.replacementText, reason: patch.reason }
    case 'ocr_region':
      return { ...patch, anchor: base.anchor, unitRef: map(patch.unitRef), pageRef: map(patch.pageRef) }
    case 'media_time':
      return { ...patch, anchor: base.anchor, unitRef: map(patch.unitRef), mediaRef: map(patch.mediaRef) }
    case 'speaker_reference':
      return { ...patch, anchor: base.anchor, unitRef: map(patch.unitRef), mediaRef: map(patch.mediaRef) }
    case 'layout_order':
    case 'structure_move':
      return {
        ...base,
        type: patch.type,
        unitRef: map(patch.unitRef),
        targetParentRef: map(patch.targetParentRef),
        position: 'adjacentRef' in patch.position ? { ...patch.position, adjacentRef: map(patch.position.adjacentRef) } : patch.position
      } as HealthPatch
    case 'table_correct':
      return { ...patch, anchor: base.anchor, cellRefs: patch.cellRefs.map(map) }
    case 'chunk_split':
      return { ...patch, anchor: base.anchor, semanticUnitRef: map(patch.semanticUnitRef), splitAnchor: map(patch.splitAnchor) }
    case 'chunk_merge':
      return {
        ...patch,
        anchor: base.anchor,
        semanticUnitRefs: patch.semanticUnitRefs.map(map),
        ...(patch.targetParentRef ? { targetParentRef: map(patch.targetParentRef) } : {})
      }
    case 'chunk_boundary':
      return {
        ...patch,
        anchor: base.anchor,
        unitRefs: patch.unitRefs.map(map),
        newSpanSet: patch.newSpanSet.map(map),
        ...(patch.newUnitSpanSets ? { newUnitSpanSets: patch.newUnitSpanSets.map((group) => group.map(map)) } : {})
      }
    case 'chunk_toggle':
      return { ...patch, anchor: base.anchor, semanticUnitRef: map(patch.semanticUnitRef) }
    case 'relation_edit':
      return { ...patch, anchor: base.anchor, edit: { ...patch.edit, from: map(patch.edit.from), to: map(patch.edit.to) } }
    case 'aux_edit':
      return { ...patch, anchor: base.anchor, unitRef: map(patch.unitRef) }
  }
}
