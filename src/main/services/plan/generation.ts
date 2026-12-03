import { z } from 'zod'

const sha = z.string().regex(/^[a-f0-9]{64}$/)
/** Logical request/result hashes, never subscription tokens or prompt copies. */
export const PlanGenerationSchema = z.strictObject({
  id: z.uuidv7(),
  purpose: z.literal('plan.schedule'),
  providerId: z.string().min(1),
  model: z.string().min(1),
  systemHash: sha,
  promptHash: sha,
  resultHash: sha,
  parents: z.array(z.uuidv7())
})
export type PlanGeneration = z.infer<typeof PlanGenerationSchema>
