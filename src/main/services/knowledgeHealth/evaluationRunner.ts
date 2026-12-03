import { getSqlite } from '../../db'
import { registerJobKind, assertJobExecution, redactedJobFailure, PermanentJobError, JobDeferred, type JobContext } from '../jobs'
import { captureEvaluationJobPlan, readEvaluation } from './evaluation'
import {
  EvaluationJobPayloadSchema,
  assertEvaluationJobOwner,
  claimEvaluationCell,
  assertEvaluationCellLease,
  evaluationDurableJobOwner,
  executeEvaluationRetrievalCell,
  finishEvaluationChatCell,
  failEvaluationCell,
  recoverEvaluationRun,
  type EvaluationJobPayload,
  type EvaluationCellLease
} from './evaluationExecution'
import { claimEvaluationScoring, executeEvaluationScoring, recoverEvaluationScoringRun } from './evaluationScoring'
import { enforceTraceRetention } from './retention'
import { restoreEvaluationDefinitions, restoreCurrentEvaluationDefinitions } from './evaluationDefinitions'
import log from 'electron-log/main'

export const EVALUATION_JOB_KIND = 'knowledge.evaluate'

/** No callback/result supplied by IPC participates in this execution. The
 * queue, immutable plan, ordinary chat and local scorer own each transition. */
async function runEvaluation(raw: EvaluationJobPayload, ctx: JobContext) {
  const payload = EvaluationJobPayloadSchema.parse(raw),
    opened = { connection: getSqlite(), vaultId: payload.vaultId },
    db = opened.connection,
    queue = ctx.executionLease
  if (!queue || !ctx.signal || queue.jobId !== ctx.jobId) throw new PermanentJobError('EVALUATION_QUEUE_UNOWNED')
  assertJobExecution(queue, db, opened.vaultId, 'metadata')
  assertEvaluationJobOwner(opened, queue.jobId)
  restoreEvaluationDefinitions(opened)
  let active: EvaluationCellLease | null = null,
    clock: ReturnType<typeof setTimeout> | undefined
  const deadline = new AbortController(),
    signal = AbortSignal.any([ctx.signal, deadline.signal])
  try {
    db.transaction(() => {
      assertEvaluationJobOwner(opened, queue.jobId)
      const other = db
        .prepare(
          `SELECT 1 FROM eval_runs r JOIN jobs j ON j.id=r.job_id
        WHERE r.eval_plan_id=? AND r.id<>? AND r.status='running' AND j.status='running' LIMIT 1`
        )
        .get(payload.evalPlanId, payload.evalRunId)
      if (other) throw new PermanentJobError('EVALUATION_PLAN_ALREADY_RUNNING')
      db.prepare("UPDATE eval_runs SET status='running',started_at=coalesce(started_at,?),updated_at=? WHERE id=? AND job_id=?").run(
        Date.now(),
        Date.now(),
        payload.evalRunId,
        queue.jobId
      )
    })()
    recoverEvaluationScoringRun(opened, queue, payload.evalRunId)
    const interrupted = recoverEvaluationRun(opened, queue, payload.evalRunId)
    if (interrupted?.messageId) {
      const { recoverEvaluationChatMessage } = await import('../ai/chat')
      recoverEvaluationChatMessage(db, interrupted.messageId)
    }
    let capture = await captureEvaluationJobPlan(opened, payload)
    const runBudget = payload.scoring?.budget ?? capture.plan.budget
    const started = (db.prepare('SELECT started_at FROM eval_runs WHERE id=?').get(payload.evalRunId) as { started_at: number }).started_at,
      remaining = runBudget.maxDurationMs - (Date.now() - started)
    if (remaining <= 0) throw new PermanentJobError('EVALUATION_DURATION_EXCEEDED')
    if (remaining <= 2147483647) clock = setTimeout(() => deadline.abort(new Error('EVALUATION_DURATION_EXCEEDED')), remaining)
    const cells = capture.cells
    for (let index = 0; index < cells.length; index++) {
      if (Date.now() - started > runBudget.maxDurationMs) throw new PermanentJobError('EVALUATION_DURATION_EXCEEDED')
      signal.throwIfAborted()
      assertJobExecution(queue, db, opened.vaultId, 'metadata')
      enforceTraceRetention(db, opened.vaultId)
      const report = await readEvaluation(opened, { planId: payload.evalPlanId }),
        cell = cells[index],
        outcome = report.outcomes?.[index]
      if (!report.outcomes || !report.metrics) throw new PermanentJobError(report.reasonCode ?? 'EVALUATION_REPORT_UNAVAILABLE')
      if (outcome?.status === 'complete' || outcome?.status === 'invalidated') {
        ctx.progress((index + 1) / cells.length)
        continue
      }
      capture = await captureEvaluationJobPlan(opened, payload)
      const bound = payload.scoring?.executions.find((value) => value.matrixCellId === cell.id),
        existing = payload.scoring
          ? bound
            ? { id: bound.executionAttemptId }
            : null
          : (db
              .prepare(
                `SELECT e.id FROM eval_execution_attempts e JOIN eval_runs r ON r.id=e.run_id
        WHERE e.matrix_cell_id=? AND r.eval_plan_id=? AND e.status='complete' AND r.job_id IS NOT NULL AND r.status!='invalidated'
        ORDER BY e.rowid LIMIT 1`
              )
              .get(cell.id, payload.evalPlanId) as { id: string } | undefined)
      let executionId = existing?.id ?? null
      if (!executionId) {
        if (payload.scoring) throw new PermanentJobError('EVALUATION_EXISTING_EXECUTIONS_UNAVAILABLE')
        active = await claimEvaluationCell(opened, queue, { evalRunId: payload.evalRunId, matrixCellId: cell.id, signal })
        const actual = assertEvaluationCellLease(active)
        if (capture.plan.evaluationMode === 'retrieval') {
          const terminal = await executeEvaluationRetrievalCell(active)
          active = null
          if (terminal.status === 'complete') executionId = terminal.executionAttemptId
        } else if (capture.plan.evaluationMode === 'answer' && actual.modelBinding) {
          const { prepareEvaluationChat } = await import('../ai/chat'),
            item = capture.dataset.cases.find((item) => item.caseId === actual.caseId)
          if (!item?.data) throw new PermanentJobError('EVALUATION_CASE_UNAVAILABLE')
          const binding = actual.modelBinding,
            prepared = prepareEvaluationChat(
              {
                conversationId: null,
                projectId: null,
                text: item.data.question,
                providerId: binding.target.providerId,
                model: binding.target.model,
                effort: binding.target.effort,
                web: 'off',
                incognito: false,
                kind: 'chat'
              },
              active
            ),
            terminal = await prepared.run(),
            finished = await finishEvaluationChatCell(active, terminal)
          active = null
          if (finished.status === 'complete') executionId = finished.executionAttemptId
        } else throw new PermanentJobError('EVALUATION_MODE_UNCONFIGURED')
      }
      if (executionId) {
        const scoring = await claimEvaluationScoring(opened, queue, {
          evalRunId: payload.evalRunId,
          executionAttemptId: executionId,
          signal
        })
        await executeEvaluationScoring(scoring)
      }
      ctx.progress((index + 1) / cells.length)
      ctx.yieldPoint()
    }
    signal.throwIfAborted()
    enforceTraceRetention(db, opened.vaultId)
    const report = await readEvaluation(opened, { planId: payload.evalPlanId }),
      state = report.outcomes?.some((outcome) => outcome.status === 'invalidated')
        ? 'invalidated'
        : report.metrics?.overall.validN === cells.length
          ? 'complete'
          : 'partial'
    assertJobExecution(queue, db, opened.vaultId, 'metadata')
    db.prepare('UPDATE eval_runs SET status=?,updated_at=? WHERE id=? AND job_id=?').run(state, Date.now(), payload.evalRunId, queue.jobId)
    return {
      vaultId: opened.vaultId,
      evalPlanId: payload.evalPlanId,
      evalRunId: payload.evalRunId,
      status: state,
      frozenN: cells.length,
      validN: report.metrics?.overall.validN ?? null,
      unscoredN: report.metrics?.overall.unscoredN ?? null
    }
  } catch (error) {
    if (error instanceof JobDeferred) throw error
    if (active) failEvaluationCell(active, signal.aborted ? 'failed' : 'blocked')
    const job = db.prepare('SELECT status FROM jobs WHERE id=?').get(queue.jobId) as { status: string } | undefined
    if (job?.status === 'running' && !ctx.signal.aborted) {
      // A budget timeout closes only genuine outstanding claims. Pause/cancel
      // leaves its claims intact for the next actual queue lease to recover.
      recoverEvaluationScoringRun(opened, queue, payload.evalRunId)
      const code = error instanceof Error ? error.message : '',
        state = /CHANGED|STALE|UNAVAILABLE|UNAUTHORIZED|RESTRICTED|BINDING/.test(code) ? 'invalidated' : 'blocked'
      db.prepare('UPDATE eval_runs SET status=?,updated_at=? WHERE id=? AND job_id=?').run(
        state,
        Date.now(),
        payload.evalRunId,
        queue.jobId
      )
    }
    throw redactedJobFailure(error, 'EVALUATION_EXECUTION_FAILED')
  } finally {
    if (clock) clearTimeout(clock)
  }
}

export function registerEvaluationJob(): void {
  try {
    restoreCurrentEvaluationDefinitions()
  } catch {
    log.warn('[knowledge-evaluation] saved definitions unavailable')
  }
  registerJobKind<EvaluationJobPayload>(EVALUATION_JOB_KIND, {
    executionOwner: true,
    pausable: true,
    durableOwner: evaluationDurableJobOwner,
    maxAttempts: 1,
    retryOnRestart: true,
    title: () => 'Knowledge evaluation',
    run: runEvaluation,
    onCancel(raw) {
      const payload = EvaluationJobPayloadSchema.parse(raw),
        opened = { connection: getSqlite(), vaultId: payload.vaultId },
        row = opened.connection.prepare('SELECT job_id FROM eval_runs WHERE id=?').get(payload.evalRunId) as { job_id: string } | undefined
      if (row) {
        assertEvaluationJobOwner(opened, row.job_id)
        opened.connection.prepare("UPDATE eval_runs SET status='canceled',updated_at=? WHERE id=?").run(Date.now(), payload.evalRunId)
      }
    },
    onRetry(raw, jobId) {
      const payload = EvaluationJobPayloadSchema.parse(raw),
        opened = { connection: getSqlite(), vaultId: payload.vaultId }
      if (!jobId) throw new PermanentJobError('EVALUATION_QUEUE_UNOWNED')
      assertEvaluationJobOwner(opened, jobId)
      opened.connection
        .prepare("UPDATE eval_runs SET status='queued',updated_at=? WHERE id=? AND job_id=?")
        .run(Date.now(), payload.evalRunId, jobId)
    }
  })
}
