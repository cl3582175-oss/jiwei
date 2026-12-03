import type Database from 'better-sqlite3'
import type { FrozenVectorBinding } from '@shared/ragCore'
import { setImmediate } from 'node:timers/promises'
import { getLoadablePath } from 'sqlite-vec'
import { knowledgeConnectionIdentity, openKnowledgeConnection } from '../main/db/knowledgeConnection'
import { selectedPhysicalIndex } from '../main/db/vectorIndexes'

export interface SimilaritySearchRequest {
  file: ReturnType<typeof knowledgeConnectionIdentity>
  manifestId: string
  requestId: string
  policyEpoch: number
  binding: FrozenVectorBinding
  rowIds: Float64Array
  vectors: Float32Array[]
  limit: number
  minSimilarity: number
  requireAllProjections: boolean
}

export interface SimilarityMatch {
  rowId: number
  key: string
  sim: number
  matchedProjections: number
}

type Member = { rowid: number; key: string; parent: string }
type Distance = { rowid: number; distance: number }
type ProjectionMatch = Member & { distance: number }
const KNN_LIMIT = 4096 // sqlite-vec 0.1.x runtime limit.
const INITIAL_K = 32
const score = (distance: number) => Math.max(0, Math.min(1, 1 - distance))

function nearestByParent(rows: Iterable<Distance>, members: ReadonlyMap<number, Member>) {
  const minima = new Map<string, ProjectionMatch>()
  for (const { rowid, distance } of rows) {
    const member = members.get(rowid)
    if (!member || !Number.isFinite(distance)) throw new Error('SIMILARITY_VECTOR_RESULT_INVALID')
    const previous = minima.get(member.parent)
    if (!previous || distance < previous.distance || (distance === previous.distance && rowid < previous.rowid))
      minima.set(member.parent, { ...member, distance })
  }
  return minima
}

async function search(db: Database.Database, request: SimilaritySearchRequest, signal: AbortSignal): Promise<SimilarityMatch[]> {
  const { manifestId, requestId, policyEpoch, vectors, limit, minSimilarity, requireAllProjections } = request
  if (
    !db
      .prepare("SELECT 1 FROM index_pins WHERE manifest_id=? AND owner_type='reader' AND owner_id=? AND physical_index_id=?")
      .get(manifestId, requestId, request.binding.physicalIndexId) ||
    !db.prepare('SELECT 1 FROM access_policy_revision WHERE singleton=1 AND epoch=?').get(policyEpoch)
  )
    throw new Error('SIMILARITY_READER_CHANGED')
  const index = selectedPhysicalIndex(db, request.binding)
  if (index.metric !== 'cosine') throw new Error('SIMILARITY_METRIC_UNSUPPORTED')
  const inputs = vectors.map((vector) => {
    if (vector.length !== index.dimension || vector.some((value) => !Number.isFinite(value)) || !vector.some((value) => value !== 0))
      throw new Error('INVALID_VECTOR')
    return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength)
  })
  const admitted = JSON.stringify([...request.rowIds])
  // Intersect the reader's exact rowids with the same selected physical
  // generation and manifest. The worker never expands the admitted domain.
  const rows = db
    .prepare(
      `SELECT e.vec_rowid rowid,'chunk:' || c.id AS key,r.root_type || ':' || r.root_id AS parent
      FROM json_each(?) allowed
      CROSS JOIN index_revision_entries e INDEXED BY index_revision_entries_u1 ON e.physical_index_id=? AND e.vec_rowid=allowed.value
      CROSS JOIN manifest_projection_members m INDEXED BY manifest_projection_members_u0 ON m.manifest_id=? AND m.index_entry_id=e.id
      JOIN retrieval_chunk_revisions c ON c.id=e.chunk_revision_id
      JOIN retrieval_projections p ON p.id=e.projection_id AND p.chunk_revision_id=c.id
      JOIN representation_revisions r ON r.id=c.revision_id
      WHERE e.state='ready' AND c.enabled=1 AND c.availability='available'
      AND p.availability='available' AND p.index_state IN ('pending','indexed') AND r.availability='available'`
    )
    .all(admitted, index.id, manifestId) as Member[]
  if (rows.length !== request.rowIds.length) throw new Error('SIMILARITY_MEMBERSHIP_CHANGED')
  if (!rows.length || !inputs.length) return []

  const byRowId = new Map(rows.map((row) => [row.rowid, row])),
    radius = 1 - minSimilarity,
    bound = Math.min(rows.length, Math.trunc(limit))
  if (!(bound > 0)) return []
  const knn = db.prepare(
    `SELECT rowid,distance FROM ${index.table_name}
    WHERE embedding MATCH ? AND rowid IN (SELECT value FROM json_each(?)) AND k=? ORDER BY distance`
  )
  const exact = db.prepare(
    `WITH distances AS MATERIALIZED (
      SELECT v.rowid,vec_distance_cosine(v.embedding,?) AS distance
      FROM json_each(?) allowed CROSS JOIN ${index.table_name} v ON v.rowid=allowed.value
    ) SELECT rowid,distance FROM distances WHERE distance<=?`
  )
  const nearest = async (query: Buffer, rowIds: string, count: number, parentLimit: number) => {
    let k = Math.min(INITIAL_K, count)
    for (;;) {
      await setImmediate()
      signal.throwIfAborted()
      const page = knn.all(query, rowIds, k) as Distance[]
      if (page.length !== k) throw new Error('SIMILARITY_VECTOR_ROWS_UNAVAILABLE')
      const frontier = page[page.length - 1].distance
      if (!Number.isFinite(frontier)) throw new Error('SIMILARITY_VECTOR_RESULT_INVALID')
      const found = nearestByParent(
        page.filter((row) => row.distance <= radius),
        byRowId
      )
      const cutoff = found.size >= parentLimit ? [...found.values()][parentLimit - 1].distance : Infinity
      // A page can be dominated by one parent. Keep growing until the
      // threshold or the distinct-parent cutoff is proved, including ties.
      if (k === count || frontier > radius || (cutoff !== Infinity && score(frontier) < score(cutoff))) return found
      if (k === KNN_LIMIT) return nearestByParent(exact.iterate(query, rowIds, radius) as Iterable<Distance>, byRowId)
      k = Math.min(k * 2, KNN_LIMIT, count)
    }
  }

  type Aggregate = { best: ProjectionMatch; worst: number; matchedProjections: number }
  const aggregate = new Map<string, Aggregate>()
  for (const [projection, vector] of inputs.entries()) {
    const remaining = requireAllProjections && projection > 0 ? rows.filter((row) => aggregate.has(row.parent)) : rows
    if (!remaining.length) break
    const projectionMatches = await nearest(
      vector,
      remaining === rows ? admitted : JSON.stringify(remaining.map(({ rowid }) => rowid)),
      remaining.length,
      requireAllProjections ? Infinity : bound
    )
    if (requireAllProjections && projection > 0)
      for (const parent of aggregate.keys()) if (!projectionMatches.has(parent)) aggregate.delete(parent)
    for (const [parent, match] of projectionMatches) {
      const previous = aggregate.get(parent)
      aggregate.set(parent, {
        best: !previous || match.distance < previous.best.distance ? match : previous.best,
        worst: Math.max(previous?.worst ?? -Infinity, match.distance),
        matchedProjections: (previous?.matchedProjections ?? 0) + 1
      })
    }
  }
  const ranked = [...aggregate.values()]
    .filter((row) => !requireAllProjections || row.matchedProjections === inputs.length)
    .map((row) => ({ ...row, sim: score(requireAllProjections ? row.worst : row.best.distance) }))
    .sort((a, b) => b.sim - a.sim || a.best.key.localeCompare(b.best.key))
    .slice(0, bound)
  if (!requireAllProjections && inputs.length > 1 && ranked.length) {
    // Top-k in each projection locates possible winners. Recheck the winning
    // parents across all inputs to recover matches below a projection's cutoff.
    const winners = new Set(ranked.map(({ best }) => best.parent))
    const winnerIds = JSON.stringify(rows.filter((row) => winners.has(row.parent)).map(({ rowid }) => rowid))
    for (const row of ranked) row.matchedProjections = 0
    for (const vector of inputs) {
      await setImmediate()
      signal.throwIfAborted()
      const matches = nearestByParent(exact.iterate(vector, winnerIds, radius) as Iterable<Distance>, byRowId)
      for (const row of ranked) if (matches.has(row.best.parent)) row.matchedProjections++
    }
  }
  return ranked.map(({ best, sim, matchedProjections }) => ({ rowId: best.rowid, key: best.key, sim, matchedProjections }))
}

/** An isolated read snapshot. Main still owns authorization, cancellation,
 * the selected reader pin and all evidence body reads. */
export async function runSimilaritySearch(request: SimilaritySearchRequest, signal: AbortSignal): Promise<SimilarityMatch[]> {
  signal.throwIfAborted()
  const db = openKnowledgeConnection(request.file.path, { readonly: true })
  try {
    const actual = knowledgeConnectionIdentity(db)
    if (actual.path !== request.file.path || actual.dev !== request.file.dev || actual.ino !== request.file.ino)
      throw new Error('SIMILARITY_VAULT_CHANGED')
    db.loadExtension(getLoadablePath())
    db.pragma('query_only=ON')
    db.exec('BEGIN')
    const result = await search(db, request, signal)
    signal.throwIfAborted()
    knowledgeConnectionIdentity(db)
    return result
  } finally {
    db.close()
  }
}
