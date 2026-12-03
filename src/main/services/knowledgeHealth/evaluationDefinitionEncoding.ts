import { z } from 'zod'
import { BudgetSchema, DomainIdSchema, ModelTargetSchema, Sha256Schema } from '@shared/ragCore'
import { payloadHash } from '../../db/derivedPayloads'

export const KEY = 'knowledgeHealth.evaluationDefinitions.v1',
  schemaVersion = 'evaluation-definitions-v1',
  budget = BudgetSchema.refine(
    (value) => value.currency === 'USD' && value.maxModelCalls > 0 && value.maxTokens > 0 && value.maxDurationMs > 0,
    'Explicit positive USD budgets are required'
  ),
  identitySchema = z.strictObject({
    metricBaseVersion: z.string().min(1).max(48),
    judgePromptHash: Sha256Schema,
    judgeParserHash: Sha256Schema,
    resultKind: z.literal('normal_chain_answer'),
    judgeTarget: ModelTargetSchema,
    generationBudget: budget,
    judgeBudget: budget
  }),
  hashIdentity = (value: z.infer<typeof identitySchema>) =>
    payloadHash(
      JSON.stringify(
        identitySchema.parse({
          metricBaseVersion: value.metricBaseVersion,
          judgePromptHash: value.judgePromptHash,
          judgeParserHash: value.judgeParserHash,
          resultKind: value.resultKind,
          judgeTarget: value.judgeTarget,
          generationBudget: value.generationBudget,
          judgeBudget: value.judgeBudget
        })
      )
    ),
  recordSchema = identitySchema
    .extend({
      configurationId: DomainIdSchema,
      configurationHash: Sha256Schema,
      metricVersion: z.string().min(1).max(128),
      createdAt: z.number().int().nonnegative().safe(),
      createdBy: z.string().min(1).max(128)
    })
    .refine(
      (value) =>
        value.configurationHash === hashIdentity(value) &&
        value.metricVersion === `${value.metricBaseVersion}:config:${value.configurationHash}`,
      'Configuration version/hash mismatch'
    ),
  catalogSchema = z
    .strictObject({ schemaVersion: z.literal(schemaVersion), configurations: z.array(recordSchema).max(1000) })
    .refine(
      (value) =>
        new Set(value.configurations.map((item) => item.configurationId)).size === value.configurations.length &&
        new Set(value.configurations.map((item) => item.configurationHash)).size === value.configurations.length,
      'Duplicate immutable configuration'
    ),
  createSchema = z.strictObject({
    vaultId: z.string().min(1),
    judgeTarget: ModelTargetSchema,
    generationBudget: budget,
    judgeBudget: budget
  }),
  listSchema = z.strictObject({
    vaultId: z.string().min(1),
    pageSize: z.number().int().min(1).max(100).default(50),
    cursor: z.string().min(1).max(4000).optional()
  })
export type StoredConfiguration = z.infer<typeof recordSchema>
export type EvaluationDefinitionConfiguration = Omit<StoredConfiguration, 'createdBy'> & {
  evaluationMode: 'answer'
  dimension: 'answer_quality'
  unit: 'ratio'
  registration: { state: 'registered' | 'unconfigured'; reasonCode: null | 'EVALUATION_PROTOCOL_UNAVAILABLE' }
}
