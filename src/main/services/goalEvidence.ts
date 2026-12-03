import { z } from 'zod'
import { eq } from 'drizzle-orm'
import { getDb, getSqlite } from '../db'
import { goals } from '../db/schema'
import { newId } from '../lib/ids'
import { payloadHash } from '../db/derivedPayloads'
import { EvidenceDependencyGraphSchema, type EvidenceDependencyGraph } from '@shared/ragCore'
import { currentRepresentationVault } from './ai/requestReader'
import { historyEvidenceDependenciesReadable, mergeEvidenceDependencies } from './ai/evidenceDependencies'

type GoalRow = typeof goals.$inferSelect
const RecordSchema = z.strictObject({
  version: z.literal('goal-evidence-v1'),
  vaultId: z.string().min(1),
  goalId: z.string().min(1),
  payloadHash: z.string().regex(/^[a-f0-9]{64}$/),
  graph: EvidenceDependencyGraphSchema,
  graphHash: z.string().regex(/^[a-f0-9]{64}$/)
})
const key = (id: string) => 'goal-evidence:' + id,
  hash = (value: unknown) => payloadHash(JSON.stringify(value))
function stored(row: GoalRow) {
  try {
    const raw = getSqlite().prepare('SELECT value FROM meta WHERE key=?').get(key(row.id)) as { value: string } | undefined,
      saved = RecordSchema.parse(JSON.parse(raw?.value ?? '{}'))
    return saved.goalId === row.id && saved.payloadHash === hash(row) && saved.graphHash === hash(saved.graph) ? saved : null
  } catch {
    return null
  }
}

/** Saves the actual authored/AI goal in its write transaction. Editing an old
 * or cross-vault record preserves unknown ancestry rather than certifying it. */
export function sealGoalEvidence(id: string, row: GoalRow, previous?: GoalRow, input?: EvidenceDependencyGraph): void {
  const opened = currentRepresentationVault()
  if (!opened.connection.inTransaction || row.id !== id) throw new Error('GOAL_EVIDENCE_TRANSACTION_REQUIRED')
  const prior = previous ? stored(previous) : null,
    graph = mergeEvidenceDependencies(newId(), [
      ...(previous ? [prior?.vaultId === opened.vaultId ? prior.graph : null] : []),
      ...(prior && prior.vaultId !== opened.vaultId ? [prior.graph] : []),
      ...(input ? [input] : [])
    ]),
    saved = RecordSchema.parse({
      version: 'goal-evidence-v1',
      vaultId: opened.vaultId,
      goalId: id,
      payloadHash: hash(row),
      graph,
      graphHash: hash(graph)
    })
  opened.connection
    .prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key(id), JSON.stringify(saved))
}

/** The authored row is independently bound; phases and progress need their
 * own input snapshots and cannot be certified from this direction alone. */
export function captureGoalEvidence(id: string) {
  try {
    const opened = currentRepresentationVault(),
      connection = opened.connection,
      actual = getDb().select().from(goals).where(eq(goals.id, id)).get()
    if (!actual || actual.deletedAt !== null || actual.status !== 'active') return null
    const saved = stored(actual)
    if (
      !saved ||
      saved.vaultId !== opened.vaultId ||
      !historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: saved.graph }), '', connection)
    )
      return null
    const snapshotHash = hash(saved)
    return {
      row: actual,
      graph: saved.graph,
      snapshotHash,
      assertCurrent(): void {
        if (getSqlite() !== connection) throw new Error('GOAL_INPUT_CHANGED')
        const current = captureGoalEvidence(id)
        if (!current || current.snapshotHash !== snapshotHash) throw new Error('GOAL_INPUT_CHANGED')
      }
    }
  } catch {
    return null
  }
}

/** Narrow metadata view used by inbox classification. */
export function captureGoalTitleEvidence(id: string) {
  const input = captureGoalEvidence(id)
  return input ? { ...input, value: { id, title: input.row.title } } : null
}
