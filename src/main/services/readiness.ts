import { and, eq, inArray, isNull } from 'drizzle-orm'
import { FORMATS } from '@shared/formats'
import { ReadinessItemSchema, type Readiness, type ReadinessItem } from '@shared/readiness'
export type { Readiness } from '@shared/readiness'
// Source ingestion readiness and actual selected-source reading are distinct.
export { sourceIntegrity, unreadSourceIntegrity, createSourceIntegrityTracker, type SourceIntegrity } from './sourceIntegrity'
import { getDb, getSqlite } from '../db'
import { sources, assets, chatProjects, projectSources } from '../db/schema'
import { canReadSource } from './attachmentsAccess'
import { sourceRecognition } from './recognize'
import { canAutoTranscribe } from './asr'
import { sourceHasSelectedContent, sourceIngestJob, sourceIngestPending, sourceNativeFieldEncoding, sourceReadableSegmentCount } from './ai/sourceIndexStatus'
import { enqueueSegment } from './segmentJobs'
import { retryJob } from './jobs'
import { getSettings } from './settings'
import { tr } from '../lib/messages'

type SourceRow = typeof sources.$inferSelect & { ext: string | null }
function calculate(row: SourceRow, conversationId: string | null): Readiness {
  const sql = getSqlite()
  const jobs = sql
    .prepare(
      "SELECT status FROM jobs WHERE kind IN ('source.segment','source.fetch') AND (dedupe_key IN (?,?) OR json_extract(payload,'$.sourceId')=?) ORDER BY updated_at DESC,created_at DESC"
    )
    .all(`segment:${row.id}`, `fetch:${row.id}`, row.id) as { status: string }[]
  if (jobs.some((j) => j.status === 'queued' || j.status === 'running')) return { state: 'preparing', reason: 'parsing' }
  // Original subtitles use the guarded native producer, not the legacy format
  // parser/segment cache. A registered extension alone never proves readiness.
  if (row.ext === 'srt' || row.ext === 'vtt') {
    if (sourceHasSelectedContent(row.id, conversationId)) return { state: 'ready' }
    const job = sourceIngestJob(row.id)
    if (sourceIngestPending(job?.status)) return { state: 'preparing', reason: 'parsing' }
    return { state: 'unreadable', reason: job?.status === 'failed' ? 'failed' : 'empty', action: null }
  }
  const media = ['audio', 'video', 'recording'].includes(row.kind)
  const format = row.ext ? FORMATS[row.ext] : null
  if (row.ext && !format?.parser && row.kind !== 'image' && !media)
    return {
      state: 'unreadable',
      reason: 'unsupported',
      action: null,
      ...(format?.note ? { note: format.note[getSettings().language.startsWith('zh') ? 'zh' : 'en'] } : {})
    }
  if (media && !sql.prepare("SELECT 1 FROM source_segments WHERE source_id=? AND kind='transcript' AND trim(text)<>'' LIMIT 1").get(row.id))
    return { state: 'unreadable', reason: 'needs-transcript', action: canAutoTranscribe() ? 'transcribe' : null }
  if (jobs[0]?.status === 'failed' || row.parseVersion < 0) return { state: 'unreadable', reason: 'failed', action: null }
  const nativeFields = sourceNativeFieldEncoding(row.id, conversationId)
  if (nativeFields?.state === 'partial' && nativeFields.uncovered)
    return { state: 'partial', reason: 'native-fields-uncovered', uncovered: nativeFields.uncovered, action: null }
  const pages = sql.prepare("SELECT status FROM source_pages WHERE source_id=? AND need='scan'").all(row.id) as { status: string }[]
  const pending = pages.filter((p) => p.status === 'pending' || p.status === 'failed').length
  const readable = sourceReadableSegmentCount(row.id) > 0,
    selected = sourceHasSelectedContent(row.id, conversationId)
  if (pending) {
    const { engine, running } = sourceRecognition(row.id)
    const recognizing = engine === 'ready' && running
    const action: 'recognize' | 'install-recognizer' | null = recognizing
      ? null
      : engine === 'ready'
        ? 'recognize'
        : engine === 'needs-install'
          ? 'install-recognizer'
          : null
    const blockedBy = engine === 'off' || engine === 'no-vision-model' || engine === 'excluded' ? engine : undefined
    const scan = {
      reason: 'scan-pending' as const,
      pending,
      total: pages.length,
      action,
      ...(recognizing ? { recognizing } : {}),
      ...(blockedBy ? { blockedBy } : {})
    }
    return readable || selected ? { state: 'partial', ...scan } : { state: 'unreadable', ...scan }
  }
  if (selected) return { state: 'ready' }
  const ingest = sourceIngestJob(row.id)
  if (ingest && sourceIngestPending(ingest.status)) return { state: 'preparing', reason: 'indexing', progress: ingest.progress }
  return readable ? { state: 'ready' } : { state: 'unreadable', reason: 'empty', action: null }
}
/** 默认只返回允许AI读取的资料库；附件必须有仍有效的所属对话关系，不能接受调用者自造的allow。 */
export function readinessMany(ids: string[], conversationId: string | null = null): Record<string, Readiness> {
  return calculateMany(ids, (row) => canReadSource(row.id, conversationId), conversationId)
}

/** 项目来源管理界面显式验证有效项目和所属关系；不借用对话身份，也不接受自造 allow。 */
export function projectReadinessMany(projectId: string, ids: string[]): Record<string, Readiness> {
  const db = getDb()
  if (
    !db
      .select({ id: chatProjects.id })
      .from(chatProjects)
      .where(and(eq(chatProjects.id, projectId), isNull(chatProjects.deletedAt)))
      .get()
  )
    throw new Error(tr('项目不存在或已删除', 'Project not found'))
  const relations = new Map(
    db
      .select()
      .from(projectSources)
      .where(and(eq(projectSources.projectId, projectId), eq(projectSources.itemType, 'source')))
      .all()
      .map((row) => [row.itemId, row])
  )
  return calculateMany(ids, (row) => {
    const relation = relations.get(row.id)
    return !!relation && row.deletedAt === null && (row.space === 'library' ? !row.aiExcluded : relation.origin !== 'library')
  })
}

function calculateMany(
  ids: string[],
  permitted: (row: typeof sources.$inferSelect) => boolean,
  conversationId: string | null = null
): Record<string, Readiness> {
  const out: Record<string, Readiness> = {}
  for (let at = 0; at < ids.length; at += 500) {
    const rows = getDb()
      .select({ s: sources, ext: assets.ext })
      .from(sources)
      .leftJoin(assets, eq(assets.id, sources.assetId))
      .where(inArray(sources.id, ids.slice(at, at + 500)))
      .all()
    for (const { s, ext } of rows) if (permitted(s)) out[s.id] = calculate({ ...s, ext }, conversationId)
  }
  return out
}
export function sourceReadiness(sourceId: string, conversationId: string | null = null): Readiness {
  return readinessMany([sourceId], conversationId)[sourceId] ?? { state: 'unreadable', reason: 'empty', action: null }
}
export function retrySource(sourceId: string, conversationId: string | null = null): void {
  if (!canReadSource(sourceId, conversationId)) throw new Error('Source is outside the allowed scope')
  const asset = getSqlite().prepare('SELECT a.ext FROM sources s JOIN assets a ON a.id=s.asset_id WHERE s.id=?').get(sourceId) as
    { ext: string } | undefined
  if (asset?.ext === 'srt' || asset?.ext === 'vtt') {
    const job = sourceIngestJob(sourceId)
    if (!job || !['failed', 'canceled'].includes(job.status))
      throw new Error(tr('字幕内容尚未就绪，请在后台任务中查看处理状态', 'Subtitle content is not ready; check its background task'))
    retryJob(job.id)
    return
  }
  enqueueSegment(sourceId)
}
/** 后端上下文使用与界面相同的状态含义；不包含格式或模型的内部错误细节。 */
export function readinessDescription(r: Readiness, zh: boolean): string {
  if (r.state === 'ready') return zh ? '已就绪' : 'Ready'
  if (r.state === 'preparing')
    return r.reason === 'parsing'
      ? zh
        ? '正在读取内容'
        : 'Reading content'
      : zh
        ? `正在建立检索索引 ${Math.floor((r.progress ?? 0) * 100)}%`
        : `Building search index ${Math.floor((r.progress ?? 0) * 100)}%`
  if (r.state === 'partial' && r.reason === 'native-fields-uncovered')
    return zh
      ? `有 ${r.uncovered} 个原生字段尚未编码，仍可按原件读取`
      : `${r.uncovered} native fields are not encoded; original cell facts remain readable`
  if (r.state === 'partial')
    return r.recognizing
      ? zh
        ? `正在识别扫描页，还剩 ${r.pending} 页，识别完成前这些页搜不到`
        : `Recognizing scanned pages, ${r.pending} left; they can't be searched until done`
      : zh
        ? `${r.total} 页扫描页中还有 ${r.pending} 页没识别，这些页搜不到`
        : `${r.pending} of ${r.total} scanned pages not recognized yet; they can't be searched`
  if (r.reason === 'scan-pending' && r.recognizing)
    return zh ? '正在识别扫描件，识别完成前内容搜不到' : "Recognizing the scanned document; its content can't be searched until done"
  const messages = {
    'scan-pending': ['这是扫描件，还没有识别，内容暂时搜不到', "Scanned document not recognized yet; its content can't be searched"],
    unsupported: ['暂时读不了这种格式的内容', "This format can't be read yet"],
    'needs-transcript': ['还没有转写，说的内容暂时搜不到', "Not transcribed yet; speech can't be searched"],
    empty: ['没有读到文字内容', 'No text found'],
    failed: ['读取失败，可以重新读取', "Couldn't read this file; try again"]
  }
  return messages[r.reason][zh ? 0 : 1]
}

export function readinessForSources(ids: string[], conversationId: string | null = null): ReadinessItem[] {
  const states = readinessMany(ids, conversationId),
    selected = [...new Set(ids)].filter((id) => states[id] && states[id].state !== 'ready').slice(0, 5)
  const rows = selected.length
    ? getDb().select({ id: sources.id, title: sources.title }).from(sources).where(inArray(sources.id, selected)).all()
    : []
  return selected.flatMap((sourceId) => {
    const source = rows.find((r) => r.id === sourceId)
    return source ? [{ sourceId, title: source.title, readiness: states[sourceId] }] : []
  })
}
export function storedReadiness(raw: string | null, conversationId: string): ReadinessItem[] {
  try {
    const parsed = ReadinessItemSchema.array()
      .max(5)
      .safeParse(raw ? (JSON.parse(raw) as { readiness?: unknown }).readiness : [])
    return parsed.success ? parsed.data.filter((item) => canReadSource(item.sourceId, conversationId)) : []
  } catch {
    return []
  }
}
