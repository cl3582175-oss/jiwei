import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { join, sep } from 'node:path'
import type { ChildProcess } from 'node:child_process'
import { inspectHealthReaderCohort, type ReaderCohortBinding } from './knowledgeHealthReaderCohort'

type FileState = { path: string; dev: number; ino: number; birthtimeMs: number; bytes: number; mtimeMs: number; sha256: string }
type Handle = { pid: number; descriptor: string; access: string; path: string }
const fingerprint = (path: string): FileState => {
  const before = lstatSync(path)
  if (!before.isFile() || before.isSymbolicLink()) throw new Error('READONLY_SOURCE_REGULAR_FILE_REQUIRED')
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const stat = fstatSync(fd),
      bytes = readFileSync(fd),
      after = lstatSync(path)
    if (
      stat.dev !== before.dev ||
      stat.ino !== before.ino ||
      after.dev !== stat.dev ||
      after.ino !== stat.ino ||
      bytes.length !== stat.size
    )
      throw new Error('READONLY_SOURCE_FILE_CHANGED_DURING_OBSERVATION')
    return {
      path,
      dev: stat.dev,
      ino: stat.ino,
      birthtimeMs: stat.birthtimeMs,
      bytes: bytes.length,
      mtimeMs: stat.mtimeMs,
      sha256: createHash('sha256').update(bytes).digest('hex')
    }
  } finally {
    closeSync(fd)
  }
}
const optional = (path: string) => {
  try {
    return fingerprint(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}
const sameFile = (a: FileState, b: FileState) => a.dev === b.dev && a.ino === b.ino && a.birthtimeMs === b.birthtimeMs
export function readonlySourceProcessesExited(pids: number[]) {
  return pids.every((pid) => {
    try {
      process.kill(pid, 0)
      return false
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true
      throw error
    }
  })
}
export function captureReadonlySourceProcessTree(pid: number): number[] {
  return captureReadonlySourceTreeSnapshot(pid).pids
}
function captureReadonlySourceTreeSnapshot(pid: number) {
  const startedNs = process.hrtime.bigint().toString()
  const result = spawnSync('/bin/ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8' })
  if (!Number.isInteger(pid) || pid <= 0 || result.error || result.status !== 0) throw new Error('READONLY_SOURCE_PROCESS_TREE_REQUIRED')
  const rows = result.stdout
      .trim()
      .split('\n')
      .map((line) => line.trim().split(/\s+/).map(Number)),
    pids = new Set([pid])
  let changed = true
  while (changed) {
    changed = false
    for (const [child, parent] of rows)
      if (pids.has(parent) && !pids.has(child)) {
        pids.add(child)
        changed = true
      }
  }
  return {
    startedNs,
    endedNs: process.hrtime.bigint().toString(),
    rootPid: pid,
    pids: [...pids].sort((a, b) => a - b),
    ancestry: rows.filter(([child]) => pids.has(child)).map(([child, parent]) => ({ pid: child, ppid: parent }))
  }
}
const sampleHandles = (database: string) => {
  const startedNs = process.hrtime.bigint().toString()
  const paths = [database, database + '-wal', database + '-shm'].filter((path) => existsSync(path)),
    result = spawnSync('/usr/sbin/lsof', ['-F', 'pfan', '--', ...paths], { encoding: 'utf8' })
  const proof = {
    startedNs,
    endedNs: process.hrtime.bigint().toString(),
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr
  }
  if (result.error || ![0, 1].includes(result.status ?? -1) || result.stderr.trim())
    throw new Error('READONLY_SOURCE_HANDLE_PROOF_REQUIRED')
  if (result.status === 1 && !result.stdout.trim()) return { handles: [] as Handle[], proof }
  const found: Handle[] = []
  let pid = 0,
    access = '',
    descriptor = ''
  for (const line of result.stdout.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1))
    if (line.startsWith('f')) {
      access = ''
      descriptor = line.slice(1)
    }
    if (line.startsWith('a')) access = line.slice(1)
    if (line.startsWith('n')) found.push({ pid, descriptor, access: access.trim(), path: line.slice(1) })
  }
  if (!found.length || found.some((item) => !Number.isInteger(item.pid) || !paths.includes(item.path)))
    throw new Error('READONLY_SOURCE_HANDLE_PROOF_REQUIRED')
  return { handles: found, proof }
}
const handles = (database: string): Handle[] => sampleHandles(database).handles
type BaselineInput = {
  directory: string
  mainEntry: string
  writer: Pick<ChildProcess, 'pid' | 'exitCode' | 'signalCode'>
  writerPids: number[]
}
export type ReadonlySourcePhase = {
  directory: string
  database: string
  mainEntry: string
  currentData: string
  journal: string
  receiptPath?: string
  baseline: {
    database: FileState
    main: FileState
    bootConfig: FileState
    writer: { pid: number; exitCode: number | null; signalCode: NodeJS.Signals | null } | null
    closed?: unknown
    writerPids: number[]
    handles: Handle[]
    wal: null
    shm: null
  }
  born: { wal: FileState | null; shm: FileState | null }
  ownerPids: number[]
  failures: string[]
  readerCohort?: ReaderCohortBinding
}
const record = (phase: ReadonlySourcePhase, event: string, value: unknown) =>
  appendFileSync(phase.journal, JSON.stringify({ event, at: new Date().toISOString(), value }) + '\n', { mode: 0o600 })
const config = (directory: string, database: string) => {
  const value = JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8')) as { dataDir: string; vaults: { path: string }[] },
    current = realpathSync(value.dataDir),
    source = realpathSync(join(directory, 'data'))
  if (
    current === source ||
    !current.startsWith(directory + sep) ||
    value.vaults.filter((v) => realpathSync(v.path) === source).length !== 1 ||
    database !== join(source, 'jiwei.db')
  )
    throw new Error('READONLY_SOURCE_FOREIGN_OWNER_REQUIRED')
  return current
}
export function beginReadonlySourcePhase(input: BaselineInput): ReadonlySourcePhase {
  const directory = realpathSync(input.directory),
    database = join(directory, 'data/jiwei.db'),
    live = handles(database)
  if (
    !input.writer.pid ||
    (input.writer.exitCode === null && input.writer.signalCode === null) ||
    !input.writerPids.includes(input.writer.pid) ||
    !readonlySourceProcessesExited(input.writerPids) ||
    live.length ||
    optional(database + '-wal') ||
    optional(database + '-shm')
  )
    throw new Error('READONLY_SOURCE_BASELINE_MUST_BE_CLOSED_AND_SIDECAR_FREE')
  const phase: ReadonlySourcePhase = {
    directory,
    database,
    mainEntry: realpathSync(input.mainEntry),
    currentData: config(directory, database),
    journal: join(directory, 'readonly-source-sidecar-observations.jsonl'),
    baseline: {
      database: fingerprint(database),
      main: fingerprint(realpathSync(input.mainEntry)),
      bootConfig: fingerprint(join(directory, 'jiwei-config.json')),
      writer: { pid: input.writer.pid, exitCode: input.writer.exitCode, signalCode: input.writer.signalCode },
      writerPids: [...input.writerPids],
      handles: live,
      wal: null,
      shm: null
    },
    born: { wal: null, shm: null },
    ownerPids: [],
    failures: []
  }
  writeFileSync(phase.journal, '', { flag: 'wx', mode: 0o600 })
  record(phase, 'before-foreign-launch-sidecar-free-baseline', phase.baseline)
  return phase
}

/** A new phase after an independently collected strict closed-source receipt.
 * There is no historical ChildProcess to recreate. Old phases, taints and
 * preexisting sidecars are never accepted or reset by this entry point. */
export function beginClosedReadonlySourcePhase(input: {
  directory: string
  mainEntry: string
  mainSha256: string
  attemptDirectory: string
  closed: {
    readonly: boolean
    queryOnly: number
    liveDatabaseHandles: number
    walPresent: boolean
    changesBefore: number
    changesAfter: number
    databaseBefore: { bytes: number; mtimeMs: number; sha256: string }
    databaseAfter: { bytes: number; mtimeMs: number; sha256: string }
  }
  readerCohort?: { journal: string; sessionId: string; mainEntry: string; modulePath: string }
}): ReadonlySourcePhase {
  const directory = realpathSync(input.directory),
    database = join(directory, 'data/jiwei.db'),
    attempt = realpathSync(input.attemptDirectory),
    live = handles(database),
    databaseState = fingerprint(database),
    main = fingerprint(realpathSync(input.mainEntry)),
    closed = input.closed
  if (
    !attempt.startsWith(directory + sep) ||
    !closed.readonly ||
    closed.queryOnly !== 1 ||
    closed.liveDatabaseHandles !== 0 ||
    closed.walPresent ||
    closed.changesBefore !== 0 ||
    closed.changesAfter !== 0 ||
    live.length ||
    optional(database + '-wal') ||
    optional(database + '-shm') ||
    JSON.stringify(closed.databaseBefore) !== JSON.stringify(closed.databaseAfter) ||
    closed.databaseAfter.bytes !== databaseState.bytes ||
    closed.databaseAfter.mtimeMs !== databaseState.mtimeMs ||
    closed.databaseAfter.sha256 !== databaseState.sha256 ||
    main.sha256 !== input.mainSha256
  )
    throw new Error('READONLY_SOURCE_CLOSED_COLLECTOR_BASELINE_REQUIRED')
  const phase: ReadonlySourcePhase = {
    directory,
    database,
    mainEntry: main.path,
    currentData: config(directory, database),
    journal: join(attempt, 'readonly-source-sidecar-observations.jsonl'),
    receiptPath: join(attempt, 'readonly-source-sidecars-cleanup.json'),
    baseline: {
      database: databaseState,
      main,
      bootConfig: fingerprint(join(directory, 'jiwei-config.json')),
      writer: null,
      closed,
      writerPids: [],
      handles: live,
      wal: null,
      shm: null
    },
    born: { wal: null, shm: null },
    ownerPids: [],
    failures: []
  }
  Object.assign(phase, input.readerCohort ? { readerCohort: input.readerCohort } : {})
  writeFileSync(phase.journal, '', { flag: 'wx', mode: 0o600 })
  record(phase, 'before-foreign-launch-strict-closed-collector-baseline', phase.baseline)
  return phase
}
export function observeReadonlySourcePhase(phase: ReadonlySourcePhase, label: string, ownerPid: number) {
  try {
    if (phase.failures.length) throw new Error('READONLY_SOURCE_PHASE_TAINTED')
    const database = fingerprint(phase.database),
      main = fingerprint(phase.mainEntry),
      bootConfig = fingerprint(join(phase.directory, 'jiwei-config.json')),
      current = config(phase.directory, phase.database),
      wal = optional(phase.database + '-wal'),
      shm = optional(phase.database + '-shm'),
      beforeTree = captureReadonlySourceTreeSnapshot(ownerPid),
      sampled = sampleHandles(phase.database),
      afterTree = captureReadonlySourceTreeSnapshot(ownerPid),
      live = sampled.handles,
      pids = [...new Set([...beforeTree.pids, ...afterTree.pids])]
    phase.ownerPids = [...new Set([...phase.ownerPids, ...pids])]
    record(phase, label, {
      database,
      main,
      bootConfig,
      current,
      wal,
      shm,
      handles: live,
      ownerPids: pids,
      treeBefore: beforeTree,
      lsofSample: sampled.proof,
      treeAfter: afterTree,
      readerCohortBinding: phase.readerCohort
    })
    // Keep the actual handle/ancestry sample even when registration validation
    // itself fails. Missing/invalid proof is never a reason to adopt a PID.
    const cohort = phase.readerCohort ? inspectHealthReaderCohort(phase.readerCohort, ownerPid, sampled.proof) : undefined,
      allowed = cohort ? new Set([ownerPid, ...cohort.eligiblePids]) : new Set(pids)
    if (cohort) {
      phase.ownerPids = [...new Set([...phase.ownerPids, ...cohort.registeredPids])]
      record(phase, label + '-reader-cohort-attestation', cohort)
    }
    if (
      JSON.stringify(database) !== JSON.stringify(phase.baseline.database) ||
      JSON.stringify(main) !== JSON.stringify(phase.baseline.main) ||
      JSON.stringify(bootConfig) !== JSON.stringify(phase.baseline.bootConfig) ||
      current !== phase.currentData
    )
      throw new Error('READONLY_SOURCE_FROZEN_FILES_CHANGED')
    // SQLite's readOnly connection can create/open empty WAL and SHM as `u`
    // and map SHM as `txt` with blank access. It must still hold the source DB
    // itself only as `r`, under a known foreign owner PID.
    const readers = new Set(live.filter((item) => item.path === phase.database && item.access === 'r').map((item) => item.pid))
    if (
      live.some(
        (item) =>
          !allowed.has(item.pid) ||
          (item.path === phase.database
            ? item.access !== 'r'
            : !readers.has(item.pid) ||
              (!['r', 'u'].includes(item.access) &&
                !(item.path === phase.database + '-shm' && ['txt', 'mem'].includes(item.descriptor) && item.access === '')))
      )
    )
      throw new Error('READONLY_SOURCE_UNEXPECTED_HANDLE')
    if (wal && wal.bytes !== 0) throw new Error('READONLY_SOURCE_NONEMPTY_WAL')
    for (const [kind, value] of [
      ['wal', wal],
      ['shm', shm]
    ] as const)
      if (value) {
        if (phase.born[kind] && !sameFile(phase.born[kind]!, value)) throw new Error('READONLY_SOURCE_SIDECAR_REPLACED')
        if (!phase.born[kind]) {
          phase.born[kind] = value
          record(phase, 'sidecar-born-in-known-foreign-readonly-phase', { label, kind, file: value })
        }
      }
  } catch (error) {
    phase.failures.push(error instanceof Error ? error.message : 'READONLY_SOURCE_OBSERVATION_FAILED')
    record(phase, 'failed-observation', { label, failures: phase.failures })
    throw error
  }
}
/** Only a fresh source that stayed foreign/read-only for this whole phase is
 * eligible. A real writer resuming this DB ends eligibility, even if WAL=0. */
export function cleanupReadonlySourceSidecars(
  phase: ReadonlySourcePhase,
  input: { allAppsClosed: boolean; additionalOwnedPids: number[] }
) {
  const path = phase.receiptPath ?? join(phase.directory, 'readonly-source-sidecars-cleanup.json'),
    removed: FileState[] = []
  try {
    if (phase.failures.length) throw new Error('READONLY_SOURCE_PHASE_TAINTED')
    if (
      !input.allAppsClosed ||
      !readonlySourceProcessesExited([...phase.baseline.writerPids, ...phase.ownerPids, ...input.additionalOwnedPids]) ||
      handles(phase.database).length
    )
      throw new Error('READONLY_SOURCE_ALL_PROCESSES_AND_HANDLES_MUST_EXIT')
    const databaseBefore = fingerprint(phase.database),
      main = fingerprint(phase.mainEntry),
      bootConfig = fingerprint(join(phase.directory, 'jiwei-config.json')),
      wal = optional(phase.database + '-wal'),
      shm = optional(phase.database + '-shm')
    if (
      JSON.stringify(databaseBefore) !== JSON.stringify(phase.baseline.database) ||
      JSON.stringify(main) !== JSON.stringify(phase.baseline.main) ||
      JSON.stringify(bootConfig) !== JSON.stringify(phase.baseline.bootConfig) ||
      config(phase.directory, phase.database) !== phase.currentData
    )
      throw new Error('READONLY_SOURCE_FROZEN_FILES_CHANGED')
    if (Boolean(wal) !== Boolean(shm)) throw new Error('READONLY_SOURCE_PAIRED_SIDECARS_REQUIRED')
    for (const [kind, value] of [
      ['wal', wal],
      ['shm', shm]
    ] as const)
      if (value) {
        if (!phase.born[kind]) throw new Error('READONLY_SOURCE_UNOBSERVED_SIDECAR')
        if (!sameFile(phase.born[kind]!, value)) throw new Error('READONLY_SOURCE_SIDECAR_REPLACED')
        if (kind === 'wal' && value.bytes !== 0) throw new Error('READONLY_SOURCE_NONEMPTY_WAL')
      }
    // Every gate is checked before either unlink. No checkpoint, connection,
    // database write, arbitrary path or preexisting sidecar is accepted here.
    for (const value of [wal, shm])
      if (value) {
        const immediate = fingerprint(value.path)
        if (!sameFile(value, immediate) || (value === wal && immediate.bytes !== 0))
          throw new Error('READONLY_SOURCE_SIDECAR_CHANGED_BEFORE_UNLINK')
        unlinkSync(value.path)
        removed.push(immediate)
      }
    const databaseAfter = fingerprint(phase.database)
    if (
      JSON.stringify(databaseBefore) !== JSON.stringify(databaseAfter) ||
      handles(phase.database).length ||
      existsSync(phase.database + '-wal') ||
      existsSync(phase.database + '-shm')
    )
      throw new Error('READONLY_SOURCE_CLEANUP_POSTCONDITION_FAILED')
    const receipt = {
      path,
      kind: 'owned-foreign-readonly-empty-sidecars-only',
      baseline: phase.baseline,
      born: phase.born,
      ownerPids: phase.ownerPids,
      additionalOwnedPids: input.additionalOwnedPids,
      allAppsClosed: true,
      liveHandles: 0,
      removed,
      databaseBefore,
      databaseAfter,
      mainSha256: main.sha256,
      bootConfigSha256: bootConfig.sha256,
      mainDatabaseWritten: false
    }
    writeFileSync(path, JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    record(phase, 'cleanup-receipt', receipt)
    return receipt
  } catch (error) {
    record(phase, 'cleanup-failed', {
      message: error instanceof Error ? error.message : 'READONLY_SOURCE_CLEANUP_FAILED',
      removed
    })
    throw error
  }
}
