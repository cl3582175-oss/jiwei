import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { setTimeout as delay } from 'timers/promises'
import type { ChildProcess } from 'child_process'
import type { RuntimeInstallation } from '../llamaRuntime'

const fixture = vi.hoisted(() => ({ root: '', mode: 'auto' as 'auto' | 'cpu' }))
vi.mock('electron', () => ({ app: { getPath: () => fixture.root } }))
vi.mock('electron-log/main', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('../../settings', () => ({ getSettings: () => ({ ai: { localCompute: fixture.mode } }) }))
vi.mock('../llamaRuntime', () => ({ runtimeManager: {} }))
import { gpuFailure, markGpuFailure, updateAccel } from '../accel'
import { LlamaServer, type RuntimeOwner } from '../llamaServer'

let servers: LlamaServer[]
let owner: RuntimeOwner
let leased: number
const script = resolve('src/main/services/ai/__tests__/fixtures/llama-server.mjs')
beforeEach(() => {
  fixture.root = mkdtempSync(join(tmpdir(), 'jiwei-llama-process-'))
  fixture.mode = 'auto'
  servers = []
  leased = 0
  const runtime: RuntimeInstallation = { binary: process.execPath, directory: fixture.root, variant: 'metal', legacy: false }
  owner = {
    ensure: async () => runtime,
    retain: () => {
      leased++
    },
    release: async () => {
      leased--
    },
    markHealthy: async () => undefined,
    fallback: async () => null,
    prepareVulkan: async () => undefined,
    onInstalled: () => () => undefined
  }
})
afterEach(async () => {
  await Promise.all(servers.map((server) => server.stop()))
  expect(leased).toBe(0)
  rmSync(fixture.root, { recursive: true, force: true })
})
function server(failure = 'none', extra: string[] = []) {
  const instance = new LlamaServer(
    {
      service: 'embedding',
      args: () => [script, '--fixture-failure', failure, '--fixture-trace', join(fixture.root, 'trace'), '-c', '32768', ...extra],
      healthTimeoutMs: 500
    },
    owner
  )
  servers.push(instance)
  return instance
}
type Response = { cpu: boolean; args: string[]; pid: number; fixture: true }
const request = async (url: string): Promise<Response> => (await fetch(`${url}/args`)).json()
function starts(): { args: string[]; pid: number }[] {
  return readFileSync(join(fixture.root, 'trace'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
}

it('enables b11491 device and offload diagnostics for actual settings status', async () => {
  const result = await server().run(request)
  expect(result.args.slice(result.args.indexOf('-lv'), result.args.indexOf('-lv') + 2)).toEqual(['-lv', '4'])
})

it('delivers startup bytes through the child pipe and closes it without adding the bytes to argv', async () => {
  const value = 'synthetic startup value\n'
  const options = {
    service: 'embedding' as const,
    healthTimeoutMs: 2000,
    recover: false,
    args: () => [
      script,
      '--fixture-trace',
      join(fixture.root, 'trace'),
      '--fixture-startup-sha256',
      createHash('sha256').update(value).digest('hex')
    ],
    startupStdin: Buffer.from(value)
  }
  const instance = new LlamaServer(options, owner)
  servers.push(instance)
  const result = await instance.run(request)
  expect(result.fixture).toBe(true)
  expect(starts()).toHaveLength(1)
  expect(JSON.stringify(result.args)).not.toContain(value.trim())
})

it('passes explicit auto fit arguments through the real spawn/HTTP path and preserves context', async () => {
  const instance = server()
  const result = await instance.run(request)
  expect(result.cpu).toBe(false)
  expect(result.args).toContain('--fit-target')
  expect(result.args[result.args.indexOf('-c') + 1]).toBe('32768')
  expect(instance.snapshot()).toMatchObject({
    state: 'running',
    backend: 'metal',
    device: 'Fixture GPU',
    offloadedLayers: 25,
    totalLayers: 25
  })
})
it('single-flights concurrent model starts and leases the runtime per process', async () => {
  const instance = server()
  const [a, b] = await Promise.all([instance.run(request), instance.run(request)])
  expect(a.pid).toBe(b.pid)
  expect(starts()).toHaveLength(1)
  expect(leased).toBe(1)
})
it('refuses a missing installed runtime without calling the installer from a protected source request', async () => {
  Object.assign(owner, { current: async () => null })
  owner.ensure = async () => {
    throw new Error('UNEXPECTED_RUNTIME_INSTALL')
  }
  await expect(server().run(request, undefined, { runtimePolicy: 'installed-only' })).rejects.toThrow('LOCAL_RUNTIME_NOT_INSTALLED')
  expect(existsSync(join(fixture.root, 'trace'))).toBe(false)
  expect(leased).toBe(0)
})
it('runs an installed-only request through the real process without invoking runtime repair or download', async () => {
  const runtime = await owner.ensure()
  Object.assign(owner, { current: async () => runtime })
  owner.ensure = async () => {
    throw new Error('UNEXPECTED_RUNTIME_INSTALL')
  }
  const result = await server().run(request, undefined, { runtimePolicy: 'installed-only' })
  expect(result.fixture).toBe(true)
  expect(starts()).toHaveLength(1)
  expect(leased).toBe(1)
})
it('does not start a cold process under a warm-only installed-runtime request', async () => {
  const instance = server()
  await expect(instance.run(request, undefined, { runtimePolicy: 'installed-only', requireRunning: true })).rejects.toThrow(
    'LOCAL_RUNTIME_NOT_RUNNING'
  )
  expect(existsSync(join(fixture.root, 'trace'))).toBe(false)
  expect(leased).toBe(0)
})
it('does not silently recover an installed-only source request onto a different compute profile', async () => {
  const runtime = await owner.ensure()
  Object.assign(owner, { current: async () => runtime })
  const instance = server('launch')
  await expect(instance.run(request, undefined, { runtimePolicy: 'installed-only' })).rejects.toThrow()
  expect(starts()).toHaveLength(1)
  expect(leased).toBe(0)
})
it('rechecks source authority after installed-runtime selection before creating a model process', async () => {
  const runtime = await owner.ensure()
  let allowed = true
  Object.assign(owner, {
    current: async () => {
      allowed = false
      return runtime
    }
  })
  await expect(
    server().run(request, undefined, {
      runtimePolicy: 'installed-only',
      assertCurrent() {
        if (!allowed) throw new Error('SOURCE_UNAUTHORIZED')
      }
    })
  ).rejects.toThrow('SOURCE_UNAUTHORIZED')
  expect(existsSync(join(fixture.root, 'trace'))).toBe(false)
  expect(leased).toBe(0)
})
it('rechecks source authority after async model attestation and before the actual spawn', async () => {
  const runtime = await owner.ensure()
  let allowed = true
  Object.assign(owner, { current: async () => runtime })
  const instance = new LlamaServer(
    {
      service: 'embedding',
      args: () => [script, '--fixture-trace', join(fixture.root, 'trace')],
      healthTimeoutMs: 500,
      beforeSpawn: async () => {
        await Promise.resolve()
        allowed = false
      }
    },
    owner
  )
  servers.push(instance)
  await expect(
    instance.run(request, undefined, {
      runtimePolicy: 'installed-only',
      assertCurrent() {
        if (!allowed) throw new Error('SOURCE_UNAUTHORIZED')
      }
    })
  ).rejects.toThrow('SOURCE_UNAUTHORIZED')
  expect(existsSync(join(fixture.root, 'trace'))).toBe(false)
  expect(leased).toBe(0)
})
it('GPU initialization failure retries once on CPU and persists the recovery reason', async () => {
  const instance = server('launch')
  expect((await instance.run(request)).cpu).toBe(true)
  expect(starts()).toHaveLength(2)
  expect(gpuFailure('metal', 'embedding')).toMatch(/fixture GPU initialization failure/)
  expect(instance.snapshot()).toMatchObject({ state: 'running', mode: 'cpu', backend: 'cpu', offloadedLayers: 0 })
})
it('GPU health timeout terminates the old process and retries CPU once', async () => {
  const instance = server('health')
  expect((await instance.run(request)).cpu).toBe(true)
  expect(starts()).toHaveLength(2)
  expect(gpuFailure('metal', 'embedding')).toMatch(/超时/)
  expect(instance.isRunning()).toBe(true)
})
it('a running GPU process crash retries the request on CPU before returning its result', async () => {
  const instance = server('crash')
  const result = await instance.run(async (url) => (await fetch(`${url}/crash`)).json() as Promise<Response>)
  expect(result.cpu).toBe(true)
  expect(starts()).toHaveLength(2)
})

it('new requests join an ongoing crash recovery instead of leaking a second CPU process', async () => {
  let releaseGpu: () => void = () => undefined,
    enteredRelease: () => void = () => undefined
  const gate = new Promise<void>((resolve) => {
    releaseGpu = resolve
  })
  const entered = new Promise<void>((resolve) => {
    enteredRelease = resolve
  })
  const release = owner.release
  let first = true
  owner.release = async (runtime) => {
    if (first) {
      first = false
      enteredRelease()
      await gate
    }
    await release(runtime)
  }
  const children: ChildProcess[] = []
  const instance = new LlamaServer(
    {
      service: 'embedding',
      healthTimeoutMs: 500,
      args: () => [script, '--fixture-failure', 'crash', '--fixture-trace', join(fixture.root, 'trace')],
      onSpawn: (child) => {
        children.push(child)
      }
    },
    owner
  )
  servers.push(instance)
  const outcomes: Promise<unknown>[] = []
  try {
    await instance.run(request)
    const recovering = instance.run(async (url) => (await fetch(`${url}/crash`)).json() as Promise<Response>)
    outcomes.push(recovering)
    await entered
    const arriving = instance.run(request)
    outcomes.push(arriving)
    // Widen the real async release boundary, as filesystem cleanup can do in production.
    await delay(100)
    releaseGpu()
    const [a, b] = await Promise.all([recovering, arriving])
    expect(a.pid).toBe(b.pid)
    expect(starts()).toHaveLength(2)
    expect(leased).toBe(1)
    await instance.stop()
    expect(leased).toBe(0)
    expect(children.every((child) => child.exitCode !== null || child.signalCode !== null)).toBe(true)
  } finally {
    releaseGpu()
    await Promise.allSettled(outcomes)
    await Promise.all(
      children.map(
        (child) =>
          new Promise<void>((resolve) => {
            if (child.exitCode !== null || child.signalCode !== null) return resolve()
            child.once('close', () => resolve())
            child.kill('SIGKILL')
          })
      )
    )
  }
})

it('an idle GPU crash is also persisted so the next task does not silently relaunch the failed GPU', async () => {
  const instance = server('crash')
  let base = ''
  await instance.run((url) => {
    base = url
    return request(url)
  })
  await fetch(`${base}/crash`).catch(() => undefined)
  for (let i = 0; i < 50 && !gpuFailure('metal', 'embedding'); i++) await delay(5)
  expect(gpuFailure('metal', 'embedding')).not.toBeNull()
  expect((await instance.run(request)).cpu).toBe(true)
})
it('propagates CPU failure without an unbounded restart loop', async () => {
  const instance = server('both')
  await expect(instance.run(request)).rejects.toThrow(/fixture GPU initialization failure/)
  expect(starts()).toHaveLength(2)
  expect(instance.isRunning()).toBe(false)
})
it('does not poison GPU health when the user cancels a live request', async () => {
  const instance = server()
  await instance.run(request)
  const abort = new AbortController()
  const pending = instance.run((url) => fetch(`${url}/slow`, { signal: abort.signal }), abort.signal)
  abort.abort(new Error('user cancelled'))
  await expect(pending).rejects.toThrow(/cancelled/)
  expect(gpuFailure('metal', 'embedding')).toBeNull()
  expect(instance.isRunning()).toBe(true)
})

it('explicit service shutdown never resurrects a process or records a GPU fault', async () => {
  const waiting = join(fixture.root, 'waiting')
  const instance = server('none', ['--fixture-waiting', waiting])
  let settled = false
  const outcome = instance
    .run((url) => fetch(`${url}/wait`))
    .then(
      () => null,
      (error: unknown) => error
    )
    .finally(() => {
      settled = true
    })
  for (let i = 0; i < 100 && !existsSync(waiting); i++) await delay(5)
  expect(existsSync(waiting)).toBe(true)
  await instance.stop()
  for (let i = 0; i < 50 && !settled && starts().length < 2; i++) await delay(5)
  expect(starts()).toHaveLength(1)
  expect(await outcome).toBeInstanceOf(Error)
  expect(instance.isRunning()).toBe(false)
  expect(gpuFailure('metal', 'embedding')).toBeNull()
})
it('switching settings preserves an in-flight request and queues new work until CPU is ready', async () => {
  const waiting = join(fixture.root, 'waiting')
  const instance = server('none', ['--fixture-waiting', waiting])
  let oldUrl = ''
  const active = instance.run(async (url) => {
    oldUrl = url
    return (await fetch(`${url}/wait`)).json() as Promise<Response>
  })
  for (let i = 0; i < 100 && !existsSync(waiting); i++) await delay(10)
  expect(existsSync(waiting)).toBe(true)
  fixture.mode = 'cpu'
  instance.invalidate()
  expect(instance.snapshot().pendingRestart).toBe(true)
  let settled = false
  const next = instance.run(request).then((r) => {
    settled = true
    return r
  })
  await delay(30)
  expect(settled).toBe(false)
  await fetch(`${oldUrl}/release`)
  expect((await active).cpu).toBe(false)
  expect((await next).cpu).toBe(true)
  expect(instance.snapshot().pendingRestart).toBe(false)
})
it('only-CPU starts on CPU directly without ever launching a GPU process', async () => {
  fixture.mode = 'cpu'
  const instance = server('launch')
  expect((await instance.run(request)).cpu).toBe(true)
  expect(starts()).toHaveLength(1)
})

it.each(['preference', 'health'] as const)(
  'a broken CUDA executable in CPU mode still uses an installed CPU package (%s)',
  async (reason) => {
    fixture.mode = reason === 'preference' ? 'cpu' : 'auto'
    if (reason === 'health') markGpuFailure('cuda13', 'embedding', 'previous GPU error')
    const broken: RuntimeInstallation = {
      binary: join(fixture.root, 'missing-cuda-server'),
      directory: join(fixture.root, 'cuda'),
      variant: 'cuda13',
      legacy: false
    }
    const installed: RuntimeInstallation = {
      binary: process.execPath,
      directory: join(fixture.root, 'legacy'),
      variant: 'cpu',
      legacy: true
    }
    owner.ensure = async () => broken
    owner.fallback = vi.fn(async () => installed)
    const instance = server()
    expect((await instance.run(request)).cpu).toBe(true)
    expect(owner.fallback).toHaveBeenCalledOnce()
    expect(instance.snapshot().variant).toBe('cpu')
    expect(gpuFailure('cuda13', 'embedding')).toMatch(/ENOENT/)
    expect(leased).toBe(1)
  }
)

it('CPU package fallback is bounded and reports both failed executable errors', async () => {
  fixture.mode = 'cpu'
  owner.ensure = async () => ({
    binary: join(fixture.root, 'missing-cuda-server'),
    directory: fixture.root,
    variant: 'cuda13',
    legacy: false
  })
  owner.fallback = vi.fn(async (): Promise<RuntimeInstallation> => ({
    binary: join(fixture.root, 'missing-cpu-server'),
    directory: join(fixture.root, 'cpu'),
    variant: 'cpu',
    legacy: true
  }))
  const error = await server()
    .run(request)
    .catch((error: unknown) => error)
  expect(error).toBeInstanceOf(AggregateError)
  expect((error as AggregateError).errors).toHaveLength(2)
  expect(String(error)).toContain('missing-cuda-server')
  expect(String(error)).toContain('missing-cpu-server')
  expect(owner.fallback).toHaveBeenCalledOnce()
  expect(leased).toBe(0)
})

it('a recorded slower-GPU benchmark takes effect on the next actual request', async () => {
  const instance = server()
  expect((await instance.run(request)).cpu).toBe(false)
  updateAccel((s) => {
    s.benchmarks['b11491:metal'] = { gpuMs: 10, cpuMs: 2, useCpu: true }
  })
  expect((await instance.run(request)).cpu).toBe(true)
  expect(starts()).toHaveLength(2)
})

it('a completed background upgrade during initial model loading does not turn installation into a failure', async () => {
  let installed: ((runtime: RuntimeInstallation) => void) | null = null
  owner.onInstalled = (listener) => {
    installed = listener
    return () => undefined
  }
  const instance = server('none', ['--fixture-health-delay', '200'])
  const outcome = instance.start().then(
    () => null,
    (error: unknown) => error
  )
  for (let i = 0; i < 100 && !existsSync(join(fixture.root, 'trace')); i++) await delay(5)
  expect(existsSync(join(fixture.root, 'trace'))).toBe(true)
  installed!({ binary: process.execPath, directory: join(fixture.root, 'replacement'), variant: 'metal', legacy: false })
  expect(await outcome).toBeNull()
  expect(gpuFailure('metal', 'embedding')).toBeNull()
})

it('cancels an asynchronous artifact attestation before spawning or leasing a process', async () => {
  let attest!: () => void
  let entered!: () => void
  const entering = new Promise<void>((resolve) => {
    entered = resolve
  })
  const attesting = new Promise<void>((resolve) => {
    attest = resolve
  })
  const instance = new LlamaServer(
    {
      service: 'embedding',
      args: () => [script],
      healthTimeoutMs: 500,
      recover: false,
      beforeSpawn: async () => {
        entered()
        await attesting
      }
    },
    owner
  )
  servers.push(instance)
  const starting = instance.start()
  const rejected = expect(starting).rejects.toThrow('本地模型服务已停止')
  await entering
  const stopping = instance.stop()
  attest()
  await rejected
  await stopping
  expect(leased).toBe(0)
  expect(instance.isRunning()).toBe(false)
})
