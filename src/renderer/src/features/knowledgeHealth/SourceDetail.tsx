import { useQuery } from '@tanstack/react-query'
import { PROCESSING_MILESTONES, type HealthScope, type HealthIssue, type SourceRef } from '@shared/knowledgeHealth'
import { useRef, useState, useEffect } from 'react'
import type { SourceLocation } from '@shared/ragCore'
import { SourceComparison } from './SourceComparison'
import { nativeLocation } from './nativeRisk'
import { NativeRiskMap } from './NativeRiskMap'
import { CapabilityFacts } from './CapabilityFacts'
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription, SheetFooter } from '@/components/ui/sheet'
import { Button } from '@/components/ui/shadcn-button'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Spinner } from '@/components/ui/spinner'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { detailQuery, sourceKey } from './queries'
import { useOverviewText } from './SourceList'
import { QualityTrends } from './QualityTrends'
import { settingsTransition } from '@/lib/settingsTransition'
import { DiagnosticExport } from './DiagnosticExport'

export function IssueActions({
  issue,
  readonly,
  busy,
  onReview
}: {
  issue: HealthIssue
  readonly: boolean
  busy: boolean
  onReview: (issue: HealthIssue, decision: 'confirmed' | 'deferred' | 'dismissed') => void
}) {
  const { text } = useOverviewText()
  return (
    <div className="flex flex-wrap gap-2">
      {(['confirmed', 'deferred', 'dismissed'] as const).map((decision) => (
        <Button
          key={decision}
          size="sm"
          disabled={readonly || busy || issue.reviewStatus === decision}
          onClick={() => onReview(issue, decision)}
        >
          {text(decision)}
        </Button>
      ))}
    </div>
  )
}
export function SourceDetail({
  vaultId,
  scope,
  selected,
  advanced,
  vaultName,
  busy,
  actionError,
  actionNotice,
  onClose,
  onReview,
  onCheck,
  onJump
}: {
  vaultId: string
  scope: HealthScope
  selected: SourceRef | null
  advanced: boolean
  vaultName: (id: string) => string
  busy: boolean
  actionError: string | null
  actionNotice: string | null
  onClose: () => void
  onReview: (issue: HealthIssue, decision: 'confirmed' | 'deferred' | 'dismissed') => void
  onCheck: (ref: SourceRef) => void
  onJump: (ref: SourceRef) => void
}) {
  const { text, measured, status, label, reason } = useOverviewText()
  const [comparison, setComparison] = useState<{ ref: SourceRef; location?: SourceLocation } | null>(null)
  const selectedKey = selected ? sourceKey(selected) : null
  const scopeKey = JSON.stringify([vaultId, scope])
  const authorityInvalidated = useRef(false)
  useEffect(
    () =>
      window.jiweiEvents.on('knowledge:invalidated', (event) => {
        authorityInvalidated.current = event.reason === 'authority_changed'
        if (event.reason === 'connection_closed') setComparison(null)
      }),
    []
  )
  useEffect(() => {
    const preserveRoute = authorityInvalidated.current
    authorityInvalidated.current = false
    setComparison((current) => {
      if (!current) return current
      if (!selectedKey) return preserveRoute ? current : null
      return sourceKey(current.ref) === selectedKey ? current : null
    })
  }, [selectedKey])
  useEffect(() => setComparison(null), [scopeKey])
  const query = useQuery(detailQuery(vaultId, scope, selected))
  const detail = !query.error ? query.data : undefined
  const lastSelected = useRef(selected)
  if (selected) lastSelected.current = selected
  const readonly = scope.type !== 'current' || selected?.vaultId !== vaultId
  return (
    <Sheet
      open={!!selected || !!comparison}
      onOpenChange={(open) => {
        if (!open) {
          void settingsTransition.request('health-source-detail:close', () => {
            setComparison(null)
            onClose()
          })
        }
      }}
    >
      <SheetContent
        className="knowledge-health-source-detail data-[side=right]:w-full data-[side=right]:sm:max-w-2xl"
        data-testid="health-source-detail"
        onCloseAutoFocus={(event) => {
          // Controlled rows may disappear after filters/revocation; focus the live list instead.
          event.preventDefault()
          const key = lastSelected.current ? sourceKey(lastSelected.current) : null
          const trigger = [...document.querySelectorAll<HTMLButtonElement>('[data-health-source-trigger]')].find(
            (button) => button.dataset.healthSourceTrigger === key && !button.disabled
          )
          const fallback = document.querySelector<HTMLElement>('[data-testid="health-overview"]')
          ;(trigger ?? fallback)?.focus({ preventScroll: true })
        }}
      >
        <SheetHeader>
          <SheetTitle>{comparison ? text('readOnlySource') : (detail?.title ?? text('detail'))}</SheetTitle>
          <SheetDescription>
            {comparison
              ? text('readOnlySourceHelp')
              : detail
                ? `${vaultName(detail.ref.vaultId)} · ${detail.format} · ${label(detail.privacy)}`
                : text('detail')}
          </SheetDescription>
        </SheetHeader>
        {comparison ? (
          <SourceComparison
            ref={comparison.ref}
            location={comparison.location}
            allowIndependentReference={!readonly}
            advanced={advanced}
            onReturn={() => setComparison(null)}
          />
        ) : (
          <>
            <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 pb-4">
              {actionError && (
                <Alert variant="destructive">
                  <AlertDescription>
                    {reason(actionError) || text('error')}
                    {advanced && (
                      <details>
                        <summary>{text('technicalDetails')}</summary>
                        {actionError}
                      </details>
                    )}
                  </AlertDescription>
                </Alert>
              )}
              {actionNotice && <p role="status">{actionNotice}</p>}
              {query.isPending && (
                <p role="status">
                  <Spinner />
                  {text('loading')}
                </p>
              )}
              {query.isError && (
                <Alert variant="destructive">
                  <AlertDescription>
                    {reason(query.error.message) || text('readingError')}
                    {advanced && (
                      <details>
                        <summary>{text('technicalDetails')}</summary>
                        {query.error.message}
                      </details>
                    )}
                  </AlertDescription>
                  <Button
                    size="sm"
                    onClick={() => {
                      void query.refetch()
                    }}
                  >
                    {text('retry')}
                  </Button>
                </Alert>
              )}
              {readonly && (
                <Alert>
                  <AlertDescription>{text('readonly')}</AlertDescription>
                </Alert>
              )}
              {detail && (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant={detail.status === 'failed' ? 'destructive' : 'secondary'}>{status(detail.status)}</Badge>
                    <span>
                      {text('issueCount')}: {measured(detail.issueCount)}
                    </span>
                  </div>
                  {advanced && (
                    <details className="text-xs text-muted-foreground">
                      <summary>{text('technicalDetails')}</summary>
                      <p>{detail.ref.vaultId}</p>
                      <p>{detail.ref.entityId}</p>
                    </details>
                  )}
                  <CapabilityFacts capabilities={detail.capabilities} text={text} reason={reason} advanced={advanced} />
                  {detail.evidenceAvailability && (
                    <Alert>
                      <AlertDescription>{measured(detail.evidenceAvailability)}</AlertDescription>
                    </Alert>
                  )}
                  <section aria-label={text('timeline')} className="flex flex-col gap-2">
                    <h3>{text('timeline')}</h3>
                    <p className="text-xs text-muted-foreground">{text('historical')}</p>
                    <ol className="flex flex-col gap-3">
                      {PROCESSING_MILESTONES.map((milestone) => {
                        const facts = detail.stages.filter((fact) => (milestone.stages as readonly string[]).includes(fact.stage))
                        return (
                          <li key={milestone.milestone}>
                            <strong>{text(milestone.milestone)}</strong>
                            {milestone.milestone === 'retrievable' && detail.lexicalReadiness ? (
                              <p>{text(detail.lexicalReadiness === 'ready' ? 'keywordReadyNow' : 'keywordPartiallyReadyNow')}</p>
                            ) : !facts.length ? (
                              <p>{text('noFact')}</p>
                            ) : (
                              facts.map((fact, i) => (
                                <div key={`${fact.jobId}:${fact.stage}:${fact.attempt}:${i}`} className="flex flex-wrap gap-2">
                                  <Badge variant={fact.status === 'failed' ? 'destructive' : 'secondary'}>{status(fact.status)}</Badge>
                                  {fact.stage !== milestone.milestone && <span>{label(fact.stage)}</span>}
                                  {fact.startedAt !== null && fact.endedAt !== null && (
                                    <span>{text('duration', { ms: Math.max(0, fact.endedAt - fact.startedAt) })}</span>
                                  )}
                                  {reason(fact.reasonCode) && <span>{reason(fact.reasonCode)}</span>}
                                  {advanced && (fact.jobId || fact.reasonCode) && (
                                    <details className="min-w-0">
                                      <summary>{text('technicalDetails')}</summary>
                                      {fact.jobId && (
                                        <p className="break-all">
                                          {fact.jobId} · #{fact.attempt}
                                        </p>
                                      )}
                                      {fact.reasonCode && <p>{fact.reasonCode}</p>}
                                    </details>
                                  )}
                                </div>
                              ))
                            )}
                          </li>
                        )
                      })}
                    </ol>
                  </section>
                  <NativeRiskMap
                    onLocate={(location) => setComparison({ ref: selected!, location })}
                    detail={detail}
                    advanced={advanced}
                    renderIssue={(issue) => (
                      <article
                        key={`${sourceKey(issue.ref)}:${issue.id}`}
                        className="flex flex-col gap-2 rounded-md border border-border p-3"
                      >
                        <div className="flex flex-wrap gap-2">
                          <Badge variant={issue.severity === 'error' ? 'destructive' : 'secondary'}>
                            {text(issue.severity === 'error' ? 'errorSeverity' : issue.severity)}
                          </Badge>
                          <span>{text(`issue_${issue.category}`)}</span>
                          <Badge variant="outline">{text(issue.reviewStatus)}</Badge>
                          <span>{text(issue.resolution === 'open' ? 'resolutionOpen' : issue.resolution)}</span>
                        </div>
                        <p>
                          {nativeLocation(issue.location) ?? text('locationMissing')}
                          {issue.locationAvailability && ` · ${measured(issue.locationAvailability)}`}
                        </p>
                        {issue.location && (
                          <p className="break-all text-xs">
                            {text('precision')}: {text(issue.location.precision)} · {text('validation')}:{' '}
                            {text(issue.location.validationStatus)}
                          </p>
                        )}
                        {advanced && (
                          <details className="break-all text-xs">
                            <summary>{text('technicalDetails')}</summary>
                            <p>{issue.reasonCode}</p>
                            {issue.location && (
                              <p>
                                {text('locationRevision')}: {issue.location.revisionId}
                              </p>
                            )}
                          </details>
                        )}
                        <IssueActions issue={issue} readonly={readonly} busy={busy} onReview={onReview} />
                      </article>
                    )}
                  />
                  <section className="flex flex-col gap-2" aria-label={text('coverage')}>
                    <h3>{text('coverage')}</h3>
                    <p className="text-xs text-muted-foreground">{text('measureNote')}</p>
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>{text('coverage')}</TableHead>
                          <TableHead>{text('count')}</TableHead>
                          <TableHead>{text('denominator')}</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {detail.coverageMeasurements.map((metric, i) => (
                          <TableRow key={`${metric.metric}:${metric.unit}:${i}`}>
                            <TableCell className="whitespace-normal">
                              {text(metric.metric)} · {metric.unit}
                              <p className="text-xs">
                                {metric.provenance.basis} · {metric.provenance.currentSource}
                              </p>
                              {advanced && (
                                <details className="break-all text-xs">
                                  <summary>{text('technicalDetails')}</summary>
                                  {metric.provenance.revisionId} · {metric.provenance.manifestId}
                                  {[metric.value, metric.denominator].map((value, index) =>
                                    value.state !== 'known' ? <p key={index}>{value.reasonCode}</p> : null
                                  )}
                                </details>
                              )}
                            </TableCell>
                            <TableCell className="whitespace-normal">{measured(metric.value)}</TableCell>
                            <TableCell className="whitespace-normal">{measured(metric.denominator)}</TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                    {detail.inventory.map((inventory, i) => (
                      <details key={`${inventory.unit}:${i}`}>
                        <summary>
                          {text('inventory')} · {inventory.unit} · {inventory.basis}
                        </summary>
                        <div className="flex flex-col gap-2">
                          {(['unknown', 'unavailable', 'explicitlyExcluded'] as const).map((kind) => (
                            <div key={kind}>
                              <strong>{text(kind === 'explicitlyExcluded' ? 'excluded' : `${kind}Units`)}</strong> ·{' '}
                              {reason(inventory[kind].reasonCode) || text('unmeasured')}
                              {advanced && inventory[kind].reasonCode && (
                                <details>
                                  <summary>{text('technicalDetails')}</summary>
                                  {inventory[kind].reasonCode}
                                </details>
                              )}
                              <ul>
                                {inventory[kind].spans.map((span, index) => (
                                  <li key={index}>{nativeLocation(span.location) ?? text('locationMissing')}</li>
                                ))}
                              </ul>
                            </div>
                          ))}
                        </div>
                      </details>
                    ))}
                  </section>
                  <Alert>
                    <AlertDescription>{text('repairUnavailable')}</AlertDescription>
                  </Alert>
                  {advanced && (
                    <details>
                      <summary>{text('tokens')}</summary>
                      <p>
                        {text('activeRevision')}: {detail.activeRevisionId ?? text('unmeasured')} · {text('epoch')}: {detail.sourceEpoch}
                      </p>
                      {detail.projectionTokenMeasurements.length ? (
                        detail.projectionTokenMeasurements.map((projection) => (
                          <p key={projection.projectionId} className="break-all">
                            {projection.projectionId} · {projection.profileId} ·{' '}
                            {projection.measurement.state === 'exact'
                              ? `${projection.measurement.tokens} token (${projection.measurement.tokenizerId})`
                              : projection.measurement.state === 'estimated'
                                ? `≤ ${projection.measurement.upperBound} token (${projection.measurement.method})`
                                : `${text('unmeasured')} · ${projection.measurement.reasonCode}`}
                          </p>
                        ))
                      ) : (
                        <p>{text('unmeasured')}</p>
                      )}
                    </details>
                  )}
                  {advanced &&
                    selected &&
                    selected.vaultId === vaultId &&
                    (scope.type === 'current' || (scope.type === 'vault' && scope.vaultId === vaultId)) && (
                      <QualityTrends key={sourceKey(selected)} vaultId={vaultId} source={selected} />
                    )}
                </>
              )}
            </div>
            <SheetFooter>
              <p className="text-xs text-muted-foreground">{text('jumpNote')}</p>
              {!readonly && detail && (detail.ref.entityType === 'source' || detail.ref.entityType === 'note') && (
                <DiagnosticExport
                  vaultId={vaultId}
                  target={{ type: 'source', ref: detail.ref }}
                  advanced={advanced}
                  allowEvidence={detail.privacy === 'ai_allowed'}
                />
              )}
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="outline"
                  disabled={!detail || selected?.entityType === 'native'}
                  onClick={() => setComparison({ ref: selected! })}
                >
                  {text('readOnlyView')}
                </Button>
                <Button
                  disabled={readonly || busy || !detail?.actions.some((action) => action.action === 'check' && action.enabled)}
                  onClick={() => {
                    if (selected) onCheck(selected)
                  }}
                >
                  {text('check')}
                </Button>
                <Button
                  disabled={readonly || busy || !detail || selected?.entityType === 'native'}
                  onClick={() => {
                    if (selected) onJump(selected)
                  }}
                >
                  {text(selected?.entityType === 'note' ? 'openNote' : 'openSource')}
                </Button>
                <Button variant="ghost" onClick={onClose}>
                  {text('close')}
                </Button>
              </div>
            </SheetFooter>
          </>
        )}
      </SheetContent>
    </Sheet>
  )
}
