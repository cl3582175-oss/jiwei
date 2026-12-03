import { compareHealthIssues } from './issueRead'
import { app, utilityProcess } from 'electron'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { v7 as uuidv7 } from 'uuid'
import type Database from 'better-sqlite3'
import type { GovernanceReadInput, LineagePage, HistoryPage } from '@shared/knowledgeGovernance'
import { healthInputs, type HealthInput } from '@shared/knowledgeHealthSchemas'
import type { HealthOutputs } from '@shared/knowledgeHealth'
import type { ClaimReviewView } from '@shared/knowledgeClaims'
import type { ClaimReadChannel } from './claimReadEngine'
import type { RegisteredDomainOperation, RegisteredDomainRequest } from './registeredDomainProtocol'
import type { GovernanceWindowRead } from './governanceGraphWindow'
import { readCurrentUserId } from '../device'
import type {
  HealthScope,
  HealthFilters,
  HealthSummary,
  PageResult,
  HealthSourceRow,
  HealthIssue,
  SourceRef
} from '@shared/knowledgeHealth'
import { getSqlite, onDatabaseClosing, dataDir } from '../../db'
import { readHealthRegistry, registryDigest } from './vaultRegistryRead'
import { VaultReadPool } from './vaultReadPool'
import type { VaultReadData, VaultReadRequest } from './vaultReadProtocol'
import { rootKey } from './readContext'
import { known, unknown, summarizeHealthRows } from './readModels'
let pool: VaultReadPool | undefined
function readerPool(): VaultReadPool {
  if (!pool) {
    pool = new VaultReadPool(() => {
      const child = utilityProcess.fork(join(__dirname, 'healthReader.js'), [], { serviceName: 'jiwei-health-reader', stdio: 'ignore' })
      // Acknowledge delivery before the one-shot child exits; never rely on
      // process.exit flushing a pending native-port result.
      child.on('message', () => child.postMessage({ close: true }))
      child.on('error', () => {
        /* Exit owns the safe failure; do not log diagnostic payloads. */
      })
      return child
    })
    onDatabaseClosing(() => {
      pool?.cancelAll()
      snapshots.clear()
      cursors.clear()
      governanceCursors.clear()
    })
    app.once('before-quit', () => pool?.cancelAll())
  }
  return pool
}
const configFile = () => join(app.getPath('userData'), 'jiwei-config.json')
/** Cheap dispatch only. The actual current/foreign owner still performs attestation. */
export function activeHealthRegistryId(): string | undefined {
  const registry = readHealthRegistry(configFile())
  const candidates = registry.vaults.filter((v) => v.path === dataDir())
  return candidates.length === 1 ? candidates[0].id : undefined
}
export function isRegisteredReadScope(scope: HealthScope): boolean {
  return scope.type === 'all-accessible' || (scope.type === 'vault' && scope.vaultId !== activeHealthRegistryId())
}
type ReadBatch = {
  connection: Database.Database
  registry: string
  scope: HealthScope
  data: VaultReadData[]
  unavailableVaults: HealthSummary['unavailableVaults']
}
export async function readScope(scope: HealthScope, filters: HealthFilters, detail?: VaultReadRequest['detail']): Promise<ReadBatch> {
  const connection = getSqlite(),
    file = configFile(),
    registry = readHealthRegistry(file),
    stamp = registryDigest(registry)
  const entries = scope.type === 'vault' ? registry.vaults.filter((v) => v.id === scope.vaultId) : registry.vaults
  if (!entries.length) throw new Error('VAULT_UNAVAILABLE')
  // Both the sample and final verification share the original per-vault budget.
  const requests = entries.map((entry) => ({
    configFile: file,
    registryDigest: stamp,
    vaultId: entry.id,
    filters,
    deadline: performance.now() + 5000,
    ...(detail ? { detail } : {})
  }))
  const assertParent = () => {
    if (!connection.open || getSqlite() !== connection) throw new Error('STALE_INPUT')
    if (registryDigest(readHealthRegistry(file)) !== stamp) throw new Error('PERMISSION_CHANGED')
  }
  const sampled = await Promise.all(requests.map(async (request) => ({ request, reply: await readerPool().read(request) })))
  assertParent()
  const replies = await Promise.all(
    sampled.map(async ({ request, reply }) => {
      if (!reply.ok) return { vaultId: request.vaultId, reply }
      const verified = await readerPool().read({ ...request, verifyStamp: reply.data.stamp })
      return { vaultId: request.vaultId, reply: verified.ok ? reply : verified }
    })
  )
  // No foreign realpath/stat/SQLite operation occurs in the parent, even on revalidation.
  assertParent()
  return {
    connection,
    registry: stamp,
    scope,
    data: replies.flatMap(({ reply }) => (reply.ok ? [reply.data] : [])),
    unavailableVaults: replies.flatMap(({ vaultId, reply }) => (reply.ok ? [] : [{ vaultId, reasonCode: reply.reasonCode }]))
  }
}
export async function registeredSummary(scope: HealthScope, filters: HealthFilters): Promise<HealthSummary> {
  const batch = await readScope(scope, filters)
  return {
    vaults: batch.data.map((data) =>
      summarizeHealthRows(data.vaultId, data.rows, [], {
        state: 'unavailable',
        value: null,
        reasonCode: 'READ_ONLY_TASK_OWNER_UNAVAILABLE'
      })
    ),
    unavailableVaults: batch.unavailableVaults
  }
}
/** Only operation selectors and opaque continuation facts cross this boundary.
 * Files and SQLite remain in the attested one-shot owner and its shared pool. */
export async function registeredDomain<K extends RegisteredDomainOperation>(
  operation: K,
  raw: HealthInput<K>,
  actor: string
): Promise<HealthOutputs[K]> {
  const input = healthInputs[operation].parse(raw),
    connection = getSqlite(),
    file = configFile(),
    registry = readHealthRegistry(file),
    stamp = registryDigest(registry)
  if (registry.vaults.filter((entry) => entry.id === input.vaultId).length !== 1) throw new Error('VAULT_UNAVAILABLE')
  const fields: [string, string][] =
      operation === 'readClaimReview'
        ? [
            ['claims', 'claimsCursor'],
            ['conflicts', 'conflictsCursor'],
            ['evidence', 'evidenceCursor'],
            ['answer', 'answerCursor']
          ]
        : [[operation === 'readClaimReviewHistory' ? 'history' : operation === 'readClaimModelJobs' ? 'model-jobs' : 'page', 'cursor']],
    selector = { ...input } as Record<string, unknown>,
    tokens = new Map(
      fields.map(([channel, field]) => [channel, typeof selector[field] === 'string' ? (selector[field] as string) : undefined])
    )
  for (const [, field] of fields) delete selector[field]
  prune()
  const identities = new Map(fields.map(([channel]) => [channel, digest([operation, selector, actor, channel])])),
    previous = new Map(
      fields.map(([channel]) => {
        const token = tokens.get(channel),
          entry = token ? governanceCursors.get(token) : undefined
        if (token && (!entry || entry.connection !== connection || entry.registry !== stamp || entry.request !== identities.get(channel)))
          throw new Error('STALE_INPUT')
        return [channel, entry] as const
      })
    ),
    snapshots = [...new Set([...previous.values()].flatMap((entry) => (entry ? [entry.digest] : [])))]
  if (snapshots.length > 1) throw new Error('STALE_INPUT')
  const assert = () => {
    if (!connection.open || getSqlite() !== connection || readCurrentUserId() !== actor) throw new Error('PERMISSION_CHANGED')
    if (registryDigest(readHealthRegistry(file)) !== stamp) throw new Error('PERMISSION_CHANGED')
  }
  assert()
  const request: VaultReadRequest = {
      configFile: file,
      registryDigest: stamp,
      vaultId: input.vaultId,
      filters: {},
      deadline: performance.now() + 5000,
      domain: {
        operation,
        input: selector,
        actor,
        offset: previous.get('page')?.offset ?? 0,
        offsets: Object.fromEntries(
          [...previous].filter(([channel]) => channel !== 'page').map(([channel, entry]) => [channel, entry?.offset ?? 0])
        ),
        ...(snapshots[0] ? { expectedSnapshot: snapshots[0] } : {})
      } as RegisteredDomainRequest
    },
    sampled = await readerPool().read(request)
  assert()
  if (!sampled.ok) throw new Error(sampled.reasonCode)
  const verified = await readerPool().read({ ...request, verifyStamp: sampled.data.stamp })
  assert()
  if (!verified.ok) throw new Error(verified.reasonCode)
  const result = sampled.data.domain
  if (sampled.data.vaultId !== input.vaultId || !result || result.operation !== operation) throw new Error('VAULT_UNAVAILABLE')
  const nextTokens = new Map(
      fields.map(([channel]) => {
        const nextOffset = channel === 'page' ? result.nextOffset : (result.nextOffsets?.[channel as ClaimReadChannel] ?? null),
          token = nextOffset === null ? null : uuidv7()
        if (token)
          governanceCursors.set(token, {
            connection,
            registry: stamp,
            request: identities.get(channel)!,
            digest: result.snapshot,
            offset: nextOffset!,
            expiresAt: previous.get(channel)?.expiresAt ?? performance.now() + 300000
          })
        return [channel, token] as const
      })
    ),
    value = result.value
  if (operation === 'readClaimReview') {
    const view = value as ClaimReviewView
    return {
      ...view,
      pages: Object.fromEntries(
        fields.map(([channel]) => [
          channel,
          {
            ...view.pages[channel as keyof ClaimReviewView['pages']],
            cursor: tokens.get(channel) ?? null,
            nextCursor: nextTokens.get(channel) ?? null
          }
        ])
      )
    } as HealthOutputs[K]
  }
  const channel = fields[0][0],
    nextCursor = nextTokens.get(channel) ?? null
  if (operation === 'readEvaluationCost' || operation === 'answerEvidence') return value as HealthOutputs[K]
  if (operation === 'readEvaluationBreakdown' || operation === 'listEvaluationDefinitions')
    return { ...value, nextCursor } as HealthOutputs[K]
  if (operation === 'evaluationDetail')
    return { ...value, cells: { ...('cells' in value ? value.cells : {}), nextCursor } } as HealthOutputs[K]
  return (
    operation === 'readKnowledgeGaps'
      ? { ...value, items: { ...('items' in value ? value.items : {}), nextCursor } }
      : operation === 'readDuplicateUnitText'
        ? { ...value, nextCursor }
        : { ...value, page: { ...('page' in value ? value.page : {}), cursor: tokens.get(channel) ?? null, nextCursor } }
  ) as HealthOutputs[K]
}
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
type Snapshot = {
  connection: Database.Database
  scopeDigest: string
  filterDigest: string
  registry: string
  state: string
  refs: SourceRef[]
  expiresAt: number
}
const snapshots = new Map<string, Snapshot>()
const cursors = new Map<string, { snapshot: string; kind: string; offset: number; items: string }>()
const governanceCursors = new Map<
  string,
  { connection: Database.Database; registry: string; request: string; digest: string; offset: number; expiresAt: number }
>()
function prune(): void {
  for (const [id, snapshot] of snapshots) if (!snapshot.connection.open || snapshot.expiresAt <= performance.now()) snapshots.delete(id)
  while (snapshots.size >= 128) snapshots.delete(snapshots.keys().next().value!)
  for (const [id, cursor] of cursors) if (!snapshots.has(cursor.snapshot)) cursors.delete(id)
  while (cursors.size >= 512) cursors.delete(cursors.keys().next().value!)
  for (const [id, cursor] of governanceCursors)
    if (!cursor.connection.open || cursor.expiresAt <= performance.now()) governanceCursors.delete(id)
  while (governanceCursors.size >= 512) governanceCursors.delete(governanceCursors.keys().next().value!)
}
/** Receipt conveys origin only, never grants permission to write an all-library selection. */
export function isRegisteredReadSnapshot(id: string): boolean {
  prune()
  return snapshots.has(id)
}
export async function registeredPage<K extends 'sources' | 'issues'>(
  kind: K,
  input: { scope: HealthScope; filters: HealthFilters; cursor?: string; pageSize?: number }
): Promise<PageResult<K extends 'sources' ? HealthSourceRow : HealthIssue>> {
  const batch = await readScope(input.scope, input.filters)
  prune()
  const rows = batch.data.flatMap((data) => data.rows).sort((a, b) => rootKey(a.ref).localeCompare(rootKey(b.ref)))
  const items = (kind === 'sources' ? rows : batch.data.flatMap((data) => data.issues).sort(compareHealthIssues)) as (K extends 'sources'
    ? HealthSourceRow
    : HealthIssue)[]
  const filterDigest = digest(
    Object.fromEntries(
      Object.entries(input.filters)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => [key, Array.isArray(value) ? [...new Set(value)].sort() : value])
    )
  )
  const scopeDigest = digest(input.scope),
    state = digest([batch.data.map((d) => [d.vaultId, d.stamp]), batch.unavailableVaults]),
    itemDigest = digest(items)
  let offset = 0,
    id: string
  if (input.cursor) {
    const cursor = cursors.get(input.cursor),
      snapshot = cursor && snapshots.get(cursor.snapshot)
    if (
      !cursor ||
      !snapshot ||
      cursor.kind !== kind ||
      cursor.items !== itemDigest ||
      snapshot.connection !== batch.connection ||
      snapshot.registry !== batch.registry ||
      snapshot.scopeDigest !== scopeDigest ||
      snapshot.filterDigest !== filterDigest ||
      snapshot.state !== state
    )
      throw new Error('STALE_INPUT')
    id = cursor.snapshot
    offset = cursor.offset
  } else {
    id = uuidv7()
    snapshots.set(id, {
      connection: batch.connection,
      registry: batch.registry,
      scopeDigest,
      filterDigest,
      state,
      refs: rows.map((r) => ({ ...r.ref })),
      expiresAt: performance.now() + 300_000
    })
  }
  const end = offset + (input.pageSize ?? 50),
    nextCursor = end < items.length ? uuidv7() : null
  if (nextCursor) cursors.set(nextCursor, { snapshot: id, kind, offset: end, items: itemDigest })
  return {
    items: items.slice(offset, end),
    nextCursor,
    filterSnapshotId: id,
    unavailableVaults: batch.unavailableVaults,
    total: batch.unavailableVaults.length
      ? unknown('INCOMPLETE_VAULTS')
      : kind === 'issues' && rows.some((r) => r.issueCount.state !== 'known')
        ? unknown('NOT_ALL_CHECKED')
        : known(items.length, kind === 'issues' ? 'issue' : 'source')
  }
}
export async function registeredDetail(ref: SourceRef, conversationId?: string) {
  if (conversationId) throw new Error('READ_ONLY_SCOPE')
  const batch = await readScope({ type: 'vault', vaultId: ref.vaultId }, {}, { entityType: ref.entityType, entityId: ref.entityId })
  if (batch.unavailableVaults.length) throw new Error(batch.unavailableVaults[0].reasonCode)
  const detail = batch.data[0]?.detail
  if (!detail) throw new Error('VAULT_UNAVAILABLE')
  return detail
}

/** A body request remains inside the registered utility owner and original sample/verification budget. */
export async function registeredPreview(preview: NonNullable<VaultReadRequest['preview']>, signal?: AbortSignal): Promise<VaultReadData> {
  const connection = getSqlite(),
    file = configFile(),
    registry = registryDigest(readHealthRegistry(file))
  const request: VaultReadRequest = {
    configFile: file,
    registryDigest: registry,
    vaultId: preview.input.ref.vaultId,
    filters: {},
    deadline: performance.now() + 5000,
    preview
  }
  const assert = () => {
    if (!connection.open || getSqlite() !== connection) throw new Error('WRONG_VAULT')
    if (registryDigest(readHealthRegistry(file)) !== registry) throw new Error('PERMISSION_CHANGED')
  }
  const sampled = await readerPool().read(request, signal)
  assert()
  if (!sampled.ok) throw new Error(sampled.reasonCode)
  const expected = sampled.data.preview?.binding ?? preview.expected
  if (!expected) throw new Error('STALE_INPUT')
  const verified = await readerPool().read(
    { ...request, preview: { input: preview.input, expected, asset: sampled.data.asset ?? preview.asset, verifyOnly: true } },
    signal
  )
  assert()
  if (!verified.ok) throw new Error(verified.reasonCode)
  return sampled.data
}

/** Only opaque Main-owned tokens cross the UI boundary. Every continuation
 * resamples the registered domain and verifies it within the same 5 s budget. */
export async function registeredGovernance<K extends 'lineage' | 'history'>(
  kind: K,
  input: GovernanceReadInput,
  actor: string
): Promise<K extends 'lineage' ? LineagePage : HistoryPage> {
  const connection = getSqlite(),
    file = configFile(),
    registry = registryDigest(readHealthRegistry(file)),
    identity = digest([kind, { ...input, cursor: undefined }, actor])
  prune()
  const cursor = input.cursor ? governanceCursors.get(input.cursor) : undefined
  if (input.cursor && (!cursor || cursor.connection !== connection || cursor.registry !== registry || cursor.request !== identity))
    throw new Error('STALE_INPUT')
  const request: VaultReadRequest = {
    configFile: file,
    registryDigest: registry,
    vaultId: input.ref.vaultId,
    filters: {},
    deadline: performance.now() + 5000,
    governance: {
      kind,
      input: { ...input, cursor: undefined },
      actor,
      offset: cursor?.offset ?? 0,
      ...(cursor ? { expectedDigest: cursor.digest } : {})
    }
  }
  const assert = () => {
    if (!connection.open || getSqlite() !== connection) throw new Error('PERMISSION_CHANGED')
    if (registryDigest(readHealthRegistry(file)) !== registry || readCurrentUserId() !== actor) throw new Error('PERMISSION_CHANGED')
  }
  assert()
  const sampled = await readerPool().read(request)
  assert()
  if (!sampled.ok) throw new Error(sampled.reasonCode)
  const verified = await readerPool().read({ ...request, verifyStamp: sampled.data.stamp })
  assert()
  if (!verified.ok) throw new Error(verified.reasonCode)
  const result = sampled.data.governance
  if (!result || result.kind !== kind) throw new Error('VAULT_UNAVAILABLE')
  const nextCursor = result.nextOffset === null ? null : uuidv7()
  if (nextCursor)
    governanceCursors.set(nextCursor, {
      connection,
      registry,
      request: identity,
      digest: sampled.data.stamp,
      offset: result.nextOffset!,
      expiresAt: cursor?.expiresAt ?? performance.now() + 300000
    })
  return { ...result.page, nextCursor } as K extends 'lineage' ? LineagePage : HistoryPage
}

/** Actual foreign domain windows, each sampled and verified under its original
 * per-vault deadline. Main never opens/stat's a foreign path. */
export async function readRegisteredGraphWindows(
  input: HealthInput<'governanceView'>,
  actor: string,
  currentVaultId: string,
  prior: ReadonlyMap<string, { offset: number | null; snapshot: string }>
): Promise<{
  connection: Database.Database
  registry: string
  vaultIds: string[]
  windows: Map<string, GovernanceWindowRead>
  unavailableVaults: HealthSummary['unavailableVaults']
  assertCurrent(): void
}> {
  const connection = getSqlite(),
    file = configFile(),
    registry = readHealthRegistry(file),
    stamp = registryDigest(registry),
    scope = input.scope,
    entries = scope.type === 'vault' ? registry.vaults.filter((entry) => entry.id === scope.vaultId) : registry.vaults
  if (!entries.length) throw new Error('VAULT_UNAVAILABLE')
  // Initialize connection-close cancellation even when only the current vault
  // is selected; constructing this pool starts no process.
  const reader = readerPool()
  const assert = () => {
    if (!connection.open || getSqlite() !== connection || readCurrentUserId() !== actor) throw new Error('PERMISSION_CHANGED')
    if (registryDigest(readHealthRegistry(file)) !== stamp) throw new Error('PERMISSION_CHANGED')
  }
  assert()
  const requests = entries
    .filter((entry) => entry.id !== currentVaultId)
    .map((entry): VaultReadRequest => {
      const previous = prior.get(entry.id)
      return {
        configFile: file,
        registryDigest: stamp,
        vaultId: entry.id,
        filters: input.filters,
        deadline: performance.now() + 5000,
        governanceGraph: {
          input: { ...input, cursor: undefined },
          actor,
          offset: previous?.offset ?? 0,
          probeOnly: previous?.offset === null,
          ...(previous?.snapshot ? { expectedSnapshot: previous.snapshot } : {})
        }
      }
    })
  const sampled = await Promise.all(requests.map(async (request) => ({ request, reply: await reader.read(request) })))
  assert()
  const replies = await Promise.all(
    sampled.map(async ({ request, reply }) => {
      if (!reply.ok) return { vaultId: request.vaultId, reply }
      // Re-read the real domain window. Freshness metadata never substitutes for
      // the current scoped body/trace/actor permissions of any emitted edge.
      const verified = await reader.read({ ...request, verifyStamp: reply.data.stamp })
      return { vaultId: request.vaultId, reply: verified.ok ? reply : verified }
    })
  )
  assert()
  const windows = new Map<string, GovernanceWindowRead>(),
    unavailableVaults: HealthSummary['unavailableVaults'] = []
  for (const { vaultId, reply } of replies) {
    if (reply.ok && reply.data.vaultId === vaultId && reply.data.governanceGraph) windows.set(vaultId, reply.data.governanceGraph)
    else unavailableVaults.push({ vaultId, reasonCode: reply.ok ? 'VAULT_UNAVAILABLE' : reply.reasonCode })
  }
  return { connection, registry: stamp, vaultIds: entries.map((entry) => entry.id), windows, unavailableVaults, assertCurrent: assert }
}
