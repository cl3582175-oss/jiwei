import type Database from 'better-sqlite3'
import { v7 as uuidv7 } from 'uuid'
import { DomainIdSchema, EmbeddingProfileSchema, type FrozenVectorBinding } from '@shared/ragCore'
import { payloadHash, payloadScopeKey, type PayloadScope } from './derivedPayloads'
import { storedPayloadOwnership } from './payloadOwnership'

export interface CatalogRow {
  id: string
  embedding_profile_id: string
  compatibility_epoch: string
  generation: number
  table_name: string
  dimension: number
  metric: string
  schema_hash: string
  state: string
}

function tableName(id: string): string {
  DomainIdSchema.parse(id)
  return `rag_vec_${id.replaceAll('-', '')}`
}
function verifiedTable(row: CatalogRow): string {
  if (row.table_name !== tableName(row.id)) throw new Error('VECTOR_CATALOG_INVALID')
  return row.table_name
}

/** Runtime-local probe. No provider calls, trimming, padding or inferred dimensions. */
function validateRuntime(conn: Database.Database, dimension: number, metric: string): void {
  if (!Number.isSafeInteger(dimension) || dimension < 1 || dimension > 8192 || !['cosine', 'l2', 'l1'].includes(metric)) {
    throw new Error('VECTOR_CAPABILITY_UNSUPPORTED')
  }
  const name = `rag_probe_${uuidv7().replaceAll('-', '')}`
  try {
    conn.exec(`CREATE VIRTUAL TABLE temp.${name} USING vec0(embedding float[${dimension}] distance_metric=${metric})`)
    const vec = new Float32Array(dimension)
    vec[0] = 1
    conn.prepare(`INSERT INTO temp.${name}(rowid,embedding) VALUES(1,?)`).run(Buffer.from(vec.buffer))
    const hit = conn.prepare(`SELECT rowid,distance FROM temp.${name} WHERE embedding MATCH ? AND k=1`).get(Buffer.from(vec.buffer)) as {
      rowid: number
      distance: number
    }
    if (hit.rowid !== 1 || hit.distance !== 0) throw new Error('VECTOR_CAPABILITY_UNSUPPORTED')
  } finally {
    conn.exec(`DROP TABLE IF EXISTS temp.${name}`)
  }
}

/** Internal construction primitive; profile/epoch are frozen before any physical table is allocated. */
export function createPhysicalIndex(
  conn: Database.Database,
  profileId: string,
  epochId: string,
  generation: number,
  now = Date.now()
): CatalogRow {
  DomainIdSchema.parse(profileId)
  DomainIdSchema.parse(epochId)
  if (!Number.isSafeInteger(generation) || generation < 0) throw new Error('VECTOR_GENERATION_INVALID')
  const profile = conn
    .prepare(
      `SELECT p.output_dimension dimension,p.distance_metric metric,p.profile,p.profile_hash,e.state,e.lease_expires_at,e.policy_id
    FROM embedding_profiles p JOIN embedding_compatibility_epochs e ON e.profile_id=p.id WHERE p.id=? AND e.id=?`
    )
    .get(profileId, epochId) as
    | {
        dimension: number
        metric: string
        state: string
        lease_expires_at: number | null
        profile: string
        profile_hash: string
        policy_id: string | null
      }
    | undefined
  if (!profile || profile.state !== 'verified' || (profile.lease_expires_at !== null && profile.lease_expires_at <= now))
    throw new Error('EMBEDDING_SPACE_UNVERIFIED')
  const frozen = EmbeddingProfileSchema.parse(JSON.parse(profile.profile))
  if (frozen.id !== profileId || payloadHash(profile.profile) !== profile.profile_hash) throw new Error('EMBEDDING_PROFILE_INVALID')
  if (
    frozen.model.mode === 'remote' &&
    frozen.model.identity.state === 'opaque' &&
    (!profile.policy_id || profile.lease_expires_at === null)
  )
    throw new Error('EMBEDDING_SPACE_UNVERIFIED')
  validateRuntime(conn, profile.dimension, profile.metric)
  return conn.transaction(() => {
    const id = uuidv7()
    const table = tableName(id)
    const sql = `CREATE VIRTUAL TABLE ${table} USING vec0(embedding float[${profile.dimension}] distance_metric=${profile.metric})`
    const schemaHash = payloadHash(sql)
    conn.exec(sql)
    conn
      .prepare(
        `INSERT INTO vector_index_catalog(id,embedding_profile_id,compatibility_epoch,generation,table_name,dimension,metric,schema_version,schema_hash,state,created_at)
      VALUES(?,?,?,?,?,?,?,'vec0-v1',?,'building',?)`
      )
      .run(id, profileId, epochId, generation, table, profile.dimension, profile.metric, schemaHash, now)
    return conn.prepare('SELECT * FROM vector_index_catalog WHERE id=?').get(id) as CatalogRow
  })()
}

/** Connection-level restoration check: directory and virtual tables must travel together. */
export function validatePhysicalIndexes(conn: Database.Database): void {
  const orphan = conn
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'rag_vec_*' AND sql LIKE '%USING vec0%' AND name NOT IN (SELECT table_name FROM vector_index_catalog WHERE state!='dropped') LIMIT 1"
    )
    .get()
  if (orphan) throw new Error('VECTOR_CATALOG_INVALID')
  for (const row of conn.prepare("SELECT * FROM vector_index_catalog WHERE state!='dropped'").all() as CatalogRow[]) {
    const name = verifiedTable(row)
    const physical = conn.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(name) as { sql: string } | undefined
    if (!physical || payloadHash(physical.sql) !== row.schema_hash) throw new Error('VECTOR_CATALOG_INVALID')
    conn.prepare(`SELECT rowid FROM ${name} LIMIT 1`).all()
    const missing = conn
      .prepare(
        `SELECT 1 FROM index_revision_entries e WHERE physical_index_id=? AND state='ready' AND NOT EXISTS (SELECT 1 FROM ${name} v WHERE v.rowid=e.vec_rowid) LIMIT 1`
      )
      .get(row.id)
    if (missing) throw new Error('VECTOR_MEMBER_MISSING')
  }
}

// Superseded manifests remain rollback targets after their active pin is released.
const retainedManifest = `m.state NOT IN ('rejected','failed','canceled')
  OR EXISTS (SELECT 1 FROM active_index a WHERE a.manifest_id=m.id)
  OR EXISTS (SELECT 1 FROM index_pins p WHERE p.manifest_id=m.id)
  OR EXISTS (SELECT 1 FROM index_publications h WHERE h.from_manifest_id=m.id OR h.to_manifest_id=m.id)`

/** Reclaim unowned vector bytes in bounded batches, retaining immutable row IDs. */
export function collectUnusedVectorRows(conn: Database.Database): void {
  conn
    .transaction(() => {
      const rows = conn
        .prepare(
          `SELECT v.*,e.id entry_id,e.vec_rowid FROM index_revision_entries e
        JOIN vector_index_catalog v ON v.id=e.physical_index_id
        WHERE e.state='ready' AND v.state='ready'
        AND NOT EXISTS (
          SELECT 1 FROM manifest_projection_members mp JOIN index_manifests m ON m.id=mp.manifest_id
          WHERE mp.index_entry_id=e.id AND (${retainedManifest})
        )
        AND NOT EXISTS (
          SELECT 1 FROM index_pins p JOIN index_manifests m ON m.id=p.manifest_id
          WHERE p.physical_index_id=v.id AND json_extract(m.vector_binding,'$.physicalIndexId') IS NOT v.id
        )
        ORDER BY e.rowid LIMIT 256`
        )
        .all() as (CatalogRow & { entry_id: string; vec_rowid: number })[]
      const tombstone = conn.prepare("UPDATE index_revision_entries SET state='unavailable',reason_code='INDEX_COLLECTED' WHERE id=?")
      for (const row of rows) {
        conn.prepare(`DELETE FROM ${verifiedTable(row)} WHERE rowid=?`).run(row.vec_rowid)
        tombstone.run(row.entry_id)
      }
    })
    .immediate()
}

/** A table can be dropped only after its last serving, rollback, or pinned reference ends. */
export function collectPhysicalIndex(conn: Database.Database, id: string): void {
  conn
    .transaction(() => {
      const row = conn.prepare('SELECT * FROM vector_index_catalog WHERE id=?').get(id) as CatalogRow | undefined
      if (!row) throw new Error('VECTOR_INDEX_MISSING')
      if (row.state === 'dropped') return
      if (
        conn.prepare('SELECT 1 FROM index_pins WHERE physical_index_id=? LIMIT 1').get(id) ||
        conn
          .prepare(
            `SELECT 1 FROM index_manifests m WHERE json_extract(m.vector_binding,'$.physicalIndexId')=?
      AND (${retainedManifest}) LIMIT 1`
          )
          .get(id)
      )
        throw new Error('VECTOR_INDEX_PINNED')
      conn.exec(`DROP TABLE ${verifiedTable(row)}`)
      conn.prepare("UPDATE index_revision_entries SET state='unavailable',reason_code='INDEX_COLLECTED' WHERE physical_index_id=?").run(id)
      conn.prepare("UPDATE vector_index_catalog SET state='dropped' WHERE id=?").run(id)
    })
    .immediate()
}

/** Authorized body erasure overrides pins; retained identities do not keep searchable vectors/terms. */
export function purgeDerivedScope(conn: Database.Database, scope: PayloadScope): void {
  conn.transaction(() => {
    const rows = conn
      .prepare(
        `SELECT DISTINCT v.*,e.vec_rowid FROM vector_index_catalog v
      JOIN index_revision_entries e ON e.physical_index_id=v.id JOIN retrieval_chunk_revisions c ON c.id=e.chunk_revision_id
      JOIN derived_payloads p ON p.id=c.body_payload_id WHERE p.scope_key=? AND v.state!='dropped'`
      )
      .all(payloadScopeKey(scope)) as (CatalogRow & { vec_rowid: number })[]
    for (const row of rows) {
      conn.prepare(`DELETE FROM ${verifiedTable(row)} WHERE rowid=?`).run(row.vec_rowid)
      conn
        .prepare(
          "UPDATE index_revision_entries SET state='unavailable',reason_code='PAYLOAD_PURGED' WHERE physical_index_id=? AND vec_rowid=?"
        )
        .run(row.id, row.vec_rowid)
    }
    // Detach a row's refs together: SQLite runs separate SET NULL actions for separate FKs,
    // which otherwise creates a transient orphan when two fields deduplicate to the same payload.
    for (const rule of storedPayloadOwnership(conn)) {
      if (rule.detachViaForeignKey) continue
      const columns = rule.references.map((ref) => ref.column)
      conn
        .prepare(
          `UPDATE ${rule.table} SET ${columns.map((column) => `${column}=NULL`).join(',')},availability='unavailable'
        WHERE payload_scope_key=? AND (${columns.map((column) => `${column} IS NOT NULL`).join(' OR ')})`
        )
        .run(payloadScopeKey(scope))
    }
    conn.prepare('DELETE FROM derived_payloads WHERE scope_key=?').run(payloadScopeKey(scope))
  })()
}

/** Resolve exactly the immutable physical generation selected by a reader. */
export function selectedPhysicalIndex(conn: Database.Database, binding: FrozenVectorBinding): CatalogRow {
  const row = conn.prepare('SELECT * FROM vector_index_catalog WHERE id=?').get(binding.physicalIndexId) as CatalogRow | undefined
  if (
    !row ||
    row.state === 'dropped' ||
    row.embedding_profile_id !== binding.profileId ||
    row.compatibility_epoch !== binding.compatibilityEpoch ||
    row.generation !== binding.generation ||
    row.schema_hash !== binding.schemaHash
  )
    throw new Error('SELECTED_VECTOR_INDEX_UNAVAILABLE')
  const name = verifiedTable(row)
  const physical = conn.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(name) as { sql: string } | undefined
  if (!physical || payloadHash(physical.sql) !== binding.schemaHash) throw new Error('VECTOR_CATALOG_INVALID')
  return row
}

/** Copy the projection selection when a candidate copies vectors from an existing generation. */
export function copyVectorRevisionPlan(conn: Database.Database, before: string, after: string, revisionId: string): void {
  conn
    .prepare(
      `INSERT INTO vector_revision_plans(physical_index_id,revision_id,projection_index_id,state)
     SELECT ?,revision_id,projection_index_id,state FROM vector_revision_plans WHERE physical_index_id=? AND revision_id=?`
    )
    .run(after, before, revisionId)
}

export function activeVectorSpace(conn: Database.Database): { profile: string; epoch: string } | undefined {
  return conn
    .prepare(
      `SELECT m.embedding_profile_id profile,m.compatibility_epoch epoch FROM active_index a
     JOIN index_manifests m ON m.id=a.manifest_id
     WHERE a.key='retrieval' AND json_extract(m.vector_binding,'$.state')='available'`
    )
    .get() as { profile: string; epoch: string } | undefined
}
