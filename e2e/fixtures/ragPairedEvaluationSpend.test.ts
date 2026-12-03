import { createHash } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { createPairedEvaluationSpend, type PairedEvaluationLimits, type PairedEvaluationOwner } from './realQualityPairedSpend'

const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const question = 'What was the recorded pressure?'
const judgeSystem = 'knowledge-answer-judge-v1 test'
const originalHash = hash('fixture original')
const limits: PairedEvaluationLimits = {
  planHash: hash('frozen plan'),
  matrixHash: hash('frozen matrix'),
  configurationIds: ['baseline', 'candidate'],
  cases: [{ id: 'case-1', question, originalHashes: [originalHash] }],
  judgeSystemHash: hash(judgeSystem),
  model: 'deepseek-flash',
  maxOutputTokens: 8192,
  perCell: { generation: { calls: 4, usdMicros: 240000 }, judge: { calls: 1, usdMicros: 160000 } },
  prior: { generation: 96, judge: 41, usdMicros: 23130763 },
  cumulative: { generation: 104, judge: 43, usdMicros: 32000000 }
}
const owner: PairedEvaluationOwner = {
  planHash: limits.planHash,
  matrixHash: limits.matrixHash,
  runId: 'run',
  jobId: 'job',
  purpose: 'generation',
  caseId: 'case-1',
  configurationId: 'baseline',
  cellId: 'cell-baseline',
  attemptId: 'base-execution',
  reservedCalls: 2, // The first claim can include a local embedding.
  reservedUsd: 0.017
}
const generation = JSON.stringify({
  model: limits.model,
  stream: true,
  thinking: { type: 'disabled' },
  max_tokens: 8192,
  messages: [{ role: 'user', content: question }]
})
const judge = (referenceHash = originalHash) =>
  JSON.stringify({
    ...JSON.parse(generation),
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: judgeSystem },
      {
        role: 'user',
        content:
          '<evaluation-data>' +
          JSON.stringify({ question: { id: 'case-1', q: question }, references: [{ original: { originalHash: referenceHash } }] }) +
          '</evaluation-data>'
      }
    ]
  })

it('holds one budget for each purpose in each frozen cell and counts the two arms independently', () => {
  const append = vi.fn()
  const reserve = createPairedEvaluationSpend(limits, append)
  expect(reserve(owner, generation)).toMatchObject({ cumulative: { generation: 97, judge: 41, usdMicros: 23370763 } })
  expect(reserve({ ...owner, reservedCalls: 3, reservedUsd: 0.023 }, generation)).toMatchObject({
    cumulative: { generation: 98, judge: 41, usdMicros: 23370763 }
  })
  expect(
    reserve({ ...owner, configurationId: 'candidate', cellId: 'cell-candidate', attemptId: 'candidate-execution' }, generation)
  ).toMatchObject({ cumulative: { generation: 99, judge: 41, usdMicros: 23610763 } })
  expect(reserve({ ...owner, purpose: 'judge', attemptId: 'judge-base', reservedCalls: 1, reservedUsd: 0.037 }, judge())).toMatchObject({
    cumulative: { generation: 99, judge: 42, usdMicros: 23770763 }
  })
  expect(append).toHaveBeenCalledTimes(4)
})

it.each(['knowledge-answer-judge-v1', 'knowledge-answer-judge-v2', 'knowledge-answer-judge-v3', 'knowledge-answer-judge-v4'])(
  'blocks %s on a generation reservation',
  (protocol) => {
    const append = vi.fn()
    const reserve = createPairedEvaluationSpend(limits, append)
    const request = JSON.parse(generation)
    request.messages.unshift({ role: 'system', content: protocol })
    expect(() => reserve(owner, JSON.stringify(request))).toThrow('PAIRED_GENERATION_SCOPE')
    expect(append).not.toHaveBeenCalled()
  }
)

it('requires a fresh native reservation from the original attempt and approved matrix', () => {
  const append = vi.fn()
  const reserve = createPairedEvaluationSpend(limits, append)
  reserve(owner, generation)
  expect(() => reserve(owner, generation)).toThrow('PAIRED_RESERVATION_REPLAY')
  expect(() => reserve({ ...owner, attemptId: 'unapproved-retry', reservedCalls: 3, reservedUsd: 0.023 }, generation)).toThrow()
  expect(() => reserve({ ...owner, matrixHash: hash('changed matrix'), reservedCalls: 3, reservedUsd: 0.023 }, generation)).toThrow()
  expect(() => reserve({ ...owner, reservedCalls: 3, reservedUsd: 0.241 }, generation)).toThrow()
  expect(append).toHaveBeenCalledTimes(1)
})

it('checks the original hashes in the judge request and the remaining cumulative money before appending', () => {
  const append = vi.fn()
  const reserve = createPairedEvaluationSpend({ ...limits, cumulative: { ...limits.cumulative, usdMicros: 23370763 } }, append)
  const scoring = { ...owner, purpose: 'judge' as const, attemptId: 'judge-base', reservedCalls: 1, reservedUsd: 0.037 }
  expect(() => reserve(scoring, judge(hash('different original')))).toThrow('PAIRED_JUDGE_SCOPE')
  reserve(owner, generation)
  expect(() => reserve(scoring, judge())).toThrow('PAIRED_CUMULATIVE_CAP')
  expect(append).toHaveBeenCalledTimes(1)
})

it('closes on a journal write failure before a reservation can be forwarded', () => {
  const append = vi.fn(() => {
    throw new Error('fixture disk failure')
  })
  const reserve = createPairedEvaluationSpend(limits, append)
  expect(() => reserve(owner, generation)).toThrow('PAIRED_JOURNAL_WRITE_FAILED')
  expect(() => reserve(owner, generation)).toThrow('PAIRED_JOURNAL_CLOSED')
  expect(append).toHaveBeenCalledTimes(1)
})
