import { expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { putDerivedPayload, registerPayloadFunctions } from '../../../db/derivedPayloads'

it('upgrades actual 0077 additively and idempotently while retaining prior rows and rejecting unbound check confirmations', () => {
  const directory = mkdtempSync(join(tmpdir(), 'jiwei-check-work-upgrade-')),
    db = new Database(join(directory, 'prior.db'))
  try {
    const journal = JSON.parse(readFileSync('resources/migrations/meta/_journal.json', 'utf8')) as {
        entries: { idx: number; tag: string; when: number }[]
      },
      through = (index: number) => {
        const folder = join(directory, `migrations-${index}`),
          entries = journal.entries.filter((entry) => entry.idx <= index)
        mkdirSync(join(folder, 'meta'), { recursive: true })
        writeFileSync(join(folder, 'meta/_journal.json'), JSON.stringify({ ...journal, entries }))
        for (const entry of entries) symlinkSync(resolve('resources/migrations', entry.tag + '.sql'), join(folder, entry.tag + '.sql'))
        return folder
      }
    db.loadExtension(getLoadablePath())
    db.pragma('foreign_keys=ON')
    registerPayloadFunctions(db)
    migrate(drizzle(db), { migrationsFolder: through(77) })
    db.prepare(
      "INSERT INTO sources(id,title,kind,accessed_at,created_at,updated_at) VALUES('existing','Retained source','document',1,1,1)"
    ).run()
    const scope = { rootType: 'source' as const, rootId: 'existing', lifecycle: 'existing-grant' },
      bytes = Buffer.from('Actual retained independent bytes'),
      id = putDerivedPayload(db, scope, bytes),
      source = db.prepare('SELECT * FROM sources').all(),
      payload = db.prepare('SELECT * FROM derived_payloads WHERE id=?').get(id),
      count = db.prepare('SELECT count(*) n FROM __drizzle_migrations').get() as { n: number }
    const checkFolder = through(78)
    migrate(drizzle(db), { migrationsFolder: checkFolder })
    expect(db.prepare('SELECT * FROM sources').all()).toEqual(source)
    expect(db.prepare('SELECT * FROM derived_payloads WHERE id=?').get(id)).toEqual(payload)
    expect(db.prepare('SELECT count(*) n FROM __drizzle_migrations').get()).toEqual({ n: count.n + 1 })
    migrate(drizzle(db), { migrationsFolder: checkFolder })
    expect(db.prepare('SELECT count(*) n FROM __drizzle_migrations').get()).toEqual({ n: count.n + 1 })
    // Later additive migrations must retain the 0078 contract and prior bytes.
    migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
    expect(
      (db.prepare('SELECT created_at FROM __drizzle_migrations ORDER BY id').all() as { created_at: number }[]).map((row) => row.created_at)
    ).toEqual(journal.entries.map((entry) => entry.when))
    expect(db.prepare('SELECT * FROM sources').all()).toEqual(source)
    expect(db.prepare('SELECT * FROM derived_payloads WHERE id=?').get(id)).toEqual(payload)
    migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
    expect(db.prepare('SELECT count(*) n FROM __drizzle_migrations').get()).toEqual({ n: journal.entries.length })
    expect(() =>
      db
        .prepare(
          "INSERT INTO governance_actions(record_type,id,preview_id,actor,idempotency_key,job_id,request_hash,receipt,created_at) VALUES('work_confirmation','bad','missing','actor','long-enough-confirmation','missing',?,'{}',1)"
        )
        .run('a'.repeat(64))
    ).toThrow('WORK_CONFIRMATION_BINDING_INVALID')
    expect(db.pragma('foreign_key_check')).toEqual([])
    expect(db.pragma('quick_check')).toEqual([{ quick_check: 'ok' }])
  } finally {
    db.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
