import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const fixture = await vi.hoisted(async () => {
  const { createHash } = await import('node:crypto'),
    body = 'module.exports = 1\n',
    entries = [{ path: 'code/fixture.js', bytes: Buffer.byteLength(body), sha256: createHash('sha256').update(body).digest('hex') }],
    inventory = JSON.stringify(entries),
    profile = {
      platform: process.platform,
      arch: process.arch,
      minimumDarwinMajor: 0,
      inventoryHash: createHash('sha256').update(inventory).digest('hex'),
      files: 1,
      bytes: Buffer.byteLength(body),
      limits: { workers: 1 }
    }
  return { body, inventory, profile }
})
// A tiny test inventory exercises the real filesystem verifier and rename;
// it does not claim admission or execution of any parser/model component.
vi.mock('../../../../../resources/parsers/docling/host-profile.json', () => ({ default: fixture.profile }))
vi.mock('../../../../../resources/parsers/docling/native-host-profile.json', () => ({ default: fixture.profile }))
import { DocumentRuntimeStore } from '../documentRuntime'

let directory: string
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'jiwei-document-runtime-paths-'))
})
afterEach(() => rmSync(directory, { recursive: true, force: true }))
function prepared(path: string) {
  mkdirSync(join(path, 'code'), { recursive: true })
  writeFileSync(join(path, 'code/fixture.js'), fixture.body)
  writeFileSync(join(path, 'inventory.json'), fixture.inventory)
  return path
}

it('installs the actual staged directory through a trailing dot alias and preserves verified bytes', async () => {
  const source = prepared(join(directory, 'staged')),
    store = new DocumentRuntimeStore(join(directory, 'components'))
  await store.installPrepared(source + '/.')
  expect(existsSync(source)).toBe(false)
  expect(readFileSync(join(store.root, fixture.profile.inventoryHash, 'code/fixture.js'), 'utf8')).toBe(fixture.body)
  expect(readFileSync(join(store.root, fixture.profile.inventoryHash, 'inventory.json'), 'utf8')).toBe(fixture.inventory)
})

it('normalizes dot suffixes after resolving a parent-directory alias without adopting another directory', async () => {
  const parent = join(directory, 'physical-parent'),
    source = prepared(join(parent, 'staged')),
    alias = join(directory, 'parent-alias'),
    store = new DocumentRuntimeStore(join(directory, 'components'))
  symlinkSync(parent, alias, 'dir')
  await store.installPrepared(alias + '/staged/./')
  expect(existsSync(source)).toBe(false)
  expect(readFileSync(join(store.root, fixture.profile.inventoryHash, 'code/fixture.js'), 'utf8')).toBe(fixture.body)
})

it('still refuses a symlink in the final staged-directory component even when followed by a dot', async () => {
  const source = prepared(join(directory, 'physical-stage')),
    alias = join(directory, 'stage-link'),
    store = new DocumentRuntimeStore(join(directory, 'components'))
  symlinkSync(source, alias, 'dir')
  await expect(store.installPrepared(alias + '/.')).rejects.toThrow('RESOURCE_PATH_INVALID')
  expect(readFileSync(join(source, 'code/fixture.js'), 'utf8')).toBe(fixture.body)
  expect(existsSync(join(store.root, fixture.profile.inventoryHash))).toBe(false)
})

it('still rejects changed staged bytes through a normalized alias and leaves the source unconsumed', async () => {
  const source = prepared(join(directory, 'staged')),
    store = new DocumentRuntimeStore(join(directory, 'components'))
  writeFileSync(join(source, 'code/fixture.js'), 'module.exports = 2\n')
  await expect(store.installPrepared(source + '/.')).rejects.toThrow('RESOURCE_HASH_MISMATCH')
  expect(existsSync(source)).toBe(true)
  expect(existsSync(join(store.root, fixture.profile.inventoryHash))).toBe(false)
})

it('never overwrites an existing installed content address when a second valid staging alias is supplied', async () => {
  const store = new DocumentRuntimeStore(join(directory, 'components'))
  await store.installPrepared(prepared(join(directory, 'first')))
  const next = prepared(join(directory, 'next'))
  await expect(store.installPrepared(next + '/.')).rejects.toThrow('RESOURCE_ALREADY_INSTALLED')
  expect(existsSync(next)).toBe(true)
  expect(readFileSync(join(store.root, fixture.profile.inventoryHash, 'code/fixture.js'), 'utf8')).toBe(fixture.body)
})

it('rechecks the live install owner before publishing the selected directory', async () => {
  const source = prepared(join(directory, 'staged')),
    store = new DocumentRuntimeStore(join(directory, 'components'))
  await expect(
    store.installPrepared(source, undefined, () => {
      throw new Error('COMPONENT_SELECTION_EXPIRED')
    })
  ).rejects.toThrow('COMPONENT_SELECTION_EXPIRED')
  expect(readFileSync(join(source, 'code/fixture.js'), 'utf8')).toBe(fixture.body)
  expect(existsSync(join(store.root, fixture.profile.inventoryHash))).toBe(false)
})

it('honors cancellation at the final owner check without consuming the prepared component', async () => {
  const source = prepared(join(directory, 'staged')),
    store = new DocumentRuntimeStore(join(directory, 'components')),
    stop = new AbortController()
  await expect(store.installPrepared(source, stop.signal, () => stop.abort(new Error('INSTALL_CANCELED')))).rejects.toThrow(
    'INSTALL_CANCELED'
  )
  expect(readFileSync(join(source, 'code/fixture.js'), 'utf8')).toBe(fixture.body)
  expect(existsSync(join(store.root, fixture.profile.inventoryHash))).toBe(false)
})

it('rejects an asynchronous final owner guard rather than publishing while it is unresolved', async () => {
  const source = prepared(join(directory, 'staged')),
    store = new DocumentRuntimeStore(join(directory, 'components'))
  await expect(store.installPrepared(source, undefined, async () => {})).rejects.toThrow('RESOURCE_OWNER_UNVERIFIABLE')
  expect(readFileSync(join(source, 'code/fixture.js'), 'utf8')).toBe(fixture.body)
  expect(existsSync(join(store.root, fixture.profile.inventoryHash))).toBe(false)
})

it.each(['file', 'inventory', 'extra-file'] as const)(
  'rejects a %s changed after hashing but before atomic publication',
  async (change) => {
    const source = prepared(join(directory, 'staged')),
      store = new DocumentRuntimeStore(join(directory, 'components'))
    await expect(
      store.installPrepared(source, undefined, () => {
        if (change === 'file') writeFileSync(join(source, 'code/fixture.js'), 'module.exports = 2\n')
        if (change === 'inventory') writeFileSync(join(source, 'inventory.json'), '[]')
        if (change === 'extra-file') writeFileSync(join(source, 'code/unverified.js'), 'unverified')
      })
    ).rejects.toThrow('RESOURCE_CHANGED')
    expect(existsSync(source)).toBe(true)
    expect(existsSync(join(store.root, fixture.profile.inventoryHash))).toBe(false)
  }
)
