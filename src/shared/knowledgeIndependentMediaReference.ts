import { z } from 'zod'
import { DomainIdSchema, Sha256Schema, SourceRefSchema } from './ragCore'

export const INDEPENDENT_MEDIA_REFERENCE_LIMITS = {
  originalBytes: 64 * 1024 * 1024,
  transcriptBytes: 2 * 1024 * 1024,
  payloadBytes: 3 * 1024 * 1024,
  recordsPerSource: 128
} as const

const source = SourceRefSchema.refine((ref) => ref.entityType === 'source', 'An original media source is required')
const nonblank = z.string().refine((value) => value.trim().length > 0, 'A nonblank human input is required')
export const IndependentMediaReferenceRangeSchema = z.strictObject({
  startMs: z.literal(0),
  endMs: z.number().finite().positive()
})
const identity = {
  referenceId: DomainIdSchema,
  ref: source,
  format: z.literal('wav'),
  originalHash: Sha256Schema,
  range: IndependentMediaReferenceRangeSchema,
  coverage: z.literal('full_source'),
  transcriptHash: Sha256Schema
} as const
const humanIdentity = z.strictObject({
  authorRef: z.string().min(1).max(128),
  confirmedAt: z.number().int().positive().safe()
})

/** Main derives identity/time/hashes. A checked box is a human declaration,
 * never proof inferred from a candidate, ASR output or an authored TTS recipe. */
export const SaveIndependentMediaReferenceInputSchema = z.strictObject({
  ref: source,
  referenceId: DomainIdSchema,
  originalHash: Sha256Schema,
  range: IndependentMediaReferenceRangeSchema,
  coverage: z.literal('full_source'),
  transcript: nonblank.max(1_000_000),
  basis: nonblank.max(8000),
  confirmedIndependentListening: z.literal(true)
})
export type SaveIndependentMediaReferenceInput = z.infer<typeof SaveIndependentMediaReferenceInputSchema>
export const PrepareIndependentMediaReferenceInputSchema = z.strictObject({ ref: source })
export const ReadIndependentMediaReferenceInputSchema = z.strictObject({ ref: source, referenceId: DomainIdSchema })

export const IndependentMediaReferenceSummarySchema = z.strictObject({
  ...identity,
  referenceHash: Sha256Schema,
  humanOrigin: humanIdentity
})
export type IndependentMediaReferenceSummary = z.infer<typeof IndependentMediaReferenceSummarySchema>
export type IndependentMediaReferenceReceipt = IndependentMediaReferenceSummary

export const IndependentMediaReferenceSchema = z.strictObject({
  ...identity,
  schemaVersion: z.literal('independent-human-media-reference-v1'),
  referenceHash: Sha256Schema,
  transcript: nonblank.max(1_000_000),
  humanOrigin: humanIdentity.extend({ basis: nonblank.max(8000) })
})
export type IndependentMediaReference = z.infer<typeof IndependentMediaReferenceSchema>
export const IndependentMediaReferencePreparationSchema = z.strictObject({
  schemaVersion: z.literal('independent-media-reference-preparation-v1'),
  ref: source,
  format: z.literal('wav'),
  originalHash: Sha256Schema,
  range: IndependentMediaReferenceRangeSchema,
  coverage: z.literal('full_source'),
  existingReference: IndependentMediaReferenceSummarySchema.nullable()
})
export type IndependentMediaReferencePreparation = z.infer<typeof IndependentMediaReferencePreparationSchema>
