import { z } from 'zod'
import { ContextPlanSchema, SourceSpanRefSchema, EvidenceRefSchema } from './ragCore'
const id = z.string().min(1).max(256),
  hash = z.string().regex(/^[a-f0-9]{64}$/),
  count = z.number().int().nonnegative().safe()
const reason = z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/)
export const ModelEvidenceAttemptSchema = z
  .strictObject({
    schemaVersion: z.literal('model-evidence-capture-v1'),
    id,
    sequence: count,
    runId: id.nullable(),
    contextPlanId: id.nullable(),
    manifestId: id.nullable(),
    modelProfileId: id.nullable(),
    step: count.nullable(),
    plannedAttempt: count.nullable(),
    protocol: z.enum(['openai', 'anthropic', 'google', 'other']),
    evidence: z.array(
      z.strictObject({
        keyHash: hash,
        versionId: id,
        unitId: id,
        contentHash: hash,
        occurrences: count,
        evidenceRef: EvidenceRefSchema.optional(),
        citationNo: z.number().int().positive().optional()
      })
    ),
    missingKeyHashes: z.array(hash),
    citationNos: z.array(z.number().int().positive()).nullable(),
    citationScopeId: id.nullable().optional(),
    evidenceDigest: hash.nullable(),
    budget: ContextPlanSchema.shape.tokenLedger.nullable(),
    inputTotal: ContextPlanSchema.shape.inputTotal,
    providerInputCount: z.strictObject({ protocol: z.enum(['google', 'anthropic', 'openai']), serializedInputHash: hash }).optional(),
    matchState: z.enum(['verified', 'partial', 'unknown']),
    sendStatus: z.enum(['attempted', 'accepted', 'rejected', 'transport_failed', 'canceled']),
    httpStatus: z.number().int().min(100).max(599).nullable(),
    captureState: z.enum(['complete', 'partial', 'not_collected']),
    reasonCodes: z.array(reason),
    durationMs: z.number().finite().nonnegative().nullable()
  })
  .superRefine((value, ctx) => {
    if (
      value.evidence.some(
        (item) =>
          (item.evidenceRef === undefined) !== (item.citationNo === undefined) ||
          (item.evidenceRef && item.evidenceRef.contentHash !== item.contentHash)
      )
    )
      ctx.addIssue({ code: 'custom', message: 'Citation member binding mismatch' })
    if (
      value.citationNos !== null &&
      (!value.citationScopeId ||
        value.matchState !== 'verified' ||
        new Set(value.citationNos).size !== value.citationNos.length ||
        value.citationNos.length !== value.evidence.length ||
        value.evidence.some((item, index) => item.citationNo !== value.citationNos![index] || !item.evidenceRef || !item.occurrences))
    )
      ctx.addIssue({ code: 'custom', message: 'Citation order must match the immutable observed members' })
    if (
      value.captureState === 'complete' &&
      (value.citationNos === null ||
        !value.evidenceDigest ||
        !value.budget ||
        !value.contextPlanId ||
        !value.modelProfileId ||
        !value.runId ||
        value.missingKeyHashes.length)
    )
      ctx.addIssue({ code: 'custom', message: 'Complete evidence capture requires the declared ledger and context bindings' })
    if (value.sendStatus === 'accepted' && (value.httpStatus === null || value.httpStatus < 200 || value.httpStatus >= 300))
      ctx.addIssue({ code: 'custom', message: 'HTTP acceptance requires an observed successful status' })
  })
export const ContextObservationSchema = z.strictObject({
  planId: id,
  plannerRunId: id,
  modelProfileId: id,
  attempt: count,
  step: count,
  model: id,
  inputHash: hash,
  manifestId: id.nullable(),
  contextCapacity: ContextPlanSchema.shape.contextCapacity,
  tokenLedger: ContextPlanSchema.shape.tokenLedger,
  inputTotal: ContextPlanSchema.shape.inputTotal,
  providerInputCount: z.strictObject({ protocol: z.enum(['google', 'anthropic', 'openai']), serializedInputHash: hash }).optional(),
  budgetState: ContextPlanSchema.shape.budgetState,
  capabilitySource: ContextPlanSchema.shape.capabilitySource,
  facetCoverage: ContextPlanSchema.shape.facetCoverage,
  stopReason: ContextPlanSchema.shape.stopReason,
  evidence: z.array(
    z.strictObject({
      keyHash: hash,
      contentHash: hash,
      versionId: id,
      unitId: id,
      included: z.boolean(),
      sourceSpans: z.array(SourceSpanRefSchema),
      evidenceRef: EvidenceRefSchema.optional(),
      citationNo: z.number().int().positive().optional()
    })
  ),
  evidenceBinding: z.enum(['bound', 'partial', 'snapshot_unavailable'])
})
export type ContextObservation = z.infer<typeof ContextObservationSchema>
export type ObservedModelEvidenceAttempt = z.infer<typeof ModelEvidenceAttemptSchema>

/** Body-free receipt for the exact immutable message namespace. Partial or
 * ephemeral retention does not persist a digest/count of unretained evidence. */
export const CitationLedgerRetentionSchema = z.discriminatedUnion('state', [
  z
    .strictObject({
      schemaVersion: z.literal('message-citation-retention-v1'),
      state: z.literal('complete'),
      registeredEntries: count,
      nextCitationNo: z.number().int().positive().safe(),
      ledgerHash: hash,
      finalCitationNos: z.array(z.number().int().positive().safe())
    })
    .refine(
      (value) =>
        value.nextCitationNo === value.registeredEntries + 1 &&
        new Set(value.finalCitationNos).size === value.finalCitationNos.length &&
        value.finalCitationNos.every((n) => n < value.nextCitationNo)
    ),
  z.strictObject({
    schemaVersion: z.literal('message-citation-retention-v1'),
    state: z.literal('partial'),
    reasonCode: z.enum(['UNRETAINED_EVIDENCE', 'LEDGER_PERSISTENCE_FAILED', 'LEDGER_RETIREMENT_FAILED'])
  }),
  z.strictObject({
    schemaVersion: z.literal('message-citation-retention-v1'),
    state: z.literal('not_retained'),
    reasonCode: z.enum(['EPHEMERAL_OWNER', 'READ_AUTHORITY_ENDED'])
  })
])
export type CitationLedgerRetention = z.infer<typeof CitationLedgerRetentionSchema>
