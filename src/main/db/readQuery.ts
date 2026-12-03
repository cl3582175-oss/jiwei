import type Database from 'better-sqlite3'

const queries = new WeakMap<Database.Database, Map<string, Database.Statement>>()
const MAX_QUERIES = 64
const MAX_SQL_BYTES = 8192

/** Local and external SQLite changes, including DDL. Attached schemas and
 * uncommitted shared-cache reads have no main-only change proof. A caller
 * must verify outside a transaction before retaining a successful proof. */
export function readDatabaseChangeStamp(connection: Database.Database, mode: 'all' | 'external' = 'all'): string | null {
  if (
    connection.pragma('read_uncommitted', { simple: true }) !== 0 ||
    (connection.pragma('database_list') as { name: string }[]).some((database) => !['main', 'temp'].includes(database.name))
  )
    return null
  const data = connection.pragma('data_version', { simple: true }),
    schema = connection.pragma('schema_version', { simple: true }),
    temporarySchema = connection.pragma('temp.schema_version', { simple: true })
  const versions = [data, schema, temporarySchema]
  if (mode === 'all') versions.unshift((readQuery(connection, 'SELECT total_changes() AS n').get() as { n: number }).n)
  return versions.every((value) => typeof value === 'number' && Number.isSafeInteger(value)) ? JSON.stringify(versions) : null
}

/** Bounded native handles for constant internal SELECTs. No rows, bindings or
 * authority are cached: every get/all executes against the current connection.
 * SQLite reparses prepared statements when its schema changes. Do not expose a
 * mutable Statement (bind/pluck/raw/safeIntegers) to another query owner. */
export function readQuery(connection: Database.Database, sql: string) {
  function statement(): Database.Statement {
    if (!connection.open) {
      queries.delete(connection)
      return connection.prepare(sql) // Preserve the driver's closed-connection error.
    }
    let cache = queries.get(connection)
    if (!cache) queries.set(connection, (cache = new Map()))
    const previous = cache.get(sql)
    if (previous) {
      cache.delete(sql)
      cache.set(sql, previous)
      return previous
    }
    const next = connection.prepare(sql)
    if (!next.readonly) throw new Error('READ_QUERY_REQUIRES_READONLY_SQL')
    // Oversized/generated SQL is not retained, so a changing literal cannot
    // grow this cache unboundedly. Native reentrancy errors remain unchanged.
    if (Buffer.byteLength(sql) <= MAX_SQL_BYTES) {
      cache.set(sql, next)
      if (cache.size > MAX_QUERIES) cache.delete(cache.keys().next().value!)
    }
    return next
  }
  return Object.freeze({
    get(...parameters: unknown[]): unknown {
      return statement().get(...parameters)
    },
    all(...parameters: unknown[]): unknown[] {
      return statement().all(...parameters)
    }
  })
}
