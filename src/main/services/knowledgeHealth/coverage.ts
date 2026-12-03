import type { CoverageInventory, SourceSpanRef, Measured, QueryPlan } from '@shared/ragCore'
import { coverageRequirements, type QueryCellFocus } from '../ai/queryPlan'
import { payloadHash } from '../../db/derivedPayloads'

/** Content-addressed display keys are neither a source identity nor a grant. */
export const coverageCellKey = (planId: string, facetId: string, object: string, field: string | null): string =>
  payloadHash(JSON.stringify(['coverage-cell-v1', planId, facetId, object, field]))

export function coverageCellObjects(requirement: ReturnType<typeof coverageRequirements>[number]) {
  const identifiers = requirement.identifiers.length ? requirement.identifiers.map((identifier) => identifier.normalized) : [null]
  return identifiers.map((identifier, objectIndex) => ({
    identifier,
    objectIndex,
    objectLabel: identifier ?? requirement.focus ?? requirement.question,
    objectBasis: identifier ? ('explicit_identifier' as const) : requirement.focus ? ('query_focus' as const) : ('query_facet' as const)
  }))
}

/** Membership depends only on the recorded requirements, never on whether an
 * answer happened to include a value or on a renderer's object/field labels. */
export function coverageCellTarget(plan: QueryPlan, cellKey: string): QueryCellFocus | null {
  let cells = 0
  for (const requirement of coverageRequirements(plan))
    for (const object of coverageCellObjects(requirement))
      for (const field of requirement.fields.length ? requirement.fields : [null]) {
        if (++cells > 10000) throw new Error('RESOURCE_LIMIT')
        if (coverageCellKey(plan.id, requirement.id, object.objectLabel, field) === cellKey) {
          const facet = plan.facets.find((facet) => facet.id === requirement.id)!,
            parent = plan.facets.find((candidate) => candidate.id === facet.derivedFrom)
          return {
            planId: plan.id,
            cellKey,
            facet,
            ...(parent ? { parentFacet: parent } : {}),
            objectLabel: object.objectLabel,
            objectBasis: object.objectBasis,
            field
          }
        }
      }
  return null
}

type Rect = { group: string; x0: number; x1: number; y0: number; y1: number }
function rectangles(unit: CoverageInventory['unit'], spans: SourceSpanRef[]): Rect[] | null {
  if (unit === 'token') return null // SourceSpanRef has no tokenizer-bound token coordinate.
  const result: Rect[] = []
  for (const span of spans) {
    const p = span.location
    if (p.validationStatus !== 'verified' || p.precision === 'unknown') return null
    const root = JSON.stringify([span.rootRef, span.sourceSnapshotHash])
    let group = root,
      x0 = 0,
      x1 = 1,
      y0 = 0,
      y1 = 1
    if (unit === 'unit') group += JSON.stringify(span.unitId)
    else if (unit === 'page' && p.kind === 'page') {
      x0 = p.page
      x1 = (p.pageEnd ?? p.page) + 1
    } else if (unit === 'cell' && p.kind === 'sheet') {
      group += JSON.stringify(p.sheetId)
      x0 = p.columnStart
      x1 = p.columnEnd + 1
      y0 = p.rowStart
      y1 = p.rowEnd + 1
    } else if (unit === 'ms' && p.kind === 'media') {
      x0 = p.startMs
      x1 = p.endMs
    } else if (unit === 'char' && (p.kind === 'text' || p.kind === 'block' || p.kind === 'field')) {
      group += p.kind === 'block' ? JSON.stringify(p.blockId) : p.kind === 'field' ? JSON.stringify(p.fieldPath) : ''
      x0 = p.start
      x1 = p.end
    } else return null
    result.push({ group, x0, x1, y0, y1 })
  }
  return result
}
function unionArea(rects: Rect[]): number {
  let total = 0
  for (const group of new Set(rects.map((r) => r.group))) {
    const rows = rects.filter((r) => r.group === group),
      xs = [...new Set(rows.flatMap((r) => [r.x0, r.x1]))].sort((a, b) => a - b)
    for (let i = 1; i < xs.length; i++) {
      const intervals = rows
        .filter((r) => r.x0 < xs[i] && r.x1 > xs[i - 1])
        .map((r) => [r.y0, r.y1])
        .sort((a, b) => a[0] - b[0])
      let length = 0,
        end = -Infinity
      for (const [start, stop] of intervals) {
        length += Math.max(0, stop - Math.max(start, end))
        end = Math.max(end, stop)
      }
      total += (xs[i] - xs[i - 1]) * length
    }
  }
  return total
}
export function coverageMeasurement(
  inventory: CoverageInventory,
  spans: SourceSpanRef[]
): { value: Measured<number>; denominator: Measured<number> } {
  const missing = (reasonCode: string): Measured<number> => ({ state: 'unknown', value: null, reasonCode })
  if (inventory.expected.state !== 'known')
    return { value: missing(inventory.expected.reasonCode), denominator: missing(inventory.expected.reasonCode) }
  const expected = rectangles(inventory.unit, inventory.expected.value)
  if (!expected) {
    const reason = inventory.unit === 'token' ? 'TOKEN_COORDINATES_UNAVAILABLE' : 'UNVERIFIED_COVERAGE_COORDINATES'
    return { value: missing(reason), denominator: missing(reason) }
  }
  const denominator = unionArea(expected)
  if (!Number.isFinite(denominator) || denominator > Number.MAX_SAFE_INTEGER)
    return { value: missing('COVERAGE_RANGE_UNREPRESENTABLE'), denominator: missing('COVERAGE_RANGE_UNREPRESENTABLE') }
  const knownDenominator: Measured<number> = { state: 'known', value: denominator, unit: inventory.unit }
  const actual = rectangles(inventory.unit, spans)
  if (!actual) return { value: missing('UNVERIFIED_COVERAGE_COORDINATES'), denominator: knownDenominator }
  const clipped = actual
    .flatMap((a) =>
      expected
        .filter((e) => e.group === a.group)
        .map((e) => ({
          group: a.group,
          x0: Math.max(e.x0, a.x0),
          x1: Math.min(e.x1, a.x1),
          y0: Math.max(e.y0, a.y0),
          y1: Math.min(e.y1, a.y1)
        }))
    )
    .filter((r) => r.x1 > r.x0 && r.y1 > r.y0)
  const measured = unionArea(clipped)
  if (!Number.isFinite(measured) || measured > Number.MAX_SAFE_INTEGER)
    return { value: missing('COVERAGE_RANGE_UNREPRESENTABLE'), denominator: knownDenominator }
  return {
    value: { state: 'known', value: measured, unit: inventory.unit },
    denominator: knownDenominator
  }
}
