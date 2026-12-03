import { z } from 'zod'
import { BudgetSchema, DomainIdSchema, Sha256Schema } from '@shared/ragCore'
import { payloadHash, payloadScopeKey, readDerivedPayload } from '../../db/derivedPayloads'
import { freeze } from '../ai/representationEncoding'
import type { TraceRetention } from './traceRetentionRead'
import type { SourceOriginalReadRuntime } from './evaluationReadRuntime'

function fail(code: string): never {
  throw new Error(code)
}
/** A Main-created receipt for existing inputs. It never grants generation and
 * is authenticated against the consumed preview by the durable job reader. */
export const ExistingEvaluationScoringSchema = z.strictObject({
  mode: z.literal('score_existing'),
  pipelineHash: Sha256Schema,
  inputEnvironmentHash: Sha256Schema,
  executions: z
    .array(
      z.strictObject({
        matrixCellId: DomainIdSchema,
        executionAttemptId: DomainIdSchema,
        executionHash: Sha256Schema,
        messageHash: Sha256Schema.nullable(),
        traceHash: Sha256Schema
      })
    )
    .min(1)
    .max(100000),
  originalBindingsHash: Sha256Schema,
  pendingExecutionIds: z.array(DomainIdSchema).min(1).max(100000),
  budget: BudgetSchema,
  controlHash: Sha256Schema
})
export type ExistingEvaluationScoring = z.infer<typeof ExistingEvaluationScoringSchema>
export const EvaluationJobPayloadSchema = z.strictObject({
  version: z.literal('knowledge-evaluation-job-v1'),
  vaultId: z.string().min(1),
  actor: z.string().min(1).max(128),
  previewId: DomainIdSchema,
  evalPlanId: DomainIdSchema,
  evalRunId: DomainIdSchema,
  scoring: ExistingEvaluationScoringSchema.optional()
})
export type EvaluationJobPayload = z.infer<typeof EvaluationJobPayloadSchema>

/** No caller supplied receipt/actor/model field is authority. */
export function assertEvaluationJobOwnerIn(opened: SourceOriginalReadRuntime, jobId: string): EvaluationJobPayload {
  opened.assertNamespace()
  const row = opened.connection
    .prepare(
      `SELECT j.payload,r.id run_id,r.eval_plan_id,c.actor,c.preview_id,c.request_hash,c.receipt,
    p.confirmation_actor,p.confirmation_preview_id,p.confirmation_request_hash,p.execution_policy,p.plan_hash,p.control_hash,p.judge_binding,
    v.content_hash,v.consumed_at,v.availability,v.impact_payload_id,v.payload_scope_key
    FROM jobs j JOIN eval_runs r ON r.job_id=j.id JOIN eval_plans p ON p.id=r.eval_plan_id
    JOIN knowledge_work_confirmations c ON c.job_id=j.id JOIN change_previews v ON v.id=c.preview_id
    WHERE j.id=? AND j.kind='knowledge.evaluate' AND v.action='evaluate'`
    )
    .get(jobId) as
    | {
        payload: string
        run_id: string
        eval_plan_id: string
        actor: string
        preview_id: string
        request_hash: string
        receipt: string
        confirmation_actor: string | null
        confirmation_preview_id: string | null
        confirmation_request_hash: string | null
        execution_policy: string | null
        content_hash: string
        consumed_at: number | null
        availability: string
        impact_payload_id: string | null
        payload_scope_key: string | null
        plan_hash: string
        control_hash: string
        judge_binding: string | null
      }
    | undefined
  if (!row) fail('EVALUATION_EXECUTION_UNCONFIRMED')
  const payload = EvaluationJobPayloadSchema.parse(JSON.parse(row.payload)),
    receipt = JSON.parse(row.receipt)
  if (
    payload.vaultId !== opened.vaultId ||
    payload.evalRunId !== row.run_id ||
    payload.evalPlanId !== row.eval_plan_id ||
    payload.actor !== row.actor ||
    payload.actor !== row.confirmation_actor ||
    payload.previewId !== row.preview_id ||
    row.request_hash !== row.content_hash ||
    row.consumed_at === null ||
    row.availability !== 'available' ||
    !row.execution_policy ||
    receipt.vaultId !== opened.vaultId ||
    receipt.jobId !== jobId ||
    receipt.evalRunId !== row.run_id ||
    receipt.evalPlanId !== row.eval_plan_id
  )
    fail('EVALUATION_EXECUTION_UNCONFIRMED')
  const scope = { ownerType: 'artifact' as const, ownerId: `change_preview:${row.preview_id}` as const, lifecycle: 'evaluation-preview-v1' }
  if (row.payload_scope_key !== payloadScopeKey(scope) || !row.impact_payload_id) fail('EVALUATION_EXECUTION_UNCONFIRMED')
  const bytes = readDerivedPayload(opened.connection, row.impact_payload_id, scope)
  if (!bytes || payloadHash(bytes) !== row.content_hash) fail('EVALUATION_EXECUTION_UNCONFIRMED')
  try {
    const preview = JSON.parse(bytes.toString())
    if (
      preview.encoding !== 'evaluation-preview-v1' ||
      preview.vaultId !== opened.vaultId ||
      preview.actor !== payload.actor ||
      preview.namespace !== opened.assertNamespace() ||
      preview.planId !== payload.evalPlanId ||
      preview.planHash !== row.plan_hash ||
      preview.controlHash !== row.control_hash ||
      JSON.stringify(preview.scoring ?? null) !== JSON.stringify(payload.scoring ?? null) ||
      JSON.stringify(preview.executionPolicy) !== row.execution_policy ||
      (preview.judgeBinding ? JSON.stringify(preview.judgeBinding) : null) !== row.judge_binding
    )
      fail('EVALUATION_EXECUTION_UNCONFIRMED')
  } finally {
    bytes.fill(0)
  }
  return freeze(payload)
}

export function assertEvaluationTraceOwnerIn(
  opened: SourceOriginalReadRuntime,
  retention: Extract<TraceRetention, { schemaVersion: 'knowledge-evaluation-retention-v1' }>
): void {
  const { connection } = opened
  const owner = assertEvaluationJobOwnerIn(opened, retention.jobId)
  if (owner.actor !== retention.actor || owner.evalRunId !== retention.evalRunId || owner.evalPlanId !== retention.evalPlanId)
    throw new Error('TRACE_OWNER_ENDED')
  const row = connection
    .prepare(
      `SELECT p.control_hash,p.evaluation_mode,r.active_cell_id,r.active_execution_id,m.configuration_id,p.configurations,e.matrix_cell_id terminal_cell_id,e.message_id
    FROM eval_runs r JOIN eval_plans p ON p.id=r.eval_plan_id JOIN eval_expected_matrix m ON m.id=? AND m.plan_id=p.id
    LEFT JOIN eval_execution_attempts e ON e.id=? AND e.run_id=r.id WHERE r.id=? AND r.job_id=?`
    )
    .get(retention.matrixCellId, retention.executionAttemptId, retention.evalRunId, retention.jobId) as
    | {
        control_hash: string
        evaluation_mode: string
        active_cell_id: string | null
        active_execution_id: string | null
        configuration_id: string
        configurations: string
        terminal_cell_id: string | null
        message_id: string | null
      }
    | undefined
  if (
    !row ||
    row.control_hash !== retention.controlHash ||
    row.evaluation_mode !== 'retrieval' ||
    row.message_id !== null ||
    !JSON.parse(row.configurations).some(
      (configuration: { id: string; manifestId: string }) =>
        configuration.id === row.configuration_id && configuration.manifestId === retention.manifestId
    ) ||
    !(
      (row.active_execution_id === retention.executionAttemptId && row.active_cell_id === retention.matrixCellId) ||
      row.terminal_cell_id === retention.matrixCellId
    )
  )
    throw new Error('TRACE_OWNER_ENDED')
}
