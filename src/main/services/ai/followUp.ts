/** A short independent question is not evidence of a followup. These explicit
 * discourse cues only select the actual previous user turn; no model rewrite. */
export function queryRelation(text: string, previous: string | null): 'initial' | 'followup' | 'independent' {
  if (!previous?.trim()) return 'initial'
  const current = text.trim()
  if (/^(?:换个话题|换一个话题|新问题|另外一个问题|另一个问题|new topic\b|unrelated\b)/i.test(current)) return 'independent'
  return /^(?:那|那么|它|它们|这个|那个|这份|那份|上面|刚才|还有|其中)/u.test(current) ||
    /^[\p{L}\p{N}][\p{L}\p{N}\p{M}\s-]{0,23}呢[\p{P}\s]*$/u.test(current) ||
    /^(?:and\s+(?:it|its|that|those|theirs)|what about\s+|(?:it|they|this one|that one)\b)/i.test(current)
    ? 'followup'
    : 'independent'
}

/** Preserve both complete originals, including constraints at the previous tail. */
export function retrievalQuery(text: string, prevUserText: string | null): string {
  return queryRelation(text, prevUserText) === 'followup' ? `${text}\n${prevUserText}` : text
}
