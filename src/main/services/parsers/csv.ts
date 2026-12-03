import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import type { SegmentInput } from '../segments'
import { tableSegments } from './ooxml'
import { createNativeArtifact, nativeParseResult, type NativeNode, type NativeParseOptions, type NativeParseResult } from './nativeDocument'
import { nativeText } from './nativeText'
import { decodeSourceText } from '@shared/sourceText'
import { tableParseResult, validateTableOptions } from './tableUnits'

export function decodeText(bytes: Uint8Array): string {
  try {
    return decodeSourceText(bytes, { allowUtf16: true }).text
  } catch {
    throw new Error('无法解码文件，请另存为 UTF-8 CSV / Cannot decode file; save as UTF-8')
  }
}

function separator(raw: string) {
  let quoted = false
  const counts = new Map([
    [',', 0],
    [';', 0],
    ['\t', 0]
  ])
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]
    if (c === '"') {
      if (quoted && raw[i + 1] === '"') i++
      else quoted = !quoted
    } else if (!quoted && /[\r\n]/.test(c)) break
    else if (!quoted && counts.has(c)) counts.set(c, counts.get(c)! + 1)
  }
  const ranked = [...counts].sort((a, b) => b[1] - a[1])
  return { value: ranked[0][0], counts: Object.fromEntries(counts), ambiguous: ranked[0][1] === ranked[1][1] }
}

function scanCsv(raw: string, native = false) {
  const dialect = separator(raw),
    sep = dialect.value,
    rows: string[][] = []
  let row: string[] = [],
    cell = '',
    quoted = false,
    closed = false,
    fieldCount = 0,
    fieldStart = 0,
    recordStart = 0,
    cursor = 0,
    wasQuoted = false
  const records: { start: number; end: number; fields: { start: number; end: number; quoted: boolean; value: string }[] }[] = []
  let fields: { start: number; end: number; quoted: boolean; value: string }[] = []
  const field = (): void => {
    if (native && ++fieldCount > 90_000) throw new Error('NATIVE_CSV_FIELD_LIMIT')
    if (native) fields.push({ start: fieldStart, end: cursor, quoted: wasQuoted, value: cell })
    fieldStart = cursor + 1
    wasQuoted = false
    row.push(cell)
    cell = ''
    closed = false
  }
  const record = (): void => {
    field()
    rows.push(row)
    if (native) records.push({ start: recordStart, end: cursor, fields })
    fields = []
    row = []
  }
  for (let i = 0; i < raw.length; i++) {
    cursor = i
    const c = raw[i]
    if (quoted) {
      if (c === '"') {
        if (raw[i + 1] === '"') {
          cell += '"'
          i++
        } else {
          quoted = false
          closed = true
        }
      } else cell += c
    } else if (c === sep) field()
    else if (c === '\n' || c === '\r') {
      record()
      if (c === '\r' && raw[i + 1] === '\n') i++
      recordStart = fieldStart = i + 1
    } else if (c === '"' && !cell && !closed) {
      quoted = true
      wasQuoted = true
    } else {
      if (closed || c === '"') throw new Error('Invalid CSV quoting')
      cell += c
    }
  }
  if (quoted) throw new Error('CSV 引号未闭合 / Unclosed CSV quote')
  cursor = raw.length
  if (cell || row.length || closed) record()
  return { rows, records, dialect }
}

export function csvRows(raw: string): string[][] {
  return scanCsv(raw).rows
}
export async function parseCsv(path: string, name?: string): Promise<SegmentInput[]>
export async function parseCsv(path: string, name: string | undefined, options: NativeParseOptions): Promise<NativeParseResult>
export async function parseCsv(
  path: string,
  name = basename(path),
  options?: NativeParseOptions
): Promise<SegmentInput[] | NativeParseResult> {
  if (options) {
    validateTableOptions(options)
    const bytes = await readFile(path),
      decoded = nativeText(bytes, { allowUtf16: true }),
      scanned = scanCsv(decoded.text, true)
    const nodes: NativeNode[] = [
      {
        key: 'csv',
        parent: null,
        kind: 'table',
        text: null,
        location: { kind: 'source', precision: 'source', validationStatus: 'verified' },
        issues: [
          'CSV_RECORD_GRID',
          'HEADER_SEMANTICS_UNKNOWN',
          ...(scanned.dialect.ambiguous ? ['DELIMITER_AMBIGUOUS'] : []),
          ...(!decoded.metadata.bomBytes ? ['ENCODING_DETECTED_NOT_DECLARED'] : [])
        ]
      }
    ]
    const columnName = (column: number): string => {
      let name = ''
      while (column) {
        column--
        name = String.fromCharCode(65 + (column % 26)) + name
        column = Math.floor(column / 26)
      }
      return name
    }
    const records = scanned.records.map((record, i) => {
      const rowKey = `record:${i}`
      nodes.push({
        key: rowKey,
        parent: 'csv',
        kind: 'row',
        text: null,
        location: { kind: 'native', recordId: rowKey, precision: 'unit', validationStatus: 'verified' },
        issues: []
      })
      const fields = record.fields.map((field, j) => {
        const address = `${columnName(j + 1)}${i + 1}`
        nodes.push({
          key: `${rowKey}:field:${j}`,
          parent: rowKey,
          kind: 'cell',
          text: field.value,
          location: {
            kind: 'sheet',
            sheetId: 'csv-record-grid',
            sheetName: name,
            region: address,
            rowStart: i + 1,
            rowEnd: i + 1,
            columnStart: j + 1,
            columnEnd: j + 1,
            precision: 'unit',
            validationStatus: 'verified'
          },
          cell: { address, formula: null, cachedValue: field.value, display: field.value, declaredUnit: null, mergeRange: null },
          issues: []
        })
        return { ...field, range: decoded.range(field.start, field.end), state: field.value === '' ? 'empty' : 'present' }
      })
      return { ...record, fields, range: decoded.range(record.start, record.end) }
    })
    return (options.tableStructure ? tableParseResult : nativeParseResult)(
      createNativeArtifact('csv', bytes, { name: 'jiwei-csv', version: 'native-v2' }, nodes, {
        ...decoded.metadata,
        text: decoded.text,
        dialect: scanned.dialect,
        gridBasis: 'CSV_RECORD_GRID',
        header: 'unknown',
        records
      }),
      options
    )
  }
  const rows = csvRows(decodeText(await readFile(path)))
  return tableSegments(
    name,
    rows.map((cells, i) => ({ row: i + 1, cells }))
  )
}
