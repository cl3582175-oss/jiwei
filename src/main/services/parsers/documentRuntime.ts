import { createHash, randomUUID } from 'node:crypto'
import * as nodeFs from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, sep, join, resolve } from 'node:path'
import { release as osRelease } from 'node:os'
import { z } from 'zod'
import nativeProfile from '../../../../resources/parsers/docling/native-host-profile.json'
import hostProfile from '../../../../resources/parsers/docling/host-profile.json'

// The inventory describes physical distribution files, including .asar bytes.
// Electron's virtual archive filesystem must not reinterpret that inventory.
// Select a local builtin; never change the process-wide noAsar flag.
const physicalFs: typeof nodeFs = process.versions.electron ? createRequire(process.execPath)('original-fs') : nodeFs
const { createReadStream, writeFileSync, realpathSync, renameSync, lstatSync } = physicalFs
const { readlink, lstat, mkdir, readFile, readdir, realpath, rm, writeFile } = physicalFs.promises

function immutable<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) immutable(child)
    Object.freeze(value)
  }
  return value
}
export const DOCUMENT_PROFILE = immutable(hostProfile)
export const NATIVE_DOCUMENT_PROFILE = immutable(nativeProfile)
export const NATIVE_DOCUMENT_PROFILE_HASH = createHash('sha256').update(JSON.stringify(nativeProfile)).digest('hex')
export const DOCUMENT_PIPELINE_HASH = createHash('sha256')
  .update(JSON.stringify([hostProfile, nativeProfile]))
  .digest('hex')
export const DOCUMENT_PROFILE_HASH = createHash('sha256').update(JSON.stringify(hostProfile)).digest('hex')
const entrySchema = z.strictObject({
  path: z
    .string()
    .min(1)
    .max(2000)
    .regex(/^(?:(?:runtime|models|code|node_modules|notices)\/[^\\]+|package\.json)$/)
    .refine((path) => ![...path].some((character) => character.charCodeAt(0) < 32)),
  bytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  target: z.string().min(1).max(2000).optional()
})
const managers = new Map<string, { busy: boolean; leases: Set<string> }>()
/** Bind the actual store identity even before its children exist. In particular,
 * macOS /var and /private/var must never create separate concurrency owners. */
function canonicalRoot(input: string): string {
  let ancestor = resolve(input),
    suffix = ''
  for (;;) {
    try {
      return resolve(realpathSync(ancestor), suffix)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(ancestor) === ancestor)
        throw new Error('RESOURCE_PATH_INVALID', { cause: error })
      suffix = join(basename(ancestor), suffix)
      ancestor = dirname(ancestor)
    }
  }
}
export async function hashFile(path: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256'),
    stream = createReadStream(path, { signal })
  for await (const data of stream) hash.update(data)
  return hash.digest('hex')
}
const stamp = (s: nodeFs.BigIntStats, directory = false): string => {
  if (!s.isFile() && !s.isSymbolicLink() && !(directory && s.isDirectory())) throw new Error('RESOURCE_PATH_INVALID')
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':')
}
const identity = async (path: string, directory = false): Promise<string> => stamp(await lstat(path, { bigint: true }), directory)
export interface DocumentRuntimeLease {
  readonly bundle: string
  readonly profileHash: string
  readonly inventoryHash: string
  selectEngine(engine: 'docling' | 'native'): Promise<void>
  bindChild(pid: number): void
  assertCurrent(): Promise<void>
  release(): Promise<void>
}
export type DocumentRuntimeProbe =
  { state: 'available'; reasonCode: null; assertCurrent(): Promise<void> } | { state: 'missing' | 'stale' | 'unknown'; reasonCode: string }
/** Main-only component store. Bundles live outside the replaceable application
 * version; all installer/GC mutations share the same lifetime owner. */
export class DocumentRuntimeStore {
  private readonly state: { busy: boolean; leases: Set<string> }
  readonly root: string
  readonly profile: typeof hostProfile | typeof nativeProfile
  readonly profileHash: string
  constructor(
    root: string,
    readonly engine: 'docling' | 'native' = 'docling'
  ) {
    if (!['docling', 'native'].includes(engine)) throw new Error('RESOURCE_PROFILE_INVALID')
    this.profile = engine === 'docling' ? DOCUMENT_PROFILE : NATIVE_DOCUMENT_PROFILE
    this.profileHash = engine === 'docling' ? DOCUMENT_PROFILE_HASH : NATIVE_DOCUMENT_PROFILE_HASH
    this.root = canonicalRoot(root)
    if (!managers.has(this.root)) managers.set(this.root, { busy: false, leases: new Set() })
    this.state = managers.get(this.root)!
  }
  private bundle(): string {
    return join(this.root, this.profile.inventoryHash)
  }
  private async verify(bundle: string, signal?: AbortSignal): Promise<Map<string, string>> {
    if (
      process.platform !== this.profile.platform ||
      process.arch !== this.profile.arch ||
      Number(osRelease().split('.')[0]) < this.profile.minimumDarwinMajor
    )
      throw new Error('DOCUMENT_HOST_UNAVAILABLE')
    if ((await realpath(bundle)) !== resolve(bundle)) throw new Error('RESOURCE_PATH_INVALID')
    const inventoryPath = join(bundle, 'inventory.json'),
      inventoryStamp = await identity(inventoryPath),
      manifest = await readFile(inventoryPath)
    if (manifest.length > 16 * 1024 * 1024 || createHash('sha256').update(manifest).digest('hex') !== this.profile.inventoryHash)
      throw new Error('RESOURCE_INVENTORY_MISMATCH')
    const entries = z
      .array(entrySchema)
      .length(this.profile.files)
      .parse(JSON.parse(manifest.toString('utf8')))
    if (
      new Set(entries.map((e) => e.path)).size !== entries.length ||
      entries.reduce((n, e) => n + e.bytes, 0) !== this.profile.bytes ||
      entries.some((e) => e.path.split('/').some((p) => !p || p === '.' || p === '..'))
    )
      throw new Error('RESOURCE_INVENTORY_MISMATCH')
    const expected = new Set(entries.map((e) => e.path)),
      entryMap = new Map(entries.map((e) => [e.path, e])),
      stamps = new Map<string, string>()
    const scan = async (dir: string, prefix = ''): Promise<void> => {
      const before = await identity(dir, true)
      for (const item of await readdir(dir, { withFileTypes: true })) {
        signal?.throwIfAborted()
        const relative = prefix + item.name,
          path = join(dir, item.name)
        if (item.isSymbolicLink()) {
          const target = entryMap.get(relative)?.target
          if (
            !target ||
            (await readlink(path)) !== target ||
            !resolve(dirname(path), target).startsWith(resolve(bundle) + sep) ||
            !(await realpath(path)).startsWith(resolve(bundle) + sep)
          )
            throw new Error('RESOURCE_PATH_INVALID')
          continue
        }
        if (item.isDirectory()) await scan(path, relative + '/')
        else if (!item.isFile() || (!expected.has(relative) && relative !== 'inventory.json'))
          throw new Error('RESOURCE_INVENTORY_MISMATCH')
      }
      if (before !== (await identity(dir, true))) throw new Error('RESOURCE_CHANGED')
      stamps.set(dir, before)
    }
    await scan(bundle)
    for (const entry of entries) {
      signal?.throwIfAborted()
      const path = join(bundle, entry.path),
        before = await identity(path)
      if (
        entry.target
          ? createHash('sha256')
              .update(await readlink(path))
              .digest('hex') !== entry.sha256 || before !== (await identity(path))
          : (await lstat(path)).size !== entry.bytes || (await hashFile(path, signal)) !== entry.sha256 || before !== (await identity(path))
      )
        throw new Error('RESOURCE_HASH_MISMATCH')
      stamps.set(path, before)
    }
    if (inventoryStamp !== (await identity(inventoryPath))) throw new Error('RESOURCE_CHANGED')
    stamps.set(inventoryPath, inventoryStamp)
    return stamps
  }
  /** Observation only, never a worker lease. In particular a read must not make
   * the component directory, recover markers, install or register resources. */
  async probeInstalled(signal?: AbortSignal): Promise<DocumentRuntimeProbe> {
    signal?.throwIfAborted()
    if (this.state.busy) return { state: 'unknown', reasonCode: 'RESOURCE_BUSY' }
    try {
      const bundle = this.bundle()
      // Missing remains missing even on a host on which a present bundle
      // could not execute. This is an observation, not platform admission.
      await lstat(bundle)
      const stamps = await this.verify(bundle, signal),
        assertCurrent = async () => {
          signal?.throwIfAborted()
          if (this.state.busy || (await realpath(bundle)) !== resolve(bundle)) throw new Error('RESOURCE_CHANGED')
          for (const [path, stamp] of stamps) {
            signal?.throwIfAborted()
            if ((await identity(path, true)) !== stamp) throw new Error('RESOURCE_CHANGED')
          }
          if (this.state.busy) throw new Error('RESOURCE_CHANGED')
        }
      await assertCurrent()
      return Object.freeze({ state: 'available', reasonCode: null, assertCurrent })
    } catch (error) {
      signal?.throwIfAborted()
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing', reasonCode: 'RESOURCE_MISSING' }
      const code = error instanceof Error ? error.message : ''
      if (/^RESOURCE_(?:INVENTORY_MISMATCH|HASH_MISMATCH|PATH_INVALID|CHANGED)$/.test(code)) return { state: 'stale', reasonCode: code }
      return { state: 'unknown', reasonCode: code === 'DOCUMENT_HOST_UNAVAILABLE' ? code : 'RESOURCE_UNAVAILABLE' }
    }
  }
  async installPrepared(staging: string, signal?: AbortSignal, assertCurrent?: () => void): Promise<void> {
    if (this.state.busy || this.state.leases.size) throw new Error('RESOURCE_BUSY')
    this.state.busy = true
    try {
      await mkdir(this.root, { recursive: true, mode: 0o700 })
      if ((await readdir(this.root)).some((n) => n.startsWith('lease-'))) throw new Error('RESOURCE_BUSY')
      // Resolve parent aliases; the staged directory itself must still be a real
      // directory. verify rejects a symlink substituted for that final component.
      const normalized = resolve(staging),
        prepared = join(await realpath(dirname(normalized)), basename(normalized))
      const stamps = await this.verify(prepared, signal)
      // Never overwrite an installed content address.
      if (
        await lstat(this.bundle()).then(
          () => true,
          () => false
        )
      )
        throw new Error('RESOURCE_ALREADY_INSTALLED')
      const checked: unknown = assertCurrent?.()
      if (checked && typeof (checked as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(checked).catch(() => {})
        throw new Error('RESOURCE_OWNER_UNVERIFIABLE')
      }
      signal?.throwIfAborted()
      // No asynchronous gap between the live owner/cancellation check and the
      // same-volume atomic publication. Never copy a cross-volume directory.
      if (realpathSync(prepared) !== resolve(prepared)) throw new Error('RESOURCE_CHANGED')
      for (const [path, expected] of stamps) {
        if (stamp(lstatSync(path, { bigint: true }), true) !== expected) throw new Error('RESOURCE_CHANGED')
      }
      signal?.throwIfAborted()
      renameSync(prepared, this.bundle())
    } finally {
      this.state.busy = false
    }
  }
  async acquire(signal?: AbortSignal): Promise<DocumentRuntimeLease> {
    if (this.state.busy || this.state.leases.size >= this.profile.limits.workers) throw new Error('DOCUMENT_WORKER_BUSY')
    const token = 'lease-' + randomUUID(),
      marker = join(this.root, token),
      bundle = this.bundle()
    this.state.leases.add(token)
    let stamps: Map<string, string>
    try {
      await mkdir(this.root, { recursive: true, mode: 0o700 })
      for (const name of await readdir(this.root))
        if (name.startsWith('lease-')) {
          const old = z
            .strictObject({ ownerPid: z.number().int().positive(), workerPid: z.number().int().positive().nullable() })
            .parse(JSON.parse(await readFile(join(this.root, name), 'utf8')))
          const alive = (pid: number) => {
            try {
              process.kill(pid, 0)
              return true
            } catch (error) {
              return (error as NodeJS.ErrnoException).code !== 'ESRCH'
            }
          }
          if (alive(old.ownerPid) || (old.workerPid !== null && alive(old.workerPid))) throw new Error('DOCUMENT_WORKER_BUSY')
          if (old.workerPid === null) throw new Error('RESOURCE_LEASE_RECOVERY_REQUIRED')
          await rm(join(this.root, name))
        }
      await writeFile(marker, JSON.stringify({ ownerPid: process.pid, workerPid: null }), { flag: 'wx', mode: 0o600 })
      stamps = await this.verify(bundle, signal)
    } catch (error) {
      this.state.leases.delete(token)
      await rm(marker, { force: true })
      throw error
    }
    let released = false,
      childPid: number | undefined,
      selected = { bundle, profileHash: this.profileHash, inventoryHash: this.profile.inventoryHash }
    const verified = new Set<'docling' | 'native'>([this.engine])
    const assertReaped = () => {
      if (childPid !== undefined) {
        try {
          process.kill(childPid, 0)
          throw new Error('RESOURCE_WORKER_LIVE')
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
        }
      }
    }
    const assertCurrent = async () => {
      if (released || !this.state.leases.has(token)) throw new Error('RESOURCE_LEASE_INVALID')
      for (const [path, stamp] of stamps) {
        signal?.throwIfAborted()
        if ((await identity(path, true)) !== stamp) throw new Error('RESOURCE_CHANGED')
      }
    }
    return Object.freeze({
      get bundle() {
        return selected.bundle
      },
      get profileHash() {
        return selected.profileHash
      },
      get inventoryHash() {
        return selected.inventoryHash
      },
      selectEngine: async (engine: 'docling' | 'native') => {
        assertReaped()
        await assertCurrent()
        if (!['docling', 'native'].includes(engine)) throw new Error('RESOURCE_PROFILE_INVALID')
        // A crash before the next child is bound must not reuse a known-dead PID
        // as evidence that an unobserved successor is gone.
        childPid = undefined
        writeFileSync(marker, JSON.stringify({ ownerPid: process.pid, workerPid: null }), { mode: 0o600 })
        const next = new DocumentRuntimeStore(this.root, engine)
        if (!verified.has(engine)) {
          const additional = await next.verify(next.bundle(), signal)
          for (const [path, stamp] of additional) stamps.set(path, stamp)
          verified.add(engine)
        }
        selected = { bundle: next.bundle(), profileHash: next.profileHash, inventoryHash: next.profile.inventoryHash }
      },
      bindChild: (pid: number) => {
        if (released || childPid !== undefined || !Number.isSafeInteger(pid) || pid < 1) throw new Error('RESOURCE_LEASE_INVALID')
        childPid = pid
        writeFileSync(marker, JSON.stringify({ ownerPid: process.pid, workerPid: pid }), { mode: 0o600 })
      },
      assertCurrent,
      release: async () => {
        if (released) return
        assertReaped()
        released = true
        await rm(marker, { force: true })
        this.state.leases.delete(token)
      }
    })
  }
  async remove(): Promise<void> {
    if (this.state.busy || this.state.leases.size) throw new Error('RESOURCE_BUSY')
    this.state.busy = true
    try {
      // Crash-left markers fail closed; do not guess that an unobserved child exited.
      if ((await readdir(this.root)).some((n) => n.startsWith('lease-'))) throw new Error('RESOURCE_BUSY')
      await rm(this.bundle(), { recursive: true, force: false })
    } finally {
      this.state.busy = false
    }
  }
}
