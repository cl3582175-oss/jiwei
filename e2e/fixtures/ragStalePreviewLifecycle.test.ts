import { expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { finalizeStalePreviewApp, observeStalePreviewAppProcess } from './ragStalePreviewLifecycle'

function fixture() {
  const calls: string[] = [],
    receipts: unknown[] = []
  return {
    calls,
    receipts,
    owner: {
      closeApp: async () => {
        calls.push('close')
      },
      readProcess: () => ({ pid: 321, exitCode: 0, signalCode: null, close: { exitCode: 0, signal: null, at: 1 }, exited: true }),
      inspectDatabases: () => {
        calls.push('databases')
        return {
          paths: ['owned/data/jiwei.db', 'owned/profile/memory.db'],
          status: 1,
          signal: null,
          errorCode: null,
          pids: [],
          stderrPresent: false
        }
      },
      cleanupResources: () => {
        calls.push('cleanup')
        return [{ path: 'owned/model-appdata', state: 'removed_after_no_open_handles' }]
      },
      persistClose: (value: unknown) => {
        calls.push('persist')
        receipts.push(value)
      }
    }
  }
}

it('bounds a never-settling close, persists failure and leaves all database/resources checks to the external supervisor', async () => {
  const f = fixture()
  const result = await Promise.race([
    finalizeStalePreviewApp({ ...f.owner, closeApp: () => new Promise(() => {}) }, 10),
    new Promise<'UNBOUNDED'>((resolve) => setTimeout(() => resolve('UNBOUNDED'), 100))
  ])
  expect(result).not.toBe('UNBOUNDED')
  expect(result).toMatchObject({
    complete: false,
    appClose: { state: 'timeout', reasonCode: 'APP_CLOSE_TIMEOUT' },
    cleanup: { complete: false }
  })
  expect(f.calls).toEqual(['persist'])
  expect(f.receipts).toHaveLength(1)
})

it('persists a rejected close as failure without deleting resources', async () => {
  const f = fixture()
  const result = await finalizeStalePreviewApp(
    {
      ...f.owner,
      closeApp: async () => {
        throw new Error('CONTROLLED_CLOSE_FAILURE')
      }
    },
    10
  )
  expect(result).toMatchObject({
    complete: false,
    appClose: { state: 'failed', reasonCode: 'APP_CLOSE_FAILED' },
    cleanup: { complete: false }
  })
  expect(f.calls).toEqual(['persist'])
})

it('requires actual child exit evidence even when app.close resolves', async () => {
  const f = fixture()
  const result = await finalizeStalePreviewApp(
    { ...f.owner, readProcess: () => ({ pid: 321, exitCode: null, signalCode: null, close: null, exited: false }) },
    10
  )
  expect(result).toMatchObject({ complete: false, cleanup: { reasonCode: 'APP_PROCESS_EXIT_UNCONFIRMED' } })
  expect(f.calls).toEqual(['close', 'persist'])
})

it.each([
  { name: 'occupied database/WAL', status: 0, errorCode: null, pids: ['222'], stderrPresent: false },
  { name: 'database lsof timeout', status: null, errorCode: 'ETIMEDOUT', pids: [], stderrPresent: false },
  { name: 'database lsof stderr', status: 1, errorCode: null, pids: [], stderrPresent: true }
])('preserves resources for $name', async (fault) => {
  const f = fixture()
  const result = await finalizeStalePreviewApp({ ...f.owner, inspectDatabases: () => ({ ...f.owner.inspectDatabases(), ...fault }) }, 10)
  expect(result).toMatchObject({ complete: false, cleanup: { reasonCode: 'DATABASE_HANDLES_NOT_CLEAR', complete: false } })
  expect(f.calls).toEqual(['close', 'persist', 'databases'])
})

it('cleans owned resources only after successful close, actual child exit and clear database handles', async () => {
  const f = fixture(),
    result = await finalizeStalePreviewApp(f.owner, 10)
  expect(result.complete).toBe(true)
  expect(f.calls).toEqual(['close', 'persist', 'databases', 'cleanup'])
})

it('observes the actual close and exit code of a harmless finite Node child without signalling a process', async () => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20)'], {
      stdio: 'ignore',
      // process.execPath may be Electron in the native-SQLite test host. Keep
      // this child a finite Node process rather than starting the desktop app.
      env: { PATH: process.env.PATH ?? '', ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) }
    }),
    observe = observeStalePreviewAppProcess(child)
  expect(observe()).toMatchObject({ pid: child.pid, exited: false, exitCode: null, signalCode: null, close: null })
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('HARMLESS_CHILD_CLOSE_TIMEOUT')), 3000)
    child.once('close', () => {
      clearTimeout(timer)
      resolve()
    })
    child.once('error', reject)
  })
  expect(observe()).toMatchObject({ pid: child.pid, exited: true, exitCode: 0, signalCode: null, close: { exitCode: 0, signal: null } })
  expect(observe().close?.at).toEqual(expect.any(Number))
})
