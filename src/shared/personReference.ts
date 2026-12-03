import { z } from 'zod'

/** An opaque reference into the actual personal database, never its contents. */
export const PersonReferenceSchema = z.strictObject({
  profileRef: z.uuid({ version: 'v7' }),
  personId: z.string().min(1).max(64),
  creationRef: z.string().regex(/^[a-f0-9]{64}$/)
})
export type PersonReference = z.infer<typeof PersonReferenceSchema>
export const SpeakerReferenceValueSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('person'), personRef: PersonReferenceSchema }),
  z.strictObject({ kind: z.literal('label'), label: z.string().trim().min(1).max(120) })
])
export type SpeakerReferenceValue = z.infer<typeof SpeakerReferenceValueSchema>
export const PersonReferenceReadabilitySchema = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('available') }),
  z.strictObject({ state: z.literal('not_applicable') }),
  z.strictObject({ state: z.enum(['unknown', 'unavailable']), reasonCode: z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/) })
])
export type PersonReferenceReadability = z.infer<typeof PersonReferenceReadabilitySchema>
/** Display names are transient picker metadata; they are not reference values. */
export const PersonReferenceChoiceSchema = z.strictObject({ personRef: PersonReferenceSchema, name: z.string().min(1).max(100) })
