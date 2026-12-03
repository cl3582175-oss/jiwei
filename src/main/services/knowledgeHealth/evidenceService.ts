import { z } from 'zod'
import type { HealthInput } from '@shared/knowledgeHealthSchemas'
import type { HealthOutputs } from '@shared/knowledgeHealth'
import { readCurrentUserId, userId } from '../device'
import { healthContext, healthOperation } from './healthContext'
import { ClaimReviewService } from './claims'
import { isRegisteredDomainOperation } from './registeredDomainProtocol'
import { activeHealthRegistryId, registeredDomain } from './vaultReader'
import { recordAnswerFeedback } from './feedback'
import { notifyHealthCommit } from './notifications'
import { readAnswerEvidence } from './answerEvidence'
import { readFeedbackEvaluationDraft, saveFeedbackEvaluationDraft as saveEvaluationDraft } from './datasets'

type Operation =
  | 'readClaimReview'
  | 'readClaimReviewHistory'
  | 'readClaimModelJobs'
  | 'previewClaimReview'
  | 'confirmClaimReview'
  | 'prepareClaimModelWork'

function operation<K extends Operation>(
  name: K,
  raw: HealthInput<K>,
  run: (owner: ClaimReviewService, input: HealthInput<K>) => HealthOutputs[K]
) {
  return healthOperation(name, raw, (input) => {
    if (isRegisteredDomainOperation(name) && input.vaultId !== activeHealthRegistryId()) {
      const actor = readCurrentUserId()
      if (!actor) throw new Error('PERMISSION_CHANGED')
      return registeredDomain(name, input, actor) as Promise<HealthOutputs[K]>
    }
    const context = healthContext(),
      actor = userId()
    if (context.vaultId !== input.vaultId) throw new Error('WRONG_VAULT')
    try {
      return run(new ClaimReviewService({ connection: context.connection, vaultId: context.vaultId }, actor), input)
    } catch (cause) {
      if (cause instanceof z.ZodError || cause instanceof SyntaxError) throw new Error('INVALID_INPUT', { cause })
      const code = cause instanceof Error ? cause.message : ''
      if (['CLAIM_RANGE_UNAVAILABLE', 'CLAIM_ANNOTATION_ORIGIN_INVALID', 'DUPLICATE_CLAIM_EVIDENCE'].includes(code))
        throw new Error('INVALID_INPUT', { cause })
      if (['MODEL_SUGGESTION_ALREADY_IMPORTED', 'IDEMPOTENCY_CONFLICT'].includes(code)) throw new Error('DRAFT_CONFLICT', { cause })
      if (/^(?:CLAIM|CONFLICT)_[A-Z_]+_CHANGED$/.test(code)) throw new Error('STALE_INPUT', { cause })
      if (/^(?:CLAIM|CONFLICT)_[A-Z_]*(?:UNAVAILABLE|RESTRICTED)$/.test(code)) throw new Error('RESTRICTED', { cause })
      throw cause
    }
  })
}

export function readClaimReview(raw: HealthInput<'readClaimReview'>) {
  return operation('readClaimReview', raw, (owner, input) => {
    const { vaultId: _vaultId, ...selector } = input
    return owner.read(selector)
  })
}

export function previewClaimReview(raw: HealthInput<'previewClaimReview'>) {
  return operation('previewClaimReview', raw, (owner, { action }) => owner.preview(action))
}

export function readClaimReviewHistory(raw: HealthInput<'readClaimReviewHistory'>) {
  return operation('readClaimReviewHistory', raw, (owner, input) => {
    const { vaultId: _vaultId, ...selector } = input
    return owner.history(selector)
  })
}

export function readClaimModelJobs(raw: HealthInput<'readClaimModelJobs'>) {
  return operation('readClaimModelJobs', raw, (owner, input) => {
    const { vaultId: _vaultId, ...selector } = input
    return owner.modelJobs(selector)
  })
}

export function confirmClaimReview(raw: HealthInput<'confirmClaimReview'>) {
  return operation('confirmClaimReview', raw, (owner, { previewToken, idempotencyKey }) => owner.confirm({ previewToken, idempotencyKey }))
}

export function prepareClaimModelWork(raw: HealthInput<'prepareClaimModelWork'>) {
  return operation('prepareClaimModelWork', raw, (owner, { claimId }) => owner.modelWork({ claimId }))
}

export { readIssueResolution, previewIssueResolution, confirmIssueResolution } from './overviewService'

export function answerEvidence(raw: HealthInput<'answerEvidence'>) {
  return healthOperation('answerEvidence', raw, (input) => {
    // Resolve only the registered selector here. The current namespace owner
    // scans canonical registrations, so foreign dispatch must precede it.
    if (input.vaultId !== activeHealthRegistryId()) {
      const actor = readCurrentUserId()
      if (!actor) throw new Error('PERMISSION_CHANGED')
      return registeredDomain('answerEvidence', input, actor)
    }
    const { connection, vaultId } = healthContext()
    if (input.vaultId !== vaultId) throw new Error('WRONG_VAULT')
    return readAnswerEvidence(connection, vaultId, input.messageId)
  })
}

export function submitFeedback(raw: HealthInput<'submitFeedback'>) {
  return healthOperation('submitFeedback', raw, () => {
    const { connection, vaultId } = healthContext(),
      result = recordAnswerFeedback(connection, vaultId, raw)
    if (result.changed) notifyHealthCommit('issue', vaultId)
    return result.value
  })
}

export function feedbackEvaluationDraft(raw: HealthInput<'feedbackEvaluationDraft'>) {
  return healthOperation('feedbackEvaluationDraft', raw, () => {
    const { connection, vaultId } = healthContext()
    return readFeedbackEvaluationDraft(connection, vaultId, raw)
  })
}

export function saveFeedbackEvaluationDraft(raw: HealthInput<'saveFeedbackEvaluationDraft'>) {
  return healthOperation('saveFeedbackEvaluationDraft', raw, () => {
    const { connection, vaultId } = healthContext()
    if (raw.vaultId !== vaultId) throw new Error('WRONG_VAULT')
    const result = saveEvaluationDraft(connection, vaultId, userId(), raw)
    if (result.changed) notifyHealthCommit('draft', vaultId)
    return result.value
  })
}
