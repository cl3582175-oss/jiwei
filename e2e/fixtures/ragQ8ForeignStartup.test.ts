import { expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { foreignStartupIndexState } from './knowledgeHealthForeignAnswerNative'

type Job = Parameters<typeof foreignStartupIndexState>[0][number]
const hash = (value: string) => createHash('sha256').update(value).digest('hex'),
  completed = (id: string): Job => ({
    id,
    kind: 'index.sync',
    status: 'done',
    progress: 1,
    attempts: 1,
    error: null,
    key: 'index.sync',
    payloadHash: hash('{}'),
    resultHash: hash('{"added":0,"removed":0}')
  })

it('does not capture a foreign-read baseline after only the first real startup job has finished', () => {
  const first = completed('startup-note-images'),
    second = completed('startup-installed-ingest')
  expect(foreignStartupIndexState([])).toBe('pending')
  expect(foreignStartupIndexState([first])).toBe('pending')
  expect(foreignStartupIndexState([first, { ...second, status: 'queued', attempts: 0, progress: 0, resultHash: null }])).toBe('pending')
  expect(foreignStartupIndexState([first, { ...second, status: 'running', progress: 0, resultHash: null }])).toBe('pending')
  expect(foreignStartupIndexState([first, second])).toBe('settled')
})

it('uses the configured index recipes and an empty current library after legacy index.sync is retired', () => {
  const empty = { notes: 0, sources: 0, configured: false }
  expect(foreignStartupIndexState([], empty)).toBe('pending')
  expect(foreignStartupIndexState([], { ...empty, configured: true })).toBe('settled')
  expect(() => foreignStartupIndexState([], { ...empty, configured: true, notes: 1 })).toThrow('Q8_FOREIGN_CURRENT_LIBRARY_NOT_EMPTY')
  expect(() => foreignStartupIndexState([completed('legacy-sync')], { ...empty, configured: true })).toThrow(
    'Q8_FOREIGN_UNEXPECTED_STARTUP_JOBS'
  )
})

it.each([
  { kind: 'knowledge.evaluate' },
  { key: null },
  { payloadHash: hash('{"sourceId":"unexpected"}') },
  { attempts: 2 },
  { status: 'failed', error: 'STARTUP_FAILED' },
  { status: 'canceled' }
])('refuses an unexpected worker instead of excluding it from the jobs baseline: %j', (patch) => {
  expect(() => foreignStartupIndexState([completed('first'), { ...completed('second'), ...patch }])).toThrow(
    'Q8_FOREIGN_UNEXPECTED_STARTUP_JOB'
  )
})

it.each([
  { attempts: 0 },
  { progress: 0.5 },
  { resultHash: null },
  { resultHash: hash('{"added":1,"removed":0}') },
  { resultHash: hash('{"added":0,"removed":1}') }
])('requires the actual terminal index worker to have made no content change: %j', (patch) => {
  expect(() => foreignStartupIndexState([completed('first'), { ...completed('second'), ...patch }])).toThrow(
    'Q8_FOREIGN_STARTUP_INDEX_NOT_NOOP'
  )
})

it('rejects extra jobs and leaves all observed rows intact for the full before/after comparison', () => {
  const first = Object.freeze(completed('first')),
    second = Object.freeze(completed('second')),
    rows = Object.freeze([first, second])
  expect(foreignStartupIndexState(rows)).toBe('settled')
  expect(rows).toEqual([first, second])
  expect(() => foreignStartupIndexState([first, second, completed('third')])).toThrow('Q8_FOREIGN_UNEXPECTED_STARTUP_JOBS')
  expect(() => foreignStartupIndexState([first, first])).toThrow('Q8_FOREIGN_UNEXPECTED_STARTUP_JOBS')
})
