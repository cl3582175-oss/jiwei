import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const fixture = vi.hoisted(() => ({
  dir: '',
  connection: null as Database.Database | null,
  sent: [] as { channel: string; payload: unknown }[],
  close: new Set<(connection: Database.Database) => void>()
}))
vi.mock('electron', () => ({
  app: { getPath: () => fixture.dir, getAppPath: () => process.cwd(), getLocale: () => 'en-US', isPackaged: false, on() {}, once() {} },
  ipcMain: { on() {}, handle() {} },
  BrowserWindow: {
    getAllWindows: () => [
      { isDestroyed: () => false, webContents: { send: (channel: string, payload: unknown) => fixture.sent.push({ channel, payload }) } }
    ]
  }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../../db', async (original) => ({
  ...(await original<object>()),
  getSqlite: () => fixture.connection,
  onDatabaseClosing: (listener: (connection: Database.Database) => void) => {
    fixture.close.add(listener)
    return () => fixture.close.delete(listener)
  },
  getDb: () => drizzle(fixture.connection!),
  assetsDir: () => join(fixture.dir, 'vault', 'assets')
}))
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, payloadScopeKey, putDerivedPayload, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { createRequestReadSession, type RequestReadSession } from '../../ai/requestReadSession'
import { removeFromConversation } from '../../attachments'
import { chatStorage } from '../../ai/chatStorage'
let db: Database.Database
const sessions: RequestReadSession[] = []
const stops: (() => void)[] = []
beforeEach(() => {
  fixture.sent = []
  fixture.close.clear()
  fixture.dir = mkdtempSync(join(tmpdir(), 'jiwei-lifecycle-'))
  mkdirSync(join(fixture.dir, 'vault'))
  db = openKnowledgeConnection(join(fixture.dir, 'vault', 'jiwei.db'))
  fixture.connection = db
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(fixture.dir, 'jiwei-config.json'),
    JSON.stringify({
      dataDir: join(fixture.dir, 'vault'),
      vaults: [{ id: 'vault', name: 'Fixture', path: join(fixture.dir, 'vault') }]
    })
  )
  db.prepare("INSERT INTO conversations(id,incognito,created_at,updated_at) VALUES('chat',1,1,1)").run()
  db.prepare(
    "INSERT INTO sources(id,title,kind,space,ai_excluded,accessed_at,created_at,updated_at) VALUES('source','private-title','file','attachment',1,1,1,1)"
  ).run()
  db.prepare("INSERT INTO conversation_attachments(conversation_id,source_id,created_at) VALUES('chat','source',1)").run()
  db.prepare(
    "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,heading,hash,created_at,updated_at) VALUES('segment','source',0,'table','{}','private-body','','hash',1,1)"
  ).run()
})
afterEach(() => {
  stops.splice(0).forEach((stop) => stop())
  sessions.splice(0).forEach((session) => session.release())
  chatStorage(db).close()
  db.close()
  rmSync(fixture.dir, { recursive: true, force: true })
})
function session() {
  const value = createRequestReadSession(
    { connection: db, vaultId: 'vault' },
    {
      conversationId: 'chat',
      requestedHardScope: null,
      purpose: 'semantic_judgment',
      sink: { type: 'local' },
      queryEmbeddingSink: null,
      constraints: [],
      currentSupplements: [{ vaultId: 'vault', entityType: 'source', entityId: 'source' }]
    }
  )
  sessions.push(value)
  return value
}
it('releases incognito native snapshots immediately through the actual attachment removal owner', () => {
  const selected = session()
  expect(selected.retainedBytes).toBeGreaterThan(0)
  removeFromConversation('chat', 'source')
  expect(selected.released).toBe(true)
  expect(selected.retainedBytes).toBe(0)
  expect(() => selected.assertCurrent()).toThrow()
})
it('ends captured incognito inputs synchronously through actual conversation deletion', async () => {
  const { deleteConversation } = await import('../../ai/chat')
  const selected = session()
  const deletion = deleteConversation('chat')
  expect(selected.released).toBe(true)
  expect(selected.retainedBytes).toBe(0)
  await deletion
  expect(chatStorage(db).conversation('chat')).toBeUndefined()
})
it('revokes the dedicated project-reader grant without replacing the attachment authorization owner', async () => {
  const { releaseProjectReaderSource } = await import('../../projectReader')
  db.prepare("INSERT INTO chat_projects(id,name,created_at,updated_at) VALUES('project','project',1,1)").run()
  db.prepare(
    "INSERT INTO project_sources(project_id,item_type,item_id,origin,created_at) VALUES('project','source','source','upload',1)"
  ).run()
  db.prepare('UPDATE conversations SET meta=? WHERE id=?').run(
    JSON.stringify({ readerSource: { projectId: 'project', sourceId: 'source' } }),
    'chat'
  )
  const selected = session()
  expect(selected.retainedBytes).toBeGreaterThan(0)
  releaseProjectReaderSource('chat')
  expect(selected.released).toBe(true)
  expect(selected.retainedBytes).toBe(0)
})

import { v7 as uuidv7 } from 'uuid'
import { installKnowledgeLifecycle, readEvaluationLifetime, openEvidenceLifetime, assertTraceExportable } from '../lifecycle'
import { publishSelectedFixture } from '../../ai/__tests__/selectedRetrievalFixture'
import { updateSource, getSource } from '../../sources'
import { listSegments } from '../../segments'
import { emit } from '../../../events'
function insert(table: string, values: Record<string, unknown>): string {
  const row = { id: uuidv7(), created_at: 1, ...values }
  db.prepare(
    `INSERT INTO ${table}(${Object.keys(row)
      .map((key) => `"${key}"`)
      .join(',')}) VALUES(${Object.keys(row)
      .map(() => '?')
      .join(',')})`
  ).run(...Object.values(row))
  return row.id as string
}
function publicEvidence() {
  db.prepare("UPDATE sources SET space='library',ai_excluded=0 WHERE id='source'").run()
  const selected = publishSelectedFixture(
    db,
    'vault',
    { vaultId: 'vault', entityType: 'source', entityId: 'source' },
    'segment',
    'retained evidence'
  )
  const scope = selected.bundle.scope
  const body = putDerivedPayload(db, scope, Buffer.from('retained evidence'))
  const evidence = insert('evidence_snapshots', {
    vault_id: 'vault',
    root_type: 'source',
    root_id: 'source',
    revision_id: selected.bundle.revision.id,
    view: 'text',
    spans: '[]',
    content_hash: payloadHash('retained evidence'),
    trust: 'data',
    provenance: '{}',
    navigation_target: '{}',
    body_payload_id: body,
    auxiliary_payload_id: body,
    availability: 'available',
    payload_scope_key: payloadScopeKey(scope)
  })
  return { ...selected, evidence, body }
}
it('revocation outranks pins and zeros leased evidence while preserving originals and immutable identities', () => {
  const selected = publicEvidence()
  stops.push(installKnowledgeLifecycle(db, 'vault'))
  const lease = openEvidenceLifetime(db, 'vault', selected.evidence, { purpose: 'semantic_judgment', sink: { type: 'local' } })
  stops.push(lease.release)
  const bytes = lease.read()
  expect(bytes.toString()).toBe('retained evidence')
  db.prepare("INSERT INTO index_pins(id,manifest_id,owner_type,owner_id,created_at) VALUES(?,?,'reader','foreign-reader',1)").run(
    uuidv7(),
    selected.manifest.ref.id
  )
  const legacy = putDerivedPayload(db, { rootType: 'source', rootId: 'source', lifecycle: 'legacy-unknown' }, Buffer.from('old body'))
  updateSource('source', { aiExcluded: true })
  expect(db.prepare('SELECT 1 FROM derived_payloads WHERE id=?').get(legacy)).toBeUndefined()
  expect(getSource('source')?.id).toBe('source')
  expect(listSegments('source').map((segment) => segment.text)).toEqual(['private-body'])
  expect(bytes.every((byte) => byte === 0)).toBe(true)
  expect(() => lease.read()).toThrow()
  expect(db.prepare('SELECT 1 FROM derived_payloads WHERE id=?').get(selected.body)).toBeUndefined()
  expect(db.prepare('SELECT body_payload_id,auxiliary_payload_id FROM evidence_snapshots WHERE id=?').get(selected.evidence)).toEqual({
    body_payload_id: null,
    auxiliary_payload_id: null
  })
  expect(db.prepare("SELECT 1 FROM index_pins WHERE owner_id='foreign-reader'").get()).toBeDefined()
  expect(db.prepare("SELECT text FROM source_segments WHERE id='segment'").get()).toEqual({ text: 'private-body' })
})
it('invalidates frozen evaluation without rewriting cells, attempts, scores or the denominator, including unproven gold dependencies', () => {
  const selected = publicEvidence(),
    hash = payloadHash('fixture')
  const dataset = insert('eval_datasets', { name: 'fixture', updated_at: 1 })
  const version = insert('eval_dataset_versions', {
    dataset_id: dataset,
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
  db.prepare("UPDATE eval_dataset_versions SET frozen_at=1,state='frozen' WHERE id=?").run(version)
  const policy = insert('quality_gate_policies', {
    policy_version: 'v1',
    mandatory_checks: '[]',
    must_pass_case_rules: '{}',
    scenario_thresholds: '{}',
    sample_rules: '{}'
  })
  const plan = insert('eval_plans', {
    dataset_version_id: version,
    configurations: '[{"id":"baseline"}]',
    baseline_manifest_id: selected.manifest.ref.id,
    candidate_manifest_id: selected.manifest.ref.id,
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
  const cell = insert('eval_expected_matrix', {
    plan_id: plan,
    dataset_version_id: version,
    case_id: caseId,
    configuration_id: 'baseline',
    repetition: 1,
    source_bindings: '{"unknown_producer_contract":"must not be interpreted"}'
  })
  const cells = db
    .prepare(
      'SELECT plan_id planId,case_id caseId,configuration_id configurationId,repetition FROM eval_expected_matrix WHERE plan_id=? ORDER BY case_id,configuration_id,repetition'
    )
    .all(plan)
  db.prepare('UPDATE eval_plans SET matrix_hash=?,frozen_at=1 WHERE id=?').run(payloadHash(JSON.stringify(cells)), plan)
  const run = insert('eval_runs', {
    eval_plan_id: plan,
    parser_version: 'v1',
    metric_version: 'v1',
    status: 'complete',
    budget: '{}',
    updated_at: 1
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
  insert('eval_case_results', {
    matrix_cell_id: cell,
    run_id: run,
    execution_attempt_id: execution,
    scoring_attempt_id: scoring,
    dimension: 'retrieval',
    status: 'complete',
    raw_score: 1,
    effective_score: 1,
    case_verdict: 'pass',
    trace_refs: '[]',
    judge_type: 'human'
  })
  insert('eval_metric_results', {
    run_id: run,
    metric_version: 'v1',
    eligible_n: 1,
    frozen_n: 1,
    attempted_n: 1,
    completed_n: 1,
    valid_n: 1,
    failed_n: 0,
    unscored_n: 0,
    invalidated_n: 0,
    excluded_by_policy_n: 0,
    official_value: 1,
    diagnostic_partial: 1
  })
  const tables = ['eval_expected_matrix', 'eval_execution_attempts', 'eval_scoring_attempts', 'eval_case_results', 'eval_metric_results']
  const before = tables.map((table) => db.prepare(`SELECT * FROM ${table}`).all())
  stops.push(installKnowledgeLifecycle(db, 'vault'))
  // A source absent from both candidate membership and the unparsed bindings is
  // not proof that the gold dependencies are unaffected.
  db.prepare("INSERT INTO sources(id,title,kind,accessed_at,created_at,updated_at) VALUES('gold-only','gold','file',1,1,1)").run()
  emit('sources:changed', { id: 'gold-only' })
  const projected = readEvaluationLifetime(db, 'vault', run)
  expect(projected).toMatchObject({ status: 'invalidated', frozenN: 1, officialValue: null, reason: 'RUN_INVALIDATED' })
  expect(projected?.cells).toEqual([
    { id: cell, configurationId: 'baseline', repetition: 1, effectiveScore: null, rawScore: null, reason: 'RUN_INVALIDATED' }
  ])
  expect(tables.map((table) => db.prepare(`SELECT * FROM ${table}`).all())).toEqual(before)
})
it('deletes only the ended conversation run payload, leaving shared source evidence in its own permitted scope', async () => {
  const selected = publicEvidence()
  const run = uuidv7(),
    scope = { ownerType: 'run' as const, ownerId: run, lifecycle: 'opaque-retention-do-not-decode' }
  const query = putDerivedPayload(db, scope, Buffer.from('private query'))
  insert('rag_runs', {
    id: run,
    conversation_id: 'chat',
    query_payload_id: query,
    original_query_hash: payloadHash('private query'),
    scope_hash: payloadHash('scope'),
    manifest_id: selected.manifest.ref.id,
    config_hash: payloadHash('config'),
    intent: '{}',
    status: 'complete',
    retention: '{"unknown":true}',
    availability: 'available',
    updated_at: 1,
    payload_scope_key: payloadScopeKey(scope)
  })
  stops.push(installKnowledgeLifecycle(db, 'vault'))
  expect(() => assertTraceExportable(db, 'vault', run)).toThrow('TRACE_DEPENDENCIES_UNPROVEN')
  const { deleteConversation } = await import('../../ai/chat')
  await deleteConversation('chat')
  expect(db.prepare('SELECT 1 FROM derived_payloads WHERE id=?').get(query)).toBeUndefined()
  expect(db.prepare('SELECT 1 FROM derived_payloads WHERE id=?').get(selected.body)).toBeDefined()
  expect(() => assertTraceExportable(db, 'vault', run)).toThrow('TRACE_RESTRICTED')
})

it('clears leased bodies only for the captured close and broadcasts no content or private counts', () => {
  const selected = publicEvidence()
  stops.push(installKnowledgeLifecycle(db, 'vault'))
  const lease = openEvidenceLifetime(db, 'vault', selected.evidence, { purpose: 'semantic_judgment', sink: { type: 'local' } })
  stops.push(lease.release)
  const bytes = lease.read()
  const other = openKnowledgeConnection(join(fixture.dir, 'other.db'))
  try {
    for (const close of [...fixture.close]) close(other)
    expect(lease.read().toString()).toBe('retained evidence')
    for (const close of [...fixture.close]) close(db)
    expect(bytes.every((byte) => byte === 0)).toBe(true)
    expect(() => lease.read()).toThrow('EVIDENCE_RELEASED')
    expect(fixture.sent.filter((event) => event.channel === 'event:knowledge:invalidated')).toEqual([
      { channel: 'event:knowledge:invalidated', payload: { reason: 'connection_closed' } }
    ])
  } finally {
    other.close()
  }
})
it('never redirects an old same-ID vault observer cleanup into the new captured connection', () => {
  publicEvidence()
  stops.push(installKnowledgeLifecycle(db, 'vault'))
  const newDirectory = join(fixture.dir, 'replacement')
  mkdirSync(newDirectory)
  const replacement = openKnowledgeConnection(join(newDirectory, 'jiwei.db'))
  try {
    replacement.loadExtension(getLoadablePath())
    replacement.pragma('foreign_keys=ON')
    registerPayloadFunctions(replacement)
    migrate(drizzle(replacement), { migrationsFolder: 'resources/migrations' })
    replacement
      .prepare("INSERT INTO sources(id,title,kind,accessed_at,created_at,updated_at) VALUES('source','new vault','file',1,1,1)")
      .run()
    const body = putDerivedPayload(replacement, { rootType: 'source', rootId: 'source', lifecycle: 'new-owner' }, Buffer.from('new body'))
    writeFileSync(
      join(fixture.dir, 'jiwei-config.json'),
      JSON.stringify({ dataDir: newDirectory, vaults: [{ id: 'vault', name: 'Replacement', path: newDirectory }] })
    )
    fixture.connection = replacement
    emit('sources:changed', { id: 'source' })
    for (const close of [...fixture.close]) close(db)
    expect(replacement.prepare('SELECT bytes FROM derived_payloads WHERE id=?').get(body)).toEqual({ bytes: Buffer.from('new body') })
  } finally {
    fixture.connection = db
    replacement.close()
  }
})

it('ends an attachment-free normal conversation immediately after real deletion', async () => {
  db.prepare('DELETE FROM conversation_attachments').run()
  db.prepare("UPDATE conversations SET incognito=0 WHERE id='chat'").run()
  const selected = publicEvidence()
  const run = uuidv7(),
    scope = { ownerType: 'run' as const, ownerId: run, lifecycle: 'opaque-retention-do-not-decode' }
  const query = putDerivedPayload(db, scope, Buffer.from('private query'))
  insert('rag_runs', {
    id: run,
    conversation_id: 'chat',
    query_payload_id: query,
    original_query_hash: payloadHash('private query'),
    scope_hash: payloadHash('scope'),
    manifest_id: selected.manifest.ref.id,
    config_hash: payloadHash('config'),
    intent: '{}',
    status: 'complete',
    retention: '{"unknown":true}',
    availability: 'available',
    updated_at: 1,
    payload_scope_key: payloadScopeKey(scope)
  })
  stops.push(installKnowledgeLifecycle(db, 'vault'))
  expect(() => assertTraceExportable(db, 'vault', run)).toThrow('TRACE_DEPENDENCIES_UNPROVEN')
  const { deleteConversation } = await import('../../ai/chat')
  fixture.sent = []
  const deletion = deleteConversation('chat')
  expect(db.prepare('SELECT 1 FROM derived_payloads WHERE id=?').get(query)).toBeUndefined()
  expect(fixture.sent.filter((event) => event.channel === 'event:knowledge:invalidated')).toEqual([
    { channel: 'event:knowledge:invalidated', payload: { reason: 'authority_changed' } }
  ])
  await deletion
  expect(db.prepare('SELECT 1 FROM derived_payloads WHERE id=?').get(query)).toBeUndefined()
  expect(db.prepare('SELECT 1 FROM derived_payloads WHERE id=?').get(selected.body)).toBeDefined()
  expect(() => assertTraceExportable(db, 'vault', run)).toThrow('TRACE_RESTRICTED')
})

import { authorizedPayloadScope, createKnowledgeAccess } from '../access'
it('preserves the independently authorized second evidence scope on the same root', () => {
  db.prepare("UPDATE conversations SET incognito=0 WHERE id='chat'").run()
  db.prepare("INSERT INTO conversations(id,incognito,created_at,updated_at) VALUES('second',0,1,1)").run()
  db.prepare("INSERT INTO conversation_attachments(conversation_id,source_id,created_at) VALUES('second','source',1)").run()
  const access = createKnowledgeAccess(db, 'vault')
  const makeEvidence = (conversationId: string) => {
    const scope = authorizedPayloadScope(
      access.authorize({
        rootRef: { vaultId: 'vault', entityType: 'source', entityId: 'source' },
        conversationId,
        purpose: 'persistence',
        sink: { type: 'local' }
      })
    )!
    expect(scope).not.toBeNull()
    const hash = payloadHash('shared-root-evidence')
    const revision = insert('representation_revisions', {
      root_type: 'source',
      root_id: 'source',
      origin: 'machine',
      source_epoch: 1,
      content_hash: hash,
      author: 'machine',
      reason: 'FIXTURE',
      availability: 'available',
      updated_at: 1,
      payload_scope_key: payloadScopeKey(scope)
    })
    const body = putDerivedPayload(db, scope, Buffer.from('shared-root-evidence'))
    const evidence = insert('evidence_snapshots', {
      vault_id: 'vault',
      root_type: 'source',
      root_id: 'source',
      revision_id: revision,
      view: 'text',
      spans: '[]',
      content_hash: hash,
      trust: 'data',
      provenance: '{}',
      navigation_target: '{}',
      body_payload_id: body,
      auxiliary_payload_id: body,
      availability: 'available',
      payload_scope_key: payloadScopeKey(scope)
    })
    return { evidence, body }
  }
  const first = makeEvidence('chat'),
    second = makeEvidence('second')
  expect(first.body).not.toBe(second.body)
  stops.push(installKnowledgeLifecycle(db, 'vault'))
  const a = openEvidenceLifetime(db, 'vault', first.evidence, {
    conversationId: 'chat',
    purpose: 'semantic_judgment',
    sink: { type: 'local' }
  })
  const b = openEvidenceLifetime(db, 'vault', second.evidence, {
    conversationId: 'second',
    purpose: 'semantic_judgment',
    sink: { type: 'local' }
  })
  stops.push(a.release, b.release)
  const borrowedA = a.read(),
    borrowedB = b.read()
  removeFromConversation('chat', 'source')
  expect(db.prepare('SELECT 1 FROM derived_payloads WHERE id=?').get(first.body)).toBeUndefined()
  expect(borrowedA.every((byte) => byte === 0)).toBe(true)
  expect(() => a.read()).toThrow()
  expect(b.read().toString()).toBe('shared-root-evidence')
  expect(borrowedB.toString()).toBe('shared-root-evidence')
  expect(db.prepare('SELECT availability FROM evidence_snapshots WHERE id=?').get(second.evidence)).toEqual({ availability: 'available' })
  expect(db.prepare('SELECT bytes FROM derived_payloads WHERE id=?').get(second.body)).toEqual({
    bytes: Buffer.from('shared-root-evidence')
  })
})

it('notifies ended incognito authority without adding persistent bodies', async () => {
  chatStorage(db).insertConversation({ id: 'memory-only', title: 'private title', incognito: true, createdAt: 1, updatedAt: 1 })
  expect(db.prepare("SELECT title FROM conversations WHERE id='memory-only'").get()).toEqual({ title: 'Incognito session' })
  stops.push(installKnowledgeLifecycle(db, 'vault'))
  fixture.sent = []
  const { deleteConversation } = await import('../../ai/chat')
  const deletion = deleteConversation('memory-only')
  expect(chatStorage(db).conversation('memory-only')).toBeUndefined()
  expect(db.prepare("SELECT 1 FROM conversations WHERE id='memory-only'").get()).toBeUndefined()
  expect(fixture.sent.filter((event) => event.channel === 'event:knowledge:invalidated')).toEqual([
    { channel: 'event:knowledge:invalidated', payload: { reason: 'authority_changed' } }
  ])
  await deletion
  expect(db.prepare('SELECT count(*) AS n FROM derived_payloads').get()).toEqual({ n: 0 })
})

it('invalidates person-reference views without purging unrelated source evidence or starting a source refresh', () => {
  const selected = publicEvidence()
  stops.push(installKnowledgeLifecycle(db, 'vault'))
  const before = payloadHash(
    JSON.stringify({
      bodies: db.prepare('SELECT * FROM derived_payloads ORDER BY id').all(),
      source: db.prepare("SELECT * FROM sources WHERE id='source'").get(),
      manifests: db.prepare('SELECT * FROM index_manifests ORDER BY id').all(),
      active: db.prepare('SELECT * FROM active_index ORDER BY key').all()
    })
  )
  fixture.sent = []
  emit('people:changed')
  expect(fixture.sent.filter((event) => event.channel === 'event:knowledge:invalidated')).toEqual([
    { channel: 'event:knowledge:invalidated', payload: { reason: 'authority_changed' } }
  ])
  expect(db.prepare('SELECT bytes FROM derived_payloads WHERE id=?').get(selected.body)).toEqual({
    bytes: Buffer.from('retained evidence')
  })
  expect(
    payloadHash(
      JSON.stringify({
        bodies: db.prepare('SELECT * FROM derived_payloads ORDER BY id').all(),
        source: db.prepare("SELECT * FROM sources WHERE id='source'").get(),
        manifests: db.prepare('SELECT * FROM index_manifests ORDER BY id').all(),
        active: db.prepare('SELECT * FROM active_index ORDER BY key').all()
      })
    )
  ).toBe(before)
})
