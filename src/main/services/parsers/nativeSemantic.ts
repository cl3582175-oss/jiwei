import { z } from 'zod'
import { v7 as uuidv7 } from 'uuid'
import { SemanticUnitSchema, SourceIRSchema, UnitRelationSchema, type SemanticUnit } from '../../../shared/ragCore'
import { adaptNativeDocument, readNativeArtifact, type NativeDocumentArtifact, type NativeIRContext } from './nativeDocument'

const entry = z.strictObject({
  key: z.string().min(1),
  kind: SemanticUnitSchema.shape.kind,
  nativeRole: z
    .enum([
      'paragraph',
      'section_header',
      'list_item',
      'list_container',
      'table',
      'table_row',
      'table_cell',
      'table_header',
      'code_block',
      'block_quote'
    ])
    .optional(),
  projectionRole: SemanticUnitSchema.shape.projectionRole
})
const link = z.strictObject({
  from: z.string().min(1),
  to: z.string().min(1),
  type: UnitRelationSchema.shape.type,
  basis: UnitRelationSchema.shape.basis,
  validationState: UnitRelationSchema.shape.validationState
})
export const NativeSemanticStructureSchema = z.strictObject({
  units: z.array(entry).max(100000),
  links: z.array(link).max(100000)
})
export type NativeSemanticStructure = z.infer<typeof NativeSemanticStructureSchema>

/** Pure common assembly for the two native-source adapters; no DB or execution authority. */
export function nativeSemanticUnits(artifact: NativeDocumentArtifact, context: NativeIRContext) {
  if (!['native', 'media'].includes(artifact.format)) throw new Error('NATIVE_CONTENT_FORMAT_REQUIRED')
  const payload = readNativeArtifact(artifact),
    structure = NativeSemanticStructureSchema.parse(z.object({ structure: NativeSemanticStructureSchema }).parse(payload.raw).structure),
    sourceIR = adaptNativeDocument(artifact, context)
  const byKey = new Map(payload.nodes.map((node, index) => [node.key, sourceIR.nodes[index]])),
    children = new Map<string, typeof sourceIR.nodes>()
  for (const node of sourceIR.nodes)
    if (node.parentId) {
      const rows = children.get(node.parentId) ?? []
      rows.push(node)
      children.set(node.parentId, rows)
    }
  const kinds = new Map(structure.units.map((unit) => [unit.key, unit.kind])),
    roles = new Map(structure.units.map((unit) => [unit.key, unit.projectionRole]))
  if (kinds.size !== structure.units.length || kinds.size !== byKey.size || [...kinds.keys()].some((key) => !byKey.has(key)))
    throw new Error('NATIVE_SEMANTIC_STRUCTURE_INVALID')
  for (const unit of structure.units)
    if (unit.nativeRole) byKey.get(unit.key)!.document = { basis: 'parser', role: unit.nativeRole, links: [] }
  let operations = 0
  const semanticUnits: SemanticUnit[] = payload.nodes.map((native) => {
    const node = byKey.get(native.key)!,
      kind = kinds.get(native.key)!,
      ordered = []
    if ((kind === 'paragraph' || kind === 'record') && node.text === null) {
      const pending = [...(children.get(node.id) ?? [])].reverse()
      while (pending.length) {
        if (++operations > 4000000) throw new Error('NATIVE_SEMANTIC_STRUCTURE_LIMIT')
        const next = pending.pop()!
        if (next.text !== null) ordered.push(...next.nativeRefs)
        else pending.push(...[...(children.get(next.id) ?? [])].reverse())
      }
    }
    return {
      unitId: node.id,
      revisionId: context.revisionId,
      kind,
      ...(roles.get(native.key) ? { projectionRole: roles.get(native.key) } : {}),
      nativeRefs: node.nativeRefs,
      orderedSpans: ordered.length ? ordered : node.nativeRefs,
      parent: node.parentId,
      children: (children.get(node.id) ?? []).map((child) => child.id),
      relations: [],
      basis: 'structure',
      manualConstraintRefs: [],
      enabled: true
    }
  })
  const units = new Map(semanticUnits.map((unit) => [unit.unitId, unit]))
  for (const edge of structure.links) {
    const from = byKey.get(edge.from),
      to = byKey.get(edge.to)
    if (!from || !to || from === to) throw new Error('NATIVE_SEMANTIC_RELATION_INVALID')
    units.get(from.id)!.relations.push(
      UnitRelationSchema.parse({
        id: uuidv7(),
        from: from.nativeRefs[0],
        to: to.nativeRefs[0],
        type: edge.type,
        basis: edge.basis,
        validationState: edge.validationState,
        version: 1
      })
    )
  }
  sourceIR.capabilities.parse = { status: 'partial', reasonCode: 'NATIVE_SOURCE_UNITS_COVERAGE_UNMEASURED' }
  sourceIR.contentInventory.basis +=
    '; source-native occurrence units and distinct views; no whole-source or semantic completeness assertion'
  return { sourceIR: SourceIRSchema.parse(sourceIR), semanticUnits: semanticUnits.map((unit) => SemanticUnitSchema.parse(unit)) }
}
