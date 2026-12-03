import { useEffect, useSyncExternalStore } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { EvaluationJobStatus, HealthResult } from '@shared/knowledgeHealth'
import { Button } from '@/components/ui/shadcn-button'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Spinner } from '@/components/ui/spinner'
import { healthRequest, HealthRequestError } from './queries'
import { currentGateOwner, gateOwnerKey } from './gateOwner'
import { useHealthText } from './useHealthText'
import { useParsingAction } from './parsingQueries'
import { healthLocation } from './location'
import { TechnicalDetails } from './TechnicalDetails'

/** Only a real task response can disclose its evaluation run. Reading status
 * does not retry generation, re-score a cell or infer a passing gate. */
export function EvaluationJobProgress({
  vaultId,
  jobId,
  evalPlanId,
  onRun,
  onStatus
}: {
  vaultId: string
  jobId: string
  evalPlanId: string
  onRun?(runId: string): void
  onStatus?(status: EvaluationJobStatus): void
}) {
  const text = useHealthText('evaluationRun'),
    reasonText = useHealthText('evaluationReasons', 'needsReview'),
    advanced = useSyncExternalStore(healthLocation.subscribe, healthLocation.getSnapshot).prefs.mode === 'advanced',
    owner = gateOwnerKey(),
    action = useParsingAction(),
    query = useQuery({
      queryKey: ['knowledgeHealth', vaultId, 'evaluation-job', owner, jobId, evalPlanId],
      queryFn: ({ signal }) =>
        healthRequest(signal, async (): Promise<HealthResult<EvaluationJobStatus>> => {
          const result = await window.jiwei.knowledgeHealth.workStatus({ vaultId, jobId })
          if (!result.ok) return result
          if (
            !('kind' in result.data) ||
            result.data.kind !== 'evaluate' ||
            result.data.jobId !== jobId ||
            (result.data.evalPlanId !== null && result.data.evalPlanId !== evalPlanId)
          )
            throw new HealthRequestError('STALE_INPUT')
          return { ok: true, data: result.data }
        }),
      retry: false,
      gcTime: 0,
      staleTime: 0,
      refetchInterval: (value) => (value.state.data && ['queued', 'running'].includes(value.state.data.status) ? 1000 : false)
    }),
    data = !query.error && currentGateOwner(owner, vaultId) ? query.data : undefined,
    reasons = [...new Set(data?.reasonCodes.map((code) => reasonText(code)))],
    refetch = query.refetch
  useEffect(
    () =>
      window.jiweiEvents.on('knowledgeHealth:changed', () => {
        if (currentGateOwner(owner, vaultId)) void refetch()
      }),
    [owner, vaultId, refetch]
  )
  useEffect(() => {
    if (data && onStatus && currentGateOwner(owner, vaultId)) onStatus(data)
  }, [data, onStatus, owner, vaultId])
  const task = async (kind: EvaluationJobStatus['allowedActions'][number]) => {
    if (!data?.allowedActions.includes(kind) || !currentGateOwner(owner, vaultId) || action.busy) return
    const result = await action.run(() => window.jiwei.knowledgeHealth.taskAction({ vaultId, jobId, action: kind }))
    if (result && result.jobId === jobId && result.action === kind && currentGateOwner(owner, vaultId)) await refetch()
  }
  return (
    <section
      className="flex min-w-0 flex-col items-start gap-2 rounded-md border p-3"
      data-testid="evaluation-job-status"
      aria-label={text('job')}
    >
      {query.isFetching && <Spinner aria-label={text('loading')} />}
      {query.error && (
        <Alert variant="destructive">
          <AlertDescription>
            <p>{text('statusReadFailed')}</p>
            {advanced && <TechnicalDetails>{query.error.message}</TechnicalDetails>}
          </AlertDescription>
        </Alert>
      )}
      {data && (
        <>
          <p role="status">{text(data.status)}</p>
          {reasons.map((reason) => (
            <p key={reason}>{reason}</p>
          ))}
          {advanced && (
            <TechnicalDetails>
              <p>
                {text('job')}: {jobId}
              </p>
              {data.reasonCodes.map((reason) => (
                <p key={reason}>{reason}</p>
              ))}
            </TechnicalDetails>
          )}
          <div className="flex flex-wrap gap-2">
            {data.allowedActions.map((kind) => (
              <Button
                variant="outline"
                key={kind}
                data-testid={`evaluation-job-${kind}`}
                disabled={action.busy || query.isFetching}
                onClick={() => void task(kind)}
              >
                {text(kind === 'cancel' ? 'cancelJob' : kind)}
              </Button>
            ))}
          </div>
          {data.evalRunId && onRun && (
            <Button
              variant="outline"
              data-testid="evaluation-job-open-run"
              onClick={() => {
                if (currentGateOwner(owner, vaultId)) onRun(data.evalRunId!)
              }}
            >
              {text('openRun')}
            </Button>
          )}
        </>
      )}
      {action.error && (
        <Alert variant="destructive">
          <AlertDescription>
            <p>{text('statusActionFailed')}</p>
            {advanced && <TechnicalDetails>{action.error}</TechnicalDetails>}
          </AlertDescription>
        </Alert>
      )}
      <Button variant="secondary" disabled={query.isFetching} onClick={() => void query.refetch()}>
        {text('refresh')}
      </Button>
    </section>
  )
}
