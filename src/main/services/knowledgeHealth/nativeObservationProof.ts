import { z } from 'zod'

/** Immutable provenance shape; reading it does not load observation producers,
 * source permissions, lifecycle owners or representation stores. */
export const NativeObservationProofSchema = z.strictObject({
  version: z.literal(1),
  hash: z.string().regex(/^[a-f0-9]{64}$/),
  rootEpoch: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  assets: z
    .array(z.strictObject({ id: z.string().regex(/^[a-f0-9]{64}$/), epoch: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) }))
    .max(100000)
})
export type NativeObservationProof = z.infer<typeof NativeObservationProofSchema>
