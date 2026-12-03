import { useState } from 'react'
import { useHealthText, type HealthText } from './useHealthText'
import type { SourceSpanRef } from '@shared/ragCore'
import type { MultimodalVerification, MultimodalEditTarget, MultimodalKind } from '@shared/knowledgeMultimodal'
import { Button } from '@/components/ui/shadcn-button'
import { Badge } from '@/components/ui/badge'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { TechnicalDetails } from './TechnicalDetails'

function readablePosition(span: SourceSpanRef, text: HealthText) {
  const value = span.location
  switch (value.kind) {
    case 'media':
      return `${value.startMs}–${value.endMs} ms${value.frame === undefined ? '' : ' · ' + text('frame', { frame: value.frame })}`
    case 'page':
      return text('page', { page: value.page })
    case 'sheet':
      return `${value.sheetName || text('positionType.sheet')} · ${value.region}`
    case 'slide':
      return text('slide', { slide: value.slide })
    case 'code':
      return text('lines', { start: value.lineStart, end: value.lineEnd })
    default:
      return text(`positionType.${value.kind}`)
  }
}

function technicalPosition(span: SourceSpanRef) {
  const value = span.location
  if (value.kind === 'media')
    return `${value.startMs}–${value.endMs} ms${value.frame !== undefined ? ` · frame ${value.frame}` : ''}${value.speakerRef ? ` · ${value.speakerRef}` : ''}`
  if (value.kind === 'page') return `page ${value.page}${value.rects?.length ? ` · ${JSON.stringify(value.rects)}` : ''}`
  if (value.kind === 'sheet') return `${value.sheetId} · ${value.region}`
  if (value.kind === 'native') return value.recordId
  if (value.kind === 'block') return value.blockId
  if (value.kind === 'field') return JSON.stringify(value.fieldPath)
  return value.kind
}
/** A result viewer, not another editor or job runner. Parent callbacks use the
 * existing source-preview and ParsingDraft lifetime/authorization owners. */
export function MultimodalVerifier({
  view,
  advanced = false,
  onLocate,
  onEdit,
  onNext
}: {
  view: MultimodalVerification
  advanced?: boolean
  onLocate?: (span: SourceSpanRef) => void
  onEdit?: (target: MultimodalEditTarget) => void
  onNext?: (cursor: string) => void
}) {
  const text = useHealthText('multimodalVerification'),
    [selection, setSelection] = useState<string | null>(null),
    records = view.state === 'available' ? view.records : [],
    selected = records.find((record) => record.nodeId === selection) ?? records[0] ?? null,
    genericOperation = selected?.edit?.operations.find((operation) => !['media_time', 'speaker_reference'].includes(operation)),
    mediaCue = selected?.kinds.some((kind) => kind === 'speaker' || kind === 'time_range')
  return (
    <section aria-label={text('title')} data-testid="multimodal-verifier" className="space-y-3">
      <h3 className="font-medium">{text('title')}</h3>
      <p>{text('recorded')}</p>
      <p>{text('engines')}</p>
      {advanced && view.state === 'available' && (
        <TechnicalDetails>
          <p>
            {text('selected')}: {view.revisionId}
          </p>
          <p>{view.snapshotHash}</p>
          <p>{view.reasonCodes.join(' · ')}</p>
        </TechnicalDetails>
      )}
      <dl className="grid gap-2 sm:grid-cols-2" data-testid="multimodal-summaries">
        {view.summaries.map((summary) => (
          <div key={summary.kind}>
            <dt>{text(summary.kind)}</dt>
            <dd>
              {text(view.state === 'available' ? summary.state : 'unknown')} ·{' '}
              {view.state === 'available' && summary.recordCount.state === 'known' ? summary.recordCount.value : text('unknown')}
            </dd>
          </div>
        ))}
      </dl>
      {view.state !== 'available' ? (
        <Alert>
          <AlertDescription>{text(view.state === 'restricted' ? 'restricted' : 'missing')}</AlertDescription>
        </Alert>
      ) : (
        <>
          {records.length === 0 ? (
            <p>{text('empty')}</p>
          ) : (
            <div className="flex flex-wrap gap-2" aria-label={text('recorded')}>
              {records.map((record, index) => (
                <Button
                  key={record.nodeId}
                  variant={selected?.nodeId === record.nodeId ? 'secondary' : 'ghost'}
                  aria-pressed={selected?.nodeId === record.nodeId}
                  onClick={() => setSelection(record.nodeId)}
                  data-testid="multimodal-record-choice"
                >
                  {index + 1}. {record.kinds.map((kind) => text(kind)).join(' / ')}
                </Button>
              ))}
            </div>
          )}
          {selected && (
            <article className="space-y-3" data-testid="multimodal-selected-record">
              <div className="flex flex-wrap gap-2">
                {selected.kinds.map((kind: MultimodalKind) => (
                  <Badge key={kind} variant="secondary">
                    {text(kind)}
                  </Badge>
                ))}
              </div>
              <p>
                {text('basis')}:{' '}
                <Badge variant="outline" data-testid="multimodal-text-basis">
                  {text(selected.basis)}
                </Badge>
              </p>
              {selected.speakerBasis && (
                <p data-testid="multimodal-speaker-basis">
                  {text(
                    selected.speakerBasis === 'source'
                      ? 'speakerSource'
                      : selected.speakerBasis === 'model'
                        ? 'speakerModel'
                        : 'speakerUnknown'
                  )}
                </p>
              )}
              {selected.structureBasis === 'model' && <p>{text('modelStructure')}</p>}
              <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words" data-testid="multimodal-text">
                {selected.text ?? text('noText')}
              </pre>
              {selected.cell?.formula !== null && selected.cell?.formula !== undefined && (
                <dl>
                  <dt>{text('expression')}</dt>
                  <dd>
                    <code>{selected.cell.formula}</code>
                  </dd>
                  <dt>{text('cache')}</dt>
                  <dd data-testid="multimodal-cached-value">
                    {selected.cell.cachedValue === null ? text('unknown') : String(selected.cell.cachedValue)}
                  </dd>
                  <dt>{text('cacheState')}</dt>
                  <dd>{selected.cell.cacheState ? text(`cacheStates.${selected.cell.cacheState}`) : text('unknown')}</dd>
                </dl>
              )}
              <h4>{text('locations')}</h4>
              <ul>
                {selected.nativeRefs.map((span, index) => (
                  <li key={index}>
                    {readablePosition(span, text)} · {span.location.validationStatus === 'verified' ? text('verified') : text('unverified')}{' '}
                    · {text(`precision.${span.location.precision}`)}
                  </li>
                ))}
              </ul>
              {selected.humanRegion && (
                <div>
                  <h4>{text('humanRegion')}</h4>
                  <pre className="whitespace-pre-wrap break-words">{JSON.stringify(selected.humanRegion.rects)}</pre>
                </div>
              )}
              {selected.humanTime && (
                <dl data-testid="multimodal-human-time">
                  <dt>{text('humanTime')}</dt>
                  <dd>
                    {selected.humanTime.range.startMs}–{selected.humanTime.range.endMs} ms
                  </dd>
                </dl>
              )}
              {selected.humanSpeaker && (
                <div data-testid="multimodal-human-speaker">
                  <h4>{text('humanSpeaker')}</h4>
                  {selected.humanSpeaker.reference.kind === 'label' ? (
                    <p>
                      {text('humanLabel')}: {selected.humanSpeaker.reference.label}
                    </p>
                  ) : (
                    <>
                      <p data-testid="multimodal-person-readability">
                        {text(
                          selected.speakerReadability.state === 'available'
                            ? 'personAvailable'
                            : selected.speakerReadability.state === 'unavailable'
                              ? 'personUnavailable'
                              : 'personUnknown'
                        )}
                      </p>
                      {advanced && (
                        <TechnicalDetails>
                          <p>
                            {text('personOpaque')}: {selected.humanSpeaker.reference.personRef.personId}
                          </p>
                          {'reasonCode' in selected.speakerReadability && <p>{selected.speakerReadability.reasonCode}</p>}
                        </TechnicalDetails>
                      )}
                    </>
                  )}
                </div>
              )}
              {selected.auxiliary.map((field, index) => (
                <div key={index} data-testid="multimodal-auxiliary">
                  <Badge variant="outline">
                    {text(field.origin === 'human' ? 'human' : 'auxModel')} · {field.field}
                  </Badge>
                  <p className="whitespace-pre-wrap break-words">{field.value}</p>
                </div>
              ))}
              {advanced && (selected.nativeRefs.length > 0 || selected.reasonCodes.length > 0) && (
                <TechnicalDetails>
                  {selected.nativeRefs.map((span, index) => (
                    <p key={index}>{technicalPosition(span)}</p>
                  ))}
                  {selected.reasonCodes.map((reason) => (
                    <p key={reason}>{reason}</p>
                  ))}
                </TechnicalDetails>
              )}
              {mediaCue && !selected.edit?.operations.some((operation) => ['media_time', 'speaker_reference'].includes(operation)) && (
                <p>{text('cueUnavailable')}</p>
              )}
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="secondary"
                  disabled={!selected.navigation || !onLocate}
                  onClick={() => {
                    if (selected.navigation) onLocate?.(selected.navigation)
                  }}
                  data-testid="multimodal-locate"
                >
                  {text('locate')}
                </Button>
                {genericOperation && (
                  <Button
                    variant="secondary"
                    disabled={!onEdit}
                    onClick={() => {
                      if (selected.edit) onEdit?.({ ...selected.edit, operation: genericOperation })
                    }}
                    data-testid="multimodal-edit"
                  >
                    {text('edit')}
                  </Button>
                )}
                {mediaCue && (
                  <>
                    <Button
                      variant="secondary"
                      disabled={!selected.edit?.operations.includes('media_time') || !onEdit}
                      onClick={() => {
                        if (selected.edit?.operations.includes('media_time')) onEdit?.({ ...selected.edit, operation: 'media_time' })
                      }}
                      data-testid="multimodal-media-time-edit"
                    >
                      {text('mediaTimeEdit')}
                    </Button>
                    <Button
                      variant="secondary"
                      disabled={!selected.edit?.operations.includes('speaker_reference') || !onEdit}
                      onClick={() => {
                        if (selected.edit?.operations.includes('speaker_reference'))
                          onEdit?.({ ...selected.edit, operation: 'speaker_reference' })
                      }}
                      data-testid="multimodal-speaker-reference-edit"
                    >
                      {text('speakerEdit')}
                    </Button>
                  </>
                )}
              </div>
              <p>{onEdit ? text('draft') : text('readOnly')}</p>
            </article>
          )}
          {view.nextCursor && (
            <Button variant="secondary" disabled={!onNext} onClick={() => onNext?.(view.nextCursor!)} data-testid="multimodal-next">
              {text('next')}
            </Button>
          )}
        </>
      )}
    </section>
  )
}
