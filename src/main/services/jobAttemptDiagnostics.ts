import { z } from 'zod'
import type Database from 'better-sqlite3'
import { payloadHash, payloadScopeKey } from '../db/derivedPayloads'
import { authorizedPayloadScope, createKnowledgeAccess } from './knowledgeHealth/access'
import { assertRegisteredKnowledgeConnection } from './knowledgeHealth/vault'

const hash = z.string().regex(/^[a-f0-9]{64}$/)
const id = z.string().min(1).max(200)
const counter = z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER)
const integer = counter.int()
const signals = z.enum([
  'SIGHUP',
  'SIGINT',
  'SIGQUIT',
  'SIGILL',
  'SIGTRAP',
  'SIGABRT',
  'SIGIOT',
  'SIGBUS',
  'SIGFPE',
  'SIGKILL',
  'SIGUSR1',
  'SIGSEGV',
  'SIGUSR2',
  'SIGPIPE',
  'SIGALRM',
  'SIGTERM',
  'SIGCHLD',
  'SIGCONT',
  'SIGSTOP',
  'SIGTSTP',
  'SIGTTIN',
  'SIGTTOU',
  'SIGURG',
  'SIGXCPU',
  'SIGXFSZ',
  'SIGVTALRM',
  'SIGPROF',
  'SIGWINCH',
  'SIGIO',
  'SIGPOLL',
  'SIGPWR',
  'SIGSYS',
  'SIGINFO',
  'SIGBREAK',
  'SIGLOST',
  'SIGUNUSED'
])
const phases = ['IMPORT', 'CONFIGURE', 'NATIVE_FRAMES', 'CONVERT', 'SERIALIZE', 'COMPRESS', 'WRITE'] as const
const phaseSchema = z.enum(phases)
const phaseSampleSchema = z.strictObject({
  phase: phaseSchema,
  cpuSeconds: counter.nullable(),
  elapsedMs: counter.nullable(),
  maxRSSBytes: integer.nullable()
})

/** Internal main-process facts only. Counts describe this operation's actual
 * child process cumulatively, never an unmeasured Python phase or source body. */
export const JobAttemptObservationSchema = z
  .strictObject({
    producer: z.literal('document-worker'),
    state: z.enum(['completed', 'failed']),
    operation: z.enum(['docling', 'native-evidence', 'native-semantic', 'docling-semantic', 'syntax', 'code-semantic']),
    parentPhase: z.enum(['ADMISSION', 'PREPARE', 'SPAWN', 'VERIFY']),
    lastObservedChildPhase: phaseSchema.nullable(),
    phaseSamples: z.array(phaseSampleSchema).max(8),
    cpuLimitKind: z.enum(['watchdog', 'os_signal', 'terminal_validation', 'remaining_budget']).nullable(),
    cpuSeconds: counter.nullable(),
    elapsedMs: counter.nullable(),
    maxRSSBytes: integer.nullable(),
    exitCode: z.number().int().min(-2147483648).max(2147483647).nullable(),
    exitSignal: signals.nullable(),
    componentProfileHash: hash.nullable()
  })
  .superRefine((value, ctx) => {
    if (value.state === 'completed' && (value.parentPhase !== 'VERIFY' || value.cpuLimitKind !== null))
      ctx.addIssue({ code: 'custom', message: 'OBSERVATION_COMPLETION_INVALID' })
    if (value.lastObservedChildPhase !== (value.phaseSamples.at(-1)?.phase ?? null))
      ctx.addIssue({ code: 'custom', message: 'OBSERVATION_PHASE_BINDING_INVALID' })
    let previous = -1
    const known: { cpuSeconds: number | null; elapsedMs: number | null; maxRSSBytes: number | null } = {
      cpuSeconds: null,
      elapsedMs: null,
      maxRSSBytes: null
    }
    for (const sample of value.phaseSamples) {
      const index = phases.indexOf(sample.phase)
      if (index <= previous) ctx.addIssue({ code: 'custom', message: 'OBSERVATION_PHASE_ORDER_INVALID' })
      previous = index
      for (const key of ['cpuSeconds', 'elapsedMs', 'maxRSSBytes'] as const) {
        const measurement = sample[key]
        if (measurement === null) continue
        if (known[key] !== null && measurement < known[key])
          ctx.addIssue({ code: 'custom', message: 'OBSERVATION_MEASUREMENT_ORDER_INVALID' })
        known[key] = measurement
      }
    }
    // CPU and peak RSS share the child's cumulative basis. Once actually
    // observed, the operation summary cannot erase or understate that sample.
    // Parent elapsed time deliberately is not compared to a child clock origin.
    for (const key of ['cpuSeconds', 'maxRSSBytes'] as const) {
      const observed = known[key],
        summary = value[key]
      if (observed !== null && (summary === null || summary < observed))
        ctx.addIssue({ code: 'custom', message: 'OBSERVATION_CUMULATIVE_SUMMARY_INVALID' })
    }
  })
export type JobAttemptObservation = z.infer<typeof JobAttemptObservationSchema>

const rootSchema = z.strictObject({ vaultId: id, entityType: z.enum(['source', 'note']), entityId: id })
const bindingSchema = z.strictObject({
  jobId: id,
  attempt: integer.positive(),
  requestSequence: integer.positive(),
  proofGeneration: id,
  payloadHash: hash,
  root: rootSchema,
  sourceHash: hash,
  sourceEpoch: integer,
  policyEpoch: integer,
  parserHash: hash.nullable(),
  persistenceScope: z.strictObject({ rootType: z.enum(['source', 'note']), rootId: id, lifecycle: z.string().min(1).max(1024) })
})
export type JobAttemptDiagnosticBinding = z.infer<typeof bindingSchema>
export const JobAttemptFailureSchema = z
  .strictObject({
    schema: z.literal('job-attempt-failure-v1'),
    measurementScope: z.literal('per-operation-process-cumulative-v1'),
    binding: bindingSchema,
    completedStages: z.array(JobAttemptObservationSchema).max(6),
    failure: JobAttemptObservationSchema,
    createdAt: integer
  })
  .superRefine((value, ctx) => {
    if (value.failure.state !== 'failed' || value.completedStages.some((stage) => stage.state !== 'completed'))
      ctx.addIssue({ code: 'custom', message: 'OBSERVATION_STATE_INVALID' })
    const operations = value.completedStages.map((stage) => stage.operation)
    if (new Set(operations).size !== operations.length || operations.includes(value.failure.operation))
      ctx.addIssue({ code: 'custom', message: 'OBSERVATION_OPERATION_REPEATED' })
  })
const MAX_RECEIPT_BYTES = 8192
const RETENTION_MS = 30 * 86_400_000
const issuers = new WeakMap<object, (observation: unknown) => boolean>()

/** Registration carries no permission DTO. Only the actual executing queue
 * closure can recheck and derive its current input/proof/persistence binding. */
export function bindJobAttemptDiagnostics(context: object, current: () => JobAttemptDiagnosticBinding) {
  let binding: string | null = null
  const completed: JobAttemptObservation[] = []
  let failure: JobAttemptObservation | null = null
  const assertBinding = (): JobAttemptDiagnosticBinding => {
    const value = bindingSchema.parse(current()),
      encoded = JSON.stringify(value)
    if (binding !== null && binding !== encoded) throw new Error('ATTEMPT_OBSERVATION_STALE')
    binding = encoded
    return value
  }
  const observe = (value: unknown): boolean => {
    try {
      if (failure || issuers.get(context) !== observe) return false
      const observation = JobAttemptObservationSchema.parse(value)
      assertBinding()
      if (completed.some((stage) => stage.operation === observation.operation)) return false
      if (observation.state === 'completed') {
        if (completed.length >= 6) return false
        completed.push(observation)
      } else failure = observation
      return true
    } catch {
      // Diagnostics never change the execution or its original failure.
      return false
    }
  }
  issuers.set(context, observe)
  return {
    /** Each method belongs to exactly this context, including among two real
     * live roots. A previous method cannot sign for a new attempt's receiver. */
    observeAttempt(this: object, observation: unknown): boolean {
      return this === context && issuers.get(context) === observe ? observe(observation) : false
    },
    serializeFailure(): string | null {
      if (!failure || issuers.get(context) !== observe) return null
      try {
        const value = JobAttemptFailureSchema.parse({
          schema: 'job-attempt-failure-v1',
          measurementScope: 'per-operation-process-cumulative-v1',
          binding: assertBinding(),
          completedStages: completed,
          failure,
          createdAt: Date.now()
        })
        const encoded = JSON.stringify(value)
        return Buffer.byteLength(encoded) <= MAX_RECEIPT_BYTES ? encoded : null
      } catch {
        return null
      }
    },
    dispose(): void {
      if (issuers.get(context) === observe) issuers.delete(context)
      completed.length = 0
      failure = null
      binding = null
    }
  }
}

/** Only this namespace may be cleared; candidate/build/other job results keep
 * their existing ownership, retry and retention semantics. */
export function isJobAttemptDiagnosticResult(value: string | null): boolean {
  if (!value) return false
  try {
    return JSON.parse(value)?.schema === 'job-attempt-failure-v1'
  } catch {
    return false
  }
}

function diagnosticRows(connection: Database.Database) {
  return connection
    .prepare(
      `SELECT id,status,attempts,payload,result FROM jobs
    WHERE json_extract(CASE WHEN json_valid(result) THEN result ELSE 'null' END,'$.schema')='job-attempt-failure-v1'`
    )
    .all() as {
    id: string
    status: string
    attempts: number
    payload: string
    result: string
  }[]
}
const parseReceipt = (value: string) => {
  if (Buffer.byteLength(value) > MAX_RECEIPT_BYTES) throw new Error('ATTEMPT_OBSERVATION_LIMIT')
  return JobAttemptFailureSchema.parse(JSON.parse(value))
}
const expired = (createdAt: number, now: number): boolean => createdAt > now || now - createdAt >= RETENTION_MS

/** Failed jobs themselves are retained. Their bounded diagnostic bytes expire
 * under the existing 30-day housekeeping window. */
export function pruneJobAttemptDiagnostics(connection: Database.Database): void {
  const now = Date.now()
  for (const row of diagnosticRows(connection)) {
    let remove: boolean
    try {
      remove = expired(parseReceipt(row.result).createdAt, now)
    } catch {
      remove = true
    }
    if (remove) connection.prepare('UPDATE jobs SET result=NULL WHERE id=? AND result=?').run(row.id, row.result)
  }
}

/** Reauthorize retained fingerprints at real lifecycle changes and cold open.
 * An expired, missing or changed grant never survives in this namespace. */
export function enforceJobAttemptDiagnosticLifetime(connection: Database.Database, vaultId: string): void {
  // Check the live owner before reading even an empty namespace. Ordinary job
  // progress cannot require authorizing representations when no retained
  // diagnostic exists; nonempty namespaces still use the full policy below.
  assertRegisteredKnowledgeConnection(connection, vaultId)
  const rows = diagnosticRows(connection)
  if (!rows.length) return
  const access = createKnowledgeAccess(connection, vaultId),
    now = Date.now()
  for (const row of rows) {
    let retained = false
    try {
      const receipt = parseReceipt(row.result),
        binding = receipt.binding
      const proofRow = connection.prepare('SELECT generation,payload_hash,proof FROM job_input_proofs WHERE job_id=?').get(row.id) as
        { generation: string; payload_hash: string; proof: string } | undefined
      const request = connection.prepare('SELECT sequence FROM job_input_requests WHERE job_id=?').get(row.id) as
        { sequence: number } | undefined
      const proof = proofRow ? JSON.parse(proofRow.proof) : null
      const scope = authorizedPayloadScope(access.authorize({ rootRef: binding.root, purpose: 'persistence', sink: { type: 'local' } }))
      retained =
        row.status === 'failed' &&
        row.id === binding.jobId &&
        row.attempts === binding.attempt &&
        binding.root.vaultId === vaultId &&
        !expired(receipt.createdAt, now) &&
        proofRow?.generation === binding.proofGeneration &&
        proofRow.payload_hash === binding.payloadHash &&
        payloadHash(row.payload) === binding.payloadHash &&
        request?.sequence === binding.requestSequence &&
        proof?.original?.snapshotHash === binding.sourceHash &&
        proof?.original?.sourceEpoch === binding.sourceEpoch &&
        proof?.policyEpoch === binding.policyEpoch &&
        proof?.parserHash === binding.parserHash &&
        proof?.original?.root?.vaultId === binding.root.vaultId &&
        proof?.original?.root?.entityType === binding.root.entityType &&
        proof?.original?.root?.entityId === binding.root.entityId &&
        scope !== null &&
        payloadScopeKey(scope) === payloadScopeKey(binding.persistenceScope) &&
        payloadScopeKey(scope) === payloadScopeKey(proof.persistenceScope)
    } catch {
      // Invalid historical structures cannot certify retention.
    }
    if (!retained) connection.prepare('UPDATE jobs SET result=NULL WHERE id=? AND result=?').run(row.id, row.result)
  }
}
