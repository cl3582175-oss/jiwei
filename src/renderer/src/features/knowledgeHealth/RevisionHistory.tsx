import type { GovernancePage, GovernanceTarget, HistoryEntry } from '@shared/knowledgeGovernance'
import { Button } from '@/components/ui/shadcn-button'
import { Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter } from '@/components/ui/card'
import { Table, TableHeader, TableHead, TableBody, TableRow, TableCell } from '@/components/ui/table'
import { Badge } from '@/components/ui/badge'
import { GovernanceCoverage, GovernanceTargetButton } from './LineageTree'
import { useHealthText } from './useHealthText'
import type { VersionSelection } from './RevisionDiff'

export function RevisionHistory({
  page,
  advanced = true,
  onOpen,
  onInspect,
  onRestore,
  onChooseVersion,
  onNext
}: {
  page: GovernancePage<HistoryEntry>
  advanced?: boolean
  onOpen: (target: GovernanceTarget) => void
  onInspect?: (target: GovernanceTarget) => void
  onRestore?: (target: GovernanceTarget) => void
  onChooseVersion: (version: VersionSelection, side: 'before' | 'after') => void
  onNext?: (cursor: string) => void
}) {
  const text = useHealthText('governance'),
    historyReason = useHealthText('historyReason', 'recorded'),
    restricted = page.subject.visibility === 'restricted' || page.coverage.state === 'restricted'
  return (
    <Card data-testid="governance-history">
      <CardHeader>
        <CardTitle>{text('history')}</CardTitle>
        <CardDescription>{text('comparisonHelp')}</CardDescription>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-3">
        <GovernanceCoverage page={page} showDetails={advanced} />
        {!restricted &&
          (page.items.length ? (
            <Table>
              <TableHeader>
                <TableRow>
                  {['action', 'at', 'author', ...(advanced ? ['audit'] : []), 'target'].map((label) => (
                    <TableHead key={label}>{text(label)}</TableHead>
                  ))}
                </TableRow>
              </TableHeader>
              <TableBody>
                {page.items.map((entry) => (
                  <TableRow key={entry.id} data-testid="governance-history-entry">
                    <TableCell className="whitespace-normal">
                      <p>{text(entry.action)}</p>
                      <Badge variant="outline">{text(entry.visibility)}</Badge>
                      {entry.reason && <p>{historyReason(entry.reason)}</p>}
                    </TableCell>
                    <TableCell>{new Date(entry.at).toLocaleString()}</TableCell>
                    <TableCell data-testid="governance-history-author">{text(entry.author ?? 'unknown')}</TableCell>
                    {advanced && (
                      <TableCell className="break-all">
                        <details>
                          <summary>{text('audit')}</summary>
                          <p data-testid="governance-history-audit">{entry.auditId ?? text('unknown')}</p>
                          {entry.reason && <p>{entry.reason}</p>}
                          {entry.reasonCode && entry.reasonCode !== entry.reason && <p>{entry.reasonCode}</p>}
                        </details>
                      </TableCell>
                    )}
                    <TableCell className="min-w-64 whitespace-normal">
                      <GovernanceTargetButton
                        target={entry.target}
                        onOpen={onOpen}
                        onInspect={onInspect}
                        showId={false}
                        disabled={entry.visibility !== 'available'}
                      />
                      <div className="flex flex-wrap gap-2">
                        {entry.revisionId && (
                          <>
                            {(['before', 'after'] as const).map((side) => (
                              <Button
                                key={side}
                                variant="outline"
                                size="sm"
                                disabled={entry.visibility !== 'available'}
                                data-testid={`governance-compare-${side}`}
                                onClick={() => onChooseVersion({ revisionId: entry.revisionId!, at: entry.at }, side)}
                              >
                                {text(side)}
                              </Button>
                            ))}
                          </>
                        )}
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={
                            !onRestore ||
                            entry.visibility !== 'available' ||
                            (entry.target.type !== 'manifest' && entry.target.type !== 'publication')
                          }
                          data-testid="governance-restore"
                          title={text('recoveryHelp')}
                          onClick={() => onRestore?.(entry.target)}
                        >
                          {text('restore')}
                        </Button>
                      </div>
                      {advanced && (
                        <details>
                          <summary>{text('provenance')}</summary>
                          <ul className="break-all font-mono text-xs">
                            {entry.provenance.map((record) => (
                              <li key={JSON.stringify(record)}>
                                {record.table} · {record.id}
                              </li>
                            ))}
                          </ul>
                        </details>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          ) : (
            <p role="status">{text('noRecords')}</p>
          ))}
        {!restricted && <p className="text-sm text-muted">{text(onRestore ? 'recoveryHelp' : 'restoreUnavailable')}</p>}
      </CardContent>
      {!restricted && onNext && (
        <CardFooter>
          <Button
            variant="secondary"
            disabled={!page.nextCursor}
            data-testid="governance-history-next"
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
