import { refreshAttachmentNotePrivacy } from './notePrivacy'
import { FORMATS } from '@shared/formats'
import log from 'electron-log/main'
import { recordingAudio, recordingForSource, purgeRecording } from './recording'
import { recordings } from '../db/schema'
import { enqueueMoss, mossStatus } from './moss'
import { basename, extname } from 'path'
import { stat } from 'fs/promises'
import { BrowserWindow, dialog, shell } from 'electron'
import { and, desc, eq, inArray, isNull, like, or, type SQL } from 'drizzle-orm'
import { getDb, getSqlite, onDatabaseClosing } from '../db'
import { emit } from '../events'
import {
  assets,
  sources,
  taggings,
  sourcePages,
  conversationAttachments,
  chunks,
  jobs,
  links,
  annotations,
  chatProjects,
  projectSources
} from '../db/schema'
import { newId } from '../lib/ids'
import { deviceId } from './device'
import { recordActivity } from './stats'
import { deletedCategoryIds, descendantIds } from './categories'
import { entitiesWithTag, tagIdsFor } from './tags'
import { assetPath, assetUrl, collectGarbage, importBytes, importFile } from './assets'
import { cancelJob } from './jobs'
import { canSegment, enqueueFetch, enqueueSegment } from './jobKinds'
import { applySubtitleFile, canAutoTranscribe, enqueueTranscribe, findSidecarSubtitles, isMedia } from './asr'
import { deleteSegments, listSegments } from './segments'
import { enqueueIngestBuilds } from './ai/ingestIndex'
import type { ImportResult, Source, SourceKind, SourceQuery, SourceUpdate } from '@shared/types'
import { tr } from '../lib/messages'
import { captureSourceEvidenceUpdate } from './sourceEvidence'

export const EXT_KIND: Record<string, SourceKind> = Object.fromEntries(Object.entries(FORMATS).map(([ext, info]) => [ext, info.kind]))

function query(conds: SQL[]): Source[] {
  const rows = getDb()
    .select({ s: sources, a: assets })
    .from(sources)
    .leftJoin(assets, eq(sources.assetId, assets.id))
    .where(and(...conds))
    .orderBy(desc(sources.createdAt))
    .all()
  const tagMap = tagIdsFor(
    'source',
    rows.map((r) => r.s.id)
  )
  return rows.map(({ s, a }) => ({
    id: s.id,
    title: s.title,
    kind: s.kind as SourceKind,
    ...(s.webOrigin ? { webOrigin: s.webOrigin } : {}),
    assetUrl: s.kind === 'recording' ? (recordingAudio(s.id) ? `jiwei://recording/${s.id}` : null) : a ? assetUrl(a.id, a.ext) : null,
    recordingScene: s.kind === 'recording' ? recordingForSource(s.id)?.scene : undefined,
    originalName: s.originalName,
    mime: a?.mime ?? null,
    size: a?.size ?? 0,
    url: s.url,
    author: s.author,
    publishedAt: s.publishedAt,
    accessedAt: s.accessedAt,
    categoryId: s.categoryId,
    aiExcluded: s.aiExcluded,
    space: s.space,
    tagIds: tagMap.get(s.id) ?? [],
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    deletedAt: s.deletedAt
  }))
}

export function listSources(q: SourceQuery): Source[] {
  const conds: SQL[] = [isNull(sources.deletedAt), eq(sources.space, q.space ?? 'library')]
  if (q.categoryId !== undefined) {
    if (q.categoryId === null) {
      const dead = deletedCategoryIds()
      conds.push(dead.length ? or(isNull(sources.categoryId), inArray(sources.categoryId, dead))! : isNull(sources.categoryId))
    } else {
      conds.push(inArray(sources.categoryId, q.includeDescendants ? descendantIds(q.categoryId) : [q.categoryId]))
    }
  }
  if (q.kind) conds.push(q.kind === 'audio' ? inArray(sources.kind, ['audio', 'recording']) : eq(sources.kind, q.kind))
  if (q.tagId) conds.push(inArray(sources.id, entitiesWithTag('source', q.tagId)))
  if (q.search?.trim()) {
    const pat = `%${q.search.trim()}%`
    conds.push(or(like(sources.title, pat), like(sources.originalName, pat), like(sources.url, pat), like(sources.author, pat))!)
  }
  const result = query(conds)
  if (!q.scene && !q.seriesId && !q.personId && !q.from && !q.to) return result
  return result.filter((s) => {
    const r = recordingForSource(s.id)
    if ((q.scene && (r?.scene ?? 'unspecified') !== q.scene) || (q.seriesId && r?.seriesId !== q.seriesId)) return false
    const date = new Date(r?.startedAt ?? s.accessedAt).toLocaleDateString('sv')
    if ((q.from && date < q.from) || (q.to && date > q.to)) return false
    return (
      !q.personId ||
      listSegments(s.id).some((seg) => seg.locator.personId === q.personId) ||
      (!!r && (JSON.parse(r.participants) as string[]).includes(q.personId))
    )
  })
}

export const getSource = (id: string): Source | null => query([eq(sources.id, id)])[0] ?? null

// The source transaction owns this synchronous event. An empty job ID records
// that no queue task was involved.
export function recordFileImport(connection: ReturnType<typeof getSqlite>, sourceId: string, startedAt: number): void {
  const observedAt = Date.now()
  connection
    .prepare(
      `INSERT INTO processing_stage_events(id,root_type,root_id,job_id,attempt,stage,status,started_at,ended_at,created_at)
       VALUES(?,'source',?,'',0,'import','ready',?,?,?)`
    )
    .run(newId(), sourceId, startedAt, observedAt >= startedAt ? observedAt : null, observedAt)
}

/** 导入文件：内容相同的文件只存一份；已在资料库（未删除）中的相同文件跳过 */
export async function importPaths(
  paths: string[],
  categoryId?: string | null,
  init?: { aiExcluded?: boolean; onCreated?: (sourceId: string, assetId: string) => void; reuseExisting?: boolean }
): Promise<ImportResult> {
  const out: ImportResult = { imported: [], duplicates: 0 }
  const db = getDb()
  const connection = getSqlite()
  const pendingSegments: string[] = []
  let closed = false,
    pendingNativeIngest = false
  const sameOwner = (): boolean => {
    try {
      return getDb() === db && getSqlite() === connection && connection.open
    } catch {
      return false
    }
  }
  const assertOwner = (): void => {
    if (closed || !sameOwner()) throw new Error('SOURCE_IMPORT_OWNER_CHANGED')
  }
  const flushSegments = (): void => {
    while (pendingSegments.length) {
      if (!sameOwner()) throw new Error('SOURCE_IMPORT_OWNER_CHANGED')
      enqueueSegment(pendingSegments[0])
      pendingSegments.shift()
    }
    if (pendingNativeIngest) {
      if (!sameOwner()) throw new Error('SOURCE_IMPORT_OWNER_CHANGED')
      // Subtitle/media originals have a dedicated producer rather than legacy
      // text segments. Capture its intent in this owner after the full batch.
      enqueueIngestBuilds()
      pendingNativeIngest = false
    }
  }
  // Closing notifies while this actual connection is still current/open. Persist
  // committed-file intents there; never carry IDs into the replacement vault.
  const stopClosing = onDatabaseClosing((closing) => {
    if (closing !== connection) return
    closed = true
    flushSegments()
  })
  try {
    for (const p of paths) {
      assertOwner()
      const startedAt = Date.now()
      const info = await stat(p)
      assertOwner()
      if (!info.isFile()) continue
      const { row } = await importFile(p)
      assertOwner()
      const dup = db
        .select({ id: sources.id })
        .from(sources)
        .where(
          and(
            eq(sources.assetId, row.id),
            isNull(sources.deletedAt),
            eq(sources.space, 'library'),
            init?.aiExcluded ? eq(sources.aiExcluded, true) : undefined
          )
        )
        .get()
      if (dup && init?.reuseExisting !== false) {
        out.duplicates++
        continue
      }
      const id = newId()
      const now = Date.now()
      const name = basename(p)
      db.transaction(() => {
        db.insert(sources)
          .values({
            id,
            title: name.replace(/\.[^.]+$/, ''),
            kind: EXT_KIND[extname(name).slice(1).toLowerCase()] ?? 'other',
            assetId: row.id,
            originalName: name,
            accessedAt: now,
            categoryId: categoryId ?? null,
            aiExcluded: init?.aiExcluded ?? false,
            createdAt: now,
            updatedAt: now,
            updatedBy: deviceId()
          })
          .run()
        recordFileImport(connection, id, startedAt)
        init?.onCreated?.(id, row.id)
      })
      recordActivity('source_add')
      out.imported.push(getSource(id)!)
      if (!canSegment(row.ext)) pendingNativeIngest = true
      if (canSegment(row.ext)) pendingSegments.push(id)
      else if (isMedia(row.ext) && !init?.aiExcluded) {
        // 视频 / 音频：同名字幕优先；否则转写引擎已安装时自动转写
        const sub = findSidecarSubtitles(p)
        if (sub) {
          try {
            applySubtitleFile(id, sub)
          } catch (e) {
            log.warn('[sources] subtitles', e)
          }
        } else if (mossStatus().state === 'ready') enqueueMoss(id)
        else if (canAutoTranscribe()) enqueueTranscribe(id)
      }
      emit('sources:changed', { id })
    }
  } finally {
    try {
      flushSegments()
    } finally {
      stopClosing()
    }
  }
  return out
}

/** A committed inbox checkpoint may outlive the import's final queue flush.
 * Restore only a missing processing intent through the ordinary producers;
 * completed/running jobs remain owned by their existing scheduler path. */
export function resumeImportedSource(id: string): void {
  const { s, a } = row(id)
  if (s.deletedAt) throw new Error('SOURCE_IMPORT_UNAVAILABLE')
  const kind = s.url && !a ? 'source.fetch' : a && canSegment(a.ext) ? 'source.segment' : null
  if (kind) {
    const dedupeKey = `${kind === 'source.fetch' ? 'fetch' : 'segment'}:${id}`,
      intent = getDb()
        .select({ id: jobs.id })
        .from(jobs)
        .where(and(eq(jobs.kind, kind), eq(jobs.dedupeKey, dedupeKey)))
        .get()
    if (!intent) {
      if (kind === 'source.fetch') enqueueFetch(id)
      else enqueueSegment(id)
    }
  } else if (a) enqueueIngestBuilds()
  else throw new Error('SOURCE_IMPORT_UNAVAILABLE')
}

export async function importDialog(win: BrowserWindow | null, categoryId?: string | null): Promise<ImportResult> {
  const opts: Electron.OpenDialogOptions = { properties: ['openFile', 'multiSelections'] }
  const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
  if (res.canceled) return { imported: [], duplicates: 0 }
  return importPaths(res.filePaths, categoryId)
}

/**
 * 内置浏览器：把正在看的网页存为资料（v0.6.0）。直接使用网页中已加载的内容（登录后才能看的页面也能存），
 * 同一网址复用已有资料；内容有变化时更新快照，重新分段（片段 ID 按内容沿用，批注与引用不失效）。
 */
export async function saveWebPage(
  input: { url: string; title: string; html: string; webOrigin?: import('@shared/retrieval').WebOrigin },
  valid?: () => boolean
): Promise<Source> {
  const db = getDb()
  const ref = await importBytes('snapshot.html', 'text/html', new TextEncoder().encode(input.html))
  if (valid && !valid()) throw new Error('Page changed')
  const now = Date.now()
  const candidates = db
    .select()
    .from(sources)
    .where(and(eq(sources.url, input.url), eq(sources.kind, 'web'), eq(sources.space, 'library'), isNull(sources.deletedAt)))
    .all()
  const existing = candidates.find((s) => (s.webOrigin?.provider ?? 'local') === (input.webOrigin?.provider ?? 'local'))
  if (existing) {
    const set: Partial<typeof sources.$inferInsert> = { accessedAt: now, webOrigin: input.webOrigin ?? null }
    if (existing.assetId !== ref.id) {
      set.assetId = ref.id
      set.updatedAt = now
      set.updatedBy = deviceId()
    }
    const lineage = captureSourceEvidenceUpdate(existing.id)
    db.transaction(() => {
      lineage.assertCurrent()
      db.update(sources).set(set).where(eq(sources.id, existing.id)).run()
      lineage.sealAfterChange()
    })
    if (existing.assetId !== ref.id) enqueueSegment(existing.id)
    emit('sources:changed', { id: existing.id })
    return getSource(existing.id)!
  }
  const id = newId()
  db.insert(sources)
    .values({
      id,
      title: input.title.trim().slice(0, 500) || new URL(input.url).hostname,
      kind: 'web',
      webOrigin: input.webOrigin ?? null,
      url: input.url,
      assetId: ref.id,
      accessedAt: now,
      createdAt: now,
      updatedAt: now,
      updatedBy: deviceId()
    })
    .run()
  recordActivity('source_add')
  enqueueSegment(id)
  emit('sources:changed', { id })
  return getSource(id)!
}

export function addUrl(
  url: string,
  title?: string,
  categoryId?: string | null,
  opts: { projectId?: string; onCreated?: (sourceId: string) => void; afterCommit?: (effect: () => void) => void } = {}
): Source {
  const parsed = new URL(url)
  if (!/^https?:$/.test(parsed.protocol)) throw new Error(tr('只支持 http(s) 网址', 'Only http(s) links are supported'))
  const id = newId()
  const now = Date.now()
  getDb().transaction((tx) => {
    if (
      opts.projectId &&
      !tx
        .select({ id: chatProjects.id })
        .from(chatProjects)
        .where(and(eq(chatProjects.id, opts.projectId), isNull(chatProjects.deletedAt)))
        .get()
    )
      throw new Error(tr('项目不存在或已删除', 'Project not found'))
    tx.insert(sources)
      .values({
        id,
        title: title?.trim() || parsed.hostname + parsed.pathname.replace(/\/$/, ''),
        kind: 'web',
        url: parsed.toString(),
        accessedAt: now,
        categoryId: opts.projectId ? null : (categoryId ?? null),
        ...(opts.projectId ? { space: 'attachment' as const, aiExcluded: true } : {}),
        createdAt: now,
        updatedAt: now,
        updatedBy: deviceId()
      })
      .run()
    if (opts.projectId)
      tx.insert(projectSources).values({ projectId: opts.projectId, itemType: 'source', itemId: id, origin: 'url', createdAt: now }).run()
    opts.onCreated?.(id)
  })
  recordActivity('source_add')
  enqueueFetch(id, opts.afterCommit)
  const notify = () => emit('sources:changed', { id })
  if (opts.afterCommit) opts.afterCommit(notify)
  else notify()
  return getSource(id)!
}

/** 下载的二进制资料走与本地文件相同的资产去重、分段和索引路径。 */
export async function importContent(
  name: string,
  mime: string,
  bytes: Uint8Array,
  init: { title: string; url?: string; onCreated?: (sourceId: string) => void }
): Promise<Source> {
  const db = getDb(),
    connection = getSqlite(),
    assertOwner = (): void => {
      if (getDb() !== db || getSqlite() !== connection || !connection.open) throw new Error('SOURCE_IMPORT_OWNER_CHANGED')
    }
  const startedAt = Date.now()
  const asset = await importBytes(name, mime, bytes)
  assertOwner()
  const existing = db
    .select()
    .from(sources)
    .where(and(eq(sources.assetId, asset.id), isNull(sources.deletedAt), eq(sources.space, 'library')))
    .get()
  if (existing) return getSource(existing.id)!
  const id = newId(),
    now = Date.now()
  const ext = extname(name).slice(1).toLowerCase()
  db.transaction(() => {
    assertOwner()
    db.insert(sources)
      .values({
        id,
        title: init.title.slice(0, 500),
        url: init.url ?? null,
        kind: EXT_KIND[ext] ?? 'other',
        originalName: name,
        assetId: asset.id,
        accessedAt: now,
        createdAt: now,
        updatedAt: now,
        updatedBy: deviceId()
      })
      .run()
    recordFileImport(connection, id, startedAt)
    init.onCreated?.(id)
  })
  recordActivity('source_add')
  if (canSegment(ext)) enqueueSegment(id)
  else enqueueIngestBuilds()
  emit('sources:changed', { id })
  return getSource(id)!
}

export function updateSource(id: string, patch: SourceUpdate): void {
  if (patch.aiExcluded === false && getSource(id)?.space === 'attachment')
    throw new Error('Archive this attachment before sharing it with AI')
  const lineage = captureSourceEvidenceUpdate(id)
  getDb().transaction(() => {
    lineage.assertCurrent()
    if (patch.aiExcluded !== undefined)
      getDb().update(recordings).set({ localOnly: patch.aiExcluded }).where(eq(recordings.sourceId, id)).run()
    getDb()
      .update(sources)
      .set({ ...patch, updatedAt: Date.now(), updatedBy: deviceId() })
      .where(eq(sources.id, id))
      .run()
    lineage.sealAfterChange()
  })
  emit('sources:changed', { id })
}

function row(id: string) {
  const r = getDb()
    .select({ s: sources, a: assets })
    .from(sources)
    .leftJoin(assets, eq(sources.assetId, assets.id))
    .where(eq(sources.id, id))
    .get()
  if (!r) throw new Error(`Source not found: ${id}`)
  return r
}

export async function openSource(id: string): Promise<void> {
  const { s, a } = row(id)
  if (s.url) await shell.openExternal(s.url)
  else if (a) {
    const err = await shell.openPath(assetPath(a.id, a.ext))
    if (err) throw new Error(err)
  }
}

export function revealSource(id: string): void {
  const { a } = row(id)
  if (a) shell.showItemInFolder(assetPath(a.id, a.ext))
}

const spaceOf = (id: string): string | undefined =>
  getDb().select({ space: sources.space }).from(sources).where(eq(sources.id, id)).get()?.space

export function trashSource(id: string): void {
  getSqlite().prepare('DELETE FROM job_steps WHERE source_id=?').run(id)
  getDb().update(sources).set({ deletedAt: Date.now(), updatedAt: Date.now(), updatedBy: deviceId() }).where(eq(sources.id, id)).run()
  // 资料库里的资料删除不改变任何笔记的附件限制，只有附件空间的来源才需要逐篇重算。
  if (spaceOf(id) === 'attachment') refreshAttachmentNotePrivacy([id], true)
  emit('sources:changed', { id })
}

/** 永久删除：移除记录；素材文件仅在无其他引用时删除 */
export async function purgeSource(id: string): Promise<void> {
  const db = getDb()
  const recording = recordingForSource(id)
  if (recording) await purgeRecording(recording.id)
  db.delete(taggings)
    .where(and(eq(taggings.entityType, 'source'), eq(taggings.entityId, id)))
    .run()
  purgeSourceData(id)
  await collectGarbage()
}

/** 为视频 / 音频导入字幕（替换现有转写稿） */
export async function importSubtitlesDialog(win: BrowserWindow | null, sourceId: string): Promise<number | null> {
  const opts: Electron.OpenDialogOptions = { properties: ['openFile'], filters: [{ name: 'Subtitles', extensions: ['srt', 'vtt'] }] }
  const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
  if (res.canceled || !res.filePaths[0]) return null
  return applySubtitleFile(sourceId, res.filePaths[0])
}

/** 删除来源的派生数据；调用方的生命周期事务可以一起回滚。 */
export function purgeSourceData(id: string): void {
  const db = getDb(),
    sqlite = getSqlite()
  const wasAttachment = spaceOf(id) === 'attachment'
  db.transaction(() => {
    sqlite.prepare('DELETE FROM job_steps WHERE source_id=?').run(id)
    const pending = db
      .select()
      .from(jobs)
      .all()
      .filter((j) => {
        try {
          return (JSON.parse(j.payload) as { sourceId?: string }).sourceId === id
        } catch {
          return false
        }
      })
    for (const job of pending) cancelJob(job.id)
    const vectors = db
      .select({ rowid: chunks.rowid })
      .from(chunks)
      .where(and(eq(chunks.parentType, 'source'), eq(chunks.parentId, id)))
      .all()
    for (const v of vectors) sqlite.prepare('DELETE FROM vec_chunks WHERE rowid = ?').run(BigInt(v.rowid))
    db.delete(chunks)
      .where(and(eq(chunks.parentType, 'source'), eq(chunks.parentId, id)))
      .run()
    db.delete(conversationAttachments).where(eq(conversationAttachments.sourceId, id)).run()
    db.delete(projectSources)
      .where(and(eq(projectSources.itemType, 'source'), eq(projectSources.itemId, id)))
      .run()
    db.delete(sourcePages).where(eq(sourcePages.sourceId, id)).run()
    db.delete(annotations)
      .where(and(eq(annotations.targetType, 'source'), eq(annotations.targetId, id)))
      .run()
    db.delete(links)
      .where(or(and(eq(links.fromType, 'source'), eq(links.fromId, id)), and(eq(links.toType, 'source'), eq(links.toId, id))))
      .run()
    db.delete(sources).where(eq(sources.id, id)).run()
    deleteSegments(id)
    // 归档过的资料已记为公开（released_attachments），彻底删除也不重新上锁。
    if (wasAttachment) refreshAttachmentNotePrivacy([id], true)
  })
}
