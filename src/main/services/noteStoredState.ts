import type Database from 'better-sqlite3'
import * as Y from 'yjs'
import { readQuery } from '../db/readQuery'

/** Original-owner read for an explicitly opened vault (never flattened derived blocks). */
export function readOpenedNoteState(connection: Database.Database, noteId: string): Uint8Array {
  const base = readQuery(connection, 'SELECT state FROM note_docs WHERE note_id=?').get(noteId) as { state: Buffer } | undefined
  const updates = readQuery(connection, 'SELECT "update" AS value FROM note_updates WHERE note_id=? ORDER BY seq').all(noteId) as {
    value: Buffer
  }[]
  const parts = [...(base ? [new Uint8Array(base.state)] : []), ...updates.map((row) => new Uint8Array(row.value))]
  if (parts.length) return parts.length === 1 ? parts[0] : Y.mergeUpdates(parts)
  const doc = new Y.Doc()
  try {
    return Y.encodeStateAsUpdate(doc)
  } finally {
    doc.destroy()
  }
}
