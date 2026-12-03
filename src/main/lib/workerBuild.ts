import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync, realpathSync, type BigIntStats } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative } from 'node:path'

const hash = (input: string | Uint8Array) => createHash('sha256').update(input).digest('hex')
const diskIdentity = (stat: BigIntStats) => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')

/** Main-only build content receipt. This is not a process grant or a dependency,
 * licensing, signing or platform admission. Bound tasks still require their real
 * queue/input/resource owners. Each execution attests the loaded build and its
 * shared chunks. Durable parser compatibility follows the parser protocol. */
export function captureCompiledWorkerBuild(entry: string) {
  const read = () => {
    try {
      const root = dirname(entry),
        canonical = realpathSync(root),
        files: { path: string; sha256: string; bytes: number }[] = [],
        pending = [root],
        fileStamps = new Map<string, string>(),
        directoryStamps = new Map<string, string>()
      const archive = entry.match(/^(.*?\.asar)(?:[\\/]|$)/)?.[1],
        physicalStat: typeof lstatSync = process.versions.electron ? createRequire(process.execPath)('original-fs').lstatSync : lstatSync
      const physicalIdentity = (path: string) => diskIdentity(physicalStat(path, { bigint: true }))
      // Electron creates a different virtual inode on each ASAR stat. Bind the
      // bytes to the real archive, and also bind any unpacked sidecar on disk.
      const nodeIdentity = (path: string, directory: boolean) => {
        const stat = lstatSync(path, { bigint: true })
        const matches = (value: BigIntStats) => (directory ? value.isDirectory() : value.isFile()) && !value.isSymbolicLink()
        if (!matches(stat)) throw new Error('WORKER_BUILD_UNAVAILABLE')
        if (!archive) return diskIdentity(stat)
        const sidecar = join(archive + '.unpacked', relative(archive, path))
        try {
          const unpacked = physicalStat(sidecar, { bigint: true })
          if (!matches(unpacked) || (!directory && unpacked.size !== stat.size)) throw new Error('WORKER_BUILD_UNAVAILABLE')
          return 'unpacked:' + diskIdentity(unpacked)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          return 'packed:' + stat.size
        }
      }
      const identity = (path: string) => nodeIdentity(path, false),
        directoryIdentity = (path: string) => nodeIdentity(path, true)
      const archiveStamp = archive ? physicalIdentity(archive) : null,
        archiveParentStamp = archive ? physicalIdentity(dirname(archive)) : null
      let total = 0
      const entryStamp = identity(entry)
      while (pending.length) {
        const directory = pending.pop()!
        directoryStamps.set(directory, directoryIdentity(directory))
        for (const item of readdirSync(directory, { withFileTypes: true })) {
          const path = join(directory, item.name)
          if (item.isSymbolicLink()) throw new Error('WORKER_BUILD_UNAVAILABLE')
          if (item.isDirectory()) {
            if (relative(root, path).split(/[\\/]/).length > 16) throw new Error('WORKER_BUILD_UNAVAILABLE')
            pending.push(path)
          } else if (item.name.endsWith('.js')) {
            const before = identity(path),
              size = lstatSync(path).size
            if (++total > 2048 || files.reduce((sum, file) => sum + file.bytes, 0) + size > 64 * 1024 * 1024)
              throw new Error('WORKER_BUILD_UNAVAILABLE')
            const bytes = readFileSync(path)
            if (before !== identity(path) || bytes.length !== size) throw new Error('WORKER_BUILD_UNAVAILABLE')
            files.push({ path: relative(root, path).split('\\').join('/'), bytes: bytes.length, sha256: hash(bytes) })
            fileStamps.set(path, before)
          }
        }
      }
      if (entryStamp !== identity(entry) || realpathSync(root) !== canonical) throw new Error('WORKER_BUILD_UNAVAILABLE')
      files.sort((a, b) => a.path.localeCompare(b.path))
      if (!files.some((file) => file.path === relative(root, entry).split('\\').join('/'))) throw new Error('WORKER_BUILD_UNAVAILABLE')
      const digest = hash(
        JSON.stringify({ protocol: 'jiwei-utility-build-v1', runtime: process.versions.electron ?? process.versions.node, files })
      )
      const assertIdentity = () => {
        if (
          realpathSync(root) !== canonical ||
          (archive && (physicalIdentity(archive) !== archiveStamp || physicalIdentity(dirname(archive)) !== archiveParentStamp)) ||
          [...directoryStamps].some(([path, stamp]) => directoryIdentity(path) !== stamp) ||
          [...fileStamps].some(([path, stamp]) => identity(path) !== stamp)
        )
          throw new Error('WORKER_BUILD_CHANGED')
      }
      assertIdentity()
      return { hash: digest, files, assertIdentity }
    } catch (cause) {
      throw new Error('WORKER_BUILD_UNAVAILABLE', { cause })
    }
  }
  const captured = read()
  return Object.freeze({
    hash: captured.hash,
    files: captured.files,
    assertFileIdentity: captured.assertIdentity,
    assertCurrent: () => {
      try {
        captured.assertIdentity()
        if (read().hash !== captured.hash) throw new Error('WORKER_BUILD_CHANGED')
      } catch (cause) {
        throw new Error('WORKER_BUILD_CHANGED', { cause })
      }
    }
  })
}
