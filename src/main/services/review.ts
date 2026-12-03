import { recordEvent } from './activity'
import { and, asc, eq, gte, inArray, isNotNull, isNull, lte, sql, type SQL } from 'drizzle-orm'
import { fsrs, generatorParameters, type Card as FsrsCard, type Grade, State } from 'ts-fsrs'
import { z } from 'zod'
import { getDb } from '../db'
import { blocks, cards, mistakes, notes, reviewLogs } from '../db/schema'
import { newId } from '../lib/ids'
import { emit } from '../events'
import { nodesToMarkdown } from '../lib/markdown'
import { embedMarkdown } from '../lib/exportFormats'
import type { AnswerCheck, CardFilter, CardListItem, DocNode, ReviewCard, ReviewRating, ReviewStats } from '@shared/types'
import { deviceId } from './device'
import { getSettings } from './settings'
import { loadDoc, stateToContent, stateToJSON } from './docs'
import { conceptsIn, recordConcept, conceptEvidenceGraph } from './learner'
import { getMemorySettings } from './memory'
import { quickModel, structured } from './ai/structured'
import { practice, check as checkMistakeAnswer, variantFor, useVariant } from './mistakesVariants'
import { currentRepresentationVault } from './ai/requestReader'
import { captureRootMetadataDependencies, mergeEvidenceDependencies } from './ai/evidenceDependencies'
import type { EvidenceDependencyGraph } from '@shared/ragCore'
import { canUseNote } from './notePrivacy'
import { createPlanInputScope } from './plan/inputs'
import { captureMistakeVariantEvidence } from './mistakeVariantEvidence'
import { asExternalData } from './agent/wrap'
import type { ContextPacket } from '@shared/context'

// 复习（v0.4.0）：康奈尔笔记中有线索的每一行自动成为一张卡片——问题是线索，答案是同一行的笔记栏。
// 调度用 ts-fsrs（FSRS 官方实现）；卡片跟着行走（行删除则卡片软删除，恢复则恢复，进度保留）。
// 设计见 docs/design/v0.4-learning-loop.md §2。

type CardRow = typeof cards.$inferSelect

const DAY = 86_400_000
/** 学习中的卡片可以提前这么久拿出来（与 Anki 的 learn-ahead 相同） */
const LEARN_AHEAD = 20 * 60_000

const STATE_NAME: Record<number, ReviewCard['state']> = {
  [State.New]: 'new',
  [State.Learning]: 'learning',
  [State.Review]: 'review',
  [State.Relearning]: 'relearning'
}

function scheduler() {
  const r = getSettings().review
  return fsrs(generatorParameters({ request_retention: r.retention, enable_fuzz: true, enable_short_term: true }))
}

const toFsrs = (c: CardRow): FsrsCard => ({
  due: new Date(c.due),
  stability: c.stability,
  difficulty: c.difficulty,
  elapsed_days: c.elapsedDays,
  scheduled_days: c.scheduledDays,
  learning_steps: c.learningSteps,
  reps: c.reps,
  lapses: c.lapses,
  state: c.state as State,
  last_review: c.lastReview ? new Date(c.lastReview) : undefined
})

const fromFsrs = (c: FsrsCard) => ({
  due: c.due.getTime(),
  stability: c.stability,
  difficulty: c.difficulty,
  elapsedDays: c.elapsed_days,
  scheduledDays: c.scheduled_days,
  learningSteps: c.learning_steps,
  reps: c.reps,
  lapses: c.lapses,
  state: c.state as number,
  lastReview: c.last_review ? c.last_review.getTime() : null
})

/** 本地日期的开始（复习按自然日统计） */
const startOfDay = (t = Date.now()): number => {
  const d = new Date(t)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

/* ————————————————— 卡片同步 ————————————————— */

/** 笔记内容或设置变化后调用：线索行 ↔ 卡片 */
export function syncCards(noteId: string, afterCommit?: (effect: () => void) => void): void {
  const db = getDb()
  const note = db
    .select({ kind: notes.kind, deletedAt: notes.deletedAt, reviewExcluded: notes.reviewExcluded })
    .from(notes)
    .where(eq(notes.id, noteId))
    .get()
  const now = Date.now()
  const want = new Set<string>()
  const liveRows = new Set<string>()
  const mistakeIds = new Map<string, string>()
  const invalidMistakes = new Set<string>()
  if (note && !note.deletedAt && !note.reviewExcluded && note.kind === 'cornell') {
    const doc = stateToJSON(loadDoc(noteId))
    for (const row of doc.content ?? []) {
      if (row.type === 'cornellRow' && typeof row.attrs?.id === 'string') liveRows.add(row.attrs.id)
      const id = row.type === 'cornellRow' ? row.attrs?.mistakeId : undefined
      if (typeof id !== 'string' || typeof row.attrs?.id !== 'string') continue
      const mistake = db.select().from(mistakes).where(eq(mistakes.id, id)).get()
      if (mistake && !mistake.deletedAt && mistake.noteId === noteId) mistakeIds.set(row.attrs.id, id)
      else invalidMistakes.add(row.attrs.id)
    }
    const cues = db
      .select({ rowId: blocks.rowId, text: blocks.text })
      .from(blocks)
      .where(and(eq(blocks.noteId, noteId), eq(blocks.section, 'cue'), isNull(blocks.deletedAt), isNotNull(blocks.rowId)))
      .all()
    for (const c of cues)
      if (c.rowId && liveRows.has(c.rowId) && !invalidMistakes.has(c.rowId) && c.text.trim().length >= 2) want.add(c.rowId)
  }
  const fields = {
    id: cards.id,
    noteId: cards.noteId,
    blockId: cards.blockId,
    deletedAt: cards.deletedAt,
    kind: cards.kind,
    mistakeId: cards.mistakeId
  }
  const existing = db.select(fields).from(cards).where(eq(cards.noteId, noteId)).all()
  const have = new Map(existing.map((c) => [c.blockId, c]))
  const kept = new Set<string>()
  let changed = false
  db.transaction((tx) => {
    for (const rowId of want) {
      const mistakeId = mistakeIds.get(rowId) ?? null
      // 同一道错题改学科或替换行时沿用卡片身份和FSRS，仍由此唯一派生路径写入。
      const c =
        have.get(rowId) ??
        (mistakeId ? tx.select(fields).from(cards).where(eq(cards.mistakeId, mistakeId)).orderBy(asc(cards.createdAt)).get() : undefined)
      const kind = mistakeId ? ('mistake' as const) : ('cornell' as const)
      if (!c) {
        tx.insert(cards)
          .values({ id: newId(), noteId, blockId: rowId, kind, mistakeId, due: now, createdAt: now, updatedAt: now, updatedBy: deviceId() })
          .onConflictDoNothing()
          .run()
        changed = true
      } else {
        kept.add(c.id)
        if (c.deletedAt || c.kind !== kind || c.mistakeId !== mistakeId || c.noteId !== noteId || c.blockId !== rowId) {
          tx.update(cards).set({ noteId, blockId: rowId, deletedAt: null, kind, mistakeId, updatedAt: now }).where(eq(cards.id, c.id)).run()
          changed = true
        }
      }
    }
    for (const c of existing)
      if (!c.deletedAt && !kept.has(c.id)) {
        tx.update(cards).set({ deletedAt: now, updatedAt: now }).where(eq(cards.id, c.id)).run()
        changed = true
      }
  })
  if (changed) {
    const notify = () => emit('review:changed', {})
    if (afterCommit) afterCommit(notify)
    else notify()
  }
}

/** 启动时补齐（例如从 v0.3 升级：已有的线索第一次成为卡片） */
export function syncAllCards(): void {
  const ids = getDb()
    .select({ id: notes.id })
    .from(notes)
    .where(and(isNull(notes.deletedAt), eq(notes.kind, 'cornell')))
    .all()
  for (const { id } of ids) syncCards(id)
}

/* ————————————————— 队列 ————————————————— */

/** 可复习的卡片：未删除、未暂停、笔记未删除且未设为不复习 */
const activeWhere = () => and(isNull(cards.deletedAt), eq(cards.suspended, false), isNull(notes.deletedAt), eq(notes.reviewExcluded, false))

/** Main-only admitted projection. Local queue/UI callers retain the full view. */
export type ReviewInputScope = { cardIds: ReadonlySet<string>; now: number }
function selectedCards(input?: ReviewInputScope, logs = false) {
  if (!input) return undefined
  const ids = JSON.stringify([...input.cardIds])
  return logs
    ? sql`${reviewLogs.cardId} IN (SELECT value FROM json_each(${ids}))`
    : sql`${cards.id} IN (SELECT value FROM json_each(${ids}))`
}
function newIntroducedToday(now = Date.now(), input?: ReviewInputScope): number {
  return (
    getDb()
      .select({ n: sql<number>`count(*)` })
      .from(reviewLogs)
      .where(and(eq(reviewLogs.state, State.New), gte(reviewLogs.reviewedAt, startOfDay(now)), selectedCards(input, true)))
      .get()?.n ?? 0
  )
}

function counts(now = Date.now(), input?: ReviewInputScope) {
  const db = getDb()
  const endOfDay = startOfDay(now) + DAY
  const base = db
    .select({ n: sql<number>`count(*)` })
    .from(cards)
    .innerJoin(notes, eq(notes.id, cards.noteId))
  const n = (where: ReturnType<typeof and>): number => base.where(and(activeWhere(), where, selectedCards(input))).get()?.n ?? 0
  const learningNow = n(and(inArray(cards.state, [State.Learning, State.Relearning]), lte(cards.due, now + LEARN_AHEAD)))
  const reviewDue = n(and(eq(cards.state, State.Review), lte(cards.due, endOfDay)))
  const newCards = n(eq(cards.state, State.New))
  const quota = Math.max(0, getSettings().review.newPerDay - newIntroducedToday(now, input))
  const laterToday = n(
    and(inArray(cards.state, [State.Learning, State.Relearning]), sql`${cards.due} > ${now + LEARN_AHEAD}`, lte(cards.due, endOfDay))
  )
  const tomorrow = n(and(sql`${cards.due} > ${endOfDay}`, lte(cards.due, endOfDay + DAY), sql`${cards.state} != ${State.New}`))
  return { learningNow, reviewDue, newCards, newToday: Math.min(quota, newCards), laterToday, tomorrow }
}

function cardRows(where: ReturnType<typeof and>, order: ReturnType<typeof asc>[], limit: number): CardRow[] {
  return getDb()
    .select({ c: cards })
    .from(cards)
    .innerJoin(notes, eq(notes.id, cards.noteId))
    .where(and(activeWhere(), where))
    .orderBy(...order)
    .limit(limit)
    .all()
    .map((r) => r.c)
}

/**
 * 下一张卡片：学习中且到期的 → 今天到期的复习卡 → 新卡（不超过每日上限）→ 20 分钟内到期的学习中卡片。
 * exclude：本轮刚复习过的（避免同一张连续出现）。
 */
export function nextCard(exclude: string[] = []): ReviewCard | null {
  const now = Date.now()
  const endOfDay = startOfDay(now) + DAY
  const notIn = exclude.length
    ? sql`${cards.id} NOT IN (${sql.join(
        exclude.map((e) => sql`${e}`),
        sql`, `
      )})`
    : sql`1 = 1`
  const learning = and(inArray(cards.state, [State.Learning, State.Relearning]), notIn)
  const pick =
    cardRows(and(learning, lte(cards.due, now)), [asc(cards.due)], 1)[0] ??
    cardRows(and(eq(cards.state, State.Review), lte(cards.due, endOfDay), notIn), [asc(cards.due)], 1)[0] ??
    (counts(now).newToday > 0 ? cardRows(and(eq(cards.state, State.New), notIn), [asc(cards.createdAt)], 1)[0] : undefined) ??
    cardRows(and(learning, lte(cards.due, now + LEARN_AHEAD)), [asc(cards.due)], 1)[0] ??
    // 只剩刚复习过的学习中卡片：也可以再来一次
    (exclude.length
      ? cardRows(and(inArray(cards.state, [State.Learning, State.Relearning]), lte(cards.due, now + LEARN_AHEAD)), [asc(cards.due)], 1)[0]
      : undefined)
  return pick ? toReviewCard(pick) : null
}

/* ————————————————— 卡片内容 ————————————————— */

function rowContent(noteId: string, rowId: string): { question: string; answer: string } | null {
  const { doc, embeds } = stateToContent(loadDoc(noteId))
  const zh = getSettings().language.startsWith('zh')
  const row = doc.content?.find((n) => n.type === 'cornellRow' && n.attrs?.id === rowId)
  if (!row) return null
  const cue = row.content?.find((c) => c.type === 'cornellCue')?.content ?? []
  const body = row.content?.find((c) => c.type === 'cornellBody')?.content ?? []
  const answer = body
    .map((n: DocNode) => {
      if (n.type === 'embed') {
        const e = embeds[String(n.attrs?.id ?? '')]
        return e?.kind ? embedMarkdown(e.kind, e.data, zh) : ''
      }
      return nodesToMarkdown([n])
    })
    .filter((s) => s.trim())
    .join('\n\n')
  return { question: nodesToMarkdown(cue).trim(), answer }
}

/** Main-owned selected card view. No conversation/project grant can promote a
 * private note or a generated mistake variant into this global learning input. */
export function captureReviewInput(id: string, variantId?: string | null) {
  const db = getDb(),
    core = createPlanInputScope(),
    row = db.select().from(cards).where(eq(cards.id, id)).get()
  if (!row || row.deletedAt !== null || !core.card(row)) return null
  const note = db.select().from(notes).where(eq(notes.id, row.noteId)).get()
  if (!note || note.deletedAt !== null) return null
  let selectedVariant: string | null = null,
    content: { question: string; answer: string } | null
  if (row.kind === 'mistake') {
    if (!row.mistakeId) return null
    selectedVariant = variantId === undefined ? practice(row.mistakeId).variantId : variantId
    const variant = selectedVariant ? captureMistakeVariantEvidence(row.mistakeId, selectedVariant) : null
    if (selectedVariant && !core.include('review-variant:' + selectedVariant, variant)) return null
    const read = () => variantFor(row.mistakeId!, selectedVariant)
    core.watch('review-mistake-view:' + id, read)
    const value = read()
    content = { question: value.question, answer: [value.answer, value.solution].filter(Boolean).join('\n\n') }
  } else {
    if (variantId) return null
    const read = () => rowContent(row.noteId, row.blockId)
    core.watch('review-cornell-row:' + id, read)
    content = read()
  }
  if (!content) return null
  return core.finish({ cardId: row.id, noteId: row.noteId, noteTitle: note.title, kind: row.kind, variantId: selectedVariant, ...content })
}

/** Renderer supplies only a locator and whether it has revealed the answer.
 * Unknown/private cards stay local; no renderer-authored body is trusted. */
export function captureReviewPage(
  owner: Extract<NonNullable<NonNullable<ContextPacket['page']>['owner']>, { type: 'review' }>,
  zh: boolean
) {
  const opened = currentRepresentationVault(),
    core = createPlanInputScope()
  let input: ReturnType<typeof captureReviewInput> = null
  try {
    input = captureReviewInput(owner.cardId, owner.variantId)
  } catch {
    /* unavailable card/variant */
  }
  if (input) core.include('review-page:' + owner.cardId, input)
  else core.omit()
  const value = input
    ? `${zh ? '复习卡片来自' : 'Review card from'} «${input.value.noteTitle}»\n${input.value.question}${owner.revealed && input.value.answer ? '\n---\n' + input.value.answer : ''}`
    : zh
      ? '当前复习卡片的来源或权限不可用，内容已从 AI 输入省略；本地卡片仍保留。'
      : 'The current review card has unavailable provenance or access; its content was omitted from AI input. The local card is retained.'
  const captured = core.finish(value)
  return {
    ...captured,
    opened,
    title: zh ? '复习' : 'Review',
    value: asExternalData('review-card', value, { maxChars: 4000, overflow: 'truncate' })
  }
}

function toReviewCard(c: CardRow): ReviewCard {
  const note = getDb().select({ title: notes.title, aiExcluded: notes.aiExcluded }).from(notes).where(eq(notes.id, c.noteId)).get()
  const content = rowContent(c.noteId, c.blockId) ?? { question: '', answer: '' }
  const exercise = c.kind === 'mistake' && c.mistakeId ? practice(c.mistakeId) : null
  const preview = scheduler().repeat(toFsrs(c), new Date())
  const next = Object.fromEntries(([1, 2, 3, 4] as const).map((g) => [g, preview[g as Grade].card.due.getTime()])) as ReviewCard['next']
  return {
    id: c.id,
    noteId: c.noteId,
    noteTitle: note?.title ?? '',
    aiExcluded: note?.aiExcluded ?? false,
    rowId: c.blockId,
    kind: c.kind,
    mistakeId: c.mistakeId,
    variantId: exercise?.variantId ?? null,
    original: exercise ? content : null,
    variantFallback: exercise?.fallback ?? null,
    question: exercise?.variantId ? exercise.question : content.question,
    answer: exercise?.variantId ? [exercise.answer, exercise.solution].filter(Boolean).join('\n\n') : content.answer,
    state: STATE_NAME[c.state] ?? 'new',
    due: c.due,
    reps: c.reps,
    lapses: c.lapses,
    lastReview: c.lastReview,
    next
  }
}

export function getCard(id: string): ReviewCard | null {
  const c = getDb().select().from(cards).where(eq(cards.id, id)).get()
  return c ? toReviewCard(c) : null
}

/** 笔记中某一行的卡片（编辑器中显示复习状态用） */
export function cardsForNote(noteId: string): { id: string; rowId: string; state: ReviewCard['state']; due: number; suspended: boolean }[] {
  return getDb()
    .select({ id: cards.id, rowId: cards.blockId, state: cards.state, due: cards.due, suspended: cards.suspended })
    .from(cards)
    .where(and(eq(cards.noteId, noteId), isNull(cards.deletedAt)))
    .all()
    .map((c) => ({ ...c, state: STATE_NAME[c.state] ?? 'new' }))
}

/* ————————————————— 评分 ————————————————— */

export function rate(id: string, rating: ReviewRating, durationMs?: number, variantId?: string | null): ReviewCard | null {
  const db = getDb()
  const c = db.select().from(cards).where(eq(cards.id, id)).get()
  if (!c) throw new Error('Card not found')
  const selectedVariant =
    c.kind === 'mistake' && c.mistakeId ? (variantId === undefined ? practice(c.mistakeId).variantId : variantId) : null
  if (c.mistakeId && selectedVariant) variantFor(c.mistakeId, selectedVariant)
  const now = new Date()
  const logId = newId()
  const { card, log } = scheduler().next(toFsrs(c), now, rating as Grade)
  db.transaction((tx) => {
    tx.update(cards)
      .set({ ...fromFsrs(card), updatedAt: now.getTime(), updatedBy: deviceId() })
      .where(eq(cards.id, id))
      .run()
    tx.insert(reviewLogs)
      .values({
        id: logId,
        cardId: id,
        rating: log.rating,
        state: log.state,
        due: log.due.getTime(),
        stability: log.stability,
        difficulty: log.difficulty,
        elapsedDays: log.elapsed_days,
        scheduledDays: log.scheduled_days,
        durationMs: durationMs ?? null,
        reviewedAt: now.getTime()
      })
      .run()
    if (selectedVariant) useVariant(selectedVariant)
  })
  // 学习者模型：问题中出现的已知概念
  if (rating !== 2 && getMemorySettings().autoLearn) {
    let q = rowContent(c.noteId, c.blockId)?.question ?? '',
      vaultId: string | undefined,
      owner: EvidenceDependencyGraph | null = null
    try {
      const opened = currentRepresentationVault(),
        captured = opened.connection.transaction(() => {
          const question = rowContent(c.noteId, c.blockId)?.question ?? '',
            graph =
              c.kind === 'cornell'
                ? captureRootMetadataDependencies(
                    opened,
                    logId,
                    { vaultId: opened.vaultId, entityType: 'note', entityId: c.noteId },
                    {
                      view: 'review_card_grade',
                      cardId: c.id,
                      rowId: c.blockId,
                      question,
                      rating,
                      reviewedAt: now.getTime(),
                      reviewLogId: logId
                    }
                  )
                : null
          return { question, graph }
        })()
      q = captured.question
      owner = captured.graph
      vaultId = opened.vaultId
    } catch {
      // A local grade remains valid when its source provenance is unavailable.
      // The unknown event supplies no context to subsequent AI requests.
    }
    for (const k of conceptsIn(q, 3)) {
      const evidence = { vaultId, evidenceDependencies: mergeEvidenceDependencies(logId, [owner, conceptEvidenceGraph(k.id)]) }
      recordConcept(k.name, rating === 1 ? 'confused' : 'understood', evidence, { silent: true })
    }
  }
  // 活动记录：一张卡片的作答时长（最长按 5 分钟计，离开不算）；错题卡记为练习
  recordEvent(c.kind === 'mistake' ? 'practice' : 'review', {
    refType: c.kind === 'mistake' ? 'mistake' : 'card',
    refId: c.kind === 'mistake' ? c.mistakeId : id,
    durationMs: Math.min(Math.max(durationMs ?? 0, 0), 5 * 60_000)
  })
  emit('review:changed', {})
  return getCard(id)
}

/** 撤销这张卡片最近一次评分（恢复到评分前的调度状态） */
export function undoRating(id: string): ReviewCard | null {
  const db = getDb()
  const last = db
    .select()
    .from(reviewLogs)
    .where(eq(reviewLogs.cardId, id))
    .orderBy(sql`${reviewLogs.reviewedAt} DESC`)
    .limit(1)
    .get()
  const c = db.select().from(cards).where(eq(cards.id, id)).get()
  if (!last || !c) return c ? toReviewCard(c) : null
  const prevLog = db
    .select()
    .from(reviewLogs)
    .where(and(eq(reviewLogs.cardId, id), sql`${reviewLogs.id} != ${last.id}`))
    .orderBy(sql`${reviewLogs.reviewedAt} DESC`)
    .limit(1)
    .get()
  // 评分前的状态：卡片字段来自日志（FSRS 日志记录的是评分前的值；学习阶段步数未记录，回到第一步）
  db.transaction((tx) => {
    tx.update(cards)
      .set({
        due: last.due,
        stability: last.stability,
        difficulty: last.difficulty,
        elapsedDays: last.elapsedDays,
        scheduledDays: last.scheduledDays,
        state: last.state,
        reps: Math.max(0, c.reps - 1),
        lapses: last.rating === 1 && last.state === State.Review ? Math.max(0, c.lapses - 1) : c.lapses,
        learningSteps: 0,
        lastReview: prevLog?.reviewedAt ?? null,
        updatedAt: Date.now()
      })
      .where(eq(cards.id, id))
      .run()
    tx.delete(reviewLogs).where(eq(reviewLogs.id, last.id)).run()
  })
  emit('review:changed', {})
  return getCard(id)
}

export function suspendCard(id: string, suspended: boolean): void {
  getDb().update(cards).set({ suspended, updatedAt: Date.now() }).where(eq(cards.id, id)).run()
  emit('review:changed', {})
}

/* ————————————————— 统计 ————————————————— */

export function reviewStats(input?: ReviewInputScope): ReviewStats {
  const db = getDb()
  const now = input?.now ?? Date.now()
  const k = counts(now, input)
  const today = startOfDay(now)
  const reviewedToday =
    db
      .select({ n: sql<number>`count(*)` })
      .from(reviewLogs)
      .where(and(gte(reviewLogs.reviewedAt, today), selectedCards(input, true)))
      .get()?.n ?? 0
  // 连续天数：从今天（今天还没复习则从昨天）往前数
  const days = new Set(
    (
      db
        .select({ at: reviewLogs.reviewedAt })
        .from(reviewLogs)
        .where(and(gte(reviewLogs.reviewedAt, today - 400 * DAY), selectedCards(input, true)))
        .all() as { at: number }[]
    ).map((r) => startOfDay(r.at))
  )
  let streak = 0
  for (let d = days.has(today) ? today : today - DAY; days.has(d); d -= DAY) streak++
  const recent = db
    .select({ rating: reviewLogs.rating })
    .from(reviewLogs)
    .where(and(eq(reviewLogs.state, State.Review), gte(reviewLogs.reviewedAt, now - 30 * DAY), selectedCards(input, true)))
    .all()
  const total =
    db
      .select({ n: sql<number>`count(*)` })
      .from(cards)
      .innerJoin(notes, eq(notes.id, cards.noteId))
      .where(and(activeWhere(), selectedCards(input)))
      .get()?.n ?? 0
  const suspended =
    db
      .select({ n: sql<number>`count(*)` })
      .from(cards)
      .where(and(isNull(cards.deletedAt), eq(cards.suspended, true), selectedCards(input)))
      .get()?.n ?? 0
  return {
    due: k.learningNow + k.reviewDue + k.newToday,
    dueReview: k.reviewDue + k.learningNow,
    newToday: k.newToday,
    reviewedToday,
    streak,
    retention: recent.length ? recent.filter((r) => r.rating > 1).length / recent.length : null,
    total,
    suspended,
    tomorrow: k.tomorrow,
    laterToday: k.laterToday
  }
}

/* ————————————————— AI 检查回答 ————————————————— */

const CheckSchema = z.object({
  verdict: z.string().max(300).describe('一两句总体评价'),
  missing: z.array(z.string().max(200)).max(5).describe('回答中遗漏的要点'),
  wrong: z.array(z.string().max(200)).max(5).describe('说错或不准确的地方'),
  suggested: z.number().int().min(1).max(4).describe('建议评分：1 忘了 2 困难 3 记得 4 轻松')
})

export async function checkAnswer(id: string, answer: string, variantId?: string | null): Promise<AnswerCheck> {
  const c = getDb().select().from(cards).where(eq(cards.id, id)).get()
  if (!c) throw new Error('Card not found')
  if (c.kind === 'mistake' && c.mistakeId)
    return checkMistakeAnswer(c.mistakeId, variantId === undefined ? practice(c.mistakeId).variantId : variantId, answer)
  const zh = getSettings().language.startsWith('zh')
  const input = captureReviewInput(id, variantId)
  if (!input) throw new Error('REVIEW_INPUT_UNAVAILABLE')
  const s = getSettings()
  if (!s.ai.chat.providerId || !s.ai.chat.model) throw new Error(zh ? '还没有设置 AI 模型' : 'No AI model configured')
  const data = JSON.stringify({ question: input.value.question, answerInNote: input.value.answer, userAnswer: answer }).replace(
    /[<>&]/g,
    (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')
  )
  const out = await structured({
    purpose: 'review',
    providerId: s.ai.chat.providerId,
    model: quickModel(s.ai.chat.providerId, s.ai.chat.model),
    system: zh
      ? `你在帮用户做主动回忆练习。对照“笔记中的答案”，检查“用户的回答”：
- 只看意思是否到位，不要求措辞一致；用自己的话说对了就算对。
- missing 列出笔记中重要但用户没提到的要点；wrong 列出说错的地方；没有就留空。
- suggested：基本没答出 = 1；答出一部分或有明显错误 = 2；要点都对 = 3；完整准确且毫不费力 = 4。
- verdict 用一两句话，像一位耐心的老师，先肯定说对的部分。用简体中文。`
      : `You help the user practise active recall. Compare the user's answer with the note's answer:
- Judge meaning, not wording.
- missing: important points the user left out; wrong: mistakes. Leave empty if none.
- suggested: 1 barely recalled; 2 partial or with clear errors; 3 all key points; 4 complete and effortless.
- verdict: one or two sentences, like a patient teacher; start with what was right.`,
    prompt: asExternalData('review-answer', data, { maxChars: data.length, overflow: 'reject' }),
    schema: CheckSchema,
    guard: input.assertCurrent
  })
  input.assertCurrent()
  return { ...out, suggested: out.suggested as ReviewRating }
}

/** 今天到期的复习问题（不含答案），供外部应用通过 MCP 读取；“不给 AI”的笔记不包含（v0.7） */
export function dueQuestions(limit = 20, input?: ReviewInputScope): { noteId: string; noteTitle: string; question: string; due: number }[] {
  const endOfDay = startOfDay(input?.now ?? Date.now()) + DAY
  return getDb()
    .select({ c: cards, title: notes.title })
    .from(cards)
    .innerJoin(notes, eq(notes.id, cards.noteId))
    .where(
      and(
        activeWhere(),
        eq(cards.kind, 'cornell'),
        eq(notes.aiExcluded, false),
        lte(cards.due, endOfDay),
        sql`${cards.state} != ${State.New}`,
        selectedCards(input)
      )
    )
    .orderBy(asc(cards.due))
    .all()
    .filter((r) => canUseNote(r.c.noteId, null))
    .map((r) => ({ noteId: r.c.noteId, noteTitle: r.title, question: rowContent(r.c.noteId, r.c.blockId)?.question ?? '', due: r.c.due }))
    .filter((q) => q.question)
    .slice(0, limit)
}

/** Same projection used by the local Today page and admitted AI statistics. */
export function dueMistakeCount(input?: ReviewInputScope): number {
  return (
    getDb()
      .select({ n: sql<number>`count(*)` })
      .from(cards)
      .innerJoin(notes, eq(notes.id, cards.noteId))
      .where(
        and(
          eq(cards.kind, 'mistake'),
          isNull(cards.deletedAt),
          isNull(notes.deletedAt),
          eq(cards.suspended, false),
          lte(cards.due, input?.now ?? Date.now()),
          selectedCards(input)
        )
      )
      .get()?.n ?? 0
  )
}

/* ————————————————— 卡片库（v0.7.6） ————————————————— */

const cueText = sql<string>`coalesce((SELECT group_concat(b.text, ' ') FROM blocks b WHERE b.row_id = ${cards.blockId} AND b.section = 'cue' AND b.deleted_at IS NULL), '')`

/** 卡片行（问题取线索栏文字，不加载笔记正文） */
function cardItems(where: SQL[], order: SQL[], limit = 3000): CardListItem[] {
  const endOfDay = startOfDay() + DAY
  return getDb()
    .select({ c: cards, title: notes.title, categoryId: notes.categoryId, question: cueText })
    .from(cards)
    .innerJoin(notes, eq(notes.id, cards.noteId))
    .where(and(isNull(cards.deletedAt), isNull(notes.deletedAt), eq(notes.reviewExcluded, false), ...where))
    .orderBy(...order)
    .limit(limit)
    .all()
    .map((r) => ({
      id: r.c.id,
      noteId: r.c.noteId,
      rowId: r.c.blockId,
      noteTitle: r.title,
      categoryId: r.categoryId,
      kind: r.c.kind,
      question: r.question.trim() || r.title,
      state: STATE_NAME[r.c.state] ?? 'new',
      due: r.c.due,
      reps: r.c.reps,
      lapses: r.c.lapses,
      suspended: r.c.suspended,
      isDue: r.c.state !== State.New && r.c.due <= endOfDay
    }))
}

/** 列出卡片：按到期时间排序 */
export function listCards(filter: CardFilter = 'all', search = ''): CardListItem[] {
  const endOfDay = startOfDay() + DAY
  const where: SQL[] = []
  if (filter === 'suspended') where.push(eq(cards.suspended, true))
  else if (filter !== 'all') where.push(eq(cards.suspended, false))
  if (filter === 'new') where.push(eq(cards.state, State.New))
  if (filter === 'learning') where.push(inArray(cards.state, [State.Learning, State.Relearning])!)
  if (filter === 'review') where.push(eq(cards.state, State.Review))
  if (filter === 'due') where.push(sql`${cards.state} != ${State.New}`, lte(cards.due, endOfDay))
  if (filter === 'weak') where.push(sql`(${cards.lapses} > 0 OR ${cards.state} = ${State.Relearning})`)
  const q = search.trim().toLowerCase()
  return cardItems(where, [filter === 'weak' ? sql`${cards.lapses} DESC` : sql`${cards.due} ASC`]).filter(
    (c) => !q || c.question.toLowerCase().includes(q) || c.noteTitle.toLowerCase().includes(q)
  )
}

/**
 * 今天的复习清单（v0.7.7）：与“待复习”数一致——学习中且快到期的、今天到期的复习卡、今天还能学的新卡（不超过每日上限），
 * 按复习顺序排列。
 */
export function todayCards(): (CardListItem & { bucket: 'learning' | 'due' | 'new' })[] {
  const now = Date.now()
  const endOfDay = startOfDay(now) + DAY
  const active = eq(cards.suspended, false)
  const learning = cardItems(
    [active, inArray(cards.state, [State.Learning, State.Relearning])!, lte(cards.due, now + LEARN_AHEAD)],
    [sql`${cards.due} ASC`]
  )
  const due = cardItems([active, eq(cards.state, State.Review), lte(cards.due, endOfDay)], [sql`${cards.due} ASC`])
  const quota = counts(now).newToday
  const fresh = quota > 0 ? cardItems([active, eq(cards.state, State.New)], [sql`${cards.createdAt} ASC`], quota) : []
  return [
    ...learning.map((c) => ({ ...c, bucket: 'learning' as const })),
    ...due.map((c) => ({ ...c, bucket: 'due' as const })),
    ...fresh.map((c) => ({ ...c, bucket: 'new' as const }))
  ]
}

/** 这张卡片现在是否到了该复习的时候（到期的复习卡、学习中的卡）——自选复习时只有它们计入排期 */
export function isScheduledNow(id: string): boolean {
  const c = getDb().select().from(cards).where(eq(cards.id, id)).get()
  if (!c) return false
  if (c.state === State.Learning || c.state === State.Relearning) return c.due <= Date.now() + LEARN_AHEAD
  return c.state === State.Review && c.due <= startOfDay() + DAY
}

/** 练习（不计入排期）：没到期的卡片自选复习时只记活动，不改变下次复习时间 */
export function practiceCard(id: string, durationMs?: number): void {
  const c = getDb().select({ kind: cards.kind, mistakeId: cards.mistakeId }).from(cards).where(eq(cards.id, id)).get()
  if (!c) return
  recordEvent(c.kind === 'mistake' ? 'practice' : 'review', {
    refType: c.kind === 'mistake' ? 'mistake' : 'card',
    refId: c.kind === 'mistake' ? c.mistakeId : id,
    durationMs: Math.min(Math.max(durationMs ?? 0, 0), 5 * 60_000)
  })
}
