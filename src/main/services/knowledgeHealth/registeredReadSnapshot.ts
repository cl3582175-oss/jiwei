import type Database from 'better-sqlite3'
import { statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { assertKnowledgeConnection } from '../../db/knowledgeConnection'
import type { KnowledgeAccess } from './accessPolicyTypes'

export type RegisteredReadVault = Readonly<{
  connection: Database.Database
  vaultId: string
  access: KnowledgeAccess
  assert(): void
}>

type FileFacts = readonly string[]
type Observation = { stamp: string; walState: 'absent' | 'empty' | 'frames' }

function facts(path: string, optional = false): { facts: FileFacts; size: bigint } | null {
  try {
    const value = statSync(path, { bigint: true })
    if (!value.isFile()) throw new Error('VAULT_UNAVAILABLE')
    return {
      facts: [value.dev, value.ino, value.size, value.mtimeNs, value.ctimeNs].map(String),
      size: value.size
    }
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new Error('VAULT_UNAVAILABLE', { cause: error })
  }
}

/** Freshness observation only: no content-completeness, permission or body
 * grant is issued. Paths come solely from this opened connection's receipt. */
export function observeRegisteredReadChange(connection: Database.Database): Observation {
  const path = assertKnowledgeConnection(connection),
    main = facts(path)!,
    wal = facts(path + '-wal', true),
    walState: Observation['walState'] = !wal ? 'absent' : wal.size <= 32n ? 'empty' : 'frames'
  // A read-only SQLite connection may create/remove an empty WAL. With no
  // frame (at most its 32-byte header), that lifecycle must not invalidate every
  // one-shot verification. Populated appearance/deletion remains distinct.
  const stamp = createHash('sha256')
    .update(JSON.stringify([main.facts, walState === 'frames' ? wal!.facts : null]))
    .digest('hex')
  return { stamp, walState }
}

/** Establish the SQLite read snapshot before observing auxiliary-file facts.
 * Every body/domain operation still owns its actual fresh authorization. */
export function readRegisteredSnapshot<T>(connection: Database.Database, assert: () => void, read: () => T) {
  const current = () => {
    if (!connection.open || !connection.readonly || !connection.pragma('query_only', { simple: true })) throw new Error('READ_ONLY_SCOPE')
    assert()
  }
  current()
  return connection.transaction(() => {
    current()
    if (!connection.prepare('SELECT epoch FROM access_policy_revision WHERE singleton=1').get()) throw new Error('SCHEMA_INCOMPATIBLE')
    const before = observeRegisteredReadChange(connection),
      value = read()
    current()
    const after = observeRegisteredReadChange(connection)
    if (before.stamp !== after.stamp) throw new Error('STALE_INPUT')
    return { value, changeStamp: after.stamp, walState: after.walState }
  })()
}

/** One isolated connection stays in the same snapshot across original-file
 * verification awaits. Reobserve the real DB/WAL before exposing its result. */
export async function readRegisteredAsyncSnapshot<T>(connection: Database.Database, assert: () => void, read: () => Promise<T>) {
  const current = () => {
    if (!connection.open || !connection.readonly || !connection.pragma('query_only', { simple: true })) throw new Error('READ_ONLY_SCOPE')
    assert()
  }
  current()
  if (connection.inTransaction) throw new Error('READ_SNAPSHOT_ALREADY_OPEN')
  connection.exec('BEGIN')
  try {
    if (!connection.prepare('SELECT epoch FROM access_policy_revision WHERE singleton=1').get()) throw new Error('SCHEMA_INCOMPATIBLE')
    const before = observeRegisteredReadChange(connection),
      value = await read()
    current()
    const after = observeRegisteredReadChange(connection)
    if (before.stamp !== after.stamp) throw new Error('STALE_INPUT')
    connection.exec('COMMIT')
    current()
    return { value, changeStamp: after.stamp, walState: after.walState }
  } catch (cause) {
    if (connection.open && connection.inTransaction) connection.exec('ROLLBACK')
    throw cause
  }
}
