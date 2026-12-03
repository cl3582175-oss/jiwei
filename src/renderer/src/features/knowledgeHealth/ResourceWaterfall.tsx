import { useHealthText } from './useHealthText'
import type { ResourceWaterfallView } from '@shared/knowledgeCoverage'
import type { TokenMeasurement } from '@shared/ragCore'
import { Button } from '@/components/ui/shadcn-button'
import { Table, TableHeader, TableHead, TableBody, TableRow, TableCell } from '@/components/ui/table'

export function ResourceWaterfall({ view, onNext }: { view: ResourceWaterfallView; onNext?: (cursor: string) => void }) {
  const text = useHealthText('resourceWaterfall'),
    tokens = (measurement: TokenMeasurement) =>
      measurement.state === 'unknown'
        ? text('unknown')
        : measurement.state === 'exact'
          ? `${measurement.tokens} · ${text('exact')}`
          : `≤ ${measurement.upperBound} · ${text('estimated')}`,
    scale = Math.max(1, ...view.rows.flatMap((row) => (row.durationMs.state === 'known' ? [row.durationMs.value] : [])))
  return (
    <section className="space-y-3" aria-label={text('title')} data-testid="resource-waterfall">
      <h3 className="font-medium">{text('title')}</h3>
      <p>{text('help')}</p>
      {view.state !== 'available' ? (
        <p role="status">{text(view.state)}</p>
      ) : (
        <>
          <dl className="grid grid-cols-2 gap-2" data-testid="resource-unknown-totals">
            {(['elapsed', 'cost', 'cpu', 'memory'] as const).map((key) => (
              <div key={key}>
                <dt>{text(key)}</dt>
                <dd>{text('unknown')}</dd>
              </div>
            ))}
          </dl>
          {!view.rows.length ? (
            <p>{text('empty')}</p>
          ) : (
            <Table data-testid="resource-waterfall-table">
              <TableHeader>
                <TableRow>
                  <TableHead>{text('stage')}</TableHead>
                  <TableHead>{text('status')}</TableHead>
                  <TableHead>{text('duration')}</TableHead>
                  <TableHead>{text('input')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {view.rows.map((row) => (
                  <TableRow key={row.key} data-testid="resource-observation">
                    <TableCell>
                      {text(row.kind)} · {row.stage}
                    </TableCell>
                    <TableCell>{row.status}</TableCell>
                    <TableCell>
                      {row.durationMs.state === 'known' ? (
                        <>
                          <span data-testid="resource-duration">{row.durationMs.value}</span>
                          <div aria-hidden="true" className="h-2 w-48 rounded bg-muted">
                            <div className="h-2 rounded bg-primary" style={{ width: `${(100 * row.durationMs.value) / scale}%` }} />
                          </div>
                        </>
                      ) : (
                        <span data-testid="resource-duration">{text('unknown')}</span>
                      )}
                      {row.timingBasis === 'shared_lexical_batch' && <p>{text('shared')}</p>}
                    </TableCell>
                    <TableCell>
                      <p>{tokens(row.inputCount)}</p>
                      {row.tokenLedger.length > 0 && (
                        <details>
                          <summary>{text('details')}</summary>
                          {row.tokenLedger.map((entry) => (
                            <p key={entry.component}>
                              {entry.component}: {tokens(entry.measurement)}
                            </p>
                          ))}
                        </details>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
          {view.nextCursor && (
            <Button variant="secondary" disabled={!onNext} onClick={() => onNext?.(view.nextCursor!)} data-testid="resource-next">
              {text('next')}
            </Button>
          )}
        </>
      )}
    </section>
  )
}
