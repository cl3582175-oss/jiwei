import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { SourceRef } from '../../src/shared/knowledgeHealth'

type Row = Record<string, unknown>
type Rows = (sql: string, ...args: string[]) => Row[]
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
const canonical = (value: unknown): unknown => {
  if (ArrayBuffer.isView(value)) {
    const bytes = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
    return { bytes: bytes.length, sha256: hash(bytes) }
  }
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, canonical(item)]))
  return value
}

/** Identical queries in the running App and after real process exit. This
 * module imports no Electron, native addon, Main owner, migration or writer. */
export function inspectFinalBuildTerminalRows(query: Rows, root: SourceRef, messageId: string) {
  const rows: Rows = (sql, ...args) => query(sql, ...args).map((row) => ({ ...row })),
    digest = (sql: string, ...args: string[]) => hash(JSON.stringify(canonical(rows(sql, ...args)))),
    tables = [
      'representation_revisions',
      'representation_units',
      'retrieval_projections',
      'retrieval_chunk_revisions',
      'derived_payloads',
      'source_input_epochs',
      'embedding_compatibility_epochs',
      'safe_audit_payloads',
      'representation_drafts',
      'representation_draft_edits',
      'manual_unit_constraints',
      'override_rebase_plans',
      'draft_change_plans',
      'draft_change_confirmations',
      'change_previews',
      'index_manifests',
      'index_manifest_entries',
      'active_index',
      'index_publications',
      'processing_recipe_selection',
      'processing_recipes',
      'parser_profiles',
      'embedding_profiles',
      'eval_plans',
      'eval_datasets',
      'eval_dataset_versions',
      'eval_cases',
      'eval_evidence_atoms',
      'eval_judge_studies',
      'eval_judge_human_reviews',
      'eval_runs',
      'eval_expected_matrix',
      'eval_execution_attempts',
      'eval_scoring_attempts',
      'eval_case_results',
      'eval_judge_studies',
      'eval_judge_human_reviews',
      'quality_gate_runs',
      'quality_gate_policies',
      'answer_feedback',
      'health_issues',
      'health_issue_occurrences',
      'health_issue_resolution_previews',
      'health_issue_resolution_receipts',
      'rag_runs',
      'messages',
      'conversations',
      'jobs',
      'job_input_proofs'
    ] as const,
    sourceRevisions = rows(
      'SELECT * FROM representation_revisions WHERE root_type=? AND root_id=? ORDER BY id',
      root.entityType,
      root.entityId
    ),
    sourceJobs = rows(
      "SELECT * FROM jobs WHERE json_extract(payload,'$.id')=? OR id IN (SELECT job_id FROM draft_change_confirmations) ORDER BY id",
      root.entityId
    ).map(({ payload, result, ...row }): Row & { payload: unknown; result: unknown } => ({
      ...row,
      payload: typeof payload === 'string' ? (JSON.parse(payload) as unknown) : payload,
      result: typeof result === 'string' ? (JSON.parse(result) as unknown) : result
    })),
    changes = rows('SELECT total_changes() n')[0].n
  return {
    changes,
    active: rows("SELECT manifest_id,sequence FROM active_index WHERE key='retrieval'")[0],
    sourceRevisions,
    sourceManifests: rows(
      `SELECT m.*,e.revision_id FROM index_manifests m JOIN index_manifest_entries e ON e.manifest_id=m.id
       WHERE e.root_type=? AND e.root_id=? ORDER BY m.id`,
      root.entityType,
      root.entityId
    ),
    sourceJobs,
    jobs: rows('SELECT id,kind,status,attempts,error FROM jobs ORDER BY id'),
    localEncodingAudits: rows(
      "SELECT id,action,result,count,safe_ref,created_at FROM safe_audit_payloads WHERE action='health_correction_vectors' ORDER BY id"
    ),
    drafts: rows('SELECT * FROM representation_drafts ORDER BY id'),
    draftSnapshots: rows(
      'SELECT d.id,p.content_hash,p.bytes FROM representation_drafts d JOIN derived_payloads p ON p.id=d.patches_payload_id ORDER BY d.id'
    ).map(({ id, content_hash, bytes }) => {
      if (!ArrayBuffer.isView(bytes)) throw new Error('FINALBUILD_DRAFT_SNAPSHOT_BYTES_REQUIRED')
      const value = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      if (hash(value) !== content_hash) throw new Error('FINALBUILD_DRAFT_SNAPSHOT_HASH_MISMATCH')
      return { id, contentHash: content_hash, snapshot: JSON.parse(value.toString()) as Record<string, unknown> }
    }),
    draftEvidence: rows('SELECT id FROM representation_drafts ORDER BY id').map(({ id }) => ({
      id,
      row: digest('SELECT * FROM representation_drafts WHERE id=?', String(id)),
      edits: digest('SELECT * FROM representation_draft_edits WHERE draft_id=? ORDER BY edit_sequence,id', String(id)),
      constraints: digest('SELECT * FROM manual_unit_constraints WHERE draft_id=? ORDER BY id', String(id)),
      bytes: digest(
        `SELECT * FROM derived_payloads WHERE id IN (
          SELECT patches_payload_id FROM representation_draft_edits WHERE draft_id=?
          UNION SELECT patch_payload_id FROM manual_unit_constraints WHERE draft_id=?) ORDER BY id`,
        String(id),
        String(id)
      ),
      payloads: rows(
        `SELECT p.id,p.content_hash,p.bytes FROM derived_payloads p WHERE p.id IN (
          SELECT patches_payload_id FROM representation_draft_edits WHERE draft_id=?
          UNION SELECT patch_payload_id FROM manual_unit_constraints WHERE draft_id=?) ORDER BY p.id`,
        String(id),
        String(id)
      ).map(({ bytes, ...payload }) => {
        if (!ArrayBuffer.isView(bytes)) throw new Error('FINALBUILD_DRAFT_PAYLOAD_BYTES_REQUIRED')
        const actualHash = hash(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))
        if (actualHash !== payload.content_hash) throw new Error('FINALBUILD_DRAFT_PAYLOAD_HASH_MISMATCH')
        return { ...payload, actualHash, bytes: bytes.byteLength }
      })
    })),
    previewEvidence: rows('SELECT id FROM change_previews ORDER BY id').map(({ id }) => ({
      id,
      row: digest('SELECT * FROM change_previews WHERE id=?', String(id)),
      plan: digest('SELECT * FROM draft_change_plans WHERE preview_id=?', String(id)),
      bytes: digest(
        'SELECT * FROM derived_payloads WHERE id IN (SELECT plan_payload_id FROM draft_change_plans WHERE preview_id=?) ORDER BY id',
        String(id)
      )
    })),
    rebasePlans: rows('SELECT * FROM override_rebase_plans ORDER BY id'),
    previews: rows('SELECT id,draft_id,action,consumed_at,availability FROM change_previews ORDER BY id'),
    changePlans: rows('SELECT * FROM draft_change_plans ORDER BY id'),
    selectors: rows('SELECT * FROM processing_recipe_selection ORDER BY selector'),
    recipes: rows('SELECT * FROM processing_recipes ORDER BY id'),
    parsers: rows('SELECT * FROM parser_profiles ORDER BY id'),
    embeddings: rows('SELECT * FROM embedding_profiles ORDER BY id'),
    counts: Object.fromEntries(
      ['eval_plans', 'eval_runs', 'eval_execution_attempts', 'eval_scoring_attempts'].map((table) => [
        table,
        rows(`SELECT count(*) n FROM ${table}`)[0].n
      ])
    ),
    plans: rows('SELECT id,plan_hash,baseline_manifest_id,candidate_manifest_id FROM eval_plans ORDER BY id'),
    runs: rows('SELECT id,eval_plan_id,job_id,status FROM eval_runs ORDER BY id'),
    hashes: {
      ...Object.fromEntries(
        tables.map((table) => [
          table,
          digest(`SELECT * FROM ${table} ORDER BY ${table === 'draft_change_confirmations' ? 'created_at,id' : 'rowid'}`)
        ])
      ),
      originalMessage: digest('SELECT * FROM messages WHERE id=?', messageId),
      originalCitations: digest("SELECT * FROM citation_entries WHERE scope_type='message' AND scope_id=? ORDER BY id", messageId),
      draftPayloadBytes: digest(
        `SELECT p.* FROM derived_payloads p WHERE p.id IN (
           SELECT patches_payload_id FROM representation_draft_edits UNION SELECT patch_payload_id FROM manual_unit_constraints
           UNION SELECT plan_payload_id FROM draft_change_plans) ORDER BY p.id`
      )
    }
  }
}
export type FinalBuildTerminalState = ReturnType<typeof inspectFinalBuildTerminalRows>

/** Called by the Playwright driver only after its owned Electron child exited.
 * Immutable SQLite is allowed only with no live DB handles and no WAL/SHM.
 * Failure to establish those conditions preserves evidence and fails closed. */
export async function inspectClosedFinalBuildTerminal(directory: string, root: SourceRef, messageId: string) {
  const database = join(realpathSync(directory), 'data/jiwei.db'),
    handles = spawnSync('/usr/sbin/lsof', ['-t', database], { encoding: 'utf8' }),
    fingerprint = () => ({ bytes: statSync(database).size, mtimeMs: statSync(database).mtimeMs, sha256: hash(readFileSync(database)) })
  if (handles.error || handles.status !== 1 || handles.stdout.trim() || existsSync(database + '-wal') || existsSync(database + '-shm'))
    throw new Error('FINALBUILD_CLOSED_DATABASE_WITHOUT_HANDLES_OR_WAL_REQUIRED')
  const before = fingerprint(),
    { DatabaseSync } = await import('node:sqlite'),
    uri = pathToFileURL(database)
  uri.searchParams.set('mode', 'ro')
  uri.searchParams.set('immutable', '1')
  const db = new DatabaseSync(uri.href, { readOnly: true })
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN')
    const changesBefore = (db.prepare('SELECT total_changes() n').get() as { n: number }).n
    const state = inspectFinalBuildTerminalRows((sql, ...args) => db.prepare(sql).all(...args), root, messageId)
    db.exec('ROLLBACK')
    const queryOnly = (db.prepare('PRAGMA query_only').get() as { query_only: number }).query_only,
      after = fingerprint()
    if (changesBefore !== 0 || state.changes !== 0 || queryOnly !== 1 || JSON.stringify(before) !== JSON.stringify(after))
      throw new Error('FINALBUILD_CLOSED_OBSERVER_MUST_NOT_WRITE')
    return {
      readonly: true as const,
      queryOnly,
      liveDatabaseHandles: 0 as const,
      walPresent: false as const,
      changesBefore,
      changesAfter: state.changes,
      databaseBefore: before,
      databaseAfter: after,
      state
    }
  } finally {
    db.close()
  }
}
