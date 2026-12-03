import { afterEach, beforeEach, expect, test } from 'vitest'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readRealQualityJournalPrefix, RealQualityCheckpoint, type RealQualityCheckpointBinding } from './realQualityCheckpoint'

let directory: string
let path: string
let binding: RealQualityCheckpointBinding
let owners: RealQualityCheckpoint[]
beforeEach(() => {
  directory = mkdtempSync(join(realpathSync(tmpdir()), 'jiwei-t074-checkpoint-'))
  const userData = join(directory, 'workspace')
  mkdirSync(userData)
  path = join(directory, 'checkpoint.json')
  binding = { planSha256: 'a'.repeat(64), mainSha256: 'b'.repeat(64), userData }
  owners = []
})
afterEach(() => {
  for (const owner of owners) owner.close()
  rmSync(directory, { recursive: true, force: true })
})
const open = () => {
  const owner = new RealQualityCheckpoint(path, binding)
  owners.push(owner)
  return owner
}

test('pins the known journal prefix across append and refuses rollback or loss', () => {
  const journal = join(directory, 'network.jsonl')
  writeFileSync(journal, '{"event":"start"}\n', { mode: 0o600 })
  const first = readRealQualityJournalPrefix(journal)
  writeFileSync(journal, '{"event":"start"}\n{"event":"physical-send"}\n')
  const second = readRealQualityJournalPrefix(journal, first)
  expect(second.bytes).toBeGreaterThan(first.bytes)
  writeFileSync(journal, '{"event":"start"}\n')
  expect(() => readRealQualityJournalPrefix(journal, second)).toThrow('T074_NETWORK_JOURNAL_ROLLED_BACK')
  rmSync(journal)
  expect(() => readRealQualityJournalPrefix(journal, first)).toThrow('T074_NETWORK_JOURNAL_MISSING')
})

test('rejects same-length journal replacement and a symbolic journal', () => {
  const journal = join(directory, 'network.jsonl'),
    target = join(directory, 'other.jsonl')
  writeFileSync(journal, 'a\n', { mode: 0o600 })
  const known = readRealQualityJournalPrefix(journal)
  writeFileSync(journal, 'b\n')
  expect(() => readRealQualityJournalPrefix(journal, known)).toThrow('T074_NETWORK_JOURNAL_ROLLED_BACK')
  renameSync(journal, target)
  symlinkSync(target, journal)
  expect(() => readRealQualityJournalPrefix(journal, known)).toThrow('T074_NETWORK_JOURNAL_REGULAR_FILE_REQUIRED')
})

test('a restart retains the original pending message owner instead of allocating another send', () => {
  const first = open()
  first.begin('initial-chat', { question: 'Independent real question', providerId: 'saved-provider' })
  first.observe('initial-chat', { conversationId: 'conversation-1', messageId: 'message-1' })
  first.close()
  const resumed = open()
  expect(resumed.begin('initial-chat', { question: 'Independent real question', providerId: 'saved-provider' })).toMatchObject({
    state: 'pending',
    observation: { conversationId: 'conversation-1', messageId: 'message-1' }
  })
  expect(() => resumed.observe('initial-chat', { conversationId: 'conversation-2', messageId: 'message-2' })).toThrow(
    'T074_ACTION_OWNER_CHANGED'
  )
})

test('an unknown send remains pending without manufacturing a terminal receipt', () => {
  open().begin('initial-chat', { question: 'Exact question' })
  expect(JSON.parse(readFileSync(path, 'utf8')).actions['initial-chat']).toMatchObject({ state: 'pending' })
  expect(open).toThrow()
  expect(JSON.parse(readFileSync(path, 'utf8')).actions['initial-chat']).not.toHaveProperty('response')
})

test('the original request and completed public receipt are immutable', () => {
  const checkpoint = open()
  checkpoint.begin('confirm-evaluation', { previewToken: 'actual-token', idempotencyKey: 'original-key' })
  checkpoint.complete('confirm-evaluation', { jobId: 'job-1', evalRunId: 'run-1' })
  expect(checkpoint.begin('confirm-evaluation', { previewToken: 'actual-token', idempotencyKey: 'original-key' }).state).toBe('complete')
  expect(() => checkpoint.begin('confirm-evaluation', { previewToken: 'new-token', idempotencyKey: 'new-key' })).toThrow(
    'T074_ACTION_REQUEST_CHANGED'
  )
  expect(() => checkpoint.complete('confirm-evaluation', { jobId: 'job-2', evalRunId: 'run-2' })).toThrow('T074_ACTION_RECEIPT_CHANGED')
})

test('a plan, Main or workspace change cannot reuse an existing checkpoint', () => {
  const first = open()
  first.close()
  for (const changed of [
    { ...binding, planSha256: 'c'.repeat(64) },
    { ...binding, mainSha256: 'd'.repeat(64) }
  ]) {
    expect(() => new RealQualityCheckpoint(path, changed)).toThrow('T074_CHECKPOINT_BINDING_CHANGED')
    expect(existsSync(path + '.lock')).toBe(false)
  }
  open()
})

test('concurrent owners cannot both record a write or model send', () => {
  const first = open()
  expect(() => new RealQualityCheckpoint(path, binding)).toThrow()
  first.begin('initial-chat', { question: 'One request only' })
  expect(existsSync(path + '.lock')).toBe(true)
})

test('a released owner cannot authorize even a previously pending send', () => {
  const owner = open()
  owner.begin('initial-chat', { question: 'Original' })
  owner.close()
  expect(() => owner.begin('initial-chat', { question: 'Original' })).toThrow('T074_CHECKPOINT_CLOSED')
})

test('loss of the real lock prevents writes before replacing any checkpoint bytes', () => {
  const owner = open()
  const before = readFileSync(path, 'utf8')
  renameSync(path + '.lock', path + '.original-lock')
  writeFileSync(path + '.lock', 'different owner', { mode: 0o600 })
  try {
    expect(() => owner.begin('initial-chat', { question: 'Do not send' })).toThrow('T074_CHECKPOINT_LOCK_OWNER_CHANGED')
    expect(readFileSync(path, 'utf8')).toBe(before)
  } finally {
    rmSync(path + '.lock')
    renameSync(path + '.original-lock', path + '.lock')
  }
})

test('out-of-band changes are detected before replacing the checkpoint', () => {
  const owner = open()
  writeFileSync(path, 'external change\n', { mode: 0o600 })
  expect(() => owner.begin('initial-chat', { question: 'Do not send' })).toThrow('T074_CHECKPOINT_CONCURRENT_CHANGE')
  expect(readFileSync(path, 'utf8')).toBe('external change\n')
})

test('regular-file and private-permission checks reject symlinks, including dangling links', () => {
  const outside = join(directory, 'outside')
  writeFileSync(outside, 'protected', { mode: 0o600 })
  for (const target of [outside, join(directory, 'missing')]) {
    symlinkSync(target, path)
    expect(() => new RealQualityCheckpoint(path, binding)).toThrow('T074_CHECKPOINT_REGULAR_FILE_REQUIRED')
    expect(readFileSync(outside, 'utf8')).toBe('protected')
    rmSync(path)
  }
  const owner = open()
  owner.close()
  chmodSync(path, 0o644)
  expect(() => new RealQualityCheckpoint(path, binding)).toThrow('T074_CHECKPOINT_REGULAR_FILE_REQUIRED')
})

test('tampered request content and prototype keys cannot become resumed actions', () => {
  const owner = open()
  expect(() => owner.begin('__proto__', {})).toThrow()
  owner.begin('initial-chat', { question: 'Frozen' })
  owner.close()
  const value = JSON.parse(readFileSync(path, 'utf8'))
  value.actions['initial-chat'].request.question = 'Changed'
  writeFileSync(path, JSON.stringify(value), { mode: 0o600 })
  expect(() => new RealQualityCheckpoint(path, binding)).toThrow('T074_CHECKPOINT_REQUEST_CHANGED')
})
