// 检索质量基准：启动已构建的应用（out/）+ 隔离 userData，导入自制样本库，等待索引，逐题调用
// window.jiwei.knowledge.search，输出 Recall@1/5/8、MRR、nDCG@8 与延迟分位数到 eval/rag/results/<时间戳>/。
//
// 配置（环境变量）：
//   JIWEI_RAG_EVAL_MODE=keyword|local|cloud     默认 keyword（不配置任何 AI）
//   JIWEI_RAG_EVAL_INDEX_TIMEOUT_MS             等待索引就绪的上限；超时记为结果而非脚本失败
//   JIWEI_RAG_EVAL_LIMIT                        只跑前 N 题（调试用）
//   JIWEI_RAG_EVAL_OUT                          结果根目录，默认 eval/rag/results
//   local：JIWEI_RAG_EVAL_MODEL_SOURCE           可选，已下载模型所在的 appData 目录，只复制模型文件以免重复下载
//   cloud：JIWEI_RAG_EVAL_CLOUD_API_KEY（缺省则跳过）、JIWEI_RAG_EVAL_CLOUD_KIND（默认 openai）、
//          JIWEI_RAG_EVAL_CLOUD_BASE_URL、JIWEI_RAG_EVAL_CLOUD_MODEL（默认 text-embedding-3-small）
import { test, expect, type ElectronApplication, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { constants, cpSync, existsSync, mkdirSync } from 'node:fs'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { isolatedElectron } from '../../e2e/fixtures/isolateElectron'
import { launchRagApp } from '../../e2e/fixtures/ragApp'
import { healthEnvironment } from '../../e2e/fixtures/knowledgeHealthAssets'
import { closeHealthApplication } from '../../e2e/fixtures/knowledgeHealthApp'
import { jsonToYState } from '../../src/main/lib/yjson'
import { corpusTexts, materializeCorpus, type CorpusEntry } from './corpus'
import {
  aggregate,
  errorType,
  normalize,
  percentile,
  scoreQuestion,
  type EvalQuestion,
  type QuestionScore,
  type RankedHit
} from './metrics'
import { renderMarkdown } from './report'

type Mode = 'keyword' | 'local' | 'cloud'
const MODE = (process.env.JIWEI_RAG_EVAL_MODE ?? 'keyword') as Mode
const LIMIT = 8

async function loadQuestions(): Promise<EvalQuestion[]> {
  const file = JSON.parse(await readFile(join(__dirname, 'questions.json'), 'utf8')) as { questions: EvalQuestion[] }
  const limit = Number(process.env.JIWEI_RAG_EVAL_LIMIT) || file.questions.length
  return file.questions.slice(0, limit)
}

function gitInfo() {
  const git = (...args: string[]) => {
    try {
      return execFileSync('git', args, { encoding: 'utf8' }).trim()
    } catch {
      return null
    }
  }
  return { commit: git('rev-parse', 'HEAD'), branch: git('rev-parse', '--abbrev-ref', 'HEAD'), dirty: !!git('status', '--porcelain') }
}

function defaultAppData() {
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support')
  if (process.platform === 'win32') return process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming')
  return join(homedir(), '.config')
}

/** 只复制可复用的模型字节（不复制 PID、租约、设置或用户库），与 e2e/fixtures/embeddingCache 的做法一致。 */
function seedModelCache(directory: string): string[] {
  const source = process.env.JIWEI_RAG_EVAL_MODEL_SOURCE ?? defaultAppData(),
    target = join(directory, 'model-appdata', 'jiwei-models'),
    copied: string[] = []
  mkdirSync(target, { recursive: true })
  for (const name of ['embeddinggemma-2-Q8_0.gguf', 'llama-b11491']) {
    const from = join(source, 'jiwei-models', name)
    if (!existsSync(from)) continue
    cpSync(from, join(target, name), {
      recursive: true,
      mode: constants.COPYFILE_FICLONE,
      filter: (file) => !/^\.lease-\d+$/.test(basename(file))
    })
    copied.push(name)
  }
  return copied
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

async function configure(page: Page): Promise<Record<string, unknown>> {
  if (MODE === 'keyword') return { note: 'no AI provider or embedding configured' }
  if (MODE === 'local') {
    const started = Date.now()
    try {
      await page.evaluate(async () => {
        const settings = await window.jiwei.settings.get()
        await window.jiwei.settings.set({
          ai: { ...settings.ai, localCompute: 'cpu', embedding: { mode: 'local', providerId: null, model: null } }
        })
        await window.jiwei.embedding.installLocal()
      })
      return { localCompute: 'cpu', installLocalMs: Date.now() - started }
    } catch (error) {
      return {
        localCompute: 'cpu',
        installLocalMs: Date.now() - started,
        setupError: errorType(errorText(error)),
        setupMessage: errorText(error)
      }
    }
  }
  const input = {
    kind: process.env.JIWEI_RAG_EVAL_CLOUD_KIND ?? 'openai',
    baseUrl: process.env.JIWEI_RAG_EVAL_CLOUD_BASE_URL,
    apiKey: process.env.JIWEI_RAG_EVAL_CLOUD_API_KEY!,
    model: process.env.JIWEI_RAG_EVAL_CLOUD_MODEL ?? 'text-embedding-3-small'
  }
  try {
    await page.evaluate(async (input) => {
      const provider = await window.jiwei.providers.save({
        kind: input.kind as 'openai',
        name: 'RAG eval embedding',
        ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
        apiKey: input.apiKey,
        models: [input.model],
        enabled: true
      })
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({ ai: { ...settings.ai, embedding: { mode: 'cloud', providerId: provider.id, model: input.model } } })
    }, input)
    return { kind: input.kind, baseUrl: input.baseUrl ?? null, model: input.model }
  } catch (error) {
    return {
      kind: input.kind,
      model: input.model,
      setupError: errorType(errorText(error)),
      setupMessage: errorText(error).replaceAll(input.apiKey, '***')
    }
  }
}

interface Imported {
  name: string
  kind: CorpusEntry['kind']
  format: string
  id: string | null
  importMs: number
  importError: string | null
}

async function importCorpus(page: Page, entries: CorpusEntry[]): Promise<Imported[]> {
  const imported: Imported[] = []
  for (const entry of entries) {
    const started = Date.now()
    try {
      let id: string
      if (entry.kind === 'file') {
        const result = await page.evaluate((path) => window.jiwei.sources.importPaths([path]), entry.path)
        if (result.imported.length !== 1) throw new Error(`RAG_EVAL_IMPORT_COUNT_${result.imported.length}`)
        id = result.imported[0].id
      } else {
        const update = [...jsonToYState(entry.doc)]
        id = await page.evaluate(
          async (input) => {
            const note = await window.jiwei.notes.create({ title: input.title, kind: 'cornell' })
            await window.jiwei.notes.pushUpdate(note.id, Uint8Array.from(input.update))
            return note.id
          },
          { title: entry.name, update }
        )
      }
      imported.push({ name: entry.name, kind: entry.kind, format: entry.format, id, importMs: Date.now() - started, importError: null })
    } catch (error) {
      imported.push({
        name: entry.name,
        kind: entry.kind,
        format: entry.format,
        id: null,
        importMs: Date.now() - started,
        importError: errorText(error)
      })
    }
  }
  return imported
}

interface IndexState {
  name: string
  id: string
  serving: string | null
  segments: number | null
  indexable: number | null
  embedded: number | null
  semantic: boolean | null
  readyAfterMs: number | null
  lastError: string | null
}

/** 轮询每个资料的 indexStatus 直到全部 serving==='ready' 或超时；超时如实记录，不让脚本失败。 */
async function waitForIndex(page: Page, imported: Imported[], timeoutMs: number) {
  const started = Date.now()
  const states: IndexState[] = imported
    .filter((item) => item.kind === 'file' && item.id)
    .map((item) => ({
      name: item.name,
      id: item.id!,
      serving: null,
      segments: null,
      indexable: null,
      embedded: null,
      semantic: null,
      readyAfterMs: null,
      lastError: null
    }))
  while (true) {
    for (const state of states.filter((state) => state.readyAfterMs === null)) {
      try {
        const status = await page.evaluate((id) => window.jiwei.sources.indexStatus(id), state.id)
        Object.assign(state, {
          serving: status.serving,
          segments: status.segments,
          indexable: status.indexable,
          embedded: status.embedded,
          semantic: status.semantic,
          lastError: null
        })
        if (status.serving === 'ready') state.readyAfterMs = Date.now() - started
      } catch (error) {
        state.lastError = errorType(errorText(error))
      }
    }
    if (states.every((state) => state.readyAfterMs !== null) || Date.now() - started >= timeoutMs) break
    await page.waitForTimeout(2000)
  }
  const readiness = await page
    .evaluate(
      (ids) => window.jiwei.sources.readiness(ids),
      states.map((state) => state.id)
    )
    .catch((error) => ({ error: errorText(error) }))
  return {
    timeoutMs,
    waitedMs: Date.now() - started,
    allReady: states.every((state) => state.readyAfterMs !== null),
    timedOut: !states.every((state) => state.readyAfterMs !== null),
    sources: states,
    readiness
  }
}

interface QuestionResult {
  id: string
  category: string
  lang: string
  query: string
  prev?: string
  searchQuery: string
  need: EvalQuestion['need']
  gold: EvalQuestion['gold']
  error: string | null
  errorMessage: string | null
  latencyMs: number | null
  score: QuestionScore
  hits: { rank: number; source: string | null; parentType: string; via: string | null; score: number; relevant: boolean; text: string }[]
}

async function runQuestions(page: Page, questions: EvalQuestion[], idToName: Map<string, string>): Promise<QuestionResult[]> {
  const results: QuestionResult[] = []
  for (const question of questions) {
    const outcome = await page.evaluate(
      async ({ query, prev, limit }) => {
        let searchQuery = query
        try {
          if (prev) searchQuery = await window.jiwei.knowledge.queryFor(query, prev)
          const started = performance.now()
          const hits = await window.jiwei.knowledge.search(searchQuery, { type: 'all' }, limit, {})
          return {
            ok: true as const,
            searchQuery,
            latencyMs: performance.now() - started,
            hits: hits.map((hit) => ({
              parentType: hit.parentType,
              parentId: hit.parentId,
              ownerId: hit.ownerId,
              title: hit.title,
              text: hit.text,
              score: hit.score,
              via: hit.via ?? null
            }))
          }
        } catch (error) {
          return { ok: false as const, searchQuery, error: error instanceof Error ? error.message : String(error) }
        }
      },
      { query: question.query, prev: question.prev ?? null, limit: LIMIT }
    )
    const ranked: RankedHit[] = outcome.ok
      ? outcome.hits.map((hit) => ({ source: idToName.get(hit.parentId) ?? idToName.get(hit.ownerId) ?? null, text: hit.text }))
      : []
    const score = scoreQuestion(question, ranked)
    results.push({
      id: question.id,
      category: question.category,
      lang: question.lang,
      query: question.query,
      ...(question.prev ? { prev: question.prev } : {}),
      searchQuery: outcome.searchQuery,
      need: question.need,
      gold: question.gold,
      error: outcome.ok ? null : errorType(outcome.error),
      errorMessage: outcome.ok ? null : outcome.error,
      latencyMs: outcome.ok ? Math.round(outcome.latencyMs * 10) / 10 : null,
      score,
      hits: outcome.ok
        ? outcome.hits.map((hit, index) => ({
            rank: index + 1,
            source: ranked[index].source,
            parentType: hit.parentType,
            via: hit.via,
            score: hit.score,
            relevant: question.gold.some(
              (gold) => ranked[index].source === gold.source && normalize(hit.text).includes(normalize(gold.snippet))
            ),
            text: hit.text.length > 240 ? hit.text.slice(0, 240) + '…' : hit.text
          }))
        : []
    })
  }
  return results
}

function summarize(results: QuestionResult[]) {
  const group = (key: (row: QuestionResult) => string) => {
    const groups: Record<string, ReturnType<typeof aggregate>> = {}
    for (const name of [...new Set(results.map(key))].sort()) groups[name] = aggregate(results.filter((row) => key(row) === name))
    return groups
  }
  const latencies = results.flatMap((row) => (row.latencyMs === null ? [] : [row.latencyMs]))
  const errorTypes: Record<string, number> = {}
  for (const row of results) if (row.error) errorTypes[row.error] = (errorTypes[row.error] ?? 0) + 1
  return {
    overall: aggregate(results),
    byCategory: group((row) => row.category),
    byLang: group((row) => row.lang),
    latencyMs: {
      samples: latencies.length,
      p50: percentile(latencies, 50),
      p95: percentile(latencies, 95),
      max: percentile(latencies, 100)
    },
    errorTypes
  }
}

function resultsDirectory(): string {
  const root = process.env.JIWEI_RAG_EVAL_OUT ? resolve(process.env.JIWEI_RAG_EVAL_OUT) : join(__dirname, 'results')
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  return join(root, `${stamp}-${MODE}`)
}

async function writeReport(report: Record<string, unknown>): Promise<string> {
  const directory = resultsDirectory()
  mkdirSync(directory, { recursive: true })
  await writeFile(join(directory, 'report.json'), JSON.stringify(report, null, 2) + '\n')
  await writeFile(join(directory, 'report.md'), renderMarkdown(report as never))
  return directory
}

test('题集金标准片段都存在于样本原稿', async () => {
  const texts = await corpusTexts(),
    questions = await loadQuestions(),
    missing: string[] = []
  for (const question of questions)
    for (const gold of question.gold) {
      const text = texts.get(gold.source)
      if (!text) missing.push(`${question.id}: unknown source ${gold.source}`)
      else if (!normalize(text).includes(normalize(gold.snippet))) missing.push(`${question.id}: "${gold.snippet}" not in ${gold.source}`)
    }
  expect(missing).toEqual([])
  expect(new Set(questions.map((question) => question.id)).size).toBe(questions.length)
})

test('RAG 检索质量基准', async () => {
  test.setTimeout(4 * 60 * 60 * 1000)
  if (!existsSync(resolve('out/main/index.js')))
    throw new Error('RAG_EVAL_BUILD_MISSING: run `npm run build` first (or use `npm run eval:rag`)')
  const questions = await loadQuestions(),
    base = { schemaVersion: 1, mode: MODE, startedAt: new Date().toISOString(), git: gitInfo(), questionCount: questions.length }
  if (MODE === 'cloud' && !process.env.JIWEI_RAG_EVAL_CLOUD_API_KEY) {
    const directory = await writeReport({ ...base, status: 'skipped', reason: 'JIWEI_RAG_EVAL_CLOUD_API_KEY not set' })
    console.log(`[rag-eval] cloud mode skipped (no key); report: ${directory}`)
    test.skip(true, 'cloud mode requires JIWEI_RAG_EVAL_CLOUD_API_KEY')
    return
  }
  if (!['keyword', 'local', 'cloud'].includes(MODE)) throw new Error(`Unknown JIWEI_RAG_EVAL_MODE: ${MODE}`)
  if (MODE === 'keyword') {
    for (const [configured, expected] of [
      [process.env.JIWEI_RAG_APP_ROOT, '.'],
      [process.env.JIWEI_RAG_APP_OUT, 'out']
    ] as const)
      if (configured && (await realpath(configured)) !== (await realpath(expected))) throw new Error('RAG_EVAL_REQUIRES_CURRENT_CHECKOUT')
  }
  const directory = await mkdtemp(join(tmpdir(), 'jiwei-rag-eval-'))
  let app: ElectronApplication | undefined
  let appClosed = false
  try {
    const seededModels = MODE === 'local' ? seedModelCache(directory) : []
    const environment = healthEnvironment(directory)
    app =
      MODE === 'keyword'
        ? await launchRagApp(directory, '', { denyExternalNetworkUntilRouted: true, reuseRetainedModelCache: true, environment })
        : await isolatedElectron.launch({ args: ['.', `--user-data-dir=${directory}`], env: environment })
    app.once('close', () => {
      appClosed = true
    })
    const page = await app.firstWindow()
    await page.waitForSelector('nav')
    const appVersion = (JSON.parse(await readFile(resolve('package.json'), 'utf8')) as { version: string }).version,
      electronVersion = await app.evaluate(() => process.versions.electron)
    const setup = { ...(await configure(page)), seededModels }
    const entries = await materializeCorpus(join(directory, 'inputs'), app)
    const imported = await importCorpus(page, entries)
    const timeoutMs = Number(process.env.JIWEI_RAG_EVAL_INDEX_TIMEOUT_MS) || (MODE === 'keyword' ? 180_000 : 1_200_000)
    const index = await waitForIndex(page, imported, timeoutMs)
    const embedding = await page.evaluate(() => window.jiwei.embedding.status()).catch((error) => ({ error: errorText(error) }))
    const idToName = new Map(imported.flatMap((item) => (item.id ? [[item.id, item.name] as const] : [])))
    const searchStarted = Date.now()
    const results = await runQuestions(page, questions, idToName)
    const report = {
      ...base,
      status: 'completed',
      finishedAt: new Date().toISOString(),
      appVersion,
      electronVersion,
      platform: `${process.platform}-${process.arch}`,
      setup,
      embedding,
      corpus: imported,
      index,
      searchWallMs: Date.now() - searchStarted,
      summary: summarize(results),
      questions: results
    }
    const out = await writeReport(report)
    const overall = report.summary.overall
    console.log(
      `[rag-eval] ${MODE}: R@1 ${overall.recall1.toFixed(3)} R@5 ${overall.recall5.toFixed(3)} R@8 ${overall.recall8.toFixed(3)} MRR ${overall.mrr.toFixed(3)} nDCG@8 ${overall.ndcg8.toFixed(3)} errors ${overall.errors}/${overall.questions}`
    )
    console.log(`[rag-eval] report: ${out}`)
  } finally {
    if (app && !appClosed) await closeHealthApplication(app)
    await rm(directory, { recursive: true, force: true })
  }
})
