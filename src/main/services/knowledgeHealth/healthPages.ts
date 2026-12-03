import type Database from 'better-sqlite3'
import { v7 as uuidv7 } from 'uuid'

type Window = { offset: number; expiresAt: number }
type Cursor = Window & { connection: Database.Database; digest: string }
const cursors = new Map<string, Cursor>()

function prune(): void {
  for (const [id, cursor] of cursors) if (!cursor.connection.open || cursor.expiresAt <= Date.now()) cursors.delete(id)
}

/** Pagination metadata only. The owner must reread and authorize the actual
 * current source/actor/plan before looking up a token; this is never a grant. */
export function healthPageStart(connection: Database.Database, digest: string, token?: string): Window {
  if (!connection.inTransaction) throw new Error('READ_SNAPSHOT_REQUIRED')
  prune()
  if (!token) return { offset: 0, expiresAt: Date.now() + 300_000 }
  const cursor = cursors.get(token)
  if (!cursor || cursor.connection !== connection || cursor.digest !== digest) throw new Error('STALE_INPUT')
  return { offset: cursor.offset, expiresAt: cursor.expiresAt }
}

export function nextHealthCursor(connection: Database.Database, digest: string, window: Window): string {
  if (!connection.inTransaction) throw new Error('READ_SNAPSHOT_REQUIRED')
  prune()
  while (cursors.size >= 512) cursors.delete(cursors.keys().next().value!)
  const token = uuidv7()
  cursors.set(token, { connection, digest, ...window })
  return token
}
