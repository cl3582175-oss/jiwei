import { z } from 'zod'
import { and, desc, eq, isNull } from 'drizzle-orm'
import type { Insight } from '@shared/types'
import { EvidenceDependencyGraphSchema, type EvidenceDependencyGraph } from '@shared/ragCore'
import { getDb, getSqlite } from '../db'
import { insights, links, reviews } from '../db/schema'
import { payloadHash } from '../db/derivedPayloads'
import { currentRepresentationVault } from './ai/requestReader'
import { assertRegisteredKnowledgeConnection } from './knowledgeHealth/vault'
import { derivedOriginRecord, publicLensOrigin } from './localDerivedOrigin'
import { canUseNote } from './notePrivacy'
import { freeze } from './ai/representationEncoding'
import {
  captureRootMetadataDependencies,
  graphEvidenceRoots,
  historyEvidenceDependenciesReadable,
  mergeEvidenceDependencies
} from './ai/evidenceDependencies'

type Row = typeof insights.$inferSelect
const RecordSchema = z.strictObject({
  version: z.literal('insight-evidence-v1'),
  vaultId: z.string().min(1),
  payloadHash: z.string().regex(/^[a-f0-9]{64}$/),
  graph: EvidenceDependencyGraphSchema
})
const payload = (row: Row) => ({ ...row, origin: publicLensOrigin(row.origin) })
function record(row: Row) {
  try {
    const value = RecordSchema.parse(derivedOriginRecord(row.origin).evidence)
    return value.graph.artifactRef === row.id && value.payloadHash === payloadHash(JSON.stringify(payload(row))) ? value : null
  } catch {
    return null
  }
}
/** Actual insight/versions and evidence share the producer's write transaction.
 * Revisions retain every previous ancestor; editing cannot reclassify legacy data. */
export function sealInsightEvidence(id: string, input?: EvidenceDependencyGraph, previous?: Row): void {
  const connection = getSqlite(),
    opened = currentRepresentationVault()
  if (!connection.inTransaction || opened.connection !== connection) throw new Error('INSIGHT_EVIDENCE_TRANSACTION_REQUIRED')
  const row = getDb().select().from(insights).where(eq(insights.id, id)).get()
  if (!row) throw new Error('INSIGHT_OUTPUT_UNAVAILABLE')
  if (!z.uuidv7().safeParse(id).success) return
  const prior = previous ? record(previous) : null,
    parents = [
      ...(previous
        ? [prior?.vaultId === opened.vaultId ? prior.graph : null, ...(prior && prior.vaultId !== opened.vaultId ? [prior.graph] : [])]
        : []),
      ...(input ? [input] : []),
      ...(!previous && !input ? [null] : [])
    ],
    graph = mergeEvidenceDependencies(id, parents),
    saved = RecordSchema.parse({
      version: 'insight-evidence-v1',
      vaultId: opened.vaultId,
      payloadHash: payloadHash(JSON.stringify(payload(row))),
      graph
    })
  connection
    .prepare('UPDATE insights SET origin=? WHERE id=?')
    .run(JSON.stringify({ ...derivedOriginRecord(row.origin), evidence: saved }), id)
}
export interface InsightEvidenceInput {
  readonly graph: EvidenceDependencyGraph
  readonly value: Insight
  readonly snapshotHash: string
  assertCurrent(): void
}
export function captureInsightEvidence(id: string): InsightEvidenceInput | null {
  try {
    const opened = currentRepresentationVault(),
      connection = opened.connection
    return connection.transaction(() => {
      const row = getDb().select().from(insights).where(eq(insights.id, id)).get(),
        saved = row ? record(row) : null
      if (
        !row ||
        row.deletedAt !== null ||
        !saved ||
        saved.vaultId !== opened.vaultId ||
        !historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: saved.graph }), '', connection)
      )
        return null
      const origin = publicLensOrigin(row.origin)
      if (
        origin &&
        !graphEvidenceRoots(saved.graph).some(
          (root) => root.vaultId === opened.vaultId && root.entityType === 'source' && root.entityId === origin.sourceId
        )
      )
        return null
      const noteIds = [
        ...new Set([
          ...getDb()
            .select({ id: links.toId })
            .from(links)
            .where(and(eq(links.fromType, 'insight'), eq(links.fromId, id), eq(links.toType, 'note'), isNull(links.deletedAt)))
            .all()
            .map((item) => item.id),
          ...(row.reviewId
            ? getDb()
                .select({ id: reviews.noteId })
                .from(reviews)
                .where(and(eq(reviews.id, row.reviewId), isNull(reviews.deletedAt)))
                .all()
                .flatMap((item) => (item.id ? [item.id] : []))
            : [])
        ])
      ].sort()
      if (row.reviewId && !connection.prepare('SELECT 1 FROM reviews WHERE id=? AND deleted_at IS NULL').get(row.reviewId)) return null
      if (noteIds.some((noteId) => !canUseNote(noteId, null, connection))) return null
      const graph = mergeEvidenceDependencies(id, [
        saved.graph,
        ...noteIds.map((noteId) =>
          captureRootMetadataDependencies(
            opened,
            id,
            { vaultId: opened.vaultId, entityType: 'note', entityId: noteId },
            { view: 'insight_note_relationship', insightId: id, noteId }
          )
        )
      ])
      if (!historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: graph }), '', connection)) return null
      const snapshotHash = payloadHash(JSON.stringify([row, noteIds])),
        value: Insight = {
          id,
          statement: row.statement,
          confidence: row.confidence,
          status: row.status,
          version: row.version,
          reviewId: row.reviewId,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt
        }
      return Object.freeze({
        graph,
        snapshotHash,
        value: freeze(value),
        assertCurrent() {
          if (getSqlite() !== connection) throw new Error('INSIGHT_INPUT_UNAVAILABLE')
          assertRegisteredKnowledgeConnection(connection, opened.vaultId)
          if (!historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: graph }), '', connection))
            throw new Error('INSIGHT_INPUT_UNAVAILABLE')
          const current = captureInsightEvidence(id)
          if (!current || current.snapshotHash !== snapshotHash) throw new Error('INSIGHT_INPUT_UNAVAILABLE')
        }
      })
    })()
  } catch {
    return null
  }
}

/** Unknown/private records cannot occupy a visible model page. */
export function readAuthorizedInsightInputs(limit = 40) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error('INVALID_INSIGHT_PAGE')
  return getSqlite().transaction(() => {
    const inputs: InsightEvidenceInput[] = []
    let cursor = 0,
      omittedInputs = false
    while (inputs.length < limit) {
      const batch = getDb()
        .select({ id: insights.id })
        .from(insights)
        .where(and(eq(insights.status, 'active'), isNull(insights.deletedAt)))
        .orderBy(desc(insights.updatedAt), insights.id)
        .limit(200)
        .offset(cursor)
        .all()
      for (const row of batch) {
        const captured = captureInsightEvidence(row.id)
        if (captured) inputs.push(captured)
        else omittedInputs = true
        if (inputs.length === limit) break
      }
      cursor += batch.length
      if (batch.length < 200) break
    }
    return { inputs, omittedInputs }
  })()
}
