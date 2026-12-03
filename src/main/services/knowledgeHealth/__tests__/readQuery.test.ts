import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readQuery } from '../../../db/readQuery'

let db: Database.Database
let directory: string
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'jiwei-read-query-'))
  db = new Database(join(directory, 'query.db'))
  db.exec("CREATE TABLE inputs(id TEXT PRIMARY KEY,value TEXT); INSERT INTO inputs VALUES('a','original'),('b','other')")
})
afterEach(() => {
  if (db.open) db.close()
  rmSync(directory, { recursive: true, force: true })
})

describe('bounded current SQLite reads without retained bindings or results', () => {
  it('reuses a native handle while binding each read independently, including after an error', () => {
    const capture = vi.spyOn(db, 'prepare')
    const query = readQuery(db, 'SELECT value FROM inputs WHERE id=?')
    try {
      expect(query.get('a')).toEqual({ value: 'original' })
      expect(query.all('b')).toEqual([{ value: 'other' }])
      expect(query.get('absent')).toBeUndefined()
      expect(() => query.get()).toThrow()
      expect(query.get('a')).toEqual({ value: 'original' })
      expect(capture).toHaveBeenCalledTimes(1)
      expect(Object.keys(query).sort()).toEqual(['all', 'get'])
    } finally {
      capture.mockRestore()
    }
  })
  it('reads writes, rollbacks and external commits without changing their transaction', () => {
    const query = readQuery(db, 'SELECT value FROM inputs WHERE id=?')
    expect(query.get('a')).toEqual({ value: 'original' })
    expect(() =>
      db.transaction(() => {
        db.prepare('UPDATE inputs SET value=? WHERE id=?').run('uncommitted', 'a')
        expect(query.get('a')).toEqual({ value: 'uncommitted' })
        throw new Error('ROLLBACK_FIXTURE')
      })()
    ).toThrow('ROLLBACK_FIXTURE')
    expect(query.get('a')).toEqual({ value: 'original' })
    const other = new Database(join(directory, 'query.db'))
    try {
      other.prepare('UPDATE inputs SET value=? WHERE id=?').run('external', 'a')
      expect(readQuery(other, 'SELECT value FROM inputs WHERE id=?').get('b')).toEqual({ value: 'other' })
    } finally {
      other.close()
    }
    expect(query.get('a')).toEqual({ value: 'external' })
  })
  it('reparses both temporary shadowing and main schema replacement', () => {
    const query = readQuery(db, 'SELECT value FROM inputs WHERE id=?')
    expect(query.get('a')).toEqual({ value: 'original' })
    db.exec("CREATE TEMP VIEW inputs AS SELECT 'a' AS id, 'shadow' AS value")
    expect(query.get('a')).toEqual({ value: 'shadow' })
    db.exec('DROP VIEW temp.inputs')
    expect(query.get('a')).toEqual({ value: 'original' })
    db.exec("DROP TABLE inputs; CREATE TABLE inputs(id TEXT,value TEXT); INSERT INTO inputs VALUES('a','replacement')")
    expect(query.get('a')).toEqual({ value: 'replacement' })
  })
  it('rejects write statements before execution and rejects closed connections', () => {
    expect(() => readQuery(db, "UPDATE inputs SET value='forbidden' RETURNING value").get()).toThrow('READ_QUERY_REQUIRES_READONLY_SQL')
    const query = readQuery(db, 'SELECT value FROM inputs WHERE id=?')
    expect(query.get('a')).toEqual({ value: 'original' })
    db.close()
    expect(() => query.get('a')).toThrow()
  })
  it('evicts old native handles rather than retaining every distinct query', () => {
    const capture = vi.spyOn(db, 'prepare')
    const sql = 'SELECT value FROM inputs WHERE id=?'
    try {
      expect(readQuery(db, sql).get('a')).toEqual({ value: 'original' })
      for (let i = 0; i < 1024; i++) expect(readQuery(db, `SELECT ${i} AS n`).get()).toEqual({ n: i })
      expect(readQuery(db, sql).get('b')).toEqual({ value: 'other' })
      expect(capture.mock.calls.filter(([value]) => value === sql)).toHaveLength(2)
    } finally {
      capture.mockRestore()
    }
  })
  it('preserves native reentrancy rejection and permits subsequent reads', () => {
    const sql = 'SELECT nested_value() AS n'
    db.function('nested_value', () => readQuery(db, sql).get())
    expect(() => db.prepare(sql).get()).toThrow('This database connection is busy executing a query')
    expect(() => readQuery(db, sql).get()).toThrow('This database connection is busy executing a query')
    expect(readQuery(db, 'SELECT value FROM inputs WHERE id=?').get('a')).toEqual({ value: 'original' })
  })
})
