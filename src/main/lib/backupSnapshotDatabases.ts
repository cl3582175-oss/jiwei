import type Database from 'better-sqlite3'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { knowledgeConnectionIdentity, openKnowledgeConnection } from '../db/knowledgeConnection'
import { migrationCount, openBackupKnowledgeDatabase } from './backupManifest'

export type BackupDatabaseFile = { path: string; dev: bigint; ino: bigint }
interface SnapshotDatabases {
  knowledge: BackupDatabaseFile
  profile: BackupDatabaseFile | null
}
type SnapshotDatabaseWork = SnapshotDatabases & { operation: 'prepare' | 'inspect' }
export type BackupDatabaseWork = SnapshotDatabaseWork | { operation: 'copy'; source: BackupDatabaseFile; target: string; pages?: number }
export interface SnapshotDatabaseFacts {
  knowledgeVersion: number
  profileVersion: number
  profileLegacyVersion: number
  notes: number
  sources: number
  recordings: number
  assets: number
}
export type SnapshotDatabaseReply = { ok: true; facts: SnapshotDatabaseFacts | null } | { ok: false; message: string; code?: string }

export async function captureSnapshotDatabases(stage: string, includeProfile: boolean): Promise<SnapshotDatabases> {
  async function capture(path: string): Promise<BackupDatabaseFile> {
    const info = await lstat(path, { bigint: true })
    if (!info.isFile()) throw new Error('BACKUP_STAGE_CHANGED')
    return { path, dev: info.dev, ino: info.ino }
  }
  return {
    knowledge: await capture(join(stage, 'jiwei.db')),
    profile: includeProfile ? await capture(join(stage, 'profile', 'memory.db')) : null
  }
}

function openStagedDatabase(file: BackupDatabaseFile, kind: 'knowledge' | 'profile', readonly: boolean): Database.Database {
  const db = kind === 'knowledge' ? openBackupKnowledgeDatabase(file.path, readonly) : openKnowledgeConnection(file.path, { readonly })
  try {
    const { dev, ino } = knowledgeConnectionIdentity(db)
    if (dev !== file.dev || ino !== file.ino) throw new Error('BACKUP_STAGE_CHANGED')
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function processSnapshotDatabases(work: SnapshotDatabaseWork): SnapshotDatabaseFacts | null {
  const readonly = work.operation === 'inspect'
  const db = openStagedDatabase(work.knowledge, 'knowledge', readonly)
  let personal: Database.Database | null = null
  try {
    personal = work.profile ? openStagedDatabase(work.profile, 'profile', readonly) : null
    if (!readonly) {
      // The online copy inherits WAL. Finish the standalone stage before
      // enumerating or hashing files so it has no unlisted sidecars.
      db.pragma('journal_mode = DELETE')
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='translation_cache'").get()) {
        db.pragma('secure_delete = ON')
        db.exec('DELETE FROM translation_cache')
      }
      personal?.pragma('journal_mode = DELETE')
      return null
    }
    const count = (table: 'notes' | 'sources' | 'recordings'): number =>
      (db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE deleted_at IS NULL`).get() as { n: number }).n
    return {
      knowledgeVersion: migrationCount(db),
      profileVersion: personal ? migrationCount(personal) : 0,
      profileLegacyVersion: personal ? (personal.pragma('user_version', { simple: true }) as number) : 0,
      notes: count('notes'),
      sources: count('sources'),
      recordings: count('recordings'),
      assets: (db.prepare('SELECT COUNT(*) AS n FROM assets').get() as { n: number }).n
    }
  } finally {
    db.close()
    personal?.close()
  }
}

export async function processBackupDatabaseWork(work: BackupDatabaseWork): Promise<SnapshotDatabaseFacts | null> {
  if (work.operation !== 'copy') return processSnapshotDatabases(work)
  const { source, target, pages } = work
  const db = openKnowledgeConnection(source.path, { readonly: true })
  const assertSource = () => {
    const { dev, ino } = knowledgeConnectionIdentity(db)
    if (dev !== source.dev || ino !== source.ino) throw new Error('BACKUP_SOURCE_CHANGED')
  }
  try {
    assertSource()
    // Keep one WAL snapshot throughout the copy. Other connections can commit
    // without making SQLite start copying the database again.
    if (db.pragma('journal_mode', { simple: true }) === 'wal') {
      db.exec('BEGIN')
      db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()
    }
    await db.backup(target, pages === undefined ? undefined : { progress: () => pages })
    assertSource()
    return null
  } finally {
    db.close()
  }
}
