import type Database from 'better-sqlite3'

export interface ProjectSourceItem {
  itemType: 'note' | 'source'
  itemId: string
  title: string
  kind: string
  private: boolean
}

/** Existing current project metadata, before the caller's real body policy. */
export function readConversationProjectSourceRows(connection: Database.Database, conversationId: string): ProjectSourceItem[] {
  return connection
    .prepare(
      `SELECT ps.item_type AS itemType,ps.item_id AS itemId,
    CASE WHEN ps.item_type='note' THEN n.title ELSE s.title END AS title,
    CASE WHEN ps.item_type='note' THEN 'note' ELSE s.kind END AS kind,
    CASE WHEN ps.item_type='source' AND s.space='attachment' THEN 1 ELSE 0 END AS private
    FROM conversations c JOIN chat_projects p ON p.id=c.project_id AND p.deleted_at IS NULL
    JOIN project_sources ps ON ps.project_id=p.id
    LEFT JOIN sources s ON ps.item_type='source' AND s.id=ps.item_id
    LEFT JOIN notes n ON ps.item_type='note' AND n.id=ps.item_id
    WHERE c.id=? AND c.deleted_at IS NULL AND (
      (ps.item_type='note' AND n.deleted_at IS NULL) OR
      (ps.item_type='source' AND s.deleted_at IS NULL AND ((s.space='library' AND s.ai_excluded=0) OR (s.space='attachment' AND ps.origin<>'library')))
    ) ORDER BY ps.created_at,ps.item_id`
    )
    .all(conversationId)
    .map((r) => ({ ...(r as Omit<ProjectSourceItem, 'private'> & { private: number }), private: !!(r as { private: number }).private }))
}

export function readConversationNoteIds(
  connection: Database.Database,
  conversationId: string,
  conversation: { meta: string | null } | undefined
): string[] {
  const decision = !conversation
    ? (connection.prepare('SELECT memo AS meta FROM decisions WHERE id=?').get(conversationId) as { meta: string | null } | undefined)
    : undefined
  try {
    const meta = conversation?.meta ?? decision?.meta
    const ids: unknown = meta ? JSON.parse(meta).attachmentNotes : []
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string' && id.length > 0) : []
  } catch {
    return []
  }
}
