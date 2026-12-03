import { afterEach, beforeEach, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, writeFile, link, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { auditPreparedBundle, auditOwnedInstalledModelCache } from './documentComponentInstallResources'

let root: string
const body = 'independent tiny fixture\n',
  inventory = JSON.stringify([
    { path: 'code/fixture.js', bytes: Buffer.byteLength(body), sha256: createHash('sha256').update(body).digest('hex') }
  ]),
  profile = { inventoryHash: createHash('sha256').update(inventory).digest('hex'), files: 1, bytes: Buffer.byteLength(body) }
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'rag-t002-audit-'))
  for (const name of ['canonical', 'prepared']) {
    await mkdir(join(root, name, 'code'), { recursive: true })
    await writeFile(join(root, name, 'code/fixture.js'), body)
    await writeFile(join(root, name, 'inventory.json'), inventory)
  }
  await mkdir(join(root, 'destination'))
})
afterEach(() => rm(root, { recursive: true, force: true }))
const audit = (prepared = join(root, 'prepared')) =>
  auditPreparedBundle({ prepared, canonical: join(root, 'canonical'), destinationParent: join(root, 'destination'), profile })

it('reads real independent fixture bytes and inodes without moving or altering either tree', async () => {
  const result = await audit()
  expect(result).toMatchObject({ files: 1, bytes: profile.bytes, sharedFileInodes: 0, symlinks: 0 })
  expect(result.preparedIdentity.inode).not.toBe(result.canonicalIdentity.inode)
  expect(result.cloneMethod).toContain('COW allocation requires Root evidence')
  for (const name of ['canonical', 'prepared']) expect(await readFile(join(root, name, 'code/fixture.js'), 'utf8')).toBe(body)
})
it('rejects canonical itself and a directory alias before authorizing a prepared input', async () => {
  await expect(audit(join(root, 'canonical'))).rejects.toThrow('T002_CANONICAL_ALIAS_REJECTED')
  await symlink(join(root, 'canonical'), join(root, 'alias'), 'dir')
  await expect(audit(join(root, 'alias'))).rejects.toThrow('T002_REAL_DIRECTORY_REQUIRED')
})
it('rejects a hardlink to a canonical file despite identical content hashes', async () => {
  const path = join(root, 'prepared/code/fixture.js')
  await rm(path)
  await link(join(root, 'canonical/code/fixture.js'), path)
  await expect(audit()).rejects.toThrow('T002_SHARED_INODE_REJECTED')
  expect(await readFile(join(root, 'canonical/code/fixture.js'), 'utf8')).toBe(body)
})
it('rejects an unlisted file and a modified prepared payload instead of substituting an old inventory', async () => {
  const extra = join(root, 'prepared/code/unlisted')
  await writeFile(extra, 'unlisted')
  await expect(audit()).rejects.toThrow('T002_UNLISTED_FILE')
  await rm(extra)
  await writeFile(join(root, 'prepared/code/fixture.js'), 'modified')
  await expect(audit()).rejects.toThrow('T002_FILE_HASH_MISMATCH')
})

it.each([false, true])('preserves independent internal links and refuses escaping links (escape=%s)', async (escape) => {
  const target = escape ? '../../outside' : 'fixture.js',
    entries = [
      ...JSON.parse(inventory),
      { path: 'code/fixture-link', target, bytes: Buffer.byteLength(target), sha256: createHash('sha256').update(target).digest('hex') }
    ],
    bytes = JSON.stringify(entries),
    linkedProfile = {
      inventoryHash: createHash('sha256').update(bytes).digest('hex'),
      files: 2,
      bytes: entries.reduce((sum, entry) => sum + entry.bytes, 0)
    }
  await writeFile(join(root, 'outside'), 'outside must remain untouched')
  for (const name of ['canonical', 'prepared']) {
    await writeFile(join(root, name, 'inventory.json'), bytes)
    await symlink(target, join(root, name, 'code/fixture-link'))
  }
  const work = auditPreparedBundle({
    prepared: join(root, 'prepared'),
    canonical: join(root, 'canonical'),
    destinationParent: join(root, 'destination'),
    profile: linkedProfile
  })
  if (escape) await expect(work).rejects.toThrow('T002_INTERNAL_SYMLINK_REQUIRED')
  else expect(await work).toMatchObject({ symlinks: 1, sharedFileInodes: 0 })
  expect(await readFile(join(root, 'outside'), 'utf8')).toBe('outside must remain untouched')
})

it('requires an isolated model root with no nested lifetime state or links into another cache', async () => {
  const model = join(root, 'model-appdata'),
    runtime = join(model, 'jiwei-models/llama-b11491')
  await mkdir(runtime, { recursive: true })
  const lease = join(runtime, '.lease-727')
  await writeFile(lease, 'not this test owner')
  await expect(auditOwnedInstalledModelCache(root, model)).rejects.toThrow('T002_MODEL_LIFETIME_STATE_MUST_NOT_BE_COPIED')
  await rm(lease)
  await symlink(join(root, 'canonical'), join(runtime, 'outside-runtime'), 'dir')
  await expect(auditOwnedInstalledModelCache(root, model)).rejects.toThrow('T002_MODEL_CACHE_ALIAS_REJECTED')
  await expect(auditOwnedInstalledModelCache(join(root, 'prepared'), model)).rejects.toThrow('T002_INDEPENDENT_MODEL_CACHE_REQUIRED')
})
