import { expect, it } from 'vitest'
import { EvaluationAuthorizationObservationSchema, EvaluationAuthorizationObservationV1Schema } from '../ragCore'
const id = '00000000-0000-7000-8000-000000000001',
  base = {
    state: 'complete',
    planId: id,
    runId: id,
    matrixCellId: id,
    executionAttemptId: id,
    controlHash: 'a'.repeat(64),
    sourceBindingsHash: 'b'.repeat(64),
    violationCount: 0,
    physicalAttemptCount: 2,
    reasonCodes: []
  }
it('retains exact v1 protocol without manufacturing local embedding observations', () => {
  const v1 = { ...base, schemaVersion: 'evaluation-authorization-observation-v1' }
  expect(EvaluationAuthorizationObservationSchema.parse(v1)).toEqual(EvaluationAuthorizationObservationV1Schema.parse(v1))
  expect('queryEmbeddingInvocationCount' in EvaluationAuthorizationObservationSchema.parse(v1)).toBe(false)
  expect(EvaluationAuthorizationObservationSchema.safeParse({ ...v1, queryEmbeddingInvocationCount: 0 }).success).toBe(false)
})
it('accepts v2 only with complete reconciled HTTP and query embedding counts', () => {
  const v2 = {
    ...base,
    schemaVersion: 'evaluation-authorization-observation-v2',
    llmHttpAttemptCount: 1,
    queryEmbeddingInvocationCount: 1,
    queryEmbeddingInputTokens: 12,
    queryEmbeddingObservationHash: 'c'.repeat(64)
  }
  expect(EvaluationAuthorizationObservationSchema.parse(v2)).toEqual(v2)
  expect(EvaluationAuthorizationObservationSchema.safeParse({ ...v2, physicalAttemptCount: 1 }).success).toBe(false)
  expect(EvaluationAuthorizationObservationSchema.safeParse({ ...v2, queryEmbeddingObservationHash: null }).success).toBe(false)
  expect(EvaluationAuthorizationObservationSchema.safeParse({ ...base, schemaVersion: v2.schemaVersion }).success).toBe(false)
})
it('keeps unknown v1 and v2 observations unknown rather than accepting measured zero', () => {
  const v1 = {
    ...base,
    schemaVersion: 'evaluation-authorization-observation-v1',
    state: 'unknown',
    violationCount: null,
    physicalAttemptCount: null,
    reasonCodes: ['EXECUTION_INTERRUPTED']
  }
  const v2 = {
    ...v1,
    schemaVersion: 'evaluation-authorization-observation-v2',
    llmHttpAttemptCount: null,
    queryEmbeddingInvocationCount: null,
    queryEmbeddingInputTokens: null,
    queryEmbeddingObservationHash: null
  }
  expect(EvaluationAuthorizationObservationSchema.parse(v1)).toEqual(v1)
  expect(EvaluationAuthorizationObservationSchema.parse(v2)).toEqual(v2)
  expect(EvaluationAuthorizationObservationSchema.safeParse({ ...v1, physicalAttemptCount: 0 }).success).toBe(false)
  expect(EvaluationAuthorizationObservationSchema.safeParse({ ...v2, queryEmbeddingInvocationCount: 0 }).success).toBe(false)
})
