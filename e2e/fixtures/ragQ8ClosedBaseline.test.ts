import { afterEach, beforeEach, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beginClosedReadonlySourcePhase } from './knowledgeHealthReadonlySidecars'

let directory: string, mainEntry: string, database: string, attemptDirectory: string
const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')
beforeEach(() => {
  directory = realpathSync(mkdtempSync(join(tmpdir(), 'q8-closed-metadata-')))
  mkdirSync(join(directory, 'data'))
  mkdirSync(join(directory, 'foreign'))
  attemptDirectory = join(directory, 'attempt')
  mkdirSync(attemptDirectory)
  mainEntry = join(directory, 'main.js')
  database = join(directory, 'data/jiwei.db')
  writeFileSync(mainEntry, 'owned test compiler metadata')
  writeFileSync(database, 'ordinary-file fingerprint fixture; no SQLite is opened by these tests')
  writeFileSync(
    join(directory, 'jiwei-config.json'),
    JSON.stringify({
      dataDir: join(directory, 'foreign'),
      vaults: [{ path: join(directory, 'data') }, { path: join(directory, 'foreign') }]
    })
  )
  writeFileSync(join(directory, 'readonly-source-sidecar-observations.jsonl'), 'original taint remains\n')
})
afterEach(() => rmSync(directory, { recursive: true, force: true }))
function input() {
  const stat = statSync(database),
    snapshot = { bytes: stat.size, mtimeMs: stat.mtimeMs, sha256: sha(database) }
  return {
    directory,
    mainEntry,
    mainSha256: sha(mainEntry),
    attemptDirectory,
    closed: {
      readonly: true,
      queryOnly: 1,
      liveDatabaseHandles: 0,
      walPresent: false,
      changesBefore: 0,
      changesAfter: 0,
      databaseBefore: snapshot,
      databaseAfter: { ...snapshot }
    }
  }
}
it('records a new closed-file baseline without inventing a writer or resetting an old tainted journal', () => {
  const phase = beginClosedReadonlySourcePhase(input())
  expect(phase.baseline.writer).toBeNull()
  expect(phase.baseline.writerPids).toEqual([])
  expect(phase.journal).toBe(join(attemptDirectory, 'readonly-source-sidecar-observations.jsonl'))
  expect(phase.receiptPath).toBe(join(attemptDirectory, 'readonly-source-sidecars-cleanup.json'))
  expect(readFileSync(join(directory, 'readonly-source-sidecar-observations.jsonl'), 'utf8')).toBe('original taint remains\n')
})
it('rejects preexisting empty sidecars without deleting or enrolling either file', () => {
  writeFileSync(database + '-wal', '')
  writeFileSync(database + '-shm', 'existing unrelated shared memory')
  expect(() => beginClosedReadonlySourcePhase(input())).toThrow('READONLY_SOURCE_CLOSED_COLLECTOR_BASELINE_REQUIRED')
  expect(existsSync(database + '-wal')).toBe(true)
  expect(readFileSync(database + '-shm', 'utf8')).toBe('existing unrelated shared memory')
  expect(existsSync(join(attemptDirectory, 'readonly-source-sidecar-observations.jsonl'))).toBe(false)
})
it.each(['database-hash', 'main-hash', 'changes', 'non-readonly'] as const)('rejects %s mismatch before issuing a fresh phase', (fault) => {
  const value = input()
  if (fault === 'database-hash') value.closed.databaseAfter.sha256 = 'b'.repeat(64)
  if (fault === 'main-hash') value.mainSha256 = 'b'.repeat(64)
  if (fault === 'changes') value.closed.changesAfter = 1
  if (fault === 'non-readonly') value.closed.readonly = false
  expect(() => beginClosedReadonlySourcePhase(value)).toThrow('READONLY_SOURCE_CLOSED_COLLECTOR_BASELINE_REQUIRED')
  expect(existsSync(join(attemptDirectory, 'readonly-source-sidecar-observations.jsonl'))).toBe(false)
})
it('rejects a genuinely open source descriptor even when supplied metadata claims zero handles', () => {
  const descriptor = openSync(database, 'r')
  try {
    expect(() => beginClosedReadonlySourcePhase(input())).toThrow('READONLY_SOURCE_CLOSED_COLLECTOR_BASELINE_REQUIRED')
  } finally {
    closeSync(descriptor)
  }
})
