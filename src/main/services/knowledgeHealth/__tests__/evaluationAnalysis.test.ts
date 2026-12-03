import { expect, it } from 'vitest'
import { MetricResultSchema } from '@shared/ragCore'
import { compareEvaluationMetricValues, evaluationFailureCandidates } from '@shared/ragEvaluationAnalysis'
import type { ExpectedMetricOutcome } from '@shared/ragMetrics'

const metric = (overrides: Record<string, unknown> = {}) =>
  MetricResultSchema.parse({
    definitionVersion: 'measured-evidence-v1',
    unit: 'ratio',
    eligibleN: 2,
    frozenN: 2,
    attemptedN: 2,
    completedN: 2,
    validN: 2,
    failedN: 0,
    unscoredN: 0,
    invalidatedN: 0,
    excludedByPolicyN: 0,
    officialValue: 0.5,
    diagnosticPartial: 0.5,
    reason: null,
    ...overrides
  })
it('compares only matching complete definitions and keeps missing, zero and partial denominators incomparable', () => {
  expect(compareEvaluationMetricValues(metric(), metric({ officialValue: 0.75, diagnosticPartial: 0.75 }), 'same', 'same')).toMatchObject({
    state: 'comparable',
    delta: 0.25
  })
  expect(compareEvaluationMetricValues(null, metric(), null, 'same')).toMatchObject({ delta: null, reasonCode: 'METRIC_NOT_COLLECTED' })
  const empty = metric({ eligibleN: 0, frozenN: 0, attemptedN: 0, completedN: 0, validN: 0, officialValue: null, diagnosticPartial: null })
  expect(compareEvaluationMetricValues(empty, empty, 'same', 'same')).toMatchObject({
    delta: null,
    reasonCode: 'ZERO_EXPECTED_DENOMINATOR'
  })
  expect(compareEvaluationMetricValues(metric(), metric(), 'old', 'new')).toMatchObject({
    delta: null,
    reasonCode: 'INCOMPATIBLE_METRIC_BASIS'
  })
  expect(compareEvaluationMetricValues(metric(), metric({ definitionVersion: 'changed-v2' }), 'same', 'same')).toMatchObject({
    delta: null,
    reasonCode: 'INCOMPATIBLE_METRIC_BASIS'
  })
  const partial = metric({
    attemptedN: 2,
    completedN: 1,
    validN: 1,
    failedN: 1,
    officialValue: null,
    diagnosticPartial: 1,
    reason: 'INCOMPLETE_EXPECTED_MATRIX'
  })
  expect(compareEvaluationMetricValues(partial, partial, 'same', 'same')).toMatchObject({
    delta: null,
    reasonCode: 'INCOMPLETE_OR_DIAGNOSTIC_METRIC'
  })
  expect(compareEvaluationMetricValues(metric({ officialValue: null }), metric({ officialValue: null }), 'same', 'same')).toMatchObject({
    delta: null,
    reasonCode: 'INCOMPLETE_OR_DIAGNOSTIC_METRIC'
  })
})
it('retains unknown quality causes and records failing trace stages as investigation candidates only', () => {
  const outcome = { status: 'complete', resultId: 'result', caseVerdict: 'fail', reasonCode: null } as ExpectedMetricOutcome
  expect(evaluationFailureCandidates(outcome, [])).toEqual([
    {
      category: 'unknown',
      basis: 'unknown',
      reasonCode: 'QUALITY_FAILURE_CAUSE_UNDETERMINED',
      evidenceRef: { kind: 'result', id: 'result' }
    }
  ])
  expect(evaluationFailureCandidates({ ...outcome, caseVerdict: 'pass' } as ExpectedMetricOutcome, [])).toEqual([])
  expect(
    evaluationFailureCandidates(outcome, [
      { traceId: 'optional', stage: 'rerank', status: 'unavailable', reasonCodes: ['RERANKER_NOT_CONFIGURED'] }
    ])[0]
  ).toMatchObject({ category: 'unknown', basis: 'unknown', reasonCode: 'QUALITY_FAILURE_CAUSE_UNDETERMINED' })
  expect(
    evaluationFailureCandidates(outcome, [{ traceId: 'actual-trace', stage: 'rerank', status: 'failed', reasonCodes: ['RERANK_FAILED'] }])
  ).toEqual([
    {
      category: 'ranking',
      basis: 'observed',
      reasonCode: 'RERANK_FAILED',
      evidenceRef: { kind: 'trace', id: 'actual-trace', stage: 'rerank' }
    }
  ])
  expect(
    evaluationFailureCandidates(
      {
        resultId: null,
        status: 'failed',
        executionAttemptId: 'attempt',
        scoringAttemptId: null,
        reasonCode: 'EXECUTION_INTERRUPTED'
      } as ExpectedMetricOutcome,
      []
    )
  ).toEqual([
    {
      category: 'environment',
      basis: 'observed',
      reasonCode: 'EXECUTION_INTERRUPTED',
      evidenceRef: { kind: 'execution_attempt', id: 'attempt' }
    }
  ])
})
