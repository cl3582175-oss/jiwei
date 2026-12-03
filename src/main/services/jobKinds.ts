import { registerDocumentParseJob, registerDocumentProjectionJob } from './parsers/documentJobs'
import { registerDocumentComponentInstallJob } from './parsers/documentComponents'
import { registerCodeParseJob, registerCodeProjectionJob } from './parsers/codeJobs'
import { registerNativeParseJobs, registerNativeProjectionJobs } from './parsers/nativeJobs'
import { registerTableProjectionJob } from './parsers/tableJobs'
import type { ProcessingReasonCode } from '@shared/knowledgeHealth'
import { verifyAsset } from './knowledgeHealth/sourceInput'
import { canUpgradeSource } from './sourceUpgrade'
import { FORMATS, CURRENT_PARSE_VERSION } from '@shared/formats'
import { externalFetch } from './externalFetch'
import { registerIcsJobs } from './plan/ics'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { getDb, getSqlite } from '../db'
import { assets, sources } from '../db/schema'
import { assetPath, importBytes } from './assets'
import { registerJobKind, enqueue } from './jobs'
import { listSegments, replaceSegments, type SegmentInput } from './segments'
import { requestIndex } from './ai/indexer'
import { deviceId } from './device'
import type { TextSegment } from '../lib/segment'
import { applyRecognized, IMAGE_EXTS, maybeAutoRecognize, recordPages, wakeWaitingDigests } from './recognize'
import { getSettings } from './settings'
import { sourceJobTitle } from './sourceJobTitle'
import { captureSourceEvidenceUpdate } from './sourceEvidence'
import { registerReexecutionJob } from './knowledgeHealth/workService'
import { registerEvaluationJob } from './knowledgeHealth/evaluationRunner'

// 后台任务类型注册：资料解析、网页抓取。解析完成后触发知识库索引更新。

export const PARSERS: Record<string, string> = Object.fromEntries(
  Object.entries(FORMATS).flatMap(([ext, info]) => (info.parser ? [[ext, info.parser]] : []))
)

/** 资料是否支持当前版本的解析（图片资料由文档识别生成文字） */
export function canSegment(ext: string): boolean {
  return ext in PARSERS || IMAGE_EXTS.has(ext)
}

export { enqueueSegment } from './segmentJobs'
import { enqueueSegment } from './segmentJobs'

export function enqueueFetch(sourceId: string, afterCommit?: (effect: () => void) => void): void {
  enqueue('source.fetch', { sourceId }, { dedupeKey: `fetch:${sourceId}`, afterCommit })
}

/** 补救：v0.5.1.1 之前 PDF 解析全部失败，启动时为没有分段的 PDF 重新排队 */
export function resegmentEmptyPdfs(): number {
  const rows = getDb()
    .select({ id: sources.id })
    .from(sources)
    .innerJoin(assets, eq(sources.assetId, assets.id))
    .where(
      and(
        isNull(sources.deletedAt),
        eq(assets.ext, 'pdf'),
        sql`NOT EXISTS (SELECT 1 FROM source_segments g WHERE g.source_id = ${sources.id})`
      )
    )
    .all()
  for (const r of rows) enqueueSegment(r.id)
  return rows.length
}

export function registerJobKinds(): void {
  registerReexecutionJob()
  registerEvaluationJob()
  registerDocumentParseJob()
  registerDocumentComponentInstallJob()
  registerCodeParseJob()
  registerDocumentProjectionJob()
  registerCodeProjectionJob()
  registerTableProjectionJob()
  registerNativeParseJobs()
  registerNativeProjectionJobs()
  registerIcsJobs()
  registerJobKind<{ sourceId: string; upgrade?: boolean }>('source.segment', {
    pausable: true,
    restartOnPolicyChange: () => true,
    processingOwner: ({ sourceId }) => ({ entityType: 'source', entityId: sourceId }),
    lane: ({ upgrade }) => (upgrade ? 'background' : 'user'),
    input: ({ sourceId }, vaultId) => {
      const row = getDb()
        .select({ ext: assets.ext })
        .from(sources)
        .leftJoin(assets, eq(sources.assetId, assets.id))
        .where(eq(sources.id, sourceId))
        .get()
      return {
        kind: 'local-preview',
        root: { vaultId, entityType: 'source', entityId: sourceId },
        recipe: { parseVersion: CURRENT_PARSE_VERSION, worker: row?.ext ? (PARSERS[row.ext] ?? 'image-recognition') : 'unavailable' }
      }
    },
    title: ({ sourceId }) => `解析资料：${sourceJobTitle(sourceId)}`,
    async run({ sourceId, upgrade }, ctx) {
      ctx.processing?.('parse', 'running')
      const skip = (reason: ProcessingReasonCode) => {
        ctx.processing?.('parse', 'skipped', undefined, reason)
        return { skipped: reason }
      }
      try {
        if (upgrade && !getSettings().retrieval.autoUpgrade) return skip('UPGRADE_PAUSED')
        if (upgrade && !canUpgradeSource(sourceId)) return skip('UPGRADE_INELIGIBLE')
        const row = getDb()
          .select({ s: sources, a: assets })
          .from(sources)
          .leftJoin(assets, eq(sources.assetId, assets.id))
          .where(eq(sources.id, sourceId))
          .get()
        if (!row?.a) return skip('SOURCE_FILE_MISSING')
        const effects: (() => void)[] = []
        const afterCommit = (effect: () => void): void => {
          effects.push(effect)
        }
        // 图片资料：整张图按“扫描页”识别
        if (IMAGE_EXTS.has(row.a.ext)) {
          if (!ctx.commit) throw new Error('JOB_COMMIT_REQUIRED')
          const image = ctx.commit(() => {
            recordPages(sourceId, [{ page: 1, need: 'scan' }], afterCommit)
            applyRecognized(sourceId, afterCommit)
            getDb().update(sources).set({ parseVersion: CURRENT_PARSE_VERSION }).where(eq(sources.id, sourceId)).run()
            ctx.processing?.('parse', 'skipped', undefined, 'IMAGE_REQUIRES_RECOGNITION')
            return { image: true }
          })
          effects.forEach((effect) => effect())
          if (!upgrade) maybeAutoRecognize(sourceId)
          return image
        }
        const task = PARSERS[row.a.ext]
        if (!task) return skip('FORMAT_UNSUPPORTED')
        const result = await ctx.worker<TextSegment[] | SegmentInput[] | { title: string; segments: SegmentInput[] }>(task, {
          path: assetPath(row.a.id, row.a.ext),
          ext: row.a.ext,
          name: row.s.originalName ?? row.s.title
        })
        if (ctx.isCanceled()) return
        if (upgrade && !canUpgradeSource(sourceId)) return skip('UPGRADE_INELIGIBLE')
        if (!ctx.commit) throw new Error('JOB_COMMIT_REQUIRED')
        const hasPages = !Array.isArray(result) && 'pages' in result
        const parsed = ctx.commit(() => {
          const segs = Array.isArray(result) ? result : result.segments
          // 网页解析可能晚于字幕与截图完成；正文刷新只能替换正文，不能清空课程材料。
          // 缓存并入之前先保留旧 OCR 身份，随后重切才能为它建立别名与改写批注。
          const course = listSegments(sourceId).filter(
            (s) => s.kind === 'transcript' || (s.kind === 'slide' && row.s.url) || s.kind.startsWith('ocr:')
          )
          const n = replaceSegments(sourceId, [...(segs as SegmentInput[]), ...course], afterCommit)
          // PDF：登记需要识别的页，并入已有的识别结果（重新解析不必重算），按设置自动识别
          if (hasPages) {
            recordPages(
              sourceId,
              (result as { pages: { page: number; need: 'scan' | 'table' | 'figure'; error?: string }[] }).pages,
              afterCommit
            )
            applyRecognized(sourceId, afterCommit)
          }
          getDb().update(sources).set({ parseVersion: CURRENT_PARSE_VERSION }).where(eq(sources.id, sourceId)).run()
          ctx.processing?.('parse', 'ready', segs.length, 'LEGACY_PARSE')
          return { segments: n }
        })
        effects.forEach((effect) => effect())
        if (hasPages && !upgrade) maybeAutoRecognize(sourceId)
        requestIndex({ type: 'source', id: sourceId })
        return parsed
      } finally {
        // execute 先持久化解析结果状态，再检查整理是否仍需等待解析任务本身。
        setImmediate(() => {
          if (!ctx.isCanceled() && !ctx.signal?.aborted) wakeWaitingDigests(sourceId)
        })
      }
    }
  })

  // 网页：抓取并保存快照（防止原网页失效），再提取正文
  registerJobKind<{ sourceId: string }>('source.fetch', {
    // Asset import precedes guarded source commit; it cannot yet promise safe pause.
    processingOwner: ({ sourceId }) => ({ entityType: 'source', entityId: sourceId }),
    lane: 'user',
    title: ({ sourceId }) => `抓取网页：${sourceJobTitle(sourceId)}`,
    input: ({ sourceId }, vaultId) => ({
      kind: 'local-preview',
      root: { vaultId, entityType: 'source', entityId: sourceId },
      recipe: { parseVersion: CURRENT_PARSE_VERSION, worker: 'parseHtml' }
    }),
    async run({ sourceId }, ctx) {
      ctx.processing?.('parse', 'running')
      const s = getDb().select().from(sources).where(eq(sources.id, sourceId)).get()
      if (!s?.url) {
        ctx.processing?.('parse', 'skipped', undefined, 'SOURCE_URL_MISSING')
        return { skipped: 'no url' }
      }
      const lineage = captureSourceEvidenceUpdate(sourceId),
        sourceUrls: string[] = []
      const res = await externalFetch(s.url, {
        signal: ctx.signal,
        maxBytes: 8 * 1024 * 1024,
        validateUrl: (url) => {
          sourceUrls.push(url)
        }
      })
      if (res.status !== 200) throw new Error(`HTTP ${res.status}`)
      const type = res.headers.get('content-type') ?? ''
      if (!/html|text/.test(type)) throw new Error(`不支持的网页类型：${type}`)
      const html = res.text
      const ref = await importBytes('snapshot.html', 'text/html', new TextEncoder().encode(html))
      if (!ctx.inputGuard || !ctx.commit) throw new Error('JOB_COMMIT_REQUIRED')
      const receipt = await verifyAsset(
        { connection: getSqlite(), vaultId: ctx.inputGuard.proof.original.root.vaultId },
        ref.id,
        ctx.signal
      )
      const parsed = await ctx.worker<{ title: string; segments: SegmentInput[] }>('parseHtml', { path: assetPath(ref.id, 'html') })
      const effects: (() => void)[] = []
      const result = ctx.commit(() => {
        receipt.assertCurrent()
        lineage.assertCurrent()
        getDb().update(sources).set({ assetId: ref.id, updatedAt: Date.now(), updatedBy: deviceId() }).where(eq(sources.id, sourceId)).run()
        // 用户未自定义标题（仍为网址形式）时，采用网页标题
        if (parsed.title && s.title.includes(new URL(s.url!).hostname)) {
          getDb()
            .update(sources)
            .set({ title: parsed.title.slice(0, 200) })
            .where(eq(sources.id, sourceId))
            .run()
        }
        lineage.sealAfterChange(sourceUrls)
        const course = listSegments(sourceId).filter((segment) => segment.kind === 'transcript' || segment.kind === 'slide')
        const n = replaceSegments(sourceId, [...parsed.segments, ...course], (effect) => effects.push(effect))
        getDb().update(sources).set({ parseVersion: CURRENT_PARSE_VERSION }).where(eq(sources.id, sourceId)).run()
        ctx.processing?.('parse', 'ready', parsed.segments.length, 'LEGACY_PARSE')
        return { segments: n }
      })
      effects.forEach((effect) => effect())
      requestIndex({ type: 'source', id: sourceId })
      return result
    }
  })
}
