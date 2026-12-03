import { z } from 'zod'
import { eq } from 'drizzle-orm'
import { getDb, getSqlite } from '../../db'
import { goalPhases } from '../../db/schema'
import { newId } from '../../lib/ids'
import { payloadHash } from '../../db/derivedPayloads'
import { EvidenceDependencyGraphSchema, type EvidenceDependencyGraph } from '@shared/ragCore'
import { currentRepresentationVault } from '../ai/requestReader'
import { historyEvidenceDependenciesReadable, mergeEvidenceDependencies } from '../ai/evidenceDependencies'
import { PlanGenerationSchema, type PlanGeneration } from './generation'

type Row = typeof goalPhases.$inferSelect
const hash = (value: unknown) => payloadHash(JSON.stringify(value)),
  key = (id: string) => 'phase-evidence:' + id,
  RecordSchema = z.strictObject({
    version: z.literal('phase-evidence-v1'),
    vaultId: z.string().min(1),
    phaseId: z.string().min(1),
    payloadHash: z.string().regex(/^[a-f0-9]{64}$/),
    graph: EvidenceDependencyGraphSchema,
    graphHash: z.string().regex(/^[a-f0-9]{64}$/),
    steps: z.array(PlanGenerationSchema).optional(),
    stepsHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional()
  })
function stored(row: Row) {
  try {
    const raw = getSqlite().prepare('SELECT value FROM meta WHERE key=?').get(key(row.id)) as { value: string } | undefined,
      saved = RecordSchema.parse(JSON.parse(raw?.value ?? '{}'))
    return saved.phaseId === row.id &&
      saved.payloadHash === hash(row) &&
      saved.graphHash === hash(saved.graph) &&
      (saved.steps === undefined ? saved.stepsHash === undefined : saved.stepsHash === hash(saved.steps))
      ? saved
      : null
  } catch {
    return null
  }
}
/** Main-owned write transaction only. Changing an old AI phase's origin to
 * user never removes an ancestor or authenticates missing historical input. */
export function sealPhaseEvidence(id: string, previous?: Row, input?: EvidenceDependencyGraph, generation?: PlanGeneration) {
  const opened = currentRepresentationVault(),
    row = getDb().select().from(goalPhases).where(eq(goalPhases.id, id)).get()
  if (!opened.connection.inTransaction || !row) throw new Error('PHASE_EVIDENCE_TRANSACTION_REQUIRED')
  const prior = previous ? stored(previous) : null,
    graph = mergeEvidenceDependencies(newId(), [
      ...(previous ? [prior?.vaultId === opened.vaultId ? prior.graph : null] : row.origin === 'ai' && !input ? [null] : []),
      ...(prior && prior.vaultId !== opened.vaultId ? [prior.graph] : []),
      ...(input ? [input] : [])
    ]),
    steps = [...new Map([...(prior?.steps ?? []), ...(generation ? [generation] : [])].map((step) => [step.id, step])).values()],
    saved = RecordSchema.parse({
      version: 'phase-evidence-v1',
      vaultId: opened.vaultId,
      phaseId: id,
      payloadHash: hash(row),
      graph,
      graphHash: hash(graph),
      steps,
      stepsHash: hash(steps)
    })
  opened.connection
    .prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key(id), JSON.stringify(saved))
}
export function capturePhaseEvidence(id: string) {
  try {
    const opened = currentRepresentationVault(),
      row = getDb().select().from(goalPhases).where(eq(goalPhases.id, id)).get(),
      saved = row ? stored(row) : null
    if (
      !row ||
      row.deletedAt !== null ||
      !saved ||
      saved.vaultId !== opened.vaultId ||
      !historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: saved.graph }), '', opened.connection)
    )
      return null
    const snapshotHash = hash(saved)
    return {
      row,
      graph: saved.graph,
      snapshotHash,
      assertCurrent(): void {
        if (getSqlite() !== opened.connection) throw new Error('PHASE_INPUT_CHANGED')
        const current = capturePhaseEvidence(id)
        if (!current || current.snapshotHash !== snapshotHash) throw new Error('PHASE_INPUT_CHANGED')
      }
    }
  } catch {
    return null
  }
}
