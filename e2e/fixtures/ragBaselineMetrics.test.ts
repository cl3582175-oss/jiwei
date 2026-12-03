import { expect, it } from 'vitest'
import { compareBaselineScores, summarizeBaselineScores, type BaselineScore } from './ragRerankerBenchmark'

const datasetHash = 'a'.repeat(64)
const row = (id: string, atomRanks8: BaselineScore['atomRanks8']): BaselineScore => {
  const ranks = atomRanks8.filter((rank) => rank !== null)
  return {
    id,
    category: 'fixture',
    availability: 'ready',
    milliseconds: 12,
    recall8: ranks.length / atomRanks8.length,
    reciprocalRank8: ranks.length ? 1 / Math.min(...ranks) : 0,
    ndcg8: 0.5,
    atomRanks8,
    locators: []
  }
}

it('reports the mean fraction of required evidence retrieved at each cutoff', () => {
  const rows = [row('case-1', [1, 6]), row('case-2', [3])]

  expect(summarizeBaselineScores(rows)).toMatchObject({
    recall1: 0.25,
    recall3: 0.75,
    recall5: 0.75,
    recall8: 1,
    p95Ms: 12
  })
})

it('compares the same questions even if the saved rows were reordered', () => {
  const current = [row('case-1', [1, 6]), row('case-2', [3])]
  const reference = { datasetHash, mode: 'keyword-only', cases: [row('case-2', [4]), row('case-1', [1, null])] }

  const result = compareBaselineScores(datasetHash, current, reference)

  expect(result.reference).toMatchObject({ cases: 2, recall1: 0.25, recall3: 0.25, recall5: 0.75, recall8: 0.75 })
  expect(result.delta).toMatchObject({ recall1: 0, recall3: 0.5, recall5: 0, recall8: 0.25, ndcg8: 0, p95Ms: 0 })
})

it.each([
  { datasetHash: 'b'.repeat(64) },
  { mode: 'hybrid' },
  { cases: [row('case-2', [4])] },
  { cases: [row('case-1', [1, null]), row('case-1', [1, null])] },
  { cases: [row('case-1', [1]), row('case-2', [4])] },
  { cases: [row('case-1', [1, 9]), row('case-2', [4])] }
])('rejects a saved report with incompatible cases or dataset identity (%#)', (overrides) => {
  const current = [row('case-1', [1, 6]), row('case-2', [3])]
  const reference = { datasetHash, mode: 'keyword-only', cases: current, ...overrides }

  expect(() => compareBaselineScores(datasetHash, current, reference)).toThrow()
})
