import { z } from 'zod'
import { MediaTimeRangeSchema } from './mediaTime'
import { DomainIdSchema, HumanMediaTimeSchema, ReasonSchema, SourceSpanRefSchema, measuredSchema } from './ragCore'

/** The central draft schema supplies the existing common patch base. */
export const MediaTimePatchDetailsSchema = z.strictObject({
  type: z.literal('media_time'),
  unitRef: SourceSpanRefSchema,
  mediaRef: SourceSpanRefSchema,
  beforeRange: MediaTimeRangeSchema.nullable(),
  range: MediaTimeRangeSchema.nullable(),
  reason: ReasonSchema
})

export const MediaTimeChangeSchema = z.strictObject({
  nodeId: DomainIdSchema,
  nativeRef: SourceSpanRefSchema,
  before: HumanMediaTimeSchema.nullable(),
  after: HumanMediaTimeSchema.nullable(),
  /** Neither the last observed cue nor recording metadata proves this bound. */
  durationMs: measuredSchema(z.number().finite().nonnegative())
})
export type MediaTimeChange = z.infer<typeof MediaTimeChangeSchema>
