import { z } from 'zod'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { isAbsolute } from 'node:path'
import { DomainIdSchema, IndexCandidateReceiptSchema, Sha256Schema, type SourceRef } from '../../src/shared/ragCore'
import type { StrategyVersion } from '../../src/shared/knowledgeStrategies'
import type { Job } from '../../src/shared/types'

const observationPin = z.strictObject({ path: z.string().refine(isAbsolute), sha256: Sha256Schema })
export const C020CandidateObservationInputSchema = z.strictObject({
  schemaVersion: z.literal('t074-c020-candidate-observation-v1'),
  preparation: observationPin,
  failedRun: observationPin,
  reparseOwner: observationPin,
  candidateEvidence: observationPin
})

export function readC020RetainedCandidate(raw: unknown) {
  const diagnostic = z
    .object({
      schemaVersion: z.literal('c020-reparse-candidate-diagnostic-v1'),
      jobId: DomainIdSchema,
      jobKind: z.literal('ingest.project'),
      jobStatus: z.literal('done'),
      jobResultRaw: z.string(),
      jobResultRawSha256: Sha256Schema,
      candidateReceipt: IndexCandidateReceiptSchema,
      candidateRevisionId: DomainIdSchema,
      parentRevisionId: DomainIdSchema,
      candidateArtifactHash: Sha256Schema,
      candidateSourceIRHash: Sha256Schema,
      originalHash: Sha256Schema,
      priorFailedRun: observationPin.extend({ statePreserved: z.literal('failed') })
    })
    .parse(raw)
  if (
    createHash('sha256').update(diagnostic.jobResultRaw).digest('hex') !== diagnostic.jobResultRawSha256 ||
    !isDeepStrictEqual(IndexCandidateReceiptSchema.parse(JSON.parse(diagnostic.jobResultRaw)), diagnostic.candidateReceipt)
  )
    throw new Error('C020_RETAINED_JOB_RESULT_CHANGED')
  return {
    jobId: diagnostic.jobId,
    revisionId: diagnostic.candidateRevisionId,
    parentRevisionId: diagnostic.parentRevisionId,
    artifactHash: diagnostic.candidateArtifactHash,
    sourceIRPayloadSha256: diagnostic.candidateSourceIRHash,
    originalHash: diagnostic.originalHash,
    newIndexRole: 'candidate' as const,
    receipt: diagnostic.candidateReceipt,
    priorFailedRun: { path: diagnostic.priorFailedRun.path, sha256: diagnostic.priorFailedRun.sha256 }
  }
}

/** Bind the observation to the already consumed retry and its failed run.
 * This is metadata validation only; it grants neither retry nor publication. */
export function validateC020CandidateObservation(
  input: z.infer<typeof C020CandidateObservationInputSchema>,
  target: ReturnType<typeof readC020RetainedCandidate>,
  ref: SourceRef,
  oldRevisionId: string,
  failedRun: unknown,
  retainedOwner: unknown
) {
  const failed = z
      .object({
        state: z.literal('failed'),
        inputHash: Sha256Schema,
        reparse: z.object({ jobIds: z.array(DomainIdSchema).length(1) }),
        latestJobs: z.array(z.object({ id: DomainIdSchema, kind: z.string(), status: z.string(), key: z.string().nullable() }))
      })
      .parse(failedRun),
    owner = z
      .object({
        binding: z.object({ planSha256: Sha256Schema }),
        actions: z.object({ reparse: z.object({ state: z.literal('complete'), response: z.object({ jobId: DomainIdSchema }) }) })
      })
      .parse(retainedOwner)
  if (
    !isDeepStrictEqual(target.priorFailedRun, input.failedRun) ||
    failed.inputHash !== input.preparation.sha256 ||
    owner.binding.planSha256 !== input.preparation.sha256 ||
    failed.reparse.jobIds[0] !== owner.actions.reparse.response.jobId ||
    !failed.latestJobs.some(
      (job) =>
        job.id === target.jobId && job.kind === 'ingest.project' && job.status === 'done' && job.key === `ingest:source:${ref.entityId}`
    ) ||
    !isDeepStrictEqual(target.receipt.builtRoot, ref) ||
    target.parentRevisionId !== oldRevisionId ||
    target.revisionId === oldRevisionId ||
    !target.receipt.sourceEpochs.some((entry) => entry.revisionId === target.revisionId)
  )
    throw new Error('C020_RETAINED_CANDIDATE_OWNER_CHANGED')
}

/** A scoped catalog may omit an unowned candidate. Absence is disclosed as
 * absence from this response, never as proof that the candidate does not exist. */
export function c020CandidateDisclosure(
  rows: readonly StrategyVersion[],
  target: { revisionId: string; receipt: { manifest: { id: string } } }
) {
  const found = rows.filter((row) => row.ref.revisionId === target.revisionId && row.ref.manifestId === target.receipt.manifest.id)
  if (found.length > 1) throw new Error('C020_CANDIDATE_DISCLOSURE_AMBIGUOUS')
  return found.length ? { state: 'disclosed' as const, version: found[0] } : { state: 'not_disclosed' as const }
}

export const C020RetryRequestSchema = z.strictObject({
  mode: z.literal('retry'),
  sourceId: z.string().min(1),
  beforeSegmentIds: z.array(z.string().min(1)),
  requestedAt: z.number().int().positive()
})
export type C020RetryRequest = z.infer<typeof C020RetryRequestSchema>

export function c020ProcessingJobs(jobs: readonly Job[], sourceId: string): Job[] {
  return jobs.filter(
    (job) =>
      (job.kind === 'source.segment' && job.key === `segment:${sourceId}`) ||
      (job.kind === 'ingest.project' && job.key === `ingest:source:${sourceId}`)
  )
}

/** retry has no renderer idempotency key and Main only deduplicates queued
 * jobs. A lost receipt is recovered from Main, never by calling retry again. */
export function recoverC020RetryJob(jobs: readonly Job[], raw: C020RetryRequest, recordedJobId?: string): Job {
  const request = C020RetryRequestSchema.parse(raw)
  // jobs.list exposes the latest 200 rows without a continuation cursor.
  if (jobs.length >= 200) throw new Error('C020_JOB_HISTORY_TRUNCATED')
  const candidates = c020ProcessingJobs(jobs, request.sourceId).filter(
    (job) => job.kind === 'source.segment' && !request.beforeSegmentIds.includes(job.id) && job.createdAt >= request.requestedAt
  )
  if (candidates.length !== 1 || (recordedJobId && candidates[0].id !== recordedJobId)) throw new Error('C020_RETRY_UNCERTAIN')
  return candidates[0]
}

/** The network owner's full journal remains the diagnostic record. Only its
 * binding and paid authorization/send counters decide this zero-paid proof. */
export function c020ZeroPaidJournal(
  bytes: Buffer,
  bindingHash: string,
  expected: { generations: number; judges: number },
  runStartBytes: number
) {
  const parse = (text: string) =>
      text
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    rows = parse(bytes.toString()),
    forwarded = { generations: 0, judges: 0 },
    transportErrorRows = rows.filter((row) => row.kind === 'transport-error')
  for (const row of rows) {
    if (row.bindingHash !== bindingHash) throw new Error('C020_JOURNAL_BINDING_CHANGED')
    if (row.kind === 'accepted-before-forward') {
      if (row.purpose !== 'generation' && row.purpose !== 'judge') throw new Error('C020_UNKNOWN_PAID_PURPOSE')
      forwarded[row.purpose === 'generation' ? 'generations' : 'judges']++
    }
  }
  if (!isDeepStrictEqual(forwarded, expected) || parse(bytes.subarray(runStartBytes).toString()).some((row) => row.kind === 'arm'))
    throw new Error('C020_ZERO_PAID_COUNTERS_CHANGED')
  return { forwarded, transportErrorRows }
}
