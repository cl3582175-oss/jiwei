import { z } from 'zod'

/** A range assertion, not proof of native alignment or of the media duration. */
export const MediaTimeRangeSchema = z
  .strictObject({
    startMs: z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER),
    endMs: z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER)
  })
  .refine((range) => range.endMs >= range.startMs, 'Media time range must be ordered')
export type MediaTimeRange = z.infer<typeof MediaTimeRangeSchema>
