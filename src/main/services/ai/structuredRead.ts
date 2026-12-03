import { tableUnitContext } from '../../lib/nativeCellFields'
import { z } from 'zod'
import { a1Bounds, type SourceRef, type SourceLocation } from '@shared/ragCore'
import { payloadHash } from '../../db/derivedPayloads'
import { assertOwnedReadSession, type RequestReadSession } from './requestReadSession'
import { readEvidenceText, sliceEvidenceText, evidenceCoverage, type EvidenceTextUnit, type EvidenceTextView } from './evidenceReader'
import { isRequiredReadRelation } from './requiredReadRelations'
import { originalContentCoverage } from '../sourceIntegrity'
import { freeze } from './representationEncoding'

const ownedAggregates = new WeakMap<object, RequestReadSession>()
export function assertAggregateEvidence(result: AggregateEvidence, session: RequestReadSession): void {
  assertOwnedReadSession(session)
  if (ownedAggregates.get(result) !== session) throw new Error('UNOWNED_AGGREGATE_EVIDENCE')
}
export type AggregateEvidence = ReturnType<typeof aggregateEvidence>

const path = z
  .array(z.union([z.string().max(256), z.number().int().nonnegative()]))
  .min(1)
  .max(100)
const scalar = z.union([z.string().min(1).max(2000), z.number().finite(), z.boolean()])
const sheetIdentity = z.string().max(256)
const namedSheet = { sheetName: sheetIdentity.min(1), sheetId: sheetIdentity.optional() }
const identifiedSheet = { sheetName: sheetIdentity.optional(), sheetId: sheetIdentity.min(1) }
const sheetRange = {
  kind: z.literal('sheet'),
  region: z
    .string()
    .max(80)
    .refine((value) => a1Bounds(value) !== null)
}
const sheetKey = {
  kind: z.literal('key'),
  column: z
    .string()
    .regex(/^[A-Z]+$/)
    .max(8),
  value: scalar
}
// These alternatives must be visible in the actual model-facing JSON Schema.
// A refinement alone enforces a requirement only after the model calls a tool.
export const EvidenceSelectionSchema = z.union([
  z.strictObject({ kind: z.literal('all') }),
  z.strictObject({ kind: z.literal('units'), ids: z.array(z.string().min(1).max(256)).min(1).max(1000) }),
  z
    .strictObject({ kind: z.literal('page'), from: z.number().int().positive(), to: z.number().int().positive() })
    .refine((v) => v.from <= v.to),
  z.strictObject({ ...sheetRange, ...namedSheet }),
  z.strictObject({ ...sheetRange, ...identifiedSheet }),
  z
    .strictObject({
      kind: z.literal('code'),
      fileIdentity: z.string().max(512).optional(),
      fromLine: z.number().int().positive(),
      toLine: z.number().int().positive()
    })
    .refine((v) => v.fromLine <= v.toLine),
  z.strictObject({ kind: z.literal('field'), path }),
  z
    .strictObject({ kind: z.literal('slide'), from: z.number().int().positive(), to: z.number().int().positive() })
    .refine((v) => v.from <= v.to),
  z
    .strictObject({ kind: z.literal('media'), fromMs: z.number().finite().nonnegative(), toMs: z.number().finite().nonnegative() })
    .refine((v) => v.fromMs < v.toMs),
  z.strictObject({ kind: z.literal('key'), fieldPath: path, value: scalar }),
  z.strictObject({ ...sheetKey, ...namedSheet }),
  z.strictObject({ ...sheetKey, ...identifiedSheet })
])
export type EvidenceSelection = z.infer<typeof EvidenceSelectionSchema>
export const EvidenceAggregateSchema = z.union([
  z.strictObject({
    operation: z.enum(['sum', 'average', 'min', 'max']),
    countBy: z.enum(['cells', 'rows', 'records']).optional()
  }),
  z.strictObject({ operation: z.literal('count'), countBy: z.enum(['cells', 'rows', 'records']) })
])
export type EvidenceAggregate = z.infer<typeof EvidenceAggregateSchema>

const samePath = (a: readonly (string | number)[], b: readonly (string | number)[]) =>
  a.length === b.length && a.every((v, i) => v === b[i])
const prefix = (a: readonly (string | number)[], b: readonly (string | number)[]) => a.length >= b.length && b.every((v, i) => a[i] === v)
const overlap = (a: { rowStart: number; rowEnd: number; columnStart: number; columnEnd: number }, b: typeof a) =>
  a.rowStart <= b.rowEnd && b.rowStart <= a.rowEnd && a.columnStart <= b.columnEnd && b.columnStart <= a.columnEnd
const sheetMatches = (location: Extract<SourceLocation, { kind: 'sheet' }>, selection: { sheetName?: string; sheetId?: string }) =>
  (!selection.sheetName || location.sheetName === selection.sheetName) && (!selection.sheetId || location.sheetId === selection.sheetId)
function nativeMatches(unit: EvidenceTextUnit, select: EvidenceSelection): boolean {
  if (select.kind === 'all') return true
  if (select.kind === 'units')
    return select.ids.some(
      (id) =>
        id === unit.identity.id ||
        id === unit.nativeId ||
        unit.nativeRefs.some(
          (ref) =>
            ('segmentId' in ref.location && ref.location.segmentId === id) ||
            ('blockId' in ref.location && ref.location.blockId === id) ||
            (ref.location.kind === 'native' && ref.location.recordId === id)
        )
    )
  if (select.kind === 'key') return false
  if (select.kind === 'field')
    return (
      (unit.fields ?? []).some((field) => prefix(field.path, select.path)) ||
      unit.nativeRefs.some((ref) => ref.location.kind === 'field' && prefix(ref.location.fieldPath, select.path))
    )
  if (select.kind === 'page' && !unit.nativeRefs.length) {
    const page = /^page=(\d+)/.exec(String(unit.locator.value ?? ''))?.[1]
    return !!page && Number(page) <= select.to && Number(unit.locator.pageEnd ?? page) >= select.from
  }
  return unit.nativeRefs.some(({ location }) => {
    if (select.kind === 'page')
      return location.kind === 'page' && location.page <= select.to && (location.pageEnd ?? location.page) >= select.from
    if (select.kind === 'sheet')
      return location.kind === 'sheet' && sheetMatches(location, select) && overlap(location, a1Bounds(select.region)!)
    if (select.kind === 'code')
      return (
        location.kind === 'code' &&
        (!select.fileIdentity || location.fileIdentity === select.fileIdentity) &&
        location.lineStart <= select.toLine &&
        location.lineEnd >= select.fromLine
      )
    if (select.kind === 'slide') return location.kind === 'slide' && location.slide >= select.from && location.slide <= select.to
    return select.kind === 'media' && location.kind === 'media' && location.startMs < select.toMs && location.endMs > select.fromMs
  })
}
function primaryUnits(view: EvidenceTextView, select: EvidenceSelection): EvidenceTextUnit[] {
  // A declared navigation parent's spans describe its descendants, not a
  // request to disclose all of them for any overlapping native range. Explicit
  // all/unit reads retain their existing ability to select that parent.
  const units =
    select.kind === 'all' || select.kind === 'units' ? view.units : view.units.filter((unit) => unit.projectionRole !== 'navigation')
  if (select.kind !== 'key') return units.filter((unit) => nativeMatches(unit, select))
  if ('fieldPath' in select) {
    const records = units.flatMap((unit) =>
      (unit.fields ?? [])
        .filter((field) => field.valueReadable && samePath(field.path, select.fieldPath) && field.value === select.value)
        .map((field) => field.path.slice(0, -1))
    )
    return units.filter((unit) => (unit.fields ?? []).some((field) => records.some((record) => prefix(field.path, record))))
  }
  const column = a1Bounds(select.column + '1')!.columnStart
  const rows = new Set(
    units.flatMap((unit) =>
      (unit.cells ?? []).flatMap((cell) =>
        cell.valueReadable && cell.cachedValue === select.value
          ? cell.nativeRefs.flatMap((ref) =>
              ref.location.kind === 'sheet' &&
              sheetMatches(ref.location, select) &&
              ref.location.columnStart === column &&
              ref.location.columnEnd === column &&
              ref.location.rowStart === ref.location.rowEnd
                ? [JSON.stringify([ref.location.sheetId, ref.location.rowStart])]
                : []
            )
          : []
      )
    )
  )
  return units.filter((unit) =>
    unit.nativeRefs.some(
      (ref) =>
        ref.location.kind === 'sheet' &&
        sheetMatches(ref.location, select) &&
        ref.location.rowStart === ref.location.rowEnd &&
        rows.has(JSON.stringify([ref.location.sheetId, ref.location.rowStart]))
    )
  )
}
function selection(session: RequestReadSession, root: SourceRef, raw: EvidenceSelection) {
  const select = EvidenceSelectionSchema.parse(raw),
    view = readEvidenceText(session, root),
    primary = primaryUnits(view, select)
  const primaryIds = new Set(primary.map((unit) => unit.identity.id)),
    byNative = new Map<string, EvidenceTextUnit[]>()
  for (const unit of view.units) {
    // A required native header/context endpoint must resolve to its actual
    // content owner, not a navigation ancestor containing that endpoint and
    // every other row. An already explicit all/unit navigation read can still
    // satisfy its own endpoints without inventing missing content.
    if (unit.projectionRole === 'navigation' && !primaryIds.has(unit.identity.id)) continue
    for (const ref of unit.nativeRefs) {
      const members = byNative.get(ref.unitId) ?? []
      members.push(unit)
      byNative.set(ref.unitId, members)
    }
  }
  const chosen = new Map(primary.map((unit) => [unit.identity.id, unit])),
    queue = [...primary],
    missing = new Set<string>()
  let work = 0
  for (let i = 0; i < queue.length; i++)
    for (const relation of queue[i].relations ?? []) {
      if (++work > 1_000_000) throw new Error('STRUCTURED_READ_LIMIT')
      if (
        !isRequiredReadRelation(relation.type) ||
        !(
          (relation.basis === 'parser' && relation.validationState === 'verified') ||
          (relation.basis === 'human' && relation.validationState === 'confirmed')
        )
      )
        continue
      const targets = byNative.get(relation.to.unitId)
      if (!targets?.length) {
        missing.add(relation.id)
        continue
      }
      const endpoint = relation.to
      const full = targets.some((unit) => unit.fullNativeRefs?.some((ref) => ref.unitId === endpoint.unitId && ref.view === endpoint.view))
      if (!full) {
        let covered = endpoint.textRange?.start ?? 0
        const ranges = targets
          .flatMap((unit) =>
            unit.nativeRefs
              .filter((ref) => ref.unitId === endpoint.unitId && ref.view === endpoint.view)
              .flatMap((ref) => (ref.textRange ? [ref.textRange] : []))
          )
          .sort((a, b) => a.start - b.start)
        for (const range of ranges) {
          if (range.start > covered) break
          covered = Math.max(covered, range.end)
        }
        if (!endpoint.textRange || covered < endpoint.textRange.end) missing.add(relation.id)
      }
      for (const unit of targets)
        if (!chosen.has(unit.identity.id)) {
          chosen.set(unit.identity.id, unit)
          queue.push(unit)
        }
    }
  const units = view.units.filter((unit) => chosen.has(unit.identity.id))
  const selectionKey = payloadHash(
    JSON.stringify({ requestId: session.requestId, root, binding: view.binding, select, units: units.map((unit) => unit.identity) })
  )
  assertOwnedReadSession(session)
  return { view, select, primary, primaryIds, units, missingRequiredRelations: missing.size, selectionKey }
}

export function evidenceReadState(
  view: EvidenceTextView,
  units = view.units,
  options: { complete?: boolean; full?: boolean; missing?: number } = {}
) {
  const readable = units.filter((unit) => unit.text !== null),
    unavailable = units.length - readable.length
  const complete = (options.complete ?? true) && units.length > 0 && unavailable === 0 && !options.missing
  const original = originalContentCoverage(view)
  const inventoryComplete = view.coverage.kind === 'durable_manifest' ? original.complete : !view.coverage.native.pending
  const full = complete && (options.full ?? units.length === view.units.length) && view.excludedUnitCount === 0 && inventoryComplete
  return {
    mode: !readable.length ? ('unread' as const) : full ? ('full' as const) : ('selective' as const),
    completeness: complete
      ? full && view.coverage.kind === 'durable_manifest'
        ? ('known_content_complete' as const)
        : ('extracted_text_complete' as const)
      : !readable.length
        ? ('unknown' as const)
        : ('partial' as const),
    scope: 'selected_input' as const,
    complete,
    totalUnits: view.units.length,
    selectedUnits: units.length,
    unreadUnits: unavailable,
    missingRequiredRelations: options.missing ?? 0,
    reasonCodes: original.reasonCodes,
    sourceCoverage: evidenceCoverage(view)
  }
}

export function sourceDeliveryForModel(
  mode: ReturnType<typeof evidenceReadState>['mode'] | 'preview',
  completeness: ReturnType<typeof evidenceReadState>['completeness'] | 'preview',
  reasonCodes: readonly string[]
) {
  return {
    mode: mode === 'full' ? 'full_selected_text' : mode,
    originalTextCoverage: mode === 'full' && completeness === 'known_content_complete' ? 'complete' : 'unverified',
    reasonCodes
  }
}

export interface StructuredReadCursor {
  from: number
  charOffset: number
  selectionKey: string
  requestId: string
  select: EvidenceSelection
}
/** Navigation metadata only: no range is returned or certified as read. The
 * actual all-unit selection owns its cursor digest and dense unit positions. */
export function createStructuredReadStart(session: RequestReadSession, root: SourceRef): StructuredReadCursor {
  assertOwnedReadSession(session)
  const selected = selection(session, root, { kind: 'all' })
  return { from: 0, charOffset: 0, selectionKey: selected.selectionKey, requestId: session.requestId, select: selected.select }
}
function codeRanges(unit: EvidenceTextUnit, select: Extract<EvidenceSelection, { kind: 'code' }>) {
  if (!unit.codeParts || unit.text === null) return null
  const ranges: { start: number; end: number }[] = []
  for (const part of unit.codeParts) {
    if (select.fileIdentity && part.fileIdentity !== select.fileIdentity) continue
    let start = part.start,
      line = part.fromLine
    while (start < part.end && line <= select.toLine) {
      const newline = unit.text.indexOf('\n', start),
        end = newline < 0 || newline >= part.end ? part.end : newline + 1
      if (line >= select.fromLine) {
        const previous = ranges.at(-1)
        if (previous?.end === start) previous.end = end
        else ranges.push({ start, end })
      }
      start = end
      line++
    }
  }
  return ranges
}
export function readStructuredEvidence(
  session: RequestReadSession,
  root: SourceRef,
  input: {
    select?: EvidenceSelection
    from?: number
    charOffset?: number
    count?: number
    charLimit?: number
    selectionKey?: string
    requestId?: string
  }
) {
  assertOwnedReadSession(session)
  const selected = selection(session, root, input.select ?? { kind: 'all' })
  if ((input.selectionKey || input.requestId) && (input.selectionKey !== selected.selectionKey || input.requestId !== session.requestId))
    throw new Error('STALE_READ_CURSOR')
  const from = input.from ?? 0,
    charOffset = input.charOffset ?? 0,
    count = input.count ?? 1000,
    limit = input.charLimit ?? 12000
  if (
    ![from, charOffset, count, limit].every(Number.isSafeInteger) ||
    from < 0 ||
    charOffset < 0 ||
    count < 1 ||
    count > 1000 ||
    limit < 1 ||
    limit > 64000
  )
    throw new Error('INVALID_READ_RANGE')
  const parts: { unit: EvidenceTextUnit; text: string | null; start: number; end: number; role: 'primary' | 'required_context' }[] = []
  const ranges = selected.units.flatMap((unit) => {
    if (selected.select.kind !== 'code' || !selected.primaryIds.has(unit.identity.id))
      return [{ unit, start: 0, end: unit.text?.length ?? 0 }]
    const native = codeRanges(unit, selected.select)
    return native === null ? [{ unit: { ...unit, text: null }, start: 0, end: 0 }] : native.map((range) => ({ unit, ...range }))
  })
  let remaining = limit,
    next: StructuredReadCursor | null = null
  if (from > ranges.length || (from === ranges.length && charOffset)) throw new Error('INVALID_READ_RANGE')
  for (let i = from; i < Math.min(ranges.length, from + count); i++) {
    const range = ranges[i],
      unit = range.unit,
      start = range.start + (i === from ? charOffset : 0)
    if (start > range.end) throw new Error('INVALID_READ_RANGE')
    const slice =
      unit.text === null
        ? { text: null, end: 0 }
        : start === range.end
          ? { text: '', end: start }
          : sliceEvidenceText(unit.text, start, Math.min(remaining, range.end - start))
    parts.push({
      unit,
      text: slice.text,
      start,
      end: slice.end,
      role: selected.primaryIds.has(unit.identity.id) ? 'primary' : 'required_context'
    })
    remaining -= slice.end - start
    const partial = slice.text !== null && slice.end < range.end
    const following = partial
      ? { from: i, charOffset: slice.end - range.start }
      : i + 1 < ranges.length
        ? { from: i + 1, charOffset: 0 }
        : null
    next = following ? { ...following, selectionKey: selected.selectionKey, requestId: session.requestId, select: selected.select } : null
    if (partial || remaining <= 0) break
  }
  const state = evidenceReadState(
    selected.view,
    parts.map((part) => part.unit),
    {
      full: selected.select.kind === 'all',
      complete: from === 0 && charOffset === 0 && next === null && parts.length === ranges.length,
      missing: selected.missingRequiredRelations
    }
  )
  assertOwnedReadSession(session)
  return {
    ...selected,
    parts,
    next,
    state: {
      ...state,
      reasonCodes: [
        ...state.reasonCodes,
        ...(selected.select.kind === 'code' && parts.some((part) => part.text === null) ? ['NATIVE_CODE_RANGE_UNAVAILABLE'] : [])
      ]
    }
  }
}

/** Typed caches remain metadata, not evaluated formula results or positional
 * guesses. Only whole returned units may disclose their already scoped fields;
 * clipped pages/values remain explicitly incomplete. */
export function nativeCellReadFacts(read: ReturnType<typeof readStructuredEvidence>, charLimit = 12000) {
  if (!read.parts.some((part) => part.unit.cells?.length)) return null
  type Cell = NonNullable<EvidenceTextUnit['cells']>[number]
  const selected = new Map<string, Cell>(),
    reasons = new Set<string>()
  if (read.missingRequiredRelations) reasons.add('REQUIRED_CONTEXT_UNAVAILABLE')
  let work = 0
  scan: for (const part of read.parts) {
    if (part.text === null || part.start !== 0 || part.end !== part.unit.text?.length) {
      if (part.unit.cells?.length) reasons.add('CELL_FIELDS_OUTSIDE_RETURNED_TEXT_PAGE')
      continue
    }
    for (const cell of part.unit.cells ?? []) {
      if (++work > 1_000_000) {
        reasons.add('NATIVE_METADATA_LIMIT')
        break scan
      }
      if (
        part.role !== 'required_context' &&
        read.select.kind !== 'key' &&
        !cell.nativeRefs.some((ref) => nativeMatches({ ...part.unit, nativeRefs: [ref] }, read.select))
      )
        continue
      const before = selected.get(cell.nodeId)
      if (!before || (!before.valueReadable && cell.valueReadable) || (!before.metadataReadable && cell.metadataReadable))
        selected.set(cell.nodeId, cell)
    }
  }
  const cells: {
    address: string
    cachedValue: Cell['cachedValue']
    formula: string | null
    cacheState: 'available' | 'missing' | 'not_readable'
    display: string | null
    unitContext: ReturnType<typeof tableUnitContext>
    mergeRange: string | null
    nativeRefs: Cell['nativeRefs']
  }[] = []
  let remaining = Math.max(0, charLimit - read.parts.reduce((length, part) => length + (part.text?.length ?? 0), 0)) - 160
  for (const cell of selected.values()) {
    const metadataReadable = cell.metadataReadable ?? cell.valueReadable,
      fact = {
        address: cell.address,
        cachedValue: cell.valueReadable ? cell.cachedValue : null,
        formula: metadataReadable ? cell.formula : null,
        cacheState: !metadataReadable
          ? ('not_readable' as const)
          : cell.cachedValue === null
            ? ('missing' as const)
            : cell.valueReadable
              ? ('available' as const)
              : ('not_readable' as const),
        display: metadataReadable ? cell.display : null,
        // A declared unit can be copied from a required header. Without that
        // header's effective membership it must not disclose excluded text.
        unitContext: metadataReadable && !read.missingRequiredRelations ? tableUnitContext(cell) : null,
        mergeRange: metadataReadable ? cell.mergeRange : null,
        nativeRefs: cell.nativeRefs
      },
      cost = JSON.stringify(fact).length + 1
    if (cells.length >= 1000 || cost > remaining) {
      reasons.add('NATIVE_METADATA_CHAR_BUDGET')
      continue
    }
    if (!metadataReadable) reasons.add('CELL_NATIVE_FIELDS_NOT_READABLE')
    remaining -= cost
    cells.push(fact)
  }
  return {
    scope: 'selected_returned_units',
    formulaEvaluation: 'not_performed',
    completeForReturnedUnits: reasons.size === 0,
    reasonCodes: [...reasons],
    cells
  }
}

/** Arithmetic over actual selected typed caches. Text and formulas are never evaluated. */
export function aggregateEvidence(
  session: RequestReadSession,
  root: SourceRef,
  rawSelect: EvidenceSelection,
  rawOperation: EvidenceAggregate
) {
  assertOwnedReadSession(session)
  const selected = selection(session, root, rawSelect),
    operation = EvidenceAggregateSchema.parse(rawOperation)
  type NativeValue = {
    nodeId: string
    value: string | number | boolean | null
    declaredUnit: string | null
    valueReadable: boolean
    nativeRefs: readonly import('@shared/ragCore').SourceSpanRef[]
    kind: 'cell' | 'field'
    path?: readonly (string | number)[]
    unit: EvidenceTextUnit
  }
  const inputs = new Map<string, NativeValue>()
  for (const unit of selected.primary)
    for (const cell of unit.cells ?? []) {
      if (
        cell.header ||
        (selected.select.kind !== 'key' && !cell.nativeRefs.some((ref) => nativeMatches({ ...unit, nativeRefs: [ref] }, selected.select)))
      )
        continue
      if (!inputs.get(cell.nodeId)?.valueReadable) inputs.set(cell.nodeId, { ...cell, value: cell.cachedValue, kind: 'cell', unit })
    }
  for (const unit of selected.primary)
    for (const field of unit.fields ?? []) {
      if (
        selected.select.kind !== 'key' &&
        !field.nativeRefs.some((ref) => nativeMatches({ ...unit, nativeRefs: [ref], fields: [field] }, selected.select))
      )
        continue
      if (!inputs.get(field.nodeId)?.valueReadable) inputs.set(field.nodeId, { ...field, kind: 'field', declaredUnit: null, unit })
    }
  const failures: { code: string; unitId?: string; nodeId?: string }[] = []
  const identities = new Map<string, string>()
  for (const input of inputs.values()) {
    const keys =
      input.kind === 'field'
        ? [JSON.stringify(['field', input.path])]
        : input.nativeRefs.flatMap((ref) => {
            const location = ref.location
            return location.kind === 'sheet'
              ? [JSON.stringify(['sheet', location.sheetId, location.rowStart, location.rowEnd, location.columnStart, location.columnEnd])]
              : []
          })
    for (const key of keys) {
      if (identities.has(key) && identities.get(key) !== input.nodeId) failures.push({ code: 'NATIVE_COORDINATE_AMBIGUOUS' })
      identities.set(key, input.nodeId)
    }
  }
  if (!inputs.size) failures.push({ code: 'NATIVE_TYPED_VALUES_UNAVAILABLE' })
  if (selected.missingRequiredRelations) failures.push({ code: 'REQUIRED_CONTEXT_UNAVAILABLE' })
  if (selected.view.excludedUnitCount && selected.select.kind !== 'sheet') failures.push({ code: 'PARTIAL_EFFECTIVE_SOURCE' })
  if (
    selected.select.kind !== 'sheet' &&
    selected.view.coverage.kind === 'durable_manifest' &&
    (selected.view.coverage.inventory.expected.state !== 'known' ||
      selected.view.coverage.inventory.unavailable.spans.length ||
      selected.view.coverage.inventory.unknown.spans.length)
  )
    failures.push({ code: 'NATIVE_SOURCE_COVERAGE_INCOMPLETE' })
  if (selected.select.kind === 'sheet') {
    const bounds = a1Bounds(selected.select.region)!,
      expected = (bounds.rowEnd - bounds.rowStart + 1) * (bounds.columnEnd - bounds.columnStart + 1)
    const coordinates = new Set(
      [...inputs.values()].flatMap((cell) =>
        cell.nativeRefs.flatMap((ref) =>
          ref.location.kind === 'sheet' &&
          sheetMatches(ref.location, selected.select as Extract<EvidenceSelection, { kind: 'sheet' }>) &&
          ref.location.rowStart === ref.location.rowEnd &&
          ref.location.columnStart === ref.location.columnEnd
            ? [JSON.stringify([ref.location.sheetId, ref.location.rowStart, ref.location.columnStart])]
            : []
        )
      )
    )
    if (!Number.isSafeInteger(expected) || coordinates.size !== expected) failures.push({ code: 'NATIVE_RANGE_INCOMPLETE' })
  }
  const values: number[] = [],
    units = new Set<string | null>()
  for (const cell of inputs.values()) {
    const { unit } = cell
    if (unit.text === null) {
      failures.push({ code: 'SELECTED_TEXT_UNAVAILABLE', unitId: unit.identity.id })
      continue
    }
    if (!cell.valueReadable) {
      failures.push({ code: 'CELL_PARTIAL_VIEW', nodeId: cell.nodeId })
      continue
    }
    if (operation.operation === 'count') continue
    if (cell.nativeRefs.some((ref) => ref.view === 'corrected')) {
      failures.push({ code: 'CORRECTED_CELL_VALUE_UNVERIFIED', nodeId: cell.nodeId })
      continue
    }
    if (cell.value === null) {
      failures.push({ code: 'CACHE_UNAVAILABLE', nodeId: cell.nodeId })
      continue
    }
    if (typeof cell.value !== 'number') {
      failures.push({ code: 'NATIVE_VALUE_NOT_NUMERIC', nodeId: cell.nodeId })
      continue
    }
    if (!Number.isFinite(cell.value) || (Number.isInteger(cell.value) && !Number.isSafeInteger(cell.value))) {
      failures.push({ code: 'NUMERIC_PRECISION_UNVERIFIABLE', nodeId: cell.nodeId })
      continue
    }
    values.push(cell.value)
    units.add(cell.declaredUnit)
  }
  if (units.size > 1) failures.push({ code: 'UNIT_MISMATCH' })
  let value: number | null = null
  if (!failures.length) {
    if (operation.operation === 'count') {
      if (operation.countBy === 'cells') {
        if ([...inputs.values()].some((input) => input.kind !== 'cell')) failures.push({ code: 'NATIVE_CELL_IDENTITY_UNAVAILABLE' })
        else value = inputs.size
      } else if (operation.countBy === 'rows') {
        const rows = new Set<string>()
        for (const cell of inputs.values())
          for (const ref of cell.nativeRefs) {
            if (ref.location.kind !== 'sheet' || ref.location.rowStart !== ref.location.rowEnd) {
              failures.push({ code: 'NATIVE_ROW_IDENTITY_UNKNOWN' })
              continue
            }
            rows.add(JSON.stringify([ref.location.sheetId, ref.location.rowStart]))
          }
        value = rows.size
      } else {
        const records = new Set<string>()
        for (const field of inputs.values()) {
          const path = field.path,
            index = path?.findLastIndex((part) => typeof part === 'number') ?? -1
          if (field.kind !== 'field' || !path || index < 0) failures.push({ code: 'NATIVE_RECORD_IDENTITY_UNAVAILABLE' })
          else records.add(JSON.stringify(path.slice(0, index + 1)))
        }
        value = records.size
      }
    } else {
      let sum = 0,
        correction = 0
      for (const number of values) {
        const adjusted = number - correction,
          next = sum + adjusted
        correction = next - sum - adjusted
        sum = next
      }
      value =
        operation.operation === 'sum'
          ? sum
          : operation.operation === 'average'
            ? sum / values.length
            : operation.operation === 'min'
              ? values.reduce((a, b) => Math.min(a, b))
              : values.reduce((a, b) => Math.max(a, b))
      if (!Number.isFinite(value) || (values.every(Number.isInteger) && operation.operation !== 'average' && !Number.isSafeInteger(value)))
        failures.push({ code: 'NUMERIC_PRECISION_UNVERIFIABLE' })
    }
  }
  assertOwnedReadSession(session)
  const complete = failures.length === 0
  const result = freeze({
    ...selected,
    inputUnits: [...new Map([...inputs.values()].map(({ unit }) => [unit.identity.id, unit])).values()],
    result: {
      operation: operation.operation,
      countBy: operation.countBy,
      value: complete ? value : null,
      unit: operation.operation === 'count' ? operation.countBy : complete && units.size === 1 ? [...units][0] : null,
      unitState: !complete || units.has(null) || !units.size ? 'unknown' : 'declared',
      arithmetic: 'native_cache_binary64',
      complete,
      inputCount: inputs.size,
      failures,
      scope: selected.select,
      input: selected.view.binding,
      sourceCoverage: evidenceCoverage(selected.view)
    }
  })
  ownedAggregates.set(result, session)
  return result
}
