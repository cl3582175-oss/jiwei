import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  readdirSync,
  realpathSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { getLoadablePath } from 'sqlite-vec'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'

const paths = vi.hoisted(() => ({ root: '' }))
vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => process.cwd(), getVersion: () => '0.14.22' } }))
vi.mock('../../../lib/config', () => ({
  readBootConfig: () => ({ dataDir: paths.root }),
  defaultDataDir: () => {
    throw new Error('NO_USER_DB')
  }
}))
vi.mock('electron-log/main', () => ({ default: { warn: vi.fn(), info: vi.fn() } }))
import { assertKnowledgeConnection } from '../../../db/knowledgeConnection'
import { closeDatabase, getDb, getSqlite, openDatabase } from '../../../db'

const root = mkdtempSync(join(tmpdir(), 'rag-startup-'))
paths.root = join(root, 'vault')
const oldMigrations = join(root, 'old-migrations')
mkdirSync(join(oldMigrations, 'meta'), { recursive: true })
const journal = JSON.parse(readFileSync('resources/migrations/meta/_journal.json', 'utf8'))
const latestMigrationCount = journal.entries.length
journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx < 42)
writeFileSync(join(oldMigrations, 'meta/_journal.json'), JSON.stringify(journal))
for (const entry of journal.entries) copyFileSync(`resources/migrations/${entry.tag}.sql`, join(oldMigrations, `${entry.tag}.sql`))

beforeEach(() => {
  vi.restoreAllMocks()
  closeDatabase()
  rmSync(paths.root, { recursive: true, force: true })
  mkdirSync(paths.root, { recursive: true })
  const db = new Database(join(paths.root, 'jiwei.db'))
  db.loadExtension(getLoadablePath())
  migrate(drizzle(db), { migrationsFolder: oldMigrations })
  db.prepare(`INSERT INTO notes(id,title,learned_at,edited_at,created_at,updated_at) VALUES('legacy-note','fixture',1,1,1,1)`).run()
  db.prepare(
    `INSERT INTO blocks(id,note_id,kind,section,position,text,hash,created_at,updated_at) VALUES('legacy-block','legacy-note','paragraph','row',0,'fixture-source','original-hash',1,1)`
  ).run()
  db.close()
})
afterAll(() => {
  closeDatabase()
  rmSync(root, { recursive: true, force: true })
})
function readOld(): Database.Database {
  return new Database(join(paths.root, 'jiwei.db'))
}

describe('production database startup with real file-backed SQLite', () => {
  it('fails closed on a real backup I/O error before SQL migration, without a false singleton success', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1000)
    mkdirSync(join(paths.root, 'backups', 'pre-migrate-1000.db'), { recursive: true })
    await expect(openDatabase()).rejects.toThrow()
    expect(() => getDb()).toThrow('Database not opened')
    expect(() => getSqlite()).toThrow('Database not opened')
    const old = readOld()
    try {
      expect(old.prepare('SELECT count(*) n FROM __drizzle_migrations').get()).toEqual({ n: 42 })
      expect(old.prepare("SELECT name FROM sqlite_master WHERE name='representation_revisions'").get()).toBeUndefined()
    } finally {
      old.close()
    }
    rmSync(join(paths.root, 'backups', 'pre-migrate-1000.db'), { recursive: true })
    await openDatabase()
    expect(getSqlite().prepare('SELECT count(*) n FROM __drizzle_migrations').get()).toEqual({ n: latestMigrationCount })
  })
  it('aborts a failed upgrade backup rather than migrating after the warning', async () => {
    const old = readOld()
    old.prepare("INSERT INTO meta(key,value) VALUES('app.runVersion','0.14.21')").run()
    old.close()
    mkdirSync(join(paths.root, 'backups'), { recursive: true })
    writeFileSync(join(paths.root, 'backups', 'updates'), 'not a directory')
    await expect(openDatabase()).rejects.toThrow('PRE_MIGRATION_BACKUP_FAILED')
    expect(() => getDb()).toThrow('Database not opened')
    const check = readOld()
    try {
      expect(check.prepare('SELECT count(*) n FROM __drizzle_migrations').get()).toEqual({ n: 42 })
    } finally {
      check.close()
    }
  })
  it('backs up the old database, migrates/backfills once, and restores the old snapshot equivalently', async () => {
    const backupDirectory = join(paths.root, 'backups')
    mkdirSync(backupDirectory)
    if (process.platform !== 'win32') chmodSync(backupDirectory, 0o755)
    const [a, b] = await Promise.all([openDatabase(), openDatabase()])
    expect(a).toBe(b)
    expect(assertKnowledgeConnection(getSqlite())).toBe(realpathSync(join(paths.root, 'jiwei.db')))
    const first = getSqlite().prepare('SELECT * FROM representation_revisions').all()
    expect(first).toHaveLength(1)
    const backup = join(
      backupDirectory,
      readdirSync(backupDirectory).find((n) => n.startsWith('pre-migrate-'))!
    )
    if (process.platform !== 'win32') expect(statSync(backup).mode & 0o777).toBe(0o600)
    const restored = new Database(backup)
    try {
      expect(restored.prepare('SELECT text FROM blocks').get()).toEqual({ text: 'fixture-source' })
      expect(restored.prepare("SELECT name FROM sqlite_master WHERE name='representation_revisions'").get()).toBeUndefined()
    } finally {
      restored.close()
    }
    closeDatabase()
    await openDatabase()
    expect(getSqlite().prepare('SELECT changes() AS changes').get()).toEqual({ changes: 0 })
    expect(getSqlite().prepare("SELECT value FROM meta WHERE key='app.runVersion'").get()).toEqual({ value: '0.14.22' })
    expect(getSqlite().prepare('SELECT * FROM representation_revisions').all()).toEqual(first)
    expect(getSqlite().prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })
  it('rolls back a failed backfill and retries instead of exposing a half-initialized database', async () => {
    const old = readOld()
    old
      .prepare(
        `INSERT INTO chunks(owner_type,owner_id,parent_type,parent_id,hash,model,created_at) VALUES('block','legacy-block','note','wrong-parent','h','m',1)`
      )
      .run()
    old.close()
    await expect(openDatabase()).rejects.toThrow('LEGACY_CHUNK_ROOT_MISMATCH')
    expect(() => getDb()).toThrow('Database not opened')
    const check = readOld()
    try {
      expect(check.prepare('SELECT count(*) n FROM representation_revisions').get()).toEqual({ n: 0 })
      expect(check.prepare("SELECT value FROM meta WHERE key='rag.v3.legacyBackfill'").get()).toBeUndefined()
      check.prepare("UPDATE chunks SET parent_id='legacy-note'").run()
    } finally {
      check.close()
    }
    await openDatabase()
    expect(getSqlite().prepare('SELECT count(*) n FROM representation_revisions').get()).toEqual({ n: 1 })
  })
})

import { v7 as uuidv7 } from 'uuid'
import { payloadHash, putDerivedPayload, registerPayloadFunctions } from '../../../db/derivedPayloads'

const prior42 = join(root, 'migrations-42')
mkdirSync(join(prior42, 'meta'), { recursive: true })
const priorJournal = JSON.parse(readFileSync('resources/migrations/meta/_journal.json', 'utf8'))
priorJournal.entries = priorJournal.entries.filter((entry: { idx: number }) => entry.idx <= 42)
writeFileSync(join(prior42, 'meta/_journal.json'), JSON.stringify(priorJournal))
for (const entry of priorJournal.entries) copyFileSync(`resources/migrations/${entry.tag}.sql`, join(prior42, `${entry.tag}.sql`))

/** Actual committed 0042 schema; never uses current schema to simulate an old database. */
function seed42(invalidManifestHash = false): {
  db: Database.Database
  revisionId: string
  unitId: string
  payloadId: string
  manifestId: string
  scope: string
} {
  const db = readOld()
  db.loadExtension(getLoadablePath())
  registerPayloadFunctions(db)
  db.pragma('foreign_keys=ON')
  migrate(drizzle(db), { migrationsFolder: prior42 })
  const revisionId = uuidv7(),
    unitId = uuidv7(),
    manifestId = uuidv7(),
    scope = JSON.stringify(['note', 'legacy-note', 'legacy-durable'])
  const payloadId = putDerivedPayload(
    db,
    { rootType: 'note', rootId: 'legacy-note', lifecycle: 'legacy-durable' },
    Buffer.from('fixture-source'),
    1
  )
  db.prepare(
    `INSERT INTO representation_revisions(id,root_type,root_id,origin,source_epoch,content_hash,author,reason,created_at,updated_at,availability) VALUES(?,'note','legacy-note','legacy',0,?,'machine','LEGACY_CURRENT_ONLY',1,1,'available')`
  ).run(revisionId, payloadHash('fixture-source'))
  db.prepare(
    `INSERT INTO representation_units(id,revision_id,unit_id,logical_unit_id,kind,ordinal,body_payload_id,content_hash,availability,created_at) VALUES(?,?,?,?,'paragraph',0,?,?,'available',1)`
  ).run(unitId, revisionId, uuidv7(), uuidv7(), payloadId, payloadHash('fixture-source'))
  const bindings = {
    lexicalBinding: { state: 'unavailable', reasonCode: 'LEGACY_NOT_ACTIVATED' },
    vectorBinding: { state: 'vector_unavailable', reasonCode: 'LEGACY_PROFILE_UNKNOWN' },
    roots: [{ rootType: 'note', rootId: 'legacy-note', revisionId }],
    projections: [],
    lexical: []
  }
  db.prepare(
    `INSERT INTO index_manifests(id,member_hash,lexical_binding,vector_binding,strategy_hash,purpose,state,created_at) VALUES(?,?,?,?,?,'ingest','legacy_staged',1)`
  ).run(
    manifestId,
    invalidManifestHash ? payloadHash('wrong') : payloadHash(JSON.stringify(bindings)),
    JSON.stringify(bindings.lexicalBinding),
    JSON.stringify(bindings.vectorBinding),
    payloadHash('legacy-current-only')
  )
  db.prepare(
    "INSERT INTO index_manifest_entries(id,manifest_id,root_type,root_id,revision_id,created_at) VALUES(?,?,'note','legacy-note',?,1)"
  ).run(uuidv7(), manifestId, revisionId)
  db.prepare("INSERT INTO meta(key,value) VALUES('rag.v3.legacyBackfill',?)").run(
    JSON.stringify({ manifestId, state: 'legacy_staged', version: 1 })
  )
  return { db, revisionId, unitId, payloadId, manifestId, scope }
}
function assertStill42(): void {
  expect(() => getDb()).toThrow('Database not opened')
  const db = readOld()
  try {
    expect(db.prepare('SELECT count(*) n FROM __drizzle_migrations').get()).toEqual({ n: 43 })
    expect((db.pragma('table_info(evidence_snapshots)') as { name: string }[]).some((c) => c.name === 'payload_scope_key')).toBe(false)
  } finally {
    db.close()
  }
}

describe('0042 to 0043 guarded upgrade', () => {
  it('infers a uniquely valid owning lifecycle, preserving bytes, identities and restart behavior', async () => {
    const seed = seed42()
    const original = seed.db.prepare('SELECT * FROM derived_payloads').all()
    seed.db.close()
    await openDatabase()
    expect(getSqlite().prepare('SELECT payload_scope_key FROM representation_units WHERE id=?').get(seed.unitId)).toEqual({
      payload_scope_key: seed.scope
    })
    expect(getSqlite().prepare('SELECT * FROM derived_payloads').all()).toEqual(original)
    expect(getSqlite().prepare('SELECT count(*) n FROM __drizzle_migrations').get()).toEqual({ n: latestMigrationCount })
    closeDatabase()
    await openDatabase()
    expect(getSqlite().prepare('SELECT payload_scope_key FROM representation_units WHERE id=?').get(seed.unitId)).toEqual({
      payload_scope_key: seed.scope
    })
  })
  it('rejects the existing 0042 failed-to-active stale digest before migration or singleton publication', async () => {
    const seed = seed42(true)
    seed.db.prepare("UPDATE index_manifests SET state='failed' WHERE id=?").run(seed.manifestId)
    seed.db.prepare("UPDATE index_manifests SET state='active' WHERE id=?").run(seed.manifestId)
    seed.db.close()
    await expect(openDatabase()).rejects.toThrow('RAG_V3_STORED_STATE_INVALID')
    assertStill42()
    expect(readdirSync(join(paths.root, 'backups')).some((n) => n.startsWith('pre-migrate-'))).toBe(true)
  })
  it('rejects cross-root 0042 evidence and atomically rolls back direct structural migration too', async () => {
    const seed = seed42(),
      other = putDerivedPayload(seed.db, { rootType: 'note', rootId: 'other-root', lifecycle: 'other' }, Buffer.from('different'), 1)
    seed.db
      .prepare(
        `INSERT INTO evidence_snapshots(id,vault_id,root_type,root_id,revision_id,view,spans,content_hash,trust,provenance,navigation_target,body_payload_id,availability,created_at) VALUES(?,?,'note','legacy-note',?,'source','[]',?,'data','{}','{}',?,'available',1)`
      )
      .run(uuidv7(), uuidv7(), seed.revisionId, payloadHash('different'), other)
    expect(seed.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    expect(() => migrate(drizzle(seed.db), { migrationsFolder: 'resources/migrations' })).toThrow()
    expect(seed.db.prepare('SELECT count(*) n FROM __drizzle_migrations').get()).toEqual({ n: 43 })
    expect((seed.db.pragma('table_info(evidence_snapshots)') as { name: string }[]).some((c) => c.name === 'payload_scope_key')).toBe(false)
    seed.db.close()
    await expect(openDatabase()).rejects.toThrow('RAG_V3_STORED_STATE_INVALID')
    assertStill42()
  })
  it('rejects ambiguous mixed lifecycle refs instead of selecting an arbitrary scope', async () => {
    const seed = seed42(),
      other = putDerivedPayload(seed.db, { rootType: 'note', rootId: 'legacy-note', lifecycle: 'other' }, Buffer.from('aux'), 1)
    seed.db
      .prepare(
        `INSERT INTO evidence_snapshots(id,vault_id,root_type,root_id,revision_id,view,spans,content_hash,trust,provenance,navigation_target,body_payload_id,auxiliary_payload_id,availability,created_at) VALUES(?,?,'note','legacy-note',?,'source','[]',?,'data','{}','{}',?,?,'available',1)`
      )
      .run(uuidv7(), uuidv7(), seed.revisionId, payloadHash('fixture-source'), seed.payloadId, other)
    seed.db.close()
    await expect(openDatabase()).rejects.toThrow('RAG_V3_STORED_STATE_INVALID')
    assertStill42()
  })
  it('verifies stored bytes, not just two mutually consistent metadata hashes', async () => {
    const seed = seed42()
    // Isolated corrupt-file simulation; normal writes cannot mutate a payload's immutable bytes.
    seed.db.exec('DROP TRIGGER derived_payloads_immutable')
    seed.db.prepare('UPDATE derived_payloads SET bytes=? WHERE id=?').run(Buffer.from('corrupt'), seed.payloadId)
    seed.db.close()
    await expect(openDatabase()).rejects.toThrow('RAG_V3_STORED_STATE_INVALID')
    assertStill42()
  })
})

describe('0042 frozen matrix upgrade integrity', () => {
  function frozenMatrix(db: Database.Database, manifestId: string): { versionId: string; draftCaseId: string } {
    const datasetId = uuidv7(),
      versionId = uuidv7(),
      draftVersion = uuidv7(),
      caseId = uuidv7(),
      draftCaseId = uuidv7(),
      planId = uuidv7(),
      policyId = uuidv7()
    db.prepare("INSERT INTO eval_datasets(id,name,created_at,updated_at) VALUES(?,'fixture',1,1)").run(datasetId)
    for (const [id, version] of [
      [versionId, 1],
      [draftVersion, 2]
    ])
      db.prepare(
        `INSERT INTO eval_dataset_versions(id,dataset_id,version,collection_hash,state,annotation_provenance,created_at) VALUES(?,?,?,?,'draft','{}',1)`
      ).run(id, datasetId, version, payloadHash('collection'))
    for (const [id, version] of [
      [caseId, versionId],
      [draftCaseId, draftVersion]
    ])
      db.prepare(
        `INSERT INTO eval_cases(id,version_id,scenario,format,scope,expected_atom_refs,must_pass,author,status,availability,created_at) VALUES(?,?,'fixture','text','{}','[]',1,'human','confirmed','unknown',1)`
      ).run(id, version)
    db.prepare("UPDATE eval_dataset_versions SET frozen_at=1,state='frozen' WHERE id=?").run(versionId)
    db.prepare(
      `INSERT INTO quality_gate_policies(id,policy_version,mandatory_checks,must_pass_case_rules,scenario_thresholds,sample_rules,created_at) VALUES(?,'v1','[]','{}','{}','{}',1)`
    ).run(policyId)
    const matrixHash = payloadHash(JSON.stringify([{ planId, caseId, configurationId: 'configuration', repetition: 1 }]))
    db.prepare(
      `INSERT INTO eval_plans(id,dataset_version_id,configurations,baseline_manifest_id,candidate_manifest_id,model_hash,strategy_hash,control_hash,repetitions,budget,matrix_hash,result_selection_policy,created_at,model_profile_id,metric_version,gate_policy_id,judge_prompt_hash,judge_parser_hash,plan_hash) VALUES(?,?,'[{"id":"configuration"}]',?,?,?,?,?,1,'{}',?,'{"selection":"first_valid_completion"}',1,?,'v1',?,?,?,?)`
    ).run(
      planId,
      versionId,
      manifestId,
      manifestId,
      payloadHash('m'),
      payloadHash('s'),
      payloadHash('c'),
      matrixHash,
      uuidv7(),
      policyId,
      payloadHash('j'),
      payloadHash('p'),
      payloadHash('plan')
    )
    db.prepare(
      "INSERT INTO eval_expected_matrix(id,plan_id,dataset_version_id,case_id,configuration_id,repetition,source_bindings,created_at) VALUES(?,?,?,?,'configuration',1,'[]',1)"
    ).run(uuidv7(), planId, versionId, caseId)
    db.prepare('UPDATE eval_plans SET frozen_at=1 WHERE id=?').run(planId)
    return { versionId, draftCaseId }
  }
  it('preserves a valid frozen matrix when upgrading an existing 0042 database', async () => {
    const seed = seed42()
    frozenMatrix(seed.db, seed.manifestId)
    const before = seed.db.prepare('SELECT * FROM eval_expected_matrix').all()
    seed.db.close()
    await openDatabase()
    expect(getSqlite().prepare('SELECT * FROM eval_expected_matrix').all()).toEqual(before)
  })
  it('detects a 0042 draft-to-frozen case move that invalidated the already-frozen denominator', async () => {
    const seed = seed42(),
      matrix = frozenMatrix(seed.db, seed.manifestId)
    seed.db.prepare('UPDATE eval_cases SET version_id=? WHERE id=?').run(matrix.versionId, matrix.draftCaseId)
    expect(seed.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    seed.db.close()
    await expect(openDatabase()).rejects.toThrow('RAG_V3_STORED_STATE_INVALID')
    assertStill42()
  })
})

const prior43 = join(root, 'migrations-43')
mkdirSync(join(prior43, 'meta'), { recursive: true })
const journal43 = JSON.parse(readFileSync('resources/migrations/meta/_journal.json', 'utf8'))
journal43.entries = journal43.entries.filter((entry: { idx: number }) => entry.idx <= 43)
writeFileSync(join(prior43, 'meta/_journal.json'), JSON.stringify(journal43))
for (const entry of journal43.entries) copyFileSync(`resources/migrations/${entry.tag}.sql`, join(prior43, `${entry.tag}.sql`))
function inlineFixture(
  kind: 'projection' | 'chunk' | 'inventory' | 'safe' | 'asset' | 'oversize-asset'
): { db: Database.Database; before: unknown } {
  const seed = seed42(),
    db = seed.db
  migrate(drizzle(db), { migrationsFolder: prior43 })
  const span = {
    rootRef: { entityType: 'note', entityId: 'legacy-note' },
    sourceSnapshotHash: payloadHash('fixture-source'),
    revisionId: seed.revisionId,
    unitId: uuidv7(),
    view: 'machine',
    location: {
      kind: 'text',
      start: 0,
      end: 4,
      precision: 'exact',
      revisionId: seed.revisionId,
      validationStatus: 'verified',
      ...(kind === 'safe' ? {} : { chapterPath: ['PRIVATE_OLD_PATH'] })
    }
  }
  const chunkId = uuidv7(),
    profileId = uuidv7()
  db.prepare(
    "INSERT INTO retrieval_chunk_revisions(id,revision_id,logical_unit_id,stable_owner_type,stable_owner_id,kind,ordinal,ordered_span_refs,relations,manual_constraint_refs,enabled,content_hash,availability,created_at) VALUES(?,?,?,'block','legacy-block','paragraph',0,?,'[]','[]',1,?,'unavailable',1)"
  ).run(chunkId, seed.revisionId, uuidv7(), kind === 'chunk' ? JSON.stringify([span]) : '[]', payloadHash('fixture-source'))
  const frozen = '{"outputDimension":2,"distanceMetric":"cosine"}'
  db.prepare(
    "INSERT INTO embedding_profiles(id,profile,profile_hash,output_dimension,distance_metric,created_at) VALUES(?,?,?,2,'cosine',1)"
  ).run(profileId, frozen, payloadHash(frozen))
  db.prepare(
    "INSERT INTO retrieval_projections(id,chunk_revision_id,revision_id,ordered_source_spans,encoding_spans,context_refs,embedding_profile_id,serialization_version,actual_input_hash,representation_context_hash,token_measurement,coverage,index_state,created_at) VALUES(?,?,?,?,?,'[]',?,'fixture',?,?,'{\"state\":\"unknown\"}','{}','unavailable',1)"
  ).run(
    uuidv7(),
    chunkId,
    seed.revisionId,
    kind === 'projection' || kind === 'safe' ? JSON.stringify([span]) : '[]',
    '[]',
    profileId,
    payloadHash('input'),
    payloadHash('context')
  )
  db.prepare(
    "INSERT INTO source_content_inventory(id,revision_id,native_spans,measurement_unit,denominator_state,represented,lexical_indexed,vector_indexed,excluded,unavailable,reason_code,created_at) VALUES(?,?,'[]','unit','unknown',?,'[]','[]','[]','[]','UNKNOWN',1)"
  ).run(
    uuidv7(),
    seed.revisionId,
    kind === 'inventory'
      ? JSON.stringify([span])
      : kind === 'asset'
        ? JSON.stringify([{ legacyType: 'asset', legacyId: `${uuidv7()}:${uuidv7()}:${'a'.repeat(64)}` }])
        : kind === 'oversize-asset'
          ? JSON.stringify([{ legacyType: 'asset', legacyId: 'a'.repeat(257) }])
          : JSON.stringify([{ legacyType: 'block', legacyId: 'legacy-block' }])
  )
  return { db, before: inlineSnapshot(db) }
}
function inlineSnapshot(db: Database.Database): unknown {
  return Object.fromEntries(
    [
      '__drizzle_migrations',
      'representation_revisions',
      'retrieval_chunk_revisions',
      'retrieval_projections',
      'source_content_inventory',
      'derived_payloads',
      'blocks',
      'notes',
      'meta'
    ].map((table) => [table, { columns: db.pragma(`table_info(${table})`), rows: db.prepare(`SELECT * FROM ${table}`).all() }])
  )
}
describe('private inline locator refusal before additive upgrade', () => {
  it.each(['projection', 'chunk', 'inventory'] as const)(
    'refuses pre44 %s private metadata without migration/body/hash changes',
    async (kind) => {
      const { db, before } = inlineFixture(kind)
      db.close()
      await expect(openDatabase()).rejects.toThrow('RAG_INLINE_METADATA_UNSAFE')
      expect(() => getDb()).toThrow('Database not opened')
      const check = readOld()
      try {
        expect(inlineSnapshot(check)).toEqual(before)
      } finally {
        check.close()
      }
    }
  )
  it('preserves safe structural and current-only legacy rows during upgrade', async () => {
    const { db } = inlineFixture('safe'),
      before = db.prepare('SELECT ordered_source_spans FROM retrieval_projections').all()
    db.close()
    await openDatabase()
    expect(getSqlite().prepare('SELECT ordered_source_spans FROM retrieval_projections').all()).toEqual(before)
    expect(getSqlite().prepare('SELECT count(*) n FROM __drizzle_migrations').get()).toEqual({ n: latestMigrationCount })
  })
  it('accepts a stored composite note-image legacy reference during startup', async () => {
    const { db } = inlineFixture('asset')
    db.close()
    await openDatabase()
    expect(
      getSqlite()
        .prepare(
          "SELECT json_extract(represented,'$[0].legacyType') type, length(json_extract(represented,'$[0].legacyId')) length FROM source_content_inventory WHERE json_array_length(represented)=1"
        )
        .get()
    ).toEqual({ type: 'asset', length: 138 })
  })
  it('still rejects a legacy reference beyond the bounded composite key limit', async () => {
    const { db } = inlineFixture('oversize-asset')
    db.close()
    await expect(openDatabase()).rejects.toThrow('RAG_INLINE_METADATA_UNSAFE')
  })
  it('does not silently accept unsafe44 rows introduced by direct schema-only migration', async () => {
    const { db } = inlineFixture('projection')
    // Raw Drizzle migration is schema-only; application data validation belongs to opened-vault startup.
    migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
    const before = inlineSnapshot(db)
    db.close()
    await expect(openDatabase()).rejects.toThrow('RAG_INLINE_METADATA_UNSAFE')
    const check = readOld()
    try {
      expect(inlineSnapshot(check)).toEqual(before)
    } finally {
      check.close()
    }
  })
})

import { RepresentationStore } from '../../ai/representationStore'
it('refuses unsafe already44 supplied and readonly connections at the store entrypoint', () => {
  const { db } = inlineFixture('projection')
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
  const before = inlineSnapshot(db)
  expect(() => new RepresentationStore({ vaultId: 'fixture', connection: db })).toThrow('RAG_INLINE_METADATA_UNSAFE')
  expect(inlineSnapshot(db)).toEqual(before)
  db.close()
  const readonly = new Database(join(paths.root, 'jiwei.db'), { readonly: true })
  try {
    expect(() => new RepresentationStore({ vaultId: 'fixture', connection: readonly })).toThrow('RAG_INLINE_METADATA_UNSAFE')
    expect(inlineSnapshot(readonly)).toEqual(before)
  } finally {
    readonly.close()
  }
})
