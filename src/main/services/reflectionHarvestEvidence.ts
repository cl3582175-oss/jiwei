import { z } from 'zod'
import type { ReflectionHarvest } from '@shared/types'
import { EvidenceDependencyGraphSchema, type EvidenceDependencyGraph } from '@shared/ragCore'
import type { OpenedRepresentationVault } from './ai/representationStore'
import { assertRegisteredKnowledgeConnection } from './knowledgeHealth/vault'
import { payloadHash } from '../db/derivedPayloads'
import { readOpenedNoteState } from './noteStoredState'
import { historyEvidenceDependenciesReadable, noteEvidenceDependencyGraphs } from './ai/evidenceDependencies'

const hash = (value: unknown) => payloadHash(JSON.stringify(value)),
  sha = z.string().regex(/^[a-f0-9]{64}$/),
  confidence = z.enum(['hypothesis', 'believed', 'verified']),
  InputSchema = z.strictObject({ system: z.string(), prompt: z.string() }),
  ProofSchema = z.strictObject({
    reviewId: z.string().min(1),
    reviewHash: sha,
    noteId: z.string().min(1),
    noteHash: sha,
    noteMetadataHash: sha,
    noteDependenciesHash: sha,
    insights: z.array(z.strictObject({ id: z.string().min(1), hash: sha })).max(40)
  }),
  ResultSchema = z.strictObject({
    insights: z.array(z.strictObject({ statement: z.string().max(500), confidence, evidence: z.string().max(500) })).max(5),
    revisions: z
      .array(
        z.strictObject({
          insightId: z.string().min(1),
          current: z.string().max(500),
          statement: z.string().max(500),
          confidence,
          reason: z.string().max(500)
        })
      )
      .max(5),
    actions: z.array(z.strictObject({ title: z.string().max(300), dueInDays: z.number().int().min(0).max(90).nullable() })).max(6)
  }),
  ReceiptSchema = z.strictObject({
    version: z.literal('reflection-harvest-v1'),
    id: z.uuid(),
    vaultId: z.string().min(1),
    reflectionId: z.string().min(1),
    createdAt: z.number().int(),
    proof: ProofSchema,
    input: InputSchema,
    inputHash: sha,
    result: ResultSchema,
    resultHash: sha,
    graph: EvidenceDependencyGraphSchema,
    graphHash: sha,
    applied: z.strictObject({ commitHash: sha, at: z.number().int() }).optional()
  })
type Receipt = z.infer<typeof ReceiptSchema>
export type HarvestProof = z.infer<typeof ProofSchema>
const key = (id: string) => 'reflection-harvest:' + id,
  latest = (id: string) => 'reflection-harvest-latest:' + id

/** Fingerprints the real owner/content, independently of temporary AI grants.
 * Explicit confirmation may keep a local result after revocation; its stored
 * dependency graph continues to prohibit later model reuse. */
export function captureHarvestProof(
  opened: OpenedRepresentationVault,
  reflectionId: string,
  noteId: string,
  insightIds: readonly string[]
): HarvestProof {
  assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
  const connection = opened.connection,
    review = connection.prepare('SELECT * FROM reviews WHERE id=? AND deleted_at IS NULL').get(reflectionId) as
      { note_id: string | null } | undefined,
    note = connection.prepare('SELECT id,title,kind,deleted_at FROM notes WHERE id=?').get(noteId) as
      { deleted_at: number | null } | undefined
  if (!review || review.note_id !== noteId || !note || note.deleted_at !== null) throw new Error('HARVEST_INPUT_UNAVAILABLE')
  return ProofSchema.parse({
    reviewId: reflectionId,
    reviewHash: hash(review),
    noteId,
    noteHash: payloadHash(readOpenedNoteState(connection, noteId)),
    noteMetadataHash: hash(note),
    noteDependenciesHash: hash(noteEvidenceDependencyGraphs(connection, noteId)),
    insights: insightIds.map((id) => {
      const row = connection.prepare('SELECT * FROM insights WHERE id=? AND deleted_at IS NULL').get(id)
      if (!row) throw new Error('HARVEST_INPUT_UNAVAILABLE')
      return { id, hash: hash(row) }
    })
  })
}
export function loadHarvestReceipt(opened: OpenedRepresentationVault, id: string, reflectionId: string): Receipt | null {
  try {
    assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
    const row = opened.connection.prepare('SELECT value FROM meta WHERE key=?').get(key(id)) as { value: string } | undefined,
      value = ReceiptSchema.parse(JSON.parse(row?.value ?? '{}'))
    return value.id === id &&
      value.vaultId === opened.vaultId &&
      value.reflectionId === reflectionId &&
      value.proof.reviewId === reflectionId &&
      value.graph.artifactRef === id &&
      value.inputHash === hash({ input: value.input, proof: value.proof }) &&
      value.resultHash === hash(value.result) &&
      value.graphHash === hash(value.graph)
      ? value
      : null
  } catch {
    return null
  }
}
export function cachedHarvest(
  opened: OpenedRepresentationVault,
  reflectionId: string,
  proof: HarvestProof,
  input: Receipt['input']
): ReflectionHarvest | null {
  const row = opened.connection.prepare('SELECT value FROM meta WHERE key=?').get(latest(reflectionId)) as { value: string } | undefined,
    saved = row ? loadHarvestReceipt(opened, row.value, reflectionId) : null
  return saved &&
    !saved.applied &&
    saved.inputHash === hash({ input: InputSchema.parse(input), proof: ProofSchema.parse(proof) }) &&
    historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: saved.graph }), '', opened.connection)
    ? { ...saved.result, harvestId: saved.id }
    : null
}
export function storeHarvestReceipt(
  opened: OpenedRepresentationVault,
  value: Omit<Receipt, 'version' | 'vaultId' | 'createdAt' | 'inputHash' | 'resultHash' | 'graphHash' | 'applied'>
): ReflectionHarvest {
  if (!opened.connection.inTransaction) throw new Error('HARVEST_RECEIPT_TRANSACTION_REQUIRED')
  assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
  const input = InputSchema.parse(value.input),
    proof = ProofSchema.parse(value.proof),
    result = ResultSchema.parse(value.result),
    graph = EvidenceDependencyGraphSchema.parse(value.graph),
    saved = ReceiptSchema.parse({
      ...value,
      input,
      proof,
      result,
      graph,
      version: 'reflection-harvest-v1',
      vaultId: opened.vaultId,
      createdAt: Date.now(),
      inputHash: hash({ input, proof }),
      resultHash: hash(result),
      graphHash: hash(graph)
    }),
    statement = opened.connection.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
  if (
    saved.id !== saved.graph.artifactRef ||
    saved.reflectionId !== saved.proof.reviewId ||
    opened.connection.prepare('SELECT 1 FROM meta WHERE key=?').get(key(saved.id))
  )
    throw new Error('HARVEST_RECEIPT_IDENTITY_MISMATCH')
  statement.run(key(saved.id), JSON.stringify(saved))
  statement.run(latest(saved.reflectionId), saved.id)
  return { ...saved.result, harvestId: saved.id }
}
export function prepareHarvestCommit(
  opened: OpenedRepresentationVault,
  reflectionId: string,
  id: string,
  commitHash: string
): { graph: EvidenceDependencyGraph; alreadyApplied: boolean; revisionIds: readonly string[] } {
  if (!opened.connection.inTransaction) throw new Error('HARVEST_RECEIPT_TRANSACTION_REQUIRED')
  const saved = loadHarvestReceipt(opened, id, reflectionId)
  if (!saved) throw new Error('HARVEST_RECEIPT_UNAVAILABLE')
  if (saved.applied) {
    if (saved.applied.commitHash !== commitHash) throw new Error('HARVEST_ALREADY_APPLIED')
    return { graph: saved.graph, alreadyApplied: true, revisionIds: saved.result.revisions.map((revision) => revision.insightId) }
  }
  const current = captureHarvestProof(
    opened,
    reflectionId,
    saved.proof.noteId,
    saved.proof.insights.map((insight) => insight.id)
  )
  if (hash(current) !== hash(saved.proof)) throw new Error('HARVEST_INPUT_CHANGED')
  return { graph: saved.graph, alreadyApplied: false, revisionIds: saved.result.revisions.map((revision) => revision.insightId) }
}
export function markHarvestApplied(opened: OpenedRepresentationVault, reflectionId: string, id: string, commitHash: string): void {
  if (!opened.connection.inTransaction) throw new Error('HARVEST_RECEIPT_TRANSACTION_REQUIRED')
  const saved = loadHarvestReceipt(opened, id, reflectionId)
  if (!saved || saved.applied) throw new Error('HARVEST_RECEIPT_UNAVAILABLE')
  opened.connection
    .prepare('UPDATE meta SET value=? WHERE key=?')
    .run(JSON.stringify({ ...saved, applied: { commitHash, at: Date.now() } }), key(id))
}
