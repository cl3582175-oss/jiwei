import { z } from 'zod'
import type Database from 'better-sqlite3'
import { v7 as uuidv7 } from 'uuid'
import { DomainIdSchema } from '@shared/ragCore'
import { readExpectedMatrix, readExpectedOutcomesIn, type CurrentEvaluationCase } from './evalMatrixRead'
export * from './evalMatrixRead'

/** Append a terminal attribution to the same measured owner. The original raw
 * observation and its completion order remain unchanged. Restoration or a
 * later retry cannot revive this score; changed conditions need a new plan. */
export function invalidateEvaluationResult(connection: Database.Database, resultId: string, reasonCode: string, now = Date.now()) {
  DomainIdSchema.parse(resultId)
  z.string().min(1).max(2000).parse(reasonCode)
  z.number().int().nonnegative().safe().parse(now)
  return connection.transaction(() => {
    const base = connection.prepare('SELECT * FROM eval_case_results WHERE id=? AND attribution_of IS NULL').get(resultId) as
      Record<string, string | number | null> | undefined
    if (!base) throw new Error('EVALUATION_RESULT_NOT_FOUND')
    const prior = connection
      .prepare('SELECT id,attribution_version FROM eval_case_results WHERE attribution_of=? ORDER BY attribution_version DESC LIMIT 1')
      .get(resultId) as { id: string; attribution_version: number } | undefined
    if (prior) return prior
    const id = uuidv7(),
      value: Record<string, string | number | null> = {
        ...base,
        id,
        attribution_of: resultId,
        attribution_version: 1,
        status: 'invalidated',
        raw_score: null,
        effective_score: null,
        case_verdict: 'invalidated',
        reason_code: reasonCode,
        created_at: now
      }
    delete value.completion_sequence
    connection
      .prepare(
        `INSERT INTO eval_case_results(${Object.keys(value).join(',')}) VALUES(${Object.keys(value)
          .map(() => '?')
          .join(',')})`
      )
      .run(...Object.values(value))
    return { id, attribution_version: 1 }
  })()
}

/** Dependency loss and an expired stored score are observations independent of
 * scorer registration. Persist them before a read can return "unconfigured",
 * so a later restart/registration cannot revive a previously observed loss. */
export function invalidateObservedEvaluationDependencies(
  connection: Database.Database,
  planId: string,
  currentCases: ReadonlyMap<string, CurrentEvaluationCase>,
  now = Date.now()
) {
  const frozen = readExpectedMatrix(connection, planId)
  z.number().int().nonnegative().safe().parse(now)
  if (currentCases.size !== frozen.matrix.caseIds.length || frozen.matrix.caseIds.some((id) => !currentCases.has(id)))
    throw new Error('EVALUATION_CASE_AUTHORITY_INCOMPLETE')
  const rows = connection
    .prepare(
      `SELECT v.id,m.case_id,r.status run_status,s.expires_at
    FROM eval_case_results v JOIN eval_expected_matrix m ON m.id=v.matrix_cell_id JOIN eval_plans p ON p.id=m.plan_id
    JOIN eval_runs r ON r.id=v.run_id AND r.eval_plan_id=p.id
    JOIN eval_execution_attempts e ON e.id=v.execution_attempt_id AND e.run_id=r.id AND e.matrix_cell_id=m.id
    JOIN eval_scoring_attempts s ON s.id=v.scoring_attempt_id AND s.execution_attempt_id=e.id
    WHERE p.id=? AND v.attribution_of IS NULL AND v.status='complete' AND e.status='complete' AND s.status='complete'
    AND v.result_kind=p.result_kind AND v.control_hash=p.control_hash AND v.rubric_hash=p.rubric_hash
    AND r.result_kind=p.result_kind AND r.control_hash=p.control_hash AND r.rubric_hash=p.rubric_hash
    AND r.metric_version=p.metric_version AND s.metric_version=p.metric_version AND s.rubric_hash=p.rubric_hash`
    )
    .all(planId) as { id: string; case_id: string; run_status: string; expires_at: number | null }[]
  connection.transaction(() => {
    for (const row of rows) {
      const current = currentCases.get(row.case_id)!,
        reason =
          current.availability !== 'available'
            ? (current.reasonCode ?? 'DATASET_CASE_UNAVAILABLE')
            : row.run_status === 'invalidated'
              ? 'RUN_INVALIDATED'
              : row.expires_at !== null && row.expires_at <= now
                ? 'SCORING_EXPIRED'
                : null
      if (reason) invalidateEvaluationResult(connection, row.id, reason, now)
    }
  })()
}

/** Main keeps its durable invalidation behavior; child reads use the same
 * selector without this callback and can never append a result/version. */
export function readExpectedOutcomes(connection: Database.Database, planId: string, input: Parameters<typeof readExpectedOutcomesIn>[2]) {
  return readExpectedOutcomesIn(connection, planId, {
    ...input,
    invalidate: (id, reason, now) => invalidateEvaluationResult(connection, id, reason, now)
  })
}
