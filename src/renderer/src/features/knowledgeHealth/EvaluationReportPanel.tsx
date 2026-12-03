import type { EvaluationReport } from '@shared/knowledgeHealth'
import { healthInputs, type HealthInput } from '@shared/knowledgeHealthSchemas'
import { Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter } from '@/components/ui/card'
import { Table, TableHeader, TableHead, TableBody, TableRow, TableCell } from '@/components/ui/table'
import { Button } from '@/components/ui/shadcn-button'
import { Badge } from '@/components/ui/badge'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Field, FieldLabel } from '@/components/ui/field'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { useHealthText } from './useHealthText'
import { EvaluationAttributionPanel } from './EvaluationAttributionPanel'
import { TechnicalDetails } from './TechnicalDetails'
import { DiagnosticExport } from './DiagnosticExport'

export type EvaluationFilters = Pick<HealthInput<'evaluationDetail'>, 'status' | 'configurationId'>
type DatasetTarget = { datasetId: string; versionId: string; caseId: string }
const statusSchema = healthInputs.evaluationDetail.shape.status.unwrap()

/** Read-only projection. Main owns result selection, the full denominator,
 * filtering and cursor membership; this component never grades a page. */
export function EvaluationReportPanel({
  vaultId,
  report,
  filters,
  advanced,
  loading,
  previous,
  onFilter,
  onPrevious,
  onNext,
  onOpenDataset,
  onOpenAnswer,
  onRefresh
}: {
  vaultId: string
  report: EvaluationReport
  filters: EvaluationFilters
  advanced: boolean
  loading: boolean
  previous: boolean
  onFilter(value: EvaluationFilters): void
  onPrevious(): void
  onNext(cursor: string): void
  onOpenDataset?(target: DatasetTarget): void
  onOpenAnswer?(messageId: string): void
  onRefresh?(): void
}) {
  const text = useHealthText('evaluationReport'),
    reasonText = useHealthText('evaluationReasons', 'needsReview'),
    configurationLabels = new Map(
      report.plan?.configurations.map((value, index) => [
        value.id,
        text('configurationLabel', { role: text(value.role), number: index + 1 })
      ])
    ),
    metric = report.metrics?.overall ?? null,
    unit = metric?.unit,
    score = (value: number | null, scoreUnit = unit) =>
      value === null ? text('unknown') : String(value) + (scoreUnit ? ' ' + scoreUnit : ''),
    datasetTarget = report.datasetId && report.plan ? { datasetId: report.datasetId, versionId: report.plan.datasetVersionId } : null
  return (
    <Card data-testid="evaluation-report" aria-busy={loading}>
      <CardHeader>
        <CardTitle>{text('report')}</CardTitle>
        <CardDescription>{text('help')}</CardDescription>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-4">
        {loading && <p role="status">{text('loading')}</p>}
        <p role="status">
          {text('execution')}: <Badge variant="secondary">{text(report.runStatus)}</Badge>
          {report.plan && (
            <>
              {' '}
              · {text('resultKind')}: {text(report.plan.resultKind)}
            </>
          )}
        </p>
        {report.reasonCode && (
          <Alert>
            <AlertDescription>
              <p>{reasonText(report.reasonCode)}</p>
              {advanced && <TechnicalDetails>{report.reasonCode}</TechnicalDetails>}
            </AlertDescription>
          </Alert>
        )}
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <div>
            <dt>{text('frozen')}</dt>
            <dd data-testid="evaluation-frozen-count">{report.matrix?.frozenN ?? text('unknown')}</dd>
          </div>
          <div>
            <dt>{text('cases')}</dt>
            <dd>{report.matrix?.caseCount ?? text('unknown')}</dd>
          </div>
          <div>
            <dt>{text('configurations')}</dt>
            <dd>{report.matrix?.configurationCount ?? text('unknown')}</dd>
          </div>
          <div>
            <dt>{text('repetitions')}</dt>
            <dd>{report.matrix?.repetitions ?? text('unknown')}</dd>
          </div>
        </dl>
        <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <dt>{text('official')}</dt>
            <dd data-testid="evaluation-official-value">
              {metric?.officialValue === null || !metric ? text('notOfficial') : score(metric.officialValue)}
            </dd>
          </div>
          <div>
            <dt>{text('partial')}</dt>
            <dd data-testid="evaluation-partial-value">{score(metric?.diagnosticPartial ?? null)}</dd>
          </div>
        </dl>
        <p className="text-sm text-muted-foreground">{text('partialHelp')}</p>
        {!loading && (
          <DiagnosticExport vaultId={vaultId} target={{ type: 'evaluation', evalRunId: report.evalRunId }} advanced={advanced} />
        )}
        {metric && (
          <>
            <p>
              {text('metricVersion')}: {metric.definitionVersion} · {metric.unit}
            </p>
            <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {(
                [
                  ['attempted', metric.attemptedN],
                  ['completed', metric.completedN],
                  ['valid', metric.validN],
                  ['failed', metric.failedN],
                  ['unscored', metric.unscoredN],
                  ['invalidated', metric.invalidatedN]
                ] as const
              ).map(([label, value]) => (
                <div key={label}>
                  <dt>{text(label)}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
            {metric.reason && <p>{reasonText(metric.reason)}</p>}
            {advanced && metric.reason && <TechnicalDetails>{metric.reason}</TechnicalDetails>}
          </>
        )}
        {report.plan && (
          <details>
            <summary>{text('configurationMetrics')}</summary>
            <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2">
              {report.plan.configurations.map((configuration) => {
                const value = report.metrics?.byConfiguration[configuration.id]
                return (
                  <section
                    key={configuration.id}
                    data-testid="evaluation-configuration-metrics"
                    data-configuration-id={configuration.id}
                    className="flex min-w-0 flex-col gap-2 rounded-md border p-3"
                  >
                    <h4 className="text-sm font-medium">{configurationLabels.get(configuration.id)}</h4>
                    <p>
                      {text('official')}:{' '}
                      <span data-testid="evaluation-configuration-official">
                        {!value || value.officialValue === null ? text('notOfficial') : score(value.officialValue, value.unit)}
                      </span>
                    </p>
                    <p>
                      {text('partial')}: {score(value?.diagnosticPartial ?? null, value?.unit)}
                    </p>
                    <p className="text-sm">
                      {text('frozen')}: {value?.frozenN ?? text('unknown')} · {text('valid')}: {value?.validN ?? text('unknown')} ·{' '}
                      {text('failed')}: {value?.failedN ?? text('unknown')} · {text('unscored')}: {value?.unscoredN ?? text('unknown')} ·{' '}
                      {text('invalidated')}: {value?.invalidatedN ?? text('unknown')}
                    </p>
                    {value?.reason && <p className="text-xs">{reasonText(value.reason)}</p>}
                    {advanced && (
                      <TechnicalDetails>
                        <p>{configuration.id}</p>
                        {value?.reason && <p>{value.reason}</p>}
                      </TechnicalDetails>
                    )}
                  </section>
                )
              })}
            </div>
          </details>
        )}
        {advanced && report.plan && (
          <p>
            {text('budget')}: {report.plan.budget.maxTokens} tokens · {report.plan.budget.maxModelCalls} {text('modelCalls')} ·{' '}
            {report.plan.budget.maxCost} {report.plan.budget.currency}
          </p>
        )}
        {advanced && report.plan && (
          <details>
            <summary>{text('plan')}</summary>
            <dl className="flex flex-col gap-1 break-all text-xs">
              <div>
                <dt>{text('run')}</dt>
                <dd>{report.evalRunId}</dd>
              </div>
              <div>
                <dt>planHash</dt>
                <dd>{report.plan.planHash}</dd>
              </div>
              <div>
                <dt>matrixHash</dt>
                <dd>{report.matrix?.matrixHash ?? text('unknown')}</dd>
              </div>
              {report.plan.configurations.map((value) => (
                <div key={value.id}>
                  <dt>
                    {text(value.role)} · {value.id}
                  </dt>
                  <dd>
                    {value.manifestId} · {text('parserBindings')}: {value.parserBindingN} ·{' '}
                    {value.parserProfileId ?? text('multipleParsers')}
                  </dd>
                </div>
              ))}
            </dl>
          </details>
        )}
        <div className="flex flex-wrap gap-3">
          <Field className="min-w-44 flex-1">
            <FieldLabel htmlFor="evaluation-status-filter">{text('filterStatus')}</FieldLabel>
            <NativeSelect
              id="evaluation-status-filter"
              data-testid="evaluation-status-filter"
              value={filters.status ?? ''}
              disabled={loading}
              onChange={(event) => {
                const value = event.target.value
                if (!value) onFilter({ ...filters, status: undefined })
                else {
                  const parsed = statusSchema.safeParse(value)
                  if (parsed.success) onFilter({ ...filters, status: parsed.data })
                }
              }}
            >
              <NativeSelectOption value="">{text('allStatuses')}</NativeSelectOption>
              {statusSchema.options.map((value) => (
                <NativeSelectOption key={value} value={value}>
                  {text(value)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </Field>
          <Field className="min-w-44 flex-1">
            <FieldLabel htmlFor="evaluation-configuration-filter">{text('filterConfiguration')}</FieldLabel>
            <NativeSelect
              id="evaluation-configuration-filter"
              value={filters.configurationId ?? ''}
              disabled={loading || !report.plan}
              onChange={(event) => onFilter({ ...filters, configurationId: event.target.value || undefined })}
            >
              <NativeSelectOption value="">{text('allConfigurations')}</NativeSelectOption>
              {report.plan?.configurations.map((value) => (
                <NativeSelectOption key={value.id} value={value.id}>
                  {configurationLabels.get(value.id)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </Field>
        </div>
        <p className="text-sm">
          {text('visible')}: {report.cells.items.length} · {text('filteredTotal')}:{' '}
          {report.cells.total.state === 'known' ? report.cells.total.value : text('unknown')}
        </p>
        {!report.cells.items.length ? (
          <p>{text('empty')}</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{text('caseLabel')}</TableHead>
                <TableHead>{text('scenario')}</TableHead>
                <TableHead>{text('configuration')}</TableHead>
                <TableHead>{text('repetition')}</TableHead>
                <TableHead>{text('state')}</TableHead>
                <TableHead>{text('effective')}</TableHead>
                <TableHead>{text('details')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {report.cells.items.map((row) => (
                <TableRow key={row.matrixCellId} data-testid="evaluation-cell-row">
                  <TableCell className="max-w-52 whitespace-normal break-all text-xs">
                    <span data-testid="evaluation-case-label">
                      {row.caseOrdinal == null ? text('unknown') : text('caseNumber', { number: row.caseOrdinal })}
                    </span>
                    {row.mustPass && <p>{text('mustPass')}</p>}
                  </TableCell>
                  <TableCell>
                    {row.scenario}
                    <p>{row.format}</p>
                  </TableCell>
                  <TableCell className="max-w-52 whitespace-normal text-xs">
                    {configurationLabels.get(row.cell.configurationId) ?? text('unknown')}
                  </TableCell>
                  <TableCell>{row.cell.repetition}</TableCell>
                  <TableCell className="max-w-56 whitespace-normal break-words">
                    <span data-testid="evaluation-cell-status">{row.outcome ? text(row.outcome.status) : text('not_collected')}</span>
                    {row.outcome?.reasonCode && <p>{reasonText(row.outcome.reasonCode)}</p>}
                  </TableCell>
                  <TableCell data-testid="evaluation-cell-score">
                    {row.outcome?.resultId ? score(row.outcome.effectiveScore) : text('unknown')}
                  </TableCell>
                  <TableCell className="min-w-64 max-w-96 whitespace-normal break-words">
                    <details data-testid="evaluation-cell-details">
                      <summary>{text('details')}</summary>
                      {advanced && (
                        <TechnicalDetails>
                          <p>
                            {text('caseId')}: {row.cell.caseId}
                          </p>
                          <p>
                            {text('configuration')}: {row.cell.configurationId}
                          </p>
                          {row.outcome?.reasonCode && <p>{row.outcome.reasonCode}</p>}
                          {row.outcome?.resultId && (
                            <p>
                              {text('resultId')}: <span data-testid="evaluation-result-id">{row.outcome.resultId}</span>
                            </p>
                          )}
                        </TechnicalDetails>
                      )}
                      {row.outcome?.resultId && (
                        <dl className="my-2 flex flex-col gap-1 break-all text-xs">
                          <div>
                            <dt>{text('raw')}</dt>
                            <dd>{score(row.outcome.rawScore)}</dd>
                          </div>
                          <div>
                            <dt>{text('verdict')}</dt>
                            <dd>{text(row.outcome.caseVerdict)}</dd>
                          </div>
                          <div>
                            <dt>{text('attributionVersion')}</dt>
                            <dd>{row.outcome.attributionVersion}</dd>
                          </div>
                        </dl>
                      )}
                      <h4 className="mt-2 font-medium">{text('executionAttempts')}</h4>
                      {!row.executionAttempts.length ? (
                        <p>{text('not_collected')}</p>
                      ) : (
                        <ol className="flex flex-col gap-2 text-xs">
                          {row.executionAttempts.map((attempt) => (
                            <li key={attempt.executionAttemptId} className="break-all">
                              <p>
                                {text('attempt')}: {attempt.attempt} · {text(attempt.status)}
                              </p>
                              {attempt.messageId && onOpenAnswer && (
                                <Button
                                  variant="link"
                                  size="sm"
                                  data-testid="evaluation-open-answer"
                                  onClick={() => onOpenAnswer(attempt.messageId!)}
                                >
                                  {text('openAnswer')}
                                </Button>
                              )}
                              <p>
                                {text('traces')}: {attempt.traceRefs.length || text('not_collected')}
                              </p>
                              {advanced && (
                                <TechnicalDetails>
                                  <p>
                                    {attempt.executionAttemptId} · {attempt.evalRunId}
                                  </p>
                                  {attempt.messageId && (
                                    <p>
                                      {text('message')}: {attempt.messageId}
                                    </p>
                                  )}
                                  {!!attempt.traceRefs.length && <p>{attempt.traceRefs.join(' · ')}</p>}
                                </TechnicalDetails>
                              )}
                            </li>
                          ))}
                        </ol>
                      )}
                      <h4 className="mt-2 font-medium">{text('scoringAttempts')}</h4>
                      {!row.scoringAttempts.length ? (
                        <p>{text('not_collected')}</p>
                      ) : (
                        <ol className="flex flex-col gap-2 text-xs">
                          {row.scoringAttempts.map((attempt) => (
                            <li key={attempt.scoringAttemptId} className="break-all">
                              <p>
                                {text('attempt')}: {attempt.attempt} · {text(attempt.status)} · {text('scorer')}: {text(attempt.judgeType)}
                              </p>
                              <p>
                                {text('metricVersion')}: {attempt.metricVersion}
                              </p>
                              <p>
                                {text('expiry')}:{' '}
                                {attempt.expiresAt === null ? text('noExpiry') : new Date(attempt.expiresAt).toLocaleString()}
                              </p>
                              {advanced && (
                                <TechnicalDetails>
                                  <p>
                                    {attempt.scoringAttemptId} · {attempt.executionAttemptId}
                                  </p>
                                  <p>{attempt.resultIds.length ? attempt.resultIds.join(' · ') : text('not_collected')}</p>
                                </TechnicalDetails>
                              )}
                            </li>
                          ))}
                        </ol>
                      )}
                      <EvaluationAttributionPanel
                        vaultId={vaultId}
                        evalRunId={report.evalRunId}
                        row={row}
                        advanced={advanced}
                        onRefresh={onRefresh}
                      />
                      {datasetTarget && onOpenDataset && (
                        <Button
                          data-testid="evaluation-open-dataset"
                          variant="outline"
                          size="sm"
                          className="mt-3"
                          onClick={() => onOpenDataset({ ...datasetTarget, caseId: row.cell.caseId })}
                        >
                          {text('openCase')}
                        </Button>
                      )}
                    </details>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
      <CardFooter className="flex flex-wrap gap-2">
        <Button variant="secondary" disabled={loading || !previous} onClick={onPrevious}>
          {text('previous')}
        </Button>
        <Button
          data-testid="evaluation-next"
          variant="secondary"
          disabled={loading || !report.cells.nextCursor}
          onClick={() => report.cells.nextCursor && onNext(report.cells.nextCursor)}
        >
          {text('next')}
        </Button>
      </CardFooter>
    </Card>
  )
}
