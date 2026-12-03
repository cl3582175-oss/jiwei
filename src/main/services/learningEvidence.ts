import { and, eq, gte, isNull, lt } from 'drizzle-orm'
import { getDb, getSqlite } from '../db'
import { activityEvents, blocks, cards, mistakes, recordings, reviewLogs } from '../db/schema'
import { payloadHash } from '../db/derivedPayloads'
import { createPlanInputScope } from './plan/inputs'
import { listGoals } from './progress'
import { dueMistakeCount, dueQuestions, reviewStats, type ReviewInputScope } from './review'
import { mistakeStatistics } from './learningStatistics'
import { captureMistakeEvidence } from './mistakesPrivacy'
import { dayStart } from '@shared/plan'
import { getSettings } from './settings'
import { minutesOn, recentMinutes } from './activity'
import { localDate } from './stats'
import { chatStorage } from './ai/chatStorage'
import {
  historyEvidenceDependenciesReadable,
  mergeEvidenceDependencies,
  messageContextNeedsEvidence,
  messageEvidenceDependencies
} from './ai/evidenceDependencies'
import { newId } from '../lib/ids'

/** Main-owned statistical projections. Numeric values always describe admitted
 * contributors; incomplete coverage never certifies a global zero or absence.
 * This scope issues no body-reader or write capability. */
export function createLearningInputScope(now = Date.now()) {
  const core = createPlanInputScope(),
    db = getDb(),
    connection = getSqlite(),
    capturedCards = new Map<string, boolean>()
  const learning = {
    core,
    now,
    card(id: string): boolean {
      const prior = capturedCards.get(id)
      if (prior !== undefined) return prior
      const row = db.select().from(cards).where(eq(cards.id, id)).get(),
        allowed = !!row && core.card(row)
      if (!allowed) core.omit()
      capturedCards.set(id, allowed)
      return allowed
    },
    goals(limit = 6) {
      core.watch('learning-goal-selection', () =>
        listGoals()
          .filter((g) => g.status === 'active')
          .map((g) => g.id)
      )
      const admitted = [] as NonNullable<ReturnType<typeof core.goalLearningFacts>>[]
      for (const goal of listGoals().filter((g) => g.status === 'active')) {
        const facts = core.goalLearningFacts(goal.id, now)
        if (facts) admitted.push(facts)
        if (admitted.length >= limit) break
      }
      return admitted
    },
    review(questionLimit = 0) {
      const readCards = () => db.select().from(cards).all(),
        readLogs = () =>
          db
            .select()
            .from(reviewLogs)
            .where(gte(reviewLogs.reviewedAt, dayStart(now) - 400 * 86400000))
            .all()
      core.watch('learning-review-cards', readCards)
      core.watch('learning-review-logs', readLogs)
      const rows = readCards(),
        cardIds = new Set(rows.filter((card) => learning.card(card.id)).map((card) => card.id)),
        input: ReviewInputScope = { cardIds, now },
        logs = readLogs()
      let newQuotaKnown = !rows.some((c) => !cardIds.has(c.id) && c.state === 0 && !c.suspended && c.deletedAt === null)
      for (const log of logs) {
        if (!cardIds.has(log.cardId)) {
          core.omit()
          if (log.state === 0 && log.reviewedAt >= dayStart(now)) newQuotaKnown = false
          continue
        }
        core.watch('review-log:' + log.id, () => db.select().from(reviewLogs).where(eq(reviewLogs.id, log.id)).get())
      }
      core.watch('learning-review-settings', () => ({ ...reviewSettings() }))
      const stats = reviewStats(input),
        questions = questionLimit ? dueQuestions(questionLimit, input) : []
      for (const question of questions) {
        core.root('note', question.noteId)
        core.watch('question-blocks:' + question.noteId, () => db.select().from(blocks).where(eq(blocks.noteId, question.noteId)).all())
      }
      return {
        input,
        value: {
          ...stats,
          due: newQuotaKnown ? stats.due : null,
          newToday: newQuotaKnown ? stats.newToday : null,
          practiceReady: dueMistakeCount(input),
          questions,
          newQuotaKnown
        }
      }
    },
    mistakes(start?: number, end?: number, noteIds?: string[]) {
      const read = () =>
        db
          .select()
          .from(mistakes)
          .where(
            and(
              isNull(mistakes.deletedAt),
              start === undefined ? undefined : gte(mistakes.createdAt, start),
              end === undefined ? undefined : lt(mistakes.createdAt, end)
            )
          )
          .all()
          .filter((r) => !noteIds || (r.noteId && noteIds.includes(r.noteId)))
      core.watch('learning-mistakes:' + JSON.stringify([start, end, noteIds]), read)
      const rows = read(),
        admittedIds = new Set(rows.filter((row) => core.include('mistake:' + row.id, captureMistakeEvidence(row.id))).map((row) => row.id))
      return { value: mistakeStatistics(start, end, noteIds, admittedIds), rows: rows.filter((row) => admittedIds.has(row.id)) }
    },
    activity(days = 7) {
      const start = new Date(now)
      start.setHours(0, 0, 0, 0)
      start.setDate(start.getDate() - days + 1)
      const read = () =>
        db
          .select()
          .from(activityEvents)
          .where(gte(activityEvents.date, localDate(start)))
          .all()
      core.watch('learning-activity:' + days, read)
      const admitted = read().filter((event) => {
          if (!event.refId) return core.omit()
          if (event.refType === 'note' || event.refType === 'source') return core.root(event.refType, event.refId)
          if (event.refType === 'card') return learning.card(event.refId)
          if (event.refType === 'mistake') return core.include('mistake:' + event.refId, captureMistakeEvidence(event.refId))
          if (event.refType === 'recording') {
            const recording = db.select().from(recordings).where(eq(recordings.id, event.refId)).get()
            if (
              !recording ||
              recording.deletedAt !== null ||
              recording.localOnly ||
              recording.status !== 'ready' ||
              (!recording.sourceId && !recording.noteId)
            )
              return core.omit()
            if (
              (recording.sourceId && !core.root('source', recording.sourceId)) ||
              (recording.noteId && !core.root('note', recording.noteId))
            )
              return core.omit()
            core.watch('learning-recording:' + recording.id, () =>
              db.select().from(recordings).where(eq(recordings.id, recording.id)).get()
            )
            return true
          }
          if (event.refType === 'conversation') {
            const storage = chatStorage(connection),
              conversation = storage.conversation(event.refId)
            if (!conversation || conversation.incognito || conversation.projectId || !['chat', 'workspace'].includes(conversation.kind))
              return core.omit()
            const messages = storage.listMessages(conversation.id),
              graphs = []
            for (const message of messages) {
              if (message.role === 'user' && !messageContextNeedsEvidence(message.context)) continue
              const graph = messageEvidenceDependencies(message.context, message.id, connection)
              if (!graph || message.status !== 'done' || !historyEvidenceDependenciesReadable(message.context, '', connection))
                return core.omit()
              graphs.push(graph)
            }
            const graph = mergeEvidenceDependencies(newId(), graphs),
              read = () => {
                const owner = storage.conversation(conversation.id)
                return [
                  owner && [owner.id, owner.kind, owner.incognito, owner.projectId, owner.deletedAt],
                  messages.map(({ id }) => {
                    const message = storage.message(id)
                    return message && [message.id, message.role, message.status, message.content, message.context, message.steps]
                  })
                ]
              }
            // Appending this request or updating the conversation's recency
            // does not alter the already-recorded activity's captured inputs.
            // Existing message bytes, ownership and ancestry remain guarded.
            core.watch('learning-conversation:' + conversation.id, read)
            return core.include('learning-conversation-graph:' + conversation.id, {
              graph,
              snapshotHash: payloadHash(JSON.stringify(read())),
              assertCurrent() {
                storage.assertLive()
              }
            })
          }
          // Browser timing without an owned source/document identity cannot be
          // promoted to a public URL merely by interpreting a ref string.
          return core.omit()
        }),
        input = { eventIds: new Set(admitted.map((event) => event.id)), now }
      return { minutes: minutesOn(localDate(new Date(now)), input), week: recentMinutes(days, input) }
    },
    finish: core.finish
  }
  return learning
}
// Keep the actual review settings owner in the capture; quotas are never
// reconstructed from private logs or a caller-provided count.
const reviewSettings = () => getSettings().review
