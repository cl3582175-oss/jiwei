import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import { posix } from 'node:path'
import { collectNativeCellFields } from '../../lib/nativeCellFields'
import { SemanticUnitSchema, SourceIRSchema, type SemanticUnit, type SourceIR, type SourceSpanRef } from '../../../shared/ragCore'
import {
  adaptNativeDocument,
  NativeIRContextSchema,
  readNativeArtifact,
  type NativeDocumentArtifact,
  type NativeIRContext,
  type NativeParseOptions,
  type NativeParseResult
} from './nativeDocument'
import {
  officeAttr,
  officeDescendants,
  officeLocalName,
  orderedOfficeXml,
  relationshipPath,
  spreadsheetRange,
  type OfficeElement,
  type SpreadsheetRange
} from './ooxml'

type Node = SourceIR['nodes'][number]
type Cell = { node: Node; row: number; column: number }
type Header = Cell & { bounds: SpreadsheetRange }
type Declaration = {
  bounds: SpreadsheetRange
  headerRows: number
  totalRows: number
  labels: Node[]
  ref: Node
  invalid: boolean
}
type Region = { cells: Cell[]; declaration?: Declaration }
const tableRawSchema = z.object({
  parts: z.record(z.string(), z.string()),
  sheets: z.array(z.object({ order: z.number().int().nonnegative(), part: z.string().min(1) })).max(20000)
})
const inside = (cell: Cell, range: SpreadsheetRange): boolean =>
  cell.row >= range.rowStart && cell.row <= range.rowEnd && cell.column >= range.columnStart && cell.column <= range.columnEnd
const overlaps = (a: SpreadsheetRange, b: SpreadsheetRange): boolean =>
  a.rowStart <= b.rowEnd && b.rowStart <= a.rowEnd && a.columnStart <= b.columnEnd && b.columnStart <= a.columnEnd
const numeric = (value: unknown): boolean =>
  typeof value === 'number' || (typeof value === 'string' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value.trim()))
const tableRelationshipTypes = new Set([
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/table',
  'http://purl.oclc.org/ooxml/officeDocument/relationships/table'
])
const uniqueAttributes = (node: OfficeElement, names: string[]): boolean =>
  names.every((name) => Object.keys(node.attrs).filter((key) => key.replace(/^@_/, '').split(':').at(-1) === name).length <= 1)
const literalUnits = (text: string): string[] => {
  // Only literal, recognized units in a header declaration; no dimensional or value inference.
  const recognized =
    /^(?:kg|g|mg|μg|t|mm|cm|m|km|mm²|cm²|m²|mm³|cm³|m³|L|mL|s|ms|min|h|°C|℃|%|％|元|万元|CNY|USD|Pa|kPa|MPa|N|kN|W|kW|MW|V|A|mA|Hz|kHz|MB|GB)$/
  return [...text.matchAll(/[（(]([^()（）]+)[）)]|(?:单位|unit)\s*[:：]\s*([^\s,;，；]+)/gi)]
    .map((match) => (match[1] ?? match[2]).trim())
    .filter((value) => recognized.test(value))
}

export function validateTableOptions(options: NativeParseOptions): void {
  if (options.tableStructure === undefined) return
  if (
    options.tableStructure !== true ||
    options.nativeArtifact !== true ||
    options.documentStructure !== undefined ||
    options.codeStructure !== undefined ||
    options.mediaStructure !== undefined
  )
    throw new Error('NATIVE_PROTOCOL_OPTIONS_INVALID')
  if (!options.sourceIRContext) throw new Error('NATIVE_TABLE_CONTEXT_REQUIRED')
  NativeIRContextSchema.parse(options.sourceIRContext)
}
export function tableParseResult(artifact: NativeDocumentArtifact, options: NativeParseOptions): NativeParseResult {
  validateTableOptions(options)
  if (!options.tableStructure || !options.sourceIRContext) throw new Error('NATIVE_TABLE_CONTEXT_REQUIRED')
  return { nativeArtifact: artifact, ...buildTableUnits(artifact, options.sourceIRContext) }
}

/** Full native rows/fields, never fixed text windows. This is representation, not a persistence or job authority. */
export function buildTableUnits(
  artifact: NativeDocumentArtifact,
  context: NativeIRContext
): { sourceIR: SourceIR; semanticUnits: SemanticUnit[] } {
  const payload = readNativeArtifact(artifact)
  if (!['xlsx', 'csv'].includes(payload.format) || payload.version !== 'native-input-v2') throw new Error('NATIVE_TABLE_FORMAT_REQUIRED')
  const ir = adaptNativeDocument(artifact, context),
    nativeNodes = [...ir.nodes]
  const byKey = new Map(payload.nodes.map((node, i) => [node.key, nativeNodes[i]]))
  const byId = new Map(nativeNodes.map((node) => [node.id, node]))
  const units: SemanticUnit[] = [],
    used = new Set<string>()
  const relationKeys = new WeakMap<SemanticUnit, Set<string>>()
  let work = 0
  const tick = (): void => {
    if (++work > 4_000_000) throw new Error('NATIVE_TABLE_STRUCTURE_LIMIT')
  }
  const issue = (code: string, nodes: Node[], severity: 'info' | 'warning' | 'error' = 'warning'): void => {
    const spans = nodes.flatMap((node) => node.nativeRefs)
    ir.issues.push({ code, spans, severity })
    if (severity !== 'info') ir.contentInventory.unknown.spans.push(...spans)
  }
  const unit = (kind: SemanticUnit['kind'], nodes: Node[], parent: string | null, id = uuidv7()): SemanticUnit => {
    const refs = nodes.flatMap((node) => node.nativeRefs)
    if (!refs.length) throw new Error('NATIVE_TABLE_EMPTY_UNIT')
    const result: SemanticUnit = {
      unitId: id,
      revisionId: context.revisionId,
      kind,
      nativeRefs: refs,
      orderedSpans: refs,
      parent,
      children: [],
      relations: [],
      basis: 'structure',
      manualConstraintRefs: [],
      enabled: true
    }
    units.push(result)
    for (const node of nodes) used.add(node.id)
    return result
  }
  const relate = (from: SemanticUnit, to: Node, type: 'requires_header' | 'requires_context', verified: boolean): void => {
    const keys = relationKeys.get(from) ?? new Set<string>(),
      key = `${type}:${to.id}`,
      source = from.nativeRefs.find((ref) => ref.unitId !== to.nativeRefs[0].unitId)
    if (from.unitId === to.id || keys.has(key) || !source) return
    keys.add(key)
    relationKeys.set(from, keys)
    from.relations.push({
      id: uuidv7(),
      from: source,
      to: to.nativeRefs[0],
      type,
      basis: 'parser',
      validationState: verified ? 'verified' : 'suggested',
      version: 1
    })
  }
  const addAttribute = (sheet: Node, part: string, element: OfficeElement, name: string): Node | undefined => {
    const matches = Object.entries(element.attrs).filter(([key]) => key.replace(/^@_/, '').split(':').at(-1) === name)
    if (!matches.length) return undefined
    if (matches.length !== 1) throw new Error('NATIVE_TABLE_ATTRIBUTE_AMBIGUOUS')
    const [attribute, value] = matches[0],
      path = [part, ...element.path, attribute.replace(/^@_/, '')]
    const span: SourceSpanRef = {
      rootRef: context.rootRef,
      sourceSnapshotHash: context.snapshotHash,
      revisionId: context.revisionId,
      unitId: uuidv7(),
      view: 'machine',
      location: {
        kind: 'field',
        fieldPath: path,
        start: 0,
        end: [...value].length,
        precision: 'unit',
        validationStatus: 'verified',
        revisionId: context.revisionId
      }
    }
    const node: Node = {
      id: span.unitId,
      parentId: sheet.id,
      order: ir.nodes.length,
      kind: 'field',
      nativeRefs: [span],
      text: value,
      field: { path, value }
    }
    const previous = ir.sourceMaps.at(-1)
    ir.sourceMaps.push({
      nativeSpan: span,
      canonicalStart: previous?.canonicalEnd ?? 0,
      canonicalEnd: (previous?.canonicalEnd ?? 0) + [...value].length,
      utf8Start: previous?.utf8End ?? 0,
      utf8End: (previous?.utf8End ?? 0) + Buffer.byteLength(value),
      utf16Start: previous?.utf16End ?? 0,
      utf16End: (previous?.utf16End ?? 0) + value.length,
      newlineNormalization: 'none'
    })
    ir.nodes.push(node)
    ir.contentInventory.represented.spans.push(span)
    return node
  }
  const raw = payload.format === 'xlsx' ? tableRawSchema.parse(payload.raw) : null
  const trees = new Map<string, OfficeElement[]>()
  const partTree = (path: string): OfficeElement[] | undefined => {
    if (trees.has(path)) return trees.get(path)
    const encoded = raw?.parts[path]
    if (encoded === undefined) return undefined
    const bytes = Buffer.from(encoded, 'base64')
    if (bytes.toString('base64') !== encoded) throw new Error('NATIVE_TABLE_PART_INVALID')
    const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8'
    const tree = orderedOfficeXml(new TextDecoder(encoding, { fatal: true }).decode(bytes), true)
    trees.set(path, tree)
    return tree
  }
  const declarations = (sheet: Node, index: number): { declarations: Declaration[]; merges: SpreadsheetRange[]; mergeSafe: boolean } => {
    if (!raw) return { declarations: [], merges: [], mergeSafe: true }
    const data = raw.sheets[index]
    if (!data || data.order !== index) throw new Error('NATIVE_TABLE_SHEET_IDENTITY_INVALID')
    const worksheet = partTree(data.part)?.find((node) => officeLocalName(node) === 'worksheet')
    if (!worksheet) throw new Error('NATIVE_TABLE_WORKSHEET_MISSING')
    const mergeGroups = worksheet.children.filter((node) => officeLocalName(node) === 'mergeCells'),
      mergeElements = mergeGroups.flatMap((group) => group.children.filter((node) => officeLocalName(node) === 'mergeCell')),
      mergeCount = mergeGroups.length === 1 ? officeAttr(mergeGroups[0], 'count') : undefined
    const mergeDeclarations = mergeElements.map((node) => spreadsheetRange(officeAttr(node, 'ref') ?? ''))
    const merges = mergeDeclarations.filter((range): range is SpreadsheetRange => range !== null)
    let mergeSafe =
      merges.length === mergeDeclarations.length &&
      mergeGroups.length <= 1 &&
      mergeElements.every((node) => uniqueAttributes(node, ['ref'])) &&
      mergeGroups.every((node) => uniqueAttributes(node, ['count'])) &&
      officeDescendants(worksheet, 'mergeCell').length === mergeElements.length &&
      (mergeCount === undefined || (/^\d+$/.test(mergeCount) && Number(mergeCount) === mergeElements.length))
    for (let i = 0; i < merges.length; i++)
      for (let j = i + 1; j < merges.length; j++) {
        tick()
        if (overlaps(merges[i], merges[j])) mergeSafe = false
      }
    if (!mergeSafe) issue('TABLE_MERGE_INVALID', [sheet], 'error')
    const relationshipPart = posix.join(posix.dirname(data.part), '_rels', posix.basename(data.part) + '.rels')
    const relationshipTree = partTree(relationshipPart),
      relationshipRoots = relationshipTree?.filter((node) => officeLocalName(node) === 'Relationships') ?? []
    const directRelationships =
      relationshipRoots.length === 1 ? relationshipRoots[0].children.filter((node) => officeLocalName(node) === 'Relationship') : []
    const relationshipOwned =
      relationshipRoots.length === 1 &&
      relationshipTree!.flatMap((node) => officeDescendants(node, 'Relationship')).length === directRelationships.length &&
      directRelationships.every((node) => uniqueAttributes(node, ['Id', 'Type', 'Target', 'TargetMode']))
    if (relationshipTree && !relationshipOwned) issue('TABLE_RELATIONSHIP_OWNERSHIP_INVALID', [sheet], 'error')
    const relationships = relationshipOwned ? directRelationships : []
    const referenceGroups = worksheet.children.filter((node) => officeLocalName(node) === 'tableParts'),
      directReferences = referenceGroups.flatMap((group) => group.children.filter((node) => officeLocalName(node) === 'tablePart')),
      referenceCount = referenceGroups.length === 1 ? officeAttr(referenceGroups[0], 'count') : undefined,
      referenceValid =
        referenceGroups.length <= 1 &&
        referenceGroups.every((node) => uniqueAttributes(node, ['count'])) &&
        directReferences.every((node) => uniqueAttributes(node, ['id'])) &&
        (referenceCount === undefined || (/^\d+$/.test(referenceCount) && Number(referenceCount) === directReferences.length)),
      references = referenceValid ? directReferences : [],
      referenced = new Set<string>(),
      result: Declaration[] = []
    if (!referenceValid) issue('TABLE_DECLARATION_INVALID', [sheet], 'error')
    const referenceCounts = new Map<string, number>(),
      relationshipIndex = new Map<string, OfficeElement[]>()
    for (const reference of references) {
      const id = officeAttr(reference, 'id')
      if (id) referenceCounts.set(id, (referenceCounts.get(id) ?? 0) + 1)
    }
    for (const relationship of relationships) {
      const id = officeAttr(relationship, 'Id') ?? '',
        group = relationshipIndex.get(id) ?? []
      group.push(relationship)
      relationshipIndex.set(id, group)
    }
    for (const reference of references) {
      const id = officeAttr(reference, 'id'),
        matches = relationshipIndex.get(id ?? '') ?? []
      if (
        !id ||
        referenceCounts.get(id) !== 1 ||
        matches.length !== 1 ||
        !tableRelationshipTypes.has(officeAttr(matches[0], 'Type') ?? '') ||
        (officeAttr(matches[0], 'TargetMode') !== undefined && !['Internal', 'External'].includes(officeAttr(matches[0], 'TargetMode')!))
      ) {
        issue('TABLE_DECLARATION_INVALID', [sheet], 'error')
        continue
      }
      referenced.add(id)
      if (officeAttr(matches[0], 'TargetMode') === 'External') {
        issue('TABLE_DECLARATION_EXTERNAL_NOT_READ', [sheet])
        continue
      }
      const part = relationshipPath(data.part, officeAttr(matches[0], 'Target')),
        tree = partTree(part)
      const table = tree?.filter((node) => officeLocalName(node) === 'table')
      if (!table || table.length !== 1) {
        issue('TABLE_DECLARATION_MISSING', [sheet], 'error')
        continue
      }
      const root = table[0],
        ref = addAttribute(sheet, part, root, 'ref')
      addAttribute(sheet, part, root, 'headerRowCount')
      addAttribute(sheet, part, root, 'totalsRowCount')
      const groups = root.children.filter((node) => officeLocalName(node) === 'tableColumns'),
        columns = groups.length === 1 ? groups[0].children.filter((node) => officeLocalName(node) === 'tableColumn') : [],
        labels = columns.flatMap((column) => {
          const label = addAttribute(sheet, part, column, 'name')
          return label ? [label] : []
        })
      const range = spreadsheetRange(officeAttr(root, 'ref') ?? ''),
        header = officeAttr(root, 'headerRowCount') ?? '1',
        total = officeAttr(root, 'totalsRowCount') ?? '0'
      const declaredCount = groups.length === 1 ? officeAttr(groups[0], 'count') : undefined
      const ids = columns.map((column) => officeAttr(column, 'id')),
        names = labels.map((node) => node.text)
      const valid =
        ref &&
        range &&
        groups.length === 1 &&
        uniqueAttributes(groups[0], ['count']) &&
        columns.every((node) => uniqueAttributes(node, ['id', 'name'])) &&
        /^\d+$/.test(header) &&
        /^\d+$/.test(total) &&
        Number.isSafeInteger(Number(header)) &&
        Number.isSafeInteger(Number(total)) &&
        Number(header) + Number(total) <= range.rowEnd - range.rowStart + 1 &&
        labels.length === range.columnEnd - range.columnStart + 1 &&
        labels.length === columns.length &&
        names.every((name) => !!name) &&
        new Set(names).size === names.length &&
        ids.every((id) => !!id && /^[1-9]\d*$/.test(id)) &&
        new Set(ids).size === ids.length &&
        (declaredCount === undefined || (/^\d+$/.test(declaredCount) && Number(declaredCount) === columns.length))
      if (!valid) {
        issue('TABLE_DECLARATION_INVALID', ref ? [ref] : [sheet], 'error')
        continue
      }
      result.push({ bounds: range, headerRows: Number(header), totalRows: Number(total), labels, ref, invalid: false })
    }
    if (
      relationships.some(
        (node) => tableRelationshipTypes.has(officeAttr(node, 'Type') ?? '') && !referenced.has(officeAttr(node, 'Id') ?? '')
      )
    )
      issue('TABLE_DECLARATION_UNATTACHED', [sheet])
    for (let i = 0; i < result.length; i++)
      for (let j = i + 1; j < result.length; j++) {
        tick()
        if (overlaps(result[i].bounds, result[j].bounds)) {
          result[i].invalid = result[j].invalid = true
          issue('TABLE_DECLARATION_OVERLAP', [result[i].ref, result[j].ref], 'error')
        }
      }
    return { declarations: result.filter((declaration) => !declaration.invalid), merges, mergeSafe }
  }

  const fallbackRegions = (cells: Cell[], merges: SpreadsheetRange[]): Region[] => {
    const parents = cells.map((_, index) => index),
      positions = new Map(cells.map((cell, index) => [`${cell.row}:${cell.column}`, index]))
    const find = (index: number): number => {
      while (parents[index] !== index) {
        parents[index] = parents[parents[index]]
        index = parents[index]
      }
      return index
    }
    const connect = (a: number, b: number): void => {
      parents[find(b)] = find(a)
    }
    for (const [i, cell] of cells.entries())
      for (const position of [`${cell.row}:${cell.column + 1}`, `${cell.row + 1}:${cell.column}`]) {
        const j = positions.get(position)
        if (j !== undefined) connect(i, j)
      }
    for (const merge of merges) {
      const anchor = positions.get(`${merge.rowStart}:${merge.columnStart}`)
      if (anchor === undefined) continue
      for (const [i, cell] of cells.entries()) {
        tick()
        if (
          cell.row >= merge.rowStart &&
          cell.row <= merge.rowEnd + 1 &&
          cell.column >= merge.columnStart &&
          cell.column <= merge.columnEnd
        )
          connect(anchor, i)
      }
    }
    const groups = new Map<number, Cell[]>()
    for (const [i, cell] of cells.entries()) {
      const root = find(i),
        group = groups.get(root) ?? []
      group.push(cell)
      groups.set(root, group)
    }
    return [...groups.values()].map((cells) => ({ cells }))
  }

  const processRegion = (region: Region, mergeSafe: boolean, allowInference: boolean): void => {
    const cells = region.cells.sort((a, b) => a.row - b.row || a.column - b.column),
      declaration = region.declaration
    const parent = unit(
      'table_region',
      cells.map((cell) => cell.node),
      null
    )
    parent.projectionRole = 'navigation'
    const rows = new Map<number, Cell[]>()
    for (const cell of cells) {
      const row = rows.get(cell.row) ?? []
      row.push(cell)
      rows.set(cell.row, row)
    }
    let headerEnd = declaration ? declaration.bounds.rowStart + declaration.headerRows - 1 : -1
    const allRows = [...rows.values()]
    if (
      !declaration &&
      allowInference &&
      allRows.length > 1 &&
      allRows[0].every(
        (cell) => typeof cell.node.cell?.cachedValue === 'string' && !!cell.node.text?.trim() && !numeric(cell.node.cell?.cachedValue)
      )
    ) {
      const firstData = allRows.findIndex((row) => row.some((cell) => numeric(cell.node.cell?.cachedValue)))
      const firstColumns = allRows[0].map((cell) => cell.column),
        dataColumns = new Set(allRows[firstData]?.map((cell) => cell.column))
      if (firstData > 0 && firstColumns.every((column) => dataColumns.has(column))) {
        headerEnd = allRows[firstData - 1][0].row
        issue(
          'TABLE_HEADER_INFERRED',
          allRows.slice(0, firstData).flatMap((row) => row.map((cell) => cell.node))
        )
      }
    }
    const verified = !!declaration && mergeSafe
    if (!declaration) issue('TABLE_REGION_INFERRED', [cells[0].node])
    const headers: Header[] = cells
      .filter((cell) => cell.row <= headerEnd)
      .map((cell) => {
        const merge = mergeSafe && cell.node.cell?.mergeRange ? spreadsheetRange(cell.node.cell.mergeRange) : null
        return { ...cell, bounds: merge ?? { rowStart: cell.row, rowEnd: cell.row, columnStart: cell.column, columnEnd: cell.column } }
      })
    let headerSafe = verified
    if (
      headers.some(
        (header) =>
          header.bounds.rowEnd > headerEnd ||
          (declaration &&
            (header.bounds.columnStart < declaration.bounds.columnStart || header.bounds.columnEnd > declaration.bounds.columnEnd))
      )
    ) {
      headerSafe = false
      issue(
        'TABLE_HEADER_MERGE_CROSSES_BODY',
        headers.map((header) => header.node)
      )
    }
    const headerColumns = new Map<number, Header[]>()
    const fieldUnits = new Map<string, SemanticUnit>()
    for (const header of headers) {
      fieldUnits.set(header.node.id, unit('field', [header.node], parent.unitId, header.node.id))
      if (header.row !== header.bounds.rowStart || header.column !== header.bounds.columnStart) continue
      for (let column = header.bounds.columnStart; column <= header.bounds.columnEnd; column++) {
        tick()
        const entries = headerColumns.get(column) ?? []
        entries.push(header)
        headerColumns.set(column, entries)
      }
    }
    const headerParents = new Map<string, Map<string, Header>>(),
      leaves = new Map<number, Header[]>()
    for (const [column, entries] of headerColumns) {
      let previous: Header[] = [],
        current: Header[] = []
      for (const header of entries) {
        tick()
        if (current.length && current[0].row !== header.row) {
          previous = current
          current = []
        }
        const ancestors = headerParents.get(header.node.id) ?? new Map<string, Header>()
        for (const ancestor of previous) {
          tick()
          ancestors.set(ancestor.node.id, ancestor)
        }
        headerParents.set(header.node.id, ancestors)
        current.push(header)
      }
      leaves.set(column, current)
    }
    const headerLiterals = new Map<string, Set<string>>()
    for (const header of headers) {
      const literals = new Set(literalUnits(header.node.text ?? ''))
      for (const ancestor of headerParents.get(header.node.id)?.values() ?? []) {
        relate(fieldUnits.get(header.node.id)!, ancestor.node, 'requires_header', headerSafe)
        for (const literal of headerLiterals.get(ancestor.node.id) ?? []) literals.add(literal)
      }
      headerLiterals.set(header.node.id, literals)
    }
    const columnLiterals = new Map<number, Set<string>>()
    const unitsForColumn = (column: number): Set<string> => {
      if (!columnLiterals.has(column)) {
        const label = declaration?.labels[column - declaration.bounds.columnStart]
        const literals = new Set(label ? literalUnits(label.text ?? '') : [])
        for (const header of leaves.get(column) ?? []) for (const literal of headerLiterals.get(header.node.id) ?? []) literals.add(literal)
        columnLiterals.set(column, literals)
      }
      return columnLiterals.get(column)!
    }
    const bodyMerges = new Map<string, { cell: Cell; bounds: SpreadsheetRange; field: SemanticUnit; safe: boolean }>()
    const rowContexts = new Map<number, { cell: Cell; safe: boolean }[]>()
    if (mergeSafe)
      for (const cell of cells) {
        const bounds = cell.row > headerEnd && cell.node.cell?.mergeRange ? spreadsheetRange(cell.node.cell.mergeRange) : null
        if (!bounds || cell.row !== bounds.rowStart || cell.column !== bounds.columnStart) continue
        const safe =
          !declaration ||
          (bounds.rowStart >= declaration.bounds.rowStart &&
            bounds.rowEnd <= declaration.bounds.rowEnd &&
            bounds.columnStart >= declaration.bounds.columnStart &&
            bounds.columnEnd <= declaration.bounds.columnEnd)
        if (!safe) issue('TABLE_BODY_MERGE_CROSSES_REGION', [cell.node])
        const field = unit('field', [cell.node], parent.unitId, cell.node.id)
        bodyMerges.set(cell.node.id, { cell, bounds, field, safe })
        // Only observed rows get context; do not expand a large rectangle into invented cells or records.
        for (const row of rows.keys()) {
          tick()
          if (row < bounds.rowStart || row > bounds.rowEnd) continue
          const contexts = rowContexts.get(row) ?? []
          contexts.push({ cell, safe })
          rowContexts.set(row, contexts)
        }
      }
    for (const label of declaration?.labels ?? []) if (!used.has(label.id)) unit('field', [label], parent.unitId, label.id)
    if (
      declaration &&
      cells.length <
        (declaration.bounds.rowEnd - declaration.bounds.rowStart + 1) * (declaration.bounds.columnEnd - declaration.bounds.columnStart + 1)
    )
      issue('TABLE_DECLARED_RANGE_HAS_UNMATERIALIZED_CELLS', [declaration.ref])
    for (const [rowNumber, row] of rows) {
      if (rowNumber <= headerEnd) continue
      const total = declaration && rowNumber > declaration.bounds.rowEnd - declaration.totalRows
      const record = unit(
        total ? 'native_block' : 'record',
        row.map((cell) => cell.node),
        parent.unitId
      )
      if (total)
        issue(
          'TABLE_TOTALS_ROW_CONTEXT',
          row.map((cell) => cell.node),
          'info'
        )
      for (const anchor of rowContexts.get(rowNumber) ?? []) relate(record, anchor.cell.node, 'requires_context', headerSafe && anchor.safe)
      for (const cell of row) {
        const merge = bodyMerges.get(cell.node.id),
          first = merge?.bounds.columnStart ?? cell.column,
          last = merge?.bounds.columnEnd ?? cell.column
        const literals = new Set<string>()
        let mappingSafe = headerSafe && (merge?.safe ?? true),
          everyColumnHasUnit = true
        for (let column = first; column <= last; column++) {
          tick()
          const leaf = leaves.get(column) ?? [],
            columnSafe = headerSafe && (merge?.safe ?? true) && leaf.length <= 1
          for (const header of leaf) {
            relate(record, header.node, 'requires_header', columnSafe)
            if (merge) relate(merge.field, header.node, 'requires_header', columnSafe)
          }
          const label = declaration?.labels[column - declaration.bounds.columnStart]
          if (label) {
            relate(record, label, 'requires_context', verified && (merge?.safe ?? true))
            if (merge) relate(merge.field, label, 'requires_context', verified && merge.safe)
          }
          if (declaration && declaration.headerRows > 0 && leaf.length === 0) issue('TABLE_HEADER_MAPPING_UNKNOWN', [cell.node])
          if (leaf.length > 1) mappingSafe = false
          const columnUnits = unitsForColumn(column)
          if (columnUnits.size !== 1) everyColumnHasUnit = false
          for (const literal of columnUnits) literals.add(literal)
        }
        if (!mappingSafe) continue
        if (literals.size > 1) issue('TABLE_UNIT_CONFLICT', [cell.node])
        else if (last > first && !everyColumnHasUnit) issue('TABLE_MERGED_UNIT_UNRESOLVED', [cell.node])
        else if (literals.size === 1 && cell.node.cell) {
          const metadata = cell.node.cell
          const rawCellUnit =
            metadata.unitProvenance?.rawCellUnit === undefined ? metadata.declaredUnit : metadata.unitProvenance.rawCellUnit
          metadata.unitProvenance = { origin: 'table_column', rawCellUnit }
          metadata.declaredUnit = [...literals][0]
        }
      }
    }
  }

  const sheets = payload.format === 'csv' ? [byKey.get('csv')!] : (raw?.sheets ?? []).map((_, index) => byKey.get(`sheet:${index}`)!)
  if (sheets.some((sheet) => !sheet)) throw new Error('NATIVE_TABLE_SHEET_IDENTITY_INVALID')
  const sheetMembers = new Map<string, Node[]>()
  for (const node of nativeNodes)
    if (node.cell) {
      const sheetId = payload.format === 'csv' ? sheets[0].id : node.parentId && byId.get(node.parentId)?.parentId
      if (!sheetId) throw new Error('NATIVE_TABLE_CELL_PARENT_INVALID')
      const group = sheetMembers.get(sheetId) ?? []
      group.push(node)
      sheetMembers.set(sheetId, group)
    }
  const ambiguousMergeIds = new Set(
    ir.issues
      .filter((item) => ['MERGE_RANGE_AMBIGUOUS', 'MERGE_LOOKUP_UNAVAILABLE'].includes(item.code))
      .flatMap((item) => item.spans.map((span) => span.unitId))
  )
  const inference = !ir.issues.some((item) => item.code === 'DELIMITER_AMBIGUOUS')
  for (const [index, sheet] of sheets.entries()) {
    const members = sheetMembers.get(sheet.id) ?? []
    const cells = members.flatMap((node): Cell[] => {
      const location = node.nativeRefs[0].location
      return location.kind === 'sheet' && location.validationStatus === 'verified'
        ? [{ node, row: location.rowStart, column: location.columnStart }]
        : []
    })
    const facts = declarations(sheet, index)
    let mergeSafe = facts.mergeSafe && !members.some((node) => ambiguousMergeIds.has(node.id))
    for (const merge of facts.merges)
      for (const cell of cells) {
        tick()
        if (
          inside(cell, merge) &&
          (cell.row !== merge.rowStart || cell.column !== merge.columnStart) &&
          (cell.node.cell?.cachedValue !== null || cell.node.cell?.formula !== null)
        ) {
          mergeSafe = false
          issue('TABLE_MERGE_CONTENT_AMBIGUOUS', [cell.node])
        }
      }
    const assigned = new Set<string>(),
      regions: Region[] = []
    for (const declaration of facts.declarations) {
      const selected = cells.filter((cell) => {
        tick()
        return inside(cell, declaration.bounds)
      })
      if (!selected.length) {
        issue('TABLE_DECLARED_RANGE_UNAVAILABLE', [declaration.ref])
        continue
      }
      regions.push({ cells: selected, declaration })
      for (const cell of selected) assigned.add(cell.node.id)
    }
    regions.push(
      ...fallbackRegions(
        cells.filter((cell) => !assigned.has(cell.node.id)),
        mergeSafe ? facts.merges : []
      )
    )
    for (const region of regions) processRegion(region, mergeSafe, inference)
  }
  // Unlocated cells, empty native rows and declaration attributes remain reachable evidence.
  for (const node of ir.nodes)
    if (!used.has(node.id) && (node.cell || node.field || node.kind === 'row'))
      unit(node.field ? 'field' : 'native_block', [node], null, node.id)
  if (!units.length && ir.nodes.length) unit('native_block', [ir.nodes[0]], null, ir.nodes[0].id)
  const unavailable = ir.nodes.filter(
    (node) => node.cell?.formula !== undefined && node.cell.formula !== null && node.cell.cachedValue === null
  )
  const unavailableIds = new Set(unavailable.map((node) => node.id))
  ir.contentInventory.unavailable.spans.push(...unavailable.flatMap((node) => node.nativeRefs))
  ir.contentInventory.represented.spans = ir.contentInventory.represented.spans.filter((span) => !unavailableIds.has(span.unitId))
  ir.contentInventory.unavailable.reasonCode = 'FORMULA_VALUE_UNAVAILABLE_NO_EVALUATION'
  ir.contentInventory.basis =
    'All native cells and declared XML attributes; sourceMaps concatenate unnormalized decoded leaf and attribute values, not original file byte offsets; business, visual and whole-source coverage unmeasured'
  ir.capabilities.parse = { status: 'partial', reasonCode: 'TABLE_STRUCTURE_ONLY_WHOLE_SOURCE_COVERAGE_UNMEASURED' }
  const unitIds = new Map(units.map((item) => [item.unitId, item]))
  // Unit fields bind the final table semantics (including declared units), not
  // an early copy taken before header/merge validation finished.
  for (const item of units) {
    const fields = collectNativeCellFields(ir, item.orderedSpans, byId)
    if (fields.length) item.nativeCellFields = fields
  }
  for (const item of units) if (item.parent) unitIds.get(item.parent)!.children.push(item.unitId)
  return { sourceIR: SourceIRSchema.parse(ir), semanticUnits: units.map((item) => SemanticUnitSchema.parse(item)) }
}
