import { consumeChangePreview, storeChangeConfirmation } from './previewConfirm'
import type Database from 'better-sqlite3'
import { z } from 'zod'
import { v7 as uuidv7 } from 'uuid'
import { AuthorizationContextSchema, DomainIdSchema, SourceRefSchema } from '@shared/ragCore'
import { WorkRequestSchema, type HealthInput } from '@shared/knowledgeHealthSchemas'
import type { JobHandle, WorkPreview, WorkRequest, ReexecutionJobStatus } from '@shared/knowledgeHealth'
import { payloadHash, payloadScopeKey, putDerivedPayload, readDerivedPayload } from '../../db/derivedPayloads'
import { getSqlite } from '../../db'
import { healthContext } from './healthContext'
import { assertRegisteredKnowledgeConnection } from './vault'
import { createKnowledgeAccess } from './access'
import { type OpenedRepresentationVault } from '../ai/representationStore'
import {
  prepareHealthCheck,
  enqueueHealthCheck,
  HealthCheckJobSchema,
  HEALTH_CHECK_KIND,
  HEALTH_CHECK_DETECTOR_VERSION,
  localHealthDetectors,
  type HealthCheckJob
} from './checks'

type Request = Extract<WorkRequest, { type: 'check_ai' }>
const ttl = 600_000,
  budget = { maxTokens: 0, maxModelCalls: 0, maxDurationMs: 900_000, maxCost: 0, currency: 'USD' },
  hash = (value: unknown) => payloadHash(JSON.stringify(value)),
  scopeFor = (id: string) => ({ ownerType: 'artifact' as const, ownerId: `change_preview:${id}` as const, lifecycle: 'work-preview-v1' }),
  connections = new WeakMap<Database.Database, string>()
const ConfirmSchema = z.strictObject({ previewToken: DomainIdSchema, idempotencyKey: z.string().min(16).max(128) }),
  ReceiptSchema = z.strictObject({
    vaultId: z.string().min(1),
    jobId: DomainIdSchema,
    status: z.literal('queued'),
    actualTargets: z.array(SourceRefSchema),
    unprocessed: z.array(z.strictObject({ ref: SourceRefSchema, reasonCode: z.string() }))
  })
function connectionId(db: Database.Database) {
  let id = connections.get(db)
  if (!id) connections.set(db, (id = uuidv7()))
  return id
}
function namespace(opened: OpenedRepresentationVault, actor: string) {
  if (!actor.trim() || actor.length > 128) throw new Error('RESTRICTED')
  if (getSqlite() !== opened.connection) throw new Error('WRONG_VAULT')
  assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
}
function requestOf(raw: unknown): Request {
  const request = WorkRequestSchema.parse(raw)
  if (request.type !== 'check_ai') throw new Error('INVALID_INPUT')
  return { ...request, detectorSet: [...new Set(request.detectorSet)].sort() }
}
function active(opened: OpenedRepresentationVault) {
  return (
    (opened.connection.prepare("SELECT manifest_id,sequence FROM active_index WHERE key='retrieval'").get() as
      { manifest_id: string; sequence: number } | undefined) ?? null
  )
}
function configuration(request: Request) {
  return {
    detectorVersion: HEALTH_CHECK_DETECTOR_VERSION,
    detectorSet: request.detectorSet,
    budget,
    execution: 'local-only-no-model' as const
  }
}
function authorizeTargets(opened: OpenedRepresentationVault, refs: JobHandle['actualTargets']) {
  const access = createKnowledgeAccess(opened.connection, opened.vaultId),
    policy = access.policyStamp()
  return refs.map((ref) => {
    if (ref.vaultId !== opened.vaultId) throw new Error('WRONG_VAULT')
    const visible = access.visibleMetadata(ref)
    if (!visible || visible.private) throw new Error('RESTRICTED')
    const authorization = access.authorize(
      { rootRef: ref, purpose: 'local_preview', sink: { type: 'local' }, conversationId: null },
      policy
    )
    if (authorization.decision !== 'allowed') throw new Error('RESTRICTED')
    return authorization
  })
}
function capture(opened: OpenedRepresentationVault, actor: string, request: Request) {
  namespace(opened, actor)
  const captured = prepareHealthCheck({ scope: { type: 'current' }, selection: request.selection, detectorSet: request.detectorSet })
  if (captured.opened.connection !== opened.connection || captured.opened.vaultId !== opened.vaultId) throw new Error('WRONG_VAULT')
  if (!captured.plan.targets.length) throw new Error('INVALID_INPUT')
  return {
    job: captured.plan,
    active: active(opened),
    authorizations: authorizeTargets(
      opened,
      captured.plan.targets.map((target) => target.ref)
    ),
    configuration: configuration(request)
  }
}
type Snapshot = ReturnType<typeof capture>
type Plan = {
  version: 'health-check-work-v1'
  actor: string
  vaultId: string
  connectionId: string
  request: Request
  snapshot: Snapshot
  preview: WorkPreview
}
type PreviewRow = {
  id: string
  action: string
  availability: string
  payload_scope_key: string | null
  impact_payload_id: string | null
  content_hash: string
  permission_hash: string
  config_hash: string
  expires_at: number
  consumed_at: number | null
}

export function previewCheckWork(opened: OpenedRepresentationVault, actor: string, raw: unknown): WorkPreview {
  const request = requestOf(raw),
    current = capture(opened, actor, request),
    id = uuidv7(),
    now = Date.now(),
    missing = request.detectorSet.filter((detector) => !localHealthDetectors.has(detector)),
    preview: WorkPreview = {
      previewToken: id,
      expiresAt: now + ttl,
      vaultId: opened.vaultId,
      scopeHash: hash(current.job.targets.map((target) => target.ref)),
      baseManifestId: current.active?.manifest_id ?? null,
      permissionHash: hash(current.authorizations),
      configurationHash: hash(current.configuration),
      work: request,
      actualTargets: current.job.targets.map((target) => target.ref),
      requiredCapabilities: [
        { kind: 'runtime', id: HEALTH_CHECK_DETECTOR_VERSION, state: 'available', reasonCode: null },
        ...missing.map((detector) => ({
          kind: 'model' as const,
          id: 'health-detector:' + detector,
          state: 'missing' as const,
          reasonCode: 'AI_DETECTOR_UNAVAILABLE'
        }))
      ],
      unprocessed: missing.length ? current.job.targets.map((target) => ({ ref: target.ref, reasonCode: 'AI_DETECTOR_UNAVAILABLE' })) : [],
      authorizations: current.authorizations,
      cost: missing.length
        ? { state: 'unknown', value: null, reasonCode: 'AI_DETECTOR_UNAVAILABLE' }
        : { state: 'known', value: 0, unit: 'USD' },
      budget: { ...budget },
      budgetState: missing.length ? 'unknown' : 'within',
      evaluation: null
    },
    plan: Plan = {
      version: 'health-check-work-v1',
      actor,
      vaultId: opened.vaultId,
      connectionId: connectionId(opened.connection),
      request,
      snapshot: current,
      preview
    },
    encoded = Buffer.from(JSON.stringify(plan))
  try {
    if (encoded.length > 8 * 1024 * 1024) throw new Error('RESOURCE_LIMIT')
    opened.connection.transaction(() => {
      if (hash(capture(opened, actor, request)) !== hash(current)) throw new Error('STALE_PREVIEW')
      const scope = scopeFor(id),
        payloadId = putDerivedPayload(opened.connection, scope, encoded)
      opened.connection
        .prepare(
          `INSERT INTO change_previews(id,payload_scope_key,action,base_manifest_id,content_hash,permission_hash,config_hash,impact_payload_id,expires_at,availability,created_at) VALUES(?,?,'check_ai',?,?,?,?,?,?,'available',?)`
        )
        .run(
          id,
          payloadScopeKey(scope),
          preview.baseManifestId,
          payloadHash(encoded),
          preview.permissionHash,
          preview.configurationHash,
          payloadId,
          preview.expiresAt,
          now
        )
    })()
  } finally {
    encoded.fill(0)
  }
  return preview
}
function readPlan(opened: OpenedRepresentationVault, actor: string, id: string) {
  namespace(opened, actor)
  DomainIdSchema.parse(id)
  const row = opened.connection.prepare('SELECT * FROM change_previews WHERE id=?').get(id) as PreviewRow | undefined,
    scope = scopeFor(id)
  if (
    !row ||
    row.action !== 'check_ai' ||
    row.availability !== 'available' ||
    !row.impact_payload_id ||
    row.payload_scope_key !== payloadScopeKey(scope)
  )
    throw new Error('STALE_PREVIEW')
  const bytes = readDerivedPayload(opened.connection, row.impact_payload_id, scope)
  if (!bytes || payloadHash(bytes) !== row.content_hash) throw new Error('STALE_PREVIEW')
  try {
    const plan = JSON.parse(bytes.toString()) as Plan,
      request = requestOf(plan.request),
      job = HealthCheckJobSchema.parse(plan.snapshot.job)
    z.array(AuthorizationContextSchema).parse(plan.snapshot.authorizations)
    if (plan.actor !== actor || plan.vaultId !== opened.vaultId) throw new Error('RESTRICTED')
    if (
      plan.version !== 'health-check-work-v1' ||
      job.work ||
      job.vaultId !== opened.vaultId ||
      plan.preview.previewToken !== id ||
      plan.preview.vaultId !== opened.vaultId ||
      plan.preview.expiresAt !== row.expires_at ||
      plan.preview.permissionHash !== row.permission_hash ||
      plan.preview.configurationHash !== row.config_hash ||
      hash(plan.snapshot.authorizations) !== row.permission_hash ||
      hash(plan.snapshot.configuration) !== row.config_hash ||
      hash(configuration(request)) !== row.config_hash ||
      hash(plan.preview.actualTargets) !== plan.preview.scopeHash ||
      hash(job.targets.map((target) => target.ref)) !== plan.preview.scopeHash ||
      hash(plan.preview.work) !== hash(request) ||
      hash(job.detectorSet) !== hash(request.detectorSet) ||
      hash(plan.preview.budget) !== hash(budget) ||
      plan.preview.baseManifestId !== (plan.snapshot.active?.manifest_id ?? null)
    )
      throw new Error('STALE_PREVIEW')
    return { row, plan }
  } catch (error) {
    if (error instanceof Error && error.message === 'RESTRICTED') throw error
    throw new Error('STALE_PREVIEW', { cause: error })
  } finally {
    bytes.fill(0)
  }
}
function confirmed(opened: OpenedRepresentationVault, actor: string, previewId: string, jobId?: string) {
  const row = opened.connection
    .prepare(
      `SELECT c.preview_id,c.job_id,c.receipt,c.request_hash,j.kind,j.payload,j.status FROM knowledge_work_confirmations c JOIN jobs j ON j.id=c.job_id WHERE c.preview_id=? AND c.actor=?`
    )
    .get(previewId, actor) as
    { preview_id: string; job_id: string; receipt: string; request_hash: string; kind: string; payload: string; status: string } | undefined
  if (!row) throw new Error('RESTRICTED')
  const { row: preview, plan } = readPlan(opened, actor, previewId),
    payload = HealthCheckJobSchema.parse(JSON.parse(row.payload)),
    receipt = ReceiptSchema.parse(JSON.parse(row.receipt)),
    { work, ...base } = payload
  if (
    row.kind !== HEALTH_CHECK_KIND ||
    (jobId && row.job_id !== jobId) ||
    row.request_hash !== preview.content_hash ||
    !work ||
    work.previewId !== previewId ||
    work.actor !== actor ||
    work.requestHash !== row.request_hash ||
    work.maxDurationMs !== budget.maxDurationMs ||
    hash(base) !== hash(plan.snapshot.job) ||
    receipt.jobId !== row.job_id ||
    receipt.vaultId !== opened.vaultId ||
    hash(receipt.actualTargets) !== plan.preview.scopeHash ||
    receipt.unprocessed.length
  )
    throw new Error('RESTRICTED')
  authorizeTargets(opened, receipt.actualTargets)
  return { row, plan, payload, receipt }
}
function replay(opened: OpenedRepresentationVault, actor: string, input: z.infer<typeof ConfirmSchema>) {
  namespace(opened, actor)
  const previous = opened.connection
    .prepare(
      `SELECT preview_id FROM knowledge_work_confirmations WHERE actor=? AND (idempotency_key=? OR preview_id=?) ORDER BY idempotency_key=? DESC LIMIT 1`
    )
    .get(actor, input.idempotencyKey, input.previewToken, input.idempotencyKey) as { preview_id: string } | undefined
  if (!previous) return null
  if (previous.preview_id !== input.previewToken) throw new Error('DRAFT_CONFLICT')
  return confirmed(opened, actor, input.previewToken).receipt
}
export function confirmCheckWork(opened: OpenedRepresentationVault, actor: string, raw: HealthInput<'confirmWork'>): JobHandle {
  const input = ConfirmSchema.parse(raw),
    previous = replay(opened, actor, input)
  if (previous) return previous
  const { row, plan } = readPlan(opened, actor, input.previewToken)
  if (plan.preview.budgetState !== 'within' || plan.request.detectorSet.some((detector) => !localHealthDetectors.has(detector)))
    throw new Error('BUDGET_UNVERIFIABLE')
  const check = () => {
      if (connectionId(opened.connection) !== plan.connectionId || hash(capture(opened, actor, plan.request)) !== hash(plan.snapshot))
        throw new Error('STALE_PREVIEW')
    },
    effects: (() => void)[] = []
  check()
  const receipt = opened.connection
    .transaction(() => {
      check()
      const previous = replay(opened, actor, input)
      if (previous) return previous
      const now = Date.now()
      consumeChangePreview(opened.connection, 'check_ai', row.id, now)
      const current = healthContext(),
        receipt = enqueueHealthCheck(
          current,
          { ...plan.snapshot.job, work: { previewId: row.id, actor, requestHash: row.content_hash, maxDurationMs: budget.maxDurationMs } },
          { dedupeKey: 'health-check-work:' + row.id, afterCommit: (effect) => effects.push(effect) }
        )
      storeChangeConfirmation(opened.connection, {
        recordType: 'work_confirmation',
        id: uuidv7(),
        previewId: row.id,
        actor,
        idempotencyKey: input.idempotencyKey,
        createdAt: now,
        jobId: receipt.jobId,
        requestHash: row.content_hash,
        receipt: JSON.stringify(receipt)
      })
      return receipt
    })
    .immediate()
  effects.forEach((effect) => effect())
  return receipt
}

/** The queue owns execution. Frozen metadata only narrows that real lease. */
export function healthCheckWorkGuard(opened: OpenedRepresentationVault, input: HealthCheckJob, jobId: string) {
  if (!input.work) throw new Error('RESTRICTED')
  const { plan, payload } = confirmed(opened, input.work.actor, input.work.previewId, jobId)
  if (hash(payload) !== hash(input)) throw new Error('STALE_INPUT')
  return () => {
    namespace(opened, input.work!.actor)
    if (hash(active(opened)) !== hash(plan.snapshot.active) || hash(configuration(plan.request)) !== plan.preview.configurationHash)
      throw new Error('STALE_INPUT')
  }
}

export function readCheckWorkStatus(opened: OpenedRepresentationVault, actor: string, raw: { jobId: string }): ReexecutionJobStatus {
  namespace(opened, actor)
  const jobId = DomainIdSchema.parse(raw.jobId),
    owner = opened.connection
      .prepare('SELECT preview_id FROM knowledge_work_confirmations WHERE job_id=? AND actor=?')
      .get(jobId, actor) as { preview_id: string } | undefined
  if (!owner) throw new Error('RESTRICTED')
  const { row, payload } = confirmed(opened, actor, owner.preview_id, jobId),
    status: ReexecutionJobStatus['status'] = ['queued', 'running', 'paused', 'failed', 'canceled'].includes(row.status)
      ? (row.status as ReexecutionJobStatus['status'])
      : 'failed',
    result = (status: ReexecutionJobStatus['status'], reasonCodes: string[] = []): ReexecutionJobStatus => ({
      jobId,
      status,
      runId: null,
      parentRunId: null,
      reasonCodes
    })
  if (row.status !== 'done')
    return result(
      status,
      row.status === 'failed'
        ? ['HEALTH_CHECK_FAILED']
        : row.status === 'canceled'
          ? ['CANCELED']
          : status === 'failed'
            ? ['WORK_RESULT_UNAVAILABLE']
            : []
    )
  const observations = opened.connection
    .prepare(
      `SELECT c.root_type,c.root_id,c.detector_version,o.value,o.unit_ref FROM health_observations o JOIN health_checks c ON c.id=o.check_id WHERE o.metric='check_completed' AND json_valid(o.unit_ref) AND json_extract(o.unit_ref,'$.jobId')=? ORDER BY o.rowid`
    )
    .all(jobId) as { root_type: string; root_id: string; detector_version: string; value: number | null; unit_ref: string }[]
  const completed = new Map<string, number>()
  for (const observation of observations) {
    const ref = JSON.parse(observation.unit_ref) as { ref?: unknown; receiptDigest?: unknown; workRequestHash?: unknown },
      parsed = SourceRefSchema.safeParse(ref.ref)
    if (
      !parsed.success ||
      ref.workRequestHash !== row.request_hash ||
      !/^[a-f0-9]{64}$/.test(String(ref.receiptDigest)) ||
      observation.detector_version !== HEALTH_CHECK_DETECTOR_VERSION ||
      ![0, 1].includes(observation.value ?? -1)
    )
      continue
    if (
      parsed.data.vaultId !== opened.vaultId ||
      parsed.data.entityType !== observation.root_type ||
      parsed.data.entityId !== observation.root_id
    )
      continue
    completed.set(hash(parsed.data), observation.value!)
  }
  const actual = payload.targets.map((target) => completed.get(hash(target.ref)))
  if (actual.some((value) => value === undefined)) return result('failed', ['WORK_RESULT_UNAVAILABLE'])
  return actual.some((value) => value === 1) ? result('partial', ['DETECTOR_UNAVAILABLE']) : result('complete')
}
