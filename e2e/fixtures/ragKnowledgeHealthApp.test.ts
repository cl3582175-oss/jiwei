import { afterEach, expect, it, vi } from 'vitest'
import { spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import type { ElectronApplication } from '@playwright/test'
import { closeHealthApplication } from './knowledgeHealthApp'

afterEach(() => vi.useRealTimers())

function owner() {
  const child = Object.assign(new EventEmitter(), {
    pid: 1900000001,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null
  })
  const close = vi.fn(async () => {}),
    application = { process: () => child, close, windows: () => [] } as unknown as ElectronApplication
  return { child, close, application }
}

it('observes a real child exit after a rejected close RPC before rethrowing the original error', async () => {
  const child = spawn(process.execPath, ['-e', "process.on('message', () => process.exit(0)); process.send('ready')"], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc']
    }),
    exited = once(child, 'exit'),
    failure = new Error('RPC_CLOSE_FAILED')
  let settled = false
  try {
    expect(await once(child, 'message')).toEqual(['ready', undefined])
    const application = {
        process: () => child,
        close: async () => {
          throw failure
        }
      } as unknown as ElectronApplication,
      outcome = closeHealthApplication(application).then(
        () => {
          settled = true
          return undefined
        },
        (error: unknown) => {
          settled = true
          return error
        }
      )
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(settled).toBe(false)
    child.send('finish')
    await exited
    expect(await outcome).toBe(failure)
    expect(child.exitCode).toBe(0)
    expect(child.listenerCount('exit')).toBe(0)
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    await exited
  }
})

it('does not treat a fulfilled close RPC as a terminal process receipt', async () => {
  const value = owner()
  let settled = false
  const closing = closeHealthApplication(value.application).then(() => {
    settled = true
  })
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(settled).toBe(false)
  value.child.exitCode = 0
  value.child.emit('exit', 0, null)
  await closing
  expect(value.child.listenerCount('exit')).toBe(0)
  expect(value.child.listenerCount('error')).toBe(0)
})

it('bounds a rejected close while the owner stays live and retains the RPC error with the terminal timeout', async () => {
  vi.useFakeTimers()
  const value = owner(),
    failure = new Error('RPC_CLOSE_FAILED')
  value.close.mockRejectedValue(failure)
  const outcome = closeHealthApplication(value.application).catch((error: unknown) => error)
  await vi.advanceTimersByTimeAsync(30_000)
  const error = await outcome
  expect(error).toBeInstanceOf(AggregateError)
  expect((error as AggregateError).errors).toContain(failure)
  expect((error as AggregateError).errors.some((cause) => cause instanceof Error && cause.message === 'HEALTH_APP_TERMINAL_TIMEOUT')).toBe(
    true
  )
  expect(value.child.exitCode).toBeNull()
  expect(value.child.signalCode).toBeNull()
  expect(value.child.listenerCount('exit')).toBe(0)
  expect(value.child.listenerCount('error')).toBe(0)
})

it('bounds an unsettled close RPC even if its child has become terminal', async () => {
  vi.useFakeTimers()
  const value = owner()
  value.close.mockImplementation(() => new Promise<void>(() => {}))
  const outcome = closeHealthApplication(value.application).catch((error: unknown) => error)
  value.child.exitCode = 0
  value.child.emit('exit', 0, null)
  await vi.advanceTimersByTimeAsync(30_000)
  expect(await outcome).toMatchObject({ message: 'HEALTH_APP_CLOSE_TIMEOUT' })
  expect(value.child.listenerCount('exit')).toBe(0)
  expect(value.child.listenerCount('error')).toBe(0)
})

it('retains process and RPC errors while still observing the later terminal event', async () => {
  const value = owner(),
    rpcFailure = new Error('RPC_CLOSE_FAILED'),
    processFailure = new Error('CHILD_PROCESS_ERROR')
  value.close.mockRejectedValue(rpcFailure)
  let settled = false
  const outcome = closeHealthApplication(value.application).catch((error: unknown) => {
    settled = true
    return error
  })
  value.child.emit('error', processFailure)
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(settled).toBe(false)
  value.child.signalCode = 'SIGTERM'
  value.child.emit('exit', null, 'SIGTERM')
  const error = await outcome
  expect(error).toBeInstanceOf(AggregateError)
  expect((error as AggregateError).errors).toEqual(expect.arrayContaining([rpcFailure, processFailure]))
  expect((error as AggregateError).errors).toHaveLength(2)
})

it('does not close an owner that is already terminal a second time', async () => {
  const value = owner()
  value.child.exitCode = 0
  await closeHealthApplication(value.application)
  expect(value.close).not.toHaveBeenCalled()
})

it('keeps explicit failed-synthetic-draft recovery while awaiting both RPC completion and terminal exit', async () => {
  const value = owner()
  let complete!: () => void
  value.close.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        complete = resolve
      })
  )
  const click = vi.fn(async () => {
      value.child.exitCode = 0
      value.child.emit('exit', 0, null)
      complete()
    }),
    page = {
      isClosed: () => false,
      getByTestId: (id: string) => {
        expect(id).toBe('health-leave-decision')
        return { waitFor: async () => {}, getByRole: () => ({ click }) }
      }
    }
  Object.assign(value.application, { windows: () => [page] })
  await closeHealthApplication(value.application, true)
  expect(click).toHaveBeenCalledOnce()
})
