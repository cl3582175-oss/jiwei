import { isDeepStrictEqual } from 'node:util'
import type { HealthPatch } from '@shared/knowledgeHealth'
import type { SemanticUnit, SourceIR, SourceSpanRef } from '@shared/ragCore'
import { createSourceTextMap } from '../../lib/sourceSpans'

type Relation = SemanticUnit['relations'][number]
type RelationPatch = Extract<HealthPatch, { type: 'relation_edit' }>
type RelationMapping = { state: 'mapped'; patch: RelationPatch } | { state: 'conflicted' | 'orphaned'; reasonCode: string }
type EndpointMapping = { state: 'mapped'; candidate: SourceSpanRef } | { state: 'conflicted' | 'orphaned'; reasonCode: string }

/** A transient view of genuine immutable unit relations, never a stored graph
 * or authorization receipt. Duplicate copies of an edge must agree. */
export function overrideRelationGraph(units: readonly SemanticUnit[]): Map<string, Relation> {
  const graph = new Map<string, Relation>()
  for (const unit of units)
    for (const relation of unit.relations) {
      const prior = graph.get(relation.id)
      if (prior && !isDeepStrictEqual(prior, relation)) throw new Error('NO_PAYLOAD')
      graph.set(relation.id, relation)
    }
  return graph
}

/** Identify edges by both verified mapped source ranges and the old relation
 * type. Parser-generated IDs and versions are local to each revision. The main
 * owner still validates the complete resulting graph and every live grant. */
export function createOverrideRelationReplay(
  ir: SourceIR,
  units: readonly SemanticUnit[],
  prior: readonly { action: string; relation: Relation }[] = []
) {
  const graph = overrideRelationGraph(units),
    textMap = createSourceTextMap(ir),
    nodes = new Map(ir.nodes.map((node) => [node.id, node])),
    index = new Map<string, Set<string>>()
  const spanKey = (span: SourceSpanRef) => {
    const text = nodes.get(span.unitId)?.text
    // Empty CST missing nodes still have native identity and structural edges,
    // but cannot supply a nonempty canonical text range.
    return JSON.stringify({
      ...span,
      textRange: text === null || (text === '' && !span.textRange) ? undefined : textMap.resolve(span).span.textRange
    })
  }
  const edgeKey = (relation: Pick<Relation, 'from' | 'to' | 'type'>) =>
    JSON.stringify([relation.type, spanKey(relation.from), spanKey(relation.to)])
  const change = (relation: Relation, remove: boolean) => {
    const key = edgeKey(relation),
      values = index.get(key) ?? new Set<string>()
    if (remove) {
      graph.delete(relation.id)
      values.delete(relation.id)
    } else {
      graph.set(relation.id, relation)
      values.add(relation.id)
    }
    if (values.size) index.set(key, values)
    else index.delete(key)
  }
  for (const relation of graph.values()) change(relation, false)
  for (const edit of prior) {
    const before = graph.get(edit.relation.id)
    if (before) change(before, true)
    if (edit.action !== 'remove') change(edit.relation, false)
  }

  return (
    original: RelationPatch,
    mapped: RelationPatch,
    before: Relation | undefined,
    map: (span: SourceSpanRef) => EndpointMapping
  ): RelationMapping => {
    let result = mapped,
      existing: Relation | undefined
    if (original.edit.action === 'add') {
      if (graph.has(original.operationId)) return { state: 'conflicted', reasonCode: 'RELATION_EDGE_AMBIGUOUS' }
    } else {
      if (!before || before.id !== original.edit.edgeId || before.version !== original.edit.expectedVersion)
        return { state: 'conflicted', reasonCode: 'ORIGINAL_RELATION_MISSING' }
      const from = map(before.from),
        to = map(before.to)
      for (const endpoint of [from, to]) if (endpoint.state !== 'mapped') return { state: endpoint.state, reasonCode: endpoint.reasonCode }
      if (from.state !== 'mapped' || to.state !== 'mapped') throw new Error('NO_PAYLOAD')
      const matches = index.get(edgeKey({ type: before.type, from: from.candidate, to: to.candidate }))
      if (!matches?.size) return { state: 'orphaned', reasonCode: 'RELATION_EDGE_MISSING' }
      if (matches.size !== 1) return { state: 'conflicted', reasonCode: 'RELATION_EDGE_AMBIGUOUS' }
      existing = graph.get([...matches][0])!
      if (!['verified', 'confirmed'].includes(existing.validationState))
        return { state: 'conflicted', reasonCode: 'RELATION_EDGE_UNVERIFIED' }
      if (mapped.edit.action === 'add') throw new Error('NO_PAYLOAD')
      const edit = {
        ...mapped.edit,
        edgeId: existing.id,
        expectedVersion: existing.version,
        // Full native spans and their explicit full-text ranges have the same
        // identity. Use the actual edge's encoding for unchanged endpoints.
        from: spanKey(mapped.edit.from) === spanKey(existing.from) ? existing.from : mapped.edit.from,
        to: spanKey(mapped.edit.to) === spanKey(existing.to) ? existing.to : mapped.edit.to
      }
      result = { ...mapped, anchor: edit.from, edit }
    }
    const relation: Relation = {
      id: existing?.id ?? original.operationId,
      from: result.edit.from,
      to: result.edit.to,
      type: result.edit.relationType,
      version: (existing?.version ?? 0) + 1,
      basis: 'human',
      validationState: 'confirmed'
    }
    if (!Number.isSafeInteger(relation.version)) return { state: 'conflicted', reasonCode: 'RELATION_VERSION_EXHAUSTED' }
    if (existing) change(existing, true)
    if (result.edit.action !== 'remove') change(relation, false)
    return { state: 'mapped', patch: result }
  }
}
