import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { WorkPreview } from '@shared/knowledgeHealth'
import { Button } from '@/components/ui/shadcn-button'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { settingsTransition } from '@/lib/settingsTransition'
import { healthLocation } from './location'
import { currentGateOwner, gateOwnerKey } from './gateOwner'
import { useParsingAction } from './parsingQueries'
import { useHealthText } from './useHealthText'
import { EvaluationJobProgress } from './EvaluationJobProgress'

const sha = /^[a-f0-9]{64}$/
function matches(preview: WorkPreview, vaultId: string, evalPlanId: string) {
  const evaluation = preview.evaluation,
    scoring = evaluation?.scoring
  return (
    preview.vaultId === vaultId &&
    preview.work.type === 'evaluate' &&
    preview.work.plan.type === 'score_existing' &&
    preview.work.plan.evalPlanId === evalPlanId &&
    evaluation?.plan.id === evalPlanId &&
    scoring?.mode === 'score_existing' &&
    sha.test(scoring.generationPipelineHash) &&
    sha.test(scoring.scoringPipelineHash) &&
    sha.test(scoring.controlHash) &&
    Number.isSafeInteger(scoring.existingExecutionN) &&
    scoring.existingExecutionN > 0 &&
    scoring.existingExecutionN === evaluation.matrix.frozenN &&
    Number.isSafeInteger(scoring.pendingScoringN) &&
    scoring.pendingScoringN > 0 &&
    scoring.pendingScoringN <= scoring.existingExecutionN &&
    preview.budgetScope === 'evaluation_judge' &&
    preview.budget.currency === 'USD'
  )
}

/** Main chooses the immutable executions and authorizes every judge send.
 * This surface supplies only a plan selector and confirms the returned quote. */
export function EvaluationScoringPanel({
  vaultId,
  evalPlanId,
  disabled = false,
  suspended = false,
  onRun
}: {
  vaultId: string
  evalPlanId: string
  disabled?: boolean
  suspended?: boolean
  onRun?(evalRunId: string): void
}) {
  const text = useHealthText('evaluationRun'),
    guardText = useRef(text),
    health = useSyncExternalStore(healthLocation.subscribe, healthLocation.getSnapshot),
    owner = gateOwnerKey(),
    binding = JSON.stringify([owner, vaultId, evalPlanId]),
    key = JSON.stringify([vaultId, 'score_existing', evalPlanId]),
    action = useParsingAction(),
    live = useRef(true),
    generation = useRef(0),
    currentBinding = useRef(binding),
    confirmationSent = useRef(false),
    flight = useRef<Promise<void> | null>(null),
    [pending, setPending] = useState<{ binding: string; value: WorkPreview; idempotencyKey: string; submitted: boolean } | null>(null),
    [fault, setFault] = useState<string | null>(null),
    [now, setNow] = useState(Date.now),
    visible = pending?.binding === binding ? pending : null,
    job = health.session.evaluationRunJobs[key],
    jobBusy = !!job && ['queued', 'running', 'paused'].includes(job.handle.status)
  currentBinding.current = binding
  guardText.current = text
  const current = () => live.current && currentBinding.current === binding && currentGateOwner(owner, vaultId)
  useEffect(() => {
    live.current = true
    const settle = async () => {
      await flight.current
      if (confirmationSent.current) throw new Error(guardText.current('scoringResolveBeforeLeave'))
    }
    const stop = settingsTransition.register('evaluation-scoring:' + binding, {
      dirty: () => !!flight.current || confirmationSent.current,
      flush: settle,
      discard: settle
    })
    const changed = window.jiweiEvents.on('knowledgeHealth:changed', () => {
      // An unknown confirmation keeps its original key. A fresh preview would
      // lose the only durable Main lookup for that possibly committed request.
      if (confirmationSent.current) return
      generation.current++
      setPending(null)
    })
    return () => {
      live.current = false
      confirmationSent.current = false
      stop()
      changed()
    }
  }, [binding])
  useEffect(() => {
    if (!visible) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [visible])
  const track = (run: () => Promise<void>) => {
    if (flight.current) return
    const task = Promise.resolve()
      .then(run)
      .catch(() => {
        if (current()) setFault('INTERNAL')
      })
      .finally(() => {
        if (flight.current === task) flight.current = null
      })
    flight.current = task
  }
  const prepare = () =>
    track(async () => {
      if (!current() || disabled || suspended || jobBusy || visible?.submitted) return
      const version = ++generation.current
      confirmationSent.current = false
      setPending(null)
      setFault(null)
      const preview = await action.run(() =>
        window.jiwei.knowledgeHealth.previewWork({ type: 'evaluate', plan: { type: 'score_existing', evalPlanId } })
      )
      if (!preview || !current() || version !== generation.current) return
      if (!matches(preview, vaultId, evalPlanId)) {
        setFault('STALE_INPUT')
        return
      }
      setNow(Date.now())
      setPending({ binding, value: preview, idempotencyKey: crypto.randomUUID(), submitted: false })
    })
  const quoted =
      !!visible &&
      visible.value.budgetState === 'within' &&
      visible.value.cost.state === 'known' &&
      Number.isFinite(visible.value.cost.value) &&
      visible.value.cost.value! >= 0 &&
      visible.value.cost.value! <= visible.value.budget.maxCost &&
      visible.value.requiredCapabilities.every((capability) => capability.state === 'available') &&
      !visible.value.unprocessed.length,
    confirmable =
      current() && !suspended && !!visible && (visible.submitted || (!disabled && !jobBusy && quoted && visible.value.expiresAt > now))
  const confirm = () =>
    track(async () => {
      if (!visible || !confirmable || !current()) return
      if (!visible.submitted && visible.value.expiresAt <= Date.now()) return
      setFault(null)
      confirmationSent.current = true
      setPending({ ...visible, submitted: true })
      let notApplied = false
      const handle = await action.run(async () => {
        const result = await window.jiwei.knowledgeHealth.confirmWork({
          previewToken: visible.value.previewToken,
          idempotencyKey: visible.idempotencyKey
        })
        notApplied = !result.ok && result.error.code === 'CONFIRMATION_NOT_APPLIED'
        return result
      })
      if (!current()) return
      if (!handle) {
        if (notApplied) {
          confirmationSent.current = false
          setPending(null)
          setFault(guardText.current('scoringRejected'))
        }
        return
      }
      if (handle.vaultId !== vaultId) {
        setFault('WRONG_VAULT')
        return
      }
      healthLocation.updateSession({
        evaluationRunJobs: {
          ...healthLocation.getSnapshot().session.evaluationRunJobs,
          [key]: { handle, evalPlanId }
        }
      })
      confirmationSent.current = false
      setPending(null)
    })
  const scoring = visible?.value.evaluation?.scoring
  if (suspended) return null
  return (
    <section className="flex min-w-0 flex-col gap-3 rounded-md border p-3" data-testid="evaluation-scoring-panel">
      <h4>{text('scoringTitle')}</h4>
      <p className="text-sm text-muted-foreground">{text('scoringHelp')}</p>
      <Button
        variant="outline"
        className="self-start"
        data-testid="evaluation-scoring-prepare"
        disabled={disabled || !current() || action.busy || jobBusy || !!visible?.submitted}
        onClick={prepare}
      >
        {text('scoringPrepare')}
      </Button>
      {(fault || action.error) && (
        <Alert variant="destructive">
          <AlertDescription>{fault ?? action.error}</AlertDescription>
        </Alert>
      )}
      {visible && scoring && (
        <div className="flex min-w-0 flex-col gap-3" data-testid="evaluation-scoring-preview">
          <p>
            {text('scoringExisting')}: {scoring.existingExecutionN} · {text('scoringPending')}: {scoring.pendingScoringN}
          </p>
          <p>{text('scoringScope')}</p>
          <p>
            {text('scoringCost')}: {visible.value.cost.state === 'known' ? `${visible.value.cost.value} USD` : text('scoringUnknownCost')}
          </p>
          <p>
            {text('scoringLimit')}: {visible.value.budget.maxCost} USD · {visible.value.budget.maxModelCalls} {text('scoringCalls')}
          </p>
          <details>
            <summary>{text('scoringVersions')}</summary>
            <p className="break-all text-xs">
              {text('scoringGenerationBuild')}: {scoring.generationPipelineHash}
            </p>
            <p className="break-all text-xs">
              {text('scoringCurrentBuild')}: {scoring.scoringPipelineHash}
            </p>
          </details>
          {visible.value.requiredCapabilities
            .filter((value) => value.state !== 'available')
            .map((value) => (
              <p key={value.kind + ':' + value.id}>{value.reasonCode ?? value.state}</p>
            ))}
          {!visible.submitted && visible.value.expiresAt <= now && <p role="status">{text('scoringExpired')}</p>}
          {visible.submitted && <p role="status">{text('scoringRecheckHelp')}</p>}
          <div className="flex flex-wrap gap-2">
            <Button data-testid="evaluation-scoring-confirm" disabled={action.busy || !confirmable} onClick={confirm}>
              {text(visible.submitted ? 'scoringConfirmRetry' : 'scoringConfirm')}
            </Button>
            <Button
              variant="ghost"
              disabled={action.busy || visible.submitted}
              onClick={() => {
                generation.current++
                setPending(null)
              }}
            >
              {text('scoringCancel')}
            </Button>
          </div>
        </div>
      )}
      {job && current() && (
        <EvaluationJobProgress
          key={job.handle.jobId}
          vaultId={vaultId}
          jobId={job.handle.jobId}
          evalPlanId={evalPlanId}
          onRun={onRun}
          onStatus={(status) => {
            if (!current() || status.jobId !== job.handle.jobId || status.status === job.handle.status) return
            const stored = healthLocation.getSnapshot().session.evaluationRunJobs[key]
            if (stored?.handle.jobId === status.jobId)
              healthLocation.updateSession({
                evaluationRunJobs: {
                  ...healthLocation.getSnapshot().session.evaluationRunJobs,
                  [key]: { ...stored, handle: { ...stored.handle, status: status.status } }
                }
              })
          }}
        />
      )}
    </section>
  )
}
