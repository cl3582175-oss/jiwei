import type Database from 'better-sqlite3'
import { readQuery } from '../db/readQuery'

export function directNoteAllowedIn(
  connection: Database.Database,
  noteId: string,
  privateOrigins: (id: string) => string[],
  privateOriginReadable: (id: string) => boolean
): boolean {
  const row = readQuery(connection, 'SELECT user_ai_excluded,ai_excluded,deleted_at FROM notes WHERE id=?').get(noteId) as
    { user_ai_excluded: number; ai_excluded: number; deleted_at: number | null } | undefined
  if (!row || row.deleted_at !== null || row.user_ai_excluded) return false
  const origins = privateOrigins(noteId)
  // Missing provenance never explains an existing exclusion.
  if (row.ai_excluded && !origins.length) return false
  return origins.every(privateOriginReadable)
}

export function directSourceAllowedIn(connection: Database.Database, sourceId: string, privateSourceReadable: () => boolean): boolean {
  const row = readQuery(connection, 'SELECT space,ai_excluded,deleted_at FROM sources WHERE id=?').get(sourceId) as
    { space: string; ai_excluded: number; deleted_at: number | null } | undefined
  if (!row || row.deleted_at !== null) return false
  return row.space === 'library' ? !row.ai_excluded : privateSourceReadable()
}
