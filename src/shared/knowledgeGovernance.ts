import { z } from 'zod'
import {
  DomainIdSchema,
  LegacyIdSchema,
  ReasonSchema,
  SourceRefSchema,
  SourceSpanRefSchema,
  Sha256Schema,
  EvidenceRefSchema,
  measuredSchema,
  type Measured
} from './ragCore'

export const GovernanceRevisionTargetSchema = z.strictObject({
  type: z.literal('revision'),
  ref: SourceRefSchema,
  revisionId: DomainIdSchema
})
export const GovernanceUnitTargetSchema = z.strictObject({ type: z.literal('unit'), span: SourceSpanRefSchema })
export const GovernanceManifestTargetSchema = z.strictObject({
  type: z.literal('manifest'),
  vaultId: LegacyIdSchema,
  manifestId: DomainIdSchema
})
export const GovernancePublicationTargetSchema = z.strictObject({
  type: z.literal('publication'),
  vaultId: LegacyIdSchema,
  publicationId: DomainIdSchema
})
export const GovernanceCitationTargetSchema = z.strictObject({
  type: z.literal('citation'),
  vaultId: LegacyIdSchema,
  citationEntryId: DomainIdSchema,
  scopeType: z.enum(['message', 'artifact']),
  scopeId: LegacyIdSchema
})

/** Read projections of existing domain identities. These DTOs create no graph,
 * audit row, source span, current-version inference or read/write authority. */
export const GovernanceTargetSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('source'), ref: SourceRefSchema }),
  GovernanceRevisionTargetSchema,
  GovernanceUnitTargetSchema,
  z.strictObject({ type: z.literal('draft'), ref: SourceRefSchema, revisionId: DomainIdSchema, draftId: DomainIdSchema }),
  z.strictObject({ type: z.literal('constraint'), ref: SourceRefSchema, revisionId: DomainIdSchema, constraintId: DomainIdSchema }),
  GovernanceManifestTargetSchema,
  GovernancePublicationTargetSchema,
  z.strictObject({ type: z.literal('run'), vaultId: LegacyIdSchema, runId: DomainIdSchema }),
  GovernanceCitationTargetSchema
])
export type GovernanceTarget = z.infer<typeof GovernanceTargetSchema>
export const governanceTargetVault = (target: GovernanceTarget): string =>
  target.type === 'unit' ? target.span.rootRef.vaultId : 'ref' in target ? target.ref.vaultId : target.vaultId
export const GovernanceVisibilitySchema = z.enum(['available', 'restricted', 'broken', 'expired', 'not_collected'])
export const GovernanceProvenanceSchema = z.strictObject({
  table: z.enum([
    'sources',
    'notes',
    'representation_revisions',
    'parser_artifacts',
    'representation_units',
    'retrieval_chunk_revisions',
    'representation_drafts',
    'representation_draft_edits',
    'manual_unit_constraints',
    'override_rebase_plans',
    'override_rebase_decisions',
    'override_rebase_edits',
    'index_manifests',
    'index_manifest_entries',
    'index_publications',
    'index_candidate_decisions',
    'rag_runs',
    'rag_candidates',
    'model_evidence_attempts',
    'citation_entries',
    'citation_send_members',
    'answer_evidence_links',
    'evidence_snapshots',
    'evidence_bundles',
    'evidence_bundle_members',
    'artifact_dependencies',
    'knowledge_lineage'
  ]),
  id: LegacyIdSchema
})
const reason = ReasonSchema.regex(/^[A-Z][A-Z0-9_]{0,127}$/)
const entryId = z.string().min(1).max(256)
export const LineageEntrySchema = z
  .strictObject({
    id: entryId,
    from: GovernanceTargetSchema,
    to: GovernanceTargetSchema,
    relation: z.enum([
      'derived_from',
      'corrected_from',
      'published_as',
      'cited_by',
      'contains',
      'rebased_to',
      'bound_to',
      'retrieved_in',
      'applied_to'
    ]),
    basis: z.enum(['parser', 'human', 'model', 'system']),
    validation: z.enum(['verified', 'suggested', 'invalid']),
    visibility: GovernanceVisibilitySchema,
    reasonCode: reason.nullable(),
    provenance: z.array(GovernanceProvenanceSchema).min(1).max(16)
  })
  .superRefine((entry, context) => {
    if (governanceTargetVault(entry.from) !== governanceTargetVault(entry.to))
      context.addIssue({ code: 'custom', message: 'Cross-vault lineage is not a local metadata edge' })
  })
export type LineageEntry = z.infer<typeof LineageEntrySchema>
export const HistoryEntrySchema = z.strictObject({
  id: entryId,
  ref: SourceRefSchema,
  revisionId: DomainIdSchema.nullable(),
  target: GovernanceTargetSchema,
  action: z.enum(['parse', 'draft', 'correction', 'build', 'publication', 'rollback', 'rejection', 'rebase', 'unknown']),
  at: z.number().finite(),
  auditId: DomainIdSchema.nullable(),
  author: z.enum(['human', 'machine']).nullable(),
  /** Only an independently safe reason code; body-bearing user reasons stay in
   * their existing authorized detail reader, never this metadata projection. */
  reason: reason.nullable(),
  visibility: GovernanceVisibilitySchema,
  reasonCode: reason.nullable(),
  provenance: z.array(GovernanceProvenanceSchema).min(1).max(16)
})
export type HistoryEntry = z.infer<typeof HistoryEntrySchema>
export const GovernanceReadInputSchema = z.strictObject({
  ref: SourceRefSchema,
  revisionId: DomainIdSchema.optional(),
  cursor: z.string().min(1).max(200).optional()
})
export type GovernanceReadInput = z.infer<typeof GovernanceReadInputSchema>
export const GovernanceSubjectSchema = z.strictObject({
  target: GovernanceTargetSchema,
  visibility: GovernanceVisibilitySchema,
  reasonCode: reason.nullable()
})
export const GovernanceCoverageSchema = z.strictObject({
  state: z.enum(['partial', 'not_collected', 'restricted']),
  reasonCodes: z.array(reason).min(1).max(32)
})
export function governancePageSchema<T extends z.ZodType>(item: T) {
  return z
    .strictObject({
      subject: GovernanceSubjectSchema,
      coverage: GovernanceCoverageSchema,
      items: z.array(item).max(50),
      nextCursor: z.string().min(1).max(200).nullable(),
      total: measuredSchema(z.number().int().nonnegative().safe())
    })
    .superRefine((page, context) => {
      if (page.subject.visibility === 'restricted' || page.coverage.state === 'restricted') {
        if (page.items.length || page.nextCursor !== null || page.total.state !== 'unknown')
          context.addIssue({ code: 'custom', message: 'A restricted subject cannot disclose record identities or counts' })
      }
    })
}
export const LineagePageSchema = governancePageSchema(LineageEntrySchema)
export const HistoryPageSchema = governancePageSchema(HistoryEntrySchema)
export type GovernancePage<T> = {
  subject: z.infer<typeof GovernanceSubjectSchema>
  coverage: z.infer<typeof GovernanceCoverageSchema>
  items: T[]
  nextCursor: string | null
  total: Measured<number>
}
export type LineagePage = z.infer<typeof LineagePageSchema>
export type HistoryPage = z.infer<typeof HistoryPageSchema>

export const GovernanceDetailTargetSchema = z.discriminatedUnion('type', [
  GovernanceManifestTargetSchema,
  GovernancePublicationTargetSchema,
  GovernanceCitationTargetSchema
])
export const GovernanceDetailInputSchema = z.strictObject({
  ref: SourceRefSchema,
  target: GovernanceDetailTargetSchema,
  cursor: z.string().min(1).max(200).optional(),
  pageSize: z.number().int().min(1).max(50).optional()
})
export type GovernanceDetailInput = z.infer<typeof GovernanceDetailInputSchema>
export const GovernanceDetailItemSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('member'), target: GovernanceRevisionTargetSchema }),
  z.strictObject({ type: z.literal('location'), span: SourceSpanRefSchema, target: GovernanceUnitTargetSchema.nullable() }),
  z.strictObject({ type: z.literal('related'), target: GovernanceTargetSchema })
])
const manifestPointer = z.strictObject({ target: GovernanceManifestTargetSchema, sequence: z.number().int().positive().safe() })
const detail = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('manifest'),
    purpose: z.enum(['ingest', 'health_correction']),
    state: z.string().min(1).max(64),
    memberHash: Sha256Schema,
    base: GovernanceManifestTargetSchema.nullable(),
    active: manifestPointer.nullable(),
    embeddingProfileId: DomainIdSchema.nullable(),
    compatibilityEpoch: DomainIdSchema.nullable()
  }),
  z.strictObject({
    type: z.literal('publication'),
    action: z.enum(['publish', 'rollback']),
    at: z.number().int().nonnegative().safe(),
    from: GovernanceManifestTargetSchema.nullable(),
    to: GovernanceManifestTargetSchema,
    rollbackOf: GovernancePublicationTargetSchema.nullable(),
    sequence: measuredSchema(z.number().int().positive().safe()),
    gate: z
      .strictObject({
        gateRunId: DomainIdSchema,
        evalRunId: DomainIdSchema,
        policyId: DomainIdSchema,
        decision: z.enum(['pass', 'blocked', 'unconfigured', 'incomparable'])
      })
      .nullable()
  }),
  z.strictObject({
    type: z.literal('citation'),
    scopeType: z.literal('message'),
    scopeId: LegacyIdSchema,
    citationNo: z.number().int().positive().safe(),
    retired: z.boolean(),
    evidenceRef: EvidenceRefSchema,
    sendCertification: z.enum(['formal_send_members', 'message_receipt_only'])
  })
])
export const GovernanceDetailSchema = z
  .discriminatedUnion('state', [
    z.strictObject({
      state: z.literal('available'),
      subject: GovernanceSubjectSchema,
      detail,
      items: z.array(GovernanceDetailItemSchema).max(50),
      nextCursor: z.string().min(1).max(200).nullable(),
      total: measuredSchema(z.number().int().nonnegative().safe()),
      coverage: GovernanceCoverageSchema,
      provenance: z.array(GovernanceProvenanceSchema).min(1).max(16)
    }),
    z.strictObject({
      state: z.enum(['restricted', 'broken', 'expired', 'not_collected']),
      subject: GovernanceSubjectSchema,
      detail: z.null(),
      items: z.array(z.never()).max(0),
      nextCursor: z.null(),
      total: z.strictObject({ state: z.literal('unknown'), value: z.null(), reasonCode: reason }),
      coverage: GovernanceCoverageSchema,
      provenance: z.array(z.never()).max(0)
    })
  ])
  .superRefine((value, context) => {
    if (value.subject.visibility !== value.state || (value.state === 'available' && value.subject.target.type !== value.detail.type))
      context.addIssue({ code: 'custom', message: 'Target detail cannot substitute another identity or visibility' })
    if (value.state === 'available') {
      const vault = governanceTargetVault(value.subject.target),
        targets: GovernanceTarget[] = []
      for (const item of value.items) {
        if (item.target) targets.push(item.target)
        if (item.type === 'location' && item.span.rootRef.vaultId !== vault)
          context.addIssue({ code: 'custom', message: 'Foreign location in local target detail' })
      }
      if (value.detail.type === 'manifest') {
        if (value.detail.base) targets.push(value.detail.base)
        if (value.detail.active) targets.push(value.detail.active.target)
      } else if (value.detail.type === 'publication') {
        targets.push(value.detail.to)
        if (value.detail.from) targets.push(value.detail.from)
        if (value.detail.rollbackOf) targets.push(value.detail.rollbackOf)
      }
      if (targets.some((target) => governanceTargetVault(target) !== vault))
        context.addIssue({ code: 'custom', message: 'Foreign target in local detail' })
    }
  })
export type GovernanceDetail = z.infer<typeof GovernanceDetailSchema>
export type GovernanceDetailItem = z.infer<typeof GovernanceDetailItemSchema>
