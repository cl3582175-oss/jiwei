import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { useGroupRef } from 'react-resizable-panels'
import {
  defaultHealthLocationPrefs,
  type ChangePreview,
  type DraftView,
  type ParsingRevision,
  type SourceRef
} from '@shared/knowledgeHealth'
import type { SemanticUnit, SourceSpanRef } from '@shared/ragCore'
import { Button } from '@/components/ui/shadcn-button'
import { Badge } from '@/components/ui/badge'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Spinner } from '@/components/ui/spinner'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/shadcn-switch'
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '@/components/ui/dialog'
import { ResizablePanelGroup, ResizablePanel, ResizableHandle } from '@/components/ui/resizable'
import { useSettingsField } from '@/lib/useSettingsField'
import { cn } from '@/lib/utils'
import { SourceViewer } from '../workspace/SourceViewer'
import { healthLocation, changeHealthLocation } from './location'
import { createParsingDraft } from './parsingDraft'
import { ParsingPreviewActions } from './ParsingPreviewActions'
import type { ParsingEditorMessages } from './messages'
import { PatchValue, readableSpanPosition, spanPosition } from './DraftPatchValue'
import { useParsingPreview } from './useParsingPreview'
import { StructureEditor, nodeLabel } from './StructureEditor'
import { ChunkEditor } from './ChunkEditor'
import { MultimodalWorkspace } from './MultimodalWorkspace'
import { MediaAnnotationPreview } from './MediaAnnotationPreview'
import { TechnicalDetails } from './TechnicalDetails'
import { parsingOcrRegion, parsingPreviewAnchor, parsingUnitForNode, type ParsingNode } from './parsingModel'

/** One user selection may await its async body. Later typing, layout changes
 * and deliberate user scrolling must not continuously reposition the pane. */
export function revealParsingSelection(root: HTMLElement, selector: string) {
  let active = true
  const stop = () => {
    active = false
    observer.disconnect()
    for (const event of ['wheel', 'touchstart', 'pointerdown', 'keydown']) root.removeEventListener(event, stop)
  }
  const reveal = () => {
    const body = active ? root.querySelector<HTMLElement>(selector) : null
    if (!body) return
    const panel = root.closest<HTMLElement>('[data-health-panel="parsing"]'),
      top = root.getBoundingClientRect().top,
      visibleTop = panel ? Math.max(0, top, panel.getBoundingClientRect().top) : top,
      next = root.scrollTop + body.getBoundingClientRect().top - visibleTop
    if (panel && next < 0) {
      root.scrollTop = 0
      if (root.scrollTop === 0) panel.scrollTop += next
    }
    root.scrollTop = Math.max(0, next)
    stop()
  }
  const observer = new MutationObserver(reveal)
  observer.observe(root, { childList: true, subtree: true })
  for (const event of ['wheel', 'touchstart', 'pointerdown', 'keydown']) root.addEventListener(event, stop, { passive: true })
  reveal()
  return stop
}

function Pane({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section
      aria-labelledby={'health-pane-' + id}
      className={cn(
        'flex h-full min-h-0 min-w-0 flex-col gap-2 px-2',
        id === 'source' && '[&_.source-text]:p-2! [&_.source-text]:[overflow-wrap:anywhere]'
      )}
      data-testid={'health-pane-' + id}
    >
      <h3 id={'health-pane-' + id} className="shrink-0 break-words font-medium">
        {title}
      </h3>
      {children}
    </section>
  )
}

export function ParsingPreviewImpact({
  preview,
  m
}: {
  preview: Pick<ChangePreview, 'patches' | 'logicalChanges' | 'projectionChanges' | 'impact'>
  m: ParsingEditorMessages
}) {
  const caseCount = preview.impact.caseCount,
    cases = !caseCount
      ? m.notCollected
      : caseCount.state === 'known'
        ? caseCount.value
        : caseCount.state === 'unavailable'
          ? m.unavailable
          : m.unknown
  return (
    <>
      <dl className="grid grid-cols-2 gap-2">
        {[
          [m.changes, preview.patches.length],
          [m.logical, preview.logicalChanges.length],
          [m.projections, preview.projectionChanges.count.state === 'known' ? preview.projectionChanges.count.value : m.unknown],
          [m.indexes, preview.impact.indexIds.length],
          [m.bundles, preview.impact.evidenceBundleIds.length],
          [m.cases, cases],
          [m.registeredCitations, preview.impact.observedCitationCount ?? m.notCollected],
          [m.citations, preview.impact.citationCount.state === 'known' ? preview.impact.citationCount.value : m.unknown],
          [m.unencoded, preview.impact.unencodedSpans.length],
          [m.conflicts, preview.impact.overrideConflicts.length]
        ].map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      <p className="text-xs text-muted-foreground">{m.citationObservationHelp}</p>
    </>
  )
}

function PreviewLocations({
  spans,
  unknown,
  advanced,
  label
}: {
  spans: readonly SourceSpanRef[]
  unknown: string
  advanced: boolean
  label?: string
}) {
  if (!spans.length && !label) return null
  const readable = spans.map((span) => readableSpanPosition(span) || unknown).join(' · '),
    technical = advanced ? spans.map(spanPosition).join(' · ') : readable
  return (
    <>
      <p className="break-words">{[label, readable].filter(Boolean).join(' · ')}</p>
      {technical !== readable && <TechnicalDetails>{technical}</TechnicalDetails>}
    </>
  )
}
/** Three permanently mounted views of one real draft. Resizing never changes
 * their owner; preview and confirmation always go through the durable API. */
export function ParsingEditor({
  source,
  revision,
  initial,
  advanced,
  onRefresh
}: {
  source: SourceRef
  revision: ParsingRevision
  initial: DraftView | null
  advanced: boolean
  onRefresh: () => Promise<unknown>
}) {
  const { t } = useTranslation(),
    m = t('knowledgeHealth.parsingEditor', { returnObjects: true }) as ParsingEditorMessages,
    [owner] = useState(() => createParsingDraft(source, revision.revisionId, initial, window.jiwei.knowledgeHealth)),
    state = useSyncExternalStore(owner.subscribe, owner.getSnapshot),
    invalidate = useCallback(() => owner.invalidate(), [owner]),
    reader = useParsingPreview(source, revision.revisionId, invalidate),
    health = useSyncExternalStore(healthLocation.subscribe, healthLocation.getSnapshot),
    group = useGroupRef(),
    structureScroll = useRef<HTMLDivElement>(null),
    chunksScroll = useRef<HTMLDivElement>(null),
    [visibilityRequest, setVisibilityRequest] = useState({ sequence: 0, structure: false, chunks: false }),
    [nodeId, setNodeId] = useState(''),
    [unitId, setUnitId] = useState(''),
    [linked, setLinked] = useState(true),
    [now, setNow] = useState(Date.now()),
    [layoutError, setLayoutError] = useState<string | null>(null),
    [sourcePage, setSourcePage] = useState(0),
    [anchorsOpen, setAnchorsOpen] = useState(false),
    [anchorPage, setAnchorPage] = useState(0),
    [anchorQuery, setAnchorQuery] = useState('')
  const run = (work: Promise<unknown>) => void work.catch(() => {})
  const requestVisibility = (structure: boolean, chunks: boolean) =>
    setVisibilityRequest((previous) => ({ sequence: previous.sequence + 1, structure, chunks }))
  useLayoutEffect(() => {
    if (!visibilityRequest.sequence) return
    const stopStructure =
        visibilityRequest.structure && structureScroll.current
          ? revealParsingSelection(structureScroll.current, '#health-corrected-text')
          : null,
      stopChunks =
        visibilityRequest.chunks && chunksScroll.current
          ? revealParsingSelection(chunksScroll.current, '[data-testid="health-selected-chunk"]')
          : null
    return () => {
      stopStructure?.()
      stopChunks?.()
    }
  }, [visibilityRequest])
  useEffect(() => {
    owner.acceptIncoming(initial)
  }, [owner, initial])
  useEffect(() => () => owner.invalidate(), [owner])
  useEffect(() => {
    if (!state.preview) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [state.preview])
  useSettingsField('knowledge-health.manual:' + source.vaultId + ':' + source.entityId + ':' + revision.revisionId, {
    kind: 'manual-draft',
    retentionScope: 'durable',
    dirty: owner.dirty,
    needsLeaveDecision: owner.needsLeaveDecision,
    flush: async () => {
      await owner.save()
    },
    discard: async () => {
      await owner.discard()
    }
  })
  const jobs = useQuery({
      queryKey: ['knowledgeHealth', source.vaultId, 'correction-job', state.candidate?.job.jobId],
      queryFn: () => window.jiwei.jobs.list(),
      enabled: !!state.candidate && !state.invalidated,
      refetchInterval: 1000,
      gcTime: 0,
      retry: false
    }),
    job = jobs.data?.find((value) => value.id === state.candidate?.job.jobId),
    ir = reader.view?.sourceIR,
    units = reader.view?.units.items ?? [],
    selected = ir?.nodes.find((node) => node.id === nodeId) ?? ir?.nodes.find((node) => !!node.text) ?? ir?.nodes[0],
    selectedUnit = units.find((unit) => unit.unitId === unitId) ?? parsingUnitForNode(units, selected?.id),
    disabled = state.pending || state.invalidated || !revision.current || !ir
  const readingRows = reader.view?.reading?.rows ?? [],
    sourceView = useMemo(
      () =>
        reader.view?.reading && reader.view.view === 'original' && readingRows.length > 100
          ? {
              ...reader.view,
              reading: { ...reader.view.reading, rows: reader.view.reading.rows.slice(sourcePage * 100, (sourcePage + 1) * 100) }
            }
          : reader.view,
      [reader.view, sourcePage, readingRows.length]
    ),
    anchorMatches = anchorsOpen
      ? (ir?.nodes.filter(
          (node) => node.text && (!anchorQuery || nodeLabel(node, m).includes(anchorQuery) || node.text.includes(anchorQuery))
        ) ?? [])
      : []
  const unitForNode = (node: ParsingNode) => parsingUnitForNode(units, node.id)
  const locateSource = (node: ParsingNode) => {
    const span = parsingPreviewAnchor(node),
      location = span.location,
      row = readingRows.findIndex((row) =>
        row.location ? JSON.stringify(row.location) === JSON.stringify(location) : location.kind === 'native' && location.blockId === row.id
      )
    if (row >= 0) setSourcePage(Math.floor(row / 100))
    run(reader.locate(span))
  }
  const selectNode = (node: ParsingNode) => {
    setNodeId(node.id)
    requestVisibility(true, linked)
    if (linked) {
      setUnitId(unitForNode(node)?.unitId ?? '')
      locateSource(node)
    }
  }
  const selectSource = (node: ParsingNode) => {
    locateSource(node)
    if (linked) {
      setNodeId(node.id)
      setUnitId(unitForNode(node)?.unitId ?? '')
      requestVisibility(true, true)
    }
  }
  const selectUnit = (unit: SemanticUnit) => {
    setUnitId(unit.unitId)
    const node = ir?.nodes.find((node) => unit.orderedSpans.some((span) => span.unitId === node.id) && !!node.text)
    requestVisibility(linked && !!node, true)
    if (linked && node) {
      setNodeId(node.id)
      locateSource(node)
    }
  }
  const persistLayout = (layout: { [id: string]: number }) => {
    const next = { source: layout.source, structure: layout.structure, chunks: layout.chunks }
    if (!Object.values(next).every(Number.isFinite)) return
    setLayoutError(null)
    void changeHealthLocation({ columnLayout: next }).then((saved) => {
      if (!saved) setLayoutError('HEALTH_PREFERENCES_SAVE_FAILED')
    })
  }
  const resetLayout = () => {
    const layout = defaultHealthLocationPrefs().columnLayout
    group.current?.setLayout({ ...layout })
    persistLayout(layout)
  }
  const columns = health.prefs.columnLayout
  return (
    <section className="flex min-h-0 min-w-0 flex-col gap-3" data-testid="health-parsing-editor">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="secondary">{owner.dirty() ? m.pending : state.draft ? m.saved : m.machine}</Badge>
        <span>
          {state.patches.length} {m.changes}
        </span>
        <Field orientation="horizontal" className="w-auto">
          <FieldLabel htmlFor="health-link-selection">{m.linkSelection}</FieldLabel>
          <Switch
            id="health-link-selection"
            checked={linked}
            onCheckedChange={(value) => {
              if (!value && selectedUnit) setUnitId(selectedUnit.unitId)
              if (value && selected) {
                setUnitId(unitForNode(selected)?.unitId ?? '')
                locateSource(selected)
                requestVisibility(true, true)
              }
              setLinked(value)
            }}
          />
        </Field>
        <Button size="sm" variant="secondary" onClick={resetLayout}>
          {m.resetLayout}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">{m.layoutHelp}</p>
      {(state.error || reader.error || layoutError) && (
        <Alert variant="destructive">
          <AlertDescription>
            <p>{state.error === 'STALE_PREVIEW' ? m.stalePreview : m.editorActionFailed}</p>
            {advanced && <TechnicalDetails>{state.error ?? reader.error ?? layoutError}</TechnicalDetails>}
          </AlertDescription>
          {state.invalidated && (
            <Button variant="secondary" onClick={() => run(onRefresh())}>
              {m.refresh}
            </Button>
          )}
        </Alert>
      )}
      {reader.loading && <Spinner />}
      <div className="h-[min(58vh,44rem)] min-h-80 min-w-0">
        <ResizablePanelGroup
          groupRef={group}
          orientation="horizontal"
          defaultLayout={columns}
          onLayoutChanged={(layout, meta) => {
            if (meta.isUserInteraction) persistLayout(layout)
          }}
        >
          <ResizablePanel id="source" minSize="30%" maxSize="50%" defaultSize="38%">
            <Pane id="source" title={m.source}>
              <Badge variant="secondary">{m.readOnly}</Badge>
              {sourceView && (
                <SourceViewer
                  view={sourceView}
                  target={reader.target}
                  focusTarget={false}
                  humanOcrRegion={
                    selected && ir
                      ? (() => {
                          const region = parsingOcrRegion(selected, state.patches)
                          return region
                            ? {
                                ...region,
                                ref: ir.rootRef,
                                revisionId: revision.revisionId,
                                label: region.working ? `${m.humanRegion} · ${m.working}` : m.humanRegion,
                                frameMismatchLabel: m.ocrDisplayFrameMismatch
                              }
                            : null
                        })()
                      : null
                  }
                  onFailure={reader.fail}
                  onSelect={(row) => {
                    const node = ir?.nodes.find(
                      (node) =>
                        (!!node.text || !!node.cell) &&
                        (row.location
                          ? node.nativeRefs.some((span) => JSON.stringify(span.location) === JSON.stringify(row.location))
                          : node.nativeRefs.some((span) => span.location.kind === 'native' && span.location.blockId === row.id))
                    )
                    if (node) selectSource(node)
                  }}
                />
              )}
              {readingRows.length > 100 && (
                <div className="flex flex-wrap gap-2">
                  <span>
                    {sourcePage * 100 + 1}–{Math.min((sourcePage + 1) * 100, readingRows.length)} / {readingRows.length}
                  </span>
                  <Button variant="secondary" disabled={sourcePage === 0} onClick={() => setSourcePage((value) => value - 1)}>
                    {m.previous}
                  </Button>
                  <Button
                    variant="secondary"
                    disabled={(sourcePage + 1) * 100 >= readingRows.length}
                    onClick={() => setSourcePage((value) => value + 1)}
                  >
                    {m.next}
                  </Button>
                </div>
              )}
              {ir && (
                <details onToggle={(event) => setAnchorsOpen(event.currentTarget.open)}>
                  <summary>{m.sourceAnchors}</summary>
                  {anchorsOpen && (
                    <>
                      <FieldGroup>
                        <Field>
                          <FieldLabel htmlFor="health-source-position-search">{m.searchPosition}</FieldLabel>
                          <Input
                            id="health-source-position-search"
                            value={anchorQuery}
                            onChange={(event) => {
                              setAnchorQuery(event.target.value)
                              setAnchorPage(0)
                            }}
                          />
                        </Field>
                      </FieldGroup>
                      <div className="flex max-h-36 flex-col overflow-auto">
                        {anchorMatches.slice(anchorPage * 100, (anchorPage + 1) * 100).map((node) => (
                          <Button
                            key={node.id}
                            size="sm"
                            variant="ghost"
                            className="h-auto justify-start whitespace-normal break-words text-left"
                            data-original-unit={node.id}
                            aria-pressed={node.id === selected?.id}
                            onClick={() => selectSource(node)}
                          >
                            {nodeLabel(node, m)}
                          </Button>
                        ))}
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <Button variant="secondary" disabled={anchorPage === 0} onClick={() => setAnchorPage((value) => value - 1)}>
                          {m.previous}
                        </Button>
                        <Button
                          variant="secondary"
                          disabled={(anchorPage + 1) * 100 >= anchorMatches.length}
                          onClick={() => setAnchorPage((value) => value + 1)}
                        >
                          {m.next}
                        </Button>
                      </div>
                    </>
                  )}
                </details>
              )}
            </Pane>
          </ResizablePanel>
          <ResizableHandle
            aria-label={m.resizeSource}
            withHandle
            onKeyDown={(event) => {
              if (event.key === 'Home') {
                event.preventDefault()
                event.stopPropagation()
                resetLayout()
              }
            }}
          />
          <ResizablePanel id="structure" minSize="24%" defaultSize="31%">
            <Pane id="structure" title={m.structure}>
              <div ref={structureScroll} className="min-h-0 min-w-0 flex-1 overflow-auto" data-testid="health-structure-scroll">
                {ir && selected ? (
                  <StructureEditor
                    ir={ir}
                    units={units}
                    selected={selected}
                    onSelect={selectNode}
                    owner={owner}
                    patches={state.patches}
                    disabled={disabled}
                    m={m}
                  />
                ) : (
                  <p>{m.noRepresentation}</p>
                )}
              </div>
            </Pane>
          </ResizablePanel>
          <ResizableHandle
            aria-label={m.resizeChunks}
            withHandle
            onKeyDown={(event) => {
              if (event.key === 'Home') {
                event.preventDefault()
                event.stopPropagation()
                resetLayout()
              }
            }}
          />
          <ResizablePanel id="chunks" minSize="24%" defaultSize="31%">
            <Pane id="chunks" title={m.chunks}>
              <div ref={chunksScroll} className="min-h-0 min-w-0 flex-1 overflow-auto" data-testid="health-chunks-scroll">
                {ir ? (
                  <ChunkEditor
                    key={selectedUnit?.unitId ?? 'no-unit'}
                    ir={ir}
                    units={units}
                    unitTexts={reader.view?.unitTexts ?? []}
                    projections={reader.view?.projections ?? []}
                    unit={selectedUnit}
                    onSelect={selectUnit}
                    owner={owner}
                    patches={state.patches}
                    disabled={disabled}
                    m={m}
                  />
                ) : (
                  <p>{m.noRepresentation}</p>
                )}
              </div>
            </Pane>
          </ResizablePanel>
        </ResizablePanelGroup>
      </div>
      <MultimodalWorkspace
        source={source}
        revisionId={revision.revisionId}
        ir={ir ?? undefined}
        owner={owner}
        disabled={disabled}
        advanced={advanced}
        onLocate={reader.view?.previewId ? (span) => run(reader.locate(span)) : undefined}
        onEdit={(target) => {
          if (!ir || disabled) return
          const node = ir.nodes.find((node) => node.id === target.nodeId)
          if (!node) return
          setNodeId(node.id)
          setUnitId(unitForNode(node)?.unitId ?? '')
          if (target.operation !== 'media_time' && target.operation !== 'speaker_reference') {
            requestVisibility(true, linked)
            locateSource(node)
          }
        }}
      />
      <footer
        className="sticky bottom-0 flex shrink-0 flex-wrap gap-2 bg-surface py-2"
        data-health-sticky-actions=""
        data-testid="health-draft-actions"
      >
        <Button variant="secondary" disabled={disabled || !owner.dirty()} onClick={() => owner.resetLocal()}>
          {m.resetLocal}
        </Button>
        <Button variant="secondary" disabled={disabled || owner.dirty() || !state.history?.canUndo} onClick={() => run(owner.edit('undo'))}>
          {m.undo}
        </Button>
        <Button variant="secondary" disabled={disabled || owner.dirty() || !state.history?.canRedo} onClick={() => run(owner.edit('redo'))}>
          {m.redo}
        </Button>
        <Button variant="outline" disabled={disabled || !owner.dirty()} onClick={() => run(owner.save())}>
          {m.save}
        </Button>
        <Button
          disabled={
            disabled ||
            state.draft?.rebase?.state === 'canceled' ||
            state.draft?.rebase?.state === 'stale' ||
            !(
              state.patches.length ||
              state.draft?.conflicts.length ||
              state.draft?.rebase?.discardedConstraintIds.length ||
              state.draft?.rebase?.supersededConstraintIds.length
            )
          }
          onClick={() => run(owner.preview())}
        >
          {state.pending && <Spinner data-icon="inline-start" />}
          {m.preview}
        </Button>
      </footer>
      {state.candidate && (
        <div role="status" data-testid="health-candidate-state" data-state={job?.status ?? 'unknown'}>
          <p>
            {job?.status === 'done'
              ? m.candidateReady
              : job?.status === 'failed'
                ? m.buildFailed
                : job?.status === 'paused'
                  ? m.buildPaused
                  : job?.status === 'canceled'
                    ? m.buildCanceled
                    : job?.status === 'running'
                      ? m.buildRunning
                      : job?.status === 'queued'
                        ? m.buildQueued
                        : m.buildUnknown}
          </p>
          {advanced && job?.error && <TechnicalDetails>{job.error}</TechnicalDetails>}
        </div>
      )}
      <Dialog
        open={!!state.preview}
        onOpenChange={(open) => {
          if (!open) owner.closePreview()
        }}
      >
        <DialogContent className="max-h-[85vh] overflow-y-auto" data-testid="health-change-preview">
          <DialogTitle>{m.previewTitle}</DialogTitle>
          <DialogDescription>{m.previewHelp}</DialogDescription>
          {state.preview && (
            <>
              <p>
                {m.expires}: {new Date(state.preview.expiresAt).toLocaleTimeString()}
              </p>
              <ParsingPreviewImpact preview={state.preview} m={m} />
              <MediaAnnotationPreview preview={state.preview} advanced={advanced} />
              {state.preview.projectionChanges.state === 'keyword_only' && <p>{m.keywordOnlyPreview}</p>}
              {state.preview.projectionChanges.state === 'pending_cloud' && <p>{m.cloudEncodingPreview}</p>}
              {state.preview.projectionChanges.state === 'unavailable' && (
                <Alert>
                  <AlertDescription>
                    <p>{m.encodingUnavailable}</p>
                    {advanced && <TechnicalDetails>{state.preview.projectionChanges.reasonCode}</TechnicalDetails>}
                  </AlertDescription>
                </Alert>
              )}
              {state.preview.draftValidity === 'conflicted' && (
                <Alert>
                  <AlertDescription>{m.conflictedPreview}</AlertDescription>
                </Alert>
              )}
              {state.preview.impact.overrideConflicts.length > 0 && (
                <section data-testid="health-preview-conflicts" className="flex min-w-0 flex-col gap-2">
                  <h4>{m.conflicts}</h4>
                  {state.preview.impact.overrideConflicts.map((conflict) => (
                    <article key={conflict.constraintId} className="min-w-0 border border-border p-2">
                      <p>{t('knowledgeHealth.parsing.' + conflict.state)}</p>
                      {advanced && <TechnicalDetails>{conflict.reasonCode}</TechnicalDetails>}
                      {conflict.originalPatch && (
                        <>
                          <p>{t('knowledgeHealth.parsing.' + conflict.originalPatch.type)}</p>
                          <PatchValue patch={conflict.originalPatch} m={m} advanced={advanced} />
                        </>
                      )}
                      {conflict.originalTexts?.map((item, index) => (
                        <blockquote key={index} className="max-h-48 overflow-auto whitespace-pre-wrap break-words">
                          {item.text ?? m.unknown}
                        </blockquote>
                      ))}
                      <PreviewLocations spans={conflict.originalAnchors} unknown={m.unknown} advanced={advanced} />
                    </article>
                  ))}
                </section>
              )}
              {state.preview.overrideChanges.some((item) => item.state === 'mapped' || item.state === 'discarded') && (
                <details data-testid="health-preview-override-changes" open={!state.preview.patches.length}>
                  <summary>{m.inheritanceReview}</summary>
                  {state.preview.overrideChanges
                    .filter((item) => item.state === 'mapped' || item.state === 'discarded')
                    .map((item) => (
                      <article key={item.constraintId} className="border-b border-border py-2">
                        <p>{t('knowledgeHealth.parsing.' + item.state)}</p>
                        {advanced && <TechnicalDetails>{item.reasonCode}</TechnicalDetails>}
                        {state.preview!.rebase?.supersededConstraintIds.includes(item.constraintId) && <p>{m.supersededInDraft}</p>}
                        {item.originalPatch && <PatchValue patch={item.originalPatch} m={m} advanced={advanced} />}
                        {item.originalTexts?.map((original, index) => (
                          <blockquote key={index} className="max-h-48 overflow-auto whitespace-pre-wrap break-words">
                            {original.text ?? m.unknown}
                          </blockquote>
                        ))}
                      </article>
                    ))}
                </details>
              )}
              {state.preview.patches.map((patch) => (
                <details key={patch.operationId} open>
                  <summary>{t('knowledgeHealth.parsing.' + patch.type)}</summary>
                  <PatchValue patch={patch} m={m} advanced={advanced} />
                </details>
              ))}
              <details>
                <summary>{m.logical}</summary>
                {state.preview.logicalChanges
                  .filter(
                    (change) =>
                      change.beforeTextHash !== change.afterTextHash ||
                      change.before?.enabled !== change.after?.enabled ||
                      change.before?.parent !== change.after?.parent ||
                      change.after?.manualConstraintRefs.length
                  )
                  .map((change) => (
                    <div key={change.unitId}>
                      <p>{m.beforeValue}</p>
                      {change.before && (
                        <PreviewLocations
                          spans={change.before.orderedSpans}
                          unknown={m.unknown}
                          advanced={advanced}
                          label={change.before.enabled ? m.enabled : m.disabled}
                        />
                      )}
                      <pre className="whitespace-pre-wrap break-words">{change.beforeText ?? m.unknown}</pre>
                      <p>{m.afterValue}</p>
                      {change.after && (
                        <PreviewLocations
                          spans={change.after.orderedSpans}
                          unknown={m.unknown}
                          advanced={advanced}
                          label={change.after.enabled ? m.enabled : m.disabled}
                        />
                      )}
                      <pre className="whitespace-pre-wrap break-words">{change.afterText ?? m.unknown}</pre>
                      {change.after?.auxiliary?.map((field, index) => (
                        <p key={index}>
                          {m[field.field]}: {field.value}
                        </p>
                      ))}
                    </div>
                  ))}
              </details>
              {state.preview.projectionChanges.state !== 'keyword_only' && (
                <details data-testid="health-preview-encoding">
                  <summary>{m.unencoded}</summary>
                  {state.preview.encodingChanges.map((item, index) => (
                    <article key={index} className="min-w-0 border-b border-border py-2">
                      <p>
                        {item.state === 'pending'
                          ? m.encodingPending
                          : item.state === 'uncovered'
                            ? m.encodingUncovered
                            : m.encodingUnavailable}
                      </p>
                      <PreviewLocations spans={[item.span]} unknown={m.unknown} advanced={advanced} />
                      {advanced && <TechnicalDetails>{item.reasonCode}</TechnicalDetails>}
                      <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words">{item.text ?? m.unknown}</pre>
                    </article>
                  ))}
                </details>
              )}
              <details data-testid="health-preview-projections">
                <summary>{m.projections}</summary>
                {(
                  [
                    [m.beforeValue, state.preview.beforeProjections],
                    [m.proposedProjections, state.preview.plannedProjections]
                  ] as const
                ).map(([label, projections]) => (
                  <section key={label}>
                    <h4>{label}</h4>
                    {projections.map((projection) => (
                      <article key={projection.projectionId} className="border-b border-border py-2">
                        <PreviewLocations spans={projection.orderedSourceSpans} unknown={m.unknown} advanced={advanced} />
                        <PreviewLocations spans={projection.contextRefs} unknown={m.unknown} advanced={advanced} label={m.context} />
                        <p>
                          {m.encodingTokens}:{' '}
                          {projection.tokenMeasurement.state === 'exact'
                            ? projection.tokenMeasurement.tokens
                            : projection.tokenMeasurement.state === 'estimated'
                              ? `${m.estimatedUpper} ${projection.tokenMeasurement.upperBound}`
                              : m.unknown}
                        </p>
                      </article>
                    ))}
                  </section>
                ))}
              </details>
              <ParsingPreviewActions owner={owner} now={now} m={m} advanced={advanced} />
            </>
          )}
        </DialogContent>
      </Dialog>
    </section>
  )
}
