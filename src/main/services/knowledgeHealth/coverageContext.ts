import type { AnswerEvidenceView } from '@shared/knowledgeHealth'
import type { CoverageMatrixView } from '@shared/knowledgeCoverage'
import type { QueryPlan } from '@shared/ragCore'
import type { OpenedRepresentationVault } from '../ai/representationStore'
import { chatStorage } from '../ai/chatStorage'
import { historyEvidenceDependenciesReadable, messageEvidenceDependencies } from '../ai/evidenceDependencies'
import { readChatTrace } from './traces'
import { ChatTraceReader } from './traceReadModel'
import { readAnswerEvidence } from './answerEvidence'
import { assertRegisteredKnowledgeConnection } from './vault'

export type CoverageObservation = {
  state: 'available'
  trace: Extract<ReturnType<typeof readChatTrace>, { state: 'available' }>
  answer: AnswerEvidenceView | null
  plan: QueryPlan | null
}
export type UnavailableCoverage = { state: Exclude<CoverageMatrixView['state'], 'available'>; reasonCode: string }
const reasonsFor = (state: UnavailableCoverage['state']) =>
  state === 'restricted' ? 'COVERAGE_RESTRICTED' : state === 'expired' ? 'COVERAGE_TRACE_EXPIRED' : 'COVERAGE_NOT_COLLECTED'

export function inspectionFor({ answer, plan, trace }: CoverageObservation) {
  const inspection = answer?.readingInspection
  return answer &&
    plan &&
    inspection &&
    answer.runId === trace.payload.runId &&
    inspection.scope.queryPlanId === plan.id &&
    inspection.scope.requestId === trace.payload.requestId &&
    inspection.scope.scopeHash === trace.payload.scopeHash
    ? inspection
    : null
}

/** The matrix and work preview use the same live historical authority. A cell
 * key or a copied request never substitutes the retained trace and its owner. */
export function readCoverageObservation(
  opened: OpenedRepresentationVault,
  input: { vaultId: string; runId: string; conversationId?: string }
): CoverageObservation | UnavailableCoverage {
  const { connection, vaultId } = opened
  if (input.vaultId !== vaultId) throw new Error('WRONG_VAULT')
  assertRegisteredKnowledgeConnection(connection, vaultId)
  const view = new ChatTraceReader(connection, vaultId).detail({
    vaultId,
    runId: input.runId,
    ...(input.conversationId ? { conversationId: input.conversationId } : {})
  })
  if (view.state !== 'available') return { state: view.state, reasonCode: reasonsFor(view.state) }
  const trace = readChatTrace(connection, vaultId, input.runId)
  if (trace.state !== 'available') return { state: trace.state, reasonCode: reasonsFor(trace.state) }
  let answer: AnswerEvidenceView | null = null
  if (trace.payload.retention.messageId) {
    const messageId = trace.payload.retention.messageId,
      message = chatStorage(connection).message(messageId)
    if (
      !message ||
      !messageEvidenceDependencies(message.context, messageId, connection) ||
      !historyEvidenceDependenciesReadable(message.context, message.conversationId, connection)
    )
      return { state: 'not_collected', reasonCode: 'EVIDENCE_DEPENDENCIES_UNAVAILABLE' }
    try {
      answer = readAnswerEvidence(connection, vaultId, messageId)
    } catch {
      return { state: 'not_collected', reasonCode: 'ANSWER_OWNER_UNAVAILABLE' }
    }
    if (answer.state === 'restricted') return { state: 'restricted', reasonCode: 'COVERAGE_RESTRICTED' }
  }
  return { state: 'available', trace, answer, plan: trace.payload.queryPlan }
}

export function recordedCoverageSources(observed: CoverageObservation) {
  return [
    ...observed.trace.payload.bindings.map((binding) => binding.rootRef),
    ...(inspectionFor(observed)?.inputs.map((input) => input.rootRef) ?? [])
  ]
}
