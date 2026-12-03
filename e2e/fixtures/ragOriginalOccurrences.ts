import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import * as Y from 'yjs'
import { XMLParser } from 'fast-xml-parser'
import { sameSource, SourceIRSchema, type SourceIR } from '../../src/shared/ragCore'
import { readBoundSemanticOriginal, readIndependentOfficeOriginal, type SemanticOriginal } from './ragSemanticOriginal'

type Range = Pick<
  SourceIR['sourceMaps'][number],
  'canonicalStart' | 'canonicalEnd' | 'utf8Start' | 'utf8End' | 'utf16Start' | 'utf16End' | 'newlineNormalization'
>
type Occurrence = {
  key: string
  parent: string | null
  kind: SourceIR['nodes'][number]['kind']
  text: string | null | undefined
  view: 'original' | 'auxiliary' | 'machine'
  location: Record<string, unknown>
  range?: Range
  cell?: { address: string; formula: string | null; cachedValue: string | number | boolean | null | undefined; mergeRange: string | null }
}
type Check = { compared: number; matched: number; differing: { key: string; expectedHash: string; actualHash: string }[] }
export type OriginalOccurrenceVerification = {
  version: 'original-occurrences-v1'
  status: 'passed' | 'failed' | 'blocked' | 'invalidated'
  reasonCode: string
  scope: 'native-yjs-and-annotations' | 'xlsx-cell-occurrences' | 'unsupported'
  sourceKey: string
  originalHash: string | null
  dependencyHashes: { key: string; originalHash: string }[]
  candidateHash: string
  wholeSourceCoverage: 'unproved'
  identity: {
    expected: number | null
    actual: number | null
    missing: string[]
    extra: string[]
    duplicates: string[]
    orderMatches: boolean | null
    expectedSequenceHash: string | null
    actualSequenceHash: string | null
  }
  text: Check
  types: Check
  caches: Check
  ranges: Check
  originalUnavailableCaches: string[]
  unproved: string[]
  originalParts: { path: string; sha256: string }[]
}
const digest = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex')
// Closed support boundary: an arbitrary source element must not acquire a
// verified type merely because the parser's fallback is generic native.
const nativeElements = new Set([
  'paragraph',
  'heading',
  'blockquote',
  'codeBlock',
  'bulletList',
  'orderedList',
  'listItem',
  'taskList',
  'taskItem',
  'horizontalRule',
  'hardBreak',
  'image',
  'embed',
  'table',
  'tableRow',
  'tableCell',
  'tableHeader',
  'inlineMath',
  'blockMath',
  'cornellRow',
  'cornellCue',
  'cornellBody',
  'cornellSummary'
])
const xlsxCacheTypes = new Set(['n', 'b', 's', 'str', 'inlineStr'])
const identity = (value: unknown): string => {
  const stable = (item: unknown): unknown =>
    item === undefined
      ? { unproved: true }
      : Array.isArray(item)
        ? item.map(stable)
        : item !== null && typeof item === 'object'
          ? Object.fromEntries(
              Object.entries(item)
                .sort(([a], [b]) => a.localeCompare(b, 'en'))
                .map(([key, value]) => [key, stable(value)])
            )
          : item
  return JSON.stringify(stable(value))
}
const check = (): Check => ({ compared: 0, matched: 0, differing: [] })
function compare(target: Check, key: string, expected: unknown, actual: unknown) {
  target.compared++
  const a = identity(expected),
    b = identity(actual)
  if (a === b) target.matched++
  else target.differing.push({ key, expectedHash: digest(a), actualHash: digest(b) })
}
function originalFailure(reason: string): never {
  throw new Error(reason)
}
function rangeCounter() {
  let cp = 0,
    utf8 = 0,
    utf16 = 0,
    known = true
  return (text: string | null | undefined): Range | undefined => {
    if (text === undefined) {
      known = false
      return undefined
    }
    if (text === null || !known) return undefined
    const result = {
      canonicalStart: cp,
      canonicalEnd: cp + [...text].length,
      utf8Start: utf8,
      utf8End: utf8 + Buffer.byteLength(text),
      utf16Start: utf16,
      utf16End: utf16 + text.length,
      newlineNormalization: 'none' as const
    }
    cp = result.canonicalEnd
    utf8 = result.utf8End
    utf16 = result.utf16End
    return result
  }
}

/** Enumerates the captured Yjs owner directly, without the candidate parser or
 * its decoded JSON. Opaque embeds/images remain explicit unknown originals. */
async function nativeOriginal(source: SemanticOriginal, ir: SourceIR) {
  const read = await readBoundSemanticOriginal(source)
  if (read.status !== 'ready') return read
  if (source.kind !== 'native_note' || source.dependencies === undefined)
    return { status: 'blocked' as const, reasonCode: 'NATIVE_DEPENDENCY_INVENTORY_UNAVAILABLE' }
  if (
    source.dependencies.some((item) => item.kind !== 'annotations') ||
    source.dependencies.filter((item) => item.kind === 'annotations').length > 1
  )
    return { status: 'blocked' as const, reasonCode: 'NATIVE_DEPENDENCY_SCOPE_UNSUPPORTED' }
  const annotations: { id: string; targetType: string; targetId: string; body: string | null }[] = []
  for (const dependency of source.dependencies) {
    const original = await readBoundSemanticOriginal(dependency)
    if (original.status !== 'ready') return original
    try {
      const value: unknown = JSON.parse(original.bytes.toString('utf8'))
      if (!Array.isArray(value) || value.length > 100_000) originalFailure('NATIVE_ANNOTATION_ORIGINAL_INVALID')
      for (const item of value) {
        if (
          !item ||
          typeof item !== 'object' ||
          typeof item.id !== 'string' ||
          !item.id ||
          item.targetType !== 'note' ||
          item.targetId !== ir.rootRef.entityId ||
          (item.body !== null && typeof item.body !== 'string')
        )
          originalFailure('NATIVE_ANNOTATION_ORIGINAL_INVALID')
        annotations.push(item)
      }
      if (new Set(annotations.map((item) => item.id)).size !== annotations.length) originalFailure('NATIVE_ANNOTATION_IDENTITY_AMBIGUOUS')
    } catch {
      return { status: 'blocked' as const, reasonCode: 'NATIVE_ANNOTATION_ORIGINAL_INVALID' }
    }
  }
  const doc = new Y.Doc(),
    occurrences: Occurrence[] = [],
    unproved: string[] = [],
    nextRange = rangeCounter()
  try {
    Y.applyUpdate(doc, read.bytes)
    const fragment = doc.getXmlFragment('default'),
      counts = new Map<string, number>()
    let visited = 0
    const count = (node: Y.XmlElement | Y.XmlText, depth: number) => {
      if (++visited > 100_000 || depth > 128) originalFailure('INDEPENDENT_ORIGINAL_RESOURCE_LIMIT')
      if (node instanceof Y.XmlElement) {
        const id = node.getAttribute('id')
        if (typeof id === 'string' && id) counts.set(id, (counts.get(id) ?? 0) + 1)
        for (const child of node.toArray()) {
          if (!(child instanceof Y.XmlElement || child instanceof Y.XmlText)) originalFailure('NATIVE_ORIGINAL_NODE_UNSUPPORTED')
          count(child, depth + 1)
        }
      }
    }
    for (const node of fragment.toArray()) {
      if (!(node instanceof Y.XmlElement || node instanceof Y.XmlText)) originalFailure('NATIVE_ORIGINAL_NODE_UNSUPPORTED')
      count(node, 0)
    }
    const append = (
      key: string,
      parent: string | null,
      kind: Occurrence['kind'],
      text: Occurrence['text'],
      blockId?: string,
      validationStatus = 'verified',
      view: Occurrence['view'] = 'original'
    ) => {
      if (occurrences.length >= 100_000) originalFailure('INDEPENDENT_ORIGINAL_RESOURCE_LIMIT')
      occurrences.push({
        key: digest(key),
        parent: parent === null ? null : digest(parent),
        kind,
        text,
        view,
        location: { kind: 'native', recordId: digest(key), ...(blockId ? { blockId } : {}), precision: 'unit', validationStatus },
        range: nextRange(text)
      })
    }
    append('yjs:0', null, 'native', null)
    const walk = (node: Y.XmlElement | Y.XmlText, path: string, parent: string, inheritedBlock?: string) => {
      const key = 'yjs:' + path,
        type = node instanceof Y.XmlElement ? node.nodeName : 'text',
        id = node instanceof Y.XmlElement ? node.getAttribute('id') : undefined,
        unique = typeof id === 'string' && id && id.length <= 64 && counts.get(id) === 1 ? id : undefined,
        block = unique || inheritedBlock
      if (node instanceof Y.XmlElement && !nativeElements.has(type)) originalFailure('NATIVE_ORIGINAL_ELEMENT_UNSUPPORTED')
      let text: Occurrence['text'] = null
      if (node instanceof Y.XmlText) {
        const deltas: { insert?: unknown }[] = node.toDelta()
        if (deltas.some((item) => typeof item.insert !== 'string')) {
          unproved.push('NATIVE_TEXT_EMBED_UNVERIFIABLE:' + key)
          text = undefined
        } else text = deltas.map((item) => item.insert).join('')
      } else if (type === 'hardBreak') text = '\n'
      else if (type === 'inlineMath' || type === 'blockMath') text = String(node.getAttribute('latex') ?? '')
      else if (type === 'embed') {
        unproved.push('NATIVE_EMBED_TEXT_UNVERIFIABLE:' + key)
        text = undefined
      } else if (type === 'image') unproved.push('NATIVE_IMAGE_CONTENT_UNVERIFIABLE:' + key)
      const kind =
        type === 'image'
          ? 'image'
          : type === 'table'
            ? 'table'
            : type === 'tableRow'
              ? 'row'
              : ['tableCell', 'tableHeader'].includes(type)
                ? 'cell'
                : type === 'codeBlock'
                  ? 'code'
                  : type === 'paragraph'
                    ? 'paragraph'
                    : 'native'
      append(key, parent, kind, text, block, typeof id === 'string' && id && !unique ? 'unverified' : 'verified')
      if (node instanceof Y.XmlElement)
        node.toArray().forEach((child, index) => walk(child as Y.XmlElement | Y.XmlText, path + '.' + index, key, block))
    }
    fragment.toArray().forEach((node, index) => walk(node as Y.XmlElement | Y.XmlText, '0.' + index, 'yjs:0'))
    for (const item of annotations) append('annotation:' + item.id, 'yjs:0', 'native', item.body, undefined, 'verified', 'auxiliary')
    return {
      status: 'ready' as const,
      occurrences,
      unproved,
      originalUnavailableCaches: [] as string[],
      originalParts: [] as { path: string; sha256: string }[]
    }
  } catch (error) {
    return {
      status: 'blocked' as const,
      reasonCode: error instanceof Error && /^[A-Z0-9_]+$/.test(error.message) ? error.message : 'NATIVE_ORIGINAL_UNREADABLE'
    }
  } finally {
    doc.destroy()
  }
}

type Xml = { name: string; attrs: Record<string, string>; children: Xml[]; text: string }
const localName = (name: string) => name.split(':').at(-1)!
function xmlNodes(input: string): Xml[] {
  const parsed: unknown = new XMLParser({
    preserveOrder: true,
    ignoreAttributes: false,
    parseTagValue: false,
    parseAttributeValue: false,
    trimValues: false,
    processEntities: true
  }).parse(input)
  const convert = (values: unknown): Xml[] => {
    if (!Array.isArray(values)) originalFailure('INDEPENDENT_ORIGINAL_XML_INVALID')
    return values.flatMap((item: Record<string, unknown>) =>
      Object.entries(item).flatMap(([name, content]) => {
        if (name === ':@' || name.startsWith('?') || name === '#comment') return []
        if (name === '#text') return [{ name, attrs: {}, children: [], text: String(content) }]
        const attributes = Object.entries((item[':@'] ?? {}) as Record<string, unknown>).map(([key, value]) => [
          localName(key.replace(/^@_/, '')),
          String(value)
        ])
        if (new Set(attributes.map(([name]) => name)).size !== attributes.length)
          originalFailure('INDEPENDENT_ORIGINAL_XML_ATTRIBUTE_AMBIGUOUS')
        const attrs = Object.fromEntries(attributes)
        return [{ name: localName(name), attrs, children: convert(content), text: '' }]
      })
    )
  }
  return convert(parsed)
}
const descendants = (nodes: Xml[], name: string): Xml[] =>
  nodes.flatMap((node) => [...(node.name === name ? [node] : []), ...descendants(node.children, name)])
const child = (node: Xml, name: string) => node.children.find((item) => item.name === name)
const textContent = (node?: Xml): string =>
  !node || node.name === 'rPh' ? '' : node.name === '#text' ? node.text : node.children.map(textContent).join('')
function a1(address: string) {
  const match = /^([A-Z]+)([1-9]\d*)$/.exec(address)
  if (!match) return null
  const column = [...match[1]].reduce((sum, char) => sum * 26 + char.charCodeAt(0) - 64, 0),
    row = Number(match[2])
  return row <= 1_048_576 && column <= 16_384 ? { row, column } : null
}
function decimalIdentity(text: string): string | null {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text)
  if (!match || !(match[2] || match[3]) || text.length > 1500) return null
  let value = BigInt((match[2] || '0') + (match[3] || '')),
    exponent = BigInt(match[4] || '0') - BigInt(match[3]?.length || 0)
  if (!value) return '0'
  while (value % 10n === 0n) {
    value /= 10n
    exponent++
  }
  return (match[1] === '-' ? '-' : '') + value + 'e' + exponent
}
async function xlsxOriginal(source: SemanticOriginal) {
  const original = await readIndependentOfficeOriginal(source)
  if (original.status !== 'ready') return original
  try {
    const parts = new Map(original.parts.map((part) => [part.path, xmlNodes(part.text)])),
      workbook = parts.get('xl/workbook.xml'),
      rels = descendants(parts.get('xl/_rels/workbook.xml.rels') ?? [], 'Relationship'),
      sheets = descendants(workbook ?? [], 'sheet'),
      strings = descendants(parts.get('xl/sharedStrings.xml') ?? [], 'si').map(textContent),
      occurrences: Occurrence[] = [],
      unproved: string[] = [],
      originalUnavailableCaches: string[] = [],
      nextRange = rangeCounter(),
      sheetIds = sheets.map((sheet) => sheet.attrs.sheetId)
    if (!sheets.length || sheetIds.some((id) => !id || id.length > 64) || new Set(sheetIds).size !== sheets.length)
      originalFailure('XLSX_ORIGINAL_SHEET_IDENTITY_AMBIGUOUS')
    for (const sheet of sheets) {
      const matches = rels.filter((relation) => relation.attrs.Id === sheet.attrs.id)
      if (matches.length !== 1 || matches[0].attrs.TargetMode === 'External') originalFailure('XLSX_ORIGINAL_RELATIONSHIP_UNVERIFIABLE')
      const target = matches[0].attrs.Target
      if (!target || /^[a-z]+:|\\/i.test(target)) originalFailure('XLSX_ORIGINAL_RELATIONSHIP_UNVERIFIABLE')
      const part = target.startsWith('/') ? target.slice(1) : posix.normalize(posix.join('xl', target)),
        tree = parts.get(part)
      if (!part.startsWith('xl/') || !tree) originalFailure('XLSX_ORIGINAL_WORKSHEET_UNAVAILABLE')
      const allCells = descendants(tree, 'c'),
        rows = descendants(tree, 'row'),
        refs = allCells.map((cell) => cell.attrs.r),
        rowIds = rows.map((row) => row.attrs.r),
        merges = descendants(tree, 'mergeCell').map((merge) => merge.attrs.ref)
      if (refs.some((ref) => !ref || !a1(ref)) || new Set(refs).size !== refs.length || new Set(rowIds).size !== rowIds.length)
        originalFailure('XLSX_ORIGINAL_CELL_IDENTITY_AMBIGUOUS')
      let counted = 0,
        work = 0
      for (const row of rows)
        for (const cell of row.children.filter((node) => node.name === 'c')) {
          if (++counted > 100_000 || occurrences.length >= 100_000) originalFailure('INDEPENDENT_ORIGINAL_RESOURCE_LIMIT')
          if (['f', 'v', 'is'].some((name) => cell.children.filter((node) => node.name === name).length > 1))
            originalFailure('XLSX_ORIGINAL_CELL_CONTENT_AMBIGUOUS')
          const address = cell.attrs.r,
            point = a1(address)!,
            key = JSON.stringify([sheet.attrs.sheetId, address])
          if (String(point.row) !== row.attrs.r) originalFailure('XLSX_ORIGINAL_ROW_UNVERIFIABLE')
          const formula = child(cell, 'f'),
            value = child(cell, 'v'),
            inline = child(cell, 'is'),
            lexical = value ? textContent(value) : null,
            type = cell.attrs.t ?? 'n'
          // Shared/array and other attributed formulas require their own
          // semantics. Formula text and a cached value cannot prove them.
          if (formula && Object.keys(formula.attrs).length) originalFailure('XLSX_ORIGINAL_FORMULA_ATTRIBUTES_UNSUPPORTED')
          if (!xlsxCacheTypes.has(type)) originalFailure('XLSX_ORIGINAL_CELL_TYPE_UNSUPPORTED')
          let cached: string | number | boolean | null | undefined = null
          if (type === 'inlineStr') cached = inline ? textContent(inline) : null
          else if (type === 's' && lexical !== null && /^(0|[1-9]\d*)$/.test(lexical) && Number(lexical) < strings.length)
            cached = strings[Number(lexical)]
          else if (type === 'str' && lexical !== null) cached = lexical
          else if (type === 'b' && (lexical === '0' || lexical === '1')) cached = lexical === '1'
          else if (type === 'n' && lexical !== null) {
            const numeric = Number(lexical),
              exact = decimalIdentity(lexical)
            if (
              exact !== null &&
              Number.isFinite(numeric) &&
              (!Number.isInteger(numeric) || Number.isSafeInteger(numeric)) &&
              exact === decimalIdentity(String(numeric))
            )
              cached = numeric
            else {
              cached = undefined
              unproved.push('XLSX_ORIGINAL_NUMERIC_VALUE_UNVERIFIABLE:' + key)
            }
          } else if (value || inline) {
            cached = undefined
            unproved.push('XLSX_ORIGINAL_CACHE_TYPE_UNVERIFIABLE:' + key)
          }
          if (cached === null) originalUnavailableCaches.push(key)
          const containing: string[] = []
          for (const merge of merges) {
            if (++work > 4_000_000) originalFailure('INDEPENDENT_ORIGINAL_RESOURCE_LIMIT')
            const [begin, end = begin] = merge.split(':'),
              a = a1(begin),
              b = a1(end)
            if (!a || !b || a.row > b.row || a.column > b.column) originalFailure('XLSX_ORIGINAL_MERGE_UNVERIFIABLE')
            if (point.row >= a.row && point.row <= b.row && point.column >= a.column && point.column <= b.column) containing.push(merge)
          }
          if (containing.length > 1) originalFailure('XLSX_ORIGINAL_MERGE_UNVERIFIABLE')
          const text = cached === undefined ? undefined : cached === null ? null : String(cached)
          occurrences.push({
            key,
            parent: null,
            kind: 'cell',
            text,
            view: 'machine',
            range: nextRange(text),
            location: {
              kind: 'sheet',
              sheetId: sheet.attrs.sheetId,
              sheetName: sheet.attrs.name || '',
              region: address,
              rowStart: point.row,
              rowEnd: point.row,
              columnStart: point.column,
              columnEnd: point.column,
              precision: 'unit',
              validationStatus: 'verified'
            },
            cell: { address, formula: formula ? textContent(formula) : null, cachedValue: cached, mergeRange: containing[0] ?? null }
          })
        }
      if (counted !== allCells.length) originalFailure('XLSX_ORIGINAL_NON_GRID_CELLS_UNVERIFIABLE')
    }
    return {
      status: 'ready' as const,
      occurrences,
      unproved,
      originalUnavailableCaches,
      originalParts: original.parts.map(({ path, sha256 }) => ({ path, sha256 }))
    }
  } catch (error) {
    return {
      status: 'blocked' as const,
      reasonCode: error instanceof Error && /^[A-Z0-9_]+$/.test(error.message) ? error.message : 'XLSX_ORIGINAL_UNREADABLE'
    }
  }
}

/** Local scoped evidence only. A passed occurrence check cannot attest visuals,
 * business meaning, source-wide coverage, model inputs or human acceptance. */
export async function verifyOriginalOccurrences(source: SemanticOriginal, ir: SourceIR): Promise<OriginalOccurrenceVerification> {
  const scope =
      source.kind === 'native_note' ? 'native-yjs-and-annotations' : source.format === 'xlsx' ? 'xlsx-cell-occurrences' : 'unsupported',
    result: OriginalOccurrenceVerification = {
      version: 'original-occurrences-v1',
      status: 'blocked',
      reasonCode: 'INDEPENDENT_ORIGINAL_SCOPE_UNSUPPORTED',
      scope,
      sourceKey: source.key,
      originalHash: source.originalHash,
      dependencyHashes: (source.dependencies ?? []).map(({ key, originalHash }) => ({ key, originalHash })),
      candidateHash: digest(JSON.stringify(ir)),
      wholeSourceCoverage: 'unproved',
      identity: {
        expected: null,
        actual: null,
        missing: [],
        extra: [],
        duplicates: [],
        orderMatches: null,
        expectedSequenceHash: null,
        actualSequenceHash: null
      },
      text: check(),
      types: check(),
      caches: check(),
      ranges: check(),
      originalUnavailableCaches: [],
      unproved: [],
      originalParts: []
    }
  if (!SourceIRSchema.safeParse(ir).success) return { ...result, status: 'failed', reasonCode: 'CANDIDATE_IR_INVALID' }
  if (source.originalHash !== ir.snapshotHash) return { ...result, status: 'invalidated', reasonCode: 'ORIGINAL_HASH_CHANGED' }
  if (scope === 'unsupported') return result
  const read = scope === 'native-yjs-and-annotations' ? await nativeOriginal(source, ir) : await xlsxOriginal(source)
  if (read.status !== 'ready')
    return { ...result, status: read.reasonCode === 'ORIGINAL_HASH_CHANGED' ? 'invalidated' : 'blocked', reasonCode: read.reasonCode }
  result.unproved = read.unproved
  result.originalUnavailableCaches = read.originalUnavailableCaches
  result.originalParts = read.originalParts
  const nodes = [...ir.nodes].sort((a, b) => a.order - b.order),
    byId = new Map(nodes.map((node) => [node.id, node])),
    keyFor = (node: SourceIR['nodes'][number]): string => {
      if (scope === 'native-yjs-and-annotations')
        return node.nativeRefs.find((ref) => ref.location.kind === 'native')?.location.kind === 'native'
          ? (node.nativeRefs.find((ref) => ref.location.kind === 'native')!.location as { recordId: string }).recordId
          : 'unidentified:' + node.id
      const location = node.nativeRefs.find((ref) => ref.location.kind === 'sheet')?.location
      return location?.kind === 'sheet' ? JSON.stringify([location.sheetId, location.region]) : 'unidentified:' + node.id
    },
    expectedKeys = read.occurrences.map((item) => item.key),
    expectedIdentities = new Set(expectedKeys),
    actual = nodes.filter((node) => {
      if (scope !== 'native-yjs-and-annotations') return node.kind === 'cell' || node.cell !== undefined
      if (expectedIdentities.has(keyFor(node)) || node.nativeRefs.some((ref) => ref.view === 'original' || ref.view === 'auxiliary'))
        return true
      result.unproved.push('NATIVE_DERIVED_VIEW_OUTSIDE_ORIGINAL_SCOPE:' + node.id)
      return false
    }),
    actualKeys = actual.map(keyFor),
    actualByKey = new Map<string, typeof actual>(),
    mapsByUnit = new Map<string, SourceIR['sourceMaps']>(),
    counts = new Map<string, number>()
  for (const node of actual) {
    const key = keyFor(node)
    const group = actualByKey.get(key) ?? []
    group.push(node)
    actualByKey.set(key, group)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  for (const map of ir.sourceMaps) {
    const group = mapsByUnit.get(map.nativeSpan.unitId) ?? []
    group.push(map)
    mapsByUnit.set(map.nativeSpan.unitId, group)
  }
  const expectedSet = new Set(expectedKeys),
    actualSet = new Set(actualKeys)
  result.identity = {
    expected: expectedKeys.length,
    actual: actualKeys.length,
    missing: expectedKeys.filter((key) => !actualSet.has(key)),
    extra: actualKeys.filter((key) => !expectedSet.has(key)),
    duplicates: [...counts].filter(([, count]) => count > 1).map(([key]) => key),
    orderMatches: identity(expectedKeys) === identity(actualKeys),
    expectedSequenceHash: digest(identity(expectedKeys)),
    actualSequenceHash: digest(identity(actualKeys))
  }
  for (const expected of read.occurrences) {
    const found = actualByKey.get(expected.key)
    if (found?.length !== 1) continue
    const node = found[0],
      ref = node.nativeRefs.find((ref) =>
        scope === 'native-yjs-and-annotations' ? ref.location.kind === 'native' : ref.location.kind === 'sheet'
      )!,
      parent = node.parentId === null ? null : byId.get(node.parentId),
      actualParent = parent ? keyFor(parent) : null
    if (expected.text !== undefined) compare(result.text, expected.key, expected.text, node.text)
    compare(
      result.types,
      expected.key,
      { kind: expected.kind, view: expected.view, ...(scope === 'native-yjs-and-annotations' ? { parent: expected.parent } : {}) },
      { kind: node.kind, view: ref.view, ...(scope === 'native-yjs-and-annotations' ? { parent: actualParent } : {}) }
    )
    const { revisionId: _revision, ...location } = ref.location
    compare(result.ranges, expected.key, expected.location, location)
    if (
      node.nativeRefs.some(
        (item) => !sameSource(item.rootRef, ir.rootRef) || item.sourceSnapshotHash !== ir.snapshotHash || item.revisionId !== ref.revisionId
      )
    )
      compare(result.ranges, expected.key + ':binding', 'bound', 'foreign')
    if (expected.cell) {
      compare(
        result.types,
        expected.key + ':cache-type',
        expected.cell.cachedValue === undefined
          ? 'unproved'
          : expected.cell.cachedValue === null
            ? 'null'
            : typeof expected.cell.cachedValue,
        expected.cell.cachedValue === undefined ? 'unproved' : node.cell?.cachedValue === null ? 'null' : typeof node.cell?.cachedValue
      )
      compare(result.caches, expected.key + ':formula', expected.cell.formula, node.cell?.formula)
      if (expected.cell.cachedValue !== undefined)
        compare(result.caches, expected.key + ':value', expected.cell.cachedValue, node.cell?.cachedValue)
      compare(
        result.ranges,
        expected.key + ':cell',
        { address: expected.cell.address, mergeRange: expected.cell.mergeRange },
        { address: node.cell?.address, mergeRange: node.cell?.mergeRange }
      )
    }
    const maps = mapsByUnit.get(node.id) ?? []
    if (expected.range) {
      if (maps.length !== 1) compare(result.ranges, expected.key + ':source-map', 1, maps.length)
      else {
        const map = maps[0]
        compare(result.ranges, expected.key + ':source-map', expected.range, {
          canonicalStart: map.canonicalStart,
          canonicalEnd: map.canonicalEnd,
          utf8Start: map.utf8Start,
          utf8End: map.utf8End,
          utf16Start: map.utf16Start,
          utf16End: map.utf16End,
          newlineNormalization: map.newlineNormalization
        })
        const { revisionId: _mapRevision, ...mapLocation } = map.nativeSpan.location
        compare(
          result.ranges,
          expected.key + ':source-map-binding',
          {
            unitId: node.id,
            revisionId: ref.revisionId,
            locationRevisionId: ref.revisionId,
            view: expected.view,
            location: expected.location
          },
          {
            unitId: map.nativeSpan.unitId,
            revisionId: map.nativeSpan.revisionId,
            locationRevisionId: map.nativeSpan.location.revisionId,
            view: map.nativeSpan.view,
            location: mapLocation
          }
        )
      }
    } else if (expected.text === null && maps.length) compare(result.ranges, expected.key + ':source-map', 0, maps.length)
  }
  const mismatch =
    result.identity.missing.length ||
    result.identity.extra.length ||
    result.identity.duplicates.length ||
    !result.identity.orderMatches ||
    [result.text, result.types, result.caches, result.ranges].some((item) => item.differing.length)
  result.status = mismatch ? 'failed' : result.unproved.length ? 'blocked' : 'passed'
  result.reasonCode = mismatch
    ? 'ORIGINAL_OCCURRENCE_MISMATCH'
    : result.unproved.length
      ? 'ORIGINAL_OCCURRENCES_PARTLY_UNVERIFIABLE'
      : 'SCOPED_ORIGINAL_OCCURRENCES_VERIFIED'
  return result
}
