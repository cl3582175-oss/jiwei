// 检索评测的纯函数：相关性判定与 Recall@k / MRR / nDCG@k / 延迟分位数。无 Electron 依赖。

export const KS = [1, 5, 8] as const

export interface GoldItem {
  /** 来源名：文件名（含扩展名）或笔记标题 */
  source: string
  /** 命中片段必须包含的原文（比较前去空白、NFKC、小写） */
  snippet: string
}

export interface EvalQuestion {
  id: string
  category: string
  lang: 'zh' | 'en'
  query: string
  /** 追问的上一轮用户提问 */
  prev?: string
  /** any：命中任一金标准即可；all：每个金标准都要命中（多跳） */
  need: 'any' | 'all'
  gold: GoldItem[]
}

export interface RankedHit {
  /** 命中所属来源名；无法对应到样本库时为 null */
  source: string | null
  text: string
}

export interface QuestionScore {
  /** 每个金标准第一次被命中的名次（1 起），未命中为 null */
  goldRanks: (number | null)[]
  recall: Record<number, number>
  mrr: number
  ndcg8: number
  /** 前 8 条里是否出现任一金标准来源（不要求片段），用于区分“找错段”与“找错文件” */
  sourceRecall8: number
}

export const normalize = (text: string): string => text.normalize('NFKC').toLowerCase().replace(/\s+/g, '')

export function hitMatches(hit: RankedHit, gold: GoldItem): boolean {
  return hit.source === gold.source && normalize(hit.text).includes(normalize(gold.snippet))
}

export function scoreQuestion(question: EvalQuestion, hits: RankedHit[]): QuestionScore {
  const goldRanks = question.gold.map((gold) => {
    const index = hits.findIndex((hit) => hitMatches(hit, gold))
    return index < 0 ? null : index + 1
  })
  const satisfiedBy = (k: number) => goldRanks.filter((rank) => rank !== null && rank <= k).length
  const recall: Record<number, number> = {}
  for (const k of KS) recall[k] = question.need === 'all' ? satisfiedBy(k) / question.gold.length : satisfiedBy(k) > 0 ? 1 : 0
  const ranks = goldRanks.filter((rank): rank is number => rank !== null)
  const mrr = ranks.length ? 1 / Math.min(...ranks) : 0
  // 二元增益：每个金标准只记一次；any 题最多记一次。
  const wanted = question.need === 'all' ? question.gold.length : 1
  const credited = new Set<number>()
  let dcg = 0
  hits.slice(0, 8).forEach((hit, index) => {
    if (credited.size >= wanted) return
    const gold = question.gold.findIndex((item, goldIndex) => !credited.has(goldIndex) && hitMatches(hit, item))
    if (gold < 0) return
    credited.add(gold)
    dcg += 1 / Math.log2(index + 2)
  })
  let ideal = 0
  for (let index = 0; index < Math.min(wanted, 8); index++) ideal += 1 / Math.log2(index + 2)
  const goldSources = new Set(question.gold.map((gold) => gold.source))
  const sourceRecall8 = hits.slice(0, 8).some((hit) => hit.source !== null && goldSources.has(hit.source)) ? 1 : 0
  return { goldRanks, recall, mrr, ndcg8: ideal ? dcg / ideal : 0, sourceRecall8 }
}

export function percentile(values: number[], p: number): number | null {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[index]
}

export interface Aggregate {
  questions: number
  errors: number
  recall1: number
  recall5: number
  recall8: number
  mrr: number
  ndcg8: number
  sourceRecall8: number
}

export function aggregate(rows: { score: QuestionScore; error: string | null }[]): Aggregate {
  const mean = (pick: (row: { score: QuestionScore }) => number) =>
    rows.length ? rows.reduce((sum, row) => sum + pick(row), 0) / rows.length : 0
  return {
    questions: rows.length,
    errors: rows.filter((row) => row.error !== null).length,
    recall1: mean((row) => row.score.recall[1]),
    recall5: mean((row) => row.score.recall[5]),
    recall8: mean((row) => row.score.recall[8]),
    mrr: mean((row) => row.score.mrr),
    ndcg8: mean((row) => row.score.ndcg8),
    sourceRecall8: mean((row) => row.score.sourceRecall8)
  }
}

/** IPC 错误形如 “Error invoking remote method 'knowledge:search': Error: RETRIEVAL_NOT_READY”；取最后一个全大写错误码。 */
export function errorType(error: string): string {
  const codes = error.match(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g)
  if (codes?.length) return codes[codes.length - 1]
  if (/timed? ?out/i.test(error)) return 'TIMEOUT'
  if (/ZodError|invalid_type|too_big|too_small/.test(error)) return 'INVALID_ARGUMENT'
  return 'UNKNOWN_ERROR'
}
