import { chatStorage, messageContextIds } from './ai/chatStorage'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { and, eq, isNull, inArray } from 'drizzle-orm'
import { getDb, getSqlite } from '../db'
import { memoryProjectId } from './ai/memoryScope'
import { sources, decisions, conversationAttachments as conversationAttachmentsTable } from '../db/schema'
import { canUseNote } from './notePrivacy'
import { readerSourceAccessible } from './projectReader'
import { historyEvidenceDependenciesReadable } from './ai/evidenceDependencies'
import { evidenceRootReadable } from './dependencyPrivacy'
import { directSourceAllowedIn } from './directEvidenceAccess'

import { readConversationProjectSourceRows, readConversationNoteIds, type ProjectSourceItem } from './projectSourceRead'
export type { ProjectSourceItem } from './projectSourceRead'
import { hasPrivateAttachmentHistoryIn, suppressesAttachmentMemory } from './attachmentHistoryRead'

export const ATTACHMENT_DRAFT_OWNER_PREFIX = 'attachment-draft:'

/** 只从当前有效的项目关系构造放行；调用者不能传任意 projectId 或 allow。 */
export function conversationProjectSources(conversationId: string, connection?: Database.Database): ProjectSourceItem[] {
  if (!chatStorage(connection).conversation(conversationId)) return []
  return readConversationProjectSourceRows(connection ?? getSqlite(), conversationId).filter((item) =>
    item.itemType === 'note'
      ? canUseNote(item.itemId, conversationId, connection ?? getSqlite())
      : canReadSource(item.itemId, conversationId, connection ?? getSqlite())
  )
}

/** Existing stored note-attachment owner, shared with the legacy attachment UI.
 * IDs are policy inputs only; callers still authorize the actual note. */
export function conversationNoteIds(conversationId: string, connection?: Database.Database): string[] {
  const db = connection ?? getSqlite()
  return readConversationNoteIds(db, conversationId, chatStorage(db).conversation(conversationId))
}

export function isProjectSource(sourceId: string, conversationId: string | null, connection?: Database.Database): boolean {
  if (!conversationId || !chatStorage(connection).conversation(conversationId)) return false
  // Source-only relation query: note privacy may itself ask for this relation.
  return !!(connection ?? getSqlite())
    .prepare(
      `SELECT 1
    FROM conversations c JOIN chat_projects p ON p.id=c.project_id AND p.deleted_at IS NULL
    JOIN project_sources ps ON ps.project_id=p.id AND ps.item_type='source'
    JOIN sources s ON s.id=ps.item_id
    WHERE c.id=? AND c.deleted_at IS NULL AND s.id=? AND s.deleted_at IS NULL
      AND ((s.space='library' AND s.ai_excluded=0) OR (s.space='attachment' AND ps.origin<>'library'))`
    )
    .get(conversationId, sourceId)
}

export function attachmentOwner(id: string, connection?: Database.Database): { incognito: boolean; title: string } | null {
  const db = connection ? drizzle(connection) : getDb(),
    c = chatStorage(connection).conversation(id)
  if (c) return { incognito: c.incognito, title: c.title }
  const d = db
    .select()
    .from(decisions)
    .where(and(eq(decisions.id, id), isNull(decisions.deletedAt)))
    .get()
  return d ? { incognito: false, title: d.question } : null
}

/** 资料归档或资料库引用不改变“本对话附件”的上下文上限。 */
export function isConversationAttachment(sourceId: string, conversationId: string | null, connection?: Database.Database): boolean {
  return (
    !!conversationId &&
    !!(connection ? drizzle(connection) : getDb())
      .select({ id: conversationAttachmentsTable.sourceId })
      .from(conversationAttachmentsTable)
      .where(
        and(
          eq(conversationAttachmentsTable.conversationId, conversationId),
          eq(conversationAttachmentsTable.sourceId, sourceId),
          isNull(conversationAttachmentsTable.removedAt)
        )
      )
      .get()
  )
}

/** 有效所属对话或项目内的对话放行；归档后用户关闭 AI 权限时，旧关系不能绕过开关。 */
export function canReadSource(sourceId: string, conversationId: string | null, connection?: Database.Database): boolean {
  return evidenceRootReadable('source', sourceId, conversationId, connection ?? getSqlite())
}
export function directSourceAllowed(sourceId: string, conversationId: string | null, connection?: Database.Database): boolean {
  return directSourceAllowedIn(connection ?? getSqlite(), sourceId, () => {
    if (isProjectSource(sourceId, conversationId, connection)) return true
    return (
      !!conversationId &&
      !!attachmentOwner(conversationId, connection) &&
      readerSourceAccessible(sourceId, conversationId, connection) &&
      !!(connection ? drizzle(connection) : getDb())
        .select()
        .from(conversationAttachmentsTable)
        .where(
          and(
            eq(conversationAttachmentsTable.conversationId, conversationId),
            eq(conversationAttachmentsTable.sourceId, sourceId),
            isNull(conversationAttachmentsTable.removedAt)
          )
        )
        .get()
    )
  })
}

/** 附件撤销后，不能从旧助手回答再次把原文带进请求。 */
export function attachmentHistoryReadable(
  context: string | null,
  conversationId: string,
  connection?: Database.Database,
  purpose?: 'explicit_local_save'
): boolean {
  try {
    const metadata = JSON.parse(context ?? '{}') as { attachmentSourceIds?: unknown; attachmentNotes?: unknown },
      sourceIds = metadata.attachmentSourceIds ?? [],
      noteIds = metadata.attachmentNotes ?? []
    return (
      Array.isArray(sourceIds) &&
      Array.isArray(noteIds) &&
      historyEvidenceDependenciesReadable(context, conversationId, connection ?? getSqlite(), purpose === 'explicit_local_save') &&
      sourceIds.every((id) => typeof id === 'string' && canReadSource(id, conversationId, connection)) &&
      noteIds.every((id) => typeof id === 'string' && canUseNote(id, conversationId, connection ?? getSqlite()))
    )
  } catch {
    return false
  }
}

/** Reply-derived inline chats keep their memory restriction even if the original attachment is later archived. */
function inheritedMemoryRestriction(conversationId: string, connection?: Database.Database): boolean {
  return suppressesAttachmentMemory(chatStorage(connection).conversation(conversationId)?.meta ?? null)
}

/** 仅删外部数据块不足以清掉模型复述；未归档附件参与过的对话不进入记忆整理。 */
export function hasPrivateAttachmentHistory(conversationId: string, connection?: Database.Database): boolean {
  const sql = connection ?? getSqlite()
  return hasPrivateAttachmentHistoryIn(sql, conversationId, {
    inheritedRestriction: () => inheritedMemoryRestriction(conversationId, connection),
    projectSources: () => conversationProjectSources(conversationId, connection),
    messageContextIds: (field) => messageContextIds(conversationId, field, sql)
  })
}

export function hasAttachmentHistory(conversationId: string, connection?: Database.Database): boolean {
  const sql = connection ?? getSqlite()
  return (
    inheritedMemoryRestriction(conversationId, connection) ||
    conversationProjectSources(conversationId, connection).some((s) => s.private) ||
    !!sql.prepare('SELECT 1 FROM conversation_attachments WHERE conversation_id=? LIMIT 1').get(conversationId) ||
    messageContextIds(conversationId, 'projectPrivateSourceIds', sql).length > 0 ||
    messageContextIds(conversationId, 'attachmentSourceIds', sql).some(
      (id) => !!sql.prepare('SELECT 1 FROM conversation_attachments WHERE source_id=? LIMIT 1').get(id)
    )
  )
}

/** Project memory can retain project-only inputs; personal and inherited inputs cannot. */
export function memoryBlocked(conversationId: string): boolean {
  if (chatStorage().privateSession(conversationId)) return true
  if (!memoryProjectId(conversationId)) return hasAttachmentHistory(conversationId)
  if (inheritedMemoryRestriction(conversationId)) return true
  const sql = getSqlite()
  if (
    sql.prepare('SELECT 1 FROM conversation_attachments WHERE conversation_id=? LIMIT 1').get(conversationId) ||
    messageContextIds(conversationId, 'attachmentSourceIds').some(
      (id) => !!sql.prepare('SELECT 1 FROM conversation_attachments WHERE source_id=? LIMIT 1').get(id)
    )
  )
    return true
  const own = new Set(
    conversationProjectSources(conversationId)
      .filter((s) => s.private)
      .map((s) => s.itemId)
  )
  return messageContextIds(conversationId, 'projectPrivateSourceIds').some((id) => !own.has(id))
}

/** 参谋备忘录可能复述原文；派生摘要不能成为洞察等其他AI入口的材料。 */
export function hasPrivateDecisionAttachments(decisionId: string): boolean {
  const db = getDb(),
    row = db.select({ memo: decisions.memo }).from(decisions).where(eq(decisions.id, decisionId)).get()
  if (!row?.memo) return false
  try {
    const ids = (JSON.parse(row.memo) as { attachmentSourceIds?: string[] }).attachmentSourceIds ?? []
    if (!ids.length) return false
    const all = db.select().from(sources).where(inArray(sources.id, ids)).all()
    return ids.some((id) => {
      const s = all.find((s) => s.id === id)
      return !s || s.space === 'attachment' || s.aiExcluded || s.deletedAt !== null
    })
  } catch {
    return true
  }
}

/** Code-owned local preview/import processing, distinct from AI evidence permission.
 * Uses existing attachment/project lifetimes; never accepts a payload-supplied grant. */
export function canProcessLocalSource(sourceId: string, connection: Database.Database): boolean {
  const source = connection.prepare('SELECT space,deleted_at FROM sources WHERE id=?').get(sourceId) as
    { space: string; deleted_at: number | null } | undefined
  if (!source || source.deleted_at !== null) return false
  if (source.space === 'library') return true
  if (
    connection
      .prepare(
        `SELECT 1 FROM project_sources ps JOIN chat_projects p ON p.id=ps.project_id
    WHERE ps.item_type='source' AND ps.item_id=? AND ps.origin<>'library' AND p.deleted_at IS NULL`
      )
      .get(sourceId)
  )
    return true
  const owners = connection
    .prepare(
      `SELECT ca.conversation_id AS id FROM conversation_attachments ca
    WHERE ca.source_id=? AND ca.removed_at IS NULL AND (
    EXISTS(SELECT 1 FROM conversations c WHERE c.id=ca.conversation_id AND c.deleted_at IS NULL) OR
    EXISTS(SELECT 1 FROM decisions d WHERE d.id=ca.conversation_id AND d.deleted_at IS NULL) OR
    ca.conversation_id LIKE 'incognito-draft:%' OR ca.conversation_id LIKE 'orphan:%' OR ca.conversation_id=?)`
    )
    .all(sourceId, ATTACHMENT_DRAFT_OWNER_PREFIX + sourceId) as { id: string }[]
  return owners.some((owner) => readerSourceAccessible(sourceId, owner.id, connection))
}
