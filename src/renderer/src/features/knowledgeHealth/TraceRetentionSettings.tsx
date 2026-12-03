import { useEffect, useState, useSyncExternalStore } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useHealthText } from './useHealthText'
import type { TraceRetentionPolicy, TraceRetentionPolicyView } from '@shared/knowledgeTraceRetention'
import { Button } from '@/components/ui/shadcn-button'
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { healthLocation } from './location'
import { currentGovernanceOwner } from './governanceOwner'
import { healthRequest, HealthRequestError } from './queries'
import { useParsingAction } from './parsingQueries'

/** Opening this control is read-only. The user's separate confirmation is the
 * only route to the producer's existing policy/cleanup operation. */
export function TraceRetentionSettings({ vaultId }: { vaultId: string }) {
  const health = useSyncExternalStore(healthLocation.subscribe, healthLocation.getSnapshot),
    [open, setOpen] = useState(false),
    [epoch, setEpoch] = useState(0),
    t = useHealthText('traceRetention'),
    owner = JSON.stringify([health.vaultId, health.authorityGeneration, health.session.scope])
  useEffect(() => window.jiweiEvents.on('knowledge:invalidated', () => setEpoch((value) => value + 1)), [])
  return (
    <>
      <Button
        variant="outline"
        className="self-start"
        data-testid="trace-retention-open"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        {t('title')}
      </Button>
      {open &&
        (currentGovernanceOwner(owner, vaultId) ? (
          <OwnedTraceRetention key={JSON.stringify([owner, epoch])} vaultId={vaultId} owner={owner} />
        ) : (
          <Alert>
            <AlertDescription>{t('switchVault')}</AlertDescription>
          </Alert>
        ))}
    </>
  )
}
function OwnedTraceRetention({ vaultId, owner }: { vaultId: string; owner: string }) {
  const t = useHealthText('traceRetention'),
    action = useParsingAction(),
    [pending, setPending] = useState<{ original: TraceRetentionPolicyView; policy: TraceRetentionPolicy } | null>(null),
    [fault, setFault] = useState<string | null>(null),
    current = () => currentGovernanceOwner(owner, vaultId),
    query = useQuery({
      queryKey: ['knowledgeHealth', vaultId, 'trace-retention-policy', owner],
      queryFn: ({ signal }) =>
        healthRequest(signal, () => {
          if (!current()) throw new HealthRequestError('RESTRICTED')
          return window.jiwei.knowledgeHealth.readTraceRetentionPolicy({ vaultId })
        }),
      gcTime: 0,
      staleTime: 0,
      retry: false
    }),
    view = !query.error && query.data?.vaultId === vaultId ? query.data : null,
    readFault = query.error?.message ?? (query.data && query.data.vaultId !== vaultId ? 'WRONG_VAULT' : null),
    visible = pending && view?.policyHash === pending.original.policyHash ? pending : null
  useEffect(() => {
    if (readFault || (pending && view && view.policyHash !== pending.original.policyHash)) setPending(null)
  }, [readFault, pending, view])
  const confirm = async () => {
    if (!visible || !current() || action.busy || query.isFetching) return
    setFault(null)
    const result = await action.run(() =>
      window.jiwei.knowledgeHealth.setTraceRetentionPolicy({
        vaultId,
        policy: visible.policy,
        expectedPolicyHash: visible.original.policyHash,
        confirmation: 'apply_retention_and_cleanup'
      })
    )
    if (!result || !current()) return
    setPending(null)
    if (result.vaultId !== vaultId || JSON.stringify(result.policy) !== JSON.stringify(visible.policy)) {
      setFault('STALE_INPUT')
      return
    }
    // The producer normally invalidates the owner after commit. Refetch also
    // handles a window whose notification was interrupted after a real commit.
    void query.refetch()
  }
  return (
    <Card data-testid="trace-retention-settings">
      <CardHeader>
        <CardTitle>{t('diagnosticRecordRetention')}</CardTitle>
        <CardDescription>{t('controlRetrievalReexecutionAndEvaluation')}</CardDescription>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col items-start gap-3">
        <Button
          variant="secondary"
          data-testid="trace-retention-refresh"
          disabled={action.busy}
          onClick={() => {
            setPending(null)
            setFault(null)
            void query.refetch()
          }}
        >
          {t('refreshActualPolicy')}
        </Button>
        {(query.isFetching || action.busy) && <p role="status">{t('checkingRetentionPolicy')}</p>}
        {(readFault || fault || action.error) && (
          <Alert variant="destructive">
            <AlertDescription>{readFault ?? fault ?? action.error}</AlertDescription>
          </Alert>
        )}
        {view && (
          <>
            <p role="status" data-testid="trace-retention-policy" data-enabled={String(view.policy.enabled)}>
              {t('actualCurrentPolicy')}: {view.policy.enabled ? t('enabled') : t('disabled')}
            </p>
            <p className="text-sm">
              {t('retentionLimits')}: {view.policy.maxAgeDays} {t('days')} · {view.policy.maxRecords} {t('records')} ·{' '}
              {view.policy.maxBytes.toLocaleString()} {t('bytes')}
            </p>
            <Button
              variant="outline"
              data-testid="trace-retention-prepare"
              disabled={action.busy || query.isFetching}
              onClick={() => {
                if (current()) {
                  setFault(null)
                  setPending({ original: view, policy: { ...view.policy, enabled: !view.policy.enabled } })
                }
              }}
            >
              {view.policy.enabled ? t('prepareToDisableAndClear') : t('prepareToEnableDiagnosticRetention')}
            </Button>
          </>
        )}
        {visible && (
          <section data-testid="trace-retention-confirmation" className="space-y-2 rounded-lg border p-3">
            <h4 className="font-medium">{visible.policy.enabled ? t('confirmEnablingRetention') : t('confirmDisablingAndClearing')}</h4>
            {visible.policy.enabled ? (
              <p>{t('futureAuthorizedRecordsWillBe')}</p>
            ) : (
              <>
                <p>{t('disablingStopsCollectionAndImmediately')}</p>
                <p>{t('dependentEvidenceHumanReviewsFollow')}</p>
                <p>{t('clearedBodiesCannotBeRestored')}</p>
              </>
            )}
            <div className="flex flex-wrap gap-2">
              <Button
                variant={visible.policy.enabled ? 'default' : 'destructive'}
                data-testid="trace-retention-confirm"
                disabled={action.busy || query.isFetching}
                onClick={() => void confirm()}
              >
                {visible.policy.enabled ? t('confirmEnable') : t('confirmDisableAndClearExisting')}
              </Button>
              <Button variant="secondary" data-testid="trace-retention-cancel" disabled={action.busy} onClick={() => setPending(null)}>
                {t('cancel')}
              </Button>
            </div>
          </section>
        )}
      </CardContent>
    </Card>
  )
}
