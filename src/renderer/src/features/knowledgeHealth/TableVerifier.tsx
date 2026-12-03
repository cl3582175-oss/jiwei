import { useState } from 'react'
import { v7 as uuidv7 } from 'uuid'
import type { SourceIR, SemanticUnit } from '@shared/ragCore'
import type { HealthPatch } from '@shared/knowledgeHealth'
import { Button } from '@/components/ui/shadcn-button'
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { Textarea } from '@/components/ui/textarea'
import type { ParsingDraftOwner, TableFieldInput } from './parsingDraft'
import type { ParsingEditorMessages } from './messages'
import type { ParsingNode, parsingAnchor } from './parsingModel'

type TablePatch = Extract<HealthPatch, { type: 'table_correct' }>
type Props = {
  ir: SourceIR
  units: SemanticUnit[]
  node: ParsingNode
  anchor: Awaited<ReturnType<typeof parsingAnchor>>
  patches: HealthPatch[]
  owner: ParsingDraftOwner
  disabled: boolean
  m: ParsingEditorMessages
}
function machineValue(units: SemanticUnit[], node: ParsingNode, field: TablePatch['field']): TablePatch['machineValue'] {
  const cell = node.cell!
  if (field === 'text') {
    const suffix = cell.declaredUnit ? `\n[声明单位: ${cell.declaredUnit}]` : '',
      text = node.text ?? ''
    return cell.textOverride ?? (suffix && text.endsWith(suffix) ? text.slice(0, -suffix.length) : node.text)
  }
  if (field === 'header')
    return (
      cell.headerOverride ??
      (units.some((unit) =>
        unit.relations.some((edge) => edge.type === 'requires_header' && edge.to.unitId === node.id && edge.validationState !== 'invalid')
      )
        ? true
        : null)
    )
  return field === 'cached_value' ? cell.cachedValue : field === 'declared_unit' ? cell.declaredUnit : cell.display
}
function cellCorrection(patches: HealthPatch[], node: ParsingNode, field: TablePatch['field']) {
  return patches.find(
    (patch): patch is TablePatch =>
      patch.type === 'table_correct' && patch.field === field && patch.cellRefs.some((span) => span.unitId === node.id)
  )
}
function CellField({ field, identity, ...props }: Props & { field: TablePatch['field']; identity: string }) {
  const { units, node, anchor, patches, owner, disabled, m } = props,
    existing = cellCorrection(patches, node, field),
    stored = machineValue(units, node, field),
    original = existing ? existing.humanValue : stored,
    initial: TableFieldInput = {
      kind:
        field === 'header'
          ? 'boolean'
          : field === 'text'
            ? 'string'
            : original === null
              ? 'null'
              : (typeof original as TableFieldInput['kind']),
      raw: original === null ? '' : String(original)
    },
    formKey = JSON.stringify([node.id, field]),
    [input, setInput] = useState(() => owner.readTableFieldInput(formKey, identity, initial)),
    { kind, raw } = input,
    staged = kind !== initial.kind || raw !== initial.raw,
    [error, setError] = useState(false)
  const update = (next: TableFieldInput) => {
    if (owner.updateTableFieldInput(formKey, identity, next)) setInput(next)
  }
  const apply = () => {
    let human: TablePatch['humanValue'] = kind === 'null' ? null : kind === 'boolean' ? raw === 'true' : raw
    if (kind === 'number') {
      if (!raw.trim() || !Number.isFinite(Number(raw))) {
        setError(true)
        return
      }
      human = Number(raw)
    }
    const location = anchor.span.location
    if (location.kind !== 'sheet') {
      setError(true)
      return
    }
    setError(false)
    owner.replace(
      (patch) => patch.type === 'table_correct' && patch.field === field && patch.cellRefs.some((span) => span.unitId === node.id),
      human === stored && !existing
        ? null
        : {
            type: 'table_correct',
            operationId: uuidv7(),
            baseRevisionId: anchor.span.revisionId,
            anchor: anchor.span,
            beforeHash: anchor.beforeHash,
            sheetId: location.sheetId,
            region: node.cell!.address,
            cellRefs: [anchor.span],
            field,
            machineValue: stored,
            humanValue: human,
            reason: 'HUMAN_VERIFIED_VALUE'
          }
    )
  }
  return (
    <FieldGroup>
      <p>
        {m.beforeValue}: {JSON.stringify(stored)}
      </p>
      <Field>
        <FieldLabel htmlFor="health-table-type">{m.valueType}</FieldLabel>
        <NativeSelect
          id="health-table-type"
          value={kind}
          disabled={disabled || field === 'header' || field === 'text'}
          onChange={(event) => {
            update({ kind: event.target.value as typeof kind, raw: event.target.value === 'boolean' ? 'false' : '' })
          }}
        >
          {(field === 'header'
            ? (['boolean'] as const)
            : field === 'text'
              ? (['string'] as const)
              : field === 'cached_value'
                ? (['string', 'number', 'boolean', 'null'] as const)
                : (['string', 'null'] as const)
          ).map((value) => (
            <NativeSelectOption key={value} value={value}>
              {m[value]}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </Field>
      {kind !== 'null' && (
        <Field data-invalid={error || undefined}>
          <FieldLabel htmlFor="health-table-human-value">{m.value}</FieldLabel>
          {kind === 'boolean' ? (
            <NativeSelect
              id="health-table-human-value"
              value={raw === 'true' ? 'true' : 'false'}
              disabled={disabled}
              onChange={(event) => update({ kind, raw: event.target.value })}
            >
              <NativeSelectOption value="true">{m.yes}</NativeSelectOption>
              <NativeSelectOption value="false">{m.no}</NativeSelectOption>
            </NativeSelect>
          ) : (
            <Textarea
              id="health-table-human-value"
              rows={3}
              maxLength={1_000_000}
              value={raw}
              disabled={disabled}
              aria-invalid={error}
              onChange={(event) => {
                update({ kind, raw: event.target.value })
                setError(false)
              }}
            />
          )}
        </Field>
      )}
      {error && <p role="alert">INVALID_INPUT</p>}
      {staged && (
        <p role="status">
          {m.pending} · {m.apply}
        </p>
      )}
      <Button disabled={disabled} onClick={apply}>
        {m.apply}
      </Button>
    </FieldGroup>
  )
}
export function TableVerifier(props: Props) {
  const { node, m } = props,
    [field, setField] = useState<TablePatch['field']>('cached_value'),
    correction = cellCorrection(props.patches, node, field),
    // Undo/redo/reset must restore both kind and raw input. Only this field's
    // accepted intent owns its form; unrelated draft edits preserve local typing.
    fieldIdentity = JSON.stringify([
      field,
      correction?.operationId ?? null,
      correction ? correction.humanValue : machineValue(props.units, node, field)
    ])
  return (
    <details data-testid="health-table-verifier">
      <summary>
        {m.table} · {node.cell!.address}
      </summary>
      <div className="flex min-w-0 flex-col gap-3 overflow-x-auto">
        <dl>
          <dt>{m.formula}</dt>
          <dd className="break-all">{node.cell!.formula ?? '—'}</dd>
          <dt>{m.display}</dt>
          <dd>{JSON.stringify(node.cell!.display)}</dd>
          <dt>{m.mergeRange}</dt>
          <dd>{node.cell!.mergeRange ?? '—'}</dd>
        </dl>
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="health-table-field">{m.table}</FieldLabel>
            <NativeSelect
              id="health-table-field"
              value={field}
              disabled={props.disabled}
              onChange={(event) => setField(event.target.value as typeof field)}
            >
              {(['text', 'cached_value', 'display', 'declared_unit', 'header'] as const).map((value) => (
                <NativeSelectOption key={value} value={value}>
                  {m[value]}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </Field>
        </FieldGroup>
        <CellField key={fieldIdentity} {...props} field={field} identity={fieldIdentity} />
      </div>
    </details>
  )
}
