import { textRecordHeadings } from '../../lib/textRecordHeadings'

export type RecordAnswerRow = {
  id: string
  n: number
  title: string
  section: string
  sectionLine: number
  titleCitation?: { n: number; sourceText: string }
  text: string
  sourceText: string
}

const columns = /^([\p{L}][\p{L}\p{N} /_-]{0,40})\s*[:：][^\t]*\t+\s*([\p{L}][\p{L}\p{N} /_-]{0,40})\s*[:：]/u
const marker = 'SOURCE_ROWS'
const startsSelector = (value: string) => /^SOURCE_ROWS\b/u.test(value)
const boundedText = (text: string) =>
  text.length <= 450 && !/[<>\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|[[［]\s*\d+\s*[\]］]/u.test(text.replaceAll('\t', ' '))

// Both the named section and its first column labels must occur literally in the
// passage. A later record with the same header starts another document entry.
export function namedRecordRows(
  question: string,
  sourceText: string,
  headings: ReturnType<typeof textRecordHeadings>,
  n: number
): RecordAnswerRow[] {
  if (!headings.length) return []
  const titles = new Set(
    [...question.matchAll(/《([^《》\n]{2,160})》|“([^“”\n]{2,160})”|"([^"\n]{2,160})"|「([^「」\n]{2,160})」/gu)].map(
      (m) => m[1] ?? m[2] ?? m[3] ?? m[4]
    )
  )
  if (!titles.size) return []
  const lines = sourceText.split(/\r\n|[\r\n]/u)
  const start = lines.findIndex((line) => titles.has(line.trim()))
  if (start < 0 || lines.slice(start + 1).some((line) => titles.has(line.trim()))) return []
  const title = lines[start].trim()
  const signature = columns.exec(lines[start + 1]?.trimStart() ?? '')
  if (!signature || !boundedText(title)) return []
  const after = lines.findIndex((line, i) => {
    if (i <= start + 1 || /^\s/u.test(line)) return false
    const next = columns.exec(line)
    return next?.[1] === signature[1] && next?.[2] === signature[2]
  })
  const end = after < 0 ? lines.length : after - 1
  const byLine = new Map(headings.map((row) => [row.line, row]))
  const rows: RecordAnswerRow[] = []
  let section = '',
    sectionLine = 0,
    enteredRecords = false,
    topLevel = false
  for (let i = start + 1; i < end; i++) {
    const line = lines[i],
      trimmed = line.trim(),
      heading = byLine.get(i + 1)
    if (!trimmed) continue
    if (i > start + 1 && !/^[ \t]|[:：\t]/u.test(line) && columns.test(lines[i + 1] ?? '')) break
    if (heading && /^\s/u.test(line)) {
      enteredRecords = true
      section = heading.value
      sectionLine = i + 1
      topLevel = false
    } else if (!enteredRecords) continue
    else if (!/^\s/u.test(line)) {
      if (/^[^:：\t]{1,64}[:：]$/u.test(trimmed)) {
        section = trimmed.slice(0, -1)
        sectionLine = i + 1
        topLevel = true
        continue
      }
      if (!topLevel || /^[^:：\t]+[:：]/u.test(trimmed) || trimmed.includes('\t')) section = ''
    }
    if (!section || !boundedText(section) || !boundedText(trimmed)) continue
    rows.push({ id: n + '.' + (i + 1), n, title, section, sectionLine, text: trimmed, sourceText })
  }
  return rows.length && rows.length <= 160 ? rows : []
}

// These two pieces have already been checked against their exact positions
// in one original. Keep every body ID relative to its own delivered citation.
export function continuedRecordRows(
  question: string,
  header: { n: number; text: string },
  body: { n: number; text: string }
): RecordAnswerRow[] {
  const joined = header.text + '\n' + body.text
  const headerLines = header.text.split(/\r\n|[\r\n]/u)
  const offset = headerLines.length
  const parsed = namedRecordRows(question, joined, textRecordHeadings(joined), body.n)
  return parsed
    .filter((row) => row.sectionLine > offset && headerLines.some((line) => line.trim() === row.title))
    .map((row) => ({
      ...row,
      id: body.n + '.' + (Number(row.id.split('.')[1]) - offset),
      sectionLine: row.sectionLine - offset,
      sourceText: body.text,
      titleCitation: { n: header.n, sourceText: header.text }
    }))
}

export function recordAnswerCatalog(rows: readonly RecordAnswerRow[], mode: 'selection' | 'prose' | 'numbered' = 'selection') {
  const groups = new Map<string, RecordAnswerRow[]>()
  const numbers = new Map(rows.map((row, index) => [row, index + 1]))
  for (const row of rows) {
    const key = row.n + '.' + row.sectionLine
    const group = groups.get(key)
    if (group) group.push(row)
    else groups.set(key, [row])
  }
  return [...groups.values()].map((group) => {
    const { title, section, titleCitation, n } = group[0]
    if (mode === 'numbered')
      return {
        title,
        section,
        titleCitation: '[' + (titleCitation?.n ?? n) + ']',
        citation: '[' + n + ']',
        rows: group.map((row) => ({ number: numbers.get(row)!, text: row.text }))
      }
    return mode === 'prose'
      ? { title, section, titleCitation: '[' + (titleCitation?.n ?? n) + ']', citation: '[' + n + ']', rows: group.map((row) => row.text) }
      : { title, section, rows: group.map(({ id, text }) => ({ id, text })) }
  })
}

/** Buffer the optional selector before it reaches either the renderer or durable chat history. */
export function recordSelectionStream() {
  let pending = ''
  let overflow = false
  return {
    get pending() {
      return pending
    },
    push(chunk: string) {
      if (overflow) return ''
      const accumulated = pending + chunk
      const value = accumulated.trimStart()
      if (marker.startsWith(value) || startsSelector(value)) {
        if (accumulated.length > 512) {
          pending = marker + ' invalid'
          overflow = true
        } else pending = accumulated
        return ''
      }
      pending = ''
      return accumulated
    },
    reset() {
      pending = ''
      overflow = false
    }
  }
}

const markdownText = (text: string) =>
  text
    .replace(/&/gu, '&amp;')
    .replace(/\\/gu, '\\\\')
    .replace(/([*_\x60[\]~|])/gu, '\\$1')
    .replace(/\t+/gu, '　')

const selectorSyntax =
  /^SOURCE_ROWS(?:[ \t]*[:：][ \t]*|[ \t]+)([1-9]\d{0,5}\.[1-9]\d{0,4}(?:[ \t]*[,，][ \t]*[1-9]\d{0,5}\.[1-9]\d{0,4}){0,23})$/u
const numberSelector = /^SOURCE_ROWS\s*[:：]?\s*(\[\s*[1-9]\d{0,2}(?:\s*,\s*[1-9]\d{0,2}){0,23}\s*\])$/u

export function malformedRecordSelection(pending: string) {
  const value = pending.trim()
  return startsSelector(value) && !selectorSyntax.test(value) && !numberSelector.test(value)
}

type SelectionFailure = { ok: false; reason: 'syntax' | 'duplicate' | 'ambiguous' | 'unknown_row' | 'delivery'; count: number }
type RecordAnswerResult = { ok: true; text: string } | SelectionFailure

function rowWasDelivered(row: RecordAnswerRow, delivered: ReadonlyMap<number, string>) {
  const title = row.titleCitation
  return delivered.get(row.n) === row.sourceText && (!title || delivered.get(title.n) === title.sourceText)
}

/** A recovery reply sometimes uses an original-row address as an inline citation.
 * Resolve the complete address against the current evidence before publishing any prose. */
export function bindRecordProseCitations(
  text: string,
  rows: readonly RecordAnswerRow[],
  delivered: ReadonlyMap<number, string>,
  selected?: Set<string>
): RecordAnswerResult {
  const markers = [...text.matchAll(/\[[1-9]\d{0,5}\.[1-9]\d{0,4}\]|［[1-9]\d{0,5}\.[1-9]\d{0,4}］|〔[1-9]\d{0,5}\.[1-9]\d{0,4}〕/gu)]
  if (!markers.length) return { ok: true, text }
  const available = new Map(rows.map((row) => [row.id, row]))
  if (available.size !== rows.length) return { ok: false, reason: 'ambiguous', count: markers.length }
  const originals = [...new Set(delivered.values())]
  const parts: string[] = []
  let offset = 0
  for (const match of markers) {
    const [marker] = match
    const end = match.index + marker.length
    // A document can literally use a bracketed section number or a numeric Markdown link label.
    if (text[match.index - 1] === '\\' || text[end] === '(' || originals.some((source) => source.includes(marker))) continue
    const row = available.get(marker.slice(1, -1))
    if (!row) return { ok: false, reason: 'unknown_row', count: markers.length }
    if (!rowWasDelivered(row, delivered)) return { ok: false, reason: 'delivery', count: markers.length }
    selected?.add(row.id)
    parts.push(text.slice(offset, match.index))
    if (row.titleCitation && row.titleCitation.n !== row.n) parts.push('[' + row.titleCitation.n + ']')
    parts.push('[' + row.n + ']')
    offset = end
  }
  return { ok: true, text: parts.join('') + text.slice(offset) }
}

export function verifyRecordSelection(
  selection: string,
  rows: readonly RecordAnswerRow[],
  delivered: ReadonlyMap<number, string>
): RecordAnswerResult {
  const numbered = numberSelector.exec(selection.trim())
  if (numbered) return renderNumberedRows(JSON.parse(numbered[1]), rows, delivered)
  const match = selectorSyntax.exec(selection.trim())
  if (!match) return { ok: false, reason: 'syntax', count: 0 }
  const ids = match[1].split(/[,，]/u).map((id) => id.trim())
  return renderVerifiedRows(ids, rows, delivered)
}

function renderNumberedRows(
  numbers: unknown,
  rows: readonly RecordAnswerRow[],
  delivered: ReadonlyMap<number, string>
): RecordAnswerResult {
  if (!Array.isArray(numbers) || !numbers.length || numbers.length > 24) return { ok: false, reason: 'syntax', count: 0 }
  const ids: string[] = []
  for (const n of numbers) {
    if (!Number.isSafeInteger(n) || n < 1 || n > rows.length) return { ok: false, reason: 'unknown_row', count: numbers.length }
    ids.push(rows[n - 1].id)
  }
  return renderVerifiedRows(ids, rows, delivered)
}

function renderVerifiedRows(ids: string[], rows: readonly RecordAnswerRow[], delivered: ReadonlyMap<number, string>): RecordAnswerResult {
  const count = ids.length
  if (!count || count > 24) return { ok: false, reason: 'syntax', count }
  if (new Set(ids).size !== count) return { ok: false, reason: 'duplicate', count }
  const available = new Map(rows.map((r) => [r.id, r]))
  if (available.size !== rows.length) return { ok: false, reason: 'ambiguous', count }
  const groups = new Map<string, { label: string; lines: string[] }>()
  for (const id of ids) {
    const row = available.get(id)
    if (!row) return { ok: false, reason: 'unknown_row', count }
    const title = row.titleCitation
    if (!rowWasDelivered(row, delivered)) return { ok: false, reason: 'delivery', count }
    const sectionKey = row.n + '.' + row.sectionLine
    const titleLabel = '**' + markdownText(row.title) + (title ? '** [' + title.n + '] · **' : ' · ')
    const group = groups.get(sectionKey) ?? { label: titleLabel + markdownText(row.section) + '**', lines: [] }
    group.lines.push('- ' + markdownText(row.text) + ' [' + row.n + ']')
    groups.set(sectionKey, group)
  }
  return { ok: true, text: [...groups.values()].map(({ label, lines }) => label + '\n\n' + lines.join('\n')).join('\n\n') }
}

// A malformed selection is an opt-in to extraction. Publish the original rows,
// so a recovery cannot turn neighboring duties into a new condition.
export function recoverRecordAnswer(
  text: string,
  rows: readonly RecordAnswerRow[],
  delivered: ReadonlyMap<number, string>
): RecordAnswerResult {
  const invalid = { ok: false, reason: 'syntax', count: 0 } as const
  const value = text.trim()
  const json = /^\x60\x60\x60(?:json)?\s*\n([\s\S]*?)\n\x60\x60\x60$/iu.exec(value)?.[1]?.trim() ?? value
  if (json.startsWith('{') || json.startsWith('[')) {
    try {
      const selection: unknown = JSON.parse(json)
      if (Array.isArray(selection)) return renderNumberedRows(selection, rows, delivered)
      if (selection && typeof selection === 'object' && 'rows' in selection && Object.keys(selection).length === 1)
        return renderNumberedRows(selection.rows, rows, delivered)
    } catch {
      // An older reply can start with a bracketed row citation followed by prose.
      if (json.startsWith('[') && !/^\[\d+(?:\.\d+)?\]/u.test(json)) return invalid
    }
    if (json.startsWith('{')) return invalid
  }
  if (value.startsWith('SOURCE_QUOTES')) {
    let quotes: unknown
    try {
      quotes = JSON.parse(value.slice('SOURCE_QUOTES'.length).trimStart())
    } catch {
      return invalid
    }
    if (!Array.isArray(quotes) || !quotes.length || quotes.length > 24) return invalid
    const ids: string[] = []
    for (const entry of quotes) {
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[1] !== 'string') return invalid
      const matches = rows.filter((row) => entry[0] === '[' + row.n + ']' && entry[1] === row.text)
      if (matches.length !== 1) return { ok: false, reason: matches.length ? 'ambiguous' : 'unknown_row', count: quotes.length }
      ids.push(matches[0].id)
    }
    return renderVerifiedRows(ids, rows, delivered)
  }
  const addressed = new Set<string>()
  const bound = bindRecordProseCitations(value, rows, delivered, addressed)
  if (!bound.ok) return bound
  if (addressed.size) return renderVerifiedRows([...addressed], rows, delivered)

  // Older providers can return plain quoted rows, each with a public citation.
  // A title alone or a free paraphrase does not identify a source row.
  const ids: string[] = []
  for (const line of value.split(/\r\n|[\r\n]/u).filter((part) => part.trim())) {
    const publicCitation = /\[([1-9]\d{0,5})\]/gu
    const numbers = new Set([...line.matchAll(publicCitation)].map((match) => Number(match[1])))
    if (numbers.size !== 1) return invalid
    const [n] = numbers
    const literal = line
      .replace(publicCitation, '')
      .trim()
      .replace(/^[-*] /u, '')
      .trim()
    if (rows.some((row) => literal === row.title && (row.titleCitation?.n ?? row.n) === n && rowWasDelivered(row, delivered))) continue
    const quotes = new Set([literal, ...Array.from(literal.matchAll(/“([^”]+)”|「([^」]+)」|"([^"]+)"/gu), (m) => m[1] ?? m[2] ?? m[3])])
    const matches = rows.filter((row) => row.n === n && quotes.has(row.text))
    if (!matches.length) return { ok: false, reason: 'unknown_row', count: ids.length }
    if (new Set(matches.map((row) => row.text)).size !== matches.length) return { ok: false, reason: 'ambiguous', count: ids.length }
    ids.push(...matches.map((row) => row.id))
  }
  return renderVerifiedRows(ids, rows, delivered)
}

export function renderRecordSelection(selection: string, rows: readonly RecordAnswerRow[], delivered: ReadonlyMap<number, string>) {
  const result = verifyRecordSelection(selection, rows, delivered)
  return result.ok ? result.text : null
}
