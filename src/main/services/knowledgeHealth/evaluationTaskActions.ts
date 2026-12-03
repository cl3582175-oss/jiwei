import { z } from 'zod'
import type { TaskActionResult } from '@shared/knowledgeHealth'
import { DomainIdSchema } from '@shared/ragCore'
import { getSqlite } from '../../db'
import type { OpenedRepresentationVault } from '../ai/representationStore'
import { pauseJob, resumeJob, retryJob, cancelJob, isJobExecutionActive } from '../jobs'
import { isBudgetError } from '../agent/usage'
import { assertEvaluationJobOwner, evaluationDurableJobOwner } from './evaluationExecution'
import { captureEvaluationJobPlan, readEvaluationJob } from './evaluation'

const inputSchema = z.strictObject({
  vaultId: z.string().min(1),
  jobId: DomainIdSchema,
  action: z.enum(['pause', 'resume', 'retry', 'cancel'])
})
/** Evaluation is a confirmed multi-source owner. A processing SourceRef is
 * neither required nor borrowed to authorize these real queue transitions. */
export async function evaluationTaskAction(opened: OpenedRepresentationVault, actor: string, raw: unknown): Promise<TaskActionResult> {
  const input = inputSchema.parse(raw)
  if (input.vaultId !== opened.vaultId || getSqlite() !== opened.connection) throw new Error('WRONG_VAULT')
  const payload = assertEvaluationJobOwner(opened, input.jobId)
  if (payload.actor !== actor) throw new Error('RESTRICTED')
  try {
    if (input.action === 'resume' || input.action === 'retry') evaluationDurableJobOwner.verify(opened, input.jobId, payload)
    const before = readEvaluationJob(opened, actor, { jobId: input.jobId })
    if (!before.allowedActions.includes(input.action))
      throw new Error(
        input.action === 'pause' || input.action === 'resume' || isJobExecutionActive(opened.connection, input.jobId)
          ? 'TASK_NOT_PAUSABLE'
          : 'UNSUPPORTED'
      )
    if (input.action === 'pause') pauseJob(input.jobId)
    else if (input.action === 'cancel') cancelJob(input.jobId)
    else if (input.action === 'resume') await resumeJob(input.jobId)
    else {
      const initial = opened.connection.prepare('SELECT status,payload,attempts FROM jobs WHERE id=?').get(input.jobId),
        capture = await captureEvaluationJobPlan(opened, payload)
      opened.connection.transaction(() => {
        if (getSqlite() !== opened.connection) throw new Error('WRONG_VAULT')
        if (
          isJobExecutionActive(opened.connection, input.jobId) ||
          JSON.stringify(opened.connection.prepare('SELECT status,payload,attempts FROM jobs WHERE id=?').get(input.jobId)) !==
            JSON.stringify(initial)
        )
          throw new Error('STALE_INPUT')
        const current = assertEvaluationJobOwner(opened, input.jobId)
        if (current.actor !== actor || current.evalPlanId !== payload.evalPlanId || current.evalRunId !== payload.evalRunId)
          throw new Error('RESTRICTED')
        capture.dataset.assertCurrent()
        capture.assertConfigurationCurrent()
        retryJob(input.jobId)
      })()
    }
  } catch (error) {
    const code = error instanceof Error ? error.message : ''
    if (isBudgetError(error) || code === 'MODEL_BUDGET_EXCEEDED') throw new Error('RESOURCE_LIMIT', { cause: error })
    if (['WRONG_VAULT', 'TASK_NOT_PAUSABLE', 'RESTRICTED', 'UNSUPPORTED', 'STALE_INPUT'].includes(code)) throw error
    if (['MODEL_CREDENTIAL_UNAVAILABLE', 'MODEL_TARGET_UNAUTHORIZED', 'EVALUATION_SOURCE_UNAUTHORIZED'].includes(code))
      throw new Error('RESTRICTED', { cause: error })
    if (code === 'EVALUATION_SCORER_UNCONFIGURED') throw new Error('UNSUPPORTED', { cause: error })
    throw new Error('STALE_INPUT', { cause: error })
  }
  if (getSqlite() !== opened.connection) throw new Error('WRONG_VAULT')
  const current = assertEvaluationJobOwner(opened, input.jobId)
  if (current.actor !== actor || current.evalRunId !== payload.evalRunId) throw new Error('RESTRICTED')
  const status = readEvaluationJob(opened, actor, { jobId: input.jobId }).status,
    expected = input.action === 'pause' ? 'paused' : input.action === 'cancel' ? 'canceled' : 'queued'
  if (status !== expected) throw new Error('STALE_INPUT')
  return { jobId: input.jobId, action: input.action, status: expected, checkpointId: null }
}
