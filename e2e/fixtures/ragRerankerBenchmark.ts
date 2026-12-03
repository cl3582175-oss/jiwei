import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { TestInfo } from '@playwright/test'
import { z } from 'zod'
import type { ChatScope } from '../../src/shared/schemas'
import type { SearchHit } from '../../src/shared/types'
import type { RerankInput } from '../../src/main/services/ai/rerank'
import type { KnowledgeHealthApp } from './knowledgeHealthApp'
import type {} from './ragRerankerBenchmarkMain'
import { percentile } from './ragMetrics'
import { scoreQ0Question, type Q0Question } from './ragQ0'

export const RAG_BASELINE_DATASET_HASH = '397e29594a64bf25aaf7c6a5e180344ca011c21162515496cd4a2d7bc758d006'
// The historical installed-model latency gate used 1.5 s and candidate arms starting at 20.
const budget = Object.freeze({ maxCandidates: 20, timeoutMs: 1500 })
const measurementOffset = 128
const digest = (value: string): string => createHash('sha256').update(value).digest('hex')
const json = (value: unknown): string => JSON.stringify(value, null, 2) + '\n'
export const rerankerTimingCaseIds = Object.freeze(['case-002', 'case-003', 'case-006', 'case-008', 'case-097', 'case-117'])

export interface RetrievalObservation {
  hits: SearchHit[]
  availability: string
  milliseconds: number
}
export interface BaselineScore {
  id: string
  category: string
  availability: string
  milliseconds: number
  recall8: number
  reciprocalRank8: number
  ndcg8: number
  atomRanks8: (number | null)[]
  locators: { returned: boolean; correct: boolean }[]
}
export interface BenchmarkCase {
  question: Q0Question
  query: string
  scope: ChatScope
  score(observed: RetrievalObservation): BaselineScore
}
interface LabelledPair {
  caseId: string
  queryHash: string
  documentHash: string
  source: string
  rawScore: number
  atoms: string[]
}
interface ScoreBin {
  low: number
  high: number
  positives: number
  total: number
}
interface CalibrationReceipt {
  report: {
    version: string
    runtimeBundleHash: string
    budget: typeof budget
    calibration: {
      version: string
      revision: string
      profileHash: string
      datasetHash: string
      points: { rawScore: number; rankScore: number }[]
    }
  }
  sha256: string
  warmupMs: number
}
interface CaseIdentity {
  id: string
  queryHash: string
  candidateCount: number
}

function readFrozenSummary(summaryPath: string) {
  const summary = readFileSync(summaryPath, 'utf8')
  const prior = JSON.parse(summary) as {
    plan: {
      datasetHash: string
      budget: typeof budget
      identity: { profileHash: string; buildHash: string; profile?: { serializationVersion: RerankInput['protocol'] } }
      partition: { training: string[]; validation: string[] }
    }
    fitted: CalibrationReceipt
    summary: {
      trainingCases: number
      trainingReranked: number
      pairSamples: number
      positivePairs: number
    }
  }
  const calibrationPath = join(dirname(summaryPath), 'baseline-148-pava-v1.json')
  const calibration = readFileSync(calibrationPath, 'utf8')
  if (digest(calibration) !== prior.fitted.sha256 || JSON.stringify(JSON.parse(calibration)) !== JSON.stringify(prior.fitted.report))
    throw new Error('RERANKER_FROZEN_CALIBRATION_CHANGED')
  const serializationVersion = prior.plan.identity.profile?.serializationVersion ?? 'local-rerank-input-v1'
  return { ...prior, calibration, calibrationPath, serializationVersion, summaryHash: digest(summary) }
}

function installedArtifacts() {
  const modelPath = process.env.JIWEI_RERANK_TEST_MODEL
  const runtimeDirectory = process.env.JIWEI_RERANK_TEST_RUNTIME
  if (!modelPath || !runtimeDirectory) throw new Error('RERANKER_BENCHMARK_REQUIRES_EXISTING_MODEL_AND_RUNTIME')
  const runtime = { directory: runtimeDirectory, binary: join(runtimeDirectory, 'llama-server'), variant: 'metal' as const, legacy: true }
  return { modelPath, runtime }
}

export function summarizeBaselineScores(rows: BaselineScore[]) {
  const locators = rows.flatMap((row) => row.locators)
  const recallAt = (cutoff: number) =>
    rows.reduce((sum, { atomRanks8 }) => sum + atomRanks8.filter((rank) => rank !== null && rank <= cutoff).length / atomRanks8.length, 0) /
    rows.length
  return {
    cases: rows.length,
    partial: rows.filter((row) => row.availability === 'partial').length,
    recall1: recallAt(1),
    recall3: recallAt(3),
    recall5: recallAt(5),
    recall8: rows.reduce((sum, row) => sum + row.recall8, 0) / rows.length,
    mrr8: rows.reduce((sum, row) => sum + row.reciprocalRank8, 0) / rows.length,
    ndcg8: rows.reduce((sum, row) => sum + row.ndcg8, 0) / rows.length,
    p95Ms: percentile(
      rows.map((row) => row.milliseconds),
      0.95
    ),
    explicitLocators: {
      expected: locators.length,
      returned: locators.filter((row) => row.returned).length,
      correct: locators.filter((row) => row.correct).length
    }
  }
}

const referenceReportSchema = z.object({
  datasetHash: z.string().regex(/^[a-f0-9]{64}$/),
  mode: z.literal('keyword-only'),
  cases: z
    .array(
      z.object({
        id: z.string().min(1),
        category: z.string().min(1),
        availability: z.string().min(1),
        milliseconds: z.number().nonnegative(),
        recall8: z.number().min(0).max(1),
        reciprocalRank8: z.number().min(0).max(1),
        ndcg8: z.number().min(0).max(1),
        atomRanks8: z.array(z.number().int().min(1).max(8).nullable()).min(1),
        locators: z.array(z.object({ returned: z.boolean(), correct: z.boolean() }))
      })
    )
    .min(1)
})

/** Compare observations from the same frozen corpus and question set. */
export function compareBaselineScores(datasetHash: string, current: BaselineScore[], saved: unknown) {
  const report = referenceReportSchema.parse(saved)
  if (report.datasetHash !== datasetHash) throw new Error('Baseline report uses a different dataset hash')
  const byId = new Map(report.cases.map((row) => [row.id, row]))
  if (byId.size !== report.cases.length || byId.size !== current.length || new Set(current.map((row) => row.id)).size !== current.length)
    throw new Error('Baseline report must contain the same distinct questions')
  const matched = current.map((row) => {
    const prior = byId.get(row.id)
    if (
      !prior ||
      prior.category !== row.category ||
      prior.atomRanks8.length !== row.atomRanks8.length ||
      prior.locators.length !== row.locators.length
    )
      throw new Error(`Baseline report mismatches question ${row.id}`)
    return prior
  })
  const reference = summarizeBaselineScores(matched)
  const candidate = summarizeBaselineScores(current)
  return {
    reference,
    delta: {
      recall1: candidate.recall1 - reference.recall1,
      recall3: candidate.recall3 - reference.recall3,
      recall5: candidate.recall5 - reference.recall5,
      recall8: candidate.recall8 - reference.recall8,
      mrr8: candidate.mrr8 - reference.mrr8,
      ndcg8: candidate.ndcg8 - reference.ndcg8,
      p95Ms: candidate.p95Ms !== null && reference.p95Ms !== null ? candidate.p95Ms - reference.p95Ms : null
    }
  }
}

function heldOutCase(index: number): boolean {
  if (index < 96) return Math.floor(index / 8) % 3 === 1
  if (index < 136) return ((index - 96) % 20) % 3 === 1
  return true
}

/** Weighted isotonic regression on up to 32 equal-width logit bins, with a
 * small fixed slope to preserve score order when an empirical block is flat. */
function fitRankCalibration(samples: LabelledPair[]) {
  const ordered = samples.toSorted((a, b) => a.rawScore - b.rawScore)
  const min = ordered[0]?.rawScore
  const max = ordered.at(-1)?.rawScore
  if (
    min === undefined ||
    max === undefined ||
    min === max ||
    !samples.some((sample) => sample.atoms.length) ||
    samples.every((sample) => sample.atoms.length)
  )
    throw new Error('RERANKER_CALIBRATION_LABELS_INSUFFICIENT')
  const bins = new Map<number, ScoreBin>()
  for (const sample of ordered) {
    const raw = sample.rawScore
    const index = Math.min(31, Math.floor(((raw - min) / (max - min)) * 32))
    const bin = bins.get(index) ?? { low: raw, high: raw, positives: 0, total: 0 }
    bin.high = raw
    bin.positives += Number(sample.atoms.length > 0)
    bin.total++
    bins.set(index, bin)
  }
  const blocks: ScoreBin[] = []
  for (const bin of bins.values()) {
    blocks.push({ ...bin })
    while (blocks.length > 1) {
      const right = blocks.at(-1)!
      const left = blocks.at(-2)!
      if (left.positives * right.total <= right.positives * left.total) break
      blocks.pop()
      left.high = right.high
      left.positives += right.positives
      left.total += right.total
    }
  }
  return blocks.flatMap(({ low, high, positives, total }) =>
    [...new Set([low, high])].map((rawScore) => ({
      rawScore,
      rankScore: 1 + positives / total + 0.001 * ((rawScore - min) / (max - min))
    }))
  )
}

export async function runRerankerBenchmark(
  health: KnowledgeHealthApp,
  info: TestInfo,
  datasetHash: string,
  cases: BenchmarkCase[],
  bindings: Record<string, string>,
  ipcBaseline: BaselineScore[],
  priorSummaryPath?: string
): Promise<void> {
  if (datasetHash !== RAG_BASELINE_DATASET_HASH || cases.length !== 148) throw new Error('RERANKER_BASELINE_DATASET_CHANGED')
  const { modelPath, runtime } = installedArtifacts()
  const prior = priorSummaryPath ? readFrozenSummary(priorSummaryPath) : null
  const directory = health.directory
  const identity = await health.app.evaluate(
    async (_, input) => {
      if (!globalThis.jiweiRerankerBenchmark) throw new Error('Run the isolated benchmark build from rag-reranker-vite.config.ts')
      return globalThis.jiweiRerankerBenchmark.identity(input)
    },
    { directory, runtime, budget, serializationVersion: prior?.serializationVersion }
  )
  const training = cases.filter((_, index) => !heldOutCase(index))
  const validation = cases.filter((_, index) => heldOutCase(index))
  const partition = {
    rule: 'station-by-eight and duplicate XLSX/CSV IDs grouped; middle third by ordinal; last 12 heterogeneous cases held out',
    training: training.map(({ question }) => question.id),
    validation: validation.map(({ question }) => question.id)
  }
  let previousCases: CaseIdentity[] | undefined
  if (prior && priorSummaryPath) {
    if (
      prior.plan.datasetHash !== datasetHash ||
      prior.plan.identity.profileHash !== identity.profileHash ||
      prior.plan.budget.maxCandidates !== budget.maxCandidates ||
      prior.plan.budget.timeoutMs !== budget.timeoutMs ||
      JSON.stringify(prior.plan.partition.training) !== JSON.stringify(partition.training) ||
      JSON.stringify(prior.plan.partition.validation) !== JSON.stringify(partition.validation)
    )
      throw new Error('RERANKER_REPLAY_CONFIGURATION_CHANGED')
    const old = JSON.parse(readFileSync(join(dirname(priorSummaryPath), 'reranker-validation-cases.json'), 'utf8')) as {
      controls: CaseIdentity[]
      fitted: { sha256: string }
    }
    if (
      old.fitted.sha256 !== prior.fitted.sha256 ||
      old.controls.length !== validation.length ||
      validation.some((item, index) => old.controls[index].id !== item.question.id || old.controls[index].queryHash !== digest(item.query))
    )
      throw new Error('RERANKER_REPLAY_RESOLVED_INPUT_CHANGED')
    previousCases = old.controls
  }
  const plan = {
    version: 'baseline-148-local-reranker-v1',
    datasetHash,
    identity,
    budget,
    maximumReturnedHits: 8,
    partition,
    policy: 'full deduplicated candidate set or unchanged base ranking; no prefix truncation',
    fit: '32 raw-score bins, label-weighted isotonic fit, rank units 1+estimate plus fixed 0.001 normalized raw-order slope',
    labels: 'strict same-hit baseline evidence atom match',
    latency: 'paired trace-enabled Main retrieve wall time plus separate rerank stage duration; explicit warmup excluded',
    source: 'synthetic baseline corpus',
    ...(prior
      ? {
          replay: 'previously-observed-holdout-v1',
          originalSummarySha256: prior.summaryHash,
          originalBuildHash: prior.plan.identity.buildHash,
          frozenCalibrationSha256: prior.fitted.sha256
        }
      : {})
  }
  writeFileSync(info.outputPath('reranker-plan.json'), json(plan))

  const search = (item: BenchmarkCase, limit: number) =>
    health.app.evaluate(async (_, input) => globalThis.jiweiRerankerBenchmark!.search(input), {
      directory,
      query: item.query,
      scope: item.scope,
      limit
    })
  const stop = () => health.app.evaluate(async (_, input) => globalThis.jiweiRerankerBenchmark!.stop(input), directory)
  const warm = (calibrationPath: string, approvedCalibrationHash: string) =>
    health.app.evaluate(async (_, input) => globalThis.jiweiRerankerBenchmark!.prepare(input), {
      directory,
      admission: { modelPath, runtime, calibrationPath, approvedCalibrationHash }
    })
  const prepare = async (name: string, dataset: string, points: { rawScore: number; rankScore: number }[]): Promise<CalibrationReceipt> => {
    const report = {
      version: 'installed-reranker-calibration-v1',
      runtimeBundleHash: identity.runtimeBundleHash,
      budget,
      calibration: {
        version: 'piecewise-rank-v1',
        revision: name,
        profileHash: identity.profileHash,
        datasetHash: dataset,
        points
      }
    }
    const content = json(report)
    const calibrationPath = info.outputPath(name + '.json')
    const approvedCalibrationHash = digest(content)
    writeFileSync(calibrationPath, content)
    const warmupMs = await warm(calibrationPath, approvedCalibrationHash)
    return { report, sha256: approvedCalibrationHash, warmupMs }
  }
  const selected = (hits: SearchHit[]) =>
    hits.map(({ parentId, text, score }) => ({ source: sourceAliases.get(parentId) ?? null, documentHash: digest(text), score }))
  const observation = (item: BenchmarkCase, result: Awaited<ReturnType<typeof search>>) => ({
    ...item.score(result),
    rerank: result.rerank,
    rerankMs: result.rerankMs,
    candidateCount: result.candidateCount,
    queryHash: digest(item.query),
    selected: selected(result.hits)
  })
  const sourceAliases = new Map(Object.entries(bindings).map(([source, id]) => [id, source]))
  const samples: LabelledPair[] = []
  const trained: ReturnType<typeof observation>[] = []
  const controls: ReturnType<typeof observation>[] = []
  for (const item of validation) controls.push(observation(item, await search(item, 8)))
  if (previousCases) {
    const candidateChanges = previousCases.flatMap((previous, index) => {
      const current = controls[index]
      return previous.candidateCount === current.candidateCount
        ? []
        : [{ id: current.id, previous: previous.candidateCount, current: current.candidateCount }]
    })
    if (candidateChanges.length) {
      writeFileSync(info.outputPath('reranker-replay-candidate-changes.json'), json(candidateChanges))
      throw new Error('RERANKER_REPLAY_CANDIDATE_COUNTS_CHANGED')
    }
  }
  const fit = async () => {
    const measurement = await prepare('measurement-affine-v1', datasetHash, [
      { rawScore: -measurementOffset, rankScore: 0 },
      { rawScore: measurementOffset, rankScore: 2 * measurementOffset }
    ])
    try {
      for (const item of training) {
        const result = await search(item, budget.maxCandidates)
        trained.push(observation(item, result))
        if (result.rerank?.state !== 'available') continue
        if (
          result.rerank.profileHash !== identity.profileHash ||
          result.scores?.length !== result.candidateCount ||
          result.selection.length !== result.candidateCount
        )
          throw new Error('RERANKER_MEASUREMENT_PARTIAL_CANDIDATES')
        const priors = new Map(result.prior.map(({ key, factor }) => [key, factor]))
        const scores = new Map(result.scores.map(({ key, score }) => [key, score]))
        for (const { key, rank } of result.selection) {
          const hit = result.hits[rank - 1]
          const prior = priors.get(key)
          const weighted = scores.get(key)
          const source = sourceAliases.get(hit?.parentId ?? '')
          if (!hit || !source || !(prior && prior > 0) || weighted === undefined) throw new Error('RERANKER_MEASUREMENT_ROW_UNMATCHED')
          // Invert the observed affine scale and retrieval soft prior, then round
          // back to the native float32 logit representation.
          const rawScore = Math.fround(weighted / prior - measurementOffset)
          const scored = scoreQ0Question(item.question, [hit], [], bindings)
          samples.push({
            caseId: item.question.id,
            queryHash: digest(item.query),
            documentHash: digest(hit.text),
            source,
            rawScore,
            atoms: item.question.goldAtoms.filter((_, i) => scored.atomRanks8[i] === 1).map(({ id }) => id)
          })
        }
      }
    } finally {
      await stop()
      writeFileSync(info.outputPath('reranker-training.json'), json({ plan, measurement, trained, samples }))
    }
    const trainingHash = digest(JSON.stringify({ datasetHash, identity, budget, partition, samples }))
    return prepare('baseline-148-pava-v1', trainingHash, fitRankCalibration(samples))
  }
  const reuse = async () => {
    if (!prior) throw new Error('RERANKER_REPLAY_CALIBRATION_REQUIRED')
    const path = info.outputPath('baseline-148-pava-v1.json')
    writeFileSync(path, prior.calibration)
    return { ...prior.fitted, warmupMs: await warm(path, prior.fitted.sha256) }
  }
  const fitted = prior ? await reuse() : await fit()
  const heldout: ReturnType<typeof observation>[] = []
  const ipcReplayed: (BaselineScore & { selected: ReturnType<typeof selected> })[] = []
  let ipcSmoke: BaselineScore | null = null
  try {
    for (const item of validation) {
      const result = await search(item, 8)
      heldout.push(observation(item, result))
      if (prior || (!ipcSmoke && result.rerank?.state === 'available')) {
        const observed = await health.page.evaluate(
          async ({ query, scope }) => {
            const start = performance.now()
            const result = await window.jiwei.knowledge.searchWithStatus(query, scope, 8)
            return { ...result, milliseconds: performance.now() - start }
          },
          { query: item.query, scope: item.scope }
        )
        const score = item.score(observed)
        if (prior) ipcReplayed.push({ ...score, selected: selected(observed.hits) })
        if (!ipcSmoke && result.rerank?.state === 'available') ipcSmoke = score
      }
    }
  } finally {
    await stop()
    writeFileSync(info.outputPath('reranker-validation-cases.json'), json({ plan, fitted, controls, heldout, ipcSmoke, ipcReplayed }))
  }
  const reasons = new Map<string, number>()
  const available = heldout.filter((row) => row.rerank?.state === 'available')
  for (const row of heldout) {
    if (row.rerank?.state === 'available') continue
    const reason = row.rerank?.reasonCode ?? 'RERANKER_STAGE_ABSENT'
    reasons.set(reason, (reasons.get(reason) ?? 0) + 1)
  }
  const control = summarizeBaselineScores(controls)
  const result = summarizeBaselineScores(heldout)
  const byCategory = Object.fromEntries(
    [...new Set(heldout.map((row) => row.category))].map((category) => [
      category,
      {
        control: summarizeBaselineScores(controls.filter((row) => row.category === category)),
        reranked: summarizeBaselineScores(heldout.filter((row) => row.category === category)),
        rerankerAvailable: available.filter((row) => row.category === category).length
      }
    ])
  )
  const summary = {
    ipcBaseline: summarizeBaselineScores(ipcBaseline),
    trainingCases: prior?.summary.trainingCases ?? trained.length,
    trainingReranked: prior?.summary.trainingReranked ?? trained.filter((row) => row.rerank?.state === 'available').length,
    pairSamples: prior?.summary.pairSamples ?? samples.length,
    positivePairs: prior?.summary.positivePairs ?? samples.filter((sample) => sample.atoms.length).length,
    control,
    reranked: result,
    delta: { recall8: result.recall8 - control.recall8, mrr8: result.mrr8 - control.mrr8, ndcg8: result.ndcg8 - control.ndcg8 },
    rerankerAvailable: available.length,
    candidateCapOverflow: heldout.filter(({ candidateCount }) => candidateCount > budget.maxCandidates).length,
    stageP95Ms: percentile(
      heldout.flatMap(({ rerankMs }) => (rerankMs === null ? [] : [rerankMs])),
      0.95
    ),
    successfulStageP95Ms: available.length
      ? percentile(
          available.map(({ rerankMs }) => rerankMs!),
          0.95
        )
      : null,
    fallbackReasons: Object.fromEntries(reasons),
    ipcSmoke,
    ...(ipcReplayed.length
      ? {
          ipcReplay: {
            baseline: summarizeBaselineScores(ipcBaseline.filter(({ id }) => partition.validation.includes(id))),
            warmed: summarizeBaselineScores(ipcReplayed),
            goldRankMismatches: ipcReplayed
              .filter((row, index) => JSON.stringify(row.atomRanks8) !== JSON.stringify(heldout[index].atomRanks8))
              .map(({ id }) => id),
            selectedOrderMismatches: ipcReplayed
              .filter(
                (row, index) =>
                  JSON.stringify(row.selected.map(({ source, documentHash }) => [source, documentHash])) !==
                  JSON.stringify(heldout[index].selected.map(({ source, documentHash }) => [source, documentHash]))
              )
              .map(({ id }) => id)
          }
        }
      : {}),
    byCategory
  }
  writeFileSync(info.outputPath('reranker-summary.json'), json({ plan, fitted, summary }))
  console.log(JSON.stringify({ rerankerBenchmark: summary }))
}

export async function runRerankerTimingDiagnostic(
  health: KnowledgeHealthApp,
  info: TestInfo,
  datasetHash: string,
  cases: BenchmarkCase[],
  priorSummaryPath: string
): Promise<void> {
  const prior = readFrozenSummary(priorSummaryPath)
  if (
    datasetHash !== RAG_BASELINE_DATASET_HASH ||
    datasetHash !== prior.plan.datasetHash ||
    cases.length !== rerankerTimingCaseIds.length ||
    cases.some(({ question }) => !prior.plan.partition.training.includes(question.id))
  )
    throw new Error('RERANKER_DIAGNOSTIC_TRAINING_SET_MISMATCH')
  const { modelPath, runtime } = installedArtifacts()
  const directory = health.directory
  const { calibrationPath } = prior
  const identity = await health.app.evaluate(
    async (_, input) => {
      if (!globalThis.jiweiRerankerBenchmark) throw new Error('Run the isolated benchmark build from rag-reranker-vite.config.ts')
      return globalThis.jiweiRerankerBenchmark.identity(input)
    },
    { directory, runtime, budget, serializationVersion: prior.serializationVersion }
  )
  if (identity.profileHash !== prior.plan.identity.profileHash) throw new Error('RERANKER_DIAGNOSTIC_PROFILE_CHANGED')
  const warmupMs = await health.app.evaluate(async (_, input) => globalThis.jiweiRerankerBenchmark!.prepare(input), {
    directory,
    admission: { modelPath, runtime, calibrationPath, approvedCalibrationHash: prior.fitted.sha256 }
  })
  const search = (item: BenchmarkCase, profile = false) =>
    health.app.evaluate(async (_, input) => globalThis.jiweiRerankerBenchmark!.search(input), {
      directory,
      query: item.query,
      scope: item.scope,
      limit: 8,
      timing: true,
      profile
    })
  const observations = []
  try {
    for (const item of cases) {
      for (let repetition = 1; repetition <= 3; repetition++) {
        const result = await search(item)
        const tokenize = result.calls.filter(({ endpoint }) => endpoint === '/tokenize')
        const score = result.calls.filter(({ endpoint }) => endpoint === '/reranking')
        const tokenizeMs = tokenize.reduce((sum, call) => sum + call.elapsedMs, 0)
        const scoreMs = score.reduce((sum, call) => sum + call.elapsedMs, 0)
        observations.push({
          id: item.question.id,
          scope: item.scope.type,
          repetition,
          rerank: result.rerank,
          candidateCount: result.candidateCount,
          totalMs: result.milliseconds,
          rerankMs: result.rerankMs,
          tokenizeMs,
          scoreMs,
          outsideSocketMs: result.rerankMs === null ? null : result.rerankMs - tokenizeMs - scoreMs,
          tokenizeHeaders: tokenize.filter((call) => call.headers).length,
          scoreHeaders: score.filter((call) => call.headers).length,
          calls: result.calls
        })
      }
    }
    const representative = cases.find((item) => item.question.id === 'case-003')!
    const profiled = await search(representative, true)
    if (!profiled.cpuProfile) throw new Error('RERANKER_DIAGNOSTIC_PROFILE_MISSING')
    writeFileSync(info.outputPath('reranker-case-003.cpuprofile'), json(profiled.cpuProfile))
  } finally {
    await health.app.evaluate(async (_, input) => globalThis.jiweiRerankerBenchmark!.stop(input), directory)
    writeFileSync(
      info.outputPath('reranker-timing.json'),
      json({ datasetHash, identity, budget, fittedReportSha256: prior.fitted.sha256, warmupMs, observations })
    )
  }
}
