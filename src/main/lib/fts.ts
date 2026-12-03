// 关键词检索的查询构造（纯函数，便于测试）。
import { normalizeLexical, exactFacets, foldLexicalWidth } from './lexical'
import { normalizeQuery } from './textNormalize'
export { exactFacets } from './lexical'

/**
 * 提问中的虚词与疑问词（“有什么”“为什么”“怎么样”）：由它们组成的三字片段几乎每个问题都有，
 * 会让无关内容凭这些字排到前面（检索评估中发现），不作为关键词。
 */
const STOP_CHARS = new Set('的了吗呢吧啊呀是在有和与及或把被就也都还又很最更太什么怎为哪如何些个这那其吧要会能可以该'.split(''))
const STOP_BOUNDARY = new RegExp(`[${[...STOP_CHARS].join('')}]`, 'u')
const HAN_WORDS = new Intl.Segmenter('zh', { granularity: 'word' })
const SHORT_TERMS_PER_QUERY = 6
const QUESTION_WORDS = new Set(['多少', '是否', '哪里', '何时', '几时', '哪个', '为何', '怎么'])
export const isStopTrigram = (t: string): boolean => [...t].filter((c) => STOP_CHARS.has(c)).length >= 2

/** 把问题切成 trigram 关键词（中文按 3 字窗口、英文按单词）组成 OR 查询 */
export function ftsQuery(q: string): string | null {
  return ftsExpression(ftsTerms(q).slice(0, 40))
}

/** Full terms are available to the bounded query scheduler. The legacy single
 * expression still has its original 40-term limit. */
export function ftsTerms(q: string): string[] {
  q = normalizeLexical(q)
  const terms = new Set<string>()
  for (const run of q.match(/[㐀-鿿]+/g) ?? []) {
    if (run.length < 3) continue
    for (let i = 0; i + 3 <= run.length; i++) {
      const t = run.slice(i, i + 3)
      if (!isStopTrigram(t)) terms.add(t)
    }
  }
  for (const w of q.match(/[A-Za-z0-9_]{3,}/g) ?? []) terms.add(w.toLowerCase())
  return [...terms]
}
export function ftsExpression(terms: string[]): string | null {
  return terms.length ? terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ') : null
}

/** 用户指定的短语/资料名/编号，保留原顺序；查询方仍须绑定 SQL 参数。 */
export function exactTerms(q: string): string[] {
  return exactFacets(q).map((facet) => normalizeQuery(foldLexicalWidth(facet.original)))
}

export function shortTerms(q: string, limit = SHORT_TERMS_PER_QUERY): string[] {
  return planShortTerms(q, limit).terms
}

export function planShortTerms(q: string, limit = SHORT_TERMS_PER_QUERY): { terms: string[]; directCount: number } {
  const terms = new Set<string>()
  const runs = normalizeLexical(q).match(/\p{Script=Han}+/gu) ?? []
  const eligible = (part: string) => [...part].length === 2 && !QUESTION_WORDS.has(part) && ![...part].some((c) => STOP_CHARS.has(c))
  for (const run of runs) {
    for (const part of run.length === 2 ? [run] : run.split(STOP_BOUNDARY)) if (eligible(part)) terms.add(part)
  }
  const directCount = terms.size
  // Word boundaries can recover a literal short word inside a longer phrase.
  // Use the free slots in the first search window.
  const capacity = Math.min(limit, SHORT_TERMS_PER_QUERY)
  supplement: for (const run of runs) {
    if (terms.size >= capacity) break
    for (const word of HAN_WORDS.segment(run)) {
      if (word.isWordLike && word.segment !== '多久' && eligible(word.segment)) terms.add(word.segment)
      if (terms.size >= capacity) break supplement
    }
  }
  const selected = [...terms].slice(0, limit)
  return { terms: selected, directCount: Math.min(directCount, selected.length) }
}
