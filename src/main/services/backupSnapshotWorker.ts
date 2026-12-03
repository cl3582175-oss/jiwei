import { utilityProcess } from 'electron'
import { join } from 'node:path'
import { stat } from 'node:fs/promises'
import type Database from 'better-sqlite3'
import { knowledgeConnectionIdentity } from '../db/knowledgeConnection'
import {
  processBackupDatabaseWork,
  type BackupDatabaseFile,
  type BackupDatabaseWork,
  type SnapshotDatabaseFacts,
  type SnapshotDatabaseReply
} from '../lib/backupSnapshotDatabases'

/** A separate process keeps long database operations off Main and out of the
 * parser/search worker. The snapshot owner may clean its stage after exit. */
export async function runBackupDatabaseWork(work: BackupDatabaseWork, signal?: AbortSignal): Promise<SnapshotDatabaseFacts | null> {
  signal?.throwIfAborted()
  if (process.type !== 'browser') return processBackupDatabaseWork(work)
  return new Promise((resolve, reject) => {
    const child = utilityProcess.fork(join(__dirname, 'backupStorage.js'), [], {
      serviceName: 'jiwei-backup-storage',
      stdio: 'ignore'
    })
    let reply: SnapshotDatabaseReply | undefined
    let dispatchError: unknown
    const abort = () => child.kill()
    const post = (message: BackupDatabaseWork | { close: true }) => {
      try {
        child.postMessage(message)
      } catch (error) {
        dispatchError = error
        child.kill()
      }
    }
    child.once('spawn', () => {
      if (signal?.aborted || dispatchError !== undefined) child.kill()
    })
    child.once('message', (result: SnapshotDatabaseReply) => {
      reply = result
      post({ close: true })
    })
    child.on('error', () => {
      // Wait for exit before allowing cleanup of a stage still being read.
    })
    child.once('exit', (code) => {
      signal?.removeEventListener('abort', abort)
      if (signal?.aborted) reject(signal.reason)
      else if (dispatchError !== undefined) reject(dispatchError)
      else if (code !== 0 || !reply) reject(new Error('BACKUP_DATABASE_WORKER_EXITED'))
      else if (reply.ok) resolve(reply.facts)
      else reject(Object.assign(new Error(reply.message), { code: reply.code }))
    })
    signal?.addEventListener('abort', abort, { once: true })
    post(work)
  })
}

async function backupSource(connection: Database.Database, kind: 'knowledge' | 'profile'): Promise<BackupDatabaseFile> {
  if (kind === 'knowledge') return knowledgeConnectionIdentity(connection)
  if (!connection.open) throw new Error('BACKUP_SOURCE_CHANGED')
  const path = connection.name,
    file = await stat(path, { bigint: true })
  if (!file.isFile()) throw new Error('BACKUP_SOURCE_CHANGED')
  return { path, dev: file.dev, ino: file.ino }
}

export async function copyOnlineBackup(
  connection: Database.Database,
  target: string,
  kind: 'knowledge' | 'profile',
  options: { signal?: AbortSignal; pages?: number } = {}
): Promise<void> {
  const { signal, pages } = options
  signal?.throwIfAborted()
  if (process.type !== 'browser') {
    await connection.backup(
      target,
      signal || pages !== undefined
        ? {
            progress: () => {
              signal?.throwIfAborted()
              return pages ?? 100
            }
          }
        : undefined
    )
    signal?.throwIfAborted()
    return
  }
  const source = await backupSource(connection, kind)
  await runBackupDatabaseWork({ operation: 'copy', source, target, pages }, signal)
  const current = await backupSource(connection, kind)
  if (current.dev !== source.dev || current.ino !== source.ino) throw new Error('BACKUP_SOURCE_CHANGED')
  signal?.throwIfAborted()
}
