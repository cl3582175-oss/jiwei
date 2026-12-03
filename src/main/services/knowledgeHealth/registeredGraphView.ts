import type Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { v7 as uuidv7 } from 'uuid'
import type { GovernanceView, GovernanceItem } from '@shared/knowledgeHealth'
import type { HealthInput } from '@shared/knowledgeHealthSchemas'
import { getSqlite, onDatabaseClosing } from '../../db'
import { readCurrentUserId } from '../device'
import { readRegisteredGraphWindows } from './vaultReader'
import { appendGovernanceGraphItem } from './governanceGraphRead'
import type { GovernanceWindowRead } from './governanceGraphWindow'
import { unknown } from './readModels'

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
type Cursor = {
  connection: Database.Database
  identity: string
  registry: string
  states: Map<string, string>
  offsets: Map<string, number | null>
  expiresAt: number
}
const cursors = new Map<string, Cursor>()
onDatabaseClosing(() => cursors.clear())
function prune() {
  for (const [token, cursor] of cursors) if (!cursor.connection.open || cursor.expiresAt <= performance.now()) cursors.delete(token)
  while (cursors.size >= 512) cursors.delete(cursors.keys().next().value!)
}

/** Main owns bounded continuation metadata only. Every request re-reads actual
 * current/registered windows and checks actor, registry and observed changes. */
export async function registeredGraphGovernanceView(
  input: HealthInput<'governanceView'>,
  actor: string,
  currentVaultId: string,
  readCurrent: (offset: number, probeOnly: boolean) => GovernanceWindowRead
): Promise<GovernanceView> {
  const connection = getSqlite(),
    identity = hash([actor, { ...input, cursor: undefined, nodeLimit: input.nodeLimit ?? 100, pageSize: input.pageSize ?? 50 }])
  prune()
  const previous = input.cursor ? cursors.get(input.cursor) : undefined
  if (input.cursor && (!previous || previous.connection !== connection || previous.identity !== identity)) throw new Error('STALE_INPUT')
  const prior = new Map<string, { offset: number | null; snapshot: string }>()
  for (const [id, offset] of previous?.offsets ?? []) {
    const state = previous!.states.get(id) ?? ''
    prior.set(id, { offset, snapshot: state.startsWith('unavailable:') ? '' : state })
  }
  const batch = await readRegisteredGraphWindows(input, actor, currentVaultId, prior)
  if (!connection.open || batch.connection !== connection || getSqlite() !== connection || readCurrentUserId() !== actor)
    throw new Error('PERMISSION_CHANGED')
  if (previous && previous.registry !== batch.registry) throw new Error('STALE_INPUT')
  const windows = batch.windows
  if (batch.vaultIds.includes(currentVaultId)) {
    const offset = previous?.offsets.get(currentVaultId)
    windows.set(currentVaultId, readCurrent(offset ?? 0, offset === null))
  }
  const states = new Map(
    batch.vaultIds.map((id) => [
      id,
      windows.get(id)?.snapshot ??
        'unavailable:' + (batch.unavailableVaults.find((entry) => entry.vaultId === id)?.reasonCode ?? 'VAULT_UNAVAILABLE')
    ])
  )
  if (previous && hash([...states]) !== hash([...previous.states])) throw new Error('STALE_INPUT')
  const order = [...batch.vaultIds].sort((a, b) => (a === currentVaultId ? -1 : b === currentVaultId ? 1 : a.localeCompare(b))),
    offsets = new Map(batch.vaultIds.map((id): [string, number | null] => [id, previous?.offsets.has(id) ? previous.offsets.get(id)! : 0])),
    items: GovernanceItem[] = [],
    nodes = new Set<string>(),
    reasons = new Set<string>()
  let synchronization: GovernanceView['synchronization'] = 'current',
    responseBytes = 0,
    stopped = false
  for (const id of order) {
    const view = windows.get(id)
    if (!view) {
      offsets.set(id, null)
      continue
    }
    if (view.window.reasonCode) reasons.add(view.window.reasonCode)
    if (view.window.synchronization !== 'current') synchronization = 'unknown'
    if (offsets.get(id) === null) continue
    let consumed = 0
    for (const record of view.window.records) {
      const graph =
        record.item.type === 'graph_layers'
          ? appendGovernanceGraphItem(record.item, nodes, input.nodeLimit ?? 100)
          : { item: record.item, limited: false }
      if (!graph) {
        reasons.add('GRAPH_NODE_LIMIT')
        stopped = true
        break
      }
      if (graph.limited) reasons.add('GRAPH_NODE_LIMIT')
      const bytes = Buffer.byteLength(JSON.stringify(graph.item))
      if (responseBytes + bytes > 1024 * 1024 - 8192) {
        if (!items.length) throw new Error('RESOURCE_LIMIT')
        reasons.add('GOVERNANCE_RESPONSE_LIMIT')
        stopped = true
        break
      }
      responseBytes += bytes
      items.push(graph.item)
      offsets.set(id, record.afterOffset)
      consumed++
      if (items.length >= (input.pageSize ?? 50)) {
        stopped = true
        break
      }
    }
    if (consumed === view.window.records.length) offsets.set(id, view.window.nextOffset)
    if (stopped) break
  }
  const nextCursor = [...offsets.values()].some((offset) => offset !== null) ? uuidv7() : null
  batch.assertCurrent()
  if (nextCursor)
    cursors.set(nextCursor, {
      connection,
      identity,
      registry: batch.registry,
      states,
      offsets,
      expiresAt: previous?.expiresAt ?? performance.now() + 300000
    })
  if (batch.unavailableVaults.length) {
    reasons.add('INCOMPLETE_VAULTS')
    synchronization = 'unknown'
  }
  return {
    items: { items, nextCursor, total: unknown('GOVERNANCE_TOTAL_NOT_MEASURED'), unavailableVaults: batch.unavailableVaults },
    state: batch.unavailableVaults.length && !windows.size ? 'unknown' : reasons.size ? 'partial' : 'complete',
    synchronization,
    reasonCode: batch.unavailableVaults.length
      ? 'INCOMPLETE_VAULTS'
      : reasons.has('GRAPH_NODE_LIMIT')
        ? 'GRAPH_NODE_LIMIT'
        : (reasons.values().next().value ?? null)
  }
}
