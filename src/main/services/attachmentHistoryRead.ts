import type Database from 'better-sqlite3'

export function suppressesAttachmentMemory(meta: string | null): boolean {
  try {
    return !!meta && JSON.parse(meta).suppressAttachmentMemory === true
  } catch {
    return true
  }
}

/** Shared current private-history test. Main supplies its live content owner;
 * registered readers supply only retained disk metadata and deny private use. */
export function hasPrivateAttachmentHistoryIn(
  connection: Database.Database,
  conversationId: string,
  owner: {
    inheritedRestriction(): boolean
    projectSources(): { private: boolean }[]
    messageContextIds(field: 'attachmentSourceIds' | 'projectPrivateSourceIds'): string[]
  }
): boolean {
  if (owner.inheritedRestriction() || owner.projectSources().some((source) => source.private)) return true
  if (
    connection
      .prepare(
        "SELECT 1 FROM conversation_attachments ca JOIN sources s ON s.id=ca.source_id WHERE ca.conversation_id=? AND s.space='attachment' LIMIT 1"
      )
      .get(conversationId)
  )
    return true
  return [...owner.messageContextIds('attachmentSourceIds'), ...owner.messageContextIds('projectPrivateSourceIds')].some((id) => {
    const source = connection.prepare('SELECT space FROM sources WHERE id=?').get(id) as { space: string } | undefined
    return !source || source.space === 'attachment'
  })
}
