import { z } from 'zod'
import { eq } from 'drizzle-orm'
import { getDb, getSqlite } from '../../db'
import { feedItems, feeds } from '../../db/schema'
import { payloadHash } from '../../db/derivedPayloads'
import { newId } from '../../lib/ids'
import type { ParsedItem } from '../../lib/feedParser'
import { EvidenceDependencyGraphSchema, type EvidenceDependencyGraph } from '@shared/ragCore'
import { currentRepresentationVault } from '../ai/requestReader'
import { captureWebMetadataDependencies, historyEvidenceDependenciesReadable, mergeEvidenceDependencies } from '../ai/evidenceDependencies'
import { DiscoveryGenerationSchema, type DiscoveryGeneration } from './itemEvidence'

type Row = typeof feedItems.$inferSelect
const hash = (value: unknown) => payloadHash(JSON.stringify(value)),
  key = (id: string) => 'discover-candidate-evidence:' + id,
  content = (r: Pick<Row, 'url' | 'title' | 'summary' | 'author' | 'publishedAt' | 'audioUrl' | 'pdfUrl'>) => [
    r.url,
    r.title,
    r.summary,
    r.author,
    r.publishedAt,
    r.audioUrl,
    r.pdfUrl
  ],
  payload = (r: Row) => [r.id, r.feedId, r.origin, ...content(r)],
  sha = z.string().regex(/^[a-f0-9]{64}$/),
  RecordSchema = z.strictObject({
    version: z.literal('discover-candidate-evidence-v1'),
    vaultId: z.string().min(1),
    itemId: z.string().min(1),
    payloadHash: sha,
    graph: EvidenceDependencyGraphSchema,
    graphHash: sha,
    steps: z.array(DiscoveryGenerationSchema),
    stepsHash: sha
  })
export type CandidateEvidenceWrite = { graph: EvidenceDependencyGraph; generations?: DiscoveryGeneration[] }

/** Only a real producer's complete, newly observed payload may bind these
 * bytes. A shared URL cannot authenticate a different cached summary. A fresh
 * matching external observation is independent of an older generated score. */
export function sealCandidateEvidence(
  id: string,
  observed: ParsedItem,
  origin: 'feed' | 'search',
  input?: CandidateEvidenceWrite
): boolean {
  const opened = currentRepresentationVault(),
    row = getDb().select().from(feedItems).where(eq(feedItems.id, id)).get()
  if (!opened.connection.inTransaction || !row) throw new Error('DISCOVERY_CANDIDATE_TRANSACTION_REQUIRED')
  if (row.deletedAt !== null || hash(content(row)) !== hash(content(observed))) return false
  const feed = row.feedId ? getDb().select().from(feeds).where(eq(feeds.id, row.feedId)).get() : null,
    graph = mergeEvidenceDependencies(newId(), [
      ...(input ? [input.graph] : origin === 'feed' ? [] : [null]),
      ...(/^https?:/.test(row.url)
        ? [captureWebMetadataDependencies(opened, newId(), row.url, { view: 'discovery_candidate', item: observed })]
        : input
          ? []
          : [null]),
      ...(feed
        ? [captureWebMetadataDependencies(opened, newId(), feed.url, { view: 'discovery_feed', feedId: feed.id, kind: feed.kind })]
        : [])
    ]),
    steps = [...new Map((input?.generations ?? []).map((step) => [step.id, step])).values()],
    saved = RecordSchema.parse({
      version: 'discover-candidate-evidence-v1',
      vaultId: opened.vaultId,
      itemId: id,
      payloadHash: hash(payload(row)),
      graph,
      graphHash: hash(graph),
      steps,
      stepsHash: hash(steps)
    })
  opened.connection
    .prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key(id), JSON.stringify(saved))
  return true
}
export function captureCandidateEvidence(id: string) {
  try {
    const opened = currentRepresentationVault(),
      row = getDb().select().from(feedItems).where(eq(feedItems.id, id)).get(),
      raw = opened.connection.prepare('SELECT value FROM meta WHERE key=?').get(key(id)) as { value: string } | undefined,
      saved = RecordSchema.parse(JSON.parse(raw?.value ?? '{}')),
      feed = row?.feedId ? getDb().select().from(feeds).where(eq(feeds.id, row.feedId)).get() : null
    if (
      !row ||
      row.deletedAt !== null ||
      saved.itemId !== id ||
      saved.vaultId !== opened.vaultId ||
      saved.payloadHash !== hash(payload(row)) ||
      saved.graphHash !== hash(saved.graph) ||
      saved.stepsHash !== hash(saved.steps) ||
      (row.feedId && (!feed || feed.deletedAt !== null || !feed.enabled)) ||
      !historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: saved.graph }), '', opened.connection)
    )
      return null
    const snapshotHash = hash([saved, feed])
    return {
      row,
      feed,
      graph: saved.graph,
      steps: saved.steps,
      snapshotHash,
      assertCurrent(): void {
        if (getSqlite() !== opened.connection) throw new Error('DISCOVERY_CANDIDATE_CHANGED')
        const current = captureCandidateEvidence(id)
        if (!current || current.snapshotHash !== snapshotHash) throw new Error('DISCOVERY_CANDIDATE_CHANGED')
      }
    }
  } catch {
    return null
  }
}
