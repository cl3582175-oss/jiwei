import { it, expect, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import { setMainWindow } from '../mainWindow'
import { requestRendererFlush, resolveFlush } from '../lifecycle'
it('only the registered main window can acknowledge its pending document flush', async () => {
  const send = vi.fn(),
    main = { isDestroyed: () => false, once: vi.fn(), webContents: { send } } as unknown as BrowserWindow
  const capture = { isDestroyed: () => false } as BrowserWindow
  setMainWindow(main)
  let done = false
  const pending = requestRendererFlush(1000).then(() => {
    done = true
  })
  expect(send).toHaveBeenCalledWith('event:app:flush', { requestId: expect.any(String) })
  const { requestId } = send.mock.calls[0][1]
  resolveFlush(capture, requestId, 'saved')
  await Promise.resolve()
  expect(done).toBe(false)
  resolveFlush(main, requestId, 'saved')
  await pending
  expect(done).toBe(true)
})

it('waits for an active note save past the idle fallback and lets the renderer retry a failure', async () => {
  vi.useFakeTimers()
  try {
    const send = vi.fn()
    const main = { isDestroyed: () => false, once: vi.fn(), webContents: { send } } as unknown as BrowserWindow
    setMainWindow(main)
    const save = requestRendererFlush(50)
    const first = send.mock.calls[0][1].requestId
    resolveFlush(main, first, 'pending')
    let finished = false
    const failed = expect(
      save.finally(() => {
        finished = true
      })
    ).rejects.toThrow('RENDERER_FLUSH_FAILED')
    await vi.advanceTimersByTimeAsync(100)
    expect(finished).toBe(false)
    resolveFlush(main, first, 'failed')
    await failed
    const retry = requestRendererFlush(50)
    const second = send.mock.calls[1][1].requestId
    expect(second).not.toBe(first)
    resolveFlush(main, second, 'pending')
    resolveFlush(main, first, 'failed')
    resolveFlush(main, second, 'saved')
    await expect(retry).resolves.toBeUndefined()
  } finally {
    vi.useRealTimers()
  }
})

it('ignores a timed-out request and another concurrent live request when acknowledging a flush', async () => {
  const send = vi.fn(),
    main = { isDestroyed: () => false, once: vi.fn(), webContents: { send } } as unknown as BrowserWindow
  setMainWindow(main)
  await requestRendererFlush(1)
  const stale = send.mock.calls[0][1].requestId
  let done = false
  const first = requestRendererFlush(500).then(() => {
    done = true
  })
  const current = send.mock.calls[1][1].requestId
  const other = requestRendererFlush(500)
  resolveFlush(main, current, 'pending')
  resolveFlush(main, stale, 'saved')
  resolveFlush(main, send.mock.calls[2][1].requestId, 'saved')
  await other
  expect(done).toBe(false)
  resolveFlush(main, current, 'saved')
  await first
})
