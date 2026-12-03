import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  existsSync,
  realpathSync,
  symlinkSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beginReadonlySourcePhase, observeReadonlySourcePhase, cleanupReadonlySourceSidecars } from './knowledgeHealthReadonlySidecars'

const os = vi.hoisted(() => ({ handles: '', alive: new Set<number>() }))
vi.mock('node:child_process', () => ({
  spawnSync: (file: string) =>
    file.endsWith('lsof')
      ? { status: os.handles ? 0 : 1, stdout: os.handles, stderr: '' }
      : { status: 0, stdout: '2001 1\n2002 2001\n', stderr: '' }
}))
let directory: string, database: string, mainEntry: string
beforeEach(() => {
  os.handles = ''
  os.alive.clear()
  vi.spyOn(process, 'kill').mockImplementation((pid) => {
    if (os.alive.has(pid)) return true
    throw Object.assign(new Error('no such process'), { code: 'ESRCH' })
  })
  directory = realpathSync(mkdtempSync(join(tmpdir(), 'owned-ro-sidecars-')))
  mkdirSync(join(directory, 'data'))
  mkdirSync(join(directory, 'foreign'))
  database = join(directory, 'data/jiwei.db')
  mainEntry = join(directory, 'main.js')
  writeFileSync(database, 'unchanged closed source DB fixture')
  writeFileSync(mainEntry, 'frozen compiled Main fixture')
  writeFileSync(
    join(directory, 'jiwei-config.json'),
    JSON.stringify({
      dataDir: join(directory, 'foreign'),
      vaults: [
        { id: 'source', path: join(directory, 'data') },
        { id: 'foreign', path: join(directory, 'foreign') }
      ]
    })
  )
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(directory, { recursive: true, force: true })
})
const begin = () =>
  beginReadonlySourcePhase({ directory, mainEntry, writer: { pid: 1001, exitCode: 0, signalCode: null }, writerPids: [1001] })
const create = () => {
  writeFileSync(database + '-wal', '')
  writeFileSync(database + '-shm', Buffer.alloc(32768))
}

it('records absent sidecars after real writer exit and clears only its observed empty inodes after every owner exits', () => {
  const phase = begin()
  create()
  os.alive.add(2001)
  os.alive.add(2002)
  os.handles =
    'p2001\nf11\nar\nn' + database + '\nf12\nau\nn' + database + '-wal\nf13\nau\nn' + database + '-shm\nftxt\na \nn' + database + '-shm\n'
  observeReadonlySourcePhase(phase, 'foreign-launch-before-first-api', 2001)
  const walInode = lstatSync(database + '-wal').ino,
    before = readFileSync(database)
  os.alive.clear()
  os.handles = ''
  const receipt = cleanupReadonlySourceSidecars(phase, { allAppsClosed: true, additionalOwnedPids: [2001, 2002] })
  expect(receipt.removed.map((file) => file.ino)).toContain(walInode)
  expect(receipt.databaseBefore).toEqual(receipt.databaseAfter)
  expect(readFileSync(database)).toEqual(before)
  expect(existsSync(database + '-wal')).toBe(false)
  expect(existsSync(database + '-shm')).toBe(false)
  expect(JSON.parse(readFileSync(receipt.path, 'utf8')).removed).toHaveLength(2)
})

it.each(['wal', 'shm'] as const)('refuses a preexisting %s before a reader phase begins', (kind) => {
  writeFileSync(database + '-' + kind, '')
  expect(begin).toThrow('READONLY_SOURCE_BASELINE_MUST_BE_CLOSED_AND_SIDECAR_FREE')
  expect(existsSync(database + '-' + kind)).toBe(true)
})

it.each([
  'nonempty-wal',
  'changed-inode',
  'changed-db',
  'changed-main',
  'changed-config',
  'sidecar-symlink',
  'apps-not-closed',
  'live-owner',
  'unknown-handle'
] as const)('preserves files and fails closed for %s', (mutation) => {
  const phase = begin()
  create()
  observeReadonlySourcePhase(phase, 'known-foreign-reader', 2001)
  if (mutation === 'nonempty-wal') writeFileSync(database + '-wal', 'retained WAL frames')
  if (mutation === 'changed-inode') {
    renameSync(database + '-wal', database + '-wal-original')
    writeFileSync(database + '-wal', '')
  }
  if (mutation === 'changed-db') writeFileSync(database, 'late source write')
  if (mutation === 'changed-main') writeFileSync(mainEntry, 'different compiled Main')
  if (mutation === 'changed-config') {
    const file = join(directory, 'jiwei-config.json')
    const cfg = JSON.parse(readFileSync(file, 'utf8'))
    writeFileSync(file, JSON.stringify({ ...cfg, foreignOwnerChanged: true }))
  }
  if (mutation === 'sidecar-symlink') {
    renameSync(database + '-wal', database + '-wal-original')
    symlinkSync(mainEntry, database + '-wal')
  }
  if (mutation === 'live-owner') os.alive.add(2002)
  if (mutation === 'unknown-handle') os.handles = 'p9999\nf10\nar\nn' + database + '\n'
  expect(() => cleanupReadonlySourceSidecars(phase, { allAppsClosed: mutation !== 'apps-not-closed', additionalOwnedPids: [] })).toThrow()
  expect(existsSync(database + '-wal')).toBe(true)
  expect(existsSync(database + '-shm')).toBe(true)
})

it('never adopts an unobserved post-exit sidecar', () => {
  const phase = begin()
  create()
  expect(() => cleanupReadonlySourceSidecars(phase, { allAppsClosed: true, additionalOwnedPids: [] })).toThrow(
    'READONLY_SOURCE_UNOBSERVED_SIDECAR'
  )
  const other = join(directory, 'other')
  expect(existsSync(other)).toBe(false)
  expect(existsSync(database + '-wal')).toBe(true)
})

it('records and permanently rejects a source writer handle during the foreign phase', () => {
  const phase = begin()
  create()
  os.handles = 'p2001\nf10\nau\nn' + database + '\n'
  expect(() => observeReadonlySourcePhase(phase, 'foreign-writer-detected', 2001)).toThrow('READONLY_SOURCE_UNEXPECTED_HANDLE')
  os.handles = ''
  expect(() => cleanupReadonlySourceSidecars(phase, { allAppsClosed: true, additionalOwnedPids: [] })).toThrow(
    'READONLY_SOURCE_PHASE_TAINTED'
  )
  expect(existsSync(database + '-wal')).toBe(true)
})
