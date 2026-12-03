import { z } from 'zod'
import {
  PrepareIndependentMediaReferenceInputSchema,
  SaveIndependentMediaReferenceInputSchema,
  ReadIndependentMediaReferenceInputSchema
} from './knowledgeIndependentMediaReference'
import {
  ReadIssueResolutionInputSchema,
  PreviewIssueResolutionInputSchema,
  ConfirmIssueResolutionInputSchema
} from './knowledgeIssueResolution'
import { FEEDBACK_TYPES } from './knowledgeHealth'
import { canonicalGoldBindingReferences } from './ragEvidenceGold'
import { GovernanceReadInputSchema, GovernanceDetailInputSchema } from './knowledgeGovernance'
import { MediaTimePatchDetailsSchema } from './knowledgeMediaTime'
import { AttributionReviewSchema } from './ragEvaluationAnalysis'
import { SpeakerReferencePatchDetailsSchema } from './knowledgeSpeakerReference'
import { AuxiliaryFieldSchema } from './auxiliaryFields'
import { MultimodalReadInputSchema, SpeakerReferenceChoicesInputSchema } from './knowledgeMultimodal'
import {
  ListStrategiesInputSchema,
  StrategyComparisonInputSchema,
  AuxiliaryMetadataInputSchema,
  StrategyBuildContextInputSchema
} from './knowledgeStrategies'
import { CoverageReadInputSchema, CoverageSupplementInputSchema, CoverageWitnessInputSchema } from './knowledgeCoverage'
import { ReadTrendsInputSchema } from './knowledgeTrends'
import { CloneExperimentInputSchema, ReadExperimentComparisonInputSchema } from './knowledgeExperiments'
import { ReadGraphQualityInputSchema } from './knowledgeGraphQuality'
import { CollectKnowledgeGapsInputSchema, ReadKnowledgeGapsInputSchema } from './knowledgeGaps'
import { ReadManualDraftsInputSchema, SaveManualDraftsInputSchema } from './knowledgeManualDrafts'
import { ReadTraceRetentionPolicyInputSchema, SetTraceRetentionPolicyInputSchema } from './knowledgeTraceRetention'
import {
  DuplicateUnitsInputSchema,
  DuplicateUnitTextInputSchema,
  DuplicateGroupsInputSchema,
  DuplicateGroupInputSchema,
  DuplicateActionSchema,
  DuplicateConfirmInputSchema
} from './knowledgeDuplicates'
import {
  ClaimReviewReadInputSchema,
  ClaimReviewHistoryInputSchema,
  ClaimModelJobsReadInputSchema,
  ClaimReviewActionSchema,
  ClaimReviewConfirmInputSchema,
  ClaimModelWorkInputSchema
} from './knowledgeClaims'
import {
  JudgeStudyCreateSchema,
  JudgeStudyListSchema,
  JudgeHumanReviewPrepareSchema,
  JudgeHumanReviewSchema,
  JudgeHumanReviewHistorySchema
} from './knowledgeJudgeCalibration'
import {
  DomainIdSchema as ID,
  LegacyIdSchema as LegacyID,
  EpochSchema,
  ReasonSchema,
  QuerySchema,
  Sha256Schema,
  SourceRefSchema,
  SourceLocationSchema,
  OcrRegionRectsSchema,
  OcrPageFrameSchema,
  SourceSpanRefSchema,
  GoldAtomSchema,
  EvaluationConfigurationSchema,
  ModelTargetSchema,
  EvaluationModeSchema,
  ResultKindSchema,
  evaluationKindMatchesMode,
  BudgetSchema,
  sameSource
} from './ragCore'

// A boundary gesture can name 200 representative refs, 200 replacement spans,
// 200 normalized original spans and a separate primary anchor. This bound is
// for ordered remap slots; the 200 patches/constraints/IDs limits stay separate.
export const MAX_OVERRIDE_REMAP_ANCHORS = 601

export const HealthScopeSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('current') }),
  z.strictObject({ type: z.literal('all-accessible') }),
  z.strictObject({ type: z.literal('vault'), vaultId: LegacyID })
])
export const HealthTabSchema = z.enum(['overview', 'parsing', 'retrieval', 'evidence', 'evaluation', 'governance'])
export const HealthFiltersSchema = z
  .strictObject({
    format: z.array(z.string().min(1).max(32)).max(100).optional(),
    sourceKind: z
      .array(z.enum(['book', 'pdf', 'video', 'audio', 'recording', 'image', 'document', 'web', 'other', 'note', 'native']))
      .optional(),
    origin: z.array(z.enum(['import', 'capture', 'native', 'attachment', 'derived'])).optional(),
    status: z
      .array(z.enum(['not_started', 'queued', 'running', 'ready', 'partial', 'failed', 'paused', 'skipped', 'unknown', 'restricted']))
      .optional(),
    privacy: z.array(z.enum(['ai_allowed', 'ai_excluded', 'private_attachment', 'ephemeral'])).optional(),
    from: EpochSchema.optional(),
    to: EpochSchema.optional(),
    unresolvedOnly: z.boolean().optional(),
    search: z.string().max(8000).optional()
  })
  .refine((v) => v.from === undefined || v.to === undefined || v.from <= v.to, 'Start must not exceed end')
export const PageSizeSchema = z.number().int().min(1).max(100).default(50)
export const CursorSchema = z.string().min(1).max(2048)
const pagination = { cursor: CursorSchema.optional(), pageSize: PageSizeSchema }
const evaluationDefinitionBudget = BudgetSchema.refine(
  (value) => value.currency === 'USD' && value.maxTokens > 0 && value.maxModelCalls > 0 && value.maxDurationMs > 0,
  'Explicit positive USD budgets are required'
)
export const SelectionSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('ids'),
    refs: z
      .array(SourceRefSchema)
      .max(200)
      .transform((refs) => refs.filter((r, i) => refs.findIndex((s) => sameSource(r, s)) === i))
  }),
  z.strictObject({ type: z.literal('filter'), filterSnapshotId: ID })
])
const idempotent = z.strictObject({ previewToken: z.string().min(1).max(2048), idempotencyKey: z.string().min(16).max(128) })
export const HealthLocationPrefsSchema = z.strictObject({
  tab: HealthTabSchema,
  mode: z.enum(['simple', 'advanced']),
  filters: HealthFiltersSchema.transform(({ search: _search, ...metadata }) => metadata).pipe(
    z.strictObject({
      format: z
        .array(z.string().regex(/^[a-z0-9][a-z0-9.+_-]{0,31}$/))
        .max(100)
        .optional(),
      sourceKind: HealthFiltersSchema.shape.sourceKind.unwrap().max(11).optional(),
      origin: HealthFiltersSchema.shape.origin.unwrap().max(5).optional(),
      status: HealthFiltersSchema.shape.status.unwrap().max(11).optional(),
      privacy: HealthFiltersSchema.shape.privacy.unwrap().max(4).optional(),
      from: EpochSchema.optional(),
      to: EpochSchema.optional(),
      unresolvedOnly: z.boolean().optional()
    })
  ),
  columnLayout: z
    .strictObject({
      source: z.number().finite().min(30).max(50),
      structure: z.number().finite().min(24),
      chunks: z.number().finite().min(24)
    })
    .refine((v) => Math.abs(v.source + v.structure + v.chunks - 100) <= 0.0001, 'Layout must total 100 percent'),
  restore: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('list') }),
    z.strictObject({ type: z.literal('source'), ref: SourceRefSchema }),
    z.strictObject({ type: z.literal('run'), runId: ID }),
    z.strictObject({ type: z.literal('message'), messageId: LegacyID }),
    z.strictObject({ type: z.literal('dataset'), datasetId: ID })
  ])
})
export const DetectorSetSchema = z
  .array(z.enum(['processing', 'coverage', 'location', 'structure', 'truncation', 'short_chunk', 'machine_description', 'quality']))
  .min(1)
  .max(8)
export const ReexecuteConfigurationSchema = z.strictObject({
  manifestId: ID,
  embeddingProfileId: ID.nullable(),
  modelProfileId: ID.nullable(),
  strategyHash: Sha256Schema,
  modelTarget: ModelTargetSchema.optional()
})
export const EvaluationPreviewRequestSchema = z
  .strictObject({
    type: z.literal('preview'),
    datasetVersionId: ID,
    candidateManifestId: ID,
    baseManifestId: ID,
    configurations: z.array(EvaluationConfigurationSchema).min(1).max(20),
    modelProfileId: z.null(),
    modelTarget: ModelTargetSchema.nullable(),
    evaluationMode: EvaluationModeSchema,
    resultKind: ResultKindSchema,
    judgePromptHash: Sha256Schema,
    judgeParserHash: Sha256Schema,
    metricVersion: z.string().min(1).max(128),
    gatePolicyVersion: ID,
    repetitions: z.number().int().min(1).max(1000),
    budget: BudgetSchema
  })
  .refine(
    (value) => value.configurations.every((configuration) => configuration.modelProfileId === null),
    'Main owns model profile identities'
  )
  .refine((value) => evaluationKindMatchesMode(value.resultKind, value.evaluationMode), 'Evaluation mode/result kind mismatch')
  .refine(
    (value) => (value.evaluationMode === 'answer' ? value.modelTarget !== null : value.modelTarget === null),
    'Only answer evaluation declares a generation model'
  )
export type EvaluationPreviewRequest = z.infer<typeof EvaluationPreviewRequestSchema>
/** Requested narrowing only; main resolves authorization and defaults. */
export const RequestedRetrievalScopeSchema = z
  .strictObject({
    vaultId: LegacyID,
    hardScope: z
      .array(SourceRefSchema)
      .max(200)
      .transform((refs) => refs.filter((ref, index) => refs.findIndex((other) => sameSource(ref, other)) === index))
      .nullable(),
    conversationId: LegacyID.nullable(),
    projectId: LegacyID.nullable()
  })
  .refine((v) => v.hardScope === null || v.hardScope.every((r) => r.vaultId === v.vaultId), 'Hard scope must use the requested vault')
export const ReexecutionRequestSchema = z
  .strictObject({
    type: z.literal('reexecute'),
    origin: z.discriminatedUnion('type', [
      z.strictObject({ type: z.literal('run'), originRunId: ID }),
      z.strictObject({ type: z.literal('query'), query: QuerySchema }),
      // Main resolves the retained plan/cell; no caller-supplied field, object,
      // facet ID or query text can replace the recorded supplementary target.
      z.strictObject({ type: z.literal('coverage'), originRunId: ID, cellKey: Sha256Schema })
    ]),
    scope: RequestedRetrievalScopeSchema,
    configuration: ReexecuteConfigurationSchema,
    includeAnswer: z.boolean()
  })
  .refine(
    (value) => value.origin.type !== 'coverage' || (!value.includeAnswer && !value.configuration.modelTarget),
    'Coverage supplements only retrieve'
  )
export const WorkRequestSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('check_ai'), selection: SelectionSchema, detectorSet: DetectorSetSchema }),
  z.strictObject({
    type: z.literal('reprocess'),
    selection: SelectionSchema,
    stages: z.array(z.enum(['parse', 'ocr', 'asr', 'semantic_units', 'projection', 'lexical_index', 'vector_index'])).min(1),
    parserProfileId: ID,
    recipeId: ID,
    strategy: z.enum(['registered', 'structural_from_registered']).optional(),
    embeddingProfileId: ID,
    sourceEpoch: EpochSchema,
    constraintPolicy: z.literal('require_unique_mapping')
  }),
  ReexecutionRequestSchema,
  z.strictObject({
    type: z.literal('evaluate'),
    plan: z.discriminatedUnion('type', [
      z.strictObject({ type: z.literal('frozen'), evalPlanId: ID }),
      z.strictObject({ type: z.literal('score_existing'), evalPlanId: ID }),
      EvaluationPreviewRequestSchema
    ])
  })
])
const patchBase = { operationId: ID, baseRevisionId: ID, anchor: SourceSpanRefSchema, beforeHash: Sha256Schema }
const relativePosition = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('first') }),
  z.strictObject({ type: z.literal('last') }),
  z.strictObject({ type: z.enum(['before', 'after']), adjacentRef: SourceSpanRefSchema })
])
const moveFields = { unitRef: SourceSpanRefSchema, targetParentRef: SourceSpanRefSchema, position: relativePosition }
const relationFields = {
  from: SourceSpanRefSchema,
  to: SourceSpanRefSchema,
  relationType: z.enum(['requires_context', 'requires_header', 'defines', 'exception', 'refers_to']),
  reason: ReasonSchema,
  basis: z.string().min(1).max(8000)
}
export const RelationEditSchema = z
  .discriminatedUnion('action', [
    z.strictObject({ action: z.literal('add'), ...relationFields }),
    z.strictObject({ action: z.enum(['update', 'remove', 'confirm']), edgeId: ID, expectedVersion: EpochSchema, ...relationFields })
  ])
  .refine(
    (v) => v.from.unitId !== v.to.unitId && sameSource(v.from.rootRef, v.to.rootRef) && v.from.revisionId === v.to.revisionId,
    'Relation requires distinct same-source/version endpoints'
  )
const tableValue = z.union([z.string(), z.number().finite(), z.boolean(), z.null()])
export const PatchSchema = z
  .discriminatedUnion('type', [
    z.strictObject({
      ...patchBase,
      type: z.literal('text_correct'),
      targetSpan: SourceSpanRefSchema,
      replacementText: z.string(),
      reason: ReasonSchema
    }),
    z.strictObject({
      ...patchBase,
      type: z.literal('ocr_region'),
      unitRef: SourceSpanRefSchema,
      pageRef: SourceSpanRefSchema,
      frame: OcrPageFrameSchema,
      beforeRects: OcrRegionRectsSchema.nullable(),
      rects: OcrRegionRectsSchema.nullable(),
      reason: ReasonSchema
    }),
    z.strictObject({ ...patchBase, type: z.literal('layout_order'), ...moveFields }),
    z.strictObject({ ...patchBase, type: z.literal('structure_move'), ...moveFields }),
    z.strictObject({
      ...patchBase,
      type: z.literal('table_correct'),
      sheetId: LegacyID,
      region: z.string().min(1),
      cellRefs: z.array(SourceSpanRefSchema).min(1).max(200),
      field: z.enum(['text', 'cached_value', 'display', 'header', 'declared_unit']),
      machineValue: tableValue,
      humanValue: tableValue,
      reason: ReasonSchema
    }),
    z.strictObject({
      ...patchBase,
      type: z.literal('chunk_split'),
      semanticUnitRef: SourceSpanRefSchema,
      splitAnchor: SourceSpanRefSchema
    }),
    z.strictObject({
      ...patchBase,
      type: z.literal('chunk_merge'),
      semanticUnitRefs: z.array(SourceSpanRefSchema).min(2).max(200),
      structuralDisposition: z.enum(['same_structure', 'explicit_reparent']),
      targetParentRef: SourceSpanRefSchema.optional()
    }),
    z.strictObject({
      ...patchBase,
      type: z.literal('chunk_boundary'),
      unitRefs: z.array(SourceSpanRefSchema).min(2).max(200),
      newSpanSet: z.array(SourceSpanRefSchema).min(1).max(200),
      /** Optional compound targets when a boundary moves across native leaves. */
      newUnitSpanSets: z.array(z.array(SourceSpanRefSchema).min(1).max(200)).min(1).max(200).optional(),
      coverageExplanation: ReasonSchema
    }),
    z.strictObject({
      ...patchBase,
      type: z.literal('chunk_toggle'),
      semanticUnitRef: SourceSpanRefSchema,
      enabled: z.boolean(),
      reason: ReasonSchema
    }),
    z.strictObject({ ...patchBase, type: z.literal('relation_edit'), edit: RelationEditSchema }),
    z.strictObject({ ...patchBase, ...MediaTimePatchDetailsSchema.shape }),
    z.strictObject({ ...patchBase, ...SpeakerReferencePatchDetailsSchema.shape }),
    z.strictObject({
      ...patchBase,
      type: z.literal('aux_edit'),
      unitRef: SourceSpanRefSchema,
      field: AuxiliaryFieldSchema,
      value: z.string(),
      origin: z.literal('human'),
      reason: ReasonSchema
    })
  ])
  .superRefine((v, ctx) => {
    // These two human-media requests may ask Main to independently revalidate
    // an unverified media cue. Only Main's private artifact/cue capability can
    // authorize the write; accepting serialized coordinates is never a grant.
    const spans: z.infer<typeof SourceSpanRefSchema>[] = [v.anchor]
    if ('targetSpan' in v) spans.push(v.targetSpan)
    if ('unitRef' in v) spans.push(v.unitRef)
    if ('mediaRef' in v) spans.push(v.mediaRef)
    if ('pageRef' in v) spans.push(v.pageRef)
    if ('targetParentRef' in v && v.targetParentRef) spans.push(v.targetParentRef)
    if ('semanticUnitRef' in v) spans.push(v.semanticUnitRef)
    if ('splitAnchor' in v) spans.push(v.splitAnchor)
    if ('semanticUnitRefs' in v) spans.push(...v.semanticUnitRefs)
    if ('unitRefs' in v) {
      spans.push(...v.unitRefs, ...v.newSpanSet, ...(v.newUnitSpanSets?.flat() ?? []))
      if (v.newUnitSpanSets && JSON.stringify(v.newUnitSpanSets.flat()) !== JSON.stringify(v.newSpanSet))
        ctx.addIssue({ code: 'custom', message: 'Boundary groups must partition the complete ordered span set' })
    }
    if ('cellRefs' in v) spans.push(...v.cellRefs)
    if ('edit' in v) spans.push(v.edit.from, v.edit.to)
    if ('position' in v && 'adjacentRef' in v.position) spans.push(v.position.adjacentRef)
    if (
      spans.some(
        (s) =>
          s.rootRef.entityType === 'web' ||
          !sameSource(s.rootRef, v.anchor.rootRef) ||
          s.revisionId !== v.baseRevisionId ||
          s.sourceSnapshotHash !== v.anchor.sourceSnapshotHash ||
          (s.location.validationStatus !== 'verified' &&
            !(
              (v.type === 'media_time' || v.type === 'speaker_reference') &&
              s.location.kind === 'media' &&
              (s.location.precision === 'unit' || s.location.precision === 'exact') &&
              s.location.validationStatus === 'unverified'
            )) ||
          s.location.precision === 'unknown'
      )
    )
      ctx.addIssue({ code: 'custom', message: 'Patch anchors require verified same-source snapshot/revision' })
    if ((v.type === 'layout_order' || v.type === 'structure_move') && v.unitRef.unitId === v.targetParentRef.unitId)
      ctx.addIssue({ code: 'custom', message: 'Unit cannot parent itself' })
    if (
      v.type === 'chunk_merge' &&
      (new Set(v.semanticUnitRefs.map((s) => JSON.stringify(s))).size !== v.semanticUnitRefs.length ||
        (v.structuralDisposition === 'explicit_reparent' && !v.targetParentRef))
    )
      ctx.addIssue({ code: 'custom', message: 'Merge needs distinct units and explicit parent disposition' })
    if (v.type === 'chunk_split') {
      const original = v.semanticUnitRef.location
      const split = v.splitAnchor.location
      if (
        original.kind === 'text' &&
        split.kind === 'text' &&
        !(split.start > original.start && split.start < original.end && split.end === split.start)
      )
        ctx.addIssue({ code: 'custom', message: 'Split must be strictly inside unit' })
    }
  })
/** Count all submitted text, including nested annotations; never silently truncate UTF-8 input. */
function textBytes(value: object): number {
  let bytes = 0
  JSON.stringify(value, (_key, item) => {
    if (typeof item === 'string') bytes += new TextEncoder().encode(item).byteLength
    return item
  })
  return bytes
}
export const SaveDraftSchema = z
  .strictObject({
    ref: SourceRefSchema,
    baseRevisionId: ID,
    draftId: ID.optional(),
    expectedEditSequence: EpochSchema,
    patches: z.array(PatchSchema).max(200)
  })
  .superRefine((v, ctx) => {
    if (textBytes(v.patches) > 1024 * 1024) ctx.addIssue({ code: 'custom', message: 'Patch text exceeds 1 MiB' })
    if (v.patches.some((p) => p.baseRevisionId !== v.baseRevisionId || !sameSource(p.anchor.rootRef, v.ref)))
      ctx.addIssue({ code: 'custom', message: 'Patch source/base mismatch' })
    if (new Set(v.patches.map((p) => p.operationId)).size !== v.patches.length)
      ctx.addIssue({ code: 'custom', message: 'Duplicate patch operation' })
  })
export const EvalCaseSchema = z.strictObject({
  id: ID,
  question: QuerySchema,
  previousQuestion: QuerySchema.optional(),
  scenario: z.string().min(1).max(128),
  format: z.string().min(1).max(32),
  scope: z.array(SourceRefSchema).max(200).nullable(),
  expectedEvidence: z.array(GoldAtomSchema),
  expectedAnswer: z.string().max(100000),
  mustPass: z.boolean(),
  authorRef: LegacyID,
  annotationStatus: z.enum(['machine_suggested', 'user_draft', 'human_confirmed']),
  rubric: z.strictObject({
    version: z.string().min(1),
    criteria: z
      .array(z.strictObject({ id: ID, description: z.string().min(1), required: z.boolean(), weight: z.number().finite().nonnegative() }))
      .min(1)
  })
})
export const DatasetGoldDraftSchema = z
  .strictObject({
    ...GoldAtomSchema.shape,
    humanOrigin: GoldAtomSchema.shape.humanOrigin.nullable()
  })
  .superRefine((value, ctx) => {
    try {
      canonicalGoldBindingReferences([value])
    } catch {
      ctx.addIssue({ code: 'custom', message: 'Gold must reference one immutable original source' })
    }
  })
export const DatasetCaseDraftSchema = z
  .strictObject({
    ...EvalCaseSchema.shape,
    expectedEvidence: z.array(DatasetGoldDraftSchema).max(1000),
    authorRef: LegacyID.nullable(),
    requiresEvidence: z.boolean().default(true),
    pendingEvidence: z
      .array(z.strictObject({ sourceKey: LegacyID, fact: z.string().max(100000), reference: z.string().max(32000) }))
      .max(1000)
      .default([]),
    rubric: z.strictObject({
      ...EvalCaseSchema.shape.rubric.shape,
      criteria: z.array(EvalCaseSchema.shape.rubric.shape.criteria.element).max(1000)
    })
  })
  .refine(
    (value) => new Set(value.expectedEvidence.map((atom) => atom.id)).size === value.expectedEvidence.length,
    'Duplicate case gold identity'
  )
export const DatasetConfirmationSchema = z.strictObject({
  actor: LegacyID,
  confirmedAt: EpochSchema,
  basis: z.string().trim().min(1).max(8000)
})
export const GateRulesSchema = z.strictObject({
  mandatoryChecks: z.array(z.enum(['integrity', 'authorization', 'citations', 'coverage', 'budget'])).min(1),
  mustPassCaseRules: z
    .array(
      z.strictObject({
        caseId: ID,
        metric: z.string().min(1),
        direction: z.enum(['at_least', 'at_most']),
        threshold: z.number().finite(),
        minimumSamples: z.number().int().positive()
      })
    )
    .min(1),
  scenarioThresholds: z.array(
    z.strictObject({
      scenario: z.string().min(1),
      metric: z.string().min(1),
      definitionVersion: z.string().min(1),
      direction: z.enum(['at_least', 'at_most']),
      threshold: z.number().finite(),
      minimumSamples: z.number().int().positive(),
      unit: z.string().min(1)
    })
  )
})
export const GovernanceRequestSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('similarity_mark'),
    vaultId: LegacyID,
    groupId: ID,
    decision: z.enum(['duplicate', 'similar', 'distinct']),
    expectedVersion: EpochSchema,
    reason: ReasonSchema
  }),
  z.strictObject({
    type: z.literal('preferred_source'),
    vaultId: LegacyID,
    refs: z.array(SourceRefSchema).min(2).max(200),
    preferred: SourceRefSchema,
    reason: ReasonSchema
  }),
  z.strictObject({
    type: z.literal('conflict_review'),
    vaultId: LegacyID,
    groupId: ID,
    conclusion: z.enum(['confirmed', 'conditional', 'dismissed', 'deferred']),
    expectedVersion: EpochSchema,
    reason: ReasonSchema
  }),
  z.strictObject({
    type: z.literal('gap_status'),
    vaultId: LegacyID,
    gapId: ID,
    status: z.enum(['confirmed', 'dismissed', 'resolved', 'deferred']),
    expectedVersion: EpochSchema,
    reason: ReasonSchema
  }),
  z.strictObject({ type: z.literal('history_restore'), vaultId: LegacyID, ref: SourceRefSchema, revisionId: ID, reason: ReasonSchema })
])
const listing = { scope: HealthScopeSchema, filters: HealthFiltersSchema, ...pagination }
const refRevision = { ref: SourceRefSchema, revisionId: ID.optional() }
const overrideBinding = { ref: SourceRefSchema, candidateRevisionId: ID, rebaseId: ID }
export const healthInputs = {
  prepareIndependentMediaReference: PrepareIndependentMediaReferenceInputSchema,
  saveIndependentMediaReference: SaveIndependentMediaReferenceInputSchema,
  readIndependentMediaReference: ReadIndependentMediaReferenceInputSchema,
  readIssueResolution: ReadIssueResolutionInputSchema,
  previewIssueResolution: PreviewIssueResolutionInputSchema,
  confirmIssueResolution: ConfirmIssueResolutionInputSchema,
  summary: z.strictObject({ scope: HealthScopeSchema, filters: HealthFiltersSchema }),
  listSources: z.strictObject(listing),
  sourceDetail: z.strictObject({ ref: SourceRefSchema, conversationId: LegacyID.optional() }),
  listIssues: z.strictObject(listing),
  reviewIssue: z.strictObject({
    scope: HealthScopeSchema,
    ref: SourceRefSchema,
    issueId: ID,
    decision: z.enum(['confirmed', 'dismissed', 'deferred']),
    expectedVersion: EpochSchema
  }),
  getLocationPrefs: z.strictObject({ vaultId: LegacyID, restore: HealthLocationPrefsSchema.shape.restore.optional() }),
  saveLocationPrefs: z.strictObject({ vaultId: LegacyID, prefs: HealthLocationPrefsSchema }),
  loadRepresentation: z.strictObject({
    ...refRevision,
    view: z.enum(['original', 'machine', 'corrected', 'chunks']),
    conversationId: LegacyID.optional(),
    cursor: CursorSchema.optional()
  }),
  resolveLocation: z.strictObject({
    ...refRevision,
    location: z.union([SourceLocationSchema, z.strictObject({ kind: z.literal('captured_current'), captureId: ID, rowId: LegacyID })]),
    conversationId: LegacyID.optional(),
    previewId: ID.optional()
  }),
  verifySourcePreview: z.strictObject({ previewId: ID }),
  releaseSourcePreview: z.strictObject({ previewId: ID }),
  startCheck: z.strictObject({ scope: HealthScopeSchema, selection: SelectionSchema, detectorSet: DetectorSetSchema }),
  previewWork: WorkRequestSchema,
  confirmWork: idempotent,
  workStatus: z.strictObject({ vaultId: LegacyID, jobId: ID }),
  taskAction: z.strictObject({ vaultId: LegacyID, jobId: LegacyID, action: z.enum(['pause', 'resume', 'retry', 'cancel']) }),
  saveDraft: SaveDraftSchema,
  loadDraft: z.strictObject({ ref: SourceRefSchema, baseRevisionId: ID, draftId: ID.optional() }),
  editDraft: z.strictObject({ draftId: ID, expectedEditSequence: EpochSchema, action: z.enum(['undo', 'redo']) }),
  discardDraft: z.strictObject({ draftId: ID, expectedEditSequence: EpochSchema }),
  previewChange: z.strictObject({ draftId: ID, expectedEditSequence: EpochSchema }),
  confirmChange: idempotent,
  previewPublication: z.strictObject({
    vaultId: LegacyID,
    target: z.discriminatedUnion('type', [
      z.strictObject({ type: z.literal('candidate'), candidateManifestId: ID }),
      z.strictObject({ type: z.literal('rollback'), rollbackToManifestId: ID })
    ]),
    expectedActiveSequence: EpochSchema
  }),
  confirmPublication: idempotent,
  previewRejection: z.strictObject({
    vaultId: LegacyID,
    candidateManifestId: ID,
    expectedCandidateVersion: EpochSchema,
    reason: z.string().max(2000).optional()
  }),
  confirmRejection: idempotent,
  parserCapabilities: z.strictObject({ ref: SourceRefSchema, parserProfileId: ID.optional(), recipeId: ID.optional() }),
  unitMap: z.strictObject({ ref: SourceRefSchema, revisionId: ID, semanticUnitId: ID.optional(), ...pagination }),
  loadParsingWorkspace: z.strictObject({ ref: SourceRefSchema, ...pagination }),
  prepareOverrideRebase: z.strictObject({
    ref: SourceRefSchema,
    candidateRevisionId: ID,
    sourceDraft: z.strictObject({ draftId: ID, expectedEditSequence: EpochSchema }).optional()
  }),
  cancelOverrideRebase: z.strictObject({ ...overrideBinding, expectedVersion: EpochSchema, reason: ReasonSchema }),
  overrideConflicts: z.strictObject({ ...overrideBinding, cursor: CursorSchema.optional() }),
  resolveOverrideConflict: z
    .discriminatedUnion('decision', [
      z.strictObject({
        ...overrideBinding,
        constraintId: ID,
        expectedVersion: EpochSchema,
        decision: z.enum(['retain', 'remap']),
        verifiedTargetAnchors: z.array(SourceSpanRefSchema).min(1).max(MAX_OVERRIDE_REMAP_ANCHORS),
        reason: ReasonSchema
      }),
      z.strictObject({
        ...overrideBinding,
        constraintId: ID,
        expectedVersion: EpochSchema,
        decision: z.literal('discard'),
        reason: ReasonSchema
      })
    ])
    .superRefine((v, ctx) => {
      if (
        'verifiedTargetAnchors' in v &&
        v.verifiedTargetAnchors.some(
          (span) =>
            !sameSource(span.rootRef, v.ref) ||
            span.revisionId !== v.candidateRevisionId ||
            span.location.validationStatus !== 'verified' ||
            !['exact', 'unit'].includes(span.location.precision)
        )
      )
        ctx.addIssue({ code: 'custom', message: 'Decision targets require verified same-source candidate anchors' })
      if (textBytes(v) > 1024 * 1024) ctx.addIssue({ code: 'custom', message: 'Decision text exceeds 1 MiB' })
    }),
  listRuns: z
    .strictObject({ ...listing, messageId: LegacyID.optional(), conversationId: LegacyID.optional() })
    .refine((value) => !value.conversationId || !!value.messageId, 'A conversation lookup requires its actual message'),
  runDetail: z.strictObject({
    vaultId: LegacyID,
    runId: ID,
    conversationId: LegacyID.optional(),
    expectedSpans: z.array(SourceSpanRefSchema).max(200).optional(),
    stage: z.enum(['query', 'retrieval', 'fusion', 'reranking', 'context', 'model', 'citation']).optional(),
    cursor: CursorSchema.optional()
  }),
  answerEvidence: z.strictObject({ vaultId: LegacyID, messageId: LegacyID }),
  submitFeedback: z.strictObject({
    vaultId: LegacyID,
    messageId: LegacyID,
    type: z.enum(FEEDBACK_TYPES),
    note: z.string().max(8000).optional(),
    evidenceRefs: z.array(ID).max(50).optional()
  }),
  feedbackEvaluationDraft: z.strictObject({ vaultId: LegacyID, messageId: LegacyID, feedbackId: ID }),
  saveFeedbackEvaluationDraft: z.strictObject({
    vaultId: LegacyID,
    messageId: LegacyID,
    feedbackId: ID,
    question: QuerySchema.refine((value) => value.trim().length > 0),
    expectedAnswer: z.string().max(8000),
    evidenceRefs: z.array(ID).min(1).max(50)
  }),
  readMultimodalVerification: MultimodalReadInputSchema,
  listSpeakerReferenceChoices: SpeakerReferenceChoicesInputSchema,
  strategyVersions: ListStrategiesInputSchema,
  strategyComparison: StrategyComparisonInputSchema,
  auxiliaryMetadata: AuxiliaryMetadataInputSchema,
  strategyBuildContext: StrategyBuildContextInputSchema,
  readCoverageMatrix: CoverageReadInputSchema,
  readResourceWaterfall: CoverageReadInputSchema,
  readCoverageSupplement: CoverageSupplementInputSchema,
  readCoverageWitness: CoverageWitnessInputSchema,
  readClaimReview: ClaimReviewReadInputSchema.extend({ vaultId: LegacyID }),
  readClaimReviewHistory: ClaimReviewHistoryInputSchema.extend({ vaultId: LegacyID }),
  readClaimModelJobs: ClaimModelJobsReadInputSchema.extend({ vaultId: LegacyID }),
  previewClaimReview: z.strictObject({ vaultId: LegacyID, action: ClaimReviewActionSchema }),
  confirmClaimReview: ClaimReviewConfirmInputSchema.extend({ vaultId: LegacyID }),
  prepareClaimModelWork: ClaimModelWorkInputSchema.extend({ vaultId: LegacyID }),
  readTrends: ReadTrendsInputSchema,
  previewCloneExperiment: CloneExperimentInputSchema,
  readExperimentComparison: ReadExperimentComparisonInputSchema,
  readGraphQuality: ReadGraphQualityInputSchema,
  readDuplicateUnits: DuplicateUnitsInputSchema.extend({ vaultId: LegacyID }).refine((input) => input.ref.vaultId === input.vaultId),
  readDuplicateUnitText: DuplicateUnitTextInputSchema.extend({ vaultId: LegacyID }).refine(
    (input) => input.selection.ref.vaultId === input.vaultId
  ),
  readDuplicateGroups: DuplicateGroupsInputSchema.extend({ vaultId: LegacyID }).refine(
    (input) => !input.refs || input.refs.every((ref) => ref.vaultId === input.vaultId)
  ),
  readDuplicateGroupMembers: DuplicateGroupInputSchema.extend({ vaultId: LegacyID }),
  readDuplicateReviewHistory: DuplicateGroupInputSchema.extend({ vaultId: LegacyID }),
  previewDuplicateReview: z
    .strictObject({ vaultId: LegacyID, action: DuplicateActionSchema })
    .refine(
      (input) => input.action.action !== 'create_groups' || input.action.members.every((member) => member.ref.vaultId === input.vaultId)
    ),
  confirmDuplicateReview: DuplicateConfirmInputSchema.extend({ vaultId: LegacyID }),
  collectKnowledgeGaps: CollectKnowledgeGapsInputSchema,
  readKnowledgeGaps: ReadKnowledgeGapsInputSchema,
  readManualDrafts: ReadManualDraftsInputSchema,
  saveManualDrafts: SaveManualDraftsInputSchema,
  readTraceRetentionPolicy: ReadTraceRetentionPolicyInputSchema,
  setTraceRetentionPolicy: SetTraceRetentionPolicyInputSchema,
  listDatasets: z.strictObject({ vaultId: LegacyID, ...pagination }),
  listEvaluationDefinitions: z.strictObject({ vaultId: LegacyID, ...pagination }),
  configureEvaluationDefinition: z.strictObject({
    vaultId: LegacyID,
    judgeTarget: ModelTargetSchema,
    generationBudget: evaluationDefinitionBudget,
    judgeBudget: evaluationDefinitionBudget
  }),
  previewConfiguredEvaluation: z.strictObject({
    vaultId: LegacyID,
    datasetVersionId: ID,
    candidateManifestId: ID,
    configurationId: ID,
    generationTarget: ModelTargetSchema,
    repetitions: z.number().int().min(1).max(1000),
    budget: evaluationDefinitionBudget,
    gatePolicyVersion: ID
  }),
  previewRetrievalEvaluation: z.strictObject({
    vaultId: LegacyID,
    datasetVersionId: ID,
    candidateManifestId: ID,
    repetitions: z.number().int().min(1).max(1000),
    budget: evaluationDefinitionBudget,
    gatePolicyVersion: ID
  }),
  createJudgeStudy: z.strictObject({ vaultId: LegacyID, input: JudgeStudyCreateSchema }),
  listJudgeStudies: z.strictObject({
    vaultId: LegacyID,
    input: JudgeStudyListSchema.extend({ pageSize: z.number().int().min(1).max(50).default(50), cursor: CursorSchema.optional() })
  }),
  readJudgeStudy: z.strictObject({ vaultId: LegacyID, studyId: ID }),
  prepareJudgeHumanReview: z.strictObject({ vaultId: LegacyID, input: JudgeHumanReviewPrepareSchema }),
  submitJudgeHumanReview: z.strictObject({ vaultId: LegacyID, input: JudgeHumanReviewSchema }),
  listJudgeHumanReviews: z.strictObject({ vaultId: LegacyID, input: JudgeHumanReviewHistorySchema }),
  datasetDetail: z.strictObject({
    vaultId: LegacyID,
    datasetId: ID,
    versionId: ID.optional(),
    purpose: z.enum(['browse', 'edit']).optional(),
    ...pagination
  }),
  saveDataset: z
    .strictObject({
      vaultId: LegacyID,
      name: z.string().trim().min(1).max(200),
      datasetId: ID.optional(),
      baseVersionId: ID.optional(),
      cases: z.array(DatasetCaseDraftSchema).max(10000),
      expectedVersion: EpochSchema
    })
    .superRefine((value, ctx) => {
      if (new Set(value.cases.map((item) => item.id)).size !== value.cases.length)
        ctx.addIssue({ code: 'custom', message: 'Duplicate case identity' })
      if (!!value.datasetId !== !!value.baseVersionId || (!value.datasetId && value.expectedVersion !== 0))
        ctx.addIssue({ code: 'custom', message: 'Dataset edit requires its base version' })
      if (textBytes(value) > 16 * 1024 * 1024) ctx.addIssue({ code: 'custom', message: 'Dataset exceeds 16 MiB' })
    }),
  importDataset: z.strictObject({ vaultId: LegacyID, format: z.enum(['json', 'jsonl']) }),
  confirmDataset: z.strictObject({
    vaultId: LegacyID,
    draftVersionId: ID,
    contentHash: Sha256Schema,
    confirmed: z.literal(true),
    basis: z.string().trim().min(1).max(8000)
  }),
  cloneDataset: z.strictObject({ vaultId: LegacyID, versionId: ID, expectedVersion: EpochSchema }),
  freezeDataset: z.strictObject({ vaultId: LegacyID, draftVersionId: ID, contentHash: Sha256Schema }),
  evaluationDetail: z.strictObject({
    vaultId: LegacyID,
    evalRunId: ID,
    ...pagination,
    status: z.enum(['not_run', 'blocked', 'failed', 'unscored', 'invalidated', 'complete']).optional(),
    configurationId: ID.optional()
  }),
  readEvaluationBreakdown: z.strictObject({
    vaultId: LegacyID,
    evalRunId: ID,
    groupBy: z.enum(['scenario', 'format', 'scenario_format']).default('scenario'),
    ...pagination
  }),
  readEvaluationCost: z.strictObject({ vaultId: LegacyID, evalRunId: ID }),
  reviewAttribution: AttributionReviewSchema.extend({ vaultId: LegacyID }),
  saveGatePolicy: z
    .strictObject({ vaultId: LegacyID, basePolicyVersion: ID.optional(), rules: GateRulesSchema })
    .refine((value) => textBytes(value) <= 16 * 1024 * 1024, 'Gate policy exceeds 16 MiB'),
  gate: z.strictObject({ vaultId: LegacyID, candidateManifestId: ID, evalRunId: ID, policyVersion: ID }),
  gateContext: z.strictObject({ vaultId: LegacyID, candidateManifestId: ID, evalRunId: ID.optional(), ...pagination }),
  lineage: GovernanceReadInputSchema,
  history: GovernanceReadInputSchema,
  governanceDetail: GovernanceDetailInputSchema,
  previewGovernance: GovernanceRequestSchema,
  confirmGovernance: idempotent,
  governanceView: z.strictObject({
    ...listing,
    kind: z.enum(['duplicates', 'conflicts', 'gaps', 'graph_layers']),
    nodeLimit: z.number().int().min(1).max(300).default(100)
  }),
  export: z.strictObject({
    vaultId: LegacyID,
    targetRef: z.discriminatedUnion('type', [
      z.strictObject({ type: z.literal('source'), ref: SourceRefSchema }),
      z.strictObject({ type: z.literal('run'), runId: ID }),
      z.strictObject({ type: z.literal('evaluation'), evalRunId: ID })
    ]),
    mode: z.enum(['safe_summary', 'full_authorized_evidence']).default('safe_summary'),
    phase: z.discriminatedUnion('type', [
      z.strictObject({ type: z.literal('preview') }),
      z.strictObject({ type: z.literal('confirm'), previewToken: z.string().min(1).max(2048), idempotencyKey: z.string().min(16).max(128) })
    ])
  })
} as const
export type HealthOperation = keyof typeof healthInputs
export type HealthInput<K extends HealthOperation> = z.input<(typeof healthInputs)[K]>
export type HealthParsedInput<K extends HealthOperation> = z.output<(typeof healthInputs)[K]>
