import { z } from 'zod'
import { eq } from 'drizzle-orm'
import { getDb, getSqlite } from '../../db'
import { feedItems, discoverFeedback } from '../../db/schema'
import { newId } from '../../lib/ids'
import { payloadHash } from '../../db/derivedPayloads'
import { EvidenceDependencyGraphSchema, type EvidenceDependencyGraph } from '@shared/ragCore'
import { currentRepresentationVault } from '../ai/requestReader'
import { historyEvidenceDependenciesReadable, mergeEvidenceDependencies } from '../ai/evidenceDependencies'

type Row = typeof feedItems.$inferSelect
const sha = z.string().regex(/^[a-f0-9]{64}$/)
export const DiscoveryGenerationSchema = z.strictObject({
  id: z.uuidv7(),
  purpose: z.string(),
  model: z.string(),
  systemHash: sha,
  promptHash: sha,
  resultHash: sha,
  parents: z.array(z.uuidv7())
})
const RecordSchema = z.strictObject({
    version: z.literal('discover-item-evidence-v1'),
    vaultId: z.string().min(1),
    itemId: z.string().min(1),
    payloadHash: sha,
    graph: EvidenceDependencyGraphSchema,
    graphHash: sha,
    steps: z.array(DiscoveryGenerationSchema),
    stepsHash: sha,
    contextSignature: sha.optional(),
    candidateInputs: z.array(z.strictObject({ id: z.string().min(1), snapshotHash: sha })).optional()
  }),
  key = (id: string) => 'discover-item-evidence:' + id,
  hash = (value: unknown) => payloadHash(JSON.stringify(value)),
  row = (id: string) => getDb().select().from(feedItems).where(eq(feedItems.id, id)).get(),
  payload = (r: Row) => [
    r.id,
    r.url,
    r.feedId,
    r.title,
    r.summary,
    r.author,
    r.publishedAt,
    r.audioUrl,
    r.pdfUrl,
    r.origin,
    r.score,
    r.reason,
    r.gap,
    r.minutes,
    r.related,
    r.remedyId
  ]
export type DiscoveryGeneration = z.infer<typeof DiscoveryGenerationSchema>
export type PickEvidenceWrite = {
  graph: EvidenceDependencyGraph
  generation?: DiscoveryGeneration
  generations?: DiscoveryGeneration[]
  contextSignature?: string
  candidateInputs?: { id: string; snapshotHash: string }[]
}
function stored(r: Row) {
  const raw = getSqlite().prepare('SELECT value FROM meta WHERE key=?').get(key(r.id)) as { value: string } | undefined
  if (!raw) return null
  try {
    const saved = RecordSchema.parse(JSON.parse(raw.value))
    return {
      saved,
      valid:
        saved.itemId === r.id &&
        saved.payloadHash === hash(payload(r)) &&
        saved.graphHash === hash(saved.graph) &&
        saved.stepsHash === hash(saved.steps)
    }
  } catch {
    return { saved: null, valid: false }
  }
}
function previousGraph(r: Row): EvidenceDependencyGraph | null | undefined {
  const prior = stored(r)
  if (!prior) return r.score || r.remedyId ? null : undefined
  return prior.valid && prior.saved?.vaultId === currentRepresentationVault().vaultId
    ? prior.saved.graph
    : mergeEvidenceDependencies(newId(), [prior.saved?.graph ?? null, null])
}
/** Actual producer transaction; operational status changes never create a new
 * original. Recommending the same URL again retains prior generated ancestry. */
export function sealPickEvidence(id: string, previous: Row, input?: PickEvidenceWrite): EvidenceDependencyGraph {
  const opened = currentRepresentationVault(),
    current = row(id)
  if (!opened.connection.inTransaction || !current || previous.id !== id) throw new Error('DISCOVERY_EVIDENCE_TRANSACTION_REQUIRED')
  const inherited = previousGraph(previous),
    prior = stored(previous),
    graph =
      !input && prior?.valid && prior.saved?.vaultId === opened.vaultId && hash(payload(previous)) === hash(payload(current))
        ? prior.saved.graph
        : mergeEvidenceDependencies(newId(), [...(inherited !== undefined ? [inherited] : []), input?.graph ?? null]),
    steps = [
      ...new Map(
        [...(prior?.saved?.steps ?? []), ...(input?.generations ?? []), ...(input?.generation ? [input.generation] : [])].map((step) => [
          step.id,
          step
        ])
      ).values()
    ],
    saved = RecordSchema.parse({
      version: 'discover-item-evidence-v1',
      vaultId: opened.vaultId,
      itemId: id,
      payloadHash: hash(payload(current)),
      graph,
      graphHash: hash(graph),
      steps,
      stepsHash: hash(steps),
      ...((input ? input.contextSignature : prior?.saved?.contextSignature)
        ? { contextSignature: input ? input.contextSignature : prior?.saved?.contextSignature }
        : {}),
      ...((input ? input.candidateInputs : prior?.saved?.candidateInputs)
        ? { candidateInputs: input ? input.candidateInputs : prior?.saved?.candidateInputs }
        : {})
    })
  opened.connection
    .prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key(id), JSON.stringify(saved))
  return graph
}

/** A complete new daily score replaces all prior generated score/reason/gap
 * bytes. It consumes independently captured candidate inputs; raw candidate,
 * feedback and earlier inbox receipts retain their own historical ancestry. */
export function sealGeneratedPickEvidence(
  id: string,
  input: PickEvidenceWrite & {
    generations: DiscoveryGeneration[]
    contextSignature: string
    candidateInputs: { id: string; snapshotHash: string }[]
  }
) {
  const opened = currentRepresentationVault(),
    current = row(id)
  if (!opened.connection.inTransaction || !current || !input.generations.length || !input.candidateInputs.length)
    throw new Error('DISCOVERY_EVIDENCE_TRANSACTION_REQUIRED')
  const graph = mergeEvidenceDependencies(newId(), [input.graph]),
    steps = [...new Map(input.generations.map((step) => [step.id, step])).values()],
    saved = RecordSchema.parse({
      version: 'discover-item-evidence-v1',
      vaultId: opened.vaultId,
      itemId: id,
      payloadHash: hash(payload(current)),
      graph,
      graphHash: hash(graph),
      steps,
      stepsHash: hash(steps),
      contextSignature: input.contextSignature,
      candidateInputs: input.candidateInputs
    })
  opened.connection
    .prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key(id), JSON.stringify(saved))
}
/** Explicit local copying keeps unavailable/legacy provenance; it grants no AI
 * read. This also prevents an edited or refiled pick from laundering ancestry. */
export function pickDependenciesForLocalSave(id: string): EvidenceDependencyGraph {
  const r = row(id),
    prior = r ? stored(r) : null
  return mergeEvidenceDependencies(newId(), [
    prior?.valid && prior.saved?.vaultId === currentRepresentationVault().vaultId
      ? prior.saved.graph
      : mergeEvidenceDependencies(newId(), [prior?.saved?.graph ?? null, null])
  ])
}
export function capturePickEvidence(id: string) {
  try {
    const opened = currentRepresentationVault(),
      current = row(id),
      prior = current ? stored(current) : null
    if (
      !current ||
      current.deletedAt !== null ||
      !prior?.valid ||
      !prior.saved ||
      prior.saved.vaultId !== opened.vaultId ||
      !historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: prior.saved.graph }), '', opened.connection)
    )
      return null
    const snapshotHash = hash(prior.saved)
    return {
      graph: prior.saved.graph,
      steps: prior.saved.steps,
      contextSignature: prior.saved.contextSignature,
      candidateInputs: prior.saved.candidateInputs,
      snapshotHash,
      assertCurrent(): void {
        if (getSqlite() !== opened.connection) throw new Error('DISCOVERY_INPUT_CHANGED')
        const next = capturePickEvidence(id)
        if (!next || next.snapshotHash !== snapshotHash) throw new Error('DISCOVERY_INPUT_CHANGED')
      }
    }
  } catch {
    return null
  }
}

const FeedbackSchema = z.strictObject({
    version: z.literal('discover-feedback-evidence-v1'),
    vaultId: z.string().min(1),
    feedbackId: z.string().min(1),
    payloadHash: sha,
    graph: EvidenceDependencyGraphSchema,
    graphHash: sha
  }),
  feedbackKey = (id: string) => 'discover-feedback-evidence:' + id
export function sealFeedbackEvidence(id: string, input: EvidenceDependencyGraph) {
  const opened = currentRepresentationVault(),
    row = getDb().select().from(discoverFeedback).where(eq(discoverFeedback.id, id)).get()
  if (!opened.connection.inTransaction || !row) throw new Error('DISCOVERY_FEEDBACK_TRANSACTION_REQUIRED')
  const graph = mergeEvidenceDependencies(newId(), [input]),
    saved = FeedbackSchema.parse({
      version: 'discover-feedback-evidence-v1',
      vaultId: opened.vaultId,
      feedbackId: id,
      payloadHash: hash(row),
      graph,
      graphHash: hash(graph)
    })
  opened.connection
    .prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(feedbackKey(id), JSON.stringify(saved))
}
export function captureFeedbackEvidence(id: string) {
  try {
    const opened = currentRepresentationVault(),
      row = getDb().select().from(discoverFeedback).where(eq(discoverFeedback.id, id)).get(),
      raw = opened.connection.prepare('SELECT value FROM meta WHERE key=?').get(feedbackKey(id)) as { value: string } | undefined,
      saved = FeedbackSchema.parse(JSON.parse(raw?.value ?? '{}')),
      item = row ? getDb().select().from(feedItems).where(eq(feedItems.id, row.itemId)).get() : null
    if (
      !row ||
      !item ||
      item.deletedAt !== null ||
      saved.vaultId !== opened.vaultId ||
      saved.feedbackId !== id ||
      saved.payloadHash !== hash(row) ||
      saved.graphHash !== hash(saved.graph) ||
      !historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: saved.graph }), '', opened.connection)
    )
      return null
    const snapshotHash = hash(saved)
    return {
      row,
      graph: saved.graph,
      snapshotHash,
      assertCurrent(): void {
        if (getSqlite() !== opened.connection) throw new Error('DISCOVERY_FEEDBACK_CHANGED')
        const current = captureFeedbackEvidence(id)
        if (!current || current.snapshotHash !== snapshotHash) throw new Error('DISCOVERY_FEEDBACK_CHANGED')
      }
    }
  } catch {
    return null
  }
}
