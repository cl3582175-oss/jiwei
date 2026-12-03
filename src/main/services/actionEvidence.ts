import { z } from 'zod'
import { and, desc, eq, gte, isNull, lt, sql, type SQL } from 'drizzle-orm'
import { EvidenceDependencyGraphSchema, INPUT_LINEAGE_PROTOCOL, type EvidenceDependencyGraph } from '@shared/ragCore'
import { derivedOriginRecord as storedOrigin, publicLensOrigin as actionLensOrigin } from './localDerivedOrigin'
export { publicLensOrigin as actionLensOrigin } from './localDerivedOrigin'
import type { ActionItem } from '@shared/types'
import type { PlanEvent } from '@shared/plan'
import { getDb, getSqlite } from '../db'
import { actions, links, reviews } from '../db/schema'
import { payloadHash } from '../db/derivedPayloads'
import { currentRepresentationVault } from './ai/requestReader'
import { assertRegisteredKnowledgeConnection } from './knowledgeHealth/vault'
import { canUseNote } from './notePrivacy'
import { freeze } from './ai/representationEncoding'
import {
  captureRootMetadataDependencies,
  deriveEvidenceDependencies,
  graphEvidenceRoots,
  historyEvidenceDependenciesReadable,
  mergeEvidenceDependencies
} from './ai/evidenceDependencies'

type ActionRow = typeof actions.$inferSelect
const RecordSchema = z.strictObject({
  version: z.literal('action-evidence-v1'),
  vaultId: z.string().min(1),
  inputOrigin: z.enum(['user', 'ai', 'unknown']),
  payloadHash: z.string().regex(/^[a-f0-9]{64}$/),
  graph: EvidenceDependencyGraphSchema
})
type ActionRecord = z.infer<typeof RecordSchema>
export type ActionEvidenceWrite = { inputOrigin?: ActionRecord['inputOrigin']; evidenceDependencies?: EvidenceDependencyGraph }
const row = (id: string) => getDb().select().from(actions).where(eq(actions.id, id)).get()
const payload = (value: ActionRow) => ({ ...value, origin: actionLensOrigin(value.origin) })
const hash = (value: ActionRow) => payloadHash(JSON.stringify(payload(value)))
function record(value: ActionRow): ActionRecord | null {
  try {
    const saved = RecordSchema.parse(storedOrigin(value.origin).evidence)
    return saved.graph.artifactRef === value.id && saved.payloadHash === hash(value) ? saved : null
  } catch {
    return null
  }
}

/** Called inside the actual action write transaction. Old or externally changed
 * rows retain unknown ancestry; editing a title cannot relabel them as user input. */
export function sealActionEvidence(id: string, input: ActionEvidenceWrite = {}, previous?: ActionRow): void {
  const connection = getSqlite()
  if (!connection.inTransaction) throw new Error('ACTION_EVIDENCE_TRANSACTION_REQUIRED')
  const current = row(id)
  if (!current) throw new Error('ACTION_OUTPUT_UNAVAILABLE')
  const opened = currentRepresentationVault()
  if (opened.connection !== connection) throw new Error('ACTION_EVIDENCE_OWNER_CHANGED')
  // Old/imported identifiers remain locally editable, with no fabricated v7
  // artifact identity. They cannot pass record() for subsequent model reuse.
  if (!z.uuidv7().safeParse(id).success) return
  const vaultId = opened.vaultId
  const prior = previous ? record(previous) : null,
    inputOrigin = previous
      ? prior?.vaultId === vaultId
        ? prior.inputOrigin
        : 'unknown'
      : input.evidenceDependencies
        ? (input.inputOrigin ?? 'ai')
        : (input.inputOrigin ?? 'unknown'),
    graph = input.evidenceDependencies
      ? previous
        ? mergeEvidenceDependencies(id, [
            prior?.vaultId === vaultId ? prior.graph : null,
            ...(prior && prior.vaultId !== vaultId ? [prior.graph] : []),
            input.evidenceDependencies
          ])
        : deriveEvidenceDependencies(id, input.evidenceDependencies)
      : prior
        ? prior.vaultId === vaultId
          ? prior.graph
          : mergeEvidenceDependencies(id, [null, prior.graph])
        : inputOrigin === 'user'
          ? EvidenceDependencyGraphSchema.parse({
              artifactRef: id,
              completeness: 'complete',
              dependencies: [],
              inputProtocol: INPUT_LINEAGE_PROTOCOL
            })
          : mergeEvidenceDependencies(id, [null]),
    evidence = RecordSchema.parse({ version: 'action-evidence-v1', vaultId, inputOrigin, payloadHash: hash(current), graph })
  connection.prepare('UPDATE actions SET origin=? WHERE id=?').run(JSON.stringify({ ...storedOrigin(current.origin), evidence }), id)
}

export interface ActionEvidenceInput {
  readonly graph: EvidenceDependencyGraph
  readonly value: ActionItem
  readonly snapshotHash: string
  readonly stableIdentity: string
  readonly row: Readonly<ActionRow>
  readonly noteIds: readonly string[]
  assertCurrent(): void
}
export interface ActionEvidenceScope {
  conversationId?: string | null
  onEvidence?(input: ActionEvidenceInput): void
  onOmission?(): void
}
const completionOwners = new WeakMap<ActionEvidenceInput, () => void>()
/** Only the concrete action-complete caller uses this after its synchronous
 * write. It preserves original input dependencies and verifies every other field. */
export function advanceCompletedActionEvidence(input: ActionEvidenceInput): void {
  const advance = completionOwners.get(input)
  if (!advance) throw new Error('UNOWNED_ACTION_INPUT')
  advance()
}

/** A stored action is a derived local object, not an original-source snapshot.
 * Actions are global application data: conversation/project grants cannot promote
 * private source content into this global AI input. Local management stays intact. */
export function captureActionEvidence(id: string, conversationId: string | null = null): ActionEvidenceInput | null {
  try {
    const opened = currentRepresentationVault(),
      connection = opened.connection
    return connection.transaction(() => {
      const current = row(id),
        saved = current ? record(current) : null
      if (!current || current.deletedAt !== null || !saved || saved.vaultId !== opened.vaultId || saved.inputOrigin === 'unknown')
        return null
      assertRegisteredKnowledgeConnection(connection, saved.vaultId)
      if (!historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: saved.graph }), '', connection)) return null
      const origin = actionLensOrigin(current.origin)
      if (
        origin &&
        !graphEvidenceRoots(saved.graph).some(
          (root) => root.entityType === 'source' && root.entityId === origin.sourceId && root.vaultId === saved.vaultId
        )
      )
        return null
      const noteIds = [
        ...new Set([
          ...getDb()
            .select({ id: links.toId })
            .from(links)
            .where(and(eq(links.fromType, 'action'), eq(links.fromId, id), eq(links.toType, 'note'), isNull(links.deletedAt)))
            .all()
            .map((item) => item.id),
          ...(current.reviewId
            ? getDb()
                .select({ id: reviews.noteId })
                .from(reviews)
                .where(and(eq(reviews.id, current.reviewId), isNull(reviews.deletedAt)))
                .all()
                .flatMap((item) => (item.id ? [item.id] : []))
            : [])
        ])
      ].sort()
      if (current.reviewId && !connection.prepare('SELECT 1 FROM reviews WHERE id=? AND deleted_at IS NULL').get(current.reviewId))
        return null
      if (noteIds.some((noteId) => !canUseNote(noteId, null, connection))) return null
      const graph = mergeEvidenceDependencies(id, [
          saved.graph,
          ...noteIds.map((noteId) =>
            captureRootMetadataDependencies(
              opened,
              id,
              { vaultId: opened.vaultId, entityType: 'note', entityId: noteId },
              { view: 'action_note_relationship', actionId: id, noteId },
              null
            )
          )
        ]),
        value: ActionItem = {
          id,
          phaseId: current.phaseId,
          title: current.title,
          status: current.status,
          dueAt: current.dueAt,
          doneAt: current.doneAt,
          reviewId: current.reviewId,
          goalId: current.goalId,
          ownerPersonId: current.ownerPersonId,
          ownerName: current.ownerName,
          origin,
          createdAt: current.createdAt
        },
        snapshotHash = payloadHash(JSON.stringify([payload(current), current.origin, noteIds])),
        stableIdentity = payloadHash(JSON.stringify({ ...payload(current), status: null, doneAt: null, updatedAt: null, updatedBy: null }))
      if (!historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: graph }), '', connection)) return null
      let state: Pick<ActionEvidenceInput, 'graph' | 'value' | 'snapshotHash' | 'stableIdentity' | 'row' | 'noteIds'> = {
        graph,
        value: freeze(value),
        snapshotHash,
        stableIdentity,
        row: freeze(current),
        noteIds: freeze(noteIds)
      }
      const captured: ActionEvidenceInput = {
        get graph() {
          return state.graph
        },
        get value() {
          return state.value
        },
        get snapshotHash() {
          return state.snapshotHash
        },
        get stableIdentity() {
          return state.stableIdentity
        },
        get row() {
          return state.row
        },
        get noteIds() {
          return state.noteIds
        },
        assertCurrent() {
          if (getSqlite() !== connection) throw new Error('ACTION_INPUT_UNAVAILABLE')
          if (!historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: state.graph }), '', connection))
            throw new Error('ACTION_INPUT_UNAVAILABLE')
          const next = captureActionEvidence(id, conversationId)
          if (!next || next.snapshotHash !== state.snapshotHash) throw new Error('ACTION_INPUT_UNAVAILABLE')
        }
      }
      completionOwners.set(captured, () => {
        if (getSqlite() !== connection) throw new Error('ACTION_INPUT_UNAVAILABLE')
        if (!historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: state.graph }), '', connection))
          throw new Error('ACTION_INPUT_UNAVAILABLE')
        const next = captureActionEvidence(id, conversationId)
        if (
          !next ||
          next.value.status !== 'done' ||
          next.stableIdentity !== state.stableIdentity ||
          JSON.stringify(next.noteIds) !== JSON.stringify(state.noteIds)
        )
          throw new Error('ACTION_INPUT_UNAVAILABLE')
        state = {
          graph: mergeEvidenceDependencies(id, [state.graph, next.graph]),
          value: freeze(next.value),
          snapshotHash: next.snapshotHash,
          stableIdentity: next.stableIdentity,
          row: next.row,
          noteIds: next.noteIds
        }
      })
      return Object.freeze(captured)
    })()
  } catch {
    return null
  }
}

export interface ActionReadOptions {
  status?: ActionItem['status'] | 'all'
  dateRange?: { startAt: number; endAt: number }
  dateField?: 'createdAt' | 'doneAt' | 'dueAt'
  goalId?: string
  limit?: number
  offset?: number
  /** Main-only selection for today's overview; exclude future work before pagination. */
  dueThrough?: number
}
/** Authorization precedes pagination. Unknown candidates cannot consume the
 * caller's page or hide a later admitted action behind a global SQL limit. */
export function readAuthorizedActionInputs(input: ActionReadOptions, scope: ActionEvidenceScope = {}) {
  return getSqlite().transaction(() => {
    const { status = 'open', dateRange, dateField = 'createdAt', goalId, limit = 50, offset = 0, dueThrough } = input,
      conditions: SQL[] = [isNull(actions.deletedAt)]
    if (!Number.isInteger(limit) || limit < 1 || limit > 200 || !Number.isInteger(offset) || offset < 0 || offset > 100000)
      throw new Error('INVALID_ACTION_PAGE')
    if (status !== 'all') conditions.push(eq(actions.status, status))
    if (goalId) conditions.push(eq(actions.goalId, goalId))
    if (dueThrough !== undefined) conditions.push(sql`(${actions.dueAt} IS NULL OR ${actions.dueAt} <= ${dueThrough})`)
    if (dateRange) conditions.push(gte(actions[dateField], dateRange.startAt), lt(actions[dateField], dateRange.endAt))
    const admitted: ActionEvidenceInput[] = []
    let cursor = 0,
      omittedInputs = false
    while (admitted.length < offset + limit + 1) {
      const batch = getDb()
        .select()
        .from(actions)
        .where(and(...conditions))
        .orderBy(sql`${actions.dueAt} IS NULL`, actions.dueAt, desc(actions.createdAt), actions.id)
        .limit(200)
        .offset(cursor)
        .all()
      for (const value of batch) {
        const captured = captureActionEvidence(value.id, scope.conversationId ?? null)
        if (captured) admitted.push(captured)
        else omittedInputs = true
      }
      cursor += batch.length
      if (batch.length < 200) break
    }
    const selected = admitted.slice(offset, offset + limit)
    selected.forEach((captured) => scope.onEvidence?.(captured))
    if (omittedInputs) scope.onOmission?.()
    return {
      inputs: selected,
      hasMore: admitted.length > offset + limit,
      nextOffset: admitted.length > offset + limit ? offset + limit : null,
      omittedInputs
    }
  })()
}

export function admitActionEvidence(
  value: Pick<ActionItem, 'id' | 'title'> & Partial<ActionItem>,
  scope: ActionEvidenceScope = {}
): ActionEvidenceInput | null {
  const captured = captureActionEvidence(value.id, scope.conversationId ?? null)
  if (
    !captured ||
    Object.entries(value).some(
      ([key, expected]) => key in captured.value && JSON.stringify(captured.value[key as keyof ActionItem]) !== JSON.stringify(expected)
    )
  )
    return null
  scope.onEvidence?.(captured)
  return captured
}

/** A virtual deadline is another view of the action, with the same live owner. */
export function admitActionCalendarEvent(event: PlanEvent, scope: ActionEvidenceScope): boolean {
  if (event.link?.type !== 'action') return true
  if (admitActionEvidence({ id: event.link.id, title: event.title }, scope)) return true
  scope.onOmission?.()
  return false
}
