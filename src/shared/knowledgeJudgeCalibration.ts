import { z } from 'zod'
import { DomainIdSchema, Sha256Schema } from './ragCore'
import type { EvalCase } from './knowledgeHealth'

export const JudgeStudyCreateSchema = z
  .strictObject({
    datasetVersionId: DomainIdSchema,
    metricVersion: z.string().min(1).max(128),
    calibrationCaseIds: z.array(DomainIdSchema).min(1).max(10000),
    holdoutCaseIds: z.array(DomainIdSchema).min(1).max(10000),
    minimumCalibrationCases: z.number().int().positive().max(10000),
    minimumHoldoutCases: z.number().int().positive().max(10000),
    scoreTolerance: z.number().finite().min(0).max(1),
    confirmedUntunedHoldout: z.literal(true),
    basis: z.string().trim().min(1).max(8000)
  })
  .superRefine((value, ctx) => {
    const all = [...value.calibrationCaseIds, ...value.holdoutCaseIds]
    if (new Set(all).size !== all.length)
      ctx.addIssue({ code: 'custom', message: 'Calibration and holdout partitions must be disjoint and unique' })
    if (value.calibrationCaseIds.length < value.minimumCalibrationCases || value.holdoutCaseIds.length < value.minimumHoldoutCases)
      ctx.addIssue({ code: 'custom', message: 'A partition cannot omit its declared minimum sample size' })
  })
export const JudgeHumanReviewSchema = z
  .strictObject({
    reviewToken: DomainIdSchema,
    idempotencyKey: DomainIdSchema,
    expectedVersion: z.number().int().nonnegative(),
    humanScore: z.number().finite().min(0).max(1).nullable(),
    humanVerdict: z.enum(['pass', 'fail', 'unscored']),
    basis: z.string().trim().min(1).max(8000),
    confirmedIndependentReview: z.literal(true)
  })
  .refine((value) => (value.humanVerdict === 'unscored') === (value.humanScore === null), 'Unscored human judgment remains unknown')
export type JudgeHumanReviewInput = z.infer<typeof JudgeHumanReviewSchema>
export interface JudgeStudySummary {
  id: string
  datasetVersionId: string
  datasetHash: string
  metricVersion: string
  judgeIdentityHash: string
  calibrationCaseIds: string[]
  holdoutCaseIds: string[]
  minimumCalibrationCases: number
  minimumHoldoutCases: number
  scoreTolerance: number
  authorRef: string
  createdAt: number
}
export interface JudgeStudyPartitionResult {
  assigned: number
  minimum: number
  reviewed: number
  scored: number
  agreements: number
  disagreements: number
  unknown: number
}
export interface JudgeStudyAssessment {
  state: 'ready' | 'incomplete' | 'needs_review' | 'unconfigured'
  reasons: string[]
  calibration: JudgeStudyPartitionResult
  holdout: JudgeStudyPartitionResult
}
export interface JudgeHumanReviewReceipt {
  id: string
  studyId: string
  executionAttemptId: string
  version: number
  humanScore: number | null
  humanVerdict: 'pass' | 'fail' | 'unscored'
  authorRef: string
  createdAt: number
}
export interface JudgeHumanReviewHistoryItem {
  id: string
  studyId: string
  executionAttemptId: string
  version: number
  authorRef: string
  createdAt: number
  availability: 'available' | 'restricted'
  value: {
    humanScore: number | null
    humanVerdict: 'pass' | 'fail' | 'unscored'
    basis: string
    answerHash: string
    confirmedIndependentReview: true
  } | null
}
export interface JudgeStudyReport {
  study: JudgeStudySummary
  assessment: JudgeStudyAssessment
  attestation: { version: 'evaluation-judge-study-v1'; confirmedUntunedHoldout: true; basis: string }
  samples: { caseId: string; executionAttemptId: string | null; review: JudgeHumanReviewReceipt | null; modelResultId: string | null }[]
}
export interface JudgeHumanReviewTarget {
  reviewToken: string
  expiresAt: number
  studyId: string
  executionAttemptId: string
  caseId: string
  expectedVersion: number
  answerHash: string
  question: string
  previousQuestion: string | null
  answer: string
  expectedAnswer: string
  rubric: EvalCase['rubric']
  gold: { id: string; sourceIds: string[]; quote: string; requiredFragments: string[] }[]
  references: {
    id: string
    sourceId: string
    text: string
    referenceSha256: string
    coverage: 'full_body' | 'page' | 'excerpt'
    page?: number
    start?: number
    end?: number
  }[]
  group: 'calibration' | 'holdout'
}
export const JudgeStudyReadSchema = z.strictObject({ studyId: DomainIdSchema })
export const JudgeStudyListSchema = z.strictObject({
  datasetVersionId: DomainIdSchema,
  metricVersion: z.string().min(1).max(128),
  pageSize: z.number().int().min(1).max(50).default(20),
  cursor: z.string().min(1).max(4096).optional()
})
export const JudgeHumanReviewPrepareSchema = z.strictObject({ studyId: DomainIdSchema, executionAttemptId: DomainIdSchema })
export const JudgeHumanReviewHistorySchema = z.strictObject({
  studyId: DomainIdSchema,
  executionAttemptId: DomainIdSchema,
  pageSize: z.number().int().min(1).max(50).default(20),
  cursor: z.string().min(1).max(2048).optional()
})
export const JudgeStudyIdentitySchema = z.strictObject({ datasetHash: Sha256Schema, judgeIdentityHash: Sha256Schema })
