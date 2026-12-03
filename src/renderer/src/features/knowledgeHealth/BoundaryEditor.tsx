import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { v7 as uuidv7 } from 'uuid'
import type { SemanticUnit, SourceIR } from '@shared/ragCore'
import { Button } from '@/components/ui/shadcn-button'
import { Field, FieldGroup, FieldLabel, FieldDescription } from '@/components/ui/field'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { Input } from '@/components/ui/input'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { parsingBoundary } from './parsingModel'
import type { ParsingDraftOwner } from './parsingDraft'
import type { ParsingEditorMessages } from './messages'

export function BoundaryEditor({
  ir,
  units,
  unit,
  texts,
  owner,
  disabled,
  m
}: {
  ir: SourceIR
  units: SemanticUnit[]
  unit: SemanticUnit
  texts: ReadonlyMap<string, string | null>
  owner: ParsingDraftOwner
  disabled: boolean
  m: ParsingEditorMessages
}) {
  const [open, setOpen] = useState(false),
    [targetId, setTargetId] = useState(''),
    [cut, setCut] = useState(''),
    candidates = useMemo(() => {
      const maps = new Map(ir.sourceMaps.map((map) => [map.nativeSpan.unitId, map])),
        start = (value: SemanticUnit) => {
          const span = value.orderedSpans[0]
          return span.textRange?.start ?? maps.get(span.unitId)?.canonicalStart ?? Infinity
        },
        end = Math.max(...unit.orderedSpans.map((span) => span.textRange?.end ?? maps.get(span.unitId)?.canonicalEnd ?? Infinity))
      return units
        .filter(
          (value) =>
            value.unitId !== unit.unitId && value.projectionRole !== 'navigation' && value.parent === unit.parent && start(value) >= end
        )
        .sort((a, b) => start(a) - start(b))
        .slice(0, 1)
    }, [ir, unit, units]),
    target = candidates.find((value) => value.unitId === targetId),
    plan = useQuery({
      queryKey: ['knowledgeHealth', ir.rootRef.vaultId, 'boundary', unit.revisionId, unit.unitId, targetId, cut],
      queryFn: () => parsingBoundary(ir, unit, target!, cut.trim() ? Number(cut) : undefined),
      enabled: open && !!target,
      gcTime: 0,
      staleTime: Infinity,
      retry: false
    })
  const apply = () => {
    if (!plan.data || plan.isFetching || plan.isError || !cut.trim() || Number(cut) === plan.data.originalBoundary) return
    const intent = plan.data
    owner.replace(
      (patch) =>
        patch.type === 'chunk_boundary' &&
        patch.unitRefs.length === 2 &&
        patch.unitRefs.every((ref, index) => ref.unitId === intent.unitRefs[index].unitId),
      {
        type: 'chunk_boundary',
        operationId: uuidv7(),
        baseRevisionId: unit.revisionId,
        anchor: intent.anchor,
        beforeHash: intent.beforeHash,
        unitRefs: intent.unitRefs,
        newSpanSet: intent.newSpanSet,
        newUnitSpanSets: intent.newUnitSpanSets,
        coverageExplanation: 'HUMAN_BOUNDARY_ADJUSTMENT'
      }
    )
  }
  return (
    <details data-testid="health-boundary-editor" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{m.boundaryEdit}</summary>
      {open && (
        <FieldGroup>
          <FieldDescription>{m.boundaryHelp}</FieldDescription>
          <Field data-disabled={disabled}>
            <FieldLabel htmlFor="health-boundary-with">{m.boundaryWith}</FieldLabel>
            <NativeSelect
              id="health-boundary-with"
              value={targetId}
              disabled={disabled}
              onChange={(event) => {
                setTargetId(event.target.value)
                setCut('')
              }}
            >
              <NativeSelectOption value="">{m.choose}</NativeSelectOption>
              {candidates.map((value) => (
                <NativeSelectOption key={value.unitId} value={value.unitId}>
                  {texts.get(value.unitId)?.slice(0, 80) || m.unit}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </Field>
          <Field data-invalid={!!plan.error} data-disabled={disabled || !target}>
            <FieldLabel htmlFor="health-boundary-at">{m.boundaryAt}</FieldLabel>
            <Input
              id="health-boundary-at"
              inputMode="numeric"
              value={cut}
              placeholder={plan.data ? String(plan.data.originalBoundary) : undefined}
              aria-invalid={!!plan.error}
              disabled={disabled || !target}
              onChange={(event) => setCut(event.target.value)}
            />
            {plan.data && (
              <FieldDescription>
                {m.boundaryCurrent}: {plan.data.originalBoundary} / {plan.data.totalCharacters} {m.characters}
              </FieldDescription>
            )}
          </Field>
          {plan.error && (
            <Alert variant="destructive">
              <AlertDescription>{plan.error.message}</AlertDescription>
            </Alert>
          )}
          {plan.data && !plan.isError && (
            <div className="flex min-w-0 flex-col gap-2">
              <p>{m.beforeValue}</p>
              {plan.data.before.map((text, index) => (
                <p key={index} className="max-h-36 overflow-auto whitespace-pre-wrap break-words">
                  {text}
                </p>
              ))}
              <div data-testid="health-boundary-after" className="flex min-w-0 flex-col gap-2">
                <p>{m.afterValue}</p>
                {plan.data.after.map((text, index) => (
                  <p key={index} className="max-h-36 overflow-auto whitespace-pre-wrap break-words">
                    {text}
                  </p>
                ))}
              </div>
            </div>
          )}
          <Button
            disabled={
              disabled || !plan.data || plan.isFetching || plan.isError || !cut.trim() || Number(cut) === plan.data.originalBoundary
            }
            onClick={apply}
          >
            {m.apply}
          </Button>
        </FieldGroup>
      )}
    </details>
  )
}
