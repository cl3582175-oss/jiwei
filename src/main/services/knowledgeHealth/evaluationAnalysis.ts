import type { OpenedRepresentationVault } from '../ai/representationStore'
import { getSqlite } from '../../db'
import { assertRegisteredKnowledgeConnection } from './vault'
import { createKnowledgeAccess } from './access'
import { readEvaluation } from './evaluation'
import { readEvaluationBreakdownIn, readEvaluationCostIn } from './evaluationAnalysisRead'
import { readChatTrace } from './traces'
export { evaluationComparisonBasis, compareEvaluationMetricValues, evaluationFailureCandidates } from './evaluationAnalysisRead'

function runtime(opened: OpenedRepresentationVault, actor: string) {
  return {
    ...opened,
    actor,
    assertNamespace: () => {
      if (getSqlite() !== opened.connection) throw new Error('WRONG_VAULT')
      return assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
    },
    createAccess: () => createKnowledgeAccess(opened.connection, opened.vaultId),
    readTrace: (id: string) => readChatTrace(opened.connection, opened.vaultId, id),
    readSnapshot: (planId: string) => readEvaluation(opened, { planId })
  }
}
export const readEvaluationBreakdown = (opened: OpenedRepresentationVault, actor: string, raw: unknown) =>
  readEvaluationBreakdownIn(runtime(opened, actor), raw)
export const readEvaluationCost = (opened: OpenedRepresentationVault, actor: string, raw: unknown) =>
  readEvaluationCostIn(runtime(opened, actor), raw)
