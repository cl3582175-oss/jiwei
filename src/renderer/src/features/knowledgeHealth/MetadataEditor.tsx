import { useState, useSyncExternalStore } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { useHealthText } from './useHealthText'
import { v7 as uuidv7 } from 'uuid'
import { AuxiliaryFieldSchema } from '@shared/auxiliaryFields'
import type { HealthPatch } from '@shared/knowledgeHealth'
import type { SemanticUnit, SourceRef } from '@shared/ragCore'
import { Field, FieldGroup, FieldLabel, FieldDescription } from '@/components/ui/field'
import { Textarea } from '@/components/ui/textarea'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { Button } from '@/components/ui/shadcn-button'
import { Alert, AlertDescription } from '@/components/ui/alert'
import type { parsingAnchor } from './parsingModel'
import type { AuxiliaryEditorInput, ParsingDraftOwner } from './parsingDraft'
import type { ParsingEditorMessages } from './messages'
import { parsingQuery } from './parsingQueries'

/** Auxiliary text enters the existing whole-draft history and candidate path.
 * Original clocks, source identity and person references retain their owners. */
export function MetadataEditor({
  source,
  anchor,
  patches,
  applied,
  owner,
  disabled,
  m
}: {
  source: SourceRef
  anchor: Awaited<ReturnType<typeof parsingAnchor>>
  patches: HealthPatch[]
  applied: NonNullable<SemanticUnit['auxiliary']>
  owner: ParsingDraftOwner
  disabled: boolean
  m: ParsingEditorMessages
}) {
  const { i18n } = useTranslation(),
    text = useHealthText('auxiliaryAttribution'),
    [input, setInput] = useState(() => owner.readAuxiliaryEditorInput(anchor.span.unitId)),
    { open, field } = input,
    state = useSyncExternalStore(owner.subscribe, owner.getSnapshot),
    span = anchor.span,
    updateInput = (change: Partial<AuxiliaryEditorInput>) => {
      const next = { ...input, ...change }
      if (owner.updateAuxiliaryEditorInput(span.unitId, next)) setInput(next)
    },
    provenance = useQuery({
      ...parsingQuery(source.vaultId, ['auxiliary', source, span.revisionId, span.unitId], () =>
        window.jiwei.knowledgeHealth.auxiliaryMetadata({ ref: source, revisionId: span.revisionId, unitId: span.unitId })
      ),
      enabled: open && !state.invalidated
    }),
    edit = patches.find(
      (patch): patch is Extract<HealthPatch, { type: 'aux_edit' }> =>
        patch.type === 'aux_edit' && patch.unitRef.unitId === span.unitId && patch.field === field
    ),
    previous = applied.filter((value) => value.field === field),
    existing = [...new Set(previous.map((value) => value.value))],
    storedValue = existing.length === 1 ? existing[0] : '',
    setValue = (value: string) =>
      owner.replace(
        (patch) => patch.type === 'aux_edit' && patch.unitRef.unitId === span.unitId && patch.field === field,
        existing.length <= 1 && value === storedValue
          ? null
          : {
              operationId: uuidv7(),
              baseRevisionId: span.revisionId,
              anchor: span,
              beforeHash: anchor.beforeHash,
              type: 'aux_edit',
              unitRef: span,
              field,
              value,
              origin: 'human',
              reason: 'HUMAN_AUXILIARY_EDIT'
            }
      ),
    records =
      provenance.data?.fields.filter((value) => value.field === field) ??
      previous.map((value) => ({
        ...value,
        semanticUnitId: null,
        recordedAt: { state: 'unknown' as const, value: null, reasonCode: 'AUXILIARY_TIMESTAMP_UNRECORDED' }
      }))
  return (
    <details open={open} onToggle={(event) => updateInput({ open: event.currentTarget.open })} data-testid="health-metadata-editor">
      <summary>{m.auxiliary}</summary>
      {state.invalidated ? (
        <Alert>
          <AlertDescription>STALE_INPUT</AlertDescription>
        </Alert>
      ) : (
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="health-aux-field">{m.auxiliary}</FieldLabel>
            <NativeSelect
              id="health-aux-field"
              value={field}
              disabled={disabled}
              onChange={(event) => updateInput({ field: AuxiliaryFieldSchema.parse(event.target.value) })}
            >
              {AuxiliaryFieldSchema.options.map((key) => (
                <NativeSelectOption key={key} value={key}>
                  {m[key]}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </Field>
          <Field>
            <FieldLabel htmlFor="health-aux-value">{m[field]}</FieldLabel>
            <Textarea
              id="health-aux-value"
              rows={3}
              maxLength={1_000_000}
              disabled={disabled}
              value={edit?.value ?? storedValue}
              onChange={(event) => setValue(event.target.value)}
            />
            <FieldDescription>{m.auxiliaryHelp}</FieldDescription>
            {(field === 'temporal_context' || field === 'source_context') && (
              <FieldDescription>{text('thisFieldStoresAttributedContext')}</FieldDescription>
            )}
            {edit && (
              <p role="status">
                {m.pending} · {text('pendingAttribution')}
              </p>
            )}
            {existing.map((value, index) => (
              <p key={index} className="whitespace-pre-wrap break-words">
                {m.beforeValue}: {value}
              </p>
            ))}
            {(existing.length > 0 || !!edit?.value) && (
              <Button variant="secondary" disabled={disabled} onClick={() => setValue('')}>
                {m.clearField}
              </Button>
            )}
          </Field>
          {provenance.error && (
            <Alert>
              <AlertDescription>{provenance.error.message}</AlertDescription>
            </Alert>
          )}
          {provenance.isFetching && <p role="status">{text('readingAttribution')}</p>}
          {records.map((record, index) => (
            <dl
              key={index}
              className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 text-xs break-words"
              data-testid="health-aux-attribution"
            >
              <dt>{text('origin')}</dt>
              <dd>{record.origin === 'human' ? text('human') : text('model')}</dd>
              <dt>{text('author')}</dt>
              <dd>{record.authorRef}</dd>
              <dt>{text('representationRevision')}</dt>
              <dd>{record.revisionId}</dd>
              <dt>{text('recordedTime')}</dt>
              <dd>
                {record.recordedAt.state === 'known'
                  ? new Date(record.recordedAt.value).toLocaleString(i18n.language)
                  : text('notRecorded')}
              </dd>
            </dl>
          ))}
        </FieldGroup>
      )}
    </details>
  )
}
