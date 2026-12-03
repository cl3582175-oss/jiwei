import type Database from 'better-sqlite3'
import { expect } from 'vitest'
import { v7 as uuidv7 } from 'uuid'
import { parsePayloadScopeKey, putDerivedPayload, type PayloadScope } from '../../../db/derivedPayloads'
import { purgeDerivedScope } from '../../../db/vectorIndexes'

/** Exercise actual immutable rows produced by the public queue/review owners.
 * Each probe rolls back, so later product assertions keep the same real result. */
export function assertReviewPayloadOwnership(db: Database.Database, table: string, id: string, column: string): void {
  const row = db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id) as Record<string, string | number | null>,
    payloadId = row[column] as string,
    payload = db.prepare('SELECT bytes,scope_key FROM derived_payloads WHERE id=?').get(payloadId) as {
      bytes: Buffer
      scope_key: string
    },
    [kind, ownerId, lifecycle] = parsePayloadScopeKey(payload.scope_key),
    scope = (
      kind === 'note' || kind === 'source' ? { rootType: kind, rootId: ownerId, lifecycle } : { ownerType: kind, ownerId, lifecycle }
    ) as PayloadScope,
    rollback = new Error('ROLLBACK_PAYLOAD_PROBE')
  expect(row.payload_scope_key).toBe(payload.scope_key)
  try {
    db.transaction(() => {
      const foreign = putDerivedPayload(db, { ownerType: 'run', ownerId: uuidv7(), lifecycle: 'foreign-review' }, payload.bytes)
      expect(() => db.prepare(`UPDATE ${table} SET ${column}=? WHERE id=?`).run(foreign, id)).toThrow()
      expect(() => db.prepare(`UPDATE ${table} SET payload_scope_key=? WHERE id=?`).run('[]', id)).toThrow()
      const changed = putDerivedPayload(db, scope, Buffer.from('Different retained review bytes'))
      expect(() => db.prepare(`UPDATE ${table} SET ${column}=? WHERE id=?`).run(changed, id)).toThrow()
      purgeDerivedScope(db, scope)
      expect(db.prepare(`SELECT ${column} FROM ${table} WHERE id=?`).get(id)).toEqual({ [column]: null })
      expect(db.prepare('SELECT 1 FROM derived_payloads WHERE id=?').get(payloadId)).toBeUndefined()
      const restored = putDerivedPayload(db, scope, payload.bytes)
      expect(() => db.prepare(`UPDATE ${table} SET ${column}=? WHERE id=?`).run(restored, id)).toThrow()
      throw rollback
    })()
  } catch (error) {
    if (error !== rollback) throw error
  }
  expect(db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id)).toEqual(row)
}
