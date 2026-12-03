import { z } from 'zod'
import { DomainIdSchema, EpochSchema, SourceRefSchema } from './ragCore'
import { LineagePageSchema } from './knowledgeGovernance'
import { RELATIONS } from './graphRelations'

export const GraphQualityLayerSchema = z.enum(['source', 'citation', 'conflict', 'version', 'pending', 'learning'])
export const ReadGraphQualityInputSchema = z
  .strictObject({
    vaultId: z.string().min(1).max(128),
    focus: SourceRefSchema.refine((ref) => ref.entityType === 'note' || ref.entityType === 'source').optional(),
    depth: z.number().int().min(0).max(3).default(2),
    nodeLimit: z.number().int().min(1).max(300).default(100),
    layers: z
      .array(GraphQualityLayerSchema)
      .min(1)
      .max(6)
      .refine((values) => new Set(values).size === values.length)
      .default(['source', 'citation', 'conflict', 'version', 'pending', 'learning'])
  })
  .refine((input) => !input.focus || input.focus.vaultId === input.vaultId)
const key = z.string().min(1).max(256),
  mastery = z.enum(['blank', 'new', 'weak', 'learning', 'solid']),
  reason = z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/)
const node = z.strictObject({
  key,
  type: z.enum(['note', 'source']),
  id: z.string().min(1).max(200),
  title: z.string().max(2048),
  categoryId: z.null(),
  weight: z.number().finite().nonnegative(),
  mastery: mastery.nullable(),
  excerpt: z.literal(''),
  status: z.enum(['active', 'outdated', 'disputed']).nullable(),
  createdAt: EpochSchema
})
export const GraphQualityViewSchema = z.strictObject({
  vaultId: z.string().min(1).max(128),
  focus: SourceRefSchema.nullable(),
  snapshotAt: EpochSchema,
  policyEpoch: EpochSchema,
  state: z.enum(['partial', 'not_collected']),
  reasonCodes: z.array(reason).max(32),
  nodeLimit: z.number().int().min(1).max(300),
  graph: z.strictObject({
    nodes: z.array(node).max(300),
    edges: z
      .array(
        z.strictObject({
          from: key,
          to: key,
          kind: z.enum(['reference', 'related', 'source']),
          relation: z.enum(RELATIONS),
          status: z.enum(['confirmed', 'suggested']),
          linkId: z.string().min(1).max(200),
          reason: z.null()
        })
      )
      .max(2400),
    categories: z.array(z.never()).max(0)
  }),
  nodes: z
    .array(
      z.strictObject({
        key,
        ref: SourceRefSchema,
        titleTruncated: z.boolean(),
        sourceEpoch: EpochSchema.nullable(),
        activeRevisionId: DomainIdSchema.nullable(),
        versionState: z.enum(['epoch_current', 'outdated', 'unavailable', 'not_collected', 'not_requested']),
        ownedCandidates: z.array(DomainIdSchema).max(10),
        candidateState: z.enum(['partial', 'not_requested']),
        pendingRelation: z.boolean(),
        conflictRelation: z.boolean(),
        learning: z.strictObject({ state: z.enum(['known', 'unknown', 'not_applicable', 'not_requested']), value: mastery.nullable() })
      })
    )
    .max(300),
  detail: z
    .strictObject({
      ref: SourceRefSchema,
      lineage: LineagePageSchema.nullable(),
      conflicts: z
        .array(
          z.strictObject({
            id: DomainIdSchema,
            messageId: DomainIdSchema,
            conversationId: z.string().min(1).max(128),
            version: EpochSchema,
            humanVerdict: z.enum(['supported', 'contradicted', 'not_found', 'pending']).nullable(),
            semanticSupport: z.literal('unverified')
          })
        )
        .max(50),
      conflictState: z.enum(['partial', 'not_collected', 'not_requested'])
    })
    .nullable()
})
export type GraphQualityView = z.infer<typeof GraphQualityViewSchema>
export type ReadGraphQualityInput = z.input<typeof ReadGraphQualityInputSchema>
