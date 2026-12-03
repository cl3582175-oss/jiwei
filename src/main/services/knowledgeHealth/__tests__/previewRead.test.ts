import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { registerPayloadFunctions, payloadHash } from '../../../db/derivedPayloads'
import { readPreviewSnapshot } from '../previewRead'
import { verifyPreviewAsset, readPreviewAssetChunk, previewByteRange, PREVIEW_CHUNK_BYTES } from '../previewAsset'
import { storedAssetPath } from '../../assetPaths'
import { RepresentationStore } from '../../ai/representationStore'
import { representationBundle } from '../../ai/__tests__/representationFixture'
import { jsonToYState } from '../../../lib/yjson'
let directory: string, connection: ReturnType<typeof openKnowledgeConnection>
const ref = { vaultId: 'preview-vault', entityType: 'source' as const, entityId: 'source' }
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'jiwei-preview-read-'))
  connection = openKnowledgeConnection(join(directory, 'jiwei.db'))
  connection.loadExtension(getLoadablePath())
  connection.pragma('foreign_keys=ON')
  registerPayloadFunctions(connection)
  migrate(drizzle(connection), { migrationsFolder: 'resources/migrations' })
  connection.exec(
    "INSERT INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES('source','Original local title','document','library',1,1,1)"
  )
  connection.exec(
    "INSERT INTO source_segments(id,source_id,ordinal,kind,text,locator,hash,created_at,updated_at) VALUES('segment','source',0,'paragraph','Actual current extraction','{}','fixture',1,1)"
  )
})
afterEach(() => {
  if (connection.open) connection.close()
  rmSync(directory, { recursive: true, force: true })
})
it('captures current extracted text without a durable revision or fabricated native coordinates', () => {
  const read = readPreviewSnapshot(connection, ref.vaultId, { ref, view: 'machine' })
  expect(read.view).toMatchObject({
    revisionId: null,
    identity: { kind: 'captured_current' },
    sourceIR: null,
    reading: { rows: [{ id: 'segment', text: 'Actual current extraction', location: null }] },
    reasonCode: 'CURRENT_LEGACY_EXTRACTION'
  })
  expect(readPreviewSnapshot(connection, ref.vaultId, { ref, view: 'original' }).view).toMatchObject({
    identity: { kind: 'unavailable' },
    reading: null,
    state: 'unavailable'
  })
  const first = read.binding.stateHash
  connection.exec("UPDATE source_segments SET text='changed' WHERE id='segment'")
  expect(readPreviewSnapshot(connection, ref.vaultId, { ref, view: 'machine' }).binding.stateHash).not.toBe(first)
})
it('local viewing permits public AI exclusions but rejects deleted, private and cross-vault roots', () => {
  connection.exec("UPDATE sources SET ai_excluded=1 WHERE id='source'")
  expect(readPreviewSnapshot(connection, ref.vaultId, { ref, view: 'machine' }).view.reading?.rows).toHaveLength(1)
  expect(() => readPreviewSnapshot(connection, 'other', { ref, view: 'machine' })).toThrow('WRONG_VAULT')
  connection.exec("UPDATE sources SET space='attachment' WHERE id='source'")
  expect(() => readPreviewSnapshot(connection, ref.vaultId, { ref, view: 'machine' })).toThrow('RESTRICTED')
  connection.exec("UPDATE sources SET space='library',deleted_at=1 WHERE id='source'")
  expect(() => readPreviewSnapshot(connection, ref.vaultId, { ref, view: 'machine' })).toThrow('RESTRICTED')
})
it('reads immutable content through actual readonly SQLite with no pins or original writes', () => {
  const bundle = representationBundle(connection, ref.vaultId)
  bundle.scope.lifecycle = JSON.stringify(['source', bundle.scope.rootId, null])
  new RepresentationStore({ connection, vaultId: ref.vaultId }).writeRevision(bundle)
  connection.close()
  const before = payloadHash(readFileSync(join(directory, 'jiwei.db')))
  connection = openKnowledgeConnection(join(directory, 'jiwei.db'), { readonly: true })
  connection.pragma('query_only=ON')
  const read = readPreviewSnapshot(connection, ref.vaultId, {
    ref: bundle.sourceIR.rootRef,
    revisionId: bundle.revision.id,
    view: 'machine'
  })
  expect(read.view.reading?.rows[0].text).toBe('完整正文')
  expect(read.view.unitTexts).toContainEqual({ unitId: bundle.units[0].unit.unitId, text: bundle.units[0].text })
  expect(read.view.identity.kind).toBe('immutable_revision')
  expect(connection.prepare('SELECT * FROM index_pins').all()).toEqual([])
  expect(payloadHash(readFileSync(join(directory, 'jiwei.db')))).toBe(before)
})
it('does not label parser text as a historical note original or substitute current rows for missing history', () => {
  const bundle = representationBundle(connection, ref.vaultId)
  bundle.scope.lifecycle = JSON.stringify(['source', bundle.scope.rootId, null])
  new RepresentationStore({ connection, vaultId: ref.vaultId }).writeRevision(bundle)
  const read = readPreviewSnapshot(connection, ref.vaultId, {
    ref: bundle.sourceIR.rootRef,
    revisionId: bundle.revision.id,
    view: 'original'
  })
  expect(read.view.reading?.rows ?? []).toEqual([])
  expect(read.view.state).toBe('unavailable')
  expect(() => readPreviewSnapshot(connection, ref.vaultId, { ref, revisionId: bundle.revision.id, view: 'machine' })).toThrow()
})
it('captures the actual note Yjs body rather than stale flattened blocks', () => {
  const bundle = representationBundle(connection, ref.vaultId)
  const state = jsonToYState({
    type: 'doc',
    content: [
      {
        type: 'cornellRow',
        attrs: { id: 'row' },
        content: [
          { type: 'cornellCue', content: [] },
          {
            type: 'cornellBody',
            content: [{ type: 'paragraph', attrs: { id: 'actual-block' }, content: [{ type: 'text', text: 'Actual native note body' }] }]
          }
        ]
      }
    ]
  })
  connection.prepare('INSERT INTO note_docs(note_id,state,updated_at) VALUES(?,?,1)').run(bundle.scope.rootId, Buffer.from(state))
  const read = readPreviewSnapshot(connection, ref.vaultId, { ref: bundle.sourceIR.rootRef, view: 'original' })
  expect(read.view.reading?.rows.map((row) => row.text).join('\n')).toContain('Actual native note body')
  expect(JSON.stringify(read.view)).not.toContain('unchanged original')
})
it('reads bounded ranges from originals larger than32MiB and rejects changed file proof', () => {
  const bytes = Buffer.alloc(33 * 1024 * 1024, 7),
    id = payloadHash(bytes),
    path = storedAssetPath(join(directory, 'assets'), id, 'mp3')
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, bytes)
  connection.prepare('INSERT INTO assets(id,ext,mime,size,created_at) VALUES(?,?,?,?,1)').run(id, 'mp3', 'audio/mpeg', bytes.length)
  connection.prepare('UPDATE sources SET asset_id=? WHERE id=?').run(id, ref.entityId)
  const binding = readPreviewSnapshot(connection, ref.vaultId, { ref, view: 'original' }).binding,
    proof = verifyPreviewAsset(connection, binding)
  expect(proof.size).toBe(bytes.length)
  expect(readPreviewAssetChunk(connection, binding, proof, bytes.length - 9, bytes.length - 1)).toEqual(new Uint8Array(bytes.subarray(-9)))
  expect(() => readPreviewAssetChunk(connection, binding, proof, 0, PREVIEW_CHUNK_BYTES)).toThrow('INVALID_INPUT')
  writeFileSync(path, Buffer.from('tampered'))
  expect(() => readPreviewAssetChunk(connection, binding, proof, 0, 8)).toThrow('STALE_INPUT')
})
it('validates single byte ranges including zero, suffix and empty originals', () => {
  expect(previewByteRange('bytes=0-0', 10)).toEqual({ start: 0, end: 0 })
  expect(previewByteRange('bytes=-3', 10)).toEqual({ start: 7, end: 9 })
  expect(previewByteRange('bytes=3-', 10)).toEqual({ start: 3, end: 9 })
  expect(previewByteRange(null, 0)).toBeNull()
  for (const range of ['bytes=-0', 'bytes=10-', 'bytes=4-2', 'bytes=0-1,3-4', 'bytes=9007199254740992-', 'bytes=', 'items=0-1'])
    expect(() => previewByteRange(range, 10)).toThrow('INVALID_RANGE')
  expect(() => previewByteRange('bytes=0-', 0)).toThrow('INVALID_RANGE')
})
it('historical machine content stays readable when current source extraction is malformed', () => {
  const bundle = representationBundle(connection, ref.vaultId, { root: ref, nativeId: 'segment' })
  bundle.scope.rootType = 'source'
  bundle.nativeMappings = bundle.nativeMappings.map((m) => ({ ...m, type: 'segment' }))
  bundle.units[0].stableOwner = { type: 'segment', id: 'segment' }
  bundle.scope.lifecycle = JSON.stringify(['source', bundle.scope.rootId, null])
  new RepresentationStore({ connection, vaultId: ref.vaultId }).writeRevision(bundle)
  connection.prepare('UPDATE source_segments SET locator=? WHERE id=?').run('malformed', 'segment')
  const read = readPreviewSnapshot(connection, ref.vaultId, {
    ref: bundle.sourceIR.rootRef,
    revisionId: bundle.revision.id,
    view: 'machine'
  })
  expect(read.view.reading?.rows[0].text).toBe('完整正文')
  expect(read.view.identity.kind).toBe('immutable_revision')
})
for (const broken of ['malformed locator', 'over-limit extraction'] as const) {
  it(`keeps valid current and immutable source originals readable with ${broken}`, () => {
    const bytes = Buffer.from('Verified original remains readable'),
      assetId = payloadHash(bytes),
      path = storedAssetPath(join(directory, 'assets'), assetId, 'txt')
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, bytes)
    connection.prepare('INSERT INTO assets(id,ext,mime,size,created_at) VALUES(?,?,?,?,1)').run(assetId, 'txt', 'text/plain', bytes.length)
    connection.prepare('UPDATE sources SET asset_id=? WHERE id=?').run(assetId, ref.entityId)
    let bundle = representationBundle(connection, ref.vaultId, { root: ref, nativeId: 'segment' })
    bundle = JSON.parse(JSON.stringify(bundle, (key, value) => (['sourceSnapshotHash', 'snapshotHash'].includes(key) ? assetId : value)))
    bundle.artifactBytes = Buffer.from('immutable raw parser bytes')
    bundle.scope = { rootType: 'source', rootId: ref.entityId, lifecycle: JSON.stringify(['source', ref.entityId, null]) }
    bundle.nativeMappings = bundle.nativeMappings.map((m) => ({ ...m, type: 'segment' }))
    bundle.units[0].stableOwner = { type: 'segment', id: 'segment' }
    new RepresentationStore({ connection, vaultId: ref.vaultId }).writeRevision(bundle)
    if (broken === 'malformed locator') connection.prepare('UPDATE source_segments SET locator=? WHERE id=?').run('{broken', 'segment')
    else connection.prepare('UPDATE source_segments SET text=CAST(zeroblob(?) AS TEXT) WHERE id=?').run(64 * 1024 * 1024 + 1, 'segment')
    for (const revisionId of [undefined, bundle.revision.id]) {
      const read = readPreviewSnapshot(connection, ref.vaultId, { ref, view: 'original', ...(revisionId ? { revisionId } : {}) })
      const proof = verifyPreviewAsset(connection, read.binding)
      expect(readPreviewAssetChunk(connection, read.binding, proof, 0, bytes.length - 1)).toEqual(new Uint8Array(bytes))
      expect(read.view.reading?.rows ?? []).toEqual([])
    }
    expect(readPreviewSnapshot(connection, ref.vaultId, { ref, view: 'machine' }).view).toMatchObject({
      state: 'unavailable',
      identity: { kind: 'unavailable' },
      reading: null,
      reasonCode: broken === 'malformed locator' ? 'CURRENT_EXTRACTION_INVALID' : 'NATIVE_SNAPSHOT_RESOURCE_LIMIT'
    })
  })
}
it('does not bypass current note privacy/native checks when its Yjs state is malformed', () => {
  const bundle = representationBundle(connection, ref.vaultId)
  connection.prepare('INSERT INTO note_docs(note_id,state,updated_at) VALUES(?,?,1)').run(bundle.scope.rootId, Buffer.from([255]))
  expect(() => readPreviewSnapshot(connection, ref.vaultId, { ref: bundle.sourceIR.rootRef, view: 'original' })).toThrow()
})
