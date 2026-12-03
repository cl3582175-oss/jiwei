import type { SourceSpanRef } from '@shared/ragCore'
import { buildTableUnits } from '../parsers/tableUnits'
import { NativeIRContextSchema, readNativeArtifact, type NativeDocumentArtifact, type NativeIRContext } from '../parsers/nativeDocument'
import { INDEPENDENT_TABLE_CONTEXT_CONTRACT, JUDGE_TABLE_CONTEXT_LIMITS } from './judgeReferenceContract'

/** Only physical native positions leave this adapter. Temporary parser, node,
 * relation and revision IDs are transport internals, never source identities. */
function anchor(span: SourceSpanRef) {
  const { revisionId: _revision, ...location } = span.location
  return { rootRef: span.rootRef, originalHash: span.sourceSnapshotHash, location }
}

/** Reuse the production table owner on an independently verified artifact.
 * Its temporary IR is discarded. No candidate, active index or answer is read;
 * the original raw cell metadata is kept separately from header interpretation. */
export function readJudgeTableContext(artifact: NativeDocumentArtifact, input: NativeIRContext) {
  const native = readNativeArtifact(artifact),
    context = NativeIRContextSchema.parse(input)
  if (context.snapshotHash !== native.sourceHash) throw new Error('NATIVE_SOURCE_HASH_MISMATCH')
  const identity = {
    contract: INDEPENDENT_TABLE_CONTEXT_CONTRACT,
    originalHash: native.sourceHash,
    artifactHash: artifact.hash,
    coverage: 'table_structure_only' as const
  }
  try {
    let bytes = 0,
      anchors = 0
    const charge = (size: number) => {
      bytes += size
      if (bytes > JUDGE_TABLE_CONTEXT_LIMITS.bytes) throw new Error('TABLE_CONTEXT_RESOURCE_LIMIT')
    }
    const position = (span: SourceSpanRef) => {
      if (++anchors > JUDGE_TABLE_CONTEXT_LIMITS.anchors) throw new Error('TABLE_CONTEXT_RESOURCE_LIMIT')
      const value = anchor(span)
      charge(Buffer.byteLength(JSON.stringify(value)) + 128)
      return value
    }
    const { sourceIR, semanticUnits } = buildTableUnits(artifact, context),
      byId = new Map(sourceIR.nodes.map((node) => [node.id, node])),
      groups = semanticUnits.filter((unit) => unit.relations.length),
      groupsByNode = new Map<string, number[]>()
    for (const [index, group] of groups.entries())
      for (const span of group.nativeRefs) {
        const memberships = groupsByNode.get(span.unitId) ?? []
        if (!memberships.includes(index)) memberships.push(index)
        groupsByNode.set(span.unitId, memberships)
      }
    return {
      ...identity,
      state: 'available' as const,
      cells: native.nodes.flatMap((raw, index) => {
        if (!raw.cell) return []
        const interpreted = sourceIR.nodes[index]
        if (!interpreted?.cell || !interpreted.nativeRefs.length) throw new Error('NATIVE_TABLE_CELL_IDENTITY_CHANGED')
        const value = interpreted.cell.declaredUnit
        return [
          {
            anchor: position(interpreted.nativeRefs[0]),
            contextGroups: groupsByNode.get(interpreted.id) ?? [],
            rawDeclaredUnit: raw.cell.declaredUnit,
            unitContext:
              value === null
                ? { state: 'unknown' as const, value: null, reasonCode: 'NO_VERIFIED_UNIT_CONTEXT' as const }
                : {
                    state: 'known' as const,
                    value,
                    basis: raw.cell.declaredUnit === value ? ('native_cell_metadata' as const) : ('verified_header_context' as const)
                  }
          }
        ]
      }),
      groups: groups.map((unit) => ({
        kind: unit.kind,
        members: unit.nativeRefs.map(position),
        relations: unit.relations.map((relation) => {
          const target = byId.get(relation.to.unitId)
          if (!target) throw new Error('NATIVE_TABLE_RELATION_UNAVAILABLE')
          charge(Buffer.byteLength(JSON.stringify([target.text ?? null, target.field ?? null])) + 256)
          return {
            type: relation.type,
            basis: relation.basis,
            validationState: relation.validationState,
            from: position(relation.from),
            to: position(relation.to),
            targetText: target.text ?? null,
            ...(target.field ? { targetField: target.field } : {})
          }
        })
      })),
      issues: sourceIR.issues.map((issue) => ({ code: issue.code, severity: issue.severity, anchors: issue.spans.map(position) }))
    }
  } catch (error) {
    // Unknown structure must not turn a raw null unit into a negative fact.
    // The separately verified raw artifact remains available to the judge.
    return {
      ...identity,
      state: 'unavailable' as const,
      reasonCode:
        error instanceof Error && error.message === 'TABLE_CONTEXT_RESOURCE_LIMIT'
          ? ('TABLE_CONTEXT_RESOURCE_LIMIT' as const)
          : ('TABLE_CONTEXT_UNAVAILABLE' as const)
    }
  }
}
