import type { BrowserWindow } from 'electron'
import { getMainWindow } from './mainWindow'
import { randomUUID } from 'node:crypto'
import { SessionEndReceiptSchema, type SessionEndRequest, type SessionEndReceipt } from '@shared/sessionEnd'

// 退出 / 重启前让渲染进程把未写入的编辑立即推送到主进程。

let waiters: (() => void)[] = []

/** 渲染进程调用 app.flushDone() 时触发 */
export function resolveFlush(win: BrowserWindow | null): void {
  if (!win || win !== getMainWindow()) return
  const w = waiters
  waiters = []
  w.forEach((fn) => fn())
}

export function requestRendererFlush(timeoutMs = 1500): Promise<void> {
  const main = getMainWindow()
  const wins = main ? [main] : []
  if (wins.length === 0) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs)
    waiters.push(() => {
      clearTimeout(timer)
      resolve()
    })
    for (const w of wins) w.webContents.send('event:app:flush')
  })
}

type SessionEnd = { win: BrowserWindow; requestId: string; waiting: boolean; finish(error?: Error): void; acknowledge(): void }
let sessionEnd: SessionEnd | null = null

/** Separate from document flush: only this exact registered-window receipt can
 * authorize an operation that destroys the renderer's manual-draft session. */
export function requestRendererSessionEnd(reason: SessionEndRequest['reason']): Promise<void> {
  const win = getMainWindow()
  if (!win) return Promise.resolve()
  if (sessionEnd) return Promise.reject(new Error('SESSION_END_IN_PROGRESS'))
  return new Promise((resolve, reject) => {
    const requestId = randomUUID(),
      closed = () => pending.finish(new Error('SESSION_END_CANCELED')),
      timer = setTimeout(() => pending.finish(new Error('SESSION_END_UNANSWERED')), 3000),
      pending: SessionEnd = {
        win,
        requestId,
        waiting: true,
        acknowledge() {
          clearTimeout(timer)
        },
        finish(error) {
          if (!pending.waiting) return
          pending.waiting = false
          clearTimeout(timer)
          win.removeListener('closed', closed)
          if (sessionEnd === pending) sessionEnd = null
          if (error) reject(error)
          else resolve()
        }
      }
    sessionEnd = pending
    win.once('closed', closed)
    try {
      win.webContents.send('event:app:session-end', { requestId, reason } satisfies SessionEndRequest)
    } catch {
      pending.finish(new Error('SESSION_END_UNANSWERED'))
    }
  })
}
export function createSessionEndQuitGuard(shutdown: () => Promise<void>, failed: (error: unknown) => void = () => {}) {
  let phase: 'idle' | 'waiting' | 'approved' = 'idle'
  return {
    authorized: () => phase === 'approved',
    beforeQuit(event: { preventDefault(): void }) {
      if (phase === 'approved') return
      event.preventDefault()
      if (phase === 'waiting') return
      phase = 'waiting'
      void requestRendererSessionEnd('quit')
        .then(() => requestRendererFlush())
        .then(async () => {
          phase = 'approved'
          await shutdown()
        })
        .catch((error) => {
          if (phase !== 'approved') phase = 'idle'
          failed(error)
        })
    }
  }
}
/** Residency may already prevent a close to keep the renderer alive. Otherwise
 * destroying the window has the same manual-session loss as quitting. */
export function guardRendererWindowClose(win: BrowserWindow, authorized: () => boolean): void {
  let approved = false,
    waiting = false
  win.on('close', (event) => {
    if (event.defaultPrevented || approved || authorized()) return
    event.preventDefault()
    if (waiting) return
    waiting = true
    void requestRendererSessionEnd('window_close')
      .then(() => requestRendererFlush())
      .then(() => {
        if (win.isDestroyed()) return
        approved = true
        win.close()
      })
      .catch(() => {})
      .finally(() => {
        waiting = false
      })
  })
}
export function resolveRendererSessionEnd(win: BrowserWindow | null, raw: SessionEndReceipt): void {
  const parsed = SessionEndReceiptSchema.safeParse(raw),
    pending = sessionEnd
  if (!parsed.success || !pending || win !== pending.win || win !== getMainWindow() || parsed.data.requestId !== pending.requestId) return
  if (parsed.data.decision === 'pending' || parsed.data.decision === 'review') {
    pending.acknowledge()
    if (parsed.data.decision === 'review') {
      if (win.isMinimized()) win.restore()
      win.show()
      win.focus()
    }
  } else pending.finish(parsed.data.decision === 'deny' ? new Error('SESSION_END_CANCELED') : undefined)
}
