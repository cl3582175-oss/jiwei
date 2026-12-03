import type { JudgeHumanReviewInput } from '@shared/knowledgeJudgeCalibration'

export type JudgeStudyFormDraft = {
  groups: Record<string, 'calibration' | 'holdout' | ''>
  minimumCalibrationCases: string
  minimumHoldoutCases: string
  scoreTolerance: string
  basis: string
  confirmed: boolean
  retained: boolean
}
export type JudgeHumanReviewFormDraft = {
  humanScore: string
  humanVerdict: 'pass' | 'fail' | 'unscored' | ''
  basis: string
  confirmed: boolean
  retained: boolean
  pendingSubmission?: JudgeHumanReviewInput
}
export const emptyJudgeStudyForm = (): JudgeStudyFormDraft => ({
  groups: {},
  minimumCalibrationCases: '',
  minimumHoldoutCases: '',
  scoreTolerance: '',
  basis: '',
  confirmed: false,
  retained: false
})
export const emptyJudgeHumanReviewForm = (): JudgeHumanReviewFormDraft => ({
  humanScore: '',
  humanVerdict: '',
  basis: '',
  confirmed: false,
  retained: false
})
export const judgeReviewNumber = (value: string): number => (value.trim() ? Number(value) : NaN)
export const judgeStudyFormKey = (owner: string, versionId: string, metricVersion: string): string =>
  JSON.stringify([owner, versionId, metricVersion])
export const judgeHumanReviewFormKey = (owner: string, studyId: string, executionId: string): string =>
  JSON.stringify([owner, studyId, executionId])
