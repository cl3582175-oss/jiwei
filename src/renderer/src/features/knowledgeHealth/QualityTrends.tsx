import { useId, useMemo, useState } from 'react'
import { useHealthText, type HealthText } from './useHealthText'
import { useQuery } from '@tanstack/react-query'
import type { SourceRef } from '@shared/ragCore'
import type { QualityTrendsView, ReadTrendsInput } from '@shared/knowledgeTrends'
import { QualityTrendsViewSchema } from '@shared/knowledgeTrends'
import { Button } from '@/components/ui/shadcn-button'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { healthRequest, HealthRequestError } from './queries'

type Series = QualityTrendsView['series'][number]
type Point = Series['points'][number]
type Props = { vaultId: string; source?: SourceRef; planId?: string }

function Chart({ series, t }: { series: Series; t: HealthText }) {
  const known = series.points.filter((point) => point.measurement.value !== null)
  const minAt = Math.min(...series.points.map((point) => point.capturedAt)),
    maxAt = Math.max(...series.points.map((point) => point.capturedAt))
  const values = known.map((point) => point.measurement.value!),
    low = Math.min(0, ...values),
    high = Math.max(1, ...values)
  const x = (point: Point) => 26 + (maxAt === minAt ? 0.5 : (point.capturedAt - minAt) / (maxAt - minAt)) * 548
  const y = (point: Point) => 156 - ((point.measurement.value! - low) / (high - low)) * 130
  const segments: Point[][] = []
  let active: Point[] | undefined
  for (const point of series.points) {
    if (point.measurement.value === null) {
      active = undefined
      continue
    }
    if (!active || point.breakBefore.length) {
      active = []
      segments.push(active)
    }
    active.push(point)
  }
  return (
    <svg
      role="img"
      aria-label={`${t(`metrics.${series.metric}`)} ${t('observations')}`}
      viewBox="0 0 600 182"
      className="h-44 w-full text-primary"
    >
      <path d="M26 16 V156 H574" fill="none" stroke="currentColor" opacity="0.25" />
      {segments.map((segment, i) => (
        <path
          key={i}
          data-testid="trend-segment"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          d={segment.map((point, index) => `${index ? 'L' : 'M'}${x(point)},${y(point)}`).join(' ')}
        />
      ))}
      {known.map((point) => (
        <circle
          key={`${point.snapshotId}:${point.sequence}`}
          data-testid="trend-point"
          cx={x(point)}
          cy={y(point)}
          r="3.5"
          fill="currentColor"
        >
          <title>{`${new Date(point.capturedAt).toLocaleString()} · ${point.measurement.value} ${point.measurement.unit}`}</title>
        </circle>
      ))}
      <text x="26" y="176" fill="currentColor" fontSize="10">
        {Number.isFinite(minAt) ? new Date(minAt).toLocaleString() : t('missing')}
      </text>
      <text x="574" y="176" textAnchor="end" fill="currentColor" fontSize="10">
        {Number.isFinite(maxAt) ? new Date(maxAt).toLocaleString() : ''}
      </text>
    </svg>
  )
}
function SeriesView({ series, t }: { series: Series; t: HealthText }) {
  return (
    <figure className="space-y-2 rounded-lg border p-3">
      <figcaption className="text-sm font-medium">
        {t(`metrics.${series.metric}`)} · {series.dimension} · {series.scope}
      </figcaption>
      <Chart series={series} t={t} />
      <details>
        <summary className="cursor-pointer text-xs text-muted-foreground">
          {t('valuesSampleCountsAndBreaks')} ({series.points.length})
        </summary>
        <div className="mt-2 overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr>
                {[t('captured'), t('valueAndUnit'), t('samplesDenominator'), t('breaksAndBasis')].map((label) => (
                  <th key={label} className="p-1">
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {series.points.map((point) => (
                <tr key={`${point.snapshotId}:${point.sequence}`} className="border-t align-top">
                  <td className="p-1">
                    {new Date(point.capturedAt).toLocaleString()}
                    <br />#{point.sequence}
                  </td>
                  <td className="p-1">
                    {point.measurement.value === null
                      ? t('unknown')
                      : point.measurement.value.toLocaleString(undefined, { maximumSignificantDigits: 8 })}{' '}
                    {point.measurement.unit}
                    {point.measurement.state === 'estimated' && <span> · {t('estimate')}</span>}
                    {point.measurement.reasonCode && <div>{point.measurement.reasonCode}</div>}
                  </td>
                  <td className="p-1">
                    {point.measurement.sampleCount} / {point.measurement.denominator ?? t('unknown')}
                  </td>
                  <td className="p-1">
                    {point.breakBefore.map((reason) => t(`breaks.${reason}`)).join(' · ') || '—'}
                    <div className="text-muted-foreground">
                      {t('config')} {point.measurement.configurationHash.slice(0, 8)} · {t('definition')}{' '}
                      {point.measurement.definitionHash.slice(0, 8)}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </figure>
  )
}
function TrendBody({ vaultId, source, planId }: Props) {
  const t = useHealthText('trends')
  const filterId = useId(),
    timeId = `${filterId}-time`,
    metricId = `${filterId}-metric`
  const [days, setDays] = useState(30),
    [afterSequence, setAfterSequence] = useState<number>(),
    [metric, setMetric] = useState('all')
  const calendarDay = new Date().toDateString()
  const range = useMemo(() => {
    const tomorrow = new Date(calendarDay)
    tomorrow.setHours(24, 0, 0, 0)
    return { from: tomorrow.getTime() - days * 86400000, to: tomorrow.getTime() }
  }, [days, calendarDay])
  const input: ReadTrendsInput = { vaultId, range, source, planId, afterSequence, limit: 100 }
  const query = useQuery<QualityTrendsView>({
    queryKey: ['knowledgeHealth', vaultId, 'trends', input],
    staleTime: 0,
    gcTime: 0,
    retry: false,
    queryFn: ({ signal }) =>
      healthRequest(signal, async () => {
        const result = await window.jiwei.knowledgeHealth.readTrends(input)
        if (result.ok) {
          const validated = QualityTrendsViewSchema.safeParse(result.data)
          if (!validated.success || validated.data.vaultId !== vaultId) throw new HealthRequestError('INTERNAL')
          return { ok: true, data: validated.data }
        }
        return result
      })
  })
  // A fresh denial or invalidation must not render retained query data. There is
  // no second component-local copy that could resurrect it after a late read.
  const view = query.isSuccess && !query.isFetching ? query.data : null
  const visible = view?.series.filter((series) => metric === 'all' || series.metric === metric) ?? []
  return (
    <section className="space-y-3" aria-label={t('title')}>
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-medium">{t('title')}</h3>
        <div className="flex min-w-0 items-center gap-1">
          <label className="shrink-0 text-xs" htmlFor={timeId}>
            {t('timeRange')}
          </label>
          <NativeSelect
            id={timeId}
            className="h-8 w-auto text-xs"
            value={days}
            onChange={(event) => {
              setDays(Number(event.target.value))
              setAfterSequence(undefined)
            }}
          >
            {[7, 30, 90, 365].map((value) => (
              <NativeSelectOption key={value} value={value}>
                {t('recentDays', { value })}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        <div className="flex min-w-0 items-center gap-1">
          <label className="shrink-0 text-xs" htmlFor={metricId}>
            {t('metric')}
          </label>
          <NativeSelect id={metricId} className="h-8 w-auto text-xs" value={metric} onChange={(event) => setMetric(event.target.value)}>
            <NativeSelectOption value="all">{t('all')}</NativeSelectOption>
            {[...new Set(view?.series.map((series) => series.metric) ?? [])].map((value) => (
              <NativeSelectOption key={value} value={value}>
                {t(`metrics.${value}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        <Button size="sm" variant="outline" onClick={() => void query.refetch()} disabled={query.isFetching}>
          {t('refresh')}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">{t('actualEventObservationsMissingValues')}</p>
      {query.isFetching && (
        <p role="status" className="text-xs">
          {t('readingCurrentlyAuthorizedObservations')}
        </p>
      )}
      {query.isError && (
        <p role="alert" className="text-xs text-destructive">
          {query.error instanceof HealthRequestError ? query.error.code : 'INTERNAL'}
        </p>
      )}
      {view && (
        <div data-testid="quality-trend-body" className="space-y-3">
          <p className="text-xs text-muted-foreground">
            {view.collectionStartedAt === null
              ? t('notCollected')
              : `${t('collectionStarted')}: ${new Date(view.collectionStartedAt).toLocaleString()}`}{' '}
            · {t('currentValuesAreNeverBackfilled')}
            {view.unavailableSamples > 0 && ` · ${t('unavailableObservations')}: ${view.unavailableSamples}`}
          </p>
          {view.emptyReason && (
            <p className="text-sm">
              {view.emptyReason === 'NOT_COLLECTED' ? t('notCollectedNoNumericValues') : t('noObservationsInThisRange')}
            </p>
          )}
          {visible.map((series) => (
            <SeriesView key={series.key} series={series} t={t} />
          ))}
          <div className="flex gap-2">
            {afterSequence !== undefined && (
              <Button data-testid="trends-first" size="sm" variant="outline" onClick={() => setAfterSequence(undefined)}>
                {t('firstPage')}
              </Button>
            )}
            <Button
              data-testid="trends-next"
              size="sm"
              variant="outline"
              disabled={view.nextSequence === null}
              onClick={() => setAfterSequence(view.nextSequence ?? undefined)}
            >
              {t('laterObservations')}
            </Button>
          </div>
        </div>
      )}
    </section>
  )
}
export function QualityTrends(props: Props) {
  return <TrendBody key={JSON.stringify([props.vaultId, props.source, props.planId])} {...props} />
}
