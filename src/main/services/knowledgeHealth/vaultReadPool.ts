import type { VaultReadRequest, VaultReadReply } from './vaultReadProtocol'
/** Narrow transport adapter shared by the Electron utility process and backend process tests. */
export interface VaultReadProcess {
  postMessage(message: VaultReadRequest): void
  kill(): boolean
  on(event: 'message', listener: (message: VaultReadReply) => void): unknown
  on(event: 'exit', listener: (code: number) => void): unknown
}
type Pending = {
  request: VaultReadRequest
  resolve: (reply: VaultReadReply) => void
  timer: ReturnType<typeof setTimeout>
  done: boolean
  child?: VaultReadProcess
  stopAbort?: () => void
}
export class VaultReadPool {
  private readonly live = new Set<Pending>()
  private readonly queue: Pending[] = []
  constructor(private readonly spawn: () => VaultReadProcess) {}
  read(request: VaultReadRequest, signal?: AbortSignal): Promise<VaultReadReply> {
    if (signal?.aborted) return Promise.resolve({ ok: false, reasonCode: 'CANCELED' })
    request = { ...request, deadline: request.deadline ?? performance.now() + 5000 }
    if (request.deadline !== undefined && request.deadline <= performance.now())
      return Promise.resolve({ ok: false, reasonCode: 'READ_TIMEOUT' })
    if (this.queue.length >= 128) return Promise.resolve({ ok: false, reasonCode: 'READ_QUEUE_EXPIRED' })
    return new Promise((resolve) => {
      const pending: Pending = {
        request,
        resolve,
        done: false,
        timer: setTimeout(
          () => {
            this.finish(pending, { ok: false, reasonCode: 'READ_QUEUE_EXPIRED' })
            const index = this.queue.indexOf(pending)
            if (index >= 0) this.queue.splice(index, 1)
          },
          Math.min(5000, Math.max(1, (request.deadline ?? performance.now() + 5000) - performance.now()))
        )
      }
      if (signal) {
        const abort = () => {
          this.finish(pending, { ok: false, reasonCode: 'CANCELED' })
          const index = this.queue.indexOf(pending)
          if (index >= 0) this.queue.splice(index, 1)
          try {
            pending.child?.kill()
          } catch {
            /* Live child owns its slot until exit. */
          }
        }
        signal.addEventListener('abort', abort, { once: true })
        pending.stopAbort = () => signal.removeEventListener('abort', abort)
      }
      this.queue.push(pending)
      this.pump()
    })
  }
  /** Active database owner invalidation/app shutdown owns every queued and live child. */
  cancelAll(): void {
    for (const pending of this.queue.splice(0)) this.finish(pending, { ok: false, reasonCode: 'STALE_INPUT' })
    for (const pending of this.live) {
      this.finish(pending, { ok: false, reasonCode: 'STALE_INPUT' })
      try {
        pending.child?.kill()
      } catch {
        /* The still-live process retains its slot. */
      }
    }
  }
  private finish(pending: Pending, reply: VaultReadReply): void {
    if (pending.done) return
    pending.done = true
    pending.stopAbort?.()
    clearTimeout(pending.timer)
    pending.resolve(reply)
  }
  private pump(): void {
    while (this.live.size < 2 && this.queue.length) {
      const pending = this.queue.shift()!
      if (pending.done) continue
      if (pending.request.deadline! <= performance.now()) {
        this.finish(pending, { ok: false, reasonCode: 'READ_QUEUE_EXPIRED' })
        continue
      }
      clearTimeout(pending.timer)
      this.live.add(pending)
      pending.timer = setTimeout(
        () => {
          this.finish(pending, { ok: false, reasonCode: 'READ_TIMEOUT' })
          // Never release this concurrency slot until the process really exits.
          try {
            pending.child?.kill()
          } catch {
            /* The still-live process retains its slot. */
          }
        },
        Math.min(5000, Math.max(1, (pending.request.deadline ?? performance.now() + 5000) - performance.now()))
      )
      try {
        const child = this.spawn()
        pending.child = child
        let reply: VaultReadReply | undefined
        child.on('message', (message) => {
          if (!pending.done) reply = message
        })
        child.on('exit', (code) => {
          this.live.delete(pending)
          this.finish(pending, code === 0 && reply ? reply : { ok: false, reasonCode: 'VAULT_UNAVAILABLE' })
          this.pump()
        })
        child.postMessage(pending.request)
      } catch {
        this.finish(pending, { ok: false, reasonCode: 'VAULT_UNAVAILABLE' })
        if (pending.child) {
          try {
            pending.child.kill()
          } catch {
            /* Retain until exit. */
          }
        } else {
          this.live.delete(pending)
          this.pump()
        }
      }
    }
  }
}
