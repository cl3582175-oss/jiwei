import JSZip from 'jszip'
import { XMLParser, XMLValidator } from 'fast-xml-parser'
import { readFile } from 'node:fs/promises'
import { posix } from 'node:path'
import type { SegmentInput } from '../segments'
import { normalizeExtracted } from '../../lib/textNormalize'
import { chunkBlocks, EMBED_MAX_CHARS } from '../../lib/chunker'

export type Xml = Record<string, unknown>
export const elements = (v: unknown): Xml[] =>
  (Array.isArray(v) ? v : v ? [v] : []).filter((x): x is Xml => typeof x === 'object' && x !== null)
export const xmlText = (v: unknown): string => {
  if (typeof v === 'string' || typeof v === 'number') return String(v)
  if (Array.isArray(v)) return v.map(xmlText).join('')
  if (v && typeof v === 'object')
    return Object.entries(v)
      .filter(([key]) => !key.startsWith('@_') && key !== 'rPh')
      .map(([, value]) => xmlText(value))
      .join('')
  return ''
}

/** Native XLSX coordinates, bounded by the format; never infer a missing address. */
export function spreadsheetAddress(value: string | undefined): { row: number; column: number } | null {
  const match = value && /^([A-Z]+)([1-9]\d*)$/.exec(value)
  if (!match) return null
  const column = [...match[1]].reduce((n, char) => n * 26 + char.charCodeAt(0) - 64, 0),
    row = Number(match[2])
  return Number.isSafeInteger(row) && row <= 1048576 && column <= 16384 ? { row, column } : null
}
export interface SpreadsheetRange {
  rowStart: number
  rowEnd: number
  columnStart: number
  columnEnd: number
}
export function spreadsheetRange(value: string): SpreadsheetRange | null {
  if (!/^[A-Z]+[1-9]\d*(?::[A-Z]+[1-9]\d*)?$/.test(value)) return null
  const [first, last = first] = value.split(':'),
    start = spreadsheetAddress(first),
    end = spreadsheetAddress(last)
  return start && end && start.row <= end.row && start.column <= end.column
    ? { rowStart: start.row, rowEnd: end.row, columnStart: start.column, columnEnd: end.column }
    : null
}

const MAX_XML = 200 * 1024 * 1024
export async function openOffice(path: string | Uint8Array): Promise<JSZip> {
  const bytes = typeof path === 'string' ? await readFile(path) : path
  if (bytes.length > MAX_XML) throw new Error('Document too large')
  const zip = await JSZip.loadAsync(bytes)
  if (Object.keys(zip.files).length > 20_000) throw new Error('Too many Office entries')
  for (const [name, entry] of Object.entries(zip.files)) {
    const original = (entry as unknown as { unsafeOriginalName?: string }).unsafeOriginalName ?? name
    if (original !== name || /(?:^|\/)\.\.(?:\/|$)|\\|^[a-z]+:|^\//i.test(original)) throw new Error('Invalid Office archive path')
  }
  // ZIP 可以极小但解压后极大；在分配 XML 字符串前检查包内声明的膨胀量。
  const total = Object.values(zip.files).reduce(
    (sum, entry) => sum + ((entry as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize ?? 0),
    0
  )
  if (total > MAX_XML) throw new Error('Document too large after decompression')
  return zip
}
export async function readXml(zip: JSZip, path: string): Promise<Xml> {
  const entry = zip.file(path)
  if (!entry) return {}
  const value = await entry.async('string')
  validateOfficeXml(value)
  return new XMLParser({
    removeNSPrefix: true,
    ignoreAttributes: false,
    parseTagValue: false,
    parseAttributeValue: false,
    trimValues: false
  }).parse(value) as Xml
}

export function relationshipPath(base: string, target: unknown): string {
  if (typeof target !== 'string' || !target || /[\\?#]|^[a-z]+:|^\/\//i.test(target) || [...target].some((char) => char.charCodeAt(0) < 32))
    throw new Error('Invalid Office relationship')
  const path = posix.normalize(target.startsWith('/') ? target.slice(1) : posix.join(posix.dirname(base), target))
  if (path.startsWith('../') || path.startsWith('/')) throw new Error('Invalid Office relationship')
  return path
}

export interface TableRow {
  row: number
  cells: string[]
}
const mdCell = (value: string): string => normalizeExtracted(value).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>')
export function tableSegments(sheet: string, rows: TableRow[]): SegmentInput[] {
  const nonempty = rows.filter((r) => r.cells.some((c) => c.trim()))
  if (!nonempty.length) return []
  const width = Math.max(...nonempty.map((r) => r.cells.length)),
    [header, ...data] = nonempty
  const line = (cells: string[]) => `| ${Array.from({ length: width }, (_, i) => mdCell(cells[i] ?? '')).join(' | ')} |`
  const prefix = `## ${normalizeExtracted(sheet)}\n${line(header.cells)}\n${line(Array(width).fill('---'))}`
  const footer = `\n（共 ${data.length} 行数据）`
  const parts: SegmentInput[] = []
  let start = 0,
    batch: TableRow[] = []
  const render = (group: TableRow[]): string => `${prefix}${group.length ? '\n' + group.map((r) => line(r.cells)).join('\n') : ''}${footer}`
  const flush = (): void => {
    const locator = {
      sheet,
      dataStart: start,
      rowStart: batch[0]?.row ?? header.row,
      rowEnd: batch.at(-1)?.row ?? header.row,
      totalRows: data.length,
      value: `sheet=${sheet},rows=${batch[0]?.row ?? header.row}-${batch.at(-1)?.row ?? header.row}`
    }
    const text = render(batch)
    if (text.length > EMBED_MAX_CHARS.zh) {
      parts.push(
        ...chunkBlocks(
          [
            { type: 'heading', level: 1, text: sheet },
            { type: 'table', caption: `## ${sheet}`, header: header.cells, rows: batch.map((r) => r.cells) }
          ],
          { locatorOf: () => locator }
        )
      )
    } else parts.push({ kind: 'table', heading: normalizeExtracted(sheet).slice(0, 120), locator, text })
    start += batch.length
    batch = []
  }
  // 表格资料即使只有一行也保留表头与列关系；它不是 Word 中的签字版式表。
  for (const row of data) {
    if (
      batch.length &&
      ((batch.length >= 3 && render([...batch, row]).length > 700) || render([...batch, row]).length > EMBED_MAX_CHARS.zh)
    )
      flush()
    batch.push(row)
  }
  if (batch.length || !data.length) flush()
  return parts
}

/** One safe owner for ordered OOXML traversal and exact upstream part bytes. */
export function validateOfficeXml(value: string): void {
  if (value.length > MAX_XML || /<!DOCTYPE|<!ENTITY/i.test(value) || XMLValidator.validate(value) !== true)
    throw new Error('Unsupported XML document')
}
export interface OfficeElement {
  name: string
  attrs: Record<string, string>
  children: OfficeElement[]
  text: string
  path: (string | number)[]
}
export function orderedOfficeXml(value: string, native = false): OfficeElement[] {
  validateOfficeXml(value)
  const parsed = new XMLParser({
    preserveOrder: true,
    ignoreAttributes: false,
    parseTagValue: false,
    parseAttributeValue: false,
    trimValues: false
  }).parse(value) as Record<string, unknown>[]
  let count = 0
  const walk = (rows: Record<string, unknown>[], parent: (string | number)[]): OfficeElement[] =>
    rows.flatMap((row, index) => {
      if (native && (++count > 200_000 || parent.length > 128)) throw new Error('Office XML structure limit exceeded')
      const name = Object.keys(row).find((k) => k !== ':@')
      if (!name || name.startsWith('?')) return []
      const path = [...parent, name, index]
      if (name === '#text') return [{ name, attrs: {}, children: [], text: String(row[name]), path }]
      const children = walk(Array.isArray(row[name]) ? (row[name] as Record<string, unknown>[]) : [], path)
      return [{ name, attrs: (row[':@'] ?? {}) as Record<string, string>, children, text: children.map((c) => c.text).join(''), path }]
    })
  return walk(parsed, [])
}
export const officeLocalName = (node: OfficeElement): string => node.name.split(':').at(-1)!
export const officeAttr = (node: OfficeElement, name: string): string | undefined =>
  Object.entries(node.attrs).find(([key]) => key.replace(/^@_/, '').split(':').at(-1) === name)?.[1]
export const officeDescendants = (node: OfficeElement, name: string): OfficeElement[] =>
  node.children.flatMap((child) => [...(officeLocalName(child) === name ? [child] : []), ...officeDescendants(child, name)])
export interface OfficeSnapshot {
  zip: JSZip
  parts: Record<string, string>
  trees: Map<string, OfficeElement[]>
}
export async function officeSnapshot(bytes: Uint8Array, native = false): Promise<OfficeSnapshot> {
  const zip = await openOffice(bytes),
    parts: Record<string, string> = Object.create(null),
    trees = new Map<string, OfficeElement[]>()
  let total = 0
  for (const [path, entry] of Object.entries(zip.files)) {
    if (entry.dir || !/\.(?:xml|rels)$/i.test(path)) continue
    const data = await entry.async('uint8array')
    total += data.length
    if (native && total > 32 * 1024 * 1024) throw new Error('Office native XML artifact limit exceeded')
    // OOXML XML may be UTF-16; decode explicitly rather than replacing invalid UTF-8.
    const encoding = data[0] === 0xff && data[1] === 0xfe ? 'utf-16le' : data[0] === 0xfe && data[1] === 0xff ? 'utf-16be' : 'utf-8'
    const value = new TextDecoder(encoding, { fatal: true }).decode(data)
    const tree = orderedOfficeXml(value, native)
    if (path.endsWith('.rels')) {
      for (const root of tree)
        for (const rel of officeDescendants(root, 'Relationship')) {
          if (officeAttr(rel, 'TargetMode') === 'External') continue
          const base = path === '_rels/.rels' ? '_root' : path.replace(/_rels\//, '').replace(/\.rels$/, '')
          relationshipPath(base, officeAttr(rel, 'Target'))
        }
    }
    if (native) parts[path] = Buffer.from(data).toString('base64')
    trees.set(path, tree)
  }
  return { zip, parts, trees }
}
export function officeRelationships(snapshot: OfficeSnapshot, part: string): OfficeElement[] {
  const path = part === '' ? '_rels/.rels' : posix.join(posix.dirname(part), '_rels', posix.basename(part) + '.rels')
  return (snapshot.trees.get(path) ?? []).flatMap((root) => officeDescendants(root, 'Relationship'))
}
