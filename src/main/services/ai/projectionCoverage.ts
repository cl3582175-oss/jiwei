import type { CoverageInventory, SourceIR, SemanticUnit, RetrievalProjection, SourceSpanRef } from '@shared/ragCore'
import type { ProjectionPlan } from './projections'
import { nativeCellRefKey, nativeCellFieldNames, validateNativeCellFields, encodedNativeCellField } from '../../lib/nativeCellFields'

type NativeFieldDomainEntry = {
  nativeRef: SourceSpanRef
  cell: NonNullable<SourceIR['nodes'][number]['cell']>
  enabled: boolean
  disabled: boolean
  typed: boolean
}
/** The IR owns the denominator. Optional typed unit metadata and a supplied
 * ledger can prove encoding, but deleting them cannot delete native facts. */
function nativeFieldDomain(ir: SourceIR, units: readonly SemanticUnit[]) {
  const nodes = new Map(ir.nodes.map((node) => [node.id, node])),
    domain = new Map<string, NativeFieldDomainEntry>()
  for (const node of ir.nodes)
    if (node.cell)
      for (const nativeRef of node.nativeRefs)
        domain.set(nativeCellRefKey(nativeRef), { nativeRef, cell: node.cell, enabled: false, disabled: false, typed: false })
  const disabled = new Set<string>()
  for (const unit of units) {
    const typed = new Set(validateNativeCellFields(ir, unit, nodes).map((item) => nativeCellRefKey(item.nativeRef)))
    if (unit.projectionRole === 'navigation') continue
    for (const ref of unit.orderedSpans) {
      if (!unit.enabled) disabled.add(ref.unitId)
      const item = domain.get(nativeCellRefKey(ref))
      if (!item || !unit.enabled || ref.textRange) continue
      item.enabled = true
      item.typed ||= typed.has(nativeCellRefKey(ref))
    }
  }
  for (const item of domain.values()) item.disabled = disabled.has(item.nativeRef.unitId)
  return domain
}
function unavailableFieldState(item: NativeFieldDomainEntry) {
  if (item.disabled) return { state: 'excluded' as const, reasonCode: 'UNIT_DISABLED' }
  if (!item.enabled) return { state: 'unknown' as const, reasonCode: 'NATIVE_CELL_FIELD_OWNER_UNAVAILABLE' }
  if (!item.typed) return { state: 'unknown' as const, reasonCode: 'NATIVE_CELL_FIELD_PROOF_UNAVAILABLE' }
  return null
}

/** Field descriptors never turn their whole native anchor into proof that all
 * fields/body of that cell were encoded. Keep the independent field ledger. */
export function projectionCoverage(ir: SourceIR, units: readonly SemanticUnit[], plan: ProjectionPlan): CoverageInventory {
  const fields = new Map<string, NonNullable<CoverageInventory['vectorFieldCoverage']>['fields'][number]>(),
    precedence = { excluded: 0, unknown: 1, uncovered: 2, encoded: 3 }
  for (const item of plan.coverage.nativeFields ?? []) {
    if (item.reasonCode === 'NAVIGATION_ONLY') continue
    const key = nativeCellRefKey(item.nativeRef) + ':' + item.field,
      before = fields.get(key)
    if (!before || precedence[item.state] > precedence[before.state]) {
      const { nativeRef, field, state, reasonCode } = item
      fields.set(key, { nativeRef, field, state, ...(reasonCode ? { reasonCode } : {}) })
    }
  }
  const completeFields: NonNullable<CoverageInventory['vectorFieldCoverage']>['fields'] = []
  for (const item of nativeFieldDomain(ir, units).values())
    for (const field of nativeCellFieldNames) {
      const unavailable = unavailableFieldState(item),
        planned = fields.get(nativeCellRefKey(item.nativeRef) + ':' + field)
      completeFields.push({
        ...(unavailable ?? planned ?? { state: 'unknown' as const, reasonCode: 'NATIVE_CELL_FIELD_PROOF_UNAVAILABLE' }),
        nativeRef: item.nativeRef,
        field
      })
    }
  const vectorFieldCoverage =
      plan.result.embeddingProfileId && completeFields.length
        ? { profileId: plan.result.embeddingProfileId, fields: completeFields }
        : undefined,
    incomplete = vectorFieldCoverage?.fields.some((field) => field.state === 'uncovered')
  return {
    ...ir.contentInventory,
    lexicalIndexed: {
      spans: units.filter((unit) => unit.enabled && unit.projectionRole !== 'navigation').flatMap((unit) => unit.orderedSpans)
    },
    vectorIndexed: {
      spans: (plan.result.data ?? [])
        .filter((projection) => !projection.nativeFieldContent)
        .flatMap((projection) => projection.orderedSourceSpans),
      ...(incomplete ? { reasonCode: 'NATIVE_FIELDS_UNCOVERED' } : {})
    },
    vectorFieldCoverage
  }
}

export function nativeFieldEncodingStatus(inventory: CoverageInventory): {
  state: 'complete' | 'partial' | 'unknown'
  uncovered: number | null
  reasonCodes: string[]
} {
  const fields = inventory.vectorFieldCoverage?.fields
  if (!fields?.length) return { state: 'unknown', uncovered: null, reasonCodes: ['NATIVE_CELL_FIELD_PROOF_UNAVAILABLE'] }
  const uncovered = fields.filter((field) => field.state === 'uncovered')
  if (uncovered.length)
    return {
      state: 'partial',
      uncovered: uncovered.length,
      reasonCodes: [...new Set(['NATIVE_FIELDS_UNCOVERED', ...uncovered.flatMap((field) => field.reasonCode ?? [])])]
    }
  if (fields.some((field) => field.state === 'unknown'))
    return { state: 'unknown', uncovered: null, reasonCodes: ['NATIVE_CELL_FIELD_PROOF_UNAVAILABLE'] }
  return { state: 'complete', uncovered: 0, reasonCodes: [] }
}

/** A reprojected generation has its own encoding slots. The original inventory still describes the sealed revision. */
export function selectedNativeFieldEncoding(
  ir: SourceIR,
  units: readonly SemanticUnit[],
  projections: readonly RetrievalProjection[]
): ReturnType<typeof nativeFieldEncodingStatus> {
  const encoded = new Set(
    projections.flatMap(({ nativeFieldContent }) =>
      nativeFieldContent ? nativeFieldContent.fields.map((name) => nativeCellRefKey(nativeFieldContent.nativeRef) + ':' + name) : []
    )
  )
  const domain = nativeFieldDomain(ir, units)
  const fields = [...domain.values()].flatMap((item) =>
    nativeCellFieldNames.map((field) => ({
      nativeRef: item.nativeRef,
      field,
      ...(unavailableFieldState(item) ??
        (encoded.has(nativeCellRefKey(item.nativeRef) + ':' + field)
          ? { state: 'encoded' as const }
          : { state: 'unknown' as const, reasonCode: 'NATIVE_CELL_FIELD_PROOF_UNAVAILABLE' }))
    }))
  )
  return nativeFieldEncodingStatus({
    ...ir.contentInventory,
    vectorFieldCoverage: projections[0] ? { profileId: projections[0].profileId, fields } : undefined
  })
}

function assertFieldMembership(ir: SourceIR, domain: ReadonlyMap<string, NativeFieldDomainEntry>): void {
  const coverage = ir.contentInventory.vectorFieldCoverage
  if (!coverage) return
  const seen = new Set<string>()
  for (const field of coverage.fields) {
    const key = nativeCellRefKey(field.nativeRef) + ':' + field.field
    if (!domain.has(nativeCellRefKey(field.nativeRef)) || seen.has(key) || (field.state !== 'encoded' && !field.reasonCode))
      throw new Error('NATIVE_FIELD_COVERAGE_MISMATCH')
    seen.add(key)
  }
  if (
    seen.size !== domain.size * nativeCellFieldNames.length ||
    (coverage.fields.some((field) => field.state === 'uncovered') &&
      ir.contentInventory.vectorIndexed.reasonCode !== 'NATIVE_FIELDS_UNCOVERED')
  )
    throw new Error('NATIVE_FIELD_COVERAGE_MISMATCH')
}
/** Chunk-subset and cold reads retain the whole frozen IR ledger. Validate its
 * denominator without treating absent sibling payloads as disabled owners or
 * loading the rest of the revision. Encoding/input authority is proved by the
 * writer, retained hashes, and the actual descriptors available to this read. */
export function assertNativeFieldCoverageMembership(ir: SourceIR): void {
  if (ir.contentInventory.vectorFieldCoverage) assertFieldMembership(ir, nativeFieldDomain(ir, []))
}

export function assertNativeFieldCoverage(ir: SourceIR, units: readonly SemanticUnit[], projections: readonly RetrievalProjection[]): void {
  const coverage = ir.contentInventory.vectorFieldCoverage
  if (!coverage) return
  const domain = nativeFieldDomain(ir, units),
    encoded = new Set<string>(),
    fail = () => {
      throw new Error('NATIVE_FIELD_COVERAGE_MISMATCH')
    }
  assertFieldMembership(ir, domain)
  for (const projection of projections) {
    if (projection.profileId !== coverage.profileId) fail()
    for (const descriptor of projection.encodedNativeFields ?? []) {
      const item = domain.get(nativeCellRefKey(descriptor.nativeRef))
      if (!item || unavailableFieldState(item) || encodedNativeCellField(item, descriptor.fields).valuesHash !== descriptor.valuesHash)
        fail()
      for (const field of descriptor.fields) encoded.add(nativeCellRefKey(descriptor.nativeRef) + ':' + field)
    }
  }
  for (const field of coverage.fields) {
    const key = nativeCellRefKey(field.nativeRef) + ':' + field.field,
      item = domain.get(nativeCellRefKey(field.nativeRef)),
      unavailable = item ? unavailableFieldState(item) : null
    if (unavailable && (field.state !== unavailable.state || field.reasonCode !== unavailable.reasonCode)) fail()
    if (!unavailable && field.state === 'excluded') fail()
    if (field.state === 'encoded' && !encoded.has(key)) fail()
  }
}
