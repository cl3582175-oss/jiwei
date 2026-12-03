import type Database from 'better-sqlite3'
import { parsePayloadScopeKey, payloadHash } from './derivedPayloads'
import { storedPayloadOwnership } from './payloadOwnership'

// Canonical serialized membership used by the 0042/0043 triggers. Do not hash only root IDs.
const manifestMembershipSql = `json_object(
  'lexicalBinding',json(r.lexical_binding),'vectorBinding',json(r.vector_binding),
  'roots',json((SELECT json_group_array(json_object('rootType',root_type,'rootId',root_id,'revisionId',revision_id)) FROM (SELECT * FROM index_manifest_entries WHERE manifest_id=r.id ORDER BY root_type,root_id))),
  'projections',json((SELECT json_group_array(index_entry_id) FROM (SELECT index_entry_id FROM manifest_projection_members WHERE manifest_id=r.id ORDER BY index_entry_id))),
  'lexical',json((SELECT json_group_array(lexical_entry_id) FROM (SELECT lexical_entry_id FROM manifest_lexical_members WHERE manifest_id=r.id ORDER BY lexical_entry_id)))
)`
export interface ManifestMembership {
  lexicalBinding: unknown
  vectorBinding: unknown
  roots: { rootType: string; rootId: string; revisionId: string }[]
  projections: string[]
  lexical: string[]
}

/** SQLite BINARY ordering is UTF-8 byte ordering, not JavaScript UTF-16 ordering. */
export function serializeManifestMembership(membership: ManifestMembership): string {
  const compare = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b))
  return JSON.stringify({
    lexicalBinding: membership.lexicalBinding,
    vectorBinding: membership.vectorBinding,
    roots: [...membership.roots]
      .sort((a, b) => compare(a.rootType, b.rootType) || compare(a.rootId, b.rootId))
      .map(({ rootType, rootId, revisionId }) => ({ rootType, rootId, revisionId })),
    projections: [...membership.projections].sort(compare),
    lexical: [...membership.lexical].sort(compare)
  })
}

export function storedManifestMembership(conn: Database.Database, id: string): string {
  const row = conn.prepare(`SELECT ${manifestMembershipSql} membership FROM index_manifests r WHERE id=?`).get(id) as
    { membership: string } | undefined
  if (!row) throw new Error('MANIFEST_MISSING')
  return row.membership
}

const invalidFrozenPlanSql = `NOT EXISTS (SELECT 1 FROM eval_dataset_versions v WHERE v.id=r.dataset_version_id AND v.frozen_at IS NOT NULL)
OR json_type(r.configurations)!='array' OR json_array_length(r.configurations)<1
OR json_array_length(r.configurations)!=(SELECT count(DISTINCT json_extract(value,'$.id')) FROM json_each(r.configurations))
OR r.repetitions<1 OR json_extract(r.result_selection_policy,'$.selection') IS NOT 'first_valid_completion'
OR EXISTS (SELECT 1 FROM eval_expected_matrix m LEFT JOIN eval_cases c ON c.id=m.case_id
 WHERE m.plan_id=r.id AND (m.dataset_version_id IS NOT r.dataset_version_id OR c.version_id IS NOT r.dataset_version_id
 OR m.repetition<1 OR m.repetition>r.repetitions OR NOT EXISTS (SELECT 1 FROM json_each(r.configurations) WHERE json_extract(value,'$.id')=m.configuration_id)))
OR (SELECT count(*) FROM eval_cases c WHERE c.version_id=r.dataset_version_id)<1
OR (SELECT count(*) FROM eval_expected_matrix m WHERE m.plan_id=r.id)!=(SELECT count(*) FROM eval_cases c WHERE c.version_id=r.dataset_version_id)*json_array_length(r.configurations)*r.repetitions`
const sealedStates = new Set(['candidate_ready', 'evaluating', 'gate_passed', 'gate_blocked', 'unconfigured', 'active', 'superseded'])

/** Upgrade preflight on the trusted opened connection, after backup and before migration writes.
 * 0042 has no explicit row scope; infer only one matching lifecycle, never repair a claimed hash.
 * This is not an authorization grant or forensic recovery service.
 */
export function validateRagStorageUpgrade(conn: Database.Database): void {
  if (!conn.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='index_manifests'").get()) return
  const fail = (): never => {
    throw new Error('RAG_V3_STORED_STATE_INVALID')
  }
  const manifests = conn.prepare(`SELECT r.id,r.state,r.member_hash,${manifestMembershipSql} membership,
    EXISTS(SELECT 1 FROM active_index a WHERE a.manifest_id=r.id) active,
    EXISTS(SELECT 1 FROM index_publications p WHERE p.to_manifest_id=r.id OR p.from_manifest_id=r.id) published FROM index_manifests r`)
  for (const row of manifests.iterate() as Iterable<{
    id: string
    state: string
    member_hash: string
    membership: string
    active: number
    published: number
  }>) {
    if (row.active && row.state !== 'active') fail()
    if ((sealedStates.has(row.state) || row.active || row.published) && payloadHash(row.membership) !== row.member_hash) fail()
  }
  if (conn.prepare(`SELECT 1 FROM eval_plans r WHERE r.frozen_at IS NOT NULL AND (${invalidFrozenPlanSql}) LIMIT 1`).get()) fail()
  for (const row of conn
    .prepare(
      `SELECT r.id,r.matrix_hash,(SELECT json_group_array(json_object('planId',plan_id,'caseId',case_id,'configurationId',configuration_id,'repetition',repetition))
    FROM (SELECT * FROM eval_expected_matrix WHERE plan_id=r.id ORDER BY case_id,configuration_id,repetition)) cells
    FROM eval_plans r WHERE r.frozen_at IS NOT NULL`
    )
    .iterate() as Iterable<{ id: string; matrix_hash: string; cells: string }>) {
    if (payloadHash(row.cells) !== row.matrix_hash) fail()
  }
  const payloads = new Map<string, { scope: string; hash: string }>()
  for (const p of conn.prepare('SELECT id,scope_key,content_hash,bytes FROM derived_payloads').iterate() as Iterable<{
    id: string
    scope_key: string
    content_hash: string
    bytes: Buffer
  }>) {
    try {
      parsePayloadScopeKey(p.scope_key)
    } catch {
      fail()
    }
    if (payloadHash(p.bytes) !== p.content_hash) fail()
    payloads.set(p.id, { scope: p.scope_key, hash: p.content_hash })
  }
  for (const rule of storedPayloadOwnership(conn)) {
    const columns = new Set((conn.pragma(`table_info(${rule.table})`) as { name: string }[]).map((c) => c.name))
    const references = rule.references.filter((ref) => columns.has(ref.column))
    if (!references.length) continue
    const hasScope = columns.has('payload_scope_key')
    const fields = new Set([
      ...(columns.has('id') ? ['id'] : []),
      ...references.flatMap((ref) => (ref.hashColumn ? [ref.column, ref.hashColumn] : [ref.column])),
      ...(rule.scopeColumn ? [rule.scopeColumn] : [])
    ])
    const ownerSql = rule.legacyOwner && !columns.has(rule.legacyOwner.beforeColumn) ? rule.legacyOwner.sql : rule.ownerSql
    const rows = conn.prepare(
      `SELECT ${[...fields].map((c) => 'r.' + c).join(',')},${hasScope ? 'r.payload_scope_key' : 'NULL'} row_scope,${ownerSql} expected_owner,${rule.scopeSql ?? 'NULL'} expected_scope FROM ${rule.table} r`
    )
    for (const row of rows.iterate() as Iterable<Record<string, string | null>>) {
      const scopes = new Set<string>()
      if (row.row_scope !== null) scopes.add(row.row_scope)
      for (const ref of references) {
        const id = row[ref.column]
        if (id === null) continue
        const p = payloads.get(id) ?? fail()
        scopes.add(p.scope)
        if (ref.hashColumn && p.hash !== row[ref.hashColumn]) fail()
      }
      if (scopes.size > 1) fail()
      if (scopes.size === 1) {
        const scope = [...scopes][0]
        const [type, id] = parsePayloadScopeKey(scope)
        if (JSON.stringify([type, id]) !== row.expected_owner || (rule.scopeColumn && scope !== row[rule.scopeColumn])) fail()
        if (rule.scopeSql && scope !== row.expected_scope) fail()
        if (hasScope && row.row_scope === null) fail()
      }
    }
  }
}
