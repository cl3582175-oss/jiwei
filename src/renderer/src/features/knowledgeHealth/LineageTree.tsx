import type { GovernancePage, GovernanceTarget, LineageEntry } from '@shared/knowledgeGovernance'
import { Button } from '@/components/ui/shadcn-button'
import { Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter } from '@/components/ui/card'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { governanceTargetId } from './governanceTargets'
import { useHealthText } from './useHealthText'
import { TechnicalDetails } from './TechnicalDetails'

export function GovernanceCoverage({ page, showDetails = true }: { page: GovernancePage<unknown>; showDetails?: boolean }) {
  const text = useHealthText('governance'),
    restricted = page.subject.visibility === 'restricted' || page.coverage.state === 'restricted',
    reasons = [...new Set([page.subject.reasonCode, ...page.coverage.reasonCodes])].filter(Boolean)
  return (
    <Alert data-testid="governance-coverage" data-state={restricted ? 'restricted' : page.coverage.state}>
      <AlertDescription>
        <p>{text(restricted ? 'restricted' : page.coverage.state)}</p>
        <p>{text('partialHelp')}</p>
        <p>
          {text('total')}:{' '}
          <span data-testid="governance-total">{!restricted && page.total.state === 'known' ? page.total.value : text('unknown')}</span>
        </p>
        {showDetails && reasons.length > 0 && (
          <TechnicalDetails>
            <ul>
              {reasons.map((reason) => (
                <li key={reason}>{reason}</li>
              ))}
            </ul>
          </TechnicalDetails>
        )}
      </AlertDescription>
    </Alert>
  )
}

export function GovernanceTargetButton({
  target,
  label,
  disabled,
  showId = true,
  onOpen,
  onInspect
}: {
  target: GovernanceTarget
  label?: string
  disabled?: boolean
  showId?: boolean
  onOpen: (target: GovernanceTarget) => void
  onInspect?: (target: GovernanceTarget) => void
}) {
  const text = useHealthText('governance')
  return (
    <>
      <Button
        variant="link"
        size="sm"
        className="h-auto min-w-0 whitespace-normal break-all text-left"
        disabled={disabled}
        onClick={() => onOpen(target)}
        data-testid="governance-target"
        data-governance-target-id={governanceTargetId(target)}
      >
        {label ?? text(target.type)}
      </Button>
      {showId && !disabled && <TechnicalDetails>{governanceTargetId(target)}</TechnicalDetails>}
      {onInspect && target.type === 'citation' && (
        <Button variant="outline" size="sm" disabled={disabled} data-testid="governance-inspect-record" onClick={() => onInspect(target)}>
          {text('inspectRecord')}
        </Button>
      )}
    </>
  )
}

/** Expand the actual local edges without turning a partial, cyclic graph into
 * an invented complete hierarchy. Each edge retains its own provenance. */
export function LineageTree({
  page,
  onOpen,
  onInspect,
  onNext
}: {
  page: GovernancePage<LineageEntry>
  onOpen: (target: GovernanceTarget) => void
  onInspect?: (target: GovernanceTarget) => void
  onNext?: (cursor: string) => void
}) {
  const text = useHealthText('governance'),
    restricted = page.subject.visibility === 'restricted' || page.coverage.state === 'restricted'
  return (
    <Card data-testid="governance-lineage">
      <CardHeader>
        <CardTitle>{text('lineage')}</CardTitle>
        <CardDescription>{text('partialHelp')}</CardDescription>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-3">
        <GovernanceCoverage page={page} />
        {!restricted &&
          (page.items.length ? (
            <ul className="flex min-w-0 flex-col gap-3">
              {page.items.map((entry) => (
                <li key={entry.id} data-testid="governance-edge" data-visibility={entry.visibility}>
                  <details className="min-w-0 rounded-md border p-3">
                    <summary className="cursor-pointer break-all">
                      {text(entry.from.type)} → {text(entry.relation)} → {text(entry.to.type)}
                    </summary>
                    <div className="mt-3 flex min-w-0 flex-col items-start gap-2">
                      <div className="flex flex-wrap gap-2">
                        <Badge variant="secondary">{text(entry.visibility)}</Badge>
                        <Badge variant="outline">{text(entry.basis)}</Badge>
                        <Badge variant="outline">{text(entry.validation)}</Badge>
                      </div>
                      <GovernanceTargetButton
                        target={entry.from}
                        disabled={entry.visibility !== 'available'}
                        onOpen={onOpen}
                        onInspect={onInspect}
                      />
                      <GovernanceTargetButton
                        target={entry.to}
                        disabled={entry.visibility !== 'available'}
                        onOpen={onOpen}
                        onInspect={onInspect}
                      />
                      {(entry.reasonCode || entry.provenance.length > 0) && (
                        <TechnicalDetails>
                          {entry.reasonCode && <p>{entry.reasonCode}</p>}
                          <ul>
                            {entry.provenance.map((record) => (
                              <li key={JSON.stringify(record)}>
                                {record.table} · {record.id}
                              </li>
                            ))}
                          </ul>
                        </TechnicalDetails>
                      )}
                    </div>
                  </details>
                </li>
              ))}
            </ul>
          ) : (
            <p role="status">{text('noRecords')}</p>
          ))}
      </CardContent>
      {!restricted && onNext && (
        <CardFooter>
          <Button
            variant="secondary"
            disabled={!page.nextCursor}
            data-testid="governance-lineage-next"
            onClick={() => {
              if (page.nextCursor) onNext(page.nextCursor)
            }}
          >
            {text('next')}
          </Button>
        </CardFooter>
      )}
    </Card>
  )
}
