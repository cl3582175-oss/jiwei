import { elements, openOffice, readXml, relationshipPath, tableSegments, xmlText, type Xml, type TableRow } from './ooxml'
import type { SegmentInput } from '../segments'
import { readFile } from 'node:fs/promises'
import { nativeDecimal } from './nativeValue'
import { officeSnapshot, officeRelationships, officeDescendants, officeAttr, officeLocalName, type OfficeElement } from './ooxml'
import { spreadsheetAddress as address } from './ooxml'
import { tableParseResult, validateTableOptions } from './tableUnits'
import {
  createNativeArtifact,
  nativeParseResult,
  type NativeNode,
  type NativeLocation,
  type NativeParseOptions,
  type NativeParseResult
} from './nativeDocument'

function col(ref: unknown, fallback: number): number {
  const letters = typeof ref === 'string' ? /^[A-Z]+/i.exec(ref)?.[0] : null
  if (!letters) return fallback
  const n = [...letters.toUpperCase()].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1
  if (n >= 16384) throw new Error('Invalid spreadsheet column')
  return n
}

const child = (node: OfficeElement, name: string) => node.children.find((n) => officeLocalName(n) === name)
const literalString = (node: OfficeElement): string =>
  officeLocalName(node) === 'rPh' ? '' : officeLocalName(node) === 't' ? node.text : node.children.map(literalString).join('')
/** Native grid facts only. Table region/header semantics belong to the table-unit owner. */
async function nativeXlsx(bytes: Uint8Array, options: NativeParseOptions): Promise<NativeParseResult> {
  const snapshot = await officeSnapshot(bytes, true)
  const workbook = snapshot.trees.get('xl/workbook.xml')?.find((n) => officeLocalName(n) === 'workbook')
  if (!workbook) throw new Error('NATIVE_XLSX_WORKBOOK_MISSING')
  const relations = officeRelationships(snapshot, 'xl/workbook.xml')
  const relationIndex = new Map<string | undefined, OfficeElement[]>()
  for (const relation of relations) {
    const id = officeAttr(relation, 'Id')
    const matches = relationIndex.get(id) ?? []
    matches.push(relation)
    relationIndex.set(id, matches)
  }
  const strings = (snapshot.trees.get('xl/sharedStrings.xml') ?? []).flatMap((n) => officeDescendants(n, 'si')).map(literalString)
  const nodes: NativeNode[] = [
    {
      key: 'workbook',
      parent: null,
      kind: 'document',
      text: null,
      location: { kind: 'source', precision: 'source', validationStatus: 'verified' },
      issues: ['HEADER_SEMANTICS_UNKNOWN', 'DISPLAY_FORMAT_NOT_EVALUATED']
    }
  ]
  const sheets: unknown[] = []
  const sheetDefinitions = officeDescendants(workbook, 'sheet')
  const sheetCounts = new Map<string, number>()
  for (const sheet of sheetDefinitions) {
    const id = officeAttr(sheet, 'sheetId')
    if (id) sheetCounts.set(id, (sheetCounts.get(id) ?? 0) + 1)
  }
  for (const [sheetIndex, sheet] of sheetDefinitions.entries()) {
    const relationId = officeAttr(sheet, 'id'),
      matches = relationIndex.get(relationId) ?? []
    if (!relationId || matches.length !== 1 || officeAttr(matches[0], 'TargetMode') === 'External')
      throw new Error('NATIVE_XLSX_RELATIONSHIP_INVALID')
    const part = relationshipPath('xl/workbook.xml', officeAttr(matches[0], 'Target'))
    const worksheet = snapshot.trees.get(part)?.find((n) => officeLocalName(n) === 'worksheet')
    if (!worksheet) throw new Error('NATIVE_XLSX_WORKSHEET_MISSING')
    const sheetKey = `sheet:${sheetIndex}`,
      originalId = officeAttr(sheet, 'sheetId'),
      name = officeAttr(sheet, 'name') ?? ''
    const validId = !!originalId && originalId.length <= 64 && sheetCounts.get(originalId) === 1
    const sheetId = validId ? originalId! : sheetKey
    nodes.push({
      key: sheetKey,
      parent: 'workbook',
      kind: 'table',
      text: null,
      location: { kind: 'native', recordId: sheetKey, precision: 'unit', validationStatus: 'verified' },
      issues: validId ? [] : ['SHEET_IDENTITY_AMBIGUOUS']
    })
    const merges = officeDescendants(worksheet, 'mergeCell').map((n) => officeAttr(n, 'ref') ?? '')
    const mergeFacts = merges.map((ref) => {
      const [a, b = a] = ref.split(':')
      const syntax = /^[A-Z]+[1-9]\d*(?::[A-Z]+[1-9]\d*)?$/.test(ref)
      return { ref, start: syntax ? address(a) : null, end: syntax ? address(b) : null }
    })
    const invalidMerges = mergeFacts.some((m) => !m.start || !m.end || m.start.row > m.end.row || m.start.column > m.end.column)
    // Bound adversarial overlap work without discarding any native merge declaration.
    let mergeComparisons = 0
    const allCells = officeDescendants(worksheet, 'c'),
      counts = new Map<string, number>()
    for (const c of allCells) {
      const ref = officeAttr(c, 'r')
      if (ref) counts.set(ref, (counts.get(ref) ?? 0) + 1)
    }
    const rows = officeDescendants(worksheet, 'row'),
      rowCounts = new Map<string, number>()
    for (const row of rows) {
      const id = officeAttr(row, 'r')
      if (id) rowCounts.set(id, (rowCounts.get(id) ?? 0) + 1)
    }
    const rawRows: unknown[] = []
    for (const [rowIndex, row] of rows.entries()) {
      const rowId = officeAttr(row, 'r'),
        rowKey = `${sheetKey}:row:${rowIndex}`
      const validRow = !!rowId && /^[1-9]\d*$/.test(rowId) && Number(rowId) <= 1048576 && rowCounts.get(rowId) === 1
      nodes.push({
        key: rowKey,
        parent: sheetKey,
        kind: 'row',
        text: null,
        location: { kind: 'native', recordId: rowKey, precision: 'unit', validationStatus: 'verified' },
        issues: validRow ? [] : ['ROW_ADDRESS_UNVERIFIED']
      })
      const rawCells: unknown[] = []
      for (const [cellIndex, c] of row.children.filter((n) => officeLocalName(n) === 'c').entries()) {
        if (nodes.length >= 100_000) throw new Error('NATIVE_ARTIFACT_TOO_LARGE')
        const ref = officeAttr(c, 'r') ?? '',
          coordinates = address(ref),
          type = officeAttr(c, 't') ?? 'n'
        const f = child(c, 'f'),
          v = child(c, 'v'),
          inline = child(c, 'is'),
          lexical = v?.text ?? null
        const issues: string[] = []
        if (f && officeAttr(f, 't') === 'shared' && !f.text) issues.push('SHARED_FORMULA_REFERENCE_ONLY')
        let value: string | number | boolean | null = null,
          state = v ? 'present' : 'missing',
          display: string | null = null
        if (type === 'inlineStr') {
          value = inline ? literalString(inline) : null
          state = inline ? 'present' : 'missing'
          display = value
        } else if (type === 's' && lexical !== null && /^(0|[1-9]\d*)$/.test(lexical) && Number(lexical) < strings.length) {
          value = strings[Number(lexical)]
          display = value
        } else if (type === 'str' && lexical !== null) {
          value = lexical
          display = lexical
        } else if (type === 'b' && (lexical === '0' || lexical === '1')) value = lexical === '1'
        else if (
          type === 'n' &&
          lexical !== null &&
          lexical.trim() !== '' &&
          /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(lexical)
        ) {
          const number = nativeDecimal(lexical)
          if (number !== null) value = number
          else {
            state = 'unsafe'
            issues.push('CELL_NUMERIC_VALUE_UNSAFE')
          }
        } else if (type === 'e' || type === 'd') {
          value = lexical
          issues.push(type === 'e' ? 'CELL_ERROR_VALUE' : 'DATE_VALUE_NOT_INTERPRETED')
        } else {
          state = lexical === '' ? 'empty' : v ? 'unsupported' : 'missing'
          issues.push('CELL_CACHE_UNAVAILABLE')
        }
        if (value === null && !issues.includes('CELL_CACHE_UNAVAILABLE')) issues.push('CELL_CACHE_UNAVAILABLE')
        const validAddress = validId && validRow && coordinates && coordinates.row === Number(rowId) && counts.get(ref) === 1
        const location: NativeLocation = validAddress
          ? {
              kind: 'sheet',
              sheetId,
              sheetName: name,
              region: ref,
              rowStart: coordinates.row,
              rowEnd: coordinates.row,
              columnStart: coordinates.column,
              columnEnd: coordinates.column,
              precision: 'unit',
              validationStatus: 'verified'
            }
          : { kind: 'native', recordId: `${rowKey}:c:${cellIndex}`, precision: 'unit', validationStatus: 'verified' }
        if (!validAddress) issues.push('CELL_ADDRESS_UNVERIFIED')
        const containing: string[] = []
        let mergeLookupUnavailable = false
        if (coordinates)
          for (const m of mergeFacts) {
            if (++mergeComparisons > 4_000_000) {
              mergeLookupUnavailable = true
              break
            }
            if (
              m.start &&
              m.end &&
              coordinates.row >= m.start.row &&
              coordinates.row <= m.end.row &&
              coordinates.column >= m.start.column &&
              coordinates.column <= m.end.column
            )
              containing.push(m.ref)
            if (containing.length > 1) break
          }
        if (containing.length > 1 || invalidMerges) issues.push('MERGE_RANGE_AMBIGUOUS')
        if (mergeLookupUnavailable) issues.push('MERGE_LOOKUP_UNAVAILABLE')
        const mergeRange = !mergeLookupUnavailable && containing.length === 1 ? containing[0] : null
        nodes.push({
          key: `${rowKey}:c:${cellIndex}`,
          parent: rowKey,
          kind: 'cell',
          text: value === null ? null : String(value),
          location,
          issues,
          cell: {
            address: ref,
            formula: f?.text ?? null,
            cachedValue: value,
            cacheState: state as 'present' | 'missing' | 'empty' | 'unsafe' | 'unsupported',
            display,
            declaredUnit: null,
            mergeRange
          }
        })
        rawCells.push({
          address: ref,
          type,
          state,
          cachePresent: !!v,
          cacheLexical: lexical,
          formula: f ?? null,
          styleIndex: officeAttr(c, 's') ?? null,
          native: c
        })
      }
      rawRows.push({ address: rowId ?? null, nativePath: row.path, attributes: row.attrs, cells: rawCells })
    }
    const tables = officeRelationships(snapshot, part)
      .filter((r) => /\/table$/.test(officeAttr(r, 'Type') ?? ''))
      .map((r) => {
        if (officeAttr(r, 'TargetMode') === 'External') return { state: 'external-not-read' }
        const tablePart = relationshipPath(part, officeAttr(r, 'Target'))
        return {
          part: tablePart,
          declaredStructure: snapshot.trees.get(tablePart) ?? null,
          state: snapshot.trees.has(tablePart) ? 'native-declaration' : 'missing'
        }
      })
    sheets.push({ sheetId: originalId ?? null, name, order: sheetIndex, part, rows: rawRows, merges, tables, headerSemantics: 'unknown' })
  }
  return (options.tableStructure ? tableParseResult : nativeParseResult)(
    createNativeArtifact('xlsx', bytes, { name: 'jiwei-ooxml', version: 'native-v2' }, nodes, {
      parts: snapshot.parts,
      sheets,
      styles: snapshot.trees.get('xl/styles.xml') ?? null,
      workbook
    }),
    options
  )
}

export async function parseXlsx(path: string): Promise<SegmentInput[]>
export async function parseXlsx(path: string, options: NativeParseOptions): Promise<NativeParseResult>
export async function parseXlsx(path: string, options?: NativeParseOptions): Promise<SegmentInput[] | NativeParseResult> {
  if (options) {
    validateTableOptions(options)
    return nativeXlsx(await readFile(path), options)
  }
  const zip = await openOffice(path)
  const workbook = (await readXml(zip, 'xl/workbook.xml')).workbook as Xml | undefined
  if (!workbook) throw new Error('Invalid xlsx workbook')
  const sheets = elements((workbook.sheets as Xml | undefined)?.sheet)
  const relations = elements(((await readXml(zip, 'xl/_rels/workbook.xml.rels')).Relationships as Xml | undefined)?.Relationship)
  const targets = new Map(relations.filter((r) => r['@_TargetMode'] !== 'External').map((r) => [r['@_Id'], r['@_Target']]))
  const shared = elements(((await readXml(zip, 'xl/sharedStrings.xml')).sst as Xml | undefined)?.si).map(xmlText)
  const output: SegmentInput[] = []
  for (const sheet of sheets) {
    const target = targets.get(sheet['@_id'])
    if (!target) throw new Error('Missing worksheet relationship')
    const data = ((await readXml(zip, relationshipPath('xl/workbook.xml', target))).worksheet as Xml | undefined)?.sheetData as
      Xml | undefined
    const rows: TableRow[] = elements(data?.row).map((row, i) => {
      const cells: string[] = []
      elements(row.c).forEach((c, j) => {
        const value = xmlText(c.v),
          type = c['@_t']
        cells[col(c['@_r'], j)] =
          type === 's'
            ? (shared[Number(value)] ?? '')
            : type === 'inlineStr'
              ? xmlText(c.is)
              : type === 'b'
                ? value === '1'
                  ? 'TRUE'
                  : 'FALSE'
                : value
      })
      return { row: Number(row['@_r']) || i + 1, cells: Array.from({ length: cells.length }, (_, j) => cells[j] ?? '') }
    })
    output.push(...tableSegments(String(sheet['@_name'] ?? 'Sheet'), rows))
  }
  return output
}
