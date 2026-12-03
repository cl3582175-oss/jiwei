import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let db: Database.Database
beforeEach(() => {
  db = new Database(':memory:')
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
})
afterEach(() => db.close())

function epoch(type: string, id: string): number {
  expect(db.prepare("SELECT name FROM sqlite_master WHERE name='source_observation_epochs'").get()).toBeDefined()
  const row = db.prepare('SELECT epoch FROM source_observation_epochs WHERE root_type=? AND root_id=?').get(type, id) as
    { epoch: number } | undefined
  return row?.epoch ?? 0
}
function annotation(id = 'a', type = 'note', target = 'note') {
  db.prepare(
    "INSERT INTO annotations(id,target_type,target_id,selector,motivation,body,created_at,updated_at) VALUES(?,?,?,'{}','commenting','A',1,1)"
  ).run(id, type, target)
}

describe('durable native observation mutation counters on actual SQLite', () => {
  it('upgrades populated legacy caches without rewriting observations and keeps a repeated migration idempotent', () => {
    const folder = mkdtempSync(join(tmpdir(), 'jiwei-legacy-observation-migrations-'))
    try {
      const journal = JSON.parse(readFileSync('resources/migrations/meta/_journal.json', 'utf8')) as {
        entries: { tag: string }[]
      }
      const observationMigration = journal.entries.findIndex((entry) => entry.tag === '0050_source_observation_epochs')
      expect(observationMigration).toBeGreaterThanOrEqual(0)
      const oldJournal = { ...journal, entries: journal.entries.slice(0, observationMigration) }
      mkdirSync(join(folder, 'meta'))
      writeFileSync(join(folder, 'meta/_journal.json'), JSON.stringify(oldJournal))
      for (const entry of oldJournal.entries) copyFileSync(`resources/migrations/${entry.tag}.sql`, join(folder, `${entry.tag}.sql`))
      db.close()
      db = new Database(':memory:')
      db.loadExtension(getLoadablePath())
      db.pragma('foreign_keys=ON')
      migrate(drizzle(db), { migrationsFolder: folder })
      annotation()
      db.prepare(
        "INSERT INTO source_pages(source_id,page,need,status,text,updated_at) VALUES('legacy-source',1,'scan','done','Legacy OCR',1)"
      ).run()
      db.prepare("INSERT INTO asset_texts VALUES('legacy-asset','Legacy image OCR','local:legacy',1)").run()
      const before = {
        annotations: db.prepare('SELECT * FROM annotations').all(),
        pages: db.prepare('SELECT * FROM source_pages').all(),
        images: db.prepare('SELECT * FROM asset_texts').all()
      }
      migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
      expect(db.prepare('SELECT * FROM annotations').all()).toEqual(before.annotations)
      expect(db.prepare('SELECT * FROM source_pages').all()).toEqual(
        before.pages.map((row) => ({ ...(row as Record<string, unknown>), input_frame: null }))
      )
      expect(db.prepare('SELECT * FROM asset_texts').all()).toEqual(before.images)
      expect(epoch('note', 'note')).toBe(0)
      expect(epoch('source', 'legacy-source')).toBe(0)
      expect(epoch('asset', 'legacy-asset')).toBe(0)
      db.prepare("UPDATE annotations SET body='new' WHERE id='a'").run()
      const observed = db.prepare('SELECT * FROM source_observation_epochs ORDER BY root_type,root_id').all()
      migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
      expect(db.prepare('SELECT * FROM source_observation_epochs ORDER BY root_type,root_id').all()).toEqual(observed)
      expect(epoch('note', 'note')).toBe(1)
      expect((db.prepare('SELECT count(*) AS n FROM __drizzle_migrations').get() as { n: number }).n).toBe(journal.entries.length)
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })
  it('records annotation A to B to A without changing another root or a no-op', () => {
    annotation()
    const captured = epoch('note', 'note')
    db.prepare("UPDATE annotations SET body=body,updated_at=updated_at WHERE id='a'").run()
    expect(epoch('note', 'note')).toBe(captured)
    annotation('b', 'source', 'other')
    expect(epoch('note', 'note')).toBe(captured)
    db.prepare("UPDATE annotations SET body='B' WHERE id='a'").run()
    db.prepare("UPDATE annotations SET body='A' WHERE id='a'").run()
    expect(epoch('note', 'note')).toBe(captured + 2)
    expect(epoch('source', 'other')).toBe(1)
  })

  it('retains tombstones through delete, restore, root moves and INSERT OR REPLACE', () => {
    annotation()
    db.prepare("DELETE FROM annotations WHERE id='a'").run()
    expect(epoch('note', 'note')).toBe(2)
    annotation()
    db.prepare("UPDATE annotations SET target_type='source',target_id='second' WHERE id='a'").run()
    expect(epoch('note', 'note')).toBe(4)
    expect(epoch('source', 'second')).toBe(1)
    db.prepare(
      "INSERT OR REPLACE INTO annotations(id,target_type,target_id,selector,motivation,body,created_at,updated_at) VALUES('a','note','third','{}','commenting','A',1,1)"
    ).run()
    expect(epoch('source', 'second')).toBeGreaterThan(1)
    expect(epoch('note', 'third')).toBe(1)
  })

  it('tracks all OCR cache inputs and raw transcript changes separately from original input', () => {
    db.prepare(
      "INSERT INTO source_pages(source_id,page,need,status,engine,text,blocks,error,updated_at) VALUES('source',1,'scan','done','engine','A','[]',NULL,1)"
    ).run()
    const captured = epoch('source', 'source')
    db.prepare('UPDATE source_pages SET blocks=\'[{"text":"B"}]\' WHERE source_id=\'source\'').run()
    db.prepare("UPDATE source_pages SET blocks='[]' WHERE source_id='source'").run()
    expect(epoch('source', 'source')).toBe(captured + 2)
    db.prepare(
      "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES('s','source',0,'transcript','{}','A','hash',1,1)"
    ).run()
    const transcript = epoch('source', 'source')
    db.prepare("UPDATE source_segments SET text='B' WHERE id='s'").run()
    db.prepare("UPDATE source_segments SET text='A' WHERE id='s'").run()
    expect(epoch('source', 'source')).toBe(transcript + 2)
    expect(epoch('note', 'source')).toBe(0)
  })

  it('tracks shared image OCR by asset including engine and deletion without no-op churn', () => {
    db.prepare("INSERT INTO asset_texts(asset_id,text,engine,updated_at) VALUES('image','A','local',1)").run()
    const captured = epoch('asset', 'image')
    db.prepare("UPDATE asset_texts SET text=text WHERE asset_id='image'").run()
    expect(epoch('asset', 'image')).toBe(captured)
    db.prepare("UPDATE asset_texts SET engine='other' WHERE asset_id='image'").run()
    db.prepare("DELETE FROM asset_texts WHERE asset_id='image'").run()
    db.prepare("INSERT INTO asset_texts(asset_id,text,engine,updated_at) VALUES('image','A','local',1)").run()
    expect(epoch('asset', 'image')).toBe(captured + 3)
    expect(epoch('asset', 'unrelated')).toBe(0)
  })

  it('forbids counter rollback, replacement, deletion and unsafe overflow atomically', () => {
    annotation()
    expect(() => db.prepare("UPDATE source_observation_epochs SET epoch=0 WHERE root_id='note'").run()).toThrow()
    expect(() => db.prepare("DELETE FROM source_observation_epochs WHERE root_id='note'").run()).toThrow()
    expect(() => db.prepare("INSERT OR REPLACE INTO source_observation_epochs VALUES('note','note',0)").run()).toThrow()
    db.prepare("INSERT INTO source_observation_epochs VALUES('asset','max',9007199254740991)").run()
    expect(() => db.prepare("INSERT INTO asset_texts VALUES('max','body','engine',1)").run()).toThrow()
    expect(db.prepare("SELECT * FROM asset_texts WHERE asset_id='max'").get()).toBeUndefined()
    expect(epoch('asset', 'max')).toBe(Number.MAX_SAFE_INTEGER)
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })
})
