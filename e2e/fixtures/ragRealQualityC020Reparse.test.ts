import { expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import type { Job } from '../../src/shared/types'
import {
  C020CandidateObservationInputSchema,
  c020CandidateDisclosure,
  c020ProcessingJobs,
  c020ZeroPaidJournal,
  readC020RetainedCandidate,
  recoverC020RetryJob,
  validateC020CandidateObservation
} from './realQualityC020Reparse'
import type { StrategyVersion } from '../../src/shared/knowledgeStrategies'

const request = { mode: 'retry' as const, sourceId: 'binder-fixture', beforeSegmentIds: ['old'], requestedAt: 1000 },
  job = (id: string, status: Job['status'] = 'done', createdAt = 1001): Job => ({
    id,
    kind: 'source.segment',
    key: 'segment:binder-fixture',
    status,
    progress: 1,
    attempts: 1,
    error: null,
    title: 'Index binder',
    lane: 'user',
    waiting: null,
    yielded: false,
    runAfter: createdAt,
    createdAt,
    updatedAt: createdAt
  })

it('recovers a lost retry receipt from the unique new Main job, including a terminal job', () => {
  const actual = job('actual')
  expect(recoverC020RetryJob([job('old', 'done', 999), actual], request)).toBe(actual)
  expect(recoverC020RetryJob([actual], request, 'actual')).toBe(actual)
})

it('stops when a non-idempotent retry cannot be proved or its owner changed', () => {
  for (const jobs of [[], [job('old')], [job('too-early', 'done', 999)], [job('a'), job('b')]])
    expect(() => recoverC020RetryJob(jobs, request)).toThrow('C020_RETRY_UNCERTAIN')
  expect(() => recoverC020RetryJob([job('actual')], request, 'other')).toThrow('C020_RETRY_UNCERTAIN')
  expect(() =>
    recoverC020RetryJob(
      Array.from({ length: 200 }, (_, index) => job(String(index))),
      request
    )
  ).toThrow('C020_JOB_HISTORY_TRUNCATED')
})

it('identifies both ordinary producers so an existing running job is observed without another retry', () => {
  const segment = job('segment', 'running'),
    ingest = { ...job('ingest', 'queued'), kind: 'ingest.project', key: 'ingest:source:binder-fixture' },
    other = { ...job('other'), key: 'segment:other' },
    candidate = { ...ingest, id: 'candidate', key: 'candidate:source:binder-fixture' }
  expect(c020ProcessingJobs([segment, ingest, other, candidate], 'binder-fixture')).toEqual([segment, ingest])
})

it('keeps every local transport error while accepting unchanged cumulative paid counters', () => {
  const row = (kind: string, data: Record<string, unknown> = {}) => JSON.stringify({ kind, bindingHash: 'bound', ...data }) + '\n',
    history = row('accepted-before-forward', { purpose: 'generation' }) + row('accepted-before-forward', { purpose: 'judge' }),
    localErrors =
      row('transport-error', { purpose: null, operation: 'tokens', method: 'POST' }) +
      row('transport-error', { purpose: null, operation: 'embeddings' }),
    proof = c020ZeroPaidJournal(Buffer.from(history + localErrors), 'bound', { generations: 1, judges: 1 }, Buffer.byteLength(history))
  expect(proof.forwarded).toEqual({ generations: 1, judges: 1 })
  expect(proof.transportErrorRows.map((value) => value.operation)).toEqual(['tokens', 'embeddings'])
  expect(() =>
    c020ZeroPaidJournal(
      Buffer.from(history + row('accepted-before-forward', { purpose: 'generation' })),
      'bound',
      { generations: 1, judges: 1 },
      Buffer.byteLength(history)
    )
  ).toThrow('C020_ZERO_PAID_COUNTERS_CHANGED')
  expect(() =>
    c020ZeroPaidJournal(Buffer.from(history + row('arm')), 'bound', { generations: 1, judges: 1 }, Buffer.byteLength(history))
  ).toThrow('C020_ZERO_PAID_COUNTERS_CHANGED')
})

const ids = {
    vault: '01900000-0000-7000-8000-000200000001',
    source: '01900000-0000-7000-8000-000200000002',
    old: '01900000-0000-7000-8000-000200000003',
    revision: '01900000-0000-7000-8000-000200000004',
    manifest: '01900000-0000-7000-8000-000200000005',
    job: '01900000-0000-7000-8000-000200000006',
    retry: '01900000-0000-7000-8000-000200000007',
    recipe: '01900000-0000-7000-8000-000200000008'
  },
  ref = { vaultId: ids.vault, entityType: 'source' as const, entityId: ids.source },
  pin = { path: '/offline/pinned.json', sha256: 'a'.repeat(64) }
function candidateInput() {
  const input = C020CandidateObservationInputSchema.parse({
      schemaVersion: 't074-c020-candidate-observation-v1',
      preparation: pin,
      failedRun: pin,
      reparseOwner: pin,
      candidateEvidence: pin
    }),
    receipt = {
      state: 'candidate_ready',
      purpose: 'health_correction',
      manifest: { vaultId: ids.vault, id: ids.manifest },
      expectedActive: null,
      memberHash: 'd'.repeat(64),
      strategyHash: 'e'.repeat(64),
      configurationHash: 'f'.repeat(64),
      permissionHash: '0'.repeat(64),
      policyEpoch: 1,
      sourceEpochs: [{ revisionId: ids.revision, epoch: 1 }],
      builtRoot: ref,
      recipeId: ids.recipe,
      recipeRevision: 6
    },
    jobResultRaw = JSON.stringify(receipt),
    diagnostic = {
      schemaVersion: 'c020-reparse-candidate-diagnostic-v1',
      jobId: ids.job,
      jobKind: 'ingest.project',
      jobStatus: 'done',
      jobResultRaw,
      jobResultRawSha256: createHash('sha256').update(jobResultRaw).digest('hex'),
      candidateReceipt: receipt,
      candidateRevisionId: ids.revision,
      parentRevisionId: ids.old,
      candidateArtifactHash: 'b'.repeat(64),
      candidateSourceIRHash: 'c'.repeat(64),
      originalHash: 'd'.repeat(64),
      priorFailedRun: { ...pin, statePreserved: 'failed' }
    }
  return { input, candidate: readC020RetainedCandidate(diagnostic), diagnostic }
}
const failedRun = {
    state: 'failed',
    inputHash: pin.sha256,
    reparse: { jobIds: [ids.retry] },
    latestJobs: [{ id: ids.job, kind: 'ingest.project', status: 'done', key: `ingest:source:${ids.source}` }]
  },
  retainedOwner = { binding: { planSha256: pin.sha256 }, actions: { reparse: { state: 'complete', response: { jobId: ids.retry } } } }

it('binds read-only candidate observation to the consumed retry and preserves the historical FAILED state', () => {
  const { input, candidate } = candidateInput()
  expect(() => validateC020CandidateObservation(input, candidate, ref, ids.old, failedRun, retainedOwner)).not.toThrow()
  expect(() =>
    validateC020CandidateObservation(input, candidate, ref, ids.old, { ...failedRun, state: 'verified' }, retainedOwner)
  ).toThrow()
  expect(() =>
    validateC020CandidateObservation(input, candidate, ref, ids.old, failedRun, {
      ...retainedOwner,
      actions: { reparse: { state: 'pending', response: { jobId: ids.retry } } }
    })
  ).toThrow()
  candidate.revisionId = ids.old
  expect(() => validateC020CandidateObservation(input, candidate, ref, ids.old, failedRun, retainedOwner)).toThrow(
    'C020_RETAINED_CANDIDATE_OWNER_CHANGED'
  )
})

it('records an undisclosed candidate without treating it as absent and retains an actually disclosed role', () => {
  const { candidate } = candidateInput(),
    version = {
      ref: { revisionId: ids.revision, manifestId: ids.manifest },
      role: 'history'
    } as StrategyVersion
  expect(c020CandidateDisclosure([], candidate)).toEqual({ state: 'not_disclosed' })
  expect(c020CandidateDisclosure([version], candidate)).toEqual({ state: 'disclosed', version })
  expect(() => c020CandidateDisclosure([version, version], candidate)).toThrow('C020_CANDIDATE_DISCLOSURE_AMBIGUOUS')
})

it('rejects an altered retained Main job result before an application can be launched', () => {
  const { diagnostic } = candidateInput()
  expect(() => readC020RetainedCandidate({ ...diagnostic, jobResultRaw: '{}' })).toThrow('C020_RETAINED_JOB_RESULT_CHANGED')
  expect(() =>
    readC020RetainedCandidate({ ...diagnostic, candidateReceipt: { ...diagnostic.candidateReceipt, recipeRevision: 7 } })
  ).toThrow('C020_RETAINED_JOB_RESULT_CHANGED')
})
