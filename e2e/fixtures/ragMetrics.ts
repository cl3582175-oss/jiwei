// Compatibility path for existing E2E callers; production owns the pure metrics.
export { normalizeGold, percentile, scoreQuestion, summarize } from '../../src/shared/ragMetrics'
export type { RagQuestion, EvalHit, ScoredQuestion } from '../../src/shared/ragMetrics'
