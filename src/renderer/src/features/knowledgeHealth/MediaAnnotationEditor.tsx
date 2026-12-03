import { useEffect, useState, useSyncExternalStore } from 'react'
import { useQuery } from '@tanstack/react-query'
import { v7 as uuidv7 } from 'uuid'
import type { HealthPatch } from '@shared/knowledgeHealth'
import type { MultimodalEditTarget } from '@shared/knowledgeMultimodal'
import { MediaTimeRangeSchema } from '@shared/mediaTime'
import { SpeakerReferenceValueSchema, type SpeakerReferenceValue } from '@shared/personReference'
import { PatchSchema } from '@shared/knowledgeHealthSchemas'
import { Button } from '@/components/ui/shadcn-button'
import { Field, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { Alert, AlertDescription } from '@/components/ui/alert'
import type { ParsingDraftOwner, MediaAnnotationFieldInput } from './parsingDraft'
import { healthRequest } from './queries'
import { useHealthText } from './useHealthText'
import { TechnicalDetails } from './TechnicalDetails'

/** This form only stages typed intents in the existing ParsingDraft. Names
 * from the explicit picker never enter either working patches or its input cache. */
export function MediaAnnotationEditor({
  target,
  owner,
  disabled,
  advanced = false
}: {
  target: MultimodalEditTarget
  owner: ParsingDraftOwner
  disabled: boolean
  advanced?: boolean
}) {
  const text = useHealthText('multimodalEditing'),
    state = useSyncExternalStore(owner.subscribe, owner.getSnapshot),
    [error, setError] = useState<string | null>(null),
    [peopleOpen, setPeopleOpen] = useState(false),
    [peopleEpoch, setPeopleEpoch] = useState(0),
    mediaRef = target.mediaRef,
    native = mediaRef?.location.kind === 'media' ? mediaRef.location : null,
    time = state.patches.find(
      (patch): patch is Extract<HealthPatch, { type: 'media_time' }> =>
        patch.type === 'media_time' && patch.unitRef.unitId === target.nodeId
    ),
    speaker = state.patches.find(
      (patch): patch is Extract<HealthPatch, { type: 'speaker_reference' }> =>
        patch.type === 'speaker_reference' && patch.unitRef.unitId === target.nodeId
    ),
    storedTime = target.humanTime?.range ?? null,
    storedSpeaker = target.humanSpeaker?.reference ?? null,
    currentTime = time ? time.range : storedTime,
    currentSpeaker = speaker ? speaker.reference : storedSpeaker,
    initial: MediaAnnotationFieldInput = {
      startMs: String(currentTime?.startMs ?? native?.startMs ?? ''),
      endMs: String(currentTime?.endMs ?? native?.endMs ?? ''),
      speakerKind: currentSpeaker?.kind ?? 'label',
      label: currentSpeaker?.kind === 'label' ? currentSpeaker.label : '',
      personRef: currentSpeaker?.kind === 'person' ? currentSpeaker.personRef : null
    },
    key = `${target.nodeId}:${target.operation}`,
    identity = JSON.stringify([target, time ?? null, speaker ?? null]),
    input = owner.readMediaAnnotationInput(key, identity, initial),
    blocked =
      disabled ||
      state.pending ||
      state.invalidated ||
      !native ||
      !mediaRef ||
      !target.operations.includes(target.operation) ||
      !['media_time', 'speaker_reference'].includes(target.operation),
    people = useQuery({
      queryKey: ['knowledgeHealth', target.ref.vaultId, 'media-person-choices', target.ref, target.revisionId, mediaRef, peopleEpoch],
      queryFn: ({ signal }) =>
        healthRequest(signal, () =>
          window.jiwei.knowledgeHealth.listSpeakerReferenceChoices({
            ref: target.ref,
            revisionId: target.revisionId,
            mediaRef: mediaRef!
          })
        ),
      enabled: peopleOpen && !blocked,
      gcTime: 0,
      staleTime: 0,
      retry: false
    }),
    choices = people.data?.state === 'available' && !people.error ? people.data.choices : [],
    selectedPerson = choices.find((choice) => JSON.stringify(choice.personRef) === JSON.stringify(input.personRef)),
    range = MediaTimeRangeSchema.safeParse({
      startMs: input.startMs.trim() ? Number(input.startMs) : NaN,
      endMs: input.endMs.trim() ? Number(input.endMs) : NaN
    }),
    reference = SpeakerReferenceValueSchema.safeParse(
      input.speakerKind === 'person' ? { kind: 'person', personRef: input.personRef } : { kind: 'label', label: input.label }
    )
  useEffect(() => {
    const clear = () => {
        setPeopleOpen(false)
        setPeopleEpoch((value) => value + 1)
      },
      stops = [window.jiweiEvents.on('people:changed', clear), window.jiweiEvents.on('knowledge:invalidated', clear)]
    return () => stops.forEach((stop) => stop())
  }, [])
  const update = (patch: Partial<MediaAnnotationFieldInput>) => {
      if (!blocked && owner.updateMediaAnnotationInput(key, identity, { ...input, ...patch })) setError(null)
    },
    stage = (value: Extract<HealthPatch, { type: 'media_time' }>['range'] | SpeakerReferenceValue | null) => {
      if (blocked || !mediaRef) return
      const base = {
          operationId: uuidv7(),
          baseRevisionId: target.revisionId,
          anchor: target.anchor,
          beforeHash: target.beforeHash,
          unitRef: target.anchor,
          mediaRef
        },
        patch =
          target.operation === 'media_time'
            ? { ...base, type: 'media_time' as const, beforeRange: storedTime, range: value, reason: 'HUMAN_MEDIA_TIME_CORRECTION' }
            : {
                ...base,
                type: 'speaker_reference' as const,
                beforeReference: storedSpeaker,
                reference: value,
                reason: 'HUMAN_SPEAKER_REFERENCE'
              },
        parsed = PatchSchema.safeParse(patch)
      if (!parsed.success) {
        setError('INVALID_INPUT')
        return
      }
      setError(null)
      const unchanged = JSON.stringify(value) === JSON.stringify(target.operation === 'media_time' ? storedTime : storedSpeaker)
      owner.replace(
        (patch) => patch.type === target.operation && 'unitRef' in patch && patch.unitRef.unitId === target.nodeId,
        unchanged ? null : parsed.data
      )
    }
  if (state.invalidated) return null
  return (
    <section className="flex flex-col gap-3 rounded-md border p-3" data-testid="health-media-annotation-editor">
      <h4 className="font-medium">{text(target.operation === 'media_time' ? 'timeTitle' : 'speakerTitle')}</h4>
      <p className="text-sm">{text(target.operation === 'media_time' ? 'timeHelp' : 'speakerHelp')}</p>
      <p className="break-all text-xs">
        {text('nativeRange')}: {native ? `${native.startMs}–${native.endMs} ms` : text('unknown')}
      </p>
      {target.operation === 'media_time' ? (
        <div className="grid grid-cols-2 gap-3">
          {(['startMs', 'endMs'] as const).map((field) => (
            <Field key={field}>
              <FieldLabel htmlFor={`media-${field}-${target.nodeId}`}>{text(field === 'startMs' ? 'start' : 'end')}</FieldLabel>
              <Input
                id={`media-${field}-${target.nodeId}`}
                data-testid={`health-media-${field}`}
                type="number"
                min="0"
                step="any"
                value={input[field]}
                disabled={blocked}
                onChange={(event) => update({ [field]: event.target.value })}
              />
            </Field>
          ))}
        </div>
      ) : (
        <>
          <p className="break-all text-xs">
            {text('originalSpeaker')}: {text(native?.speakerRef ? 'speakerRecorded' : 'unknown')}
          </p>
          {target.speakerReadability.state !== 'available' && target.speakerReadability.state !== 'not_applicable' && (
            <p role="status">{text('personUnavailable')}</p>
          )}
          {advanced && (native?.speakerRef || 'reasonCode' in target.speakerReadability) && (
            <TechnicalDetails>
              {native?.speakerRef && <p>{native.speakerRef}</p>}
              {'reasonCode' in target.speakerReadability && <p>{target.speakerReadability.reasonCode}</p>}
            </TechnicalDetails>
          )}
          <Field>
            <FieldLabel htmlFor={`media-speaker-kind-${target.nodeId}`}>{text('speakerKind')}</FieldLabel>
            <NativeSelect
              id={`media-speaker-kind-${target.nodeId}`}
              data-testid="health-media-speaker-kind"
              disabled={blocked}
              value={input.speakerKind}
              onChange={(event) => {
                if (event.target.value === 'label' || event.target.value === 'person') update({ speakerKind: event.target.value })
              }}
            >
              <NativeSelectOption value="label">{text('label')}</NativeSelectOption>
              <NativeSelectOption value="person">{text('person')}</NativeSelectOption>
            </NativeSelect>
          </Field>
          {input.speakerKind === 'label' ? (
            <Field>
              <FieldLabel htmlFor={`media-speaker-label-${target.nodeId}`}>{text('label')}</FieldLabel>
              <Input
                id={`media-speaker-label-${target.nodeId}`}
                data-testid="health-media-speaker-label"
                value={input.label}
                maxLength={120}
                disabled={blocked}
                onChange={(event) => update({ label: event.target.value })}
              />
            </Field>
          ) : (
            <div className="flex flex-col gap-2">
              <Button
                variant="outline"
                className="self-start"
                data-testid="health-media-people-load"
                disabled={blocked || people.isFetching}
                onClick={() => {
                  setPeopleOpen(true)
                  setPeopleEpoch((value) => value + 1)
                }}
              >
                {text('loadPeople')}
              </Button>
              {peopleOpen && (
                <>
                  {people.isFetching && <p role="status">{text('loading')}</p>}
                  {(people.error || (people.data && people.data.state !== 'available')) && (
                    <Alert variant="destructive">
                      <AlertDescription>
                        <p>{text('peopleReadFailed')}</p>
                        {advanced && <TechnicalDetails>{people.error?.message ?? people.data?.reasonCodes.join(' · ')}</TechnicalDetails>}
                      </AlertDescription>
                    </Alert>
                  )}
                  <Field>
                    <FieldLabel htmlFor={`media-person-${target.nodeId}`}>{text('person')}</FieldLabel>
                    <NativeSelect
                      id={`media-person-${target.nodeId}`}
                      data-testid="health-media-person-choice"
                      disabled={blocked || people.isFetching}
                      value={selectedPerson ? JSON.stringify(selectedPerson.personRef) : ''}
                      onChange={(event) => {
                        const choice = choices.find((choice) => JSON.stringify(choice.personRef) === event.target.value)
                        if (choice) update({ personRef: choice.personRef })
                      }}
                    >
                      <NativeSelectOption value="">{text('choosePerson')}</NativeSelectOption>
                      {choices.map((choice) => (
                        <NativeSelectOption key={JSON.stringify(choice.personRef)} value={JSON.stringify(choice.personRef)}>
                          {choice.name}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </Field>
                  {!people.error && people.data?.state === 'available' && !choices.length && <p>{text('noPeople')}</p>}
                </>
              )}
            </div>
          )}
        </>
      )}
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error === 'INVALID_INPUT' ? text('invalid') : error}</AlertDescription>
        </Alert>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          data-testid="health-media-stage"
          disabled={
            blocked ||
            (target.operation === 'media_time' ? !range.success : !reference.success || (input.speakerKind === 'person' && !selectedPerson))
          }
          onClick={() => {
            if (target.operation === 'media_time' && range.success) stage(range.data)
            else if (target.operation === 'speaker_reference' && reference.success) stage(reference.data)
          }}
        >
          {text('stage')}
        </Button>
        <Button
          data-testid="health-media-clear"
          variant="outline"
          disabled={blocked || (target.operation === 'media_time' ? !currentTime : !currentSpeaker)}
          onClick={() => stage(null)}
        >
          {text('clear')}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">{text('draftHelp')}</p>
    </section>
  )
}
