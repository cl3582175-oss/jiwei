import type { OpenedRepresentationVault } from './ai/representationStore'
import { bindJobExecution, releaseJobExecution, type JobExecutionLease } from './jobExecutionAuthority'
import { PROCESSING_REASON_CODES, type ProcessingReasonCode, type ProcessingStage, type SourceStatus } from '@shared/knowledgeHealth'
import { observeKnowledgeLifetime } from './knowledgeHealth/lifecycle'
import { isDeepStrictEqual } from 'node:util'
import { realpathSync } from 'node:fs'
import { join as pathJoin } from 'node:path'
import { readBootConfig } from '../lib/config'
import { assertKnowledgeConnection } from '../db/knowledgeConnection'
import { payloadHash, payloadScopeKey } from '../db/derivedPayloads'
import { captureCompiledWorkerBuild } from '../lib/workerBuild'
import { captureJobIntent, JobInputGuard, assertParserJobInput, type JobInput } from './knowledgeHealth/jobInput'
import { authorizedPayloadScope, createKnowledgeAccess } from './knowledgeHealth/access'
import { bindJobAttemptDiagnostics, isJobAttemptDiagnosticResult, pruneJobAttemptDiagnostics } from './jobAttemptDiagnostics'
import { StaleInputError } from './knowledgeHealth/sourceInput'
import { app, utilityProcess, type UtilityProcess } from 'electron'
import { withRun } from './agent/context'
import { join } from 'path'
import { and, asc, desc, eq, inArray, lte, sql } from 'drizzle-orm'
import log from 'electron-log/main'
import { getDb, getSqlite, onDatabaseClosing } from '../db'
import { jobs, jobSteps, sources } from '../db/schema'
import { newId } from '../lib/ids'
import { emit, onMainEvent } from '../events'
import type { Job, JobWaiting, Lane } from '@shared/types'
import { voiceErrorText } from './voiceMessages'

// 持久化后台任务：
//   - 任务写入 jobs 表，崩溃 / 重启后自动续跑（running → queued）
//   - 失败按指数退避重试（最多 MAX_ATTEMPTS 次）
//   - 耗时计算在 utilityProcess 工作进程中执行，主进程只做调度与落库

const MAX_ATTEMPTS = 3
const POOL = { user: 2, background: 2 } satisfies Record<Lane, number>
const TICK_MS = 1000
const YIELD_AFTER_MS = 180_000

export class JobDeferred extends Error {
  constructor(
    readonly after: number,
    readonly reason: 'yield' | 'waiting'
  ) {
    super(reason)
    this.name = 'JobDeferred'
  }
}

export class PermanentJobError extends Error {
  readonly permanent = true
  constructor(message: string) {
    super(message)
    this.name = 'PermanentJobError'
  }
}
export class TemporaryJobError extends Error {
  readonly temporary = true
  constructor(message: string) {
    super(message)
    this.name = 'TemporaryJobError'
  }
}
function temporary(error: unknown): boolean {
  const e = error as { permanent?: boolean; temporary?: boolean; statusCode?: number; code?: string; message?: string; cause?: unknown }
  if (e?.permanent) return false
  return (
    !!e?.temporary ||
    e?.statusCode === 429 ||
    (e?.statusCode !== undefined && e.statusCode >= 500 && e.statusCode < 600) ||
    /overload|busy|负载|rate limit|network|fetch failed|ECONN|ETIMEDOUT|EAI_AGAIN|ENOTFOUND/i.test(
      `${e?.message ?? ''} ${e?.code ?? ''}`
    ) ||
    (!!e?.cause && e.cause !== error && temporary(e.cause))
  )
}
/** Workers with sensitive inputs may replace diagnostics while retaining the
 * scheduler's existing retry/truncation classification. No cause/body is copied. */
export function redactedJobFailure(error: unknown, code: string) {
  const e = error as { permanent?: boolean; name?: string }
  return Object.assign(new Error(code), {
    permanent: !!e?.permanent,
    temporary: temporary(error),
    ...(e?.name === 'ModelOutputTruncated' ? { name: 'ModelOutputTruncated' } : {})
  })
}

function waitRetry(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const abort = (): void => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    }, ms)
    signal.addEventListener('abort', abort, { once: true })
  })
}

export interface JobContext {
  /** 同一次任务恢复时的交付幂等标识。 */
  readonly jobId?: string
  /** Append measured metadata only; source identity belongs to the registered producer. */
  processing?(stage: ProcessingStage, status: SourceStatus, count?: number, reasonCode?: ProcessingReasonCode): void
  /** Final atomic write and durable completion, guarded by the actual execution owner. */
  commit?<T>(write: () => T): T
  readonly inputGuard?: JobInputGuard
  readonly executionLease?: JobExecutionLease
  /** Main-only bounded measurements. Structural copies and borrowed methods
   * cannot issue facts for the actual queue attempt. Never accepts bodies. */
  observeAttempt?(observation: unknown): boolean
  /** Guarded work stores only typed progress metadata, never text or IR bodies. */
  checkpoint?(key: string, work: () => Promise<{ completed: number }>): Promise<{ completed: number }>
  step<T>(key: string, sourceId: string | null, fn: () => Promise<T>, ownerGuard?: () => void): Promise<T>
  signal?: AbortSignal
  progress(p: number): void
  /** 已持久化一个安全批次后，让同通道的其他任务运行。 */
  yieldPoint(): void
  /** 在工作进程中执行任务 */
  worker<T>(task: string, payload: unknown, signal?: AbortSignal, workerBuildHash?: string): Promise<T>
  isCanceled(): boolean
  /** System shutdown/pause aborts execution but keeps checkpoints resumable. */
  isInterrupted?(): boolean
}

type ProcessingOwner = { entityType: 'source' | 'note'; entityId: string }

export interface JobKind<P = unknown> {
  /** Trusted metadata-only multi-root owner; never grants a JobInput proof or commit API. */
  executionOwner?: true
  /** Only guarded atomic producers opt into durable pause. */
  pausable?: boolean
  /** Main-only multi-root continuity owner. The verifier must reconstitute the
   * real durable receipt; this flag alone never grants a queue/send lease. */
  durableOwner?: {
    verify(opened: OpenedRepresentationVault, jobId: string, payload: P): void
    captureResume(opened: OpenedRepresentationVault, jobId: string, payload: P): Promise<{ assertCurrent(): void }>
    paused?(opened: OpenedRepresentationVault, jobId: string, payload: P): void
    resumed?(opened: OpenedRepresentationVault, jobId: string, payload: P): void
  }
  processingOwner?(payload: P): ProcessingOwner | null
  processingRoot?(payload: P): import('@shared/ragCore').SourceRef
  lane?: Lane | ((payload: P) => Lane)
  waiting?(payload: P): JobWaiting | null
  maxAttempts?: number
  retryOnRestart?: boolean
  /** Parser/local-preview producers may request a new owner after a policy-only
   * invalidation. The old attempt stays failed; input/auth must still match. */
  restartOnPolicyChange?(payload: P): boolean
  /** Guarded publication producers may reuse exact encoded vectors across retries. */
  projectionCache?: true
  input?(payload: P, vaultId: string): JobInput
  title(payload: P): string
  run(payload: P, ctx: JobContext): Promise<unknown>
  /** 同步协调领域状态，排队中和运行中的显式取消都会调用。 */
  onCancel?(payload: P): void
  /** 显式重试重新排队时同步领域状态。 */
  onRetry?(payload: P, jobId?: string): void
  /** 耗时较长、可以等到低谷时段再跑（v0.7.5，用户开启“低谷时段运行”后生效） */
  offPeak?: boolean
  /** 低优先任务在其他到期任务之后调度，不抢占已经运行的任务。 */
  priority?: 'low'
}

export { assertJobExecution, type JobExecutionLease } from './jobExecutionAuthority'

const kinds = new Map<string, JobKind>()
export interface TerminalTrendJob {
  opened: OpenedRepresentationVault
  jobId: string
  kind: string
  status: 'done' | 'failed' | 'canceled'
  attempt: number
  payload: unknown
  input: JobInput | undefined
  requestSequence: number | null
  proofGeneration: string | null
  assertCurrent(): void
}

/** A terminal metadata observation, never an execution/send grant. The actual
 * registered Main definition selects the root; a kind string or done row alone
 * cannot establish a guarded input's provenance. Callers of multi-root kinds
 * must additionally validate their domain receipt and complete dependencies. */
export function captureTerminalTrendJob(jobId: string): TerminalTrendJob {
  const connection = getSqlite(),
    opened = openedJobVault(connection)
  const read = () =>
    connection.prepare('SELECT id,kind,payload,status,attempts FROM jobs WHERE id=?').get(jobId) as
      { id: string; kind: string; payload: string; status: 'done' | 'failed' | 'canceled'; attempts: number } | undefined
  const row = read(),
    kind = row && kinds.get(row.kind)
  if (!row || !kind || (!kind.input && !kind.executionOwner) || !['done', 'failed', 'canceled'].includes(row.status) || row.attempts < 1)
    throw new Error('TREND_JOB_UNOWNED')
  const payload: unknown = JSON.parse(row.payload),
    input = kind.input?.(payload, opened.vaultId)
  const binding = () => {
    const request = connection.prepare('SELECT sequence,intent FROM job_input_requests WHERE job_id=?').get(jobId) as
      { sequence: number; intent: string | null } | undefined
    const saved = connection.prepare('SELECT generation,payload_hash,proof FROM job_input_proofs WHERE job_id=?').get(jobId) as
      { generation: string; payload_hash: string; proof: string } | undefined
    if (!input) {
      kind.durableOwner?.verify(opened, jobId, payload)
      return null
    }
    assertQueuedIntent(connection, { id: jobId, payload: row.payload } as Row, kind)
    if (!request || !saved || saved.payload_hash !== payloadHash(row.payload)) throw new Error('TREND_JOB_UNOWNED')
    const proof: unknown = JSON.parse(saved.proof)
    if (!proof || typeof proof !== 'object') throw new Error('TREND_JOB_UNOWNED')
    const p = proof as import('./knowledgeHealth/jobInput').JobInputProof
    const intent = JSON.parse(request.intent!) as { sourceEpoch?: number; configurationHash?: string }
    if (
      !p.original ||
      p.original.root.vaultId !== input.root.vaultId ||
      p.original.root.entityType !== input.root.entityType ||
      p.original.root.entityId !== input.root.entityId ||
      p.original.sourceEpoch !== intent.sourceEpoch ||
      p.configurationHash !== intent.configurationHash ||
      p.policyEpoch !== createKnowledgeAccess(connection, opened.vaultId).policyStamp().epoch
    )
      throw new Error('TREND_JOB_UNOWNED')
    return { requestSequence: request.sequence, proofGeneration: saved.generation, requestIntent: request.intent, proofBytes: saved.proof }
  }
  const captured = binding()
  const assertCurrent = () => {
    if (
      getSqlite() !== connection ||
      openedJobVault(connection).vaultId !== opened.vaultId ||
      kinds.get(row.kind) !== kind ||
      JSON.stringify(read()) !== JSON.stringify(row) ||
      JSON.stringify(binding()) !== JSON.stringify(captured)
    )
      throw new Error('TREND_JOB_CHANGED')
  }
  return {
    opened,
    jobId,
    kind: row.kind,
    status: row.status,
    attempt: row.attempts,
    payload,
    input,
    requestSequence: captured?.requestSequence ?? null,
    proofGeneration: captured?.proofGeneration ?? null,
    assertCurrent
  }
}
const running = new Map<string, Lane>()
const yielded = new Set<string>()
const canceled = new Set<string>()
const interrupted = new Set<string>()
const controllers = new Map<string, AbortController>()
const executionConnections = new Map<string, ReturnType<typeof getSqlite>>()

/** Actual in-process liveness, including a canceled row whose worker is still
 * settling. Unknown/cross-vault ownership must not release publication pins. */
export function isJobExecutionActive(connection: ReturnType<typeof getSqlite>, jobId: string): boolean {
  if (!connection.open || getSqlite() !== connection) throw new Error('JOB_EXECUTION_LIVENESS_UNKNOWN')
  openedJobVault(connection)
  const owner = executionConnections.get(jobId)
  if (owner && owner !== connection) throw new Error('JOB_EXECUTION_LIVENESS_UNKNOWN')
  if (running.has(jobId) !== !!owner || controllers.has(jobId) !== !!owner) throw new Error('JOB_EXECUTION_LIVENESS_UNKNOWN')
  return !!owner
}
const executions = new Map<Promise<void>, string>()
let timer: NodeJS.Timeout | null = null
/** 退出时置位：之后不再调度任何任务、不再写库 */
let stopped = false
/** Read-only liveness for action affordances. This grants no queue authority. */
export function isJobSchedulerRunning(connection: ReturnType<typeof getSqlite>): boolean {
  return !stopped && connection.open && getSqlite() === connection
}
/** 低谷时段策略：返回最早开始时间（由 index.ts 按设置注入，避免本模块依赖设置与价格） */
let offPeakPolicy: ((at: number) => number) | null = null
export function setOffPeakPolicy(fn: ((at: number) => number) | null): void {
  offPeakPolicy = fn
}

export function registerJobKind<P>(kind: string, def: JobKind<P>): void {
  kinds.set(kind, def as JobKind)
}

/* ——— 工作进程 ——— */

let child: UtilityProcess | null = null
let childBuild: ReturnType<typeof captureCompiledWorkerBuild> | null = null
/** Fixed application entry; callers cannot supply executable paths. */
export const captureJobWorkerBuild = () => captureCompiledWorkerBuild(join(app.getAppPath(), 'out', 'main', 'worker.js'))
const pending = new Map<
  string,
  {
    owner: UtilityProcess
    resolve: (v: unknown) => void
    reject: (e: Error) => void
    onProgress?: (p: number) => void
    cleanup: () => void
  }
>()

function worker(expectedBuild?: string): UtilityProcess {
  if (child) {
    if (expectedBuild) {
      if (childBuild?.hash !== expectedBuild) throw new Error('WORKER_BUILD_CHANGED')
      childBuild.assertCurrent()
    }
    return child
  }
  let build: ReturnType<typeof captureCompiledWorkerBuild> | null = null
  try {
    build = captureJobWorkerBuild()
  } catch (error) {
    // Legacy tasks retain their existing behavior; bound parser tasks fail closed.
    if (expectedBuild) throw error
  }
  if (expectedBuild && build?.hash !== expectedBuild) throw new Error('WORKER_BUILD_CHANGED')
  const started = utilityProcess.fork(join(app.getAppPath(), 'out', 'main', 'worker.js'), [], {
    serviceName: 'jiwei-worker'
  })
  child = started
  childBuild = build
  started.on('message', (msg: { id: string; ok?: boolean; result?: unknown; error?: string; progress?: number }) => {
    const p = pending.get(msg.id)
    if (!p || p.owner !== started || child !== started) return
    if (msg.progress !== undefined) return p.onProgress?.(msg.progress)
    pending.delete(msg.id)
    p.cleanup()
    if (msg.ok) p.resolve(msg.result)
    else p.reject(new Error(msg.error))
  })
  started.on('exit', (code) => {
    log.warn('[jobs] worker exited', code)
    // A retired child may exit after a replacement is already serving requests.
    if (child === started) {
      child = null
      childBuild = null
    }
    for (const [id, p] of pending) {
      if (p.owner !== started) continue
      p.cleanup()
      p.reject(new Error('Worker exited'))
      pending.delete(id)
    }
  })
  return started
}

export function runInWorker<T>(
  task: string,
  payload: unknown,
  onProgress?: (p: number) => void,
  signal?: AbortSignal,
  workerBuildHash?: string
): Promise<T> {
  const id = newId()
  return new Promise<T>((resolve, reject) => {
    signal?.throwIfAborted()
    const process = worker(workerBuildHash),
      build = childBuild,
      cancel = (): void => process.postMessage({ cancel: id }),
      cleanup = (): void => signal?.removeEventListener('abort', cancel)
    pending.set(id, {
      owner: process,
      resolve: (v) => {
        try {
          signal?.throwIfAborted()
          if (workerBuildHash) {
            if (build?.hash !== workerBuildHash) throw new Error('WORKER_BUILD_CHANGED')
            build.assertCurrent()
          }
          resolve(v as T)
        } catch (error) {
          reject(error)
        }
      },
      reject,
      cleanup,
      onProgress: (p) => {
        if (!signal?.aborted) onProgress?.(p)
      }
    })
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      process.postMessage({ id, task, payload })
    } catch (error) {
      pending.delete(id)
      cleanup()
      reject(error)
    }
  })
}

/* ——— 队列 ——— */

type Row = typeof jobs.$inferSelect

function laneOf(r: Pick<Row, 'kind' | 'payload'>): Lane {
  try {
    const lane = kinds.get(r.kind)?.lane
    return typeof lane === 'function' ? lane(JSON.parse(r.payload)) : (lane ?? 'background')
  } catch (error) {
    log.warn('[jobs] lane calculation failed', r.kind, error)
    return 'background'
  }
}

function toJob(r: Row): Job {
  let title = r.kind
  let waiting: JobWaiting | null = null
  try {
    title = kinds.get(r.kind)?.title(JSON.parse(r.payload)) ?? r.kind
  } catch {
    /* 保持默认标题 */
  }
  if (r.status === 'queued') {
    try {
      waiting = kinds.get(r.kind)?.waiting?.(JSON.parse(r.payload)) ?? null
    } catch (error) {
      log.warn('[jobs] waiting calculation failed', r.kind, error)
    }
  }
  return {
    id: r.id,
    kind: r.kind,
    status: r.status,
    progress: r.progress,
    attempts: r.attempts,
    error: r.error,
    title,
    lane: running.get(r.id) ?? laneOf(r),
    waiting,
    yielded: r.status === 'queued' && yielded.has(r.id),
    key: r.dedupeKey,
    runAfter: r.runAfter,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt
  }
}

function openedJobVault(connection = getSqlite()) {
  const path = assertKnowledgeConnection(connection)
  const vault = readBootConfig().vaults?.find((v) => {
    try {
      return realpathSync(pathJoin(v.path, 'jiwei.db')) === path
    } catch {
      return false
    }
  })
  if (!vault) throw new StaleInputError('UNTRUSTED_VAULT')
  return { connection, vaultId: vault.id }
}
function currentIntent(connection: ReturnType<typeof getSqlite>, kind: JobKind, payload: string): string {
  const opened = openedJobVault(connection)
  return captureJobIntent(opened, kind.input!(JSON.parse(payload), opened.vaultId))
}
function assertQueuedIntent(connection: ReturnType<typeof getSqlite>, row: Row, kind: JobKind): void {
  const request = connection.prepare('SELECT intent FROM job_input_requests WHERE job_id=?').get(row.id) as
    { intent: string | null } | undefined
  // Pre-upgrade intents have no captured authority: explicit retry must issue one.
  if (!request?.intent || request.intent !== currentIntent(connection, kind, row.payload)) throw new StaleInputError()
}
function reenqueueUnchangedProcessing(
  connection: ReturnType<typeof getSqlite>,
  row: Row,
  kind: JobKind,
  capturedPolicyEpoch: number,
  requestOrder: number | null
): void {
  const payload: unknown = JSON.parse(row.payload)
  if (!row.dedupeKey || requestOrder === null || !kind.restartOnPolicyChange?.(payload)) return
  connection.transaction(() => {
    const vaultId = openedJobVault(connection).vaultId
    const inputKind = kind.input?.(payload, vaultId).kind
    if (inputKind !== 'parser' && inputKind !== 'local-preview') return
    const policy = connection.prepare('SELECT epoch FROM access_policy_revision WHERE singleton=1').get() as { epoch: number },
      request = connection.prepare('SELECT sequence,intent FROM job_input_requests WHERE job_id=?').get(row.id) as
        { sequence: number; intent: string | null } | undefined
    if (
      policy.epoch === capturedPolicyEpoch ||
      request?.sequence !== requestOrder ||
      connection.prepare('SELECT 1 FROM job_input_requests WHERE dedupe_key=? AND sequence>? LIMIT 1').get(row.dedupeKey, requestOrder) ||
      request.intent !== currentIntent(connection, kind, row.payload)
    )
      return
    // enqueue independently authorizes the current input and gives it a new
    // request ordinal, execution lease, proof and checkpoint namespace.
    enqueue(row.kind, payload, { dedupeKey: row.dedupeKey! })
  })()
}
let queueLifetime: { connection: ReturnType<typeof getSqlite>; stop: () => void } | null = null
function watchQueuedIntents(): void {
  const connection = getSqlite()
  if (queueLifetime?.connection === connection) return
  queueLifetime?.stop()
  const check = (): void => {
    if (!connection.open || getSqlite() !== connection) return
    const rows = connection.prepare("SELECT id,kind,payload FROM jobs WHERE status IN ('queued','paused')").all() as Row[]
    const invalid: string[] = []
    for (const row of rows) {
      const kind = kinds.get(row.kind)
      if (!kind?.input) continue
      try {
        assertQueuedIntent(connection, row, kind)
      } catch {
        connection
          .prepare("UPDATE jobs SET status='failed',error='STALE_INPUT',updated_at=? WHERE id=? AND status IN ('queued','paused')")
          .run(Date.now(), row.id)
        invalid.push(row.id)
      }
    }
    if (invalid.length) emit('jobs:changed', { ids: invalid })
  }
  const stops = (
    [
      'sources:changed',
      'notes:changed',
      'attachments:changed',
      'chatProjects:changed',
      'chat:done',
      'chat:conversations-ended',
      'settings:changed',
      'providers:changed'
    ] as const
  ).map((event) => onMainEvent(event, check))
  const stop = (): void => {
    stops.splice(0).forEach((off) => off())
    if (queueLifetime?.connection === connection) queueLifetime = null
  }
  stops.push(
    onDatabaseClosing((closing) => {
      if (closing === connection) stop()
    })
  )
  queueLifetime = { connection, stop }
}

/** SQLite AUTOINCREMENT supplies non-reused local request ordinals, while jobs keep UUID identity. */
function advanceInputRequest(jobId: string): number {
  const connection = getSqlite()
  return connection.transaction(() => {
    connection.prepare('DELETE FROM job_input_requests WHERE job_id=?').run(jobId)
    return Number(
      connection.prepare('INSERT INTO job_input_requests(job_id,dedupe_key,intent) SELECT id,dedupe_key,? FROM jobs WHERE id=?').run(
        (() => {
          const row = connection.prepare('SELECT kind,payload FROM jobs WHERE id=?').get(jobId) as Row
          return currentIntent(connection, kinds.get(row.kind)!, row.payload)
        })(),
        jobId
      ).lastInsertRowid
    )
  })()
}

export function enqueue(
  kind: string,
  payload: unknown,
  opts?: {
    dedupeKey?: string
    coalesceUnchangedInput?: boolean
    runAfter?: number
    offPeak?: boolean
    afterCommit?: (effect: () => void) => void
  }
): string {
  const db = getDb(),
    definition = kinds.get(kind),
    serialized = JSON.stringify(payload)
  if (definition?.input) watchQueuedIntents()
  if (opts?.dedupeKey && opts.coalesceUnchangedInput && definition?.input) {
    const connection = getSqlite(),
      latest = connection
        .prepare(
          `SELECT j.id,j.status,j.payload,r.intent FROM job_input_requests r JOIN jobs j ON j.id=r.job_id
           WHERE r.dedupe_key=? AND j.kind=? ORDER BY r.sequence DESC LIMIT 1`
        )
        .get(opts.dedupeKey, kind) as { id: string; status: string; payload: string; intent: string | null } | undefined
    // An ordinary refresh can reuse live work when its authorized input is
    // identical. A real input change must receive its own request ordinal.
    if (
      latest &&
      ['queued', 'running', 'paused'].includes(latest.status) &&
      latest.payload === serialized &&
      latest.intent === currentIntent(connection, definition, serialized)
    )
      return latest.id
  } else if (opts?.dedupeKey) {
    // The default only groups queued tasks. A running task may have older input.
    const existing = db
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(eq(jobs.dedupeKey, opts.dedupeKey), eq(jobs.status, 'queued')))
      .get()
    if (existing) return existing.id
  }
  const now = Date.now()
  const id = newId()
  let runAfter = opts?.runAfter ?? now
  if ((opts?.offPeak || definition?.offPeak) && offPeakPolicy) runAfter = Math.max(runAfter, offPeakPolicy(now))
  const write = (): void => {
    db.insert(jobs)
      .values({
        id,
        kind,
        payload: serialized,
        runAfter,
        dedupeKey: opts?.dedupeKey ?? null,
        createdAt: now,
        updatedAt: now
      })
      .run()
    if (definition?.input) advanceInputRequest(id)
  }
  if (definition?.input) db.transaction(write)
  else write()
  const effect = () => {
    emit('jobs:changed', { ids: [id] })
    setImmediate(tick)
  }
  if (opts?.afterCommit) opts.afterCommit(effect)
  else effect()
  return id
}

function setStatus(id: string, set: Partial<Row>, notify = true): void {
  if (stopped) return
  if (set.status && !['queued', 'running'].includes(set.status)) yielded.delete(id)
  getDb()
    .update(jobs)
    .set({ ...set, updatedAt: Date.now() })
    .where(eq(jobs.id, id))
    .run()
  if (notify) emit('jobs:changed', { ids: [id] })
}

async function execute(r: Row, lane: Lane): Promise<void> {
  const kind = kinds.get(r.kind)
  if (!kind) {
    setStatus(r.id, { status: 'failed', error: `Unknown job kind: ${r.kind}` })
    return
  }
  running.set(r.id, lane)
  yielded.delete(r.id)
  const abort = new AbortController()
  controllers.set(r.id, abort)
  setStatus(r.id, {
    status: 'running',
    attempts: r.attempts + 1,
    ...(isJobAttemptDiagnosticResult(r.result) ? { result: null } : {})
  })
  let lastEmit = 0
  const startedAt = Date.now()
  let checkedAt = -Infinity
  let hasWaiter = false
  const identity = getDb()
  let inputGuard: JobInputGuard | undefined
  let stopLifetime = () => {}
  let committed = false
  let proofGeneration: string | null = null
  let requestOrder: number | null = null
  let capturePolicyEpoch: number | null = null
  let attemptDiagnostics: ReturnType<typeof bindJobAttemptDiagnostics> | undefined
  const attemptGuard = (): void => {
    abort.signal.throwIfAborted()
    if (stopped || canceled.has(r.id) || getDb() !== identity || controllers.get(r.id) !== abort) throw new StaleInputError()
    const live = identity.select().from(jobs).where(eq(jobs.id, r.id)).get()
    if (!live || live.status !== 'running' || live.payload !== r.payload || live.attempts !== r.attempts + 1) throw new StaleInputError()
    if (kind.input) {
      const connection = getSqlite()
      const current = connection.prepare('SELECT sequence FROM job_input_requests WHERE job_id=?').get(r.id) as
        { sequence: number } | undefined
      if (current?.sequence !== requestOrder) throw new StaleInputError()
      if (
        r.dedupeKey &&
        connection.prepare(`SELECT 1 FROM job_input_requests WHERE dedupe_key=? AND sequence>? LIMIT 1`).get(r.dedupeKey, requestOrder)
      )
        throw new StaleInputError()
    }
  }
  const guard = (): void => {
    attemptGuard()
    inputGuard?.assertCurrent()
  }
  const executionLease = Object.freeze({ jobId: r.id })
  const connection = getSqlite()
  executionConnections.set(r.id, connection)
  const processingRoot = kind.processingOwner?.(JSON.parse(r.payload))
  const legacyProcessingStamp = ({ entityType, entityId }: ProcessingOwner) =>
    payloadHash(
      JSON.stringify([
        connection.prepare('SELECT epoch FROM source_input_epochs WHERE root_type=? AND root_id=?').get(entityType, entityId),
        connection.prepare(`SELECT ai_excluded,deleted_at FROM ${entityType === 'note' ? 'notes' : 'sources'} WHERE id=?`).get(entityId),
        connection.prepare("SELECT key,value FROM settings WHERE key IN ('ai','retrieval') ORDER BY key").all()
      ])
    )
  const processingStamp = processingRoot && !kind.input ? legacyProcessingStamp(processingRoot) : null
  const measuredAttempt = processingRoot
    ? (connection.prepare('SELECT COALESCE(MAX(attempt),0) n FROM processing_stage_events WHERE job_id=?').get(r.id) as { n: number }).n + 1
    : 0
  const stageStarts = new Map<ProcessingStage, number>()
  const recordProcessing = (stage: ProcessingStage, status: SourceStatus, count?: number, reasonCode?: ProcessingReasonCode): void => {
    attemptGuard()
    if (!processingRoot) throw new Error('PROCESSING_OWNER_REQUIRED')
    const opened = openedJobVault(connection)
    if (kind.input) {
      const guarded = inputGuard?.proof.original.root
      if (
        guarded?.vaultId !== opened.vaultId ||
        guarded.entityType !== processingRoot.entityType ||
        guarded.entityId !== processingRoot.entityId
      )
        throw new StaleInputError()
    } else if (legacyProcessingStamp(processingRoot) !== processingStamp) throw new StaleInputError()
    if (count !== undefined && (!Number.isSafeInteger(count) || count < 0)) throw new Error('PROCESSING_COUNT_INVALID')
    if (reasonCode && !PROCESSING_REASON_CODES.includes(reasonCode)) throw new Error('PROCESSING_REASON_INVALID')
    const now = Date.now()
    if (status === 'running') stageStarts.set(stage, now)
    const start = stageStarts.get(stage) ?? null
    connection
      .prepare(
        'INSERT INTO processing_stage_events(id,root_type,root_id,job_id,attempt,stage,status,started_at,ended_at,count,reason_code,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)'
      )
      .run(
        newId(),
        processingRoot.entityType,
        processingRoot.entityId,
        r.id,
        measuredAttempt,
        stage,
        status,
        start,
        status === 'running' || (start !== null && now < start) ? null : now,
        count ?? null,
        reasonCode ?? null,
        now
      )
    if (status !== 'running') stageStarts.delete(stage)
  }
  const ctx: JobContext = {
    jobId: r.id,
    ...(processingRoot ? { processing: recordProcessing } : {}),
    executionLease: kind.input || kind.executionOwner ? executionLease : undefined,
    signal: abort.signal,
    get inputGuard() {
      return inputGuard
    },
    commit: <T>(write: () => T): T => {
      if (!inputGuard || committed) throw new StaleInputError()
      const result = identity.transaction(() => {
        guard()
        const value = write()
        if (value && typeof (value as { then?: unknown }).then === 'function') throw new Error('ASYNC_COMMIT_FORBIDDEN')
        attemptGuard()
        setStatus(r.id, { status: 'done', progress: 1, error: null, result: value === undefined ? null : JSON.stringify(value) }, false)
        identity.delete(jobSteps).where(eq(jobSteps.jobId, r.id)).run()
        return value
      })
      committed = true
      // Completed output may intentionally replace the captured original. Retire
      // its input subscription before notifying observers of the committed state.
      stopLifetime()
      emit('jobs:changed', { ids: [r.id] })
      return result
    },
    checkpoint: async (key, work) => {
      if (!inputGuard || committed) throw new StaleInputError()
      if (!/^[a-zA-Z0-9:_-]{1,64}$/.test(key)) throw new Error('CHECKPOINT_KEY_INVALID')
      guard()
      const saved = identity
        .select()
        .from(jobSteps)
        .where(and(eq(jobSteps.jobId, r.id), eq(jobSteps.stepKey, `guarded:${proofGeneration}:${key}`)))
        .get()
      const validate = (value: unknown): { completed: number } => {
        const v = value as { completed: number }
        if (!v || !Number.isSafeInteger(v.completed) || v.completed < 0 || Object.keys(v).some((k) => k !== 'completed'))
          throw new Error('CHECKPOINT_METADATA_REQUIRED')
        return v
      }
      if (saved) return validate(JSON.parse(saved.output))
      const value = validate(await work())
      identity.transaction(() => {
        guard()
        identity
          .insert(jobSteps)
          .values({
            jobId: r.id,
            stepKey: `guarded:${proofGeneration}:${key}`,
            sourceId: null,
            output: JSON.stringify(value),
            createdAt: Date.now()
          })
          .run()
      })
      return value
    },
    step: async <T>(key: string, sourceId: string | null, fn: () => Promise<T>, ownerGuard?: () => void): Promise<T> => {
      if (inputGuard) throw new Error('GUARDED_CHECKPOINT_API_REQUIRED')
      const guard = (): void => {
        abort.signal.throwIfAborted()
        if (stopped || canceled.has(r.id) || getDb() !== identity) throw new Error('canceled')
        ownerGuard?.()
        if (sourceId) {
          const source = identity.select({ deletedAt: sources.deletedAt }).from(sources).where(eq(sources.id, sourceId)).get()
          if (!source || source.deletedAt !== null) throw new PermanentJobError('Source unavailable')
        }
      }
      guard()
      const saved = identity
        .select()
        .from(jobSteps)
        .where(and(eq(jobSteps.jobId, r.id), eq(jobSteps.stepKey, key)))
        .get()
      if (saved) return JSON.parse(saved.output) as T
      const retry = async <V>(work: () => Promise<V>): Promise<V> => {
        let truncations = 0
        for (let attempt = 0; ; attempt++) {
          guard()
          try {
            return await work()
          } catch (error) {
            guard()
            if (!temporary(error) || attempt >= 3 || ((error as Error)?.name === 'ModelOutputTruncated' && ++truncations > 1)) throw error
            await waitRetry([30_000, 60_000, 120_000][attempt], abort.signal)
          }
        }
      }
      const result = await retry(fn)
      const output = JSON.stringify(result)
      if (output === undefined) throw new PermanentJobError('Step output is not JSON serializable')
      // 生成与落库分开重试：数据库忙时保留本轮已生成的值，不再调用模型。
      await retry(async () => {
        identity.transaction(() => {
          guard()
          identity
            .insert(jobSteps)
            .values({ jobId: r.id, stepKey: key, sourceId, output, createdAt: Date.now() })
            .onConflictDoNothing()
            .run()
        })
      })
      return result
    },
    progress: (p) => {
      if (getDb() !== identity || controllers.get(r.id) !== abort) return
      if (inputGuard) {
        if (committed) return
        // Worker progress is an event callback: stale work must not throw into Electron's event loop.
        try {
          guard()
        } catch {
          return
        }
      }
      // 进度事件限流
      const notify = Date.now() - lastEmit >= 200 || p >= 1
      if (notify) lastEmit = Date.now()
      setStatus(r.id, { progress: Math.max(0, Math.min(1, p)) }, notify)
    },
    yieldPoint: () => {
      abort.signal.throwIfAborted()
      if (laneOf(r) !== lane) throw new JobDeferred(0, 'yield')
      const now = Date.now()
      if (now - startedAt < YIELD_AFTER_MS) return
      if (now - checkedAt >= 5000) {
        // 函数通道依赖当前领域状态，仅读取到期候选的类型和 payload，缓存本通道的计数结果。
        hasWaiter = identity
          .select({ kind: jobs.kind, payload: jobs.payload })
          .from(jobs)
          .where(and(eq(jobs.status, 'queued'), lte(jobs.runAfter, now)))
          .all()
          .some((candidate) => laneOf(candidate) === lane)
        checkedAt = now
      }
      if (hasWaiter) throw new JobDeferred(0, 'yield')
    },
    worker: (task, payload, signal, workerBuildHash) =>
      runInWorker(task, payload, ctx.progress, signal ? AbortSignal.any([abort.signal, signal]) : abort.signal, workerBuildHash),
    isCanceled: () => canceled.has(r.id),
    isInterrupted: () => interrupted.has(r.id)
  }
  try {
    if (kind.executionOwner && !kind.input) {
      bindJobExecution(executionLease, {
        connection,
        vaultId: openedJobVault(connection).vaultId,
        ownerClass: 'metadata',
        check: attemptGuard
      })
      guard()
    }
    if (kind.input) {
      const connection = getSqlite()
      assertQueuedIntent(connection, r, kind)
      const request = connection.prepare('SELECT sequence FROM job_input_requests WHERE job_id=?').get(r.id) as { sequence: number }
      requestOrder = request.sequence
      const vault = { id: openedJobVault(connection).vaultId }
      bindJobExecution(executionLease, {
        connection,
        vaultId: vault.id,
        ownerClass: 'single_input',
        projectionCache: kind.projectionCache,
        check: attemptGuard
      })
      // Capture can itself yield while hashing original bytes. No input proof
      // exists yet, but the checked durable intent/ordinal still lets a policy-
      // only invalidation request a separately authorized fresh execution.
      capturePolicyEpoch = (connection.prepare('SELECT epoch FROM access_policy_revision WHERE singleton=1').get() as { epoch: number })
        .epoch
      inputGuard = await JobInputGuard.capture(
        { connection, vaultId: vault.id },
        kind.input(JSON.parse(r.payload), vault.id),
        abort.signal,
        executionLease
      )
      stopLifetime = observeKnowledgeLifetime(connection, guard, () => abort.abort(new StaleInputError()))
      guard()
      const proof = JSON.stringify(inputGuard.proof),
        hash = payloadHash(r.payload)
      connection.transaction(() => {
        guard()
        const saved = connection.prepare('SELECT generation,payload_hash,proof FROM job_input_proofs WHERE job_id=?').get(r.id) as
          { generation: string; payload_hash: string; proof: string } | undefined
        if (saved && (saved.payload_hash !== hash || saved.proof !== proof)) throw new StaleInputError()
        proofGeneration = saved?.generation ?? newId()
        if (!saved) {
          // Legacy JSON checkpoints cannot certify an input proof they never captured.
          identity.delete(jobSteps).where(eq(jobSteps.jobId, r.id)).run()
          connection
            .prepare('INSERT INTO job_input_proofs(job_id,generation,payload_hash,proof) VALUES(?,?,?,?)')
            .run(r.id, proofGeneration, hash, proof)
        }
      })()
    }
    if (inputGuard && proofGeneration !== null && requestOrder !== null) {
      attemptDiagnostics = bindJobAttemptDiagnostics(ctx, () => {
        guard()
        if (!inputGuard || proofGeneration === null || requestOrder === null) throw new StaleInputError()
        const vaultId = openedJobVault(connection).vaultId
        assertParserJobInput(inputGuard, connection, vaultId, executionLease)
        const proof = inputGuard.proof,
          scope = proof.persistenceScope,
          root = proof.original.root
        if (root.entityType !== 'source' && root.entityType !== 'note') throw new StaleInputError()
        const authorized = authorizedPayloadScope(
          createKnowledgeAccess(connection, vaultId).authorize({
            rootRef: proof.original.root,
            purpose: 'persistence',
            sink: { type: 'local' }
          })
        )
        if (!scope || !authorized || payloadScopeKey(scope) !== payloadScopeKey(authorized)) throw new StaleInputError()
        const saved = connection.prepare('SELECT generation,payload_hash,proof FROM job_input_proofs WHERE job_id=?').get(r.id) as
          { generation: string; payload_hash: string; proof: string } | undefined
        if (saved?.generation !== proofGeneration || saved.payload_hash !== payloadHash(r.payload) || saved.proof !== JSON.stringify(proof))
          throw new StaleInputError()
        return {
          jobId: r.id,
          attempt: r.attempts + 1,
          requestSequence: requestOrder,
          proofGeneration,
          payloadHash: saved.payload_hash,
          root: { vaultId: root.vaultId, entityType: root.entityType, entityId: root.entityId },
          sourceHash: proof.original.snapshotHash,
          sourceEpoch: proof.original.sourceEpoch,
          policyEpoch: proof.policyEpoch,
          parserHash: proof.parserHash,
          persistenceScope: scope
        }
      })
      ctx.observeAttempt = attemptDiagnostics.observeAttempt
    }
    const result = await withRun({ purpose: r.kind, caller: 'job' }, () => kind.run(JSON.parse(r.payload), ctx))
    if (committed || canceled.has(r.id) || getDb() !== identity || controllers.get(r.id) !== abort) return
    if (inputGuard || kind.executionOwner) guard()
    identity.transaction(() => {
      if (inputGuard || kind.executionOwner) guard()
      setStatus(r.id, { status: 'done', progress: 1, error: null, result: result === undefined ? null : JSON.stringify(result) })
      identity.delete(jobSteps).where(eq(jobSteps.jobId, r.id)).run()
    })
  } catch (error) {
    if (committed || canceled.has(r.id) || getDb() !== identity || controllers.get(r.id) !== abort) return
    // Redacted producer/worker errors must not turn a revoked execution into a
    // generic transient failure that retries its old proof.
    const e = abort.signal.reason instanceof StaleInputError ? abort.signal.reason : error
    if (e instanceof JobDeferred) {
      if (processingRoot)
        closeProcessingEvents(connection, r.id, 'unknown', e.reason === 'yield' ? 'EXECUTION_YIELDED' : 'EXECUTION_WAITING')
      if (e.reason === 'yield') yielded.add(r.id)
      else yielded.delete(r.id)
      setStatus(r.id, { status: 'queued', attempts: r.attempts, runAfter: Date.now() + e.after })
      return
    }
    if (processingRoot)
      closeProcessingEvents(
        connection,
        r.id,
        e instanceof StaleInputError ? 'restricted' : 'failed',
        e instanceof StaleInputError ? 'STALE_INPUT' : 'PROCESSING_FAILED'
      )
    const attempts = r.attempts + 1
    const msg = voiceErrorText(e)
    log.warn('[jobs]', r.kind, r.id, 'failed', attempts, msg)
    if (!(e as { permanent?: boolean })?.permanent && attempts < (kind.maxAttempts ?? MAX_ATTEMPTS))
      setStatus(r.id, { status: 'queued', error: msg, runAfter: Date.now() + 5000 * 2 ** attempts })
    else {
      const failed: Partial<Row> = {
        status: 'failed',
        error: msg,
        ...(isJobAttemptDiagnosticResult(r.result) ? { result: null } : {})
      }
      const diagnostic = attemptDiagnostics?.serializeFailure() ?? null
      if (diagnostic !== null) {
        try {
          identity.transaction(() => {
            guard()
            // Result and terminal attempt become visible together. This is not
            // the guarded body/checkpoint path or a successful publication.
            setStatus(r.id, { ...failed, result: diagnostic }, false)
          })
          emit('jobs:changed', { ids: [r.id] })
        } catch {
          // A rejected diagnostic write must still preserve the original error,
          // retry policy and old effective index exactly as before.
          setStatus(r.id, failed)
        }
      } else setStatus(r.id, failed)
    }
    if (!stopped && e instanceof StaleInputError && capturePolicyEpoch !== null) {
      try {
        reenqueueUnchangedProcessing(connection, r, kind, inputGuard?.proof.policyEpoch ?? capturePolicyEpoch, requestOrder)
      } catch {
        // Current revocation/unavailability keeps the original failure. A
        // background recovery request never renews authority from the old proof.
      }
    }
  } finally {
    attemptDiagnostics?.dispose()
    stopLifetime()
    inputGuard?.dispose()
    releaseJobExecution(executionLease)
    if (controllers.get(r.id) === abort) {
      running.delete(r.id)
      controllers.delete(r.id)
      executionConnections.delete(r.id)
      canceled.delete(r.id)
      interrupted.delete(r.id)
    }
    setImmediate(tick)
  }
}

function tick(): void {
  if (stopped) return
  const free = { ...POOL }
  for (const lane of running.values()) free[lane]--
  if (free.user <= 0 && free.background <= 0) return
  const low = [...kinds].filter(([, kind]) => kind.priority === 'low').map(([name]) => name)
  const priority = low.length
    ? [
        sql`CASE WHEN ${jobs.kind} IN (${sql.join(
          low.map((name) => sql`${name}`),
          sql`, `
        )}) THEN 1 ELSE 0 END`
      ]
    : []
  const due = getDb()
    .select()
    .from(jobs)
    .where(and(eq(jobs.status, 'queued'), lte(jobs.runAfter, Date.now())))
    .orderBy(...priority, asc(jobs.runAfter), asc(jobs.createdAt))
    .all()
    .filter((r) => !running.has(r.id))
  for (const r of due) {
    const lane = laneOf(r)
    if (free[lane] <= 0) continue
    free[lane]--
    const run = execute(r, lane)
    executions.set(run, r.kind)
    void run.finally(() => executions.delete(run))
  }
}

export function startJobs(): void {
  stopped = false
  if ([...kinds.values()].some((kind) => kind.input)) watchQueuedIntents()
  yielded.clear()
  getSqlite()
    .prepare('DELETE FROM job_steps WHERE created_at < ? OR job_id NOT IN (SELECT id FROM jobs)')
    .run(Date.now() - 30 * 86_400_000)
  for (const row of getDb().select().from(jobs).where(eq(jobs.status, 'running')).all()) {
    if (kinds.get(row.kind)?.retryOnRestart === false)
      getDb()
        .update(jobs)
        .set({ status: 'failed', error: 'Interrupted; automatic retry is disabled', updatedAt: Date.now() })
        .where(eq(jobs.id, row.id))
        .run()
  }
  // 上次退出时仍在运行的任务重新排队
  for (const row of getSqlite().prepare("SELECT id,kind FROM jobs WHERE status='running'").all() as { id: string; kind: string }[])
    if (kinds.get(row.kind)?.processingOwner) closeProcessingEvents(getSqlite(), row.id, 'unknown', 'EXECUTION_INTERRUPTED')
  getDb().update(jobs).set({ status: 'queued', updatedAt: Date.now() }).where(eq(jobs.status, 'running')).run()
  timer = setInterval(tick, TICK_MS)
  tick()
}

export function stopJobs(): void {
  stopped = true
  queueLifetime?.stop()
  // 正在运行的任务标记为取消：它们的后续结果不会再写入
  for (const id of running.keys()) {
    if (!canceled.has(id)) interrupted.add(id)
    canceled.add(id)
  }
  for (const abort of controllers.values()) abort.abort()
  if (timer) clearInterval(timer)
  timer = null
  child?.kill()
  child = null
  childBuild = null
}
/** 替换数据库或个人档案前，等待工作进程与临时明文清理完成。 */
export async function stopJobsAndWait(kindsToWait?: readonly string[]): Promise<void> {
  stopJobs()
  await Promise.allSettled([...executions].filter(([, kind]) => !kindsToWait || kindsToWait.includes(kind)).map(([run]) => run))
}

export function listJobs(): Job[] {
  return getDb().select().from(jobs).orderBy(desc(jobs.createdAt)).limit(200).all().map(toJob)
}

export function cancelJob(id: string, afterCommit?: (effect: () => void) => void): void {
  const db = getDb()
  const job = db.select().from(jobs).where(eq(jobs.id, id)).get()
  if (!job || (job.status !== 'queued' && job.status !== 'running' && job.status !== 'paused')) return
  db.transaction(() => {
    if (kinds.get(job.kind)?.processingOwner) closeProcessingEvents(getSqlite(), id, 'unknown', 'CANCELED')
    setStatus(id, { status: 'canceled', ...(isJobAttemptDiagnosticResult(job.result) ? { result: null } : {}) })
    kinds.get(job.kind)?.onCancel?.(JSON.parse(job.payload))
  })
  // 外层生命周期事务可能回滚，不能提前中断仍属于用户的工作。
  const effect = (): void => {
    interrupted.delete(id)
    canceled.add(id)
    controllers.get(id)?.abort()
  }
  if (afterCommit) afterCommit(effect)
  else effect()
}

/** Append a terminal fact only for a still-open measured attempt; immutable history is never rewritten. */
function closeProcessingEvents(
  connection: ReturnType<typeof getSqlite>,
  id: string,
  status: SourceStatus,
  reason: ProcessingReasonCode
): void {
  const rows = connection
    .prepare(
      `SELECT e.* FROM processing_stage_events e WHERE e.job_id=? AND e.status='running'
    AND NOT EXISTS (SELECT 1 FROM processing_stage_events t WHERE t.job_id=e.job_id AND t.attempt=e.attempt AND t.stage=e.stage AND t.status<>'running')`
    )
    .all(id) as { root_type: string; root_id: string; attempt: number; stage: string; started_at: number }[]
  const now = Date.now()
  for (const row of rows)
    connection
      .prepare(
        'INSERT INTO processing_stage_events(id,root_type,root_id,job_id,attempt,stage,status,started_at,ended_at,reason_code,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)'
      )
      .run(
        newId(),
        row.root_type,
        row.root_id,
        id,
        row.attempt,
        row.stage,
        status,
        row.started_at,
        reason === 'EXECUTION_INTERRUPTED' || now < row.started_at ? null : now,
        reason,
        now
      )
}
export function processingJobTarget(id: string) {
  const job = getDb().select().from(jobs).where(eq(jobs.id, id)).get()
  if (!job) return null
  const kind = kinds.get(job.kind)
  const owner = kind?.processingOwner?.(JSON.parse(job.payload))
  let durable = false
  if (kind?.executionOwner && kind.durableOwner) {
    try {
      kind.durableOwner.verify(openedJobVault(), id, JSON.parse(job.payload))
      durable = true
    } catch {
      /* no verified owner */
    }
  }
  return {
    status: job.status,
    safeActions: !!kind?.pausable && (!!kind.input || durable),
    ref: kind?.processingRoot?.(JSON.parse(job.payload)) ?? (owner ? { vaultId: openedJobVault().vaultId, ...owner } : null)
  }
}
export function pauseJob(id: string): void {
  if (stopped) throw new Error('TASK_NOT_PAUSABLE')
  const connection = getSqlite()
  const job = getDb().select().from(jobs).where(eq(jobs.id, id)).get()
  const kind = job && kinds.get(job.kind)
  if (
    !job ||
    !kind?.pausable ||
    (!kind.input && !(kind.executionOwner && kind.durableOwner)) ||
    !['queued', 'running', 'paused'].includes(job.status)
  )
    throw new Error('TASK_NOT_PAUSABLE')
  const opened = !kind.input ? openedJobVault(connection) : null
  if (opened) kind.durableOwner!.verify(opened, id, JSON.parse(job.payload))
  if (job.status === 'paused') return
  connection.transaction(() => {
    if (opened) kind.durableOwner!.verify(opened, id, JSON.parse(job.payload))
    closeProcessingEvents(connection, id, 'paused', 'USER_PAUSED')
    setStatus(id, { status: 'paused' })
    if (opened) kind.durableOwner!.paused?.(opened, id, JSON.parse(job.payload))
  })()
  interrupted.add(id)
  canceled.add(id)
  controllers.get(id)?.abort()
}
export async function resumeJob(id: string): Promise<void> {
  if (stopped) throw new Error('TASK_NOT_PAUSABLE')
  const connection = getSqlite()
  const job = getDb().select().from(jobs).where(eq(jobs.id, id)).get()
  const kind = job && kinds.get(job.kind)
  if (!job || !kind?.pausable || (!kind.input && !(kind.executionOwner && kind.durableOwner)) || job.status !== 'paused')
    throw new Error('TASK_NOT_PAUSABLE')
  // A worker must settle before its execution ownership can be reused.
  if (running.has(id)) throw new Error('TASK_NOT_PAUSABLE')
  if (!kind.input) {
    const opened = openedJobVault(connection),
      payload: unknown = JSON.parse(job.payload),
      owner = kind.durableOwner!
    owner.verify(opened, id, payload)
    const proof = await owner.captureResume(opened, id, payload)
    connection.transaction(() => {
      if (stopped || getSqlite() !== connection || running.has(id)) throw new StaleInputError()
      const live = getDb().select().from(jobs).where(eq(jobs.id, id)).get()
      if (!live || live.status !== 'paused' || live.payload !== job.payload || live.attempts !== job.attempts) throw new StaleInputError()
      proof.assertCurrent()
      owner.verify(opened, id, payload)
      setStatus(id, { status: 'queued', runAfter: Date.now() })
      owner.resumed?.(opened, id, payload)
    })()
    canceled.delete(id)
    interrupted.delete(id)
    setImmediate(tick)
    return
  }
  assertQueuedIntent(connection, job, kind)
  const opened = openedJobVault(connection)
  let proof: JobInputGuard | undefined
  try {
    const input = kind.input(JSON.parse(job.payload), opened.vaultId)
    // A retained preflight is metadata/permission only. The real execution
    // below must acquire a fresh single-input lease and compare its complete
    // captured proof with the saved proof; resume cannot mint that capability.
    if (input.kind === 'retained-revision') captureJobIntent(opened, input)
    else proof = await JobInputGuard.capture(opened, input)
  } catch {
    throw new StaleInputError()
  }
  try {
    connection.transaction(() => {
      if (stopped || getSqlite() !== connection || running.has(id)) throw new StaleInputError()
      const live = getDb().select().from(jobs).where(eq(jobs.id, id)).get()
      if (!live || live.status !== 'paused' || live.payload !== job.payload || live.attempts !== job.attempts) throw new StaleInputError()
      proof?.assertCurrent()
      assertQueuedIntent(connection, job, kind)
      const saved = connection.prepare('SELECT payload_hash,proof FROM job_input_proofs WHERE job_id=?').get(id) as
        { payload_hash: string; proof: string } | undefined
      if (saved && (saved.payload_hash !== payloadHash(job.payload) || (proof && saved.proof !== JSON.stringify(proof.proof))))
        throw new StaleInputError()
      const request = connection.prepare('SELECT sequence FROM job_input_requests WHERE job_id=?').get(id) as { sequence: number }
      if (
        job.dedupeKey &&
        connection.prepare('SELECT 1 FROM job_input_requests WHERE dedupe_key=? AND sequence>?').get(job.dedupeKey, request.sequence)
      )
        throw new StaleInputError()
      setStatus(id, { status: 'queued', runAfter: Date.now() })
    })()
  } finally {
    proof?.dispose()
  }
  canceled.delete(id)
  interrupted.delete(id)
  setImmediate(tick)
}

export function retryJob(id: string): void {
  const db = getDb()
  const job = db.select().from(jobs).where(eq(jobs.id, id)).get()
  if (!job) return
  const durable = kinds.get(job.kind)?.durableOwner
  if (durable) {
    if (running.has(id)) throw new Error('TASK_NOT_PAUSABLE')
    durable.verify(openedJobVault(), id, JSON.parse(job.payload))
  }
  if (kinds.get(job.kind)?.input) watchQueuedIntents()
  yielded.delete(id)
  db.transaction(() => {
    // Synchronous listeners can re-enter input validation through attachment
    // events. Publish only after the queued state and its new intent agree.
    setStatus(
      id,
      {
        status: 'queued',
        attempts: 0,
        error: null,
        runAfter: Date.now(),
        ...(isJobAttemptDiagnosticResult(job.result) ? { result: null } : {})
      },
      false
    )
    if (kinds.get(job.kind)?.input) {
      db.delete(jobSteps).where(eq(jobSteps.jobId, id)).run()
      getSqlite().prepare('DELETE FROM job_input_proofs WHERE job_id=?').run(id)
      advanceInputRequest(id)
    }
    kinds.get(job.kind)?.onRetry?.(JSON.parse(job.payload), id)
  })
  if (kinds.get(job.kind)?.input && running.has(id)) {
    canceled.add(id)
    controllers.get(id)?.abort()
  }
  // 排队中取消的任务没有 execute.finally 清理标记；运行中的旧尝试则必须继续保持取消，防止迟到写回。
  if (!running.has(id)) canceled.delete(id)
  emit('jobs:changed', { ids: [id] })
  setImmediate(tick)
}

/** 排到低谷时段的任务：现在就开始 */
export function runJobNow(id: string): void {
  const job = getDb().select().from(jobs).where(eq(jobs.id, id)).get()
  if (!job || job.status !== 'queued') return
  setStatus(id, { runAfter: Date.now() })
  setImmediate(tick)
}

/** 只合并排队任务的对象 payload，不能改变已经运行的尝试。 */
export function patchQueuedPayload(id: string, patch: Record<string, unknown>): boolean {
  const db = getDb()
  const job = db
    .select()
    .from(jobs)
    .where(and(eq(jobs.id, id), eq(jobs.status, 'queued')))
    .get()
  if (!job) return false
  const payload: unknown = JSON.parse(job.payload)
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false
  const nextPayload = { ...payload, ...patch }
  if (isDeepStrictEqual(payload, nextPayload)) return false
  const write = (): number => {
    const result = db
      .update(jobs)
      .set({
        payload: JSON.stringify(nextPayload),
        updatedAt: Date.now(),
        ...(isJobAttemptDiagnosticResult(job.result) ? { result: null } : {})
      })
      .where(and(eq(jobs.id, id), eq(jobs.status, 'queued')))
      .run()
    if (result.changes && kinds.get(job.kind)?.input) {
      db.delete(jobSteps).where(eq(jobSteps.jobId, id)).run()
      getSqlite().prepare('DELETE FROM job_input_proofs WHERE job_id=?').run(id)
      advanceInputRequest(id)
    }
    return result.changes
  }
  const changes = kinds.get(job.kind)?.input ? db.transaction(write) : write()
  if (changes) emit('jobs:changed', { ids: [id] })
  return changes > 0
}

/** 原件恢复使用完整键查找，复用活动任务及取消尝试的迟到结果隔离。 */
export function retryOrEnqueue(kind: string, payload: unknown, dedupeKey: string): string {
  const matching = getDb()
    .select()
    .from(jobs)
    .where(and(eq(jobs.kind, kind), eq(jobs.dedupeKey, dedupeKey)))
    .orderBy(desc(jobs.createdAt))
    .all()
  const active = matching.find((job) => job.status === 'queued' || job.status === 'running')
  if (active) return active.id
  const previous = matching.find((job) => job.status === 'canceled' || job.status === 'failed')
  if (previous) {
    retryJob(previous.id)
    return previous.id
  }
  return enqueue(kind, payload, { dedupeKey })
}

/** 清理 30 天前已完成 / 已取消的任务记录；待发布候选的安全构建回执随 candidate pin 保留。 */
export function pruneJobs(): void {
  getDb()
    .delete(jobs)
    .where(
      and(
        inArray(jobs.status, ['done', 'canceled']),
        lte(jobs.updatedAt, Date.now() - 30 * 86_400_000),
        sql`NOT EXISTS (SELECT 1 FROM governance_actions c WHERE c.job_id=${jobs.id})`,
        sql`NOT EXISTS (SELECT 1 FROM index_pins p WHERE p.owner_type='candidate'
        AND p.manifest_id=json_extract(CASE WHEN json_valid(${jobs.result}) THEN ${jobs.result} ELSE 'null' END,'$.manifest.id'))`
      )
    )
    .run()
  getSqlite().prepare('DELETE FROM job_steps WHERE job_id NOT IN (SELECT id FROM jobs)').run()
  try {
    const connection = getSqlite()
    connection.transaction(() => pruneJobAttemptDiagnostics(connection))()
  } catch {
    // Diagnostic expiry cannot prevent normal job housekeeping. Retained
    // diagnostic bytes are not claimed erased and can be retried next time.
    log.warn('[jobs]', 'JOB_DIAGNOSTIC_CLEANUP_DEFERRED')
  }
}
