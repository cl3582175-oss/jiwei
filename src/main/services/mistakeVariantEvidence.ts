import { z } from 'zod'
import { eq } from 'drizzle-orm'
import { getDb, getSqlite } from '../db'
import { mistakeVariants } from '../db/schema'
import { payloadHash } from '../db/derivedPayloads'
import { newId } from '../lib/ids'
import { EvidenceDependencyGraphSchema, type EvidenceDependencyGraph } from '@shared/ragCore'
import { MistakeGenerationStepSchema, type MistakeGenerationStep } from './mistakeEvidence'
import { captureMistakeEvidence } from './mistakesPrivacy'
import { currentRepresentationVault } from './ai/requestReader'
import { historyEvidenceDependenciesReadable, mergeEvidenceDependencies } from './ai/evidenceDependencies'

type Row = typeof mistakeVariants.$inferSelect
const hash = (value: unknown) => payloadHash(JSON.stringify(value)),
  sha = z.string().regex(/^[a-f0-9]{64}$/),
  RecordSchema = z.strictObject({
    version: z.literal('mistake-variant-evidence-v1'),
    vaultId: z.string().min(1),
    mistakeId: z.string().min(1),
    variantId: z.string().min(1),
    payloadHash: sha,
    graph: EvidenceDependencyGraphSchema,
    graphHash: sha,
    steps: z.array(MistakeGenerationStepSchema).min(1).max(2),
    stepsHash: sha
  }),
  key = (id: string) => 'mistake-variant-evidence:' + id,
  row = (id: string) => getDb().select().from(mistakeVariants).where(eq(mistakeVariants.id, id)).get(),
  payload = (value: Row) => [value.id, value.mistakeId, value.question, value.answer, value.solution, value.model, value.createdAt]

/** Only the generating main-process transaction can bind a new candidate and
 * its actual independent validation to the resulting pool row. Local flags and
 * practice consumption never re-certify old or externally changed content. */
export function sealMistakeVariantEvidence(id: string, graph: EvidenceDependencyGraph, steps: MistakeGenerationStep[]): void {
  const opened = currentRepresentationVault(),
    current = row(id)
  if (!opened.connection.inTransaction || !current) throw new Error('MISTAKE_VARIANT_TRANSACTION_REQUIRED')
  const saved = RecordSchema.parse({
    version: 'mistake-variant-evidence-v1',
    vaultId: opened.vaultId,
    mistakeId: current.mistakeId,
    variantId: id,
    payloadHash: hash(payload(current)),
    graph,
    graphHash: hash(graph),
    steps,
    stepsHash: hash(steps)
  })
  opened.connection.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run(key(id), JSON.stringify(saved))
}

/** Model admission includes both this historical generation and its current
 * owning question/notebook policy. It grants no writer or original-source read. */
export function captureMistakeVariantEvidence(mistakeId: string, id: string) {
  try {
    const opened = currentRepresentationVault(),
      current = row(id),
      raw = opened.connection.prepare('SELECT value FROM meta WHERE key=?').get(key(id)) as { value: string } | undefined,
      saved = RecordSchema.parse(JSON.parse(raw?.value ?? '{}')),
      mistake = captureMistakeEvidence(mistakeId)
    if (
      !current ||
      current.mistakeId !== mistakeId ||
      !mistake ||
      saved.vaultId !== opened.vaultId ||
      saved.mistakeId !== mistakeId ||
      saved.variantId !== id ||
      saved.payloadHash !== hash(payload(current)) ||
      saved.graphHash !== hash(saved.graph) ||
      saved.stepsHash !== hash(saved.steps) ||
      !historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: saved.graph }), '', opened.connection)
    )
      return null
    const snapshotHash = hash([saved, current, mistake.snapshotHash]),
      graph = mergeEvidenceDependencies(newId(), [saved.graph, mistake.graph])
    return {
      value: current,
      graph,
      snapshotHash,
      assertCurrent(): void {
        if (getSqlite() !== opened.connection) throw new Error('MISTAKE_VARIANT_INPUT_CHANGED')
        const actual = captureMistakeVariantEvidence(mistakeId, id)
        if (!actual || actual.snapshotHash !== snapshotHash) throw new Error('MISTAKE_VARIANT_INPUT_CHANGED')
      }
    }
  } catch {
    return null
  }
}
