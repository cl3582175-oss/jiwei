// 把 report.json 渲染成便于对比阅读的 Markdown。
import type { Aggregate } from './metrics'

interface ReportShape {
  mode: string
  status: string
  reason?: string
  startedAt: string
  finishedAt?: string
  appVersion?: string
  platform?: string
  git: { commit: string | null; branch: string | null; dirty: boolean }
  questionCount: number
  setup?: Record<string, unknown>
  corpus?: { name: string; format: string; id: string | null; importError: string | null }[]
  index?: {
    timeoutMs: number
    waitedMs: number
    allReady: boolean
    timedOut: boolean
    sources: {
      name: string
      serving: string | null
      segments: number | null
      indexable: number | null
      embedded: number | null
      readyAfterMs: number | null
      lastError: string | null
    }[]
  }
  summary?: {
    overall: Aggregate
    byCategory: Record<string, Aggregate>
    byLang: Record<string, Aggregate>
    latencyMs: { samples: number; p50: number | null; p95: number | null; max: number | null }
    errorTypes: Record<string, number>
  }
  questions?: {
    id: string
    category: string
    query: string
    prev?: string
    error: string | null
    score: { recall: Record<number, number>; goldRanks: (number | null)[] }
    gold: { source: string; snippet: string }[]
  }[]
}

const pct = (value: number) => (value * 100).toFixed(1) + '%'
const num = (value: number) => value.toFixed(3)
const cell = (value: string) => value.replaceAll('|', '\\|').replaceAll('\n', ' ')

function metricRows(groups: Record<string, Aggregate>): string[] {
  return Object.entries(groups).map(
    ([name, row]) =>
      `| ${name} | ${row.questions} | ${pct(row.recall1)} | ${pct(row.recall5)} | ${pct(row.recall8)} | ${num(row.mrr)} | ${num(row.ndcg8)} | ${pct(row.sourceRecall8)} | ${row.errors} |`
  )
}
const METRIC_HEADER = [
  '| 分组 | 题数 | R@1 | R@5 | R@8 | MRR | nDCG@8 | 来源命中@8 | 报错 |',
  '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |'
]

export function renderMarkdown(report: ReportShape): string {
  const lines = [
    `# 积微检索评测报告 · ${report.mode}`,
    '',
    `- 状态：${report.status}${report.reason ? `（${report.reason}）` : ''}`,
    `- 时间：${report.startedAt}${report.finishedAt ? ` → ${report.finishedAt}` : ''}`,
    `- 代码：${report.git.branch ?? '?'} @ ${report.git.commit?.slice(0, 10) ?? '?'}${report.git.dirty ? '（有未提交改动）' : ''}`,
    ...(report.appVersion ? [`- 应用版本：${report.appVersion}（${report.platform}）`] : []),
    `- 题数：${report.questionCount}`,
    ...(report.setup ? [`- 配置：\`${JSON.stringify(report.setup)}\``] : []),
    ''
  ]
  if (report.summary) {
    const { overall, latencyMs, errorTypes } = report.summary
    lines.push('## 总体', '', ...METRIC_HEADER, ...metricRows({ 全部: overall }), '')
    lines.push(
      `检索延迟（成功调用 ${latencyMs.samples} 次）：p50 ${latencyMs.p50 ?? '—'} ms，p95 ${latencyMs.p95 ?? '—'} ms，最大 ${latencyMs.max ?? '—'} ms`,
      ''
    )
    const errors = Object.entries(errorTypes)
    lines.push('## 报错类型', '', ...(errors.length ? errors.map(([code, count]) => `- ${code}：${count} 题`) : ['- 无']), '')
    lines.push('## 按题型', '', ...METRIC_HEADER, ...metricRows(report.summary.byCategory), '')
    lines.push('## 按语言', '', ...METRIC_HEADER, ...metricRows(report.summary.byLang), '')
  }
  if (report.index) {
    const index = report.index
    lines.push(
      '## 索引准备',
      '',
      `等待上限 ${Math.round(index.timeoutMs / 1000)} s，实际等待 ${Math.round(index.waitedMs / 1000)} s，${index.allReady ? '全部就绪' : '存在未就绪资料（超时）'}。笔记没有 indexStatus，不在此表。`,
      '',
      '| 资料 | serving | 正文段 | 可索引 | 已向量化 | 就绪用时 | 轮询错误 |',
      '| --- | --- | ---: | ---: | ---: | ---: | --- |',
      ...index.sources.map(
        (source) =>
          `| ${cell(source.name)} | ${source.serving ?? '—'} | ${source.segments ?? '—'} | ${source.indexable ?? '—'} | ${source.embedded ?? '—'} | ${source.readyAfterMs === null ? '超时' : `${Math.round(source.readyAfterMs / 1000)} s`} | ${source.lastError ?? ''} |`
      ),
      ''
    )
  }
  const importErrors = report.corpus?.filter((item) => item.importError) ?? []
  if (importErrors.length) lines.push('## 导入失败', '', ...importErrors.map((item) => `- ${item.name}：${cell(item.importError!)}`), '')
  if (report.questions) {
    const misses = report.questions.filter((row) => row.score.recall[8] < 1)
    lines.push(
      `## 未在前 8 名完整命中的题（${misses.length}）`,
      '',
      '| 题号 | 题型 | 问题 | 金标准来源 | 金标准名次 | 报错 |',
      '| --- | --- | --- | --- | --- | --- |',
      ...misses.map(
        (row) =>
          `| ${row.id} | ${row.category} | ${cell(row.prev ? `（承接：${row.prev}）${row.query}` : row.query)} | ${cell(row.gold.map((gold) => gold.source).join('；'))} | ${row.score.goldRanks.map((rank) => rank ?? '—').join(' / ')} | ${row.error ?? ''} |`
      ),
      ''
    )
  }
  return lines.join('\n')
}
