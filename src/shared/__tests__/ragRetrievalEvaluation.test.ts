import { expect, it } from 'vitest'
import type { SourceSpanRef } from '../ragCore'
import { originalRetrievalAnchor } from '../ragRetrievalEvaluation'
import { QueryEmbeddingObservationSchema } from '../evaluationRetrievalObservation'
const root = { vaultId: 'fixture', entityType: 'source' as const, entityId: 'physical' },
  revisionId = '019a0000-0000-7000-8000-000000000001',
  span = (location: Record<string, unknown>): SourceSpanRef =>
    ({
      rootRef: root,
      sourceSnapshotHash: 'a'.repeat(64),
      revisionId,
      unitId: revisionId,
      view: 'machine',
      location: { ...location, revisionId, validationStatus: 'verified' }
    }) as SourceSpanRef
it('projects exact native coordinates without revision or display metadata and never widens block/source anchors', () => {
  expect(originalRetrievalAnchor(span({ kind: 'text', start: 2, end: 5, precision: 'exact', quote: 'not gold' }))).toEqual({
    rootRef: root,
    originalHash: 'a'.repeat(64),
    location: { kind: 'text', start: 2, end: 5, precision: 'exact' }
  })
  expect(
    originalRetrievalAnchor(
      span({
        kind: 'sheet',
        sheetId: 'sheet',
        sheetName: 'Display',
        region: '$A$1:$B$2',
        rowStart: 1,
        rowEnd: 2,
        columnStart: 1,
        columnEnd: 2,
        precision: 'exact'
      })
    )
  ).toMatchObject({ location: { kind: 'sheet', region: 'A1:B2', sheetId: 'sheet', precision: 'exact' } })
  expect(originalRetrievalAnchor(span({ kind: 'block', blockId: 'block', start: 2, end: 5, precision: 'exact' }))).toBeNull()
  expect(originalRetrievalAnchor(span({ kind: 'source', precision: 'unknown' }))).toBeNull()
  expect(
    originalRetrievalAnchor({
      ...span({ kind: 'text', start: 0, end: 20, precision: 'exact' }),
      textRange: { start: 2, end: 5, rangeHash: 'b'.repeat(64) }
    })
  ).toBeNull()
})
it('reconciles failed native invocations, rejects duplicate or non-v7 facts and keeps active calls unknown', () => {
  const invocation = {
      id: revisionId,
      vaultId: 'fixture',
      requestId: revisionId,
      manifestId: revisionId,
      scopeHash: 'a'.repeat(64),
      profileId: revisionId,
      compatibilityEpoch: revisionId,
      profileHash: 'a'.repeat(64),
      artifactHash: 'b'.repeat(64),
      runtimeHash: 'c'.repeat(64),
      inputHash: 'd'.repeat(64),
      inputTokens: 10,
      purpose: 'query_embedding',
      sink: 'local',
      status: 'failed',
      startedAt: 100,
      finishedAt: 200
    },
    observation = {
      schemaVersion: 'query-embedding-invocation-observation-v1',
      state: 'complete',
      requestId: revisionId,
      invocations: [invocation],
      physicalInvocationCount: 1,
      inputTokens: 10
    }
  expect(QueryEmbeddingObservationSchema.parse(observation)).toEqual(observation)
  expect(QueryEmbeddingObservationSchema.safeParse({ ...observation, physicalInvocationCount: 0 }).success).toBe(false)
  expect(
    QueryEmbeddingObservationSchema.safeParse({
      ...observation,
      invocations: [invocation, invocation],
      physicalInvocationCount: 2,
      inputTokens: 20
    }).success
  ).toBe(false)
  expect(
    QueryEmbeddingObservationSchema.safeParse({
      ...observation,
      invocations: [{ ...invocation, id: '019a0000-0000-4000-8000-000000000001' }]
    }).success
  ).toBe(false)
  const active = {
    ...observation,
    state: 'unknown',
    invocations: [{ ...invocation, status: 'started', finishedAt: null }],
    physicalInvocationCount: null,
    inputTokens: null
  }
  expect(QueryEmbeddingObservationSchema.parse(active)).toEqual(active)
  expect(QueryEmbeddingObservationSchema.safeParse({ ...active, physicalInvocationCount: 0 }).success).toBe(false)
})

it('retains the remote request ceiling separately from observed usage', () => {
  const invocation = {
      id: revisionId,
      vaultId: 'fixture',
      requestId: revisionId,
      manifestId: revisionId,
      scopeHash: 'a'.repeat(64),
      profileId: revisionId,
      compatibilityEpoch: revisionId,
      profileHash: 'b'.repeat(64),
      inputHash: 'c'.repeat(64),
      purpose: 'query_embedding',
      sink: 'cloud',
      providerId: 'embedding-provider',
      endpointIdentity: 'd'.repeat(64),
      model: 'embedding-model',
      operation: 'tokenize',
      reservedInputTokens: 48,
      observedInputTokens: 17,
      reservedCostUsd: 0.001,
      status: 'complete',
      startedAt: 100,
      finishedAt: 200
    },
    observation = {
      schemaVersion: 'query-embedding-invocation-observation-v1',
      state: 'complete',
      requestId: revisionId,
      invocations: [invocation],
      physicalInvocationCount: 1,
      inputTokens: 17
    }
  expect(QueryEmbeddingObservationSchema.parse(observation)).toEqual(observation)
  expect(QueryEmbeddingObservationSchema.safeParse({ ...observation, inputTokens: 48 }).success).toBe(false)
  for (const counts of [49, null]) {
    expect(
      QueryEmbeddingObservationSchema.safeParse({ ...observation, invocations: [{ ...invocation, observedInputTokens: counts }] }).success
    ).toBe(false)
  }
  const failure = { ...observation, invocations: [{ ...invocation, status: 'failed', observedInputTokens: null }] }
  expect(QueryEmbeddingObservationSchema.safeParse(failure).success).toBe(false)
  const unknown = QueryEmbeddingObservationSchema.parse({ ...failure, state: 'unknown', inputTokens: null, physicalInvocationCount: null })
  expect(unknown.invocations[0]).toMatchObject({ status: 'failed', observedInputTokens: null, reservedCostUsd: 0.001 })
})
