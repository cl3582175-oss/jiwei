import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { expect, it } from 'vitest'
import { payloadScopeKey, putDerivedPayload, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { validateRagStorageUpgrade } from '../../../db/ragStorageIntegrity'

it('upgrades actual 0074 without adopting or rewriting legacy gap rows, and remains idempotent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jiwei-gap-upgrade-')),
    folder = join(dir, 'migrations'),
    db = new Database(join(dir, 'legacy.db'))
  try {
    mkdirSync(join(folder, 'meta'), { recursive: true })
    const journal = JSON.parse(readFileSync('resources/migrations/meta/_journal.json', 'utf8')) as {
      entries: { idx: number; tag: string }[]
    }
    journal.entries = journal.entries.filter((entry) => entry.idx <= 74)
    writeFileSync(join(folder, 'meta/_journal.json'), JSON.stringify(journal))
    for (const { tag } of journal.entries) symlinkSync(resolve('resources/migrations', `${tag}.sql`), join(folder, `${tag}.sql`))
    db.loadExtension(getLoadablePath())
    db.pragma('foreign_keys=ON')
    registerPayloadFunctions(db)
    migrate(drizzle(db), { migrationsFolder: folder })
    const scope = {
        ownerType: 'artifact' as const,
        ownerId: 'knowledge_gap_candidate:legacy' as const,
        lifecycle: 'legacy-owned-lifecycle'
      },
      bytes = Buffer.from('Legacy topic bytes retain their original independent lifecycle'),
      topic = putDerivedPayload(db, scope, bytes)
    db.prepare(
      "INSERT INTO knowledge_gap_candidates(id,payload_scope_key,authorized_query_refs,topic_payload_id,evidence_coverage,review_status,availability,created_at) VALUES('legacy',?,'[]',?,'{}','deferred','available',1)"
    ).run(payloadScopeKey(scope), topic)
    const original = db.prepare('SELECT * FROM knowledge_gap_candidates').get()
    validateRagStorageUpgrade(db)
    migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
    expect(db.prepare('SELECT * FROM knowledge_gap_candidates').get()).toEqual({ ...(original as object), actor: null, version: 0 })
    expect(db.prepare('SELECT bytes FROM derived_payloads WHERE id=?').get(topic)).toEqual({ bytes })
    expect(() => db.prepare("UPDATE knowledge_gap_candidates SET actor='current' WHERE id='legacy'").run()).toThrow(
      'GAP_IDENTITY_IMMUTABLE'
    )
    expect(db.prepare('SELECT * FROM knowledge_gap_source_bindings').all()).toEqual([])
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
