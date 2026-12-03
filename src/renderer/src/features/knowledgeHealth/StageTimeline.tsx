import { useState } from 'react'
import type { RetrievalTraceEvent } from '@shared/retrievalDiagnostics'
import { Card, CardHeader, CardTitle, CardContent, CardFooter } from '@/components/ui/card'
import { Table, TableHeader, TableHead, TableBody, TableRow, TableCell } from '@/components/ui/table'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/shadcn-button'
import { useHealthText } from './useHealthText'

export function StageTimeline({ events, advanced }: { events: RetrievalTraceEvent[]; advanced: boolean }) {
  const text = useHealthText('retrieval')
  const [limit, setLimit] = useState(50)
  return (
    <Card data-testid="retrieval-timeline">
      <CardHeader>
        <CardTitle>{text('stages')}</CardTitle>
      </CardHeader>
      <CardContent>
        {!events.length ? (
          <p>{text('not_collected')}</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{text('sequence')}</TableHead>
                <TableHead>{text('stage')}</TableHead>
                <TableHead>{text('status')}</TableHead>
                <TableHead>{text('duration')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {events.slice(0, limit).map((event, index) => (
                <TableRow key={`${event.runId}:${event.sequence}`}>
                  <TableCell>{index + 1}</TableCell>
                  <TableCell>
                    {text(
                      event.stage === 'query' || event.stage === 'scope' || event.stage === 'channel' ? event.stage + 'Stage' : event.stage
                    )}
                    {advanced && (
                      <details>
                        <summary>{text('details')}</summary>
                        <p className="break-all">
                          {event.runId} · {event.sequence}
                        </p>
                        <pre className="max-h-80 max-w-xl overflow-auto whitespace-pre-wrap break-all">
                          {JSON.stringify(event.data, null, 2)}
                        </pre>
                      </details>
                    )}
                  </TableCell>
                  <TableCell>
                    <Badge variant={event.status === 'failed' ? 'destructive' : 'secondary'}>{text(event.status)}</Badge>
                  </TableCell>
                  <TableCell>{event.durationMs === null ? text('unknown') : event.durationMs.toFixed(2)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
      {limit < events.length && (
        <CardFooter>
          <Button variant="secondary" onClick={() => setLimit((value) => value + 50)}>
            {text('more')}
          </Button>
        </CardFooter>
      )}
    </Card>
  )
}
