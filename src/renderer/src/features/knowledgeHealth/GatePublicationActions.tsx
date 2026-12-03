import { useEffect, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import type { GateContext, PublicationPreview, PublicationResult, RejectionPreview, RejectionResult } from '@shared/knowledgeHealth'
import { Button } from '@/components/ui/shadcn-button'
import { Card, CardHeader, CardTitle, CardContent } from '@/components/ui/card'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Spinner } from '@/components/ui/spinner'
import { healthLocation } from './location'
import { useParsingAction } from './parsingQueries'
import { currentGateOwner, gateOwnerKey } from './gateOwner'
import { useHealthText } from './useHealthText'
import { GateDecisionView } from './GateDecisionView'
import { TechnicalDetails } from './TechnicalDetails'

type Pending = { owner: string; key: string } & (
  { kind: 'publish' | 'rollback'; preview: PublicationPreview } | { kind: 'reject'; preview: RejectionPreview }
)
type Receipt = { owner: string } & ({ kind: 'publish' | 'rollback'; value: PublicationResult } | { kind: 'reject'; value: RejectionResult })
const ready = new Set(['candidate_ready', 'evaluating', 'gate_passed', 'gate_blocked', 'unconfigured'])
const rejectable = new Set([...ready, 'building', 'failed', 'canceled'])
export function GatePublicationActions({
  context,
  onChanged,
  disabled = false
}: {
  context: GateContext
  onChanged?: () => void
  disabled?: boolean
}) {
  const { t } = useTranslation()
  const text = useHealthText('gate'),
    action = useParsingAction(),
    health = useSyncExternalStore(healthLocation.subscribe, healthLocation.getSnapshot),
    owner = gateOwnerKey(),
    [pending, setPending] = useState<Pending | null>(null),
    [receipt, setReceipt] = useState<Receipt | null>(null),
    [fault, setFault] = useState<string | null>(null),
    [now, setNow] = useState(Date.now())
  const advanced = health.prefs.mode === 'advanced',
    current = () => currentGateOwner(owner, context.vaultId),
    visible = pending?.owner === owner ? pending : null,
    recorded = receipt?.owner === owner ? receipt : null,
    allowed = !disabled && health.vaultId === context.vaultId && health.session.scope.type === 'current',
    active = context.active,
    publishable =
      allowed &&
      !!active &&
      context.candidate.purpose === 'health_correction' &&
      ready.has(context.candidate.state) &&
      context.candidate.manifestId !== active.manifestId,
    rollbackable = allowed && !!active && context.candidate.state === 'superseded',
    canReject =
      allowed &&
      !!active &&
      context.candidate.purpose === 'health_correction' &&
      rejectable.has(context.candidate.state) &&
      context.candidate.manifestId !== active.manifestId
  useEffect(() => {
    const invalidated = () => {
        setPending(null)
        setReceipt(null)
        setFault(null)
      },
      changed = () => setPending(null)
    const off = [window.jiweiEvents.on('knowledge:invalidated', invalidated), window.jiweiEvents.on('knowledgeHealth:changed', changed)]
    return () => off.forEach((stop) => stop())
  }, [])
  useEffect(() => {
    if (!visible) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [visible])
  const preview = async (kind: 'publish' | 'rollback' | 'reject') => {
    if (!current() || action.busy || !active || (kind === 'publish' ? !publishable : kind === 'rollback' ? !rollbackable : !canReject))
      return
    setPending(null)
    setReceipt(null)
    setFault(null)
    if (kind === 'reject') {
      const result = await action.run(() =>
        window.jiwei.knowledgeHealth.previewRejection({
          vaultId: context.vaultId,
          candidateManifestId: context.candidate.manifestId,
          expectedCandidateVersion: context.candidate.version
        })
      )
      if (!result || !current()) return
      if (
        result.vaultId !== context.vaultId ||
        result.candidateManifestId !== context.candidate.manifestId ||
        result.expectedCandidateVersion !== context.candidate.version
      ) {
        setFault('STALE_INPUT')
        return
      }
      setNow(Date.now())
      setPending({ owner, key: crypto.randomUUID(), kind, preview: result })
    } else {
      const result = await action.run(() =>
        window.jiwei.knowledgeHealth.previewPublication({
          vaultId: context.vaultId,
          target:
            kind === 'publish'
              ? { type: 'candidate', candidateManifestId: context.candidate.manifestId }
              : { type: 'rollback', rollbackToManifestId: context.candidate.manifestId },
          expectedActiveSequence: active.sequence
        })
      )
      if (!result || !current()) return
      if (
        result.vaultId !== context.vaultId ||
        result.toManifestId !== context.candidate.manifestId ||
        result.fromManifestId !== active.manifestId ||
        result.expectedActiveSequence !== active.sequence ||
        result.action !== kind
      ) {
        setFault('STALE_INPUT')
        return
      }
      setNow(Date.now())
      setPending({ owner, key: crypto.randomUUID(), kind, preview: result })
    }
  }
  const confirmable =
    !disabled &&
    !!visible &&
    visible.preview.expiresAt > now &&
    (visible.kind === 'reject' ||
      (visible.preview.integrity === 'complete' &&
        (visible.kind === 'rollback'
          ? visible.preview.rollbackEligibility?.state === 'eligible'
          : visible.preview.gate.decision === 'pass')))
  const confirm = async () => {
    if (!visible || !current() || action.busy || !confirmable) return
    const selected = visible,
      request = { previewToken: selected.preview.previewToken, idempotencyKey: selected.key }
    if (selected.kind === 'reject') {
      const result = await action.run(() => window.jiwei.knowledgeHealth.confirmRejection(request))
      if (!result || !current()) return
      if (result.candidateId !== context.candidate.manifestId) {
        setFault('STALE_INPUT')
        return
      }
      setReceipt({ owner, kind: 'reject', value: result })
    } else {
      const result = await action.run(() => window.jiwei.knowledgeHealth.confirmPublication(request))
      if (!result || !current()) return
      if (result.toManifestId !== selected.preview.toManifestId || result.fromManifestId !== selected.preview.fromManifestId) {
        setFault('STALE_INPUT')
        return
      }
      setReceipt({ owner, kind: selected.kind, value: result })
    }
    setPending(null)
    onChanged?.()
  }
  return (
    <Card data-testid="gate-publication-actions">
      <CardHeader>
        <CardTitle>{text('title')}</CardTitle>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-3">
        {!active && (
          <Alert>
            <AlertDescription>{text('noActive')}</AlertDescription>
          </Alert>
        )}
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            data-testid="gate-preview-publish"
            disabled={!publishable || action.busy}
            onClick={() => void preview('publish')}
          >
            {text('previewPublish')}
          </Button>
          {context.candidate.state === 'superseded' && (
            <Button
              variant="outline"
              data-testid="gate-preview-rollback"
              disabled={!rollbackable || action.busy}
              onClick={() => void preview('rollback')}
            >
              {text('previewRollback')}
            </Button>
          )}
          <Button
            variant="outline"
            data-testid="gate-preview-reject"
            disabled={!canReject || action.busy}
            onClick={() => void preview('reject')}
          >
            {text('previewReject')}
          </Button>
        </div>
        {action.busy && <Spinner aria-label={text('loading')} />}
        {(action.error || fault) && (
          <Alert variant="destructive">
            <AlertDescription>
              <p>{text(fault ? 'previewChanged' : 'actionFailed')}</p>
              {advanced && <TechnicalDetails>{fault ?? action.error}</TechnicalDetails>}
            </AlertDescription>
          </Alert>
        )}
        {visible && (
          <section className="flex min-w-0 flex-col gap-3 rounded-md border p-3" data-testid="gate-action-preview">
            <p className="text-xs">
              {text('expires')}: {new Date(visible.preview.expiresAt).toLocaleString()}
            </p>
            {visible.preview.expiresAt <= now && <p role="status">{text('expired')}</p>}
            {visible.kind === 'reject' ? (
              <>
                <p>
                  {text('jobsToCancel')} · {visible.preview.jobsToCancel.length}
                </p>
                {advanced && visible.preview.jobsToCancel.length > 0 && (
                  <TechnicalDetails>
                    <ul>
                      {visible.preview.jobsToCancel.map((id) => (
                        <li key={id}>{id}</li>
                      ))}
                    </ul>
                  </TechnicalDetails>
                )}
                <p>{text('retained')}</p>
                <ul>
                  {visible.preview.retainedPins.map((pin) => (
                    <li key={pin.kind}>
                      {text(pin.kind)} · {pin.count}
                    </li>
                  ))}
                </ul>
                <p>
                  {text('releasable')}: {visible.preview.releasablePins}
                </p>
              </>
            ) : (
              <>
                <GateDecisionView decision={visible.preview.gate} advanced={advanced} />
                {visible.kind === 'rollback' && (
                  <Alert>
                    <AlertDescription>
                      <p>{text('rollbackHelp')}</p>
                      <Badge variant="secondary">{text(visible.preview.rollbackEligibility?.state ?? 'unknown')}</Badge>
                      <ul>
                        {visible.preview.rollbackEligibility?.reasons.map((reason) => (
                          <li key={reason}>
                            {t(`knowledgeHealth.gateReasons.${reason}`, { defaultValue: t('knowledgeHealth.gateReasonReview') })}
                          </li>
                        ))}
                      </ul>
                      {advanced && visible.preview.rollbackEligibility?.reasons.length ? (
                        <TechnicalDetails>
                          <ul>
                            {visible.preview.rollbackEligibility.reasons.map((reason) => (
                              <li key={reason}>{reason}</li>
                            ))}
                            {visible.preview.rollbackEligibility.conflictingJobIds.map((id) => (
                              <li key={id}>{id}</li>
                            ))}
                          </ul>
                        </TechnicalDetails>
                      ) : null}
                    </AlertDescription>
                  </Alert>
                )}
                <section>
                  <h4>{text('impact')}</h4>
                  <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 text-sm">
                    <dt>{text('sources')}</dt>
                    <dd>{visible.preview.impact.sourceRefs.length}</dd>
                    <dt>{text('units')}</dt>
                    <dd>{visible.preview.impact.semanticUnitIds.length}</dd>
                    <dt>{text('cases')}</dt>
                    <dd data-testid="gate-impact-cases">
                      {visible.preview.impact.caseCount?.state === 'known' ? visible.preview.impact.caseCount.value : text('unknown')}
                    </dd>
                    <dt>{text('citations')}</dt>
                    <dd>
                      {visible.preview.impact.citationCount.state === 'known'
                        ? visible.preview.impact.citationCount.value
                        : text('unknown')}
                    </dd>
                  </dl>
                </section>
              </>
            )}
            <div className="flex gap-2">
              <Button data-testid="gate-confirm" disabled={!confirmable || action.busy} onClick={() => void confirm()}>
                {text('confirm')}
              </Button>
              <Button variant="secondary" disabled={action.busy} onClick={() => setPending(null)}>
                {text('close')}
              </Button>
            </div>
          </section>
        )}
        {recorded &&
          (recorded.kind === 'reject' ? (
            <section data-testid="gate-rejection-receipt" data-state={recorded.value.state}>
              <p>{text(recorded.value.state)}</p>
              <p>{text(recorded.value.cleanup)}</p>
              <p>
                {text('retained')}: {recorded.value.retainedPinCount}
              </p>
              {advanced && (
                <TechnicalDetails>
                  <p>
                    {text('audit')} · {recorded.value.auditId}
                  </p>
                  <p>
                    {text('active')} · {recorded.value.activeManifestId}
                  </p>
                </TechnicalDetails>
              )}
            </section>
          ) : (
            <section data-testid="gate-publication-receipt">
              <p>{text(recorded.kind === 'rollback' ? 'rollbackRecorded' : 'publicationRecorded')}</p>
              {advanced && (
                <TechnicalDetails>
                  <p>
                    {recorded.value.fromManifestId} → {recorded.value.toManifestId}
                  </p>
                  <p>
                    {text('sequence')} · {recorded.value.sequence}
                  </p>
                  <p>
                    {text('audit')} · {recorded.value.auditId}
                  </p>
                </TechnicalDetails>
              )}
            </section>
          ))}
      </CardContent>
    </Card>
  )
}
