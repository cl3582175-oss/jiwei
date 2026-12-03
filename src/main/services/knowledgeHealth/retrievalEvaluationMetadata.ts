import { RETRIEVAL_EVALUATION_METRIC } from '@shared/ragRetrievalEvaluation'
import { payloadHash } from '../../db/derivedPayloads'
import { RETRIEVAL_COORDINATE_ALIAS_POLICY } from './retrievalCoordinateAliases'

export const protocol = 'original-span-recall-v1',
  promptHash = payloadHash(
    'original-span-recall-v1:union-of-actual-returned-top-8-native-spans;required-context-mandatory;no-semantic-judgment'
  ),
  parserHash = payloadHash(
    `original-span-recall-v2:gold-original-coordinate-union-v1;${RETRIEVAL_COORDINATE_ALIAS_POLICY};text-only-gold;incomparable-or-zero-denominator-is-unscored`
  ),
  perCellBudget = { maxModelCalls: 0, maxTokens: 0, maxDurationMs: 10000, maxCost: 0, currency: 'USD' }
export function retrievalEvaluationMetadata() {
  return {
    evaluationMode: 'retrieval',
    resultKind: 'retrieval_only',
    metricVersion: RETRIEVAL_EVALUATION_METRIC,
    judgePromptHash: promptHash,
    judgeParserHash: parserHash,
    dimension: 'evidence_recall',
    unit: 'ratio',
    judgeType: 'deterministic',
    perCellBudget: { ...perCellBudget },
    generationBudget: { ...perCellBudget, maxModelCalls: 8, maxTokens: 65536 }
  } as const
}
