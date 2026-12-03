import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { useHealthText } from './useHealthText'
import type { CloneExperimentInput, CloneExperimentPreview } from '@shared/knowledgeExperiments'
import type { EvaluationJobStatus, EvaluationPlanSummary, JobHandle, SourceRef } from '@shared/knowledgeHealth'
import type { HealthInput } from '@shared/knowledgeHealthSchemas'
import { healthInputs } from '@shared/knowledgeHealthSchemas'
import type { ModelTarget } from '@shared/ragCore'
import { Button } from '@/components/ui/shadcn-button'
import { Field, FieldLabel } from '@/components/ui/field'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { ModelPicker, type ModelChoice } from '../ai/ModelPicker'
import { useApp } from '@/store/app'
import { changeHealthLocation, healthLocation } from './location'
import { gateOwnerKey, currentGateOwner } from './gateOwner'
import { healthRequest, HealthRequestError } from './queries'
import { useParsingAction } from './parsingQueries'
import { EvaluationEffortSelect, useEvaluationEffort } from './EvaluationEffortSelect'
import { EvaluationJobProgress } from './EvaluationJobProgress'
import { ExperimentComparison } from './ExperimentComparison'
import { TechnicalDetails } from './TechnicalDetails'

type Props = {
  vaultId: string
  evalRunId: string
  plan: EvaluationPlanSummary
  sourceRef?: SourceRef | null
  onOpenCase?(caseId: string): void
  onOpenEvaluationSetup?(): void
}
type Pending = { value: CloneExperimentPreview; request: string; idempotencyKey: string; configurationId: string }
type Confirmed = { handle: JobHandle; planId: string; configurationId: string }

/** Main owns every frozen control and comparison. This parent only selects
 * actual identities and sends an explicit confirmation to the existing queue. */
export function ExperimentWorkspace(props: Props) {
  const health = useSyncExternalStore(healthLocation.subscribe, healthLocation.getSnapshot)
  const owner = gateOwnerKey()
  if (!currentGateOwner(owner, props.vaultId) || !props.plan.configurations.length) return null
  return (
    <div hidden={health.prefs.mode !== 'advanced'}>
      <OwnedExperiment key={JSON.stringify([owner, props.evalRunId, props.plan.id, props.plan.planHash])} {...props} owner={owner} />
    </div>
  )
}
function OwnedExperiment({ vaultId, evalRunId, plan, sourceRef, onOpenCase, onOpenEvaluationSetup, owner }: Props & { owner: string }) {
  const { i18n } = useTranslation(),
    text = useHealthText('experimentWorkspace'),
    reportText = useHealthText('evaluationReport'),
    api = window.jiwei.knowledgeHealth,
    action = useParsingAction(),
    [kind, setKind] = useState<CloneExperimentInput['change']['type']>('none'),
    [configurationId, setConfiguration] = useState(plan.configurations[0].id),
    [manifestId, setManifest] = useState(''),
    [target, setTarget] = useState<ModelChoice>({ providerId: null, model: null }),
    [effort, setEffort] = useState<ModelTarget['effort']>('off'),
    modelEffort = useEvaluationEffort(target, effort, kind === 'generation' && plan.evaluationMode === 'answer'),
    [strategyPages, setStrategyPages] = useState<(string | undefined)[]>([undefined]),
    [pending, setPending] = useState<Pending | null>(null),
    [job, setJob] = useState<Confirmed | null>(null),
    [jobTerminal, setJobTerminal] = useState(false),
    [cloneRunId, setCloneRun] = useState<string | null>(null),
    [comparisonSide, setComparisonSide] = useState<'source' | 'clone'>('source'),
    [leftConfigurationId, setLeftConfiguration] = useState(plan.configurations[0].id),
    [rightConfigurationId, setRightConfiguration] = useState(plan.configurations.at(-1)!.id),
    [selection, setSelection] = useState<HealthInput<'readExperimentComparison'> | null>(null),
    [pages, setPages] = useState<(string | undefined)[]>([undefined]),
    [epoch, setEpoch] = useState(0),
    [fault, setFault] = useState<string | null>(null),
    [now, setNow] = useState(Date.now),
    lifetime = useRef({ live: true, revision: 0 }),
    observed = useRef(''),
    paired = useRef<string | null>(null),
    active = currentGateOwner(owner, vaultId),
    current = useCallback(() => lifetime.current.live && currentGateOwner(owner, vaultId), [owner, vaultId]),
    versions = useQuery({
      queryKey: ['knowledgeHealth', vaultId, 'evaluation-report', owner, 'experiment-strategies', sourceRef, strategyPages.at(-1)],
      queryFn: ({ signal }) =>
        healthRequest(signal, () => {
          if (!current() || !sourceRef) throw new HealthRequestError('RESTRICTED')
          return api.strategyVersions({ ref: sourceRef, pageSize: 20, ...(strategyPages.at(-1) ? { cursor: strategyPages.at(-1) } : {}) })
        }),
      enabled: active && kind === 'manifest' && !!sourceRef,
      gcTime: 0,
      staleTime: 0,
      retry: false
    }),
    usableVersions = versions.error ? [] : (versions.data?.items ?? []).filter((item) => item.activation !== 'legacy_diagnostic_only'),
    manifestChoices = [
      ...new Set([...plan.configurations.map((item) => item.manifestId), ...usableVersions.flatMap((item) => item.ref.manifestId ?? [])])
    ],
    selectedConfiguration = plan.configurations.find((item) => item.id === configurationId),
    needsIndexVersion =
      versions.isSuccess &&
      !versions.isFetching &&
      strategyPages.length === 1 &&
      versions.data.nextCursor === null &&
      manifestChoices.every((id) => id === selectedConfiguration?.manifestId),
    change =
      kind === 'manifest'
        ? { type: 'manifest' as const, configurationId, manifestId }
        : kind === 'generation'
          ? { type: 'generation' as const, modelTarget: { providerId: target.providerId, model: target.model, effort: modelEffort.effort } }
          : { type: 'none' as const },
    parsed = healthInputs.previewCloneExperiment.safeParse({ vaultId, sourceRunId: evalRunId, change }),
    request = parsed.success ? JSON.stringify(parsed.data) : null,
    input = selection ? { ...selection, ...(pages.at(-1) ? { cursor: pages.at(-1) } : {}) } : null,
    comparison = useQuery({
      queryKey: ['knowledgeHealth', vaultId, 'evaluation-report', owner, 'experiments', input, epoch],
      queryFn: ({ signal }) =>
        healthRequest(signal, () => {
          if (!current() || !input) throw new HealthRequestError('RESTRICTED')
          return api.readExperimentComparison(input)
        }),
      enabled: active && !!input,
      gcTime: 0,
      staleTime: 0,
      retry: false
    }),
    readDenied = !!comparison.error || (kind === 'manifest' && !!versions.error),
    visible = active && !readDenied && pending?.request === request ? pending : null,
    view =
      active &&
      !readDenied &&
      comparison.data?.vaultId === vaultId &&
      JSON.stringify({ evalRunId: comparison.data.left.evalRunId, configurationId: comparison.data.left.configurationId }) ===
        JSON.stringify(input?.left) &&
      JSON.stringify({ evalRunId: comparison.data.right.evalRunId, configurationId: comparison.data.right.configurationId }) ===
        JSON.stringify(input?.right)
        ? comparison.data
        : null
  useEffect(() => {
    const live = lifetime.current
    live.live = true
    const stop = window.jiweiEvents.on('knowledge:invalidated', () => {
      live.revision++
      setPending(null)
      setJob(null)
      setCloneRun(null)
      setSelection(null)
      setManifest('')
      setTarget({ providerId: null, model: null })
    })
    return () => {
      live.live = false
      live.revision++
      stop()
    }
  }, [])
  useEffect(() => {
    const refresh = () => {
        setPages([undefined])
        setEpoch((value) => value + 1)
      },
      stops = [window.jiweiEvents.on('knowledgeHealth:changed', refresh), window.jiweiEvents.on('jobs:changed', refresh)]
    return () => stops.forEach((stop) => stop())
  }, [])
  useEffect(() => {
    if (!readDenied) return
    lifetime.current.revision++
    setPending(null)
    setSelection(null)
    setFault(comparison.error?.message ?? versions.error?.message ?? 'RESTRICTED')
  }, [readDenied, comparison.error, versions.error])
  useEffect(() => {
    if (!pending) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [pending])
  const retirePreview = () => {
    lifetime.current.revision++
    setPending(null)
    setFault(null)
  }
  const preview = async () => {
    if (!parsed.success || !current() || action.busy || readDenied || job) return
    retirePreview()
    const revision = lifetime.current.revision,
      result = await action.run(() => api.previewCloneExperiment(parsed.data))
    if (!result || !current() || revision !== lifetime.current.revision) return
    if (
      result.vaultId !== vaultId ||
      result.source.evalRunId !== evalRunId ||
      result.source.planId !== plan.id ||
      result.source.planHash !== plan.planHash ||
      result.source.matrixHash !== plan.matrixHash ||
      (result.proposed &&
        (result.proposed.datasetVersionId !== plan.datasetVersionId ||
          result.proposed.configurationCount !== plan.configurations.length ||
          result.proposed.caseCount !== plan.caseCount ||
          result.proposed.repetitions !== plan.repetitions ||
          result.proposed.frozenN !== plan.caseCount * plan.configurations.length * plan.repetitions))
    ) {
      setFault('STALE_INPUT')
      return
    }
    setNow(Date.now())
    setPending({
      value: result,
      request: JSON.stringify(parsed.data),
      idempotencyKey: crypto.randomUUID(),
      configurationId: change.type === 'manifest' ? change.configurationId : plan.configurations[0].id
    })
  }
  const confirmable =
    !!visible &&
    visible.value.state === 'ready' &&
    !!visible.value.previewToken &&
    !!visible.value.proposed &&
    visible.value.expiresAt !== null &&
    visible.value.expiresAt > now
  const confirm = async () => {
    if (!confirmable || !visible || !current() || action.busy || visible.value.expiresAt! <= Date.now()) return
    const result = await action.run(() =>
      api.confirmWork({ previewToken: visible.value.previewToken!, idempotencyKey: visible.idempotencyKey })
    )
    // Its own notification may retire a comparison cursor before the receipt.
    // Keep the actual current-owner task; never restore the old body or token.
    if (!result || !current()) return
    if (result.vaultId !== vaultId) {
      setFault('WRONG_VAULT')
      return
    }
    setJob({ handle: result, planId: visible.value.proposed!.planId, configurationId: visible.configurationId })
    setJobTerminal(false)
    setPending(null)
    setComparisonSide('clone')
    setCloneRun(null)
    paired.current = null
    observed.current = ''
  }
  const onStatus = useCallback(
    (status: EvaluationJobStatus) => {
      if (!job || !current() || status.jobId !== job.handle.jobId || (status.evalPlanId !== null && status.evalPlanId !== job.planId))
        return
      const digest = JSON.stringify(status)
      if (observed.current === digest) return
      observed.current = digest
      setJobTerminal(['complete', 'partial', 'failed', 'canceled'].includes(status.status))
      if (status.evalPlanId !== job.planId || !status.evalRunId) return
      setCloneRun(status.evalRunId)
      if (paired.current !== job.handle.jobId) {
        paired.current = job.handle.jobId
        setLeftConfiguration(job.configurationId)
        setRightConfiguration(job.configurationId)
        setSelection({
          vaultId,
          left: { evalRunId, configurationId: job.configurationId },
          right: { evalRunId: status.evalRunId, configurationId: job.configurationId },
          pageSize: 20
        })
      }
      setPages([undefined])
      setEpoch((value) => value + 1)
    },
    [job, current, vaultId, evalRunId]
  )
  const compare = () => {
    const rightRunId = comparisonSide === 'clone' ? cloneRunId : evalRunId
    if (
      !current() ||
      !rightRunId ||
      !plan.configurations.some((item) => item.id === leftConfigurationId) ||
      !plan.configurations.some((item) => item.id === rightConfigurationId)
    )
      return
    setFault(null)
    setPages([undefined])
    setSelection({
      vaultId,
      left: { evalRunId, configurationId: leftConfigurationId },
      right: { evalRunId: rightRunId, configurationId: rightConfigurationId },
      pageSize: 20
    })
    setEpoch((value) => value + 1)
  }
  if (!active) return null
  return (
    <section className="flex min-w-0 flex-col gap-4" data-testid="experiment-workspace">
      <h3 className="font-medium">{text('cloneExperimentAndCompareOne')}</h3>
      <p className="text-sm text-muted-foreground">{text('frozenCasesBudgetsAndOther')}</p>
      <fieldset disabled={action.busy || !!job} className="grid min-w-0 gap-3 rounded-md border p-3">
        <Field>
          <FieldLabel htmlFor={`experiment-change-${evalRunId}`}>{text('changeInThisClone')}</FieldLabel>
          <NativeSelect
            id={`experiment-change-${evalRunId}`}
            data-testid="experiment-change"
            value={kind}
            onChange={(event) => {
              const value = event.target.value
              if (value === 'none' || value === 'manifest' || value === 'generation') {
                retirePreview()
                setKind(value)
              }
            }}
          >
            <NativeSelectOption value="none">{text('repeatTheFrozenConfiguration')}</NativeSelectOption>
            <NativeSelectOption value="manifest">{text('selectAnExistingIndexVersion')}</NativeSelectOption>
            <NativeSelectOption value="generation">{text('generationModel')}</NativeSelectOption>
          </NativeSelect>
        </Field>
        {kind === 'manifest' && (
          <>
            <Field>
              <FieldLabel htmlFor={`experiment-configuration-${evalRunId}`}>{text('frozenConfigurationToChange')}</FieldLabel>
              <NativeSelect
                id={`experiment-configuration-${evalRunId}`}
                data-testid="experiment-configuration"
                value={configurationId}
                onChange={(event) => {
                  retirePreview()
                  setConfiguration(event.target.value)
                }}
              >
                {plan.configurations.map((item, index) => (
                  <NativeSelectOption key={item.id} value={item.id}>
                    {reportText('configurationLabel', { role: reportText(item.role), number: index + 1 })}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </Field>
            <Field>
              <FieldLabel htmlFor={`experiment-manifest-${evalRunId}`}>{text('existingIndexVersion')}</FieldLabel>
              <NativeSelect
                id={`experiment-manifest-${evalRunId}`}
                data-testid="experiment-manifest"
                value={manifestId}
                onChange={(event) => {
                  retirePreview()
                  setManifest(event.target.value)
                }}
              >
                <NativeSelectOption value="">{text('chooseAVersion')}</NativeSelectOption>
                {manifestChoices.map((id, index) => {
                  const version = usableVersions.find((item) => item.ref.manifestId === id)
                  return (
                    <NativeSelectOption key={id} value={id}>
                      {version
                        ? text('recordedIndexVersion', {
                            number: index + 1,
                            time: new Date(version.createdAt).toLocaleString(i18n.language)
                          })
                        : text('frozenIndexVersion', { number: index + 1 })}
                    </NativeSelectOption>
                  )
                })}
              </NativeSelect>
            </Field>
            <TechnicalDetails>
              <p>
                {text('frozenConfigurationToChange')} · {configurationId}
              </p>
              {manifestId && (
                <p>
                  {text('existingIndexVersion')} · {manifestId}
                </p>
              )}
            </TechnicalDetails>
            {sourceRef && (
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="outline"
                  disabled={versions.isFetching || strategyPages.length < 2}
                  onClick={() => {
                    retirePreview()
                    setStrategyPages((old) => old.slice(0, -1))
                  }}
                >
                  {text('previousStrategyPage')}
                </Button>
                <Button
                  variant="outline"
                  disabled={versions.isFetching || !versions.data?.nextCursor}
                  onClick={() => {
                    retirePreview()
                    if (versions.data?.nextCursor) setStrategyPages((old) => [...old, versions.data.nextCursor!])
                  }}
                >
                  {text('nextStrategyPage')}
                </Button>
                <Button
                  variant="outline"
                  disabled={versions.isFetching}
                  onClick={() => {
                    retirePreview()
                    void versions.refetch()
                  }}
                >
                  {text('refreshStrategyVersions')}
                </Button>
              </div>
            )}
            {sourceRef && needsIndexVersion && (
              <div className="space-y-2">
                <p role="status" className="text-sm text-muted-foreground">
                  {text('needsIndexVersion')}
                </p>
                <Button
                  variant="outline"
                  size="sm"
                  data-testid="experiment-open-source-parsing"
                  onClick={() => {
                    if (current()) void changeHealthLocation({ tab: 'parsing', restore: { type: 'source', ref: sourceRef } })
                  }}
                >
                  {text('openSourceParsing')}
                </Button>
              </div>
            )}
          </>
        )}
        {kind === 'generation' && plan.evaluationMode !== 'answer' && (
          <div className="space-y-2">
            <p role="status" className="text-sm text-muted-foreground">
              {text('needsAnswerEvaluation')}
            </p>
            {onOpenEvaluationSetup && (
              <Button
                variant="outline"
                size="sm"
                data-testid="experiment-open-evaluation-setup"
                onClick={() => {
                  if (current()) onOpenEvaluationSetup()
                }}
              >
                {text('openEvaluationSetup')}
              </Button>
            )}
          </div>
        )}
        {kind === 'generation' && plan.evaluationMode === 'answer' && (
          <>
            <Field>
              <FieldLabel>{text('generationModel')}</FieldLabel>
              <ModelPicker
                value={target}
                onChange={(value) => {
                  retirePreview()
                  setTarget(value)
                }}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor={`experiment-effort-${evalRunId}`}>{text('reasoningEffort')}</FieldLabel>
              <EvaluationEffortSelect
                id={`experiment-effort-${evalRunId}`}
                selection={modelEffort}
                onChange={(value) => {
                  retirePreview()
                  setEffort(value)
                }}
              />
            </Field>
            <p className="text-xs">{text('chooseAConfiguredModelGeneration')}</p>
            {(!target.providerId || !target.model) && (
              <Button
                variant="outline"
                size="sm"
                className="justify-self-start"
                data-testid="experiment-open-ai-settings"
                onClick={() => {
                  if (current()) void useApp.getState().openSettings('ai')
                }}
              >
                {text('openAiSettings')}
              </Button>
            )}
          </>
        )}
        <Button
          data-testid="experiment-clone-prepare"
          disabled={
            !parsed.success || readDenied || (kind === 'manifest' && (!manifestChoices.includes(manifestId) || versions.isFetching))
          }
          onClick={() => void preview()}
        >
          {text('previewExperimentClone')}
        </Button>
      </fieldset>
      {job && jobTerminal && (
        <Button
          data-testid="experiment-another-clone"
          variant="outline"
          onClick={() => {
            retirePreview()
            setJob(null)
            setCloneRun(null)
            setComparisonSide('source')
            setSelection(null)
            setPages([undefined])
          }}
        >
          {text('prepareAnotherExperimentClone')}
        </Button>
      )}
      <div className="grid min-w-0 gap-3 rounded-md border p-3">
        <Field>
          <FieldLabel htmlFor={`experiment-side-${evalRunId}`}>{text('rightExperiment')}</FieldLabel>
          <NativeSelect
            id={`experiment-side-${evalRunId}`}
            data-testid="experiment-side"
            value={comparisonSide}
            onChange={(event) => {
              const value = event.target.value
              if (value === 'source' || value === 'clone') {
                setComparisonSide(value)
                setSelection(null)
                setPages([undefined])
              }
            }}
          >
            <NativeSelectOption value="source">{text('frozenConfigurationsInThisExperiment')}</NativeSelectOption>
            <NativeSelectOption value="clone" disabled={!cloneRunId}>
              {text('actualRunOfTheConfirmed')}
            </NativeSelectOption>
          </NativeSelect>
        </Field>
        {(['left', 'right'] as const).map((side) => (
          <Field key={side}>
            <FieldLabel htmlFor={`experiment-${side}-${evalRunId}`}>
              {side === 'left' ? text('leftConfiguration') : text('rightConfiguration')}
            </FieldLabel>
            <NativeSelect
              id={`experiment-${side}-${evalRunId}`}
              data-testid={`experiment-${side}`}
              value={side === 'left' ? leftConfigurationId : rightConfigurationId}
              onChange={(event) => {
                if (side === 'left') setLeftConfiguration(event.target.value)
                else setRightConfiguration(event.target.value)
                setSelection(null)
                setPages([undefined])
              }}
            >
              {plan.configurations.map((item, index) => (
                <NativeSelectOption key={item.id} value={item.id}>
                  {reportText('configurationLabel', { role: reportText(item.role), number: index + 1 })}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </Field>
        ))}
        <Button
          data-testid="experiment-compare"
          disabled={comparison.isFetching || action.busy || (comparisonSide === 'clone' && !cloneRunId)}
          onClick={compare}
        >
          {text('readExperimentComparison')}
        </Button>
      </div>
      {job && <EvaluationJobProgress vaultId={vaultId} jobId={job.handle.jobId} evalPlanId={job.planId} onStatus={onStatus} />}
      <ExperimentComparison
        comparison={view}
        clone={visible?.value ?? null}
        busy={action.busy || comparison.isFetching}
        canConfirm={confirmable && !job}
        error={fault ?? action.error ?? comparison.error?.message ?? (kind === 'manifest' ? versions.error?.message : null)}
        onConfirm={() => void confirm()}
        onFirst={() => {
          if (!current()) return
          setPages([undefined])
          setEpoch((value) => value + 1)
        }}
        onNext={(cursor) => {
          if (current() && view?.rows.nextCursor === cursor) setPages((old) => [...old, cursor])
        }}
        onRefresh={() => {
          if (!current()) return
          setPages([undefined])
          setEpoch((value) => value + 1)
        }}
        onOpenCase={
          onOpenCase
            ? (caseId) => {
                if (current() && view?.rows.items.some((row) => row.caseId === caseId)) onOpenCase(caseId)
              }
            : undefined
        }
      />
    </section>
  )
}
