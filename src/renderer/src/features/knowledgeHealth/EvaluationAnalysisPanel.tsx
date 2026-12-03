import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { EvaluationPlanSummary, Measured } from '@shared/knowledgeHealth'
import type { MetricResult } from '@shared/ragCore'
import { healthInputs, type HealthInput } from '@shared/knowledgeHealthSchemas'
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card'
import { Table, TableHeader, TableHead, TableBody, TableRow, TableCell } from '@/components/ui/table'
import { Button } from '@/components/ui/shadcn-button'
import { Field, FieldLabel } from '@/components/ui/field'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Spinner } from '@/components/ui/spinner'
import { healthLocation } from './location'
import { gateOwnerKey, currentGateOwner } from './gateOwner'
import { healthRequest } from './queries'
import { useHealthText } from './useHealthText'
import { TechnicalDetails } from './TechnicalDetails'

type GroupBy = HealthInput<'readEvaluationBreakdown'>['groupBy']
export function EvaluationAnalysisPanel({
  vaultId,
  evalRunId,
  configurations
}: {
  vaultId: string
  evalRunId: string
  configurations: EvaluationPlanSummary['configurations']
}) {
  const text = useHealthText('evaluationReport'),
    reasonText = useHealthText('evaluationReasons', 'needsReview'),
    owner = useRef(gateOwnerKey()).current,
    health = useSyncExternalStore(healthLocation.subscribe, healthLocation.getSnapshot),
    [groupBy, setGroupBy] = useState<GroupBy>('scenario'),
    [pages, setPages] = useState<(string | undefined)[]>([undefined]),
    [epoch, setEpoch] = useState(0),
    input: HealthInput<'readEvaluationBreakdown'> = {
      vaultId,
      evalRunId,
      groupBy,
      pageSize: 20,
      ...(pages.at(-1) ? { cursor: pages.at(-1) } : {})
    },
    enabled = health.prefs.mode === 'advanced' && currentGateOwner(owner, vaultId),
    grouped = useQuery({
      queryKey: ['knowledgeHealth', vaultId, 'evaluation-breakdown', owner, input, epoch, health.generation],
      queryFn: ({ signal }) => healthRequest(signal, () => window.jiwei.knowledgeHealth.readEvaluationBreakdown(input)),
      enabled,
      staleTime: 0,
      gcTime: 0,
      retry: false
    }),
    cost = useQuery({
      queryKey: ['knowledgeHealth', vaultId, 'evaluation-cost', owner, evalRunId, epoch, health.generation],
      queryFn: ({ signal }) => healthRequest(signal, () => window.jiwei.knowledgeHealth.readEvaluationCost({ vaultId, evalRunId })),
      enabled,
      staleTime: 0,
      gcTime: 0,
      retry: false
    })
  useEffect(() => {
    const refresh = () => {
        setPages([undefined])
        setEpoch((value) => value + 1)
      },
      changed = window.jiweiEvents.on('knowledgeHealth:changed', refresh),
      invalidated = window.jiweiEvents.on('knowledge:invalidated', refresh)
    return () => {
      changed()
      invalidated()
    }
  }, [owner, vaultId, evalRunId])
  const reason = (code: string) => (
      <>
        <p className="text-xs text-muted-foreground">{reasonText(code)}</p>
        <TechnicalDetails>{code}</TechnicalDetails>
      </>
    ),
    measured = (value: Measured<number> | undefined) =>
      value?.state === 'known' ? (
        `${value.value}${value.unit ? ` ${value.unit}` : ''}`
      ) : (
        <>
          {text('unknown')}
          {value && reason(value.reasonCode)}
        </>
      ),
    score = (value: number | null, unit: string, official = false) =>
      value === null ? text(official ? 'notOfficial' : 'unknown') : `${value} ${unit}`
  if (!enabled) return null
  return (
    <Card data-testid="evaluation-analysis">
      <CardHeader>
        <CardTitle>{text('breakdown')}</CardTitle>
        <CardDescription>{text('breakdownHelp')}</CardDescription>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-4">
        <section className="flex flex-col gap-2" data-testid="evaluation-cost">
          <h4 className="font-medium">{text('cost')}</h4>
          <p className="text-xs text-muted-foreground">{text('costScope')}</p>
          {cost.isFetching && <Spinner aria-label={text('loading')} />}
          {cost.error && (
            <Alert variant="destructive">
              <AlertDescription>{reason(cost.error.message)}</AlertDescription>
            </Alert>
          )}
          <dl className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <div>
              <dt>{text('actualCost')}</dt>
              <dd data-testid="evaluation-actual-cost">{measured(cost.data?.actualModelUsd)}</dd>
            </div>
            <div>
              <dt>{text('reservation')}</dt>
              <dd data-testid="evaluation-reserved-cost">{measured(cost.data?.reservationUpperBoundUsd)}</dd>
            </div>
            <div>
              <dt>{text('reservedCalls')}</dt>
              <dd>{measured(cost.data?.reservedPhysicalCalls)}</dd>
            </div>
          </dl>
          <p className="text-xs text-muted-foreground">{text('reservationHelp')}</p>
        </section>
        <Field className="max-w-72">
          <FieldLabel htmlFor={`evaluation-group-${evalRunId}`}>{text('groupBy')}</FieldLabel>
          <NativeSelect
            id={`evaluation-group-${evalRunId}`}
            data-testid="evaluation-group-by"
            value={groupBy}
            onChange={(event) => {
              const parsed = healthInputs.readEvaluationBreakdown.shape.groupBy.safeParse(event.target.value)
              if (parsed.success) {
                setGroupBy(parsed.data)
                setPages([undefined])
              }
            }}
          >
            {(['scenario', 'format', 'scenario_format'] as const).map((value) => (
              <NativeSelectOption key={value} value={value}>
                {text(`group_${value}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </Field>
        {grouped.isFetching && <Spinner aria-label={text('loading')} />}
        {grouped.error && (
          <Alert variant="destructive">
            <AlertDescription>{reason(grouped.error.message)}</AlertDescription>
          </Alert>
        )}
        {grouped.data && (
          <>
            <div>
              {text('groupTotal')} · {grouped.data.total.state === 'known' ? grouped.data.total.value : measured(grouped.data.total)}
            </div>
            {!grouped.data.items.length ? (
              <p>{text('emptyGroups')}</p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{text('scenarioName')}</TableHead>
                    <TableHead>{text('formatName')}</TableHead>
                    <TableHead>{text('metricVersion')}</TableHead>
                    <TableHead>{text('frozen')}</TableHead>
                    <TableHead>{text('valid')}</TableHead>
                    <TableHead>{text('official')}</TableHead>
                    <TableHead>{text('partial')}</TableHead>
                    <TableHead>{text('metricDetails')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {grouped.data.items.map((row) => (
                    <TableRow key={JSON.stringify([row.scenario, row.format])} data-testid="evaluation-group-row">
                      <TableCell className="max-w-52 whitespace-normal break-words">{row.scenario ?? text('notGrouped')}</TableCell>
                      <TableCell className="max-w-52 whitespace-normal break-words">{row.format ?? text('notGrouped')}</TableCell>
                      <TableCell className="max-w-64 whitespace-normal break-all">
                        <TechnicalDetails>
                          {row.metric.definitionVersion} · {row.metric.unit}
                        </TechnicalDetails>
                      </TableCell>
                      <TableCell data-testid="evaluation-group-denominator">{row.metric.frozenN}</TableCell>
                      <TableCell>{row.metric.validN}</TableCell>
                      <TableCell>{score(row.metric.officialValue, row.metric.unit, true)}</TableCell>
                      <TableCell>{score(row.metric.diagnosticPartial, row.metric.unit)}</TableCell>
                      <TableCell className="min-w-64 whitespace-normal">
                        <details>
                          <summary>{text('metricDetails')}</summary>
                          <MetricCounts value={row.metric} />
                          {row.metric.reason && reason(row.metric.reason)}
                          {Object.entries(row.byConfiguration).map(([id, metric]) => {
                            const index = configurations.findIndex((item) => item.id === id)
                            return (
                              <section key={id} className="mt-2 border-t pt-2">
                                <p className="text-xs">
                                  {index < 0
                                    ? text('configuration')
                                    : text('configurationLabel', { role: text(configurations[index].role), number: index + 1 })}
                                </p>
                                <TechnicalDetails>{id}</TechnicalDetails>
                                <p>
                                  {text('official')}: {score(metric.officialValue, metric.unit, true)}
                                </p>
                                <p>
                                  {text('partial')}: {score(metric.diagnosticPartial, metric.unit)}
                                </p>
                                <MetricCounts value={metric} />
                                {metric.reason && reason(metric.reason)}
                              </section>
                            )
                          })}
                        </details>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </>
        )}
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="secondary"
            disabled={pages.length < 2 || grouped.isFetching}
            onClick={() => setPages((value) => value.slice(0, -1))}
          >
            {text('previous')}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            data-testid="evaluation-group-next"
            disabled={!grouped.data?.nextCursor || grouped.isFetching}
            onClick={() => {
              if (grouped.data?.nextCursor) setPages((value) => [...value, grouped.data!.nextCursor!])
            }}
          >
            {text('next')}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={grouped.isFetching || cost.isFetching}
            onClick={() => {
              setPages([undefined])
              setEpoch((value) => value + 1)
            }}
          >
            {text('reloadAnalysis')}
          </Button>
        </div>
      </CardContent>
    </Card>
  )
}
function MetricCounts({ value }: { value: MetricResult }) {
  const text = useHealthText('evaluationReport')
  return (
    <dl className="my-2 grid grid-cols-2 gap-1 text-xs">
      {(
        [
          ['frozen', value.frozenN],
          ['eligible', value.eligibleN],
          ['attempted', value.attemptedN],
          ['completed', value.completedN],
          ['valid', value.validN],
          ['failed', value.failedN],
          ['unscored', value.unscoredN],
          ['invalidated', value.invalidatedN],
          ['excluded', value.excludedByPolicyN]
        ] as const
      ).map(([label, count]) => (
        <div key={label}>
          <dt>{text(label)}</dt>
          <dd>{count}</dd>
        </div>
      ))}
    </dl>
  )
}
