import { z } from 'zod'
import { eq } from 'drizzle-orm'
import { getDb, getSqlite } from '../db'
import { mistakes } from '../db/schema'
import { payloadHash } from '../db/derivedPayloads'
import { newId } from '../lib/ids'
import { EvidenceDependencyGraphSchema, type EvidenceDependencyGraph } from '@shared/ragCore'
import { currentRepresentationVault } from './ai/requestReader'
import { historyEvidenceDependenciesReadable, mergeEvidenceDependencies } from './ai/evidenceDependencies'

type Row = typeof mistakes.$inferSelect
const hash = (value: unknown) => payloadHash(JSON.stringify(value)),
  sha = z.string().regex(/^[a-f0-9]{64}$/),
  StepSchema = z.strictObject({
    id: z.uuidv7(),
    kind: z.enum(['split', 'solve', 'diagnose', 'variant', 'independent']),
    inputHash: sha,
    outputHash: sha,
    parents: z.array(z.uuidv7())
  }),
  RecordSchema = z.strictObject({
    version: z.literal('mistake-evidence-v1'),
    vaultId: z.string().min(1),
    mistakeId: z.string().min(1),
    payloadHash: sha,
    originalTextHash: sha,
    graph: EvidenceDependencyGraphSchema,
    graphHash: sha,
    steps: z.array(StepSchema),
    stepsHash: sha
  }),
  key = (id: string) => 'mistake-evidence:' + id,
  row = (id: string) => getDb().select().from(mistakes).where(eq(mistakes.id, id)).get(),
  payload = (value: Row) => [
    value.id,
    value.sourceKind,
    value.sourceRef,
    value.assetId,
    value.cropAssetId,
    value.question,
    value.myAnswer,
    value.correctAnswer,
    value.solution,
    value.answerOrigin,
    value.verified,
    value.cause,
    value.causeReason,
    value.concepts,
    value.subject
  ]
export { StepSchema as MistakeGenerationStepSchema }
export type MistakeGenerationStep = z.infer<typeof StepSchema>
export type MistakeEvidenceWrite = {
  /** Only new, main-owned manual originals use this; edits preserve ancestry. */
  inputOrigin?: 'user' | 'ai' | 'unknown'
  graph?: EvidenceDependencyGraph
  steps?: MistakeGenerationStep[]
}
function stored(value: Row) {
  try {
    const raw = getSqlite().prepare('SELECT value FROM meta WHERE key=?').get(key(value.id)) as { value: string } | undefined,
      saved = RecordSchema.parse(JSON.parse(raw?.value ?? '{}'))
    return saved.mistakeId === value.id &&
      saved.payloadHash === hash(payload(value)) &&
      saved.graphHash === hash(saved.graph) &&
      saved.stepsHash === hash(saved.steps)
      ? saved
      : null
  } catch {
    return null
  }
}
/** Original row and provenance share the same write transaction. Operational
 * flags/landing positions do not relabel the original or its AI descendants. */
export function sealMistakeEvidence(id: string, input: MistakeEvidenceWrite = {}, previous?: Row): void {
  const opened = currentRepresentationVault(),
    current = row(id)
  if (!opened.connection.inTransaction || !current) throw new Error('MISTAKE_EVIDENCE_TRANSACTION_REQUIRED')
  const prior = previous ? stored(previous) : null,
    graph = mergeEvidenceDependencies(newId(), [
      ...(previous ? [prior?.vaultId === opened.vaultId ? prior.graph : null] : input.inputOrigin === 'user' || input.graph ? [] : [null]),
      ...(prior && prior.vaultId !== opened.vaultId ? [prior.graph] : []),
      ...(input.graph ? [input.graph] : [])
    ]),
    steps = [...new Map([...(prior?.steps ?? []), ...(input.steps ?? [])].map((step) => [step.id, step])).values()],
    saved = RecordSchema.parse({
      version: 'mistake-evidence-v1',
      vaultId: opened.vaultId,
      mistakeId: id,
      payloadHash: hash(payload(current)),
      originalTextHash: prior?.originalTextHash ?? payloadHash(current.question.trim()),
      graph,
      graphHash: hash(graph),
      steps,
      stepsHash: hash(steps)
    })
  opened.connection
    .prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key(id), JSON.stringify(saved))
}
/** Preserves unknown/restricted provenance for an explicit local confirmation;
 * this does not authorize a subsequent model read. */
export function mistakeDependenciesForLocalSave(id: string): EvidenceDependencyGraph {
  const current = row(id),
    saved = current ? stored(current) : null
  return mergeEvidenceDependencies(newId(), [saved?.vaultId === currentRepresentationVault().vaultId ? saved.graph : null])
}
export function assertMistakeQueuedInput(id: string, text: string): void {
  const current = row(id),
    saved = current ? stored(current) : null
  if (!saved || saved.vaultId !== currentRepresentationVault().vaultId || saved.originalTextHash !== payloadHash(text.trim()))
    throw new Error('MISTAKE_INPUT_CHANGED')
}
/** Receipt binding only. The privacy owner also verifies source/landing policy. */
export function captureStoredMistakeEvidence(id: string) {
  try {
    const opened = currentRepresentationVault(),
      current = row(id),
      saved = current ? stored(current) : null
    if (
      !current ||
      current.deletedAt !== null ||
      !saved ||
      saved.vaultId !== opened.vaultId ||
      !historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: saved.graph }), '', opened.connection)
    )
      return null
    const snapshotHash = hash([saved, current])
    return {
      row: current,
      graph: saved.graph,
      snapshotHash,
      assertCurrent(): void {
        if (getSqlite() !== opened.connection) throw new Error('MISTAKE_INPUT_CHANGED')
        const actual = captureStoredMistakeEvidence(id)
        if (!actual || actual.snapshotHash !== snapshotHash) throw new Error('MISTAKE_INPUT_CHANGED')
      }
    }
  } catch {
    return null
  }
}
export function mistakeGenerationStep(
  kind: MistakeGenerationStep['kind'],
  input: unknown,
  output: unknown,
  parents: EvidenceDependencyGraph[]
) {
  const step = StepSchema.parse({
    id: newId(),
    kind,
    inputHash: hash(input),
    outputHash: hash(output),
    parents: parents.map((graph) => graph.artifactRef)
  })
  return { step, graph: mergeEvidenceDependencies(step.id, parents) }
}
