import { and, eq, isNull, isNotNull, or } from 'drizzle-orm'
import { asRelation, type Relation } from '@shared/graphRelations'
import { getDb, getSqlite } from '../db'
import { blocks, links, notes, sources, sourceSegments } from '../db/schema'
import { selectedPhysicalIndex } from '../db/vectorIndexes'
import { newId } from '../lib/ids'
import { emit } from '../events'
import type { NoteConnections } from '@shared/types'
import type { ScopePlan } from '@shared/ragCore'
import { deviceId } from './device'
import { isReady } from './ai/embedding'
import { readVerifiedEmbeddingSpace } from './ai/embeddingProfile'
import { currentRepresentationVault, withDurableRequestReader } from './ai/requestReader'
import { setTextLink } from './docs'
import { nativeSourceSelector, readSourceSelector, selectorOfSegment, SourceSelectorSchema, type SourceSelector } from '@shared/sourceTarget'
import { getSegment, resolveSegmentId } from './segments'
import { tr } from '../lib/messages'

// 双向链接（v0.5.0）：链接到这里（反向链接）、手动关联、相关笔记推荐（本地向量）、未链接的提及。
// 正文中的 [[链接]] 在派生时写入 links（origin = doc）；“关联”是 origin = manual、relation = related 的链接，双向显示。
// “不相关”记为一条已删除（deleted_at）的手动关联：此后不再推荐。设计见 docs/design/v0.5-knowledge-structure.md §2。

const clip = (s: string, n: number): string => (s.length > n ? s.slice(0, n) + '…' : s)

function noteTitle(id: string): { title: string; ok: boolean } {
  const n = getDb().select({ title: notes.title, deletedAt: notes.deletedAt }).from(notes).where(eq(notes.id, id)).get()
  return { title: n?.title ?? '', ok: !!n && !n.deletedAt }
}
function sourceTitle(id: string): { title: string; ok: boolean } {
  const s = getDb()
    .select({ title: sources.title, deletedAt: sources.deletedAt, space: sources.space, aiExcluded: sources.aiExcluded })
    .from(sources)
    .where(eq(sources.id, id))
    .get()
  return { title: s?.title ?? '', ok: !!s && !s.deletedAt && s.space === 'library' }
}
const titleOf = (type: 'note' | 'source', id: string): { title: string; ok: boolean } => (type === 'note' ? noteTitle(id) : sourceTitle(id))

/** 关联关系（双向）：本篇建立的和指向本篇的手动关联；dismissed 包含被标为“不相关”的 */
function manualLinks(noteId: string, includeDeleted = false) {
  return getDb()
    .select()
    .from(links)
    .where(
      and(
        // 手动关联可以带类型（v0.14.2）：前置、推出、对比……都是手动关联的一种
        eq(links.origin, 'manual'),
        or(and(eq(links.fromType, 'note'), eq(links.fromId, noteId)), and(eq(links.toType, 'note'), eq(links.toId, noteId))),
        includeDeleted ? undefined : isNull(links.deletedAt)
      )
    )
    .all()
}

/** 相关笔记推荐：用本篇各段落的向量找最近的其他笔记 / 资料，按命中排名累计得分 */
export async function relatedByVectors(noteId: string, exclude: Set<string>): Promise<NoteConnections['related']> {
  const db = getSqlite()
  if (
    !db
      .prepare(
        `SELECT 1 FROM active_index a JOIN index_manifests m ON m.id=a.manifest_id
        WHERE a.key='retrieval' AND json_extract(m.vector_binding,'$.state')='available'`
      )
      .get()
  )
    return []
  const opened = currentRepresentationVault(),
    noteRoot = { vaultId: opened.vaultId, entityType: 'note' as const, entityId: noteId },
    noteKey = 'note:' + noteId
  type Member = ScopePlan['members'][number]
  type Match = { member: Member; mine: string; score: number; distance: number }
  return withDurableRequestReader(
    opened,
    {
      requestedHardScope: null,
      conversationId: null,
      purpose: 'semantic_judgment',
      sink: { type: 'local' },
      queryEmbeddingSink: null,
      constraints: []
    },
    (reader) =>
      db.transaction((): NoteConnections['related'] => {
        reader.assertCurrent()
        const binding = reader.context.vectorBinding
        if (binding.state !== 'available') return []
        let index: ReturnType<typeof selectedPhysicalIndex>
        try {
          readVerifiedEmbeddingSpace(db, binding.profileId, binding.compatibilityEpoch)
          index = selectedPhysicalIndex(db, binding)
        } catch {
          return []
        }
        const mine = reader.scope.members
          .filter(({ rootRef }) => rootRef.entityType === 'note' && rootRef.entityId === noteId)
          .flatMap((member) => member.vectorEntries.map(({ rowid }) => ({ chunkId: member.chunkRevisionId, rowid })))
          .slice(0, 16)
        if (!mine.length) return []
        // Scope is decided before KNN, including the selected row IDs of this
        // manifest, currently authorized roots and the user's dismissals.
        const byRow = new Map<number, Member>()
        for (const member of reader.scope.members) {
          const key = member.rootRef.entityType + ':' + member.rootRef.entityId
          if (key !== noteKey && !exclude.has(key)) for (const { rowid } of member.vectorEntries) byRow.set(rowid, member)
        }
        if (!byRow.size) return []
        const candidates = JSON.stringify([...byRow.keys()]),
          readVector = db.prepare(`SELECT embedding FROM ${index.table_name} WHERE rowid=?`),
          near = db.prepare(
            `SELECT rowid,distance FROM ${index.table_name}
            WHERE embedding MATCH ? AND rowid IN (SELECT value FROM json_each(?)) AND k=20 ORDER BY distance`
          ),
          matches = new Map<string, Match>()
        for (const { chunkId, rowid } of mine) {
          const vector = readVector.get(rowid) as { embedding: Buffer } | undefined
          if (!vector) continue
          const hits = near.all(vector.embedding, candidates) as { rowid: number; distance: number }[]
          for (const [position, hit] of hits.entries()) {
            const member = byRow.get(hit.rowid)
            if (!member) continue
            const key = member.rootRef.entityType + ':' + member.rootRef.entityId,
              previous = matches.get(key),
              best = previous && previous.distance <= hit.distance ? previous : { member, mine: chunkId, distance: hit.distance }
            matches.set(key, { ...best, score: (previous?.score ?? 0) + 1 / (position + 2) })
          }
        }
        const ranked = [...matches.values()].sort((a, b) => b.score - a.score)
        if (!ranked.length) return []
        const best = ranked.filter(({ score }) => score >= ranked[0].score * 0.35).slice(0, 6),
          mineText = new Map(
            reader
              .readChunks(noteRoot, [...new Set(best.map((match) => match.mine))])
              .revision.units.map((unit) => [unit.chunkId, unit.text ?? ''])
          )
        return best.flatMap((match) => {
          const { rootRef, chunkRevisionId, revisionId } = match.member
          if (rootRef.entityType === 'native') return []
          const { metadata, revision } = reader.readChunks(rootRef, [chunkRevisionId]),
            unit = revision.units[0]
          if (!unit?.text) return []
          const location = unit.unit.nativeRefs[0]?.location
          let selector: SourceSelector | undefined
          if (rootRef.entityType === 'source' && location?.validationStatus === 'verified') {
            if (location.kind === 'native') {
              const segment = getSegment(location.recordId)
              if (segment?.sourceId === rootRef.entityId && segment.text === unit.text) selector = selectorOfSegment(segment)
            } else if (
              db
                .prepare(
                  `SELECT 1 FROM representation_revisions r JOIN source_input_epochs e
                  ON e.root_type=r.root_type AND e.root_id=r.root_id AND e.epoch=r.source_epoch WHERE r.id=?`
                )
                .get(revisionId)
            ) {
              const projected = nativeSourceSelector(location, revisionId)
              if (projected.status === 'available') selector = { ...projected.selector, quote: unit.text.slice(0, 280) }
            }
          }
          return [{
            type: rootRef.entityType,
            id: rootRef.entityId,
            title: metadata.title,
            score: Math.round(match.score * 100) / 100,
            mine: clip(mineText.get(match.mine) ?? '', 140),
            theirs: clip(unit.text, 140),
            ...(selector ? { selector } : {})
          }]
        })
      })()
  )
}

/** 未链接的提及：正文出现了本篇标题、但还没有链接或关联的笔记 */
function unlinkedMentions(noteId: string, title: string, exclude: Set<string>): NoteConnections['mentions'] {
  const t = title.trim()
  if ([...t].length < 2) return []
  const sqlite = getSqlite()
  const ids =
    [...t].length >= 3
      ? (
          sqlite.prepare('SELECT note_id FROM notes_fts WHERE plain_text MATCH ? LIMIT 50').all(`"${t.replace(/"/g, '""')}"`) as {
            note_id: string
          }[]
        ).map((r) => r.note_id)
      : (
          sqlite.prepare('SELECT id AS note_id FROM notes WHERE deleted_at IS NULL AND plain_text LIKE ? LIMIT 50').all(`%${t}%`) as {
            note_id: string
          }[]
        ).map((r) => r.note_id)
  const out: NoteConnections['mentions'] = []
  for (const id of ids) {
    if (id === noteId || exclude.has(`note:${id}`)) continue
    const n = noteTitle(id)
    if (!n.ok) continue
    const b = getDb()
      .select({ id: blocks.id, text: blocks.text })
      .from(blocks)
      .where(and(eq(blocks.noteId, id), isNull(blocks.deletedAt)))
      .all()
      .find((x) => x.text.includes(t) && x.id)
    if (!b) continue
    const i = b.text.indexOf(t)
    out.push({ noteId: id, title: n.title, blockId: b.id, text: clip(b.text.slice(Math.max(0, i - 40)), 160) })
    if (out.length >= 10) break
  }
  return out
}

export async function noteConnections(noteId: string): Promise<NoteConnections> {
  const db = getDb()
  const me = noteTitle(noteId)
  // 链接到这里：正文中的链接（引用）
  const back = db
    .select({ fromId: links.fromId, fromBlockId: links.fromBlockId })
    .from(links)
    .where(
      and(eq(links.toType, 'note'), eq(links.toId, noteId), eq(links.fromType, 'note'), eq(links.origin, 'doc'), isNull(links.deletedAt))
    )
    .all()
  const backlinks: NoteConnections['backlinks'] = []
  const seen = new Set<string>()
  for (const l of back) {
    if (l.fromId === noteId || seen.has(`${l.fromId}:${l.fromBlockId}`)) continue
    seen.add(`${l.fromId}:${l.fromBlockId}`)
    const n = noteTitle(l.fromId)
    if (!n.ok) continue
    const b = l.fromBlockId ? db.select({ text: blocks.text }).from(blocks).where(eq(blocks.id, l.fromBlockId)).get() : undefined
    backlinks.push({ noteId: l.fromId, title: n.title, blockId: l.fromBlockId, text: clip(b?.text ?? '', 160) })
  }
  // 本篇正文链接出去的
  const outgoing = new Set(
    db
      .select({ toType: links.toType, toId: links.toId })
      .from(links)
      .where(and(eq(links.fromType, 'note'), eq(links.fromId, noteId), eq(links.origin, 'doc'), isNull(links.deletedAt)))
      .all()
      .map((l) => `${l.toType}:${l.toId}`)
  )
  // 手动关联（双向）
  const manualAll = manualLinks(noteId, true)
  const related: NoteConnections['linked'] = []
  for (const l of manualAll) {
    if (l.deletedAt) continue
    const other =
      l.fromType === 'note' && l.fromId === noteId
        ? { type: l.toType as 'note' | 'source', id: l.toId }
        : { type: l.fromType as 'note' | 'source', id: l.fromId }
    const t = titleOf(other.type, other.id)
    if (t.ok)
      related.push({
        linkId: l.id,
        type: other.type,
        id: other.id,
        title: t.title,
        relation: asRelation(l.relation),
        outgoing: l.fromType === 'note' && l.fromId === noteId,
        ...(readSourceSelector(l.toSelector) ? { selector: readSourceSelector(l.toSelector) } : {})
      })
  }
  const exclude = new Set<string>([
    ...outgoing,
    ...backlinks.map((b) => `note:${b.noteId}`),
    ...manualAll.map((l) => (l.fromType === 'note' && l.fromId === noteId ? `${l.toType}:${l.toId}` : `${l.fromType}:${l.fromId}`))
  ])
  return {
    backlinks,
    linked: related,
    related: await relatedByVectors(noteId, exclude),
    mentions: unlinkedMentions(noteId, me.title, exclude),
    vectors: await isReady().catch(() => false)
  }
}

/**
 * 建立关联（手动、双向可见）。relation 为关系类型（默认“相关”），读作“本篇 <关系> 对方”；
 * reverse 为 true 时读作“对方 <关系> 本篇”（只对笔记之间有效）。同一对节点只保留一条手动关联，再次设置即改类型 / 方向。
 */
export function relate(
  noteId: string,
  toType: 'note' | 'source',
  toId: string,
  relation: Relation = 'related',
  reverse = false,
  selector?: SourceSelector
): void {
  if (toType === 'note' && toId === noteId) return
  const db = getDb()
  const now = Date.now()
  const flip = reverse && toType === 'note'
  const existing = manualLinks(noteId, true).find(
    (l) =>
      (l.fromId === noteId && l.toType === toType && l.toId === toId) || (l.toId === noteId && l.fromType === toType && l.fromId === toId)
  )
  const target = selector ? SourceSelectorSchema.parse(selector) : undefined
  if (toType === 'source' && target?.ownerId) {
    const id = resolveSegmentId(target.ownerId)
    const segment = id ? db.select({ sourceId: sourceSegments.sourceId }).from(sourceSegments).where(eq(sourceSegments.id, id)).get() : null
    if (!segment || segment.sourceId !== toId) throw new Error(tr('定位范围不属于这份资料', 'The selected range belongs to another source'))
  }
  const toSelector = target ? JSON.stringify(target) : existing && !existing.deletedAt ? existing.toSelector : null
  const ends = flip
    ? { fromType: 'note' as const, fromId: toId, toType: 'note' as const, toId: noteId }
    : { fromType: 'note' as const, fromId: noteId, toType, toId }
  if (existing)
    db.update(links)
      .set({ ...ends, toSelector, relation, status: 'confirmed', deletedAt: null, updatedAt: now, updatedBy: deviceId() })
      .where(eq(links.id, existing.id))
      .run()
  else
    db.insert(links)
      .values({
        id: newId(),
        ...ends,
        toSelector,
        relation,
        origin: 'manual',
        createdAt: now,
        updatedAt: now,
        updatedBy: deviceId()
      })
      .run()
  emit('notes:changed', { ids: [noteId, ...(toType === 'note' ? [toId] : [])] })
}

/** 取消关联 / 标为不相关：软删除（以后不再推荐） */
export function unrelate(noteId: string, toType: 'note' | 'source', toId: string): void {
  const db = getDb()
  const now = Date.now()
  const existing = manualLinks(noteId, true).find(
    (l) =>
      (l.fromId === noteId && l.toType === toType && l.toId === toId) || (l.toId === noteId && l.fromType === toType && l.fromId === toId)
  )
  if (existing) db.update(links).set({ deletedAt: now, updatedAt: now }).where(eq(links.id, existing.id)).run()
  else
    db.insert(links)
      .values({
        id: newId(),
        fromType: 'note',
        fromId: noteId,
        toType,
        toId,
        relation: 'related',
        origin: 'manual',
        createdAt: now,
        updatedAt: now,
        deletedAt: now,
        updatedBy: deviceId()
      })
      .run()
  emit('notes:changed', { ids: [noteId, ...(toType === 'note' ? [toId] : [])] })
}

/** 知识结构图用：全部未删除的笔记间 / 笔记到资料的关系 */
export function allEdges(): {
  id: string
  from: string
  to: string
  kind: 'reference' | 'related' | 'source'
  relation: string
  status: 'confirmed' | 'suggested' | 'rejected'
  reason: string | null
}[] {
  return getDb()
    .select({
      id: links.id,
      reason: links.reason,
      fromType: links.fromType,
      fromId: links.fromId,
      toType: links.toType,
      toId: links.toId,
      origin: links.origin,
      relation: links.relation,
      status: links.status
    })
    .from(links)
    .where(and(isNull(links.deletedAt), eq(links.fromType, 'note'), isNotNull(links.toId)))
    .all()
    .filter((l) => (l.toType === 'note' || l.toType === 'source') && l.status !== 'rejected')
    .map((l) => ({
      id: l.id,
      reason: l.reason,
      from: `note:${l.fromId}`,
      to: `${l.toType}:${l.toId}`,
      kind: l.toType === 'source' ? ('source' as const) : l.origin === 'doc' ? ('reference' as const) : ('related' as const),
      relation: l.relation,
      status: l.status
    }))
}

/**
 * 把“提及”变成链接：在提到本篇标题的那篇笔记里，给标题文字加上指向本篇的链接（undo 为去掉）。
 * 派生后自然成为反向链接。
 */
export function linkMention(noteId: string, mentionNoteId: string, blockId: string, undo = false): boolean {
  const me = noteTitle(noteId)
  if (!me.ok || !me.title.trim()) return false
  return setTextLink(mentionNoteId, blockId, me.title.trim(), undo ? null : `jiwei://note/${noteId}`)
}

/** 与某份资料关联的笔记（手动关联、正文里引用了它）：资料起始页上“接着写”（v0.7.6） */
export function notesForSource(sourceId: string): { id: string; title: string; updatedAt: number }[] {
  return getSqlite()
    .prepare(
      `SELECT DISTINCT n.id, n.title, n.updated_at AS updatedAt FROM links l JOIN notes n ON n.id = l.from_id
       WHERE l.from_type = 'note' AND l.to_type = 'source' AND l.to_id = ? AND l.deleted_at IS NULL AND n.deleted_at IS NULL
       ORDER BY n.updated_at DESC LIMIT 20`
    )
    .all(sourceId) as { id: string; title: string; updatedAt: number }[]
}
