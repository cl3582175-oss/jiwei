import { EventEmitter } from 'node:events'
import { expect, it, vi } from 'vitest'

const fork = vi.hoisted(() => vi.fn())
vi.mock('electron', () => ({ utilityProcess: { fork } }))

import { runBackupDatabaseWork } from '../backupSnapshotWorker'

it('stops a worker canceled before spawn and waits for exit before releasing its stage', async () => {
  const child = Object.assign(new EventEmitter(), { kill: vi.fn().mockReturnValueOnce(false).mockReturnValue(true), postMessage: vi.fn() })
  fork.mockReturnValueOnce(child)
  const original = Object.getOwnPropertyDescriptor(process, 'type')
  Object.defineProperty(process, 'type', { value: 'browser', configurable: true })
  const controller = new AbortController()
  try {
    const pending = runBackupDatabaseWork(
      { operation: 'inspect', knowledge: { path: '/unused-test-stage', dev: 1n, ino: 1n }, profile: null },
      controller.signal
    )
    const denied = expect(pending).rejects.toThrow('TEST_BACKUP_CANCELED')
    let settled = false
    void pending.catch(() => {
      settled = true
    })
    controller.abort(new Error('TEST_BACKUP_CANCELED'))
    expect(child.kill).toHaveBeenCalledTimes(1)
    child.emit('spawn')
    await Promise.resolve()
    expect(settled).toBe(false)
    child.emit('exit', 1)
    await denied
    expect(child.kill).toHaveBeenCalledTimes(2)
  } finally {
    if (original) Object.defineProperty(process, 'type', original)
    else Reflect.deleteProperty(process, 'type')
  }
})
