import { createHash } from 'node:crypto'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import { DomainIdSchema, QueryPlanSchema, type QueryPlan, type SourceRef } from '@shared/ragCore'
import { exactFacets, normalizeLexical } from '../../lib/lexical'
import { ftsTerms, shortTerms } from '../../lib/fts'
import { queryRelation, retrievalQuery } from './followUp'
import { freeze } from './representationEncoding'

export const QUERY_PLANNER_VERSION = 'request-query-v4'
export const QUERY_LEXICAL_LIMIT = 16
export const QUERY_VECTOR_LIMIT = 4
export const QUERY_REWRITE_LIMIT = 2
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const rootKey = (root: SourceRef) => JSON.stringify([root.vaultId, root.entityType, root.entityId])
export const QueryRewritesSchema = z
  .array(
    z
      .string()
      .trim()
      .min(1)
      .max(160)
      .regex(/^[^\r\n]+$/u)
  )
  .max(QUERY_REWRITE_LIMIT)
const Input = z.strictObject({
  text: z.string().max(40001),
  ref: DomainIdSchema.optional(),
  previous: z.strictObject({ ref: DomainIdSchema, text: z.string().max(20000) }).optional(),
  ancestors: z
    .array(z.strictObject({ ref: DomainIdSchema, text: z.string().max(20000) }))
    .max(128)
    .optional(),
  rewrites: QueryRewritesSchema.optional()
})
export type QueryInput = z.input<typeof Input>
export { Input as QueryInputSchema }
type TextOrigin = { text: string; sourceQuery: 'current' | 'previous'; sourceQueryRef: string | null }
type Constraint = QueryPlan['constraints'][number]
type Intent = Pick<
  QueryPlan,
  | 'originalQuery'
  | 'originalQueryHash'
  | 'previousQuery'
  | 'previousQueryRef'
  | 'inheritedQueries'
  | 'relation'
  | 'facets'
  | 'temporalMeaning'
> & {
  origins: TextOrigin[]
  constraints: Constraint[]
  rewrites: string[]
}
type Metadata = { rootRef: SourceRef; title: string }
export interface QueryResolution {
  roots: SourceRef[]
  narrowed: boolean
  constraints: Constraint[]
  entities: QueryPlan['entities']
  reasonCodes: string[]
}
const declinedRequest = /(?:不要|无需|不必|不用|不需要|别)\s*(?:再)?(?:分别|比较|列出|说明|提供|查询|检索)/u
const scopeDirective =
  /(?:排除|忽略|(?:不要|别|不)(?:使用|检索|搜索|读取|阅读|查看|参考|包括|包含|查|看|用|含)|\bexclud(?:e|ing)\b|\bdo not (?:use|read|search)\b)|(?:(?:仅|只)(?:限于|限|在|从|查|看|检索|搜索|读取|阅读|查看|使用|参考|比较|依据|基于|根据)|\bonly (?:use|read|search|from)\b)/giu
const exclusion = /^(?:排除|忽略|不要|别|不|exclude|excluding|do not)/i
const codepointSpan = (text: string, start: number, end: number) => ({
  start: [...text.slice(0, start)].length,
  end: [...text.slice(0, end)].length
})

type QueryFacet = QueryPlan['facets'][number]
type QueryPart = { start: number; end: number; suffix?: string }

/** Only literal field phrases in a request or question are eligible. This
 * keeps an unfamiliar field name intact and never invents a domain label. */
function requestedFieldLists(text: string): QueryPart[][] {
  const protectedRanges = protectedQueryRanges(text),
    cues = [
      ...text.matchAll(
        /的\s*|(?:(?:如何|怎样|怎么)\s*(?:约束|规定|定义|确定|计算|处理|衡量|评估)|何种|哪种|哪些|哪项|什么|比较|列出|提供|说明|查询|查找|增加|减少|请查)\s*/gu
      )
    ],
    windows = cues.map((cue) => {
      const start = cue.index + cue[0].length,
        rest = text.slice(start),
        stop =
          /的|并(?=满足|说明|列出|提供|计算|比较|确定|指出|分析)|(?:是|为)?(?:多少|多长|多久|什么|哪些|怎么样|如何)|呢|[，,。！？?;；\n]/u.exec(
            rest
          )
      return {
        start,
        end: start + (stop?.index ?? rest.length),
        objectOnly: stop?.[0] === '的' && !/^(?:增加|减少)/u.test(cue[0])
      }
    })
  const terse = /^(\p{Script=Han}[\p{Script=Han}\p{N}、和与\s]{0,39}?)(?:是(?:什么|多少)|为多少|呢)[\p{P}\s]*$/u.exec(text.trimStart())
  if (terse && !/[的并]/u.test(terse[1])) {
    const start = text.length - text.trimStart().length
    windows.push({ start, end: start + terse[1].length, objectOnly: false })
  }
  const english =
    /^(\s*(?:(?:what|which)\s+(?:is|are)\s+|(?:please\s+)?(?:list|compare|report)\s+)(?:the\s+)?)([^?]+?)(?:\s+(?:of|for|in|at)\b|[?.]?$)/iu.exec(
      text
    )
  if (english) {
    const start = english[1].length
    windows.push({ start, end: start + english[2].length, objectOnly: false })
  }
  const lists = new Map<string, QueryPart[]>()
  for (const { start, end, objectOnly } of windows) {
    if (objectOnly) continue
    const parts: QueryPart[] = []
    let cursor = start
    const add = (next: number) => {
      const raw = text.slice(cursor, next),
        leading = raw.length - raw.trimStart().length
      parts.push({ start: cursor + leading, end: cursor + raw.trimEnd().length })
    }
    for (const separator of text.slice(start, end).matchAll(/、|以及|和|与|\s+and\s+/giu)) {
      add(start + separator.index)
      cursor = start + separator.index + separator[0].length
    }
    add(end)
    if (
      parts.some((part) => {
        const label = text.slice(part.start, part.end)
        return (
          !/^[\p{L}][\p{L}\p{N}\p{M}\s_-]{0,39}$/u.test(label) ||
          /^(?:比较|提供|列出|说明|分别|不要|只查|仅查)/u.test(label) ||
          declinedRequest.test(label) ||
          exactFacets(label).some((identifier) => identifier.original === label) ||
          protectedRanges.some((range) => range.start < part.end && range.end > part.start)
        )
      })
    )
      continue
    lists.set(JSON.stringify(parts), parts)
  }
  return [...lists.values()]
}

const fields = (text: string) => [
  ...new Set(
    requestedFieldLists(text)
      .flat()
      .map((part) => text.slice(part.start, part.end))
  )
]
/** Main resolves this target from an authorized retained plan. Historical IDs
 * are provenance only; compilation binds its semantics to a fresh facet. */
export type QueryCellFocus = {
  planId: string
  cellKey: string
  facet: QueryFacet
  parentFacet?: QueryFacet
  objectLabel: string
  objectBasis: 'explicit_identifier' | 'query_focus' | 'query_facet'
  field: string | null
}

/** Protect quoted inputs before extracting user requests. Fence markers inside
 * a body do not close it; a closing fence owns a line and matches its opener. */
function protectedQueryRanges(text: string): QueryPart[] {
  // Container fences require nested Markdown interpretation. This optional
  // hint extractor leaves that origin intact rather than guessing its body.
  if (/^[ \t]*(?:>|(?:[-+*]|\d{1,9}[.)])[ \t]+)[^\r\n]*(?:`{3,}|~{3,})/mu.test(text)) return [{ start: 0, end: text.length }]
  const ranges: QueryPart[] = []
  let fence: { start: number; marker: string; length: number } | null = null
  for (const line of text.matchAll(/^[^\n]*(?:\n|$)/gm)) {
    const body = line[0].replace(/\r?\n$/u, ''),
      marker = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/u.exec(body)
    if (fence) {
      if (marker && marker[1][0] === fence.marker && marker[1].length >= fence.length && !marker[2].trim()) {
        ranges.push({ start: fence.start, end: line.index + line[0].length })
        fence = null
      }
      continue
    }
    if (marker && (marker[1][0] === '~' || !marker[2].includes('`')))
      fence = { start: line.index, marker: marker[1][0], length: marker[1].length }
    else if (/^(?: {4}|\t)/u.test(body)) ranges.push({ start: line.index, end: line.index + line[0].length })
  }
  if (fence) ranges.push({ start: fence.start, end: text.length })

  const ticks = [...text.matchAll(/`+/gu)],
    protectedAt = (offset: number) => ranges.some((range) => range.start <= offset && offset < range.end)
  for (let index = 0; index < ticks.length; index++) {
    const opening = ticks[index]
    if (protectedAt(opening.index)) continue
    let close = index + 1
    while (close < ticks.length && (ticks[close][0].length !== opening[0].length || protectedAt(ticks[close].index))) close++
    if (close < ticks.length) {
      ranges.push({ start: opening.index, end: ticks[close].index + ticks[close][0].length })
      index = close
    } else {
      // An unfinished quoted input remains an ambiguous request, not a list.
      const newline = text.indexOf('\n', opening.index)
      ranges.push({ start: opening.index, end: newline < 0 ? text.length : newline })
    }
  }
  // Mask only this lexer input, preserving UTF-16 offsets. Quotes in a code
  // body cannot consume the quote belonging to a later, actual user request.
  const quoteInput = text.split('')
  for (const range of ranges) quoteInput.fill(' ', range.start, range.end)
  for (const quote of quoteInput
    .join('')
    .matchAll(
      /"(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|“[^”]*(?:”|$)|‘[^’]*(?:’|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|《[^》]*(?:》|$)/gu
    ))
    ranges.push({ start: quote.index, end: quote.index + quote[0].length })
  return ranges
}

/** A derived question is a retrieval hint from an explicit list, not a new
 * requirement, source selector or claim that its parent has been answered. */
function requestedSubqueries(parent: QueryFacet, origin: TextOrigin, protectedRanges: readonly QueryPart[]): QueryFacet[] {
  const text = parent.question,
    originStart = [...origin.text].slice(0, parent.sourceSpan.start).join('').length,
    outsideQuotes = (part: QueryPart) =>
      !protectedRanges.some((range) => range.start < originStart + part.end && range.end > originStart + part.start),
    trimPart = (start: number, end: number): QueryPart => {
      const raw = text.slice(start, end),
        leading = raw.length - raw.trimStart().length
      return { start: start + leading, end: end - (raw.length - raw.trimEnd().length) }
    },
    derive = (parts: QueryPart[], context: string, suffix = '', sharedTail = '', literalFields = false): QueryFacet[] => {
      if (parts.length < 2 || parts.length > QUERY_LEXICAL_LIMIT || parts.some((part) => part.end <= part.start || !outsideQuotes(part)))
        return []
      const before =
          text
            .slice(0, parts[0].start)
            .split(/[，,。！？?;；\n]/u)
            .at(-1) ?? '',
        after = (sharedTail || text.slice(parts.at(-1)!.end)).split(/[，,。！？?;；\n]/u)[0]
      if (declinedRequest.test(before) || declinedRequest.test(text.slice(parts[0].start, parts[0].end)) || declinedRequest.test(after))
        return []
      return parts.map((part) => {
        const fragment = text.slice(part.start, part.end),
          span = codepointSpan(text, part.start, part.end)
        return {
          id: uuidv7(),
          question: [context.trim(), fragment + (part.suffix ?? suffix) + sharedTail].filter(Boolean).join('\n'),
          requiredFields: literalFields ? [fragment] : fields(fragment),
          required: parent.required,
          derivedFrom: parent.id,
          sourceQuery: parent.sourceQuery,
          sourceQueryRef: parent.sourceQueryRef,
          sourceSpan: { start: parent.sourceSpan.start + span.start, end: parent.sourceSpan.start + span.end }
        }
      })
    },
    split = (start: number, end: number, separators: RegExp) => {
      const parts: QueryPart[] = []
      let cursor = start
      for (const separator of text.slice(start, end).matchAll(separators)) {
        parts.push(trimPart(cursor, start + separator.index))
        cursor = start + separator.index + separator[0].length
      }
      parts.push(trimPart(cursor, end))
      return parts
    }
  // The shared stage suffix is copied from the user, never expanded into a
  // domain-specific synonym or a fact expected by an evaluation dataset.
  const stage = /分别(?:在|于)\s*/u.exec(text)
  if (stage) {
    const start = stage.index + stage[0].length,
      tail = text.slice(start).split(/[，。！？?;；\n]/u)[0]
    for (const suffix of tail.matchAll(/阶段|期间|环节/gu)) {
      // Continue only through an immediately coordinated stage. Later wording
      // such as 阶段性要求 or 的规则与上一阶段 cannot extend the original list.
      if (/^\s*(?:、|以及|和|与|及)\s*[^，。！？?;；\n]+?(?:阶段|期间|环节)/u.test(tail.slice(suffix.index + suffix[0].length))) continue
      const parts = split(start, start + suffix.index, /、|以及|和|与|及/gu).map((part) => {
          const ownSuffix = /(?:阶段|期间|环节)\s*$/u.exec(text.slice(part.start, part.end))
          return ownSuffix ? { ...trimPart(part.start, part.start + ownSuffix.index), suffix: ownSuffix[0].trim() } : part
        }),
        context = text
          .slice(0, stage.index)
          .replace(/(?:如何|怎样|怎么)\s*$/u, '')
          .replace(/[，,\s]+$/gu, ''),
        children = derive(parts, context, suffix[0], text.slice(start + suffix.index + suffix[0].length), true)
      if (children.length) return children
      break
    }
  }

  // A lifecycle chain retains each literal clause, including clauses such as
  // replacement which have no entry in the requested-field label vocabulary.
  const link = /(?:怎样|如何|怎么)\s*衔接/u.exec(text),
    from = link ? text.lastIndexOf('从', link.index) : -1
  if (link && from >= 0 && from < link.index) {
    const start = Math.max(text.lastIndexOf('，', from), text.lastIndexOf(',', from)) + 1,
      lastTo = Math.max(text.lastIndexOf('到', link.index), text.lastIndexOf('至', link.index))
    if (lastTo > from) {
      const parts = split(start, lastTo, /、|以及|和|与/gu)
      parts.push(trimPart(lastTo + 1, link.index))
      const children = derive(parts, text.slice(0, start).replace(/[，,\s]+$/gu, ''))
      if (children.length) return children
    }
  }

  const clauses = split(0, text.length, /[，,]/gu),
    first = clauses[0],
    prefix = text.slice(first.start, first.end),
    asksQuestion = (part: QueryPart) =>
      /什么|如何|哪些|多少|多久|多长|\b(?:what|when|which|who|how)\b/iu.test(text.slice(part.start, part.end)),
    sharedTime =
      /^[\p{Script=Han}\p{N}\s]+(?:前|后|期间|时)$/u.test(prefix) &&
      !asksQuestion(first) &&
      outsideQuotes(first) &&
      !declinedRequest.test(prefix),
    questions = sharedTime ? clauses.slice(1) : clauses
  if (questions.every(asksQuestion)) {
    const children = derive(questions, sharedTime ? prefix : '')
    if (children.length) return children
  }
  // The surrounding wording marks a list, so a compound field stays whole.
  for (const parts of requestedFieldLists(text)) {
    const children = derive(parts, text.slice(0, parts[0].start), '', '', true)
    if (children.length) return children
  }
  return []
}

/** Preserve bounded complete user inputs; parsing adds retrieval hints without
 * replacing their text. All spans are half-open Unicode codepoint offsets. */
export function prepareQuery(raw: QueryInput): Intent {
  const input = Input.parse(raw),
    previous = input.previous ?? null,
    relation = queryRelation(input.text, previous?.text ?? null),
    origins: TextOrigin[] = [
      { text: input.text, sourceQuery: 'current', sourceQueryRef: input.ref ?? null },
      ...(relation === 'followup' && previous
        ? [{ text: previous.text, sourceQuery: 'previous' as const, sourceQueryRef: previous.ref }]
        : [])
    ],
    facets: QueryPlan['facets'] = [],
    constraints: Constraint[] = []
  let temporalMeaning: QueryPlan['temporalMeaning'] = 'not_applicable'
  const inheritedQueries: QueryPlan['inheritedQueries'] = []
  if (relation === 'followup' && previous) {
    let child = previous
    const seen = new Set([input.ref, previous.ref])
    for (const ancestor of input.ancestors ?? []) {
      if (seen.has(ancestor.ref)) throw new Error('QUERY_TURN_RELATION_INVALID')
      if (queryRelation(child.text, ancestor.text) !== 'followup') break
      seen.add(ancestor.ref)
      origins.push({ text: ancestor.text, sourceQuery: 'previous', sourceQueryRef: ancestor.ref })
      inheritedQueries.push({ ref: ancestor.ref, hash: hash(ancestor.text) })
      child = ancestor
    }
  }
  for (const origin of origins) {
    const chars = [...origin.text]
    let start = 0
    for (let end = 1; end <= chars.length; end++) {
      if (end !== chars.length && end - start < 512 && !/[。！？?;；\n]/u.test(chars[end - 1])) continue
      const question = chars.slice(start, end).join(''),
        sourceSpan = { start, end }
      start = end
      if (!question.trim()) continue
      const requiredFields = fields(question)
      facets.push({
        id: uuidv7(),
        question,
        requiredFields,
        required: !/^(?:\s*(?:排除|忽略|不要(?:使用|检索|读取|参考)|只查|仅查)\s*《[^》]+》[\s。；;]*)$/u.test(question),
        sourceQuery: origin.sourceQuery,
        sourceQueryRef: origin.sourceQueryRef,
        sourceSpan
      })
      const add = (type: Constraint['type'], value = question) =>
        constraints.push({
          type,
          value,
          basis: 'explicit_user',
          sourceQuery: origin.sourceQuery,
          sourceQueryRef: origin.sourceQueryRef,
          sourceSpan
        })
      if (/(?:不需要|不承担|不得|不能|无需|未(?:经|满|达|有)|禁止|\bnot\b|\bwithout\b)/iu.test(question)) add('negated_fact')
      for (const field of requiredFields) add('required_field', field)
      if (
        /(?:(?:19|20)\d{2}(?:年|[-/.]\d{1,2})|生效|失效|废止|作废|截至|当时|历史|现行|发布日期|\bas of\b|\beffective\b|\bhistoric|\bpublished\b)/iu.test(
          question
        )
      ) {
        add('time')
        const meaning = /(?:生效|失效|截至|\bas of\b|\beffective\b)/iu.test(question)
          ? 'effective_at'
          : /(?:发布日期|\bpublished\b)/iu.test(question)
            ? 'published_at'
            : /(?:当时|历史|\bhistoric)/iu.test(question)
              ? 'historical'
              : 'unknown'
        temporalMeaning = temporalMeaning === 'not_applicable' || temporalMeaning === meaning ? meaning : 'unknown'
      }
    }
  }
  return freeze({
    originalQuery: input.text,
    originalQueryHash: hash(input.text),
    relation,
    previousQueryRef: previous?.ref ?? null,
    previousQuery: previous ? { ...previous, hash: hash(previous.text) } : null,
    inheritedQueries,
    origins,
    constraints,
    facets,
    rewrites: input.rewrites ?? [],
    temporalMeaning
  })
}

/** Only metadata already inside the live authorized outer domain is supplied.
 * A title is a candidate link; timestamps never certify factual applicability. */
export function resolveQueryScope(intent: Intent, metadata: readonly Metadata[]): QueryResolution {
  const constraints = [...intent.constraints],
    entities: QueryPlan['entities'] = [],
    reasons = new Set<string>(),
    excluded = new Set<string>(),
    inclusions = new Map<string, Set<string>>()
  let narrowed = false,
    unresolved = false
  for (const origin of intent.origins) {
    const mentions: { name: string; start: number; end: number; explicit: boolean; entityType?: 'note' | 'source' }[] = []
    for (const match of origin.text.matchAll(/《([^》]+)》|(?:sourceId|noteId)\s*[=:：]\s*([\w-]+)/gu))
      mentions.push({
        name: match[1] ?? match[2],
        start: match.index,
        end: match.index + match[0].length,
        explicit: true,
        ...(match[2] ? { entityType: match[0].startsWith('noteId') ? ('note' as const) : ('source' as const) } : {})
      })
    // Full verified titles also work without book-title punctuation. No global
    // title cache, date stripping, fuzzy alias, or newest-version selection.
    for (const title of new Set(metadata.map((m) => m.title).filter(Boolean))) {
      for (let at = origin.text.indexOf(title); at >= 0; at = origin.text.indexOf(title, at + title.length)) {
        if (!mentions.some((m) => at >= m.start && at < m.end))
          mentions.push({ name: title, start: at, end: at + title.length, explicit: false })
      }
    }
    mentions.sort((a, b) => a.start - b.start || b.end - a.end)
    const seen = new Set<string>()
    for (const mention of mentions) {
      if (
        mentions.some(
          (other) => other.start <= mention.start && other.end >= mention.end && other.end - other.start > mention.end - mention.start
        )
      )
        continue
      const candidates = metadata
        .filter((m) =>
          mention.entityType
            ? m.rootRef.entityType === mention.entityType && m.rootRef.entityId === mention.name
            : normalizeLexical(m.title) === normalizeLexical(mention.name)
        )
        .map((m) => m.rootRef)
      const mentionKey = JSON.stringify([mention.entityType ?? 'title', mention.name])
      if (!seen.has(mentionKey)) {
        seen.add(mentionKey)
        entities.push({
          original: mention.name,
          candidates,
          resolution: candidates.length === 1 ? 'resolved' : candidates.length ? 'ambiguous' : 'unresolved',
          factualApplicability: 'unknown'
        })
      }
      if (candidates.length > 1) reasons.add('QUERY_ENTITY_AMBIGUOUS')
      const sourceSpan = codepointSpan(origin.text, mention.start, mention.end)
      constraints.push({
        type: 'entity',
        value: mention.name,
        basis: 'explicit_user',
        sourceQuery: origin.sourceQuery,
        sourceQueryRef: origin.sourceQueryRef,
        sourceSpan
      })
      const prefix =
          origin.text
            .slice(0, mention.start)
            .split(/[。！？?;；\n]/u)
            .at(-1) ?? '',
        directive = [...prefix.matchAll(scopeDirective)].at(-1)
      if (!directive) continue
      if (/(?:不|不要|无需|别)\s*$/u.test(prefix.slice(0, directive.index))) continue
      let between = prefix.slice(directive.index! + directive[0].length)
      for (const earlier of mentions.filter((m) => m.end <= mention.start))
        between = between.replaceAll(origin.text.slice(earlier.start, earlier.end), '')
      between = between
        .replace(/《[^》]+》/gu, '')
        .replace(/(?:sourceId|noteId)\s*[=:：]\s*[\w-]+/gu, '')
        .replace(/(?:资料|文档|来源|和|与|及|或者|或|以及|、|\band\b|\bdocuments?\b|\bsources?\b|[\s:：，,"'“”‘’「」『』])/giu, '')
      if (between) continue
      const isExclusion = exclusion.test(directive[0])
      constraints.push({
        type: isExclusion ? 'excluded_scope' : 'scope',
        value: mention.name,
        basis: 'explicit_user',
        sourceQuery: origin.sourceQuery,
        sourceQueryRef: origin.sourceQueryRef,
        sourceSpan
      })
      narrowed = true
      if (!candidates.length) {
        unresolved = true
        reasons.add('QUERY_SCOPE_UNRESOLVED')
      }
      if (isExclusion) for (const candidate of candidates) excluded.add(rootKey(candidate))
      else {
        const inclusionOwner = origin.sourceQueryRef ?? origin.sourceQuery
        const included = inclusions.get(inclusionOwner) ?? new Set<string>()
        for (const candidate of candidates) included.add(rootKey(candidate))
        inclusions.set(inclusionOwner, included)
      }
    }
  }
  const roots = unresolved
    ? []
    : metadata
        .map((m) => m.rootRef)
        .filter((root) => !excluded.has(rootKey(root)) && [...inclusions.values()].every((included) => included.has(rootKey(root))))
  if (narrowed && !unresolved && !roots.length) reasons.add('QUERY_SCOPE_EMPTY')
  if (intent.temporalMeaning !== 'not_applicable')
    reasons.add(intent.temporalMeaning === 'published_at' ? 'PUBLICATION_DATE_REQUIRES_EVIDENCE' : 'FACT_APPLICABILITY_REQUIRES_EVIDENCE')
  return freeze({ roots, narrowed, constraints, entities, reasonCodes: [...reasons] })
}

export function bindQueryPlan(intent: Intent, resolution: QueryResolution, binding: { requestId: string; scopeHash: string }): QueryPlan {
  const query = retrievalQuery(intent.originalQuery, intent.previousQuery?.text ?? null)
  const facets = [...intent.facets],
    protectedRanges = new Map<TextOrigin, QueryPart[]>()
  for (const parent of intent.facets) {
    if (!parent.required) continue
    const origin = intent.origins.find(
      (origin) => origin.sourceQuery === parent.sourceQuery && origin.sourceQueryRef === parent.sourceQueryRef
    )
    if (origin) {
      const ranges = protectedRanges.get(origin) ?? protectedQueryRanges(origin.text)
      protectedRanges.set(origin, ranges)
      facets.push(...requestedSubqueries(parent, origin, ranges))
    }
    const targets = exactFacets(parent.question).filter(
      (target) =>
        !resolution.constraints.some(
          (constraint) =>
            constraint.type === 'excluded_scope' &&
            constraint.sourceQueryRef === parent.sourceQueryRef &&
            normalizeLexical(constraint.value) === target.normalized
        )
    )
    for (const target of targets.length >= 2 ? targets : [])
      facets.push({
        ...parent,
        id: uuidv7(),
        focus: target.original,
        derivedFrom: parent.id,
        // Retrieval-only focus. The complete parent and constraints remain intact.
        question: [target.original, ...parent.requiredFields].join('\n')
      })
    // A named source needs its own candidate budget even when it is the only
    // object. A title match routes this search inside the already selected
    // domain; it is neither a body fact nor an expansion of read authority.
    for (const entity of resolution.entities) {
      if (
        !entity.candidates.length ||
        !normalizeLexical(parent.question).includes(normalizeLexical(entity.original)) ||
        facets.some(
          (facet) => facet.derivedFrom === parent.id && normalizeLexical(facet.focus ?? '') === normalizeLexical(entity.original)
        ) ||
        resolution.constraints.some(
          (constraint) =>
            constraint.type === 'excluded_scope' &&
            constraint.sourceQueryRef === parent.sourceQueryRef &&
            normalizeLexical(constraint.value) === normalizeLexical(entity.original)
        )
      )
        continue
      facets.push({ ...parent, id: uuidv7(), focus: entity.original, derivedFrom: parent.id })
    }
  }
  return freeze(
    QueryPlanSchema.parse({
      id: uuidv7(),
      runId: binding.requestId,
      originalQuery: intent.originalQuery,
      originalQueryHash: intent.originalQueryHash,
      previousQueryRef: intent.previousQueryRef,
      previousQuery: intent.previousQuery,
      inheritedQueries: intent.inheritedQueries,
      relation: intent.relation,
      constraints: resolution.constraints,
      entities: resolution.entities,
      identifiers: exactFacets(intent.origins.map((origin) => origin.text).join('\n')).map((facet) => ({
        ...facet,
        basis: 'explicit_user'
      })),
      facets,
      temporalMeaning: intent.temporalMeaning,
      effectiveScopeRef: binding.requestId,
      effectiveScopeHash: binding.scopeHash,
      queryVariants: query.trim()
        ? [
            { query, kind: 'original', trust: 'retrieval_only' },
            ...intent.rewrites.map((query) => ({ query, kind: 'rewrite', trust: 'retrieval_only' }))
          ]
        : [],
      plannerVersion: QUERY_PLANNER_VERSION,
      budget: { maxTokens: null, maxModelCalls: null, maxDurationMs: null, maxCost: null, currency: null },
      reasonCodes: resolution.reasonCodes,
      stopConditions: ['tokens', 'time', 'calls', 'permission']
    })
  )
}

const facetSemantics = (facet: QueryFacet) =>
  JSON.stringify([
    facet.question,
    facet.requiredFields,
    facet.required,
    facet.focus ?? null,
    facet.sourceQuery,
    facet.sourceQueryRef,
    facet.sourceSpan
  ])

function focusedCellFacet(parent: QueryFacet, target: QueryCellFocus): QueryFacet {
  const object = target.objectBasis === 'query_facet' ? null : target.objectLabel
  let question = object ? [object, target.field].filter(Boolean).join('\n') : parent.question
  if (!object && target.field) {
    // Remove only the identified sibling field spans from the hint.
    const omitted = new Map(
      requestedFieldLists(question)
        .flat()
        .filter(({ start, end }) => question.slice(start, end) !== target.field)
        .map((part) => [part.start, part.end])
    )
    for (const [start, end] of [...omitted].sort(([left], [right]) => right - left))
      question = question.slice(0, start) + question.slice(end)
  }
  return {
    ...parent,
    id: uuidv7(),
    derivedFrom: parent.id,
    question,
    requiredFields: target.field ? [target.field] : [],
    ...(object ? { focus: object } : {})
  }
}

/** Compile one object/field retrieval hint without reparsing an appended
 * instruction, replacing the original question or promoting it to evidence.
 * All original facets and constraints remain present and independently unmet. */
export function focusQueryPlan(plan: QueryPlan, target: QueryCellFocus): { plan: QueryPlan; facetIds: readonly string[] } {
  let matching = plan.facets.filter((facet) => facetSemantics(facet) === facetSemantics(target.facet)),
    objectLabel = target.objectLabel
  if (!matching.length && target.parentFacet && target.facet.derivedFrom === target.parentFacet.id) {
    // A follow-on supplement may select the prior run's generated focus.
    // Rebind only an exact compiler-produced child of its recorded parent;
    // an arbitrary historical derived question cannot acquire that meaning.
    const expected = focusedCellFacet(target.parentFacet, target)
    if (facetSemantics(expected) === facetSemantics(target.facet)) {
      matching = plan.facets.filter((facet) => facetSemantics(facet) === facetSemantics(target.parentFacet!))
      if (target.objectBasis === 'query_facet' && target.objectLabel === target.facet.question) objectLabel = target.parentFacet.question
    }
  }
  if (matching.length !== 1 || !matching[0].required) throw new Error('SUPPLEMENT_QUERY_PLAN_CHANGED')
  const parent = matching[0],
    requirement = coverageRequirements(plan).find((requirement) => requirement.id === parent.id)!,
    labels = requirement.identifiers.map((identifier) => identifier.normalized),
    objectBasis = labels.length ? 'explicit_identifier' : parent.focus ? 'query_focus' : 'query_facet',
    objects = labels.length ? labels : [parent.focus ?? parent.question]
  if (
    target.objectBasis !== objectBasis ||
    !objects.includes(objectLabel) ||
    (parent.requiredFields.length ? !target.field || !parent.requiredFields.includes(target.field) : target.field !== null)
  )
    throw new Error('SUPPLEMENT_CELL_OUTSIDE_QUERY_PLAN')
  const facet = focusedCellFacet(parent, target)
  return freeze({ plan: QueryPlanSchema.parse({ ...plan, facets: [...plan.facets, facet] }), facetIds: [facet.id] })
}

export interface QueryLexicalJob {
  query: string
  window: number
  includeExact: boolean
  facetIds: string[]
  focus?: string
}
/** Only a simple literal object/field lookup is eligible for deterministic
 * coverage. Any unparsed object, relation or qualification stays semantic work.
 * This grammar never rewrites the query used for retrieval or generation. */
function literalFieldLookup(facet: QueryPlan['facets'][number], plan: QueryPlan): boolean {
  if (facet.derivedFrom && !facet.focus) return false
  let rest = normalizeLexical(facet.question)
  const objects = [
    ...plan.identifiers.filter((identifier) => rest.includes(identifier.normalized)).map((identifier) => identifier.normalized),
    ...(facet.focus ? [normalizeLexical(facet.focus)] : [])
  ]
  if (!objects.length || !facet.requiredFields.length) return false
  for (const term of [...objects, ...facet.requiredFields.map(normalizeLexical)].sort((a, b) => b.length - a.length))
    rest = rest.replaceAll(term, '')
  rest = rest.replace(/(?:分别|各自|比较|请问|请|查询|查找|告诉我|提供|找出|是多少|是什么|为多少|多少|的|与|和|及)/gu, '')
  return !rest.replace(/[\p{P}\p{Z}\s]/gu, '')
}
/** Retrieval facet membership is not a statement that its requested values were
 * found. These obligations retain the complete original facet/constraints. */
export function coverageRequirements(plan: QueryPlan) {
  return plan.facets
    .filter((facet) => facet.required)
    .map((facet) => {
      const parent = plan.facets.find((candidate) => candidate.id === facet.derivedFrom) ?? facet
      return {
        id: facet.id,
        question: facet.question,
        fields: [...facet.requiredFields],
        literalFieldWitness: literalFieldLookup(facet, plan),
        identifiers: plan.identifiers.filter((identifier) => normalizeLexical(facet.question).includes(identifier.normalized)),
        focus: facet.focus,
        semanticConditions: plan.constraints
          .filter(
            (constraint) =>
              ['negated_fact', 'time'].includes(constraint.type) &&
              constraint.sourceQuery === parent.sourceQuery &&
              constraint.sourceQueryRef === parent.sourceQueryRef &&
              (!constraint.sourceSpan ||
                (constraint.sourceSpan.start < parent.sourceSpan.end && constraint.sourceSpan.end > parent.sourceSpan.start))
          )
          .map((constraint) => constraint.type),
        wholeSource: /整份|全文|全部|完整(?:阅读|通读|总结)|\b(?:whole|entire|all pages)\b/iu.test(parent.question)
      }
    })
}
/** The first job preserves the former short-query channel. Facet jobs and all
 * remaining term windows are explicit bounded work. A tail facet gets a turn
 * before remaining earlier windows; omitted work is never labelled searched. */
export function queryLexicalSchedule(plan: QueryPlan, auxiliary = '', options: { focusFacetIds?: readonly string[] } = {}) {
  if (auxiliary.length > 128000) throw new Error('QUERY_VARIANT_LIMIT_EXCEEDED')
  const focus = options.focusFacetIds ? new Set(options.focusFacetIds) : null
  if (focus && (!focus.size || [...focus].some((id) => !plan.facets.some((facet) => facet.id === id))))
    throw new Error('SUPPLEMENT_FACET_OUTSIDE_QUERY_PLAN')
  const selectedFacets = focus ? plan.facets.filter((facet) => focus.has(facet.id)) : plan.facets
  const original = focus ? selectedFacets[0].question : (plan.queryVariants[0]?.query ?? ''),
    base: QueryLexicalJob = {
      query: original || auxiliary,
      window: 0,
      includeExact: true,
      ...(focus && selectedFacets[0].focus ? { focus: selectedFacets[0].focus } : {}),
      facetIds: selectedFacets.filter((facet) => (focus || !facet.derivedFrom) && facet.question === original).map((facet) => facet.id)
    },
    jobs = [base],
    pending: QueryLexicalJob[][] = []
  const entries = [
    {
      query: original,
      facetIds: selectedFacets.filter((facet) => (focus ? facet.question === original : !facet.derivedFrom)).map((facet) => facet.id),
      auxiliary: false,
      focus: focus ? selectedFacets[0].focus : undefined
    },
    ...selectedFacets.map((facet) => ({ query: facet.question, facetIds: [facet.id], auxiliary: false, focus: facet.focus })),
    ...(!focus && auxiliary && auxiliary !== original && auxiliary !== plan.originalQuery
      ? [{ query: auxiliary, facetIds: [], auxiliary: true }]
      : [])
  ]
  const uniqueEntries = new Map<string, (typeof entries)[number]>()
  for (const entry of entries) {
    const identity = JSON.stringify([entry.query, 'focus' in entry ? entry.focus : null])
    const existing = uniqueEntries.get(identity)
    if (existing) existing.facetIds = [...new Set([...existing.facetIds, ...entry.facetIds])]
    else uniqueEntries.set(identity, { ...entry })
  }
  for (const entry of uniqueEntries.values()) {
    const count = Math.max(1, Math.ceil(ftsTerms(entry.query).length / 40), Math.ceil(shortTerms(entry.query, Infinity).length / 6)),
      start = entry.query === base.query && ('focus' in entry ? entry.focus : undefined) === base.focus ? 1 : 0
    pending.push(
      Array.from({ length: Math.max(0, count - start) }, (_, i) => ({
        query: entry.query,
        facetIds: entry.facetIds,
        ...('focus' in entry && entry.focus ? { focus: entry.focus } : {}),
        window: i + start,
        includeExact: entry.auxiliary && i + start === 0
      }))
    )
  }
  // Round robin prevents one long first object from consuming every query slot.
  const order = pending.length ? [pending.length - 1, ...pending.slice(0, -1).map((_, i) => i)] : []
  while (jobs.length < QUERY_LEXICAL_LIMIT && pending.some((queue) => queue.length)) {
    for (const index of order) {
      const job = pending[index].shift()
      if (job) jobs.push(job)
      if (jobs.length === QUERY_LEXICAL_LIMIT) break
    }
  }
  const rewrites: string[] = []
  if (!focus && plan.queryVariants.length > 1) {
    const seenQueries = new Set(jobs.map((job) => normalizeLexical(job.query)))
    for (const { kind, query } of plan.queryVariants) {
      if (kind !== 'rewrite') continue
      const normalized = normalizeLexical(query)
      if (!normalized || seenQueries.has(normalized)) continue
      seenQueries.add(normalized)
      rewrites.push(query)
    }
  }
  const rewriteSlots = Math.min(QUERY_REWRITE_LIMIT, QUERY_LEXICAL_LIMIT - jobs.length)
  for (const query of rewrites.slice(0, rewriteSlots)) jobs.push({ query, window: 0, includeExact: false, facetIds: [] })
  return {
    jobs: jobs.filter((job) => job.query.trim()),
    limit: QUERY_LEXICAL_LIMIT,
    unhandledAuxiliary: rewrites.length > rewriteSlots || pending.some((queue) => queue.some((job) => !job.facetIds.length)),
    unhandledFacetIds: [...new Set(pending.flatMap((queue) => queue.flatMap((job) => job.facetIds)))]
  }
}

export function queryPlanFeedback(plan: QueryPlan | null | undefined, zh: boolean): string {
  if (!plan) return ''
  return [
    plan.reasonCodes.includes('QUERY_SCOPE_UNRESOLVED')
      ? zh
        ? '用户指定的资料范围尚不能在已授权范围内确定，本轮未读取资料；请用户明确选择资料。'
        : 'The named source scope could not be resolved inside the authorized selection; no sources were read. Ask the user to select sources.'
      : '',
    plan.reasonCodes.includes('QUERY_SCOPE_EMPTY')
      ? zh
        ? '按用户的范围和排除条件，本轮资料集合为空；这不代表原资料没有相关内容。'
        : 'The selected scope and user exclusions leave no sources for this turn; this does not imply that the original materials contain no relevant content.'
      : '',
    plan.reasonCodes.includes('QUERY_ENTITY_AMBIGUOUS')
      ? zh
        ? '同名资料仍有多个候选，未按日期猜测版本；请区分候选，必要时请用户选择。'
        : 'Same-name sources remain ambiguous; no version was chosen from timestamps. Distinguish the candidates and ask the user when needed.'
      : '',
    plan.reasonCodes.includes('FACT_APPLICABILITY_REQUIRES_EVIDENCE')
      ? zh
        ? '事实适用期需要原文证据核实，不能以导入、修改或发布日期代替生效时间。'
        : 'Factual applicability requires source evidence; import, modification and publication dates do not establish effectiveness.'
      : '',
    plan.reasonCodes.includes('PUBLICATION_DATE_REQUIRES_EVIDENCE')
      ? zh
        ? '请求的发布日期条件尚需核实，不以导入或修改时间代替发布日期。'
        : 'The requested publication-date condition still needs verification; import and modification dates are not publication dates.'
      : ''
  ]
    .filter(Boolean)
    .join('\n')
}
