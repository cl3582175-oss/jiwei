import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import type { DatasetDetail, GateDecision, SourceRef, EvaluationDefinitionConfiguration, HealthChanged } from '@shared/knowledgeHealth'
import type { HealthInput } from '@shared/knowledgeHealthSchemas'
import { Button } from '@/components/ui/shadcn-button'
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card'
import { Field, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Spinner } from '@/components/ui/spinner'
import { settingsTransition } from '@/lib/settingsTransition'
import { healthLocation, changeHealthLocation } from './location'
import { healthRequest, sourcesQuery, sourceKey, HealthRequestError } from './queries'
import { useParsingAction } from './parsingQueries'
import { gateOwnerKey, currentGateOwner } from './gateOwner'
import { GateDecisionView } from './GateDecisionView'
import { GatePublicationActions } from './GatePublicationActions'
import { GatePolicyEditor } from './GatePolicyEditor'
import { EvaluationReportPanel, type EvaluationFilters } from './EvaluationReportPanel'
import { EvaluationScoringPanel } from './EvaluationScoringPanel'
import { EvaluationDefinitionPanel } from './EvaluationDefinitionPanel'
import { EvaluationRunPanel } from './EvaluationRunPanel'
import { JudgeCalibrationPanel } from './JudgeCalibrationPanel'
import { QualityTrends } from './QualityTrends'
import { EvaluationJobProgress } from './EvaluationJobProgress'
import { EvaluationAnalysisPanel } from './EvaluationAnalysisPanel'
import { ExperimentWorkspace } from './ExperimentWorkspace'
import { useEvaluationAttributionDrafts } from './EvaluationAttributionPanel'
import { updateManualFormDraft } from './manualFormSession'
import { useHealthText } from './useHealthText'
import { TechnicalDetails } from './TechnicalDetails'

type DatasetTarget = { datasetId: string; versionId: string; caseId: string }
const authorityError = (error: Error | null) =>
  error instanceof HealthRequestError && ['RESTRICTED', 'WRONG_VAULT', 'PERMISSION_CHANGED'].includes(error.code)

export type EvaluationGateStage = 'run' | 'results' | 'publish'

/** Expensive read surfaces mount only after a real selection. Dataset editing
 * keeps its existing entry and unsaved-draft transition owner. */
export function GatePanel({
  dataset = null,
  onOpenDataset,
  stage
}: {
  dataset?: DatasetDetail | null
  onOpenDataset?: (target: DatasetTarget) => void
  stage?: EvaluationGateStage
}) {
  const text = useHealthText('gate'),
    health = useSyncExternalStore(healthLocation.subscribe, healthLocation.getSnapshot),
    owner = gateOwnerKey(),
    [choosing, setChoosing] = useState(false),
    [guidedRun, setGuidedRun] = useState<{ vaultId: string; manifestId: string; evalRunId: string } | null>(null),
    allowed = !!health.vaultId && health.session.scope.type === 'current',
    target = health.session.gateTarget,
    selected = target && (!target.ref || target.ref.vaultId === health.vaultId) ? target : null,
    // An evaluation can invalidate the current readers when its answer settles.
    // Resume from the queue receipt's IDs and load a new authorized gate context.
    resumed = (stage === 'results' || stage === 'publish') && allowed && guidedRun?.vaultId === health.vaultId ? guidedRun : null,
    destination = selected ?? resumed
  useEffect(
    () =>
      window.jiweiEvents.on('knowledge:invalidated', (event) => {
        if (event?.reason === 'connection_closed') setGuidedRun(null)
      }),
    []
  )
  const choose = (ref: SourceRef, manifestId: string) => {
    void settingsTransition.request(`gate-index:${manifestId}`, (isCurrent) => {
      if (isCurrent() && currentGateOwner(owner, ref.vaultId)) {
        healthLocation.updateSession({ gateTarget: { ref, manifestId } })
        setGuidedRun(null)
        setChoosing(false)
      }
    })
  }
  return (
    <section data-testid="gate-panel" className="flex min-w-0 flex-col gap-4">
      <Card hidden={!!stage && stage !== 'run' && !!selected}>
        <CardHeader>
          <CardTitle>{text('title')}</CardTitle>
          <CardDescription>{text('help')}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col items-start gap-3">
          <Button variant="outline" data-testid="gate-choose-index" disabled={!allowed} onClick={() => setChoosing((value) => !value)}>
            {text(selected ? 'changeIndex' : 'chooseIndex')}
          </Button>
          {selected && !stage && <TechnicalDetails>{selected.manifestId}</TechnicalDetails>}
          {choosing && allowed && (
            <GateSourceChooser
              key={owner}
              vaultId={health.vaultId!}
              initial={selected?.ref ?? (health.prefs.restore.type === 'source' ? health.prefs.restore.ref : null)}
              onChoose={choose}
              advanced={!stage}
            />
          )}
        </CardContent>
      </Card>
      {allowed && destination && (
        <GateWorkspace
          key={JSON.stringify([owner, destination.manifestId])}
          vaultId={health.vaultId!}
          manifestId={destination.manifestId}
          initialRunId={destination.evalRunId ?? null}
          dataset={dataset}
          onOpenDataset={onOpenDataset}
          onQueued={
            stage === 'run'
              ? (evalRunId) => setGuidedRun({ vaultId: health.vaultId!, manifestId: destination.manifestId, evalRunId })
              : undefined
          }
          stage={stage}
        />
      )}
    </section>
  )
}

function GateSourceChooser({
  vaultId,
  initial,
  onChoose,
  advanced
}: {
  vaultId: string
  initial: SourceRef | null
  onChoose: (ref: SourceRef, manifestId: string) => void
  advanced: boolean
}) {
  const { i18n } = useTranslation(),
    text = useHealthText('gate'),
    owner = gateOwnerKey(),
    [search, setSearch] = useState(''),
    [sourcePages, setSourcePages] = useState<(string | undefined)[]>([undefined]),
    [historyPages, setHistoryPages] = useState<(string | undefined)[]>([undefined]),
    [source, setSource] = useState<SourceRef | null>(initial?.vaultId === vaultId ? initial : null),
    opts = sourcesQuery(vaultId, { scope: { type: 'current' }, filters: { search }, pageSize: 50, cursor: sourcePages.at(-1) }),
    sources = useQuery({ ...opts, queryKey: [...opts.queryKey, owner] }),
    history = useQuery({
      queryKey: ['knowledgeHealth', vaultId, 'gate-source-history', owner, source, historyPages.at(-1)],
      enabled: !!source,
      queryFn: ({ signal }) =>
        healthRequest(signal, () =>
          window.jiwei.knowledgeHealth.history({ ref: source!, ...(historyPages.at(-1) ? { cursor: historyPages.at(-1) } : {}) })
        ),
      gcTime: 0,
      staleTime: 0,
      retry: false
    })
  const manifests = new Map<string, string>()
  if (!history.error && history.data && history.data.subject.visibility !== 'restricted' && history.data.coverage.state !== 'restricted')
    for (const entry of history.data.items) {
      const { target } = entry
      if (entry.visibility === 'available' && entry.action === 'build' && target.type === 'manifest' && target.vaultId === vaultId) {
        manifests.set(
          target.manifestId,
          text(entry.reason === 'CANDIDATE_MANIFEST_RECORDED' ? 'revisionIndex' : 'importIndex', {
            time: new Date(entry.at).toLocaleString(i18n.language)
          })
        )
      }
    }
  return (
    <div className="flex w-full min-w-0 flex-col gap-3" data-testid="gate-source-chooser">
      <p className="text-sm text-muted">{text('sourceHelp')}</p>
      <div className="grid grid-cols-2 gap-2">
        <Field>
          <FieldLabel htmlFor="gate-source-search">{text('search')}</FieldLabel>
          <Input
            id="gate-source-search"
            value={search}
            maxLength={8000}
            onChange={(event) => {
              setSearch(event.target.value)
              setSourcePages([undefined])
            }}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="gate-source">{text('source')}</FieldLabel>
          <NativeSelect
            id="gate-source"
            value={source ? sourceKey(source) : ''}
            onChange={(event) => {
              setSource(sources.data?.items.find((row) => sourceKey(row.ref) === event.target.value)?.ref ?? null)
              setHistoryPages([undefined])
            }}
          >
            <NativeSelectOption value="">{text('selectSource')}</NativeSelectOption>
            {source && !sources.data?.items.some((row) => sourceKey(row.ref) === sourceKey(source)) && (
              <NativeSelectOption value={sourceKey(source)}>{text('selectedSource')}</NativeSelectOption>
            )}
            {sources.data?.items.map((row) => (
              <NativeSelectOption key={sourceKey(row.ref)} value={sourceKey(row.ref)}>
                {row.title ?? text('untitled')}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </Field>
      </div>
      <div className="flex gap-2">
        <Button variant="secondary" disabled={sourcePages.length < 2} onClick={() => setSourcePages((pages) => pages.slice(0, -1))}>
          {text('previous')}
        </Button>
        <Button
          variant="secondary"
          disabled={!sources.data?.nextCursor}
          onClick={() => {
            if (sources.data?.nextCursor) setSourcePages((pages) => [...pages, sources.data!.nextCursor!])
          }}
        >
          {text('next')}
        </Button>
      </div>
      {(sources.error || history.error) && (
        <Alert variant="destructive">
          <AlertDescription>
            <p>{text('indexReadFailed')}</p>
            {advanced && <TechnicalDetails>{sources.error?.message ?? history.error?.message}</TechnicalDetails>}
          </AlertDescription>
        </Alert>
      )}
      {history.isFetching && <Spinner aria-label={text('loading')} />}
      <Field>
        <FieldLabel htmlFor="gate-manifest">{text('selectIndex')}</FieldLabel>
        <NativeSelect
          id="gate-manifest"
          value=""
          disabled={!source || !manifests.size || history.isFetching}
          onChange={(event) => {
            if (source && manifests.has(event.target.value)) onChoose(source, event.target.value)
          }}
        >
          <NativeSelectOption value="">{text('selectIndex')}</NativeSelectOption>
          {[...manifests].map(([id, label]) => (
            <NativeSelectOption key={id} value={id}>
              {label}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </Field>
      {advanced && manifests.size > 0 && (
        <TechnicalDetails>
          {[...manifests].map(([id, label]) => (
            <p key={id}>
              {label} · {id}
            </p>
          ))}
        </TechnicalDetails>
      )}
      {source && history.isSuccess && !history.isFetching && !manifests.size && (
        <p role="status">{text(history.data.nextCursor ? 'noIndexesOnPage' : 'noIndexes')}</p>
      )}
      <div className="flex gap-2">
        <Button variant="secondary" disabled={historyPages.length < 2} onClick={() => setHistoryPages((pages) => pages.slice(0, -1))}>
          {text('previous')}
        </Button>
        <Button
          variant="secondary"
          disabled={!history.data?.nextCursor}
          onClick={() => {
            if (history.data?.nextCursor) setHistoryPages((pages) => [...pages, history.data!.nextCursor!])
          }}
        >
          {text('next')}
        </Button>
      </div>
    </div>
  )
}

function GateWorkspace({
  vaultId,
  manifestId,
  initialRunId,
  dataset,
  onOpenDataset,
  onQueued,
  stage
}: {
  vaultId: string
  manifestId: string
  initialRunId: string | null
  dataset: DatasetDetail | null
  onOpenDataset?: (target: DatasetTarget) => void
  onQueued?: (runId: string) => void
  stage?: EvaluationGateStage
}) {
  const text = useHealthText('gate'),
    health = useSyncExternalStore(healthLocation.subscribe, healthLocation.getSnapshot),
    owner = gateOwnerKey(),
    action = useParsingAction(),
    runText = useHealthText('evaluationRun'),
    [evalRunId, setEvalRunId] = useState(initialRunId),
    [pages, setPages] = useState<(string | undefined)[]>([undefined]),
    [epoch, setEpoch] = useState(0),
    [decision, setDecision] = useState<{ owner: string; runId: string; value: GateDecision } | null>(null),
    [definition, setDefinition] = useState<EvaluationDefinitionConfiguration | null>(null),
    [reportOwner, setReportOwner] = useState<{ owner: string; runId: string } | null>(null),
    decisionGeneration = useRef(0),
    selectedRun = useRef(evalRunId),
    runSetup = useRef<HTMLDivElement>(null)
  const showRun = !stage || stage === 'run'
  const showResults = !stage || stage === 'results'
  const showPublish = !stage || stage === 'publish'
  selectedRun.current = evalRunId
  const query = useQuery({
      queryKey: ['knowledgeHealth', vaultId, 'gate-context', owner, manifestId, evalRunId, pages.at(-1), epoch],
      queryFn: ({ signal }) =>
        healthRequest(signal, () =>
          window.jiwei.knowledgeHealth.gateContext({
            vaultId,
            candidateManifestId: manifestId,
            ...(evalRunId ? { evalRunId } : {}),
            ...(pages.at(-1) ? { cursor: pages.at(-1) } : {}),
            pageSize: 50
          })
        ),
      placeholderData: (previous) => previous,
      gcTime: 0,
      staleTime: 0,
      retry: false
    }),
    context = !authorityError(query.error) && currentGateOwner(owner, vaultId) ? query.data : undefined,
    selected = context?.selectedEvaluation?.evalRunId === evalRunId ? context.selectedEvaluation : null,
    reportRunId =
      !authorityError(query.error) && currentGateOwner(owner, vaultId)
        ? (selected?.evalRunId ?? (!context && reportOwner?.owner === owner && reportOwner.runId === evalRunId ? reportOwner.runId : null))
        : null
  useEffect(() => {
    if (authorityError(query.error) || !currentGateOwner(owner, vaultId) || (context && !selected)) {
      setReportOwner(null)
      return
    }
    if (selected)
      setReportOwner((previous) =>
        previous?.owner === owner && previous.runId === selected.evalRunId ? previous : { owner, runId: selected.evalRunId }
      )
  }, [owner, vaultId, context, selected, query.error])
  useEffect(() => {
    const changed = (event: HealthChanged) => {
        // Recording this exact gate check changes candidate state and refreshes
        // the context. Its notification can precede or follow the IPC response;
        // neither ordering invalidates the returned, non-publication receipt.
        // Other changes still retire it, and publication always rechecks Main.
        if (
          event?.kind !== 'gate' ||
          event.vaultId !== vaultId ||
          event.ids.length !== 2 ||
          event.ids[0] !== manifestId ||
          event.ids[1] !== selectedRun.current
        ) {
          decisionGeneration.current++
          setDecision(null)
        }
        setEpoch((value) => value + 1)
      },
      stop = window.jiweiEvents.on('knowledgeHealth:changed', changed)
    return stop
  }, [vaultId, manifestId])
  const refresh = () => {
    decisionGeneration.current++
    setDecision(null)
    setPages([undefined])
    setEpoch((value) => value + 1)
  }
  const chooseRun = (id: string) => {
    void settingsTransition.request(`gate-evaluation:${id}`, (isCurrent) => {
      if (isCurrent() && currentGateOwner(owner, vaultId)) {
        setEvalRunId(id || null)
        setPages([undefined])
        const target = healthLocation.getSnapshot().session.gateTarget
        if (target?.manifestId === manifestId) healthLocation.updateSession({ gateTarget: { ...target, evalRunId: id || undefined } })
      }
    })
  }
  const check = async () => {
    if (!context || !selected?.policyVersion || query.isFetching || !currentGateOwner(owner, vaultId)) return
    const generation = ++decisionGeneration.current
    setDecision(null)
    const result = await action.run(() =>
      window.jiwei.knowledgeHealth.gate({
        vaultId,
        candidateManifestId: manifestId,
        evalRunId: selected.evalRunId,
        policyVersion: selected.policyVersion!
      })
    )
    if (
      result &&
      decisionGeneration.current === generation &&
      currentGateOwner(owner, vaultId) &&
      result.policyVersion === selected.policyVersion
    )
      setDecision({ owner, runId: selected.evalRunId, value: result })
  }
  return (
    <div className="flex min-w-0 flex-col gap-4" data-testid="gate-workspace">
      <Button variant="secondary" className="self-start" onClick={refresh}>
        {text('refresh')}
      </Button>
      {query.isFetching && (
        <p role="status">
          <Spinner aria-label={text('loading')} />
          {context ? text('refreshing') : text('loading')}
        </p>
      )}
      {query.error && (
        <Alert variant="destructive">
          <AlertDescription>
            <p>{text('indexReadFailed')}</p>
            {!stage && <TechnicalDetails>{query.error.message}</TechnicalDetails>}
          </AlertDescription>
        </Alert>
      )}
      {context && (
        <>
          <Card>
            <CardContent className="flex min-w-0 flex-col gap-2 pt-4">
              <p>
                <Badge variant="secondary">{text(context.candidate.purpose)}</Badge> · {text(context.candidate.state)}
              </p>
              {!stage && (
                <details>
                  <summary>{text('technicalDetails')}</summary>
                  <p className="break-all">
                    {text('selected')}: {context.candidate.manifestId}
                  </p>
                  <p className="break-all">
                    {text('active')}: {context.active?.manifestId ?? text('unknown')}
                  </p>
                  <p>
                    {text('sequence')}: {context.active ? context.active.sequence : text('unknown')}
                  </p>
                </details>
              )}
            </CardContent>
          </Card>
          <div className="flex flex-col gap-3" hidden={!showResults && !showPublish}>
            <Field>
              <FieldLabel htmlFor="gate-evaluation-run">{text('evaluations')}</FieldLabel>
              <NativeSelect
                id="gate-evaluation-run"
                value={evalRunId ?? ''}
                disabled={query.isFetching || action.busy}
                onChange={(event) => chooseRun(event.target.value)}
              >
                <NativeSelectOption value="">{text('selectEvaluation')}</NativeSelectOption>
                {selected && !context.evaluations.items.some((row) => row.evalRunId === selected.evalRunId) && (
                  <NativeSelectOption value={selected.evalRunId}>
                    {new Date(selected.createdAt).toLocaleString()} · {text(selected.status)}
                  </NativeSelectOption>
                )}
                {context.evaluations.items.map((row) => (
                  <NativeSelectOption key={row.evalRunId} value={row.evalRunId}>
                    {new Date(row.createdAt).toLocaleString()} · {text(row.status)} · {text(row.resultKind ?? 'unknown')}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </Field>
            {!context.evaluations.items.length && <p role="status">{text('noEvaluations')}</p>}
            <div className="flex gap-2">
              <Button
                variant="secondary"
                disabled={pages.length < 2 || query.isFetching}
                onClick={() => setPages((value) => value.slice(0, -1))}
              >
                {text('previous')}
              </Button>
              <Button
                variant="secondary"
                disabled={!context.evaluations.nextCursor || query.isFetching}
                onClick={() => {
                  if (context.evaluations.nextCursor) setPages((value) => [...value, context.evaluations.nextCursor!])
                }}
              >
                {text('next')}
              </Button>
            </div>
          </div>
          <div className="flex flex-col gap-3" hidden={!showPublish}>
            <p className="text-sm text-muted">{text('frozenBinding')}</p>
            {selected && context.frozenPolicy ? (
              <details data-testid="gate-frozen-policy">
                <summary>{text('policy')}</summary>
                {!stage && <TechnicalDetails>{context.frozenPolicy.id}</TechnicalDetails>}
                <dl className="mt-2 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 text-sm">
                  <dt>{text('mandatory')}</dt>
                  <dd>{context.frozenPolicy.rules.mandatoryChecks.map((check) => text(check)).join(' · ')}</dd>
                  <dt>{text('caseRules')}</dt>
                  <dd>{context.frozenPolicy.rules.mustPassCaseRules.length}</dd>
                  <dt>{text('scenarioRules')}</dt>
                  <dd>{context.frozenPolicy.rules.scenarioThresholds.length}</dd>
                </dl>
              </details>
            ) : selected ? (
              <Alert>
                <AlertDescription>{text('noPolicy')}</AlertDescription>
              </Alert>
            ) : null}
            <Button
              className="self-start"
              data-testid="gate-check"
              disabled={!selected?.policyVersion || !context.frozenPolicy || query.isFetching || action.busy}
              onClick={() => void check()}
            >
              {text('checkGate')}
            </Button>
            {action.error && (
              <Alert variant="destructive">
                <AlertDescription>{action.error}</AlertDescription>
              </Alert>
            )}
            <GateDecisionView
              decision={decision?.owner === owner && decision.runId === evalRunId ? decision.value : null}
              advanced={!stage}
            />
          </div>
          <div ref={runSetup} tabIndex={-1} className="flex flex-col gap-3" hidden={!showRun} data-testid="evaluation-run-setup">
            <EvaluationDefinitionPanel
              vaultId={vaultId}
              advanced={!stage}
              selectedId={definition?.configurationId ?? null}
              onSelected={(value) => {
                void settingsTransition.request(`evaluation-definition:${value.configurationId}`, (isCurrent) => {
                  if (isCurrent() && currentGateOwner(owner, vaultId)) setDefinition(value)
                })
              }}
            />
            {definition && !stage && (
              <div data-testid="evaluation-selected-definition">
                <TechnicalDetails>
                  {text('configuration')}: {definition.configurationId}
                </TechnicalDetails>
              </div>
            )}
            {!stage && definition && dataset?.state === 'frozen' && (
              <JudgeCalibrationPanel
                key={JSON.stringify([owner, dataset.versionId, definition.configurationId])}
                vaultId={vaultId}
                dataset={dataset}
                definition={definition}
              />
            )}
            {dataset?.state === 'frozen' && context.currentPolicyVersion ? (
              <EvaluationRunPanel
                key={JSON.stringify([owner, manifestId, dataset.versionId, definition?.configurationId ?? null])}
                vaultId={vaultId}
                candidateManifestId={manifestId}
                datasetVersionId={dataset.versionId}
                definition={definition}
                policyVersion={context.currentPolicyVersion}
                onRun={chooseRun}
                onQueued={onQueued}
              />
            ) : (
              <p className="text-sm text-muted">{runText('needSetup')}</p>
            )}
          </div>
        </>
      )}
      {reportRunId && (
        <GateReport
          key={JSON.stringify([owner, reportRunId])}
          vaultId={vaultId}
          evalRunId={reportRunId}
          advanced={health.prefs.mode === 'advanced'}
          suspended={!context || !selected || !showResults}
          onRun={chooseRun}
          onOpenDataset={onOpenDataset}
          onOpenEvaluationSetup={() => runSetup.current?.focus()}
        />
      )}
      {context && (
        <>
          <div hidden={!showPublish}>
            <GatePublicationActions context={context} onChanged={refresh} disabled={query.isFetching} />
          </div>
          <div hidden={!showPublish && !(showRun && !context.currentPolicyVersion)}>
            {dataset ? (
              <GatePolicyEditor
                key={JSON.stringify([owner, dataset.versionId])}
                vaultId={vaultId}
                dataset={dataset}
                currentPolicyVersion={context.currentPolicyVersion}
                frozenPolicy={selected ? context.frozenPolicy : null}
                mayCopy={!!selected && selected.datasetVersionId === dataset.versionId && !!context.frozenPolicy}
                onSaved={refresh}
              />
            ) : (
              <p className="text-sm text-muted">{text('needDataset')}</p>
            )}
          </div>
        </>
      )}
    </div>
  )
}

function GateReport({
  vaultId,
  evalRunId,
  advanced,
  suspended = false,
  onRun,
  onOpenDataset,
  onOpenEvaluationSetup
}: {
  vaultId: string
  evalRunId: string
  advanced: boolean
  suspended?: boolean
  onRun?(evalRunId: string): void
  onOpenDataset?: (target: DatasetTarget) => void
  onOpenEvaluationSetup(): void
}) {
  const text = useHealthText('gate'),
    owner = gateOwnerKey(),
    [filters, setFilters] = useState<EvaluationFilters>({}),
    [pages, setPages] = useState<(string | undefined)[]>([undefined]),
    [epoch, setEpoch] = useState(0),
    [scoringPlan, setScoringPlan] = useState<{ owner: string; runId: string; planId: string } | null>(null),
    input: HealthInput<'evaluationDetail'> = {
      vaultId,
      evalRunId,
      ...filters,
      pageSize: 50,
      ...(pages.at(-1) ? { cursor: pages.at(-1) } : {})
    },
    query = useQuery({
      queryKey: ['knowledgeHealth', vaultId, 'evaluation-report', owner, input, epoch],
      queryFn: ({ signal }) => healthRequest(signal, () => window.jiwei.knowledgeHealth.evaluationDetail(input)),
      enabled: !suspended,
      gcTime: 0,
      staleTime: 0,
      retry: false
    }),
    report = !suspended && !query.error && currentGateOwner(owner, vaultId) ? query.data : undefined
  useEffect(() => {
    if (authorityError(query.error) || (report?.plan && report.plan.evaluationMode !== 'answer')) {
      setScoringPlan(null)
      return
    }
    if (!report?.plan || !currentGateOwner(owner, vaultId)) return
    setScoringPlan((previous) =>
      previous?.owner === owner && previous.runId === evalRunId && previous.planId === report.evalPlanId
        ? previous
        : { owner, runId: evalRunId, planId: report.evalPlanId }
    )
  }, [report, query.error, owner, vaultId, evalRunId])
  useEvaluationAttributionDrafts(vaultId, evalRunId)
  const refetch = query.refetch
  useEffect(() => {
    const invalidated = () => {
        setPages([undefined])
        setEpoch((value) => value + 1)
      },
      changed = window.jiweiEvents.on('knowledgeHealth:changed', () => {
        void refetch()
      }),
      revoked = window.jiweiEvents.on('knowledge:invalidated', invalidated)
    return () => {
      changed()
      revoked()
    }
  }, [owner, vaultId, evalRunId, refetch])
  useEffect(() => {
    if (!authorityError(query.error) || !currentGateOwner(owner, vaultId)) return
    for (const [key, value] of Object.entries(healthLocation.getSnapshot().session.evaluationAttributionDrafts ?? {}))
      if (value.evalRunId === evalRunId)
        updateManualFormDraft('evaluationAttributionDrafts', key, null, {
          kind: 'evaluationAttribution',
          vaultId,
          evalRunId: value.evalRunId,
          resultId: value.resultId,
          expectedVersion: value.expectedVersion
        })
  }, [query.error, owner, vaultId, evalRunId])
  const navigate = (key: string, move: () => void) => {
    void settingsTransition.request(`evaluation-report:${key}`, (isCurrent) => {
      if (isCurrent() && currentGateOwner(owner, vaultId)) move()
    })
  }
  const openAnswer = (messageId: string) => {
    if (currentGateOwner(owner, vaultId))
      void changeHealthLocation({ tab: 'evidence', restore: { type: 'message', messageId } }, { answerTarget: null })
  }
  return (
    <section className="flex min-w-0 flex-col gap-3" data-testid="gate-evaluation-report" hidden={suspended}>
      {query.error && (
        <Alert variant="destructive">
          <AlertDescription>{query.error.message}</AlertDescription>
        </Alert>
      )}
      {scoringPlan?.owner === owner && scoringPlan.runId === evalRunId && (
        <EvaluationScoringPanel
          key={JSON.stringify([owner, evalRunId, scoringPlan.planId])}
          vaultId={vaultId}
          evalPlanId={scoringPlan.planId}
          onRun={onRun}
          suspended={!report}
          disabled={
            !report || query.isFetching || ['queued', 'running'].includes(report.runStatus) || report.metrics?.overall.unscoredN === 0
          }
        />
      )}
      {report ? (
        <>
          {report.jobId && <EvaluationJobProgress vaultId={vaultId} jobId={report.jobId} evalPlanId={report.evalPlanId} />}
          <EvaluationReportPanel
            vaultId={vaultId}
            report={report}
            filters={filters}
            advanced={advanced}
            loading={query.isFetching}
            previous={pages.length > 1}
            onFilter={(value) =>
              navigate(JSON.stringify(value), () => {
                setFilters(value)
                setPages([undefined])
              })
            }
            onPrevious={() => navigate('previous', () => setPages((value) => value.slice(0, -1)))}
            onNext={(cursor) => navigate(cursor, () => setPages((value) => [...value, cursor]))}
            onOpenDataset={onOpenDataset}
            onOpenAnswer={openAnswer}
            onRefresh={() => {
              void query.refetch()
            }}
          />
          <EvaluationAnalysisPanel vaultId={vaultId} evalRunId={evalRunId} configurations={report.plan?.configurations ?? []} />
          {report.plan && (
            <ExperimentWorkspace
              vaultId={vaultId}
              evalRunId={evalRunId}
              plan={report.plan}
              sourceRef={healthLocation.getSnapshot().session.gateTarget?.ref}
              onOpenEvaluationSetup={onOpenEvaluationSetup}
              onOpenCase={
                report.datasetId && onOpenDataset
                  ? (caseId) => onOpenDataset({ datasetId: report.datasetId!, versionId: report.plan!.datasetVersionId, caseId })
                  : undefined
              }
            />
          )}
          {advanced && <QualityTrends key={report.evalPlanId} vaultId={vaultId} planId={report.evalPlanId} />}
        </>
      ) : query.isPending ? (
        <Spinner aria-label={text('loading')} />
      ) : null}
    </section>
  )
}
