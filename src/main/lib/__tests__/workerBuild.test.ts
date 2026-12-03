import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'jiwei-worker-build-'))
  mkdirSync(join(root, 'chunks'))
  writeFileSync(join(root, 'worker.js'), 'require("./chunks/native.js")')
  writeFileSync(join(root, 'chunks/native.js'), 'exports.value = "A"')
})
afterEach(() => rmSync(root, { recursive: true, force: true }))
interface BuildApi {
  captureCompiledWorkerBuild(entry: string): {
    hash: string
    files: { path: string; sha256: string; bytes: number }[]
    assertCurrent(): void
  }
}
const api = () => vi.importActual<BuildApi>('../workerBuild')

it('binds a loaded worker to the whole compiled JavaScript build and notices a changed shared chunk', async () => {
  const owner = await api(),
    receipt = owner.captureCompiledWorkerBuild(join(root, 'worker.js'))
  expect(receipt.files.map((file) => file.path)).toEqual(['chunks/native.js', 'worker.js'])
  receipt.assertCurrent()
  writeFileSync(join(root, 'chunks/native.js'), 'exports.value = "B"')
  const fresh = owner.captureCompiledWorkerBuild(join(root, 'worker.js'))
  expect(fresh.hash).not.toBe(receipt.hash)
  expect(() => receipt.assertCurrent()).toThrow('WORKER_BUILD_CHANGED')
})

it('detects added or deleted compiled chunks and refuses linked code outside its application build', async () => {
  const owner = await api(),
    receipt = owner.captureCompiledWorkerBuild(join(root, 'worker.js'))
  writeFileSync(join(root, 'chunks/extra.js'), 'exports.extra = true')
  expect(() => receipt.assertCurrent()).toThrow('WORKER_BUILD_CHANGED')
  rmSync(join(root, 'chunks/extra.js'))
  expect(() => receipt.assertCurrent()).toThrow('WORKER_BUILD_CHANGED')
  rmSync(join(root, 'chunks/native.js'))
  expect(() => receipt.assertCurrent()).toThrow('WORKER_BUILD_CHANGED')
  symlinkSync(join(root, 'worker.js'), join(root, 'chunks/native.js'))
  expect(() => owner.captureCompiledWorkerBuild(join(root, 'worker.js'))).toThrow('WORKER_BUILD_UNAVAILABLE')
})

it('invalidates the original process receipt after shared code A to B to A even when a new content hash equals the old one', async () => {
  const owner = await api(),
    receipt = owner.captureCompiledWorkerBuild(join(root, 'worker.js'))
  writeFileSync(join(root, 'chunks/native.js'), 'exports.value = "B"')
  writeFileSync(join(root, 'chunks/native.js'), 'exports.value = "A"')
  expect(owner.captureCompiledWorkerBuild(join(root, 'worker.js')).hash).toBe(receipt.hash)
  expect(() => receipt.assertCurrent()).toThrow('WORKER_BUILD_CHANGED')
})
