import { describe, expect, it } from 'vitest'
import {
  aggregateExpectedMetrics,
  summarizeAnswerModels,
  scoreQuestion,
  summarize,
  normalizeGold,
  type AnswerEvaluationRow,
  type RagQuestion,
  type EvalHit
} from '../ragMetrics'
import { MetricResultSchema, type EvaluationResult, type ExpectedCaseMatrix } from '../ragCore'

const question: RagQuestion = {
  id: 'S1-001',
  scenario: 'S1',
  subtype: 'clause',
  q: '冷却系统的验收条件是什么？',
  gold: [{ title: '合成试验', quote: '温度必须低于四十摄氏度' }],
  gated: 'v0.14.5'
}
const hit = (text = '温度必须低于四十摄氏度', title = '合成试验规范'): EvalHit => ({
  text,
  title,
  parentType: 'source',
  parentId: 'source-a',
  ownerId: 'segment-a',
  score: 0.03
})

describe('真实语料评测的独立检索与计分', () => {
  it('不能用 30 条命中替代真实 8 条查询', () => {
    const r = scoreQuestion(question, [], [hit()], { ms8: 10, ms30: 20, scopeIds: [] })
    expect(r.rank8).toBeNull()
    expect(r.rank30).toBe(1)
    const s = summarize([r])
    expect(s.overall.recall8).toBe(0)
    expect(s.overall.recall30).toBe(1)
    expect(s.overall.mrr8).toBe(0)
  })
  it('原文与资料标题都必须匹配，章节路径参与原文匹配', () => {
    const q = { ...question, gold: [{ title: '合成试验', quote: '第三章 冷却装置' }] }
    const r = scoreQuestion(q, [hit(undefined, '其他试验'), { ...hit('正文'), heading: '第三章 冷却装置' }], [], {
      ms8: 1,
      ms30: 2,
      scopeIds: []
    })
    expect(r.rank8).toBe(2)
  })
  it('对金标和命中文字执行规定的规范化，保留作者标点', () => {
    expect(normalizeGold('⼈⽆⾦Ｘ２０２６\u200b\u00a0条件（甲）')).toBe('人无金X2026 条件（甲）')
    const q = { ...question, gold: [{ title: '合成试验', quote: '人工检验记录编号A102' }] }
    expect(scoreQuestion(q, [hit('⼈工检验记录编号Ａ１０２')], [], { ms8: 1, ms30: 2, scopeIds: [] }).rank8).toBe(1)
  })
  it('列举覆盖率按金标资料计，不按重复片段计', () => {
    const q = { ...question, goldAll: [{ title: '合成试验' }, { title: '第二份方案' }] }
    const r = scoreQuestion(q, [], [hit(), hit(), hit(undefined, '第二份方案说明')], { ms8: 1, ms30: 2, scopeIds: [] })
    expect(r.coverage30).toBe(1)
  })
  it('有限部首例外不会把正确的风压命中计为失败', () => {
    const q = { ...question, gold: [{ title: '合成试验', quote: '合成⻛压条件' }] }
    expect(scoreQuestion(q, [hit('合成风压条件')], [], { ms8: 1, ms30: 2, scopeIds: [] }).rank8).toBe(1)
  })
  it('分别记录 8 条与 30 条查询的范围越界', () => {
    const q = { ...question, subtype: 'scoped', scope: ['合成试验'] }
    const r = scoreQuestion(q, [hit()], [{ ...hit(), parentId: 'outside' }], { ms8: 1, ms30: 2, scopeIds: ['source-a'] })
    expect(r.outOfScope8).toBe(0)
    expect(r.outOfScope30).toBe(1)
  })
  it('未接入的个人数据仍记零分并保留原因', () => {
    const r = scoreQuestion({ ...question, unavailable: 'mistake' }, [], [], { ms8: 0, ms30: 0, scopeIds: [] })
    expect(summarize([r]).overall.recall8).toBe(0)
    expect(r.unavailable).toBe('mistake')
  })
  it('无答案问题记录原始检索分数，不把 RRF 当成语义相似度', () => {
    const q = { ...question, gold: [], expectNone: true }
    const r = scoreQuestion(q, [hit()], [], { ms8: 1, ms30: 2, scopeIds: [] })
    expect(r.highestRetrievalScore).toBe(0.03)
    expect(summarize([r]).overall.answerable).toBe(0)
    expect(summarize([r]).overall.recall8).toBeNull()
  })
  it('按场景和题型分组保留真实耗时及失败题', () => {
    const rows = [
      scoreQuestion(question, [hit()], [hit()], { ms8: 10, ms30: 15, scopeIds: [] }),
      scoreQuestion({ ...question, id: 'S2-001', scenario: 'S2', subtype: 'scoped' }, [], [], { ms8: 30, ms30: 35, scopeIds: [] })
    ]
    const s = summarize(rows)
    expect(s.byScenario.S1.recall8).toBe(1)
    expect(s.byScenario.S2.recall8).toBe(0)
    expect(s.bySubtype.scoped.recall30).toBe(0)
    expect(s.failures.map((r) => r.id)).toEqual(['S2-001'])
    expect(s.overall.latency8.p95).toBe(30)
  })
})

const rows: AnswerEvaluationRow[] = ['a', 'b'].flatMap((modelKey) =>
  Array.from({ length: 4 }, (_, i) => ({
    id: String(i),
    modelKey,
    subtype: i < 2 ? 'fact' : 'none',
    expectNone: i >= 2,
    answerMs: (i + 1) * 1000,
    usage: { inputTokens: 10, outputTokens: 2, cachedInputTokens: 4, reasoningTokens: 0 },
    score: {
      correct: i % 2 === 0 || modelKey === 'b' ? 2 : 0,
      complete: 2,
      citations: i === 0 || modelKey === 'b' ? 2 : 0,
      honesty: i % 2 === 0 ? 2 : 0,
      refused: i === 2
    }
  }))
)

it('reports independent correctness, citation, refusal, latency and provider usage denominators', () => {
  const report = summarizeAnswerModels(rows)
  expect(report.byModel.a).toMatchObject({
    count: 4,
    graded: 4,
    correctRate: 0.5,
    citationRate: 0.5,
    refusalRate: 0.5,
    answerMsMean: 2500,
    usage: { reported: 4, missing: 0, inputTokens: 40, outputTokens: 8, cachedInputTokens: 16, inputTokensMean: 10 }
  })
  expect(report.byModel.b).toMatchObject({ correctRate: 1, citationRate: 1, refusalRate: 0.5 })
  expect(report.gapsOver10pp).toEqual([
    { subtype: 'fact', metric: 'correctRate', a: 0.5, b: 1, gap: 0.5 },
    { subtype: 'fact', metric: 'citationRate', a: 0.5, b: 1, gap: 0.5 },
    { subtype: 'none', metric: 'correctRate', a: 0.5, b: 1, gap: 0.5 }
  ])
})

it('does not turn missing judgements or unreported usage into a passing rate or zero tokens', () => {
  const report = summarizeAnswerModels([{ ...rows[0], score: null, usage: null }])
  expect(report.byModel.a).toMatchObject({
    graded: 0,
    correctRate: null,
    citationRate: null,
    refusalRate: null,
    usage: { reported: 0, missing: 1, inputTokensMean: null }
  })
})

it('does not count an honest non-answer to an answerable question as a correct answer', () => {
  const report = summarizeAnswerModels([{ ...rows[0], score: { correct: 2, complete: 0, citations: 0, honesty: 2, refused: true } }])
  expect(report.byModel.a.correctRate).toBe(0)
})

const id = (value: number) => `00000000-0000-7000-8000-${value.toString(16).padStart(12, '0')}`
const definition = { definitionVersion: 'effective-score-mean/v1', unit: 'ratio', resultKind: 'normal_chain_answer' as const }

function expectedMatrix(caseCount = 1, configurationCount = 1, repetitions = 1): ExpectedCaseMatrix {
  const planId = id(1)
  const caseIds = Array.from({ length: caseCount }, (_, i) => id(100 + i))
  const configurationIds = Array.from({ length: configurationCount }, (_, i) => id(1000 + i))
  return {
    planId,
    caseIds,
    configurationIds,
    repetitions,
    matrixHash: 'a'.repeat(64),
    cells: caseIds.flatMap((caseId) =>
      configurationIds.flatMap((configurationId) =>
        Array.from({ length: repetitions }, (_, i) => ({ planId, caseId, configurationId, repetition: i + 1 }))
      )
    )
  }
}

function selectedResult(
  cell: ExpectedCaseMatrix['cells'][number],
  sequence = 0,
  overrides: Partial<EvaluationResult> = {}
): EvaluationResult {
  return {
    resultId: id(2000 + sequence),
    attributionVersion: 0,
    cell,
    runId: id(3000),
    executionAttemptId: id(4000 + sequence),
    scoringAttemptId: id(5000 + sequence),
    resultKind: 'normal_chain_answer',
    status: 'complete',
    rawScore: 1,
    effectiveScore: 1,
    caseVerdict: 'pass',
    reasonCode: null,
    traceRefs: [],
    judgeType: 'deterministic',
    ...overrides
  }
}

describe('frozen expected-matrix metric denominators', () => {
  it('counts a real failed execution without inventing a result or scoring identity and keeps an unstarted blocked cell unattempted', () => {
    const matrix = expectedMatrix(3)
    const absent = {
      resultId: null,
      resultKind: definition.resultKind,
      runId: null,
      executionAttemptId: null,
      scoringAttemptId: null,
      executionState: 'not_started',
      status: 'blocked',
      reasonCode: 'OCR_NOT_INSTALLED'
    } as const
    const report = aggregateExpectedMetrics(
      matrix,
      [
        { ...absent, cell: matrix.cells[0] },
        {
          ...absent,
          cell: matrix.cells[1],
          runId: id(3000),
          executionAttemptId: id(4000),
          executionState: 'failed',
          status: 'failed',
          reasonCode: 'EXECUTION_FAILED'
        },
        {
          ...absent,
          cell: matrix.cells[2],
          runId: id(3000),
          executionAttemptId: id(4001),
          executionState: 'completed',
          status: 'unscored',
          reasonCode: 'SCORING_NOT_RUN'
        }
      ],
      definition
    )
    expect(report.overall).toMatchObject({
      frozenN: 3,
      attemptedN: 2,
      completedN: 1,
      validN: 0,
      failedN: 1,
      unscoredN: 2,
      officialValue: null,
      diagnosticPartial: null
    })
  })

  it('rejects unmeasured cells that claim failure or completed execution without an actual execution owner', () => {
    const matrix = expectedMatrix()
    const absent = {
      resultId: null,
      cell: matrix.cells[0],
      resultKind: definition.resultKind,
      runId: null,
      executionAttemptId: null,
      scoringAttemptId: null,
      executionState: 'not_started',
      status: 'blocked',
      reasonCode: 'SOURCE_UNAVAILABLE'
    } as const
    for (const patch of [
      { status: 'failed' },
      { status: 'unscored' },
      { executionState: 'completed' },
      { status: 'complete', effectiveScore: 1 }
    ])
      expect(() => aggregateExpectedMetrics(matrix, [{ ...absent, ...patch } as never], definition)).toThrow()
  })

  it('keeps all 100 frozen cells when only one perfect result exists', () => {
    const matrix = expectedMatrix(100)
    const report = aggregateExpectedMetrics(matrix, [selectedResult(matrix.cells[0])], definition)
    expect(report).toMatchObject({ planId: matrix.planId, matrixHash: matrix.matrixHash, resultKind: 'normal_chain_answer' })
    expect(report.overall).toEqual({
      definitionVersion: definition.definitionVersion,
      unit: definition.unit,
      eligibleN: 100,
      frozenN: 100,
      attemptedN: 1,
      completedN: 1,
      validN: 1,
      failedN: 0,
      unscoredN: 99,
      invalidatedN: 0,
      excludedByPolicyN: 0,
      officialValue: null,
      diagnosticPartial: 1,
      reason: 'INCOMPLETE_EXPECTED_MATRIX'
    })
    expect(MetricResultSchema.safeParse(report.overall).success).toBe(true)
  })

  it('retains every configuration and repetition, including configurations with no results', () => {
    const matrix = expectedMatrix(1, 2, 2)
    const report = aggregateExpectedMetrics(matrix, [selectedResult(matrix.cells[0])], definition)
    expect(report.overall).toMatchObject({ frozenN: 4, validN: 1, unscoredN: 3, officialValue: null, diagnosticPartial: 1 })
    expect(report.byConfiguration[matrix.configurationIds[0]]).toMatchObject({
      frozenN: 2,
      validN: 1,
      unscoredN: 1,
      officialValue: null,
      diagnosticPartial: 1
    })
    expect(report.byConfiguration[matrix.configurationIds[1]]).toMatchObject({
      frozenN: 2,
      validN: 0,
      unscoredN: 2,
      officialValue: null,
      diagnosticPartial: null
    })
  })

  it('partitions every frozen scenario and format before any display filter and preserves each configuration denominator', () => {
    const matrix = expectedMatrix(4, 2, 2),
      dimensions = matrix.caseIds.map((caseId, index) => ({
        caseId,
        scenario: index < 2 ? 'boundary' : 'followup',
        format: index % 2 ? 'pdf' : 'text'
      })),
      outcomes = [
        selectedResult(matrix.cells[0]),
        selectedResult(matrix.cells[4], 1, {
          status: 'failed',
          rawScore: null,
          effectiveScore: null,
          caseVerdict: 'unscored',
          reasonCode: 'TECHNICAL_FAILURE',
          judgeType: 'none'
        })
      ],
      full = aggregateExpectedMetrics(matrix, outcomes, definition, dimensions)
    expect(full.overall).toMatchObject({ frozenN: 16, validN: 1, failedN: 1, unscoredN: 14, officialValue: null })
    expect(full.groups?.byScenario.map((group) => [group.scenario, group.metric.frozenN])).toEqual([
      ['boundary', 8],
      ['followup', 8]
    ])
    expect(full.groups?.byFormat.map((group) => [group.format, group.metric.frozenN])).toEqual([
      ['pdf', 8],
      ['text', 8]
    ])
    expect(full.groups?.byScenarioFormat).toHaveLength(4)
    expect(
      full.groups?.byScenarioFormat.every(
        (group) => group.metric.frozenN === 4 && Object.values(group.byConfiguration).every((metric) => metric.frozenN === 2)
      )
    ).toBe(true)
    expect(full.groups?.byScenario[0].metric).toMatchObject({ validN: 1, failedN: 1, unscoredN: 6, officialValue: null })
    expect(() => aggregateExpectedMetrics(matrix, outcomes, definition, dimensions.slice(1))).toThrow(
      'Group metadata must cover exactly the frozen cases'
    )
    expect(() => aggregateExpectedMetrics(matrix, outcomes, definition, [...dimensions, dimensions[0]])).toThrow(
      'Group metadata must cover exactly the frozen cases'
    )
  })

  it('distinguishes technical failures, missing scoring and invalidation without inventing zero measurements', () => {
    const matrix = expectedMatrix(9)
    const incomplete = { rawScore: null, effectiveScore: null, caseVerdict: 'unscored' as const, judgeType: 'none' as const }
    const results = [
      selectedResult(matrix.cells[0], 0, { ...incomplete, status: 'failed', caseVerdict: 'fail' }),
      selectedResult(matrix.cells[1], 1, { ...incomplete, status: 'unscored' }),
      selectedResult(matrix.cells[2], 2, { ...incomplete, status: 'invalidated', caseVerdict: 'invalidated' }),
      selectedResult(matrix.cells[3], 3, { ...incomplete, status: 'blocked' }),
      selectedResult(matrix.cells[4], 4, { ...incomplete, status: 'not_run' }),
      selectedResult(matrix.cells[5], 5, { effectiveScore: null, caseVerdict: 'unscored' }),
      selectedResult(matrix.cells[6], 6, { caseVerdict: 'invalidated' }),
      selectedResult(matrix.cells[7], 7, { judgeType: 'none' })
    ]
    const metric = aggregateExpectedMetrics(matrix, results, definition).overall
    expect(metric).toMatchObject({
      frozenN: 9,
      attemptedN: 7,
      completedN: 4,
      validN: 0,
      failedN: 1,
      unscoredN: 6,
      invalidatedN: 2,
      officialValue: null,
      diagnosticPartial: null
    })
    expect(MetricResultSchema.safeParse(metric).success).toBe(true)
  })

  it('counts a completed scored quality failure as a measured zero, not a technical execution failure', () => {
    const matrix = expectedMatrix(2)
    const results = [selectedResult(matrix.cells[0]), selectedResult(matrix.cells[1], 1, { effectiveScore: 0, caseVerdict: 'fail' })]
    expect(aggregateExpectedMetrics(matrix, results, definition).overall).toMatchObject({
      frozenN: 2,
      attemptedN: 2,
      completedN: 2,
      validN: 2,
      failedN: 0,
      unscoredN: 0,
      invalidatedN: 0,
      officialValue: 0.5,
      diagnosticPartial: 0.5,
      reason: null
    })
  })

  it('uses effective scores and preserves results independently of incoming order without mutating inputs', () => {
    const matrix = expectedMatrix(2, 2)
    const results = matrix.cells.map((cell, i) => selectedResult(cell, i, { rawScore: 1, effectiveScore: i / 4 }))
    const before = JSON.stringify({ matrix, results, definition })
    const forward = aggregateExpectedMetrics(matrix, results, definition)
    expect(aggregateExpectedMetrics(matrix, [...results].reverse(), definition)).toEqual(forward)
    expect(forward.overall.officialValue).toBe(0.375)
    expect(JSON.stringify({ matrix, results, definition })).toBe(before)
  })

  it('rejects duplicate retries instead of choosing the first, last or highest score', () => {
    const matrix = expectedMatrix()
    const first = selectedResult(matrix.cells[0], 0, { effectiveScore: 0, caseVerdict: 'fail' })
    const retry = selectedResult(matrix.cells[0], 1)
    expect(() => aggregateExpectedMetrics(matrix, [first, retry], definition)).toThrow(/more than one selected result/i)
    expect(() => aggregateExpectedMetrics(matrix, [retry, first], definition)).toThrow(/more than one selected result/i)
  })

  it('rejects reused result identities, foreign plans and cells outside the frozen matrix', () => {
    const matrix = expectedMatrix(2)
    expect(() =>
      aggregateExpectedMetrics(matrix, [selectedResult(matrix.cells[0]), selectedResult(matrix.cells[1], 0)], definition)
    ).toThrow(/duplicate resultId/i)
    for (const cell of [
      { ...matrix.cells[0], planId: id(2) },
      { ...matrix.cells[0], caseId: id(99) },
      { ...matrix.cells[0], configurationId: id(99) },
      { ...matrix.cells[0], repetition: 2 }
    ]) {
      expect(() => aggregateExpectedMetrics(matrix, [selectedResult(cell)], definition)).toThrow(/outside.*matrix/i)
    }
  })

  it('rejects missing or duplicate matrix cells instead of deriving a smaller denominator from outcomes', () => {
    const matrix = expectedMatrix(2)
    for (const cells of [[matrix.cells[0]], [matrix.cells[0], matrix.cells[0]]]) {
      expect(() => aggregateExpectedMetrics({ ...matrix, cells }, [], definition)).toThrow(/exactly every/i)
    }
  })

  it('does not mix mock, fixed-evidence or retrieval results into normal-chain quality', () => {
    const matrix = expectedMatrix()
    for (const resultKind of ['mock', 'fixed_evidence_answer', 'retrieval_only'] as const) {
      expect(() => aggregateExpectedMetrics(matrix, [selectedResult(matrix.cells[0], 0, { resultKind })], definition)).toThrow(
        /result kind/i
      )
    }
  })

  it.each(['engineering_fixture', 'fixed_evidence_answer', 'gold_diagnostic', 'historical_replay', 'mock'] as const)(
    'keeps a complete %s measurement diagnostic-only',
    (resultKind) => {
      const matrix = expectedMatrix()
      const report = aggregateExpectedMetrics(matrix, [selectedResult(matrix.cells[0], 0, { resultKind })], { ...definition, resultKind })
      expect(report).toMatchObject({ resultKind })
      expect(report.overall).toMatchObject({
        frozenN: 1,
        validN: 1,
        officialValue: null,
        diagnosticPartial: 1,
        reason: 'DIAGNOSTIC_ONLY_RESULT_KIND'
      })
    }
  )
})
