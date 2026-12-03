import { readdir, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { createHash } from 'node:crypto'
import { eq } from 'drizzle-orm'
import log from 'electron-log/main'
import type { Trigger } from '@shared/tasks'
import { dayStart, localDay } from '@shared/plan'
import { getDb, getSqlite } from '../../db'
import { aiTasks, meta } from '../../db/schema'
import { getSettings } from '../settings'
import { getTask, listTasks, queueTriggeredTask, changed } from './service'
import { catchUpAt, nextTriggerAt, calendarTriggerDue } from './triggers'
import { events } from '../plan/calendar'
import { listGoals } from '../progress'
import * as mistakes from '../mistakes'
import { fetchWebText } from '../webText'
import { checkMailTriggers } from '../mail/scheduler'
import { beginTaskTriggerObservation, type TaskTriggerObservation } from './triggerEvidence'

interface TriggerState {
  files?: string[]
  webHash?: string
  lastCheck?: number
  seen?: string[]
  mistakeIds?: string[]
  scheduleAt?: number
}
const key = (id: string) => `task.trigger:${id}`
export function triggerState(id: string): TriggerState {
  try {
    return JSON.parse(
      getDb()
        .select()
        .from(meta)
        .where(eq(meta.key, key(id)))
        .get()?.value ?? '{}'
    )
  } catch {
    return {}
  }
}
export function writeTriggerState(id: string, state: TriggerState): void {
  const value = JSON.stringify(state)
  getDb()
    .insert(meta)
    .values({ key: key(id), value })
    .onConflictDoUpdate({ target: meta.key, set: { value } })
    .run()
}
export function clearTriggerState(id: string): void {
  getDb()
    .delete(meta)
    .where(eq(meta.key, key(id)))
    .run()
}
async function filesIn(path: string, guard?: () => void): Promise<string[]> {
  guard?.()
  if (!isAbsolute(path)) throw new Error('Choose an existing absolute folder')
  const info = await stat(path)
  guard?.()
  if (!info.isDirectory()) throw new Error('Choose an existing absolute folder')
  const files = await readdir(path, { withFileTypes: true })
  guard?.()
  if (files.length > 10000) throw new Error('Folder contains too many entries')
  return files
    .filter((f) => f.isFile())
    .map((f) => f.name)
    .sort()
}
export async function prepareTrigger(t: Trigger, guard?: () => void): Promise<TriggerState> {
  const state: TriggerState = {}
  if (t.type === 'folder') {
    state.files = await filesIn(t.path, guard)
    state.lastCheck = Date.now()
  }
  return state
}
export async function initializeTrigger(id: string, t: Trigger): Promise<void> {
  const guard = triggerOwnerGuard(id, t)
  guard()
  const state = await prepareTrigger(t, guard)
  guard()
  writeTriggerState(id, state)
}
/** A poll can outlive its configuration, pause, or connection. A matching task
 * id in another open database must never receive this earlier observation. */
function triggerOwnerGuard(id: string, trigger: Trigger): () => void {
  const db = getDb(),
    connection = getSqlite(),
    expected = JSON.stringify(trigger)
  return () => {
    if (getDb() !== db || getSqlite() !== connection || !connection.open) throw new Error('TASK_TRIGGER_OWNER_CHANGED')
    const current = getTask(id)
    if (!current?.enabled || getSettings().tasks.paused || JSON.stringify(current.trigger) !== expected)
      throw new Error('TASK_TRIGGER_CONFIGURATION_CHANGED')
  }
}
function scheduled(id: string, at: number, now: number, delayed: boolean): void {
  const t = getTask(id)
  if (!t) return
  const state = triggerState(id)
  if (state.scheduleAt === at) return
  const effects: (() => void)[] = []
  const committed = getDb().transaction(() => {
    if (!queueTriggeredTask(id, { type: t.trigger.type, dueAt: at }, delayed, undefined, (effect) => effects.push(effect))) return false
    writeTriggerState(id, { ...state, scheduleAt: at })
    getDb()
      .update(aiTasks)
      .set({ nextRunAt: nextTriggerAt(t.trigger, now), updatedAt: now })
      .where(eq(aiTasks.id, id))
      .run()
    return true
  })
  if (!committed) return
  for (const effect of effects) effect()
  changed()
}
export function catchUpTasks(now = Date.now()): void {
  if (getSettings().tasks.paused) return
  for (const t of listTasks().filter((t) => t.enabled)) {
    const at = catchUpAt(t.trigger, t.lastRunAt, now)
    if (at !== null) scheduled(t.id, at, now, true)
  }
}
let checking = false
export async function checkTasks(now = Date.now()): Promise<void> {
  if (checking || getSettings().tasks.paused) return
  const db = getDb(),
    connection = getSqlite(),
    currentOwner = () => getDb() === db && getSqlite() === connection && connection.open
  checking = true
  try {
    await checkMailTriggers(now)
    if (!currentOwner()) return
    for (const task of listTasks().filter((t) => t.enabled)) {
      if (!currentOwner() || getSettings().tasks.paused) return
      try {
        const t = task.trigger,
          state = triggerState(task.id),
          guard = triggerOwnerGuard(task.id, t)
        if (t.type === 'schedule' || t.type === 'interval') {
          if (task.nextRunAt !== null && task.nextRunAt <= now) {
            const missed = catchUpAt(t, task.lastRunAt, now)
            if (t.type === 'schedule' && missed === null) {
              getDb()
                .update(aiTasks)
                .set({ nextRunAt: nextTriggerAt(t, now) })
                .where(eq(aiTasks.id, task.id))
                .run()
            } else scheduled(task.id, missed ?? task.nextRunAt, now, now - (missed ?? task.nextRunAt) > 60000)
          }
          continue
        }
        const seen = new Set(state.seen ?? []),
          today = localDay(now)
        let pending: { info: Record<string, unknown>; observation?: TaskTriggerObservation } | undefined
        if (t.type === 'calendar') {
          const after = Math.max(state.lastCheck ?? now - 60000, now - 86400000),
            upcoming = events({ startAt: after + t.minutesBefore * 60000, endAt: now + t.minutesBefore * 60000 + 1 }).filter(
              (e) => e.status === 'planned' && (!t.kind || e.kind === t.kind) && calendarTriggerDue(e.startAt, t.minutesBefore, after, now)
            )
          const fresh = upcoming.filter((e) => !seen.has(`${e.id}:${e.startAt}`))
          if (fresh.length) {
            pending = {
              info: {
                type: 'calendar',
                eventIds: fresh.map((e) => e.id),
                events: fresh.map((e) => ({ title: e.title, startAt: e.startAt, kind: e.kind }))
              }
            }
            for (const e of fresh) seen.add(`${e.id}:${e.startAt}`)
          }
          state.lastCheck = now
        } else if (t.type === 'deadline') {
          const gs = listGoals().filter(
            (g) =>
              g.status === 'active' &&
              g.targetAt !== null &&
              g.targetAt >= now &&
              dayStart(g.targetAt) <= dayStart(now) + t.days * 86400000 &&
              !seen.has(`${today}:${g.id}`)
          )
          if (gs.length) {
            pending = { info: { type: 'deadline', goalIds: gs.map((g) => g.id) } }
            for (const g of gs) seen.add(`${today}:${g.id}`)
          }
        } else if (t.type === 'mistakes') {
          const ids = mistakes.list({}).map((m) => m.id),
            fresh = ids.filter((id) => !state.mistakeIds?.includes(id))
          if (fresh.length >= t.count) {
            pending = { info: { type: 'mistakes', mistakeIds: fresh } }
            state.mistakeIds = ids
          }
        } else if (t.type === 'folder' && now - (state.lastCheck ?? 0) >= 5 * 60000) {
          const observation = beginTaskTriggerObservation(task.id)
          const files = await filesIn(t.path, guard),
            fresh = files.filter((f) => !state.files?.includes(f))
          observation.assertCurrent()
          const info = { type: 'folder', path: t.path, files: fresh }
          if (state.files && fresh.length) pending = { info, observation: observation.finish(info) }
          state.files = files
          state.lastCheck = now
        } else if (t.type === 'web' && now - (state.lastCheck ?? 0) >= 6 * 3600000) {
          const observation = beginTaskTriggerObservation(task.id),
            observedGuard = () => {
              guard()
              observation.assertCurrent()
            },
            page = await fetchWebText(t.url, t.selector, undefined, observedGuard),
            hash = createHash('sha256').update(page.text).digest('hex')
          observedGuard()
          const info = {
            type: 'web',
            url: t.url,
            sourceUrls: page.sourceUrls,
            title: page.title,
            text: page.text,
            contentCompleteness: page.truncated === false ? 'extracted_text' : page.truncated ? 'preview' : 'unknown'
          }
          if (state.webHash && state.webHash !== hash) pending = { info, observation: observation.finish(info) }
          state.webHash = hash
          state.lastCheck = now
        }
        state.seen = [...seen].slice(-500)
        const effects: (() => void)[] = []
        db.transaction(() => {
          guard()
          if (pending && !queueTriggeredTask(task.id, pending.info, false, pending.observation, (effect) => effects.push(effect))) return
          writeTriggerState(task.id, state)
        })
        for (const effect of effects) effect()
      } catch {
        log.warn('[tasks] trigger check failed', task.id)
      }
    }
  } finally {
    checking = false
  }
}
export async function initializeTaskScheduler(): Promise<void> {
  const db = getDb(),
    connection = getSqlite()
  for (const t of listTasks()) {
    if (getDb() !== db || getSqlite() !== connection || !connection.open) return
    if (t.enabled && t.trigger.type === 'folder')
      try {
        await initializeTrigger(t.id, t.trigger)
      } catch {
        log.warn('[tasks] folder baseline unavailable', t.id)
      }
  }
}
