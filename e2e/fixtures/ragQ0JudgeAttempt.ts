import { lstatSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { hashQ0 } from './ragQ0'
import { readQ0JudgeCollection, readQ0JudgeFile, type Q0JudgeFileRef } from './ragQ0JudgePlan'

export const Q0_JUDGE_ATTEMPT_PROTOCOL = 'q0-judge-attempt-v2' as const
export const Q0JudgeAttemptIdSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/)
const sha = z.string().regex(/^[a-f0-9]{64}$/),
  file = z.strictObject({ path: z.string().min(1).refine(isAbsolute), sha256: sha }),
  counts = z.strictObject({ messages: z.literal(80), providers: z.literal(1), ai_usage: z.number().int().nonnegative() }),
  schema = z.strictObject({
    protocol: z.literal(Q0_JUDGE_ATTEMPT_PROTOCOL),
    attemptId: Q0JudgeAttemptIdSchema,
    applicationCommit: z.string().regex(/^[a-f0-9]{40}$/),
    label: z.string().regex(/^[a-zA-Z0-9_-]+$/),
    userData: z.string().min(1).refine(isAbsolute),
    collection: file,
    dataset: file.extend({ datasetHash: sha }),
    library: file,
    indexSnapshot: file,
    indexFingerprint: sha,
    closedAnswerState: file,
    parent: z.strictObject({ launcher: file, closedState: file, raw: file, plan: file, claim: file, verification: file }),
    countsBaseline: counts,
    expected: z.literal(35),
    precedingTurns: z.literal(5),
    storedCompletedMessages: z.literal(40),
    generation: z.literal(false),
    providerImport: z.literal(false),
    resume: z.literal(false),
    authority: z.literal('Attempt identity only; a fresh Main native receipt is required.')
  })
export type Q0JudgeAttemptManifest = z.infer<typeof schema>
const same = (left: unknown, right: unknown) => hashQ0(left) === hashQ0(right)
const changed = (): never => {
  throw new Error('Q0_JUDGE_ATTEMPT_UNVERIFIED')
}

/** Durable attempt identity, never a permission or a reusable Main owner. All
 * parent files remain at their original paths; a new attempt has fresh slots. */
export function readQ0JudgeAttempt(ref: Q0JudgeFileRef) {
  if (lstatSync(ref.path).isSymbolicLink()) changed()
  const manifest = schema.parse(JSON.parse(readQ0JudgeFile(ref, true).toString('utf8'))),
    read = (input: Q0JudgeFileRef) => JSON.parse(readQ0JudgeFile(input, true).toString('utf8')),
    parent = manifest.parent,
    closed = read(parent.closedState),
    raw = read(parent.raw),
    verification = read(parent.verification),
    claim = read(parent.claim),
    plan = read(parent.plan),
    collection = readQ0JudgeCollection(manifest.collection),
    baseline = counts.parse(closed.provider?.counts)
  read(parent.launcher)
  read(manifest.closedAnswerState)
  if (
    closed.exitCode !== 1 ||
    closed.qualityVerified !== false ||
    closed.stageAccepted !== false ||
    !same(closed.launcher, parent.launcher) ||
    !same(closed.raw, [parent.raw]) ||
    !same(closed.collection?.collection, manifest.collection) ||
    !same(verification.raw, parent.raw) ||
    !same(verification.closedState, parent.closedState) ||
    verification.exitCode !== 1 ||
    verification.expectedCases !== 35 ||
    verification.scoresMeasured !== 0 ||
    verification.nativeReceiptObserved !== true ||
    verification.unknownAttemptsMayBeRetriedInOldSlot !== false ||
    verification.qualityVerified !== false ||
    verification.stageAccepted !== false ||
    typeof verification.physicalSendEvidence !== 'string' ||
    !verification.physicalSendEvidence ||
    raw.mode !== 'judge-only' ||
    raw.judgeOnly?.nativeObservation !== 'authorized' ||
    !same(raw.judgeOnly?.collection, manifest.collection) ||
    !same(raw.judgeOnly?.plan?.mirror, parent.plan) ||
    !same(claim.collection, manifest.collection) ||
    claim.output !== parent.raw.path ||
    plan.expected !== 35 ||
    !Array.isArray(raw.answers) ||
    raw.answers.length !== 35 ||
    raw.answers.some((row: { score: unknown }) => row.score !== null) ||
    !same(
      raw.answers.map((row: { id: string }) => row.id),
      collection.rows.map((row) => row.id)
    ) ||
    manifest.countsBaseline.ai_usage < baseline.ai_usage ||
    collection.manifest.applicationCommit !== manifest.applicationCommit ||
    collection.manifest.label !== manifest.label ||
    realpathSync(collection.manifest.userData) !== realpathSync(manifest.userData) ||
    !same(collection.manifest.dataset, manifest.dataset) ||
    !same(collection.manifest.library, manifest.library) ||
    !same(collection.manifest.indexSnapshot, manifest.indexSnapshot) ||
    collection.manifest.indexFingerprint !== manifest.indexFingerprint
  )
    changed()
  const caseStates = raw.answers.map(
      (row: {
        id: string
        error: string | null
        judgeState: string
        judge_not_run: boolean
        judgeProtocolAttempts?: {
          judgement?: {
            job?: {
              id?: string
              transportObservations?: { id: string; sendStatus: string; httpStatus: number | null; reasonCodes: string[] }[]
            }
          }
        }[]
      }) => ({
        caseId: row.id,
        error: row.error,
        state: row.judgeState,
        judgeNotRun: row.judge_not_run,
        jobs: (row.judgeProtocolAttempts ?? []).map((attempt) => ({
          id: attempt.judgement?.job?.id ?? null,
          observations: (attempt.judgement?.job?.transportObservations ?? []).map((item) => ({
            id: item.id,
            sendStatus: item.sendStatus,
            httpStatus: item.httpStatus,
            reasonCodes: [...item.reasonCodes]
          }))
        }))
      })
    ),
    physicalObservations = caseStates.flatMap((item: (typeof caseStates)[number]) =>
      item.jobs.flatMap((job: (typeof item.jobs)[number]) =>
        job.observations.map((observation: (typeof job.observations)[number]) => ({ caseId: item.caseId, jobId: job.id, ...observation }))
      )
    )
  return {
    ref: { ...ref },
    manifest,
    parentOutcome: {
      expected: 35 as const,
      scoresMeasured: 0 as const,
      exitCode: 1 as const,
      physicalSendEvidence: verification.physicalSendEvidence as string,
      unknownPhysicalOutcomes: physicalObservations.filter((item: (typeof physicalObservations)[number]) => item.httpStatus === null)
        .length,
      physicalObservations,
      caseStates,
      oldSlotsMayBeRetried: false as const
    }
  }
}
export type Q0JudgeAttemptIdentity = ReturnType<typeof readQ0JudgeAttempt>
export function q0JudgeAttemptDirectory(root: string, attemptId: string) {
  const id = Q0JudgeAttemptIdSchema.parse(attemptId),
    canonicalRoot = realpathSync(root)
  for (const parts of [['judge-attempts'], ['judge-attempts', id], ['judge-attempts', id, 'results']]) {
    const path = join(root, ...parts),
      stat = lstatSync(path, { throwIfNoEntry: false })
    if (stat && (stat.isSymbolicLink() || realpathSync(path) !== join(canonicalRoot, ...parts)))
      throw new Error('Q0_JUDGE_ATTEMPT_RUN_MISMATCH')
  }
  return join(root, 'judge-attempts', id, 'results')
}
export function assertQ0JudgeAttemptRun(
  attempt: Q0JudgeAttemptIdentity,
  run: {
    root: string
    applicationCommit: string
    label: string
    userData: string
    collection: Q0JudgeFileRef
    dataset: Q0JudgeAttemptManifest['dataset']
    library: Q0JudgeFileRef
    indexSnapshot: Q0JudgeFileRef
    indexFingerprint: string | undefined
  }
): void {
  const { manifest } = attempt
  q0JudgeAttemptDirectory(run.root, manifest.attemptId)
  if (
    manifest.applicationCommit !== run.applicationCommit ||
    manifest.label !== run.label ||
    manifest.userData !== run.userData ||
    !same(manifest.collection, run.collection) ||
    !same(manifest.dataset, run.dataset) ||
    !same(manifest.library, run.library) ||
    !same(manifest.indexSnapshot, run.indexSnapshot) ||
    manifest.indexFingerprint !== run.indexFingerprint ||
    attempt.ref.path !== join(run.root, 'judge-attempts', manifest.attemptId, 'attempt.v2.json') ||
    realpathSync(dirname(attempt.ref.path)) !== join(realpathSync(run.root), 'judge-attempts', manifest.attemptId)
  )
    throw new Error('Q0_JUDGE_ATTEMPT_RUN_MISMATCH')
}
