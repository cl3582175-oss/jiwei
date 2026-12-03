import { afterEach, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import type { BrowserWindow } from 'electron'
import { setMainWindow } from '../mainWindow'
import * as lifecycle from '../lifecycle'

const id = '00000000-0000-7000-8000-000000000001'
function windowOwner() {
  const win = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    isMinimized: () => true,
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    webContents: { send: vi.fn() }
  })
  setMainWindow(win as unknown as BrowserWindow)
  return win
}
afterEach(() => vi.useRealTimers())
it('requires the actual main window and current request receipt, independently of legacy document flush acknowledgements', async () => {
  expect(lifecycle.requestRendererSessionEnd).toBeTypeOf('function')
  const win = windowOwner()
  let committed = false
  const work = lifecycle.requestRendererSessionEnd('vault_switch').then(() => {
    committed = true
  })
  const [event, request] = win.webContents.send.mock.calls[0]
  expect(event).toBe('event:app:session-end')
  expect(request.reason).toBe('vault_switch')
  lifecycle.resolveFlush(win as unknown as BrowserWindow, request.requestId, 'saved')
  lifecycle.resolveRendererSessionEnd({} as BrowserWindow, { requestId: request.requestId, decision: 'allow' })
  lifecycle.resolveRendererSessionEnd(win as unknown as BrowserWindow, { requestId: id, decision: 'allow' })
  await Promise.resolve()
  expect(committed).toBe(false)
  lifecycle.resolveRendererSessionEnd(win as unknown as BrowserWindow, { requestId: request.requestId, decision: 'pending' })
  expect(committed).toBe(false)
  lifecycle.resolveRendererSessionEnd(win as unknown as BrowserWindow, { requestId: request.requestId, decision: 'allow' })
  await work
  expect(committed).toBe(true)
})
it('rejects denied or unanswered session exits without running the destructive continuation', async () => {
  expect(lifecycle.requestRendererSessionEnd).toBeTypeOf('function')
  const win = windowOwner()
  let commits = 0
  const denied = lifecycle.requestRendererSessionEnd('quit').then(() => {
    commits++
  })
  const receipt = expect(denied).rejects.toThrow('SESSION_END_CANCELED')
  const request = win.webContents.send.mock.calls[0][1]
  lifecycle.resolveRendererSessionEnd(win as unknown as BrowserWindow, { requestId: request.requestId, decision: 'deny' })
  await receipt
  vi.useFakeTimers()
  const timed = lifecycle.requestRendererSessionEnd('quit').then(() => {
    commits++
  })
  const timedReceipt = expect(timed).rejects.toThrow('SESSION_END_UNANSWERED')
  await vi.advanceTimersByTimeAsync(5000)
  await timedReceipt
  expect(commits).toBe(0)
})
it('reveals the existing manual decision for a hidden main window only when the current renderer requests review', async () => {
  const win = windowOwner(),
    pending = lifecycle.requestRendererSessionEnd('quit'),
    denied = expect(pending).rejects.toThrow('SESSION_END_CANCELED'),
    request = win.webContents.send.mock.calls[0][1]
  lifecycle.resolveRendererSessionEnd(win as unknown as BrowserWindow, { requestId: request.requestId, decision: 'pending' })
  expect(win.show).not.toHaveBeenCalled()
  lifecycle.resolveRendererSessionEnd(win as unknown as BrowserWindow, { requestId: request.requestId, decision: 'review' })
  lifecycle.resolveRendererSessionEnd(win as unknown as BrowserWindow, { requestId: request.requestId, decision: 'deny' })
  await denied
  expect(win.restore).toHaveBeenCalledOnce()
  expect(win.show).toHaveBeenCalledOnce()
  expect(win.focus).toHaveBeenCalledOnce()
})
it('keeps repeated actual quit events prevented until the current session decision and document flush both finish', async () => {
  const win = windowOwner(),
    shutdown = vi.fn(async () => {}),
    failed = vi.fn(),
    guard = lifecycle.createSessionEndQuitGuard(shutdown, failed),
    first = { preventDefault: vi.fn() },
    repeat = { preventDefault: vi.fn() }
  guard.beforeQuit(first)
  guard.beforeQuit(repeat)
  expect(first.preventDefault).toHaveBeenCalledOnce()
  expect(repeat.preventDefault).toHaveBeenCalledOnce()
  const request = win.webContents.send.mock.calls[0][1]
  lifecycle.resolveRendererSessionEnd(win as unknown as BrowserWindow, { requestId: request.requestId, decision: 'deny' })
  await vi.waitFor(() => expect(failed).toHaveBeenCalledOnce())
  expect(guard.authorized()).toBe(false)
  expect(shutdown).not.toHaveBeenCalled()
  guard.beforeQuit({ preventDefault() {} })
  const second = win.webContents.send.mock.calls.at(-1)![1]
  lifecycle.resolveRendererSessionEnd(win as unknown as BrowserWindow, { requestId: second.requestId, decision: 'allow' })
  await vi.waitFor(() => expect(win.webContents.send).toHaveBeenCalledWith('event:app:flush', { requestId: expect.any(String) }))
  expect(guard.authorized()).toBe(false)
  expect(shutdown).not.toHaveBeenCalled()
  lifecycle.resolveFlush(win as unknown as BrowserWindow, win.webContents.send.mock.calls.at(-1)![1].requestId, 'saved')
  await vi.waitFor(() => expect(shutdown).toHaveBeenCalledOnce())
  const approved = { preventDefault: vi.fn() }
  guard.beforeQuit(approved)
  expect(approved.preventDefault).not.toHaveBeenCalled()
  expect(guard.authorized()).toBe(true)
})
it('preserves an already resident renderer and never closes a visible main window after an explicit session denial', async () => {
  const win = Object.assign(windowOwner(), { close: vi.fn() })
  lifecycle.guardRendererWindowClose(win as unknown as BrowserWindow, () => false)
  win.emit('close', { defaultPrevented: true, preventDefault: vi.fn() })
  expect(win.webContents.send).not.toHaveBeenCalled()
  const event = { defaultPrevented: false, preventDefault: vi.fn() }
  win.emit('close', event)
  expect(event.preventDefault).toHaveBeenCalledOnce()
  const request = win.webContents.send.mock.calls[0][1]
  lifecycle.resolveRendererSessionEnd(win as unknown as BrowserWindow, { requestId: request.requestId, decision: 'deny' })
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  expect(win.close).not.toHaveBeenCalled()
})
