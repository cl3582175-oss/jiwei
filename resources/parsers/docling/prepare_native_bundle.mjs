// Explicit build/preparation only. Never imported by a source-processing job.
import process from 'node:process'
import { Buffer } from 'node:buffer'
import { log } from 'node:console'
import { createRequire, isBuiltin } from 'node:module'
import { readFile, readdir, lstat, readlink, mkdir, copyFile, symlink, chmod, writeFile, realpath } from 'node:fs/promises'
import { resolve, relative, dirname, join, sep } from 'node:path'
import { createHash } from 'node:crypto'
const args = process.argv.slice(2)
if (args.length < 2 || args.length > 3)
  throw new Error('Usage: prepare_native_bundle.mjs <project> <new-staging-directory> [built-main-directory]')
const project = await realpath(args[0]),
  destination = resolve(args[1]),
  build = await realpath(args[2] ?? join(project, 'out/main')),
  lock = JSON.parse(await readFile(join(project, 'package-lock.json'), 'utf8'))
await mkdir(destination, { recursive: false, mode: 0o700 })
const files = new Map(),
  packages = new Map(),
  chunks = new Set(),
  required = new Set()
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
async function addTree(source, prefix, allowedRoot = source) {
  for (const item of await readdir(source, { withFileTypes: true })) {
    const path = join(source, item.name),
      target = prefix + '/' + item.name
    if (item.isSymbolicLink()) {
      const link = await readlink(path),
        resolved = await realpath(path)
      if (link.startsWith('/') || !resolved.startsWith(allowedRoot + sep)) throw new Error('NATIVE_LINK_ESCAPE')
      files.set(target, { source: path, target: link })
    } else if (item.isDirectory()) await addTree(path, target, allowedRoot)
    else if (item.isFile()) files.set(target, { source: path })
    else throw new Error('NATIVE_ENTRY_INVALID')
  }
}
async function chunk(path) {
  const full = resolve(build, path)
  if (!full.startsWith(build + sep) || chunks.has(full)) return
  chunks.add(full)
  files.set('code/' + relative(build, full), { source: full })
  const text = await readFile(full, 'utf8')
  for (const match of text.matchAll(/require\(["']([^"']+)["']\)/g)) {
    const specifier = match[1]
    if (specifier.startsWith('.')) await chunk(relative(build, resolve(dirname(full), specifier)))
    else if (!isBuiltin(specifier)) required.add(specifier)
  }
}
async function dependency(name, from) {
  const req = createRequire(from)
  let entry
  try {
    entry = req.resolve(name)
  } catch (error) {
    if (!['ERR_PACKAGE_PATH_NOT_EXPORTED', 'MODULE_NOT_FOUND'].includes(error.code)) throw error
    for (const search of req.resolve.paths(name) ?? []) {
      const candidate = join(search, name, 'package.json')
      if (
        await lstat(candidate).then(
          (s) => s.isFile(),
          () => false
        )
      ) {
        entry = candidate
        break
      }
    }
    if (!entry) throw error
  }
  let root = dirname(entry)
  while (!lock.packages[relative(project, root)]) {
    const next = dirname(root)
    if (next === root) throw new Error('DEPENDENCY_UNRESOLVED')
    root = next
  }
  const info = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')),
    rel = relative(project, root)
  if (!rel.startsWith('node_modules/') || rel.includes('..') || packages.has(rel)) return
  const pinned = lock.packages[rel]
  if (!pinned || pinned.version !== info.version)
    throw new Error('DEPENDENCY_LOCK_MISMATCH ' + info.name + ' ' + rel + ' ' + info.version + ' ' + pinned?.version)
  packages.set(rel, { name: info.name, version: info.version, integrity: pinned.integrity ?? null, path: rel })
  await addTree(root, rel, root)
  for (const child of Object.keys(info.dependencies ?? {})) await dependency(child, join(root, 'package.json'))
  for (const child of Object.keys(info.optionalDependencies ?? {})) {
    try {
      req.resolve(child)
    } catch {
      continue
    }
    await dependency(child, join(root, 'package.json'))
  }
}
await chunk('documentNative.js')
for (const name of required) await dependency(name, join(project, 'package.json'))
const electron = join(project, 'node_modules/electron/dist')
await addTree(join(electron, 'Electron.app'), 'runtime/Electron.app', join(electron, 'Electron.app'))
for (const name of ['LICENSE', 'LICENSES.chromium.html', 'version']) files.set('notices/electron/' + name, { source: join(electron, name) })
const inventory = []
const packageBytes = Buffer.from(JSON.stringify({ name: 'jiwei-controlled-document-runtime', private: true, type: 'commonjs' }) + '\n')
await writeFile(join(destination, 'package.json'), packageBytes, { mode: 0o444, flag: 'wx' })
inventory.push({ path: 'package.json', bytes: packageBytes.length, sha256: hash(packageBytes) })
for (const [path, entry] of [...files].sort(([a], [b]) => a.localeCompare(b, 'en'))) {
  const target = join(destination, path)
  await mkdir(dirname(target), { recursive: true, mode: 0o700 })
  if (entry.target) {
    await symlink(entry.target, target)
    inventory.push({ path, bytes: Buffer.byteLength(entry.target), sha256: hash(entry.target), target: entry.target })
  } else {
    const bytes = await readFile(entry.source)
    await copyFile(entry.source, target)
    const mode = (await lstat(entry.source)).mode
    await chmod(target, mode & 0o111 ? 0o555 : 0o444)
    inventory.push({ path, bytes: bytes.length, sha256: hash(bytes) })
  }
}
inventory.sort((a, b) => a.path.localeCompare(b.path, 'en'))
const bytes = Buffer.from(JSON.stringify(inventory) + '\n')
await writeFile(join(destination, 'inventory.json'), bytes, { mode: 0o444, flag: 'wx' })
const profilePath = join(project, 'resources/parsers/docling/native-host-profile.json'),
  profile = JSON.parse(await readFile(profilePath, 'utf8'))
Object.assign(profile, {
  inventoryHash: hash(bytes),
  files: inventory.length,
  bytes: inventory.reduce((sum, e) => sum + e.bytes, 0),
  packageLockHash: hash(await readFile(join(project, 'package-lock.json'))),
  packages: [...packages.values()],
  chunks: [...chunks].map((path) => relative(build, path))
})
await writeFile(profilePath, JSON.stringify(profile, null, 2) + '\n')
log(
  JSON.stringify({
    status: 'prepared-not-activated',
    inventoryHash: profile.inventoryHash,
    files: profile.files,
    bytes: profile.bytes,
    packages: packages.size,
    chunks: chunks.size
  })
)
