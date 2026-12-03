import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ChatScope } from '../src/shared/schemas'
import { test, expect } from './fixtures/knowledgeHealthApp'
import { healthCornellState, pushStableHealthNote } from './fixtures/knowledgeHealthZeroProvider'
import { makePdf } from './fixtures/makePdf'
import { isolateEmbeddingCache } from './fixtures/embeddingCache'
import { scoreQ0Question, type Q0Question } from './fixtures/ragQ0'
import { baselineAnswerConfig, runBaselineAnswers } from './fixtures/ragBaselineAnswers'
import { matchesBaselineAnchor, type BaselineAtom, type BaselineSource } from './fixtures/ragBaselineCitations'
import {
  runRerankerBenchmark,
  rerankerTimingCaseIds,
  RAG_BASELINE_DATASET_HASH,
  runRerankerTimingDiagnostic,
  compareBaselineScores,
  summarizeBaselineScores,
  type BaselineScore,
  type BenchmarkCase,
  type RetrievalObservation
} from './fixtures/ragRerankerBenchmark'

const replaySummary = process.env.JIWEI_RAG_RERANK_REPLAY_SUMMARY
const runReranker = process.env.JIWEI_RAG_RERANK_BENCHMARK === '1' || Boolean(replaySummary)
const diagnosticSummary = process.env.JIWEI_RAG_RERANK_DIAGNOSTIC_SUMMARY
const referenceReportPath = process.env.JIWEI_RAG_RETRIEVAL_REFERENCE_REPORT
const localVectorCache = process.env.JIWEI_RAG_RETRIEVAL_LOCAL_CACHE
const answerConfig = baselineAnswerConfig(process.env)
if (answerConfig?.kind === 'deepseek') test.use({ healthNativeProviderKeychain: true })
test.skip(
  process.env.JIWEI_RAG_RETRIEVAL_BASELINE !== '1' &&
    !runReranker &&
    !diagnosticSummary &&
    !answerConfig &&
    !referenceReportPath &&
    !localVectorCache,
  'Run the fixed bilingual retrieval benchmark explicitly'
)

const stations = [
  {
    code: 'AUR-071',
    name: '松照泵房',
    pressure: '19 kPa',
    condition: '回流阀在二挡且接液盘干燥',
    stop: '滤网上出现连续铁屑',
    signer: 'Rhea Tan',
    period: '17 days',
    journal: '冷却回路曾出现气泡'
  },
  {
    code: 'BLU-143',
    name: '碧石冷却站',
    pressure: '27 kPa',
    condition: '备用风机已闭锁且入口温度低于十度',
    stop: '联轴器持续发出金属摩擦声',
    signer: 'Jules Nash',
    period: '13 days',
    journal: '备用风机显示指示灯不亮'
  },
  {
    code: 'CIR-268',
    name: '银岚配水站',
    pressure: '41 kPa',
    condition: '旁通管排净且两只液位表读数相同',
    stop: '池壁出现成片渗水',
    signer: 'Ari Mendez',
    period: '22 days',
    journal: '主槽排水比往常慢'
  },
  {
    code: 'DEL-394',
    name: '琥岬蒸汽站',
    pressure: '53 kPa',
    condition: '储罐液面低于标线且疏水器畅通',
    stop: '疏水器排出口突然停止出汽',
    signer: 'Indra Bell',
    period: '31 days',
    journal: '观察窗已经重新密封'
  },
  {
    code: 'EVO-417',
    name: '丹湖气压站',
    pressure: '62 kPa',
    condition: '干燥器下游没有结露且温度计已校正',
    stop: '出口连续两次出现结霜',
    signer: 'Morgan Mai',
    period: '11 days',
    journal: '干燥器交班前换了滤芯'
  },
  {
    code: 'FER-529',
    name: '砂岭采样站',
    pressure: '35 kPa',
    condition: '空白样为零且第二个采样瓶已封口',
    stop: '采样管壁有可见裂纹',
    signer: 'Samira Hale',
    period: '26 days',
    journal: '夜班发现取样口有冷凝水'
  },
  {
    code: 'GLA-683',
    name: '雾海计量站',
    pressure: '46 kPa',
    condition: '标准砝码复位且计量门处于关闭位置',
    stop: '两次称重偏差超过八克',
    signer: 'Seth Ito',
    period: '9 days',
    journal: '左侧支脚已重新调平'
  },
  {
    code: 'HAR-752',
    name: '柏湾换热站',
    pressure: '34 kPa',
    condition: '过滤器归位且供水阀转回一格',
    stop: '泄压管上出现水锤',
    signer: 'Noa Reed',
    period: '24 days',
    journal: '补水记录中缺了一次签收'
  },
  {
    code: 'ION-816',
    name: '见潮循环站',
    pressure: '57 kPa',
    condition: '手轮标记对齐且主管压力稳定五分钟',
    stop: '主管压力突然下降十五千帕',
    signer: 'Iris Wang',
    period: '15 days',
    journal: '振动传感器的保护罩已加固'
  },
  {
    code: 'JUN-873',
    name: '苍丘储液站',
    pressure: '23 kPa',
    condition: '桥架照明正常且排气口没有气泡',
    stop: '进液泵频繁自动启停',
    signer: 'Sol Ng',
    period: '29 days',
    journal: '排气口周围发现少量水渍'
  },
  {
    code: 'KEL-904',
    name: '梅浦压缩站',
    pressure: '48 kPa',
    condition: '卸荷阀开启且接地回路通过检查',
    stop: '电流表指针反复冲顶',
    signer: 'Uma Park',
    period: '21 days',
    journal: '卸荷阀开关时间有轻微延迟'
  },
  {
    code: 'LUM-962',
    name: '青谷排风站',
    pressure: '32 kPa',
    condition: '风道清空且检修盖扣合',
    stop: '挡风板发出连续拍击声',
    signer: 'Tess Silva',
    period: '14 days',
    journal: '检修盖的弹簧已经更换'
  }
] as const

type ExpectedAtom = BaselineAtom
type BenchmarkQuestion = { question: Q0Question; atoms: ExpectedAtom[] }

function benchmarkQuestions(): BenchmarkQuestion[] {
  const questions: BenchmarkQuestion[] = []
  const add = (category: string, q: string, atoms: ExpectedAtom[], opts: { prev?: string; scope?: string[] } = {}) => {
    const id = `case-${String(questions.length + 1).padStart(3, '0')}`
    questions.push({
      atoms,
      question: {
        id,
        category,
        q,
        scopeSourceIds: opts.scope ?? [],
        ...(opts.prev ? { prev: opts.prev } : {}),
        goldAtoms: atoms.map(({ source, fragments }, index) => ({
          id: `${id}-${index + 1}`,
          sourceIds: [source],
          quote: fragments.join(' '),
          requiredFragments: fragments,
          locators: []
        }))
      }
    })
  }
  for (const [index, record] of stations.entries()) {
    const handbook = (...fragments: string[]): ExpectedAtom => ({ source: 'manual', fragments: [record.code, ...fragments] })
    const recordPdf = (...fragments: string[]): ExpectedAtom => ({
      source: 'schedule',
      fragments: [record.code, ...fragments],
      anchor: { kind: 'page', page: Math.floor(index / 4) + 1 }
    })
    const log: ExpectedAtom = { source: 'journal', fragments: [record.code, record.journal] }
    add('identifier', `编号 ${record.code} 的压力门限设定在哪个值？`, [handbook(record.pressure)])
    add('english', `Who signs the release to restart ${record.code}?`, [recordPdf(record.signer)])
    add('negation', `${record.name} 要满足什么条件才不需要另行审批？`, [handbook(record.condition)])
    add('single_hop', `${record.name} 出现哪种异常应立即停机？`, [handbook(record.stop)])
    add('multi_hop', `${record.code} 的压力门限是多少，恢复运行由谁签字？`, [handbook(record.pressure), recordPdf(record.signer)])
    add('multi_hop', `${record.code} 交班发现了什么现象，差压复测要隔多少天？`, [log, recordPdf(record.period)])
    add('followup', '那它的复测间隔呢？', [recordPdf(record.period)], { prev: `请说明 ${record.code} 恢复运行的签字人。` })
    add('scope', `What did the operator note about ${record.code} at shift handover?`, [log], { scope: ['journal'] })
  }
  for (const source of ['xlsx', 'csv']) {
    for (let number = 201; number <= 220; number++) {
      const id = `XJ-${number}`,
        quantity = String(((number + 2) % 17) + 1)
      add(
        'table_tail',
        `交付清单内 ${id} 对应的设备数量是多少？`,
        [{ source, fragments: [id, quantity], anchor: { kind: 'sheet', row: number + (source === 'xlsx' ? 2 : 1) } }],
        { scope: [source] }
      )
    }
  }
  add('document', 'Word 台账中设备 XJ-TAIL-250 的交付数量是多少？', [{ source: 'docx', fragments: ['XJ-TAIL-250', '13台'] }], {
    scope: ['docx']
  })
  add('document', '即使校验完成，有什么条件仍会禁止试运行？', [{ source: 'docx', fragments: ['安全联锁未恢复', '禁止试运行'] }], {
    scope: ['docx']
  })
  add(
    'code',
    'acceptance 在设备编号和勾选状态满足什么条件时返回 accepted？',
    [{ source: 'code', fragments: ['checked', 'XJ-TAIL-250', 'accepted'] }],
    { scope: ['code'] }
  )
  add('code', 'acceptance 就算勾选了别的设备，还会返回哪个状态？', [{ source: 'code', fragments: ['pending'] }], { scope: ['code'] })
  add(
    'transcript',
    '第二位说话人规定何时禁止试运行？',
    [{ source: 'srt', fragments: ['联锁未恢复禁止试运行'], anchor: { kind: 'media', milliseconds: 500 } }],
    { scope: ['srt'] }
  )
  add(
    'transcript',
    '谁说校验完成了？',
    [{ source: 'srt', fragments: ['说话人甲', '校验完成'], anchor: { kind: 'media', milliseconds: 0 } }],
    { scope: ['srt'] }
  )
  add('note', '紫檀传感器 GML-201 要在多长时间内完成回读？', [
    { source: 'note', fragments: ['GML-201', '回读时限为四小时'], anchor: { kind: 'block', block: 'baseline-cornell-body' } }
  ])
  add('note', '什么读数出现时需要给 GML-201 另开故障单？', [{ source: 'note', fragments: ['两次读数方向相反', '故障单'] }])
  add('note', '回读数据应该留在什么位置？', [{ source: 'note', fragments: ['夜班记录的附表 B'] }], { scope: ['note'] })
  add(
    'multi_hop',
    'XJ-TAIL-250 的交货数量和试运行限制各记录在哪里？',
    [
      { source: 'xlsx', fragments: ['XJ-TAIL-250', '13'], anchor: { kind: 'sheet', row: 250 } },
      { source: 'srt', fragments: ['联锁未恢复禁止试运行'], anchor: { kind: 'media', milliseconds: 500 } }
    ],
    { scope: ['xlsx', 'srt'] }
  )
  add(
    'document',
    'What study method supports memory in the health check PDF?',
    [{ source: 'health-pdf', fragments: ['Spaced repetition supports memory'], anchor: { kind: 'page', page: 1 } }],
    { scope: ['health-pdf'] }
  )
  add(
    'identifier',
    'XJ-TAIL-250 在 UTF-16 清单里对应多少？',
    [{ source: 'csv-utf16', fragments: ['XJ-TAIL-250', '13'], anchor: { kind: 'sheet', row: 2 } }],
    { scope: ['csv-utf16'] }
  )
  return questions
}

test(`measures a fixed corpus through ordinary ${localVectorCache ? 'local-vector' : 'keyword'} retrieval`, async ({ health }, info) => {
  test.setTimeout(answerConfig ? 1_800_000 : runReranker ? 900_000 : 360_000)
  if (referenceReportPath && diagnosticSummary) throw new Error('Comparing a reference report requires the full question set')
  if (localVectorCache && (runReranker || diagnosticSummary)) throw new Error('The reranker benchmark uses a keyword-only control')
  const page = health.page,
    folder = join(health.directory, 'inputs')
  const manual = join(folder, '设备操作手册.md'),
    schedule = join(folder, 'Restart schedule.pdf'),
    journal = join(folder, '交班记录.txt')
  writeFileSync(
    manual,
    '# 设备操作手册\n\n' +
      stations
        .map(
          (s) =>
            `## ${s.name}\n\n${s.name} ${s.code} 的压力门限是 ${s.pressure}。\n\n${s.name} ${s.code} 在${s.condition}时不需要另行审批。\n\n${s.name} ${s.code} 如果${s.stop}就立即停机。`
        )
        .join('\n\n')
  )
  writeFileSync(
    schedule,
    makePdf(
      [0, 4, 8].map((from) =>
        stations
          .slice(from, from + 4)
          .flatMap((s) => [
            `${s.code}: ${s.signer} signs the release to restart.`,
            `${s.code}: Repeat the differential pressure test every ${s.period}.`
          ])
      )
    )
  )
  writeFileSync(journal, stations.map((s) => `交班观察 ${s.code} ${s.name}：${s.journal}。`).join('\n\n'))
  const files = {
    manual,
    schedule,
    journal,
    xlsx: health.formats.files['boundary.xlsx'],
    csv: health.formats.files['boundary.csv'],
    docx: health.formats.files['中文表格.docx'],
    code: health.formats.files['long.ts'],
    srt: health.formats.files['speech.srt'],
    'health-pdf': health.files.pdf,
    'csv-utf16': health.formats.files['boundary-utf16.csv']
  }
  const questions = benchmarkQuestions()
  expect(questions).toHaveLength(148)
  await page.evaluate(async () => {
    const { ai } = await window.jiwei.settings.get()
    await window.jiwei.settings.set({ ai: { ...ai, embedding: { ...ai.embedding, mode: 'off' } }, retrieval: { autoUpgrade: false } })
    await window.jiwei.embedding.reindex()
  })
  const bindings = await page.evaluate(async (files) => {
    const sources: Record<string, string> = {}
    for (const [key, path] of Object.entries(files)) {
      const { imported } = await window.jiwei.sources.importPaths([path])
      if (imported.length !== 1) throw new Error('Benchmark import failed for ' + key)
      sources[key] = imported[0].id
    }
    return sources
  }, files)
  const content = '紫檀传感器 GML-201 的回读时限为四小时。若两次读数方向相反，要单独开故障单。回读数据保存在夜班记录的附表 B。'
  const note = await page.evaluate(() => window.jiwei.notes.create({ title: '紫檀传感器交班札记' }))
  const blockId = 'baseline-cornell-body'
  await pushStableHealthNote(page, note.id, healthCornellState(blockId, content), { blockId, text: content })
  const sourceIds = Object.values(bindings)
  bindings.note = note.id
  await expect
    .poll(
      () =>
        page.evaluate(
          async (ids) =>
            (await Promise.all(ids.map((id) => window.jiwei.sources.indexStatus(id)))).filter((source) => source.serving === 'ready')
              .length,
          sourceIds
        ),
      { timeout: 120_000 }
    )
    .toBe(sourceIds.length)
  await expect
    .poll(() =>
      page.evaluate(async (id) => {
        try {
          return (await window.jiwei.knowledge.search('GML-201', { type: 'items', notes: [id], sources: [] })).some(
            (hit) => hit.parentId === id
          )
        } catch {
          return false
        }
      }, note.id)
    )
    .toBe(true)

  if (localVectorCache) {
    await isolateEmbeddingCache(health.app, localVectorCache)
    await page.evaluate(async () => {
      const { ai } = await window.jiwei.settings.get()
      await window.jiwei.settings.set({ ai: { ...ai, embedding: { mode: 'local', providerId: null, model: null } } })
    })
    const duringSwitch = await page.evaluate(
      (id) => window.jiwei.knowledge.searchWithStatus('GML-201', { type: 'items', notes: [id], sources: [] }),
      note.id
    )
    expect(duringSwitch.hits.some(({ parentId }) => parentId === note.id)).toBe(true)
    expect(await page.evaluate(() => window.jiwei.embedding.status())).toMatchObject({ mode: 'local', state: 'ready' })
    await page.evaluate(() => window.jiwei.embedding.reindex())
    await expect
      .poll(
        async () =>
          (await page.evaluate(async (ids) => Promise.all(ids.map((id) => window.jiwei.sources.indexStatus(id))), sourceIds)).filter(
            ({ serving, semantic }) => serving === 'ready' && semantic
          ).length,
        { timeout: 180_000, intervals: [500, 1000] }
      )
      .toBe(sourceIds.length)
  }

  const results: BaselineScore[] = []
  const rerankerCases: BenchmarkCase[] = []
  const answerCases: (BenchmarkQuestion & { scope: ChatScope })[] = []
  let queriesWithVectorHit = 0
  const selectedQuestions = diagnosticSummary ? questions.filter(({ question }) => rerankerTimingCaseIds.includes(question.id)) : questions
  for (const { question, atoms } of selectedQuestions) {
    const scope: ChatScope = question.scopeSourceIds.length
      ? {
          type: 'items',
          notes: question.scopeSourceIds.filter((key) => key === 'note').map((key) => bindings[key]),
          sources: question.scopeSourceIds.filter((key) => key !== 'note').map((key) => bindings[key])
        }
      : { type: 'all' }
    const observed = await page.evaluate(
      async ({ q, prev, scope }) => {
        const query = prev ? await window.jiwei.knowledge.queryFor(q, prev) : q
        const start = performance.now()
        const result = await window.jiwei.knowledge.searchWithStatus(query, scope, 8)
        return { ...result, query, milliseconds: performance.now() - start }
      },
      { q: question.q, prev: question.prev, scope }
    )
    const scoreObservation = (retrieval: RetrievalObservation) => {
      const score = scoreQ0Question(question, retrieval.hits, [], bindings)
      const ranks = score.atomRanks8.filter((rank): rank is number => rank !== null).sort((a, b) => a - b)
      const dcg = (ranks: number[]) => ranks.reduce((sum, rank) => sum + 1 / Math.log2(rank + 1), 0)
      const locators = atoms.flatMap((atom, index) => {
        const rank = score.atomRanks8[index]
        if (!atom.anchor) return []
        return [
          {
            returned: rank !== null,
            correct:
              rank !== null &&
              retrieval.hits[rank - 1].evidence?.nativeRefs.some(({ location }) => matchesBaselineAnchor(location, atom.anchor!)) === true
          }
        ]
      })
      return {
        id: question.id,
        category: question.category,
        availability: retrieval.availability,
        milliseconds: retrieval.milliseconds,
        recall8: score.recall8,
        reciprocalRank8: ranks.length ? 1 / ranks[0] : 0,
        ndcg8: dcg([...new Set(ranks)]) / dcg(atoms.map((_, i) => i + 1)),
        atomRanks8: score.atomRanks8,
        locators
      }
    }
    if (observed.hits.some(({ via }) => via === 'both' || via === 'semantic')) queriesWithVectorHit++
    results.push(scoreObservation(observed))
    if (runReranker || diagnosticSummary) rerankerCases.push({ question, query: observed.query, scope, score: scoreObservation })
    if (answerConfig) answerCases.push({ question, atoms, scope })
  }
  const fileHashes = Object.fromEntries(
    Object.entries(files).map(([key, path]) => [key, createHash('sha256').update(readFileSync(path)).digest('hex')])
  )
  const datasetHash = createHash('sha256')
    .update(JSON.stringify({ content, questions, files: fileHashes }))
    .digest('hex')
  if (diagnosticSummary) {
    await runRerankerTimingDiagnostic(health, info, datasetHash, rerankerCases, diagnosticSummary)
    return
  }
  const summary = summarizeBaselineScores(results)
  if (localVectorCache) expect(queriesWithVectorHit, 'The selected corpus must use active local vectors').toBeGreaterThan(0)
  let comparison
  if (referenceReportPath) {
    const referenceReport = readFileSync(referenceReportPath)
    comparison = {
      referenceSha256: createHash('sha256').update(referenceReport).digest('hex'),
      ...compareBaselineScores(datasetHash, results, JSON.parse(referenceReport.toString('utf8')))
    }
  }
  const appRoot = await health.app.evaluate(({ app }) => app.getAppPath())
  const mainSha256 = createHash('sha256')
    .update(readFileSync(join(appRoot, 'out', 'main', 'index.js')))
    .digest('hex')
  const report = {
    datasetHash,
    mainSha256,
    mode: localVectorCache ? 'local-vector' : 'keyword-only',
    ...(localVectorCache ? { localVector: { readySources: sourceIds.length, queriesWithVectorHit, retainedHitDuringSwitch: true } } : {}),
    summary,
    ...(comparison ? { comparison } : {}),
    byCategory: Object.fromEntries(
      [...new Set(results.map((row) => row.category))].map((category) => [
        category,
        summarizeBaselineScores(results.filter((row) => row.category === category))
      ])
    ),
    cases: results
  }
  const writeReport = (answerCitationCorrectness: Awaited<ReturnType<typeof runBaselineAnswers>> | null) =>
    writeFileSync(info.outputPath('retrieval-baseline.json'), JSON.stringify({ ...report, answerCitationCorrectness }, null, 2) + '\n')
  writeReport(null)
  console.log(JSON.stringify({ datasetHash, ...summary }))
  if (answerConfig) {
    expect(datasetHash, 'External answer evaluation uses only the fixed synthetic corpus').toBe(RAG_BASELINE_DATASET_HASH)
    const sources: Record<string, BaselineSource> = Object.fromEntries(
      Object.entries(bindings).map(([key, id]) => [
        key,
        key === 'note' ? { id, type: 'note' } : { id, type: 'source', originalHash: fileHashes[key] }
      ])
    )
    const citations = await runBaselineAnswers(health.app, page, answerCases, sources, answerConfig, {
      datasetHash,
      directory: health.directory,
      appMainHash: mainSha256,
      output: info.outputPath('answer-citations.json')
    })
    writeReport(citations)
    console.log(JSON.stringify({ datasetHash, ...citations }))
    expect(citations.answered, 'Each selected question requires a completed application answer').toBe(citations.expected)
  }
  if (runReranker) await runRerankerBenchmark(health, info, datasetHash, rerankerCases, bindings, results, replaySummary)
})
