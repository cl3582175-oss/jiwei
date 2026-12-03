import { createHash } from 'node:crypto'
import {
  NativeCellFieldNameSchema,
  type NativeCellFields,
  type NativeCellFieldName,
  type NativeFieldEvidenceSelection,
  type SemanticUnit,
  type SourceIR,
  type SourceSpanRef,
  type RetrievalProjection
} from '@shared/ragCore'

export const nativeCellFieldNames: readonly NativeCellFieldName[] = NativeCellFieldNameSchema.options
const contextualCellFieldNames = nativeCellFieldNames.filter((field) => field !== 'declaredUnit')
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
export const nativeCellRefKey = (ref: SourceSpanRef) => JSON.stringify(ref)

/** Extra native facts, not a second text body. Ordinary cached/display text
 * continues through the source-mapped body path. No source grant is created. */
type NodeIndex = ReadonlyMap<string, SourceIR['nodes'][number]>
export function collectNativeCellFields(
  ir: SourceIR,
  refs: readonly SourceSpanRef[],
  nodes: NodeIndex = new Map(ir.nodes.map((node) => [node.id, node]))
): NativeCellFields[] {
  const result = new Map<string, NativeCellFields>()
  for (const ref of refs) {
    const node = nodes.get(ref.unitId),
      cell = node?.cell
    if (!cell || ref.textRange || (cell.formula === null && cell.mergeRange === null && cell.declaredUnit === null)) continue
    if (!node.nativeRefs.some((original) => equal(original, ref))) throw new Error('PROJECTION_NATIVE_CELL_FIELD_MISMATCH')
    result.set(nativeCellRefKey(ref), { nativeRef: structuredClone(ref), cell: structuredClone(cell) })
  }
  return [...result.values()]
}

/** Validate persisted/replayed values against the owning IR, never merely a
 * matching address, title or occurrence of the formula in arbitrary text. */
export function validateNativeCellFields(
  ir: SourceIR,
  unit: SemanticUnit,
  nodes: NodeIndex = new Map(ir.nodes.map((node) => [node.id, node]))
): NativeCellFields[] {
  const seen = new Set<string>()
  for (const item of unit.nativeCellFields ?? []) {
    const node = nodes.get(item.nativeRef.unitId),
      key = nativeCellRefKey(item.nativeRef)
    if (
      seen.has(key) ||
      !node?.cell ||
      !equal(item.cell, node.cell) ||
      !node.nativeRefs.some((ref) => equal(ref, item.nativeRef)) ||
      !unit.orderedSpans.some((ref) => equal(ref, item.nativeRef))
    )
      throw new Error('PROJECTION_NATIVE_CELL_FIELD_MISMATCH')
    seen.add(key)
  }
  return unit.nativeCellFields ?? []
}

export function nativeCellFieldValues(item: NativeCellFields, fields: readonly NativeCellFieldName[] = nativeCellFieldNames) {
  return Object.fromEntries(fields.map((field) => [field, field === 'cacheState' ? (item.cell.cacheState ?? 'unknown') : item.cell[field]]))
}
export function serializeNativeCellField(item: NativeCellFields, fields: readonly NativeCellFieldName[] = nativeCellFieldNames): string {
  return JSON.stringify({ nativeRef: item.nativeRef, cell: nativeCellFieldValues(item, fields) })
}
export function encodedNativeCellField(item: NativeCellFields, fields: readonly NativeCellFieldName[] = nativeCellFieldNames) {
  return { nativeRef: item.nativeRef, fields: [...fields], valuesHash: hash(JSON.stringify(nativeCellFieldValues(item, fields))) }
}
export function tableUnitContext(cell: Pick<NativeCellFields['cell'], 'declaredUnit' | 'unitProvenance'>) {
  if (cell.declaredUnit === null) return null
  const rawCellUnit = cell.unitProvenance?.rawCellUnit
  return {
    value: cell.declaredUnit,
    origin: cell.unitProvenance?.origin ?? 'untracked',
    ...(rawCellUnit === undefined ? {} : { rawCellUnit })
  }
}

export type StoredCellQuestionKind = 'stored_value' | 'formula_and_cache'

export function renderStoredCellEvidence(item: NativeCellFields, kind: StoredCellQuestionKind) {
  const { cell, nativeRef } = item
  const location = nativeRef.location
  if (
    location.kind !== 'sheet' ||
    location.validationStatus !== 'verified' ||
    (location.precision !== 'exact' && location.precision !== 'unit') ||
    location.rowStart !== location.rowEnd ||
    location.columnStart !== location.columnEnd ||
    location.region !== cell.address ||
    (nativeRef.view !== 'machine' && nativeRef.view !== 'original') ||
    cell.mergeRange !== null ||
    cell.cacheState !== 'present' ||
    cell.cachedValue === null ||
    (kind === 'formula_and_cache' && !cell.formula)
  )
    return null
  const fields: readonly NativeCellFieldName[] =
    kind === 'stored_value' ? ['address', 'cachedValue', 'cacheState'] : ['address', 'formula', 'cachedValue', 'cacheState']
  return {
    text: serializeNativeCellField(item, fields),
    selection: {
      representation: kind === 'stored_value' ? 'native_cell_value_v1' : 'native_cell_formula_v1',
      fields: [encodedNativeCellField(item, fields)]
    } satisfies NativeFieldEvidenceSelection,
    location
  }
}

/** Store the format next to the exact wire witness so old citations retain their
 * original bytes. A resolved table unit may be supplied by the column header. */
export function renderNativeCellEvidence(
  body: string,
  cells: readonly NativeCellFields[],
  representation: Extract<NativeFieldEvidenceSelection['representation'], 'native_cell_fields_v1' | 'native_cell_fields_v2'> = cells.some(
    ({ cell }) => cell.declaredUnit !== null
  )
    ? 'native_cell_fields_v2'
    : 'native_cell_fields_v1'
): { text: string; selection: NativeFieldEvidenceSelection } {
  const wireCell = (item: NativeCellFields) => {
    if (representation === 'native_cell_fields_v1') return nativeCellFieldValues(item)
    return { ...nativeCellFieldValues(item, contextualCellFieldNames), unitContext: tableUnitContext(item.cell) }
  }
  return {
    text: JSON.stringify({
      kind: 'native_cell_fields',
      body,
      cells: cells.map((item) => ({ nativeRef: item.nativeRef, cell: wireCell(item) }))
    }),
    selection: { representation, fields: cells.map((item) => encodedNativeCellField(item)) }
  }
}

/** The projection DTO contains descriptors only; original values stay in the
 * existing scoped IR/unit payloads. The writer additionally binds actual input. */
export function createNativeCellFieldIndex(ir: SourceIR, units: readonly SemanticUnit[]) {
  const nodes = new Map(ir.nodes.map((node) => [node.id, node]))
  // A chunk-subset read can have a required field context outside that subset.
  // Its value must still match the retained IR, not depend on which sibling
  // chunks happened to be loaded for this one hydration batch.
  return new Map(
    [
      ...collectNativeCellFields(
        ir,
        ir.nodes.flatMap((node) => node.nativeRefs),
        nodes
      ),
      ...units.flatMap((unit) => validateNativeCellFields(ir, unit, nodes))
    ].map((item) => [nativeCellRefKey(item.nativeRef), item])
  )
}
export function validateEncodedNativeFields(
  available: ReadonlyMap<string, NativeCellFields>,
  projection: RetrievalProjection,
  actualInput?: string
): void {
  if (!projection.encodedNativeFields?.length) return
  for (const descriptor of projection.encodedNativeFields) {
    const item = available.get(nativeCellRefKey(descriptor.nativeRef))
    if (
      !item ||
      encodedNativeCellField(item, descriptor.fields).valuesHash !== descriptor.valuesHash ||
      (actualInput !== undefined && !actualInput.includes(serializeNativeCellField(item, descriptor.fields)))
    )
      throw new Error('PROJECTION_NATIVE_FIELD_INPUT_MISMATCH')
  }
}
