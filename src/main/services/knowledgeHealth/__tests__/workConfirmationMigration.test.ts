import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { v7 as uuidv7 } from 'uuid'
import { payloadHash, payloadScopeKey, putDerivedPayload, registerPayloadFunctions } from '../../../db/derivedPayloads'

let db: Database.Database
let priorMigrations: string
let targetMigrations: string
let beforeActionLedger: string
beforeAll(() => {
  priorMigrations = mkdtempSync(join(tmpdir(), 'jiwei-pre-work-confirmation-'))
  mkdirSync(join(priorMigrations, 'meta'))
  const journal = JSON.parse(readFileSync('resources/migrations/meta/_journal.json', 'utf8'))
  beforeActionLedger = join(priorMigrations, 'before-action-ledger')
  mkdirSync(join(beforeActionLedger, 'meta'), { recursive: true })
  const preLedger = { ...journal, entries: journal.entries.filter((entry: { idx: number }) => entry.idx <= 84) }
  writeFileSync(join(beforeActionLedger, 'meta/_journal.json'), JSON.stringify(preLedger))
  for (const { tag } of preLedger.entries)
    symlinkSync(resolve('resources/migrations', `${tag}.sql`), join(beforeActionLedger, `${tag}.sql`))
  targetMigrations = join(priorMigrations, 'target-0063')
  mkdirSync(join(targetMigrations, 'meta'), { recursive: true })
  const target = { ...journal, entries: journal.entries.filter((entry: { idx: number }) => entry.idx <= 63) }
  writeFileSync(join(targetMigrations, 'meta/_journal.json'), JSON.stringify(target))
  for (const entry of target.entries) copyFileSync(`resources/migrations/${entry.tag}.sql`, join(targetMigrations, `${entry.tag}.sql`))
  journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx < 63)
  writeFileSync(join(priorMigrations, 'meta/_journal.json'), JSON.stringify(journal))
  for (const entry of journal.entries) copyFileSync(`resources/migrations/${entry.tag}.sql`, join(priorMigrations, `${entry.tag}.sql`))
})
afterAll(() => rmSync(priorMigrations, { recursive: true, force: true }))
beforeEach(() => {
  db = new Database(':memory:')
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
})
afterEach(() => db.close())

const hash = payloadHash('{}')
function preview() {
  const id = uuidv7(),
    scope = { ownerType: 'artifact' as const, ownerId: `change_preview:${id}` as const, lifecycle: 'work-preview' },
    bytes = Buffer.from('{}'),
    payloadId = putDerivedPayload(db, scope, bytes)
  db.prepare(
    `INSERT INTO change_previews(id,payload_scope_key,action,content_hash,permission_hash,config_hash,
    impact_payload_id,expires_at,availability,created_at) VALUES(?,?,'reexecute',?,?,?,?,600001,'available',1)`
  ).run(id, payloadScopeKey(scope), payloadHash(bytes), hash, hash, payloadId)
  return id
}
function job(previewId: string) {
  const id = uuidv7()
  db.prepare(
    `INSERT INTO jobs(id,kind,status,payload,run_after,created_at,updated_at) VALUES(?,'knowledge.reexecute','queued',?,1,1,1)`
  ).run(id, JSON.stringify({ previewId, actor: 'actual-reviewer', vaultId: 'test-vault' }))
  db.prepare('UPDATE change_previews SET consumed_at=2 WHERE id=?').run(previewId)
  return id
}
function confirmation(previewId: string, jobId: string, key = 'confirmed-work-0001', legacy = false) {
  const id = uuidv7(),
    receipt = JSON.stringify({ vaultId: 'test-vault', jobId, status: 'queued', actualTargets: [], unprocessed: [] })
  db.prepare(
    legacy
      ? `INSERT INTO knowledge_work_confirmations(id,preview_id,actor,idempotency_key,job_id,request_hash,receipt,created_at)
        VALUES(?,?,'actual-reviewer',?,?,?,?,2)`
      : `INSERT INTO governance_actions(record_type,id,preview_id,actor,idempotency_key,job_id,request_hash,receipt,created_at)
        VALUES('work_confirmation',?,?,'actual-reviewer',?,?,?,?,2)`
  ).run(id, previewId, key, jobId, hash, receipt)
  return id
}

it('migrates a real reexecute confirmation without creating or depending on a representation draft', () => {
  const previewId = preview(),
    jobId = job(previewId),
    id = confirmation(previewId, jobId)
  expect(db.prepare('SELECT preview_id,job_id,request_hash FROM knowledge_work_confirmations WHERE id=?').get(id)).toEqual({
    preview_id: previewId,
    job_id: jobId,
    request_hash: hash
  })
  expect(db.prepare('SELECT count(*) n FROM representation_drafts').get()).toEqual({ n: 0 })
  expect(db.pragma('foreign_key_check')).toEqual([])
})

it('keeps the actual preview/job receipt immutable and rejects a reused reviewer key across different previews', () => {
  const previewId = preview(),
    jobId = job(previewId),
    id = confirmation(previewId, jobId),
    original = db.prepare('SELECT * FROM knowledge_work_confirmations WHERE id=?').get(id)
  const otherPreview = preview(),
    otherJob = job(otherPreview)
  expect(() => confirmation(otherPreview, otherJob)).toThrow()
  expect(() => db.prepare('UPDATE governance_actions SET request_hash=? WHERE id=?').run('f'.repeat(64), id)).toThrow()
  expect(() => db.prepare('UPDATE governance_actions SET receipt=? WHERE id=?').run('{}', id)).toThrow()
  expect(() => db.prepare('UPDATE governance_actions SET job_id=? WHERE id=?').run(otherJob, id)).toThrow()
  expect(() => db.prepare('DELETE FROM governance_actions WHERE id=?').run(id)).toThrow('WORK_CONFIRMATION_IMMUTABLE')
  expect(() =>
    db
      .prepare(
        `INSERT OR REPLACE INTO governance_actions(record_type,id,preview_id,actor,idempotency_key,job_id,request_hash,receipt,created_at)
      SELECT 'work_confirmation',id,preview_id,actor,idempotency_key,job_id,request_hash,receipt,created_at
      FROM knowledge_work_confirmations WHERE id=?`
      )
      .run(id)
  ).toThrow('WORK_CONFIRMATION_IMMUTABLE')
  expect(db.prepare('SELECT * FROM knowledge_work_confirmations WHERE id=?').get(id)).toEqual(original)
})

it('rejects short keys and receipts which point to a different actual job', () => {
  const previewId = preview(),
    jobId = job(previewId)
  expect(() => confirmation(previewId, jobId, 'short')).toThrow()
  expect(() =>
    db
      .prepare(
        `INSERT INTO governance_actions(record_type,id,preview_id,actor,idempotency_key,job_id,request_hash,receipt,created_at)
    VALUES('work_confirmation',?,?,'actual-reviewer','confirmed-work-0002',?,?,?,1)`
      )
      .run(
        uuidv7(),
        previewId,
        jobId,
        hash,
        JSON.stringify({ vaultId: 'test-vault', jobId: uuidv7(), status: 'queued', actualTargets: [], unprocessed: [] })
      )
  ).toThrow()
  expect(db.prepare('SELECT count(*) n FROM knowledge_work_confirmations').get()).toEqual({ n: 0 })
})

it('preserves populated 0062 previews, query payload bytes, jobs and schema through an idempotent 0063 upgrade', () => {
  db.close()
  db = new Database(':memory:')
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: priorMigrations })
  const previewId = preview(),
    jobId = job(previewId),
    tables = ['change_previews', 'derived_payloads', 'jobs'],
    rows = () => tables.map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY id`).all()),
    before = rows(),
    schema = db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name').all(),
    count = (db.prepare('SELECT count(*) n FROM __drizzle_migrations').get() as { n: number }).n
  expect(() => confirmation(previewId, jobId, undefined, true)).toThrow('no such table')
  migrate(drizzle(db), { migrationsFolder: targetMigrations })
  expect(rows()).toEqual(before)
  expect(
    db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_master WHERE tbl_name<>? ORDER BY type,name').all('knowledge_work_confirmations')
  ).toEqual(schema)
  expect(db.prepare('SELECT count(*) n FROM __drizzle_migrations').get()).toEqual({ n: count + 1 })
  confirmation(previewId, jobId, undefined, true)
  const confirmations = db.prepare('SELECT * FROM knowledge_work_confirmations').all()
  migrate(drizzle(db), { migrationsFolder: targetMigrations })
  expect(rows()).toEqual(before)
  expect(db.prepare('SELECT * FROM knowledge_work_confirmations').all()).toEqual(confirmations)
  expect(db.prepare('SELECT count(*) n FROM __drizzle_migrations').get()).toEqual({ n: count + 1 })
  expect(db.pragma('foreign_key_check')).toEqual([])
})

function openPriorActionStorage(name: string) {
  db.close()
  db = new Database(join(priorMigrations, name))
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: beforeActionLedger })
}

it('moves a completed 0084 work receipt into the action ledger without changing its replay identity', () => {
  openPriorActionStorage('prior-work.db')
  const previewId = preview(),
    jobId = job(previewId),
    id = confirmation(previewId, jobId, undefined, true)
  db.prepare("UPDATE jobs SET status='done' WHERE id=?").run(jobId)
  const legacy = db.prepare('SELECT * FROM knowledge_work_confirmations WHERE id=?').get(id),
    originalJob = db.prepare('SELECT * FROM jobs WHERE id=?').get(jobId),
    originalPreview = db.prepare('SELECT * FROM change_previews WHERE id=?').get(previewId)
  expect(legacy).toMatchObject({ id, preview_id: previewId, job_id: jobId, idempotency_key: 'confirmed-work-0001' })

  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
  expect(db.prepare("SELECT type FROM sqlite_schema WHERE name='governance_actions'").get()).toEqual({ type: 'table' })
  expect(
    db
      .prepare(
        `SELECT name FROM sqlite_schema WHERE type='table' AND name IN (
      'draft_change_confirmations','knowledge_work_confirmations','semantic_review_confirmations','similarity_governance_confirmations',
      'governance_preview_bindings','knowledge_gap_status_confirmations','knowledge_gap_status_preview_bindings'
    )`
      )
      .all()
  ).toEqual([])
  expect(
    db
      .prepare(
        `SELECT id,preview_id,actor,idempotency_key,job_id,request_hash,receipt,created_at
    FROM governance_actions WHERE record_type='work_confirmation' AND id=?`
      )
      .get(id)
  ).toEqual(legacy)
  expect(
    db
      .prepare('SELECT * FROM knowledge_work_confirmations WHERE actor=? AND idempotency_key=?')
      .get('actual-reviewer', 'confirmed-work-0001')
  ).toEqual(legacy)
  expect(db.prepare('SELECT * FROM jobs WHERE id=?').get(jobId)).toEqual(originalJob)
  expect(db.prepare('SELECT * FROM change_previews WHERE id=?').get(previewId)).toEqual(originalPreview)
  expect(() => db.prepare("UPDATE governance_actions SET receipt='{}' WHERE id=?").run(id)).toThrow('WORK_CONFIRMATION_IMMUTABLE')
  expect(() => db.prepare('DELETE FROM jobs WHERE id=?').run(jobId)).toThrow('FOREIGN KEY')
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
  expect(db.prepare("SELECT count(*) n FROM governance_actions WHERE record_type='work_confirmation'").get()).toEqual({ n: 1 })
  expect(db.pragma('foreign_key_check')).toEqual([])
})

it('keeps a retired 0084 gap confirmation and its sequence after its preview body has been purged', () => {
  openPriorActionStorage('prior-gap.db')
  const gapId = uuidv7(),
    previewId = uuidv7(),
    auditId = uuidv7(),
    confirmationId = uuidv7(),
    actor = 'gap-reviewer',
    scope = {
      ownerType: 'artifact' as const,
      ownerId: `change_preview:${previewId}` as const,
      lifecycle: 'knowledge-gap-status-preview-v1'
    },
    bytes = Buffer.from(JSON.stringify({ actor, action: { gapId, expectedVersion: 0, status: 'dismissed' } })),
    contentHash = payloadHash(bytes),
    payloadId = putDerivedPayload(db, scope, bytes)
  db.prepare(
    `INSERT INTO knowledge_gap_candidates(id,payload_scope_key,authorized_query_refs,evidence_coverage,
    review_status,availability,created_at,actor,version)
    VALUES(?,json_array('artifact','knowledge_gap_candidate:'||?,'knowledge-gap-v1'),json_array(?),
    '{"fieldCoverage":"unknown","basis":"retained-query-observation-v1"}','unreviewed','available',1,?,0)`
  ).run(gapId, gapId, uuidv7(), actor)
  db.prepare(
    `INSERT INTO change_previews(id,payload_scope_key,action,content_hash,permission_hash,config_hash,
    impact_payload_id,expires_at,availability,created_at) VALUES(?,?,'gap_status',?,?,?,?,600001,'available',1)`
  ).run(previewId, payloadScopeKey(scope), contentHash, hash, hash, payloadId)
  db.prepare('INSERT INTO knowledge_gap_status_preview_bindings(id,gap_id,actor,created_at) VALUES(?,?,?,1)').run(previewId, gapId, actor)
  db.prepare('UPDATE change_previews SET consumed_at=2 WHERE id=?').run(previewId)
  db.prepare(
    `INSERT INTO safe_audit_payloads(id,schema_version,action,result,count,safe_ref,created_at)
    VALUES(?,'safe-audit-v1','gap_status','confirmed',1,json_array('knowledge_gap_candidate',?),2)`
  ).run(auditId, gapId)
  db.prepare(
    `INSERT INTO knowledge_gap_status_confirmations(sequence,id,preview_id,gap_id,actor,idempotency_key,
    from_version,to_version,from_status,to_status,safe_audit_id,created_at)
    VALUES(517,?,?,?,?,'gap-confirm-one-key',0,1,'unreviewed','dismissed',?,2)`
  ).run(confirmationId, previewId, gapId, actor, auditId)
  db.prepare("UPDATE knowledge_gap_candidates SET version=1,review_status='dismissed' WHERE id=?").run(gapId)
  db.prepare("UPDATE knowledge_gap_candidates SET availability='unavailable' WHERE id=?").run(gapId)
  expect(db.prepare('SELECT id FROM derived_payloads WHERE id=?').get(payloadId)).toBeUndefined()

  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
  expect(
    db
      .prepare("SELECT sequence,safe_audit_id,preview_id,to_version FROM governance_actions WHERE record_type='gap_confirmation' AND id=?")
      .get(confirmationId)
  ).toEqual({ sequence: 517, safe_audit_id: auditId, preview_id: previewId, to_version: 1 })
  expect(db.prepare('SELECT * FROM knowledge_gap_status_preview_bindings WHERE id=?').get(previewId)).toEqual({
    id: previewId,
    gap_id: gapId,
    actor,
    created_at: 1
  })
  expect(db.prepare('SELECT availability,impact_payload_id FROM change_previews WHERE id=?').get(previewId)).toEqual({
    availability: 'unavailable',
    impact_payload_id: null
  })
  expect(db.prepare("SELECT seq FROM sqlite_sequence WHERE name='governance_actions'").get()).toEqual({ seq: 518 })
  expect(() => db.prepare('UPDATE governance_actions SET to_version=2 WHERE id=?').run(confirmationId)).toThrow(
    'GAP_CONFIRMATION_IMMUTABLE'
  )
  expect(db.pragma('foreign_key_check')).toEqual([])
})
