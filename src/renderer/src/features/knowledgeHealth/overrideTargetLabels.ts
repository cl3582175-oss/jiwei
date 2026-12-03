import type { SourceSpanRef } from '@shared/ragCore'
import { nativeLocation } from './nativeRisk'

export type OverrideTargetChoice = { span: SourceSpanRef; text: string | null }
export type OverridePositionLabels = { range: (start: number, end: number) => string; unavailable: string }

export function overridePositionLabel(span: SourceSpanRef, labels: OverridePositionLabels): string {
  const location = span.location,
    // Native record/block/message identifiers are identities, not readable
    // coordinates. Keep the separately captured canonical range explicit.
    native =
      ['native', 'block', 'message'].includes(location.kind) || (location.kind === 'text' && span.textRange)
        ? null
        : nativeLocation(location),
    range = span.textRange ? labels.range(span.textRange.start + 1, span.textRange.end) : null
  return [native, range].filter(Boolean).join(' · ') || labels.unavailable
}

export function overrideTargetLabel(choice: OverrideTargetChoice, labels: OverridePositionLabels): string {
  return [overridePositionLabel(choice.span, labels), choice.text].filter(Boolean).join(' · ')
}
