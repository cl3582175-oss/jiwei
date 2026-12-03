import { z } from 'zod'
import { DomainIdSchema, Sha256Schema, type EvaluationPlan, type ExpectedCaseMatrix } from '@shared/ragCore'
import { healthInputs, type HealthInput } from '@shared/knowledgeHealthSchemas'
import type { EvaluationReport } from '@shared/knowledgeHealth'
import { aggregateExpectedMetrics, type ExpectedMetricOutcome } from '@shared/ragMetrics'
import { canonicalGoldSourceBindings } from '@shared/ragEvidenceGold'
import { evaluationFailureCandidates, type EvaluationHumanAttribution } from '@shared/ragEvaluationAnalysis'
import { payloadHash } from '../../db/derivedPayloads'
import { freeze } from '../ai/representationEncoding'
import type { ChatTraceRead } from './persistentTraceRead'
import type { EvaluationReadRuntime, EvaluationReadPagination } from './evaluationReadRuntime'
import { readFrozenDatasetIn, type FrozenDatasetSnapshot } from './datasetRead'
import { readExpectedMatrix, readExpectedOutcomesIn, type CurrentEvaluationCase, type StoredEvaluationPlan } from './evalMatrixRead'
import { decodePlan, evaluationPlanSummary, evaluationMatrixSummary } from './evaluationPlanRead'
import { assertEvaluationJobOwnerIn } from './evaluationJobRead'
import { readStoredEvaluationProtocolIn, type EvaluationReadDefinition } from './evaluationProtocolRead'

const hash = (value: unknown) => payloadHash(JSON.stringify(value))
export interface EvaluationReadSnapshot {
  matrix: ExpectedCaseMatrix
  plan: EvaluationPlan | null
  metrics: ReturnType<typeof aggregateExpectedMetrics> | null
  outcomes: ExpectedMetricOutcome[] | null
  visibleCells: (ExpectedCaseMatrix['cells'][number] & { matrixCellId?: string; outcome?: ExpectedMetricOutcome | null })[]
  reasonCode: string | null
}
export interface EvaluationSnapshotReadRuntime extends EvaluationReadRuntime {
  definitionFor?(plan: EvaluationPlan): EvaluationReadDefinition
  /** Main revalidates its actual current model/configuration/control owners. */
  validateControl?(input: {
    plan: EvaluationPlan
    storedPlan: StoredEvaluationPlan
    matrix: ExpectedCaseMatrix
    dataset: FrozenDatasetSnapshot
  }): void
  observeDependencies?(planId: string, cases: ReadonlyMap<string, CurrentEvaluationCase>): void
  invalidate?: Parameters<typeof readExpectedOutcomesIn>[2]['invalidate']
}
export interface EvaluationDetailReadRuntime extends EvaluationSnapshotReadRuntime {
  readSnapshot?(planId: string): Promise<EvaluationReadSnapshot>
  readAttribution?(resultId: string): Promise<EvaluationHumanAttribution>
  readTrace?(traceId: string): ChatTraceRead
  pagination?: EvaluationReadPagination
}
export function parseEvaluationReadInput(raw: unknown) {
  return z
    .strictObject({
      planId: DomainIdSchema,
      caseIds: z.array(DomainIdSchema).optional(),
      configurationIds: z.array(DomainIdSchema).optional()
    })
    .parse(raw)
}

/** Reads all cells before applying display filters. Original/gold leases are
 * fresh on each call. Missing bodies keep their cell and cannot acquire a new
 * subset hash. A lost dependency appends a terminal attribution, not a score. */
export async function readEvaluationIn(opened: EvaluationSnapshotReadRuntime, raw: unknown): Promise<EvaluationReadSnapshot> {
  const input = parseEvaluationReadInput(raw)
  opened.assertNamespace()
  const frozen = readExpectedMatrix(opened.connection, input.planId)
  const visible = (caseId: string, configurationId: string) =>
    (!input.caseIds || input.caseIds.includes(caseId)) && (!input.configurationIds || input.configurationIds.includes(configurationId))
  if (!frozen.plan.result_kind || !frozen.plan.dataset_hash || !frozen.plan.rubric_hash)
    return freeze({
      matrix: frozen.matrix,
      plan: null,
      metrics: null,
      outcomes: null,
      visibleCells: frozen.matrix.cells.filter((value) => visible(value.caseId, value.configurationId)),
      reasonCode: 'EVALUATION_PROVENANCE_UNKNOWN'
    })
  const plan = decodePlan(frozen.plan, frozen.matrix.caseIds),
    dataset = await readFrozenDatasetIn(opened, { versionId: plan.datasetVersionId })
  if (
    dataset.versionHash !== plan.datasetHash ||
    JSON.stringify(dataset.caseIds) !== JSON.stringify(plan.caseIds) ||
    (dataset.rubricHash !== null && dataset.rubricHash !== plan.rubricHash)
  )
    throw new Error('EVALUATION_DATASET_BINDING_INVALID')
  const states = new Map<string, CurrentEvaluationCase>(
    dataset.cases.map((value) => [value.caseId, { availability: value.availability, reasonCode: value.reasonCode }])
  )
  dataset.assertCurrent()
  opened.observeDependencies?.(plan.id, states)
  dataset.assertCurrent()
  let definition: EvaluationReadDefinition
  try {
    definition = opened.definitionFor ? opened.definitionFor(plan) : readStoredEvaluationProtocolIn(opened, plan)
  } catch {
    return freeze({
      matrix: frozen.matrix,
      plan,
      metrics: null,
      outcomes: null,
      visibleCells: frozen.matrix.cells.filter((value) => visible(value.caseId, value.configurationId)),
      reasonCode: 'EVALUATION_SCORER_UNCONFIGURED'
    })
  }
  let controlReason: string | null = null
  if (opened.validateControl) {
    try {
      opened.validateControl({ plan, storedPlan: frozen.plan, matrix: frozen.matrix, dataset })
    } catch {
      for (const id of states.keys()) states.set(id, { availability: 'restricted', reasonCode: 'EVALUATION_CONTROL_CHANGED' })
    }
  } else controlReason = 'EVALUATION_CONTROL_UNAVAILABLE'
  const cases = new Map(dataset.cases.map((value) => [value.caseId, value]))
  for (const stored of frozen.cells) {
    const value = cases.get(stored.case_id)
    if (value?.data && JSON.stringify(canonicalGoldSourceBindings(value.data.expectedEvidence)) !== stored.source_bindings)
      states.set(stored.case_id, { availability: 'restricted', reasonCode: 'EVALUATION_SOURCE_BINDINGS_INVALID' })
  }
  dataset.assertCurrent()
  const state = readExpectedOutcomesIn(opened.connection, plan.id, {
      dimension: definition.dimension,
      currentCases: states,
      invalidate: opened.invalidate
    }),
    metrics =
      state.outcomes && controlReason === null
        ? aggregateExpectedMetrics(
            state.matrix,
            state.outcomes,
            {
              definitionVersion: definition.metricVersion,
              unit: definition.unit,
              resultKind: plan.resultKind
            },
            dataset.cases.map((value) => ({
              caseId: value.caseId,
              scenario: value.availability === 'available' && value.data ? value.scenario : 'unavailable',
              format: value.availability === 'available' && value.data ? value.format : 'unavailable'
            }))
          )
        : null
  dataset.assertCurrent()
  return freeze({
    matrix: state.matrix,
    plan,
    metrics,
    outcomes: state.outcomes,
    visibleCells: state.matrix.cells
      .map((cell, index) => ({ ...cell, matrixCellId: state.cells[index].id, outcome: state.outcomes?.[index] ?? null }))
      .filter((value) => visible(value.caseId, value.configurationId)),
    reasonCode: state.reasonCode ?? controlReason
  })
}

export async function readEvaluationDetailIn(
  opened: EvaluationDetailReadRuntime,
  raw: HealthInput<'evaluationDetail'>
): Promise<EvaluationReport> {
  const input = healthInputs.evaluationDetail.parse(raw)
  opened.assertNamespace()
  const actor = z
    .string()
    .min(1)
    .max(128)
    .refine((value) => !!value.trim())
    .parse(opened.actor)
  if (input.vaultId !== opened.vaultId) throw new Error('WRONG_VAULT')
  const db = opened.connection,
    row = db
      .prepare(`SELECT r.*,p.confirmation_actor FROM eval_runs r JOIN eval_plans p ON p.id=r.eval_plan_id WHERE r.id=?`)
      .get(input.evalRunId) as
      { eval_plan_id: string; job_id: string | null; status: string; confirmation_actor: string | null } | undefined
  if (!row) throw new Error('NOT_FOUND')
  if (row.confirmation_actor !== null && row.confirmation_actor !== actor) throw new Error('RESTRICTED')
  const empty = (): import('@shared/knowledgeHealth').EvaluationReport => ({
    evalRunId: input.evalRunId,
    evalPlanId: row.eval_plan_id,
    datasetId: null,
    jobId: row.job_id,
    runStatus: 'not_collected',
    plan: null,
    matrix: null,
    metrics: null,
    cells: { items: [], nextCursor: null, total: { state: 'unknown', value: null, reasonCode: 'EVALUATION_PROVENANCE_UNKNOWN' } },
    reasonCode: 'EVALUATION_PROVENANCE_UNKNOWN'
  })
  if (row.confirmation_actor === null || row.job_id === null) return empty()
  const confirmed = assertEvaluationJobOwnerIn(opened, row.job_id)
  if (confirmed.actor !== actor || confirmed.evalRunId !== input.evalRunId || confirmed.evalPlanId !== row.eval_plan_id)
    throw new Error('RESTRICTED')
  const snapshot = opened.readSnapshot
    ? await opened.readSnapshot(row.eval_plan_id)
    : await readEvaluationIn(opened, { planId: row.eval_plan_id })
  if (!snapshot.plan) return empty()
  const dataset = await readFrozenDatasetIn(opened, { versionId: snapshot.plan.datasetVersionId }),
    stored = readExpectedMatrix(db, row.eval_plan_id),
    caseOrder = new Map(snapshot.plan.caseIds.map((id, index) => [id, index + 1])),
    outcomes = new Map(snapshot.outcomes?.map((outcome) => [JSON.stringify(outcome.cell), outcome]) ?? []),
    reviews = new Map(
      (
        db
          .prepare(
            `SELECT a.result_id,a.version,a.note_payload_id,v.matrix_cell_id FROM eval_attribution_reviews a
      JOIN eval_case_results v ON v.id=a.result_id JOIN eval_runs r ON r.id=v.run_id
      WHERE r.eval_plan_id=? AND NOT EXISTS(SELECT 1 FROM eval_attribution_reviews newer WHERE newer.result_id=a.result_id AND newer.version>a.version)`
          )
          .all(row.eval_plan_id) as { result_id: string; version: number; note_payload_id: string | null; matrix_cell_id: string }[]
      ).map((review) => [
        review.result_id,
        { version: review.version, payloadId: review.note_payload_id, matrixCellId: review.matrix_cell_id }
      ])
    ),
    reviewVersions = [...reviews.values()].reduce((values, review) => {
      values.set(review.matrixCellId, Math.max(values.get(review.matrixCellId) ?? 0, review.version))
      return values
    }, new Map<string, number>()),
    cases = new Map(dataset.cases.map((value) => [value.caseId, value])),
    displayed = stored.cells
      .filter((cell) => !input.configurationId || cell.configuration_id === input.configurationId)
      .map((cell) => {
        const value = { planId: cell.plan_id, caseId: cell.case_id, configurationId: cell.configuration_id, repetition: cell.repetition }
        return { stored: cell, cell: value, outcome: outcomes.get(JSON.stringify(value)) ?? null }
      })
      .filter((value) => !input.status || (value.outcome?.status ?? 'not_run') === input.status),
    filters = { status: input.status ?? null, configurationId: input.configurationId ?? null },
    viewHash = hash(
      displayed.map((value) => ({
        id: value.stored.id,
        status: value.outcome?.status ?? null,
        resultId: value.outcome?.resultId ?? null,
        attributionVersion: value.outcome && 'attributionVersion' in value.outcome ? value.outcome.attributionVersion : null,
        humanReview: value.outcome?.resultId ? (reviews.get(value.outcome.resultId) ?? null) : (reviewVersions.get(value.stored.id) ?? null)
      }))
    )
  let offset = 0
  const pageIdentity = hash({
    vaultId: opened.vaultId,
    actor,
    planId: snapshot.plan.id,
    planHash: snapshot.plan.planHash,
    matrixHash: snapshot.matrix.matrixHash,
    viewHash,
    filters,
    pageSize: input.pageSize
  })
  if (opened.pagination) offset = opened.pagination.pageStart('evaluation_detail', pageIdentity, input.cursor)
  else if (input.cursor) {
    try {
      const cursor = z
        .strictObject({
          planId: DomainIdSchema,
          planHash: Sha256Schema,
          matrixHash: Sha256Schema,
          viewHash: Sha256Schema,
          filters: z.unknown(),
          offset: z.number().int().nonnegative().safe()
        })
        .parse(JSON.parse(Buffer.from(input.cursor, 'base64url').toString()))
      if (
        cursor.planId !== snapshot.plan.id ||
        cursor.planHash !== snapshot.plan.planHash ||
        cursor.matrixHash !== snapshot.matrix.matrixHash ||
        cursor.viewHash !== viewHash ||
        JSON.stringify(cursor.filters) !== JSON.stringify(filters)
      )
        throw new Error('INVALID_INPUT')
      offset = cursor.offset
    } catch {
      throw new Error('INVALID_INPUT')
    }
  }
  const selected = displayed.slice(offset, offset + input.pageSize),
    items = await Promise.all(
      selected.map(
        async ({
          stored,
          cell,
          outcome
        }): Promise<
          import('@shared/knowledgeHealth').EvaluationReportCell & {
            attribution: import('@shared/ragEvaluationAnalysis').EvaluationCellAttribution
          }
        > => {
          const value = cases.get(cell.caseId)!,
            executions = db
              .prepare(
                `SELECT e.* FROM eval_execution_attempts e JOIN eval_runs r ON r.id=e.run_id WHERE e.matrix_cell_id=? AND r.eval_plan_id=? ORDER BY e.created_at,e.rowid`
              )
              .all(stored.id, stored.plan_id) as {
              id: string
              run_id: string
              attempt: number
              status: string
              trace_refs: string
              message_id: string | null
            }[],
            scorings = db
              .prepare(
                `SELECT s.* FROM eval_scoring_attempts s JOIN eval_execution_attempts e ON e.id=s.execution_attempt_id
          JOIN eval_runs r ON r.id=e.run_id WHERE e.matrix_cell_id=? AND r.eval_plan_id=? ORDER BY e.created_at,e.rowid,s.attempt`
              )
              .all(stored.id, stored.plan_id) as {
              id: string
              execution_attempt_id: string
              attempt: number
              status: string
              judge_type: string
              metric_version: string
              rubric_hash: string | null
              expires_at: number | null
            }[],
            human = outcome?.resultId
              ? opened.readAttribution
                ? await opened.readAttribution(outcome.resultId)
                : reviews.has(outcome.resultId)
                  ? { state: 'unavailable' as const, version: reviews.get(outcome.resultId)!.version, review: null }
                  : { state: 'none' as const, version: 0, review: null }
              : reviewVersions.has(stored.id)
                ? { state: 'unavailable' as const, version: reviewVersions.get(stored.id)!, review: null }
                : { state: 'none' as const, version: 0, review: null },
            actualTraces = (
              outcome?.resultId
                ? outcome.traceRefs
                : executions
                    .filter((execution) => execution.id === outcome?.executionAttemptId)
                    .flatMap((execution) => z.array(DomainIdSchema).parse(JSON.parse(execution.trace_refs)))
            ).map((id) => ({
              id,
              trace: opened.readTrace?.(id) ?? { state: 'unavailable' as const, reasonCode: 'TRACE_OWNER_UNAVAILABLE' }
            })),
            observations = actualTraces.flatMap(({ id, trace }) =>
              trace.state === 'available' &&
              trace.payload.retention.schemaVersion === 'knowledge-evaluation-retention-v1' &&
              trace.payload.retention.evalPlanId === stored.plan_id &&
              trace.payload.retention.matrixCellId === stored.id
                ? trace.payload.retrieval.map((event) => ({
                    traceId: id,
                    stage: event.stage,
                    status: event.status,
                    reasonCodes: 'reasonCodes' in event.data ? event.data.reasonCodes : []
                  }))
                : []
            )
          return {
            matrixCellId: stored.id,
            cell,
            caseOrdinal: caseOrder.get(cell.caseId) ?? null,
            scenario: value.availability === 'available' && value.data ? value.scenario : 'unavailable',
            format: value.availability === 'available' && value.data ? value.format : 'unavailable',
            mustPass: value.mustPass,
            outcome,
            attribution: { candidates: evaluationFailureCandidates(outcome, observations), human },
            executionAttempts: executions.map((execution) => ({
              executionAttemptId: execution.id,
              evalRunId: execution.run_id,
              attempt: execution.attempt,
              status: execution.status,
              traceRefs: z.array(DomainIdSchema).parse(JSON.parse(execution.trace_refs)),
              messageId: execution.message_id
            })),
            scoringAttempts: scorings.map((scoring) => ({
              scoringAttemptId: scoring.id,
              executionAttemptId: scoring.execution_attempt_id,
              attempt: scoring.attempt,
              status: scoring.status,
              judgeType: scoring.judge_type,
              metricVersion: scoring.metric_version,
              rubricHash: scoring.rubric_hash,
              expiresAt: scoring.expires_at,
              resultIds: (
                db.prepare('SELECT id FROM eval_case_results WHERE scoring_attempt_id=? ORDER BY completion_sequence').all(scoring.id) as {
                  id: string
                }[]
              ).map((result) => result.id)
            }))
          }
        }
      )
    ),
    status: import('@shared/knowledgeHealth').EvaluationRunStatus = [
      'queued',
      'running',
      'paused',
      'complete',
      'partial',
      'blocked',
      'failed',
      'canceled',
      'invalidated'
    ].includes(row.status)
      ? (row.status as import('@shared/knowledgeHealth').EvaluationRunStatus)
      : 'not_collected'
  dataset.assertCurrent()
  opened.assertNamespace()
  const finalOwner = assertEvaluationJobOwnerIn(opened, row.job_id)
  if (JSON.stringify(finalOwner) !== JSON.stringify(confirmed)) throw new Error('STALE_INPUT')
  const metricSummary = snapshot.metrics
    ? ((value) => {
        const { groups: _groups, ...summary } = value
        return summary
      })(snapshot.metrics)
    : null
  return {
    evalRunId: input.evalRunId,
    evalPlanId: row.eval_plan_id,
    datasetId: dataset.datasetId,
    jobId: row.job_id,
    runStatus: status,
    plan: evaluationPlanSummary(snapshot.plan),
    matrix: evaluationMatrixSummary(snapshot.matrix),
    metrics: metricSummary,
    cells: {
      items,
      nextCursor: opened.pagination
        ? opened.pagination.nextPage('evaluation_detail', pageIdentity, { offset, pageSize: input.pageSize, total: displayed.length })
        : offset + input.pageSize < displayed.length
          ? Buffer.from(
              JSON.stringify({
                planId: snapshot.plan.id,
                planHash: snapshot.plan.planHash,
                matrixHash: snapshot.matrix.matrixHash,
                viewHash,
                filters,
                offset: offset + input.pageSize
              })
            ).toString('base64url')
          : null,
      total: { state: 'known', value: displayed.length, unit: 'cell' }
    },
    reasonCode: snapshot.reasonCode
  }
}
