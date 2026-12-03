import type { OverrideConflict } from '@shared/knowledgeHealth'
import type { SourceSpanRef } from '@shared/ragCore'
import { overridePositionLabel, type OverridePositionLabels, type OverrideTargetChoice } from './overrideTargetLabels'

export function OverrideAnchorComparison({
  id,
  slot,
  original,
  originalTexts,
  candidate,
  selection,
  positionLabels,
  text
}: {
  id: string
  slot: number
  original: SourceSpanRef
  originalTexts: OverrideConflict['originalTexts']
  candidate?: OverrideTargetChoice
  selection?: { start: number; end: number }
  positionLabels: OverridePositionLabels
  text: (key: string) => string
}) {
  // A compound operation may include refs outside this constraint's supplied
  // text. Only the exact authorized source slot can provide its old body.
  const originalText = originalTexts?.find((item) => JSON.stringify(item.span) === JSON.stringify(original))?.text,
    characters = candidate?.text === null || candidate?.text === undefined ? null : [...candidate.text],
    validRange =
      !!selection &&
      Number.isSafeInteger(selection.start) &&
      Number.isSafeInteger(selection.end) &&
      selection.start >= 0 &&
      selection.end > selection.start &&
      !!characters &&
      selection.end <= characters.length,
    hasRange = !!candidate?.span.textRange && characters !== null,
    nativePosition = candidate && overridePositionLabel({ ...candidate.span, textRange: undefined }, positionLabels),
    targetPosition = candidate
      ? hasRange
        ? validRange
          ? [
              nativePosition === positionLabels.unavailable ? null : nativePosition,
              positionLabels.range(candidate.span.textRange!.start + selection!.start + 1, candidate.span.textRange!.start + selection!.end)
            ]
              .filter(Boolean)
              .join(' · ')
          : null
        : overridePositionLabel(candidate.span, positionLabels)
      : null
  const bodyClass = 'max-h-48 min-w-0 overflow-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere]'
  return (
    <div id={id} data-testid="override-anchor-comparison" data-slot={slot} className="grid min-w-0 grid-cols-2 items-start gap-2">
      <section
        data-testid="override-original-comparison"
        aria-label={`${text('originalComparison')} ${slot}`}
        className="min-w-0 space-y-1 rounded-md border border-border p-2"
      >
        <h4 className="text-xs font-medium">
          {text('originalComparison')} {slot}
        </h4>
        <p className="break-words text-xs text-muted">{overridePositionLabel(original, positionLabels)}</p>
        {typeof originalText === 'string' ? (
          <blockquote tabIndex={0} data-testid="override-original-text" className={bodyClass}>
            {originalText || text('emptyComparisonText')}
          </blockquote>
        ) : (
          <p className="text-xs text-muted">{text('originalTextUnavailable')}</p>
        )}
      </section>
      <section
        data-testid="override-target-comparison"
        aria-label={`${text('targetComparison')} ${slot}`}
        className="min-w-0 space-y-1 rounded-md border border-border p-2"
      >
        <h4 className="text-xs font-medium">
          {text('targetComparison')} {slot}
        </h4>
        {!candidate ? (
          <p className="text-xs text-muted">{text('targetNotSelected')}</p>
        ) : (
          <>
            {targetPosition && (
              <p data-testid="override-target-range" className="break-words text-xs text-muted">
                {targetPosition}
              </p>
            )}
            {characters === null ? (
              <p className="text-xs text-muted">{text('targetTextUnavailable')}</p>
            ) : hasRange && !validRange ? (
              <p className="text-xs text-destructive">{text('invalidComparisonRange')}</p>
            ) : (
              <blockquote tabIndex={0} data-testid="override-target-text" className={bodyClass}>
                {hasRange ? (
                  <>
                    {characters.slice(0, selection!.start).join('')}
                    <mark data-testid="override-selected-text">{characters.slice(selection!.start, selection!.end).join('')}</mark>
                    {characters.slice(selection!.end).join('')}
                  </>
                ) : (
                  candidate.text || text('emptyComparisonText')
                )}
              </blockquote>
            )}
          </>
        )}
      </section>
    </div>
  )
}
