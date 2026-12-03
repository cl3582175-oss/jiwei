import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import type { BrowserWindow } from 'electron'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const fixture = await vi.hoisted(async () => {
  const { createHash } = await import('node:crypto'),
    { EventEmitter } = await import('node:events'),
    { createRequire } = await import('node:module')
  function component(engine: string) {
    const body = `module.exports = '${engine}'\n`,
      inventory = JSON.stringify([
        { path: 'code/fixture.js', bytes: Buffer.byteLength(body), sha256: createHash('sha256').update(body).digest('hex') }
      ])
    return {
      body,
      inventory,
      profile: {
        id: `test-${engine}-profile`,
        platform: process.platform,
        arch: process.arch,
        minimumDarwinMajor: 0,
        inventoryHash: createHash('sha256').update(inventory).digest('hex'),
        files: 1,
        bytes: Buffer.byteLength(body),
        limits: { workers: 1 },
        admissionScope: 'reviewed-local-host-component-only',
        distribution: 'not-signed-or-platform-qualified'
      }
    }
  }
  const state = {
    directory: '',
    packaged: false,
    hostMajor: 1,
    crossVolume: false,
    crossVolumeAttempts: 0,
    docling: component('docling'),
    native: component('native'),
    dialog: vi.fn(),
    appEvents: new EventEmitter(),
    window: null as BrowserWindow | null,
    connection: null as Database.Database | null,
    orm: null as ReturnType<typeof drizzle> | null,
    closing: new Set<(db: Database.Database) => void>()
  }
  // DocumentRuntimeStore selects the physical builtin under Electron. Bind the
  // same syscall fault there before its destructured owner is imported; the
  // ordinary Node host continues to use the node:fs boundary below.
  const physicalFs: typeof import('node:fs') | null = process.versions.electron ? createRequire(process.execPath)('original-fs') : null,
    originalRename = physicalFs?.renameSync
  if (physicalFs)
    physicalFs.renameSync = (...args) => {
      if (state.crossVolume) {
        state.crossVolumeAttempts++
        throw Object.assign(new Error('EXDEV rename /private/selected-component'), { code: 'EXDEV' })
      }
      return originalRename!(...args)
    }
  return Object.assign(state, {
    restorePhysicalFs() {
      if (physicalFs) physicalFs.renameSync = originalRename!
    }
  })
})
// Only the native picker and host/profile fixtures are replaced. Installation,
// hashing, atomic publication, ownership and the persistent queue are real.
// Tiny fixture success does not qualify the actual parser distributions.
vi.mock('../../../../../resources/parsers/docling/host-profile.json', () => ({ default: fixture.docling.profile }))
vi.mock('../../../../../resources/parsers/docling/native-host-profile.json', () => ({ default: fixture.native.profile }))
vi.mock('node:os', async (original) => ({ ...(await original<object>()), release: () => `${fixture.hostMajor}.0.0` }))
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>()
  return {
    ...actual,
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      if (fixture.crossVolume) {
        fixture.crossVolumeAttempts++
        throw Object.assign(new Error('EXDEV rename /private/selected-component'), { code: 'EXDEV' })
      }
      return actual.renameSync(...args)
    }
  }
})
vi.mock('electron', () => ({
  app: {
    getPath: () => fixture.directory,
    getAppPath: () => fixture.directory,
    getLocale: () => 'en',
    get isPackaged() {
      return fixture.packaged
    },
    on: (...args: Parameters<EventEmitter['on']>) => fixture.appEvents.on(...args),
    once: (...args: Parameters<EventEmitter['once']>) => fixture.appEvents.once(...args)
  },
  dialog: { showOpenDialog: fixture.dialog },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} },
  utilityProcess: {
    fork() {
      throw new Error('INSTALL_MUST_NOT_START_A_WORKER')
    }
  }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../../mainWindow', () => ({ getMainWindow: () => fixture.window }))
vi.mock('../../../db', async (original) => ({
  ...(await original<object>()),
  getSqlite: () => fixture.connection,
  getDb: () => fixture.orm,
  onDatabaseClosing: (listener: (db: Database.Database) => void) => {
    fixture.closing.add(listener)
    return () => fixture.closing.delete(listener)
  }
}))
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { registerPayloadFunctions } from '../../../db/derivedPayloads'
import { enqueue, startJobs, stopJobs, stopJobsAndWait } from '../../jobs'
import { DocumentRuntimeStore } from '../documentRuntime'
import { documentComponent } from '../documentComponent'
import * as componentOwner from '../documentComponent'
import {
  cancelDocumentComponentInstall,
  documentComponentStatus,
  installDocumentComponent,
  registerDocumentComponentInstallJob
} from '../documentComponents'

let db: Database.Database
function windowOwner() {
  const win = new EventEmitter(),
    webContents = Object.assign(new EventEmitter(), { isDestroyed: () => false, mainFrame: {} })
  return Object.assign(win, { isDestroyed: () => false, webContents }) as unknown as BrowserWindow
}
beforeEach(() => {
  stopJobs()
  fixture.packaged = false
  fixture.hostMajor = 1
  fixture.crossVolume = false
  fixture.crossVolumeAttempts = 0
  fixture.directory = mkdtempSync(join(tmpdir(), 'jiwei-document-install-'))
  fixture.window = windowOwner()
  db = openKnowledgeConnection(join(fixture.directory, 'jiwei.db'))
  fixture.connection = db
  fixture.orm = drizzle(db)
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(fixture.directory, 'jiwei-config.json'),
    JSON.stringify({ dataDir: fixture.directory, vaults: [{ id: 'component-install', path: fixture.directory }] })
  )
  fixture.dialog.mockReset()
  registerDocumentComponentInstallJob()
})
afterEach(async () => {
  await stopJobsAndWait()
  vi.restoreAllMocks()
  for (const close of [...fixture.closing]) close(db)
  const { closeProfileDb } = await import('../../../db/profile')
  closeProfileDb()
  db.close()
  fixture.connection = null
  fixture.window = null
  rmSync(fixture.directory, { recursive: true, force: true })
})
afterAll(() => fixture.restorePhysicalFs())
function prepared(engine: 'docling' | 'native' = 'docling', name = 'prepared-private-path') {
  const path = join(fixture.directory, name),
    content = fixture[engine]
  mkdirSync(join(path, 'code'), { recursive: true })
  writeFileSync(join(path, 'code/fixture.js'), content.body)
  writeFileSync(join(path, 'inventory.json'), content.inventory)
  return path
}
async function select(engine: 'docling' | 'native' = 'docling', path = prepared(engine)) {
  fixture.dialog.mockResolvedValue({ canceled: false, filePaths: [path] })
  const result = await installDocumentComponent(fixture.window, engine)
  expect(result).toMatchObject({ ok: true, data: { jobId: expect.any(String) } })
  if (!result.ok || !result.data.jobId) throw new Error('TEST_INSTALL_NOT_QUEUED')
  return { jobId: result.data.jobId, path }
}
function job(jobId: string) {
  return db.prepare('SELECT status,error,payload,result,attempts FROM jobs WHERE id=?').get(jobId) as {
    status: string
    error: string | null
    payload: string
    result: string | null
    attempts: number
  }
}
async function terminal(jobId: string, status: string) {
  await vi.waitFor(() => expect(job(jobId), JSON.stringify(job(jobId))).toMatchObject({ status }), { timeout: 5000 })
  return job(jobId)
}

it.each(['docling', 'native'] as const)(
  'installs the selected %s directory through the real formal queue without persisting its path',
  async (engine) => {
    const { jobId, path } = await select(engine)
    expect(existsSync(path)).toBe(true)
    expect(JSON.parse(job(jobId).payload)).toEqual({ engine, selectionId: expect.any(String) })
    expect(job(jobId).payload).not.toContain(path)
    startJobs()
    expect(await terminal(jobId, 'done')).toMatchObject({ error: null, attempts: 1 })
    expect(existsSync(path)).toBe(false)
    const component = documentComponent(),
      store = engine === 'docling' ? component.store : component.nativeStore
    expect(readFileSync(join(store.root, fixture[engine].profile.inventoryHash, 'code/fixture.js'), 'utf8')).toBe(fixture[engine].body)
    const lease = await store.acquire()
    await lease.assertCurrent()
    await lease.release()
    const status = await documentComponentStatus(fixture.window)
    expect(status).toMatchObject({
      ok: true,
      data: {
        distribution: 'not-signed-or-platform-qualified',
        components: expect.arrayContaining([
          {
            engine,
            profileId: fixture[engine].profile.id,
            bytes: fixture[engine].profile.bytes,
            state: 'available',
            reasonCode: null,
            installAllowed: false,
            installBlockedReason: 'RESOURCE_ALREADY_INSTALLED',
            job: { id: jobId, status: 'done', reasonCode: null }
          }
        ])
      }
    })
    expect(JSON.stringify(status)).not.toContain(fixture.directory)
    expect(job(jobId).result).not.toContain(fixture.directory)
    expect(db.prepare('SELECT count(*) n FROM parser_profiles').get()).toEqual({ n: 0 })
    expect(db.prepare('SELECT count(*) n FROM index_manifests').get()).toEqual({ n: 0 })
  }
)

it('keeps cancellation of the native picker side-effect free', async () => {
  fixture.dialog.mockResolvedValue({ canceled: true, filePaths: [] })
  expect(await installDocumentComponent(fixture.window, 'docling')).toEqual({ ok: true, data: { jobId: null } })
  expect(db.prepare('SELECT count(*) n FROM jobs').get()).toEqual({ n: 0 })
  expect(existsSync(join(fixture.directory, 'components'))).toBe(false)
})

it('rejects changed bytes with a fixed safe job error and leaves the selected source intact', async () => {
  const path = prepared()
  writeFileSync(join(path, 'code/fixture.js'), 'private-invalid-content')
  const { jobId } = await select('docling', path)
  startJobs()
  expect(await terminal(jobId, 'failed')).toMatchObject({ error: 'RESOURCE_HASH_MISMATCH', attempts: 1 })
  expect(existsSync(path)).toBe(true)
  expect(existsSync(join(fixture.directory, 'components', 'docling', fixture.docling.profile.inventoryHash))).toBe(false)
})

it('rejects a final directory symlink without consuming its target', async () => {
  const path = prepared(),
    alias = join(fixture.directory, 'private-link')
  symlinkSync(path, alias, 'dir')
  const { jobId } = await select('docling', alias)
  startJobs()
  expect(await terminal(jobId, 'failed')).toMatchObject({ error: 'RESOURCE_PATH_INVALID' })
  expect(existsSync(path)).toBe(true)
})

it('cancels a queued selection and requires a new explicit selection for a later attempt', async () => {
  // The production scheduler is live when settings accepts a cancellation.
  // Its enqueue tick runs on setImmediate, after this synchronous cancellation.
  startJobs()
  const { jobId, path } = await select()
  expect(cancelDocumentComponentInstall(fixture.window, jobId)).toEqual({ ok: true, data: undefined })
  expect(await terminal(jobId, 'canceled')).toMatchObject({ attempts: 0 })
  expect(existsSync(path)).toBe(true)
})

it.each(['window', 'database', 'navigation', 'shutdown'] as const)(
  'fails closed when the selected %s owner expires before execution',
  async (change) => {
    const { jobId, path } = await select()
    if (change === 'window') fixture.window = windowOwner()
    if (change === 'database') for (const close of [...fixture.closing]) close(db)
    if (change === 'navigation') fixture.window!.webContents.emit('did-start-navigation', {}, 'about:blank', false, true)
    if (change === 'shutdown') fixture.appEvents.emit('before-quit')
    startJobs()
    expect(await terminal(jobId, 'failed')).toMatchObject({
      error: expect.stringMatching(/^COMPONENT_(?:SELECTION_EXPIRED|OWNER_CHANGED)$/),
      attempts: 1
    })
    expect(existsSync(path)).toBe(true)
  }
)

it('expires a selection if its owner changes while the native picker is open', async () => {
  let finish!: (value: { canceled: boolean; filePaths: string[] }) => void
  fixture.dialog.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve
    })
  )
  const path = prepared(),
    pending = installDocumentComponent(fixture.window, 'docling')
  fixture.window = windowOwner()
  finish({ canceled: false, filePaths: [path] })
  expect(await pending).toEqual({ ok: false, reasonCode: 'COMPONENT_OWNER_CHANGED' })
  expect(db.prepare('SELECT count(*) n FROM jobs').get()).toEqual({ n: 0 })
  expect(existsSync(path)).toBe(true)
})

it('refuses local-only components in a packaged build or an unsupported host before opening the picker', async () => {
  fixture.packaged = true
  expect(await installDocumentComponent(fixture.window, 'docling')).toEqual({ ok: false, reasonCode: 'COMPONENT_DISTRIBUTION_UNQUALIFIED' })
  fixture.packaged = false
  fixture.hostMajor = -1
  expect(await installDocumentComponent(fixture.window, 'docling')).toEqual({ ok: false, reasonCode: 'DOCUMENT_HOST_UNAVAILABLE' })
  expect(fixture.dialog).not.toHaveBeenCalled()
})

it('never replays a durable queued payload without its ephemeral Main selection', async () => {
  const jobId = enqueue('document-component.install', { engine: 'docling', selectionId: '00000000-0000-4000-8000-000000000000' })
  startJobs()
  expect(await terminal(jobId, 'failed')).toMatchObject({ error: 'COMPONENT_SELECTION_EXPIRED', attempts: 1 })
  expect(fixture.dialog).not.toHaveBeenCalled()
  expect(existsSync(join(fixture.directory, 'components'))).toBe(false)
})

it('observes missing components without making a directory or starting an installation', async () => {
  expect(await documentComponentStatus(fixture.window)).toMatchObject({
    ok: true,
    data: {
      components: [
        { engine: 'docling', state: 'missing', job: null, installAllowed: true },
        { engine: 'native', state: 'missing', job: null, installAllowed: true }
      ]
    }
  })
  expect(existsSync(join(fixture.directory, 'components'))).toBe(false)
  expect(fixture.dialog).not.toHaveBeenCalled()
  expect(db.prepare('SELECT count(*) n FROM jobs').get()).toEqual({ n: 0 })
})

it('refuses cross-volume publication with no copy fallback and redacts the filesystem error', async () => {
  const { jobId, path } = await select()
  fixture.crossVolume = true
  startJobs()
  expect(await terminal(jobId, 'failed')).toMatchObject({ error: 'COMPONENT_SAME_VOLUME_REQUIRED', attempts: 1 })
  expect(fixture.crossVolumeAttempts).toBe(1)
  expect(readFileSync(join(path, 'code/fixture.js'), 'utf8')).toBe(fixture.docling.body)
  expect(existsSync(join(fixture.directory, 'components', 'docling', fixture.docling.profile.inventoryHash))).toBe(false)
})

it.each(['cancel', 'window', 'database', 'shutdown'] as const)(
  'rechecks a running install after %s at the final publication boundary',
  async (change) => {
    const { jobId, path } = await select(),
      actual = DocumentRuntimeStore.prototype.installPrepared
    // Schedule the lifetime change at the real verifier's final boundary; the
    // actual hash checks and atomic publication code are still executed.
    vi.spyOn(DocumentRuntimeStore.prototype, 'installPrepared').mockImplementation(function (
      this: DocumentRuntimeStore,
      staging,
      signal,
      guard
    ) {
      return actual.call(this, staging, signal, () => {
        if (change === 'cancel') expect(cancelDocumentComponentInstall(fixture.window, jobId)).toEqual({ ok: true, data: undefined })
        if (change === 'window') fixture.window = windowOwner()
        if (change === 'database') for (const close of [...fixture.closing]) close(db)
        if (change === 'shutdown') fixture.appEvents.emit('before-quit')
        guard?.()
      })
    })
    startJobs()
    const row = await terminal(jobId, change === 'cancel' ? 'canceled' : 'failed')
    if (change !== 'cancel') expect(row.error).toMatch(/^COMPONENT_(?:SELECTION_EXPIRED|OWNER_CHANGED)$/)
    await stopJobsAndWait()
    expect(existsSync(path)).toBe(true)
    expect(existsSync(join(fixture.directory, 'components', 'docling', fixture.docling.profile.inventoryHash))).toBe(false)
  }
)

it('keeps a fully published component observable if its job is canceled after atomic publication', async () => {
  const { jobId, path } = await select(),
    actual = DocumentRuntimeStore.prototype.installPrepared
  vi.spyOn(DocumentRuntimeStore.prototype, 'installPrepared').mockImplementation(async function (
    this: DocumentRuntimeStore,
    staging,
    signal,
    guard
  ) {
    await actual.call(this, staging, signal, guard)
    expect(cancelDocumentComponentInstall(fixture.window, jobId)).toEqual({ ok: true, data: undefined })
  })
  startJobs()
  await terminal(jobId, 'canceled')
  await stopJobsAndWait()
  expect(existsSync(path)).toBe(false)
  expect(await documentComponentStatus(fixture.window)).toMatchObject({
    ok: true,
    data: {
      components: expect.arrayContaining([
        expect.objectContaining({
          engine: 'docling',
          state: 'available',
          job: { id: jobId, status: 'canceled', reasonCode: 'COMPONENT_CANCELED' }
        })
      ])
    }
  })
})

it('rejects cancellation from another window and prevents a second picker while a selection is queued', async () => {
  const { jobId, path } = await select(),
    original = fixture.window
  expect(await installDocumentComponent(original, 'native')).toEqual({ ok: false, reasonCode: 'RESOURCE_BUSY' })
  expect(fixture.dialog).toHaveBeenCalledOnce()
  fixture.window = windowOwner()
  expect(cancelDocumentComponentInstall(original, jobId)).toEqual({ ok: false, reasonCode: 'COMPONENT_OWNER_CHANGED' })
  expect(existsSync(path)).toBe(true)
})

it.each([{ admissionScope: 'not-reviewed' }, { distribution: 'different-distribution-identity' }])(
  'rejects an unrecognized local review identity before opening the picker: %j',
  async (changed) => {
    const component = documentComponent()
    Object.defineProperty(component.store, 'profile', { value: { ...component.store.profile, ...changed } })
    vi.spyOn(componentOwner, 'documentComponent').mockReturnValue(component)
    expect(await installDocumentComponent(fixture.window, 'docling')).toEqual({ ok: false, reasonCode: 'COMPONENT_LOCAL_REVIEW_REQUIRED' })
    expect(fixture.dialog).not.toHaveBeenCalled()
    expect(db.prepare('SELECT count(*) n FROM jobs').get()).toEqual({ n: 0 })
  }
)

it('does not automatically replay an interrupted running installation after scheduler restart', async () => {
  const jobId = enqueue('document-component.install', { engine: 'docling', selectionId: '00000000-0000-4000-8000-000000000000' })
  db.prepare("UPDATE jobs SET status='running',attempts=1 WHERE id=?").run(jobId)
  startJobs()
  expect(await terminal(jobId, 'failed')).toMatchObject({ error: 'Interrupted; automatic retry is disabled', attempts: 1 })
  expect(fixture.dialog).not.toHaveBeenCalled()
  expect(existsSync(join(fixture.directory, 'components'))).toBe(false)
})

it('uses the existing shared worker lease owner to refuse installation while another document engine is in use', async () => {
  const initial = await select()
  startJobs()
  await terminal(initial.jobId, 'done')
  const lease = await documentComponent().store.acquire()
  try {
    const next = await select('native')
    expect(await terminal(next.jobId, 'failed')).toMatchObject({ error: 'RESOURCE_BUSY', attempts: 1 })
    expect(existsSync(next.path)).toBe(true)
    await lease.assertCurrent()
  } finally {
    await lease.release()
  }
})
