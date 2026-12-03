import type { RagRunView } from '@shared/knowledgeHealth'
import type { TokenMeasurement } from '@shared/ragCore'
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card'
import { Table, TableHeader, TableHead, TableBody, TableRow, TableCell } from '@/components/ui/table'
import { Badge } from '@/components/ui/badge'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { useHealthText } from './useHealthText'

export function ModelEvidence({ record, advanced }: { record: RagRunView; advanced: boolean }) {
  const text = useHealthText('retrieval')
  const tokens = (value: TokenMeasurement) =>
    value.state === 'unknown' ? text('unknown') : `${value.state === 'exact' ? value.tokens : value.upperBound} · ${text(value.state)}`
  return (
    <div className="flex flex-col gap-4" data-testid="retrieval-model-evidence">
      <Alert>
        <AlertDescription>{text('noSnapshot')}</AlertDescription>
      </Alert>
      <Card>
        <CardHeader>
          <CardTitle>{text('context')}</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {!record.contextPlans.length && <p>{text('not_collected')}</p>}
          {record.contextPlans.map((plan) => (
            <section key={plan.planId} className="flex flex-col gap-2">
              <p>
                {text('attempt')} {plan.attempt + 1} · {text('model')} {plan.model} · {text(plan.budgetState)}
              </p>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{text('budget')}</TableHead>
                    <TableHead>Tokens</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {plan.inputTotal && (
                    <TableRow>
                      <TableCell>{text('inputTotal')}</TableCell>
                      <TableCell>{tokens(plan.inputTotal)}</TableCell>
                    </TableRow>
                  )}
                  {Object.entries(plan.tokenLedger).map(([field, value]) => (
                    <TableRow key={field}>
                      <TableCell>{text(field)}</TableCell>
                      <TableCell>{tokens(value)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              <p>
                {text('evidence')} · {plan.evidence.filter((item) => item.included).length} / {plan.evidence.length}
              </p>
              {plan.facetCoverage.map((facet) => (
                <p key={facet.facetId}>{text(facet.state)}</p>
              ))}
              <p>
                {text('precision')}:{' '}
                {[
                  ...new Set(
                    plan.evidence.flatMap((item) =>
                      item.sourceSpans.map(
                        (span) => `${span.location.kind} / ${span.location.precision} / ${text(span.location.validationStatus)}`
                      )
                    )
                  )
                ].join(' · ') || text('unknown')}
              </p>
              {advanced && (
                <details>
                  <summary>{text('details')}</summary>
                  <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-all">{JSON.stringify(plan, null, 2)}</pre>
                </details>
              )}
            </section>
          ))}
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>{text('attempts')}</CardTitle>
          <CardDescription>{text('sendHelp')}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {!record.attempts.length && <p>{text('not_collected')}</p>}
          {record.attempts.map((attempt) => (
            <section key={attempt.id} className="flex flex-col gap-2" data-testid="retrieval-model-attempt">
              <p>
                {attempt.sequence + 1} · {attempt.protocol} ·{' '}
                <Badge
                  variant={attempt.sendStatus === 'rejected' || attempt.sendStatus === 'transport_failed' ? 'destructive' : 'secondary'}
                >
                  {text(attempt.sendStatus)}
                </Badge>{' '}
                · HTTP {attempt.httpStatus ?? text('unknown')}
              </p>
              <p>
                {text(attempt.captureState)} · {attempt.durationMs === null ? text('unknown') : `${attempt.durationMs.toFixed(2)} ms`}
              </p>
              {advanced && (
                <details>
                  <summary>{text('evidence')}</summary>
                  <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-all">{JSON.stringify(attempt, null, 2)}</pre>
                </details>
              )}
            </section>
          ))}
        </CardContent>
      </Card>
    </div>
  )
}
