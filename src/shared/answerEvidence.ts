import { z } from 'zod'
import { EvidenceRefSchema, LegacyIdSchema, ReasonSchema, Sha256Schema, SourceRefSchema } from './ragCore'
import type { AnswerReadingInspection } from './knowledgeHealth'
import { SELECTED_TEXT_VIEWS } from './types'

const count = z.number().int().nonnegative().safe()
const lookup = z.enum(['hit', 'not_hit', 'not_ready', 'not_searched', 'unknown'])
const reading = z
  .strictObject({
    state: z.enum(['read', 'unread', 'not_ready', 'unknown']),
    basis: z.literal('accepted_transport'),
    evidenceRefs: z.array(EvidenceRefSchema)
  })
  .refine((value) => (value.state === 'read') === value.evidenceRefs.length > 0)
/** A display projection of the producer's actual receipt. It never parses the
 * rest of a message context into renderer-visible data or infers an absence. */
export const AnswerReadingInspectionSchema: z.ZodType<AnswerReadingInspection> = z
  .strictObject({
    version: z.literal('answer-reading-inspection-v2'),
    scope: z.strictObject({ requestId: LegacyIdSchema, scopeHash: Sha256Schema, queryPlanId: LegacyIdSchema.nullable() }),
    inputs: z.array(
      z.strictObject({
        rootRef: SourceRefSchema,
        versionId: LegacyIdSchema.nullable(),
        state: z.enum(['selected', 'not_ready', 'unknown']),
        reasonCode: ReasonSchema.nullable(),
        reading,
        lookup: z.strictObject({ state: lookup, returnedEvidenceCount: count.nullable() })
      })
    ),
    lookup: z.strictObject({
      phase: z.literal('initial_retrieval'),
      state: lookup,
      availability: z.enum(['empty_domain', 'ready', 'partial', 'not_ready', 'skipped']).nullable(),
      method: z.enum(['none', 'lexical', 'hybrid']),
      returnedEvidenceCount: count.nullable(),
      reasonCodes: z.array(ReasonSchema),
      sourceAbsence: z.literal('unverified')
    }),
    checkState: z.enum(['checked', 'partial', 'not_checked']),
    checkReasonCodes: z.array(ReasonSchema),
    checkBudget: z.strictObject({ maxRanges: count, maxIdentifiers: count, skippedRanges: count, skippedIdentifiers: count }),
    checks: z.array(
      z.strictObject({
        evidenceRef: EvidenceRefSchema,
        rootRef: SourceRefSchema,
        versionId: LegacyIdSchema,
        unitId: LegacyIdSchema,
        textView: z.enum(SELECTED_TEXT_VIEWS),
        textRange: z.strictObject({ start: count, end: count }).refine((range) => range.end > range.start),
        originalTextHash: Sha256Schema,
        scope: z.literal('checked_text_range'),
        method: z.literal('normalized_identifier_match_v1'),
        identifiers: z.array(z.strictObject({ normalized: z.string().min(1), state: z.enum(['present', 'not_contained']) })),
        sourceAbsence: z.literal('unverified')
      })
    )
  })
  .superRefine((value, context) => {
    for (const check of value.checks) {
      const input = value.inputs.find((item) => JSON.stringify(item.rootRef) === JSON.stringify(check.rootRef))
      if (
        !input ||
        input.versionId !== check.versionId ||
        !input.reading.evidenceRefs.some((ref) => JSON.stringify(ref) === JSON.stringify(check.evidenceRef))
      )
        context.addIssue({ code: 'custom', message: 'Checked ranges require their actual accepted input' })
    }
  })

export const AnswerSupportSentencesSchema = z
  .array(
    z.strictObject({
      id: z.number().int().positive(),
      verdict: z.enum(['supported', 'partially_supported', 'unsupported', 'not_applicable'])
    })
  )
  .min(1)
  .max(24)
export const AnswerModelCheckSchema = z.strictObject({
  answerHash: Sha256Schema,
  state: z.enum(['supported', 'partial', 'unsupported']),
  sentences: AnswerSupportSentencesSchema
})
export type AnswerModelCheck = z.infer<typeof AnswerModelCheckSchema>

/** The four axes keep the producer's scales and unknown states. This is a
 * whitelist projection, not an accuracy estimator or a second assessment. */
export const AnswerCoverageSchema = z.object({
  version: z.literal('evidence-coverage-v1'),
  inputBasis: z.literal('accepted_transport'),
  relevance: z.strictObject({
    state: z.enum(['none', 'unknown', 'strong', 'weak']),
    method: z.enum(['semantic_similarity', 'ranking_only', 'none']),
    measured: count,
    maximum: z.number().finite().nullable()
  }),
  facets: z.array(
    z.object({
      id: LegacyIdSchema,
      state: z.enum(['covered', 'partial', 'unread', 'unknown']),
      requiredFields: z.array(z.string()),
      missingFields: z.array(z.string()),
      conflictingFields: z.array(z.string()),
      reasonCodes: z.array(ReasonSchema)
    })
  ),
  sourceCompleteness: z.enum(['full', 'partial', 'unread', 'unknown']),
  answerSupport: z.strictObject({
    state: z.enum(['not_generated', 'unverified']),
    citationState: z.enum(['not_generated', 'linked', 'missing', 'invalid']),
    accuracy: z.null(),
    invalidCitationNumbers: z.array(z.number().int().positive()),
    reasonCodes: z.array(ReasonSchema),
    modelCheck: AnswerModelCheckSchema.optional()
  })
})
export type AnswerCoverage = z.infer<typeof AnswerCoverageSchema>
