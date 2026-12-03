import { z } from 'zod'
import { eq } from 'drizzle-orm'
import { getDb, getSqlite } from '../../db'
import { goalMilestones, icsFeeds, planEvents } from '../../db/schema'
import { payloadHash } from '../../db/derivedPayloads'
import { newId } from '../../lib/ids'
import { EvidenceDependencyGraphSchema, type EvidenceDependencyGraph } from '@shared/ragCore'
import { currentRepresentationVault } from '../ai/requestReader'
import { historyEvidenceDependenciesReadable, mergeEvidenceDependencies } from '../ai/evidenceDependencies'
import { PlanGenerationSchema, type PlanGeneration } from './generation'

const hash = (value: unknown) => payloadHash(JSON.stringify(value)),
  sha = z.string().regex(/^[a-f0-9]{64}$/),
  RecordSchema = z.strictObject({
    version: z.literal('plan-evidence-v1'),
    kind: z.enum(['event', 'milestone']),
    vaultId: z.string().min(1),
    entityId: z.string().min(1),
    payloadHash: sha,
    graph: EvidenceDependencyGraphSchema,
    graphHash: sha,
    steps: z.array(PlanGenerationSchema),
    stepsHash: sha,
    feedInputHash: sha.optional()
  })
type Kind = 'event' | 'milestone'
type Row = typeof planEvents.$inferSelect | typeof goalMilestones.$inferSelect
export type PlanEvidenceWrite = {
  graph?: EvidenceDependencyGraph
  generation?: PlanGeneration
  inputOrigin?: 'user' | 'ai' | 'unknown'
  feedInputHash?: string
}
const key = (kind: Kind, id: string) => `${kind}-evidence:${id}`
function row(kind: Kind, id: string): Row | undefined {
  return kind === 'event'
    ? getDb().select().from(planEvents).where(eq(planEvents.id, id)).get()
    : getDb().select().from(goalMilestones).where(eq(goalMilestones.id, id)).get()
}
function stored(kind: Kind, current: Row) {
  try {
    const raw = getSqlite().prepare('SELECT value FROM meta WHERE key=?').get(key(kind, current.id)) as { value: string } | undefined,
      saved = RecordSchema.parse(JSON.parse(raw?.value ?? '{}'))
    return saved.kind === kind &&
      saved.entityId === current.id &&
      saved.payloadHash === hash(current) &&
      saved.graphHash === hash(saved.graph) &&
      saved.stepsHash === hash(saved.steps)
      ? saved
      : null
  } catch {
    return null
  }
}
/** Actual owner write transaction. A local edit or relationship change cannot
 * relabel old generated/unknown bytes as a new authored original. */
function seal(kind: Kind, id: string, previous?: Row, input: PlanEvidenceWrite = {}) {
  const opened = currentRepresentationVault(),
    current = row(kind, id)
  if (!opened.connection.inTransaction || !current) throw new Error('PLAN_EVIDENCE_TRANSACTION_REQUIRED')
  const prior = previous ? stored(kind, previous) : null,
    graph = mergeEvidenceDependencies(newId(), [
      ...(previous ? [prior?.vaultId === opened.vaultId ? prior.graph : null] : input.inputOrigin === 'user' || input.graph ? [] : [null]),
      ...(prior && prior.vaultId !== opened.vaultId ? [prior.graph] : []),
      ...(input.graph ? [input.graph] : [])
    ]),
    steps = [
      ...new Map([...(prior?.steps ?? []), ...(input.generation ? [input.generation] : [])].map((step) => [step.id, step])).values()
    ],
    saved = RecordSchema.parse({
      version: 'plan-evidence-v1',
      kind,
      vaultId: opened.vaultId,
      entityId: id,
      payloadHash: hash(current),
      graph,
      graphHash: hash(graph),
      steps,
      stepsHash: hash(steps),
      ...((input.feedInputHash ?? prior?.feedInputHash) ? { feedInputHash: input.feedInputHash ?? prior?.feedInputHash } : {})
    })
  opened.connection
    .prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key(kind, id), JSON.stringify(saved))
}
export const sealEventEvidence = (id: string, previous?: typeof planEvents.$inferSelect, input?: PlanEvidenceWrite) =>
  seal('event', id, previous, input)
export const sealMilestoneEvidence = (id: string, previous?: typeof goalMilestones.$inferSelect, input?: PlanEvidenceWrite) =>
  seal('milestone', id, previous, input)

/** Local hard constraints must still apply when their AI inputs are unknown or
 * restricted. Keeping that graph is provenance, never permission to send it. */
export function planDependenciesForLocalUse(kind: Kind, id: string): EvidenceDependencyGraph {
  const current = row(kind, id),
    saved = current ? stored(kind, current) : null
  return mergeEvidenceDependencies(newId(), [saved?.vaultId === currentRepresentationVault().vaultId ? saved.graph : null])
}
function capture(kind: Kind, id: string) {
  try {
    const opened = currentRepresentationVault(),
      current = row(kind, id),
      saved = current ? stored(kind, current) : null
    if (
      !current ||
      current.deletedAt !== null ||
      !saved ||
      saved.vaultId !== opened.vaultId ||
      !historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: saved.graph }), '', opened.connection)
    )
      return null
    const feed =
      kind === 'event' && 'feedId' in current && current.feedId
        ? getDb().select().from(icsFeeds).where(eq(icsFeeds.id, current.feedId)).get()
        : null
    if (
      'origin' in current &&
      current.origin === 'ics' &&
      (!feed || feed.deletedAt !== null || !feed.enabled || saved.feedInputHash !== payloadHash(feed.url))
    )
      return null
    const snapshotHash = hash([saved, feed ? [feed.id, feed.url, feed.enabled, feed.deletedAt] : null])
    return {
      row: current,
      graph: saved.graph,
      snapshotHash,
      assertCurrent(): void {
        if (getSqlite() !== opened.connection) throw new Error('PLAN_INPUT_CHANGED')
        const actual = capture(kind, id)
        if (!actual || actual.snapshotHash !== snapshotHash) throw new Error('PLAN_INPUT_CHANGED')
      }
    }
  } catch {
    return null
  }
}
export const captureEventEvidence = (id: string) => capture('event', id)
export const captureMilestoneEvidence = (id: string) => capture('milestone', id)
