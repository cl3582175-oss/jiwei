import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { GovernanceView } from '@shared/knowledgeHealth'
import { healthInputs, type HealthInput } from '@shared/knowledgeHealthSchemas'
import { readCurrentUserId } from '../device'
import { healthContext, healthOperation } from './healthContext'
import { stateStampIn, unknown } from './readModels'
import { activeHealthRegistryId, isRegisteredReadScope } from './vaultReader'
import { healthPageStart, nextHealthCursor } from './healthPages'
import { DuplicateGroupsService } from './duplicates'
import { readConflictGovernanceIn } from './claims'
import { readKnowledgeGapGovernanceIn } from './gaps'
import { GovernanceReader } from './governance'
import { readGovernanceGraphWindow, type GovernanceWindowRead } from './governanceGraphWindow'
import { readGovernanceCollectionWindow } from './governanceCollectionWindow'
import { registeredGraphGovernanceView } from './registeredGraphView'

type Input = HealthInput<'governanceView'>
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
function mutationStamp(connection: Database.Database): unknown {
  // Local writes and changes committed through another connection both
  // invalidate this connection-bound continuation. These SQLite counters are
  // freshness facts, never item counts or permission grants.
  return [connection.prepare('SELECT total_changes() n').get(), connection.pragma('data_version', { simple: true })]
}
/** Current and registered collection windows call the same real domain algorithms. */
function readCurrentWindow(context: ReturnType<typeof healthContext>, input: Input, actor: string, offset: number, probeOnly = false) {
  if (input.kind === 'graph_layers') {
    const lineage = new GovernanceReader(context.connection, context.vaultId, actor)
    return readGovernanceGraphWindow(context, input, offset, (ref) => lineage.lineage({ ref }), probeOnly)
  }
  return readGovernanceCollectionWindow(
    context,
    input,
    actor,
    offset,
    {
      duplicate: input.kind === 'duplicates' ? new DuplicateGroupsService(context, actor) : undefined,
      conflict: (id) => readConflictGovernanceIn(context, actor, id),
      gap: (id) => readKnowledgeGapGovernanceIn(context, actor, id)
    },
    probeOnly
  )
}
export function readCurrentGovernanceView(input: Input, actor: string, registryState: unknown = null): GovernanceView {
  const context = healthContext(),
    db = context.connection
  return db.transaction(() => {
    const digest = hash([
        actor,
        input.scope,
        input.filters,
        input.kind,
        input.nodeLimit ?? 100,
        input.pageSize ?? 50,
        registryState,
        stateStampIn(context),
        mutationStamp(db)
      ]),
      page = healthPageStart(db, digest, input.cursor),
      window = readCurrentWindow(context, input, actor, page.offset)
    return {
      items: {
        items: window.records.map((record) => record.item),
        nextCursor:
          window.nextOffset === null ? null : nextHealthCursor(db, digest, { offset: window.nextOffset, expiresAt: page.expiresAt }),
        total: unknown('GOVERNANCE_TOTAL_NOT_MEASURED')
      },
      state: window.state,
      synchronization: window.synchronization,
      reasonCode: window.reasonCode
    }
  })()
}

export function governanceView(raw: Input) {
  return healthOperation('governanceView', raw, async () => {
    const input = healthInputs.governanceView.parse(raw),
      actor = readCurrentUserId()
    if (!actor) throw new Error('RESTRICTED')
    if (!isRegisteredReadScope(input.scope)) return readCurrentGovernanceView(input, actor)
    const currentVaultId = activeHealthRegistryId()
    if (!currentVaultId) throw new Error('VAULT_UNAVAILABLE')
    return registeredGraphGovernanceView(input, actor, currentVaultId, (offset, probeOnly): GovernanceWindowRead => {
      const original = healthContext()
      if (original.vaultId !== currentVaultId) throw new Error('PERMISSION_CHANGED')
      const db = original.connection,
        before = db.pragma('data_version', { simple: true }),
        data = db.transaction(() => ({
          window: readCurrentWindow(original, input, actor, offset, probeOnly),
          snapshot: hash([actor, stateStampIn(original), mutationStamp(db)])
        }))()
      if (db.pragma('data_version', { simple: true }) !== before) throw new Error('STALE_INPUT')
      return data
    })
  })
}
