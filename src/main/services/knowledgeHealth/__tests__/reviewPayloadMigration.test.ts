import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { expect, it } from 'vitest'
import { putDerivedPayload, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { validateRagStorageUpgrade } from '../../../db/ragStorageIntegrity'

it('upgrades the actual 0072 schema additively and idempotently without rewriting old rows or body bytes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jiwei-review-upgrade-')),
    folder = join(dir, 'migrations'),
    db = new Database(join(dir, 'legacy.db'))
  try {
    mkdirSync(join(folder, 'meta'), { recursive: true })
    const journal = JSON.parse(readFileSync('resources/migrations/meta/_journal.json', 'utf8')) as {
      entries: { idx: number; tag: string }[]
    }
    journal.entries = journal.entries.filter((entry) => entry.idx <= 72)
    writeFileSync(join(folder, 'meta/_journal.json'), JSON.stringify(journal))
    for (const { tag } of journal.entries) symlinkSync(resolve('resources/migrations', `${tag}.sql`), join(folder, `${tag}.sql`))
    db.loadExtension(getLoadablePath())
    db.pragma('foreign_keys=ON')
    registerPayloadFunctions(db)
    migrate(drizzle(db), { migrationsFolder: folder })
    db.prepare("INSERT INTO notes(id,title,learned_at,edited_at,created_at,updated_at) VALUES('existing','Original title',1,1,1,1)").run()
    const bytes = Buffer.from('Existing independently retained bytes'),
      payloadId = putDerivedPayload(db, { rootType: 'note', rootId: 'existing', lifecycle: 'existing-grant' }, bytes),
      tables = (
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*' AND name<>'__drizzle_migrations' AND name NOT GLOB 'vec*'"
          )
          .all() as { name: string }[]
      ).filter(({ name }) => !name.startsWith('vec')),
      before = tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()])
    expect(tables.map(({ name }) => name)).toEqual(expect.arrayContaining(['notes', 'derived_payloads', 'eval_judge_studies']))
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name='semantic_review_bindings_claim_id_unique'").get()).toBeUndefined()
    validateRagStorageUpgrade(db)
    migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
    expect(tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()])).toEqual(before)
    expect(db.prepare('SELECT bytes FROM derived_payloads WHERE id=?').get(payloadId)).toEqual({ bytes })
    const migrationCount = db.prepare('SELECT count(*) n FROM __drizzle_migrations').get()
    migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
    expect(db.prepare('SELECT count(*) n FROM __drizzle_migrations').get()).toEqual(migrationCount)
    expect(db.pragma('foreign_key_check')).toEqual([])
    expect(db.pragma('quick_check')).toEqual([{ quick_check: 'ok' }])
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
