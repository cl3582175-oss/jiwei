import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const fixture = vi.hoisted(() => ({ dir: '', conn: null as Database.Database | null, orm: null as ReturnType<typeof drizzle> | null }))
vi.mock('electron', () => ({
  app: { getPath: () => fixture.dir, getAppPath: () => process.cwd(), isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle() {}, on() {} }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../../db', async (original) => ({ ...(await original<object>()), getSqlite: () => fixture.conn, getDb: () => fixture.orm }))
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { userId } from '../../device'
import { enqueue, registerJobKind, startJobs, stopJobsAndWait, captureTerminalTrendJob } from '../../jobs'
import { emit } from '../../../events'
import { v7 as uuidv7 } from 'uuid'
import { TrendMetricSchema } from '@shared/knowledgeTrends'
import { publishSelectedCorpus } from '../../ai/__tests__/selectedRetrievalFixture'
import { storedAssetPath } from '../../assetPaths'

let db: Database.Database
const root = { vaultId: 'trend-vault', entityType: 'source' as const, entityId: 'source' }
const original = Buffer.from('PRIVATE BODY'),
  originalHash = payloadHash(original)
const opened = () => ({ connection: db, vaultId: root.vaultId })
let runtime: typeof import('../trends')
let stop: (() => void) | undefined
beforeEach(async () => {
  fixture.dir = mkdtempSync(join(tmpdir(), 'jiwei-trends-'))
  mkdirSync(join(fixture.dir, 'assets'))
  db = openKnowledgeConnection(join(fixture.dir, 'jiwei.db'))
  fixture.conn = db
  fixture.orm = drizzle(db)
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  db.pragma('journal_mode=WAL')
  registerPayloadFunctions(db)
  migrate(fixture.orm, { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(fixture.dir, 'jiwei-config.json'),
    JSON.stringify({ dataDir: fixture.dir, vaults: [{ id: root.vaultId, name: 'Trend fixture', path: fixture.dir }] })
  )
  const path = storedAssetPath(join(fixture.dir, 'assets'), originalHash, 'txt')
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, original)
  db.prepare("INSERT INTO assets(id,ext,size,created_at) VALUES(?,'txt',?,1)").run(originalHash, original.length)
  db.prepare(
    "INSERT INTO sources(id,title,kind,asset_id,accessed_at,created_at,updated_at) VALUES('source','DO NOT COPY THIS TITLE','file',?,1,1,1)"
  ).run(originalHash)
  db.prepare(
    "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES('segment','source',0,'paragraph','{}','PRIVATE BODY',?,1,1)"
  ).run(originalHash)
  userId()
  runtime = await import('../trends')
})
afterEach(async () => {
  stop?.()
  stop = undefined
  await stopJobsAndWait()
  db.close()
  rmSync(fixture.dir, { recursive: true, force: true })
})
const read = (source = false) =>
  runtime.readTrendsIn(opened(), userId(), {
    vaultId: root.vaultId,
    range: { from: Date.now() - 365 * 86400000, to: Date.now() + 1 },
    ...(source ? { source: root } : {})
  })

it('records actual registered SQLite bytes now, retains no fabricated past disk points, and marks billing unknown', async () => {
  expect((await read()).emptyReason).toBe('NOT_COLLECTED')
  const before = statSync(join(fixture.dir, 'jiwei.db')).size
  runtime.captureVaultTrend(opened())
  const view = await read()
  const main = view.series.find((v) => v.metric === 'sqlite_main_bytes')!.points[0]
  expect(main.measurement).toMatchObject({ state: 'known', value: before, unit: 'bytes', sampleCount: 1 })
  expect(main.capturedAt).toBeGreaterThan(1)
  expect(view.historicalBackfill).toBe(false)
  expect(view.series.find((v) => v.metric === 'actual_billed_usd')!.points[0].measurement).toMatchObject({
    state: 'unknown',
    value: null,
    reasonCode: 'NOT_BILLING'
  })
  expect(JSON.stringify(db.prepare('SELECT * FROM quality_trend_snapshots').all())).not.toMatch(/PRIVATE BODY|DO NOT COPY/)
  const old = await runtime.readTrendsIn(opened(), userId(), { vaultId: root.vaultId, range: { from: 0, to: 2 } })
  expect(old.series).toEqual([])
  expect(old.emptyReason).toBe('NO_SAMPLES_IN_RANGE')
})

it('uses the real registered queue input proof, samples a terminal stage once and erases it on authority loss', async () => {
  registerJobKind('fixture.trend-parser', {
    input: (_payload, vaultId) => ({ kind: 'local-preview', root: { ...root, vaultId }, recipe: { parseVersion: 1, worker: 'fixture' } }),
    processingOwner: () => ({ entityType: 'source', entityId: root.entityId }),
    title: () => 'Controlled parser',
    run: async (_payload, ctx) => {
      ctx.processing!('parse', 'running')
      ctx.processing!('parse', 'ready', 1, 'LEGACY_PARSE')
      return ctx.commit!(() => ({ safe: true }))
    }
  })
  stop = runtime.registerTrendSampling()
  startJobs()
  const jobId = enqueue('fixture.trend-parser', {})
  await vi.waitFor(() => expect(db.prepare('SELECT status FROM jobs WHERE id=?').get(jobId)).toEqual({ status: 'done' }))
  await vi.waitFor(async () => expect((await read(true)).series.some((v) => v.metric === 'task_duration_ms')).toBe(true))
  const observed = await read(true)
  expect(observed.series.find((v) => v.metric === 'task_failure')!.points[0].measurement.value).toBe(0)
  const n = db.prepare('SELECT count(*) n FROM quality_trend_snapshots').get()
  emit('jobs:changed')
  await new Promise((resolve) => setTimeout(resolve, 5))
  expect(db.prepare('SELECT count(*) n FROM quality_trend_snapshots').get()).toEqual(n)
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
  runtime.enforceQualityTrendLifetime(opened())
  const sourceRows = db
    .prepare(
      "SELECT s.payload,s.availability FROM quality_trend_snapshots s JOIN quality_trend_roots r ON r.snapshot_id=s.id WHERE r.root_id='source'"
    )
    .all()
  expect(sourceRows.length).toBeGreaterThan(0)
  expect(sourceRows.every((v) => (v as { payload: string | null }).payload === null)).toBe(true)
  await expect(read(true)).rejects.toThrow('RESTRICTED')
  db.prepare("UPDATE sources SET ai_excluded=0 WHERE id='source'").run()
  expect((await read(true)).unavailableSamples).toBeGreaterThan(0)
  expect((await read(true)).series).toEqual([])
})

it('never samples forged terminal rows or running tasks as a registered execution', async () => {
  stop = runtime.registerTrendSampling()
  registerJobKind('fixture.trend-forged', {
    input: (_payload, vaultId) => ({ kind: 'local-preview', root: { ...root, vaultId }, recipe: { parseVersion: 1, worker: 'fixture' } }),
    title: () => 'Never executed',
    run: async () => undefined
  })
  db.prepare(
    "INSERT INTO jobs(id,kind,payload,status,attempts,run_after,created_at,updated_at) VALUES('forged','fixture.trend-forged','{}','done',1,1,1,1)"
  ).run()
  emit('jobs:changed')
  await new Promise((resolve) => setTimeout(resolve, 10))
  expect(db.prepare('SELECT count(*) n FROM quality_trend_snapshots WHERE job_id IS NOT NULL').get()).toEqual({ n: 0 })
  expect(() => captureTerminalTrendJob('forged')).toThrow()
})

it('collects the actual health-check writer receipt and retains unavailable index measurements as gaps', async () => {
  publishSelectedCorpus(db, root.vaultId, [{ root, units: [{ nativeId: 'segment', text: original.toString() }] }], {
    originalSnapshots: [{ rootRef: root, snapshotHash: originalHash }]
  })
  const checks = await import('../checks')
  checks.registerHealthCheckJob()
  stop = runtime.registerTrendSampling()
  startJobs()
  const started = await checks.startCheck({
    scope: { type: 'current' },
    selection: { type: 'ids', refs: [root] },
    detectorSet: ['coverage']
  })
  if (!started.ok) throw new Error(started.error.code)
  await vi.waitFor(() => expect(db.prepare('SELECT status FROM jobs WHERE id=?').get(started.data.jobId)).toEqual({ status: 'done' }))
  await vi.waitFor(async () => expect((await read(true)).series.some((item) => item.metric === 'coverage_parsed')).toBe(true))
  const view = await read(true)
  expect(view.series.find((item) => item.metric === 'coverage_parsed')!.points[0].measurement).toMatchObject({
    state: 'known',
    value: 1,
    denominator: 1
  })
  expect(view.series.find((item) => item.metric === 'coverage_vector_index')!.points[0].measurement).toMatchObject({
    state: 'unknown',
    value: null
  })
  expect(JSON.stringify(db.prepare('SELECT * FROM quality_trend_snapshots').all())).not.toMatch(/PRIVATE BODY|DO NOT COPY/)
})

it('breaks at missing values, omitted observations, changed bases and reversed clocks without zero filling', async () => {
  const point = (value: number | null, extra = {}) => ({
    metric: 'sqlite_main_bytes',
    value,
    state: value === null ? 'unknown' : 'known',
    unit: 'bytes',
    denominator: null,
    sampleCount: value === null ? 0 : 1,
    reasonCode: value === null ? 'OBSERVATION_UNAVAILABLE' : null,
    definitionHash: 'a'.repeat(64),
    configurationHash: 'b'.repeat(64),
    dimension: 'all',
    ...extra
  })
  for (const [at, payload] of [
    [100, [point(4)]],
    [200, [point(null)]],
    [300, [point(8, { configurationHash: 'c'.repeat(64) })]],
    [400, [point(9, { definitionHash: 'd'.repeat(64), denominator: 2 })]],
    [450, [point(3, { metric: 'sqlite_wal_bytes' })]],
    [80, [point(10)]]
  ] as const) {
    db.prepare(
      `INSERT INTO quality_trend_snapshots(id,actor,sample_key,captured_at,window_start,window_end,trigger_kind,payload,availability)
      VALUES(?,?,?,?,?,?,'vault',?,'available')`
    ).run(uuidv7(), userId(), uuidv7(), at, at, at, JSON.stringify(payload))
  }
  const view = await runtime.readTrendsIn(opened(), userId(), { vaultId: root.vaultId, range: { from: 0, to: 1000 } })
  const points = view.series.find((item) => item.metric === 'sqlite_main_bytes')!.points
  expect(points.map((item) => item.measurement.value)).toEqual([4, null, 8, 9, 10])
  expect(points[1].breakBefore).toContain('missing')
  expect(points[2].breakBefore).toEqual(expect.arrayContaining(['missing', 'configuration_changed']))
  expect(points[3].breakBefore).toEqual(expect.arrayContaining(['configuration_changed', 'definition_changed', 'denominator_changed']))
  expect(points[4].breakBefore).toEqual(expect.arrayContaining(['missing', 'clock_reversed']))
  expect(points.map((item) => item.sequence)).toEqual([...points.map((item) => item.sequence)].sort((a, b) => a - b))
  const page = await runtime.readTrendsIn(opened(), userId(), { vaultId: root.vaultId, range: { from: 0, to: 1000 }, limit: 2 })
  expect(page.nextSequence).toBe(2)
  const next = await runtime.readTrendsIn(opened(), userId(), {
    vaultId: root.vaultId,
    range: { from: 0, to: 1000 },
    limit: 2,
    afterSequence: page.nextSequence!
  })
  expect(next.series[0].points[0].breakBefore).toContain('range_start')
})

it('keeps the public read boundary strict and cannot let renderer data issue actor or plan authority', async () => {
  const input = { vaultId: root.vaultId, range: { from: 1, to: 2 } }
  for (const extra of [{ actor: userId() }, { source: root, planId: uuidv7() }, { range: { from: 0, to: 367 * 86400000 } }, { limit: 201 }])
    expect(await runtime.readTrends({ ...input, ...extra })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
  expect(await runtime.readTrends({ ...input, vaultId: 'different-vault' })).toMatchObject({ ok: false, error: { code: 'WRONG_VAULT' } })
  await expect(runtime.readTrendsIn(opened(), 'foreign-actor', input)).rejects.toThrow('RESTRICTED')
  expect(await runtime.readTrends(input)).toMatchObject({ ok: true, data: { emptyReason: 'NOT_COLLECTED' } })
  expect(db.prepare('SELECT count(*) n FROM quality_trend_snapshots').get()).toEqual({ n: 0 })
})

it('bounds the full serialized read while preserving an advancing cursor for every actual snapshot', async () => {
  const metrics = TrendMetricSchema.options.map((metric) => ({
    metric,
    value: 1,
    state: 'known',
    unit: 'unit',
    denominator: 1,
    sampleCount: 1,
    reasonCode: null,
    definitionHash: 'a'.repeat(64),
    configurationHash: 'b'.repeat(64),
    dimension: 'all'
  }))
  for (let n = 0; n < 150; n++)
    db.prepare(
      `INSERT INTO quality_trend_snapshots(id,actor,sample_key,captured_at,window_start,window_end,trigger_kind,payload,availability)
    VALUES(?,?,?,?,?,?,'vault',?,'available')`
    ).run(uuidv7(), userId(), uuidv7(), n + 1, n + 1, n + 1, JSON.stringify(metrics))
  const seen = new Set<string>()
  let cursor: number | undefined
  do {
    const view = await runtime.readTrendsIn(opened(), userId(), {
      vaultId: root.vaultId,
      range: { from: 0, to: 1000 },
      limit: 200,
      afterSequence: cursor
    })
    const points = view.series.flatMap((item) => item.points)
    expect(points.length).toBeLessThanOrEqual(1000)
    expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThanOrEqual(1024 * 1024)
    for (const id of new Set(points.map((point) => point.snapshotId))) {
      expect(seen.has(id)).toBe(false)
      seen.add(id)
    }
    expect(view.nextSequence === null || view.nextSequence > (cursor ?? 0)).toBe(true)
    cursor = view.nextSequence ?? undefined
  } while (cursor !== undefined)
  expect(seen.size).toBe(150)
})

it('records an actual ledger estimate for its observation window and keeps unknown prices distinct from zero', async () => {
  runtime.captureVaultTrend(opened())
  const insertUsage = (cost: number | null) =>
    db
      .prepare(
        `INSERT INTO ai_usage(id,at,date,purpose,caller,model,cost)
    VALUES(?,?,'2026-11-09','test','job','controlled-no-provider',?)`
      )
      .run(uuidv7(), Date.now(), cost)
  insertUsage(0.012)
  await new Promise((resolve) => setTimeout(resolve, 3))
  runtime.captureVaultTrend(opened())
  let measured = (await read()).series.find((series) => series.metric === 'usage_estimated_usd')!.points.at(-1)!.measurement
  expect(measured).toMatchObject({ state: 'estimated', value: 0.012, sampleCount: 1, denominator: 1, unit: 'USD' })
  insertUsage(null)
  await new Promise((resolve) => setTimeout(resolve, 3))
  runtime.captureVaultTrend(opened())
  measured = (await read()).series.find((series) => series.metric === 'usage_estimated_usd')!.points.at(-1)!.measurement
  expect(measured).toMatchObject({ state: 'unknown', value: null, sampleCount: 1, reasonCode: 'COST_UNKNOWN' })
  expect((await read(true)).series.some((series) => series.metric === 'usage_estimated_usd')).toBe(false)
})
