import { processBackupDatabaseWork, type BackupDatabaseWork, type SnapshotDatabaseReply } from '../main/lib/backupSnapshotDatabases'

process.parentPort.once('message', async ({ data }: { data: BackupDatabaseWork }) => {
  let reply: SnapshotDatabaseReply
  try {
    reply = { ok: true, facts: await processBackupDatabaseWork(data) }
  } catch (error) {
    reply = {
      ok: false,
      message: error instanceof Error ? error.message : 'BACKUP_DATABASE_WORKER_FAILED',
      code: (error as NodeJS.ErrnoException)?.code
    }
  }
  // Acknowledge the reply before exiting. Both SQLite handles are closed.
  process.parentPort.once('message', ({ data }: { data: { close?: boolean } }) => {
    if (data.close === true) process.exit(0)
  })
  process.parentPort.postMessage(reply)
})
