import { createHash } from 'node:crypto'
import { SourceSpanRefSchema, type SourceSpanRef } from '../../src/shared/ragCore'
import type { SelectedSearchEvidence } from '../../src/shared/types'

type CsvCell = {
  region: string
  row: number
  value: string
  rawUtf16Start: number
  rawUtf16End: number
  canonicalStart: number
  canonicalEnd: number
  nonemptyIndex: number
}
export interface IndependentCsvMapping {
  assembly: 'ordered_csv_cell_values_lf'
  delimiter: string
  originalParts: string[]
  mappedCells: { region: string; rawUtf16Start: number; rawUtf16End: number }[]
}

/** Independent lexical reader: retain every occurrence, quote escape and line
 * ending; never convert cells to numbers or keyed business objects. */
export function readIndependentCsvOriginal(text: string) {
  const counts = new Map([
    [',', 0],
    [';', 0],
    ['\t', 0]
  ])
  let quoted = false
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (char === '"') {
      if (quoted && text[index + 1] === '"') index++
      else quoted = !quoted
    } else if (!quoted && /[\r\n]/.test(char)) break
    else if (!quoted && counts.has(char)) counts.set(char, counts.get(char)! + 1)
  }
  const ranked = [...counts].sort((left, right) => right[1] - left[1])
  if (!ranked[0][1] || ranked[0][1] === ranked[1][1]) return null
  const delimiter = ranked[0][0],
    cells = new Map<string, CsvCell>(),
    rows = new Map<number, CsvCell[]>(),
    nonempty: CsvCell[] = [],
    columnName = (column: number) => {
      let label = ''
      while (column) {
        column--
        label = String.fromCharCode(65 + (column % 26)) + label
        column = Math.floor(column / 26)
      }
      return label
    }
  let cursor = 0,
    row = 1,
    column = 1,
    canonical = 0
  while (true) {
    const start = cursor
    let value = ''
    if (text[cursor] === '"') {
      cursor++
      let closed = false
      while (cursor < text.length) {
        const char = text[cursor++]
        if (char !== '"') value += char
        else if (text[cursor] === '"') {
          value += '"'
          cursor++
        } else {
          closed = true
          break
        }
      }
      if (!closed) return null
    } else {
      while (cursor < text.length && text[cursor] !== delimiter && !/[\r\n]/.test(text[cursor])) {
        if (text[cursor] === '"') return null
        value += text[cursor++]
      }
    }
    if (cursor < text.length && text[cursor] !== delimiter && !/[\r\n]/.test(text[cursor])) return null
    const cell: CsvCell = {
      region: columnName(column) + row,
      row,
      value,
      rawUtf16Start: start,
      rawUtf16End: cursor,
      canonicalStart: canonical,
      canonicalEnd: canonical + [...value].length,
      nonemptyIndex: value ? nonempty.length : -1
    }
    canonical = cell.canonicalEnd
    cells.set(cell.region, cell)
    if (cells.size > 90_000) return null
    const group = rows.get(row) ?? []
    group.push(cell)
    rows.set(row, group)
    if (value) nonempty.push(cell)
    if (cursor === text.length) break
    if (text[cursor] === delimiter) {
      cursor++
      column++
      continue
    }
    cursor += text[cursor] === '\r' && text[cursor + 1] === '\n' ? 2 : 1
    if (cursor === text.length) break
    row++
    column = 1
  }
  const completeRows = new Set([...rows].filter(([, cells]) => cells.every((cell) => cell.value !== '')).map(([row]) => row))
  return { delimiter, cells, rows, completeRows }
}

/** Plain-text CSV projections insert one LF between nonempty native leaves.
 * Require complete consecutive rows for an assembly; a singleton must retain
 * the actual cell unit identity. No unmapped reference may be discarded. */
export function mapIndependentCsvCitation(
  original: NonNullable<ReturnType<typeof readIndependentCsvOriginal>>,
  refs: readonly SourceSpanRef[],
  selected: Partial<Pick<SelectedSearchEvidence, 'unitId' | 'unitKind' | 'textView' | 'fieldSelection'>>
): IndependentCsvMapping | null {
  if (
    !refs.length ||
    refs.length > 90_000 ||
    selected.unitKind !== 'semantic_unit' ||
    !selected.unitId ||
    (selected.textView !== undefined && selected.textView !== 'plain_text') ||
    selected.fieldSelection !== undefined
  )
    return null
  const mapped: CsvCell[] = [],
    units = new Set<string>(),
    regions = new Set<string>(),
    names = new Set<string>()
  for (const ref of refs) {
    const parsed = SourceSpanRefSchema.safeParse(ref)
    if (!parsed.success) return null
    const location = parsed.data.location
    if (
      location.kind !== 'sheet' ||
      ref.view !== 'machine' ||
      location.validationStatus !== 'verified' ||
      !['unit', 'exact'].includes(location.precision) ||
      location.sheetId !== 'csv-record-grid' ||
      !location.sheetName ||
      location.tableId !== undefined ||
      location.rowStart !== location.rowEnd ||
      location.columnStart !== location.columnEnd ||
      units.has(ref.unitId) ||
      regions.has(location.region)
    )
      return null
    const cell = original.cells.get(location.region)
    if (
      !cell?.value ||
      cell.row !== location.rowStart ||
      (ref.textRange &&
        (ref.textRange.start !== cell.canonicalStart ||
          ref.textRange.end !== cell.canonicalEnd ||
          ref.textRange.rangeHash !== createHash('sha256').update(cell.value).digest('hex')))
    )
      return null
    mapped.push(cell)
    units.add(ref.unitId)
    regions.add(location.region)
    // This is a captured display label; the frozen archive may rename a file.
    // Source identity comes from the independently hash-bound root, not its name.
    names.add(location.sheetName)
  }
  if (names.size !== 1) return null
  if (refs.length === 1) {
    if (selected.unitId !== refs[0].unitId) return null
  } else if (
    units.has(selected.unitId) ||
    mapped.some(
      (cell, index) =>
        !original.completeRows.has(cell.row) ||
        cell.nonemptyIndex !== mapped[0].nonemptyIndex + index ||
        (index > 0 && cell.row > mapped[index - 1].row + 1)
    ) ||
    original.rows.get(mapped[0].row)?.[0] !== mapped[0] ||
    original.rows.get(mapped.at(-1)!.row)?.at(-1) !== mapped.at(-1)
  )
    return null
  return {
    assembly: 'ordered_csv_cell_values_lf',
    delimiter: original.delimiter,
    originalParts: mapped.map((cell) => cell.value),
    mappedCells: mapped.map(({ region, rawUtf16Start, rawUtf16End }) => ({ region, rawUtf16Start, rawUtf16End }))
  }
}
