import { BrowserWindow } from 'electron'
import log from 'electron-log/main'
import type { JiweiEvents } from '@shared/types'

type MainListener = (payload?: unknown) => void
const subscribers = new Map<keyof JiweiEvents, Set<MainListener>>()

/** 服务订阅已有业务通知，避免学习档案反向依赖浏览器，也覆盖静默批处理末尾的统一广播。 */
export function onMainEvent<K extends keyof JiweiEvents>(event: K, listener: (payload?: JiweiEvents[K]) => void): () => void {
  const listeners = subscribers.get(event) ?? new Set<MainListener>()
  const registered = listener as MainListener
  listeners.add(registered)
  subscribers.set(event, listeners)
  return () => {
    listeners.delete(registered)
    if (!listeners.size) subscribers.delete(event)
  }
}

/** 向所有窗口广播事件 */
export function emit<K extends keyof JiweiEvents>(event: K, payload?: JiweiEvents[K]): void {
  for (const listener of [...(subscribers.get(event) ?? [])]) {
    try {
      listener(payload)
    } catch (error) {
      // 刷新订阅者失败不能把已经持久化的操作报告成失败，也不能截断其他窗口的状态通知。
      log.warn('[events] listener failed', event, error)
    }
  }
  emitToWindows(event, payload)
}

export function emitToWindows<K extends keyof JiweiEvents>(event: K, payload?: JiweiEvents[K]): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send(`event:${event}`, payload)
  }
}
