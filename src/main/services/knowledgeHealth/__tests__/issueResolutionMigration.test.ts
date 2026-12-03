import { expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { payloadHash, putDerivedPayload, registerPayloadFunctions } from '../../../db/derivedPayloads'

it('upgrades the real pre-resolution database without rewriting existing issues, retained bytes or the prior check-work guard', () => {
  const folder = mkdtempSync(join(tmpdir(), 'jiwei-pre79-upgrade-')),
    db = new Database(':memory:')
  try {
    const journal = JSON.parse(readFileSync('resources/migrations/meta/_journal.json', 'utf8')) as {
      entries: { idx: number; tag: string }[]
    }
    const resolution = journal.entries.find((entry) => entry.idx === 79)!
    expect(resolution.tag).toBe('0079_issue_resolution')
    mkdirSync(join(folder, 'meta'))
    const prior = { ...journal, entries: journal.entries.filter((entry) => entry.idx < 79) }
    writeFileSync(join(folder, 'meta/_journal.json'), JSON.stringify(prior))
    for (const entry of prior.entries) copyFileSync(`resources/migrations/${entry.tag}.sql`, join(folder, `${entry.tag}.sql`))
    db.loadExtension(getLoadablePath())
    db.pragma('foreign_keys=ON')
    registerPayloadFunctions(db)
    migrate(drizzle(db), { migrationsFolder: folder })
    db.exec(`INSERT INTO sources(id,title,kind,space,accessed_at,created_at,updated_at)
      VALUES('prior-source','Existing source','file','library',1,1,1);
      INSERT INTO health_checks(id,root_type,root_id,detector_version,checked_at,result_state,created_at)
      VALUES('prior-check','source','prior-source','local-v1',1,'partial',1);
      INSERT INTO health_issues(id,check_id,root_type,root_id,category,severity,detector_origin,review_status,
        resolution,availability,created_at,updated_at,reason_code,version,identity_key)
      VALUES('prior-issue','prior-check','source','prior-source','processing','error','detector','unreviewed',
        'open','available',1,1,'PROCESSING_FAILED',0,'prior-check:source')`)
    const body = Buffer.from('Existing retained original-derived bytes remain owned by their original lifecycle.'),
      scope = { rootType: 'source' as const, rootId: 'prior-source', lifecycle: 'legacy-retained' },
      payloadId = putDerivedPayload(db, scope, body),
      issue = db.prepare('SELECT * FROM health_issues WHERE id=?').get('prior-issue'),
      check = db.prepare('SELECT * FROM health_checks WHERE id=?').get('prior-check'),
      payload = db.prepare('SELECT * FROM derived_payloads WHERE id=?').get(payloadId),
      guard = db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='knowledge_work_confirmations_values_insert'").get()
    expect(guard).toMatchObject({ sql: expect.stringContaining('knowledge.health_check') })
    copyFileSync(`resources/migrations/${resolution.tag}.sql`, join(folder, `${resolution.tag}.sql`))
    writeFileSync(join(folder, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: [...prior.entries, resolution] }))
    migrate(drizzle(db), { migrationsFolder: folder })
    expect(
      db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='knowledge_work_confirmations_values_insert'").get()
    ).toEqual(guard)
    // Continue through the current schema, where 0085 owns work receipts.
    migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
    expect(db.prepare('SELECT * FROM health_issues WHERE id=?').get('prior-issue')).toEqual(issue)
    expect(db.prepare('SELECT * FROM health_checks WHERE id=?').get('prior-check')).toEqual(check)
    expect(db.prepare('SELECT * FROM derived_payloads WHERE id=?').get(payloadId)).toEqual(payload)
    expect(db.prepare('SELECT count(*) n FROM health_issue_resolution_previews').get()).toEqual({ n: 0 })
    expect(db.prepare('SELECT count(*) n FROM health_issue_resolution_receipts').get()).toEqual({ n: 0 })
    for (const update of ["resolution='resolved'", "resolution='resolved',version=version+1"])
      expect(() => db.exec(`UPDATE health_issues SET ${update} WHERE id='prior-issue'`)).toThrow('HEALTH_REVIEW_VERSION')
    // A review remains independent of proof-backed resolution after upgrading.
    db.exec("UPDATE health_issues SET review_status='confirmed',version=version+1 WHERE id='prior-issue'")
    expect(db.prepare('SELECT review_status,resolution,version FROM health_issues WHERE id=?').get('prior-issue')).toEqual({
      review_status: 'confirmed',
      resolution: 'open',
      version: 1
    })
    expect(() => db.exec("UPDATE health_issues SET review_status='unreviewed' WHERE id='prior-issue'")).toThrow('HEALTH_REVIEW_VERSION')
    expect(() => db.exec("UPDATE health_issues SET identity_key='replacement' WHERE id='prior-issue'")).toThrow('HEALTH_BASIS_IMMUTABLE')
    migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
    expect(db.prepare('SELECT count(*) n FROM __drizzle_migrations').get()).toEqual({ n: journal.entries.length })
    expect(db.prepare('SELECT * FROM derived_payloads WHERE id=?').get(payloadId)).toEqual(payload)
    expect(payloadHash(body)).toBe((payload as { content_hash: string }).content_hash)
    expect(db.pragma('foreign_key_check')).toEqual([])
    expect(db.pragma('quick_check', { simple: true })).toBe('ok')
  } finally {
    db.close()
    rmSync(folder, { recursive: true, force: true })
  }
})
