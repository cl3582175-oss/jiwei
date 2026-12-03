import type { SemanticUnit, SourceIR, SourceSpanRef, RetrievalProjection } from '@shared/ragCore'
import { nativeCellRefKey, encodedNativeCellField } from '../../lib/nativeCellFields'
import { isRequiredReadRelation } from './requiredReadRelations'

/** Storage rechecks the same whole-cell and required-context rules as the
 * builder. Retained metadata and an input hash are not an enablement grant. */
export function createNativeFieldAuthority(
  ir: SourceIR,
  supplied: readonly SemanticUnit[],
  resolveStoredUnit?: (unitId: string) => SemanticUnit | undefined
) {
  const nodes = new Map(ir.nodes.map((node) => [node.id, node])),
    units = new Map(supplied.map((unit) => [unit.unitId, unit])),
    disabled = new Set(
      supplied
        .filter((unit) => !unit.enabled && unit.projectionRole !== 'navigation')
        .flatMap((unit) => unit.orderedSpans.filter((ref) => nodes.get(ref.unitId)?.cell).map((ref) => ref.unitId))
    )
  for (const unit of supplied)
    if (unit.enabled && unit.projectionRole !== 'navigation' && unit.orderedSpans.some((ref) => disabled.has(ref.unitId)))
      throw new Error('PROJECTION_UNIT_ENABLE_CONFLICT')
  const resolve = (id: string) => {
    const unit = units.get(id) ?? resolveStoredUnit?.(id)
    if (unit) units.set(id, unit)
    return unit
  }
  const check = (projection: Pick<RetrievalProjection, 'semanticUnitId' | 'supportGroup' | 'encodedNativeFields'>) => {
    if (!projection.encodedNativeFields?.length) return
    const owner = resolve(projection.semanticUnitId)
    if (!owner?.enabled || owner.projectionRole === 'navigation') throw new Error('PROJECTION_NATIVE_FIELD_OWNER_DISABLED')
    const allowed = new Set<string>(),
      visited = new Set<string>(),
      visiting = new Set<string>()
    let work = 0
    const add = (ref: SourceSpanRef) => {
      if (disabled.has(ref.unitId)) throw new Error('PROJECTION_REQUIRED_CONTEXT_DISABLED')
      if (!ref.textRange) allowed.add(nativeCellRefKey(ref))
    }
    const visit = (unit: SemanticUnit) => {
      if (visited.has(unit.unitId)) return
      if (visiting.has(unit.unitId)) throw new Error('PROJECTION_REQUIRED_CONTEXT_CYCLE')
      if (visiting.size >= 128) throw new Error('PROJECTION_STRUCTURE_RESOURCE_LIMIT')
      if (!unit.enabled || unit.projectionRole === 'navigation') throw new Error('PROJECTION_REQUIRED_CONTEXT_DISABLED')
      visiting.add(unit.unitId)
      for (const relation of unit.relations) {
        if (++work > 4000000) throw new Error('PROJECTION_STRUCTURE_RESOURCE_LIMIT')
        if (
          !isRequiredReadRelation(relation.type) ||
          !(
            (relation.basis === 'parser' && relation.validationState === 'verified') ||
            (relation.basis === 'human' && relation.validationState === 'confirmed')
          ) ||
          !unit.nativeRefs.some((ref) => ref.unitId === relation.from.unitId)
        )
          continue
        const target = resolve(relation.to.unitId)
        for (const ref of relation.to.textRange ? [relation.to] : (target?.orderedSpans ?? [relation.to])) add(ref)
        if (target) visit(target)
      }
      visiting.delete(unit.unitId)
      visited.add(unit.unitId)
    }
    for (const id of projection.supportGroup?.semanticUnitIds ?? [owner.unitId]) {
      const unit = resolve(id)
      if (!unit?.enabled || unit.projectionRole === 'navigation') throw new Error('PROJECTION_NATIVE_FIELD_OWNER_DISABLED')
      // Support-group membership cannot widen the owner's original body.
      if (unit.orderedSpans.some((ref) => !owner.orderedSpans.some((own) => own.unitId === ref.unitId)))
        throw new Error('PROJECTION_NATIVE_FIELD_CONTEXT_UNJUSTIFIED')
      unit.orderedSpans.forEach(add)
      visit(unit)
    }
    if (projection.encodedNativeFields.some((item) => !allowed.has(nativeCellRefKey(item.nativeRef))))
      throw new Error('PROJECTION_NATIVE_FIELD_CONTEXT_UNJUSTIFIED')
  }
  // Lexical-only/initial field evidence still discloses this metadata. It must
  // not bypass required-context enablement merely by having no vector entry.
  for (const unit of supplied)
    if (unit.enabled && unit.projectionRole !== 'navigation' && unit.nativeCellFields?.length)
      check({ semanticUnitId: unit.unitId, encodedNativeFields: unit.nativeCellFields.map((item) => encodedNativeCellField(item)) })
  return check
}
