import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { v7 as uuidv7 } from 'uuid'
import type { JobContext } from '../../jobs'
import type { DocumentRuntimeLease, DocumentRuntimeStore } from '../documentRuntime'
import type { OpenedRepresentationVault } from '../../ai/representationStore'
import type { DocumentBinding, DocumentOperation } from '../documentProtocol'
import { DocumentBindingSchema } from '../documentProtocol'

const f = vi.hoisted(() => ({
  engine: 'docling',
  fault: '',
  hold: false,
  cpu: 1,
  rss: 1024 * 1024,
  request: null as Record<string, unknown> | null,
  environment: null as NodeJS.ProcessEnv | null,
  proof: null as unknown,
  recipe: null as unknown,
  ps: '1024 00:01.00',
  close: null as ((code: number | null, signal: NodeJS.Signals | null) => void) | null,
  closed: false,
  spawns: 0
}))
vi.mock('../../knowledgeHealth/jobInput', () => ({
  parserGuardProjects: () => false,
  assertParserJobInput: () => {},
  readParserRecipeSelection: (_guard: unknown, _connection: unknown, _vaultId: string, _execution: unknown, selector: string) => ({
    selector,
    recipe: f.recipe
  })
}))
vi.mock('electron', () => ({ app: { getPath: () => tmpdir(), getAppPath: () => process.cwd(), isPackaged: false } }))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>()
  const { EventEmitter } = await import('node:events')
  const { promisify } = await import('node:util')
  const execFile = vi.fn()
  Object.defineProperty(execFile, promisify.custom, { value: async () => ({ stdout: f.ps, stderr: '' }) })
  return {
    ...actual,
    execFile,
    spawn: (_executable: string, _argv: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => {
      f.spawns++
      f.environment = options.env
      const child = new EventEmitter() as import('node:events').EventEmitter & {
        pid: number
        stdout: import('node:events').EventEmitter
        stderr: import('node:events').EventEmitter
        stdin: import('node:events').EventEmitter & { end(value: unknown): unknown }
        kill(): boolean
      }
      child.pid = 987654321
      child.stdout = new EventEmitter()
      child.stderr = new EventEmitter()
      f.close = (code, signal) => {
        if (!f.closed) {
          f.closed = true
          child.emit('close', code, signal)
        }
      }
      child.kill = () => {
        queueMicrotask(() => f.close?.(null, 'SIGKILL'))
        return true
      }
      child.stdin = Object.assign(new EventEmitter(), {
        end(value: unknown) {
          const request = JSON.parse(String(value)) as Record<string, unknown>
          f.request = request
          queueMicrotask(() => {
            void (async () => {
              const send = (message: unknown) => child.stdout.emit('data', Buffer.from(JSON.stringify(message) + '\n'))
              const common = {
                protocol: request.protocol,
                requestId: request.requestId,
                profileHash: request.profileHash,
                inventoryHash: request.inventoryHash,
                operation: request.operation
              }
              const phase = (name: string, index: number) => ({
                type: 'phase',
                protocol: request.protocol,
                requestId: request.requestId,
                operation: request.operation,
                phase: name,
                cpuSeconds: (index + 1) / 10,
                elapsedMs: index + 1,
                maxRSSBytes: (index + 1) * 1024
              })
              if (f.fault === 'premature') send(phase('IMPORT', 0))
              send({
                ...common,
                type: 'hello',
                ...(f.engine === 'docling' ? { python: '3.12.13' } : { runtime: 'electron-44.7.0' }),
                denials: [
                  'input_write',
                  'runtime_write',
                  f.engine === 'docling' ? 'model_write' : 'dependency_write',
                  'ungranted_read',
                  'outbound',
                  'loopback'
                ]
              })
              const phases =
                f.engine !== 'docling'
                  ? []
                  : request.operation === 'syntax'
                    ? ['IMPORT', 'CONFIGURE', 'CONVERT', 'SERIALIZE', 'WRITE']
                    : ['IMPORT', 'CONFIGURE', 'NATIVE_FRAMES', 'CONVERT', 'SERIALIZE', 'COMPRESS', 'WRITE']
              for (const [index, name] of phases.entries()) {
                const event: Record<string, unknown> = phase(name, index)
                if (f.fault === 'forged' && index === 0) event.requestId = '00000000-0000-4000-8000-000000000000'
                if (f.fault === 'extra' && index === 0) event.path = '/PRIVATE_SENTINEL'
                if (f.fault === 'regression' && index === 1) event.cpuSeconds = 0
                send(event)
                if (f.fault === 'duplicate' && index === 0) send(event)
                if (f.hold || f.fault === 'signal') break
              }
              if (f.fault === 'signal') {
                f.close?.(null, 'SIGXCPU')
                return
              }
              if (f.hold || f.closed) return
              const bytes = Buffer.from('{}')
              await writeFile(join(options.cwd, 'artifact.json'), bytes)
              send({
                ...common,
                type: 'result',
                sourceHash: request.sourceHash,
                binding: request.binding,
                artifactHash: createHash('sha256').update(bytes).digest('hex'),
                artifactBytes: bytes.length,
                conversionStatus: 'success',
                cpuSeconds: f.cpu,
                maxRSSBytes: f.rss
              })
              if (f.fault === 'late') send(phase('WRITE', 7))
              f.close?.(0, null)
            })().catch(() => f.close?.(1, null))
          })
          return child.stdin
        }
      })
      return child as unknown as ReturnType<typeof actual.spawn>
    }
  }
})

import { runDocumentStage } from '../doclingWorker'
import { DOCUMENT_PROFILE, NATIVE_DOCUMENT_PROFILE } from '../documentRuntime'
import { JobAttemptObservationSchema } from '../../jobAttemptDiagnostics'

let root: string
let ctx: JobContext
let binding: DocumentBinding
let receipts: Record<string, unknown>[]
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'jiwei-document-observation-'))
  f.engine = 'docling'
  f.fault = ''
  f.hold = false
  f.cpu = 1
  f.rss = 1024 * 1024
  f.request = null
  f.environment = null
  f.closed = false
  f.spawns = 0
  f.close = null
  f.ps = '1024 00:01.00'
  const parserProfileId = uuidv7(),
    recipeId = uuidv7()
  const sourceHash = createHash('sha256').update('original source').digest('hex')
  binding = DocumentBindingSchema.parse({
    revisionId: uuidv7(),
    rootRef: { vaultId: 'vault', entityType: 'source', entityId: 'source' },
    snapshotHash: sourceHash,
    sourceEpoch: 1,
    policyEpoch: 1,
    parserProfileId,
    recipeId,
    embeddingProfileId: null
  })
  f.recipe = { id: recipeId, config: { algorithm: 'document-structure', version: 2, parserProfileId, embeddingProfileId: null } }
  f.proof = {
    original: { root: binding.rootRef, snapshotHash: sourceHash, sourceEpoch: 1 },
    recipe: f.recipe,
    policyEpoch: 1,
    embedding: null
  }
  receipts = []
  ctx = {
    inputGuard: { proof: f.proof } as JobContext['inputGuard'],
    executionLease: {} as JobContext['executionLease'],
    step: async (_key, _source, work) => work(),
    progress: () => {},
    isCanceled: () => false,
    yieldPoint: () => {},
    worker: async () => {
      throw new Error('Unexpected legacy worker')
    },
    observeAttempt(observation) {
      expect(this).toBe(ctx)
      if (f.spawns) expect(f.closed).toBe(true)
      expect(JobAttemptObservationSchema.safeParse(observation).success).toBe(true)
      receipts.push(observation as Record<string, unknown>)
      return true
    }
  }
  vi.spyOn(process, 'kill').mockImplementation(() => {
    queueMicrotask(() => f.close?.(null, 'SIGKILL'))
    return true
  })
})
afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

function run(operation: DocumentOperation = 'docling', budget = 1080) {
  const store = { root, profile: DOCUMENT_PROFILE } as DocumentRuntimeStore
  const nativeStore = { root, profile: NATIVE_DOCUMENT_PROFILE } as DocumentRuntimeStore
  const lease: DocumentRuntimeLease = {
    bundle: root,
    profileHash: 'b'.repeat(64),
    inventoryHash: 'c'.repeat(64),
    selectEngine: async (engine) => {
      f.engine = engine
    },
    bindChild: () => {},
    assertCurrent: async () => {},
    release: async () => {}
  }
  return runDocumentStage(
    { connection: {} } as OpenedRepresentationVault,
    ctx,
    { store, nativeStore, resourcesDir: resolve('resources/parsers/docling') },
    operation,
    operation === 'syntax' ? 'code' : operation === 'native-evidence' ? 'docx' : 'pdf',
    Buffer.from('original source'),
    binding,
    () => {},
    Date.now() + 600000,
    {},
    { cpuSeconds: budget, scratchBytes: 256 * 1024 ** 2 },
    lease,
    operation === 'syntax' ? { sourceExtension: 'py', language: 'python' } : {}
  )
}

it.each(['docling', 'syntax', 'native-evidence'] as const)(
  'starts %s with the fixed environment, rejecting inherited allocator and loader overrides',
  async (operation) => {
    if (operation === 'syntax')
      f.recipe = {
        id: binding.recipeId,
        config: { algorithm: 'code-structure', version: 1, parserProfileId: binding.parserProfileId, embeddingProfileId: null }
      }
    if (operation === 'syntax') (f.proof as { recipe: unknown }).recipe = f.recipe
    vi.stubEnv('MallocLargeCache', '512')
    vi.stubEnv('MallocNanoZone', '0')
    vi.stubEnv('DYLD_INSERT_LIBRARIES', '/PRIVATE_SENTINEL')
    vi.stubEnv('PYTHONPATH', '/PRIVATE_SENTINEL')
    await run(operation)
    const environment = f.environment!
    expect(environment).toEqual({
      ...(operation === 'native-evidence' ? { ELECTRON_RUN_AS_NODE: '1', UV_THREADPOOL_SIZE: '2' } : {}),
      PATH: '/usr/bin:/bin',
      TMPDIR: expect.stringMatching(/\/scratch$/),
      PYTHONDONTWRITEBYTECODE: '1',
      PYTHONNOUSERSITE: '1',
      HF_HUB_OFFLINE: '1',
      TRANSFORMERS_OFFLINE: '1',
      HF_HUB_DISABLE_TELEMETRY: '1',
      HF_HOME: join(environment.TMPDIR!, 'hf'),
      XDG_CACHE_HOME: join(environment.TMPDIR!, 'cache'),
      OMP_NUM_THREADS: '2',
      OPENBLAS_NUM_THREADS: '2',
      TOKENIZERS_PARALLELISM: 'false'
    })
    expect(f.request?.budget).toEqual({ cpuSeconds: 1080, scratchBytes: expect.any(Number) })
    expect(DOCUMENT_PROFILE.limits.rssBytes).toBe(4 * 1024 ** 3)
    expect(DOCUMENT_PROFILE.limits.wallMs).toBe(600000)
  }
)

it('records one completed operation only after actual output/identity verification, preserving ctx ownership', async () => {
  await expect(run()).resolves.toMatchObject({ diagnostics: { cpuSeconds: 1, maxRSSBytes: 1024 * 1024 } })
  expect(receipts).toHaveLength(1)
  expect(receipts[0]).toMatchObject({
    producer: 'document-worker',
    state: 'completed',
    operation: 'docling',
    parentPhase: 'VERIFY',
    lastObservedChildPhase: 'WRITE',
    cpuLimitKind: null,
    cpuSeconds: 1,
    maxRSSBytes: 1024 * 1024,
    exitCode: 0,
    exitSignal: null,
    componentProfileHash: 'b'.repeat(64)
  })
  expect(receipts[0].phaseSamples).toHaveLength(7)
})

it('records exhausted admission budget without inventing child measurements, profile or phase', async () => {
  await expect(run('docling', 0)).rejects.toThrow('DOCUMENT_CPU_LIMIT')
  expect(f.spawns).toBe(0)
  expect(receipts).toEqual([
    {
      producer: 'document-worker',
      state: 'failed',
      operation: 'docling',
      parentPhase: 'ADMISSION',
      lastObservedChildPhase: null,
      phaseSamples: [],
      cpuLimitKind: 'remaining_budget',
      cpuSeconds: null,
      elapsedMs: null,
      maxRSSBytes: null,
      exitCode: null,
      exitSignal: null,
      componentProfileHash: null
    }
  ])
})

it('retains the actual terminal overrun instead of a false protocol failure', async () => {
  f.cpu = 1101.25
  await expect(run()).rejects.toThrow('DOCUMENT_CPU_LIMIT')
  expect(receipts).toHaveLength(1)
  expect(receipts[0]).toMatchObject({
    state: 'failed',
    parentPhase: 'VERIFY',
    cpuLimitKind: 'terminal_validation',
    cpuSeconds: 1101.25,
    maxRSSBytes: 1024 * 1024,
    lastObservedChildPhase: 'WRITE'
  })
})

it('retains genuine terminal RSS above the unchanged 4 GiB limit and rejects it explicitly', async () => {
  f.rss = 4 * 1024 ** 3 + 123
  await expect(run()).rejects.toThrow('DOCUMENT_RSS_LIMIT')
  expect(receipts).toHaveLength(1)
  expect(receipts[0]).toMatchObject({ state: 'failed', parentPhase: 'VERIFY', maxRSSBytes: f.rss, cpuLimitKind: null })
})

it('records an actual OS CPU signal with only the last measured cumulative values', async () => {
  f.fault = 'signal'
  await expect(run()).rejects.toThrow('DOCUMENT_CPU_LIMIT')
  expect(receipts).toHaveLength(1)
  expect(receipts[0]).toMatchObject({
    state: 'failed',
    parentPhase: 'SPAWN',
    cpuLimitKind: 'os_signal',
    cpuSeconds: 0.1,
    maxRSSBytes: 1024,
    exitCode: null,
    exitSignal: 'SIGXCPU',
    lastObservedChildPhase: 'IMPORT'
  })
})

it('keeps unmeasured native-process CPU and RSS null on an OS signal, rather than initializing them to zero', async () => {
  f.fault = 'signal'
  await expect(run('native-evidence')).rejects.toThrow('DOCUMENT_CPU_LIMIT')
  expect(receipts).toHaveLength(1)
  expect(receipts[0]).toMatchObject({
    operation: 'native-evidence',
    state: 'failed',
    cpuLimitKind: 'os_signal',
    cpuSeconds: null,
    maxRSSBytes: null,
    phaseSamples: [],
    lastObservedChildPhase: null
  })
})

it('records a real watchdog observation before killing and closing the actual attempt', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] })
  f.hold = true
  f.ps = '8192 18:01.50'
  const execution = run()
  void execution.catch(() => {})
  await vi.waitFor(() => expect(f.request).not.toBeNull())
  await vi.advanceTimersByTimeAsync(1100)
  await expect(execution).rejects.toThrow('DOCUMENT_CPU_LIMIT')
  expect(receipts).toHaveLength(1)
  expect(receipts[0]).toMatchObject({
    state: 'failed',
    parentPhase: 'SPAWN',
    cpuLimitKind: 'watchdog',
    cpuSeconds: 1081.5,
    maxRSSBytes: 8192 * 1024,
    exitSignal: 'SIGKILL',
    lastObservedChildPhase: 'IMPORT'
  })
})

it.each(['premature', 'forged', 'extra', 'regression', 'duplicate', 'late'])(
  'rejects %s phase traffic and emits only bounded failed facts after close',
  async (fault) => {
    f.fault = fault
    await expect(run()).rejects.toThrow('DOCUMENT_PROTOCOL_INVALID')
    expect(receipts).toHaveLength(1)
    expect(receipts[0].state).toBe('failed')
    expect(JSON.stringify(receipts)).not.toMatch(/PRIVATE_SENTINEL|sourceHash|stderr|inventoryHash|documentDiagnostics|message|cause|path/)
    expect(Object.keys(receipts[0]).sort()).toEqual(
      [
        'producer',
        'state',
        'operation',
        'parentPhase',
        'lastObservedChildPhase',
        'phaseSamples',
        'cpuLimitKind',
        'cpuSeconds',
        'elapsedMs',
        'maxRSSBytes',
        'exitCode',
        'exitSignal',
        'componentProfileHash'
      ].sort()
    )
  }
)
