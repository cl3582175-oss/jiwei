import type { ReactNode } from 'react'
import { useHealthText, type HealthText } from './useHealthText'
import type { MetricResult } from '@shared/ragCore'
import type { CloneExperimentPreview, ExperimentComparison as Comparison, ExperimentControls } from '@shared/knowledgeExperiments'
import { Button } from '@/components/ui/shadcn-button'
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Table, TableHeader, TableHead, TableBody, TableRow, TableCell } from '@/components/ui/table'
import { Spinner } from '@/components/ui/spinner'
import { TechnicalDetails } from './TechnicalDetails'

export type ExperimentComparisonProps = {
  comparison?: Comparison | null
  clone?: CloneExperimentPreview | null
  busy: boolean
  canConfirm: boolean
  error?: string | null
  onConfirm(): void
  onFirst(): void
  onNext(cursor: string): void
  onRefresh(): void
  onOpenCase?(caseId: string): void
  children?: ReactNode
}

const number = (value: number | null | undefined, t: HealthText) =>
  typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString(undefined, { maximumSignificantDigits: 8 }) : t('unknown')
function Reasons({ codes }: { codes: readonly string[] }) {
  const text = useHealthText('evaluationReasons', 'needsReview')
  return (
    <>
      <p className="text-xs text-muted-foreground">{[...new Set(codes.map((code) => text(code)))].join(' · ')}</p>
      <TechnicalDetails>{codes.join(' · ')}</TechnicalDetails>
    </>
  )
}
function Controls({ value, t }: { value: ExperimentControls; t: HealthText }) {
  return (
    <section className="space-y-2">
      <p className="text-sm font-medium">
        {value.state === 'single_variable' ? t('singleVariableControlsAreEvidenced') : t('incomparable')}
        {value.variable && ` · ${t(`controls.${value.variable}`)}`}
      </p>
      <p className="text-xs">
        {t('observedChanges')}:{' '}
        {value.changedVariables.length ? value.changedVariables.map((axis) => t(`controls.${axis}`)).join(' · ') : t('noChangeObserved')}
      </p>
      {value.reasonCodes.length > 0 && <Reasons codes={value.reasonCodes} />}
      <dl className="grid grid-cols-1 gap-x-4 gap-y-1 text-xs sm:grid-cols-2">
        {value.checks.map((check) => (
          <div key={check.control} className="flex justify-between gap-3">
            <dt>{t(`controls.${check.control}`)}</dt>
            <dd>{check.state === 'same' ? t('same') : check.state === 'changed' ? t('changed') : t('unknown')}</dd>
          </div>
        ))}
      </dl>
    </section>
  )
}
function Metric({ value, label, t }: { value: MetricResult | null; label: string; t: HealthText }) {
  return (
    <section className="space-y-1 rounded-md border p-2 text-xs">
      <h5 className="font-medium">{label}</h5>
      <p>
        {t('official')}: {number(value?.officialValue, t)} {value?.unit ?? ''}
      </p>
      <p>
        {t('diagnosticOnly')}: {number(value?.diagnosticPartial, t)} {value?.unit ?? ''}
      </p>
      <p>
        {t('validFrozen')}: {number(value?.validN, t)} / {number(value?.frozenN, t)}
      </p>
      {value?.reason && <Reasons codes={[value.reason]} />}
    </section>
  )
}
function Clone({
  value,
  busy,
  canConfirm,
  onConfirm,
  t
}: {
  value: CloneExperimentPreview
  busy: boolean
  canConfirm: boolean
  onConfirm(): void
  t: HealthText
}) {
  const proposed = value.proposed,
    expired = value.expiresAt === null || Date.now() >= value.expiresAt,
    confirm = value.state === 'ready' && !!value.previewToken && !!proposed && !expired && canConfirm && !busy
  return (
    <section data-testid="experiment-clone-preview" className="space-y-3 rounded-lg border p-3">
      <h4 className="text-sm font-medium">{t('newExperimentPreview')}</h4>
      <p className="text-xs">{t('theNewPlanHasNot')}</p>
      <TechnicalDetails>
        <dl className="space-y-1">
          <div>
            <dt>{t('sourceRun')}</dt>
            <dd className="font-mono">{value.source.evalRunId}</dd>
          </div>
          <div>
            <dt>{t('sourcePlan')}</dt>
            <dd className="font-mono">{value.source.planId}</dd>
          </div>
          <div>
            <dt>{t('sourceMatrixHash')}</dt>
            <dd className="font-mono">{value.source.matrixHash}</dd>
          </div>
          {proposed && (
            <>
              <div>
                <dt>{t('newPlan')}</dt>
                <dd className="font-mono">{proposed.planId}</dd>
              </div>
              <div>
                <dt>{t('newMatrixHash')}</dt>
                <dd className="font-mono">{proposed.matrixHash}</dd>
              </div>
              <div>
                <dt>{t('frozenDatasetVersion')}</dt>
                <dd className="font-mono">{proposed.datasetVersionId}</dd>
              </div>
            </>
          )}
        </dl>
      </TechnicalDetails>
      <dl className="space-y-1 text-xs">
        {proposed && (
          <>
            <div>
              <dt>{t('configurationsCasesRepetitionsFullCells')}</dt>
              <dd>
                {proposed.configurationCount} / {proposed.caseCount} / {proposed.repetitions} / {proposed.frozenN}
              </dd>
            </div>
            <div>
              <dt>{t('budgetCaps')}</dt>
              <dd>
                {proposed.budget.maxTokens} tokens · {proposed.budget.maxModelCalls} {t('calls')} · {proposed.budget.maxDurationMs} ms ·{' '}
                {proposed.budget.maxCost} {proposed.budget.currency}
              </dd>
            </div>
          </>
        )}
        <div data-testid="experiment-actual-cost">
          <dt>{t('actualCost')}</dt>
          <dd>
            <p>{t('unknown')}</p>
            <Reasons codes={[value.actualCost.reasonCode]} />
          </dd>
        </div>
      </dl>
      <Controls value={value.controls} t={t} />
      {value.state === 'ready' && value.controls.reasonCodes.includes('NO_CHANGED_VARIABLE') && (
        <p className="text-xs text-muted-foreground">{t('anIdenticalControlRepeatCan')}</p>
      )}
      {value.state === 'ready' && expired && <p className="text-xs text-destructive">{t('thisPreviewExpiredCreateA')}</p>}
      <Button data-testid="experiment-clone-confirm" disabled={!confirm} onClick={onConfirm}>
        {t('confirmNewEvaluation')}
      </Button>
    </section>
  )
}

/** Pure projection of Main-owned results. All query, preview, confirmation and
 * job identities remain with the controller; this leaf never invents a run. */
export function ExperimentComparison(props: ExperimentComparisonProps) {
  const t = useHealthText('experimentComparison'),
    reportText = useHealthText('evaluationReport'),
    value = props.error ? null : props.comparison,
    clone = props.error ? null : props.clone,
    overallComparable =
      value?.controls.state === 'single_variable' &&
      value.overall.state === 'comparable' &&
      value.overall.delta !== null &&
      Number.isFinite(value.overall.delta)
  const states = {
    regressed: t('regressed'),
    improved: t('improved'),
    unchanged: t('unchanged'),
    unmeasured: t('unmeasured'),
    incomparable: t('incomparable')
  }
  return (
    <Card data-testid="experiment-comparison" aria-busy={props.busy}>
      <CardHeader>
        <CardTitle>{t('experimentCloneAndPairedComparison')}</CardTitle>
        <CardDescription>{t('bothCompleteFrozenMatricesAre')}</CardDescription>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-4">
        <div className="flex items-center gap-2">
          <Button data-testid="experiment-refresh" variant="outline" size="sm" disabled={props.busy} onClick={props.onRefresh}>
            {t('refresh')}
          </Button>
          {props.busy && <Spinner aria-label={t('working')} />}
        </div>
        {props.error && (
          <Alert variant="destructive" role="alert">
            <AlertDescription>
              <Reasons codes={[props.error]} />
            </AlertDescription>
          </Alert>
        )}
        {clone && <Clone value={clone} busy={props.busy} canConfirm={props.canConfirm} onConfirm={props.onConfirm} t={t} />}
        {!props.error && props.children}
        {value && (
          <>
            <TechnicalDetails>
              <div className="grid gap-2 sm:grid-cols-2">
                <p>
                  {t('leftRunConfiguration')}
                  <br />
                  <span className="font-mono">
                    {value.left.evalRunId} / {value.left.configurationId}
                  </span>
                </p>
                <p>
                  {t('rightRunConfiguration')}
                  <br />
                  <span className="font-mono">
                    {value.right.evalRunId} / {value.right.configurationId}
                  </span>
                </p>
              </div>
            </TechnicalDetails>
            <Controls value={value.controls} t={t} />
            <dl data-testid="experiment-denominators" className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-3">
              {[
                [t('leftFrozenDenominator'), value.counts.leftFrozenN],
                [t('rightFrozenDenominator'), value.counts.rightFrozenN],
                [t('allPairSlots'), value.counts.pairSlots],
                [t('comparable'), value.counts.comparableN],
                [t('regressed'), value.counts.regressedN],
                [t('improved'), value.counts.improvedN],
                [t('unchanged'), value.counts.unchangedN],
                [t('unmeasured'), value.counts.unmeasuredN],
                [t('incomparable'), value.counts.incomparableN]
              ].map(([label, count]) => (
                <div key={String(label)}>
                  <dt>{label}</dt>
                  <dd>{count}</dd>
                </div>
              ))}
            </dl>
            <div className="grid gap-2 sm:grid-cols-2">
              <Metric label={t('left')} value={value.overall.left} t={t} />
              <Metric label={t('right')} value={value.overall.right} t={t} />
            </div>
            <div data-testid="experiment-overall-delta" className="space-y-1 text-sm">
              <p>
                {t('overallChange')}: {overallComparable ? number(value.overall.delta, t) : t('incomparable')}
              </p>
              {value.overall.reasonCode && <Reasons codes={[value.overall.reasonCode]} />}
            </div>
            <div className="min-w-0 overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    {[t('caseAndRepetition'), t('leftObservation'), t('rightObservation'), t('change'), t('basis')].map((title) => (
                      <TableHead key={title}>{title}</TableHead>
                    ))}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {value.rows.items.map((row) => {
                    const measured =
                      value.controls.state === 'single_variable' &&
                      ['regressed', 'improved', 'unchanged'].includes(row.state) &&
                      row.left?.status === 'complete' &&
                      row.right?.status === 'complete' &&
                      row.delta !== null &&
                      Number.isFinite(row.delta)
                    return (
                      <TableRow key={`${row.caseId}:${row.repetition}`} data-testid="experiment-case-row">
                        <TableCell className="max-w-52 break-all text-xs">
                          <Button
                            data-testid="experiment-case-open"
                            data-case-id={row.caseId}
                            value={row.caseId}
                            variant="link"
                            size="sm"
                            disabled={props.busy || !props.onOpenCase}
                            onClick={() => props.onOpenCase?.(row.caseId)}
                          >
                            {row.caseOrdinal === null ? reportText('caseLabel') : reportText('caseNumber', { number: row.caseOrdinal })}
                          </Button>
                          <p>
                            {t('repetition')} {row.repetition}
                          </p>
                          <TechnicalDetails>{row.caseId}</TechnicalDetails>
                        </TableCell>
                        <TableCell className="text-xs">
                          {row.left ? reportText(row.left.status) : t('missingCell')} ·{' '}
                          {number(row.left?.status === 'complete' ? row.left.effectiveScore : null, t)}
                          {row.left?.reasonCode && <Reasons codes={[row.left.reasonCode]} />}
                        </TableCell>
                        <TableCell className="text-xs">
                          {row.right ? reportText(row.right.status) : t('missingCell')} ·{' '}
                          {number(row.right?.status === 'complete' ? row.right.effectiveScore : null, t)}
                          {row.right?.reasonCode && <Reasons codes={[row.right.reasonCode]} />}
                        </TableCell>
                        <TableCell className="text-xs">
                          {measured ? states[row.state] : row.state === 'unmeasured' ? states.unmeasured : states.incomparable}
                          <br />
                          {measured ? number(row.delta, t) : t('unknown')}
                        </TableCell>
                        <TableCell className="max-w-48 text-xs">{row.reasonCode ? <Reasons codes={[row.reasonCode]} /> : '—'}</TableCell>
                      </TableRow>
                    )
                  })}
                </TableBody>
              </Table>
            </div>
            <div className="flex gap-2">
              <Button data-testid="experiment-first" variant="outline" size="sm" disabled={props.busy} onClick={props.onFirst}>
                {t('firstPage')}
              </Button>
              <Button
                data-testid="experiment-next"
                variant="outline"
                size="sm"
                disabled={props.busy || !value.rows.nextCursor}
                onClick={() => {
                  if (value.rows.nextCursor) props.onNext(value.rows.nextCursor)
                }}
              >
                {t('moreCases')}
              </Button>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  )
}
