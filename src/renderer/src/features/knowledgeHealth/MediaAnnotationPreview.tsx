import type { ChangePreview } from '@shared/knowledgeHealth'
import type { SpeakerReferenceValue } from '@shared/personReference'
import { useHealthText } from './useHealthText'
import { TechnicalDetails } from './TechnicalDetails'

/** Main supplies the observed duration and applied before/after records. No
 * duration or person name is inferred from a native cue or an opaque reference. */
export function MediaAnnotationPreview({
  preview,
  advanced = false
}: {
  preview: Pick<ChangePreview, 'patches' | 'mediaTimeChanges' | 'speakerReferenceChanges'>
  advanced?: boolean
}) {
  const text = useHealthText('multimodalEditing'),
    reference = (value: SpeakerReferenceValue | null, personLabel: 'personLinked' | 'personSelected') =>
      value === null ? text('none') : value.kind === 'label' ? value.label : text(personLabel)
  return (
    <>
      {preview.mediaTimeChanges?.map((change) => (
        <section key={change.nodeId} className="mt-3 flex flex-col gap-2 rounded-md border p-3" data-testid="health-media-time-preview">
          <h4 className="font-medium">{text('timeTitle')}</h4>
          <p>
            {text('nativeRange')}:{' '}
            {change.nativeRef.location.kind === 'media'
              ? `${change.nativeRef.location.startMs}–${change.nativeRef.location.endMs} ms`
              : text('unknown')}
          </p>
          <p>
            {text('before')}: {change.before ? `${change.before.range.startMs}–${change.before.range.endMs} ms` : text('none')}
          </p>
          <p>
            {text('after')}: {change.after ? `${change.after.range.startMs}–${change.after.range.endMs} ms` : text('none')}
          </p>
          <p data-testid="health-media-preview-duration">
            {text('duration')}: {change.durationMs.state === 'known' ? `${change.durationMs.value} ms` : text('unknown')}
          </p>
          <p className="text-xs text-muted-foreground">{text('durationHelp')}</p>
          {advanced && change.durationMs.state !== 'known' && <TechnicalDetails>{change.durationMs.reasonCode}</TechnicalDetails>}
        </section>
      ))}
      {preview.speakerReferenceChanges?.map((change) => {
        const nativeSpeaker = change.nativeRef.location.kind === 'media' ? change.nativeRef.location.speakerRef : undefined,
          before = change.before?.reference ?? null,
          after = change.after?.reference ?? null
        return (
          <section
            key={change.nodeId}
            className="mt-3 flex flex-col gap-2 rounded-md border p-3"
            data-testid="health-media-speaker-preview"
          >
            <h4 className="font-medium">{text('speakerTitle')}</h4>
            <p>
              {text('originalSpeaker')}: {text(nativeSpeaker ? 'speakerRecorded' : 'unknown')}
            </p>
            <p className="whitespace-pre-wrap break-words">
              {text('before')}: {reference(before, 'personLinked')}
            </p>
            <p className="whitespace-pre-wrap break-words">
              {text('after')}: {reference(after, 'personSelected')}
            </p>
            {advanced && (nativeSpeaker || before?.kind === 'person' || after?.kind === 'person') && (
              <TechnicalDetails>
                {nativeSpeaker && (
                  <p>
                    {text('originalSpeaker')}: {nativeSpeaker}
                  </p>
                )}
                {(
                  [
                    ['before', before],
                    ['after', after]
                  ] as const
                ).map(([label, value]) =>
                  value?.kind === 'person' ? (
                    <p key={label}>
                      {text(label)}: {value.personRef.profileRef} / {value.personRef.personId} / {value.personRef.creationRef}
                    </p>
                  ) : null
                )}
              </TechnicalDetails>
            )}
          </section>
        )
      })}
      {((!preview.mediaTimeChanges && preview.patches.some((patch) => patch.type === 'media_time')) ||
        (!preview.speakerReferenceChanges && preview.patches.some((patch) => patch.type === 'speaker_reference'))) && (
        <p role="status">{text('notCollected')}</p>
      )}
    </>
  )
}
