import { afterEach, beforeEach, expect, it } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { collectionFixture } from './ragQ0JudgePlanFixture'

let directory: string
const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'q0-judge-plan-'))
})
afterEach(() => rmSync(directory, { recursive: true, force: true }))

it('reads a complete immutable 35-answer collection as data without granting judge authority', async () => {
  const fixture = collectionFixture(directory),
    { readQ0JudgeCollection } = await import('./ragQ0JudgePlan'),
    read = readQ0JudgeCollection(fixture.ref)
  expect(read.rows).toHaveLength(35)
  expect(read.runtimeSources.S1).toEqual({ sourceId: 'actual-source', revisionId: '01900000-0000-7000-8000-000000000001' })
  expect(read.manifest.judges).toBe(0)
  expect(read).not.toHaveProperty('approved')
})

it('rejects a different valid application commit before a genuine collection can be claimed as that run', async () => {
  const fixture = collectionFixture(directory),
    { readQ0JudgeCollection, assertQ0JudgeCollectionRun } = await import('./ragQ0JudgePlan'),
    collection = readQ0JudgeCollection(fixture.ref),
    run = {
      applicationCommit: fixture.manifest.applicationCommit,
      label: fixture.manifest.label,
      dataset: fixture.manifest.dataset,
      indexFingerprint: fixture.manifest.indexFingerprint,
      userData: directory,
      libraryPath: fixture.manifest.library.path,
      bindings: fixture.raw.bindings
    }
  expect(() => assertQ0JudgeCollectionRun(collection, run)).not.toThrow()
  expect(() => assertQ0JudgeCollectionRun(collection, { ...run, applicationCommit: 'd'.repeat(40) })).toThrow(
    'Q0_JUDGE_COLLECTION_RUN_MISMATCH'
  )
})

it.each(['label', 'dataset hash', 'dataset bytes', 'index', 'missing index', 'userData', 'library', 'bindings'] as const)(
  'preserves the existing collection/run mismatch check for %s',
  async (field) => {
    const fixture = collectionFixture(directory),
      { readQ0JudgeCollection, assertQ0JudgeCollectionRun } = await import('./ragQ0JudgePlan'),
      collection = readQ0JudgeCollection(fixture.ref),
      run: Parameters<typeof assertQ0JudgeCollectionRun>[1] = {
        applicationCommit: fixture.manifest.applicationCommit,
        label: fixture.manifest.label,
        dataset: { ...fixture.manifest.dataset },
        indexFingerprint: fixture.manifest.indexFingerprint,
        userData: directory,
        libraryPath: fixture.manifest.library.path,
        bindings: { ...fixture.raw.bindings }
      },
      other = join(directory, 'other')
    mkdirSync(other)
    writeFileSync(join(other, 'library.json'), '{}')
    if (field === 'label') run.label = 'another_run'
    if (field === 'dataset hash') run.dataset.datasetHash = 'd'.repeat(64)
    if (field === 'dataset bytes') run.dataset.sha256 = 'd'.repeat(64)
    if (field === 'index') run.indexFingerprint = 'd'.repeat(64)
    if (field === 'missing index') run.indexFingerprint = undefined
    if (field === 'userData') run.userData = other
    if (field === 'library') run.libraryPath = join(other, 'library.json')
    if (field === 'bindings') run.bindings.S1 = 'different-source'
    expect(() => assertQ0JudgeCollectionRun(collection, run)).toThrow('Q0_JUDGE_COLLECTION_RUN_MISMATCH')
  }
)

it.each([
  'missing answer',
  'different collection response',
  'duplicate preceding identity',
  'scored row',
  'wrong index',
  'writable raw'
] as const)('rejects %s even when a caller recomputes collection hashes', async (mutation) => {
  const fixture = collectionFixture(directory),
    { readQ0JudgeCollection } = await import('./ragQ0JudgePlan')
  if (mutation === 'missing answer') fixture.raw.answers.pop()
  if (mutation === 'different collection response') fixture.raw.answers[0].response.message.content = 'substituted answer'
  if (mutation === 'duplicate preceding identity') {
    const followups = fixture.raw.answers.filter((row) => row.previousResponse)
    followups[1].previousResponse!.message.id = followups[0].previousResponse!.message.id
    followups[1].pendingPreviousAnswer!.messageId = followups[0].previousResponse!.message.id
  }
  if (mutation === 'scored row') (fixture.raw.answers[0] as unknown as { score: unknown }).score = { correct: 2 }
  if (mutation === 'wrong index') fixture.manifest.indexFingerprint = sha('other')
  const ref = fixture.rewriteRaw()
  if (mutation === 'writable raw') chmodSync(fixture.manifest.answers.path, 0o600)
  expect(() => readQ0JudgeCollection(ref)).toThrow('Q0_JUDGE_COLLECTION_UNVERIFIED')
})
