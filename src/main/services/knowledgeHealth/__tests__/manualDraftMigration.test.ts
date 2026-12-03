import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { expect, it } from 'vitest'
import { registerPayloadFunctions } from '../../../db/derivedPayloads'
import { validateRagStorageUpgrade } from '../../../db/ragStorageIntegrity'
it('upgrades actual 0075 without adopting UI-state text or changing source data, and is idempotent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jiwei-manual-draft-upgrade-')),
    folder = join(dir, 'migrations'),
    db = new Database(join(dir, 'legacy.db'))
  try {
    mkdirSync(join(folder, 'meta'), { recursive: true })
    const journal = JSON.parse(readFileSync('resources/migrations/meta/_journal.json', 'utf8')) as {
      entries: { idx: number; tag: string }[]
    }
    journal.entries = journal.entries.filter((entry) => entry.idx <= 75)
    writeFileSync(join(folder, 'meta/_journal.json'), JSON.stringify(journal))
    for (const { tag } of journal.entries) symlinkSync(resolve('resources/migrations', `${tag}.sql`), join(folder, `${tag}.sql`))
    db.loadExtension(getLoadablePath())
    db.pragma('foreign_keys=ON')
    registerPayloadFunctions(db)
    migrate(drizzle(db), { migrationsFolder: folder })
    db.exec(
      "INSERT INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES('original','Original source','file','library',1,1,1)"
    )
    db.prepare("INSERT INTO ui_states(message_id,component_id,state,updated_at) VALUES('legacy','component',?,1)").run(
      JSON.stringify({ body: 'not an authorized draft owner' })
    )
    const source = db.prepare('SELECT * FROM sources').all(),
      ui = db.prepare('SELECT * FROM ui_states').all()
    validateRagStorageUpgrade(db)
    migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
    expect(db.prepare('SELECT * FROM sources').all()).toEqual(source)
    expect(db.prepare('SELECT * FROM ui_states').all()).toEqual(ui)
    expect(db.prepare('SELECT * FROM manual_form_drafts').all()).toEqual([])
    validateRagStorageUpgrade(db)
    const count = db.prepare('SELECT count(*) n FROM __drizzle_migrations').get()
    migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
    expect(db.prepare('SELECT count(*) n FROM __drizzle_migrations').get()).toEqual(count)
    expect(db.pragma('foreign_key_check')).toEqual([])
    expect(db.pragma('quick_check')).toEqual([{ quick_check: 'ok' }])
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
