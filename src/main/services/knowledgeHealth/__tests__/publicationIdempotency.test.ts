import Database from 'better-sqlite3'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { v5 as uuidv5, v7 as uuidv7 } from 'uuid'
import { registerPayloadFunctions, payloadHash } from '../../../db/derivedPayloads'
import { RepresentationStore } from '../../ai/representationStore'

let db: Database.Database, directory: string, manifestId: string, previewId: string
const tables = ['index_publications', 'index_candidate_decisions'] as const
type AuditTable = (typeof tables)[number]
const insert = (table: AuditTable, id: string, actor: string, keyHash?: string) => {
  if (table === 'index_publications')
    db.prepare(
      `INSERT INTO index_publications(id,to_manifest_id,actor,reason,created_at,availability${keyHash === undefined ? '' : ',idempotency_key_hash'})
      VALUES(?,?,?,'MIGRATION_FIXTURE',1,'available'${keyHash === undefined ? '' : ',?'})`
    ).run(id, manifestId, actor, ...(keyHash === undefined ? [] : [keyHash]))
  else
    db.prepare(
      `INSERT INTO index_candidate_decisions(id,candidate_manifest_id,action,from_state,to_state,preview_id,actor,reason,created_at,availability${keyHash === undefined ? '' : ',idempotency_key_hash'})
      VALUES(?,?,'reject','candidate_ready','rejecting',?,?,'MIGRATION_FIXTURE',1,'available'${keyHash === undefined ? '' : ',?'})`
    ).run(id, manifestId, previewId, actor, ...(keyHash === undefined ? [] : [keyHash]))
}
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'jiwei-publication-upgrade-'))
  mkdirSync(join(directory, 'meta'))
  const journal = JSON.parse(readFileSync('resources/migrations/meta/_journal.json', 'utf8'))
  journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx < 66)
  writeFileSync(join(directory, 'meta/_journal.json'), JSON.stringify(journal))
  for (const entry of journal.entries) symlinkSync(resolve(`resources/migrations/${entry.tag}.sql`), join(directory, `${entry.tag}.sql`))
  db = new Database(':memory:')
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: directory })
  const vaultId = 'migration-only',
    lexicalId = uuidv7(),
    hash = payloadHash('migration-only')
  db.prepare(
    "INSERT INTO lexical_index_catalog(id,generation,schema_hash,serialization_version,state,created_at) VALUES(?,1,?,'chunk-body-v1','building',1)"
  ).run(lexicalId, hash)
  manifestId = new RepresentationStore({ connection: db, vaultId }).createManifest({
    id: { vaultId, id: uuidv7() },
    baseManifest: null,
    roots: [],
    projectionEntries: [],
    lexicalEntries: [],
    lexicalBinding: {
      lexicalIndexId: lexicalId,
      generation: 1,
      schemaHash: hash,
      serializationVersion: 'chunk-body-v1',
      memberHash: payloadHash('[]')
    },
    vectorBinding: { state: 'vector_unavailable', reasonCode: 'MIGRATION_FIXTURE' },
    embeddingProfileId: null,
    compatibilityEpoch: null,
    strategyHash: hash,
    purpose: 'health_correction'
  }).ref.id
  previewId = uuidv7()
  db.prepare(
    "INSERT INTO change_previews(id,action,content_hash,permission_hash,config_hash,expires_at,availability,created_at) VALUES(?,'reject',?,?,?,600001,'available',1)"
  ).run(previewId, hash, hash, hash)
})
afterEach(() => {
  if (db?.open) db.close()
  rmSync(directory, { recursive: true, force: true })
})
const upgrade = () =>
  db.transaction(() => {
    for (const sql of readFileSync('resources/migrations/0066_publication_idempotency.sql', 'utf8').split('--> statement-breakpoint'))
      db.exec(sql)
  })()

// These are migration/audit invariants only, never sealed release-quality facts.
it('upgrades real pre-0066 tables without assigning keys or rewriting legacy audit identities', () => {
  insert('index_publications', uuidv7(), 'legacy')
  insert('index_candidate_decisions', uuidv5('legacy-rejection', uuidv5.URL), 'legacy')
  const before = tables.map((table) => db.prepare(`SELECT * FROM ${table}`).all())
  upgrade()
  tables.forEach((table, index) =>
    expect(db.prepare(`SELECT * FROM ${table}`).all()).toEqual(
      (before[index] as Record<string, unknown>[]).map((row) => ({ ...row, idempotency_key_hash: null }))
    )
  )
  expect(db.pragma('foreign_key_check')).toEqual([])
})
it.each(tables)('keeps %s actor/key receipts unique and immutable, including INSERT OR REPLACE', (table) => {
  upgrade()
  const id = uuidv7(),
    keyHash = payloadHash('same-confirmation')
  insert(table, id, 'actor', keyHash)
  expect(() => insert(table, uuidv7(), 'actor', keyHash)).toThrow('PUBLICATION_IDEMPOTENCY_CONFLICT')
  expect(() => insert(table, uuidv7(), 'actor', 'invalid')).toThrow('PUBLICATION_IDEMPOTENCY_CONFLICT')
  expect(() => db.prepare(`UPDATE ${table} SET idempotency_key_hash=? WHERE id=?`).run(payloadHash('changed'), id)).toThrow(
    'PUBLICATION_IDEMPOTENCY_IMMUTABLE'
  )
  expect(() => db.prepare(`INSERT OR REPLACE INTO ${table} SELECT * FROM ${table} WHERE id=?`).run(id)).toThrow(
    'PUBLICATION_IDEMPOTENCY_CONFLICT'
  )
  insert(table, uuidv7(), 'other-actor', keyHash)
  insert(table, uuidv7(), 'legacy-null')
  insert(table, uuidv7(), 'legacy-null')
  expect(db.prepare(`SELECT count(*) n FROM ${table}`).get()).toEqual({ n: 4 })
})
