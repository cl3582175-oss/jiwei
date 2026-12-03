import type { PageResult, RagCandidate, Measured } from '@shared/knowledgeHealth'
import { Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter } from '@/components/ui/card'
import { Table, TableHeader, TableHead, TableBody, TableRow, TableCell } from '@/components/ui/table'
import { Button } from '@/components/ui/shadcn-button'
import { Badge } from '@/components/ui/badge'
import { useHealthText } from './useHealthText'

export function CandidateTable({
  page,
  advanced,
  previous,
  onPrevious,
  onNext
}: {
  page: PageResult<RagCandidate>
  advanced: boolean
  previous: boolean
  onPrevious(): void
  onNext(cursor: string): void
}) {
  const text = useHealthText('retrieval')
  const score = (value: Measured<number>) => (value.state === 'known' ? String(value.value) : text('unknown'))
  return (
    <Card data-testid="retrieval-candidates">
      <CardHeader>
        <CardTitle>{text('candidates')}</CardTitle>
        <CardDescription>{text('candidateHelp')}</CardDescription>
      </CardHeader>
      <CardContent>
        {!page.items.length ? (
          <p>
            {text(
              page.total.state === 'unknown' && page.total.reasonCode === 'RETRIEVAL_DETAILS_NOT_COLLECTED'
                ? 'candidateSummaryOnly'
                : 'not_collected'
            )}
          </p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{text('source')}</TableHead>
                <TableHead>{text('channel')}</TableHead>
                <TableHead>{text('rank')}</TableHead>
                <TableHead>{text('decision')}</TableHead>
                {advanced && (
                  <>
                    <TableHead>{text('raw')}</TableHead>
                    <TableHead>{text('fused')}</TableHead>
                    <TableHead>{text('weighted')}</TableHead>
                    <TableHead>{text('reranked')}</TableHead>
                  </>
                )}
              </TableRow>
            </TableHeader>
            <TableBody>
              {page.items.map((row, index) => (
                <TableRow key={`${row.retrievalRunId}:${row.channel}:${row.queryIndex}:${row.key}:${index}`}>
                  <TableCell className="max-w-80 whitespace-normal break-all">
                    {row.title ?? text('sourceTitleUnavailable')}
                    {advanced && (
                      <details>
                        <summary>{text('technicalDetails')}</summary>
                        {row.revisionId ?? text('unknown')} · {row.key}
                      </details>
                    )}
                  </TableCell>
                  <TableCell>
                    {row.channel}
                    <p>{text(row.channelDecision)}</p>
                    {advanced && (
                      <details>
                        <summary>{text('technicalDetails')}</summary>
                        {row.partition} · {row.queryIndex ?? text('unknown')}
                        {row.channelReasonCode && <p>{row.channelReasonCode}</p>}
                      </details>
                    )}
                  </TableCell>
                  <TableCell>{row.rawRank ?? text('unknown')}</TableCell>
                  <TableCell>
                    <Badge variant="secondary">{text(row.decision)}</Badge>
                    {advanced && row.reasonCode && (
                      <details>
                        <summary>{text('technicalDetails')}</summary>
                        {row.reasonCode}
                      </details>
                    )}
                    {row.finalRank !== null && <p>{row.finalRank}</p>}
                  </TableCell>
                  {advanced && (
                    <>
                      <TableCell>{score(row.rawScore)}</TableCell>
                      <TableCell>{score(row.fusedScore)}</TableCell>
                      <TableCell>{score(row.weightedScore)}</TableCell>
                      <TableCell>{score(row.rerankedScore)}</TableCell>
                    </>
                  )}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
      <CardFooter className="flex flex-wrap gap-2">
        <Button variant="secondary" disabled={!previous} onClick={onPrevious}>
          {text('previous')}
        </Button>
        <Button variant="secondary" disabled={!page.nextCursor} onClick={() => page.nextCursor && onNext(page.nextCursor)}>
          {text('next')}
        </Button>
      </CardFooter>
    </Card>
  )
}
