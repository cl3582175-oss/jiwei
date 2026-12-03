import {
  isRegisteredReadScope,
  isRegisteredReadSnapshot,
  registeredPage,
  registeredSummary,
  registeredDetail,
  activeHealthRegistryId
} from './vaultReader'
import {
  known,
  unknown,
  summarizeHealthRows,
  sourceRowIn,
  selectedHealthRowsIn,
  stateStampIn,
  readHealthMetadataSnapshot
} from './readModels'
import { visibleReadRoot, type HealthReadContext } from './readContext'
import { createHash } from 'node:crypto'
import { v7 as uuidv7 } from 'uuid'
import type Database from 'better-sqlite3'
import type { HealthScope, HealthFilters, HealthSourceRow, SourceRef, PageResult, Selection } from '@shared/knowledgeHealth'
import { healthInputs, type HealthInput } from '@shared/knowledgeHealthSchemas'
import { healthContext, healthOperation, visibleRoot, rootKey } from './healthContext'
import { healthCheckTasks } from './checks'
import { sourceIssues } from './issues'
import { readHealthEvidence } from './healthEvidence'

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export function currentScope(scope: HealthScope) {
  const context = healthContext()
  if (scope.type === 'all-accessible') throw new Error('UNSUPPORTED')
  if (scope.type === 'vault' && scope.vaultId !== context.vaultId) throw new Error('VAULT_UNAVAILABLE')
  return context
}
function sourceRow(ref: SourceRef, conversationId?: string) {
  return sourceRowIn(healthContext(), ref, conversationId, true)
}
export function selectedHealthRows(scope: HealthScope, filters: HealthFilters): HealthSourceRow[] {
  return selectedHealthRowsIn(currentScope(scope), filters)
}
type Snapshot = {
  connection: Database.Database
  vaultId: string
  scope: HealthScope
  filterDigest: string
  stamp: string
  refs: SourceRef[]
  expiresAt: number
}
const snapshots = new Map<string, Snapshot>()
const cursors = new Map<string, { snapshotId: string; kind: string; offset: number; itemDigest: string }>()
function stateStamp(context: HealthReadContext = healthContext()) {
  return stateStampIn(context)
}
function prune() {
  for (const [id, snapshot] of snapshots) if (!snapshot.connection.open || snapshot.expiresAt <= Date.now()) snapshots.delete(id)
  while (snapshots.size >= 128) snapshots.delete(snapshots.keys().next().value!)
  for (const [id, cursor] of cursors) if (!snapshots.has(cursor.snapshotId)) cursors.delete(id)
  while (cursors.size >= 512) cursors.delete(cursors.keys().next().value!)
}
function validateSnapshot(id: string, context: HealthReadContext = healthContext()): Snapshot {
  prune()
  const snapshot = snapshots.get(id)
  if (
    !snapshot ||
    snapshot.connection !== context.connection ||
    snapshot.vaultId !== context.vaultId ||
    snapshot.stamp !== stateStamp(context)
  )
    throw new Error('STALE_INPUT')
  snapshot.refs.forEach((ref) => visibleReadRoot(context, ref))
  return snapshot
}
export function selectedCheckRefs(selection: Selection): SourceRef[] {
  if (selection.type === 'filter' && isRegisteredReadSnapshot(selection.filterSnapshotId)) throw new Error('READ_ONLY_SCOPE')
  const refs = selection.type === 'ids' ? selection.refs : validateSnapshot(selection.filterSnapshotId).refs
  const unique = [...new Map(refs.map((ref) => [rootKey(ref), ref])).values()]
  unique.forEach((ref) => visibleRoot(ref))
  return unique
}
export function pageHealth<T>(
  kind: string,
  input: { scope: HealthScope; filters: HealthFilters; cursor?: string; pageSize?: number },
  items: T[],
  refs: SourceRef[],
  readContext?: HealthReadContext
): PageResult<T> {
  prune()
  const filterDigest = digest(
      Object.fromEntries(
        Object.entries(input.filters)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, value]) => [key, Array.isArray(value) ? [...new Set(value)].sort() : value])
      )
    ),
    itemDigest = digest(items),
    context = readContext ?? currentScope(input.scope)
  let offset = 0,
    snapshotId: string
  if (input.cursor) {
    const cursor = cursors.get(input.cursor)
    if (!cursor || cursor.kind !== kind || cursor.itemDigest !== itemDigest) throw new Error('STALE_INPUT')
    const snapshot = validateSnapshot(cursor.snapshotId, context)
    if (snapshot.filterDigest !== filterDigest || digest(snapshot.scope) !== digest(input.scope)) throw new Error('STALE_INPUT')
    snapshotId = cursor.snapshotId
    offset = cursor.offset
  } else {
    snapshotId = uuidv7()
    snapshots.set(snapshotId, {
      connection: context.connection,
      vaultId: context.vaultId,
      scope: input.scope,
      filterDigest,
      stamp: stateStamp(context),
      refs: structuredClone(refs),
      expiresAt: Date.now() + 300_000
    })
  }
  const end = offset + (input.pageSize ?? 50)
  const nextCursor = end < items.length ? uuidv7() : null
  if (nextCursor) cursors.set(nextCursor, { snapshotId, kind, offset: end, itemDigest })
  return {
    items: items.slice(offset, end),
    nextCursor,
    total:
      kind === 'issues' && refs.some((ref) => sourceRowIn(context, ref).issueCount.state !== 'known')
        ? unknown('NOT_ALL_CHECKED')
        : known(items.length, kind === 'issues' ? 'issue' : 'source'),
    filterSnapshotId: snapshotId
  }
}
export function listSources(raw: HealthInput<'listSources'>) {
  return healthOperation('listSources', raw, () => {
    const input = healthInputs.listSources.parse(raw)
    if (isRegisteredReadScope(input.scope)) return registeredPage('sources', input)
    return readHealthMetadataSnapshot(currentScope(input.scope), (context) => {
      const rows = selectedHealthRowsIn(context, input.filters)
      return pageHealth(
        'sources',
        input,
        rows,
        rows.map((row) => row.ref),
        context
      )
    })
  })
}
export function summary(raw: HealthInput<'summary'>) {
  return healthOperation('summary', raw, () => {
    const input = healthInputs.summary.parse(raw)
    if (isRegisteredReadScope(input.scope)) return registeredSummary(input.scope, input.filters)
    return readHealthMetadataSnapshot(currentScope(input.scope), (context) => {
      const rows = selectedHealthRowsIn(context, input.filters)
      return {
        vaults: [summarizeHealthRows(context.vaultId, rows, healthCheckTasks(rows.map((row) => row.ref)))],
        unavailableVaults: []
      }
    })
  })
}
export function sourceDetail(raw: HealthInput<'sourceDetail'>) {
  return healthOperation('sourceDetail', raw, async () => {
    const { ref, conversationId } = healthInputs.sourceDetail.parse(raw)
    if (ref.vaultId !== activeHealthRegistryId()) return registeredDetail(ref, conversationId)
    const evidence = await readHealthEvidence(ref, conversationId)
    try {
      evidence.assertCurrent()
      const row = sourceRow(ref, conversationId),
        { createdAt: _createdAt, origin: _origin, ...base } = row
      const epoch = healthContext()
        .connection.prepare('SELECT epoch FROM source_input_epochs WHERE root_type=? AND root_id=?')
        .get(ref.entityType, ref.entityId) as { epoch: number } | undefined
      if (!epoch) throw new Error('STALE_INPUT')
      return {
        ...base,
        capabilities: evidence.revision?.sourceIR?.capabilities ?? base.capabilities,
        inventory: [evidence.inventory],
        coverageMeasurements: evidence.coverageMeasurements,
        projectionTokenMeasurements: evidence.projectionTokenMeasurements,
        nativeRisks: sourceIssues(ref, conversationId),
        activeRevisionId: evidence.revision?.revision.id ?? null,
        sourceEpoch: epoch!.epoch,
        actions: [
          { action: 'check' as const, enabled: !conversationId, reasonCode: conversationId ? 'READ_ONLY_SCOPE' : null },
          { action: 'reprocess' as const, enabled: false, reasonCode: 'UNSUPPORTED' },
          { action: 'correct' as const, enabled: false, reasonCode: 'UNSUPPORTED' },
          { action: 'open_original' as const, enabled: false, reasonCode: 'UNSUPPORTED' }
        ]
      }
    } finally {
      evidence.release()
    }
  })
}
