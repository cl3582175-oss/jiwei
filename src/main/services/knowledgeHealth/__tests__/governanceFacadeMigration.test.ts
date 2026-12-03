import { expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { putDerivedPayload, registerPayloadFunctions } from '../../../db/derivedPayloads'

it('upgrades a populated complete 0076 database without changing existing protected bytes or identities', () => {
  const directory = mkdtempSync(join(tmpdir(), 'jiwei-governance-migration-')),
    db = new Database(':memory:'),
    journal = JSON.parse(readFileSync('resources/migrations/meta/_journal.json', 'utf8')) as {
      entries: { idx: number; tag: string }[]
    }
  try {
    mkdirSync(join(directory, 'meta'))
    const prior = { ...journal, entries: journal.entries.filter((entry) => entry.idx <= 76) }
    expect(prior.entries.at(-1)?.idx).toBe(76)
    writeFileSync(join(directory, 'meta/_journal.json'), JSON.stringify(prior))
    for (const entry of prior.entries) copyFileSync(`resources/migrations/${entry.tag}.sql`, join(directory, `${entry.tag}.sql`))
    db.loadExtension(getLoadablePath())
    db.pragma('foreign_keys=ON')
    registerPayloadFunctions(db)
    migrate(drizzle(db), { migrationsFolder: directory })
    db.prepare(
      "INSERT INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES('prior-source','Prior actual source','file','library',1,1,1)"
    ).run()
    const payloadId = putDerivedPayload(
        db,
        { rootType: 'source', rootId: 'prior-source', lifecycle: 'legacy-durable' },
        Buffer.from('PRIOR_PROTECTED_BYTES')
      ),
      before = db.prepare('SELECT id,scope_key,content_hash,bytes FROM derived_payloads WHERE id=?').get(payloadId),
      sources = db.prepare('SELECT * FROM sources').all()
    migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
    expect(db.prepare('SELECT id,scope_key,content_hash,bytes FROM derived_payloads WHERE id=?').get(payloadId)).toEqual(before)
    expect(db.prepare('SELECT * FROM sources').all()).toEqual(sources)
    expect(db.prepare('SELECT count(*) n FROM conflict_governance_events').get()).toEqual({ n: 0 })
    expect(db.prepare('SELECT count(*) n FROM governance_preview_bindings').get()).toEqual({ n: 0 })
    expect(db.pragma('foreign_key_check')).toEqual([])
    expect(db.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }])
  } finally {
    db.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
