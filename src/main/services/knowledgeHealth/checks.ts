import { notifyHealthCommit } from './notifications'
import { isRegisteredReadScope, activeHealthRegistryId } from './vaultReader'
import { readProcessingHistoryIn } from './processingHistory'
import type { SourceRef } from '@shared/ragCore'
import { type HealthResult, type TaskActionResult, type HealthErrorCode } from '@shared/knowledgeHealth'
import { healthInputs, type HealthInput } from '@shared/knowledgeHealthSchemas'
import { getSqlite } from '../../db'
import { registeredVaultId } from '../vaultIdentity'
import { createKnowledgeAccess } from './access'
import { pauseJob, resumeJob, retryJob, cancelJob, processingJobTarget } from '../jobs'
import { evaluationTaskAction } from './evaluationTaskActions'
import { userId } from '../device'
import { readStrategyReprocessJob, STRATEGY_REPROCESS_JOB } from './strategyWork'

function authorize(ref: SourceRef, conversationId?: string): void {
  const connection = getSqlite()
  if (registeredVaultId(connection) !== ref.vaultId) throw new Error('WRONG_VAULT')
  const visible = createKnowledgeAccess(connection, ref.vaultId).visibleMetadata(ref, conversationId)
  if (!visible || (visible.private && !conversationId)) throw new Error('RESTRICTED')
}
export function readProcessingHistory(ref: SourceRef, conversationId?: string) {
  return readProcessingHistoryIn(healthContext(), ref, conversationId)
}

export async function taskAction(raw: HealthInput<'taskAction'>): Promise<HealthResult<TaskActionResult>> {
  const parsed = healthInputs.taskAction.safeParse(raw)
  if (!parsed.success) return { ok: false, error: { code: 'INVALID_INPUT', message: 'INVALID_INPUT', retryable: false } }
  try {
    const { vaultId, jobId, action } = parsed.data
    const connection = getSqlite()
    if (registeredVaultId(connection) !== vaultId) throw new Error('WRONG_VAULT')
    const localCheck = connection.prepare('SELECT kind,payload,status FROM jobs WHERE id=?').get(jobId) as
      { kind: string; payload: string; status: string } | undefined
    if (localCheck?.kind === 'knowledge.evaluate')
      return { ok: true, data: await evaluationTaskAction({ connection, vaultId }, userId(), parsed.data) }
    if (localCheck?.kind === STRATEGY_REPROCESS_JOB) {
      const owner = userId(),
        current = readStrategyReprocessJob({ connection, vaultId }, owner, { jobId })
      if (action !== 'cancel' || !['queued', 'running'].includes(current.status)) throw new Error('UNSUPPORTED')
      cancelJob(jobId)
      if (getSqlite() !== connection || registeredVaultId(connection) !== vaultId) throw new Error('WRONG_VAULT')
      const canceled = readStrategyReprocessJob({ connection, vaultId }, owner, { jobId })
      if (canceled.status !== 'canceled') throw new Error('UNSUPPORTED')
      return { ok: true, data: { jobId, action, status: 'canceled', checkpointId: null } }
    }
    if (localCheck?.kind === HEALTH_CHECK_KIND) {
      const payload = HealthCheckJobSchema.parse(JSON.parse(localCheck.payload))
      if (payload.vaultId !== vaultId) throw new Error('WRONG_VAULT')
      payload.targets.forEach((target) => authorize(target.ref))
      if (action === 'pause' || action === 'resume') throw new Error('TASK_NOT_PAUSABLE')
      if (action === 'cancel') {
        if (!['queued', 'running'].includes(localCheck.status)) throw new Error('UNSUPPORTED')
        cancelJob(jobId)
      } else {
        if (!['failed', 'canceled'].includes(localCheck.status)) throw new Error('UNSUPPORTED')
        retryJob(jobId)
      }
      const current = connection.prepare('SELECT status FROM jobs WHERE id=?').get(jobId) as { status: 'queued' | 'canceled' }
      if (current.status !== (action === 'cancel' ? 'canceled' : 'queued')) throw new Error('UNSUPPORTED')
      return { ok: true, data: { jobId, action, status: current.status, checkpointId: null } }
    }
    const target = processingJobTarget(jobId)
    if (!target) throw new Error('NOT_FOUND')
    if (!target.ref) throw new Error(action === 'pause' || action === 'resume' ? 'TASK_NOT_PAUSABLE' : 'UNSUPPORTED')
    authorize(target.ref)
    // Only the already-authorized guarded local-preview producers can restart here.
    // In particular legacy ASR must not download engines or initiate cloud work.
    if (!target.safeActions) throw new Error(action === 'pause' || action === 'resume' ? 'TASK_NOT_PAUSABLE' : 'UNSUPPORTED')
    if (action === 'pause') pauseJob(jobId)
    else if (action === 'resume') await resumeJob(jobId)
    else if (action === 'retry') {
      if (target.status !== 'failed' && target.status !== 'canceled') throw new Error('UNSUPPORTED')
      retryJob(jobId)
    } else {
      if (!['queued', 'running', 'paused'].includes(target.status)) throw new Error('UNSUPPORTED')
      cancelJob(jobId)
    }
    if (getSqlite() !== connection || registeredVaultId(connection) !== vaultId) throw new Error('WRONG_VAULT')
    authorize(target.ref)
    const result = processingJobTarget(jobId)!
    return { ok: true, data: { jobId, action, status: result.status === 'done' ? 'complete' : result.status, checkpointId: null } }
  } catch (error) {
    const allowed = new Set(['WRONG_VAULT', 'NOT_FOUND', 'RESTRICTED', 'UNSUPPORTED', 'TASK_NOT_PAUSABLE', 'STALE_INPUT', 'RESOURCE_LIMIT'])
    const code = error instanceof Error && allowed.has(error.message) ? (error.message as HealthErrorCode) : 'INTERNAL'
    return { ok: false, error: { code, message: code, retryable: false } }
  }
}

// T019 local, read-only detectors. Facts are appended; reviews are never reset.
import { createHash } from 'node:crypto'
import { v7 as uuidv7 } from 'uuid'
import { healthContext, healthOperation, visibleRoot } from './healthContext'
import { selectedCheckRefs } from './summary'
import { readHealthEvidence } from './healthEvidence'
import { authorizedPayloadScope } from './access'
import { putDerivedPayload, payloadScopeKey } from '../../db/derivedPayloads'
import type { HealthIssue } from '@shared/knowledgeHealth'
import { DomainIdSchema, Sha256Schema, SourceRefSchema, type SourceLocation } from '@shared/ragCore'
import { z } from 'zod'
import { DetectorSetSchema } from '@shared/knowledgeHealthSchemas'
import { enqueue, registerJobKind, assertJobExecution, redactedJobFailure, type JobContext } from '../jobs'
export const HEALTH_CHECK_DETECTOR_VERSION = 'health-local-v1'
const detectorVersion = HEALTH_CHECK_DETECTOR_VERSION
export const localHealthDetectors: ReadonlySet<string> = new Set(['processing', 'coverage', 'location', 'structure', 'truncation'])
type Finding = {
  category: HealthIssue['category']
  severity: HealthIssue['severity']
  reason: string
  evidence: unknown
  location?: SourceLocation
}
export const HealthCheckJobSchema = z.strictObject({
  vaultId: z.string().min(1),
  policyEpoch: z.number().int().nonnegative(),
  detectorSet: DetectorSetSchema,
  targets: z.array(z.strictObject({ ref: SourceRefSchema, epoch: z.number().int().nonnegative() })),
  work: z
    .strictObject({
      previewId: DomainIdSchema,
      actor: z.string().min(1).max(128),
      requestHash: Sha256Schema,
      maxDurationMs: z.number().int().positive().max(900_000)
    })
    .optional()
})
export const HEALTH_CHECK_KIND = 'knowledge.health_check'
export type HealthCheckJob = z.infer<typeof HealthCheckJobSchema>
export function registerHealthCheckJob(): void {
  registerJobKind<HealthCheckJob>(HEALTH_CHECK_KIND, {
    executionOwner: true,
    lane: 'user',
    maxAttempts: 1,
    retryOnRestart: true,
    title: () => '知识健康检查',
    run: async (raw, ctx) => {
      try {
        return await executeHealthCheck(HealthCheckJobSchema.parse(raw), ctx)
      } catch (error) {
        throw redactedJobFailure(error, 'HEALTH_CHECK_FAILED')
      }
    }
  })
}
export function prepareHealthCheck(raw: HealthInput<'startCheck'>) {
  const input = healthInputs.startCheck.parse(raw)
  if (isRegisteredReadScope(input.scope)) throw new Error('READ_ONLY_SCOPE')
  if (input.selection.type === 'ids' && input.selection.refs.some((ref) => ref.vaultId !== activeHealthRegistryId()))
    throw new Error('WRONG_VAULT')
  const opened = healthContext(),
    refs = selectedCheckRefs(input.selection)
  const targets = refs.map((ref) => {
    const row = opened.connection
      .prepare('SELECT epoch FROM source_input_epochs WHERE root_type=? AND root_id=?')
      .get(ref.entityType, ref.entityId) as { epoch: number } | undefined
    if (!row) throw new Error('STALE_INPUT')
    return { ref, epoch: row.epoch }
  })
  return {
    opened,
    plan: HealthCheckJobSchema.parse({
      vaultId: opened.vaultId,
      policyEpoch: opened.access.policyStamp().epoch,
      detectorSet: input.detectorSet,
      targets
    })
  }
}
export function assertHealthCheckCurrent(opened: ReturnType<typeof healthContext>, input: HealthCheckJob, ref?: SourceRef) {
  if (getSqlite() !== opened.connection || registeredVaultId(opened.connection) !== input.vaultId || opened.vaultId !== input.vaultId)
    throw new Error('WRONG_VAULT')
  if (opened.access.policyStamp().epoch !== input.policyEpoch) throw new Error('PERMISSION_CHANGED')
  const targets = ref
    ? input.targets.filter(
        (target) => target.ref.entityType === ref.entityType && target.ref.entityId === ref.entityId && target.ref.vaultId === ref.vaultId
      )
    : input.targets
  if (ref && targets.length !== 1) throw new Error('STALE_INPUT')
  for (const target of targets) {
    visibleRoot(target.ref)
    const row = opened.connection
      .prepare('SELECT epoch FROM source_input_epochs WHERE root_type=? AND root_id=?')
      .get(target.ref.entityType, target.ref.entityId) as { epoch: number } | undefined
    if (row?.epoch !== target.epoch) throw new Error('STALE_INPUT')
  }
}
export function enqueueHealthCheck(opened: ReturnType<typeof healthContext>, raw: HealthCheckJob, options?: Parameters<typeof enqueue>[2]) {
  const input = HealthCheckJobSchema.parse(raw)
  assertHealthCheckCurrent(opened, input)
  const jobId = enqueue(HEALTH_CHECK_KIND, input, options)
  return {
    vaultId: opened.vaultId,
    jobId,
    status: 'queued' as const,
    actualTargets: input.targets.map((target) => target.ref),
    unprocessed: []
  }
}
export function startCheck(raw: HealthInput<'startCheck'>) {
  return healthOperation('startCheck', raw, () => {
    const { opened, plan } = prepareHealthCheck(raw)
    return enqueueHealthCheck(opened, plan)
  })
}
async function executeHealthCheck(input: HealthCheckJob, ctx: JobContext) {
  const opened = healthContext(),
    refs = input.targets.map((t) => t.ref)
  if (!ctx.executionLease || !ctx.jobId || opened.vaultId !== input.vaultId) throw new Error('WRONG_VAULT')
  const lease = ctx.executionLease
  const workGuard = input.work ? (await import('./checkWork')).healthCheckWorkGuard(opened, input, ctx.jobId) : () => {}
  const workSignal = input.work
    ? AbortSignal.any([...(ctx.signal ? [ctx.signal] : []), AbortSignal.timeout(input.work.maxDurationMs)])
    : ctx.signal
  const deadline = input.work ? performance.now() + input.work.maxDurationMs : null
  const assertOwner = (ref: SourceRef) => {
    workSignal?.throwIfAborted()
    if (deadline !== null && performance.now() > deadline) throw new Error('RESOURCE_LIMIT')
    workGuard()
    assertJobExecution(lease, opened.connection, opened.vaultId, 'metadata')
    assertHealthCheckCurrent(opened, input, ref)
  }
  refs.forEach(assertOwner)
  const actualTargets: SourceRef[] = [],
    unprocessed: { ref: SourceRef; reasonCode: string }[] = []
  const jobId = ctx.jobId
  let lastNotification = 0,
    notificationPending = false
  const notifyProgress = (force = false) => {
    const now = Date.now()
    if (!force && now - lastNotification < 500) {
      notificationPending = true
      return
    }
    notificationPending = false
    lastNotification = now
    notifyHealthCommit('source', opened.vaultId)
  }
  for (let batch = 0; batch < refs.length; batch += 200)
    for (const ref of refs.slice(batch, batch + 200)) {
      assertOwner(ref)
      const evidence = await readHealthEvidence(ref, undefined, workSignal)
      try {
        assertOwner(ref)
        const receiptDigest = createHash('sha256')
          .update(
            JSON.stringify({
              ref,
              targets: input.targets,
              policyEpoch: input.policyEpoch,
              detectors: input.detectorSet,
              ...(input.work ? { workRequestHash: input.work.requestHash } : {}),
              proof: evidence.proof ?? null,
              manifestId: evidence.manifestId
            })
          )
          .digest('hex')
        const receipt = opened.connection
          .prepare(
            "SELECT value FROM health_observations WHERE metric='check_completed' AND json_extract(unit_ref,'$.jobId')=? AND json_extract(unit_ref,'$.receiptDigest')=?"
          )
          .get(jobId, receiptDigest) as { value: number } | undefined
        if (receipt) {
          actualTargets.push(ref)
          if (receipt.value === 1) unprocessed.push({ ref, reasonCode: 'DETECTOR_UNAVAILABLE' })
          ctx.progress(actualTargets.length / refs.length)
          continue
        }
        const findings: Finding[] = [],
          observations: { metric: string; value: number | null; unit: string; denominator: number | null; reason: string | null }[] = []
        const unavailable = (metric: string, reason = 'DETECTOR_UNAVAILABLE') =>
          observations.push({ metric, value: null, unit: 'unit', denominator: null, reason })
        for (const detector of new Set(input.detectorSet)) {
          if (detector === 'processing') {
            const facts = readProcessingHistory(ref).facts,
              latest = [...new Map(facts.map((f) => [f.stage, f])).values()]
            for (const fact of latest.filter((f) => f.status === 'failed'))
              findings.push({ category: 'processing', severity: 'error', reason: 'PROCESSING_FAILED', evidence: fact })
            if (!latest.length) unavailable('processing', 'NOT_CHECKED')
            else
              observations.push({
                metric: 'processing_failures',
                value: latest.filter((f) => f.status === 'failed').length,
                unit: 'unit',
                denominator: latest.length,
                reason: 'HISTORY_NOT_CURRENT_READINESS'
              })
          } else if (detector === 'coverage') {
            if (evidence.reasonCode === 'INDEX_STALE')
              findings.push({
                category: 'coverage',
                severity: 'warning',
                reason: 'INDEX_STALE',
                evidence: { original: evidence.proof, revision: evidence.revision?.revision }
              })
            for (const measured of evidence.coverageMeasurements) {
              observations.push({
                metric: measured.metric,
                value: measured.value.value,
                unit: measured.unit,
                denominator: measured.denominator.value,
                reason: measured.value.state === 'known' ? null : measured.value.reasonCode
              })
              if (
                ['parsed', 'chunk'].includes(measured.metric) &&
                measured.value.state === 'known' &&
                measured.denominator.state === 'known' &&
                measured.value.value < measured.denominator.value
              )
                findings.push({
                  category: 'coverage',
                  severity: 'warning',
                  reason: 'CONTENT_NOT_COVERED',
                  evidence: {
                    metric: measured.metric,
                    inventory: evidence.inventory,
                    unitSpans: evidence.revision?.units.flatMap((u) => u.unit.orderedSpans) ?? []
                  }
                })
            }
          } else if (detector === 'location' && evidence.revision) {
            for (const { unit } of evidence.revision.units)
              for (const span of unit.orderedSpans) {
                if (span.location.validationStatus === 'invalid')
                  findings.push({
                    category: 'location',
                    severity: 'warning',
                    reason: 'LOCATION_INVALID',
                    evidence: span,
                    location: span.location
                  })
                else if (span.location.precision === 'unknown')
                  findings.push({
                    category: 'location',
                    severity: 'warning',
                    reason: 'LOCATION_MISSING',
                    evidence: span,
                    location: span.location
                  })
              }
          } else if (detector === 'structure' && evidence.revision?.sourceIR) {
            for (const issue of evidence.revision.sourceIR.issues.filter((i) => i.code === 'STRUCTURE_CROSSING'))
              findings.push({ category: 'structure', severity: issue.severity, reason: issue.code, evidence: issue })
          } else if (detector === 'truncation' && evidence.revision) {
            for (const projection of evidence.revision.projections.filter(
              (p) => p.coverageState === 'partial' && p.reasonCode === 'EMBEDDING_TRUNCATED'
            ))
              findings.push({ category: 'truncation', severity: 'warning', reason: 'EMBEDDING_TRUNCATED', evidence: projection })
            if (!evidence.revision.projections.length) unavailable(detector)
          } else unavailable(detector, evidence.reasonCode === 'RESTRICTED' ? 'RESTRICTED' : 'DETECTOR_UNAVAILABLE')
        }
        evidence.assertCurrent()
        if (healthContext().connection !== opened.connection) throw new Error('WRONG_VAULT')
        opened.connection
          .transaction(() => {
            evidence.assertCurrent()
            assertOwner(ref)
            const now = Date.now(),
              checkId = uuidv7()
            opened.connection
              .prepare(
                'INSERT INTO health_checks(id,root_type,root_id,detector_version,checked_at,manifest_id,result_state,created_at) VALUES(?,?,?,?,?,?,?,?)'
              )
              .run(
                checkId,
                ref.entityType,
                ref.entityId,
                detectorVersion,
                now,
                evidence.manifestId,
                findings.length ? 'partial' : 'unknown',
                now
              )
            for (const observation of observations)
              opened.connection
                .prepare(
                  'INSERT INTO health_observations(id,check_id,unit_ref,metric,value,unit,denominator,reason_code,created_at) VALUES(?,?,?,?,?,?,?,?,?)'
                )
                .run(
                  uuidv7(),
                  checkId,
                  JSON.stringify({ ref, jobId }),
                  observation.metric,
                  observation.value,
                  observation.unit,
                  observation.denominator,
                  observation.reason,
                  now
                )
            opened.connection
              .prepare(
                'INSERT INTO health_observations(id,check_id,unit_ref,metric,value,unit,denominator,reason_code,created_at) VALUES(?,?,?,?,?,?,?,?,?)'
              )
              .run(
                uuidv7(),
                checkId,
                JSON.stringify({ ref, jobId, receiptDigest, ...(input.work ? { workRequestHash: input.work.requestHash } : {}) }),
                'check_completed',
                observations.some((o) => o.value === null) ? 1 : 0,
                'unit',
                null,
                null,
                now
              )
            const unique = new Set<string>()
            for (const finding of findings) {
              const identity = createHash('sha256')
                .update(
                  JSON.stringify({
                    ref,
                    detectorVersion,
                    reason: finding.reason,
                    evidence: finding.evidence,
                    proof: evidence.proof ?? null
                  })
                )
                .digest('hex')
              if (unique.has(identity)) continue
              unique.add(identity)
              let row = opened.connection
                .prepare('SELECT id FROM health_issues WHERE identity_key=? AND deleted_at IS NULL')
                .get(identity) as { id: string } | undefined
              if (!row) {
                row = { id: uuidv7() }
                const scope = authorizedPayloadScope(
                  opened.access.authorize({ rootRef: ref, purpose: 'persistence', sink: { type: 'local' }, conversationId: null })
                )
                const basisPayload = scope
                  ? putDerivedPayload(
                      opened.connection,
                      scope,
                      Buffer.from(
                        JSON.stringify({
                          detectorVersion,
                          reasonCode: finding.reason,
                          proof: evidence.proof ?? null,
                          evidence: finding.evidence
                        })
                      ),
                      now
                    )
                  : null
                const locationPayload =
                  scope && finding.location
                    ? putDerivedPayload(opened.connection, scope, Buffer.from(JSON.stringify(finding.location)), now)
                    : null
                opened.connection
                  .prepare(
                    'INSERT INTO health_issues(id,check_id,root_type,root_id,category,severity,detector_origin,review_status,resolution,availability,created_at,updated_at,reason_code,version,identity_key,payload_scope_key,basis_payload_id,location_payload_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
                  )
                  .run(
                    row.id,
                    checkId,
                    ref.entityType,
                    ref.entityId,
                    finding.category,
                    finding.severity,
                    'detector',
                    'unreviewed',
                    'open',
                    'available',
                    now,
                    now,
                    finding.reason,
                    0,
                    identity,
                    scope ? payloadScopeKey(scope) : null,
                    basisPayload,
                    locationPayload
                  )
              }
              opened.connection
                .prepare('INSERT INTO health_issue_occurrences(id,check_id,issue_id,created_at) VALUES(?,?,?,?)')
                .run(uuidv7(), checkId, row.id, now)
            }
          })
          .immediate()
        notifyProgress()
        actualTargets.push(ref)
        if (observations.some((o) => o.value === null)) unprocessed.push({ ref, reasonCode: 'DETECTOR_UNAVAILABLE' })
        ctx.progress(actualTargets.length / refs.length)
        ctx.yieldPoint()
      } finally {
        evidence.release()
      }
    }
  if (notificationPending) notifyProgress(true)
  return {
    vaultId: opened.vaultId,
    jobId,
    status: unprocessed.length ? ('partial' as const) : ('complete' as const),
    actualTargets,
    unprocessed
  }
}

/** Only actual current-queue owners whose entire selected membership is still visible. */
export function healthCheckTasks(refs: SourceRef[]): import('@shared/knowledgeHealth').JobHandle[] {
  const { connection, vaultId } = healthContext(),
    keys = new Set(refs.map((ref) => JSON.stringify([ref.vaultId, ref.entityType, ref.entityId])))
  const rows = connection
    .prepare("SELECT id,kind,payload,status FROM jobs WHERE status IN ('queued','running','paused') ORDER BY created_at,id")
    .all() as { id: string; kind: string; payload: string; status: 'queued' | 'running' | 'paused' }[]
  return rows.flatMap<import('@shared/knowledgeHealth').JobHandle>((row) => {
    try {
      if (row.kind !== HEALTH_CHECK_KIND) {
        const target = processingJobTarget(row.id)
        if (!target?.ref || !keys.has(JSON.stringify([target.ref.vaultId, target.ref.entityType, target.ref.entityId]))) return []
        visibleRoot(target.ref)
        return [
          {
            vaultId,
            jobId: row.id,
            status: row.status,
            actualTargets: [target.ref],
            unprocessed: [],
            allowedActions: target.safeActions
              ? (row.status === 'paused' ? (['resume', 'cancel'] as const) : (['pause', 'cancel'] as const)).slice()
              : []
          }
        ]
      }
      const input = HealthCheckJobSchema.parse(JSON.parse(row.payload))
      if (
        input.vaultId !== vaultId ||
        !input.targets.every((t) => keys.has(JSON.stringify([t.ref.vaultId, t.ref.entityType, t.ref.entityId])))
      )
        return []
      input.targets.forEach((t) => visibleRoot(t.ref))
      return [
        {
          vaultId,
          jobId: row.id,
          status: row.status,
          actualTargets: input.targets.map((t) => t.ref),
          unprocessed: [],
          allowedActions: row.status === 'paused' ? [] : ['cancel' as const]
        }
      ]
    } catch {
      return []
    }
  })
}
