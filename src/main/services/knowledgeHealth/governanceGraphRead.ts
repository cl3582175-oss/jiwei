import type { GovernanceItem, SourceRef } from '@shared/knowledgeHealth'
import type { LineagePage } from '@shared/knowledgeGovernance'

export type GovernanceGraphItem = Extract<GovernanceItem, { type: 'graph_layers' }>
type GraphResult = { item: GovernanceGraphItem; limited: boolean } | null

function reserveSource(ref: SourceRef, nodes: Set<string>, limit: number): boolean {
  const source = JSON.stringify({ type: 'source', ref })
  if (!nodes.has(source) && nodes.size >= limit) return false
  nodes.add(source)
  return true
}
function appendEdges(item: GovernanceGraphItem, nodes: Set<string>, limit: number): Exclude<GraphResult, null> {
  const edges: GovernanceGraphItem['edges'] = []
  let limited = false
  for (const edge of item.edges) {
    const endpoints = [JSON.stringify(edge.from), JSON.stringify(edge.to)],
      additions = endpoints.filter((key) => !nodes.has(key))
    if (nodes.size + new Set(additions).size > limit) {
      limited = true
      continue
    }
    endpoints.forEach((key) => nodes.add(key))
    edges.push(edge)
  }
  return { item: { ...item, edges }, limited }
}

/** One node-budget algorithm for current and registered graph windows, and for
 * the Main aggregate. Existing real edges are pruned; no relationship is made. */
export function appendGovernanceGraphItem(item: GovernanceGraphItem, nodes: Set<string>, limit: number): GraphResult {
  if (!reserveSource(item.refs[0], nodes, limit)) return null
  return appendEdges(item, nodes, limit)
}

/** The actual lineage owner authorizes before its domain facts become an item. */
export function readGovernanceGraphItem(
  id: string,
  ref: SourceRef,
  nodes: Set<string>,
  limit: number,
  read: () => LineagePage
): GraphResult {
  if (!reserveSource(ref, nodes, limit)) return null
  const page = read()
  if (page.subject.visibility !== 'available') throw new Error('RESTRICTED')
  return appendEdges({ type: 'graph_layers', id, refs: [ref], edges: page.items }, nodes, limit)
}
