import type { HealthPatch } from '@shared/knowledgeHealth'
import type { SourceSpanRef } from '@shared/ragCore'
import type { ParsingEditorMessages } from './messages'
import { nativeLocation } from './nativeRisk'
import { TechnicalDetails } from './TechnicalDetails'

function formatSpanPosition(span: SourceSpanRef, revealIdentifiers: boolean) {
  const position = nativeLocation(span.location, revealIdentifiers) ?? (revealIdentifiers ? span.unitId : null),
    range = span.textRange ? `${span.textRange.start}–${span.textRange.end}` : null
  return [position, range].filter(Boolean).join(' · ')
}

export function spanPosition(span: SourceSpanRef) {
  return formatSpanPosition(span, true)
}

export function readableSpanPosition(span: SourceSpanRef) {
  return formatSpanPosition(span, false)
}

function patchText(patch: HealthPatch, m: ParsingEditorMessages, revealIdentifiers: boolean): string {
  const position = (span: SourceSpanRef) => formatSpanPosition(span, revealIdentifiers) || m.sourceAnchors
  let value: string
  switch (patch.type) {
    case 'text_correct':
      value = patch.replacementText
      break
    case 'ocr_region':
      value = `${m.humanRegion} · ${position(patch.pageRef)}\n${m.beforeValue}: ${JSON.stringify(patch.beforeRects)}\n${m.afterValue}: ${JSON.stringify(patch.rects)}`
      break
    case 'media_time': {
      const before = patch.beforeRange ? `${patch.beforeRange.startMs}–${patch.beforeRange.endMs} ms` : m.noHumanTime
      const after = patch.range ? `${patch.range.startMs}–${patch.range.endMs} ms` : m.removeTimeOverride
      value = `${m.humanTime} · ${position(patch.mediaRef)}\n${m.beforeValue}: ${before}\n${m.afterValue}: ${after}\n${m.nativeTimePreserved}`
      break
    }
    case 'speaker_reference': {
      const format = (reference: NonNullable<typeof patch.reference>) =>
        reference.kind === 'label'
          ? reference.label
          : revealIdentifiers
            ? `${m.opaquePersonReference}: ${reference.personRef.profileRef} / ${reference.personRef.personId} / ${reference.personRef.creationRef}`
            : m.opaquePersonReference
      const before = patch.beforeReference ? format(patch.beforeReference) : m.noHumanSpeakerReference
      const after = patch.reference ? format(patch.reference) : m.removeSpeakerReference
      value = `${m.humanSpeakerReference} · ${position(patch.mediaRef)}\n${m.beforeValue}: ${before}\n${m.afterValue}: ${after}\n${m.nativeSpeakerPreserved}`
      break
    }
    case 'aux_edit':
      value = `${m[patch.field]}: ${patch.value}`
      break
    case 'table_correct':
      value = `${m[patch.field]}: ${JSON.stringify(patch.machineValue)} → ${JSON.stringify(patch.humanValue)}`
      break
    case 'chunk_toggle':
      value = patch.enabled ? m.enabled : m.disabled
      break
    case 'relation_edit':
      value = `${patch.edit.action} · ${m[patch.edit.relationType]}\n${position(patch.edit.from)} → ${position(patch.edit.to)}\n${patch.edit.basis ?? ''}`
      break
    case 'layout_order':
    case 'structure_move':
      value = `${position(patch.unitRef)} → ${m.parent}: ${position(patch.targetParentRef)}\n${m.position}: ${m[patch.position.type]}${'adjacentRef' in patch.position ? ' · ' + position(patch.position.adjacentRef) : ''}`
      break
    case 'chunk_split':
      value = `${position(patch.semanticUnitRef)} → ${position(patch.splitAnchor)}`
      break
    case 'chunk_merge':
      value =
        patch.semanticUnitRefs.map(position).join('\n') + (patch.targetParentRef ? `\n${m.parent}: ${position(patch.targetParentRef)}` : '')
      break
    case 'chunk_boundary':
      value = `${m.beforeValue}:\n${patch.unitRefs.map(position).join('\n')}\n${m.afterValue}:\n${(patch.newUnitSpanSets ?? patch.newSpanSet.map((span) => [span])).map((group) => group.map(position).join(' + ')).join('\n')}`
      break
  }
  return value
}

export function PatchValue({ patch, m, advanced = false }: { patch: HealthPatch; m: ParsingEditorMessages; advanced?: boolean }) {
  const readable = patchText(patch, m, false),
    technical = advanced ? patchText(patch, m, true) : readable
  return (
    <>
      <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words">{readable}</pre>
      {technical !== readable && (
        <TechnicalDetails>
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words">{technical}</pre>
        </TechnicalDetails>
      )}
    </>
  )
}
