import type Database from 'better-sqlite3'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { assertKnowledgeConnection } from '../../db/knowledgeConnection'
import { readDatabaseChangeStamp, readQuery } from '../../db/readQuery'
import { readRetrievalDataStamp } from '../../db/representationMetadata'
import { readBootConfig } from '../../lib/config'

const registeredTransactions = new WeakMap<Database.Database, { vaultId: string; path: string; admissionCurrent?: () => boolean }>()

/** Each preparation step reads a registered, committed version. No SQLite
 * transaction remains open while the caller yields between steps. */
export function openKnowledgeReadSnapshot(connection: Database.Database, vaultId: string) {
  if (connection.inTransaction) return null
  const stamp = readRetrievalDataStamp(connection),
    allowFixture = process.env.JIWEI_TEST_NETWORK === '1'
  if (stamp === null) return null
  const current = () =>
    connection.open && readRetrievalDataStamp(connection) === stamp && (process.env.JIWEI_TEST_NETWORK === '1') === allowFixture
  const check = () => {
    if (!current()) throw new Error('KNOWLEDGE_READ_CHANGED')
  }
  return {
    stamp,
    allowFixture,
    current,
    check,
    read<T>(operation: () => T): T {
      if (connection.inTransaction) throw new Error('KNOWLEDGE_READ_CHANGED')
      const result = withRegisteredKnowledgeRead(connection, vaultId, () => {
        check()
        return operation()
      })
      check()
      return result
    }
  }
}

/** Namespace attestation shared by root permissions and dependency traversal.
 * Keep desktop configuration outside the low-level SQLite connection opener.
 * Registration grants no content read or cached ACL decision. */
export function assertRegisteredKnowledgeConnection(connection: Database.Database, vaultId: string): string {
  const active = registeredTransactions.get(connection)
  if (active?.vaultId === vaultId && connection.open && connection.inTransaction) return active.path
  return attestRegistration(connection, vaultId, readBootConfig())
}

/** Capture only from the live registered admission. The returned proof is
 * unusable until the outer transaction commits and its original data survives. */
export function captureKnowledgeAdmission(connection: Database.Database, vaultId: string): (() => boolean) | undefined {
  const active = registeredTransactions.get(connection)
  return connection.inTransaction && active?.vaultId === vaultId ? active.admissionCurrent : undefined
}

function attestRegistration(connection: Database.Database, vaultId: string, config: ReturnType<typeof readBootConfig>): string {
  const list = config.vaults ?? [],
    entries = list.filter((vault) => vault.id === vaultId),
    main = assertKnowledgeConnection(connection)
  try {
    if (entries.length !== 1) throw new Error('UNTRUSTED_VAULT')
    let selectedMain: string | undefined,
      registrations = 0
    // The connection owner already returned the live canonical main; resolve
    // each registry entry once for this attestation.
    for (const vault of list) {
      try {
        const registeredMain = realpathSync(join(vault.path, 'jiwei.db'))
        if (vault === entries[0]) selectedMain = registeredMain
        if (registeredMain === main) registrations++
      } catch {
        // An unrelated offline entry grants no alias or selected registration.
      }
    }
    if (selectedMain !== main || registrations !== 1) throw new Error('UNTRUSTED_VAULT')
    return main
  } catch {
    throw new Error('UNTRUSTED_VAULT')
  }
}

function assertRegistrationCurrent(connection: Database.Database, vaultId: string, path: string, dataDir: string | undefined): void {
  const config = readBootConfig()
  if (attestRegistration(connection, vaultId, config) !== path || config.dataDir !== dataDir) throw new Error('UNTRUSTED_VAULT')
}

/** Search admission owns its synchronous snapshot and reader pin insertion.
 * Each root applies live policy in that snapshot. Only registration is shared. */
export function withRegisteredKnowledgeAdmission<T>(connection: Database.Database, vaultId: string, admit: () => T): T {
  if (connection.inTransaction) return connection.transaction(admit)()
  const config = readBootConfig(),
    path = attestRegistration(connection, vaultId, config),
    before = readDatabaseChangeStamp(connection, 'external')
  if (before === null) return connection.transaction(admit)()
  const dataStamp = readRetrievalDataStamp(connection),
    fixturePermission = process.env.JIWEI_TEST_NETWORK === '1'
  let committed = false
  const admissionCurrent = () =>
    committed &&
    dataStamp !== null &&
    readRetrievalDataStamp(connection) === dataStamp &&
    (process.env.JIWEI_TEST_NETWORK === '1') === fixturePermission
  const assertUnchanged = () => {
    if (readDatabaseChangeStamp(connection, 'external') !== before) throw new Error('KNOWLEDGE_READ_CHANGED')
  }
  const admitted = connection.transaction(() => {
    assertUnchanged()
    registeredTransactions.set(connection, { vaultId, path, admissionCurrent })
    try {
      const result = admit()
      if (result != null && typeof (result as { then?: unknown }).then === 'function')
        throw new Error('SYNCHRONOUS_KNOWLEDGE_READ_REQUIRED')
      if (!connection.inTransaction) throw new Error('KNOWLEDGE_READ_CHANGED')
      assertRegistrationCurrent(connection, vaultId, path, config.dataDir)
      assertUnchanged()
      return result
    } finally {
      registeredTransactions.delete(connection)
    }
  })()
  assertRegistrationCurrent(connection, vaultId, path, config.dataDir)
  assertUnchanged()
  committed = true
  return admitted
}

/** Reuse registration only within the queue owner's synchronous write transaction.
 * Reattest the live registry before the database can commit. */
export function withRegisteredKnowledgeWrite<T>(connection: Database.Database, vaultId: string, write: () => T): T {
  if (!connection.inTransaction || connection.readonly || registeredTransactions.has(connection))
    throw new Error('REGISTERED_KNOWLEDGE_COMMIT_REQUIRED')
  const config = readBootConfig(),
    path = attestRegistration(connection, vaultId, config)
  registeredTransactions.set(connection, { vaultId, path })
  try {
    const result = write()
    if (result != null && typeof (result as { then?: unknown }).then === 'function') throw new Error('ASYNC_COMMIT_FORBIDDEN')
    if (!connection.inTransaction) throw new Error('REGISTERED_KNOWLEDGE_COMMIT_REQUIRED')
    assertRegistrationCurrent(connection, vaultId, path, config.dataDir)
    return result
  } finally {
    registeredTransactions.delete(connection)
  }
}

/** Main-only synchronous authority reads. Every root still applies its actual
 * rules and retention checks. Reuse only the file and registry attestation while
 * a read-only snapshot is open, then recheck the live owner before returning it. */
export function withRegisteredKnowledgeRead<T>(connection: Database.Database, vaultId: string, read: () => T): T {
  const synchronous = (): T => {
    const result = read()
    if (result != null && typeof (result as { then?: unknown }).then === 'function') throw new Error('SYNCHRONOUS_KNOWLEDGE_READ_REQUIRED')
    return result
  }
  // An existing SQLite snapshot can hide another writer's commit. Only its
  // outer owner can inspect the latest state after that transaction releases.
  if (connection.inTransaction) return synchronous()
  const config = readBootConfig(),
    path = attestRegistration(connection, vaultId, config),
    before = readDatabaseChangeStamp(connection)
  if (before === null) return connection.transaction(synchronous)()
  const epoch = () =>
    (readQuery(connection, 'SELECT epoch FROM main.access_policy_revision WHERE singleton=1').get() as { epoch: number } | undefined)?.epoch
  const policyEpoch = epoch()
  if (typeof policyEpoch !== 'number' || !Number.isSafeInteger(policyEpoch) || policyEpoch < 0) throw new Error('POLICY_EPOCH_UNAVAILABLE')
  const assertUnchanged = () => {
    if (epoch() !== policyEpoch || readDatabaseChangeStamp(connection) !== before) throw new Error('KNOWLEDGE_READ_CHANGED')
  }
  const queryOnly = connection.pragma('query_only', { simple: true }) === 1
  if (!queryOnly) connection.pragma('query_only=ON')
  try {
    const result = connection.transaction(() => {
      assertUnchanged()
      registeredTransactions.set(connection, { vaultId, path })
      try {
        const result = synchronous()
        if (!connection.inTransaction) throw new Error('KNOWLEDGE_READ_CHANGED')
        assertUnchanged()
        return result
      } finally {
        registeredTransactions.delete(connection)
      }
    })()
    assertRegistrationCurrent(connection, vaultId, path, config.dataDir)
    assertUnchanged()
    return result
  } finally {
    if (!queryOnly && connection.open) connection.pragma('query_only=OFF')
  }
}
