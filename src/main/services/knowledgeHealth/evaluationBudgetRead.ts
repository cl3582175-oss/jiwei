import { BudgetSchema, type EvaluationPlan } from '@shared/ragCore'
import { EvaluationAuthorizationObservationV2Schema } from '@shared/evaluationRetrievalObservation'
import { exceedsUsdBudget } from '@shared/money'
import { payloadHash } from '../../db/derivedPayloads'
import { assertEvaluationJobOwnerIn } from './evaluationJobRead'
import type { EvaluationDetailReadRuntime } from './evaluationRead'

type Totals = { calls: number; tokens: number; usd: number }
type Usage = {
  id: string
  purpose: string
  model: string
  provider_id: string | null
  input_tokens: number
  output_tokens: number
  cost: number | null
}
type Attempt = {
  id: string
  calls: number | null
  tokens: number | null
  usd: number | null
}
type Execution = Attempt & {
  matrix_cell_id: string
  source_bindings: string
  authorization_observation: string | null
  trace_refs: string
}
type Run = {
  id: string
  job_id: string | null
  job_status: string | null
  budget: string
  started_at: number | null
  updated_at: number
  active_execution_id: string | null
  active_scoring_id: string | null
  answer_embedding_reserved_usd: number
  generation_reserved_calls: number | null
  generation_reserved_tokens: number | null
  generation_reserved_usd: number | null
  judge_reserved_calls: number | null
  judge_reserved_tokens: number | null
  judge_reserved_usd: number | null
}

function readJson(value: string | null): unknown {
  try {
    return JSON.parse(value ?? 'null')
  } catch {
    return null
  }
}

/** A budget verdict requires the ledger for every physical attempt owned by
 * this plan. Reservations do not establish charges. A legacy usage row with
 * no immutable attempt ID, an unfinished response or unpriced usage stays unknown. */
export function readEvaluationBudgetObservation(opened: EvaluationDetailReadRuntime, plan: EvaluationPlan) {
  const db = opened.connection,
    runs = db
      .prepare(
        'SELECT r.*,j.status job_status FROM eval_runs r LEFT JOIN jobs j ON j.id=r.job_id WHERE r.eval_plan_id=? ORDER BY r.created_at,r.id'
      )
      .all(plan.id) as Run[],
    executions = db.prepare(
      `SELECT e.id,e.matrix_cell_id,e.authorization_observation,e.trace_refs,m.source_bindings,
      e.generation_reserved_calls calls,e.generation_reserved_tokens tokens,e.generation_reserved_usd usd
      FROM eval_execution_attempts e JOIN eval_expected_matrix m ON m.id=e.matrix_cell_id AND m.plan_id=?
      WHERE e.run_id=? ORDER BY e.id`
    ),
    scorings = db.prepare(
      'SELECT id,judge_reserved_calls calls,judge_reserved_tokens tokens,judge_reserved_usd usd FROM eval_scoring_attempts WHERE owner_run_id=? ORDER BY id'
    ),
    usage = db.prepare('SELECT id,purpose,model,provider_id,input_tokens,output_tokens,cost FROM ai_usage WHERE run_id=? ORDER BY id'),
    evidence: string[] = []
  let actualUsd = 0,
    observedAttempts = 0,
    withinBudget = true
  if (!runs.length) return null
  for (const run of runs) {
    if (
      !run.job_id ||
      !['done', 'failed', 'canceled'].includes(run.job_status ?? '') ||
      run.active_execution_id !== null ||
      run.active_scoring_id !== null ||
      run.started_at === null ||
      run.updated_at < run.started_at ||
      run.answer_embedding_reserved_usd !== 0
    )
      return null
    const owner = (() => {
        try {
          return assertEvaluationJobOwnerIn(opened, run.job_id!)
        } catch {
          return null
        }
      })(),
      budget = BudgetSchema.safeParse(readJson(run.budget)),
      frozenBudget = owner?.scoring?.budget ?? plan.budget
    if (
      !owner ||
      owner.evalPlanId !== plan.id ||
      owner.evalRunId !== run.id ||
      owner.actor !== opened.actor ||
      !budget.success ||
      budget.data.currency !== 'USD' ||
      JSON.stringify(budget.data) !== JSON.stringify(frozenBudget)
    )
      return null

    const generation = { calls: 0, tokens: 0, usd: 0 },
      judge = { calls: 0, tokens: 0, usd: 0 }
    const add = (
      bucket: Totals,
      attempt: Attempt,
      target: EvaluationPlan['modelBinding'],
      purpose: string,
      actualCalls: number,
      localTokens: number
    ) => {
      const { calls, tokens, usd } = attempt
      if (
        calls === null ||
        tokens === null ||
        usd === null ||
        !Number.isSafeInteger(calls) ||
        calls < 0 ||
        !Number.isSafeInteger(tokens) ||
        tokens < 0 ||
        !Number.isFinite(usd) ||
        usd < 0
      )
        return false
      const rows = usage.all(attempt.id) as Usage[]
      if (rows.length !== actualCalls) return false
      let cost = 0,
        usedTokens = localTokens
      for (const row of rows) {
        if (
          row.purpose !== purpose ||
          !target ||
          row.provider_id !== target.target.providerId ||
          row.model !== target.target.model ||
          !Number.isSafeInteger(row.input_tokens) ||
          row.input_tokens <= 0 ||
          !Number.isSafeInteger(row.output_tokens) ||
          row.output_tokens <= 0 ||
          row.cost === null ||
          !Number.isFinite(row.cost) ||
          row.cost < 0
        )
          return false
        cost += row.cost
        usedTokens += row.input_tokens + row.output_tokens
      }
      if (!Number.isSafeInteger(usedTokens) || !Number.isFinite(cost)) return false
      if (usedTokens > tokens || exceedsUsdBudget(cost, usd)) withinBudget = false
      bucket.calls += calls
      bucket.tokens += tokens
      bucket.usd += usd
      actualUsd += cost
      observedAttempts++
      evidence.push(payloadHash(JSON.stringify({ attempt, rows })))
      return true
    }
    for (const execution of executions.all(plan.id, run.id) as Execution[]) {
      const observation = EvaluationAuthorizationObservationV2Schema.safeParse(readJson(execution.authorization_observation))
      if (!observation.success) return null
      const seen = observation.data
      if (
        seen.state !== 'complete' ||
        seen.planId !== plan.id ||
        seen.runId !== run.id ||
        seen.matrixCellId !== execution.matrix_cell_id ||
        seen.executionAttemptId !== execution.id ||
        seen.controlHash !== plan.controlHash ||
        seen.sourceBindingsHash !== payloadHash(execution.source_bindings) ||
        seen.physicalAttemptCount !== execution.calls
      )
        return null
      if (seen.queryEmbeddingInvocationCount !== 0) {
        const refs = readJson(execution.trace_refs),
          trace = Array.isArray(refs) && refs.length === 1 && typeof refs[0] === 'string' ? opened.readTrace?.(refs[0]) : null,
          embeddings = trace?.state === 'available' ? trace.payload.queryEmbeddingObservation : null
        if (
          !embeddings ||
          embeddings.state !== 'complete' ||
          payloadHash(JSON.stringify(embeddings)) !== seen.queryEmbeddingObservationHash ||
          embeddings.invocations.some((entry) => entry.sink === 'cloud')
        )
          return null
      }
      if (!add(generation, execution, plan.modelBinding, 'knowledge.evaluate', seen.llmHttpAttemptCount!, seen.queryEmbeddingInputTokens!))
        return null
    }
    for (const scoring of scorings.all(run.id) as Attempt[]) {
      if (
        scoring.calls === null ||
        !add(judge, scoring, plan.judgeBinding?.modelBinding ?? null, 'knowledge-evaluation-judge', scoring.calls, 0)
      )
        return null
    }
    if (
      generation.calls !== run.generation_reserved_calls ||
      generation.tokens !== run.generation_reserved_tokens ||
      judge.calls !== run.judge_reserved_calls ||
      judge.tokens !== run.judge_reserved_tokens ||
      run.generation_reserved_usd === null ||
      run.judge_reserved_usd === null ||
      !Number.isFinite(run.generation_reserved_usd) ||
      !Number.isFinite(run.judge_reserved_usd) ||
      Math.abs(generation.usd - run.generation_reserved_usd) >
        Number.EPSILON * Math.max(1, generation.usd) * Math.max(1, generation.calls) ||
      Math.abs(judge.usd - run.judge_reserved_usd) > Number.EPSILON * Math.max(1, judge.usd) * Math.max(1, judge.calls)
    )
      return null
    if (
      generation.calls + judge.calls > budget.data.maxModelCalls ||
      generation.tokens + judge.tokens > budget.data.maxTokens ||
      exceedsUsdBudget(run.generation_reserved_usd + run.judge_reserved_usd, budget.data.maxCost) ||
      run.updated_at - run.started_at > budget.data.maxDurationMs
    )
      withinBudget = false
    evidence.push(payloadHash(JSON.stringify(run)))
  }
  if (!observedAttempts || !Number.isFinite(actualUsd)) return null
  return { actualUsd, withinBudget, evidenceHash: payloadHash(JSON.stringify(evidence)) }
}
