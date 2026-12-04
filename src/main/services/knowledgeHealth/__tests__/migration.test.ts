import { openBackupKnowledgeDatabase } from '../../../lib/backupManifest'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { validateRagStorageUpgrade } from '../../../db/ragStorageIntegrity'

let conn: Database.Database
beforeEach(() => {
  conn = new Database(':memory:')
  conn.loadExtension(getLoadablePath())
  conn.pragma('foreign_keys = ON')
  migrate(drizzle(conn), { migrationsFolder: 'resources/migrations' })
})
afterEach(() => conn.close())
describe('RAG v3 additive migration', () => {
  it('installs versioned storage without removing the legacy 512-dimensional index', () => {
    expect(conn.prepare("SELECT name FROM sqlite_master WHERE name='representation_revisions'").get()).toBeDefined()
    expect(conn.prepare("SELECT name FROM sqlite_master WHERE name='vec_chunks'").get()).toBeDefined()
  })
  it('T043 has a separate detachable trace payload so the original query hash remains the actual query hash', () => {
    const columns = conn.prepare('PRAGMA table_info(rag_runs)').all() as { name: string }[]
    expect(columns.map((column) => column.name)).toContain('trace_payload_id')
    expect(columns.map((column) => column.name)).toContain('trace_hash')
  })
})

describe('T060 answer feedback ownership', () => {
  it('rejects new submissions with a fake owner, run, type, hash or unbounded refs at the storage boundary', () => {
    conn.exec(`INSERT INTO conversations(id,created_at,updated_at) VALUES('feedback-chat',1,1);
      INSERT INTO messages(id,conversation_id,role,content,status,created_at,updated_at)
      VALUES('feedback-answer','feedback-chat','assistant','','done',1,1)`)
    const id = uuidv7(),
      base = {
        id,
        message_id: 'feedback-answer',
        run_id: null,
        payload_scope_key: JSON.stringify(['artifact', `answer_feedback:${id}`, 'answer-feedback-v1']),
        type: 'other',
        evidence_refs: '[]',
        request_hash: payloadHash('request'),
        availability: 'available'
      }
    for (const override of [
      { message_id: 'missing' },
      { type: 'incorrect' },
      { request_hash: 'not-a-hash' },
      { payload_scope_key: null },
      { evidence_refs: '{}' },
      { evidence_refs: JSON.stringify(Array(51).fill(uuidv7())) }
    ])
      expect(() => insert('answer_feedback', { ...base, ...override })).toThrow()
    const runId = insert('rag_runs', {
      message_id: 'some-other-answer',
      conversation_id: 'feedback-chat',
      manifest_id: manifest(),
      original_query_hash: hash,
      scope_hash: hash,
      config_hash: hash,
      intent: 'chat',
      status: 'complete',
      retention: '{}',
      availability: 'unavailable',
      updated_at: now
    })
    expect(() => insert('answer_feedback', { ...base, run_id: runId })).toThrow()
    expect(conn.prepare('SELECT count(*) n FROM answer_feedback').get()).toEqual({ n: 0 })
  })
  it('preserves existing run-owned feedback and payload guards through the actual migration', () => {
    const folder = mkdtempSync(join(tmpdir(), 'jiwei-pre-feedback-'))
    try {
      mkdirSync(join(folder, 'meta'))
      const journal = JSON.parse(readFileSync('resources/migrations/meta/_journal.json', 'utf8'))
      journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx < 60)
      writeFileSync(join(folder, 'meta/_journal.json'), JSON.stringify(journal))
      for (const entry of journal.entries) copyFileSync(`resources/migrations/${entry.tag}.sql`, join(folder, `${entry.tag}.sql`))
      conn.close()
      conn = new Database(':memory:')
      conn.loadExtension(getLoadablePath())
      conn.pragma('foreign_keys=ON')
      registerPayloadFunctions(conn)
      migrate(drizzle(conn), { migrationsFolder: folder })
      const runId = insert('rag_runs', {
          manifest_id: manifest(),
          original_query_hash: hash,
          scope_hash: hash,
          config_hash: hash,
          intent: 'chat',
          status: 'complete',
          retention: '{}',
          availability: 'unavailable',
          updated_at: now
        }),
        scope = { ownerType: 'run' as const, ownerId: runId, lifecycle: 'legacy-feedback' },
        noteId = putDerivedPayload(conn, scope, Buffer.from('Legacy user-authored feedback')),
        id = insert('answer_feedback', {
          message_id: uuidv7(),
          run_id: runId,
          payload_scope_key: JSON.stringify(['run', runId, scope.lifecycle]),
          note_payload_id: noteId,
          type: 'legacy-type',
          evidence_refs: '[]',
          availability: 'available'
        }),
        before = conn.prepare('SELECT * FROM answer_feedback WHERE id=?').get(id) as object,
        triggers = conn.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='answer_feedback' ORDER BY name").all()
      validateRagStorageUpgrade(conn)
      migrate(drizzle(conn), { migrationsFolder: 'resources/migrations' })
      expect(conn.prepare('SELECT * FROM answer_feedback WHERE id=?').get(id)).toEqual({ ...before, request_hash: null })
      expect(
        conn
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='answer_feedback' AND name<>'answer_feedback_submission_insert' AND name<>'answer_feedback_no_revive' ORDER BY name"
          )
          .all()
      ).toEqual(triggers)
      expect(readDerivedPayload(conn, noteId, scope)?.toString()).toBe('Legacy user-authored feedback')
      validateRagStorageUpgrade(conn)
      expect(() => conn.prepare('UPDATE answer_feedback SET run_id=NULL WHERE id=?').run(id)).toThrow()
      expect(() => conn.prepare('DELETE FROM answer_feedback WHERE id=?').run(id)).toThrow()
      expect(conn.pragma('foreign_key_check')).toEqual([])
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })
  it('stores feedback on a real legacy answer without inventing a retrieval run', () => {
    registerPayloadFunctions(conn)
    conn.exec(`INSERT INTO conversations(id,created_at,updated_at) VALUES('feedback-chat',1,1);
      INSERT INTO messages(id,conversation_id,role,content,status,created_at,updated_at)
      VALUES('feedback-answer','feedback-chat','assistant','Original local answer','done',1,1)`)
    const id = uuidv7(),
      scope = JSON.stringify(['artifact', `answer_feedback:${id}`, 'answer-feedback-v1']),
      noteId = uuidv7(),
      note = 'The original source gives a different condition.'
    expect(
      (conn.pragma('table_info(answer_feedback)') as { name: string; notnull: number }[]).find((c) => c.name === 'run_id')?.notnull
    ).toBe(0)
    conn
      .prepare('INSERT INTO derived_payloads(id,scope_key,content_hash,bytes,created_at) VALUES(?,?,?,?,1)')
      .run(noteId, scope, payloadHash(note), Buffer.from(note))
    conn
      .prepare(
        `INSERT INTO answer_feedback(id,message_id,run_id,payload_scope_key,type,note_payload_id,evidence_refs,
        request_hash,availability,created_at) VALUES(?,?,NULL,?,?,?,?,?,'available',1)`
      )
      .run(id, 'feedback-answer', scope, 'incomplete_answer', noteId, '[]', payloadHash('same feedback'))
    expect(conn.prepare('SELECT message_id,run_id,note_payload_id FROM answer_feedback WHERE id=?').get(id)).toEqual({
      message_id: 'feedback-answer',
      run_id: null,
      note_payload_id: noteId
    })
    expect(conn.prepare('SELECT count(*) n FROM rag_runs').get()).toEqual({ n: 0 })
    expect(() => conn.prepare('UPDATE answer_feedback SET request_hash=? WHERE id=?').run(payloadHash('replacement'), id)).toThrow()
    conn.prepare('DELETE FROM derived_payloads WHERE id=?').run(noteId)
    expect(conn.prepare('SELECT note_payload_id,payload_scope_key,availability FROM answer_feedback WHERE id=?').get(id)).toEqual({
      note_payload_id: null,
      payload_scope_key: scope,
      availability: 'unavailable'
    })
    expect(conn.pragma('foreign_key_check')).toEqual([])
  })
})

describe('retained bundle storage', () => {
  it('preserves legacy structural digests as unavailable identities without attaching a new body', () => {
    registerPayloadFunctions(conn)
    const contentHash = payloadHash(JSON.stringify({ relations: [], members: [] })),
      id = insert('evidence_bundles', { content_hash: contentHash, relations: '[]' })
    expect(
      conn
        .prepare('SELECT revision_id,payload_scope_key,body_payload_id,auxiliary_payload_id,availability FROM evidence_bundles WHERE id=?')
        .get(id)
    ).toEqual({
      revision_id: null,
      payload_scope_key: null,
      body_payload_id: null,
      auxiliary_payload_id: null,
      availability: 'unavailable'
    })
    expect(() =>
      insert('citation_entries', {
        scope_type: 'message',
        scope_id: 'legacy-message',
        citation_no: 1,
        bundle_id: id,
        content_hash: contentHash,
        retired: 0
      })
    ).not.toThrow()
    expect(() => conn.prepare("UPDATE evidence_bundles SET availability='available' WHERE id=?").run(id)).toThrow()
  })

  it('rejects cross-root, cross-lifecycle and wrong-hash bundle bytes and prevents reattachment after detach', () => {
    registerPayloadFunctions(conn)
    const rev = revision('bundle-note'),
      scope = { rootType: 'note' as const, rootId: 'bundle-note', lifecycle: 'bundle-lifecycle' },
      body = putDerivedPayload(conn, scope, Buffer.from('derived bundle body')),
      auxiliary = putDerivedPayload(conn, scope, Buffer.from('bundle metadata')),
      foreign = putDerivedPayload(
        conn,
        { rootType: 'note', rootId: 'other-note', lifecycle: 'bundle-lifecycle' },
        Buffer.from('derived bundle body')
      ),
      otherLifecycle = putDerivedPayload(conn, { ...scope, lifecycle: 'other-lifecycle' }, Buffer.from('bundle metadata')),
      valid = {
        content_hash: payloadHash('derived bundle body'),
        relations: '[]',
        revision_id: rev,
        payload_scope_key: JSON.stringify(['note', 'bundle-note', 'bundle-lifecycle']),
        body_payload_id: body,
        auxiliary_payload_id: auxiliary,
        availability: 'available'
      }
    expect(() => insert('evidence_bundles', { ...valid, body_payload_id: foreign })).toThrow('PAYLOAD_OWNER_OR_HASH_MISMATCH')
    expect(() => insert('evidence_bundles', { ...valid, content_hash: hash })).toThrow('PAYLOAD_OWNER_OR_HASH_MISMATCH')
    expect(() => insert('evidence_bundles', { ...valid, auxiliary_payload_id: otherLifecycle })).toThrow('PAYLOAD_OWNER_OR_HASH_MISMATCH')
    const id = insert('evidence_bundles', valid)
    conn.prepare('UPDATE evidence_bundles SET body_payload_id=NULL WHERE id=?').run(id)
    expect(conn.prepare('SELECT availability FROM evidence_bundles WHERE id=?').get(id)).toEqual({ availability: 'unavailable' })
    expect(() => conn.prepare('UPDATE evidence_bundles SET body_payload_id=? WHERE id=?').run(body, id)).toThrow(
      'BUNDLE_IDENTITY_IMMUTABLE'
    )
    expect(() => conn.prepare('UPDATE evidence_bundles SET auxiliary_payload_id=? WHERE id=?').run(otherLifecycle, id)).toThrow()
  })
})

import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import { payloadHash, putDerivedPayload, readDerivedPayload, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { backfillLegacyRepresentations } from '../../../db/legacyRepresentationBackfill'
import { validateRepresentationMetadata } from '../../../db/representationMetadata'
import { collectPhysicalIndex, createPhysicalIndex, purgeDerivedScope, validatePhysicalIndexes } from '../../../db/vectorIndexes'

const now = 1000
const hash = payloadHash('fixture')
function insert(table: string, values: Record<string, unknown>): string {
  const row = { id: uuidv7(), created_at: now, ...values }
  conn
    .prepare(
      `INSERT INTO ${table}(${Object.keys(row)
        .map((k) => `"${k}"`)
        .join(',')}) VALUES(${Object.keys(row)
        .map(() => '?')
        .join(',')})`
    )
    .run(...Object.values(row))
  return row.id as string
}
function revision(rootId = uuidv7()): string {
  return insert('representation_revisions', {
    root_type: 'note',
    root_id: rootId,
    origin: 'machine',
    source_epoch: 0,
    content_hash: hash,
    author: 'machine',
    reason: 'FIXTURE',
    availability: 'available',
    updated_at: now
  })
}
function chunk(rev: string, owner = uuidv7(), payload: string | null = null, contentHash = hash): string {
  return insert('retrieval_chunk_revisions', {
    payload_scope_key: payload
      ? (conn.prepare('SELECT scope_key FROM derived_payloads WHERE id=?').get(payload) as { scope_key: string }).scope_key
      : null,
    revision_id: rev,
    logical_unit_id: uuidv7(),
    stable_owner_type: 'block',
    stable_owner_id: owner,
    kind: 'paragraph',
    ordinal: 0,
    ordered_span_refs: '[]',
    body_payload_id: payload,
    relations: '[]',
    manual_constraint_refs: '[]',
    enabled: 1,
    content_hash: contentHash,
    availability: payload ? 'available' : 'unavailable'
  })
}
function profile(dimension = 512, metric = 'cosine'): { profileId: string; epochId: string } {
  const profileId = uuidv7()
  const frozen = JSON.stringify({
    id: profileId,
    model: { mode: 'local', artifactHash: hash, modelId: 'engineering-fixture-only' },
    adapter: 'fixture',
    adapterVersion: 'v1',
    normalizationVersion: 'v1',
    serializationVersion: 'v1',
    queryInstruction: '',
    documentInstruction: '',
    titleTemplate: '',
    contextTemplate: '',
    tokenizer: { id: 'fixture', version: 'v1', artifactHash: null, specialTokenRules: 'fixture' },
    maxInputTokens: { state: 'known', value: 512 },
    outputDimension: dimension,
    distanceMetric: metric,
    normalize: true,
    mrl: { enabled: false }
  })
  insert('embedding_profiles', {
    id: profileId,
    profile: frozen,
    profile_hash: payloadHash(frozen),
    output_dimension: dimension,
    distance_metric: metric
  })
  const epochId = insert('embedding_compatibility_epochs', {
    profile_id: profileId,
    policy_version: 'test-pinned-local',
    epoch: 1,
    served_identity: '{}',
    state: 'verified',
    reason_code: 'PINNED_LOCAL'
  })
  return { profileId, epochId }
}
function projection(chunkId: string, revisionId: string, profileId: string): string {
  return insert('retrieval_projections', {
    chunk_revision_id: chunkId,
    revision_id: revisionId,
    ordered_source_spans: '[]',
    encoding_spans: '[]',
    context_refs: '[]',
    embedding_profile_id: profileId,
    serialization_version: 'v1',
    actual_input_hash: hash,
    representation_context_hash: hash,
    token_measurement: '{"state":"unknown"}',
    coverage: '{}',
    index_state: 'building'
  })
}
function manifest(): string {
  return insert('index_manifests', {
    member_hash: hash,
    lexical_binding: '{"state":"unavailable"}',
    vector_binding: '{"state":"vector_unavailable","reasonCode":"UNVERIFIED"}',
    strategy_hash: hash,
    purpose: 'ingest',
    state: 'building'
  })
}
function note(id: string, excluded = 0): void {
  conn
    .prepare(`INSERT INTO notes(id,title,learned_at,edited_at,created_at,updated_at,ai_excluded) VALUES(?,'note',1,1,1,1,?)`)
    .run(id, excluded)
}
function block(noteId: string, text = '原始😀内容'): string {
  return insert('blocks', {
    note_id: noteId,
    kind: 'paragraph',
    section: 'row',
    position: 0,
    text,
    hash: payloadHash(text),
    updated_at: now
  })
}
function legacyChunk(ownerId: string, parentId: string, type = 'block', parentType = 'note'): void {
  conn
    .prepare('INSERT INTO chunks(owner_type,owner_id,parent_type,parent_id,hash,model,created_at) VALUES(?,?,?,?,?,?,?)')
    .run(type, ownerId, parentType, parentId, hash, 'legacy-unverified', now)
}
beforeEach(() => registerPayloadFunctions(conn))

function withPreNativeMigration(run: () => void) {
  const folder = mkdtempSync(join(tmpdir(), 'jiwei-pre58-'))
  try {
    mkdirSync(join(folder, 'meta'))
    const journal = JSON.parse(readFileSync('resources/migrations/meta/_journal.json', 'utf8'))
    journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx < 58)
    writeFileSync(join(folder, 'meta/_journal.json'), JSON.stringify(journal))
    for (const entry of journal.entries) copyFileSync(`resources/migrations/${entry.tag}.sql`, join(folder, `${entry.tag}.sql`))
    conn.close()
    conn = new Database(':memory:')
    conn.loadExtension(getLoadablePath())
    conn.pragma('foreign_keys=ON')
    registerPayloadFunctions(conn)
    migrate(drizzle(conn), { migrationsFolder: folder })
    run()
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

function seedPreNativeEvidenceGraph() {
  const rootId = uuidv7(),
    revisionId = revision(rootId),
    scope = { rootType: 'note' as const, rootId, lifecycle: 'legacy-retained' },
    body = putDerivedPayload(conn, scope, Buffer.from('legacy retained bytes </external-data>')),
    auxiliary = putDerivedPayload(conn, scope, Buffer.from('legacy auxiliary bytes')),
    evidence = insert('evidence_snapshots', {
      vault_id: 'legacy-vault',
      root_type: 'note',
      root_id: rootId,
      revision_id: revisionId,
      view: 'plain_text',
      spans: '[]',
      content_hash: payloadHash('legacy retained bytes </external-data>'),
      trust: 'data',
      provenance: '{}',
      navigation_target: '{}',
      payload_scope_key: JSON.stringify(['note', rootId, scope.lifecycle]),
      body_payload_id: body,
      auxiliary_payload_id: auxiliary,
      availability: 'available'
    }),
    bundleHash = payloadHash(JSON.stringify({ relations: [], members: [evidence] })),
    bundle = insert('evidence_bundles', { content_hash: bundleHash, relations: '[]' })
  insert('evidence_bundle_members', { bundle_id: bundle, evidence_id: evidence, ordinal: 0 })
  const citation = insert('citation_entries', {
    scope_type: 'message',
    scope_id: 'old-answer',
    citation_no: 1,
    evidence_id: evidence,
    content_hash: payloadHash('legacy retained bytes </external-data>'),
    retired: 0
  })
  insert('citation_entries', {
    scope_type: 'message',
    scope_id: 'old-answer',
    citation_no: 2,
    bundle_id: bundle,
    content_hash: bundleHash,
    retired: 0
  })
  const retainedBundle = uuidv7(),
    memberRefs = [{ type: 'evidence', evidenceId: evidence, contentHash: payloadHash('legacy retained bytes </external-data>') }],
    derived = JSON.stringify({ kind: 'derived_native_aggregate', orderedInputsHash: payloadHash(JSON.stringify(memberRefs)) }),
    derivedHash = payloadHash(derived),
    derivedBody = putDerivedPayload(conn, scope, Buffer.from(derived)),
    derivedAux = putDerivedPayload(
      conn,
      scope,
      Buffer.from(
        JSON.stringify({ schemaVersion: 'retained-citation-bundle-v1', bundleId: retainedBundle, contentHash: derivedHash, memberRefs })
      )
    )
  insert('evidence_bundles', {
    id: retainedBundle,
    content_hash: derivedHash,
    relations: '[]',
    revision_id: revisionId,
    payload_scope_key: JSON.stringify(['note', rootId, scope.lifecycle]),
    body_payload_id: derivedBody,
    auxiliary_payload_id: derivedAux,
    availability: 'available'
  })
  insert('evidence_bundle_members', { bundle_id: retainedBundle, evidence_id: evidence, ordinal: 0 })
  insert('citation_entries', {
    scope_type: 'message',
    scope_id: 'old-answer',
    citation_no: 3,
    bundle_id: retainedBundle,
    content_hash: derivedHash,
    retired: 0
  })
  const run = insert('rag_runs', {
      conversation_id: 'old-chat',
      message_id: 'old-answer',
      original_query_hash: hash,
      scope_hash: hash,
      manifest_id: manifest(),
      config_hash: hash,
      intent: 'answer',
      status: 'done',
      retention: '{}',
      availability: 'available',
      updated_at: now
    }),
    plan = insert('rag_context_plans', {
      run_id: run,
      attempt: 1,
      step: 0,
      model_profile: '{}',
      token_ledger: '{}',
      evidence_selection: '[]',
      omission: '[]',
      facet_coverage: '{}'
    }),
    attempt = insert('model_evidence_attempts', {
      run_id: run,
      context_plan_id: plan,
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
  insert('citation_send_members', {
    citation_entry_id: citation,
    attempt_id: attempt,
    step: 0,
    send_state: 'accepted',
    content_hash: payloadHash('legacy retained bytes </external-data>')
  })
  insert('answer_evidence_links', {
    payload_scope_key: JSON.stringify(['note', rootId, scope.lifecycle]),
    message_id: 'old-answer',
    citation_entry_id: citation,
    run_id: run,
    attempt_id: attempt,
    revision_id: revisionId,
    location_payload_id: auxiliary,
    text_hash: hash,
    coverage_state: 'unknown',
    availability: 'available'
  })
  return { evidence, body, auxiliary }
}

const retainedGraphTables = [
  'evidence_snapshots',
  'evidence_bundles',
  'evidence_bundle_members',
  'citation_entries',
  'citation_send_members',
  'answer_evidence_links',
  'derived_payloads',
  'representation_revisions',
  'rag_runs',
  'rag_context_plans',
  'model_evidence_attempts',
  '__drizzle_migrations'
]
function retainedGraph() {
  return Object.fromEntries(retainedGraphTables.map((table) => [table, conn.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]))
}

describe('native evidence upgrade from a populated 0057 database', () => {
  it('preserves every retained byte, ID and reference, restores all existing guards/indexes, and remains idempotent with foreign keys enabled', () =>
    withPreNativeMigration(() => {
      const { evidence, body } = seedPreNativeEvidenceGraph(),
        before = retainedGraph(),
        schema = conn.prepare("SELECT type,name FROM sqlite_master WHERE type IN ('trigger','index') ORDER BY type,name").all() as {
          type: string
          name: string
        }[]
      expect(conn.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      migrate(drizzle(conn), { migrationsFolder: 'resources/migrations' })
      const after = retainedGraph()
      for (const table of retainedGraphTables.filter(
        (table) => table !== '__drizzle_migrations' && table !== 'evidence_snapshots' && table !== 'rag_runs'
      ))
        expect(after[table]).toEqual(before[table])
      expect(after.rag_runs).toEqual((before.rag_runs as object[]).map((row) => ({ ...row, pinned: 0 })))
      expect(after.evidence_snapshots).toEqual(
        (before.evidence_snapshots as object[]).map((row) => ({ ...row, native_binding: null, web_binding: null }))
      )
      const migratedSchema = conn.prepare("SELECT type,name FROM sqlite_master WHERE type IN ('trigger','index') ORDER BY type,name").all()
      const migratedDraftGuards = new Map([
        ['sqlite_autoindex_draft_change_confirmations_1', 'governance_actions_identity'],
        ['draft_change_confirmations_job_id_unique', 'governance_actions_job'],
        ['draft_change_confirmations_preview_id_unique', 'governance_actions_preview'],
        ['draft_change_confirmations_key', 'governance_actions_replay'],
        ['draft_change_confirmation_valid', 'governance_actions_draft_confirmation_validate'],
        ['draft_change_confirmation_immutable', 'governance_actions_immutable'],
        ['draft_change_confirmation_retain', 'governance_actions_retain']
      ])
      for (const item of schema) {
        expect(migratedSchema).toContainEqual({ type: item.type, name: migratedDraftGuards.get(item.name) ?? item.name })
      }
      expect(conn.pragma('foreign_keys', { simple: true })).toBe(1)
      expect(conn.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      expect(() => conn.prepare('UPDATE evidence_snapshots SET content_hash=? WHERE id=?').run(hash, evidence)).toThrow()
      conn.prepare('DELETE FROM derived_payloads WHERE id=?').run(body)
      expect(conn.prepare('SELECT availability,body_payload_id FROM evidence_snapshots WHERE id=?').get(evidence)).toEqual({
        availability: 'unavailable',
        body_payload_id: null
      })
      expect(() => conn.prepare('UPDATE evidence_snapshots SET body_payload_id=? WHERE id=?').run(body, evidence)).toThrow()
      const once = retainedGraph()
      migrate(drizzle(conn), { migrationsFolder: 'resources/migrations' })
      expect(retainedGraph()).toEqual(once)
    }))

  it('rolls back table replacement, data and schema on an invalid final FK graph without disabling FK enforcement', () =>
    withPreNativeMigration(() => {
      seedPreNativeEvidenceGraph()
      conn.pragma('foreign_keys=OFF')
      insert('rag_context_plans', {
        run_id: 'missing-run',
        attempt: 1,
        step: 0,
        model_profile: '{}',
        token_ledger: '{}',
        evidence_selection: '[]',
        omission: '[]',
        facet_coverage: '{}'
      })
      conn.pragma('foreign_keys=ON')
      const before = retainedGraph(),
        schema = conn.prepare('SELECT type,name,sql FROM sqlite_master ORDER BY type,name').all()
      expect(() => migrate(drizzle(conn), { migrationsFolder: 'resources/migrations' })).toThrow()
      expect(retainedGraph()).toEqual(before)
      expect(conn.prepare('SELECT type,name,sql FROM sqlite_master ORDER BY type,name').all()).toEqual(schema)
      expect(conn.pragma('foreign_keys', { simple: true })).toBe(1)
      expect(conn.pragma('defer_foreign_keys', { simple: true })).toBe(0)
      expect(conn.prepare("SELECT name FROM sqlite_temp_master WHERE name='native_evidence_foreign_keys_valid'").get()).toBeUndefined()
      expect(() =>
        insert('rag_context_plans', {
          run_id: 'another-missing-run',
          attempt: 1,
          step: 0,
          model_profile: '{}',
          token_ledger: '{}',
          evidence_selection: '[]',
          omission: '[]',
          facet_coverage: '{}'
        })
      ).toThrow('FOREIGN KEY')
    }))
})

it('requires an exclusive safe native identity and matching byte ownership, then prevents identity changes and body resurrection', () => {
  const scope = { rootType: 'note' as const, rootId: 'native', lifecycle: 'native-lifecycle' },
    body = putDerivedPayload(conn, scope, Buffer.from('native body')),
    auxiliary = putDerivedPayload(conn, scope, Buffer.from('native metadata')),
    binding = {
      kind: 'transient_snapshot',
      requestId: uuidv7(),
      snapshotId: uuidv7(),
      textSnapshotHash: hash,
      originalHash: hash,
      nativeStateHash: hash,
      provenance: 'captured_native_state'
    },
    valid = {
      vault_id: 'vault',
      root_type: 'note',
      root_id: 'native',
      revision_id: null,
      native_binding: JSON.stringify(binding),
      view: 'native_capture',
      spans: '[]',
      content_hash: payloadHash('native body'),
      trust: 'data',
      provenance: '{}',
      navigation_target: '{}',
      payload_scope_key: JSON.stringify(['note', 'native', scope.lifecycle]),
      body_payload_id: body,
      auxiliary_payload_id: auxiliary,
      availability: 'available'
    }
  for (const change of [
    { native_binding: null },
    { revision_id: revision('native') },
    { native_binding: JSON.stringify({ ...binding, hidden: 'INLINE_SECRET' }) },
    { native_binding: JSON.stringify({ ...binding, nativeStateHash: payloadHash('wrong') }) },
    { root_type: 'source' },
    { view: 'source' },
    { spans: '[{}]' },
    { native_binding: JSON.stringify({ ...binding, requestId: 'arbitrary-id' }) }
  ])
    expect(() => insert('evidence_snapshots', { ...valid, ...change })).toThrow('EVIDENCE_INPUT_BINDING_INVALID')
  const foreign = putDerivedPayload(conn, { ...scope, rootId: 'other' }, Buffer.from('native body'))
  expect(() => insert('evidence_snapshots', { ...valid, body_payload_id: foreign })).toThrow('PAYLOAD_OWNER_OR_HASH_MISMATCH')
  expect(() => insert('evidence_snapshots', { ...valid, body_payload_id: null })).toThrow('EVIDENCE_BODY_UNAVAILABLE')
  const evidence = insert('evidence_snapshots', valid)
  expect(() =>
    conn
      .prepare('UPDATE evidence_snapshots SET native_binding=? WHERE id=?')
      .run(JSON.stringify({ ...binding, snapshotId: uuidv7() }), evidence)
  ).toThrow()
  purgeDerivedScope(conn, scope)
  expect(conn.prepare('SELECT body_payload_id,auxiliary_payload_id,availability FROM evidence_snapshots WHERE id=?').get(evidence)).toEqual(
    { body_payload_id: null, auxiliary_payload_id: null, availability: 'unavailable' }
  )
  const replacement = putDerivedPayload(conn, scope, Buffer.from('native body'))
  expect(() => conn.prepare('UPDATE evidence_snapshots SET body_payload_id=? WHERE id=?').run(replacement, evidence)).toThrow()
  expect(() => conn.prepare("UPDATE evidence_snapshots SET availability='available' WHERE id=?").run(evidence)).toThrow(
    'EVIDENCE_BODY_ENDED'
  )
})

it.each(['note', 'source'] as const)(
  'retains %s annotation-only identity without claiming an original document or native note state hash',
  (rootType) => {
    const scope = { rootType, rootId: 'annotation-root', lifecycle: 'annotation-lifecycle' },
      body = putDerivedPayload(conn, scope, Buffer.from('captured comment')),
      auxiliary = putDerivedPayload(conn, scope, Buffer.from('captured comment metadata')),
      binding = {
        kind: 'transient_snapshot',
        requestId: uuidv7(),
        snapshotId: uuidv7(),
        textSnapshotHash: hash,
        originalHash: null,
        nativeStateHash: null,
        provenance: 'captured_annotation_state'
      },
      valid = {
        vault_id: 'vault',
        root_type: rootType,
        root_id: scope.rootId,
        revision_id: null,
        native_binding: JSON.stringify(binding),
        view: 'native_capture',
        spans: '[]',
        content_hash: payloadHash('captured comment'),
        trust: 'data',
        provenance: '{}',
        navigation_target: '{}',
        payload_scope_key: JSON.stringify([rootType, scope.rootId, scope.lifecycle]),
        body_payload_id: body,
        auxiliary_payload_id: auxiliary,
        availability: 'available'
      }
    expect(() => insert('evidence_snapshots', valid)).not.toThrow()
    for (const change of [{ originalHash: hash }, { nativeStateHash: hash }])
      expect(() => insert('evidence_snapshots', { ...valid, native_binding: JSON.stringify({ ...binding, ...change }) })).toThrow(
        'EVIDENCE_INPUT_BINDING_INVALID'
      )
  }
)

describe('immutable identities and detachable payloads', () => {
  it('T043 binds diagnostic bytes to their own run, preserves query identity, and permits only payload detachment', () => {
    const id = uuidv7(),
      scope = { ownerType: 'run' as const, ownerId: id, lifecycle: 'trace-retention-v1' }
    const query = putDerivedPayload(conn, scope, Buffer.from('original query'))
    const trace = putDerivedPayload(conn, scope, Buffer.from('{"schemaVersion":"trace-test"}'))
    const other = putDerivedPayload(conn, { ...scope, ownerId: uuidv7() }, Buffer.from('{"schemaVersion":"trace-test"}'))
    const values = {
      id,
      payload_scope_key: JSON.stringify(['run', id, scope.lifecycle]),
      query_payload_id: query,
      original_query_hash: payloadHash('original query'),
      trace_payload_id: trace,
      trace_hash: payloadHash('{"schemaVersion":"trace-test"}'),
      scope_hash: hash,
      manifest_id: manifest(),
      config_hash: hash,
      intent: 'chat',
      status: 'partial',
      retention: '{}',
      availability: 'available',
      updated_at: now
    }
    expect(() => insert('rag_runs', { ...values, trace_payload_id: other })).toThrow('TRACE_PAYLOAD_OWNER_OR_HASH_MISMATCH')
    expect(() => insert('rag_runs', { ...values, trace_hash: hash })).toThrow('TRACE_PAYLOAD_OWNER_OR_HASH_MISMATCH')
    insert('rag_runs', values)
    expect(() => conn.prepare('UPDATE rag_runs SET trace_hash=? WHERE id=?').run(hash, id)).toThrow('TRACE_IDENTITY_IMMUTABLE')
    purgeDerivedScope(conn, scope)
    expect(
      conn.prepare('SELECT original_query_hash,trace_hash,query_payload_id,trace_payload_id,availability FROM rag_runs WHERE id=?').get(id)
    ).toEqual({
      original_query_hash: values.original_query_hash,
      trace_hash: values.trace_hash,
      query_payload_id: null,
      trace_payload_id: null,
      availability: 'unavailable'
    })
    const replacement = putDerivedPayload(conn, scope, Buffer.from('{"schemaVersion":"trace-test"}'))
    expect(() => conn.prepare('UPDATE rag_runs SET trace_payload_id=? WHERE id=?').run(replacement, id)).toThrow('TRACE_IDENTITY_IMMUTABLE')
  })
  it('rejects duplicate identity, bad foreign keys, changed revision/hash and cross-root membership', () => {
    const r = revision()
    expect(() => conn.prepare("UPDATE representation_revisions SET content_hash='other' WHERE id=?").run(r)).toThrow(
      'RAG_STORAGE_INVARIANT'
    )
    expect(() => conn.prepare('DELETE FROM representation_revisions WHERE id=?').run(r)).toThrow('RAG_STORAGE_INVARIANT')
    expect(() => chunk(uuidv7())).toThrow('FOREIGN KEY')
    const owner = uuidv7()
    chunk(r, owner)
    chunk(revision(), owner) // no owner-only uniqueness in the versioned path
    expect(() =>
      insert('index_manifest_entries', { manifest_id: manifest(), root_type: 'source', root_id: uuidv7(), revision_id: r })
    ).toThrow('RAG_STORAGE_INVARIANT')
    const p = profile()
    const c = chunk(r)
    expect(() => projection(c, revision(), p.profileId)).toThrow('RAG_STORAGE_INVARIANT')
  })
  it('hash checks and scopes bytes; purge detaches immutable revisions and cannot recover by retained hash', () => {
    const scope = { rootType: 'note' as const, rootId: uuidv7(), lifecycle: 'grant-1' }
    const bytes = Buffer.from('不可保留的正文😀')
    const id = putDerivedPayload(conn, scope, bytes, now)
    expect(putDerivedPayload(conn, scope, bytes, now)).toBe(id)
    const secondScope = { ...scope, lifecycle: 'grant-2' }
    const other = putDerivedPayload(conn, secondScope, bytes, now)
    expect(other).not.toBe(id)
    expect(readDerivedPayload(conn, id, secondScope)).toBeNull()
    expect(() =>
      insert('derived_payloads', { scope_key: JSON.stringify(['note', scope.rootId, 'bad']), content_hash: hash, bytes })
    ).toThrow('RAG_STORAGE_INVARIANT')
    expect(() => conn.prepare('UPDATE derived_payloads SET bytes=? WHERE id=?').run(Buffer.from('changed'), id)).toThrow(
      'RAG_STORAGE_INVARIANT'
    )
    const r = revision(scope.rootId)
    const c = chunk(r, uuidv7(), id, payloadHash(bytes))
    expect(() => chunk(revision(), uuidv7(), id, payloadHash(bytes))).toThrow('PAYLOAD_OWNER_OR_HASH_MISMATCH')
    purgeDerivedScope(conn, scope)
    expect(readDerivedPayload(conn, id, scope)).toBeNull()
    expect(readDerivedPayload(conn, other, secondScope)).toEqual(bytes)
    expect(conn.prepare('SELECT body_payload_id,content_hash,availability FROM retrieval_chunk_revisions WHERE id=?').get(c)).toEqual({
      body_payload_id: null,
      content_hash: payloadHash(bytes),
      availability: 'unavailable'
    })
    expect(() => conn.prepare('UPDATE retrieval_chunk_revisions SET body_payload_id=? WHERE id=?').run(other, c)).toThrow(
      'PAYLOAD_OWNER_OR_HASH_MISMATCH'
    )
  })
  it('makes unit trees acyclic by requiring an existing parent in the same immutable revision', () => {
    const r = revision()
    const base = {
      revision_id: r,
      unit_id: uuidv7(),
      logical_unit_id: uuidv7(),
      kind: 'p',
      ordinal: 0,
      content_hash: hash,
      availability: 'unknown'
    }
    expect(() => insert('representation_units', { ...base, parent_unit_id: base.unit_id })).toThrow('RAG_STORAGE_INVARIANT')
    insert('representation_units', base)
    expect(() => insert('representation_units', { ...base, id: uuidv7() })).toThrow('UNIQUE')
    expect(() =>
      insert('representation_units', { ...base, revision_id: revision(), unit_id: uuidv7(), parent_unit_id: base.unit_id })
    ).toThrow('RAG_STORAGE_INVARIANT')
  })
})

describe('physical vector indexes and independent lexical entries', () => {
  it('keeps legacy 512, candidate 384 and same-profile generations separate, including backup/restore', async () => {
    const a = profile(512),
      b = profile(384)
    const old = createPhysicalIndex(conn, a.profileId, a.epochId, 0, now)
    const next = createPhysicalIndex(conn, b.profileId, b.epochId, 0, now)
    const generation = createPhysicalIndex(conn, b.profileId, b.epochId, 1, now)
    for (const [table, dimension] of [
      ['vec_chunks', 512],
      [old.table_name, 512],
      [next.table_name, 384],
      [generation.table_name, 384]
    ] as const) {
      const vector = new Float32Array(dimension)
      vector[0] = 1
      conn.prepare(`INSERT INTO ${table}(rowid,embedding) VALUES(1,?)`).run(Buffer.from(vector.buffer))
      expect(conn.prepare(`SELECT rowid FROM ${table} WHERE embedding MATCH ? AND k=1`).get(Buffer.from(vector.buffer))).toEqual({
        rowid: 1
      })
    }
    expect(() =>
      conn.prepare(`INSERT INTO ${next.table_name}(rowid,embedding) VALUES(2,?)`).run(Buffer.from(new Float32Array(512).buffer))
    ).toThrow()
    validatePhysicalIndexes(conn)
    const dir = mkdtempSync(join(tmpdir(), 'rag-storage-'))
    try {
      const file = join(dir, 'backup.db')
      await conn.backup(file)
      const restored = openBackupKnowledgeDatabase(file)
      try {
        validatePhysicalIndexes(restored)
        expect(restored.prepare(`SELECT count(*) n FROM ${next.table_name}`).get()).toEqual({ n: 1 })
        expect(restored.prepare('SELECT count(*) n FROM vec_chunks').get()).toEqual({ n: 1 })
        restored.exec(`DROP TABLE ${next.table_name}`)
        expect(() => validatePhysicalIndexes(restored)).toThrow('VECTOR_CATALOG_INVALID')
      } finally {
        restored.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  it('rejects unsupported dimensions/metrics and expired epochs before allocating candidate tables', () => {
    expect(() => profile(0)).toThrow('RAG_STORAGE_INVARIANT')
    expect(() => profile(9000)).toThrow('RAG_STORAGE_INVARIANT')
    expect(() => profile(384, 'unknown')).toThrow('RAG_STORAGE_INVARIANT')
    const p = profile()
    conn.prepare('UPDATE embedding_compatibility_epochs SET lease_expires_at=? WHERE id=?').run(now, p.epochId)
    expect(() => createPhysicalIndex(conn, p.profileId, p.epochId, 0, now)).toThrow('EMBEDDING_SPACE_UNVERIFIED')
    expect(conn.prepare('SELECT count(*) n FROM vector_index_catalog').get()).toEqual({ n: 0 })
    expect(conn.prepare("SELECT name FROM sqlite_temp_master WHERE name LIKE 'rag_probe_%'").all()).toEqual([])
  })
  it('enforces projection/profile/epoch and per-physical projection/row identity', () => {
    const p = profile(),
      q = profile()
    const a = createPhysicalIndex(conn, p.profileId, p.epochId, 0, now),
      b = createPhysicalIndex(conn, p.profileId, p.epochId, 1, now)
    const r = revision(),
      c = chunk(r),
      proj = projection(c, r, p.profileId)
    const member = {
      projection_id: proj,
      chunk_revision_id: c,
      embedding_profile_id: p.profileId,
      compatibility_epoch: p.epochId,
      physical_index_id: a.id,
      actual_input_hash: hash,
      vec_rowid: 1,
      state: 'building'
    }
    insert('index_revision_entries', member)
    expect(() => insert('index_revision_entries', member)).toThrow('UNIQUE')
    insert('index_revision_entries', { ...member, physical_index_id: b.id })
    expect(() => insert('index_revision_entries', { ...member, embedding_profile_id: q.profileId })).toThrow('RAG_STORAGE_INVARIANT')
    expect(() => conn.prepare('UPDATE index_revision_entries SET physical_index_id=?').run(b.id)).toThrow('RAG_STORAGE_INVARIANT')
  })
  it('runs lexical-only matching and clears terms on payload erasure with no physical vector foreign key', () => {
    const scope = { rootType: 'note' as const, rootId: uuidv7(), lifecycle: 'lexical' }
    const payload = putDerivedPayload(conn, scope, Buffer.from('关键词编号 XJ-017'), now)
    const r = revision(scope.rootId),
      c = chunk(r, uuidv7(), payload, payloadHash('关键词编号 XJ-017'))
    const lexical = insert('lexical_index_catalog', { generation: 0, schema_hash: hash, serialization_version: 'v1', state: 'ready' })
    conn.prepare('INSERT INTO rag_lexical_fts(rowid,text,identifiers,fields) VALUES(1,?,?,?)').run('关键词编号 XJ-017', 'XJ-017', '')
    insert('lexical_index_entries', {
      lexical_index_id: lexical,
      chunk_revision_id: c,
      serialization_version: 'v1',
      actual_input_hash: hash,
      fts_rowid: 1,
      state: 'ready'
    })
    expect(conn.prepare("SELECT rowid FROM rag_lexical_fts WHERE rag_lexical_fts MATCH '关键词'").all()).toEqual([{ rowid: 1 }])
    expect(conn.prepare('SELECT count(*) n FROM vector_index_catalog').get()).toEqual({ n: 0 })
    purgeDerivedScope(conn, scope)
    expect(conn.prepare("SELECT rowid FROM rag_lexical_fts WHERE rag_lexical_fts MATCH '关键词'").all()).toEqual([])
    expect(conn.prepare('SELECT state FROM lexical_index_entries').get()).toEqual({ state: 'unavailable' })
  })
  it('preserves pinned physical tables during GC and permits explicit erasure without deleting the pin or identity', () => {
    const scope = { rootType: 'note' as const, rootId: uuidv7(), lifecycle: 'vectors' }
    const payload = putDerivedPayload(conn, scope, Buffer.from('fixture'), now)
    const r = revision(scope.rootId),
      c = chunk(r, uuidv7(), payload),
      p = profile()
    const proj = projection(c, r, p.profileId),
      physical = createPhysicalIndex(conn, p.profileId, p.epochId, 0, now)
    const vector = new Float32Array(512)
    vector[0] = 1
    conn.prepare(`INSERT INTO ${physical.table_name}(rowid,embedding) VALUES(1,?)`).run(Buffer.from(vector.buffer))
    insert('index_revision_entries', {
      projection_id: proj,
      chunk_revision_id: c,
      embedding_profile_id: p.profileId,
      compatibility_epoch: p.epochId,
      physical_index_id: physical.id,
      actual_input_hash: hash,
      vec_rowid: 1,
      state: 'ready'
    })
    const pin = insert('index_pins', { manifest_id: manifest(), physical_index_id: physical.id, owner_type: 'reader', owner_id: uuidv7() })
    expect(() => collectPhysicalIndex(conn, physical.id)).toThrow('VECTOR_INDEX_PINNED')
    expect(() => conn.prepare('DELETE FROM derived_payloads WHERE id=?').run(payload)).toThrow('VECTOR_ERASURE_REQUIRED')
    purgeDerivedScope(conn, scope)
    expect(conn.prepare(`SELECT count(*) n FROM ${physical.table_name}`).get()).toEqual({ n: 0 })
    expect(conn.prepare('SELECT id FROM index_pins WHERE id=?').get(pin)).toBeDefined()
    conn.prepare('DELETE FROM index_pins WHERE id=?').run(pin)
    collectPhysicalIndex(conn, physical.id)
    expect(conn.prepare('SELECT state FROM vector_index_catalog WHERE id=?').get(physical.id)).toEqual({ state: 'dropped' })
  })
})

describe('legacy equivalent backfill', () => {
  it('preserves current text/native identities/old rows, labels unknown provenance and restarts idempotently', () => {
    const id = uuidv7()
    note(id)
    const owner = block(id)
    legacyChunk(owner, id)
    conn.prepare('INSERT INTO note_docs(note_id,state,updated_at) VALUES(?,?,?)').run(id, Buffer.from('fixture-original-yjs-bytes'), now)
    const oldBlocks = conn.prepare('SELECT * FROM blocks').all(),
      oldChunks = conn.prepare('SELECT * FROM chunks').all()
    backfillLegacyRepresentations(conn, now)
    const first = conn.prepare('SELECT * FROM representation_revisions').all()
    backfillLegacyRepresentations(conn, now + 1)
    expect(conn.prepare('SELECT * FROM representation_revisions').all()).toEqual(first)
    expect(conn.prepare('SELECT * FROM blocks').all()).toEqual(oldBlocks)
    expect(conn.prepare('SELECT * FROM chunks').all()).toEqual(oldChunks)
    expect(conn.prepare('SELECT state FROM note_docs').get()).toEqual({ state: Buffer.from('fixture-original-yjs-bytes') })
    expect(conn.prepare('SELECT original_content_hash,parser_profile_id,origin FROM representation_revisions').get()).toEqual({
      original_content_hash: null,
      parser_profile_id: null,
      origin: 'legacy'
    })
    const body = conn
      .prepare('SELECT p.bytes FROM retrieval_chunk_revisions c JOIN derived_payloads p ON p.id=c.body_payload_id')
      .get() as { bytes: Buffer }
    expect(body.bytes.toString()).toBe('原始😀内容')
    expect(conn.prepare("SELECT legacy_id FROM legacy_representation_mappings WHERE legacy_type='block'").get()).toEqual({
      legacy_id: owner
    })
    expect(conn.prepare('SELECT * FROM active_index').all()).toEqual([])
    expect(conn.prepare('SELECT * FROM index_revision_entries').all()).toEqual([])
  })
  it('does not copy excluded/deleted bodies and rolls back a contradictory legacy identity instead of returning empty success', () => {
    const id = uuidv7()
    note(id, 1)
    const owner = block(id)
    legacyChunk(owner, id)
    backfillLegacyRepresentations(conn, now)
    expect(conn.prepare('SELECT count(*) n FROM derived_payloads').get()).toEqual({ n: 0 })
    expect(conn.prepare('SELECT availability FROM representation_units').get()).toEqual({ availability: 'restricted' })
  })
  it.each(['local', 'cloud', 'incognito', 'removed'])('keeps attachment-local eligibility distinct from %s denied persistence', (mode) => {
    const source = uuidv7()
    conn
      .prepare(
        `INSERT INTO sources(id,title,kind,space,ai_excluded,accessed_at,created_at,updated_at) VALUES(?,'private','text','attachment',1,1,1,1)`
      )
      .run(source)
    insert('source_segments', {
      source_id: source,
      ordinal: 0,
      kind: 'paragraph',
      locator: '{}',
      text: 'private-body',
      hash,
      updated_at: now
    })
    conn
      .prepare('INSERT INTO conversation_attachments(conversation_id,source_id,created_at) VALUES(?,?,1)')
      .run(mode === 'incognito' ? 'incognito-draft:fixture' : 'orphan:fixture', source)
    conn
      .prepare("INSERT INTO settings(key,value) VALUES('ai',?)")
      .run(JSON.stringify({ embedding: { mode: mode === 'cloud' ? 'cloud' : 'local' } }))
    if (mode === 'removed') conn.prepare('UPDATE conversation_attachments SET removed_at=? WHERE source_id=?').run(now, source)
    backfillLegacyRepresentations(conn, now)
    expect(conn.prepare('SELECT availability FROM representation_units').get()).toEqual({
      availability: mode === 'local' ? 'available' : 'restricted'
    })
    if (mode !== 'local') expect(conn.prepare('SELECT count(*) n FROM derived_payloads').get()).toEqual({ n: 0 })
  })
})

describe('frozen evaluation matrix and citation ledger', () => {
  function dataset(): { version: string; caseId: string } {
    const datasetId = insert('eval_datasets', { name: 'fixture', updated_at: now })
    const version = insert('eval_dataset_versions', {
      dataset_id: datasetId,
      version: 1,
      collection_hash: hash,
      state: 'draft',
      annotation_provenance: '{}'
    })
    const caseId = insert('eval_cases', {
      version_id: version,
      scenario: 'boundary',
      format: 'text',
      scope: '{}',
      expected_atom_refs: '[]',
      must_pass: 1,
      author: 'human',
      status: 'confirmed',
      availability: 'unavailable'
    })
    conn.prepare("UPDATE eval_dataset_versions SET frozen_at=?,state='frozen' WHERE id=?").run(now, version)
    return { version, caseId }
  }
  function plan(version: string): string {
    return insert('eval_plans', {
      dataset_version_id: version,
      configurations: '[{"id":"baseline"},{"id":"candidate"}]',
      baseline_manifest_id: manifest(),
      candidate_manifest_id: manifest(),
      model_hash: hash,
      strategy_hash: hash,
      control_hash: hash,
      repetitions: 2,
      budget: '{}',
      matrix_hash: hash,
      result_selection_policy: '{"selection":"first_valid_completion"}',
      model_profile_id: uuidv7(),
      metric_version: 'v1',
      gate_policy_id: insert('quality_gate_policies', {
        policy_version: 'v1',
        mandatory_checks: '[]',
        must_pass_case_rules: '{}',
        scenario_thresholds: '{}',
        sample_rules: '{}'
      }),
      judge_prompt_hash: hash,
      judge_parser_hash: hash,
      plan_hash: hash
    })
  }
  it('freezes a complete case × configuration × repetition denominator and appends distinct execution/scoring attempts', () => {
    const d = dataset(),
      planId = plan(d.version)
    expect(() => conn.prepare('UPDATE eval_dataset_versions SET collection_hash=? WHERE id=?').run('other', d.version)).toThrow(
      'RAG_STORAGE_INVARIANT'
    )
    const base = {
      plan_id: planId,
      dataset_version_id: d.version,
      case_id: d.caseId,
      configuration_id: 'baseline',
      repetition: 1,
      source_bindings: '[]'
    }
    const cell = insert('eval_expected_matrix', base)
    expect(() => insert('eval_expected_matrix', base)).toThrow('UNIQUE')
    expect(() => insert('eval_expected_matrix', { ...base, configuration_id: 'unknown' })).toThrow('RAG_STORAGE_INVARIANT')
    expect(() => conn.prepare('UPDATE eval_plans SET frozen_at=? WHERE id=?').run(now, planId)).toThrow()
    for (const [configuration_id, repetition] of [
      ['baseline', 2],
      ['candidate', 1],
      ['candidate', 2]
    ])
      insert('eval_expected_matrix', { ...base, configuration_id, repetition })
    const cells = conn
      .prepare(
        'SELECT plan_id planId,case_id caseId,configuration_id configurationId,repetition FROM eval_expected_matrix WHERE plan_id=? ORDER BY case_id,configuration_id,repetition'
      )
      .all(planId)
    conn.prepare('UPDATE eval_plans SET matrix_hash=?,frozen_at=? WHERE id=?').run(payloadHash(JSON.stringify(cells)), now, planId)
    expect(() => conn.prepare('UPDATE eval_plans SET repetitions=3 WHERE id=?').run(planId)).toThrow('EVAL_MATRIX_COHERENCE_INVALID')
    expect(() => conn.prepare('DELETE FROM eval_expected_matrix WHERE id=?').run(cell)).toThrow('RAG_STORAGE_INVARIANT')
    const run = insert('eval_runs', {
      eval_plan_id: planId,
      parser_version: 'v1',
      metric_version: 'v1',
      status: 'running',
      budget: '{}',
      updated_at: now
    })
    const execution = insert('eval_execution_attempts', {
      run_id: run,
      matrix_cell_id: cell,
      attempt: 1,
      status: 'complete',
      trace_refs: '[]'
    })
    const scoring = insert('eval_scoring_attempts', {
      execution_attempt_id: execution,
      attempt: 1,
      judge_type: 'human',
      judge_profile: '{}',
      metric_version: 'v1',
      status: 'complete'
    })
    const values = {
      matrix_cell_id: cell,
      run_id: run,
      execution_attempt_id: execution,
      scoring_attempt_id: scoring,
      dimension: 'retrieval',
      status: 'complete',
      raw_score: 0,
      effective_score: 0,
      case_verdict: 'fail',
      trace_refs: '[]',
      judge_type: 'human'
    }
    const result = insert('eval_case_results', values)
    expect(() => conn.prepare('UPDATE eval_case_results SET effective_score=1 WHERE id=?').run(result)).toThrow('RAG_STORAGE_INVARIANT')
    expect(() => insert('eval_case_results', { ...values, matrix_cell_id: uuidv7() })).toThrow('RAG_STORAGE_INVARIANT')
    const scoring2 = insert('eval_scoring_attempts', {
      execution_attempt_id: execution,
      attempt: 2,
      judge_type: 'human',
      judge_profile: '{}',
      metric_version: 'v1',
      status: 'complete'
    })
    insert('eval_case_results', { ...values, scoring_attempt_id: scoring2 })
    expect(conn.prepare('SELECT count(*) n FROM eval_expected_matrix WHERE plan_id=?').get(planId)).toEqual({ n: 4 })
    expect(conn.prepare('SELECT count(*) n FROM eval_case_results').get()).toEqual({ n: 2 })
    const other = dataset()
    expect(() => insert('eval_expected_matrix', { ...base, plan_id: plan(d.version), case_id: other.caseId })).toThrow(
      'RAG_STORAGE_INVARIANT'
    )
  })
  it('keeps citation numbers immutable and monotonic across retired attempts', () => {
    const rootId = uuidv7(),
      r = revision(rootId)
    const evidence = insert('evidence_snapshots', {
      vault_id: uuidv7(),
      root_type: 'note',
      root_id: rootId,
      revision_id: r,
      view: 'source',
      spans: '[]',
      content_hash: hash,
      trust: 'data',
      provenance: '{}',
      navigation_target: '{}',
      availability: 'unavailable'
    })
    const scope = uuidv7()
    const values = { scope_type: 'message', scope_id: scope, citation_no: 1, evidence_id: evidence, content_hash: hash, retired: 0 }
    const citation = insert('citation_entries', values)
    conn.prepare('UPDATE citation_entries SET retired=1 WHERE id=?').run(citation)
    expect(() => insert('citation_entries', values)).toThrow('RAG_STORAGE_INVARIANT')
    expect(() => conn.prepare('UPDATE citation_entries SET content_hash=? WHERE id=?').run('changed', citation)).toThrow(
      'RAG_STORAGE_INVARIANT'
    )
    expect(() => conn.prepare('UPDATE citation_entries SET retired=0 WHERE id=?').run(citation)).toThrow('RAG_STORAGE_INVARIANT')
    insert('citation_entries', { ...values, citation_no: 2 })
    expect(() => conn.prepare('DELETE FROM citation_entries WHERE id=?').run(citation)).toThrow('RAG_STORAGE_INVARIANT')
  })
  it('freezes vector binding and checks full membership digest before candidate readiness', () => {
    const id = manifest()
    expect(() =>
      conn
        .prepare('UPDATE index_manifests SET vector_binding=? WHERE id=?')
        .run('{"state":"vector_unavailable","reasonCode":"changed"}', id)
    ).toThrow('RAG_STORAGE_INVARIANT')
    expect(() => conn.prepare("UPDATE index_manifests SET state='candidate_ready' WHERE id=?").run(id)).toThrow(
      'MANIFEST_MEMBER_HASH_MISMATCH'
    )
    const binding = {
      lexicalBinding: { state: 'unavailable' },
      vectorBinding: { state: 'vector_unavailable', reasonCode: 'UNVERIFIED' },
      roots: [],
      projections: [],
      lexical: []
    }
    const valid = insert('index_manifests', {
      member_hash: payloadHash(JSON.stringify(binding)),
      lexical_binding: JSON.stringify(binding.lexicalBinding),
      vector_binding: JSON.stringify(binding.vectorBinding),
      strategy_hash: hash,
      purpose: 'ingest',
      state: 'building'
    })
    conn.prepare("UPDATE index_manifests SET state='candidate_ready' WHERE id=?").run(valid)
    expect(() =>
      insert('index_manifest_entries', { manifest_id: valid, root_type: 'note', root_id: uuidv7(), revision_id: revision() })
    ).toThrow('RAG_STORAGE_INVARIANT')
  })
})

describe('storage boundary regressions', () => {
  it('keeps positional metadata free of copied source quotes and supports non-root lifecycle scopes', () => {
    const r = revision(),
      c = chunk(r),
      p = profile()
    expect(() =>
      insert('retrieval_projections', {
        chunk_revision_id: c,
        revision_id: r,
        ordered_source_spans: '[{"location":{"quote":"private text"}}]',
        encoding_spans: '[]',
        context_refs: '[]',
        embedding_profile_id: p.profileId,
        serialization_version: 'v1',
        actual_input_hash: hash,
        representation_context_hash: hash,
        token_measurement: '{}',
        coverage: '{}',
        index_state: 'building'
      })
    ).toThrow('INLINE_BODY_FORBIDDEN')
    const ownerId = uuidv7()
    for (const ownerType of ['run', 'dataset_version', 'artifact'] as const) {
      const scope =
        ownerType === 'artifact'
          ? { ownerType, ownerId: `claim_review:${ownerId}` as const, lifecycle: 'retention' }
          : { ownerType, ownerId, lifecycle: 'retention' }
      const id = putDerivedPayload(conn, scope, Buffer.from('question/evidence/answer'), now)
      expect(readDerivedPayload(conn, id, scope)?.toString()).toBe('question/evidence/answer')
      purgeDerivedScope(conn, scope)
      expect(readDerivedPayload(conn, id, scope)).toBeNull()
    }
  })
  it('preserves segment heading/location and annotation/asset bytes without rewriting source tables', () => {
    const sourceId = uuidv7()
    conn.prepare(`INSERT INTO sources(id,title,kind,accessed_at,created_at,updated_at) VALUES(?,'source','text',1,1,1)`).run(sourceId)
    const seg = insert('source_segments', {
      source_id: sourceId,
      ordinal: 1,
      kind: 'paragraph',
      locator: '{"page":2,"quote":"位置"}',
      text: '分段正文',
      heading: '原始标题',
      hash,
      updated_at: now
    })
    legacyChunk(seg, sourceId, 'segment', 'source')
    const annotation = insert('annotations', {
      target_type: 'source',
      target_id: sourceId,
      selector: '{"quote":"原引用"}',
      motivation: 'commenting',
      body: '原始批注',
      updated_at: now
    })
    legacyChunk(annotation, sourceId, 'annotation', 'source')
    const n = uuidv7()
    note(n)
    const assetId = payloadHash('image-bytes')
    conn
      .prepare('INSERT INTO asset_texts(asset_id,text,engine,updated_at) VALUES(?,?,?,?)')
      .run(assetId, '图片识别原文', 'legacy-engine', now)
    const image = `${n}:${uuidv7()}:${assetId}`
    conn.prepare('INSERT INTO note_asset_blocks(id,note_id,asset_id,block_id) VALUES(?,?,?,?)').run(image, n, assetId, uuidv7())
    legacyChunk(image, n, 'asset', 'note')
    const original = conn.prepare('SELECT * FROM source_segments').all()
    backfillLegacyRepresentations(conn, now)
    expect(() => validateRepresentationMetadata(conn)).not.toThrow()
    expect(conn.prepare('SELECT * FROM source_segments').all()).toEqual(original)
    const bodies = conn
      .prepare('SELECT p.bytes FROM retrieval_chunk_revisions c JOIN derived_payloads p ON p.id=c.body_payload_id')
      .all() as { bytes: Buffer }[]
    expect(bodies.map((b) => b.bytes.toString()).sort()).toEqual(['分段正文', '原始批注', '图片识别原文'].sort())
    const segment = conn
      .prepare(
        "SELECT p.bytes FROM representation_units u JOIN derived_payloads p ON p.id=u.location_payload_id WHERE json_extract(u.legacy_identity,'$.type')='segment'"
      )
      .get() as { bytes: Buffer }
    expect(JSON.parse(segment.bytes.toString())).toEqual({ heading: '原始标题', locator: '{"page":2,"quote":"位置"}' })
  })
  it('rejects a catalog-less physical table during recovery', () => {
    conn.exec(`CREATE VIRTUAL TABLE rag_vec_${uuidv7().replaceAll('-', '')} USING vec0(embedding float[384] distance_metric=cosine)`)
    expect(() => validatePhysicalIndexes(conn)).toThrow('VECTOR_CATALOG_INVALID')
  })
})

describe('review regressions: sealed identities and body ownership', () => {
  it('cannot reopen a sealed manifest or activate through an intermediate failed state', () => {
    const bindings = {
      lexicalBinding: { state: 'unavailable' },
      vectorBinding: { state: 'vector_unavailable', reasonCode: 'UNVERIFIED' },
      roots: [],
      projections: [],
      lexical: []
    }
    const ready = insert('index_manifests', {
      member_hash: payloadHash(JSON.stringify(bindings)),
      lexical_binding: JSON.stringify(bindings.lexicalBinding),
      vector_binding: JSON.stringify(bindings.vectorBinding),
      strategy_hash: hash,
      purpose: 'ingest',
      state: 'building'
    })
    conn.prepare("UPDATE index_manifests SET state='candidate_ready' WHERE id=?").run(ready)
    expect(() => conn.prepare("UPDATE index_manifests SET state='building' WHERE id=?").run(ready)).toThrow()
    const broken = manifest()
    conn.prepare("UPDATE index_manifests SET state='failed' WHERE id=?").run(broken)
    expect(() => conn.prepare("UPDATE index_manifests SET state='active' WHERE id=?").run(broken)).toThrow()
  })
  it('cannot move a draft case or gold atom into a frozen dataset', () => {
    const dataset = insert('eval_datasets', { name: 'review', updated_at: now })
    const draft = insert('eval_dataset_versions', {
      dataset_id: dataset,
      version: 1,
      collection_hash: hash,
      state: 'draft',
      annotation_provenance: '{}'
    })
    const frozen = insert('eval_dataset_versions', {
      dataset_id: dataset,
      version: 2,
      collection_hash: hash,
      state: 'draft',
      annotation_provenance: '{}'
    })
    conn.prepare("UPDATE eval_dataset_versions SET frozen_at=?,state='frozen' WHERE id=?").run(now, frozen)
    const c = insert('eval_cases', {
      version_id: draft,
      scenario: 'review',
      format: 'text',
      scope: '{}',
      expected_atom_refs: '[]',
      must_pass: 1,
      author: 'human',
      status: 'draft',
      availability: 'unavailable'
    })
    expect(() => conn.prepare('UPDATE eval_cases SET version_id=? WHERE id=?').run(frozen, c)).toThrow()
    const atom = insert('eval_evidence_atoms', {
      dataset_version_id: draft,
      source_key: 'review',
      root_type: 'note',
      root_id: uuidv7(),
      original_hash: hash,
      native_spans: '[]',
      units: '[]',
      equivalence_policy: '{}',
      human_origin: '{}',
      availability: 'unavailable'
    })
    expect(() => conn.prepare('UPDATE eval_evidence_atoms SET dataset_version_id=? WHERE id=?').run(frozen, atom)).toThrow()
  })
  it('rejects evidence bytes owned by a different source even with valid foreign keys', () => {
    const a = uuidv7(),
      b = uuidv7(),
      r = revision(a)
    const payload = putDerivedPayload(conn, { rootType: 'note', rootId: b, lifecycle: 'review' }, Buffer.from('body'), now)
    const payloadScope = JSON.stringify(['note', b, 'review'])
    expect(() =>
      insert('evidence_snapshots', {
        payload_scope_key: payloadScope,
        vault_id: uuidv7(),
        root_type: 'note',
        root_id: a,
        revision_id: r,
        view: 'source',
        spans: '[]',
        content_hash: payloadHash('different'),
        trust: 'data',
        provenance: '{}',
        navigation_target: '{}',
        body_payload_id: payload,
        availability: 'available'
      })
    ).toThrow()
  })
})

describe('review fix valid paths and independent bypass checks', () => {
  function readyManifest(purpose = 'ingest'): string {
    const bindings = {
      lexicalBinding: { state: 'unavailable' },
      vectorBinding: { state: 'vector_unavailable', reasonCode: 'UNVERIFIED' },
      roots: [],
      projections: [],
      lexical: []
    }
    const id = insert('index_manifests', {
      member_hash: payloadHash(JSON.stringify(bindings)),
      lexical_binding: JSON.stringify(bindings.lexicalBinding),
      vector_binding: JSON.stringify(bindings.vectorBinding),
      strategy_hash: hash,
      purpose,
      state: 'building'
    })
    conn.prepare("UPDATE index_manifests SET state='candidate_ready' WHERE id=?").run(id)
    return id
  }
  it('allows ingest, gated correction, rejection and rollback while every activation stays sealed', () => {
    const id = readyManifest()
    conn.prepare("UPDATE index_manifests SET state='active' WHERE id=?").run(id)
    conn.prepare("INSERT INTO active_index(key,manifest_id,sequence) VALUES('retrieval',?,1)").run(id)
    expect(() => conn.prepare("UPDATE index_manifests SET state='building' WHERE id=?").run(id)).toThrow('MANIFEST_TRANSITION_INVALID')
    const failed = manifest()
    conn.prepare("UPDATE index_manifests SET state='failed' WHERE id=?").run(failed)
    expect(() => conn.prepare("UPDATE active_index SET manifest_id=?,sequence=2 WHERE key='retrieval'").run(failed)).toThrow(
      'ACTIVE_MANIFEST_INVALID'
    )
    expect(() => conn.prepare("UPDATE index_manifests SET state='candidate_ready' WHERE id=?").run(failed)).toThrow()
    const correction = readyManifest('health_correction')
    expect(() => conn.prepare("UPDATE index_manifests SET state='active' WHERE id=?").run(correction)).toThrow('MANIFEST_GATE_REQUIRED')
    for (const state of ['evaluating', 'gate_passed', 'active'])
      conn.prepare('UPDATE index_manifests SET state=? WHERE id=?').run(state, correction)
    conn.prepare("UPDATE active_index SET manifest_id=?,sequence=2 WHERE key='retrieval'").run(correction)
    conn.prepare("UPDATE index_manifests SET state='superseded' WHERE id=?").run(id)
    conn.prepare("UPDATE index_manifests SET state='active' WHERE id=?").run(id)
    conn.prepare("UPDATE active_index SET manifest_id=?,sequence=3 WHERE key='retrieval'").run(id)
    for (const state of ['rejecting', 'rejected']) conn.prepare('UPDATE index_manifests SET state=? WHERE id=?').run(state, failed)
    expect(() => conn.prepare("UPDATE index_manifests SET state='building' WHERE id=?").run(failed)).toThrow('MANIFEST_TRANSITION_INVALID')
  })
  it('revalidates a mutable plan against its actual case and configuration matrix at freeze time', () => {
    const makeVersion = (dataset: string, version: number) => {
      const v = insert('eval_dataset_versions', {
        dataset_id: dataset,
        version,
        collection_hash: hash,
        state: 'draft',
        annotation_provenance: '{}'
      })
      const c = insert('eval_cases', {
        version_id: v,
        scenario: 'review',
        format: 'text',
        scope: '{}',
        expected_atom_refs: '[]',
        must_pass: 1,
        author: 'human',
        status: 'confirmed',
        availability: 'unknown'
      })
      conn.prepare("UPDATE eval_dataset_versions SET frozen_at=?,state='frozen' WHERE id=?").run(now, v)
      return { v, c }
    }
    const dataset = insert('eval_datasets', { name: 'matrix', updated_at: now }),
      a = makeVersion(dataset, 1),
      b = makeVersion(dataset, 2)
    const policy = insert('quality_gate_policies', {
      policy_version: 'v1',
      mandatory_checks: '[]',
      must_pass_case_rules: '{}',
      scenario_thresholds: '{}',
      sample_rules: '{}'
    })
    const id = insert('eval_plans', {
      dataset_version_id: a.v,
      configurations: '[{"id":"a"}]',
      baseline_manifest_id: manifest(),
      candidate_manifest_id: manifest(),
      model_hash: hash,
      strategy_hash: hash,
      control_hash: hash,
      repetitions: 1,
      budget: '{}',
      matrix_hash: hash,
      result_selection_policy: '{"selection":"first_valid_completion"}',
      model_profile_id: uuidv7(),
      metric_version: 'v1',
      gate_policy_id: policy,
      judge_prompt_hash: hash,
      judge_parser_hash: hash,
      plan_hash: hash
    })
    insert('eval_expected_matrix', {
      plan_id: id,
      dataset_version_id: a.v,
      case_id: a.c,
      configuration_id: 'a',
      repetition: 1,
      source_bindings: '[]'
    })
    const cells = [{ planId: id, caseId: a.c, configurationId: 'a', repetition: 1 }]
    conn.prepare('UPDATE eval_plans SET matrix_hash=? WHERE id=?').run(payloadHash(JSON.stringify(cells)), id)
    expect(() => conn.prepare('UPDATE eval_plans SET dataset_version_id=?,frozen_at=? WHERE id=?').run(b.v, now, id)).toThrow(
      'EVAL_MATRIX_COHERENCE_INVALID'
    )
    expect(() => conn.prepare('UPDATE eval_plans SET configurations=?,frozen_at=? WHERE id=?').run('[{"id":"b"}]', now, id)).toThrow(
      'EVAL_MATRIX_COHERENCE_INVALID'
    )
    conn.prepare('UPDATE eval_plans SET frozen_at=? WHERE id=?').run(now, id)
  })
  it('checks evidence body hash and every auxiliary lifecycle, permits detach, and forbids reattachment', () => {
    const rootId = uuidv7(),
      revisionId = revision(rootId),
      scope = { rootType: 'note' as const, rootId, lifecycle: 'evidence-grant' }
    const bytes = Buffer.from('evidence-body'),
      body = putDerivedPayload(conn, scope, bytes, now),
      key = JSON.stringify(['note', rootId, scope.lifecycle])
    const values = {
      payload_scope_key: key,
      vault_id: uuidv7(),
      root_type: 'note',
      root_id: rootId,
      revision_id: revisionId,
      view: 'source',
      spans: '[]',
      content_hash: payloadHash(bytes),
      trust: 'data',
      provenance: '{}',
      navigation_target: '{}',
      body_payload_id: body,
      availability: 'available'
    }
    expect(() => insert('evidence_snapshots', { ...values, content_hash: payloadHash('different') })).toThrow(
      'PAYLOAD_OWNER_OR_HASH_MISMATCH'
    )
    const other = putDerivedPayload(conn, { ...scope, lifecycle: 'other-grant' }, Buffer.from('aux'), now)
    expect(() => insert('evidence_snapshots', { ...values, auxiliary_payload_id: other })).toThrow('PAYLOAD_OWNER_OR_HASH_MISMATCH')
    const aux = putDerivedPayload(conn, scope, Buffer.from('aux'), now)
    const evidence = insert('evidence_snapshots', { ...values, auxiliary_payload_id: aux })
    purgeDerivedScope(conn, scope)
    expect(
      conn
        .prepare(
          'SELECT body_payload_id,auxiliary_payload_id,payload_scope_key,content_hash,availability FROM evidence_snapshots WHERE id=?'
        )
        .get(evidence)
    ).toEqual({
      body_payload_id: null,
      auxiliary_payload_id: null,
      payload_scope_key: key,
      content_hash: payloadHash(bytes),
      availability: 'unavailable'
    })
    const replacement = putDerivedPayload(conn, scope, bytes, now)
    expect(() => conn.prepare('UPDATE evidence_snapshots SET body_payload_id=? WHERE id=?').run(replacement, evidence)).toThrow(
      'RAG_STORAGE_INVARIANT'
    )
    expect(() =>
      conn
        .prepare('UPDATE evidence_snapshots SET payload_scope_key=? WHERE id=?')
        .run(JSON.stringify(['note', rootId, 'different']), evidence)
    ).toThrow('PAYLOAD_LIFECYCLE_IMMUTABLE')
  })
  it('binds query, plan and feedback bytes to their actual run rather than a caller-chosen owner', () => {
    const id = uuidv7(),
      scope = { ownerType: 'run' as const, ownerId: id, lifecycle: 'run-retention' },
      key = JSON.stringify(['run', id, scope.lifecycle])
    const query = putDerivedPayload(conn, scope, Buffer.from('query'), now)
    const values = {
      id,
      payload_scope_key: key,
      query_payload_id: query,
      original_query_hash: payloadHash('query'),
      scope_hash: hash,
      manifest_id: manifest(),
      config_hash: hash,
      intent: 'search',
      status: 'running',
      retention: '{}',
      availability: 'available',
      updated_at: now
    }
    expect(() => insert('rag_runs', { ...values, original_query_hash: hash })).toThrow('PAYLOAD_OWNER_OR_HASH_MISMATCH')
    insert('rag_runs', values)
    const plan = putDerivedPayload(conn, scope, Buffer.from('{"facets":[]}'), now)
    const planValues = {
      run_id: id,
      payload_scope_key: key,
      original_query_hash: payloadHash('query'),
      plan_payload_id: plan,
      effective_scope_hash: hash,
      planner_version: 'v1',
      budget: '{}',
      availability: 'available'
    }
    const row = insert('rag_query_plans', planValues)
    const unrelated = putDerivedPayload(
      conn,
      { ownerType: 'run', ownerId: uuidv7(), lifecycle: 'run-retention' },
      Buffer.from('other'),
      now
    )
    expect(() => insert('rag_query_plans', { ...planValues, plan_payload_id: unrelated })).toThrow('PAYLOAD_OWNER_OR_HASH_MISMATCH')
    insert('answer_feedback', {
      message_id: uuidv7(),
      run_id: id,
      payload_scope_key: key,
      type: 'incorrect',
      note_payload_id: plan,
      evidence_refs: '[]',
      availability: 'available'
    })
    const corrupt = putDerivedPayload(conn, scope, Buffer.from('feedback'), now)
    conn.exec('DROP TRIGGER derived_payloads_immutable') // isolated corruption, not an ordinary write path
    conn.prepare('UPDATE derived_payloads SET bytes=? WHERE id=?').run(Buffer.from('corrupted'), corrupt)
    expect(() =>
      insert('answer_feedback', {
        message_id: uuidv7(),
        run_id: id,
        payload_scope_key: key,
        type: 'incorrect',
        note_payload_id: corrupt,
        evidence_refs: '[]',
        availability: 'available'
      })
    ).toThrow('PAYLOAD_OWNER_OR_HASH_MISMATCH')
    purgeDerivedScope(conn, scope)
    expect(conn.prepare('SELECT plan_payload_id,payload_scope_key FROM rag_query_plans WHERE id=?').get(row)).toEqual({
      plan_payload_id: null,
      payload_scope_key: key
    })
  })
  it('keeps dataset body ownership through draft edits, freeze and authorized detach', () => {
    const dataset = insert('eval_datasets', { name: 'bodies', updated_at: now })
    const version = insert('eval_dataset_versions', {
      dataset_id: dataset,
      version: 1,
      collection_hash: hash,
      state: 'draft',
      annotation_provenance: '{}'
    })
    const scope = { ownerType: 'dataset_version' as const, ownerId: version, lifecycle: 'frozen-eval' },
      key = JSON.stringify(['dataset_version', version, scope.lifecycle])
    const id = insert('eval_cases', {
      version_id: version,
      scenario: 'review',
      format: 'text',
      scope: '{}',
      expected_atom_refs: '[]',
      must_pass: 1,
      author: 'human',
      status: 'draft',
      availability: 'unknown'
    })
    const question = putDerivedPayload(conn, scope, Buffer.from('question'), now)
    conn
      .prepare("UPDATE eval_cases SET payload_scope_key=?,question_payload_id=?,availability='available' WHERE id=?")
      .run(key, question, id)
    const other = putDerivedPayload(conn, { ...scope, ownerId: uuidv7() }, Buffer.from('other'), now)
    expect(() => conn.prepare('UPDATE eval_cases SET question_payload_id=? WHERE id=?').run(other, id)).toThrow(
      'PAYLOAD_OWNER_OR_HASH_MISMATCH'
    )
    const edit = putDerivedPayload(conn, scope, Buffer.from('edited question'), now)
    conn.prepare('UPDATE eval_cases SET question_payload_id=?,expected_answer_payload_id=? WHERE id=?').run(edit, edit, id)
    conn.prepare("UPDATE eval_dataset_versions SET frozen_at=?,state='frozen' WHERE id=?").run(now, version)
    purgeDerivedScope(conn, scope)
    expect(conn.prepare('SELECT question_payload_id,payload_scope_key,version_id FROM eval_cases WHERE id=?').get(id)).toEqual({
      question_payload_id: null,
      payload_scope_key: key,
      version_id: version
    })
    const newBody = putDerivedPayload(conn, scope, Buffer.from('new'), now)
    expect(() => conn.prepare('UPDATE eval_cases SET question_payload_id=? WHERE id=?').run(newBody, id)).toThrow()
  })
  it('does not alias two artifact entity types with the same UUID', () => {
    const id = uuidv7(),
      claimScope = { ownerType: 'artifact' as const, ownerId: `claim_review:${id}` as const, lifecycle: 'artifact' }
    const claim = putDerivedPayload(conn, claimScope, Buffer.from('review'), now),
      key = JSON.stringify(['artifact', claimScope.ownerId, claimScope.lifecycle])
    insert('claim_reviews', {
      id,
      payload_scope_key: key,
      claim_payload_id: claim,
      evidence_refs: '[]',
      effective_time: '{}',
      availability: 'available'
    })
    expect(() =>
      insert('conflict_groups', {
        id,
        payload_scope_key: key,
        claim_refs: '[]',
        evidence_refs: '[]',
        machine_suggestion_payload_id: claim,
        availability: 'available'
      })
    ).toThrow('PAYLOAD_OWNER_OR_HASH_MISMATCH')
    const conflictScope = { ...claimScope, ownerId: `conflict_group:${id}` as const },
      conflict = putDerivedPayload(conn, conflictScope, Buffer.from('conflict'), now)
    insert('conflict_groups', {
      id,
      payload_scope_key: JSON.stringify(['artifact', conflictScope.ownerId, conflictScope.lifecycle]),
      claim_refs: '[]',
      evidence_refs: '[]',
      machine_suggestion_payload_id: conflict,
      availability: 'available'
    })
    purgeDerivedScope(conn, claimScope)
    expect(readDerivedPayload(conn, conflict, conflictScope)?.toString()).toBe('conflict')
  })
})

it('cannot revive an erased editable draft by resetting availability; a new lifecycle uses a new draft', () => {
  const rootId = uuidv7(),
    rev = revision(rootId),
    scope = { rootType: 'note' as const, rootId, lifecycle: 'old-draft' }
  const id = insert('representation_drafts', {
    payload_scope_key: JSON.stringify(['note', rootId, scope.lifecycle]),
    base_revision_id: rev,
    base_content_hash: hash,
    patches_payload_id: putDerivedPayload(conn, scope, Buffer.from('patch'), now),
    edit_sequence: 0,
    author: 'human',
    state: 'draft',
    availability: 'available',
    updated_at: now
  })
  purgeDerivedScope(conn, scope)
  expect(() => conn.prepare("UPDATE representation_drafts SET availability='available' WHERE id=?").run(id)).toThrow(
    'PAYLOAD_HISTORY_UNAVAILABLE'
  )
  const replacement = putDerivedPayload(conn, scope, Buffer.from('patch'), now)
  expect(() => conn.prepare('UPDATE representation_drafts SET patches_payload_id=? WHERE id=?').run(replacement, id)).toThrow(
    'PAYLOAD_HISTORY_UNAVAILABLE'
  )
  const renewed = { ...scope, lifecycle: 'new-draft' }
  insert('representation_drafts', {
    payload_scope_key: JSON.stringify(['note', rootId, renewed.lifecycle]),
    base_revision_id: rev,
    base_content_hash: hash,
    patches_payload_id: putDerivedPayload(conn, renewed, Buffer.from('new patch'), now),
    edit_sequence: 0,
    author: 'human',
    state: 'draft',
    availability: 'available',
    updated_at: now
  })
})
