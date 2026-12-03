import { app } from 'electron'
import { join } from 'path'
import { existsSync, mkdirSync, readFileSync } from 'fs'
import type Database from 'better-sqlite3'
import { openKnowledgeConnection, assertKnowledgeConnection } from './knowledgeConnection'
import { getLoadablePath } from 'sqlite-vec'
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import log from 'electron-log/main'
import * as schema from './knowledgeSchema'
import { defaultDataDir, readBootConfig } from '../lib/config'
import { upgradeSnapshot, writePrivateSnapshot } from '../lib/updateBackup'
import type { UpgradeNotice } from '@shared/updates'
import { backfillLexicalSearchFields, registerPayloadFunctions } from './derivedPayloads'
import { backfillLegacyRepresentations, LEGACY_BACKFILL_KEY } from './legacyRepresentationBackfill'
import { validatePhysicalIndexes } from './vectorIndexes'
import { validateRagStorageUpgrade } from './ragStorageIntegrity'
import { validateRepresentationMetadata } from './representationMetadata'

export type DB = BetterSQLite3Database<typeof schema>

let sqlite: Database.Database | null = null
let db: DB | null = null
let resolvedDataDir: string | null = null
let opening: Promise<DB> | null = null
let startupUpgrade: UpgradeNotice | null = null
export const getStartupUpgrade = (): UpgradeNotice | null => startupUpgrade

/** 数据根目录：数据库、素材、备份都在这里 */
export function dataDir(): string {
  if (!resolvedDataDir) resolvedDataDir = readBootConfig().dataDir || defaultDataDir()
  return resolvedDataDir
}

export const dbPath = (): string => join(dataDir(), 'jiwei.db')
export const assetsDir = (): string => join(dataDir(), 'assets')
export const backupsDir = (): string => join(dataDir(), 'backups')

function migrationsDir(): string {
  return app.isPackaged ? join(process.resourcesPath, 'migrations') : join(app.getAppPath(), 'resources/migrations')
}

/** 是否存在尚未执行的迁移（用于迁移前备份） */
function hasPendingMigrations(conn: Database.Database): boolean {
  const journal = JSON.parse(readFileSync(join(migrationsDir(), 'meta/_journal.json'), 'utf8')) as { entries: unknown[] }
  const exists = conn.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='__drizzle_migrations'").get()
  if (!exists) return true
  const { n } = conn.prepare('SELECT COUNT(*) AS n FROM __drizzle_migrations').get() as { n: number }
  if (n > journal.entries.length) throw new Error('DATABASE_SCHEMA_NEWER')
  return n < journal.entries.length
}

export async function openDatabase(): Promise<DB> {
  if (db) return db
  if (opening) return opening
  opening = initializeDatabase()
  try {
    return await opening
  } finally {
    opening = null
  }
}

async function initializeDatabase(): Promise<DB> {
  for (const d of [dataDir(), assetsDir(), backupsDir()]) mkdirSync(d, { recursive: true })
  const isNew = !existsSync(dbPath())
  const conn = openKnowledgeConnection(dbPath())
  try {
    conn.pragma('journal_mode = WAL')
    conn.pragma('synchronous = NORMAL')
    conn.pragma('foreign_keys = ON')
    conn.pragma('busy_timeout = 5000')
    conn.loadExtension(getLoadablePath().replace('app.asar', 'app.asar.unpacked'))
    registerPayloadFunctions(conn)
    const hasMeta = conn.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'").get()
    const previous = hasMeta
      ? (conn.prepare("SELECT value FROM meta WHERE key='app.runVersion'").get() as { value: string } | undefined)
      : undefined
    const pending = hasPendingMigrations(conn) || !hasMeta || !conn.prepare('SELECT 1 FROM meta WHERE key=?').get(LEGACY_BACKFILL_KEY)
    startupUpgrade = previous
      ? await upgradeSnapshot({
          from: previous.value,
          to: app.getVersion(),
          directory: join(backupsDir(), 'updates'),
          backup: (target) => conn.backup(target)
        })
      : null
    if (pending && startupUpgrade?.backupFailed) throw new Error('PRE_MIGRATION_BACKUP_FAILED')
    if (startupUpgrade?.backupFailed) log.warn('[updates] pre-upgrade snapshot failed; no migrations pending')
    if (!isNew && pending) {
      const target = join(backupsDir(), `pre-migrate-${Date.now()}.db`)
      log.info('[db] pending migrations, creating pre-migration backup')
      await writePrivateSnapshot(target, (partial) => conn.backup(partial))
    }
    assertKnowledgeConnection(conn)
    validateRepresentationMetadata(conn)
    if (pending) validateRagStorageUpgrade(conn)
    const next = drizzle(conn, { schema })
    migrate(next, { migrationsFolder: migrationsDir() })
    backfillLegacyRepresentations(conn)
    await backfillLexicalSearchFields(conn)
    validatePhysicalIndexes(conn)
    try {
      conn
        .prepare(
          "INSERT INTO meta(key,value) VALUES('app.runVersion',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE meta.value IS NOT excluded.value"
        )
        .run(app.getVersion())
    } catch {
      log.warn('[updates] running version could not be recorded; startup will continue')
    }
    // Publish only after migration, backfill and restored catalog validation all succeed.
    assertKnowledgeConnection(conn)
    sqlite = conn
    db = next
    return next
  } catch (error) {
    conn.close()
    throw error
  }
}

export function getDb(): DB {
  if (!db) throw new Error('Database not opened')
  return db
}

export function getSqlite(): Database.Database {
  if (!sqlite) throw new Error('Database not opened')
  return sqlite
}

const closingListeners = new Set<(connection: Database.Database) => void>()
/** Request owners release pins/in-memory evidence before the actual connection closes. */
export function onDatabaseClosing(listener: (connection: Database.Database) => void): () => void {
  closingListeners.add(listener)
  return () => {
    closingListeners.delete(listener)
  }
}

export function closeDatabase(): void {
  if (!sqlite) return
  for (const listener of [...closingListeners]) {
    try {
      listener(sqlite)
    } catch (error) {
      log.warn('[db] request cleanup failed', error)
    }
  }
  try {
    sqlite.pragma('wal_checkpoint(TRUNCATE)')
  } catch {
    /* 数据库可能已关闭 */
  }
  sqlite.close()
  sqlite = null
  db = null
}
