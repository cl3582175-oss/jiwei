import type Database from 'better-sqlite3'
import { chatStorage, messageContextIds } from './ai/chatStorage'
import { getSqlite, getDb } from '../db'
import { eq } from 'drizzle-orm'
import { conversationAttachments as refs, sources } from '../db/schema'
import { emit } from '../events'
import { addAttachmentOrigins } from '../lib/attachmentOrigins'
import { readNoteState } from './noteState'
import { privateAttachmentsOf, refreshNotePrivacy } from './notePrivacy'
import { EvidenceDependencyGraphSchema, type EvidenceDependencyGraph } from '@shared/ragCore'
import { addEvidenceDependencyGraphs } from '../lib/evidenceDependencyState'
import { deriveEvidenceDependencies } from './ai/evidenceDependencies'

/** 直接生成与后台整理不一定有提案；在读取内容前就持久记录来源并关闭 AI。 */
export function protectNoteAttachments(noteId: string, sourceIds: string[], afterCommit?: (effect: () => void) => void): void {
  const notify = (effect: () => void) => (afterCommit ? afterCommit(effect) : effect())
  const sql = getSqlite()
  sql.transaction(() => {
    const update = addAttachmentOrigins(readNoteState(noteId), sourceIds)
    if (update)
      sql.prepare('INSERT INTO note_updates(note_id,[update],created_at) VALUES(?,?,?)').run(noteId, Buffer.from(update), Date.now())
    refreshNotePrivacy([noteId], afterCommit)
    if (update) notify(() => emit('docs:updated', { noteId, update }))
  })()
  notify(() => emit('notes:changed', { ids: [noteId] }))
}

/** 没有新建派生内容表：沿用提案的来源元数据，防止保存回答后反向泄露附件。 */
export function conversationAttachmentIds(conversationId: string, connection: Database.Database = getSqlite()): string[] {
  const storage = chatStorage(connection),
    sql = connection,
    family = new Set([conversationId]),
    ids = new Set<string>()
  for (const id of family) {
    const c = storage.conversation(id)
    if (!c) {
      // Advisor decisions are real non-chat attachment owners, not conversation grants.
      if (id !== conversationId || !sql.prepare('SELECT 1 FROM decisions WHERE id=? AND deleted_at IS NULL').get(id))
        throw new Error('CHAT_SESSION_UNAVAILABLE')
      for (const row of sql.prepare('SELECT source_id AS id FROM conversation_attachments WHERE conversation_id=?').all(id) as {
        id: string
      }[])
        ids.add(row.id)
      continue
    }
    const anchor = c.anchor ? JSON.parse(c.anchor) : null
    if (anchor?.parentType === 'message') {
      const parent = storage.message(anchor.parentId)
      if (!parent) throw new Error('CHAT_SESSION_UNAVAILABLE')
      family.add(parent.conversationId)
    }
    const rows = sql
      .prepare(
        `SELECT source_id AS id FROM conversation_attachments WHERE conversation_id=?
      UNION SELECT item_id AS id FROM project_sources WHERE project_id=? AND item_type='source' AND origin<>'library'`
      )
      .all(id, c.projectId) as { id: string }[]
    for (const row of rows) ids.add(row.id)
    for (const field of ['projectPrivateSourceIds', 'attachmentSourceIds'] as const)
      for (const sourceId of messageContextIds(id, field, connection)) ids.add(sourceId)
  }
  return [...ids]
}

export function protectProposalAttachments(proposalId: string, sourceIds: string[], afterCommit?: (effect: () => void) => void): void {
  const db = getDb()
  sourceIds = sourceIds.filter((id) => {
    const s = db.select().from(sources).where(eq(sources.id, id)).get()
    return !s || s.space === 'attachment' || !!db.select().from(refs).where(eq(refs.sourceId, id)).get()
  })
  if (!sourceIds.length) return
  const sql = getSqlite(),
    row = sql.prepare('SELECT note_id,ops FROM proposals WHERE id=?').get(proposalId) as { note_id: string; ops: string } | undefined
  if (!row) return
  const payload = JSON.parse(row.ops),
    ids = [...new Set([...(payload.attachmentSourceIds ?? []), ...sourceIds])]
  sql.prepare('UPDATE proposals SET ops=? WHERE id=?').run(JSON.stringify({ ...payload, attachmentSourceIds: ids }), proposalId)
  refreshNotePrivacy([row.note_id], afterCommit)
}

/** This is internal provenance for a real stored proposal, never an IPC-supplied
 * grant. The note's next AI use independently resolves its live dependency ACL. */
export function protectProposalEvidence(
  proposalId: string,
  input: EvidenceDependencyGraph,
  afterCommit?: (effect: () => void) => void
): void {
  const notify = (effect: () => void) => (afterCommit ? afterCommit(effect) : effect())
  const graph = deriveEvidenceDependencies(proposalId, EvidenceDependencyGraphSchema.parse(input)),
    sql = getSqlite()
  sql.transaction(() => {
    const row = sql.prepare('SELECT note_id,ops FROM proposals WHERE id=?').get(proposalId) as { note_id: string; ops: string } | undefined
    if (!row) throw new Error('EVIDENCE_OUTPUT_OWNER_MISMATCH')
    const update = addEvidenceDependencyGraphs(readNoteState(row.note_id), [graph])
    sql
      .prepare('UPDATE proposals SET ops=? WHERE id=?')
      .run(JSON.stringify({ ...JSON.parse(row.ops), evidenceDependencies: graph }), proposalId)
    if (update)
      sql.prepare('INSERT INTO note_updates(note_id,[update],created_at) VALUES(?,?,?)').run(row.note_id, Buffer.from(update), Date.now())
    sql.prepare('UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1').run()
    refreshNotePrivacy([row.note_id], afterCommit)
    if (update) notify(() => emit('docs:updated', { noteId: row.note_id, update }))
    notify(() => emit('notes:changed', { ids: [row.note_id] }))
  })()
}

/** 删除不等于公开；只有所有来源都归档才允许用户重新开启笔记的 AI 权限。 */
export function noteHasPrivateAttachments(noteId: string): boolean {
  return privateAttachmentsOf(noteId).length > 0
}
