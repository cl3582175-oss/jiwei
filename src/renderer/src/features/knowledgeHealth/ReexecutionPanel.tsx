import { useEffect, useId, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { HealthResult, JobHandle, ReexecutionContext, ReexecutionJobStatus, WorkPreview } from '@shared/knowledgeHealth'
import { Button } from '@/components/ui/shadcn-button'
import { Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter } from '@/components/ui/card'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Field, FieldLabel } from '@/components/ui/field'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { Spinner } from '@/components/ui/spinner'
import { HealthRequestError, healthRequest } from './queries'
import { useParsingAction } from './parsingQueries'
import { useHealthText } from './useHealthText'

export function ReexecutionPanel({
  context,
  disabled = false,
  onOpenRun,
  onJobCreated,
  onJobStatus
}: {
  context: ReexecutionContext | undefined
  disabled?: boolean
  onOpenRun(runId: string): void
  onJobCreated?(job: JobHandle): void
  onJobStatus?(status: ReexecutionJobStatus): void
}) {
  const text = useHealthText('retrieval'),
    modeId = useId(),
    action = useParsingAction(),
    [includeAnswer, setIncludeAnswer] = useState(
      () =>
        context?.state === 'ready' &&
        !!context.request?.includeAnswer &&
        context.answer.state === 'available' &&
        !!context.answer.modelTarget
    ),
    [preview, setPreview] = useState<WorkPreview | null>(null),
    [confirmationKey, setConfirmationKey] = useState<string | null>(null),
    [job, setJob] = useState<JobHandle | null>(null),
    [now, setNow] = useState(Date.now),
    reportedStatus = useRef<string | null>(null)
  useEffect(() => {
    if (!preview) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [preview])
  const status = useQuery({
    queryKey: ['knowledgeHealth', job?.vaultId, 'reexecution-job', job?.jobId],
    queryFn: ({ signal }) =>
      healthRequest(signal, async (): Promise<HealthResult<ReexecutionJobStatus>> => {
        const response = await window.jiwei.knowledgeHealth.workStatus({ vaultId: job!.vaultId, jobId: job!.jobId })
        if (!response.ok) return response
        if ('kind' in response.data) throw new HealthRequestError('UNSUPPORTED')
        if (response.data.jobId !== job!.jobId) throw new HealthRequestError('CONFLICT')
        return { ok: true, data: response.data }
      }),
    enabled: !!job,
    retry: false,
    gcTime: 0,
    staleTime: 0,
    refetchInterval: (query) => (query.state.data && ['queued', 'running'].includes(query.state.data.status) ? 1000 : false)
  })
  useEffect(() => {
    if (!onJobStatus || status.error || !status.data || status.data.jobId !== job?.jobId) return
    const identity = JSON.stringify(status.data)
    if (reportedStatus.current === identity) return
    reportedStatus.current = identity
    onJobStatus(status.data)
  }, [job?.jobId, status.data, status.error, onJobStatus])
  const prepare = async () => {
    if (disabled || action.busy || !context?.request || context.state !== 'ready') return
    const target = includeAnswer && context.answer.state === 'available' ? context.answer.modelTarget : null,
      request = {
        ...context.request,
        includeAnswer,
        configuration: { ...context.request.configuration, ...(target ? { modelTarget: target } : {}) }
      },
      result = await action.run(() => window.jiwei.knowledgeHealth.previewWork(request))
    if (result) {
      setNow(Date.now())
      setConfirmationKey(crypto.randomUUID())
      setPreview(result)
    }
  }
  const confirm = async () => {
    if (disabled || action.busy || !preview || !confirmationKey) return
    const result = await action.run(() =>
      window.jiwei.knowledgeHealth.confirmWork({ previewToken: preview.previewToken, idempotencyKey: confirmationKey })
    )
    if (result) {
      setPreview(null)
      setJob(result)
      onJobCreated?.(result)
    }
  }
  return (
    <Card data-testid="health-reexecution">
      <CardHeader>
        <CardTitle>{text('reexecute')}</CardTitle>
        <CardDescription>{text('reexecuteHelp')}</CardDescription>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-3">
        {(action.error || status.error) && (
          <Alert variant="destructive">
            <AlertDescription>{action.error ?? status.error?.message}</AlertDescription>
          </Alert>
        )}
        {(!context || context.state === 'blocked') && (
          <p role="status">
            {text('reexecutionUnavailable')} {context?.reasonCodes.join(' · ') ?? text('not_collected')}
          </p>
        )}
        {context?.state === 'ready' && context.request && (
          <>
            <p className="break-all">
              {text('currentManifest')}: {context.request.configuration.manifestId}
            </p>
            <Field>
              <FieldLabel htmlFor={modeId}>{text('reexecuteMode')}</FieldLabel>
              <NativeSelect
                id={modeId}
                data-testid="health-reexecution-mode"
                value={includeAnswer ? 'answer' : 'retrieval'}
                disabled={action.busy || !!preview || !!job}
                onChange={(event) => setIncludeAnswer(event.target.value === 'answer')}
              >
                <NativeSelectOption value="retrieval">{text('retrievalOnly')}</NativeSelectOption>
                {context.answer.state === 'available' && context.answer.modelTarget && (
                  <NativeSelectOption value="answer">{text('retrievalAndAnswer')}</NativeSelectOption>
                )}
              </NativeSelect>
            </Field>
            {context.answer.state === 'blocked' && (
              <p>
                {text('answerUnavailable')} {context.answer.reasonCodes.join(' · ')}
              </p>
            )}
            {includeAnswer && context.answer.modelTarget && (
              <p className="break-words">
                {text('model')}: {context.answer.modelTarget.model} · {context.answer.modelTarget.effort}
              </p>
            )}
          </>
        )}
        {preview && (
          <div className="flex flex-col gap-2 rounded-md border p-3" data-testid="health-reexecution-preview">
            <p>
              {text('targets')}: {preview.actualTargets.length}
            </p>
            <p>
              {text(preview.budgetScope === 'generation' ? 'generationBudget' : 'budget')}: {preview.budget.maxTokens} tokens ·{' '}
              {preview.budget.maxModelCalls} {text('modelCalls')}
            </p>
            {preview.budgetScope === 'generation' && <p>{text('generationBudgetHelp')}</p>}
            <p>
              {text('costBound')}: {preview.budget.maxCost} {preview.budget.currency}
            </p>
            <p>
              {text('actualCost')}: {preview.cost.state === 'known' ? preview.cost.value : text('unknown')}
            </p>
            <p>
              {text('expires')}: {new Date(preview.expiresAt).toLocaleString()}
            </p>
            {preview.expiresAt <= now && <p role="status">{text('previewExpired')}</p>}
            <div className="flex flex-wrap gap-2">
              <Button
                data-testid="health-reexecution-confirm"
                disabled={disabled || action.busy || preview.expiresAt <= now || preview.budgetState !== 'within'}
                onClick={() => void confirm()}
              >
                {text('confirmReexecution')}
              </Button>
              <Button variant="secondary" disabled={action.busy} onClick={() => setPreview(null)}>
                {text('cancelPreview')}
              </Button>
            </div>
          </div>
        )}
        {job && (
          <div className="flex flex-col items-start gap-2" data-testid="health-reexecution-status">
            <p role="status">
              {text('execution')}: {text(status.data?.status ?? job.status)}
            </p>
            {!!status.data?.reasonCodes.length && <p>{status.data.reasonCodes.join(' · ')}</p>}
            {status.data?.runId && <Button onClick={() => onOpenRun(status.data!.runId!)}>{text('openNewRun')}</Button>}
            <Button variant="secondary" disabled={status.isFetching} onClick={() => void status.refetch()}>
              {text('refresh')}
            </Button>
            {status.data && ['failed', 'canceled', 'partial'].includes(status.data.status) && !status.data.runId && (
              <Button variant="secondary" onClick={() => setJob(null)}>
                {text('prepareAgain')}
              </Button>
            )}
          </div>
        )}
      </CardContent>
      <CardFooter>
        {!preview && (
          <Button
            data-testid="health-reexecution-preview-button"
            disabled={disabled || action.busy || !!job || context?.state !== 'ready' || !context.request}
            onClick={() => void prepare()}
          >
            {action.busy && <Spinner />}
            {text('previewReexecution')}
          </Button>
        )}
      </CardFooter>
    </Card>
  )
}
