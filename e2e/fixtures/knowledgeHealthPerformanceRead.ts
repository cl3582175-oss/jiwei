import type Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { openKnowledgeConnection } from '../../src/main/db/knowledgeConnection'

const count = (db: Database.Database, sql: string, ...args: (string | number)[]) => (db.prepare(sql).get(...args) as { n: number }).n

/** Independent read-only inspection of actual current manifest members. */
export function inspectHealthPerformance(db: Database.Database, manifestId: string) {
  const active = db.prepare("SELECT manifest_id FROM active_index WHERE key='retrieval'").get() as { manifest_id: string } | undefined
  if (active?.manifest_id !== manifestId) throw new Error('PERFORMANCE_MANIFEST_NOT_ACTIVE')
  const hash = createHash('sha256')
  for (const row of db
    .prepare(
      'SELECT c.id,c.logical_unit_id,c.revision_id FROM index_manifest_entries m JOIN retrieval_chunk_revisions c ON c.revision_id=m.revision_id WHERE m.manifest_id=? ORDER BY c.id'
    )
    .iterate(manifestId))
    hash.update(JSON.stringify(row))
  const activeLogicalUnitCount = count(
    db,
    "SELECT count(*) n FROM index_manifest_entries m JOIN retrieval_chunk_revisions c ON c.revision_id=m.revision_id WHERE m.manifest_id=? AND c.availability='available' AND c.enabled=1",
    manifestId
  )
  return {
    sourceCount: count(db, 'SELECT count(*) n FROM sources WHERE deleted_at IS NULL'),
    activeSourceCount: count(db, "SELECT count(*) n FROM index_manifest_entries WHERE manifest_id=? AND root_type='source'", manifestId),
    activeLogicalUnitCount,
    inactiveLogicalUnitCount: count(db, 'SELECT count(*) n FROM retrieval_chunk_revisions') - activeLogicalUnitCount,
    activeLexicalEntryCount: count(db, 'SELECT count(*) n FROM manifest_lexical_members WHERE manifest_id=?', manifestId),
    activeProjectionCount: count(
      db,
      'SELECT count(*) n FROM index_manifest_entries m JOIN retrieval_projections p ON p.revision_id=m.revision_id WHERE m.manifest_id=?',
      manifestId
    ),
    activeVectorMemberCount: count(db, 'SELECT count(*) n FROM manifest_projection_members WHERE manifest_id=?', manifestId),
    activeLogicalIdentityHash: hash.digest('hex')
  }
}

export function inspectHealthPerformanceFile(filename: string, manifestId: string) {
  const db = openKnowledgeConnection(filename, { readonly: true })
  try {
    db.pragma('query_only=ON')
    return db.transaction(() => inspectHealthPerformance(db, manifestId))()
  } finally {
    db.close()
  }
}
