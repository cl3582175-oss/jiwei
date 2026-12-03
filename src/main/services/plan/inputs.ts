import { and, eq, isNull } from 'drizzle-orm'
import { INPUT_LINEAGE_PROTOCOL, type EvidenceDependencyGraph } from '@shared/ragCore'
import type { GoalPhase, PlanEvent } from '@shared/plan'
import { getDb, getSqlite } from '../../db'
import {
  actions,
  activityEvents,
  cards,
  categories,
  goalMilestones,
  goalPhases,
  links,
  notes,
  planEvents,
  reviewLogs
} from '../../db/schema'
import { payloadHash } from '../../db/derivedPayloads'
import { newId } from '../../lib/ids'
import { captureActionEvidence, type ActionEvidenceInput } from '../actionEvidence'
import { canReadSource } from '../attachmentsAccess'
import { captureGoalEvidence } from '../goalEvidence'
import { captureMistakeEvidence } from '../mistakesPrivacy'
import { canUseNote } from '../notePrivacy'
import { goalProgress, listGoals, masteryMap, noteIdsForGoal, type ProgressInputScope } from '../progress'
import { getSettings } from '../settings'
import { historyEvidenceDependenciesReadable, mergeEvidenceDependencies, noteEvidenceDependencyGraphs } from '../ai/evidenceDependencies'
import { currentRepresentationVault } from '../ai/requestReader'
import { assertRegisteredKnowledgeConnection } from '../knowledgeHealth/vault'
import { createKnowledgeAccess } from '../knowledgeHealth/access'
import { sourceEvidenceDependencyGraphs } from '../sourceEvidence'
import { captureEventEvidence, captureMilestoneEvidence } from './evidence'
import { capturePhaseEvidence } from './phaseEvidence'
import { forecastCards } from './forecast'

type Captured = { graph: EvidenceDependencyGraph; snapshotHash: string; assertCurrent(): void }
const hash = (value: unknown) => payloadHash(JSON.stringify(value) ?? 'undefined')
/** A main-owned metadata view, shared by scheduling and subsequent AI reads.
 * It grants no request-reader capability, project access or private-note access. */
export function createPlanInputScope() {
  const opened = currentRepresentationVault(),
    connection = opened.connection,
    db = getDb(),
    access = createKnowledgeAccess(connection, opened.vaultId),
    parents: EvidenceDependencyGraph[] = [],
    checks = new Map<string, () => void>(),
    fingerprints = new Map<string, string>(),
    rootResults = new Map<string, boolean>(),
    goalResults = new Map<string, ReturnType<typeof captureGoalEvidence>>(),
    roots: { rootRef: { vaultId: string; entityType: 'note' | 'source'; entityId: string }; value: unknown }[] = []
  let omitted = false
  function goalCards(id: string) {
    if (!scope.goal(id)) return null
    scope.watch('goal-list:' + id, () => listGoals().find((g) => g.id === id))
    scope.watch('goal-membership:' + id, () => [
      noteIdsForGoal(id),
      db.select().from(categories).all(),
      db
        .select()
        .from(links)
        .where(and(eq(links.fromType, 'goal'), eq(links.fromId, id)))
        .all()
    ])
    const goal = listGoals().find((g) => g.id === id)!,
      noteIds = new Set((noteIdsForGoal(id) ?? []).filter((id) => scope.root('note', id))),
      readCards = () =>
        db
          .select()
          .from(cards)
          .where(isNull(cards.deletedAt))
          .all()
          .filter((c) => noteIds.has(c.noteId) && !c.suspended)
    scope.watch('goal-cards:' + id, readCards)
    const cardIds = new Set(
      readCards()
        .filter((c) => scope.card(c))
        .map((c) => c.id)
    )
    return { goal, noteIds, cardIds }
  }
  const scope = {
    omit(): false {
      omitted = true
      return false
    },
    get omittedInputs() {
      return omitted
    },
    watch(key: string, read: () => unknown) {
      if (checks.has(key)) return
      const captured = hash(read())
      fingerprints.set(key, captured)
      checks.set(key, () => {
        if (hash(read()) !== captured) throw new Error('PLAN_INPUT_CHANGED')
      })
    },
    include(key: string, input: Captured | null): boolean {
      if (!input) return scope.omit()
      if (checks.has(key)) {
        if (fingerprints.get(key) !== input.snapshotHash) throw new Error('PLAN_INPUT_CHANGED')
        return true
      }
      input.assertCurrent()
      parents.push(input.graph)
      fingerprints.set(key, input.snapshotHash)
      checks.set(key, input.assertCurrent)
      return true
    },
    root(type: 'note' | 'source', id: string): boolean {
      const key = type + ':' + id,
        prior = rootResults.get(key)
      if (prior !== undefined) return prior
      const allowed = type === 'note' ? canUseNote(id, null, connection) : canReadSource(id, null, connection)
      rootResults.set(key, allowed)
      if (!allowed) return scope.omit()
      const read = () => [
        connection
          .prepare(
            type === 'note'
              ? 'SELECT id,title,kind,category_id,word_count,review_excluded,ai_excluded,user_ai_excluded,edited_at,updated_at,deleted_at FROM notes WHERE id=?'
              : 'SELECT id,title,url,space,updated_at,ai_excluded,deleted_at FROM sources WHERE id=?'
          )
          .get(id),
        connection.prepare('SELECT epoch FROM source_input_epochs WHERE root_type=? AND root_id=?').get(type, id)
      ]
      scope.watch(key, read)
      roots.push({ rootRef: { vaultId: opened.vaultId, entityType: type, entityId: id }, value: read() })
      parents.push(...(type === 'note' ? noteEvidenceDependencyGraphs(connection, id) : sourceEvidenceDependencyGraphs(connection, id)))
      return true
    },
    goal(id: string) {
      let input = goalResults.get(id)
      if (input === undefined) {
        input = captureGoalEvidence(id)
        goalResults.set(id, input)
      }
      return scope.include('goal:' + id, input) ? input : null
    },
    card(card: typeof cards.$inferSelect): boolean {
      if (!scope.root('note', card.noteId)) return false
      if (
        card.kind === 'mistake' &&
        (!card.mistakeId || !scope.include('mistake:' + card.mistakeId, captureMistakeEvidence(card.mistakeId)))
      )
        return scope.omit()
      scope.watch('card:' + card.id, () => db.select().from(cards).where(eq(cards.id, card.id)).get())
      return true
    },
    /** Titles and virtual associations are independently admitted. */
    event(event: PlanEvent, retainAction?: (input: ActionEvidenceInput) => ActionEvidenceInput): PlanEvent | null {
      if (event.link?.type === 'action') {
        const input = captureActionEvidence(event.link.id, null)
        if (!scope.include('action:' + event.link.id, input && retainAction ? retainAction(input) : input)) return null
      } else if (event.link?.type === 'goal') {
        if (!scope.goal(event.link.id)) return null
      } else if (!scope.include('event:' + event.id, captureEventEvidence(event.id))) return null
      const goal = event.goalId ? scope.goal(event.goalId) : null,
        phase = event.phaseId ? capturePhaseEvidence(event.phaseId) : null,
        phaseAllowed = !event.phaseId || scope.include('phase:' + event.phaseId, phase)
      return {
        ...event,
        goalId: goal ? event.goalId : null,
        phaseId: phaseAllowed ? event.phaseId : null,
        color: goal ? event.color : null
      }
    },
    forecast(days: number, now: number) {
      const read = () =>
        db
          .select({ card: cards })
          .from(cards)
          .innerJoin(notes, eq(notes.id, cards.noteId))
          .where(and(isNull(cards.deletedAt), isNull(notes.deletedAt), eq(notes.reviewExcluded, false)))
          .all()
          .map((r) => r.card)
      scope.watch('forecast-cards', read)
      scope.watch('review-settings', () => getSettings().review)
      return forecastCards(
        read().filter((card) => card.suspended || scope.card(card)),
        days,
        getSettings().review.newPerDay,
        now
      )
    },
    /** Learning summaries use the same mastery algorithm and card membership,
     * without certifying unrelated phase/action projections as model inputs. */
    goalLearningFacts(id: string, now: number) {
      const selected = goalCards(id)
      if (!selected) return null
      const { goal, noteIds, cardIds } = selected
      scope.watch('goal-learning-reviews:' + id, () =>
        db
          .select()
          .from(reviewLogs)
          .all()
          .filter((r) => cardIds.has(r.cardId))
      )
      scope.watch('review-settings', () => getSettings().review)
      const p = goalProgress(id, { noteIds, cardIds, actionIds: new Set(), now })
      return { goal, progress: { mastered: p.mastered, cards: p.cards, reviews7d: p.reviews7d, daysLeft: p.daysLeft } }
    },
    goalFacts(id: string, now: number) {
      const selected = goalCards(id)
      if (!selected) return null
      const { goal, noteIds, cardIds } = selected,
        readActions = () =>
          db
            .select()
            .from(actions)
            .where(and(eq(actions.goalId, id), isNull(actions.deletedAt)))
            .all()
      scope.watch('goal-actions:' + id, readActions)
      const admittedActions = readActions().filter((a) => scope.include('action:' + a.id, captureActionEvidence(a.id, null))),
        actionIds = new Set(admittedActions.map((a) => a.id)),
        input: ProgressInputScope = { noteIds, cardIds, actionIds, now },
        readEvents = () =>
          db
            .select()
            .from(planEvents)
            .where(and(eq(planEvents.goalId, id), eq(planEvents.kind, 'study'), isNull(planEvents.deletedAt)))
            .all()
      scope.watch('goal-events:' + id, readEvents)
      const admittedEvents = readEvents().filter((e) => scope.include('event:' + e.id, captureEventEvidence(e.id))),
        readPhases = () =>
          db
            .select()
            .from(goalPhases)
            .where(and(eq(goalPhases.goalId, id), isNull(goalPhases.deletedAt)))
            .all(),
        readMilestones = () =>
          db
            .select()
            .from(goalMilestones)
            .where(and(eq(goalMilestones.goalId, id), isNull(goalMilestones.deletedAt)))
            .all()
      scope.watch('goal-phases:' + id, readPhases)
      scope.watch('goal-milestones:' + id, readMilestones)
      scope.watch('goal-activity:' + id, () =>
        db
          .select()
          .from(activityEvents)
          .all()
          .filter((r) => (r.refType === 'note' && noteIds.has(r.refId ?? '')) || (r.refType === 'card' && cardIds.has(r.refId ?? '')))
      )
      scope.watch('goal-reviews:' + id, () =>
        db
          .select()
          .from(reviewLogs)
          .all()
          .filter((r) => cardIds.has(r.cardId))
      )
      scope.watch('review-settings', () => getSettings().review)
      const ps: (GoalPhase & { objective: string | null; origin: 'user' | 'ai' })[] = readPhases()
          .filter((p) => scope.include('phase:' + p.id, capturePhaseEvidence(p.id)))
          .sort((a, b) => a.position - b.position || a.startAt - b.startAt || a.id.localeCompare(b.id))
          .map((p) => {
            const units = [
              ...admittedActions.filter((a) => a.phaseId === p.id && a.status !== 'dropped'),
              ...admittedEvents.filter((e) => e.phaseId === p.id && e.status !== 'skipped')
            ]
            return {
              ...p,
              noteIds: (JSON.parse(p.noteIds) as string[]).filter((id) => scope.root('note', id)),
              sourceIds: (JSON.parse(p.sourceIds) as string[]).filter((id) => scope.root('source', id)),
              progress: units.length ? units.filter((u) => u.status === 'done').length / units.length : p.status === 'done' ? 1 : 0
            }
          }),
        ms = readMilestones()
          .filter((m) => scope.include('milestone:' + m.id, captureMilestoneEvidence(m.id)))
          .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id)),
        { goal: _goal, ...progress } = goalProgress(id, input)
      return {
        goal: { ...goal, noteIds: goal.noteIds.filter((id) => scope.root('note', id)) },
        phases: ps,
        milestones: ms,
        notes: masteryMap(id, input).notes.map((n) => ({ id: n.id, title: n.title, status: n.status, recall: n.recall })),
        progress,
        actions: admittedActions.filter((a) => a.status === 'open').map((a) => ({ title: a.title, dueAt: a.dueAt })),
        lag: {
          goalId: id,
          title: goal.title,
          missed: admittedEvents.filter((e) => e.status === 'planned' && e.endAt >= now - 7 * 86400000 && e.endAt < now).length,
          milestones: ms.filter((m) => m.doneAt === null && m.at < new Date(now).setHours(0, 0, 0, 0)).length
        }
      }
    },
    finish<T>(value: T) {
      const artifactRef = newId(),
        metadata: EvidenceDependencyGraph = {
          artifactRef,
          completeness: 'complete',
          inputProtocol: INPUT_LINEAGE_PROTOCOL,
          dependencies: roots.map(({ rootRef, value }) => {
            const authorizationContext = access.authorize({ rootRef, purpose: 'local_preview', sink: { type: 'local' } })
            if (authorizationContext.decision !== 'allowed') throw new Error('PLAN_INPUT_UNAVAILABLE')
            return {
              id: newId(),
              artifactRef,
              parent: { type: 'root_metadata', rootRef, capturedMetadataHash: hash({ view: 'plan_metadata', value }) },
              purpose: authorizationContext.purpose,
              authorizationContext,
              policyEpoch: authorizationContext.policyEpoch,
              state: 'valid'
            }
          })
        },
        graph = mergeEvidenceDependencies(artifactRef, [metadata, ...parents]),
        snapshotHash = hash([opened.vaultId, [...fingerprints], value]),
        state = () =>
          JSON.stringify([connection.prepare('SELECT total_changes() n').get(), connection.pragma('data_version', { simple: true })])
      let checked: string | null = null
      const captured = {
        value,
        graph,
        snapshotHash,
        omittedInputs: omitted,
        assertCurrent(): void {
          if (getSqlite() !== connection || getDb() !== db) throw new Error('PLAN_INPUT_UNAVAILABLE')
          assertRegisteredKnowledgeConnection(connection, opened.vaultId)
          const current = state()
          if (checked === current) return
          for (const check of checks.values()) check()
          if (!historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: graph }), '', connection) || current !== state())
            throw new Error('PLAN_INPUT_UNAVAILABLE')
          checked = current
        }
      }
      captured.assertCurrent()
      return captured
    }
  }
  return scope
}
