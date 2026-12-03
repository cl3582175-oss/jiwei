import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { registerPayloadFunctions } from '../../../db/derivedPayloads'
import { storedAssetPath } from '../../assetPaths'

const fixture = vi.hoisted(() => ({ directory: '', connection: null as Database.Database | null }))
vi.mock('electron', () => ({
  app: {
    getPath: () => fixture.directory,
    getAppPath: () => fixture.directory,
    getVersion: () => '0.14.22',
    getLocale: () => 'en',
    isPackaged: false,
    on() {},
    once() {}
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../../db', async (original) => ({
  ...(await original<object>()),
  getSqlite: () => fixture.connection,
  getDb: () => drizzle(fixture.connection!),
  dataDir: () => fixture.directory
}))

const vaultId = 'independent-media-adapter',
  ref = { vaultId, entityType: 'source' as const, entityId: 'original-audio' },
  referenceId = '00000000-0000-7000-8000-000000000001',
  hash = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex')
let db: Database.Database, original: Buffer, asset: string
beforeEach(() => {
  fixture.directory = mkdtempSync(join(tmpdir(), 'jiwei-independent-media-adapter-'))
  db = openKnowledgeConnection(join(fixture.directory, 'jiwei.db'))
  fixture.connection = db
  db.loadExtension(getLoadablePath())
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(fixture.directory, 'jiwei-config.json'),
    JSON.stringify({ dataDir: fixture.directory, vaults: [{ id: vaultId, path: fixture.directory }] })
  )
  db.prepare("INSERT INTO meta(key,value) VALUES('user_id','main-local-user')").run()
  // Synthetic PCM bytes exercise the real Main contract; they are never a
  // human listening receipt or a quality result for any production source.
  original = Buffer.alloc(2044)
  original.write('RIFF', 0)
  original.writeUInt32LE(original.length - 8, 4)
  original.write('WAVEfmt ', 8)
  original.writeUInt32LE(16, 16)
  original.writeUInt16LE(1, 20)
  original.writeUInt16LE(1, 22)
  original.writeUInt32LE(16000, 24)
  original.writeUInt32LE(32000, 28)
  original.writeUInt16LE(2, 32)
  original.writeUInt16LE(16, 34)
  original.write('data', 36)
  original.writeUInt32LE(2000, 40)
  const originalHash = hash(original)
  asset = storedAssetPath(join(fixture.directory, 'assets'), originalHash, 'wav')
  mkdirSync(dirname(asset), { recursive: true })
  writeFileSync(asset, original)
  db.prepare("INSERT INTO assets(id,ext,mime,size,created_at) VALUES(?,'wav','audio/wav',?,1)").run(originalHash, original.length)
  db.prepare(
    "INSERT INTO sources(id,title,kind,asset_id,space,accessed_at,created_at,updated_at) VALUES(?,'Synthetic original audio','file',?,'library',1,1,1)"
  ).run(ref.entityId, originalHash)
})
afterEach(() => {
  if (db?.open) db.close()
  fixture.connection = null
  rmSync(fixture.directory, { recursive: true, force: true })
})
function unsentDraft() {
  const originalHash = hash(original)
  return {
    kind: 'form' as const,
    value: {
      bucket: 'independentMediaReferenceDrafts' as const,
      key: JSON.stringify([vaultId, 'source', ref.entityId, originalHash]),
      selector: { kind: 'independentMediaReference' as const, vaultId, ref, originalHash, referenceId },
      data: { originalHash, referenceId, transcript: 'Unfinished independent input', basis: '', retained: true }
    }
  }
}

it('prepares, explicitly confirms and reads an immutable reference through the real Main owner', async () => {
  const api = await import('../parsingService')
  expect(api).not.toBeNull()
  if (!api) return
  const prepared = await api.prepareIndependentMediaReference({ ref })
  expect(prepared).toMatchObject({
    ok: true,
    data: { originalHash: hash(original), range: { startMs: 0, endMs: 62.5 }, existingReference: null }
  })
  if (!prepared.ok) throw new Error('Expected a real original preparation')
  const input = {
    ref,
    referenceId,
    originalHash: prepared.data.originalHash,
    range: prepared.data.range,
    coverage: 'full_source' as const,
    transcript: 'Engineering input, independently entered for this adapter test.',
    basis: 'Synthetic test declaration; not a production listening confirmation.',
    confirmedIndependentListening: true as const
  }
  const before = Date.now(),
    saved = await api.saveIndependentMediaReference(input)
  expect(saved).toMatchObject({ ok: true, data: { humanOrigin: { authorRef: 'main-local-user' }, transcriptHash: hash(input.transcript) } })
  if (!saved.ok) throw new Error('Expected a committed reference receipt')
  expect(saved.data.humanOrigin.confirmedAt).toBeGreaterThanOrEqual(before)
  expect(saved.data.humanOrigin.confirmedAt).toBeLessThanOrEqual(Date.now())
  expect(await api.saveIndependentMediaReference(input)).toEqual(saved)
  expect(await api.readIndependentMediaReference({ ref, referenceId })).toMatchObject({
    ok: true,
    data: { transcript: input.transcript, humanOrigin: { authorRef: 'main-local-user', basis: input.basis } }
  })
  expect(await api.prepareIndependentMediaReference({ ref })).toMatchObject({ ok: true, data: { existingReference: saved.data } })
  expect(readFileSync(asset)).toEqual(original)
  expect(db.prepare('SELECT count(*) AS n FROM index_manifests').get()).toEqual({ n: 0 })
  expect(db.prepare('SELECT count(*) AS n FROM eval_case_results').get()).toEqual({ n: 0 })
})

it('rejects foreign vaults and caller identity before any independent reference write', async () => {
  const api = await import('../parsingService')
  expect(api).not.toBeNull()
  if (!api) return
  expect(await api.prepareIndependentMediaReference({ ref: { ...ref, vaultId: 'other-vault' } })).toMatchObject({
    ok: false,
    error: { code: 'WRONG_VAULT' }
  })
  const input = {
    ref,
    referenceId,
    originalHash: hash(original),
    range: { startMs: 0 as const, endMs: 62.5 },
    coverage: 'full_source' as const,
    transcript: 'Controlled test input.',
    basis: 'Synthetic declaration.',
    confirmedIndependentListening: true as const
  }
  expect(await api.saveIndependentMediaReference({ ...input, authorRef: 'renderer-impostor' } as never)).toMatchObject({
    ok: false,
    error: { code: 'INVALID_INPUT' }
  })
  expect(await api.saveIndependentMediaReference({ ...input, confirmedIndependentListening: false } as never)).toMatchObject({
    ok: false,
    error: { code: 'INVALID_INPUT' }
  })
  expect(await api.saveIndependentMediaReference({ ...input, range: { startMs: 0, endMs: 62.51 } })).toMatchObject({
    ok: false,
    error: { code: 'INVALID_INPUT' }
  })
  expect(await api.saveIndependentMediaReference({ ...input, originalHash: 'f'.repeat(64) })).toMatchObject({
    ok: false,
    error: { code: 'STALE_INPUT' }
  })
  expect(await api.readIndependentMediaReference({ ref, referenceId })).toMatchObject({
    ok: false,
    error: { code: 'NOT_FOUND' }
  })
  expect(db.prepare('SELECT count(*) AS n FROM derived_payloads').get()).toEqual({ n: 0 })
})

it('persists an unfinished listening draft across a database reopen without creating a confirmed reference', async () => {
  const { saveManualDrafts, readManualDrafts } = await import('../governanceService'),
    entry = unsentDraft()
  expect(
    await saveManualDrafts({
      vaultId,
      entries: [{ ...entry, value: { ...entry.value, data: { ...entry.value.data, confirmedIndependentListening: true } } }]
    } as never)
  ).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
  expect(await saveManualDrafts({ vaultId, entries: [entry] })).toMatchObject({ ok: true, data: { saved: [expect.any(Object)] } })
  expect(db.prepare('SELECT count(*) AS n FROM independent_media_references').get()).toEqual({ n: 0 })
  db.close()
  db = openKnowledgeConnection(join(fixture.directory, 'jiwei.db'))
  fixture.connection = db
  db.loadExtension(getLoadablePath())
  registerPayloadFunctions(db)
  expect(await readManualDrafts({ vaultId })).toMatchObject({ ok: true, data: { entries: [entry] } })
  expect(db.prepare('SELECT count(*) AS n FROM independent_media_references').get()).toEqual({ n: 0 })
  const changed = Buffer.from(original)
  changed[changed.length - 1] = 1
  writeFileSync(asset, changed)
  expect(await readManualDrafts({ vaultId })).toMatchObject({ ok: true, data: { entries: [], unavailableCount: 1 } })
})

it('withholds a retained listening draft when its original source is revoked', async () => {
  const { saveManualDrafts, readManualDrafts } = await import('../governanceService')
  expect((await saveManualDrafts({ vaultId, entries: [unsentDraft()] })).ok).toBe(true)
  db.prepare('UPDATE sources SET ai_excluded=1 WHERE id=?').run(ref.entityId)
  expect(await readManualDrafts({ vaultId })).toMatchObject({ ok: true, data: { entries: [], unavailableCount: 1 } })
  expect(db.prepare('SELECT count(*) AS n FROM independent_media_references').get()).toEqual({ n: 0 })
})
