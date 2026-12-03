import { useMemo, useState } from 'react'
import { v7 as uuidv7 } from 'uuid'
import { useQuery } from '@tanstack/react-query'
import type { HealthPatch } from '@shared/knowledgeHealth'
import type { SourceIR, SemanticUnit } from '@shared/ragCore'
import { Button } from '@/components/ui/shadcn-button'
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { Input } from '@/components/ui/input'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Spinner } from '@/components/ui/spinner'
import { OcrEditor } from './OcrEditor'
import { TableVerifier } from './TableVerifier'
import { nativeLocation } from './nativeRisk'
import { parsingAnchor, verifiedParsingSpan, type ParsingNode } from './parsingModel'
import type { ParsingDraftOwner, StructureFieldInput } from './parsingDraft'
import type { ParsingEditorMessages } from './messages'

export function nodeLabel(node: ParsingNode, m: ParsingEditorMessages) {
  const kind = node.kind === 'native' && node.text !== null ? 'textNode' : node.kind
  return `${kind in m ? m[kind as keyof ParsingEditorMessages] : m.unit} ${node.order + 1}${node.cell ? ' · ' + node.cell.address : ''}${node.text ? ' · ' + [...node.text.slice(0, 100)].slice(0, 50).join('') : ''}`
}
function StructureControls({
  ir,
  node,
  anchor,
  owner,
  disabled,
  m
}: {
  ir: SourceIR
  node: ParsingNode
  anchor: Awaited<ReturnType<typeof parsingAnchor>>
  owner: ParsingDraftOwner
  disabled: boolean
  m: ParsingEditorMessages
}) {
  const [input, setInput] = useState(() => owner.readStructureFieldInput(node.id, node.parentId ?? '')),
    [query, setQuery] = useState('')
  const { parent, position, neighbor } = input,
    updateInput = (patch: Partial<StructureFieldInput>) => {
      const next = { ...input, ...patch }
      if (owner.updateStructureFieldInput(node.id, next)) setInput(next)
    }
  const parents = useMemo(() => {
      const ids = new Set(ir.nodes.flatMap((node) => (node.parentId ? [node.parentId] : [])))
      return ir.nodes.filter((node) => node.text === null || ids.has(node.id))
    }, [ir]),
    matches = parents.filter(
      (value) => value.id !== node.id && (!query || nodeLabel(value, m).includes(query) || value.text?.includes(query))
    ),
    choices = matches.slice(0, 100),
    chosen = ir.nodes.find((value) => value.id === parent),
    neighborMatches = ir.nodes.filter(
      (value) =>
        value.parentId === parent && value.id !== node.id && (!query || nodeLabel(value, m).includes(query) || value.text?.includes(query))
    ),
    neighborChoices = neighborMatches.slice(0, 100),
    chosenNeighbor = ir.nodes.find((value) => value.id === neighbor),
    unitRef = verifiedParsingSpan(node),
    targetParentRef = chosen && verifiedParsingSpan(chosen),
    adjacentRef = chosenNeighbor && verifiedParsingSpan(chosenNeighbor),
    placement = position === 'before' || position === 'after' ? adjacentRef && { type: position, adjacentRef } : { type: position }
  const apply = () => {
    if (!unitRef || !targetParentRef || !placement) return
    const patch: HealthPatch = {
      operationId: uuidv7(),
      baseRevisionId: anchor.span.revisionId,
      anchor: anchor.span,
      beforeHash: anchor.beforeHash,
      type: parent === node.parentId ? 'layout_order' : 'structure_move',
      unitRef,
      targetParentRef,
      position: placement
    }
    owner.replace((value) => (value.type === 'layout_order' || value.type === 'structure_move') && value.unitRef.unitId === node.id, patch)
  }
  return (
    <details>
      <summary>{m.structureEdit}</summary>
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="health-parent-search">{m.searchPosition}</FieldLabel>
          <Input id="health-parent-search" value={query} disabled={disabled} onChange={(event) => setQuery(event.target.value)} />
        </Field>
        <Field>
          <FieldLabel htmlFor="health-structure-parent">{m.parent}</FieldLabel>
          <NativeSelect
            id="health-structure-parent"
            value={parent}
            disabled={disabled || !node.parentId}
            onChange={(event) => {
              updateInput({ parent: event.target.value, neighbor: '' })
            }}
          >
            <NativeSelectOption value="">{m.choose}</NativeSelectOption>
            {chosen && !choices.includes(chosen) && <NativeSelectOption value={chosen.id}>{nodeLabel(chosen, m)}</NativeSelectOption>}
            {choices.map((value) => (
              <NativeSelectOption key={value.id} value={value.id}>
                {nodeLabel(value, m)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          {matches.length > 100 && <p>{m.firstMatches}</p>}
        </Field>
        <Field>
          <FieldLabel htmlFor="health-structure-position">{m.position}</FieldLabel>
          <NativeSelect
            id="health-structure-position"
            value={position}
            disabled={disabled}
            onChange={(event) => updateInput({ position: event.target.value as typeof position })}
          >
            {(['first', 'last', 'before', 'after'] as const).map((value) => (
              <NativeSelectOption key={value} value={value}>
                {m[value]}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </Field>
        {(position === 'before' || position === 'after') && (
          <Field>
            <FieldLabel htmlFor="health-structure-neighbor">{m.neighbor}</FieldLabel>
            <NativeSelect
              id="health-structure-neighbor"
              value={neighbor}
              disabled={disabled}
              onChange={(event) => updateInput({ neighbor: event.target.value })}
            >
              <NativeSelectOption value="">{m.choose}</NativeSelectOption>
              {chosenNeighbor && !neighborChoices.includes(chosenNeighbor) && (
                <NativeSelectOption value={chosenNeighbor.id}>{nodeLabel(chosenNeighbor, m)}</NativeSelectOption>
              )}
              {neighborChoices.map((value) => (
                <NativeSelectOption key={value.id} value={value.id}>
                  {nodeLabel(value, m)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            {neighborMatches.length > 100 && <p>{m.firstMatches}</p>}
          </Field>
        )}
        <Button disabled={disabled || !node.parentId || !unitRef || !targetParentRef || !placement} onClick={apply}>
          {m.apply}
        </Button>
      </FieldGroup>
    </details>
  )
}
export function StructureEditor({
  ir,
  units,
  selected,
  onSelect,
  owner,
  patches,
  disabled,
  m
}: {
  ir: SourceIR
  units: SemanticUnit[]
  selected: ParsingNode
  onSelect: (node: ParsingNode) => void
  owner: ParsingDraftOwner
  patches: HealthPatch[]
  disabled: boolean
  m: ParsingEditorMessages
}) {
  const [page, setPage] = useState(0),
    [query, setQuery] = useState(''),
    anchor = useQuery({
      queryKey: ['knowledgeHealth', ir.rootRef.vaultId, 'parsing-anchor', selected.id, selected.nativeRefs[0].revisionId],
      queryFn: () => parsingAnchor(ir, selected),
      gcTime: 0,
      staleTime: Infinity,
      retry: false
    })
  const visible = ir.nodes.filter((node) => !query || nodeLabel(node, m).includes(query) || node.text?.includes(query))
  const readOnlyAnchor =
    !!anchor.data && (anchor.data.span.location.validationStatus !== 'verified' || anchor.data.span.location.precision === 'unknown')
  const applied = useMemo(
    () => [
      ...new Map(
        units
          .filter((unit) => unit.orderedSpans.some((span) => span.unitId === selected.id))
          .flatMap((unit) => unit.auxiliary ?? [])
          .map((value) => [JSON.stringify(value), value])
      ).values()
    ],
    [units, selected.id]
  )
  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid="health-structure-editor">
      {anchor.isPending && <Spinner />}
      {anchor.error && (
        <Alert variant="destructive">
          <AlertDescription>{anchor.error.message}</AlertDescription>
        </Alert>
      )}
      {readOnlyAnchor && (
        <Alert>
          <AlertDescription>ANCHOR_UNVERIFIED</AlertDescription>
        </Alert>
      )}
      {anchor.data && (
        <>
          <OcrEditor
            key={selected.id}
            ir={ir}
            node={selected}
            anchor={anchor.data}
            patches={patches}
            applied={applied}
            owner={owner}
            disabled={disabled || readOnlyAnchor}
            m={m}
          />
          {selected.cell && (
            <TableVerifier
              key={'cell:' + selected.id}
              ir={ir}
              units={units}
              node={selected}
              anchor={anchor.data}
              patches={patches}
              owner={owner}
              disabled={disabled || readOnlyAnchor}
              m={m}
            />
          )}
          <StructureControls
            key={'structure:' + selected.id}
            ir={ir}
            node={selected}
            anchor={anchor.data}
            owner={owner}
            disabled={disabled || readOnlyAnchor}
            m={m}
          />
        </>
      )}
      <details open>
        <summary>{m.outline}</summary>
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="health-outline-search">{m.searchPosition}</FieldLabel>
            <Input
              id="health-outline-search"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value)
                setPage(0)
              }}
            />
          </Field>
        </FieldGroup>
        <div className="flex max-h-64 flex-col gap-1 overflow-auto" data-testid="health-structure-outline">
          {visible.slice(page * 100, (page + 1) * 100).map((node) => (
            <Button
              key={node.id}
              variant={node.id === selected.id ? 'outline' : 'ghost'}
              size="sm"
              className="h-auto min-w-0 justify-start whitespace-normal break-words text-left"
              aria-pressed={node.id === selected.id}
              data-native-unit={node.id}
              onClick={() => onSelect(node)}
            >
              {nodeLabel(node, m)}
              <span className="sr-only">
                {node.nativeRefs[0].location.kind === 'native' ? '' : nativeLocation(node.nativeRefs[0].location)}
              </span>
            </Button>
          ))}
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" disabled={page === 0} onClick={() => setPage((value) => value - 1)}>
              {m.previous}
            </Button>
            <Button variant="secondary" disabled={(page + 1) * 100 >= visible.length} onClick={() => setPage((value) => value + 1)}>
              {m.next}
            </Button>
          </div>
        </div>
      </details>
    </div>
  )
}
