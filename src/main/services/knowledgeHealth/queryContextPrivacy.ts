import type Database from 'better-sqlite3'
import { readQuery } from '../../db/readQuery'

export interface QueryContextPrivacyRuntime {
  hasPrivateAttachmentHistory(id: string, connection: Database.Database): boolean
  conversationNoteIds(id: string, connection: Database.Database): string[]
  messageContextIds(id: string, field: 'attachmentNotes', connection: Database.Database): string[]
  privateAttachmentsOf(id: string, connection: Database.Database): string[]
}

/** Existing query-wide private-origin closure, shared with registered context observation. */
export function privateQueryContextIn(connection: Database.Database, conversationId: string, runtime: QueryContextPrivacyRuntime): boolean {
  if (runtime.hasPrivateAttachmentHistory(conversationId, connection)) return true
  const noteIds = new Set(runtime.conversationNoteIds(conversationId, connection))
  const rows = readQuery(
    connection,
    `SELECT ps.item_id AS id FROM conversations c
      JOIN chat_projects p ON p.id=c.project_id AND p.deleted_at IS NULL
      JOIN project_sources ps ON ps.project_id=p.id AND ps.item_type='note'
      WHERE c.id=? AND c.deleted_at IS NULL
      UNION SELECT j.value AS id FROM messages m, json_each(CASE WHEN json_valid(m.context) THEN json_extract(m.context,'$.attachmentNotes') END) j
      WHERE m.conversation_id=? AND typeof(j.value)='text'`
  ).all(conversationId, conversationId) as { id: string }[]
  for (const row of rows) noteIds.add(row.id)
  for (const id of runtime.messageContextIds(conversationId, 'attachmentNotes', connection)) noteIds.add(id)
  return [...noteIds].some(
    (id) =>
      !readQuery(connection, 'SELECT 1 FROM notes WHERE id=? AND deleted_at IS NULL').get(id) ||
      runtime.privateAttachmentsOf(id, connection).length > 0
  )
}
