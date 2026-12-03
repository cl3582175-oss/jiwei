import { afterEach, beforeEach, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'

let db: Database.Database
beforeEach(() => {
  db = new Database(':memory:')
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
})
afterEach(() => db.close())
const id = '00000000-0000-7000-8000-000000000084'
const payload = JSON.stringify([
  {
    metric: 'sqlite_main_bytes',
    value: 4096,
    state: 'known',
    unit: 'bytes',
    denominator: null,
    sampleCount: 1,
    reasonCode: null,
    definitionHash: 'a'.repeat(64),
    configurationHash: 'b'.repeat(64),
    dimension: 'all'
  }
])
function insert(overrides: Record<string, unknown> = {}) {
  const row = {
    id,
    actor: 'main-user',
    sample_key: 'main-issued-capture',
    captured_at: 1000,
    window_start: 1000,
    window_end: 1001,
    trigger_kind: 'vault',
    job_id: null,
    attempt: null,
    request_sequence: null,
    proof_generation: null,
    plan_id: null,
    payload,
    availability: 'available',
    ...overrides
  }
  return db
    .prepare(
      `INSERT INTO quality_trend_snapshots(${Object.keys(row).join(',')}) VALUES(${Object.keys(row)
        .map(() => '?')
        .join(',')})`
    )
    .run(...Object.values(row))
}
it('accepts a bounded numeric capture, preserves append order and permits only irreversible erasure', () => {
  expect(() => insert()).not.toThrow()
  expect(db.prepare('SELECT sequence,payload FROM quality_trend_snapshots').get()).toEqual({ sequence: 1, payload })
  expect(() => db.prepare('UPDATE quality_trend_snapshots SET captured_at=2').run()).toThrow()
  expect(() => db.prepare('DELETE FROM quality_trend_snapshots').run()).toThrow()
  db.prepare("UPDATE quality_trend_snapshots SET payload=NULL,availability='unavailable'").run()
  expect(() => db.prepare("UPDATE quality_trend_snapshots SET payload=?,availability='available'").run(payload)).toThrow()
})
it('rejects bodies, nonfinite values, false known nulls and inconsistent task identity in the real database', () => {
  for (const invalid of [
    { payload: JSON.stringify([{ text: 'PRIVATE ORIGINAL' }]) },
    { payload: payload.replace('4096', '1e999') },
    { payload: payload.replace('4096', 'null') },
    { payload: payload.replace('"bytes"', '"PRIVATE ORIGINAL"') },
    { payload: payload.replace('"known"', '"invented"') },
    { payload: JSON.stringify([...JSON.parse(payload), ...JSON.parse(payload)]) },
    { trigger_kind: 'processing', job_id: 'job', attempt: null },
    { availability: 'unavailable', payload }
  ])
    expect(() => insert(invalid)).toThrow()
  expect(db.prepare('SELECT COUNT(*) n FROM quality_trend_snapshots').get()).toEqual({ n: 0 })
})
