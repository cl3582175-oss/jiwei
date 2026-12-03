import { z } from 'zod'
import { eq } from 'drizzle-orm'
import { getDb, getSqlite } from '../../db'
import { aiTasks, aiTaskRuns } from '../../db/schema'
import { payloadHash } from '../../db/derivedPayloads'
import { newId } from '../../lib/ids'
import { EvidenceDependencyGraphSchema, type EvidenceDependencyGraph } from '@shared/ragCore'
import { currentRepresentationVault } from '../ai/requestReader'
import { historyEvidenceDependenciesReadable, mergeEvidenceDependencies } from '../ai/evidenceDependencies'

type Configuration = typeof aiTasks.$inferSelect
const hash = (value: unknown) => payloadHash(JSON.stringify(value)),
  key = (kind: 'configuration' | 'run', id: string) => `task-${kind}-evidence:${id}`,
  RecordSchema = z.strictObject({
    version: z.literal('task-evidence-v1'),
    vaultId: z.string().min(1),
    kind: z.enum(['configuration', 'run']),
    id: z.string().min(1),
    payloadHash: z.string().regex(/^[a-f0-9]{64}$/),
    graph: EvidenceDependencyGraphSchema,
    graphHash: z.string().regex(/^[a-f0-9]{64}$/)
  })
const configurationPayload = (row: Configuration) => [
  row.id,
  row.name,
  row.instruction,
  row.trigger,
  row.tools,
  row.outputs,
  row.budgetPerRun,
  row.recipe,
  row.pluginId
]
/** Operational scheduling fields do not change the authored request owner. */
export function taskConfigurationHash(id: string): string {
  const row = getDb().select().from(aiTasks).where(eq(aiTasks.id, id)).get()
  if (!row || row.deletedAt !== null) throw new Error('TASK_CONFIGURATION_UNAVAILABLE')
  return hash(configurationPayload(row))
}
function read(kind: 'configuration' | 'run', id: string, payload: unknown) {
  try {
    const raw = getSqlite().prepare('SELECT value FROM meta WHERE key=?').get(key(kind, id)) as { value: string } | undefined,
      saved = RecordSchema.parse(JSON.parse(raw?.value ?? '{}'))
    return saved.id === id && saved.kind === kind && saved.payloadHash === hash(payload) && saved.graphHash === hash(saved.graph)
      ? saved
      : null
  } catch {
    return null
  }
}
function write(kind: 'configuration' | 'run', id: string, payload: unknown, graph: EvidenceDependencyGraph) {
  const opened = currentRepresentationVault()
  if (!opened.connection.inTransaction) throw new Error('TASK_EVIDENCE_TRANSACTION_REQUIRED')
  const saved = RecordSchema.parse({
    version: 'task-evidence-v1',
    kind,
    id,
    vaultId: opened.vaultId,
    payloadHash: hash(payload),
    graph,
    graphHash: hash(graph)
  })
  opened.connection
    .prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key(kind, id), JSON.stringify(saved))
}
/** Scheduling timestamps do not relabel configuration. Authored edits preserve
 * every earlier AI ancestor; legacy and cross-vault text remain unknown. */
export function sealTaskConfigurationEvidence(id: string, previous?: Configuration, input?: EvidenceDependencyGraph) {
  const opened = currentRepresentationVault(),
    current = getDb().select().from(aiTasks).where(eq(aiTasks.id, id)).get()
  if (!current) throw new Error('TASK_CONFIGURATION_UNAVAILABLE')
  const prior = previous ? read('configuration', id, configurationPayload(previous)) : null,
    graph = mergeEvidenceDependencies(newId(), [
      ...(previous ? [prior?.vaultId === opened.vaultId ? prior.graph : null] : []),
      ...(prior && prior.vaultId !== opened.vaultId ? [prior.graph] : []),
      ...(input ? [input] : [])
    ])
  write('configuration', id, configurationPayload(current), graph)
}
export function taskConfigurationDependencies(id: string) {
  const row = getDb().select().from(aiTasks).where(eq(aiTasks.id, id)).get(),
    saved = row ? read('configuration', id, configurationPayload(row)) : null
  return mergeEvidenceDependencies(newId(), [saved?.vaultId === currentRepresentationVault().vaultId ? saved.graph : null])
}
export function sealTaskRunEvidence(id: string, input: EvidenceDependencyGraph | null) {
  const row = getDb().select().from(aiTaskRuns).where(eq(aiTaskRuns.id, id)).get()
  if (!row || row.status === 'running') throw new Error('TASK_RUN_OUTPUT_UNAVAILABLE')
  write('run', id, row, mergeEvidenceDependencies(id, [input]))
}
export function captureTaskRunEvidence(id: string) {
  try {
    const opened = currentRepresentationVault(),
      connection = opened.connection,
      row = getDb().select().from(aiTaskRuns).where(eq(aiTaskRuns.id, id)).get(),
      saved = row ? read('run', id, row) : null,
      owner = row ? getDb().select().from(aiTasks).where(eq(aiTasks.id, row.taskId)).get() : null
    if (
      !row ||
      row.status !== 'ok' ||
      !owner ||
      owner.deletedAt !== null ||
      !saved ||
      saved.vaultId !== opened.vaultId ||
      !historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: saved.graph }), '', connection)
    )
      return null
    const graph = mergeEvidenceDependencies(newId(), [saved.graph, taskConfigurationDependencies(owner.id)]),
      snapshotHash = hash([saved, configurationPayload(owner)])
    if (!historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: graph }), '', connection)) return null
    return {
      graph,
      snapshotHash,
      assertCurrent(): void {
        if (getSqlite() !== connection) throw new Error('TASK_RESULT_INPUT_CHANGED')
        const actual = captureTaskRunEvidence(id)
        if (!actual || actual.snapshotHash !== snapshotHash) throw new Error('TASK_RESULT_INPUT_CHANGED')
      }
    }
  } catch {
    return null
  }
}
