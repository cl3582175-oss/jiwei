import { getSettings } from '../settings'
import { getProviderRow } from './providers'
import { and, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm'
import log from 'electron-log/main'
import { getDb, getSqlite } from '../../db'
import { annotations, assetTexts, noteAssetBlocks, blocks, chunks, notes, sourceSegments, sources } from '../../db/schema'
import { hashText } from '../../lib/derive'
import { registerJobKind } from '../jobs'
import { currentModelId, embed, setStatus } from './embedding'
import { embeddingText } from '../../lib/chunker'
import { isIndexableText } from '../../lib/indexableText'
import { EmbeddingDimensionError } from '../../lib/embeddingDimension'
import { registerIngestJob, enqueueIngestBuilds, type IngestRoot } from './ingestIndex'
import { currentRepresentationVault } from './requestReader'
import { createKnowledgeAccess } from '../knowledgeHealth/access'
import { sourceEvidenceDependencyGraphs } from '../sourceEvidence'

// 知识库索引：笔记（康奈尔行 + 总结段落）与原始资料（分段）两类来源。
// - “不发送给 AI”的笔记与资料不进入索引（使用云端向量服务时也不会外发）
// - 内容哈希不变的分片不重复计算；切换向量模型后全部重建
// - 由后台任务执行，可中断续跑

interface DesiredChunk {
  ownerType: 'block' | 'segment' | 'annotation' | 'asset'
  ownerId: string
  parentType: 'note' | 'source'
  parentId: string
  title: string
  text: string
  hash: string
}

/** 当前应当被索引的全部分片 */
export function desiredChunks(): DesiredChunk[] {
  const db = getDb()
  const noteRows = db
    .select({ id: blocks.id, noteId: blocks.noteId, text: blocks.text, title: notes.title })
    .from(blocks)
    .innerJoin(notes, eq(blocks.noteId, notes.id))
    .where(
      and(
        isNull(blocks.deletedAt),
        isNull(notes.deletedAt),
        eq(notes.aiExcluded, false),
        or(eq(blocks.section, 'row'), eq(blocks.section, 'summary'))
      )
    )
    .all()
  const segRows = db
    .select({
      id: sourceSegments.id,
      sourceId: sourceSegments.sourceId,
      text: sourceSegments.text,
      heading: sourceSegments.heading,
      title: sources.title
    })
    .from(sourceSegments)
    .innerJoin(sources, eq(sourceSegments.sourceId, sources.id))
    .where(
      and(
        isNull(sources.deletedAt),
        or(
          eq(sources.aiExcluded, false),
          and(
            eq(sources.space, 'attachment'),
            sql`${getSettings().ai.embedding?.mode === 'local' ? 1 : 0}`,
            sql`(EXISTS (SELECT 1 FROM project_sources ps JOIN chat_projects p ON p.id=ps.project_id AND p.deleted_at IS NULL WHERE ps.item_type='source' AND ps.item_id=${sources.id} AND ps.origin<>'library') OR EXISTS (SELECT 1 FROM conversation_attachments ca WHERE ca.source_id=${sources.id} AND (EXISTS (SELECT 1 FROM conversations c WHERE c.id=ca.conversation_id AND c.incognito=0 AND c.deleted_at IS NULL) OR EXISTS (SELECT 1 FROM decisions d WHERE d.id=ca.conversation_id AND d.deleted_at IS NULL) OR ca.conversation_id LIKE 'orphan:%')))`,
            sql`NOT EXISTS (SELECT 1 FROM conversation_attachments ca LEFT JOIN conversations c ON c.id=ca.conversation_id WHERE ca.source_id=${sources.id} AND (c.incognito=1 OR ca.conversation_id LIKE 'incognito-draft:%'))`
          )
        )
      )
    )
    .all()
  const candidates: DesiredChunk[] = [
    ...annotationChunks(),
    ...db
      .select({ ref: noteAssetBlocks, text: assetTexts.text, title: notes.title })
      .from(noteAssetBlocks)
      .innerJoin(assetTexts, eq(assetTexts.assetId, noteAssetBlocks.assetId))
      .innerJoin(notes, eq(notes.id, noteAssetBlocks.noteId))
      .where(and(isNull(notes.deletedAt), eq(notes.aiExcluded, false)))
      .all()
      .filter((r) => r.text.trim())
      .map((r) => ({
        ownerType: 'asset' as const,
        ownerId: r.ref.id,
        parentType: 'note' as const,
        parentId: r.ref.noteId,
        title: r.title,
        text: `［图片文字］${r.text}`,
        hash: hashText(r.title, r.text)
      })),
    ...noteRows
      .filter((r) => isIndexableText(r.text))
      .map((r) => ({
        ownerType: 'block' as const,
        ownerId: r.id,
        parentType: 'note' as const,
        parentId: r.noteId,
        title: r.title,
        text: r.text,
        hash: hashText(r.title, r.text)
      })),
    ...segRows
      .filter((r) => isIndexableText(r.text))
      .map((r) => ({
        ownerType: 'segment' as const,
        ownerId: r.id,
        parentType: 'source' as const,
        parentId: r.sourceId,
        title: r.title,
        text: r.heading ? `${r.heading}\n${r.text}` : r.text,
        hash: r.heading ? hashText(r.title, r.heading, r.text) : hashText(r.title, r.text)
      }))
  ]
  const opened = currentRepresentationVault(),
    access = createKnowledgeAccess(opened.connection, opened.vaultId),
    allowed = new Map<string, boolean>()
  // Compatibility maintenance uses the same live provenance policy as immutable
  // producers. Only original private attachments keep their retained local index;
  // derived/private/unknown bodies cannot reach a durable or cloud embedding sink.
  return candidates.filter((chunk) => {
    const key = chunk.parentType + ':' + chunk.parentId
    if (!allowed.has(key)) {
      let eligible = false
      try {
        const row =
            chunk.parentType === 'source'
              ? (opened.connection.prepare('SELECT space FROM sources WHERE id=?').get(chunk.parentId) as { space: string } | undefined)
              : undefined,
          privateOriginal = row?.space === 'attachment' && sourceEvidenceDependencyGraphs(opened.connection, chunk.parentId).length === 0
        eligible =
          access.authorize({
            rootRef: { vaultId: opened.vaultId, entityType: chunk.parentType, entityId: chunk.parentId },
            purpose: privateOriginal ? 'local_embedding' : 'persistence',
            sink: { type: 'local' }
          }).decision === 'allowed'
      } catch {
        /* Unproven owners cannot authorize compatibility indexing. */
      }
      allowed.set(key, eligible)
    }
    return allowed.get(key)!
  })
}

/** 批注检索时的文字：评论 / 提问 + 原文 */
export function annotationText(motivation: string, body: string, quote?: string): string {
  const tag = motivation === 'questioning' ? '［存疑］' : '［批注］'
  return `${tag}${body}${quote ? `\n（原文：${quote.slice(0, 300)}）` : ''}`
}

/** 有评论或提问的批注（所在笔记 / 资料未删除、未设为不发送给 AI） */
function annotationChunks(): DesiredChunk[] {
  const db = getDb()
  const rows = db
    .select()
    .from(annotations)
    .where(and(isNull(annotations.deletedAt), isNotNull(annotations.body)))
    .all()
  if (!rows.length) return []
  const live = (type: 'note' | 'source') => {
    const t = type === 'note' ? notes : sources
    return new Map(
      db
        .select({ id: t.id, title: t.title })
        .from(t)
        .where(and(isNull(t.deletedAt), eq(t.aiExcluded, false)))
        .all()
        .map((r) => [r.id, r.title])
    )
  }
  const titles = { note: live('note'), source: live('source') }
  const out: DesiredChunk[] = []
  for (const r of rows) {
    const title = titles[r.targetType].get(r.targetId)
    if (title === undefined || !r.body?.trim()) continue
    const sel = JSON.parse(r.selector) as { quote?: string }
    const text = annotationText(r.motivation, r.body, sel.quote)
    out.push({
      ownerType: 'annotation',
      ownerId: r.id,
      parentType: r.targetType,
      parentId: r.targetId,
      title,
      text,
      hash: hashText(title, text)
    })
  }
  return out
}

/** Legacy compatibility maintenance never owns an immutable v3 physical index.
 * T035 owns its real builder/activation; these writes cannot clear it. */
function assertLegacyIndexIsolation(sqlite: ReturnType<typeof getSqlite>): void {
  if (sqlite.prepare("SELECT 1 FROM vector_index_catalog WHERE table_name='vec_chunks' AND state<>'dropped' LIMIT 1").get())
    throw new Error('IMMUTABLE_INDEX_OWNED_TABLE')
}
function deleteChunks(rowids: number[], db: ReturnType<typeof getDb>, sqlite: ReturnType<typeof getSqlite>): void {
  if (!rowids.length) return
  assertLegacyIndexIsolation(sqlite)
  const delVec = sqlite.prepare('DELETE FROM vec_chunks WHERE rowid = ?')
  sqlite.transaction(() => {
    for (const r of rowids) delVec.run(BigInt(r))
    for (let i = 0; i < rowids.length; i += 500)
      db.delete(chunks)
        .where(inArray(chunks.rowid, rowids.slice(i, i + 500)))
        .run()
  })()
}

const BATCH = 32

/** sqlite-vec 接收 float32 小端字节 */
export function vecBuffer(v: number[]): Buffer {
  const f = new Float32Array(v)
  return Buffer.from(f.buffer, f.byteOffset, f.byteLength)
}

/** 同步索引：删除过期分片、补齐新分片 */
export async function syncIndex(
  progress: (p: number) => void,
  canceled: () => boolean,
  yieldPoint: () => void = () => {}
): Promise<{ added: number; removed: number }> {
  const db = getDb(),
    sqlite = getSqlite()
  const guardVault = (): void => {
    if (!sqlite.open || getSqlite() !== sqlite || getDb() !== db) throw new Error('INDEX_VAULT_CHANGED')
    assertLegacyIndexIsolation(sqlite)
  }
  guardVault()
  const model = currentModelId()
  const configuration = (): string => {
    const settings = getSettings().ai.embedding
    const provider = settings.mode === 'cloud' && settings.providerId ? getProviderRow(settings.providerId, sqlite) : null
    return JSON.stringify([
      settings,
      provider ? { kind: provider.kind, baseUrl: provider.baseUrl, enabled: provider.enabled, modelCaps: provider.modelCaps } : null
    ])
  }
  const initialConfiguration = configuration()
  const want = desiredChunks()
  const wantMap = new Map(want.map((c) => [`${c.ownerType}:${c.ownerId}`, c]))
  const have = db.select().from(chunks).all()
  const stale = have.filter((h) => {
    const w = wantMap.get(`${h.ownerType}:${h.ownerId}`)
    return !w || w.hash !== h.hash || h.model !== model
  })
  deleteChunks(
    stale.map((s) => s.rowid),
    db,
    sqlite
  )
  const keep = new Set(have.filter((h) => !stale.includes(h)).map((h) => `${h.ownerType}:${h.ownerId}`))
  const todo = want.filter((c) => !keep.has(`${c.ownerType}:${c.ownerId}`))
  setStatus({ indexed: want.length - todo.length, total: want.length })
  if (!todo.length) return { added: 0, removed: stale.length }

  const insVec = sqlite.prepare('INSERT INTO vec_chunks(rowid, embedding) VALUES (?, ?)')
  let done = 0
  const written: number[] = []
  try {
    for (let i = 0; i < todo.length; i += BATCH) {
      guardVault()
      if (canceled()) break
      // 队列与云端向量调用之间可能发生删除/隐私切换，发送前重新核对当前派生状态。
      const current = new Map(desiredChunks().map((c) => [`${c.ownerType}:${c.ownerId}`, c.hash]))
      const batch = todo.slice(i, i + BATCH).filter((c) => current.get(`${c.ownerType}:${c.ownerId}`) === c.hash)
      if (!batch.length) continue
      const guard = (): void => {
        guardVault()
        const live = new Map(desiredChunks().map((c) => [`${c.ownerType}:${c.ownerId}`, c.hash]))
        if (
          canceled() ||
          currentModelId() !== model ||
          configuration() !== initialConfiguration ||
          batch.some((c) => live.get(`${c.ownerType}:${c.ownerId}`) !== c.hash)
        )
          throw new Error('Index content permission changed')
      }
      const vecs = await embed(
        batch.map((c) => embeddingText(c.text)),
        'doc',
        batch.map((c) => c.title),
        guard
      )
      guard()
      sqlite.transaction(() => {
        batch.forEach((c, j) => {
          const row = db
            .insert(chunks)
            .values({
              ownerType: c.ownerType,
              ownerId: c.ownerId,
              parentType: c.parentType,
              parentId: c.parentId,
              hash: c.hash,
              model,
              createdAt: Date.now()
            })
            .onConflictDoUpdate({ target: [chunks.ownerType, chunks.ownerId], set: { hash: c.hash, model, createdAt: Date.now() } })
            .returning({ rowid: chunks.rowid })
            .get()
          sqlite.prepare('DELETE FROM vec_chunks WHERE rowid = ?').run(BigInt(row.rowid))
          insVec.run(BigInt(row.rowid), vecBuffer(vecs[j]))
          written.push(row.rowid)
        })
      })()
      done += batch.length
      progress(done / todo.length)
      guardVault()
      setStatus({ indexed: want.length - todo.length + done, total: want.length })
      yieldPoint()
    }
  } catch (error) {
    if (error instanceof EmbeddingDimensionError) {
      // 后续批次才暴露不兼容时，也回收本轮已写入的向量，避免报告半轮成功。
      guardVault()
      deleteChunks(written, db, sqlite)
      setStatus({ state: 'error', message: error.message, indexed: want.length - todo.length, total: want.length }, model)
    }
    throw error
  }
  guardVault()
  if (done > 0) setStatus({ state: 'ready', message: null })
  return { added: done, removed: stale.length }
}

/** Schedule the guarded serving index, with or without an installed model. */
export async function requestIndex(affected?: IngestRoot): Promise<void> {
  try {
    enqueueIngestBuilds(affected ? [affected] : undefined)
  } catch {
    log.warn('[index] ingest request unavailable')
  }
}

export function registerIndexJob(): void {
  registerIngestJob()
  // Jobs persisted before the transition still have a valid resume path.
  registerJobKind('index.sync', {
    title: () => '更新知识库索引',
    async run() {
      enqueueIngestBuilds()
      return { delegatedTo: 'ingest.project' }
    }
  })
}

export function clearIndex(): void {
  const sqlite = getSqlite(),
    db = getDb()
  assertLegacyIndexIsolation(sqlite)
  sqlite.transaction(() => {
    sqlite.exec('DELETE FROM vec_chunks')
    db.delete(chunks).run()
  })()
}

/** 一份资料的检索准备情况（v0.7.6）：文字分段立即可按关键词检索；语义索引由本地向量模型在后台建立 */
export { indexStats, sourceIndexStatus } from './sourceIndexStatus'
