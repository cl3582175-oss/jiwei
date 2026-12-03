import { afterEach, beforeEach, expect, it } from 'vitest'
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collectionFixture } from './ragQ0JudgePlanFixture'
import { readQ0JudgeAttempt, assertQ0JudgeAttemptRun, q0JudgeAttemptDirectory } from './ragQ0JudgeAttempt'

let directory: string
const sha = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')
beforeEach(() => (directory = mkdtempSync(join(tmpdir(), 'q0-judge-attempt-'))))
afterEach(() => rmSync(directory, { recursive: true, force: true }))

function fixture() {
  const collection = collectionFixture(directory),
    file = (name: string, value: unknown) => {
      const path = join(directory, name),
        bytes = JSON.stringify(value)
      writeFileSync(path, bytes, { mode: 0o444 })
      return { path, sha256: sha(bytes) }
    },
    launcher = file('old-launcher.json', { expected: 35 }),
    plan = file('old-plan.json', { expected: 35 }),
    observations = [{ id: 'physical-parent', sendStatus: 'canceled', httpStatus: null, reasonCodes: [] }],
    rows = collection.raw.answers.map((row, i) => ({
      ...row,
      score: null,
      error: i < 2 ? 'ModelIdleTimeout' : 'Q0_JUDGE_NOT_STARTED',
      judgeState: i < 2 ? 'unmeasured' : 'not_run',
      judge_not_run: i >= 2,
      ...(i < 2 ? { judgeProtocolAttempts: [{ judgement: { job: { id: `job-${i}`, transportObservations: observations } } }] } : {})
    })),
    raw = file('old-raw.json', {
      mode: 'judge-only',
      answers: rows,
      judgeOnly: { collection: collection.ref, nativeObservation: 'authorized', plan: { mirror: plan } }
    }),
    claim = file('old-claim.json', { collection: collection.ref, output: raw.path }),
    closedState = file('old-closed.json', {
      launcher,
      exitCode: 1,
      raw: [raw],
      collection: { collection: collection.ref },
      provider: { counts: { messages: 80, providers: 1, ai_usage: 76 } },
      qualityVerified: false,
      stageAccepted: false
    }),
    verification = file('old-verification.json', {
      raw,
      closedState,
      exitCode: 1,
      expectedCases: 35,
      scoresMeasured: 0,
      nativeReceiptObserved: true,
      unknownAttemptsMayBeRetriedInOldSlot: false,
      physicalSendEvidence: 'Physical send outcomes remain unknown.',
      qualityVerified: false,
      stageAccepted: false
    }),
    closedAnswerState = file('answers-closed.json', { exitCode: 0 }),
    manifest = {
      protocol: 'q0-judge-attempt-v2',
      attemptId: 'judge-v2',
      applicationCommit: collection.raw.commit,
      label: collection.raw.label,
      userData: directory,
      collection: collection.ref,
      dataset: collection.manifest.dataset,
      library: collection.manifest.library,
      indexSnapshot: collection.manifest.indexSnapshot,
      indexFingerprint: collection.manifest.indexFingerprint,
      closedAnswerState,
      parent: { launcher, closedState, raw, plan, claim, verification },
      countsBaseline: { messages: 80, providers: 1, ai_usage: 76 },
      expected: 35,
      precedingTurns: 5,
      storedCompletedMessages: 40,
      generation: false,
      providerImport: false,
      resume: false,
      authority: 'Attempt identity only; a fresh Main native receipt is required.'
    },
    attemptRoot = join(directory, 'judge-attempts', manifest.attemptId)
  mkdirSync(attemptRoot, { recursive: true })
  const path = join(attemptRoot, 'attempt.v2.json')
  const save = () => {
    if (readFileSyncSafe(path)) chmodSync(path, 0o600)
    writeFileSync(path, JSON.stringify(manifest), { mode: 0o444 })
    chmodSync(path, 0o444)
    return { path, sha256: sha(readFileSync(path)) }
  }
  return {
    manifest,
    ref: save(),
    save,
    run: {
      root: directory,
      applicationCommit: manifest.applicationCommit,
      label: manifest.label,
      userData: directory,
      collection: manifest.collection,
      dataset: manifest.dataset,
      library: manifest.library,
      indexSnapshot: manifest.indexSnapshot,
      indexFingerprint: manifest.indexFingerprint
    }
  }
}
function readFileSyncSafe(path: string) {
  try {
    return readFileSync(path)
  } catch {
    return null
  }
}

it('binds a fresh attempt to the unchanged collection and the closed failed parent without hiding unknown sends', () => {
  const f = fixture(),
    attempt = readQ0JudgeAttempt(f.ref)
  expect(() => assertQ0JudgeAttemptRun(attempt, f.run)).not.toThrow()
  expect(q0JudgeAttemptDirectory(directory, attempt.manifest.attemptId)).toBe(join(directory, 'judge-attempts', 'judge-v2', 'results'))
  expect(attempt.parentOutcome).toMatchObject({ expected: 35, scoresMeasured: 0, exitCode: 1, unknownPhysicalOutcomes: 2 })
  expect(attempt.parentOutcome.physicalObservations).toHaveLength(2)
})
it.each(['attemptId', 'expected', 'resume', 'messages', 'usage'] as const)('rejects an invalid %s before a new attempt can run', (kind) => {
  const f = fixture()
  if (kind === 'attemptId') f.manifest.attemptId = '../old'
  if (kind === 'expected') f.manifest.expected = 34
  if (kind === 'resume') f.manifest.resume = true
  if (kind === 'messages') f.manifest.countsBaseline.messages = 81
  if (kind === 'usage') f.manifest.countsBaseline.ai_usage = 75
  expect(() => readQ0JudgeAttempt(f.save())).toThrow()
})
it.each(['applicationCommit', 'label', 'userData', 'indexFingerprint'] as const)(
  'keeps the original %s bound even when the new attempt has a new name',
  (key) => {
    const f = fixture(),
      attempt = readQ0JudgeAttempt(f.ref)
    expect(() => assertQ0JudgeAttemptRun(attempt, { ...f.run, [key]: 'changed' })).toThrow('Q0_JUDGE_ATTEMPT_RUN_MISMATCH')
  }
)
it('rejects a changed failed parent without altering or deleting any previous artifact', () => {
  const f = fixture()
  chmodSync(f.manifest.parent.raw.path, 0o600)
  writeFileSync(f.manifest.parent.raw.path, '{}')
  chmodSync(f.manifest.parent.raw.path, 0o444)
  expect(() => readQ0JudgeAttempt(f.ref)).toThrow()
  expect(readFileSync(f.manifest.parent.raw.path, 'utf8')).toBe('{}')
})
it('rejects an attempt results symlink before it can write into the original result directory', () => {
  const f = fixture(),
    attempt = readQ0JudgeAttempt(f.ref),
    original = join(directory, 'original-results')
  mkdirSync(original)
  writeFileSync(join(original, 'parent-claim.json'), 'preserved')
  symlinkSync(original, join(directory, 'judge-attempts', f.manifest.attemptId, 'results'), 'dir')
  expect(() => assertQ0JudgeAttemptRun(attempt, f.run)).toThrow('Q0_JUDGE_ATTEMPT_RUN_MISMATCH')
  expect(readFileSync(join(original, 'parent-claim.json'), 'utf8')).toBe('preserved')
})
