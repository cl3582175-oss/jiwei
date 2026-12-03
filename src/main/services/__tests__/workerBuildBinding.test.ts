import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { captureCompiledWorkerBuild } from '../../lib/workerBuild'
const fixture = vi.hoisted(() => ({ root: '', fork: vi.fn() }))
vi.mock('../../db', () => ({ onDatabaseClosing: () => () => {} }))
vi.mock('electron', () => ({
  app: { getPath: () => fixture.root, getAppPath: () => fixture.root },
  utilityProcess: { fork: fixture.fork }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))

beforeEach(() => {
  fixture.root = mkdtempSync(join(tmpdir(), 'jiwei-worker-binding-'))
  mkdirSync(join(fixture.root, 'out/main'), { recursive: true })
  writeFileSync(join(fixture.root, 'out/main/worker.js'), 'exports.current = true')
  fixture.fork.mockReset().mockImplementation(() => {
    throw new Error('CONTROLLED_WORKER_BOUNDARY')
  })
})
it.each([false, true])(
  'uses the fixed compiled worker entry even when its caller is emitted in a shared chunk (bound: %s)',
  async (bound) => {
    const owner = await import('../jobs')
    await expect(
      owner.runInWorker('parseICS', {}, undefined, undefined, bound ? owner.captureJobWorkerBuild().hash : undefined)
    ).rejects.toThrow('CONTROLLED_WORKER_BOUNDARY')
    expect(fixture.fork).toHaveBeenCalledWith(join(fixture.root, 'out/main/worker.js'), [], { serviceName: 'jiwei-worker' })
  }
)
afterEach(() => rmSync(fixture.root, { recursive: true, force: true }))

it('detects a changed loaded chunk during the stream using its original file identity', () => {
  const worker = join(fixture.root, 'out/main/worker.js'),
    shared = join(fixture.root, 'out/main/shared.js')
  writeFileSync(shared, 'exports.shared = true')
  const build = captureCompiledWorkerBuild(worker)
  expect(() => build.assertFileIdentity()).not.toThrow()
  writeFileSync(shared + '.tmp', 'exports.shared = true')
  renameSync(shared + '.tmp', shared)
  expect(() => build.assertFileIdentity()).toThrow('WORKER_BUILD_CHANGED')
})

it('refuses a bound parser request for a different compiled build before any worker can be started', async () => {
  const owner = await vi.importActual<{
    runInWorker(
      task: string,
      input: unknown,
      progress?: (n: number) => void,
      signal?: AbortSignal,
      workerBuildHash?: string
    ): Promise<unknown>
  }>('../jobs')
  await expect(owner.runInWorker('nativeUnits', {}, undefined, undefined, 'f'.repeat(64))).rejects.toThrow('WORKER_BUILD_CHANGED')
})

it('keeps the replacement worker requests live when its stopped predecessor exits', async () => {
  const child = () => Object.assign(new EventEmitter(), { postMessage: vi.fn<(message: { id: string }) => void>(), kill: vi.fn() })
  const first = child(),
    second = child(),
    owner = await import('../jobs')
  fixture.fork.mockReturnValueOnce(first).mockReturnValueOnce(second)
  const stopped = expect(owner.runInWorker('similarity', {})).rejects.toThrow('Worker exited')
  owner.stopJobs()
  expect(first.kill).toHaveBeenCalledOnce()
  const active = owner.runInWorker('similarity', {}),
    id = second.postMessage.mock.calls[0][0].id
  try {
    first.emit('message', { id, ok: true, result: 'retired' })
    first.emit('exit', 1)
    await stopped
    second.emit('message', { id, ok: true, result: 'active' })
    await expect(active).resolves.toBe('active')
  } finally {
    owner.stopJobs()
    second.emit('exit', 0)
  }
})
