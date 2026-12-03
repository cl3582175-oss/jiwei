import { z } from 'zod'
import { LegacyIdSchema, Sha256Schema } from './ragCore'

/** The diagnostic producer and public controls share one policy contract. */
export const TraceRetentionPolicySchema = z.strictObject({
  enabled: z.boolean(),
  maxAgeDays: z.number().int().min(1).max(3650),
  maxRecords: z.number().int().min(1).max(100000),
  maxBytes: z
    .number()
    .int()
    .min(1)
    .max(1024 * 1024 * 1024)
})
export type TraceRetentionPolicy = z.infer<typeof TraceRetentionPolicySchema>
export const ReadTraceRetentionPolicyInputSchema = z.strictObject({ vaultId: LegacyIdSchema })
export const SetTraceRetentionPolicyInputSchema = z.strictObject({
  vaultId: LegacyIdSchema,
  expectedPolicyHash: Sha256Schema,
  policy: TraceRetentionPolicySchema,
  confirmation: z.literal('apply_retention_and_cleanup')
})
export const TraceRetentionPolicyViewSchema = z.strictObject({
  vaultId: LegacyIdSchema,
  policy: TraceRetentionPolicySchema,
  policyHash: Sha256Schema
})
export const TraceRetentionPolicyResultSchema = TraceRetentionPolicyViewSchema.extend({
  retained: z.number().int().nonnegative().safe(),
  bytes: z.number().int().nonnegative().safe(),
  overCapacity: z.boolean()
})
export type TraceRetentionPolicyView = z.infer<typeof TraceRetentionPolicyViewSchema>
export type TraceRetentionPolicyResult = z.infer<typeof TraceRetentionPolicyResultSchema>
