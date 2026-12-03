import type Database from 'better-sqlite3'
import { lstatSync } from 'node:fs'
import { z } from 'zod'
import { v7 as uuidv7 } from 'uuid'
import { SourceRefSchema, type SourceRef } from '@shared/ragCore'
import {
  ReadTrendsInputSchema,
  QualityTrendsViewSchema,
  TrendPayloadSchema,
  TrendMeasurementSchema,
  type QualityTrendsView,
  type TrendMeasurement
} from '@shared/knowledgeTrends'
import { getSqlite } from '../../db'
import { payloadHash } from '../../db/derivedPayloads'
import { onMainEvent } from '../../events'
import { userId } from '../device'
import { captureTerminalTrendJob } from '../jobs'
import type { OpenedRepresentationVault } from '../ai/representationStore'
import { registeredVaultId } from '../vaultIdentity'
import { createKnowledgeAccess } from './access'
import { assertRegisteredKnowledgeConnection } from './vault'
import { jobConfigurationHash } from './jobInput'
import { datasetDependencyRoots } from './datasetDependencies'
import type { HealthErrorCode, HealthResult } from '@shared/knowledgeHealth'
import { healthContext } from './healthContext'
import { notifyHealthCommit } from './notifications'

const hash = (value: unknown) => payloadHash(JSON.stringify(value))
type Snapshot = {
  id: string
  sequence: number
  actor: string
  captured_at: number
  window_start: number
  window_end: number
  trigger_kind: 'vault' | 'health_check' | 'processing' | 'evaluation'
  job_id: string | null
  plan_id: string | null
  payload: string | null
  availability: string
}
type Capture = {
  sampleKey: string
  trigger: Snapshot['trigger_kind']
  roots: SourceRef[]
  measurements: TrendMeasurement[]
  start: number
  end: number
  jobId?: string
  attempt?: number
  requestSequence?: number | null
  proofGeneration?: string | null
  planId?: string
}
function current(opened: OpenedRepresentationVault, actor = userId()) {
  if (getSqlite() !== opened.connection || !opened.connection.open) throw new Error('WRONG_VAULT')
  assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
  if (actor !== userId()) throw new Error('RESTRICTED')
  return createKnowledgeAccess(opened.connection, opened.vaultId)
}
function authorizeRoots(opened: OpenedRepresentationVault, roots: readonly SourceRef[]) {
  const access = current(opened)
  for (const root of roots) {
    if (root.vaultId !== opened.vaultId) throw new Error('WRONG_VAULT')
    const metadata = access.visibleMetadata(root)
    const persistence = access.authorize({ rootRef: root, purpose: 'persistence', sink: { type: 'local' } })
    if (
      !metadata ||
      metadata.private ||
      persistence.decision !== 'allowed' ||
      persistence.retention.bodyStorage !== 'persistent' ||
      (persistence.retention.expiresAt !== null && persistence.retention.expiresAt <= Date.now()) ||
      access.authorize({ rootRef: root, purpose: 'semantic_judgment', sink: { type: 'local' } }).decision !== 'allowed'
    )
      throw new Error('RESTRICTED')
  }
}
function rootsOf(opened: OpenedRepresentationVault, id: string) {
  return (
    opened.connection
      .prepare('SELECT root_type,root_id FROM quality_trend_roots WHERE snapshot_id=? ORDER BY root_type,root_id')
      .all(id) as { root_type: string; root_id: string }[]
  ).map((row) => SourceRefSchema.parse({ vaultId: opened.vaultId, entityType: row.root_type, entityId: row.root_id }))
}
function planOwner(opened: OpenedRepresentationVault, actor: string, planId: string) {
  const row = opened.connection.prepare('SELECT confirmation_actor FROM eval_plans WHERE id=?').get(planId) as
    { confirmation_actor: string | null } | undefined
  if (!row) throw new Error('NOT_FOUND')
  if (row.confirmation_actor !== actor) throw new Error('RESTRICTED')
}
/** Strict numeric metadata may retain its identity tombstone. Configuration
 * and dataset-derived comparison hashes live only inside the erasable payload. */
export function enforceQualityTrendLifetime(opened: OpenedRepresentationVault): void {
  current(opened)
  const rows = opened.connection
    .prepare("SELECT id,actor,trigger_kind,plan_id,payload FROM quality_trend_snapshots WHERE availability='available'")
    .all() as Pick<Snapshot, 'id' | 'actor' | 'trigger_kind' | 'plan_id' | 'payload'>[]
  opened.connection.transaction(() => {
    for (const row of rows) {
      let available = true
      try {
        TrendPayloadSchema.parse(JSON.parse(row.payload!))
        const roots = rootsOf(opened, row.id)
        if (!['vault', 'evaluation'].includes(row.trigger_kind) && !roots.length) throw new Error('RESTRICTED')
        authorizeRoots(opened, roots)
        if (row.plan_id) planOwner(opened, row.actor, row.plan_id)
      } catch {
        available = false
      }
      if (!available)
        opened.connection
          .prepare("UPDATE quality_trend_snapshots SET payload=NULL,availability='unavailable' WHERE id=? AND availability='available'")
          .run(row.id)
    }
  })()
}
function persist(opened: OpenedRepresentationVault, capture: Capture, assertOwner: () => void = () => {}) {
  const actor = userId(),
    payload = JSON.stringify(TrendPayloadSchema.parse(capture.measurements))
  if (Buffer.byteLength(payload) > 65536 || capture.roots.length > 20000) throw new Error('RESOURCE_LIMIT')
  return opened.connection.transaction(() => {
    current(opened, actor)
    assertOwner()
    authorizeRoots(opened, capture.roots)
    if (capture.planId) planOwner(opened, actor, capture.planId)
    if (opened.connection.prepare('SELECT 1 FROM quality_trend_snapshots WHERE sample_key=?').get(capture.sampleKey)) return false
    const id = uuidv7()
    opened.connection
      .prepare(
        `INSERT INTO quality_trend_snapshots(id,actor,sample_key,captured_at,window_start,window_end,
      trigger_kind,job_id,attempt,request_sequence,proof_generation,plan_id,payload,availability) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'available')`
      )
      .run(
        id,
        actor,
        capture.sampleKey,
        Date.now(),
        capture.start,
        capture.end,
        capture.trigger,
        capture.jobId ?? null,
        capture.attempt ?? null,
        capture.requestSequence ?? null,
        capture.proofGeneration ?? null,
        capture.planId ?? null,
        payload
      )
    for (const root of new Map(capture.roots.map((root) => [JSON.stringify(root), root])).values())
      opened.connection
        .prepare('INSERT INTO quality_trend_roots(snapshot_id,root_type,root_id) VALUES(?,?,?)')
        .run(id, root.entityType, root.entityId)
    return true
  })()
}
function measurement(
  metric: TrendMeasurement['metric'],
  value: number | null,
  unit: TrendMeasurement['unit'],
  configurationHash: string,
  options: Partial<Pick<TrendMeasurement, 'state' | 'reasonCode' | 'denominator' | 'sampleCount' | 'dimension' | 'definitionHash'>> = {}
): TrendMeasurement {
  const valid =
    value !== null &&
    Number.isFinite(value) &&
    Math.abs(value) <= Number.MAX_SAFE_INTEGER &&
    (value >= 0 || ['evaluation_official', 'evaluation_diagnostic'].includes(metric))
  return TrendMeasurementSchema.parse({
    metric,
    value: valid ? value : null,
    unit,
    configurationHash,
    definitionHash: hash(['quality-trend-v1', metric, unit]),
    dimension: 'all',
    denominator: null,
    sampleCount: valid ? 1 : 0,
    state: valid ? 'known' : 'unknown',
    reasonCode: valid ? null : 'OBSERVATION_UNAVAILABLE',
    ...options
  })
}
/** Samples the actual attested SQLite main and WAL, not allocated source assets
 * or whole-vault usage. Missing WAL is zero only when its physical absence was
 * observed. Other stat failures remain unknown. No historical backfill. */
export function captureVaultTrend(opened: OpenedRepresentationVault): boolean {
  const access = current(opened),
    epoch = access.policyStamp().epoch,
    path = assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId),
    start = Date.now(),
    config = hash('sqlite-main-wal-bytes-v1')
  const size = (name: string, absentIsZero = false) => {
    try {
      const stat = lstatSync(name)
      return stat.isFile() && Number.isSafeInteger(stat.size) ? stat.size : null
    } catch (error) {
      return absentIsZero && (error as NodeJS.ErrnoException).code === 'ENOENT' ? 0 : null
    }
  }
  const measurements = [
    measurement('sqlite_main_bytes', size(path), 'bytes', config),
    measurement('sqlite_wal_bytes', size(`${path}-wal`, true), 'bytes', config)
  ]
  const previous = opened.connection
    .prepare("SELECT window_end FROM quality_trend_snapshots WHERE actor=? AND trigger_kind='vault' ORDER BY sequence DESC LIMIT 1")
    .get(userId()) as { window_end: number } | undefined
  const end = Date.now(),
    from = previous?.window_end ?? start
  const ledger = opened.connection.prepare('SELECT cost FROM ai_usage WHERE at>=? AND at<? ORDER BY rowid').all(from, end) as {
    cost: number | null
  }[]
  const known = ledger.length > 0 && ledger.every((row) => row.cost !== null && Number.isFinite(row.cost) && row.cost >= 0)
  measurements.push(
    measurement(
      'usage_estimated_usd',
      known ? ledger.reduce((total, row) => total + row.cost!, 0) : null,
      'USD',
      hash('ai-usage-estimate-v1'),
      {
        state: known ? 'estimated' : 'unknown',
        sampleCount: ledger.length,
        denominator: ledger.length,
        reasonCode: known ? null : 'COST_UNKNOWN'
      }
    )
  )
  measurements.push(measurement('actual_billed_usd', null, 'USD', hash('billing-not-collected-v1'), { reasonCode: 'NOT_BILLING' }))
  return persist(opened, { sampleKey: `vault:${uuidv7()}`, trigger: 'vault', roots: [], measurements, start: from, end }, () => {
    if (current(opened).policyStamp().epoch !== epoch || assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId) !== path)
      throw new Error('PERMISSION_CHANGED')
  })
}
const healthPayload = z.strictObject({
  vaultId: z.string(),
  policyEpoch: z.number().int().nonnegative(),
  detectorSet: z.array(z.string()),
  targets: z.array(z.strictObject({ ref: SourceRefSchema, epoch: z.number().int().nonnegative() })).max(20000)
})
function captureHealth(owner: ReturnType<typeof captureTerminalTrendJob>): boolean {
  const input = healthPayload.parse(owner.payload),
    opened = owner.opened,
    db = opened.connection
  if (owner.status !== 'done' || input.vaultId !== opened.vaultId || input.policyEpoch !== current(opened).policyStamp().epoch) return false
  authorizeRoots(
    opened,
    input.targets.map((target) => target.ref)
  )
  let wrote = false
  for (const target of input.targets) {
    const checks = db
      .prepare(
        `SELECT c.id,c.detector_version,c.checked_at,c.manifest_id FROM health_checks c
      JOIN health_observations o ON o.check_id=c.id WHERE o.metric='check_completed' AND json_valid(o.unit_ref)
      AND json_extract(o.unit_ref,'$.jobId')=? AND json_type(o.unit_ref,'$.receiptDigest')='text' AND c.root_type=? AND c.root_id=? ORDER BY c.rowid`
      )
      .all(owner.jobId, target.ref.entityType, target.ref.entityId) as {
      id: string
      detector_version: string
      checked_at: number
      manifest_id: string | null
    }[]
    for (const check of checks) {
      const config = hash({ detectors: input.detectorSet, manifestId: check.manifest_id }),
        measurements: TrendMeasurement[] = []
      const rows = db
        .prepare('SELECT metric,value,unit,denominator FROM health_observations WHERE check_id=? ORDER BY rowid')
        .all(check.id) as { metric: string; value: number | null; unit: string; denominator: number | null }[]
      for (const row of rows) {
        const coverage = ['original', 'parsed', 'chunk', 'lexical_index', 'vector_index'].includes(row.metric)
        if (!coverage && row.metric !== 'processing_failures') continue
        const unit = TrendMeasurementSchema.shape.unit.safeParse(row.unit)
        if (!unit.success) continue
        const denom = row.denominator,
          reason = denom === null ? 'DENOMINATOR_UNKNOWN' : denom === 0 ? 'ZERO_DENOMINATOR' : null
        measurements.push(
          measurement(
            coverage ? (`coverage_${row.metric}` as TrendMeasurement['metric']) : 'processing_failures',
            reason ? null : row.value,
            unit.data,
            config,
            {
              denominator: denom,
              reasonCode: reason ?? (row.value === null ? 'OBSERVATION_UNAVAILABLE' : null),
              definitionHash: hash([check.detector_version, row.metric, row.unit]),
              sampleCount: row.value === null ? 0 : 1
            }
          )
        )
      }
      if (measurements.length)
        wrote =
          persist(
            opened,
            {
              sampleKey: `health:${check.id}`,
              trigger: 'health_check',
              roots: [target.ref],
              measurements,
              start: check.checked_at,
              end: check.checked_at,
              jobId: owner.jobId,
              attempt: owner.attempt
            },
            owner.assertCurrent
          ) || wrote
    }
  }
  return wrote
}
function captureProcessing(owner: ReturnType<typeof captureTerminalTrendJob>): boolean {
  const root = owner.input?.root
  if (!root || owner.requestSequence === null || owner.proofGeneration === null) return false
  const opened = owner.opened,
    config = jobConfigurationHash(opened.connection),
    now = Date.now()
  authorizeRoots(opened, [root])
  const rows = opened.connection
    .prepare(`SELECT * FROM processing_stage_events WHERE job_id=? AND root_type=? AND root_id=? ORDER BY rowid`)
    .all(owner.jobId, root.entityType, root.entityId) as {
    id: string
    attempt: number
    stage: string
    status: string
    started_at: number | null
    ended_at: number | null
    created_at: number
    reason_code: string | null
  }[]
  const measured: TrendMeasurement[] = [
    measurement('task_failure', owner.status === 'failed' ? 1 : owner.status === 'done' ? 0 : null, 'ratio', config, {
      denominator: 1,
      reasonCode: owner.status === 'canceled' ? 'OBSERVATION_UNAVAILABLE' : null
    })
  ]
  const facts = new Map(rows.filter((row) => row.attempt === Math.max(...rows.map((row) => row.attempt))).map((row) => [row.stage, row]))
  for (const row of facts.values()) {
    const dimension = TrendMeasurementSchema.shape.dimension.safeParse(row.stage)
    if (!dimension.success || row.status === 'running') continue
    const reversed =
      row.started_at !== null && ((row.ended_at !== null && row.ended_at < row.started_at) || row.created_at < row.started_at)
    const duration =
      row.started_at !== null && row.ended_at !== null && !reversed && row.reason_code !== 'EXECUTION_INTERRUPTED'
        ? row.ended_at - row.started_at
        : null
    measured.push(
      measurement('task_duration_ms', duration, 'ms', config, {
        dimension: dimension.data,
        reasonCode: duration === null ? (reversed ? 'CLOCK_REVERSED' : 'DURATION_NOT_MEASURED') : null
      })
    )
  }
  if (!facts.size) measured.push(measurement('task_duration_ms', null, 'ms', config, { reasonCode: 'DURATION_NOT_MEASURED' }))
  return persist(
    opened,
    {
      sampleKey: `processing:${owner.jobId}:${owner.requestSequence}:${owner.proofGeneration}:${owner.attempt}`,
      trigger: 'processing',
      roots: [root],
      measurements: measured,
      start: now,
      end: now,
      jobId: owner.jobId,
      attempt: owner.attempt,
      requestSequence: owner.requestSequence,
      proofGeneration: owner.proofGeneration
    },
    owner.assertCurrent
  )
}
async function captureEvaluation(owner: ReturnType<typeof captureTerminalTrendJob>, signal: AbortSignal): Promise<boolean> {
  const { assertEvaluationJobOwner } = await import('./evaluationExecution')
  signal.throwIfAborted()
  current(owner.opened)
  owner.assertCurrent()
  const actual = assertEvaluationJobOwner(owner.opened, owner.jobId),
    actor = userId()
  if (actual.actor !== actor) return false
  const opened = owner.opened,
    epoch = current(opened).policyStamp().epoch,
    config = jobConfigurationHash(opened.connection)
  const assertOwner = () => {
    signal.throwIfAborted()
    current(opened, actor)
    owner.assertCurrent()
    if (
      current(opened).policyStamp().epoch !== epoch ||
      jobConfigurationHash(opened.connection) !== config ||
      JSON.stringify(assertEvaluationJobOwner(opened, owner.jobId)) !== JSON.stringify(actual)
    )
      throw new Error('PERMISSION_CHANGED')
  }
  const { readEvaluation } = await import('./evaluation')
  assertOwner()
  const { readFrozenDataset } = await import('./datasets')
  assertOwner()
  const planRow = opened.connection.prepare('SELECT * FROM eval_plans WHERE id=?').get(actual.evalPlanId) as { dataset_version_id: string }
  const dataset = await readFrozenDataset(opened, { versionId: planRow.dataset_version_id })
  assertOwner()
  dataset.assertCurrent()
  const dependencies = () => {
    const db = opened.connection
    const cases = db.prepare('SELECT scope FROM eval_cases WHERE version_id=? ORDER BY id').all(planRow.dataset_version_id) as {
      scope: string
    }[]
    const atoms = db
      .prepare('SELECT root_type,root_id FROM eval_evidence_atoms WHERE dataset_version_id=? ORDER BY id')
      .all(planRow.dataset_version_id) as { root_type: string; root_id: string }[]
    const stored = db
      .prepare('SELECT baseline_manifest_id,candidate_manifest_id,configurations FROM eval_plans WHERE id=?')
      .get(actual.evalPlanId) as { baseline_manifest_id: string; candidate_manifest_id: string; configurations: string }
    const manifestRoots = [stored.baseline_manifest_id, stored.candidate_manifest_id].flatMap(
      (id) =>
        db.prepare('SELECT root_type,root_id FROM index_manifest_entries WHERE manifest_id=? ORDER BY root_type,root_id').all(id) as {
          root_type: string
          root_id: string
        }[]
    )
    const parsers = z
      .array(z.object({ parserBindings: z.array(z.object({ rootRef: SourceRefSchema })).optional() }))
      .parse(JSON.parse(stored.configurations))
      .flatMap(
        (configuration) =>
          configuration.parserBindings?.map((binding) => ({ root_type: binding.rootRef.entityType, root_id: binding.rootRef.entityId })) ??
          []
      )
    return datasetDependencyRoots(opened.vaultId, cases, [...atoms, ...manifestRoots, ...parsers])
  }
  const roots = dependencies(),
    sourceEpochs = () =>
      roots.map((root) =>
        opened.connection
          .prepare('SELECT epoch FROM source_input_epochs WHERE root_type=? AND root_id=?')
          .get(root.entityType, root.entityId)
      ),
    capturedEpochs = JSON.stringify(sourceEpochs()),
    capturedPlan = JSON.stringify(planRow)
  const assertObservation = () => {
    assertOwner()
    dataset.assertCurrent()
    authorizeRoots(opened, roots)
    if (
      JSON.stringify(sourceEpochs()) !== capturedEpochs ||
      JSON.stringify(dependencies()) !== JSON.stringify(roots) ||
      JSON.stringify(opened.connection.prepare('SELECT * FROM eval_plans WHERE id=?').get(actual.evalPlanId)) !== capturedPlan
    )
      throw new Error('STALE_INPUT')
  }
  assertObservation()
  const report = await readEvaluation(opened, { planId: actual.evalPlanId })
  assertObservation()
  if (!report.plan || !report.metrics) return false
  const plan = report.plan,
    db = opened.connection
  const outcomesIdentity = () =>
    JSON.stringify([
      db
        .prepare(
          'SELECT v.completion_sequence,v.id,v.status,v.attribution_of,v.attribution_version FROM eval_case_results v JOIN eval_runs r ON r.id=v.run_id WHERE r.eval_plan_id=? ORDER BY v.completion_sequence'
        )
        .all(plan.id),
      db
        .prepare(
          'SELECT e.id,e.status FROM eval_execution_attempts e JOIN eval_runs r ON r.id=e.run_id WHERE r.eval_plan_id=? ORDER BY e.rowid'
        )
        .all(plan.id),
      db
        .prepare(
          'SELECT s.id,s.status FROM eval_scoring_attempts s JOIN eval_runs r ON r.id=s.owner_run_id WHERE r.eval_plan_id=? ORDER BY s.rowid'
        )
        .all(plan.id)
    ])
  const capturedOutcomes = outcomesIdentity()
  const { evaluationComparisonBasis } = await import('./evaluationAnalysis')
  assertObservation()
  if (outcomesIdentity() !== capturedOutcomes) throw new Error('STALE_INPUT')
  const metric = report.metrics.overall,
    basis = evaluationComparisonBasis(plan, metric)
  const official = metric.frozenN > 0 ? metric.officialValue : null,
    diagnostic = metric.frozenN > 0 ? metric.diagnosticPartial : null
  const measurements = [
    measurement('evaluation_official', official, 'score', basis, {
      denominator: metric.frozenN,
      sampleCount: metric.validN,
      definitionHash: hash([metric.definitionVersion, metric.unit]),
      reasonCode: official === null ? 'INCOMPLETE_METRIC' : null
    }),
    measurement('evaluation_diagnostic', diagnostic, 'score', basis, {
      denominator: metric.frozenN,
      sampleCount: metric.validN,
      definitionHash: hash([metric.definitionVersion, metric.unit]),
      reasonCode: diagnostic === null ? 'INCOMPLETE_METRIC' : null
    })
  ]
  const now = Date.now()
  return persist(
    opened,
    {
      sampleKey: `evaluation:${actual.evalRunId}:${hash(capturedOutcomes)}`,
      trigger: 'evaluation',
      roots,
      measurements,
      start: now,
      end: now,
      jobId: owner.jobId,
      attempt: owner.attempt,
      planId: actual.evalPlanId
    },
    () => {
      assertObservation()
      if (outcomesIdentity() !== capturedOutcomes) throw new Error('STALE_INPUT')
    }
  )
}

/** Main collection entry point. No renderer route accepts this operation. */
export async function captureTerminalTrendSnapshot(jobId: string, signal: AbortSignal = new AbortController().signal): Promise<boolean> {
  signal.throwIfAborted()
  const owner = captureTerminalTrendJob(jobId)
  if (owner.input) return captureProcessing(owner)
  if (owner.kind === 'knowledge.health_check') return captureHealth(owner)
  if (owner.kind === 'knowledge.evaluate') return captureEvaluation(owner, signal)
  return false
}

let registration: (() => void) | undefined
/** One root startup registration; notifications carry no trusted identity.
 * Existing terminal rows establish the baseline, not invented old samples.
 * The queue's saved owner is resolved afresh for every new terminal transition. */
export function registerTrendSampling(): () => void {
  if (registration) return registration
  let connection: Database.Database | undefined,
    signatures = new Map<string, string>(),
    stopped = false,
    tail = Promise.resolve()
  const cancellation = new AbortController()
  const observe = (initial = false) => {
    if (stopped) return
    const db = getSqlite(),
      vaultId = registeredVaultId(db)
    if (!vaultId) return
    const opened = { connection: db, vaultId }
    current(opened)
    const rows = db
      .prepare(
        `SELECT j.id,j.status,j.attempts,r.sequence,p.generation FROM jobs j
      LEFT JOIN job_input_requests r ON r.job_id=j.id LEFT JOIN job_input_proofs p ON p.job_id=j.id`
      )
      .all() as { id: string; status: string; attempts: number; sequence: number | null; generation: string | null }[]
    const signature = (row: (typeof rows)[number]) => JSON.stringify([row.status, row.attempts, row.sequence, row.generation])
    if (connection !== db || initial) {
      connection = db
      signatures = new Map(rows.map((row) => [row.id, signature(row)]))
      captureVaultTrend(opened)
      return
    }
    const changed = rows.filter((row) => ['done', 'failed', 'canceled'].includes(row.status) && signatures.get(row.id) !== signature(row))
    signatures = new Map(rows.map((row) => [row.id, signature(row)]))
    for (const row of changed) {
      let owner: ReturnType<typeof captureTerminalTrendJob>
      try {
        owner = captureTerminalTrendJob(row.id)
      } catch {
        continue
      }
      tail = tail.then(async () => {
        if (stopped) return
        try {
          current(opened)
          owner.assertCurrent()
          const wrote = owner.input
            ? captureProcessing(owner)
            : owner.kind === 'knowledge.health_check'
              ? captureHealth(owner)
              : owner.kind === 'knowledge.evaluate'
                ? await captureEvaluation(owner, cancellation.signal)
                : false
          if (wrote) {
            captureVaultTrend(opened)
            notifyHealthCommit('trend', opened.vaultId, [owner.jobId])
          }
        } catch {
          /* Missing/stale provenance creates no numeric assertion. */
        }
      })
    }
  }
  const stopEvents = onMainEvent('jobs:changed', () => observe()),
    stopInvalidation = onMainEvent('knowledge:invalidated', () => {
      try {
        const db = getSqlite(),
          vaultId = registeredVaultId(db)
        if (vaultId) enforceQualityTrendLifetime({ connection: db, vaultId })
      } catch {
        /* Vault closing. */
      }
    })
  registration = () => {
    stopped = true
    cancellation.abort()
    stopEvents()
    stopInvalidation()
    registration = undefined
  }
  observe(true)
  return registration
}

/** Reads only actual persisted snapshots; it never recomputes current quality
 * and places that result on a historical run timestamp. Append sequence is
 * causal ordering. A clock reversal, missing value or changed basis breaks it. */
export async function readTrendsIn(opened: OpenedRepresentationVault, actor: string, raw: unknown): Promise<QualityTrendsView> {
  const input = ReadTrendsInputSchema.parse(raw)
  current(opened, actor)
  if (input.vaultId !== opened.vaultId) throw new Error('WRONG_VAULT')
  if (input.source) authorizeRoots(opened, [input.source])
  if (input.planId) planOwner(opened, actor, input.planId)
  enforceQualityTrendLifetime(opened)
  const rows = opened.connection
    .prepare(
      `SELECT s.* FROM quality_trend_snapshots s WHERE s.actor=?
    AND s.captured_at>=? AND s.captured_at<? AND s.sequence>? ${
      input.source ? 'AND EXISTS(SELECT 1 FROM quality_trend_roots r WHERE r.snapshot_id=s.id AND r.root_type=? AND r.root_id=?)' : ''
    }
    ${input.planId ? 'AND s.plan_id=?' : ''} ORDER BY s.sequence LIMIT ?`
    )
    .all(
      actor,
      input.range.from,
      input.range.to,
      input.afterSequence ?? 0,
      ...(input.source ? [input.source.entityType, input.source.entityId] : []),
      ...(input.planId ? [input.planId] : []),
      input.limit + 1
    ) as Snapshot[]
  const started = opened.connection
    .prepare('SELECT captured_at FROM quality_trend_snapshots WHERE actor=? ORDER BY sequence LIMIT 1')
    .get(actor) as { captured_at: number } | undefined
  const page = rows.slice(0, input.limit),
    series = new Map<string, QualityTrendsView['series'][number]>()
  const groupLast = new Map<string, number>(),
    groupUnavailable = new Map<string, number>()
  let unavailableSamples = 0,
    pointCount = 0,
    payloadBytes = 0,
    processed = 0
  for (const row of page) {
    const roots = rootsOf(opened, row.id)
    const scope = row.plan_id ? ('plan' as const) : roots.length ? ('source' as const) : ('vault' as const)
    const group = hash([scope, row.plan_id, roots]),
      last = groupLast.get(group)
    const values = row.payload && row.availability === 'available' ? TrendPayloadSchema.parse(JSON.parse(row.payload)) : []
    const newKeys = values
      .map((value) => hash([scope, row.plan_id, roots, value.metric, value.dimension, value.unit]))
      .filter((key) => !series.has(key))
    if (
      pointCount + values.length > 1000 ||
      payloadBytes + Buffer.byteLength(row.payload ?? '') > 256 * 1024 ||
      series.size + new Set(newKeys).size > 128
    )
      break
    pointCount += values.length
    payloadBytes += Buffer.byteLength(row.payload ?? '')
    processed++
    groupLast.set(group, row.sequence)
    if (!row.payload || row.availability !== 'available') {
      unavailableSamples++
      groupUnavailable.set(group, row.sequence)
      continue
    }
    authorizeRoots(opened, roots)
    for (const value of values) {
      const key = hash([scope, row.plan_id, roots, value.metric, value.dimension, value.unit])
      let item = series.get(key)
      if (!item) {
        item = { key, metric: value.metric, dimension: value.dimension, scope, points: [] }
        series.set(key, item)
      }
      const previous = item.points.at(-1),
        breaks: QualityTrendsView['series'][number]['points'][number]['breakBefore'] = []
      if (!previous) breaks.push(input.afterSequence ? 'range_start' : 'first')
      if (previous && last !== previous.sequence) breaks.push('missing')
      if (previous && (groupUnavailable.get(group) ?? 0) > previous.sequence) breaks.push('authority_unavailable')
      if (value.state === 'unknown' || previous?.measurement.state === 'unknown') breaks.push('missing')
      if (previous) {
        if (row.captured_at < previous.capturedAt || row.window_end < row.window_start) breaks.push('clock_reversed')
        if (value.configurationHash !== previous.measurement.configurationHash) breaks.push('configuration_changed')
        if (value.definitionHash !== previous.measurement.definitionHash) breaks.push('definition_changed')
        if (value.denominator !== previous.measurement.denominator) breaks.push('denominator_changed')
      }
      if (value.denominator === 0 || value.metric === 'evaluation_diagnostic') breaks.push('incomparable')
      item.points.push({
        snapshotId: row.id,
        sequence: row.sequence,
        capturedAt: row.captured_at,
        windowStart: row.window_start,
        windowEnd: row.window_end,
        measurement: value,
        breakBefore: [...new Set(breaks)]
      })
    }
  }
  current(opened, actor)
  const view = QualityTrendsViewSchema.parse({
    vaultId: opened.vaultId,
    range: input.range,
    collectionStartedAt: started?.captured_at ?? null,
    sampling: 'event_observations',
    historicalBackfill: false,
    series: [...series.values()],
    unavailableSamples,
    nextSequence: rows.length > processed ? page[processed - 1]!.sequence : null,
    emptyReason: series.size ? null : started ? 'NO_SAMPLES_IN_RANGE' : 'NOT_COLLECTED',
    diskScope: 'registered_sqlite_main_and_wal_only',
    costScope: 'vault_usage_ledger_unattributed_estimate',
    billingKnown: false
  })
  if (Buffer.byteLength(JSON.stringify(view)) > 1024 * 1024) throw new Error('RESOURCE_LIMIT')
  return view
}

/** Strict public read envelope. Reads cannot trigger a disk/model measurement. */
export async function readTrends(raw: unknown): Promise<HealthResult<QualityTrendsView>> {
  const input = ReadTrendsInputSchema.safeParse(raw)
  if (!input.success) return { ok: false, error: { code: 'INVALID_INPUT', message: 'INVALID_INPUT', retryable: false } }
  try {
    const opened = healthContext(),
      actor = userId(),
      policyEpoch = opened.access.policyStamp().epoch
    const data = await readTrendsIn(opened, actor, input.data)
    current(opened, actor)
    if (opened.access.policyStamp().epoch !== policyEpoch) throw new Error('PERMISSION_CHANGED')
    return { ok: true, data }
  } catch (cause) {
    const safe = new Set(['WRONG_VAULT', 'NOT_FOUND', 'RESTRICTED', 'RESOURCE_LIMIT', 'PERMISSION_CHANGED', 'VAULT_UNAVAILABLE'])
    const code: HealthErrorCode = cause instanceof Error && safe.has(cause.message) ? (cause.message as HealthErrorCode) : 'INTERNAL'
    return { ok: false, error: { code, message: code, retryable: false } }
  }
}
