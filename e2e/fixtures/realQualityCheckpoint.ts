import { createHash } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'

const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
const sha = z.string().regex(/^[a-f0-9]{64}$/)
const actionName = z
  .string()
  .regex(/^[a-zA-Z0-9:_-]{1,160}$/)
  .refine((name) => !['__proto__', 'constructor', 'prototype'].includes(name))
const actionSchema = z.strictObject({
  requestHash: sha,
  request: z.unknown(),
  startedAt: z.number().int().positive(),
  state: z.enum(['pending', 'complete']),
  observation: z.unknown().optional(),
  response: z.unknown().optional()
})
const checkpointSchema = z.strictObject({
  schemaVersion: z.literal('t074-real-quality-checkpoint-v1'),
  binding: z.strictObject({ planSha256: sha, mainSha256: sha, userData: z.string().min(1) }),
  actions: z.record(actionName, actionSchema)
})

export type RealQualityCheckpointBinding = z.infer<typeof checkpointSchema>['binding']
export type RealQualityAction = z.infer<typeof actionSchema>
export type RealQualityJournalPrefix = { bytes: number; sha256: string }

/** Appends may arrive after a crash, but a previously witnessed prefix cannot
 * disappear or change. The network owner still validates every journal row. */
export function readRealQualityJournalPrefix(path: string, previous?: RealQualityJournalPrefix): RealQualityJournalPrefix {
  if (previous)
    z.strictObject({
      bytes: z
        .number()
        .int()
        .min(0)
        .max(64 * 1024 * 1024),
      sha256: sha
    }).parse(previous)
  let before: ReturnType<typeof lstatSync>
  try {
    before = lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('T074_NETWORK_JOURNAL_MISSING', { cause: error })
    throw error
  }
  if (!isAbsolute(path) || !before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > 64 * 1024 * 1024)
    throw new Error('T074_NETWORK_JOURNAL_REGULAR_FILE_REQUIRED')
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const opened = fstatSync(fd),
      bytes = readFileSync(fd),
      after = fstatSync(fd)
    if (opened.dev !== before.dev || opened.ino !== before.ino || after.size < opened.size || bytes.length > 64 * 1024 * 1024)
      throw new Error('T074_NETWORK_JOURNAL_CHANGED_DURING_READ')
    if (previous && (bytes.length < previous.bytes || hash(bytes.subarray(0, previous.bytes)) !== previous.sha256))
      throw new Error('T074_NETWORK_JOURNAL_ROLLED_BACK')
    return { bytes: bytes.length, sha256: hash(bytes) }
  } finally {
    closeSync(fd)
  }
}

/** A pending mutation is evidence of uncertainty, never permission to send it
 * again. The caller must observe its real public receipt or use the original
 * Main idempotency key. Chat.send has no such key. */
export class RealQualityCheckpoint {
  private value: z.infer<typeof checkpointSchema>
  private fileHash: string | null
  private readonly lock: string
  private readonly lockIdentity: { dev: number; ino: number }
  private closed = false

  constructor(
    readonly path: string,
    binding: RealQualityCheckpointBinding
  ) {
    if (!isAbsolute(path) || realpathSync(dirname(path)) !== dirname(path)) throw new Error('T074_CHECKPOINT_CANONICAL_PATH_REQUIRED')
    const parsedBinding = checkpointSchema.shape.binding.parse(binding)
    if (realpathSync(parsedBinding.userData) !== parsedBinding.userData) throw new Error('T074_CHECKPOINT_CANONICAL_WORKSPACE_REQUIRED')
    this.lock = path + '.lock'
    const lockFd = openSync(this.lock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    try {
      const identity = fstatSync(lockFd)
      this.lockIdentity = { dev: identity.dev, ino: identity.ino }
      writeFileSync(lockFd, JSON.stringify({ pid: process.pid, binding: parsedBinding }))
      fsyncSync(lockFd)
    } finally {
      closeSync(lockFd)
    }
    try {
      const bytes = this.read()
      this.fileHash = bytes ? hash(bytes) : null
      this.value = bytes
        ? checkpointSchema.parse(JSON.parse(bytes.toString()))
        : { schemaVersion: 't074-real-quality-checkpoint-v1', binding: parsedBinding, actions: {} }
      if (!isDeepStrictEqual(this.value.binding, parsedBinding)) throw new Error('T074_CHECKPOINT_BINDING_CHANGED')
      for (const entry of Object.values(this.value.actions)) {
        if (hash(JSON.stringify(entry.request)) !== entry.requestHash) throw new Error('T074_CHECKPOINT_REQUEST_CHANGED')
        if (entry.state === 'complete' && !Object.hasOwn(entry, 'response')) throw new Error('T074_CHECKPOINT_RECEIPT_REQUIRED')
      }
      if (!bytes) this.persist()
    } catch (error) {
      this.close()
      throw error
    }
  }

  private read(): Buffer | null {
    let before: ReturnType<typeof lstatSync>
    try {
      before = lstatSync(this.path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || (before.mode & 0o077) !== 0 || before.size > 16 * 1024 * 1024)
      throw new Error('T074_CHECKPOINT_REGULAR_FILE_REQUIRED')
    const fd = openSync(this.path, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const actual = fstatSync(fd)
      if (actual.dev !== before.dev || actual.ino !== before.ino) throw new Error('T074_CHECKPOINT_CHANGED_WHILE_OPENING')
      return readFileSync(fd)
    } finally {
      closeSync(fd)
    }
  }

  private assertCurrent() {
    if (this.closed) throw new Error('T074_CHECKPOINT_CLOSED')
    let lock: ReturnType<typeof lstatSync>
    try {
      lock = lstatSync(this.lock)
    } catch {
      throw new Error('T074_CHECKPOINT_LOCK_OWNER_CHANGED')
    }
    if (lock.dev !== this.lockIdentity.dev || lock.ino !== this.lockIdentity.ino || !lock.isFile())
      throw new Error('T074_CHECKPOINT_LOCK_OWNER_CHANGED')
    const current = this.read()
    if ((current ? hash(current) : null) !== this.fileHash) throw new Error('T074_CHECKPOINT_CONCURRENT_CHANGE')
  }

  private persist() {
    this.assertCurrent()
    const bytes = JSON.stringify(checkpointSchema.parse(this.value), null, 2) + '\n'
    const temporary = this.path + '.' + process.pid + '.tmp'
    const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    try {
      writeFileSync(fd, bytes)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    try {
      renameSync(temporary, this.path)
    } catch (error) {
      unlinkSync(temporary)
      throw error
    }
    this.fileHash = hash(bytes)
  }

  get(name: string): RealQualityAction | undefined {
    this.assertCurrent()
    actionName.parse(name)
    return Object.hasOwn(this.value.actions, name) ? structuredClone(this.value.actions[name]) : undefined
  }

  entries(): [string, RealQualityAction][] {
    this.assertCurrent()
    return structuredClone(Object.entries(this.value.actions))
  }

  /** Persist intent before a real write or model request. An existing action
   * is returned unchanged so the caller can read its identity and continue. */
  begin(name: string, request: unknown): RealQualityAction {
    this.assertCurrent()
    actionName.parse(name)
    const normalized = JSON.parse(JSON.stringify(request)) as unknown
    const requestHash = hash(JSON.stringify(normalized))
    const previous = this.value.actions[name]
    if (previous) {
      if (previous.requestHash !== requestHash) throw new Error('T074_ACTION_REQUEST_CHANGED')
      return structuredClone(previous)
    }
    const entry: RealQualityAction = { requestHash, request: normalized, startedAt: Date.now(), state: 'pending' }
    this.value.actions[name] = entry
    this.persist()
    return structuredClone(entry)
  }

  /** Save a public owner identity as soon as it is returned, before waiting
   * for generation, jobs or UI observations to finish. */
  observe(name: string, observation: unknown) {
    this.assertCurrent()
    actionName.parse(name)
    const entry = this.value.actions[name]
    if (!entry || entry.state !== 'pending') throw new Error('T074_PENDING_ACTION_REQUIRED')
    const normalized = JSON.parse(JSON.stringify(observation)) as unknown
    if (Object.hasOwn(entry, 'observation')) {
      if (!isDeepStrictEqual(entry.observation, normalized)) throw new Error('T074_ACTION_OWNER_CHANGED')
      return
    }
    entry.observation = normalized
    this.persist()
  }

  complete(name: string, response: unknown) {
    this.assertCurrent()
    actionName.parse(name)
    const entry = this.value.actions[name]
    if (!entry) throw new Error('T074_STARTED_ACTION_REQUIRED')
    const normalized = JSON.parse(JSON.stringify(response)) as unknown
    if (entry.state === 'complete') {
      if (!isDeepStrictEqual(entry.response, normalized)) throw new Error('T074_ACTION_RECEIPT_CHANGED')
      return
    }
    entry.state = 'complete'
    entry.response = normalized
    this.persist()
  }

  close() {
    if (this.closed) return
    const current = lstatSync(this.lock)
    if (current.dev !== this.lockIdentity.dev || current.ino !== this.lockIdentity.ino || !current.isFile())
      throw new Error('T074_CHECKPOINT_LOCK_OWNER_CHANGED')
    unlinkSync(this.lock)
    this.closed = true
  }
}
