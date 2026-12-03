import type { GovernanceView, GovernanceItem } from '@shared/knowledgeHealth'
import type { HealthInput } from '@shared/knowledgeHealthSchemas'
import type { LineagePage } from '@shared/knowledgeGovernance'
import type { HealthReadContext } from './readContext'
import { rootKey } from './readContext'
import { selectedHealthRowsIn } from './readModels'
import { readGovernanceGraphItem, type GovernanceGraphItem } from './governanceGraphRead'

export type GraphWindow = {
  records: { item: GovernanceGraphItem; afterOffset: number }[]
  nextOffset: number | null
  state: GovernanceView['state']
  synchronization: GovernanceView['synchronization']
  reasonCode: string | null
}
export type GraphWindowRead = { snapshot: string; window: GraphWindow }
export type GovernanceWindow = Omit<GraphWindow, 'records'> & { records: { item: GovernanceItem; afterOffset: number }[] }
export type GovernanceWindowRead = { snapshot: string; window: GovernanceWindow }

/** Raw source-row continuation is independent of disclosed item count. A page
 * with no readable domain item still advances, without revealing denied IDs. */
export function readGovernanceGraphWindow(
  context: HealthReadContext,
  input: HealthInput<'governanceView'>,
  offset: number,
  lineage: (ref: GovernanceGraphItem['refs'][number]) => LineagePage,
  probeOnly = false
): GraphWindow {
  if (input.kind !== 'graph_layers' || !Number.isSafeInteger(offset) || offset < 0) throw new Error('INVALID_INPUT')
  if (probeOnly) return { records: [], nextOffset: null, state: 'complete', synchronization: 'current', reasonCode: null }
  const sources = selectedHealthRowsIn(context, input.filters)
  if (offset > sources.length) throw new Error('STALE_INPUT')
  const size = input.pageSize ?? 50,
    rows = sources.slice(offset, offset + size + 1),
    records: GraphWindow['records'] = [],
    nodes = new Set<string>(),
    reasons = new Set<string>()
  let inspected = 0,
    responseBytes = 0,
    synchronization: GraphWindow['synchronization'] = 'current'
  for (const row of rows.slice(0, size)) {
    let item: GovernanceGraphItem | null = null
    try {
      const graph = readGovernanceGraphItem(rootKey(row.ref), row.ref, nodes, input.nodeLimit ?? 100, () => lineage(row.ref))
      if (!graph) {
        reasons.add('GRAPH_NODE_LIMIT')
        break
      }
      if (graph.limited) reasons.add('GRAPH_NODE_LIMIT')
      reasons.add('LINEAGE_COVERAGE_PARTIAL')
      synchronization = 'unknown'
      item = graph.item
    } catch (cause) {
      if (cause instanceof Error && ['STALE_INPUT', 'PERMISSION_CHANGED'].includes(cause.message)) throw cause
      reasons.add('GOVERNANCE_ITEM_UNAVAILABLE')
    }
    if (item) {
      const bytes = Buffer.byteLength(JSON.stringify(item))
      if (responseBytes + bytes > 1024 * 1024 - 8192) {
        if (!records.length) throw new Error('RESOURCE_LIMIT')
        reasons.add('GOVERNANCE_RESPONSE_LIMIT')
        break
      }
      responseBytes += bytes
      records.push({ item, afterOffset: offset + inspected + 1 })
    }
    inspected++
  }
  return {
    records,
    nextOffset: offset + inspected < sources.length ? offset + inspected : null,
    state: reasons.size ? 'partial' : 'complete',
    synchronization,
    reasonCode: reasons.values().next().value ?? null
  }
}
