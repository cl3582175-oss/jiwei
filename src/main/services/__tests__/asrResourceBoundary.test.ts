import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'

const fixture = vi.hoisted(() => ({
  directory: '',
  downloads: 0,
  workers: 0,
  connection: null as Database.Database | null,
  orm: null as ReturnType<typeof drizzle> | null,
  closing: new Set<(db: Database.Database) => void>()
}))
vi.mock('electron', () => ({
  app: { getPath: () => fixture.directory, getAppPath: () => fixture.directory, getLocale: () => 'en', on() {}, once() {} },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} },
  utilityProcess: {
    fork() {
      fixture.workers++
      throw new Error('MISSING_ASR_RESOURCES_MUST_NOT_START_A_WORKER')
    }
  }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../db', async (original) => ({
  ...(await original<object>()),
  getSqlite: () => fixture.connection,
  getDb: () => fixture.orm,
  assetsDir: () => join(fixture.directory, 'assets'),
  onDatabaseClosing: (listener: (db: Database.Database) => void) => {
    fixture.closing.add(listener)
    return () => fixture.closing.delete(listener)
  }
}))
// Fence the actual network boundary. The real source task, scheduler, resource
// check and installer decision remain in place; no download is performed.
vi.mock('../download', () => ({
  download: async () => {
    fixture.downloads++
    throw new Error('SOURCE_PROCESSING_MUST_NOT_DOWNLOAD_ASR_RESOURCES')
  }
}))
import { openKnowledgeConnection } from '../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../db/derivedPayloads'
import { storedAssetPath } from '../assetPaths'
import { enqueueTranscribe, registerAsrJob } from '../asr'
import { startJobs, stopJobs, stopJobsAndWait } from '../jobs'

let db: Database.Database
beforeEach(() => {
  stopJobs()
  fixture.downloads = 0
  fixture.workers = 0
  fixture.directory = mkdtempSync(join(tmpdir(), 'jiwei-asr-resource-boundary-'))
  db = openKnowledgeConnection(join(fixture.directory, 'jiwei.db'))
  fixture.connection = db
  fixture.orm = drizzle(db)
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(fixture.directory, 'jiwei-config.json'),
    JSON.stringify({ dataDir: fixture.directory, vaults: [{ id: 'missing-asr', path: fixture.directory }] })
  )
  const original = Buffer.from('RESOURCE_CHECK_MUST_PRECEDE_AUDIO_DECODING'),
    hash = payloadHash(original),
    file = storedAssetPath(join(fixture.directory, 'assets'), hash, 'wav')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, original)
  db.prepare("INSERT INTO assets(id,ext,size,created_at) VALUES(?,'wav',?,1)").run(hash, original.length)
  db.prepare(
    "INSERT INTO sources(id,title,kind,asset_id,space,accessed_at,created_at,updated_at) VALUES('source','Missing ASR fixture','file',?,'library',1,1,1)"
  ).run(hash)
})
afterEach(async () => {
  await stopJobsAndWait()
  for (const close of [...fixture.closing]) close(db)
  const { closeProfileDb } = await import('../../db/profile')
  closeProfileDb()
  db.close()
  fixture.connection = null
  rmSync(fixture.directory, { recursive: true, force: true })
})

it.each([false, true])(
  'fails the actual source-transcription queue before downloading absent resources (AI excluded: %s)',
  async (excluded) => {
    db.prepare("UPDATE sources SET ai_excluded=? WHERE id='source'").run(excluded ? 1 : 0)
    if (excluded)
      db.prepare("INSERT INTO settings(key,value) VALUES('ai',?)").run(
        JSON.stringify({ transcription: { mode: 'cloud', providerId: 'unavailable-provider', model: 'must-not-send' } })
      )
    registerAsrJob()
    enqueueTranscribe('source')
    const job = db.prepare("SELECT id FROM jobs WHERE kind='source.transcribe'").get() as { id: string }
    startJobs()
    await vi.waitFor(
      () =>
        expect(
          db.prepare('SELECT status FROM jobs WHERE id=?').get(job.id),
          JSON.stringify({
            job: db.prepare('SELECT status,error,attempts FROM jobs WHERE id=?').get(job.id),
            downloads: fixture.downloads,
            workers: fixture.workers
          })
        ).toEqual({ status: 'failed' }),
      { timeout: 5000 }
    )
    expect(db.prepare('SELECT error FROM jobs WHERE id=?').get(job.id)).toEqual({ error: 'MEDIA_ENGINE_UNAVAILABLE' })
    expect(fixture.downloads).toBe(0)
    expect(fixture.workers).toBe(0)
    expect(db.prepare('SELECT count(*) n FROM source_segments').get()).toEqual({ n: 0 })
  },
  10000
)
