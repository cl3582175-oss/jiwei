import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { v7 as uuidv7 } from 'uuid'
import { payloadHash, putDerivedPayload, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { validateRagStorageUpgrade } from '../../../db/ragStorageIntegrity'

let conn: Database.Database
let priorMigrations: string
let nativeMigrations: string
const hash = payloadHash('native trace migration fixture')
const graphTables = [
  'rag_runs',
  'rag_stage_events',
  'rag_query_plans',
  'rag_candidates',
  'rag_context_plans',
  'model_evidence_attempts',
  'answer_evidence_links',
  'answer_feedback',
  'derived_payloads',
  'evidence_snapshots',
  'citation_entries',
  'representation_revisions',
  'retrieval_chunk_revisions',
  'index_manifests',
  'conversations',
  'messages',
  '__drizzle_migrations'
]

beforeAll(() => {
  priorMigrations = mkdtempSync(join(tmpdir(), 'jiwei-pre-native-trace-'))
  mkdirSync(join(priorMigrations, 'meta'))
  const journal = JSON.parse(readFileSync('resources/migrations/meta/_journal.json', 'utf8'))
  journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx < 62)
  writeFileSync(join(priorMigrations, 'meta/_journal.json'), JSON.stringify(journal))
  for (const entry of journal.entries) copyFileSync(`resources/migrations/${entry.tag}.sql`, join(priorMigrations, `${entry.tag}.sql`))
  nativeMigrations = mkdtempSync(join(tmpdir(), 'jiwei-native-trace-'))
  mkdirSync(join(nativeMigrations, 'meta'))
  const nativeJournal = JSON.parse(readFileSync('resources/migrations/meta/_journal.json', 'utf8'))
  nativeJournal.entries = nativeJournal.entries.filter((entry: { idx: number }) => entry.idx <= 62)
  writeFileSync(join(nativeMigrations, 'meta/_journal.json'), JSON.stringify(nativeJournal))
  for (const entry of nativeJournal.entries)
    copyFileSync(`resources/migrations/${entry.tag}.sql`, join(nativeMigrations, `${entry.tag}.sql`))
})
afterAll(() => {
  rmSync(priorMigrations, { recursive: true, force: true })
  rmSync(nativeMigrations, { recursive: true, force: true })
})
beforeEach(() => {
  conn = new Database(':memory:')
  conn.loadExtension(getLoadablePath())
  conn.pragma('foreign_keys=ON')
  registerPayloadFunctions(conn)
  migrate(drizzle(conn), { migrationsFolder: priorMigrations })
})
afterEach(() => conn.close())

function insert(table: string, values: Record<string, unknown>): string {
  const row = { id: uuidv7(), created_at: 1000, ...values }
  conn
    .prepare(
      `INSERT INTO ${table}(${Object.keys(row).join(',')}) VALUES(${Object.keys(row)
        .map(() => '?')
        .join(',')})`
    )
    .run(...Object.values(row))
  return row.id as string
}
function runValues(manifestId: string | null, id = uuidv7()) {
  return {
    id,
    original_query_hash: hash,
    scope_hash: hash,
    manifest_id: manifestId,
    config_hash: hash,
    intent: 'answer',
    status: 'done',
    retention: '{}',
    availability: 'available',
    updated_at: 1000
  }
}
function upgrade() {
  // This regression owns 0061 → 0062 and must not also apply later migrations.
  migrate(drizzle(conn), { migrationsFolder: nativeMigrations })
}
function graph() {
  return Object.fromEntries(graphTables.map((table) => [table, conn.prepare(`SELECT * FROM ${table} ORDER BY id`).all()]))
}
function schemaObjects() {
  return conn.prepare('SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name').all() as {
    type: string
    name: string
    tbl_name: string
    sql: string | null
  }[]
}
function inboundForeignKeys() {
  return conn
    .prepare(
      `SELECT m.name AS child, f.* FROM sqlite_master m JOIN pragma_foreign_key_list(m.name) f
    WHERE m.type='table' AND f."table"='rag_runs' ORDER BY m.name,f.id,f.seq`
    )
    .all()
}
function assertRollback(before: ReturnType<typeof graph>, schema: ReturnType<typeof schemaObjects>) {
  expect(graph()).toEqual(before)
  expect(schemaObjects()).toEqual(schema)
  expect(conn.pragma('foreign_keys', { simple: true })).toBe(1)
  expect(conn.pragma('defer_foreign_keys', { simple: true })).toBe(0)
  expect(conn.prepare("SELECT name FROM sqlite_temp_master WHERE name LIKE 'native_trace_%'").all()).toEqual([])
  expect(
    (conn.pragma('table_info(rag_runs)') as { name: string; notnull: number }[]).find((column) => column.name === 'manifest_id')?.notnull
  ).toBe(1)
}

/** Actual durable rows for every inbound FK, with independent run/source payload scopes. */
function seedGraph() {
  const chat = insert('conversations', { updated_at: 1000 })
  const message = insert('messages', {
    conversation_id: chat,
    role: 'assistant',
    content: 'Prior answer',
    status: 'done',
    updated_at: 1000
  })
  const manifest = insert('index_manifests', {
    member_hash: hash,
    lexical_binding: '{"state":"unavailable"}',
    vector_binding: '{"state":"vector_unavailable","reasonCode":"UNVERIFIED"}',
    strategy_hash: hash,
    purpose: 'ingest',
    state: 'building'
  })
  const run = uuidv7()
  const runScope = { ownerType: 'run' as const, ownerId: run, lifecycle: 'retained-trace-v1' }
  const query = 'An actual prior query 中文😀'
  const trace = JSON.stringify({ schemaVersion: 'migration-fixture', query, events: [] })
  const queryPayload = putDerivedPayload(conn, runScope, Buffer.from(query))
  const tracePayload = putDerivedPayload(conn, runScope, Buffer.from(trace))
  const planPayload = putDerivedPayload(conn, runScope, Buffer.from('{"actual":"prior plan"}'))
  const feedbackPayload = putDerivedPayload(conn, runScope, Buffer.from('Prior user feedback'))
  insert('rag_runs', {
    ...runValues(manifest, run),
    conversation_id: chat,
    message_id: message,
    payload_scope_key: JSON.stringify(['run', run, runScope.lifecycle]),
    query_payload_id: queryPayload,
    original_query_hash: payloadHash(query),
    trace_payload_id: tracePayload,
    trace_hash: payloadHash(trace)
  })
  insert('rag_stage_events', {
    run_id: run,
    sequence: 0,
    stage: 'retrieve',
    status: 'done',
    duration_ms: 12,
    input_summary: '{}',
    output_summary: '{}'
  })
  const queryPlan = insert('rag_query_plans', {
    run_id: run,
    original_query_hash: payloadHash(query),
    effective_scope_hash: hash,
    payload_scope_key: JSON.stringify(['run', run, runScope.lifecycle]),
    plan_payload_id: planPayload,
    planner_version: 'v1',
    budget: '{}',
    availability: 'available'
  })
  const root = uuidv7()
  const revision = insert('representation_revisions', {
    root_type: 'note',
    root_id: root,
    origin: 'machine',
    source_epoch: 0,
    content_hash: hash,
    author: 'machine',
    reason: 'FIXTURE',
    availability: 'available',
    updated_at: 1000
  })
  const sourceScope = { rootType: 'note' as const, rootId: root, lifecycle: 'source-history-v1' }
  const sourceText = 'Prior source body with a fact'
  const sourcePayload = putDerivedPayload(conn, sourceScope, Buffer.from(sourceText))
  const locationPayload = putDerivedPayload(conn, sourceScope, Buffer.from('{"page":3}'))
  const chunk = insert('retrieval_chunk_revisions', {
    revision_id: revision,
    logical_unit_id: uuidv7(),
    stable_owner_type: 'block',
    stable_owner_id: uuidv7(),
    kind: 'paragraph',
    ordinal: 0,
    ordered_span_refs: '[]',
    relations: '[]',
    manual_constraint_refs: '[]',
    enabled: 1,
    content_hash: payloadHash(sourceText),
    availability: 'available'
  })
  insert('rag_candidates', {
    run_id: run,
    stage: 'retrieve',
    channel: 'lexical',
    chunk_revision_id: chunk,
    raw_rank: 1,
    decision: 'selected'
  })
  const context = insert('rag_context_plans', {
    run_id: run,
    attempt: 1,
    step: 0,
    model_profile: '{}',
    token_ledger: '{}',
    evidence_selection: '[]',
    omission: '[]',
    facet_coverage: '{}'
  })
  const attempt = insert('model_evidence_attempts', {
    run_id: run,
    context_plan_id: context,
    attempt: 1,
    step: 0,
    protocol: 'openai',
    model_profile: '{}',
    ordered_evidence_refs: '[]',
    evidence_digest: hash,
    budget: '{}',
    truncation: '[]',
    send_status: 'accepted',
    http_status: 200,
    capture_state: 'complete'
  })
  const evidence = insert('evidence_snapshots', {
    vault_id: 'isolated-fixture',
    root_type: 'note',
    root_id: root,
    revision_id: revision,
    view: 'plain_text',
    spans: '[]',
    content_hash: payloadHash(sourceText),
    trust: 'data',
    provenance: '{}',
    navigation_target: '{}',
    payload_scope_key: JSON.stringify(['note', root, sourceScope.lifecycle]),
    body_payload_id: sourcePayload,
    auxiliary_payload_id: locationPayload,
    availability: 'available'
  })
  const citation = insert('citation_entries', {
    scope_type: 'message',
    scope_id: message,
    citation_no: 1,
    evidence_id: evidence,
    content_hash: payloadHash(sourceText),
    retired: 0
  })
  const link = insert('answer_evidence_links', {
    message_id: message,
    citation_entry_id: citation,
    run_id: run,
    attempt_id: attempt,
    revision_id: revision,
    payload_scope_key: JSON.stringify(['note', root, sourceScope.lifecycle]),
    location_payload_id: locationPayload,
    text_hash: hash,
    coverage_state: 'unknown',
    availability: 'available'
  })
  const feedback = insert('answer_feedback', {
    message_id: message,
    run_id: run,
    type: 'legacy-type',
    note_payload_id: feedbackPayload,
    evidence_refs: '[]',
    payload_scope_key: JSON.stringify(['run', run, runScope.lifecycle]),
    availability: 'available'
  })
  return {
    run,
    chat,
    message,
    manifest,
    queryPayload,
    tracePayload,
    planPayload,
    queryPlan,
    sourcePayload,
    locationPayload,
    evidence,
    link,
    feedbackPayload,
    feedback
  }
}

describe('T043 native trace manifest migration from a populated 0061 database', () => {
  it('allows a real NULL manifest while retaining a genuine foreign key and immutable run identity', () => {
    expect(() => insert('rag_runs', runValues(null))).toThrow('NOT NULL constraint failed')
    upgrade()
    const id = uuidv7(),
      scope = { ownerType: 'run' as const, ownerId: id, lifecycle: 'native-trace-v1' },
      query = 'Query on permanent native material',
      trace = '{"schemaVersion":"migration-fixture","reader":"native_scope"}',
      queryPayload = putDerivedPayload(conn, scope, Buffer.from(query)),
      tracePayload = putDerivedPayload(conn, scope, Buffer.from(trace)),
      run = insert('rag_runs', {
        ...runValues(null, id),
        payload_scope_key: JSON.stringify(['run', id, scope.lifecycle]),
        query_payload_id: queryPayload,
        original_query_hash: payloadHash(query),
        trace_payload_id: tracePayload,
        trace_hash: payloadHash(trace)
      })
    expect(conn.prepare('SELECT manifest_id,pinned FROM rag_runs WHERE id=?').get(run)).toEqual({ manifest_id: null, pinned: 0 })
    conn.prepare('UPDATE rag_runs SET pinned=1 WHERE id=?').run(run)
    expect(conn.prepare('SELECT pinned FROM rag_runs WHERE id=?').get(run)).toEqual({ pinned: 1 })
    for (const pinned of [-1, 2, null, 'invalid'])
      expect(() => conn.prepare('UPDATE rag_runs SET pinned=? WHERE id=?').run(pinned, run)).toThrow()
    conn.prepare('UPDATE rag_runs SET pinned=0 WHERE id=?').run(run)
    expect(conn.prepare('SELECT count(*) n FROM index_manifests').get()).toEqual({ n: 0 })
    expect(() => insert('rag_runs', runValues('invented-manifest'))).toThrow('FOREIGN KEY constraint failed')
    expect(() => conn.prepare('UPDATE rag_runs SET manifest_id=? WHERE id=?').run('invented-manifest', run)).toThrow()
    expect(() => conn.prepare('DELETE FROM rag_runs WHERE id=?').run(run)).toThrow()
    conn.prepare('DELETE FROM derived_payloads WHERE id IN (?,?)').run(queryPayload, tracePayload)
    expect(conn.prepare('SELECT manifest_id,query_payload_id,trace_payload_id,availability FROM rag_runs WHERE id=?').get(run)).toEqual({
      manifest_id: null,
      query_payload_id: null,
      trace_payload_id: null,
      availability: 'unavailable'
    })
    expect(conn.pragma('foreign_keys', { simple: true })).toBe(1)
    expect(conn.pragma('foreign_key_check')).toEqual([])
  })

  it('preserves every old row, hash, payload, inbound reference, trigger and index and remains idempotent', () => {
    seedGraph()
    validateRagStorageUpgrade(conn)
    const before = graph(),
      schema = schemaObjects(),
      foreignKeys = inboundForeignKeys()
    expect(foreignKeys).toHaveLength(7)
    upgrade()
    const after = graph()
    for (const table of graphTables.filter((name) => name !== '__drizzle_migrations' && name !== 'rag_runs'))
      expect(after[table], table).toEqual(before[table])
    expect(after.rag_runs).toEqual((before.rag_runs as object[]).map((row) => ({ ...row, pinned: 0 })))
    expect((after.__drizzle_migrations as unknown[]).length).toBe((before.__drizzle_migrations as unknown[]).length + 1)
    expect(schemaObjects().filter((item) => item.name !== 'rag_runs')).toEqual(schema.filter((item) => item.name !== 'rag_runs'))
    expect(inboundForeignKeys()).toEqual(foreignKeys)
    expect(conn.pragma('foreign_keys', { simple: true })).toBe(1)
    expect(conn.pragma('defer_foreign_keys', { simple: true })).toBe(0)
    expect(conn.pragma('foreign_key_check')).toEqual([])
    validateRagStorageUpgrade(conn)
    const once = graph()
    upgrade()
    expect(graph()).toEqual(once)
  })

  it('restores run/query/feedback ownership, byte hash guards and irreversible payload erasure', () => {
    const g = seedGraph()
    upgrade()
    expect(() => conn.prepare('UPDATE rag_runs SET original_query_hash=? WHERE id=?').run(hash, g.run)).toThrow()
    expect(() => conn.prepare('UPDATE rag_runs SET manifest_id=NULL WHERE id=?').run(g.run)).toThrow()
    expect(() => conn.prepare('UPDATE rag_runs SET trace_hash=? WHERE id=?').run(hash, g.run)).toThrow('TRACE_IDENTITY_IMMUTABLE')
    expect(() => conn.prepare('UPDATE rag_runs SET payload_scope_key=? WHERE id=?').run('["run","other","x"]', g.run)).toThrow()
    expect(() => insert('rag_runs', { ...runValues(null), trace_payload_id: g.tracePayload, trace_hash: hash })).toThrow(
      'TRACE_PAYLOAD_OWNER_OR_HASH_MISMATCH'
    )
    expect(() => insert('rag_runs', { ...runValues(null), query_payload_id: g.queryPayload })).toThrow('PAYLOAD_OWNER_OR_HASH_MISMATCH')
    expect(() =>
      insert('rag_query_plans', {
        run_id: g.run,
        original_query_hash: hash,
        effective_scope_hash: hash,
        planner_version: 'v1',
        budget: '{}',
        availability: 'available',
        payload_scope_key: '["run","other","x"]',
        plan_payload_id: g.planPayload
      })
    ).toThrow('PAYLOAD_OWNER_OR_HASH_MISMATCH')
    expect(() =>
      insert('answer_feedback', {
        message_id: g.message,
        run_id: g.run,
        type: 'other',
        evidence_refs: '[]',
        availability: 'available',
        payload_scope_key: '["run","other","x"]',
        note_payload_id: g.feedbackPayload
      })
    ).toThrow('PAYLOAD_OWNER_OR_HASH_MISMATCH')
    for (const id of [g.queryPayload, g.tracePayload, g.planPayload, g.feedbackPayload, g.sourcePayload, g.locationPayload])
      conn.prepare('DELETE FROM derived_payloads WHERE id=?').run(id)
    expect(conn.prepare('SELECT query_payload_id,trace_payload_id,availability FROM rag_runs WHERE id=?').get(g.run)).toEqual({
      query_payload_id: null,
      trace_payload_id: null,
      availability: 'unavailable'
    })
    expect(conn.prepare('SELECT plan_payload_id,availability FROM rag_query_plans WHERE id=?').get(g.queryPlan)).toEqual({
      plan_payload_id: null,
      availability: 'unavailable'
    })
    expect(conn.prepare('SELECT note_payload_id,availability FROM answer_feedback WHERE id=?').get(g.feedback)).toEqual({
      note_payload_id: null,
      availability: 'unavailable'
    })
    expect(
      conn.prepare('SELECT body_payload_id,auxiliary_payload_id,availability FROM evidence_snapshots WHERE id=?').get(g.evidence)
    ).toEqual({ body_payload_id: null, auxiliary_payload_id: null, availability: 'unavailable' })
    expect(conn.prepare('SELECT location_payload_id,availability FROM answer_evidence_links WHERE id=?').get(g.link)).toEqual({
      location_payload_id: null,
      availability: 'unavailable'
    })
    expect(() => conn.prepare('UPDATE rag_runs SET trace_payload_id=? WHERE id=?').run(g.tracePayload, g.run)).toThrow()
    expect(() => conn.prepare('UPDATE rag_runs SET query_payload_id=? WHERE id=?').run(g.queryPayload, g.run)).toThrow()
    expect(conn.pragma('foreign_key_check')).toEqual([])
  })

  it('rolls back replacement, schema, bytes and journal on an invalid final FK graph and keeps enforcement enabled', () => {
    seedGraph()
    conn.pragma('foreign_keys=OFF')
    insert('rag_stage_events', {
      run_id: 'missing-run',
      sequence: 0,
      stage: 'retrieve',
      status: 'done',
      duration_ms: 1,
      input_summary: '{}',
      output_summary: '{}'
    })
    conn.pragma('foreign_keys=ON')
    const before = graph(),
      schema = schemaObjects()
    expect(conn.pragma('foreign_key_check')).toHaveLength(1)
    expect(upgrade).toThrow()
    assertRollback(before, schema)
    expect(conn.pragma('foreign_key_check')).toHaveLength(1)
    expect(() =>
      insert('rag_stage_events', {
        run_id: 'another-missing-run',
        sequence: 0,
        stage: 'retrieve',
        status: 'done',
        duration_ms: 1,
        input_summary: '{}',
        output_summary: '{}'
      })
    ).toThrow('FOREIGN KEY constraint failed')
  })

  it.each([
    'CREATE INDEX custom_retained_run_index ON rag_runs(conversation_id)',
    "CREATE TRIGGER custom_retained_run_guard BEFORE UPDATE ON rag_runs BEGIN SELECT RAISE(ABORT,'custom guard'); END",
    'CREATE TABLE custom_run_child(id TEXT PRIMARY KEY, run_id TEXT REFERENCES rag_runs(id) ON DELETE CASCADE)'
  ])('fails closed without destroying an unrecognized schema object: %s', (sql) => {
    seedGraph()
    conn.exec(sql)
    const before = graph(),
      schema = schemaObjects()
    expect(upgrade).toThrow()
    assertRollback(before, schema)
    expect(conn.pragma('foreign_key_check')).toEqual([])
  })
})
