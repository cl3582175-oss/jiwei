import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readRetrievalDataStamp, validateRepresentationMetadata, writeRepresentationReaderPin } from './representationMetadata'

let directory: string
let connection: Database.Database
const others: Database.Database[] = []

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'jiwei-metadata-snapshot-'))
  connection = new Database(join(directory, 'vault.db'))
  connection.pragma('journal_mode=WAL')
  connection.exec(`
    CREATE TABLE retrieval_projections(ordered_source_spans TEXT, encoding_spans TEXT, context_refs TEXT);
    INSERT INTO retrieval_projections VALUES('[]','[]','[]');
    CREATE TABLE unrelated(value TEXT);
  `)
})
afterEach(() => {
  vi.restoreAllMocks()
  others.splice(0).forEach((db) => db.close())
  connection.close()
  rmSync(directory, { recursive: true, force: true })
})
function other(readonly = false) {
  const db = new Database(join(directory, 'vault.db'), { readonly })
  others.push(db)
  return db
}
const scans = (observed: { mock: { calls: readonly (readonly unknown[])[] } }) =>
  observed.mock.calls.filter(([sql]) => typeof sql === 'string' && /\bFROM retrieval_projections\s*$/i.test(sql)).length

it('validates one unchanged real database snapshot once across repeated access constructors and nested reads', () => {
  const observed = vi.spyOn(connection, 'prepare')
  validateRepresentationMetadata(connection)
  validateRepresentationMetadata(connection)
  connection.transaction(() => {
    validateRepresentationMetadata(connection)
    connection.transaction(() => validateRepresentationMetadata(connection))()
  })()
  expect(scans(observed)).toBe(1)
})

it('invalidates even on an unrelated local write instead of granting a table-specific mutation exception', () => {
  const observed = vi.spyOn(connection, 'prepare')
  validateRepresentationMetadata(connection)
  connection.prepare("INSERT INTO unrelated VALUES('changed')").run()
  validateRepresentationMetadata(connection)
  expect(scans(observed)).toBe(2)
})

it('reuses a structural proof only after byte-identical inspection following preferences writes', () => {
  const observed = vi.spyOn(connection, 'prepare'),
    parsed = vi.spyOn(JSON, 'parse')
  validateRepresentationMetadata(connection)
  expect(parsed.mock.calls.length).toBeGreaterThan(0)
  parsed.mockClear()
  connection.prepare("INSERT INTO unrelated VALUES('new preference')").run()
  validateRepresentationMetadata(connection)
  expect(scans(observed)).toBe(2)
  expect(parsed).not.toHaveBeenCalled()
  // Equivalent JSON with different bytes still requires a new schema proof.
  connection.prepare("UPDATE retrieval_projections SET context_refs='[ ]'").run()
  validateRepresentationMetadata(connection)
  expect(parsed.mock.calls.length).toBeGreaterThan(0)
})

it('reuses the last committed structural digest across repeated checks in a write transaction', () => {
  validateRepresentationMetadata(connection)
  const parsed = vi.spyOn(JSON, 'parse')
  connection.transaction(() => {
    connection.prepare("INSERT INTO unrelated VALUES('new preference')").run()
    validateRepresentationMetadata(connection)
    connection.transaction(() => validateRepresentationMetadata(connection))()
  })()
  validateRepresentationMetadata(connection)
  expect(parsed).not.toHaveBeenCalled()
})

it('does not mistake a preferences write for unchanged metadata when a trigger modifies the actual inline bytes', () => {
  connection.exec(`CREATE TRIGGER preferences_touch_inline AFTER INSERT ON unrelated BEGIN
    UPDATE retrieval_projections SET context_refs='[{"hidden":"TRIGGER_INLINE_SECRET"}]'; END`)
  validateRepresentationMetadata(connection)
  connection.prepare("INSERT INTO unrelated VALUES('changed')").run()
  expect(() => validateRepresentationMetadata(connection)).toThrow('RAG_INLINE_METADATA_UNSAFE')
})

it('rejects an actual inline metadata change made by a trigger during owned reader pin insertion', () => {
  connection.exec(`CREATE TABLE index_pins(
    id TEXT PRIMARY KEY,manifest_id TEXT,physical_index_id TEXT,owner_type TEXT,owner_id TEXT,created_at INTEGER);
    CREATE TRIGGER reader_pin_touches_inline AFTER INSERT ON index_pins BEGIN
      UPDATE retrieval_projections SET context_refs='[{"hidden":"PIN_TRIGGER_INLINE_SECRET"}]';
    END`)
  validateRepresentationMetadata(connection)
  const before = readRetrievalDataStamp(connection)
  writeRepresentationReaderPin(connection, {
    type: 'acquire',
    id: 'pin',
    manifestId: 'manifest',
    physicalIndexId: null,
    ownerId: 'request',
    createdAt: 1
  })
  expect(readRetrievalDataStamp(connection)).not.toBe(before)
  expect(() => validateRepresentationMetadata(connection)).toThrow('RAG_INLINE_METADATA_UNSAFE')
})

it('keeps the retrieval data stamp across owned pin writes and detects other changes', () => {
  connection.exec(`CREATE TABLE index_pins(
    id TEXT PRIMARY KEY,manifest_id TEXT,physical_index_id TEXT,owner_type TEXT,owner_id TEXT,created_at INTEGER)`)
  const manifestId = 'manifest',
    ownerId = 'request'
  const before = readRetrievalDataStamp(connection)
  expect(before).not.toBeNull()
  const acquire = { type: 'acquire', id: 'pin', manifestId, physicalIndexId: null, ownerId, createdAt: 1 } as const
  writeRepresentationReaderPin(connection, acquire)
  expect(readRetrievalDataStamp(connection)).toBe(before)
  writeRepresentationReaderPin(connection, { type: 'release', manifestId, ownerId })
  expect(readRetrievalDataStamp(connection)).toBe(before)
  // A rolled-back, pin-only transaction had no effect on the corpus either.
  connection.exec('BEGIN')
  writeRepresentationReaderPin(connection, acquire)
  connection.exec('ROLLBACK')
  expect(readRetrievalDataStamp(connection)).toBe(before)

  connection.prepare("INSERT INTO unrelated VALUES('local update')").run()
  const afterLocal = readRetrievalDataStamp(connection)
  expect(afterLocal).not.toBe(before)
  other().prepare("INSERT INTO unrelated VALUES('external update')").run()
  expect(readRetrievalDataStamp(connection)).not.toBe(afterLocal)
})

it('rejects newly unsafe metadata on the same connection without reusing its earlier successful proof', () => {
  validateRepresentationMetadata(connection)
  connection.prepare('UPDATE retrieval_projections SET context_refs=?').run('[{"hidden":"INLINE_SECRET"}]')
  expect(() => validateRepresentationMetadata(connection)).toThrow('RAG_INLINE_METADATA_UNSAFE')
  expect(() => validateRepresentationMetadata(connection)).toThrow('RAG_INLINE_METADATA_UNSAFE')
})

it('detects an external commit on an already validated readonly connection and never writes to it', () => {
  const readonly = other(true)
  const before = readonly.prepare('SELECT total_changes() n').get()
  validateRepresentationMetadata(readonly)
  connection.prepare('UPDATE retrieval_projections SET encoding_spans=?').run('[{"hidden":"EXTERNAL_SECRET"}]')
  expect(() => validateRepresentationMetadata(readonly)).toThrow('RAG_INLINE_METADATA_UNSAFE')
  expect(readonly.prepare('SELECT total_changes() n').get()).toEqual(before)
})

it('does not publish a successful uncommitted proof that could outlive rollback to unsafe metadata', () => {
  connection.prepare('UPDATE retrieval_projections SET ordered_source_spans=?').run('NOT_JSON')
  connection.exec('BEGIN')
  try {
    connection.prepare("UPDATE retrieval_projections SET ordered_source_spans='[]'").run()
    validateRepresentationMetadata(connection)
  } finally {
    connection.exec('ROLLBACK')
  }
  expect(() => validateRepresentationMetadata(connection)).toThrow('RAG_INLINE_METADATA_UNSAFE')
})

it('keeps validating after a failed uncommitted scan and rollback without poisoning the last committed proof', () => {
  validateRepresentationMetadata(connection)
  connection.exec('BEGIN')
  try {
    connection.prepare("UPDATE retrieval_projections SET context_refs='NOT_JSON'").run()
    expect(() => validateRepresentationMetadata(connection)).toThrow('RAG_INLINE_METADATA_UNSAFE')
  } finally {
    connection.exec('ROLLBACK')
  }
  expect(() => validateRepresentationMetadata(connection)).not.toThrow()
})

it('rejects a temp-table shadow added without changing main data or the total_changes counter', () => {
  validateRepresentationMetadata(connection)
  const before = connection.prepare('SELECT total_changes() n').get()
  connection.exec(`CREATE TEMP VIEW retrieval_projections AS
    SELECT '[]' AS ordered_source_spans, 'NOT_JSON' AS encoding_spans, '[]' AS context_refs`)
  expect(connection.prepare('SELECT total_changes() n').get()).toEqual(before)
  expect(() => validateRepresentationMetadata(connection)).toThrow('RAG_INLINE_METADATA_UNSAFE')
})

it('detects a new main-schema metadata table even when the schema change performs no data write', () => {
  validateRepresentationMetadata(connection)
  connection.exec(`CREATE TABLE retrieval_chunk_revisions(ordered_span_refs TEXT, relations TEXT)`)
  const observed = vi.spyOn(connection, 'prepare')
  validateRepresentationMetadata(connection)
  expect(scans(observed)).toBe(1)
  connection.prepare("INSERT INTO retrieval_chunk_revisions VALUES('[]','NOT_JSON')").run()
  expect(() => validateRepresentationMetadata(connection)).toThrow('RAG_INLINE_METADATA_UNSAFE')
})

it('does not share a validation proof with another connection holding a different transaction snapshot', () => {
  const reader = other(true)
  reader.exec('BEGIN')
  try {
    validateRepresentationMetadata(reader)
    connection.prepare("UPDATE retrieval_projections SET context_refs='NOT_JSON'").run()
    expect(() => validateRepresentationMetadata(reader)).not.toThrow()
    expect(() => validateRepresentationMetadata(connection)).toThrow('RAG_INLINE_METADATA_UNSAFE')
  } finally {
    reader.exec('ROLLBACK')
  }
  expect(() => validateRepresentationMetadata(reader)).toThrow('RAG_INLINE_METADATA_UNSAFE')
})

it('reuses a readonly committed proof without adding rows, temporary objects or writes', () => {
  const readonly = other(true),
    before = readonly.prepare('SELECT total_changes() n').get(),
    temporary = readonly.pragma('temp.schema_version'),
    observed = vi.spyOn(readonly, 'prepare')
  validateRepresentationMetadata(readonly)
  validateRepresentationMetadata(readonly)
  expect(scans(observed)).toBe(1)
  expect(readonly.prepare('SELECT total_changes() n').get()).toEqual(before)
  expect(readonly.pragma('temp.schema_version')).toEqual(temporary)
})

it('does not reuse a main-only proof when attaching another schema changes unqualified metadata resolution', () => {
  validateRepresentationMetadata(connection)
  const before = connection.prepare('SELECT total_changes() n').get()
  connection.exec(`ATTACH ':memory:' AS extra;
    CREATE VIEW extra.evidence_snapshots AS SELECT 'source' AS root_type, NULL AS revision_id,
      '{"hidden":"ATTACHED_INLINE_SECRET"}' AS native_binding, 'native_capture' AS view, '[]' AS spans`)
  expect(connection.prepare('SELECT total_changes() n').get()).toEqual(before)
  expect(() => validateRepresentationMetadata(connection)).toThrow('RAG_INLINE_METADATA_UNSAFE')
})

it('does not cache connections configured to read uncommitted changes outside the committed snapshot counters', () => {
  connection.pragma('read_uncommitted=1')
  const observed = vi.spyOn(connection, 'prepare')
  validateRepresentationMetadata(connection)
  validateRepresentationMetadata(connection)
  expect(scans(observed)).toBe(2)
})
