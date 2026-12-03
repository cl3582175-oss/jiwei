import { and, eq, gt, isNull, lt } from 'drizzle-orm'
import type { EventInput, PlanEvent, ReviewForecast } from '@shared/plan'
import { EventSave, addDays, dayStart } from '@shared/plan'
import { getDb } from '../../db'
import { actions, cards, goals, goalPhases, icsFeeds, notes, planEvents } from '../../db/schema'
import { newId } from '../../lib/ids'
import { deviceId } from '../device'
import { emit } from '../../events'
import { getSettings } from '../settings'
import { forecastCards } from './forecast'
import { sealEventEvidence, type PlanEvidenceWrite } from './evidence'

export function forecast(days = 42, now = Date.now()): ReviewForecast[] {
  const rows = getDb()
    .select({ due: cards.due, state: cards.state, suspended: cards.suspended })
    .from(cards)
    .innerJoin(notes, eq(notes.id, cards.noteId))
    .where(and(isNull(cards.deletedAt), isNull(notes.deletedAt), eq(notes.reviewExcluded, false)))
    .all()
  return forecastCards(rows, days, getSettings().review.newPerDay, now)
}

export function events(range: { startAt: number; endAt: number }, virtual = true): PlanEvent[] {
  const db = getDb()
  const gs = db.select().from(goals).where(isNull(goals.deletedAt)).all()
  const subscriptions = db
    .select()
    .from(icsFeeds)
    .where(and(isNull(icsFeeds.deletedAt), eq(icsFeeds.enabled, true)))
    .all()
  const result: PlanEvent[] = db
    .select()
    .from(planEvents)
    .where(and(isNull(planEvents.deletedAt), lt(planEvents.startAt, range.endAt), gt(planEvents.endAt, range.startAt)))
    .all()
    .filter((e) => e.origin !== 'ics' || subscriptions.some((f) => f.id === e.feedId))
    .map((e) => ({
      ...e,
      readonly: e.origin === 'ics',
      color: e.origin === 'ics' ? subscriptions.find((f) => f.id === e.feedId)?.color : gs.find((g) => g.id === e.goalId)?.color
    }))
  if (virtual) {
    const marker = (
      id: string,
      title: string,
      at: number,
      kind: 'deadline' | 'exam',
      goalId: string | null,
      link: PlanEvent['link']
    ): PlanEvent => ({
      id,
      title,
      startAt: dayStart(at),
      endAt: addDays(dayStart(at), 1),
      allDay: true,
      kind,
      goalId,
      phaseId: null,
      status: 'planned',
      origin: 'user',
      feedId: null,
      uid: null,
      note: null,
      readonly: true,
      link,
      color: gs.find((g) => g.id === goalId)?.color
    })
    for (const a of db
      .select()
      .from(actions)
      .where(and(isNull(actions.deletedAt), eq(actions.status, 'open')))
      .all())
      if (a.dueAt !== null && a.dueAt >= range.startAt && a.dueAt < range.endAt)
        result.push(marker(`action:${a.id}`, a.title, a.dueAt, 'deadline', a.goalId, { type: 'action', id: a.id }))
    for (const g of gs)
      if (g.status === 'active' && g.targetAt !== null && g.targetAt >= range.startAt && g.targetAt < range.endAt)
        result.push(marker(`goal:${g.id}`, g.title, g.targetAt, g.kind === 'exam' ? 'exam' : 'deadline', g.id, { type: 'goal', id: g.id }))
  }
  return result.sort((a, b) => a.startAt - b.startAt)
}

/** Same actual calendar projection for a selected physical or virtual marker.
 * Caller-supplied titles/times never establish the contents of this view. */
export function eventForMetadata(id: string): PlanEvent | null {
  const db = getDb(),
    row = db.select().from(planEvents).where(eq(planEvents.id, id)).get()
  if (row) return events({ startAt: row.startAt, endAt: row.endAt }, false).find((event) => event.id === id) ?? null
  const at = id.startsWith('action:')
    ? db
        .select({ at: actions.dueAt })
        .from(actions)
        .where(eq(actions.id, id.slice(7)))
        .get()?.at
    : id.startsWith('goal:')
      ? db
          .select({ at: goals.targetAt })
          .from(goals)
          .where(eq(goals.id, id.slice(5)))
          .get()?.at
      : null
  if (at === null || at === undefined) return null
  return events({ startAt: dayStart(at), endAt: addDays(dayStart(at), 1) }).find((event) => event.id === id) ?? null
}

export function eventSave(input: EventInput, evidence?: PlanEvidenceWrite): PlanEvent {
  const v = EventSave.parse(input),
    db = getDb(),
    now = Date.now()
  const old = v.id
    ? db
        .select()
        .from(planEvents)
        .where(and(eq(planEvents.id, v.id), isNull(planEvents.deletedAt)))
        .get()
    : undefined
  if (v.id && !old) throw new Error('Event not found')
  if (old?.origin === 'ics') throw new Error('Subscribed events are read-only')
  if (
    v.goalId &&
    !db
      .select()
      .from(goals)
      .where(and(eq(goals.id, v.goalId), isNull(goals.deletedAt)))
      .get()
  )
    throw new Error('Direction not found')
  const phaseId = v.phaseId === undefined ? old?.phaseId : v.phaseId
  const goalId = v.goalId === undefined ? old?.goalId : v.goalId
  if (
    phaseId &&
    !db
      .select()
      .from(goalPhases)
      .where(and(eq(goalPhases.id, phaseId), eq(goalPhases.goalId, goalId ?? ''), isNull(goalPhases.deletedAt)))
      .get()
  )
    throw new Error('Phase not found in direction')
  let startAt = v.startAt,
    endAt = v.endAt
  if (v.allDay) {
    startAt = dayStart(startAt)
    endAt = Math.max(addDays(startAt, 1), dayStart(endAt))
  }
  const id = v.id ?? newId()
  // 手动改期后改变 origin，之后 AI 再排期必须保留；单独标记状态不视为改期。
  const edited =
    (old &&
      (old.startAt !== startAt ||
        old.endAt !== endAt ||
        old.title !== v.title ||
        old.goalId !== (v.goalId === undefined ? old.goalId : v.goalId) ||
        old.note !== (v.note === undefined ? old.note : v.note) ||
        old.kind !== v.kind ||
        old.allDay !== v.allDay)) ||
    (old && v.phaseId !== undefined && old.phaseId !== v.phaseId)
  const row = {
    title: v.title,
    kind: v.kind,
    startAt,
    endAt,
    allDay: v.allDay,
    goalId: v.goalId === undefined ? (old?.goalId ?? null) : v.goalId,
    phaseId: v.phaseId === undefined ? (old?.phaseId ?? null) : v.phaseId,
    status: v.status ?? old?.status ?? 'planned',
    note: v.note === undefined ? (old?.note ?? null) : v.note,
    origin: evidence?.inputOrigin === 'ai' ? ('ai' as const) : edited ? ('user' as const) : (old?.origin ?? ('user' as const)),
    updatedAt: now,
    updatedBy: deviceId()
  }
  db.transaction(() => {
    if (old) db.update(planEvents).set(row).where(eq(planEvents.id, id)).run()
    else
      db.insert(planEvents)
        .values({ ...row, id, createdAt: now })
        .run()
    sealEventEvidence(id, old, evidence ?? { inputOrigin: 'user' })
  })
  emit('plan:changed', {})
  return { ...db.select().from(planEvents).where(eq(planEvents.id, id)).get()! }
}

export function eventRemove(id: string): void {
  const db = getDb(),
    old = db.select().from(planEvents).where(eq(planEvents.id, id)).get()
  if (!old || old.origin === 'ics') throw new Error('Event is missing or read-only')
  db.update(planEvents).set({ deletedAt: Date.now(), updatedAt: Date.now(), updatedBy: deviceId() }).where(eq(planEvents.id, id)).run()
  emit('plan:changed', {})
}
