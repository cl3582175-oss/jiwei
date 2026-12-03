import { z } from 'zod'
import { DomainIdSchema, Sha256Schema, SourceRefSchema } from './ragCore'

const count = z.number().int().nonnegative().safe()
const numeric = z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER)
const signed = z.number().finite().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER)
export const TrendMetricSchema = z.enum([
  'coverage_original',
  'coverage_parsed',
  'coverage_chunk',
  'coverage_lexical_index',
  'coverage_vector_index',
  'processing_failures',
  'task_failure',
  'task_duration_ms',
  'sqlite_main_bytes',
  'sqlite_wal_bytes',
  'usage_estimated_usd',
  'actual_billed_usd',
  'evaluation_official',
  'evaluation_diagnostic'
])
export const TrendReasonSchema = z.enum([
  'NOT_COLLECTED',
  'OBSERVATION_UNAVAILABLE',
  'DENOMINATOR_UNKNOWN',
  'ZERO_DENOMINATOR',
  'DURATION_NOT_MEASURED',
  'CLOCK_REVERSED',
  'COST_UNKNOWN',
  'NOT_BILLING',
  'INCOMPLETE_METRIC',
  'AUTHORITY_UNAVAILABLE'
])
export const TrendMeasurementSchema = z
  .strictObject({
    metric: TrendMetricSchema,
    value: signed.nullable(),
    state: z.enum(['known', 'estimated', 'unknown']),
    unit: z.enum(['bytes', 'ms', 'USD', 'ratio', 'unit', 'page', 'row', 'slide', 'cell', 'char', 'character', 'token', 'score']),
    denominator: numeric.nullable(),
    sampleCount: count,
    reasonCode: TrendReasonSchema.nullable(),
    definitionHash: Sha256Schema,
    configurationHash: Sha256Schema,
    dimension: z.enum(['all', 'parse', 'ocr', 'asr', 'semantic_units', 'projection', 'lexical_index', 'vector_index'])
  })
  .superRefine((v, ctx) => {
    if ((v.state === 'unknown') !== (v.value === null) || (v.state === 'unknown') !== (v.reasonCode !== null))
      ctx.addIssue({ code: 'custom', message: 'A missing measurement has no numeric value' })
    if (v.state === 'estimated' && v.metric !== 'usage_estimated_usd')
      ctx.addIssue({ code: 'custom', message: 'Only the usage ledger reports estimates' })
    if (v.value !== null && v.value < 0 && !['evaluation_official', 'evaluation_diagnostic'].includes(v.metric))
      ctx.addIssue({ code: 'custom', message: 'Measured counts and resources cannot be negative' })
  })
export type TrendMeasurement = z.infer<typeof TrendMeasurementSchema>
export type TrendMetric = z.infer<typeof TrendMetricSchema>
export const TrendPayloadSchema = z
  .array(TrendMeasurementSchema)
  .min(1)
  .max(128)
  .refine(
    (values) => new Set(values.map((v) => JSON.stringify([v.metric, v.dimension, v.unit]))).size === values.length,
    'A capture cannot duplicate one measurement'
  )
export const ReadTrendsInputSchema = z
  .strictObject({
    vaultId: z.string().min(1).max(128),
    range: z.strictObject({ from: count, to: count }).refine((v) => v.from < v.to && v.to - v.from <= 366 * 86400000),
    source: SourceRefSchema.optional(),
    planId: DomainIdSchema.optional(),
    afterSequence: count.optional(),
    limit: z.number().int().min(1).max(200).default(100)
  })
  .superRefine((v, ctx) => {
    if (v.source && (v.planId || v.source.vaultId !== v.vaultId))
      ctx.addIssue({ code: 'custom', message: 'Select one source or one evaluation plan in this vault' })
  })
export type ReadTrendsInput = z.input<typeof ReadTrendsInputSchema>
export const TrendBreakSchema = z.enum([
  'first',
  'missing',
  'configuration_changed',
  'definition_changed',
  'denominator_changed',
  'clock_reversed',
  'authority_unavailable',
  'incomparable',
  'range_start'
])
export const TrendPointSchema = z.strictObject({
  snapshotId: DomainIdSchema,
  sequence: count,
  capturedAt: count,
  windowStart: count,
  windowEnd: count,
  measurement: TrendMeasurementSchema,
  breakBefore: z.array(TrendBreakSchema).max(9)
})
export const QualityTrendsViewSchema = z
  .strictObject({
    vaultId: z.string().min(1).max(128),
    range: z.strictObject({ from: count, to: count }),
    collectionStartedAt: count.nullable(),
    sampling: z.literal('event_observations'),
    historicalBackfill: z.literal(false),
    series: z
      .array(
        z.strictObject({
          key: z.string().min(1).max(512),
          metric: TrendMetricSchema,
          dimension: TrendMeasurementSchema.shape.dimension,
          scope: z.enum(['source', 'plan', 'vault']),
          points: z.array(TrendPointSchema).max(200)
        })
      )
      .max(128),
    unavailableSamples: count,
    nextSequence: count.nullable(),
    emptyReason: z.enum(['NOT_COLLECTED', 'NO_SAMPLES_IN_RANGE']).nullable(),
    diskScope: z.literal('registered_sqlite_main_and_wal_only'),
    costScope: z.literal('vault_usage_ledger_unattributed_estimate'),
    billingKnown: z.literal(false)
  })
  .refine((view) => view.series.reduce((sum, item) => sum + item.points.length, 0) <= 1000, 'A response has at most 1000 measured points')
export type QualityTrendsView = z.infer<typeof QualityTrendsViewSchema>
