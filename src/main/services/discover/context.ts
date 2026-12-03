import { and, eq, isNull } from 'drizzle-orm'
import { createHash } from 'node:crypto'
import { getDb, getSqlite } from '../../db'
import { notes, sources, mistakes, discoverFeedback, feedItems, cards } from '../../db/schema'
import { feedbackAllowed } from '../../lib/pickSelection'
import { listGoals, masteryMap } from '../progress'
import { phases } from '../plan/phases'
import { listConcepts, captureConceptEvidence } from '../learner'
import { captureMistakeEvidence } from '../mistakesPrivacy'
import { getSettings } from '../settings'
import { checkDiscoverUrl } from './feeds'
import { canUseNote } from '../notePrivacy'
import { canReadSource } from '../attachmentsAccess'
import { captureFeedbackEvidence } from './itemEvidence'
import { captureGoalEvidence } from '../goalEvidence'
import { capturePhaseEvidence } from '../plan/phaseEvidence'
import { currentRepresentationVault } from '../ai/requestReader'
import { captureRootMetadataDependencies, historyEvidenceDependenciesReadable, mergeEvidenceDependencies } from '../ai/evidenceDependencies'
import type { EvidenceDependencyGraph } from '@shared/ragCore'
import { newId } from '../../lib/ids'
import { payloadHash } from '../../db/derivedPayloads'
import { readOpenedNoteState } from '../noteStoredState'

export function discoveryContext(goalId?: string, options: { excludeNoteIds?: readonly string[] } = {}) {
  let omittedInputs = false
  const db = getDb(),
    opened = currentRepresentationVault(),
    parents: EvidenceDependencyGraph[] = [],
    proofs: unknown[] = [],
    allowedNotes = db
      .select()
      .from(notes)
      .where(and(isNull(notes.deletedAt), eq(notes.aiExcluded, false)))
      .all()
      .filter((note) => {
        if (options.excludeNoteIds?.includes(note.id)) return false
        const allowed = canUseNote(note.id, null)
        if (!allowed) omittedInputs = true
        return allowed
      }),
    allowedSources = db
      .select()
      .from(sources)
      .where(and(isNull(sources.deletedAt), eq(sources.aiExcluded, false)))
      .all()
      .filter((source) => {
        const allowed = canReadSource(source.id, null)
        if (!allowed) omittedInputs = true
        return allowed
      }),
    noteIds = new Set(allowedNotes.map((n) => n.id)),
    sourceIds = new Set(allowedSources.map((s) => s.id))
  for (const [entityType, rows] of [
    ['note', allowedNotes],
    ['source', allowedSources]
  ] as const)
    for (const row of rows) {
      parents.push(
        captureRootMetadataDependencies(
          opened,
          newId(),
          { vaultId: opened.vaultId, entityType, entityId: row.id },
          { view: 'discovery_context', row }
        )
      )
      proofs.push([
        entityType,
        row,
        opened.connection.prepare('SELECT epoch FROM source_input_epochs WHERE root_type=? AND root_id=?').get(entityType, row.id),
        entityType === 'note'
          ? payloadHash(readOpenedNoteState(opened.connection, row.id))
          : [
              ...opened.connection
                .prepare('SELECT key,value FROM meta WHERE key IN (?,?) ORDER BY key')
                .all('source-evidence:' + row.id, 'source-evidence-owner:' + row.id)
            ]
      ])
    }
  const directions = listGoals()
    .filter((g) => g.status === 'active' && (!goalId || g.id === goalId))
    .flatMap((g) => {
      const input = captureGoalEvidence(g.id)
      if (!input) {
        omittedInputs = true
        return []
      }
      parents.push(input.graph)
      proofs.push(['direction', g.id, input.snapshotHash])
      const permittedPhases = phases(g.id).flatMap((p) => {
          const phase = capturePhaseEvidence(p.id)
          if (!phase) {
            omittedInputs = true
            return []
          }
          parents.push(phase.graph)
          proofs.push(['phase', p.id, phase.snapshotHash])
          return [{ title: p.title, status: p.status }]
        }),
        weakNotes = masteryMap(g.id)
          .notes.filter((n) => noteIds.has(n.id) && (n.recall ?? 0) < 0.8)
          .slice(0, 20)
          .map((n) => ({ id: n.id, title: n.title, recall: n.recall }))
      // Retrievability changes with wall time. Freeze its contributing card
      // state rather than treating that clock drift as a new user input.
      for (const note of weakNotes)
        proofs.push([
          'recall',
          note.id,
          db
            .select()
            .from(cards)
            .where(and(eq(cards.noteId, note.id), isNull(cards.deletedAt), eq(cards.suspended, false)))
            .all()
        ])
      return [
        {
          id: g.id,
          title: g.title,
          kind: g.kind,
          description: g.description,
          phases: permittedPhases,
          weakNotes
        }
      ]
    })
  const allowedMistakes = db
    .select()
    .from(mistakes)
    .where(isNull(mistakes.deletedAt))
    .all()
    .flatMap((m) => {
      const input = captureMistakeEvidence(m.id)
      if (!input) {
        omittedInputs = true
        return []
      }
      parents.push(input.graph)
      proofs.push(['mistake', m.id, input.snapshotHash])
      return [input.row]
    })
  const points = new Map<string, { concept: string; cause: string; count: number }>()
  for (const m of allowedMistakes)
    for (const concept of JSON.parse(m.concepts) as string[]) {
      const key = `${concept}:${m.cause}`
      const old = points.get(key)
      points.set(key, { concept, cause: m.cause, count: (old?.count ?? 0) + 1 })
    }
  // Matching an allowed title is relevance only. Each concept must also carry
  // its own complete, currently authorized contributing-event ancestry.
  const anchor = [
    ...allowedNotes.map((n) => `${n.title}\n${n.plainText}`),
    ...directions.map((g) => `${g.title}\n${g.description ?? ''}`),
    ...points.values()
  ]
    .map((v) => (typeof v === 'string' ? v : v.concept))
    .join('\n')
    .toLocaleLowerCase()
  const concepts = listConcepts()
    .filter((c) => c.lastSeen >= Date.now() - 7 * 86400000 && anchor.includes(c.name.toLocaleLowerCase()))
    .flatMap((c) => {
      const input = captureConceptEvidence(c.id)
      if (!input) omittedInputs = true
      return input ? [input] : []
    })
    .slice(0, 30)
    .map((input) => {
      parents.push(input.graph)
      proofs.push(['concept', input.value.id, input.snapshotHash])
      return { name: input.value.name, mastery: input.value.mastery }
    })
  const allowedFeedback = new Set([...Array.from(noteIds).map((id) => `note:${id}`), ...Array.from(sourceIds).map((id) => `source:${id}`)])
  const feedback = db
    .select()
    .from(discoverFeedback)
    .all()
    .sort((a, b) => b.at - a.at)
    .filter((f) => {
      const i = db.select().from(feedItems).where(eq(feedItems.id, f.itemId)).get()
      if (!i || i.deletedAt) return false
      if (!captureFeedbackEvidence(f.id)) {
        omittedInputs = true
        return false
      }
      return feedbackAllowed(i.url, allowedFeedback) && (i.url.startsWith('jiwei:') || allowedCandidate(i.url))
    })
    .slice(0, 30)
    .map((f) => {
      const input = captureFeedbackEvidence(f.id)!
      parents.push(input.graph)
      proofs.push(['feedback', f, input.snapshotHash])
      return { action: f.action, topic: f.topic, reason: f.reason }
    })
  if (allowedNotes.length + allowedSources.length > 200 || points.size > 30) omittedInputs = true
  const facts = {
    omittedInputs,
    directions,
    gaps: [...points.values()].sort((a, b) => b.count - a.count).slice(0, 30),
    concepts,
    feedback,
    known: [
      ...allowedNotes.map((n) => ({ type: 'note' as const, id: n.id, title: n.title })),
      ...allowedSources.map((s) => ({ type: 'source' as const, id: s.id, title: s.title }))
    ].slice(0, 200)
  }
  const stableFacts = {
    ...facts,
    directions: facts.directions.map((g) => ({ ...g, weakNotes: g.weakNotes.map(({ id, title }) => ({ id, title })) }))
  }
  const signature = createHash('sha256')
    .update(
      JSON.stringify({
        facts: stableFacts,
        proofs,
        allowed: [Array.from(noteIds).sort(), Array.from(sourceIds).sort()],
        blocked: getSettings().browser?.aiBlockedSites
      })
    )
    .digest('hex')
  const evidenceDependencies = mergeEvidenceDependencies(newId(), parents)
  return {
    facts,
    noteIds,
    sourceIds,
    signature,
    evidenceDependencies,
    assertCurrent(): void {
      if (
        getSqlite() !== opened.connection ||
        getDb() !== db ||
        !historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies }), '', opened.connection) ||
        discoveryContext(goalId, options).signature !== signature
      )
        throw new Error('DISCOVERY_CONTEXT_CHANGED')
    }
  }
}
export function allowedRelated(refs: { type: 'note' | 'source'; id: string }[]): typeof refs {
  const db = getDb()
  return refs.filter((r) => {
    const row =
      r.type === 'note'
        ? db.select().from(notes).where(eq(notes.id, r.id)).get()
        : db.select().from(sources).where(eq(sources.id, r.id)).get()
    return row && !row.deletedAt && !row.aiExcluded && (r.type === 'note' ? canUseNote(r.id, null) : canReadSource(r.id, null))
  })
}
export function allowedCandidate(url: string): boolean {
  try {
    checkDiscoverUrl(url)
    return true
  } catch {
    return false
  }
}
