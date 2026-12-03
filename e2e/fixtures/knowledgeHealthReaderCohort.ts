import { createHash } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'

export type ReaderCohortBinding = { journal: string; sessionId: string; mainEntry: string; modulePath: string }
type Window = { startedNs: string; endedNs: string }
type Row = {
  event: string
  at: string
  monotonicNs: string
  installId: string
  ownerMainPid: number
  sessionId: string
  mainEntry: string
  mainSha256: string
  modulePath: string
  moduleSha256: string
  serviceName: string
  instanceId?: string
  childPid?: number
  exitCode?: number
}

/** Self-contained pre-Main observer. Calls the real fork once, returns the same
 * child, and observes only spawn/exit. No IPC, args or environment is retained. */
export function installHealthReaderCohort(
  { utilityProcess }: Pick<typeof import('electron'), 'utilityProcess'>,
  input: ReaderCohortBinding
) {
  const fs = process.getBuiltinModule('node:fs'),
    path = process.getBuiltinModule('node:path'),
    crypto = process.getBuiltinModule('node:crypto'),
    mainEntry = fs.realpathSync(input.mainEntry),
    modulePath = fs.realpathSync(input.modulePath),
    ownRequire = process.getBuiltinModule('node:module').createRequire(mainEntry),
    key = Symbol.for('jiwei.e2e.health-reader-cohort')
  if (
    ownRequire.cache[mainEntry] ||
    !path.isAbsolute(input.journal) ||
    !/^[a-zA-Z0-9-]{1,100}$/.test(input.sessionId) ||
    Reflect.has(utilityProcess, key)
  )
    throw new Error('READER_COHORT_BEFORE_MAIN_REQUIRED')
  const original = utilityProcess.fork,
    installId = crypto.randomUUID(),
    common = {
      installId,
      ownerMainPid: process.pid,
      sessionId: input.sessionId,
      mainEntry,
      mainSha256: crypto.createHash('sha256').update(fs.readFileSync(mainEntry)).digest('hex'),
      modulePath,
      moduleSha256: crypto.createHash('sha256').update(fs.readFileSync(modulePath)).digest('hex'),
      serviceName: 'jiwei-health-reader'
    },
    record = (event: string, value: Record<string, unknown> = {}) =>
      fs.appendFileSync(
        input.journal,
        JSON.stringify({ ...common, event, at: new Date().toISOString(), monotonicNs: process.hrtime.bigint().toString(), ...value }) +
          '\n',
        { mode: 0o600 }
      )
  record('installed')
  Reflect.defineProperty(utilityProcess, key, { value: { installId, sessionId: input.sessionId } })
  let instance = 0
  utilityProcess.fork = function (this: typeof utilityProcess, ...args: Parameters<typeof original>) {
    const child = Reflect.apply(original, this, args) as ReturnType<typeof original>
    if (path.resolve(args[0]) === modulePath && args[2]?.serviceName === 'jiwei-health-reader') {
      const instanceId = installId + ':' + ++instance
      let pid: number | undefined
      child.once('spawn', () => {
        pid = child.pid
        if (!Number.isInteger(pid) || !pid || pid <= 0) record('invalid-spawn', { instanceId })
        else record('spawn', { instanceId, childPid: pid })
      })
      child.once('exit', (exitCode: number) => {
        if (pid) record('exit', { instanceId, childPid: pid, exitCode })
      })
    }
    return child
  }
}
export function healthReaderCohortBootstrap(input: ReaderCohortBinding) {
  return `(${installHealthReaderCohort.toString()})(require('electron'), ${JSON.stringify(input)});`
}
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex'),
  prefixes = new WeakMap<ReaderCohortBinding, { bytes: number; sha256: string }>()

/** Actual fork registration survives a one-shot child's exit between lsof and
 * ps. A previous/nonoverlapping PID lifetime never grants a new owner. */
export function inspectHealthReaderCohort(input: ReaderCohortBinding, ownerMainPid: number, window: Window) {
  const bytes = readFileSync(input.journal),
    previous = prefixes.get(input),
    started = BigInt(window.startedNs),
    ended = BigInt(window.endedNs)
  if (previous && (bytes.length < previous.bytes || hash(bytes.subarray(0, previous.bytes)) !== previous.sha256))
    throw new Error('READER_COHORT_JOURNAL_PREFIX_CHANGED')
  if (ended < started || !bytes.length || bytes.at(-1) !== 10) throw new Error('READER_COHORT_COMPLETE_WINDOW_REQUIRED')
  const rows = bytes
      .toString()
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Row),
    selected = rows.filter((row) => row.sessionId === input.sessionId && row.ownerMainPid === ownerMainPid),
    installations = selected.filter((row) => row.event === 'installed')
  if (installations.length !== 1) throw new Error('READER_COHORT_OWNER_INSTALLATION_REQUIRED')
  const installed = installations[0],
    mainEntry = realpathSync(input.mainEntry),
    modulePath = realpathSync(input.modulePath),
    mainSha256 = hash(readFileSync(mainEntry)),
    moduleSha256 = hash(readFileSync(modulePath))
  if (
    installed.mainEntry !== mainEntry ||
    installed.modulePath !== modulePath ||
    installed.mainSha256 !== mainSha256 ||
    installed.moduleSha256 !== moduleSha256
  )
    throw new Error('READER_COHORT_FROZEN_BUILD_CHANGED')
  const children = new Map<string, { pid: number; spawnNs: bigint; exitNs?: bigint; exitCode?: number }>()
  let last = 0n
  for (const row of selected) {
    const ns = BigInt(row.monotonicNs)
    if (
      ns < last ||
      row.installId !== installed.installId ||
      row.mainEntry !== mainEntry ||
      row.modulePath !== modulePath ||
      row.mainSha256 !== mainSha256 ||
      row.moduleSha256 !== moduleSha256 ||
      row.serviceName !== 'jiwei-health-reader'
    )
      throw new Error('READER_COHORT_INVALID_REGISTRATION')
    last = ns
    if (row.event === 'installed') continue
    if (!row.instanceId || !Number.isInteger(row.childPid) || row.childPid! <= 0) throw new Error('READER_COHORT_INVALID_REGISTRATION')
    if (row.event === 'spawn') {
      if (children.has(row.instanceId)) throw new Error('READER_COHORT_INVALID_REGISTRATION')
      children.set(row.instanceId, { pid: row.childPid!, spawnNs: ns })
    } else if (row.event === 'exit') {
      const child = children.get(row.instanceId)
      if (!child || child.pid !== row.childPid || child.exitNs !== undefined || !Number.isInteger(row.exitCode))
        throw new Error('READER_COHORT_INVALID_REGISTRATION')
      child.exitNs = ns
      child.exitCode = row.exitCode
    } else throw new Error('READER_COHORT_INVALID_REGISTRATION')
  }
  if (BigInt(installed.monotonicNs) > ended) throw new Error('READER_COHORT_OWNER_INSTALLATION_REQUIRED')
  const eligiblePids = [...children.values()]
      .filter((child) => child.spawnNs <= ended && (child.exitNs === undefined || child.exitNs >= started))
      .map((child) => child.pid),
    proof = {
      sessionId: input.sessionId,
      ownerMainPid,
      installId: installed.installId,
      mainEntry,
      mainSha256,
      modulePath,
      moduleSha256,
      serviceName: installed.serviceName,
      window,
      journal: { path: input.journal, bytes: bytes.length, sha256: hash(bytes) },
      lifetimes: [...children].map(([instanceId, child]) => ({
        instanceId,
        pid: child.pid,
        spawnNs: child.spawnNs.toString(),
        exitNs: child.exitNs?.toString(),
        exitCode: child.exitCode
      })),
      eligiblePids,
      registeredPids: [...children.values()].map((child) => child.pid)
    }
  prefixes.set(input, { bytes: bytes.length, sha256: proof.journal.sha256 })
  return proof
}
