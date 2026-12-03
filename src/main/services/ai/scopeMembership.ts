import type Database from 'better-sqlite3'
import type { ScopePlan } from '@shared/ragCore'
import { readQuery } from '../../db/readQuery'
import type { StoredManifest } from './representationStore'

export type ScopeMembershipRow = Omit<ScopePlan['members'][number], 'rootRef'>
export type MembershipManifest = Pick<StoredManifest, 'ref' | 'memberHash' | 'lexicalBinding' | 'vectorBinding'>

/** Read structural rows for revisions already selected by the scope planner. */
export function* readScopeMembership(
  db: Database.Database,
  manifest: MembershipManifest,
  revisionIds: readonly string[],
  cooperative = false
): Generator<void, ScopeMembershipRow[]> {
  if (!db.inTransaction) throw new Error('READ_SNAPSHOT_REQUIRED')
  const memberByChunk = new Map<string, ScopeMembershipRow>()
  const rootsPerRead = cooperative ? 128 : revisionIds.length
  for (let offset = 0; offset < revisionIds.length; offset += rootsPerRead) {
    const roots = JSON.stringify(revisionIds.slice(offset, offset + rootsPerRead))
    let after: string | null = null
    do {
      const chunks = readQuery(
        db,
        `SELECT id,logical_unit_id,revision_id FROM retrieval_chunk_revisions INDEXED BY retrieval_chunk_revisions_i1
        WHERE revision_id IN (SELECT value FROM json_each(?)) AND enabled=1 AND availability='available'
        ${cooperative ? 'AND (? IS NULL OR id>?) ORDER BY id LIMIT 4096' : 'ORDER BY id'}`
      ).all(roots, ...(cooperative ? [after, after] : [])) as { id: string; logical_unit_id: string; revision_id: string }[]
      for (const chunk of chunks) {
        memberByChunk.set(chunk.id, {
          revisionId: chunk.revision_id,
          chunkRevisionId: chunk.id,
          unitId: chunk.logical_unit_id,
          lexicalEntryIds: [],
          vectorEntries: []
        })
      }
      after = cooperative && chunks.length === 4096 ? chunks[chunks.length - 1].id : null
      if (cooperative) yield
    } while (after !== null)
  }
  // Gather the sealed channel membership of the enabled, available chunks.
  const ids = [...memberByChunk.keys()]
  const chunksPerRead = cooperative ? 2048 : ids.length
  for (let offset = 0; offset < ids.length; offset += chunksPerRead) {
    const chunkIds = JSON.stringify(ids.slice(offset, offset + chunksPerRead))
    const lexical = readQuery(
      db,
      `SELECT e.chunk_revision_id,e.id FROM json_each(?) selected_chunk
      CROSS JOIN lexical_index_entries e INDEXED BY lexical_index_entries_chunk_revision_id_fk ON e.chunk_revision_id=selected_chunk.value
        AND e.serialization_version=?
      CROSS JOIN manifest_lexical_members m INDEXED BY manifest_lexical_members_u0 ON m.lexical_entry_id=e.id AND m.manifest_id=?
      WHERE e.state='ready' ORDER BY e.id`
    ).all(chunkIds, manifest.lexicalBinding.serializationVersion, manifest.ref.id) as { chunk_revision_id: string; id: string }[]
    for (const entry of lexical) memberByChunk.get(entry.chunk_revision_id)!.lexicalEntryIds.push(entry.id)
    const vectors = (
      manifest.vectorBinding.state === 'available'
        ? readQuery(
            db,
            `SELECT e.chunk_revision_id,e.id,e.projection_id,e.vec_rowid FROM json_each(?) selected_chunk
          CROSS JOIN retrieval_projections p INDEXED BY retrieval_projections_i0 ON p.chunk_revision_id=selected_chunk.value
          CROSS JOIN index_revision_entries e INDEXED BY index_revision_entries_u0 ON e.projection_id=p.id
            AND e.chunk_revision_id=selected_chunk.value AND e.physical_index_id=?
          CROSS JOIN manifest_projection_members m INDEXED BY manifest_projection_members_u0 ON m.index_entry_id=e.id AND m.manifest_id=?
          WHERE e.state='ready' AND p.availability='available' AND p.index_state IN ('pending','indexed') ORDER BY e.id`
          ).all(chunkIds, manifest.vectorBinding.physicalIndexId, manifest.ref.id)
        : readQuery(
            db,
            `SELECT e.chunk_revision_id,e.id,e.projection_id,e.vec_rowid FROM json_each(?) selected_chunk
          CROSS JOIN index_revision_entries e INDEXED BY index_revision_entries_chunk_revision_id_fk ON e.chunk_revision_id=selected_chunk.value
          CROSS JOIN manifest_projection_members m INDEXED BY manifest_projection_members_u0 ON m.index_entry_id=e.id AND m.manifest_id=?
          CROSS JOIN retrieval_projections p ON p.id=e.projection_id AND p.chunk_revision_id=e.chunk_revision_id
          WHERE e.state='ready' AND p.availability='available' AND p.index_state IN ('pending','indexed') ORDER BY e.id`
          ).all(chunkIds, manifest.ref.id)
    ) as { chunk_revision_id: string; id: string; projection_id: string; vec_rowid: number }[]
    for (const entry of vectors)
      memberByChunk.get(entry.chunk_revision_id)!.vectorEntries.push({
        entryId: entry.id,
        projectionId: entry.projection_id,
        rowid: entry.vec_rowid
      })
    if (cooperative) yield
  }
  return [...memberByChunk.values()]
}
