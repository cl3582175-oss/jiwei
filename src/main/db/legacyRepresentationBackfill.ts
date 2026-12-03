import type Database from 'better-sqlite3'
import { serializeManifestMembership } from './ragStorageIntegrity'
import { v7 as uuidv7 } from 'uuid'
import { payloadHash, payloadScopeKey, putDerivedPayload, type PayloadScope } from './derivedPayloads'

export const LEGACY_BACKFILL_KEY = 'rag.v3.legacyBackfill'
interface LegacyUnit {
  type: string
  id: string
  rootType: 'note' | 'source'
  rootId: string
  kind: string
  ordinal: number
  text: string | null
  structure: unknown
  hash: string | null
  createdAt: number
  deleted: boolean
}
interface Root {
  id: string
  type: 'note' | 'source'
  allowed: boolean
  localOnly: boolean
  annotationAllowed: boolean
  reason: string
}

/** Read the already-opened trusted DB; never call singleton services during startup. */
function roots(conn: Database.Database): Map<string, Root> {
  const result = new Map<string, Root>()
  const ai = conn.prepare("SELECT value FROM settings WHERE key='ai'").get() as { value: string } | undefined
  // Same shallow embedding default as settings.getSettings; malformed settings fail the migration.
  const settings = ai ? (JSON.parse(ai.value) as { embedding?: { mode?: string } | null }) : {}
  const local = settings.embedding === undefined ? true : settings.embedding?.mode === 'local'
  for (const row of conn.prepare('SELECT id,deleted_at,ai_excluded FROM notes').all() as {
    id: string
    deleted_at: number | null
    ai_excluded: number
  }[]) {
    const allowed = row.deleted_at === null && row.ai_excluded === 0
    result.set(`note:${row.id}`, {
      id: row.id,
      type: 'note',
      allowed,
      localOnly: false,
      annotationAllowed: allowed,
      reason: allowed ? 'LEGACY_CURRENT_ONLY' : 'SOURCE_RESTRICTED'
    })
  }
  const sources = conn
    .prepare(
      `SELECT s.id,s.deleted_at,s.ai_excluded,s.space,
    EXISTS (SELECT 1 FROM conversation_attachments ca LEFT JOIN conversations c ON c.id=ca.conversation_id
      WHERE ca.source_id=s.id AND (c.incognito=1 OR ca.conversation_id LIKE 'incognito-draft:%')) ephemeral,
    (EXISTS (SELECT 1 FROM project_sources ps JOIN chat_projects p ON p.id=ps.project_id AND p.deleted_at IS NULL
      WHERE ps.item_type='source' AND ps.item_id=s.id AND ps.origin<>'library') OR
    EXISTS (SELECT 1 FROM conversation_attachments ca WHERE ca.source_id=s.id AND ca.removed_at IS NULL AND
      (EXISTS (SELECT 1 FROM conversations c WHERE c.id=ca.conversation_id AND c.incognito=0 AND c.deleted_at IS NULL)
      OR EXISTS (SELECT 1 FROM decisions d WHERE d.id=ca.conversation_id AND d.deleted_at IS NULL)
      OR ca.conversation_id LIKE 'orphan:%'))) related FROM sources s`
    )
    .all() as { id: string; deleted_at: number | null; ai_excluded: number; space: string; ephemeral: number; related: number }[]
  for (const row of sources) {
    const localOnly = row.space === 'attachment'
    const allowed = row.deleted_at === null && !row.ephemeral && (localOnly ? local && !!row.related : !row.ai_excluded)
    result.set(`source:${row.id}`, {
      id: row.id,
      type: 'source',
      allowed,
      localOnly,
      annotationAllowed: allowed && !row.ai_excluded,
      reason: allowed ? 'LEGACY_CURRENT_ONLY' : row.ephemeral ? 'EPHEMERAL_SOURCE' : 'SOURCE_RESTRICTED'
    })
  }
  return result
}

/** Additive snapshot of currently stored derivatives only. No original/Yjs/profile/old vector mutation. */
export function backfillLegacyRepresentations(conn: Database.Database, now = Date.now()): void {
  if (conn.prepare('SELECT 1 FROM meta WHERE key=?').get(LEGACY_BACKFILL_KEY)) return
  conn.transaction(() => {
    const rootMap = roots(conn)
    const units = new Map<string, LegacyUnit>()
    for (const row of conn.prepare('SELECT * FROM blocks').all() as {
      id: string
      note_id: string
      kind: string
      section: string
      row_id: string | null
      position: number
      text: string
      hash: string
      created_at: number
      deleted_at: number | null
    }[]) {
      units.set(`block:${row.id}`, {
        type: 'block',
        id: row.id,
        rootType: 'note',
        rootId: row.note_id,
        kind: row.kind,
        ordinal: row.position,
        text: row.text,
        structure: { section: row.section, rowId: row.row_id },
        hash: row.hash,
        createdAt: row.created_at,
        deleted: row.deleted_at !== null
      })
    }
    for (const row of conn.prepare('SELECT * FROM source_segments').all() as {
      id: string
      source_id: string
      kind: string
      ordinal: number
      text: string
      heading: string
      locator: string
      hash: string
      created_at: number
    }[]) {
      units.set(`segment:${row.id}`, {
        type: 'segment',
        id: row.id,
        rootType: 'source',
        rootId: row.source_id,
        kind: row.kind,
        ordinal: row.ordinal,
        text: row.text,
        structure: { heading: row.heading, locator: row.locator },
        hash: row.hash,
        createdAt: row.created_at,
        deleted: false
      })
    }
    const chunks = conn.prepare('SELECT * FROM chunks ORDER BY rowid').all() as {
      rowid: number
      owner_type: string
      owner_id: string
      parent_type: 'note' | 'source'
      parent_id: string
      hash: string
      model: string
      created_at: number
    }[]
    for (const c of chunks) {
      const key = `${c.owner_type}:${c.owner_id}`
      if (units.has(key)) continue
      let text: string | null = null
      let structure: unknown = {}
      let deleted = false
      if (c.owner_type === 'annotation') {
        const row = conn.prepare('SELECT body,selector,motivation,deleted_at FROM annotations WHERE id=?').get(c.owner_id) as
          { body: string | null; selector: string; motivation: string; deleted_at: number | null } | undefined
        if (row) {
          text = row.body
          structure = { selector: row.selector, motivation: row.motivation }
          deleted = row.deleted_at !== null
        }
      } else if (c.owner_type === 'asset') {
        const row = conn
          .prepare(
            'SELECT a.text,n.asset_id,n.block_id FROM note_asset_blocks n JOIN asset_texts a ON a.asset_id=n.asset_id WHERE n.id=? AND n.note_id=?'
          )
          .get(c.owner_id, c.parent_id) as { text: string; asset_id: string; block_id: string } | undefined
        if (row) {
          text = row.text
          structure = { assetId: row.asset_id, blockId: row.block_id }
        }
      }
      units.set(key, {
        type: c.owner_type,
        id: c.owner_id,
        rootType: c.parent_type,
        rootId: c.parent_id,
        kind: c.owner_type,
        ordinal: c.rowid,
        text,
        structure,
        hash: c.hash,
        createdAt: c.created_at,
        deleted
      })
    }
    const groups = new Map<string, LegacyUnit[]>()
    for (const unit of units.values()) {
      const key = `${unit.rootType}:${unit.rootId}`
      const group = groups.get(key)
      if (group) group.push(unit)
      else groups.set(key, [unit])
    }
    const manifestId = uuidv7()
    const revisions = new Map<string, string>()
    const bodies = new Map<string, { payload: string | null; hash: string; availability: string; logicalId: string; scopeKey: string }>()
    for (const [key, members] of groups) {
      const first = members[0]
      const root = rootMap.get(key) ?? {
        id: first.rootId,
        type: first.rootType,
        allowed: false,
        localOnly: false,
        annotationAllowed: false,
        reason: 'LEGACY_ROOT_MISSING'
      }
      const revisionId = uuidv7()
      revisions.set(key, revisionId)
      const hash = payloadHash(JSON.stringify(members.map((u) => [u.type, u.id, u.hash])))
      conn
        .prepare(
          `INSERT INTO representation_revisions(id,root_type,root_id,origin,source_epoch,content_hash,author,reason,created_at,updated_at,availability)
        VALUES(?,?,?,'legacy',0,?,'machine',?,?,?,'available')`
        )
        .run(revisionId, root.type, root.id, hash, root.reason, now, now)
      const scope: PayloadScope = {
        rootType: root.type,
        rootId: root.id,
        lifecycle: root.localOnly ? 'legacy-attachment-local' : 'legacy-durable'
      }
      for (const u of members) {
        const contentHash = u.text === null ? u.hash! : payloadHash(u.text)
        const available = root.allowed && !u.deleted && u.text !== null && (u.type !== 'annotation' || root.annotationAllowed)
        const payload = available ? putDerivedPayload(conn, scope, Buffer.from(u.text!), now) : null
        const structure = available ? putDerivedPayload(conn, scope, Buffer.from(JSON.stringify(u.structure)), now) : null
        const availability = available ? 'available' : 'restricted'
        const logicalId = uuidv7()
        const unitId = uuidv7()
        bodies.set(`${u.type}:${u.id}`, { payload, hash: contentHash, availability, logicalId, scopeKey: payloadScopeKey(scope) })
        conn
          .prepare(
            `INSERT INTO representation_units(id,revision_id,unit_id,logical_unit_id,kind,ordinal,legacy_identity,body_payload_id,content_hash,location_payload_id,availability,created_at,payload_scope_key)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`
          )
          .run(
            uuidv7(),
            revisionId,
            unitId,
            logicalId,
            u.kind,
            u.ordinal,
            JSON.stringify({
              type: u.type,
              id: u.id,
              originalCreatedAt: u.createdAt,
              storedHash: u.hash,
              provenance: 'legacy_unknown',
              localOnly: root.localOnly
            }),
            payload,
            contentHash,
            structure,
            availability,
            now,
            payloadScopeKey(scope)
          )
        conn
          .prepare(
            'INSERT INTO legacy_representation_mappings(id,legacy_type,legacy_id,revision_id,unit_id,created_at) VALUES(?,?,?,?,?,?)'
          )
          .run(uuidv7(), u.type, u.id, revisionId, unitId, now)
      }
      conn
        .prepare(
          `INSERT INTO source_content_inventory(id,revision_id,native_spans,measurement_unit,denominator_state,represented,lexical_indexed,vector_indexed,excluded,unavailable,reason_code,created_at)
        VALUES(?,?,'[]','unit','unknown',?,'[]','[]','[]','[]','LEGACY_ORIGINAL_DENOMINATOR_UNKNOWN',?)`
        )
        .run(uuidv7(), revisionId, JSON.stringify(members.map((u) => ({ legacyType: u.type, legacyId: u.id }))), now)
    }
    for (const c of chunks) {
      const revisionId = revisions.get(`${c.parent_type}:${c.parent_id}`)
      const unit = units.get(`${c.owner_type}:${c.owner_id}`)
      if (!revisionId || !unit || unit.rootType !== c.parent_type || unit.rootId !== c.parent_id)
        throw new Error('LEGACY_CHUNK_ROOT_MISMATCH')
      const body = bodies.get(`${c.owner_type}:${c.owner_id}`)!
      const chunkId = uuidv7()
      conn
        .prepare(
          `INSERT INTO retrieval_chunk_revisions(id,revision_id,logical_unit_id,stable_owner_type,stable_owner_id,kind,ordinal,ordered_span_refs,body_payload_id,relations,manual_constraint_refs,enabled,content_hash,availability,legacy_metadata,created_at,payload_scope_key)
        VALUES(?,?,?,?,?,?,?,'[]',?,'[]','[]',?,?,?,?,?,?)`
        )
        .run(
          chunkId,
          revisionId,
          body.logicalId,
          c.owner_type,
          c.owner_id,
          unit.kind,
          c.rowid,
          body.payload,
          body.availability === 'available' ? 1 : 0,
          body.hash,
          body.availability,
          JSON.stringify({
            rowid: c.rowid,
            storedHash: c.hash,
            modelLabel: c.model,
            originalCreatedAt: c.created_at,
            profile: 'unknown',
            encodedCoverage: 'unknown'
          }),
          now,
          body.scopeKey
        )
      conn
        .prepare(
          'INSERT INTO legacy_representation_mappings(id,legacy_type,legacy_id,revision_id,chunk_revision_id,created_at) VALUES(?,?,?,?,?,?)'
        )
        .run(uuidv7(), 'chunk', String(c.rowid), revisionId, chunkId, now)
    }
    const members = [...revisions.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    // Same canonical membership envelope enforced by manifest_member_hash in migration 0042.
    const memberHash = payloadHash(
      serializeManifestMembership({
        lexicalBinding: { state: 'unavailable', reasonCode: 'LEGACY_NOT_ACTIVATED' },
        vectorBinding: { state: 'vector_unavailable', reasonCode: 'LEGACY_PROFILE_UNKNOWN' },
        roots: members.map(([key, revisionId]) => {
          const root = groups.get(key)![0]
          return { rootType: root.rootType, rootId: root.rootId, revisionId }
        }),
        projections: [],
        lexical: []
      })
    )
    conn
      .prepare(
        `INSERT INTO index_manifests(id,member_hash,lexical_binding,vector_binding,strategy_hash,purpose,state,created_at)
      VALUES(?,?,'{"state":"unavailable","reasonCode":"LEGACY_NOT_ACTIVATED"}','{"state":"vector_unavailable","reasonCode":"LEGACY_PROFILE_UNKNOWN"}',?,'ingest','legacy_staged',?)`
      )
      .run(manifestId, memberHash, payloadHash('legacy-current-only'), now)
    for (const [key, revision] of members) {
      const root = groups.get(key)![0]
      conn
        .prepare('INSERT INTO index_manifest_entries(id,manifest_id,root_type,root_id,revision_id,created_at) VALUES(?,?,?,?,?,?)')
        .run(uuidv7(), manifestId, root.rootType, root.rootId, revision, now)
    }
    conn
      .prepare('INSERT INTO meta(key,value) VALUES(?,?)')
      .run(LEGACY_BACKFILL_KEY, JSON.stringify({ manifestId, state: 'legacy_staged', version: 1 }))
  })()
}
