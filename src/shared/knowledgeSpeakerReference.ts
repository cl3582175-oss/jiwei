import { z } from 'zod'
import { SpeakerReferenceValueSchema } from './personReference'
import { DomainIdSchema, HumanSpeakerReferenceSchema, ReasonSchema, SourceSpanRefSchema } from './ragCore'

/** The central draft contract supplies its existing common patch base. */
export const SpeakerReferencePatchDetailsSchema = z.strictObject({
  type: z.literal('speaker_reference'),
  unitRef: SourceSpanRefSchema,
  mediaRef: SourceSpanRefSchema,
  beforeReference: SpeakerReferenceValueSchema.nullable(),
  reference: SpeakerReferenceValueSchema.nullable(),
  reason: ReasonSchema
})
export const SpeakerReferenceChangeSchema = z.strictObject({
  nodeId: DomainIdSchema,
  nativeRef: SourceSpanRefSchema,
  before: HumanSpeakerReferenceSchema.nullable(),
  after: HumanSpeakerReferenceSchema.nullable()
})
export type SpeakerReferenceChange = z.infer<typeof SpeakerReferenceChangeSchema>
