import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
const fixture = vi.hoisted(() => ({ dir: '', db: null as Database.Database | null, orm: null as ReturnType<typeof drizzle> | null }))
vi.mock('../../../db', () => ({
  onDatabaseClosing: () => () => {},
  getSqlite: () => fixture.db,
  getDb: () => fixture.orm,
  dataDir: () => fixture.dir
}))
vi.mock('electron', () => ({
  app: { getPath: () => fixture.dir },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { jsonToYState } from '../../../lib/yjson'
import { captureJobIntent, JobInputGuard, readNativeParserInput } from '../jobInput'
import type { JobContext } from '../../jobs'
import { captureOriginal, type OriginalProof } from '../sourceInput'
import { registerRecipe, selectRecipe } from '../processingRecipe'
import type { SourceRef } from '../../../../shared/ragCore'
import type { NativeObservationSelector } from '../nativeObservationInput'

const root: SourceRef = { vaultId: 'observations', entityType: 'note', entityId: 'note' }
const image = 'a'.repeat(64)
const outside = 'b'.repeat(64)
let db: Database.Database
let state: Uint8Array
beforeEach(() => {
  fixture.dir = mkdtempSync(join(tmpdir(), 'jiwei-native-observations-'))
  db = openKnowledgeConnection(join(fixture.dir, 'jiwei.db'))
  fixture.db = db
  fixture.orm = drizzle(db)
  writeFileSync(
    join(fixture.dir, 'jiwei-config.json'),
    JSON.stringify({ dataDir: fixture.dir, vaults: [{ id: root.vaultId, name: 'Fixture', path: fixture.dir }] })
  )
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
  db.prepare("INSERT INTO notes(id,title,learned_at,edited_at,created_at,updated_at) VALUES('note','Fixture',1,1,1,1)").run()
  state = jsonToYState({
    type: 'doc',
    content: [
      { type: 'paragraph', attrs: { id: 'body' }, content: [{ type: 'text', text: 'Original native content' }] },
      { type: 'image', attrs: { id: 'image', src: 'jiwei://asset/' + image + '.png' } }
    ]
  })
  db.prepare("INSERT INTO note_docs(note_id,state,updated_at) VALUES('note',?,1)").run(Buffer.from(state))
  db.prepare("INSERT INTO asset_texts VALUES(?,'Actual linked OCR','local:observed-engine',1)").run(image)
  db.prepare("INSERT INTO asset_texts VALUES(?,'Outside OCR','other-engine',1)").run(outside)
  db.prepare(
    `INSERT INTO annotations(id,target_type,target_id,selector,motivation,body,created_at,updated_at)
     VALUES('annotation','note','note','{"ownerId":"body"}','commenting','A',1,1)`
  ).run()
  const parser = uuidv7()
  db.prepare('INSERT INTO parser_profiles(id,engine,package_version,runtime_capabilities,profile_hash,created_at) VALUES(?,?,?,?,?,1)').run(
    parser,
    'engineering-observation-test',
    '1',
    '{}',
    payloadHash('engineering-observation-profile')
  )
  const recipe = registerRecipe(db, { algorithm: 'native-structure', version: 1, parserProfileId: parser, embeddingProfileId: null })
  for (const selector of ['native-v1', 'recognition-v1', 'media-v1']) selectRecipe(db, selector, recipe.id)
})
afterEach(() => {
  db.close()
  rmSync(fixture.dir, { recursive: true, force: true })
})

interface ObservationApi {
  captureNativeObservations(
    opened: { connection: Database.Database; vaultId: string },
    proof: OriginalProof,
    selector: NativeObservationSelector,
    maxBytes?: number
  ): {
    snapshot: Record<string, unknown>
    proof: { hash: string; rootEpoch: number; assets: { id: string; epoch: number }[] }
    assertCurrent(): void
  }
}
const api = () => vi.importActual<ObservationApi>('../nativeObservationInput')
const opened = () => ({ connection: db, vaultId: root.vaultId })

it('captures projection input through the same actual native observation owner and retains epoch invalidation', async () => {
  const owner = await api(),
    original = await captureOriginal(opened(), root),
    parsed = owner.captureNativeObservations(opened(), original.proof, 'native-v1'),
    projected = owner.captureNativeObservations(opened(), original.proof, 'native-projection-v1' as NativeObservationSelector)
  expect(projected.snapshot).toEqual(parsed.snapshot)
  expect(projected.proof).toEqual(parsed.proof)
  db.prepare("UPDATE asset_texts SET text='changed' WHERE asset_id=?").run(image)
  expect(() => projected.assertCurrent()).toThrow('STALE_INPUT')
})

it('captures the actual full Yjs tree, only its image cache and live root annotations without derived-block ownership', async () => {
  const owner = await api()
  const original = await captureOriginal(opened(), root)
  expect(db.prepare('SELECT * FROM blocks').all()).toEqual([])
  expect(db.prepare('SELECT * FROM note_asset_blocks').all()).toEqual([])
  const receipt = owner.captureNativeObservations(opened(), original.proof, 'native-v1')
  expect(receipt.snapshot).toMatchObject({
    kind: 'note',
    noteId: 'note',
    supplements: {
      annotations: [{ id: 'annotation', selector: { ownerId: 'body' }, body: 'A' }],
      recognizedTexts: [{ assetId: image, text: 'Actual linked OCR', engine: 'local:observed-engine', updatedAt: 1 }]
    }
  })
  expect(payloadHash(receipt.snapshot.state as Uint8Array)).toBe(original.proof.snapshotHash)
  expect(receipt.proof.assets).toEqual([{ id: image, epoch: 1 }])
  expect(JSON.stringify(receipt.proof)).not.toContain('Actual linked OCR')
  receipt.assertCurrent()
})

it('adds only metadata to the real native parser guard and rejects annotation A to B to A', async () => {
  const guard = await JobInputGuard.capture(opened(), { kind: 'parser', root, recipeSelector: 'native-v1' } as never)
  expect(guard.proof).toHaveProperty('observation.hash')
  expect(JSON.stringify(guard.proof)).not.toContain('Original native content')
  expect(JSON.stringify(guard.proof)).not.toContain('Actual linked OCR')
  db.prepare("UPDATE annotations SET body=body WHERE id='annotation'").run()
  db.prepare("UPDATE asset_texts SET text='unrelated' WHERE asset_id=?").run(outside)
  guard.assertCurrent()
  db.prepare("UPDATE annotations SET body='B' WHERE id='annotation'").run()
  db.prepare("UPDATE annotations SET body='A' WHERE id='annotation'").run()
  expect(() => guard.assertCurrent()).toThrow('STALE_INPUT')
})

it('rejects image OCR A to B to A through the real guard even when Yjs and cache content hashes return to their original values', async () => {
  const guard = await JobInputGuard.capture(opened(), { kind: 'parser', root, recipeSelector: 'native-v1' } as never)
  db.prepare("UPDATE asset_texts SET text='changed' WHERE asset_id=?").run(image)
  db.prepare("UPDATE asset_texts SET text='Actual linked OCR' WHERE asset_id=?").run(image)
  expect(() => guard.assertCurrent()).toThrow('STALE_INPUT')
})

it('binds queued native intent to observation epochs before execution without adding body data', () => {
  const input = { kind: 'parser' as const, root, recipeSelector: 'native-v1' as const }
  const before = captureJobIntent(opened(), input as never)
  db.prepare("UPDATE asset_texts SET text='changed' WHERE asset_id=?").run(image)
  db.prepare("UPDATE asset_texts SET text='Actual linked OCR' WHERE asset_id=?").run(image)
  const after = captureJobIntent(opened(), input as never)
  expect(before).not.toBe(after)
  expect(after).not.toContain('Actual linked OCR')
  expect(after).not.toContain('Original native content')
})

it('captures raw recognition rows and fails stale after status is changed and restored', async () => {
  const owner = await api()
  const sourceRoot: SourceRef = { ...root, entityType: 'source', entityId: 'source' }
  db.prepare("INSERT INTO sources(id,title,kind,accessed_at,created_at,updated_at) VALUES('source','Fixture','file',1,1,1)").run()
  db.prepare(
    `INSERT INTO source_pages(source_id,page,need,status,engine,text,blocks,error,updated_at)
     VALUES('source',2,'scan','done','local:actual','Full OCR','[]',NULL,1)`
  ).run()
  const original = await captureOriginal(opened(), sourceRoot)
  const receipt = owner.captureNativeObservations(opened(), original.proof, 'recognition-v1')
  expect(receipt.snapshot).toMatchObject({
    kind: 'recognition',
    sourceId: 'source',
    observations: { pages: [{ page: 2, need: 'scan', status: 'done', text: 'Full OCR', blocks: '[]' }] }
  })
  const guard = await JobInputGuard.capture(opened(), { kind: 'parser', root: sourceRoot, recipeSelector: 'recognition-v1' } as never)
  db.prepare("UPDATE source_pages SET status='pending' WHERE source_id='source'").run()
  db.prepare("UPDATE source_pages SET status='done' WHERE source_id='source'").run()
  expect(() => receipt.assertCurrent()).toThrow('STALE_INPUT')
  expect(() => guard.assertCurrent()).toThrow('STALE_INPUT')
})

it('fails bounded capture without a prefix result and rejects an original proof for different Yjs bytes', async () => {
  const owner = await api()
  const original = await captureOriginal(opened(), root)
  expect(() => owner.captureNativeObservations(opened(), original.proof, 'native-v1', 32)).toThrow('NATIVE_SNAPSHOT_RESOURCE_LIMIT')
  expect(() => owner.captureNativeObservations(opened(), { ...original.proof, snapshotHash: 'f'.repeat(64) }, 'native-v1')).toThrow(
    'STALE_INPUT'
  )
  expect(() => owner.captureNativeObservations(opened(), original.proof, 'recognition-v1')).toThrow('NATIVE_INPUT_FAMILY_MISMATCH')
  expect(db.prepare('SELECT * FROM representation_revisions').all()).toEqual([])
})

it('denies native body access and production parsing for an unbound or copied queue lease', async () => {
  const guard = await JobInputGuard.capture(opened(), { kind: 'parser', root, recipeSelector: 'native-v1' })
  const lease = { jobId: 'forged' }
  expect(() => readNativeParserInput(guard, db, root.vaultId, lease)).toThrow('STALE_INPUT')
  const producer = await vi.importActual<{
    parseNativeJob(opened: { connection: Database.Database; vaultId: string }, ctx: JobContext): Promise<unknown>
  }>('../../parsers/nativeJobs')
  await expect(producer.parseNativeJob(opened(), { inputGuard: guard } as JobContext)).rejects.toThrow('NATIVE_JOB_AUTHORITY_REQUIRED')
  await expect(producer.parseNativeJob(opened(), { inputGuard: guard, executionLease: lease } as JobContext)).rejects.toThrow('STALE_INPUT')
  expect(db.prepare('SELECT * FROM representation_revisions').all()).toEqual([])
})

it('denies projection/model work for missing, copied or unowned queue authority before reading model resources', async () => {
  const producer = await vi.importActual<{
    projectNativeJob(opened: { connection: Database.Database; vaultId: string }, ctx: JobContext): Promise<unknown>
  }>('../../parsers/nativeJobs')
  expect(producer.projectNativeJob).toBeTypeOf('function')
  const guard = await JobInputGuard.capture(opened(), { kind: 'parser', root, recipeSelector: 'native-v1' })
  await expect(producer.projectNativeJob(opened(), {} as JobContext)).rejects.toThrow('NATIVE_JOB_AUTHORITY_REQUIRED')
  await expect(
    producer.projectNativeJob(opened(), { inputGuard: guard, executionLease: { jobId: 'forged' } } as JobContext)
  ).rejects.toThrow('STALE_INPUT')
  expect(db.prepare('SELECT * FROM representation_revisions').all()).toEqual([])
})

it('requires actual installed speech resources for a media execution guard without downloading or substituting a transcript', async () => {
  db.prepare("INSERT INTO sources(id,title,kind,accessed_at,created_at,updated_at) VALUES('media','Fixture','file',1,1,1)").run()
  await expect(
    JobInputGuard.capture(opened(), {
      kind: 'parser',
      root: { ...root, entityType: 'source', entityId: 'media' },
      recipeSelector: 'media-v1'
    })
  ).rejects.toThrow('MEDIA_ENGINE_UNAVAILABLE')
  expect(db.prepare('SELECT * FROM representation_revisions').all()).toEqual([])
})

it('includes the recognition input frame in the immutable observation and invalidates a frame-only change', async () => {
  const owner = await api(),
    sourceRoot: SourceRef = { ...root, entityType: 'source', entityId: 'source' }
  expect((db.prepare('PRAGMA table_info(source_pages)').all() as { name: string }[]).map((row) => row.name)).toContain('input_frame')
  db.prepare("INSERT INTO sources(id,title,kind,accessed_at,created_at,updated_at) VALUES('source','Fixture','file',1,1,1)").run()
  db.prepare(
    "INSERT INTO source_pages(source_id,page,need,status,text,input_frame,updated_at) VALUES('source',1,'scan','done','OCR text','frame-A',1)"
  ).run()
  const original = await captureOriginal(opened(), sourceRoot),
    captured = owner.captureNativeObservations(opened(), original.proof, 'recognition-v1')
  expect(captured.snapshot).toMatchObject({ observations: { pages: [{ inputFrame: 'frame-A' }] } })
  const guard = await JobInputGuard.capture(opened(), { kind: 'parser', root: sourceRoot, recipeSelector: 'recognition-v1' } as never)
  db.prepare("UPDATE source_pages SET input_frame='frame-B' WHERE source_id='source'").run()
  expect(() => captured.assertCurrent()).toThrow('STALE_INPUT')
  expect(() => guard.assertCurrent()).toThrow('STALE_INPUT')
})
