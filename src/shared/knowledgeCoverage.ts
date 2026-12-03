import { z } from 'zod'
import {
  DomainIdSchema,
  LegacyIdSchema,
  Sha256Schema,
  ReasonSchema,
  SourceRefSchema,
  SourceSpanRefSchema,
  EvidenceRefSchema,
  TokenMeasurementSchema,
  measuredSchema,
  sameSource
} from './ragCore'
import { SELECTED_TEXT_VIEWS } from './types'
import type { ReexecutionRequest } from './knowledgeHealth'

export const CoverageReadInputSchema = z.strictObject({
  vaultId: LegacyIdSchema,
  runId: DomainIdSchema,
  conversationId: LegacyIdSchema.optional(),
  cursor: z.string().min(1).max(200).optional(),
  pageSize: z.number().int().min(1).max(50).default(50)
})
export type CoverageReadInput = z.input<typeof CoverageReadInputSchema>
export const CoverageSupplementInputSchema = z
  .strictObject({
    vaultId: LegacyIdSchema,
    runId: DomainIdSchema,
    conversationId: LegacyIdSchema.optional(),
    cellKey: Sha256Schema,
    sourceRefs: z.array(SourceRefSchema).min(1).max(200)
  })
  .refine((value) => value.sourceRefs.every((ref) => ref.vaultId === value.vaultId), 'Supplement sources belong to the selected vault')
export type CoverageSupplementInput = z.infer<typeof CoverageSupplementInputSchema>

const reading = z.enum(['read', 'unread', 'not_ready', 'unknown'])
const lookup = z.enum(['hit', 'not_hit', 'not_ready', 'not_searched', 'unknown'])
export const CoverageWitnessSchema = z
  .strictObject({
    evidenceRef: EvidenceRefSchema,
    rootRef: SourceRefSchema,
    versionId: LegacyIdSchema,
    unitId: LegacyIdSchema,
    textView: z.enum(SELECTED_TEXT_VIEWS),
    textRange: z.strictObject({ start: z.number().int().nonnegative(), end: z.number().int().nonnegative() }),
    originalTextHash: Sha256Schema,
    nativeRefs: z.array(SourceSpanRefSchema).max(200)
  })
  .refine(
    (value) =>
      value.textRange.end > value.textRange.start &&
      value.nativeRefs.every((span) => sameSource(span.rootRef, value.rootRef) && span.revisionId === value.versionId),
    'Evidence retains its actual selected range, source and version'
  )
export type CoverageWitness = z.infer<typeof CoverageWitnessSchema>
export const CoverageWitnessInputSchema = CoverageReadInputSchema.pick({ vaultId: true, runId: true, conversationId: true })
  .extend({
    cellKey: Sha256Schema,
    witness: CoverageWitnessSchema
  })
  .refine((value) => value.witness.rootRef.vaultId === value.vaultId, 'Witness belongs to this vault')
export type CoverageWitnessInput = z.infer<typeof CoverageWitnessInputSchema>
export const CoverageWitnessViewSchema = z.discriminatedUnion('state', [
  z.strictObject({
    state: z.literal('available'),
    vaultId: LegacyIdSchema,
    runId: DomainIdSchema,
    cellKey: Sha256Schema,
    witness: CoverageWitnessSchema,
    text: z.string().max(8 * 1024 * 1024),
    textBasis: z.literal('retained_registered_range'),
    sourceCompleteness: z.literal('unknown'),
    reasonCodes: z.array(ReasonSchema).min(1).max(64)
  }),
  z.strictObject({
    state: z.enum(['restricted', 'expired', 'not_collected']),
    vaultId: LegacyIdSchema,
    runId: DomainIdSchema,
    cellKey: Sha256Schema,
    witness: z.null(),
    text: z.null(),
    textBasis: z.literal('retained_registered_range'),
    sourceCompleteness: z.literal('unknown'),
    reasonCodes: z.array(ReasonSchema).min(1).max(64)
  })
])
export type CoverageWitnessView = z.infer<typeof CoverageWitnessViewSchema>
export const CoverageCellSchema = z
  .strictObject({
    key: Sha256Schema,
    facetId: DomainIdSchema,
    objectKey: Sha256Schema,
    objectLabel: z.string().min(1).max(40001),
    objectBasis: z.enum(['explicit_identifier', 'query_focus', 'query_facet']),
    field: z.string().min(1).max(40001).nullable(),
    fieldState: z.enum(['literal_witness', 'conflict', 'not_supplied', 'unverified', 'unknown']),
    reading,
    readingBasis: z.literal('accepted_transport_ranges'),
    lookup,
    lookupBasis: z.literal('recorded_facet_queries'),
    witnesses: z.array(CoverageWitnessSchema).max(256),
    sourceAbsence: z.literal('unverified'),
    reasonCodes: z.array(ReasonSchema).min(1).max(64)
  })
  .superRefine((value, context) => {
    if ((value.fieldState === 'literal_witness' || value.fieldState === 'conflict') && (!value.field || !value.witnesses.length))
      context.addIssue({ code: 'custom', message: 'Field evidence requires actual accepted range witnesses' })
    if (value.witnesses.length && value.reading !== 'read')
      context.addIssue({ code: 'custom', message: 'Accepted field witnesses must retain their independent read state' })
  })
export type CoverageCell = z.infer<typeof CoverageCellSchema>
const availability = z.enum(['available', 'restricted', 'expired', 'not_collected'])
const count = measuredSchema(z.number().int().nonnegative().safe())
export const CoverageMatrixSchema = z
  .strictObject({
    state: availability,
    vaultId: LegacyIdSchema,
    runId: DomainIdSchema,
    queryPlanId: DomainIdSchema.nullable(),
    scopeHash: Sha256Schema.nullable(),
    cells: z.array(CoverageCellSchema).max(50),
    total: count,
    nextCursor: z.string().min(1).max(200).nullable(),
    sources: z.array(z.strictObject({ ref: SourceRefSchema, title: z.string().max(1000000).nullable(), reading, lookup })).max(200),
    sourceTotal: count,
    sourceCompleteness: z.enum(['full', 'partial', 'unread', 'unknown']),
    answerSupport: z.literal('unverified'),
    sourceAbsence: z.literal('unverified'),
    reasonCodes: z.array(ReasonSchema).min(1).max(64)
  })
  .superRefine((value, context) => {
    if (new Set(value.cells.map((cell) => cell.key)).size !== value.cells.length)
      context.addIssue({ code: 'custom', message: 'A page cannot duplicate a coverage cell' })
    if (
      value.state !== 'available' &&
      (value.cells.length ||
        value.sources.length ||
        value.queryPlanId ||
        value.scopeHash ||
        value.total.state === 'known' ||
        value.sourceTotal.state === 'known' ||
        value.nextCursor)
    )
      context.addIssue({ code: 'custom', message: 'Unavailable coverage cannot disclose historical source, field or count metadata' })
    if (
      value.sources.some((source) => source.ref.vaultId !== value.vaultId) ||
      value.cells.some((cell) => cell.witnesses.some((witness) => witness.rootRef.vaultId !== value.vaultId))
    )
      context.addIssue({ code: 'custom', message: 'Coverage cannot substitute evidence from another vault' })
  })
export type CoverageMatrixView = z.infer<typeof CoverageMatrixSchema>

const measurement = measuredSchema(z.number().nonnegative().finite())
export const ResourceObservationSchema = z
  .strictObject({
    key: Sha256Schema,
    kind: z.enum(['retrieval', 'context', 'transport']),
    ownerRef: LegacyIdSchema,
    sequence: z.number().int().nonnegative(),
    stage: z.string().min(1).max(128),
    status: z.string().min(1).max(128),
    durationMs: measurement,
    timingBasis: z.enum(['recorded_duration', 'shared_lexical_batch', 'not_collected']),
    /** Traces have no unified wall-clock start. Sequence is not a timestamp. */
    startMs: z.strictObject({ state: z.literal('unknown'), value: z.null(), reasonCode: ReasonSchema }),
    inputCount: TokenMeasurementSchema,
    inputBasis: z.enum(['serialized_input_count', 'not_collected']),
    tokenLedger: z.array(z.strictObject({ component: z.string().min(1).max(64), measurement: TokenMeasurementSchema })).max(11),
    actualUsage: z.strictObject({ state: z.literal('unknown'), value: z.null(), reasonCode: ReasonSchema }),
    cost: z.strictObject({ state: z.literal('unknown'), value: z.null(), reasonCode: ReasonSchema }),
    reasonCodes: z.array(ReasonSchema).min(1).max(64)
  })
  .superRefine((value, context) => {
    if (value.durationMs.state === 'known' && value.timingBasis === 'not_collected')
      context.addIssue({ code: 'custom', message: 'Known duration requires a recorded timing basis' })
    if (value.inputCount.state !== 'unknown' && value.inputBasis === 'not_collected')
      context.addIssue({ code: 'custom', message: 'Known input count requires its actual count basis' })
  })
export type ResourceObservation = z.infer<typeof ResourceObservationSchema>
export const ResourceWaterfallSchema = z
  .strictObject({
    state: availability,
    vaultId: LegacyIdSchema,
    runId: DomainIdSchema,
    rows: z.array(ResourceObservationSchema).max(50),
    total: count,
    nextCursor: z.string().min(1).max(200).nullable(),
    elapsedMs: z.strictObject({ state: z.literal('unknown'), value: z.null(), reasonCode: ReasonSchema }),
    cost: z.strictObject({ state: z.literal('unknown'), value: z.null(), reasonCode: ReasonSchema }),
    cpu: z.strictObject({ state: z.literal('unknown'), value: z.null(), reasonCode: ReasonSchema }),
    memoryBytes: z.strictObject({ state: z.literal('unknown'), value: z.null(), reasonCode: ReasonSchema }),
    reasonCodes: z.array(ReasonSchema).min(1).max(64)
  })
  .superRefine((value, context) => {
    if (value.state !== 'available' && (value.rows.length || value.total.state === 'known' || value.nextCursor))
      context.addIssue({ code: 'custom', message: 'Unavailable resources cannot disclose retained trace measurements' })
  })
export type ResourceWaterfallView = z.infer<typeof ResourceWaterfallSchema>
export type CoverageSupplement =
  | { state: 'ready'; cellKey: string; request: ReexecutionRequest; reasonCodes: string[] }
  | { state: 'blocked'; cellKey: string; request: null; reasonCodes: string[] }
