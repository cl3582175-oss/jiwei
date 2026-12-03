import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readFile, readdir, readlink, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import docling from '../../resources/parsers/docling/host-profile.json'
import native from '../../resources/parsers/docling/native-host-profile.json'

export const componentProfiles = { docling, native } as const
export const PreparedInstallPlan = z.strictObject({
  owner: z.literal('root-t002-native'),
  method: z.literal('clonefile-no-fallback'),
  canonicalRoot: z.string().min(1),
  ownedRoot: z.string().min(1),
  modelAppData: z.string().min(1).optional(),
  prepared: z.strictObject({ docling: z.string().min(1), native: z.string().min(1) })
})
type InventoryEntry = { path: string; bytes: number; sha256: string; target?: string }
type Profile = { inventoryHash: string; files: number; bytes: number }
const Inventory = z.array(
  z.strictObject({
    path: z.string().min(1),
    bytes: z.number().int().nonnegative(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    target: z.string().min(1).optional()
  })
)
const inside = (parent: string, child: string): boolean => {
  const path = relative(parent, child)
  return path === '' || (!path.startsWith('..' + sep) && path !== '..' && !isAbsolute(path))
}
const stamp = (s: Awaited<ReturnType<typeof lstat>>): string => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].join(':')

async function directory(input: string): Promise<string> {
  if (!isAbsolute(input)) throw new Error('T002_ABSOLUTE_DIRECTORY_REQUIRED')
  const normalized = resolve(input),
    stat = await lstat(normalized)
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('T002_REAL_DIRECTORY_REQUIRED')
  const actual = await realpath(normalized),
    parent = await realpath(dirname(normalized))
  if (actual !== join(parent, basename(normalized))) throw new Error('T002_DIRECTORY_ALIAS_REJECTED')
  return actual
}
async function inventory(root: string, profile: Profile): Promise<InventoryEntry[]> {
  const bytes = await readFile(join(root, 'inventory.json'))
  if (bytes.length > 16 * 1024 * 1024 || createHash('sha256').update(bytes).digest('hex') !== profile.inventoryHash)
    throw new Error('T002_PINNED_INVENTORY_REQUIRED')
  const entries = Inventory.parse(JSON.parse(bytes.toString('utf8')))
  if (
    entries.length !== profile.files ||
    new Set(entries.map((e) => e.path)).size !== entries.length ||
    entries.reduce((sum, e) => sum + e.bytes, 0) !== profile.bytes ||
    entries.some((e) => isAbsolute(e.path) || e.path.includes('\\') || e.path.split('/').some((p) => !p || p === '.' || p === '..'))
  )
    throw new Error('T002_PINNED_INVENTORY_REQUIRED')
  return entries
}
async function fileHash(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(path)) hash.update(bytes)
  return hash.digest('hex')
}

/** Read-only. Distinct inodes prove independence, not APFS sharing: Root must
 * retain its actual clonefile return codes and allocation evidence separately. */
export async function auditPreparedBundle(input: { prepared: string; canonical: string; destinationParent: string; profile: Profile }) {
  const started = Date.now(),
    prepared = await directory(input.prepared),
    canonical = await directory(input.canonical),
    destination = await directory(input.destinationParent)
  if (inside(canonical, prepared) || inside(prepared, canonical) || inside(canonical, destination) || inside(destination, canonical))
    throw new Error('T002_CANONICAL_ALIAS_REJECTED')
  const [source, preparedStat, destinationStat] = await Promise.all([lstat(canonical), lstat(prepared), lstat(destination)])
  if (source.dev === preparedStat.dev && source.ino === preparedStat.ino) throw new Error('T002_CANONICAL_ALIAS_REJECTED')
  if (preparedStat.dev !== destinationStat.dev || source.dev !== preparedStat.dev) throw new Error('T002_SAME_VOLUME_REQUIRED')
  const entries = await inventory(prepared, input.profile)
  await inventory(canonical, input.profile)
  const expected = new Map(entries.map((entry) => [entry.path, entry])),
    snapshots = new Map<string, string>(),
    canonicalInodes = new Set<string>()
  for (const entry of entries) {
    const s = await lstat(join(canonical, entry.path))
    canonicalInodes.add(`${s.dev}:${s.ino}`)
  }
  let symlinks = 0
  const scan = async (path: string, prefix = ''): Promise<void> => {
    const before = stamp(await lstat(path))
    for (const child of await readdir(path, { withFileTypes: true })) {
      const name = prefix + child.name,
        full = join(path, child.name)
      if (child.isDirectory()) await scan(full, name + '/')
      else if (!expected.has(name) && name !== 'inventory.json') throw new Error('T002_UNLISTED_FILE')
      else if (!child.isFile() && !child.isSymbolicLink()) throw new Error('T002_FILE_KIND_INVALID')
    }
    if (stamp(await lstat(path)) !== before) throw new Error('T002_PREPARED_CHANGED')
    snapshots.set(path, before)
  }
  await scan(prepared)
  for (const entry of entries) {
    const path = join(prepared, entry.path),
      stat = await lstat(path),
      before = stamp(stat)
    if (canonicalInodes.has(`${stat.dev}:${stat.ino}`) || (stat.isFile() && stat.nlink !== 1)) throw new Error('T002_SHARED_INODE_REJECTED')
    if (entry.target) {
      if (!stat.isSymbolicLink() || (await readlink(path)) !== entry.target || !inside(prepared, await realpath(path)))
        throw new Error('T002_INTERNAL_SYMLINK_REQUIRED')
      if (createHash('sha256').update(entry.target).digest('hex') !== entry.sha256 || Buffer.byteLength(entry.target) !== entry.bytes)
        throw new Error('T002_FILE_HASH_MISMATCH')
      symlinks++
    } else if (!stat.isFile() || stat.size !== entry.bytes || (await fileHash(path)) !== entry.sha256)
      throw new Error('T002_FILE_HASH_MISMATCH')
    if (stamp(await lstat(path)) !== before) throw new Error('T002_PREPARED_CHANGED')
    snapshots.set(path, before)
  }
  const inventoryPath = join(prepared, 'inventory.json'),
    inventoryStat = await lstat(inventoryPath)
  if (!inventoryStat.isFile() || inventoryStat.nlink !== 1) throw new Error('T002_SHARED_INODE_REJECTED')
  const canonicalInventory = await lstat(join(canonical, 'inventory.json'))
  if (inventoryStat.dev === canonicalInventory.dev && inventoryStat.ino === canonicalInventory.ino)
    throw new Error('T002_SHARED_INODE_REJECTED')
  snapshots.set(inventoryPath, stamp(inventoryStat))
  for (const [path, expectedStamp] of snapshots) if (stamp(await lstat(path)) !== expectedStamp) throw new Error('T002_PREPARED_CHANGED')
  await inventory(prepared, input.profile)
  return {
    canonical,
    prepared,
    inventoryHash: input.profile.inventoryHash,
    files: entries.length,
    bytes: input.profile.bytes,
    symlinks,
    preparedIdentity: { dev: preparedStat.dev, inode: preparedStat.ino },
    canonicalIdentity: { dev: source.dev, inode: source.ino },
    sharedFileInodes: 0,
    elapsedMs: Date.now() - started,
    cloneMethod: 'root-declared; file independence verified; COW allocation requires Root evidence'
  }
}

export async function auditPreparedInstallPlan(raw: unknown, destinationParent: string) {
  const plan = PreparedInstallPlan.parse(raw),
    canonical = await directory(plan.canonicalRoot),
    ownedRoot = await directory(plan.ownedRoot),
    results = []
  if (inside(canonical, ownedRoot) || inside(ownedRoot, canonical)) throw new Error('T002_CANONICAL_ALIAS_REJECTED')
  for (const engine of ['docling', 'native'] as const) {
    const profile = componentProfiles[engine]
    if (!inside(ownedRoot, await directory(plan.prepared[engine])) || resolve(plan.prepared[engine]) === ownedRoot)
      throw new Error('T002_PREPARED_OWNED_ROOT_REQUIRED')
    results.push({
      engine,
      ...(await auditPreparedBundle({
        prepared: plan.prepared[engine],
        canonical: join(canonical, profile.inventoryHash),
        destinationParent,
        profile
      }))
    })
  }
  const [a, b] = results.map((r) => r.prepared)
  if (inside(a, b) || inside(b, a)) throw new Error('T002_PREPARED_ENGINES_OVERLAP')
  return { owner: plan.owner, method: plan.method, canonicalRoot: canonical, ownedRoot, components: results }
}

/** Metadata witness only, with no lease creation, installation or file writes. */
export async function canonicalMetadataWitness(root: string) {
  const canonical = await directory(root),
    hash = createHash('sha256')
  for (const profile of Object.values(componentProfiles)) {
    const bundle = join(canonical, profile.inventoryHash),
      entries = await inventory(bundle, profile)
    const paths = new Set([bundle, join(bundle, 'inventory.json'), ...entries.map((entry) => join(bundle, entry.path))])
    for (const entry of entries) {
      let parent = dirname(join(bundle, entry.path))
      while (parent !== bundle) {
        paths.add(parent)
        parent = dirname(parent)
      }
    }
    for (const path of [...paths].sort()) hash.update(JSON.stringify([relative(canonical, path), stamp(await lstat(path))]))
  }
  return { canonicalRoot: canonical, metadataSha256: hash.digest('hex') }
}

/** Avoid existing cache helpers which can silently copy GB resources. The
 * caller supplies an independent Root-owned cache; production still verifies
 * the actual model/runtime hashes before any real encoding. */
export async function auditOwnedInstalledModelCache(ownedInput: string, modelInput: string) {
  const owned = await directory(ownedInput),
    model = await directory(modelInput)
  if (model === owned || !inside(owned, model)) throw new Error('T002_INDEPENDENT_MODEL_CACHE_REQUIRED')
  const scan = async (path: string): Promise<void> => {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (entry.name.endsWith('.pid') || entry.name.startsWith('.lease-')) throw new Error('T002_MODEL_LIFETIME_STATE_MUST_NOT_BE_COPIED')
      const full = join(path, entry.name)
      if (entry.isSymbolicLink() && !inside(model, await realpath(full))) throw new Error('T002_MODEL_CACHE_ALIAS_REJECTED')
      if (entry.isDirectory()) await scan(full)
    }
  }
  await scan(model)
  return { modelAppData: model, lifetimeState: 'absent', escapingSymlinks: 0, modelRuntimeAdmission: 'production-check-required' }
}
