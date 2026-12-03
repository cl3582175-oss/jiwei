import { useEffect, useState, useSyncExternalStore } from 'react'
import {
  GovernanceDetailSchema,
  governanceTargetVault,
  type GovernanceDetail,
  type GovernanceDetailInput,
  type GovernanceTarget
} from '@shared/knowledgeGovernance'
import type { SourceRef } from '@shared/knowledgeHealth'
import { Button } from '@/components/ui/shadcn-button'
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Spinner } from '@/components/ui/spinner'
import { healthLocation } from './location'
import { sourceKey } from './queries'
import { governanceTargetId } from './governanceTargets'
import { GovernanceTargetButton } from './LineageTree'
import { readableSpanPosition, spanPosition } from './DraftPatchValue'
import { useHealthText } from './useHealthText'
import { TechnicalDetails } from './TechnicalDetails'

const identity = (target: GovernanceDetailInput['target']) =>
  JSON.stringify([
    target.type,
    target.vaultId,
    governanceTargetId(target),
    target.type === 'citation' ? [target.scopeType, target.scopeId] : null
  ])
/** Exact retained records. Missing owners and unretained historical sequence
 * values stay unknown; this component does not synthesize revisions or audit. */
export function GovernanceTargetDetails({
  source,
  target,
  advanced = false,
  onOpen,
  onGate,
  onAnswer,
  onClose
}: {
  source: SourceRef
  target: GovernanceDetailInput['target']
  advanced?: boolean
  onOpen(target: GovernanceTarget): void
  onGate?(manifestId: string, evalRunId?: string): void
  onAnswer?(messageId: string): void
  onClose(): void
}) {
  const text = useHealthText('governance'),
    gateText = useHealthText('gate'),
    health = useSyncExternalStore(healthLocation.subscribe, healthLocation.getSnapshot),
    owner = JSON.stringify([health.vaultId, health.authorityGeneration, health.session.scope]),
    [pages, setPages] = useState<(string | undefined)[]>([undefined]),
    [attempt, setAttempt] = useState(0),
    key = JSON.stringify([owner, sourceKey(source), identity(target), pages.at(-1), attempt]),
    [state, setState] = useState<{ key: string; data: GovernanceDetail | null; loading: boolean; error: string | null }>({
      key,
      data: null,
      loading: true,
      error: null
    })
  const currentOwner = () => {
    const value = healthLocation.getSnapshot()
    return JSON.stringify([value.vaultId, value.authorityGeneration, value.session.scope]) === owner
  }
  useEffect(() => {
    let active = true,
      sequence = 0
    const current = () => active && currentOwner(),
      clear = () => {
        sequence++
        setState({ key, data: null, loading: false, error: 'STALE_INPUT' })
      }
    const read = async () => {
      const selected = ++sequence,
        snapshot = healthLocation.getSnapshot(),
        scope = snapshot.session.scope
      if (!current()) return
      setState({ key, data: null, loading: true, error: null })
      if (
        source.vaultId !== snapshot.vaultId ||
        governanceTargetVault(target) !== source.vaultId ||
        !(scope.type === 'current' || (scope.type === 'vault' && scope.vaultId === source.vaultId))
      ) {
        setState({ key, data: null, loading: false, error: 'WRONG_VAULT' })
        return
      }
      try {
        const response = await window.jiwei.knowledgeHealth.governanceDetail({
          ref: source,
          target,
          pageSize: 50,
          ...(pages.at(-1) ? { cursor: pages.at(-1) } : {})
        })
        if (!current() || selected !== sequence) return
        if (!response.ok) {
          setState({ key, data: null, loading: false, error: response.error.code })
          return
        }
        const parsed = GovernanceDetailSchema.safeParse(response.data)
        if (!parsed.success || identity(parsed.data.subject.target as GovernanceDetailInput['target']) !== identity(target)) {
          setState({ key, data: null, loading: false, error: 'STALE_INPUT' })
          return
        }
        setState({ key, data: parsed.data, loading: false, error: null })
      } catch {
        if (current() && selected === sequence) setState({ key, data: null, loading: false, error: 'INTERNAL' })
      }
    }
    const off = (
        [
          'knowledge:invalidated',
          'knowledgeHealth:changed',
          'sources:changed',
          'notes:changed',
          'segments:changed',
          'recording:changed'
        ] as const
      ).map((event) => window.jiweiEvents.on(event, clear)),
      focus = () => void read()
    window.addEventListener('focus', focus)
    void read()
    return () => {
      active = false
      sequence++
      off.forEach((stop) => stop())
      window.removeEventListener('focus', focus)
    }
    // Exact target, source, page and authority own every returned record.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  const view = state.key === key ? state : { key, data: null, loading: true, error: null },
    data = view.data,
    available = data?.state === 'available' ? data : null,
    open = (destination: GovernanceTarget) => {
      if (available && currentOwner() && governanceTargetVault(destination) === source.vaultId) onOpen(destination)
    },
    gate = (manifestId: string, evalRunId?: string) => {
      if (available && currentOwner()) {
        if (evalRunId) onGate?.(manifestId, evalRunId)
        else onGate?.(manifestId)
      }
    }
  return (
    <Card data-testid="governance-target-details">
      <CardHeader>
        <CardTitle>{text(target.type)}</CardTitle>
        <CardDescription>{text('exactTargetHelp')}</CardDescription>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-3">
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" onClick={onClose}>
            {text('close')}
          </Button>
          <Button
            variant="outline"
            disabled={view.loading}
            onClick={() => {
              setPages([undefined])
              setAttempt((value) => value + 1)
            }}
          >
            {text('refresh')}
          </Button>
        </div>
        {view.loading && <Spinner aria-label={text('loading')} />}
        {view.error && (
          <Alert variant="destructive">
            <AlertDescription>{text('recordReadFailed')}</AlertDescription>
            {advanced && <TechnicalDetails>{view.error}</TechnicalDetails>}
          </Alert>
        )}
        {data && !available && (
          <Alert data-testid="governance-target-tombstone">
            <AlertDescription>
              <p>{text(data.state)}</p>
              {advanced && data.subject.reasonCode && <TechnicalDetails>{data.subject.reasonCode}</TechnicalDetails>}
            </AlertDescription>
          </Alert>
        )}
        {available && (
          <>
            <Badge variant="secondary">{text(available.coverage.state)}</Badge>
            <p>
              {text('total')}:{' '}
              <span data-testid="governance-detail-total">
                {available.total.state === 'known' ? available.total.value : text('unknown')}
              </span>
            </p>
            {available.detail.type === 'manifest' ? (
              <>
                <p>
                  {text(available.detail.purpose)} · {text(available.detail.state)}
                </p>
                {available.detail.base && (
                  <GovernanceTargetButton target={available.detail.base} label={text('baseManifest')} showId={advanced} onOpen={open} />
                )}
                {available.detail.active && (
                  <div>
                    <p>
                      {text('activeSequence')}: {available.detail.active.sequence}
                    </p>
                    <GovernanceTargetButton
                      target={available.detail.active.target}
                      label={text('activeManifest')}
                      showId={advanced}
                      onOpen={open}
                    />
                  </div>
                )}
                {target.type === 'manifest' && onGate && (
                  <Button
                    className="self-start"
                    variant="outline"
                    data-testid="governance-detail-gate"
                    onClick={() => gate(target.manifestId)}
                  >
                    {text('openGate')}
                  </Button>
                )}
              </>
            ) : available.detail.type === 'publication' ? (
              <>
                <p>
                  {text(available.detail.action)} · {new Date(available.detail.at).toLocaleString()}
                </p>
                <p>
                  {text('activeSequence')}:{' '}
                  <span data-testid="governance-publication-sequence">
                    {available.detail.sequence.state === 'known' ? available.detail.sequence.value : text('unknown')}
                  </span>
                </p>
                {available.detail.from && (
                  <GovernanceTargetButton target={available.detail.from} label={text('previousManifest')} showId={advanced} onOpen={open} />
                )}
                <GovernanceTargetButton target={available.detail.to} label={text('publishedManifest')} showId={advanced} onOpen={open} />
                {available.detail.rollbackOf && (
                  <GovernanceTargetButton
                    target={available.detail.rollbackOf}
                    label={text('previousPublication')}
                    showId={advanced}
                    onOpen={open}
                  />
                )}
                {onGate && (
                  <Button
                    className="self-start"
                    variant="outline"
                    data-testid="governance-detail-gate"
                    onClick={() => {
                      if (available.detail.type === 'publication') gate(available.detail.to.manifestId, available.detail.gate?.evalRunId)
                    }}
                  >
                    {text('openGate')}
                  </Button>
                )}
                {available.detail.gate && (
                  <p>
                    {text('gateRecorded')}: {gateText(available.detail.gate.decision)}
                  </p>
                )}
              </>
            ) : (
              <>
                <p>
                  {text('citationNo')}: {available.detail.citationNo} · {text(available.detail.retired ? 'retired' : 'available')}
                </p>
                <p>{text(available.detail.sendCertification)}</p>
                {onAnswer && (
                  <Button
                    className="self-start"
                    variant="outline"
                    data-testid="governance-detail-answer"
                    onClick={() => {
                      if (currentOwner() && available.detail.type === 'citation') onAnswer(available.detail.scopeId)
                    }}
                  >
                    {text('openAnswer')}
                  </Button>
                )}
              </>
            )}
            <ul className="flex min-w-0 flex-col gap-2">
              {available.items.map((item, index) => (
                <li key={index} className="min-w-0 rounded-md border p-2">
                  {item.type === 'location' ? (
                    <>
                      <p className="break-words text-xs">{readableSpanPosition(item.span) || text('unit')}</p>
                      {advanced && <TechnicalDetails>{spanPosition(item.span)}</TechnicalDetails>}
                      {item.target ? (
                        <GovernanceTargetButton target={item.target} showId={advanced} onOpen={open} />
                      ) : (
                        <p className="text-sm text-muted">{text('locationUnavailable')}</p>
                      )}
                    </>
                  ) : (
                    <GovernanceTargetButton target={item.target} showId={advanced} onOpen={open} />
                  )}
                </li>
              ))}
            </ul>
            {advanced && (
              <TechnicalDetails>
                <p>{governanceTargetId(target)}</p>
                {available.detail.type === 'manifest' && (
                  <p>
                    {text('memberHash')}: {available.detail.memberHash}
                  </p>
                )}
                {available.detail.type === 'publication' && available.detail.sequence.state === 'unknown' && (
                  <p>{available.detail.sequence.reasonCode}</p>
                )}
                {available.detail.type === 'citation' && <p>{available.detail.scopeId}</p>}
                <ul>
                  {available.coverage.reasonCodes.map((reason) => (
                    <li key={reason}>{reason}</li>
                  ))}
                  {available.provenance.map((record) => (
                    <li key={`${record.table}:${record.id}`}>
                      {record.table} · {record.id}
                    </li>
                  ))}
                </ul>
              </TechnicalDetails>
            )}
          </>
        )}
        <div className="flex gap-2">
          <Button variant="secondary" disabled={pages.length < 2 || view.loading} onClick={() => setPages((value) => value.slice(0, -1))}>
            {text('previous')}
          </Button>
          <Button
            variant="secondary"
            data-testid="governance-detail-next"
            disabled={!available?.nextCursor || view.loading}
            onClick={() => {
              if (available?.nextCursor) setPages((value) => [...value, available.nextCursor!])
            }}
          >
            {text('next')}
          </Button>
        </div>
      </CardContent>
    </Card>
  )
}
