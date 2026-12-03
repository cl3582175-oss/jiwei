import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
const fixture = vi.hoisted(() => ({
  dir: '',
  conn: null as Database.Database | null,
  orm: null as ReturnType<typeof drizzle> | null,
  listeners: new Map<string, (message: unknown) => void>(),
  pending: null as { id: string; task: string } | null
}))
vi.mock('../../../db', () => ({
  onDatabaseClosing: () => () => {},
  getDb: () => fixture.orm,
  getSqlite: () => fixture.conn,
  assetsDir: () => join(fixture.dir, 'vault', 'assets'),
  dataDir: () => join(fixture.dir, 'vault')
}))
vi.mock('../../../events', async (original) => ({ ...(await original<object>()) }))
vi.mock('../../ai/indexer', () => ({ requestIndex: vi.fn() }))
vi.mock('../../externalFetch', () => ({
  externalFetch: async () => ({
    status: 200,
    headers: new Headers({ 'content-type': 'text/html' }),
    text: '<html><body>downloaded output</body></html>'
  })
}))
vi.mock('../../plan/ics', () => ({ registerIcsJobs: vi.fn() }))
vi.mock('../../recognize', () => ({
  IMAGE_EXTS: new Set(),
  wakeWaitingDigests: vi.fn(),
  recordPages: vi.fn(),
  applyRecognized: vi.fn(),
  maybeAutoRecognize: vi.fn()
}))
vi.mock('electron', () => ({
  app: { getPath: () => fixture.dir, getAppPath: () => process.cwd(), isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} },
  utilityProcess: {
    fork: () => ({
      on: (event: string, listener: (message: unknown) => void) => fixture.listeners.set(event, listener),
      postMessage: (message: { id: string; task: string }) => {
        if (message.task) fixture.pending = message
      },
      kill() {
        fixture.listeners.get('exit')?.(0)
      }
    })
  }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { registerPayloadFunctions } from '../../../db/derivedPayloads'
import { enqueue, registerJobKind, startJobs, stopJobsAndWait, pauseJob, resumeJob } from '../../jobs'
import { registerJobKinds } from '../../jobKinds'
import { readProcessingHistory } from '../checks'
let db: Database.Database
const root = { vaultId: 'vault', entityType: 'source' as const, entityId: 'source' }
let assetId: string
beforeEach(() => {
  fixture.dir = mkdtempSync(join(tmpdir(), 'jiwei-job-epoch-'))
  mkdirSync(join(fixture.dir, 'vault'))
  db = openKnowledgeConnection(join(fixture.dir, 'vault', 'jiwei.db'))
  fixture.conn = db
  fixture.orm = drizzle(db)
  fixture.pending = null
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(fixture.dir, 'jiwei-config.json'),
    JSON.stringify({ dataDir: join(fixture.dir, 'vault'), vaults: [{ id: 'vault', name: 'Fixture', path: join(fixture.dir, 'vault') }] })
  )
  assetId = createHash('sha256').update('original').digest('hex')
  const path = join(fixture.dir, 'vault', 'assets', assetId.slice(0, 2), assetId.slice(2, 4))
  mkdirSync(path, { recursive: true })
  writeFileSync(join(path, `${assetId}.txt`), 'original')
  db.prepare("INSERT INTO assets(id,ext,size,created_at) VALUES(?,'txt',8,1)").run(assetId)
  db.prepare("INSERT INTO sources(id,title,kind,asset_id,accessed_at,created_at,updated_at) VALUES('source','title','file',?,1,1,1)").run(
    assetId
  )
})
afterEach(async () => {
  await stopJobsAndWait()
  db.close()
  rmSync(fixture.dir, { recursive: true, force: true })
})

const state = (id: string) => db.prepare('SELECT status FROM jobs WHERE id=?').get(id) as { status: string }
it('records only actual parse history, never six successful milestones, and retains it after restart', async () => {
  registerJobKinds()
  startJobs()
  const id = enqueue('source.segment', { sourceId: 'source' }, { dedupeKey: 'segment:source' })
  await vi.waitFor(() =>
    expect(fixture.pending, JSON.stringify(db.prepare('SELECT status,error FROM jobs WHERE id=?').get(id))).not.toBeNull()
  )
  fixture.listeners.get('message')!({ id: fixture.pending!.id, ok: true, result: [{ text: 'parsed', kind: 'paragraph', locator: {} }] })
  await vi.waitFor(() => expect(state(id).status).toBe('done'))
  const history = readProcessingHistory(root)
  expect(history.facts.map((fact) => fact.stage)).toEqual(['parse'])
  expect(history.facts[0]).toMatchObject({ status: 'ready', attempt: 1, count: { state: 'known', unit: 'legacy_segments' } })
  expect(history.milestones).toHaveLength(6)
  expect(history.milestones.find((entry) => entry.milestone === 'retrievable')?.status).toBe('unknown')
  expect(history.currentReadiness.state).toBe('unknown')
  await stopJobsAndWait()
  startJobs()
  expect(readProcessingHistory(root)).toEqual(history)
})
it('persists pause, rejects late parse writes and resumes only explicitly after restart', async () => {
  registerJobKinds()
  startJobs()
  const id = enqueue('source.segment', { sourceId: 'source' }, { dedupeKey: 'segment:source' })
  await vi.waitFor(() => expect(fixture.pending).not.toBeNull())
  pauseJob(id)
  expect(state(id).status).toBe('paused')
  fixture.listeners.get('message')!({
    id: fixture.pending!.id,
    ok: true,
    result: [{ text: 'late secret', kind: 'paragraph', locator: {} }]
  })
  await stopJobsAndWait()
  fixture.pending = null
  startJobs()
  await new Promise((resolve) => setTimeout(resolve, 30))
  expect(fixture.pending).toBeNull()
  expect(state(id).status).toBe('paused')
  expect(db.prepare('SELECT COUNT(*) n FROM source_segments').get()).toEqual({ n: 0 })
  await resumeJob(id)
  await vi.waitFor(() => expect(fixture.pending).not.toBeNull())
  fixture.listeners.get('message')!({ id: fixture.pending!.id, ok: true, result: [] })
  await vi.waitFor(() => expect(state(id).status).toBe('done'))
  expect(JSON.stringify(db.prepare('SELECT * FROM processing_stage_events').all())).not.toContain('late secret')
})
it('unsupported job kinds cannot acquire a cosmetic paused state', () => {
  registerJobKind('fixture.unsafe', { title: () => 'fixture', run: async () => undefined })
  const id = enqueue('fixture.unsafe', {}, { runAfter: Date.now() + 60_000 })
  expect(() => pauseJob(id)).toThrow('TASK_NOT_PAUSABLE')
  expect(state(id).status).toBe('queued')
})

it('refuses stale and superseded paused intentions without silently issuing new authority', async () => {
  registerJobKinds()
  startJobs()
  const first = enqueue('source.segment', { sourceId: 'source' }, { dedupeKey: 'segment:source', runAfter: Date.now() + 60_000 })
  pauseJob(first)
  const second = enqueue('source.segment', { sourceId: 'source' }, { dedupeKey: 'segment:source', runAfter: Date.now() + 60_000 })
  expect(second).not.toBe(first)
  await expect(resumeJob(first)).rejects.toThrow('STALE_INPUT')
  expect(state(first).status).toBe('paused')
  pauseJob(second)
  db.prepare("UPDATE sources SET title='changed input' WHERE id='source'").run()
  await expect(resumeJob(second)).rejects.toThrow('STALE_INPUT')
  expect(state(second).status).toBe('paused')
})
it('retains paused intent across a real database close/reopen and refuses wrong-vault/private actions', async () => {
  const { taskAction } = await import('../checks')
  registerJobKinds()
  startJobs()
  const id = enqueue('source.segment', { sourceId: 'source' }, { dedupeKey: 'segment:source', runAfter: Date.now() + 60_000 })
  expect(await taskAction({ vaultId: 'other', jobId: id, action: 'pause' })).toMatchObject({ ok: false, error: { code: 'WRONG_VAULT' } })
  expect(state(id).status).toBe('queued')
  expect(await taskAction({ vaultId: 'vault', jobId: id, action: 'pause' })).toMatchObject({
    ok: true,
    data: { status: 'paused', checkpointId: null }
  })
  await stopJobsAndWait()
  db.close()
  db = openKnowledgeConnection(join(fixture.dir, 'vault', 'jiwei.db'))
  fixture.conn = db
  fixture.orm = drizzle(db)
  db.loadExtension(getLoadablePath())
  registerPayloadFunctions(db)
  startJobs()
  expect(state(id).status).toBe('paused')
  db.prepare("UPDATE sources SET space='attachment' WHERE id='source'").run()
  expect(await taskAction({ vaultId: 'vault', jobId: id, action: 'resume' })).toMatchObject({ ok: false, error: { code: 'RESTRICTED' } })
  expect(() => readProcessingHistory(root)).toThrow('RESTRICTED')
})
it('records safe failure and skipped reasons without body or exception copies, with monotonic retry attempts', async () => {
  const { retryJob } = await import('../../jobs')
  registerJobKinds()
  startJobs()
  const id = enqueue('source.segment', { sourceId: 'source' })
  await vi.waitFor(() => expect(fixture.pending).not.toBeNull())
  fixture.listeners.get('message')!({ id: fixture.pending!.id, ok: false, error: 'PRIVATE_BODY_AND_RAW_EXCEPTION' })
  await vi.waitFor(() => expect(state(id).status).toBe('queued'))
  expect(readProcessingHistory(root).facts[0]).toMatchObject({
    status: 'failed',
    reasonCode: 'PROCESSING_FAILED',
    count: { state: 'unknown', value: null }
  })
  fixture.pending = null
  retryJob(id)
  await vi.waitFor(() => expect(fixture.pending).not.toBeNull())
  fixture.listeners.get('message')!({ id: fixture.pending!.id, ok: true, result: [] })
  await vi.waitFor(() => expect(state(id).status).toBe('done'))
  expect(readProcessingHistory(root).facts.map((fact) => fact.attempt)).toEqual([1, 2])
  expect(JSON.stringify(db.prepare('SELECT * FROM processing_stage_events').all())).not.toContain('PRIVATE_BODY')
  db.prepare("UPDATE assets SET ext='bin' WHERE id=?").run(assetId)
  writeFileSync(join(fixture.dir, 'vault', 'assets', assetId.slice(0, 2), assetId.slice(2, 4), `${assetId}.bin`), 'original')
  const skipped = enqueue('source.segment', { sourceId: 'source' })
  await vi.waitFor(() => expect(state(skipped).status).toBe('done'))
  expect(readProcessingHistory(root).facts.at(-1)).toMatchObject({ status: 'skipped', count: { state: 'unknown', value: null } })
})
it('rejects resume while the aborted worker still owns execution and makes cancel terminal', async () => {
  const { taskAction } = await import('../checks')
  registerJobKinds()
  startJobs()
  const id = enqueue('source.segment', { sourceId: 'source' })
  await vi.waitFor(() => expect(fixture.pending).not.toBeNull())
  pauseJob(id)
  await expect(resumeJob(id)).rejects.toThrow('TASK_NOT_PAUSABLE')
  expect(await taskAction({ vaultId: 'vault', jobId: id, action: 'cancel' })).toMatchObject({ ok: true, data: { status: 'canceled' } })
  fixture.listeners.get('message')!({ id: fixture.pending!.id, ok: true, result: [] })
  await stopJobsAndWait()
  expect(state(id).status).toBe('canceled')
})

it('validates actual original bytes before resume, without changing paused status or captured authority', async () => {
  registerJobKinds()
  startJobs()
  const id = enqueue('source.segment', { sourceId: 'source' })
  await vi.waitFor(() => expect(fixture.pending).not.toBeNull())
  pauseJob(id)
  fixture.listeners.get('message')!({ id: fixture.pending!.id, ok: true, result: [] })
  await stopJobsAndWait()
  startJobs()
  const request = db.prepare('SELECT * FROM job_input_requests WHERE job_id=?').get(id)
  writeFileSync(join(fixture.dir, 'vault', 'assets', assetId.slice(0, 2), assetId.slice(2, 4), `${assetId}.txt`), 'tampered bytes')
  await expect(resumeJob(id)).rejects.toThrow('STALE_INPUT')
  expect(state(id).status).toBe('paused')
  expect(db.prepare('SELECT * FROM job_input_requests WHERE job_id=?').get(id)).toEqual(request)
})
it('invalidates paused intentions on source lifetime changes without automatically resuming them', async () => {
  const { emit } = await import('../../../events')
  registerJobKinds()
  startJobs()
  const id = enqueue('source.segment', { sourceId: 'source' }, { runAfter: Date.now() + 60_000 })
  pauseJob(id)
  db.prepare("UPDATE sources SET title='new source epoch' WHERE id='source'").run()
  emit('sources:changed', { id: 'source' })
  expect(state(id).status).toBe('failed')
  expect(db.prepare('SELECT error FROM jobs WHERE id=?').get(id)).toEqual({ error: 'STALE_INPUT' })
})

it('does not advertise safe task actions for fetch whose asset staging is not guarded', async () => {
  const { taskAction } = await import('../checks')
  registerJobKinds()
  startJobs()
  const id = enqueue('source.fetch', { sourceId: 'source' }, { runAfter: Date.now() + 60_000 })
  for (const action of ['pause', 'resume', 'retry', 'cancel'] as const) {
    expect(await taskAction({ vaultId: 'vault', jobId: id, action })).toMatchObject({
      ok: false,
      error: { code: action === 'pause' || action === 'resume' ? 'TASK_NOT_PAUSABLE' : 'UNSUPPORTED' }
    })
    expect(state(id).status).toBe('queued')
  }
  expect(db.prepare('SELECT COUNT(*) n FROM processing_stage_events WHERE job_id=?').get(id)).toEqual({ n: 0 })
  expect(fixture.pending).toBeNull()
})

it('reopens interrupted measured work without inventing its unobserved end time', async () => {
  registerJobKinds()
  startJobs()
  const id = enqueue('source.segment', { sourceId: 'source' })
  await vi.waitFor(() => expect(fixture.pending).not.toBeNull())
  const began = readProcessingHistory(root).facts[0].startedAt
  // Only defer scheduler timing to inspect crash recovery before its next real attempt.
  db.prepare('UPDATE jobs SET run_after=? WHERE id=?').run(Date.now() + 60_000, id)
  await stopJobsAndWait()
  expect(state(id).status).toBe('running')
  db.close()
  db = openKnowledgeConnection(join(fixture.dir, 'vault', 'jiwei.db'))
  fixture.conn = db
  fixture.orm = drizzle(db)
  db.loadExtension(getLoadablePath())
  registerPayloadFunctions(db)
  startJobs()
  expect(state(id).status).toBe('queued')
  expect(readProcessingHistory(root).facts).toEqual([
    expect.objectContaining({ status: 'unknown', reasonCode: 'EXECUTION_INTERRUPTED', startedAt: began, endedAt: null })
  ])
  expect(db.prepare('SELECT status,ended_at FROM processing_stage_events WHERE job_id=? ORDER BY created_at,id').all(id)).toEqual([
    { status: 'running', ended_at: null },
    { status: 'unknown', ended_at: null }
  ])
})

it('keeps actual successful parse terminal/count after wall-clock rollback without inventing zero duration', async () => {
  const wall = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(wall)
  try {
    registerJobKinds()
    startJobs()
    const id = enqueue('source.segment', { sourceId: 'source' })
    await vi.waitFor(() => expect(fixture.pending).not.toBeNull())
    clock.mockReturnValue(wall - 100)
    fixture.listeners.get('message')!({ id: fixture.pending!.id, ok: true, result: [{ text: 'parsed', kind: 'paragraph', locator: {} }] })
    await vi.waitFor(() => expect(state(id).status).toBe('done'))
    const history = readProcessingHistory(root)
    expect(history.facts).toEqual([
      expect.objectContaining({
        status: 'ready',
        attempt: 1,
        startedAt: wall,
        endedAt: null,
        count: { state: 'known', value: 1, unit: 'legacy_segments' }
      })
    ])
    expect(history.milestones.find((entry) => entry.milestone === 'structure')?.status).toBe('ready')
    expect(
      db.prepare('SELECT status,started_at,ended_at,created_at FROM processing_stage_events WHERE job_id=? ORDER BY rowid').all(id)
    ).toEqual([
      { status: 'running', started_at: wall, ended_at: null, created_at: wall },
      { status: 'ready', started_at: wall, ended_at: null, created_at: wall - 100 }
    ])
  } finally {
    clock.mockRestore()
  }
})

it.each(['pause', 'cancel'] as const)(
  'keeps actual %s terminal after wall-clock rollback and preserves immutable facts',
  async (action) => {
    const { cancelJob } = await import('../../jobs')
    const wall = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(wall)
    try {
      registerJobKinds()
      startJobs()
      const id = enqueue('source.segment', { sourceId: 'source' })
      await vi.waitFor(() => expect(fixture.pending).not.toBeNull())
      clock.mockReturnValue(wall - 100)
      if (action === 'pause') pauseJob(id)
      else cancelJob(id)
      expect(readProcessingHistory(root).facts).toEqual([
        expect.objectContaining({
          status: action === 'pause' ? 'paused' : 'unknown',
          reasonCode: action === 'pause' ? 'USER_PAUSED' : 'CANCELED',
          startedAt: wall,
          endedAt: null
        })
      ])
      const rows = db.prepare('SELECT * FROM processing_stage_events WHERE job_id=? ORDER BY rowid').all(id)
      expect(rows).toHaveLength(2)
      expect(rows[1]).toMatchObject({ ended_at: null, created_at: wall - 100 })
      expect(() => db.prepare('UPDATE processing_stage_events SET ended_at=42 WHERE job_id=?').run(id)).toThrow('RAG_STORAGE_INVARIANT')
      expect(() => db.prepare('DELETE FROM processing_stage_events WHERE job_id=?').run(id)).toThrow('RAG_STORAGE_INVARIANT')
      expect(db.prepare('SELECT * FROM processing_stage_events WHERE job_id=? ORDER BY rowid').all(id)).toEqual(rows)
    } finally {
      clock.mockRestore()
      fixture.listeners.get('message')!({ id: fixture.pending!.id, ok: true, result: [] })
      await stopJobsAndWait()
    }
  }
)

it('orders measured retry attempts by execution append rather than wall-clock timestamps', async () => {
  const { retryJob } = await import('../../jobs')
  const wall = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(wall)
  try {
    registerJobKinds()
    startJobs()
    const id = enqueue('source.segment', { sourceId: 'source' })
    await vi.waitFor(() => expect(fixture.pending).not.toBeNull())
    fixture.listeners.get('message')!({ id: fixture.pending!.id, ok: false, error: 'controlled failure' })
    await vi.waitFor(() => expect(state(id).status).toBe('queued'))
    clock.mockReturnValue(wall - 100)
    fixture.pending = null
    retryJob(id)
    await vi.waitFor(() => expect(fixture.pending).not.toBeNull())
    clock.mockReturnValue(wall - 90)
    fixture.listeners.get('message')!({ id: fixture.pending!.id, ok: true, result: [] })
    await vi.waitFor(() => expect(state(id).status).toBe('done'))
    const history = readProcessingHistory(root)
    expect(history.facts.map(({ attempt, status }) => ({ attempt, status }))).toEqual([
      { attempt: 1, status: 'failed' },
      { attempt: 2, status: 'ready' }
    ])
    expect(history.milestones.find((entry) => entry.milestone === 'structure')?.status).toBe('ready')
  } finally {
    clock.mockRestore()
  }
})

it('reads pre-fix clamped terminal rows as unknown timing without rewriting historical evidence', () => {
  // Synthetic old-version persisted rows: exact former writer shape, never backfilled as new execution.
  const insert = db.prepare(
    'INSERT INTO processing_stage_events(id,root_type,root_id,job_id,attempt,stage,status,started_at,ended_at,count,reason_code,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)'
  )
  insert.run('old-start', 'source', 'source', 'old-job', 1, 'parse', 'running', 1000, null, null, null, 1000)
  insert.run('old-terminal', 'source', 'source', 'old-job', 1, 'parse', 'ready', 1000, 1000, 2, 'LEGACY_PARSE', 900)
  const before = db.prepare('SELECT * FROM processing_stage_events ORDER BY rowid').all()
  expect(readProcessingHistory(root).facts).toEqual([
    expect.objectContaining({
      status: 'ready',
      startedAt: 1000,
      endedAt: null,
      count: { state: 'known', value: 2, unit: 'legacy_segments' }
    })
  ])
  expect(db.prepare('SELECT * FROM processing_stage_events ORDER BY rowid').all()).toEqual(before)
})
