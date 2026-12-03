import { useEffect, useMemo, useRef, useState } from 'react'
import { v7 as uuidv7 } from 'uuid'
import { useQuery } from '@tanstack/react-query'
import type { HealthPatch } from '@shared/knowledgeHealth'
import type { SourceIR, SemanticUnit, RetrievalProjection } from '@shared/ragCore'
import { Button } from '@/components/ui/shadcn-button'
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Switch } from '@/components/ui/shadcn-switch'
import { Badge } from '@/components/ui/badge'
import { parsingAnchor, parsingOverlap } from './parsingModel'
import type { ParsingDraftOwner } from './parsingDraft'
import type { ParsingEditorMessages } from './messages'
import { nodeLabel } from './StructureEditor'
import { BoundaryEditor } from './BoundaryEditor'

function contextNodeLabel(node: SourceIR['nodes'][number], m: ParsingEditorMessages) {
  const formula = node.cell?.formula,
    preview = formula ? [...formula.slice(0, 200)].slice(0, 100).join('') : ''
  return [
    nodeLabel(node, m),
    formula ? `${m.formula}: ${preview}${preview.length < formula.length ? '…' : ''}` : '',
    node.cell?.cacheState === 'missing' ? m.cacheMissing : ''
  ]
    .filter(Boolean)
    .join(' · ')
}

export function ChunkEditor({
  ir,
  units,
  unitTexts,
  projections,
  unit,
  onSelect,
  owner,
  patches,
  disabled,
  m
}: {
  ir: SourceIR
  units: SemanticUnit[]
  unitTexts: { unitId: string; text: string | null }[]
  projections: RetrievalProjection[]
  unit: SemanticUnit | null
  onSelect: (unit: SemanticUnit) => void
  owner: ParsingDraftOwner
  patches: HealthPatch[]
  disabled: boolean
  m: ParsingEditorMessages
}) {
  const bodyMap = useMemo(() => new Map(unitTexts.map((value) => [value.unitId, value.text])), [unitTexts]),
    unitMap = useMemo(() => new Map(units.map((value) => [value.unitId, value])), [units]),
    parentUnit = unit?.parent ? unitMap.get(unit.parent) : null,
    textFor = (unit: SemanticUnit) => bodyMap.get(unit.unitId) ?? m.unknown,
    overlap = useMemo(() => (unit ? parsingOverlap(ir, unit, units) : null), [ir, unit, units]),
    physical = useMemo(
      () =>
        projections.filter(
          (projection) =>
            projection.semanticUnitId === unit?.unitId || projection.supportGroup?.semanticUnitIds.includes(unit?.unitId ?? '')
        ),
      [projections, unit]
    ),
    distribution = useMemo(() => {
      const groups = new Map<SemanticUnit['kind'], { count: number; min: number | null; max: number | null; unknown: number }>()
      for (const value of units) {
        if (value.projectionRole === 'navigation') continue
        const group = groups.get(value.kind) ?? { count: 0, min: null, max: null, unknown: 0 },
          text = bodyMap.get(value.unitId)
        group.count++
        if (typeof text === 'string') {
          const length = [...text].length
          group.min = Math.min(group.min ?? length, length)
          group.max = Math.max(group.max ?? length, length)
        } else group.unknown++
        groups.set(value.kind, group)
      }
      return [...groups]
    }, [units, bodyMap])
  const [page, setPage] = useState(0),
    [relationPage, setRelationPage] = useState(0),
    [query, setQuery] = useState(''),
    [boundaryOpen, setBoundaryOpen] = useState(false),
    [contextOpen, setContextOpen] = useState(false),
    [mergeQuery, setMergeQuery] = useState(''),
    [contextQuery, setContextQuery] = useState(''),
    [input, setInput] = useState(() => owner.readChunkFieldInput(unit?.unitId ?? '')),
    [actionPending, setActionPending] = useState(false),
    [localError, setLocalError] = useState<string | null>(null)
  const mounted = useRef(true),
    actionVersion = useRef(0)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const { splitAt, mergeId, relationType, target, basis } = input,
    updateInput = (patch: Partial<typeof input>) => {
      const next = { ...input, ...patch }
      if (owner.updateChunkFieldInput(unit?.unitId ?? '', next)) setInput(next)
    }
  const anchor = useQuery({
    queryKey: ['knowledgeHealth', ir.rootRef.vaultId, 'chunk-anchor', unit?.unitId, unit?.revisionId],
    queryFn: () =>
      parsingAnchor(
        ir,
        unit!.orderedSpans.find((span) => ir.nodes.some((node) => node.id === span.unitId && node.text)) ?? unit!.nativeRefs[0]
      ),
    enabled: !!unit,
    gcTime: 0,
    staleTime: Infinity,
    retry: false
  })
  const toggle = patches.find(
      (patch): patch is Extract<HealthPatch, { type: 'chunk_toggle' }> =>
        patch.type === 'chunk_toggle' && patch.semanticUnitRef.unitId === anchor.data?.span.unitId
    ),
    enabled = toggle?.enabled ?? unit?.enabled ?? false,
    base = anchor.data
      ? {
          operationId: uuidv7(),
          baseRevisionId: anchor.data.span.revisionId,
          anchor: anchor.data.span,
          beforeHash: anchor.data.beforeHash
        }
      : null,
    writable =
      !disabled &&
      !actionPending &&
      !!base &&
      !!unit &&
      base.anchor.location.validationStatus === 'verified' &&
      base.anchor.location.precision !== 'unknown' &&
      typeof bodyMap.get(unit.unitId) === 'string' &&
      unit.projectionRole !== 'navigation',
    edges = useMemo(() => {
      const members = new Set(unit?.orderedSpans.map((span) => span.unitId))
      return [
        ...new Map(
          units
            .flatMap((value) => value.relations)
            .filter(
              (edge) =>
                ['requires_context', 'requires_header', 'defines', 'exception', 'refers_to'].includes(edge.type) &&
                (members.has(edge.from.unitId) || members.has(edge.to.unitId))
            )
            .map((edge) => [edge.id, edge])
        ).values()
      ]
    }, [unit, units]),
    mergeMatches = boundaryOpen
      ? units.filter(
          (value) =>
            value.unitId !== unit?.unitId &&
            value.kind === unit?.kind &&
            value.parent === unit?.parent &&
            value.projectionRole !== 'navigation' &&
            (!mergeQuery || bodyMap.get(value.unitId)?.includes(mergeQuery))
        )
      : [],
    mergeChoices = mergeMatches.slice(0, 100),
    chosenMerge = units.find((value) => value.unitId === mergeId),
    targetMatches = contextOpen
      ? ir.nodes.filter(
          (node) =>
            (node.text || node.cell) &&
            node.id !== base?.anchor.unitId &&
            (!contextQuery ||
              contextNodeLabel(node, m).includes(contextQuery) ||
              node.text?.includes(contextQuery) ||
              node.cell?.formula?.includes(contextQuery))
        )
      : [],
    targetChoices = targetMatches.slice(0, 100),
    chosenTarget = ir.nodes.find((node) => node.id === target),
    visible = units.filter((value) => !query || bodyMap.get(value.unitId)?.includes(query))
  const action = (work: (assertCurrent: () => void) => Promise<void>) => {
    const version = ++actionVersion.current
    let currentIntent: () => void
    try {
      currentIntent = owner.captureWorkingIntent()
    } catch (cause) {
      setLocalError(cause instanceof Error ? cause.message : 'INTERNAL')
      return
    }
    const assertCurrent = () => {
      if (!mounted.current || actionVersion.current !== version) throw new Error('STALE_INPUT')
      currentIntent()
    }
    setActionPending(true)
    setLocalError(null)
    void work(assertCurrent)
      .catch((cause) => {
        if (mounted.current && actionVersion.current === version) setLocalError(cause instanceof Error ? cause.message : 'INTERNAL')
      })
      .finally(() => {
        if (mounted.current && actionVersion.current === version) setActionPending(false)
      })
  }
  const split = () => {
    const span = anchor.data?.span,
      at = Number(splitAt)
    if (!base || !span?.textRange || !Number.isSafeInteger(at) || at < 1 || at >= span.textRange.end - span.textRange.start) {
      setLocalError('INVALID_INPUT')
      return
    }
    const point = span.textRange.start + at
    owner.replace((patch) => patch.type === 'chunk_split' && patch.semanticUnitRef.unitId === span.unitId, {
      ...base,
      type: 'chunk_split',
      semanticUnitRef: span,
      splitAnchor: {
        ...span,
        textRange: undefined,
        location: {
          kind: 'text',
          unitId: span.unitId,
          start: point,
          end: point,
          revisionId: span.revisionId,
          precision: 'exact',
          validationStatus: 'verified'
        }
      }
    })
  }
  const merge = () =>
    action(async (assertCurrent) => {
      const other = units.find((value) => value.unitId === mergeId)
      if (!base || !unit || !other) return
      const next = await parsingAnchor(
        ir,
        other.orderedSpans.find((span) => ir.nodes.some((node) => node.id === span.unitId && node.text)) ?? other.nativeRefs[0]
      )
      assertCurrent()
      owner.replace((patch) => patch.type === 'chunk_merge' && patch.semanticUnitRefs[0].unitId === base.anchor.unitId, {
        ...base,
        type: 'chunk_merge',
        semanticUnitRefs: [base.anchor, next.span],
        structuralDisposition: 'same_structure'
      })
    })
  const relation = (edge?: SemanticUnit['relations'][number], operation: 'add' | 'confirm' | 'remove' = 'add') =>
    action(async (assertCurrent) => {
      const node = ir.nodes.find((node) => node.id === target)
      if (!base || (!edge && (!node || !basis.trim()))) return
      const from = edge ? await parsingAnchor(ir, edge.from) : anchor.data!,
        to = edge ? edge.to : (await parsingAnchor(ir, node!)).span,
        common = {
          from: from.span,
          to,
          relationType: (edge ? edge.type : relationType) as typeof relationType,
          reason: 'HUMAN_CONTEXT_REVIEW',
          basis: edge ? basis.trim() || 'HUMAN_VERIFIED_RELATION' : basis.trim()
        },
        edit =
          operation === 'add'
            ? { ...common, action: 'add' as const }
            : { ...common, action: operation, edgeId: edge!.id, expectedVersion: edge!.version },
        patch: HealthPatch = { ...base, anchor: from.span, beforeHash: from.beforeHash, type: 'relation_edit', edit }
      assertCurrent()
      owner.replace(
        (value) =>
          value.type === 'relation_edit' &&
          ('edgeId' in value.edit && edge
            ? value.edit.edgeId === edge.id
            : value.edit.from.unitId === common.from.unitId &&
              value.edit.to.unitId === common.to.unitId &&
              value.edit.relationType === common.relationType),
        patch
      )
    })
  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid="health-chunk-editor">
      {unit && (
        <>
          <p className="text-xs text-muted-foreground">{m.draftPreviewHint}</p>
          <Badge variant="secondary">{unit.projectionRole === 'navigation' ? m.navigation : enabled ? m.enabled : m.disabled}</Badge>
          <p className="max-h-36 overflow-auto whitespace-pre-wrap break-words" data-testid="health-selected-chunk">
            {textFor(unit)}
          </p>
          <p>
            {typeof bodyMap.get(unit.unitId) === 'string' ? [...bodyMap.get(unit.unitId)!].length : m.unknown} {m.characters} ·{' '}
            {unit.orderedSpans.length} {m.sourceAnchors} · {physical.length} {m.projections}
          </p>
          <p>
            {m.originalOverlap}: {overlap ?? m.unknown}
          </p>
          <Badge variant="secondary">{unit.manualConstraintRefs.length ? m.appliedHuman : m.automaticBoundary}</Badge>
          <details>
            <summary>
              {m.parent} / {m.children}
            </summary>
            {parentUnit ? (
              <Button variant="ghost" className="h-auto whitespace-normal break-words text-left" onClick={() => onSelect(parentUnit)}>
                {m.parent}: {textFor(parentUnit).slice(0, 80)}
              </Button>
            ) : (
              <p>{unit.parent ? m.unknown : m.noParent}</p>
            )}
            <p>
              {m.children}: {unit.children.length}
            </p>
            {unit.children.slice(0, 100).map((id) => {
              const child = unitMap.get(id)
              return child ? (
                <Button key={id} variant="ghost" className="h-auto whitespace-normal break-words text-left" onClick={() => onSelect(child)}>
                  {textFor(child).slice(0, 80)}
                </Button>
              ) : (
                <p key={id}>{m.unknown}</p>
              )
            })}
            {unit.children.length > 100 && <p>{m.firstMatches}</p>}
          </details>
          <details>
            <summary>{m.projectionDetails}</summary>
            <p>
              {m.semanticBoundary}: {unit.boundaryEvidence?.semantic.state ?? m.unknown}
            </p>
            {unit.boundaryEvidence && 'reasonCode' in unit.boundaryEvidence.semantic && <p>{unit.boundaryEvidence.semantic.reasonCode}</p>}
            {physical.slice(0, 100).map((projection) => (
              <dl key={projection.projectionId} className="my-2 break-words">
                <dt>{m.tokens}</dt>
                <dd>
                  {projection.tokenMeasurement.state === 'exact'
                    ? projection.tokenMeasurement.tokens
                    : projection.tokenMeasurement.state === 'estimated'
                      ? `${m.estimatedUpper} ${projection.tokenMeasurement.upperBound}`
                      : m.unknown}
                </dd>
                <dt>{m.coverageState}</dt>
                <dd>{projection.coverageState}</dd>
                <dt>{m.indexState}</dt>
                <dd>{projection.indexState}</dd>
                {projection.reasonCode && <dd>{projection.reasonCode}</dd>}
              </dl>
            ))}
            {physical.length > 100 && <p>{m.firstMatches}</p>}
          </details>
          <FieldGroup>
            <Field orientation="horizontal">
              <FieldLabel htmlFor="health-chunk-enabled">{m.enabled}</FieldLabel>
              <Switch
                id="health-chunk-enabled"
                checked={enabled}
                disabled={!writable}
                onCheckedChange={(value) =>
                  owner.replace(
                    (patch) => patch.type === 'chunk_toggle' && patch.semanticUnitRef.unitId === base!.anchor.unitId,
                    value === unit.enabled
                      ? null
                      : { ...base!, type: 'chunk_toggle', semanticUnitRef: base!.anchor, enabled: value, reason: 'HUMAN_CHUNK_ENABLE' }
                  )
                }
              />
            </Field>
          </FieldGroup>
          <details onToggle={(event) => setBoundaryOpen(event.currentTarget.open)}>
            <summary>
              {m.split} / {m.merge}
            </summary>
            {boundaryOpen && (
              <FieldGroup>
                <Field>
                  <FieldLabel htmlFor="health-split-at">{m.splitAt}</FieldLabel>
                  <Input
                    id="health-split-at"
                    inputMode="numeric"
                    value={splitAt}
                    disabled={!writable}
                    onChange={(event) => updateInput({ splitAt: event.target.value })}
                  />
                </Field>
                <Button disabled={!writable || !['paragraph', 'section', 'native_block', 'record'].includes(unit.kind)} onClick={split}>
                  {m.split}
                </Button>
                <Field>
                  <FieldLabel htmlFor="health-merge-search">{m.searchChunks}</FieldLabel>
                  <Input
                    id="health-merge-search"
                    value={mergeQuery}
                    disabled={!writable}
                    onChange={(event) => setMergeQuery(event.target.value)}
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="health-merge-with">{m.mergeWith}</FieldLabel>
                  <NativeSelect
                    id="health-merge-with"
                    value={mergeId}
                    disabled={!writable}
                    onChange={(event) => updateInput({ mergeId: event.target.value })}
                  >
                    <NativeSelectOption value="">{m.choose}</NativeSelectOption>
                    {chosenMerge && !mergeChoices.includes(chosenMerge) && (
                      <NativeSelectOption value={chosenMerge.unitId}>{textFor(chosenMerge).slice(0, 80) || m.unit}</NativeSelectOption>
                    )}
                    {mergeChoices.map((value) => (
                      <NativeSelectOption key={value.unitId} value={value.unitId}>
                        {textFor(value).slice(0, 80) || m.unit}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  {mergeMatches.length > 100 && <p>{m.firstMatches}</p>}
                </Field>
                <Button disabled={!writable || !mergeId} onClick={merge}>
                  {m.merge}
                </Button>
              </FieldGroup>
            )}
          </details>
          <BoundaryEditor ir={ir} units={units} unit={unit} texts={bodyMap} owner={owner} disabled={!writable} m={m} />
          <details onToggle={(event) => setContextOpen(event.currentTarget.open)}>
            <summary>
              {m.context} ({edges.length})
            </summary>
            {contextOpen && (
              <FieldGroup>
                <Field>
                  <FieldLabel htmlFor="health-context-search">{m.searchPosition}</FieldLabel>
                  <Input
                    id="health-context-search"
                    value={contextQuery}
                    disabled={!writable}
                    onChange={(event) => setContextQuery(event.target.value)}
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="health-relation-type">{m.relationType}</FieldLabel>
                  <NativeSelect
                    id="health-relation-type"
                    value={relationType}
                    disabled={!writable}
                    onChange={(event) => updateInput({ relationType: event.target.value as typeof relationType })}
                  >
                    {(['requires_context', 'requires_header', 'defines', 'exception', 'refers_to'] as const).map((value) => (
                      <NativeSelectOption key={value} value={value}>
                        {m[value]}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </Field>
                <Field>
                  <FieldLabel htmlFor="health-relation-target">{m.target}</FieldLabel>
                  <NativeSelect
                    id="health-relation-target"
                    value={target}
                    disabled={!writable}
                    onChange={(event) => updateInput({ target: event.target.value })}
                  >
                    <NativeSelectOption value="">{m.choose}</NativeSelectOption>
                    {chosenTarget && !targetChoices.includes(chosenTarget) && (
                      <NativeSelectOption value={chosenTarget.id}>{contextNodeLabel(chosenTarget, m)}</NativeSelectOption>
                    )}
                    {targetChoices.map((node) => (
                      <NativeSelectOption key={node.id} value={node.id}>
                        {contextNodeLabel(node, m)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  {targetMatches.length > 100 && <p>{m.firstMatches}</p>}
                </Field>
                <Field>
                  <FieldLabel htmlFor="health-relation-basis">{m.basis}</FieldLabel>
                  <Textarea
                    id="health-relation-basis"
                    value={basis}
                    maxLength={8000}
                    disabled={!writable}
                    onChange={(event) => updateInput({ basis: event.target.value })}
                  />
                </Field>
                <Button disabled={!writable || !target || !basis.trim()} onClick={() => relation()}>
                  {m.relationAdd}
                </Button>
                {edges.slice(relationPage * 100, (relationPage + 1) * 100).map((edge) => (
                  <div key={edge.id} className="flex flex-col gap-2">
                    <p>
                      {edge.type in m ? m[edge.type as keyof ParsingEditorMessages] : edge.type} · {edge.basis} · {edge.validationState}
                    </p>
                    <Button variant="secondary" disabled={!writable} onClick={() => relation(edge, 'confirm')}>
                      {m.relationConfirm}
                    </Button>
                    <Button variant="outline" disabled={!writable} onClick={() => relation(edge, 'remove')}>
                      {m.relationRemove}
                    </Button>
                  </div>
                ))}
                {edges.length > 100 && (
                  <div className="flex flex-wrap gap-2">
                    <Button variant="secondary" disabled={relationPage === 0} onClick={() => setRelationPage((value) => value - 1)}>
                      {m.previous}
                    </Button>
                    <Button
                      variant="secondary"
                      disabled={(relationPage + 1) * 100 >= edges.length}
                      onClick={() => setRelationPage((value) => value + 1)}
                    >
                      {m.next}
                    </Button>
                  </div>
                )}
              </FieldGroup>
            )}
          </details>
        </>
      )}
      {(localError || anchor.error) && <p role="alert">{localError ?? anchor.error?.message}</p>}
      <details>
        <summary>{m.distribution}</summary>
        <div className="overflow-x-auto">
          <table className="text-xs">
            <thead>
              <tr>
                <th>{m.unitKind}</th>
                <th>{m.rows}</th>
                <th>{m.lengthRange}</th>
                <th>{m.unknownLengths}</th>
              </tr>
            </thead>
            <tbody>
              {distribution.map(([kind, group]) => (
                <tr key={kind}>
                  <th>{kind in m ? m[kind as keyof ParsingEditorMessages] : kind}</th>
                  <td>{group.count}</td>
                  <td>{group.min === null ? m.unknown : `${group.min}–${group.max}`}</td>
                  <td>{group.unknown}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="health-chunk-search">{m.searchChunks}</FieldLabel>
          <Input
            id="health-chunk-search"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value)
              setPage(0)
            }}
          />
        </Field>
      </FieldGroup>
      <div className="flex max-h-72 flex-col gap-1 overflow-auto" data-testid="health-chunk-list">
        {visible.slice(page * 100, (page + 1) * 100).map((value) => (
          <Button
            key={value.unitId}
            variant={value.unitId === unit?.unitId ? 'outline' : 'ghost'}
            size="sm"
            className="h-auto justify-start whitespace-normal break-words text-left"
            aria-pressed={value.unitId === unit?.unitId}
            data-semantic-unit={value.unitId}
            onClick={() => onSelect(value)}
          >
            {textFor(value).slice(0, 80) || m.unit} · {value.kind} · {value.enabled ? m.enabled : m.disabled}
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
    </div>
  )
}
