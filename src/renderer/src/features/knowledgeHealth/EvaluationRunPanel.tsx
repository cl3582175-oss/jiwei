import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { EvaluationDefinitionConfiguration, WorkPreview } from '@shared/knowledgeHealth'
import type { ModelTarget } from '@shared/ragCore'
import { RETRIEVAL_EVALUATION_METRIC } from '@shared/ragRetrievalEvaluation'
import { healthInputs } from '@shared/knowledgeHealthSchemas'
import { Button } from '@/components/ui/shadcn-button'
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card'
import { Field, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Spinner } from '@/components/ui/spinner'
import { settingsTransition } from '@/lib/settingsTransition'
import { refreshSettings, settingsDirty, useSettings } from '@/lib/queries'
import { useApp } from '@/store/app'
import { ModelPicker, type ModelChoice } from '../ai/ModelPicker'
import { healthLocation } from './location'
import { currentGateOwner, gateOwnerKey } from './gateOwner'
import { useParsingAction } from './parsingQueries'
import { EvaluationEffortSelect, useEvaluationEffort } from './EvaluationEffortSelect'
import { EvaluationBudgetFields } from './EvaluationBudgetFields'
import { EvaluationJobProgress } from './EvaluationJobProgress'
import { emptyEvaluationBudget, evaluationBudget, type EvaluationRunFormDraft } from './evaluationForms'
import { useHealthText } from './useHealthText'
import { updateManualFormDraft } from './manualFormSession'

const sameTarget = (left: ModelTarget | undefined, right: ModelTarget) =>
  left?.providerId === right.providerId && left.model === right.model && left.effort === right.effort
/** Main requires the selected chat provider/model for generation only. The
 * explicit run effort and independent judge target have their own validation. */
function chatTargetState(selected: ModelChoice | undefined, requested: ModelChoice) {
  if (!selected?.providerId || !selected.model) return 'unconfigured'
  if (!requested.providerId || !requested.model) return 'choose'
  return selected.providerId === requested.providerId && selected.model === requested.model ? 'ready' : 'mismatch'
}
export function EvaluationRunPanel({
  vaultId,
  candidateManifestId,
  datasetVersionId,
  definition,
  policyVersion,
  onRun,
  onQueued
}: {
  vaultId: string
  candidateManifestId: string
  datasetVersionId: string
  definition: EvaluationDefinitionConfiguration | null
  policyVersion: string
  onRun(runId: string): void
  onQueued?(runId: string): void
}) {
  const text = useHealthText('evaluationRun'),
    client = useQueryClient(),
    settings = useSettings(),
    owner = gateOwnerKey(),
    health = useSyncExternalStore(healthLocation.subscribe, healthLocation.getSnapshot),
    key = JSON.stringify([vaultId, candidateManifestId, datasetVersionId, definition?.configurationId ?? null]),
    initial = (): EvaluationRunFormDraft => ({
      target: { providerId: null, model: null },
      effort: 'off',
      repetitions: '1',
      budget: emptyEvaluationBudget(),
      retained: false
    }),
    read = () => healthLocation.getSnapshot().session.evaluationRunDrafts?.[key],
    value = health.session.evaluationRunDrafts?.[key] ?? initial(),
    mode = value.mode ?? (definition ? 'answer' : 'retrieval'),
    selection = useEvaluationEffort(value.target, value.effort, mode === 'answer'),
    chat = settings.data?.ai?.chat,
    chatKey = JSON.stringify([chat?.providerId ?? null, chat?.model ?? null]),
    preflight = settings.error
      ? 'unavailable'
      : !settings.isSuccess || settings.isFetching
        ? 'loading'
        : settingsDirty(client)
          ? 'pending'
          : chatTargetState(chat, value.target),
    modeReady = mode === 'retrieval' || (definition?.registration.state === 'registered' && preflight === 'ready'),
    job = health.session.evaluationRunJobs?.[key],
    action = useParsingAction(),
    flight = useRef<Promise<void> | null>(null),
    generation = useRef(0),
    [pending, setPending] = useState<{ owner: string; request: string; value: WorkPreview; idempotencyKey: string } | null>(null),
    [fault, setFault] = useState<string | null>(null),
    [now, setNow] = useState(Date.now),
    common = {
      vaultId,
      datasetVersionId,
      candidateManifestId,
      repetitions: value.repetitions.trim() ? Number(value.repetitions) : NaN,
      budget: evaluationBudget(value.budget),
      gatePolicyVersion: policyVersion
    },
    answer = healthInputs.previewConfiguredEvaluation.safeParse({
      ...common,
      configurationId: definition?.configurationId,
      generationTarget: { ...value.target, effort: selection.effort }
    }),
    retrieval = healthInputs.previewRetrievalEvaluation.safeParse(common),
    parsed = mode === 'retrieval' ? retrieval : answer,
    request = parsed.success ? JSON.stringify({ mode, input: parsed.data }) : null,
    lifetime = useRef({ owner, key, request, current: true })
  lifetime.current.owner = owner
  lifetime.current.key = key
  lifetime.current.request = request
  const current = () =>
      lifetime.current.current && lifetime.current.owner === owner && lifetime.current.key === key && currentGateOwner(owner, vaultId),
    record = (draft: EvaluationRunFormDraft | null) => {
      if (!current()) return
      const previous = healthLocation.getSnapshot().session.manualFormSelectors?.evaluationRunDrafts?.[key]
      updateManualFormDraft(
        'evaluationRunDrafts',
        key,
        draft,
        previous?.kind === 'evaluationRun'
          ? previous
          : {
              kind: 'evaluationRun',
              vaultId,
              candidateManifestId,
              datasetVersionId,
              configurationId: definition?.configurationId ?? null,
              gatePolicyVersion: policyVersion
            }
      )
    },
    update = (patch: Partial<EvaluationRunFormDraft>) => {
      if (!flight.current) {
        record({ ...(read() ?? initial()), ...patch, retained: false })
        setPending(null)
        setFault(null)
      }
    },
    visible = pending?.owner === owner && pending.request === request ? pending : null
  useEffect(() => {
    const live = lifetime.current
    live.current = true
    const stop = settingsTransition.register(`evaluation-run:${owner}:${key}`, {
      kind: 'manual-draft',
      retentionScope: 'durable',
      dirty: () => !!read() || !!flight.current,
      needsLeaveDecision: () => !!read() && !read()!.retained,
      flush: async () => {
        await flight.current
        if (current() && read()) record({ ...read()!, retained: true })
      },
      discard: async () => {
        await flight.current
        if (current()) record(null)
      }
    })
    const changed = window.jiweiEvents.on('knowledgeHealth:changed', () => {
      generation.current++
      setPending(null)
    })
    return () => {
      live.current = false
      stop()
      changed()
    }
    // Session drafts are read live and never enter durable preferences.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [owner, key])
  useEffect(() => {
    if (mode === 'answer') {
      generation.current++
      setPending(null)
    }
  }, [mode, chatKey])
  useEffect(() => {
    if (!visible) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [visible])
  const track = (work: () => Promise<void>) => {
    if (flight.current) return
    const task = Promise.resolve()
      .then(work)
      .finally(() => {
        if (flight.current === task) flight.current = null
      })
    flight.current = task
  }
  const recheckGenerationTarget = async () => {
    if (mode === 'retrieval') return true
    try {
      // Use the existing settings coordinator's read queue. No global setting
      // is written and earlier explicit edits must settle before admission.
      const fresh = await refreshSettings(client)
      if (!current()) return false
      const state = settingsDirty(client) ? 'pending' : chatTargetState(fresh.ai?.chat, value.target)
      if (state !== 'ready') {
        setFault(text(`chatPreflight_${state}`))
        return false
      }
      return true
    } catch {
      if (current()) setFault(text('chatPreflight_unavailable'))
      return false
    }
  }
  const prepare = () =>
    track(async () => {
      if (!parsed.success || !request || !current() || !modeReady) return
      const version = ++generation.current
      setPending(null)
      setFault(null)
      if (!(await recheckGenerationTarget()) || !current() || generation.current !== version || lifetime.current.request !== request) return
      let result: WorkPreview | undefined
      if (mode === 'retrieval') {
        if (!retrieval.success) return
        result = await action.run(() => window.jiwei.knowledgeHealth.previewRetrievalEvaluation(retrieval.data))
      } else {
        if (!answer.success || !definition) return
        result = await action.run(() => window.jiwei.knowledgeHealth.previewConfiguredEvaluation(answer.data))
      }
      if (!result || !current() || generation.current !== version || lifetime.current.request !== request) return
      const plan = result.evaluation?.plan,
        protocolMatches =
          plan &&
          (mode === 'retrieval'
            ? plan.evaluationMode === 'retrieval' &&
              plan.resultKind === 'retrieval_only' &&
              plan.metricVersion === RETRIEVAL_EVALUATION_METRIC &&
              plan.modelBinding === null &&
              plan.judgeBinding === null
            : !!definition &&
              answer.success &&
              plan.evaluationMode === 'answer' &&
              plan.metricVersion === definition.metricVersion &&
              plan.resultKind === definition.resultKind &&
              sameTarget(plan.modelBinding?.target, answer.data.generationTarget) &&
              sameTarget(plan.judgeBinding?.modelBinding.target, definition.judgeTarget))
      if (
        result.vaultId !== vaultId ||
        result.work.type !== 'evaluate' ||
        !plan ||
        plan.datasetVersionId !== datasetVersionId ||
        plan.gatePolicyVersion !== policyVersion ||
        !protocolMatches ||
        !plan.configurations.some((configuration) => configuration.manifestId === candidateManifestId) ||
        plan.repetitions !== parsed.data.repetitions
      ) {
        setFault('STALE_INPUT')
        return
      }
      setNow(Date.now())
      setPending({ owner, request, value: result, idempotencyKey: crypto.randomUUID() })
    })
  const confirmable =
    !!visible &&
    modeReady &&
    visible.value.expiresAt > now &&
    visible.value.budgetState === 'within' &&
    visible.value.cost.state === 'known' &&
    visible.value.requiredCapabilities.every((capability) => capability.state === 'available')
  const budgetError =
    mode === 'retrieval' && action.error === 'BUDGET_UNVERIFIABLE'
      ? text('retrievalBudgetUnverified')
      : mode === 'retrieval' && action.error === 'RESOURCE_LIMIT'
        ? text('retrievalBudgetExceeded')
        : action.error
  const confirm = () =>
    track(async () => {
      if (!visible || !confirmable || !current()) return
      if (
        !(await recheckGenerationTarget()) ||
        !current() ||
        lifetime.current.request !== visible.request ||
        visible.value.expiresAt <= Date.now()
      )
        return
      const result = await action.run(() =>
        window.jiwei.knowledgeHealth.confirmWork({ previewToken: visible.value.previewToken, idempotencyKey: visible.idempotencyKey })
      )
      if (!result || !current()) return
      if (result.vaultId !== vaultId) {
        setFault('WRONG_VAULT')
        return
      }
      healthLocation.updateSession({
        evaluationRunJobs: {
          ...healthLocation.getSnapshot().session.evaluationRunJobs,
          [key]: { handle: result, evalPlanId: visible.value.evaluation!.plan.id }
        }
      })
      record(null)
      setPending(null)
      if (
        'evalPlanId' in result &&
        result.evalPlanId === visible.value.evaluation?.plan.id &&
        'evalRunId' in result &&
        typeof result.evalRunId === 'string'
      )
        onQueued?.(result.evalRunId)
    })
  return (
    <Card data-testid="evaluation-run-panel">
      <CardHeader>
        <CardTitle>{text('title')}</CardTitle>
        <CardDescription>{text('help')}</CardDescription>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-4">
        <Alert>
          <AlertDescription>{text(mode === 'answer' ? 'formalCalibrationHelp' : 'retrievalHelp')}</AlertDescription>
        </Alert>
        <fieldset disabled={action.busy || !!job} className="flex min-w-0 flex-col gap-3">
          <Field>
            <FieldLabel htmlFor="evaluation-run-mode">{text('mode')}</FieldLabel>
            <NativeSelect
              id="evaluation-run-mode"
              data-testid="evaluation-run-mode"
              value={mode}
              onChange={(event) => {
                const next = event.target.value
                if (next === 'answer' || next === 'retrieval') update({ mode: next })
              }}
            >
              <NativeSelectOption value="retrieval">{text('retrievalMode')}</NativeSelectOption>
              <NativeSelectOption value="answer">{text('answerMode')}</NativeSelectOption>
            </NativeSelect>
          </Field>
          {mode === 'answer' && !definition && <p>{text('needJudgeConfiguration')}</p>}
          {mode === 'retrieval' && <p className="text-xs text-muted-foreground">{text('retrievalBudgetHelp')}</p>}
          {mode === 'answer' && (
            <>
              <div data-testid="evaluation-generation-preflight" data-state={preflight} className="flex flex-col gap-2" aria-live="polite">
                <p className="text-sm">{text('chatRequirement')}</p>
                {chat?.providerId && chat.model && (
                  <p className="break-all text-xs">
                    {text('currentChatTarget')}: {chat.providerId} · {chat.model}
                  </p>
                )}
                <p role="status">{text(`chatPreflight_${preflight}`)}</p>
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    data-testid="evaluation-use-chat-target"
                    disabled={!chat?.providerId || !chat.model}
                    onClick={() => {
                      if (chat?.providerId && chat.model) update({ target: { providerId: chat.providerId, model: chat.model } })
                    }}
                  >
                    {text('useChatTarget')}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    data-testid="evaluation-open-ai-settings"
                    onClick={() => {
                      void useApp.getState().openSettings('ai')
                    }}
                  >
                    {text('openAiSettings')}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    data-testid="evaluation-refresh-chat-settings"
                    disabled={settings.isFetching}
                    onClick={() => {
                      void settings.refetch()
                    }}
                  >
                    {text('refreshChatSettings')}
                  </Button>
                </div>
              </div>
              <Field>
                <FieldLabel>{text('generationTarget')}</FieldLabel>
                <ModelPicker value={value.target} onChange={(target) => update({ target })} />
              </Field>
              <Field>
                <FieldLabel htmlFor="evaluation-generation-effort">{text('effort')}</FieldLabel>
                <EvaluationEffortSelect id="evaluation-generation-effort" selection={selection} onChange={(effort) => update({ effort })} />
              </Field>
            </>
          )}
          <Field>
            <FieldLabel htmlFor="evaluation-repetitions">{text('repetitions')}</FieldLabel>
            <Input
              id="evaluation-repetitions"
              type="number"
              min="1"
              max="1000"
              step="1"
              value={value.repetitions}
              onChange={(event) => update({ repetitions: event.target.value })}
            />
          </Field>
          <EvaluationBudgetFields label={text('totalBudget')} value={value.budget} onChange={(budget) => update({ budget })} />
        </fieldset>
        {(budgetError || fault) && (
          <Alert variant="destructive">
            <AlertDescription>{fault ?? budgetError}</AlertDescription>
          </Alert>
        )}
        {action.busy && <Spinner />}
        {!job && (
          <Button
            className="self-start"
            data-testid="evaluation-run-preview"
            disabled={!parsed.success || action.busy || !modeReady}
            onClick={prepare}
          >
            {text('preview')}
          </Button>
        )}
        {visible && (
          <section className="flex min-w-0 flex-col gap-2 rounded-md border p-3" data-testid="evaluation-run-quote">
            <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 text-sm">
              <dt>{text('denominator')}</dt>
              <dd data-testid="evaluation-preview-denominator">{visible.value.evaluation!.matrix.frozenN}</dd>
              <dt>{text('configurations')}</dt>
              <dd>{visible.value.evaluation!.matrix.configurationCount}</dd>
              <dt>{text('estimatedCost')}</dt>
              <dd data-testid="evaluation-preview-cost">
                {visible.value.cost.state === 'known' ? `${visible.value.cost.value} ${visible.value.cost.unit ?? 'USD'}` : text('unknown')}
              </dd>
            </dl>
            {visible.value.evaluation?.sendsQueriesToCloudEmbedding && <p className="text-sm">{text('cloudEmbeddingScope')}</p>}
            <p className="text-xs">
              {text('expiry')}: {new Date(visible.value.expiresAt).toLocaleString()}
            </p>
            <p className="text-sm text-muted">{text(mode === 'answer' ? 'formalCalibrationHelp' : 'retrievalHelp')}</p>
            {visible.value.expiresAt <= now && <p role="status">{text('expired')}</p>}
            {visible.value.unprocessed.map((item, index) => (
              <p key={index}>{item.reasonCode}</p>
            ))}
            {visible.value.requiredCapabilities
              .filter((capability) => capability.state !== 'available')
              .map((capability) => (
                <p key={capability.id}>{capability.reasonCode ?? capability.state}</p>
              ))}
            <div className="flex gap-2">
              <Button data-testid="evaluation-run-confirm" disabled={action.busy || !confirmable} onClick={confirm}>
                {text('confirm')}
              </Button>
              <Button variant="secondary" disabled={action.busy} onClick={() => setPending(null)}>
                {text('cancel')}
              </Button>
            </div>
          </section>
        )}
        {job && (
          <>
            <EvaluationJobProgress vaultId={vaultId} jobId={job.handle.jobId} evalPlanId={job.evalPlanId} onRun={onRun} />
            <Button
              variant="outline"
              className="self-start"
              data-testid="evaluation-run-new"
              disabled={action.busy}
              onClick={() => {
                if (!current()) return
                const jobs = { ...healthLocation.getSnapshot().session.evaluationRunJobs }
                delete jobs[key]
                healthLocation.updateSession({ evaluationRunJobs: jobs })
                record(null)
                setPending(null)
              }}
            >
              {text('anotherRun')}
            </Button>
            <p className="text-xs text-muted-foreground">{text('anotherRunHelp')}</p>
          </>
        )}
      </CardContent>
    </Card>
  )
}
