import { expect, it } from 'vitest'
import { fork, type ChildProcess, type Serializable } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { VaultReadPool } from '../vaultReadPool'
import type { VaultReadRequest } from '../vaultReadProtocol'
it('counts timed-out but still-live real processes against the two-slot bound and drops their late results', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jiwei-read-pool-'))
  const entry = join(dir, 'blocked.cjs')
  writeFileSync(
    entry,
    "process.on('message', () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5500); process.send({ok:true,data:{vaultId:'late',rows:[],issues:[],stamp:'late'}},()=>process.exit(0)); });"
  )
  const children: ChildProcess[] = [],
    exits: Promise<void>[] = []
  let live = 0,
    maximum = 0,
    killRequests = 0
  const pool = new VaultReadPool(() => {
    const child = fork(entry, [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
    children.push(child)
    live++
    maximum = Math.max(maximum, live)
    exits.push(
      new Promise((resolve) =>
        child.once('exit', () => {
          live--
          resolve()
        })
      )
    )
    return {
      postMessage: (message: VaultReadRequest) => child.send(message as unknown as Serializable),
      // Simulate an OS kill refusal while the real child keeps running. No fake read success.
      kill: () => {
        killRequests++
        return false
      },
      on: child.on.bind(child)
    }
  })
  const request = { configFile: 'unused', registryDigest: 'unused', vaultId: 'blocked', filters: {} }
  try {
    const result = await Promise.all([pool.read(request), pool.read(request), pool.read(request), pool.read(request)])
    expect(result).toEqual([
      { ok: false, reasonCode: 'READ_TIMEOUT' },
      { ok: false, reasonCode: 'READ_TIMEOUT' },
      { ok: false, reasonCode: 'READ_QUEUE_EXPIRED' },
      { ok: false, reasonCode: 'READ_QUEUE_EXPIRED' }
    ])
    expect(killRequests).toBe(2)
    expect(maximum).toBe(2)
    expect(children).toHaveLength(2)
    expect(live).toBe(2)
    await Promise.all(exits)
    expect(live).toBe(0)
    expect(result.every((r) => !r.ok)).toBe(true)
  } finally {
    pool.cancelAll()
    for (const child of children) if (child.exitCode === null) child.kill('SIGKILL')
    await Promise.all(exits)
    rmSync(dir, { recursive: true, force: true })
  }
}, 10_000)
it('aborts queued and active reads without admitting a third process before a refused kill exits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jiwei-read-abort-')),
    entry = join(dir, 'held.cjs')
  writeFileSync(entry, "process.on('message',()=>{setTimeout(()=>process.send({ok:false,reasonCode:'LATE'},()=>process.exit(0)),400))})")
  const children: ChildProcess[] = [],
    exits: Promise<void>[] = []
  let kills = 0
  const pool = new VaultReadPool(() => {
    const child = fork(entry, [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
    children.push(child)
    exits.push(new Promise((resolve) => child.once('exit', () => resolve())))
    return {
      postMessage: (message: VaultReadRequest) => child.send(message as unknown as Serializable),
      kill: () => {
        kills++
        return false
      },
      on: child.on.bind(child)
    }
  })
  const request = { configFile: 'unused', registryDigest: 'unused', vaultId: 'held', filters: {} },
    aborts = [new AbortController(), new AbortController(), new AbortController()]
  try {
    const pending = aborts.map((abort) => pool.read(request, abort.signal))
    aborts.forEach((abort) => abort.abort())
    expect(await Promise.all(pending)).toEqual(aborts.map(() => ({ ok: false, reasonCode: 'CANCELED' })))
    expect(children).toHaveLength(2)
    expect(kills).toBe(2)
    const next = pool.read(request)
    expect(children).toHaveLength(2)
    await next
    expect(children).toHaveLength(3)
    await Promise.all(exits)
  } finally {
    pool.cancelAll()
    for (const child of children) if (child.exitCode === null) child.kill('SIGKILL')
    await Promise.all(exits)
    rmSync(dir, { recursive: true, force: true })
  }
})
