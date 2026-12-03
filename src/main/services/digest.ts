import { createHash } from 'node:crypto'
import { v7 as uuidv7 } from 'uuid'
import { canUseNote } from './notePrivacy'
import { createModelRequest, type ModelRequestOptions } from './ai/request'
import { ModelBudgetError } from './ai/modelContext'
import { tokenValue, type BudgetEvidence, type ContextPlanRecord } from './ai/contextPlan'
import { parsePointLines, normalizeMindmap, normalizeOutline, DigestTreeSchema, DigestOutlineSchema, type Points } from './digestFormat'
import { notePrivacyEn, notePrivacyZh } from '../../renderer/src/features/notes/notePrivacyMessages'
import { protectNoteAttachments, protectProposalAttachments, protectProposalEvidence } from './attachmentDerived'
import { canReadSource } from './attachmentsAccess'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { tool } from 'ai'
import { getDb, getSqlite } from '../db'
import { jobs, sources } from '../db/schema'
import { webOriginEvidence } from '@shared/retrieval'
import { emit } from '../events'
import { markdownToNodes } from '../lib/markdown'
import type { ProposalOp } from '@shared/types'
import { formatMoney } from '@shared/money'
import {
  enqueue,
  JobDeferred,
  patchQueuedPayload,
  registerJobKind,
  runJobNow,
  PermanentJobError,
  TemporaryJobError,
  redactedJobFailure,
  type JobContext
} from './jobs'
import {
  applyRecognized,
  digestWaiting,
  ensureRecognition,
  pendingRecognition,
  recognitionEndedSince,
  sourceParsing,
  sourceRecognition,
  unrecognizedPages
} from './recognize'
import { digestHandoff, type DigestHandoff } from './digestHandoff'
import { chatStorage } from './ai/chatStorage'
import { assertOwnedReadSession, type RequestReadSession } from './ai/requestReadSession'
import { evidenceReadState } from './ai/structuredRead'
import { type EvidenceTextUnit, type EvidenceTextView, sliceEvidenceText, evidenceCoverage } from './ai/evidenceReader'
import {
  openDigestReader,
  withDigestReader,
  digestView,
  captureDigestDispatch,
  checkDigestDispatch,
  digestProcessing,
  digestRange,
  type DigestDispatch
} from './digestRead'
import { createNote, getNote } from './notes'
import { createProposal } from './proposals'
import { relate } from './connections'
import { getSettings } from './settings'
import { quickModel, structured } from './ai/structured'
import { buildMindmap } from './ai/tools'
import { costOf } from './agent/pricing'
import type { EvidenceDependencyGraph } from '@shared/ragCore'
import { createCitationSnapshotter } from './knowledgeHealth/evidence'
import { selectedContextRangeHit } from './ai/selectedContext'
import { captureEvidenceDependencies } from './ai/evidenceDependencies'

// 整份资料（或一个页码范围）的思维导图 / 总结 / 康奈尔提纲（v0.7.6）。
// 几百页的资料放不进一次对话：先分批读取、逐批提炼要点（快速模型），再汇总成结果（对话模型），
// 最后作为提案放进笔记，由用户确认。开始前在对话里给出预计费用、请用户确认。

export type DigestTask = 'mindmap' | 'summary' | 'outline'
export interface DigestInput {
  conversationId?: string | null
  sourceId: string
  task: DigestTask
  fromPage?: number
  toPage?: number
  /** 放进哪篇笔记；不填则新建一篇并关联资料 */
  noteId?: string | null
  providerId: string
  model: string
}

const CHUNK = 9000
const JOB = 'source.digest'
// Old cached Points/ops have no complete provenance. A new key prevents them
// from silently acquiring a graph reconstructed from today's source state.
const PROMPT_VERSION = 'digest-v5-dependencies'
type DigestPart = { ids: string[]; text: string; ranges: { unitId: string; start: number; end: number }[] }
type DigestMap = {
  points: Points
  dependencies: DigestPart['ranges']
  evidenceDependencies: EvidenceDependencyGraph
  plans: readonly ContextPlanRecord[]
  key: string
}
const mapSystem = (zh: boolean): string =>
  zh
    ? '你在帮用户通读一份长资料。每行方括号是片段 ID 与页码。只提炼原文中的核心内容。第一行写 # 主题，之后每行写 - 要点 {片段ID}。写 5～12 条，每条一句、不超过 60 字。不要 JSON，不要解释格式。'
    : 'Read this consecutive part of a long source. Each line starts with [segment ID page]. Use only supplied facts. The first line is # Topic, then one - point {segmentID} per line. Give 5–12 points, at most 60 characters each. No JSON or format commentary.'
const reduceSystem = (task: DigestTask, zh: boolean): string =>
  task === 'mindmap'
    ? zh
      ? '根据各部分要点画整份资料的思维导图。根节点不超过12字，第一层4～8个分支，2～3层、20～45节点，节点不超过15字。引用要点时填写对应 segmentId。'
      : 'Draw a mind map from the part summaries: root topic, 4–8 branches, 2–3 levels, 20–45 short nodes. Cite segmentId for sourced nodes.'
    : task === 'summary'
      ? zh
        ? '根据各部分要点写整份资料的总结：先用2～3句话说清主题与核心结论，再按结构分3～7个小标题，每个小标题下2～4条要点。总长500～1200字。直接输出Markdown正文，不要JSON、不要工具调用。'
        : 'Summarize the whole source from these part summaries: 2–3 sentences for the main conclusions, 3–7 headed sections with 2–4 points each, 400–900 words. Output Markdown directly, no JSON or tool calls.'
      : zh
        ? '根据各部分要点起草整份资料的康奈尔笔记提纲：6～16行，每行线索是复习问题，笔记是2～5条Markdown要点，并列出依据的片段ID。'
        : 'Draft a Cornell outline from the summaries: 6–16 rows, review questions as cues, 2–5 Markdown points each, and supporting segment IDs.'
function fits(work: () => unknown): boolean {
  try {
    work()
    return true
  } catch (error) {
    if (error instanceof ModelBudgetError && error.code === 'BUDGET_CANNOT_FIT') return false
    throw error
  }
}
async function fitsAsync(work: () => Promise<unknown>): Promise<boolean> {
  try {
    await work()
    return true
  } catch (error) {
    if (error instanceof ModelBudgetError && error.code === 'BUDGET_CANNOT_FIT') return false
    throw error
  }
}
function provenanceFor(
  input: DigestInput,
  view: EvidenceTextView,
  webOrigin: Parameters<typeof webOriginEvidence>[0],
  zh: boolean
): string {
  const selected = digestRange(input, view)
  return [
    webOriginEvidence(webOrigin, zh),
    zh
      ? '本次仅整理选定范围内的可用文字。未知、未读或未识别内容不能被声称已经覆盖。'
      : 'Digest only the available selected text. Do not claim coverage of unknown, unread or unrecognized content.',
    JSON.stringify({
      coverage: evidenceCoverage(view),
      readState: evidenceReadState(view, selected, { full: input.fromPage == null && input.toPage == null }),
      requestedPages: [input.fromPage ?? null, input.toPage ?? null],
      unavailableUnits: selected.filter((u) => u.text === null).length,
      unlocatedUnits: input.fromPage != null || input.toPage != null ? view.units.filter((u) => pageOf(u) === null).length : 0
    })
  ]
    .filter(Boolean)
    .join('\n')
}
interface DigestJobInput extends DigestInput {
  noteId: string
  dispatch: DigestDispatch
  redirectedFrom?: string
  noWait?: true
}
const stepKey = (model: string, data: unknown): string =>
  createHash('sha256')
    .update(JSON.stringify([PROMPT_VERSION, model, data]))
    .digest('hex')

const pageOf = (s: EvidenceTextUnit): number | null => {
  const pages = s.nativeRefs.flatMap((ref) => (ref.location.kind === 'page' ? [ref.location.page] : []))
  if (pages.length) return Math.min(...pages)
  const m = /page=(\d+)/.exec(String(s.locator.value ?? ''))
  return m ? Number(m[1]) : null
}

/** Counts available selected text; unknown original coverage stays unknown. */
export function sourceSize(sourceId: string, reader: RequestReadSession) {
  assertOwnedReadSession(reader)
  if (!reader.bindings.some((binding) => binding.rootRef.entityType === 'source' && binding.rootRef.entityId === sourceId)) {
    if (!reader.domainRoots.some((root) => root.entityType === 'source' && root.entityId === sourceId))
      throw new Error('ROOT_OUTSIDE_REQUEST_SCOPE')
    return { segments: null, chars: null, availableChars: 0, unreadUnits: null, pages: null, mode: 'unread' as const }
  }
  const view = digestView({ sourceId }, reader),
    units = view.units
  const pages = units.reduce(
    (m, s) =>
      Math.max(
        m,
        pageOf(s) ?? 0,
        ...s.nativeRefs.flatMap((ref) => (ref.location.kind === 'page' ? [ref.location.pageEnd ?? ref.location.page] : [])),
        typeof s.locator.pageEnd === 'number' ? s.locator.pageEnd : 0
      ),
    0
  )
  const availableChars = units.reduce((n, s) => n + (s.text?.length ?? 0), 0),
    unreadUnits = units.filter((unit) => unit.text === null).length
  return {
    segments: units.length,
    chars: unreadUnits ? null : availableChars,
    availableChars,
    unreadUnits,
    pages: pages || null,
    mode: evidenceReadState(view).mode
  }
}

/** Only headings actually declared by this selection. */
export function sourceOutline(
  sourceId: string,
  reader: RequestReadSession
): { title: string; page: number | null; ordinal: number; readFrom: number }[] {
  const units = digestView({ sourceId }, reader).units
  return units.flatMap((s, i) =>
    s.heading && s.heading !== units[i - 1]?.heading ? [{ title: s.heading, page: pageOf(s), ordinal: s.ordinal, readFrom: i }] : []
  )
}

function rangeOf(input: Pick<DigestInput, 'sourceId' | 'fromPage' | 'toPage'>, reader: RequestReadSession): EvidenceTextUnit[] {
  return digestRange(input, digestView(input, reader)).filter((unit) => unit.text?.trim())
}

/** The same range partitioner serves local previews and authorized async counts. */
function* chunkPlan(units: EvidenceTextUnit[]): Generator<string, DigestPart[], boolean> {
  const out: DigestPart[] = []
  let cur: DigestPart = { ids: [], text: '', ranges: [] }
  for (const s of units) {
    const text = s.text!
    for (let start = 0; start < text.length;) {
      const lineFor = (body: string) => `[${s.identity.id}${pageOf(s) ? ` p.${pageOf(s)}` : ''}] ${body}\n`
      let slice = sliceEvidenceText(text, start, CHUNK - 256)
      // Shrink a page, never discard the remaining native range. The next page
      // starts at this exact end in the same selected immutable view.
      if (!(yield lineFor(slice.text))) {
        let low = 1,
          high = slice.text.length,
          best: ReturnType<typeof sliceEvidenceText> | null = null
        while (low <= high) {
          const size = Math.floor((low + high) / 2),
            candidate = sliceEvidenceText(text, start, size)
          if (candidate.end > start && (yield lineFor(candidate.text))) {
            best = candidate
            low = size + 1
          } else high = size - 1
        }
        if (!best) throw new ModelBudgetError('BUDGET_CANNOT_FIT')
        slice = best
      }
      const line = lineFor(slice.text)
      if (cur.text && (cur.text.length + line.length > CHUNK || !(yield cur.text + line))) {
        out.push(cur)
        cur = { ids: [], text: '', ranges: [] }
      }
      cur.ranges.push({ unitId: s.identity.id, start, end: slice.end })
      cur.ids.push(s.identity.id)
      cur.text += line
      start = slice.end
    }
  }
  if (cur.text) out.push(cur)
  return out
}
function chunks(units: EvidenceTextUnit[], accepts: (text: string) => boolean): DigestPart[] {
  const planning = chunkPlan(units)
  let next = planning.next()
  while (!next.done) next = planning.next(accepts(next.value))
  return next.value
}
async function chunksAsync(units: EvidenceTextUnit[], accepts: (text: string) => Promise<boolean>): Promise<DigestPart[]> {
  const planning = chunkPlan(units)
  let next = planning.next()
  while (!next.done) next = planning.next(await accepts(next.value))
  return next.value
}

/** 预计规模与费用（美元；价格未知时为 null） */
export function estimateDigest(
  input: DigestInput,
  reader?: RequestReadSession
): {
  segments: number
  batches: number | null
  pages: [number, number] | null
  cost: number | null
  preparing: boolean
} {
  return withDigestReader(input, reader, (selected) => {
    const preparing = digestView(input, selected).binding.kind === 'transient_snapshot' && !!digestWaiting(input)
    const segs = rangeOf(input, selected),
      view = digestView(input, selected)
    const src = getDb().select().from(sources).where(eq(sources.id, input.sourceId)).get()!
    const zh = getSettings().language.startsWith('zh'),
      provenance = provenanceFor(input, view, src.webOrigin ?? undefined, zh)
    const quick = quickModel(input.providerId, input.model)
    const base = { ...input, system: mapSystem(zh), prompt: '', guard: () => selected.assertCurrent() }
    const mapRequest = createModelRequest({ ...base, model: quick })
    const finalRequest = createModelRequest({ ...base, system: reduceSystem(input.task, zh) })
    const mapNeedsCount = mapRequest.needsProviderCount,
      finalNeedsCount = finalRequest.needsProviderCount
    if (mapNeedsCount || finalNeedsCount) {
      // Confirmation is a local read. Do not send source text to countTokens
      // before authorization, or present pending native plans as fitting batches.
      const pages = segs.map(pageOf).filter((page): page is number => page !== null)
      return {
        segments: segs.length,
        batches: null,
        pages: pages.length ? ([Math.min(...pages), Math.max(...pages)] as [number, number]) : null,
        preparing,
        cost: null
      }
    }
    const previewMap = (text: string) => mapRequest.preview({ prompt: provenance + '\n\n' + text })
    const parts = chunks(segs, (text) => fits(() => previewMap(text)))
    const mapCosts = parts.map((part) => {
      const plan = previewMap(part.text).plan,
        total = Object.values(plan.tokenLedger).reduce((sum, value) => sum + tokenValue(value)!, 0)
      const output = tokenValue(plan.tokenLedger.output)!,
        input = total - output
      const capacity = plan.contextCapacity.state === 'known' ? plan.contextCapacity.value : 0
      // Include the one allowed length retry. This is a budget ceiling, not an
      // assertion about future model output length or tokenizer usage.
      return costOf(base.providerId, quick, {
        inputTokens: 2 * input,
        outputTokens: output + Math.min(output * 2, 65536, capacity - input),
        reasoningTokens: 0,
        cachedInputTokens: 0
      }).cost
    })
    const finalPlan = finalRequest.preview({ prompt: provenance }).plan
    const capacity = finalPlan.contextCapacity.state === 'known' ? finalPlan.contextCapacity.value : null
    // A bounded reduction tree consumes all groups; each successful compression
    // decreases the node count. At most N reduce calls, each with its own ceiling.
    const reduce =
      capacity === null
        ? null
        : costOf(input.providerId, input.model, {
            inputTokens: Math.max(0, capacity - 1024) * (input.task === 'summary' ? 2 : 3),
            outputTokens: Math.min(capacity, 65536) * (input.task === 'summary' ? 2 : 3),
            reasoningTokens: 0,
            cachedInputTokens: 0
          }).cost
    const quickPlan = mapRequest.preview({ prompt: provenance }).plan
    const quickCapacity = quickPlan.contextCapacity.state === 'known' ? quickPlan.contextCapacity.value : null
    const intermediate =
      parts.length < 2
        ? 0
        : quickCapacity === null
          ? null
          : costOf(input.providerId, quick, {
              inputTokens: Math.max(0, quickCapacity - 1024) * (parts.length - 1) * 2,
              outputTokens: Math.min(quickCapacity, 65536) * (parts.length - 1) * 2,
              reasoningTokens: 0,
              cachedInputTokens: 0
            }).cost
    const map = mapCosts.some((value) => value === null) ? null : mapCosts.reduce<number>((sum, value) => sum + value!, 0)
    const pages = segs.map(pageOf).filter((p): p is number => p !== null)
    return {
      segments: segs.length,
      batches: parts.length,
      pages: pages.length ? [Math.min(...pages), Math.max(...pages)] : null,
      preparing,
      cost: preparing || map === null || reduce === null || intermediate === null ? null : map + reduce + intermediate
    }
  })
}

const TASK_ZH: Record<DigestTask, string> = { mindmap: '思维导图', summary: '总结', outline: '康奈尔提纲' }
const TASK_EN: Record<DigestTask, string> = { mindmap: 'mind map', summary: 'summary', outline: 'Cornell outline' }

/** 确认卡片上的一句话与费用说明 */
export function describeDigest(input: DigestInput, zh: boolean, reader?: RequestReadSession): { title: string; detail: string } {
  return withDigestReader(input, reader, (selected) => {
    const title = digestView(input, selected).title
    const e = estimateDigest(input, selected)
    const pages =
      input.fromPage !== undefined || input.toPage !== undefined ? [input.fromPage ?? 1, input.toPage ?? (zh ? '末' : 'end')] : e.pages
    const range = pages
      ? zh
        ? `第 ${pages[0]}–${pages[1]} 页`
        : `pages ${pages[0]}–${pages[1]}`
      : zh
        ? '当前选定的可用文字'
        : 'the available selected text'
    const s = getSettings()
    const cost =
      e.cost === null
        ? zh
          ? '价格未知'
          : 'unknown'
        : `${zh ? '按请求预算估算 ' : 'request-budget estimate '}${formatMoney(e.cost, s.money, s.language)}`
    const redirect =
      input.noteId && !canUseNote(input.noteId, input.conversationId ?? null)
        ? (zh ? notePrivacyZh : notePrivacyEn).digestTargetRedirect
        : ''
    const unavailable = sourceRecognition(input.sourceId).engine !== 'ready'
    const pending = unavailable
      ? unrecognizedPages(input.sourceId, input.fromPage, input.toPage, 'pending').length
      : pendingRecognition(input.sourceId, input.fromPage, input.toPage).pending.length
    const recognition = !pending
      ? e.preparing
        ? zh
          ? '资料仍在准备，文字量和费用尚不确定。'
          : 'The source is still being prepared; the text volume and cost are not yet known.'
        : ''
      : unavailable
        ? zh
          ? `其中 ${pending} 页是图片或扫描页，当前没有可用的识别，整理会缺这些页。`
          : `${pending} pages are images or scans; recognition is currently unavailable, so these pages will be missing from the digest.`
        : zh
          ? `其中 ${pending} 页是图片或扫描页，会先识别再整理；识别后内容会变多，费用以实际为准。`
          : `${pending} pages are images or scans and will be recognized first; the cost may be higher once their text is added.`
    const batches =
      e.batches === null
        ? zh
          ? '批次数将在开始后按预算确定'
          : 'the batch count will be determined after starting'
        : zh
          ? `分 ${e.batches} 批读取`
          : `${e.batches} batches`
    return zh
      ? {
          title: `把《${title}》${range}整理成${TASK_ZH[input.task]}`,
          detail: `共 ${e.segments} 段，${batches}；预计费用 ${cost}（以实际为准）。在后台进行，完成后作为提案放进笔记，由你确认。${redirect ? ` ${redirect}` : ''}${recognition ? ` ${recognition}` : ''}`
        }
      : {
          title: `Turn ${range} of "${title}" into a ${TASK_EN[input.task]}`,
          detail: `${e.segments} segments; ${batches}; estimated cost ${cost}. Runs in the background and arrives as a proposal in a note for you to confirm.${redirect ? ` ${redirect}` : ''}${recognition ? ` ${recognition}` : ''}`
        }
  })
}

function validate(input: DigestInput): void {
  if (
    !input.sourceId ||
    !input.providerId ||
    !input.model ||
    !['mindmap', 'summary', 'outline'].includes(input.task) ||
    (input.fromPage != null && (!Number.isInteger(input.fromPage) || input.fromPage < 1)) ||
    (input.toPage != null && (!Number.isInteger(input.toPage) || input.toPage < (input.fromPage ?? 1)))
  )
    throw new PermanentJobError('Invalid digest parameters')
}

function newDigestNote(input: DigestInput, src: { id: string; title: string; space: string }): string {
  const zh = getSettings().language.startsWith('zh')
  const id = createNote({ title: zh ? `《${src.title}》${TASK_ZH[input.task]}` : `${src.title} — ${TASK_EN[input.task]}` }).id
  relate(id, 'source', input.sourceId)
  if (src.space === 'attachment') protectNoteAttachments(id, [src.id])
  return id
}

export function startDigest(
  input: DigestInput,
  reader?: RequestReadSession,
  onPrepared?: () => void
): { jobId: string; noteId: string; handoff: DigestHandoff } {
  validate(input)
  return withDigestReader(input, reader, (selected) => {
    const src = getDb().select().from(sources).where(eq(sources.id, input.sourceId)).get()
    if (!src || src.deletedAt) throw new PermanentJobError('Source not found')
    if (!canReadSource(input.sourceId, input.conversationId ?? null)) throw new PermanentJobError('This source is excluded from AI')
    const pendingPublication = !!selected.connection
      .prepare(
        `SELECT 1 FROM source_pages p WHERE p.source_id=? AND p.status='done' AND length(trim(p.text))>0
      AND NOT EXISTS (SELECT 1 FROM source_segments s WHERE s.source_id=p.source_id AND s.kind='ocr:'||p.need AND s.text=p.text AND json_extract(s.locator,'$.value')='page='||p.page) LIMIT 1`
      )
      .get(input.sourceId)
    const dispatch = captureDigestDispatch(input, selected, !!digestWaiting(input) || pendingPublication)
    if (!rangeOf(input, selected).length && !digestWaiting(input))
      throw new PermanentJobError(getSettings().language.startsWith('zh') ? '这个范围里没有文字内容' : 'No text in this range')
    onPrepared?.()
    selected.assertCurrent()
    const noteId = getDb().transaction(() => {
      const id = input.noteId && canUseNote(input.noteId, input.conversationId ?? null) ? input.noteId : newDigestNote(input, src)
      if (src.space === 'attachment') protectNoteAttachments(id, [src.id])
      return id
    })
    const redirectedFrom = input.noteId && input.noteId !== noteId ? input.noteId : undefined
    const jobId = enqueue(JOB, { ...input, noteId, dispatch, ...(redirectedFrom ? { redirectedFrom } : {}) })
    if (dispatch.stage === 'prepare' && digestWaiting(input)) ensureRecognition(input.sourceId)
    return { jobId, noteId, handoff: digestHandoff(jobId) }
  })
}

export function digestNow(jobId: string): void {
  const row = getDb().select().from(jobs).where(eq(jobs.id, jobId)).get()
  if (row?.kind !== JOB || !patchQueuedPayload(jobId, { noWait: true })) return
  runJobNow(jobId)
}

/** 确认整理后识别被取消或失败结束：用已有内容整理（缺页写进提案），不再替用户重新排识别。 */
function recognitionAbandoned(input: DigestJobInput, ctx: JobContext): boolean {
  if (!ctx.jobId) return false
  const createdAt = getDb().select({ createdAt: jobs.createdAt }).from(jobs).where(eq(jobs.id, ctx.jobId)).get()?.createdAt
  return createdAt !== undefined && !sourceParsing(input.sourceId) && recognitionEndedSince(input.sourceId, createdAt)
}

function guardDigest(input: DigestJobInput, ctx: JobContext): void {
  if (ctx.isCanceled() || ctx.signal?.aborted) throw ctx.signal?.reason ?? new Error('canceled')
  if (!canReadSource(input.sourceId, input.conversationId ?? null)) throw new PermanentJobError('Source access revoked')
}

const SAFE_FAILURES = new Set([
  'Invalid digest parameters',
  'Source not found',
  'This source is excluded from AI',
  'No text in this range',
  'Source access revoked',
  'DIGEST_SELECTED_INPUT_UNAVAILABLE',
  'DIGEST_PROVIDER_UNAVAILABLE',
  'DIGEST_UNBOUND_LEGACY_JOB',
  'DIGEST_INPUT_CHANGED',
  'DIGEST_OWNER_ENDED',
  'DIGEST_JOB_OWNER_CHANGED',
  'DIGEST_POLICY_CHANGED',
  'DIGEST_CACHE_OWNER_CHANGED',
  'DIGEST_CACHE_UNBOUND',
  'DIGEST_EPHEMERAL_RESUME_UNAVAILABLE',
  'DIGEST_CACHE_CHANGED',
  'DIGEST_CACHE_UNAVAILABLE',
  'DIGEST_SELECTED_MEMBERS_UNAVAILABLE',
  'READ_SESSION_RELEASED',
  'READ_SESSION_POLICY_CHANGED',
  'REQUEST_VAULT_CHANGED',
  'SOURCE_UNAVAILABLE',
  'SOURCE_INTEGRITY',
  'CHAT_SESSION_UNAVAILABLE',
  'CHAT_LIFETIME_ENDED',
  'STALE_INPUT',
  'PAYLOAD_HASH_MISMATCH',
  'Empty digest points',
  'Empty digest summary',
  'Empty digest outline',
  'Cannot create digest result note',
  'BUDGET_UNVERIFIABLE',
  'BUDGET_CANNOT_FIT'
])
function safeFailure(error: unknown): Error {
  if (error instanceof JobDeferred) return error
  const message = error instanceof Error ? error.message : ''
  return redactedJobFailure(error, SAFE_FAILURES.has(message) ? message : 'DIGEST_OPERATION_FAILED')
}
function run(input: DigestJobInput, ctx: JobContext): Promise<{ noteId: string }> {
  try {
    return runBound(input, ctx).catch((error) => {
      throw safeFailure(error)
    })
  } catch (error) {
    throw safeFailure(error)
  }
}
function runBound(input: DigestJobInput, ctx: JobContext): Promise<{ noteId: string }> {
  validate(input)
  guardDigest(input, ctx)
  const before = openDigestReader(input, ctx.signal)
  try {
    checkDigestDispatch(input, input.dispatch, before)
  } finally {
    before.release()
  }
  const processingStarted = !!(
    ctx.jobId && getSqlite().prepare("SELECT 1 FROM job_steps WHERE job_id=? AND step_key='digest:v3:processing'").get(ctx.jobId)
  )
  // 同步退回 queued：同一次 tick 启动的识别也必须能看到这份整理的等待范围。
  if (!processingStarted && input.dispatch.stage === 'prepare' && digestWaiting(input) && !recognitionAbandoned(input, ctx)) {
    ensureRecognition(input.sourceId)
    throw new JobDeferred(60_000, 'waiting')
  }
  if (!processingStarted && input.dispatch.stage === 'prepare') applyRecognized(input.sourceId)
  const operation = input.conversationId ? chatStorage().operation([input.conversationId]) : null
  const signal = operation ? AbortSignal.any([operation.signal, ...(ctx.signal ? [ctx.signal] : [])]) : ctx.signal
  let reader: RequestReadSession
  try {
    reader = openDigestReader(input, signal)
  } catch (error) {
    operation?.release()
    throw error
  }
  return digestSource(input, { ...ctx, signal }, reader).finally(() => {
    reader.release()
    operation?.release()
  })
}

async function digestSource(input: DigestJobInput, ctx: JobContext, reader: RequestReadSession): Promise<{ noteId: string }> {
  const processing = await digestProcessing(input, input.dispatch, reader, ctx)
  const { guard, step, view } = processing
  try {
    guard()
    const zh = getSettings().language.startsWith('zh')
    const src = getDb().select().from(sources).where(eq(sources.id, input.sourceId)).get()!
    if (src.space === 'attachment') protectNoteAttachments(input.noteId, [src.id])
    const selectedUnits = digestRange(input, view)
    const units = selectedUnits.filter((unit) => unit.text?.trim())
    const missing = unrecognizedPages(input.sourceId, input.fromPage, input.toPage)
    const quick = processing.quick
    const provenance = provenanceFor(input, view, src.webOrigin ?? undefined, zh)
    const request = (model: string, system: string, prompt: string): ModelRequestOptions => ({
      guard,
      purpose: 'digest',
      providerId: input.providerId,
      model,
      system,
      prompt: provenance ? provenance + '\n\n' + prompt : prompt,
      signal: ctx.signal,
      sensitive: true,
      manifestId: view.binding.kind === 'durable_manifest' ? view.binding.manifestId : null
    })
    const mapPreview = createModelRequest(request(quick, mapSystem(zh), ''))
    const accepts = (text: string) => fitsAsync(() => mapPreview.plan({ prompt: provenance + '\n\n' + text }))
    const parts = await chunksAsync(units, accepts)
    if (!parts.length) throw new PermanentJobError('No text in this range')
    const keys = parts.map((part) => stepKey(quick, ['map', processing.fingerprint, zh, part.ranges, part.text, provenance]))
    const mapped: DigestMap[] = []
    const unitById = new Map(units.map((unit) => [unit.identity.id, unit]))
    const capture = createCitationSnapshotter(reader)
    const mapDependencies = (ranges: DigestPart['ranges']) =>
      captureEvidenceDependencies(
        reader,
        uuidv7(),
        ranges.map((range) => capture(selectedContextRangeHit(reader, view, unitById.get(range.unitId)!, range.start, range.end)))
      )
    const evidence = (ranges: DigestPart['ranges'], representation?: string): BudgetEvidence[] =>
      ranges.map((range) => {
        const unit = unitById.get(range.unitId)!
        return {
          key: stepKey(quick, [processing.fingerprint, range, representation ?? null]),
          versionId: view.binding.kind === 'durable_manifest' ? view.binding.revisionId : view.binding.snapshotId,
          unitId: range.unitId,
          textRange: { start: range.start, end: range.end },
          root: { type: view.rootRef.entityType, id: view.rootRef.entityId },
          sourceSpans: unit.nativeRefs,
          text: representation ?? unit.text!.slice(range.start, range.end),
          transformation: representation ? 'compression' : 'pagination'
        }
      })
    for (const [i, part] of parts.entries()) {
      guard()
      mapped.push(
        await step(keys[i], async () => {
          const evidenceDependencies = mapDependencies(part.ranges)
          const call = createModelRequest({ ...request(quick, mapSystem(zh), part.text), evidence: evidence(part.ranges) })
          const r = await call.generate('text')
          guard()
          const points = parsePointLines(r.text, new Set(part.ids))
          if (!points.points.length) throw new TemporaryJobError('Empty digest points')
          return { points, dependencies: part.ranges, evidenceDependencies, plans: call.state.plans, key: keys[i] }
        })
      )
      ctx.progress(Math.min(0.95, (i + 1) / (parts.length + 1)))
    }
    const render = (nodes: DigestMap[]) =>
      nodes
        .map(
          ({ points: m }, i) =>
            `## ${i + 1}. ${m.topic}\n${m.points.map((p) => `- ${p.text}${p.segmentId ? ` {${p.segmentId}}` : ''}`).join('\n')}`
        )
        .join('\n\n')
    const valid = new Set(parts.flatMap((p) => p.ids))
    const native = new Map(units.map((unit) => [unit.identity.id, unit.nativeId]))
    const segs = (ids: (string | undefined)[]): string[] => [
      ...new Set(ids.flatMap((id) => (id && valid.has(id) && native.get(id) ? [native.get(id)!] : [])))
    ]
    const range =
      input.fromPage != null || input.toPage != null
        ? zh
          ? `第 ${input.fromPage ?? 1}–${input.toPage ?? '末'} 页`
          : `pp. ${input.fromPage ?? 1}–${input.toPage ?? 'end'}`
        : ''
    const finalPrompt = (nodes: DigestMap[]) => `《${src.title}》${range}\n\n${render(nodes)}`
    const schema: z.ZodType<unknown> | null =
      input.task === 'mindmap' ? z.object({ tree: DigestTreeSchema }) : input.task === 'outline' ? DigestOutlineSchema : null
    const finalFits = (nodes: DigestMap[]) =>
      fitsAsync(async () => {
        const call = createModelRequest(request(input.model, reduceSystem(input.task, zh), finalPrompt(nodes)))
        if (!schema) {
          await call.plan()
          return
        }
        const parameters = z.toJSONSchema(schema)
        await call.plan({
          tools: { submit: tool({ description: 'Submit the result', inputSchema: schema }) },
          toolChoice: { type: 'tool', toolName: 'submit' }
        })
        await call.plan({
          system: `${reduceSystem(input.task, zh)}\n\nOutput only one JSON object matching this JSON Schema, with no other text:\n${JSON.stringify(parameters)}`
        })
      })
    let nodes = mapped
    while (!(await finalFits(nodes))) {
      guard()
      const groups: DigestMap[][] = []
      let group: DigestMap[] = []
      for (const node of nodes) {
        if (!(await accepts(render([node])))) throw new ModelBudgetError('BUDGET_CANNOT_FIT')
        if (group.length && !(await accepts(render([...group, node])))) {
          groups.push(group)
          group = []
        }
        group.push(node)
      }
      if (group.length) groups.push(group)
      if (groups.length >= nodes.length) throw new ModelBudgetError('BUDGET_CANNOT_FIT')
      const next: DigestMap[] = []
      for (const group of groups) {
        if (group.length === 1) {
          next.push(group[0])
          continue
        }
        const dependencies = group.flatMap((node) => node.dependencies),
          text = render(group)
        const key = stepKey(quick, ['compress', processing.fingerprint, group.map((node) => node.key), text])
        next.push(
          await step(key, async () => {
            const evidenceDependencies = captureEvidenceDependencies(
              reader,
              uuidv7(),
              [],
              group.map((node) => node.evidenceDependencies)
            )
            const call = createModelRequest({ ...request(quick, mapSystem(zh), text), evidence: evidence(dependencies, text) })
            const r = await call.generate('text')
            guard()
            const points = parsePointLines(r.text, valid)
            if (!points.points.length) throw new TemporaryJobError('Empty digest points')
            return { points, dependencies, evidenceDependencies, plans: call.state.plans, key }
          })
        )
      }
      nodes = next
    }
    const prompt = finalPrompt(nodes)
    const dependencies = nodes.flatMap((node) => node.dependencies)
    const finalPlans: ContextPlanRecord[] = []
    const finalRequest = (): ModelRequestOptions => ({
      ...request(input.model, reduceSystem(input.task, zh), prompt),
      evidence: evidence(dependencies, prompt),
      onContextPlan: (plan) => finalPlans.push(plan)
    })
    const reduceKey = stepKey(input.model, ['reduce', processing.fingerprint, input.task, zh, nodes.map((node) => node.key), prompt])
    const result = await step(reduceKey, async () => {
      guard()
      const evidenceDependencies = captureEvidenceDependencies(
        reader,
        uuidv7(),
        [],
        nodes.map((node) => node.evidenceDependencies)
      )
      let ops: ProposalOp[]
      let embeds: Record<string, { kind: string; data: unknown }> | undefined
      let cited: string[]
      if (input.task === 'mindmap') {
        const r = await structured({
          ...finalRequest(),
          schema: z.object({ tree: DigestTreeSchema })
        })
        const tree = normalizeMindmap(r.tree, valid)
        const nativeTree = (node: typeof tree): typeof tree => ({
          ...node,
          segmentId: node.segmentId ? (native.get(node.segmentId) ?? undefined) : undefined,
          children: node.children?.map(nativeTree)
        })
        const { data, segs: used } = buildMindmap(nativeTree(tree))
        cited = [...new Set(used)]
        embeds = { mm: { kind: 'mindmap', data } }
        ops = [
          {
            op: 'insert_row',
            afterRowId: null,
            cue: markdownToNodes(zh ? `《${src.title}》${range}的整体结构是什么？` : `What is the structure of "${src.title}"?`),
            body: [{ type: 'embed', attrs: { id: 'mm', kind: 'mindmap' } }]
          }
        ]
      } else if (input.task === 'summary') {
        const r = await createModelRequest(finalRequest()).generate('text')
        if (!r.text.trim()) throw new TemporaryJobError('Empty digest summary')
        cited = segs(mapped.flatMap((m) => m.points.points.map((p) => p.segmentId)))
        ops = [
          {
            op: 'insert_row',
            afterRowId: null,
            cue: markdownToNodes(zh ? `《${src.title}》${range}讲了什么？` : `What does "${src.title}" cover?`),
            body: markdownToNodes(r.text)
          }
        ]
      } else {
        const r = await structured({
          ...finalRequest(),
          schema: DigestOutlineSchema
        })
        const rows = normalizeOutline(r.rows, valid)
        if (!rows.length) throw new TemporaryJobError('Empty digest outline')
        cited = segs(rows.flatMap((row) => row.segmentIds))
        ops = rows.map((row) => ({
          op: 'insert_row' as const,
          afterRowId: null,
          cue: markdownToNodes(row.cue),
          body: markdownToNodes(row.body)
        }))
      }
      guard()
      return { ops, embeds, cited, dependencies, evidenceDependencies, plans: finalPlans }
    })
    ctx.progress(0.95)
    guard()
    let noteId = input.noteId
    const deliveryKey = stepKey(input.model, ['saved', reduceKey])
    getDb().transaction(() => {
      guard()
      const saved = ctx.jobId
        ? (getSqlite()
            .prepare(
              `SELECT s.output FROM job_steps s JOIN proposals p ON p.id=json_extract(s.output,'$.proposalId')
       JOIN notes n ON n.id=p.note_id WHERE s.job_id=? AND s.step_key=? AND n.deleted_at IS NULL`
            )
            .get(ctx.jobId, deliveryKey) as { output: string } | undefined)
        : undefined
      if (saved) {
        noteId = (JSON.parse(saved.output) as { noteId: string }).noteId
        return
      }
      if (!canUseNote(noteId, input.conversationId ?? null)) {
        try {
          noteId = newDigestNote(input, src)
        } catch {
          throw new PermanentJobError('Cannot create digest result note')
        }
      }
      const proposal = createProposal({
        noteId,
        conversationId: input.conversationId,
        title: zh ? `${TASK_ZH[input.task]}：《${src.title}》${range}` : `${TASK_EN[input.task]}: ${src.title}`,
        ops: (() => {
          if (!missing.length) return result.ops
          const pages = missing.slice(0, 10).join(zh ? '、' : ', ')
          const warning = zh
            ? `第 ${pages}${missing.length > 10 ? ` 等 ${missing.length}` : ''} 页未能识别，未纳入整理。`
            : `Pages ${pages}${missing.length > 10 ? ` and others (${missing.length} pages total)` : ''} could not be recognized and were not included in the digest.`
          return result.ops.map((op, i) =>
            op.op === 'insert_row' && i === result.ops.length - 1 ? { ...op, body: [...op.body, ...markdownToNodes(`- ${warning}`)] } : op
          )
        })(),
        model: input.model,
        embeds: result.embeds,
        // All consumed native units are dependencies, including facts not chosen
        // as displayed citations by a compression/final model response.
        sources: (() => {
          const ids = segs(result.dependencies.map((range) => range.unitId))
          return ids.length ? ids.map((id) => ({ type: 'segment' as const, id })) : undefined
        })()
      })
      protectProposalAttachments(proposal.id, [input.sourceId])
      protectProposalEvidence(proposal.id, result.evidenceDependencies)
      if (ctx.jobId)
        getSqlite()
          .prepare(
            `INSERT INTO job_steps(job_id,step_key,source_id,output,created_at) VALUES(?,?,?,?,?)
       ON CONFLICT(job_id,step_key) DO UPDATE SET output=excluded.output,created_at=excluded.created_at`
          )
          .run(ctx.jobId, deliveryKey, input.sourceId, JSON.stringify({ noteId, proposalId: proposal.id }), Date.now())
    })
    const redirectedFrom = noteId !== input.noteId ? input.noteId : input.redirectedFrom
    emit('digest:done', {
      noteId,
      title: src.title,
      task: input.task,
      ...(redirectedFrom ? { redirectedFrom, noteTitle: getNote(noteId)?.title ?? '' } : {})
    })
    ctx.progress(1)
    return { noteId }
  } finally {
    processing.release()
  }
}

export function registerDigestJob(): void {
  registerJobKind<DigestJobInput>(JOB, {
    lane: 'user',
    waiting: digestWaiting,
    title: (p) => {
      const src = getDb().select({ title: sources.title, space: sources.space }).from(sources).where(eq(sources.id, p.sourceId)).get()
      const title =
        src?.space === 'attachment' ? (getSettings().language.startsWith('zh') ? '对话附件' : 'chat attachment') : (src?.title ?? '')
      return getSettings().language.startsWith('zh') ? `整理《${title}》为${TASK_ZH[p.task]}` : `${TASK_EN[p.task]} of ${title}`
    },
    run
  })
}
