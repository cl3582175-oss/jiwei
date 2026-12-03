import { z } from 'zod'
import { DomainIdSchema as id, LegacyIdSchema, Sha256Schema, SourceRefSchema, GoldAtomSchema, ModelTargetSchema } from './ragCore'
import { FEEDBACK_TYPES } from './knowledgeHealth'
import { JudgeHumanReviewSchema } from './knowledgeJudgeCalibration'
import { AttributionReviewSchema } from './ragEvaluationAnalysis'

const vaultId = z.string().min(1).max(128),
  version = z.number().int().nonnegative().safe(),
  retained = z.boolean(),
  text = z.string().max(8000),
  numericText = z.string().max(1024),
  choice = z.strictObject({ providerId: z.string().max(128).nullable(), model: z.string().max(1000).nullable() }),
  budget = z.strictObject({ tokens: numericText, calls: numericText, seconds: numericText, cost: numericText }),
  checks = z.enum(['integrity', 'authorization', 'citations', 'coverage', 'budget'])

/** These are strict editor snapshots, not acceptance schemas. Blank numeric
 * inputs and unfinished JSON remain literal user input until the real save. */
export const ManualFormDataByBucketSchema = {
  independentMediaReferenceDrafts: z.strictObject({
    originalHash: Sha256Schema,
    referenceId: id,
    transcript: z.string().max(1000000),
    basis: text,
    retained
  }),
  gatePolicyDrafts: z.strictObject({
    basePolicyVersion: id.nullable(),
    mandatoryChecks: z.array(checks).max(5),
    caseRules: z
      .array(
        z.strictObject({
          caseId: text,
          metric: text,
          direction: z.enum(['at_least', 'at_most']),
          threshold: numericText,
          minimumSamples: numericText
        })
      )
      .max(10000),
    scenarioRules: z
      .array(
        z.strictObject({
          scenario: text,
          metric: text,
          definitionVersion: text,
          direction: z.enum(['at_least', 'at_most']),
          threshold: numericText,
          minimumSamples: numericText,
          unit: text
        })
      )
      .max(10000),
    retained
  }),
  evaluationDefinitionDrafts: z.strictObject({
    target: choice,
    effort: ModelTargetSchema.shape.effort,
    generation: budget,
    judge: budget,
    retained
  }),
  evaluationRunDrafts: z.strictObject({
    mode: z.enum(['answer', 'retrieval']).optional(),
    target: choice,
    effort: ModelTargetSchema.shape.effort,
    repetitions: numericText,
    budget,
    retained
  }),
  judgeStudyDrafts: z.strictObject({
    groups: z.record(id, z.enum(['calibration', 'holdout', ''])).refine((value) => Object.keys(value).length <= 10000),
    minimumCalibrationCases: numericText,
    minimumHoldoutCases: numericText,
    scoreTolerance: numericText,
    basis: text,
    confirmed: z.boolean(),
    retained
  }),
  judgeHumanReviewDrafts: z.strictObject({
    humanScore: numericText,
    humanVerdict: z.enum(['pass', 'fail', 'unscored', '']),
    basis: text,
    confirmed: z.boolean(),
    retained,
    pendingSubmission: JudgeHumanReviewSchema.optional()
  }),
  evaluationAttributionDrafts: z.strictObject({
    evalRunId: id,
    resultId: id,
    category: z.union([AttributionReviewSchema.shape.category, z.literal('')]),
    note: text,
    expectedVersion: version,
    retained
  }),
  feedbackDrafts: z.strictObject({ type: z.enum(FEEDBACK_TYPES), note: text, evidenceRefs: z.array(id).max(50), retained }),
  feedbackCaseDrafts: z.strictObject({
    question: z.string().max(8000),
    expectedAnswer: z.string().max(8000),
    evidenceRefs: z.array(id).max(50),
    retained
  }),
  datasetFormDrafts: z.strictObject({
    name: z.string().max(8000),
    cases: z
      .array(
        z.strictObject({
          value: z.strictObject({
            id,
            question: z.string().max(40001),
            previousQuestion: z.string().max(40001).optional(),
            scenario: z.string().max(128),
            format: z.string().max(32),
            scope: z.array(SourceRefSchema).max(200).nullable(),
            expectedEvidence: z
              .array(z.strictObject({ ...GoldAtomSchema.shape, humanOrigin: GoldAtomSchema.shape.humanOrigin.nullable() }))
              .max(1000),
            expectedAnswer: z.string().max(100000),
            mustPass: z.boolean(),
            authorRef: LegacyIdSchema.nullable(),
            annotationStatus: z.enum(['machine_suggested', 'user_draft', 'human_confirmed']),
            requiresEvidence: z.boolean(),
            pendingEvidence: z
              .array(z.strictObject({ sourceKey: z.string().max(128), fact: z.string().max(100000), reference: z.string().max(32000) }))
              .max(1000),
            rubric: z.strictObject({
              version: z.string().max(1000),
              criteria: z
                .array(z.strictObject({ id, description: z.string().max(100000), required: z.boolean(), weight: z.number().finite() }))
                .max(1000)
            })
          }),
          scope: z.string().max(1024 * 1024),
          gold: z.string().max(1024 * 1024),
          rubric: z.string().max(1024 * 1024),
          pending: z.string().max(1024 * 1024)
        })
      )
      .max(10000),
    selected: z.number().int().min(-1).max(9999),
    retained
  })
} as const
export type ManualFormBucket = keyof typeof ManualFormDataByBucketSchema
const selectors = {
  independentMediaReference: z.strictObject({
    kind: z.literal('independentMediaReference'),
    vaultId,
    ref: SourceRefSchema,
    originalHash: Sha256Schema,
    referenceId: id
  }),
  gatePolicy: z.strictObject({
    kind: z.literal('gatePolicy'),
    vaultId,
    datasetId: id,
    datasetVersionId: id,
    basePolicyVersion: id.nullable()
  }),
  evaluationDefinition: z.strictObject({ kind: z.literal('evaluationDefinition'), vaultId }),
  evaluationRun: z.strictObject({
    kind: z.literal('evaluationRun'),
    vaultId,
    candidateManifestId: id,
    datasetVersionId: id,
    configurationId: id.nullable(),
    gatePolicyVersion: id
  }),
  judgeStudy: z.strictObject({ kind: z.literal('judgeStudy'), vaultId, datasetVersionId: id, metricVersion: z.string().min(1).max(128) }),
  judgeHumanReview: z.strictObject({
    kind: z.literal('judgeHumanReview'),
    vaultId,
    studyId: id,
    executionAttemptId: id,
    expectedVersion: version
  }),
  evaluationAttribution: z.strictObject({
    kind: z.literal('evaluationAttribution'),
    vaultId,
    evalRunId: id,
    resultId: id,
    expectedVersion: version
  }),
  feedback: z.strictObject({ kind: z.literal('feedback'), vaultId, messageId: LegacyIdSchema }),
  feedbackCase: z.strictObject({
    kind: z.literal('feedbackCase'),
    vaultId,
    messageId: LegacyIdSchema,
    feedbackId: id,
    seed: z.strictObject({ versionId: id, contentHash: Sha256Schema }).nullable().default(null)
  }),
  dataset: z.strictObject({
    kind: z.literal('dataset'),
    vaultId,
    target: z.discriminatedUnion('type', [
      z.strictObject({ type: z.literal('version'), datasetId: id, versionId: id, contentHash: Sha256Schema, expectedVersion: version }),
      z.strictObject({ type: z.literal('new'), draftKey: z.union([z.literal('new'), id]) })
    ])
  })
} as const
export const ManualFormSelectorSchema = z.discriminatedUnion('kind', [
  selectors.independentMediaReference,
  selectors.gatePolicy,
  selectors.evaluationDefinition,
  selectors.evaluationRun,
  selectors.judgeStudy,
  selectors.judgeHumanReview,
  selectors.evaluationAttribution,
  selectors.feedback,
  selectors.feedbackCase,
  selectors.dataset
])
export type ManualFormSelector = z.infer<typeof ManualFormSelectorSchema>
const literalKey = z.string().min(1).max(512),
  remapKey = z.strictObject({ remap: z.literal('gateOwner'), parts: z.tuple([z.string().min(1).max(128), z.string().min(1).max(128)]) })
export const ManualFormSnapshotSchema = z
  .discriminatedUnion('bucket', [
    z.strictObject({
      bucket: z.literal('independentMediaReferenceDrafts'),
      key: literalKey,
      selector: selectors.independentMediaReference,
      data: ManualFormDataByBucketSchema.independentMediaReferenceDrafts
    }),
    z.strictObject({
      bucket: z.literal('gatePolicyDrafts'),
      key: literalKey,
      selector: selectors.gatePolicy,
      data: ManualFormDataByBucketSchema.gatePolicyDrafts
    }),
    z.strictObject({
      bucket: z.literal('evaluationDefinitionDrafts'),
      key: literalKey,
      selector: selectors.evaluationDefinition,
      data: ManualFormDataByBucketSchema.evaluationDefinitionDrafts
    }),
    z.strictObject({
      bucket: z.literal('evaluationRunDrafts'),
      key: literalKey,
      selector: selectors.evaluationRun,
      data: ManualFormDataByBucketSchema.evaluationRunDrafts
    }),
    z.strictObject({
      bucket: z.literal('judgeStudyDrafts'),
      key: remapKey,
      selector: selectors.judgeStudy,
      data: ManualFormDataByBucketSchema.judgeStudyDrafts
    }),
    z.strictObject({
      bucket: z.literal('judgeHumanReviewDrafts'),
      key: remapKey,
      selector: selectors.judgeHumanReview,
      data: ManualFormDataByBucketSchema.judgeHumanReviewDrafts
    }),
    z.strictObject({
      bucket: z.literal('evaluationAttributionDrafts'),
      key: literalKey,
      selector: selectors.evaluationAttribution,
      data: ManualFormDataByBucketSchema.evaluationAttributionDrafts
    }),
    z.strictObject({
      bucket: z.literal('feedbackDrafts'),
      key: literalKey,
      selector: selectors.feedback,
      data: ManualFormDataByBucketSchema.feedbackDrafts
    }),
    z.strictObject({
      bucket: z.literal('feedbackCaseDrafts'),
      key: literalKey,
      selector: selectors.feedbackCase,
      data: ManualFormDataByBucketSchema.feedbackCaseDrafts
    }),
    z.strictObject({
      bucket: z.literal('datasetFormDrafts'),
      key: literalKey,
      selector: selectors.dataset,
      data: ManualFormDataByBucketSchema.datasetFormDrafts
    })
  ])
  .superRefine((snapshot, ctx) => {
    const selector = snapshot.selector
    let expected: string | z.infer<typeof remapKey>
    switch (selector.kind) {
      case 'independentMediaReference':
        expected = JSON.stringify([selector.vaultId, selector.ref.entityType, selector.ref.entityId, selector.originalHash])
        break
      case 'gatePolicy':
        expected = `${selector.vaultId}:${selector.datasetVersionId}`
        break
      case 'evaluationDefinition':
        expected = selector.vaultId
        break
      case 'evaluationRun':
        expected = JSON.stringify([selector.vaultId, selector.candidateManifestId, selector.datasetVersionId, selector.configurationId])
        break
      case 'judgeStudy':
        expected = { remap: 'gateOwner', parts: [selector.datasetVersionId, selector.metricVersion] }
        break
      case 'judgeHumanReview':
        expected = { remap: 'gateOwner', parts: [selector.studyId, selector.executionAttemptId] }
        break
      case 'evaluationAttribution':
        expected = JSON.stringify([selector.vaultId, selector.evalRunId, selector.resultId])
        break
      case 'feedback':
        expected = selector.messageId
        break
      case 'feedbackCase':
        expected = selector.feedbackId
        break
      case 'dataset':
        expected =
          selector.target.type === 'version' ? `${selector.target.datasetId}:${selector.target.versionId}` : selector.target.draftKey
    }
    if (JSON.stringify(snapshot.key) !== JSON.stringify(expected)) ctx.addIssue({ code: 'custom', message: 'MANUAL_FORM_KEY_MISMATCH' })
    if (
      snapshot.bucket === 'independentMediaReferenceDrafts' &&
      (snapshot.selector.ref.vaultId !== snapshot.selector.vaultId ||
        snapshot.selector.ref.entityType !== 'source' ||
        snapshot.selector.originalHash !== snapshot.data.originalHash ||
        snapshot.selector.referenceId !== snapshot.data.referenceId)
    )
      ctx.addIssue({ code: 'custom', message: 'MANUAL_FORM_BASE_MISMATCH' })
    if (snapshot.bucket === 'gatePolicyDrafts' && snapshot.selector.basePolicyVersion !== snapshot.data.basePolicyVersion)
      ctx.addIssue({ code: 'custom', message: 'MANUAL_FORM_BASE_MISMATCH' })
    if (
      snapshot.bucket === 'evaluationAttributionDrafts' &&
      (snapshot.selector.evalRunId !== snapshot.data.evalRunId ||
        snapshot.selector.resultId !== snapshot.data.resultId ||
        snapshot.selector.expectedVersion !== snapshot.data.expectedVersion)
    )
      ctx.addIssue({ code: 'custom', message: 'MANUAL_FORM_VERSION_MISMATCH' })
    if (
      snapshot.bucket === 'judgeHumanReviewDrafts' &&
      snapshot.data.pendingSubmission &&
      snapshot.data.pendingSubmission.expectedVersion !== snapshot.selector.expectedVersion
    )
      ctx.addIssue({ code: 'custom', message: 'MANUAL_FORM_VERSION_MISMATCH' })
    if (JSON.stringify([snapshot.bucket, snapshot.key]).length > 512) ctx.addIssue({ code: 'custom', message: 'MANUAL_FORM_KEY_LIMIT' })
  })
export type ManualFormSnapshot = z.infer<typeof ManualFormSnapshotSchema>
export const manualFormStorageKey = (snapshot: Pick<ManualFormSnapshot, 'bucket' | 'key'>): string =>
  JSON.stringify([snapshot.bucket, snapshot.key])
export const manualFormBucketForKind: Record<ManualFormSelector['kind'], ManualFormBucket> = {
  independentMediaReference: 'independentMediaReferenceDrafts',
  gatePolicy: 'gatePolicyDrafts',
  evaluationDefinition: 'evaluationDefinitionDrafts',
  evaluationRun: 'evaluationRunDrafts',
  judgeStudy: 'judgeStudyDrafts',
  judgeHumanReview: 'judgeHumanReviewDrafts',
  evaluationAttribution: 'evaluationAttributionDrafts',
  feedback: 'feedbackDrafts',
  feedbackCase: 'feedbackCaseDrafts',
  dataset: 'datasetFormDrafts'
}
