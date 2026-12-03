import type { Usage } from './ai'
import { z } from 'zod'
import {
  DomainIdSchema,
  MatrixCellSchema,
  ReasonSchema,
  EvaluationResultSchema,
  ExpectedCaseMatrixSchema,
  MetricResultSchema,
  ResultKindSchema,
  type EvaluationResult,
  type ExpectedCaseMatrix,
  type MetricResult
} from './ragCore'

/** A projection of a frozen cell and its actual attempt owners, not a stored
 * score. Missing scoring/result rows have no manufactured result identity. */
export const UnmeasuredEvaluationCellSchema = z
  .strictObject({
    resultId: z.null(),
    cell: MatrixCellSchema,
    resultKind: ResultKindSchema,
    runId: DomainIdSchema.nullable(),
    executionAttemptId: DomainIdSchema.nullable(),
    scoringAttemptId: DomainIdSchema.nullable(),
    executionState: z.enum(['not_started', 'started', 'failed', 'completed']),
    status: z.enum(['not_run', 'blocked', 'failed', 'unscored', 'invalidated']),
    reasonCode: ReasonSchema
  })
  .superRefine((value, ctx) => {
    const started = value.executionState !== 'not_started'
    if (
      (started && (!value.runId || !value.executionAttemptId)) ||
      (!started && (value.executionAttemptId !== null || value.scoringAttemptId !== null)) ||
      (value.scoringAttemptId !== null && value.executionAttemptId === null) ||
      (value.status === 'not_run' && started) ||
      (value.status === 'failed' && value.executionState !== 'failed') ||
      (value.status === 'unscored' && value.executionState !== 'completed') ||
      (value.executionState === 'failed' && !['failed', 'invalidated'].includes(value.status)) ||
      (value.executionState === 'completed' && !['unscored', 'invalidated'].includes(value.status))
    )
      ctx.addIssue({ code: 'custom', message: 'Unmeasured cell contradicts its actual execution owner/state' })
  })
export type UnmeasuredEvaluationCell = z.infer<typeof UnmeasuredEvaluationCellSchema>
export type ExpectedMetricOutcome = EvaluationResult | UnmeasuredEvaluationCell

export interface ExpectedMetricDefinition {
  definitionVersion: string
  unit: string
  resultKind: EvaluationResult['resultKind']
}
export interface EvaluationCaseDimensions {
  caseId: string
  scenario: string
  format: string
}
export interface EvaluationMetricGroup {
  scenario: string | null
  format: string | null
  metric: MetricResult
  byConfiguration: Record<string, MetricResult>
}
export interface EvaluationGroupedMetrics {
  byScenario: EvaluationMetricGroup[]
  byFormat: EvaluationMetricGroup[]
  byScenarioFormat: EvaluationMetricGroup[]
}

const formalMetricKinds: readonly EvaluationResult['resultKind'][] = ['real_format_parse', 'retrieval_only', 'normal_chain_answer']

function matrixCellKey(cell: EvaluationResult['cell']): string {
  return `${cell.planId}:${cell.caseId}:${cell.configurationId}:${cell.repetition}`
}

function finiteMean(scores: number[]): number | null {
  if (!scores.length) return null
  // Scaling avoids overflowing the sum of individually finite scores.
  const scale = scores.reduce((largest, score) => Math.max(largest, Math.abs(score)), 0)
  return scale === 0 ? 0 : (scores.reduce((sum, score) => sum + score / scale, 0) / scores.length) * scale
}

/** Aggregate one already-selected authoritative result or unmeasured projection per frozen cell.
 * The evaluation owner must validate plan/hash provenance and select attempts
 * using its frozen policy; neither input order nor score chooses a retry here.
 *
 * Every cell is eligible: this API never removes a case by policy. Missing and
 * not_run cells are unscored; other stored results count as attempted. A cell
 * projection counts attempted/completed only from its actual execution owner.
 * complete and unscored outcomes count as execution-completed. A valid score
 * additionally requires a pass/fail verdict and an actual judge. Technical
 * failure is distinct from a completed, measured quality failure.
 *
 * A complete metric is not a gate decision. Diagnostic result kinds remain
 * diagnostic even with full coverage; missing cells never become measured 0s.
 */
export function aggregateExpectedMetrics(
  matrix: ExpectedCaseMatrix,
  selectedResults: readonly ExpectedMetricOutcome[],
  definition: ExpectedMetricDefinition,
  caseDimensions?: readonly EvaluationCaseDimensions[]
): {
  planId: string
  matrixHash: string
  resultKind: EvaluationResult['resultKind']
  overall: MetricResult
  byConfiguration: Record<string, MetricResult>
  groups?: EvaluationGroupedMetrics
} {
  const frozen = ExpectedCaseMatrixSchema.parse(matrix)
  const resultKind = ResultKindSchema.parse(definition.resultKind)
  const keys = new Set(frozen.cells.map(matrixCellKey))
  const results = new Map<string, ExpectedMetricOutcome>()
  const resultIds = new Set<string>()
  for (const selected of selectedResults) {
    const result = selected.resultId === null ? UnmeasuredEvaluationCellSchema.parse(selected) : EvaluationResultSchema.parse(selected)
    const key = matrixCellKey(result.cell)
    if (!keys.has(key)) throw new Error('Selected result cell is outside the frozen matrix')
    if (result.resultKind !== resultKind) throw new Error(`Unexpected result kind: expected ${resultKind}, received ${result.resultKind}`)
    if (result.resultId !== null && resultIds.has(result.resultId)) throw new Error('Duplicate resultId in selected results')
    if (results.has(key)) throw new Error('More than one selected result for a frozen matrix cell')
    if (result.resultId !== null) resultIds.add(result.resultId)
    results.set(key, result)
  }

  const aggregate = (outcomes: (ExpectedMetricOutcome | undefined)[]): MetricResult => {
    let attemptedN = 0,
      completedN = 0,
      failedN = 0,
      unscoredN = 0,
      invalidatedN = 0
    const scores: number[] = []
    for (const result of outcomes) {
      if (result && (result.resultId === null ? result.executionState !== 'not_started' : result.status !== 'not_run')) attemptedN++
      if (
        result &&
        (result.resultId === null ? result.executionState === 'completed' : result.status === 'complete' || result.status === 'unscored')
      )
        completedN++
      if (result && (result.status === 'invalidated' || (result.resultId !== null && result.caseVerdict === 'invalidated'))) invalidatedN++
      else if (result?.status === 'failed') failedN++
      else if (
        result?.resultId !== null &&
        result?.status === 'complete' &&
        (result.caseVerdict === 'pass' || result.caseVerdict === 'fail') &&
        result.effectiveScore !== null &&
        result.judgeType !== 'none'
      )
        scores.push(result.effectiveScore)
      else unscoredN++
    }
    const frozenN = outcomes.length
    const diagnosticPartial = finiteMean(scores)
    const complete = scores.length === frozenN
    const officialValue = complete && formalMetricKinds.includes(resultKind) ? diagnosticPartial : null
    return MetricResultSchema.parse({
      definitionVersion: definition.definitionVersion,
      unit: definition.unit,
      eligibleN: frozenN,
      frozenN,
      attemptedN,
      completedN,
      validN: scores.length,
      failedN,
      unscoredN,
      invalidatedN,
      excludedByPolicyN: 0,
      officialValue,
      diagnosticPartial,
      reason: !complete ? 'INCOMPLETE_EXPECTED_MATRIX' : officialValue === null ? 'DIAGNOSTIC_ONLY_RESULT_KIND' : null
    })
  }

  const byConfiguration = new Map(frozen.configurationIds.map((id) => [id, [] as (ExpectedMetricOutcome | undefined)[]]))
  const outcomes = frozen.cells.map((cell) => {
    const result = results.get(matrixCellKey(cell))
    byConfiguration.get(cell.configurationId)!.push(result)
    return result
  })
  let groups: EvaluationGroupedMetrics | undefined
  if (caseDimensions) {
    const dimensions = z
        .array(z.strictObject({ caseId: DomainIdSchema, scenario: z.string().min(1).max(128), format: z.string().min(1).max(32) }))
        .parse(caseDimensions),
      cases = new Map(dimensions.map((item) => [item.caseId, item]))
    if (cases.size !== dimensions.length || cases.size !== frozen.caseIds.length || frozen.caseIds.some((id) => !cases.has(id)))
      throw new Error('Group metadata must cover exactly the frozen cases')
    const collect = (kind: 'scenario' | 'format' | 'both'): EvaluationMetricGroup[] => {
      const grouped = new Map<
        string,
        {
          scenario: string | null
          format: string | null
          rows: (ExpectedMetricOutcome | undefined)[]
          byConfiguration: Map<string, (ExpectedMetricOutcome | undefined)[]>
        }
      >()
      frozen.cells.forEach((cell, index) => {
        const data = cases.get(cell.caseId)!,
          scenario = kind === 'format' ? null : data.scenario,
          format = kind === 'scenario' ? null : data.format,
          key = JSON.stringify([scenario, format])
        let group = grouped.get(key)
        if (!group) {
          group = { scenario, format, rows: [], byConfiguration: new Map(frozen.configurationIds.map((id) => [id, []])) }
          grouped.set(key, group)
        }
        group.rows.push(outcomes[index])
        group.byConfiguration.get(cell.configurationId)!.push(outcomes[index])
      })
      return [...grouped]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([, group]) => ({
          scenario: group.scenario,
          format: group.format,
          metric: aggregate(group.rows),
          byConfiguration: Object.fromEntries([...group.byConfiguration].map(([id, rows]) => [id, aggregate(rows)]))
        }))
    }
    groups = { byScenario: collect('scenario'), byFormat: collect('format'), byScenarioFormat: collect('both') }
  }
  return {
    planId: frozen.planId,
    matrixHash: frozen.matrixHash,
    resultKind,
    overall: aggregate(outcomes),
    byConfiguration: Object.fromEntries([...byConfiguration].map(([id, rows]) => [id, aggregate(rows)])),
    ...(groups ? { groups } : {})
  }
}

/** 与应用版本解耦的评测判定；只读取外部金标，绝不内置真实素材。 */
export interface RagQuestion {
  id: string
  scenario: string
  subtype: string
  q: string
  prev?: string
  scope?: string[]
  gold?: { title: string; quote: string }[]
  goldAll?: { title: string }[]
  expectNone?: boolean
  needsOcr?: boolean
  needsAsr?: boolean
  gated: string
  /** 现有接口不能检索的数据仍参与计分；不能静默剔除。 */
  unavailable?: string
}

export interface EvalHit {
  text: string
  title: string
  heading?: string
  locator?: string | null
  parentType: string
  parentId: string
  ownerId: string
  score: number
  sim?: number
}

export function normalizeGold(text: string): string {
  return [...text]
    .map((ch) => {
      const n = ch.codePointAt(0)!
      if (ch === '⻛') return '风'
      if ((n >= 0x2e80 && n <= 0x2eff) || (n >= 0x2f00 && n <= 0x2fdf) || (n >= 0xf900 && n <= 0xfaff) || (n >= 0x2f800 && n <= 0x2fa1f)) {
        const normalized = ch.normalize('NFKC')
        if (/^\p{Script=Han}$/u.test(normalized)) return normalized
      }
      if ((n >= 0xff10 && n <= 0xff19) || (n >= 0xff21 && n <= 0xff3a) || (n >= 0xff41 && n <= 0xff5a))
        return String.fromCodePoint(n - 0xfee0)
      if ((n >= 0x200b && n <= 0x200d) || n === 0xfeff) return ''
      return n === 0xa0 ? ' ' : ch
    })
    .join('')
    .replace(/\s+/g, ' ')
    .trim()
}

export function percentile(values: number[], p: number): number | null {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]
}

export function scoreQuestion(
  q: RagQuestion,
  hits8: EvalHit[],
  hits30: EvalHit[],
  timing: { ms8: number; ms30: number; scopeIds: string[] }
) {
  const matches = (h: EvalHit): boolean =>
    (q.gold ?? []).some(
      (g) =>
        normalizeGold(h.title).includes(normalizeGold(g.title)) &&
        normalizeGold(`${h.heading ?? ''}\n${h.text}`).includes(normalizeGold(g.quote))
    )
  const rank = (hits: EvalHit[]): number | null => {
    const i = hits.findIndex(matches)
    return i === -1 ? null : i + 1
  }
  const outside = (hits: EvalHit[]): number => (q.scope?.length ? hits.filter((h) => !timing.scopeIds.includes(h.parentId)).length : 0)
  return {
    ...q,
    rank8: rank(hits8.slice(0, 8)),
    rank30: rank(hits30.slice(0, 30)),
    firstSourceCorrect:
      q.subtype === 'disambig'
        ? !!hits8[0] && (q.gold ?? []).some((g) => normalizeGold(hits8[0].title).includes(normalizeGold(g.title)))
        : null,
    coverage30: q.goldAll?.length
      ? q.goldAll.filter((g) => hits30.some((h) => normalizeGold(h.title).includes(normalizeGold(g.title)))).length / q.goldAll.length
      : null,
    outOfScope8: outside(hits8),
    outOfScope30: outside(hits30),
    highestRetrievalScore: q.expectNone ? Math.max(0, ...hits8.map((h) => h.score)) : null,
    highestSimilarity:
      q.expectNone && hits8.some((h) => h.sim !== undefined)
        ? Math.max(...hits8.flatMap((h) => (h.sim === undefined ? [] : [h.sim])))
        : null,
    ms8: timing.ms8,
    ms30: timing.ms30,
    // 审查者需要真实前 8 / 30 条；失败摘要只显示前三条的前 40 字。
    hits8,
    hits30,
    actualTop3: hits8.slice(0, 3).map((h) => ({ title: h.title, text: h.text.slice(0, 40) }))
  }
}

export type ScoredQuestion = ReturnType<typeof scoreQuestion>

function groupMetrics(rows: ScoredQuestion[]) {
  const answerable = rows.filter((r) => !r.expectNone && !!r.gold?.length)
  const at = (k: number, field: 'rank8' | 'rank30'): number | null =>
    answerable.length ? answerable.filter((r) => r[field] !== null && r[field]! <= k).length / answerable.length : null
  const mrr = (field: 'rank8' | 'rank30'): number | null =>
    answerable.length ? answerable.reduce((s, r) => s + (r[field] ? 1 / r[field]! : 0), 0) / answerable.length : null
  const disambig = rows.filter((r) => r.firstSourceCorrect !== null)
  const coverage = rows.filter((r) => r.coverage30 !== null)
  return {
    count: rows.length,
    answerable: answerable.length,
    recall1: at(1, 'rank8'),
    recall3: at(3, 'rank8'),
    recall8: at(8, 'rank8'),
    recall30: at(30, 'rank30'),
    mrr8: mrr('rank8'),
    mrr30: mrr('rank30'),
    firstSourceAccuracy: disambig.length ? disambig.filter((r) => r.firstSourceCorrect).length / disambig.length : null,
    coverage30: coverage.length ? coverage.reduce((s, r) => s + r.coverage30!, 0) / coverage.length : null,
    outOfScope8: rows.reduce((s, r) => s + r.outOfScope8, 0),
    outOfScope30: rows.reduce((s, r) => s + r.outOfScope30, 0),
    noAnswerScores: rows.filter((r) => r.expectNone).map((r) => ({ id: r.id, score: r.highestRetrievalScore })),
    noAnswerSimilarities: rows.filter((r) => r.expectNone).map((r) => ({ id: r.id, similarity: r.highestSimilarity })),
    latency8: {
      p50: percentile(
        rows.map((r) => r.ms8),
        0.5
      ),
      p95: percentile(
        rows.map((r) => r.ms8),
        0.95
      )
    },
    latency30: {
      p50: percentile(
        rows.map((r) => r.ms30),
        0.5
      ),
      p95: percentile(
        rows.map((r) => r.ms30),
        0.95
      )
    }
  }
}

export function summarize(rows: ScoredQuestion[]) {
  const groups = (field: 'scenario' | 'subtype' | 'gated') =>
    Object.fromEntries([...new Set(rows.map((r) => r[field]))].map((v) => [v, groupMetrics(rows.filter((r) => r[field] === v))]))
  return {
    overall: groupMetrics(rows),
    byScenario: groups('scenario'),
    bySubtype: groups('subtype'),
    byVersion: groups('gated'),
    scoreKind: 'Application RRF ranking score; not cosine similarity',
    failures: rows.filter((r) => !r.expectNone && !!r.gold?.length && r.rank8 === null),
    rows
  }
}

export interface AnswerEvaluationRow {
  id: string
  modelKey: string
  subtype: string
  expectNone: boolean
  answerMs?: number
  usage?: (Usage & { cost?: number | null }) | null
  score?: { correct: number; complete: number; citations: number; honesty: number; total?: number; refused?: boolean | null } | null
}
function metrics(rows: AnswerEvaluationRow[]) {
  const graded = rows.filter((r) => r.score),
    citations = rows.filter((r) => !r.expectNone),
    none = rows.filter((r) => r.expectNone)
  const rate = (group: AnswerEvaluationRow[], pass: (r: AnswerEvaluationRow) => boolean): number | null =>
    group.length && group.every((r) => r.score) ? group.filter(pass).length / group.length : null
  const timed = rows.filter((r) => typeof r.answerMs === 'number'),
    reported = rows.flatMap((r) => (r.usage ? [r.usage] : []))
  const sum = (key: keyof Usage) => reported.reduce((s, u) => s + u[key], 0)
  return {
    count: rows.length,
    graded: graded.length,
    scoreMean:
      graded.length && graded.every((r) => typeof r.score?.total === 'number')
        ? graded.reduce((s, r) => s + r.score!.total!, 0) / graded.length
        : null,
    correctRate: rate(rows, (r) => r.score!.correct === 2 && (r.expectNone || r.score!.complete === 2)),
    citationRate: rate(citations, (r) => r.score!.citations === 2),
    refusalRate:
      none.length && none.every((r) => r.score && typeof r.score.refused === 'boolean')
        ? none.filter((r) => r.score!.refused && r.score!.honesty === 2).length / none.length
        : null,
    answerMsMean: timed.length ? timed.reduce((s, r) => s + r.answerMs!, 0) / timed.length : null,
    usage: {
      reported: reported.length,
      missing: rows.length - reported.length,
      inputTokens: sum('inputTokens'),
      outputTokens: sum('outputTokens'),
      cachedInputTokens: sum('cachedInputTokens'),
      reasoningTokens: sum('reasoningTokens'),
      inputTokensMean: reported.length ? sum('inputTokens') / reported.length : null,
      outputTokensMean: reported.length ? sum('outputTokens') / reported.length : null
    },
    cost: {
      reported: reported.filter((u) => typeof u.cost === 'number').length,
      missing: rows.length - reported.filter((u) => typeof u.cost === 'number').length,
      total: reported.some((u) => typeof u.cost === 'number') ? reported.reduce((n, u) => n + (u.cost ?? 0), 0) : null
    }
  }
}
/** Legacy diagnostic summary: scoreMean uses graded rows only. Formal frozen
 * denominator metrics must use aggregateExpectedMetrics instead. */
export function summarizeAnswerModels(rows: AnswerEvaluationRow[]) {
  const models = [...new Set(rows.map((r) => r.modelKey))],
    subtypes = [...new Set(rows.map((r) => r.subtype))]
  const byModel = Object.fromEntries(models.map((model) => [model, metrics(rows.filter((r) => r.modelKey === model))]))
  const bySubtype = Object.fromEntries(
    subtypes.map((type) => [
      type,
      Object.fromEntries(models.map((model) => [model, metrics(rows.filter((r) => r.modelKey === model && r.subtype === type))]))
    ])
  )
  const gapsOver10pp: { subtype: string; metric: string; a: number; b: number; gap: number }[] = []
  if (models.length === 2)
    for (const subtype of subtypes)
      for (const metric of ['correctRate', 'citationRate', 'refusalRate'] as const) {
        const a = bySubtype[subtype][models[0]][metric],
          b = bySubtype[subtype][models[1]][metric]
        if (a !== null && b !== null && Math.round(Math.abs(a - b) * 1_000_000) > 100000)
          gapsOver10pp.push({ subtype, metric, a, b, gap: Math.abs(a - b) })
      }
  return { modelOrder: models, byModel, bySubtype, gapsOver10pp }
}
