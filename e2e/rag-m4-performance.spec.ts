import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import {
  appendFileSync,
  constants,
  copyFileSync,
  cpSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync
} from 'node:fs'
import { arch, cpus, platform, release, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { IntervalHistogram } from 'node:perf_hooks'
import type { Session } from 'node:inspector'
import { rm } from 'node:fs/promises'
import { closeHealthApplication } from './fixtures/knowledgeHealthApp'
import { healthEnvironment } from './fixtures/knowledgeHealthAssets'
import { launchRagApp } from './fixtures/ragApp'
import { percentile } from './fixtures/ragMetrics'
import { inspectHealthPerformance } from './fixtures/knowledgeHealthPerformanceRead'
import type { HealthPerformanceSeed } from './fixtures/knowledgeHealthPerformance'

const WARMUP_PASSES = 3
const SAMPLE_PASSES = 20
const IPC_P95_LIMIT_MS = 800
const MAIN_DELAY_LIMIT_MS = 100
const TICK_MS = 10

type Sample = Awaited<ReturnType<typeof search>>
type MeasuredSample = Sample & {
  pass: number
  warmup: boolean
  main: { count: number; maxMs: number; p99Ms: number }
}
type MonitorState = typeof globalThis & { m4PressureMonitor: IntervalHistogram; m4PressureProfile?: Session }

async function sha256(file: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

function validateFixture(source: string) {
  const marker = JSON.parse(readFileSync(join(source, 'performance-ownership.json'), 'utf8'))
  const receipt = JSON.parse(readFileSync(join(source, 'performance-sqlite.json'), 'utf8')) as {
    database: { filename: string; closed: boolean }
    seed: HealthPerformanceSeed
  }
  const dbFile = join(source, 'data', 'jiwei.db')
  if (
    marker.createdBy !== 'codex-t092-mkdtemp' ||
    marker.synthetic !== true ||
    marker.directory !== source ||
    receipt.database.closed !== true ||
    receipt.database.filename !== dbFile ||
    receipt.seed.producer !== 'health-performance-synthetic-metadata-v1' ||
    !lstatSync(dbFile).isFile() ||
    ['-wal', '-shm', '-journal'].some((suffix) => existsSync(dbFile + suffix))
  )
    throw new Error('M4_PRESSURE_REQUIRES_CLOSED_OWNED_SYNTHETIC_VAULT')
  expect(receipt.seed).toMatchObject({
    sourceCount: 10_000,
    activeSourceCount: 10_000,
    activeLogicalUnitCount: 100_000,
    inactiveLogicalUnitCount: 0,
    activeLexicalEntryCount: 100_000,
    activeVectorMemberCount: 0,
    hot: { unitCount: 10_000 }
  })
  return { seed: receipt.seed, dbFile }
}

function prepareClone(source: string, directory: string, dbFile: string, seed: HealthPerformanceSeed) {
  const data = join(directory, 'data'),
    clone = join(data, 'jiwei.db')
  mkdirSync(data)
  // macOS cp uses clonefile when the fixture and its disposable copy share
  // an APFS volume. Node's copyFileSync may copy all blocks on this host.
  if (process.platform === 'darwin') execFileSync('/bin/cp', ['-c', dbFile, clone])
  else copyFileSync(dbFile, clone, constants.COPYFILE_FICLONE)
  cpSync(join(source, 'data', 'assets'), join(data, 'assets'), { recursive: true, mode: constants.COPYFILE_FICLONE })
  writeFileSync(
    join(directory, 'jiwei-config.json'),
    JSON.stringify({ dataDir: data, vaults: [{ id: seed.vaultId, name: 'M4 synthetic', path: data }] })
  )

  const db = new Database(clone, { fileMustExist: true })
  try {
    expect(db.prepare('SELECT count(*) FROM providers').pluck().get()).toBe(0)
    const write = db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    db.transaction(() => {
      write.run('ai', JSON.stringify({ embedding: { mode: 'off', providerId: null, model: null } }))
      write.run('retrieval', JSON.stringify({ autoUpgrade: false, detailedTraces: false }))
    })()
  } finally {
    db.close()
  }
  return clone
}

function inspectClone(file: string, seed: HealthPerformanceSeed) {
  const db = new Database(file, { readonly: true, fileMustExist: true })
  try {
    const current = db.transaction(() => inspectHealthPerformance(db, seed.manifestId))()
    const searchFieldCount = db.prepare('SELECT count(*) FROM lexical_search_fields').pluck().get()
    expect(current).toMatchObject({
      sourceCount: seed.sourceCount,
      activeSourceCount: seed.activeSourceCount,
      activeLogicalUnitCount: seed.activeLogicalUnitCount,
      activeLexicalEntryCount: seed.activeLexicalEntryCount,
      activeVectorMemberCount: seed.activeVectorMemberCount,
      activeLogicalIdentityHash: seed.activeLogicalIdentityHash
    })
    expect(searchFieldCount).toBe(seed.activeLexicalEntryCount)
    return {
      ...current,
      searchFieldCount,
      activeQueue: db
        .prepare("SELECT kind,status,count(*) AS count FROM jobs WHERE status IN ('queued','running') GROUP BY kind,status")
        .all()
    }
  } finally {
    db.close()
  }
}

async function search(page: Page, scope: 'all' | 'hot-source', sourceId: string, index: number) {
  const prefix = 'Synthetic metadata paragraph ' + String(index).padStart(5, '0') + ' of 10000'
  const observed = await page.evaluate(
    async ({ scope, sourceId, query }) => {
      const start = performance.now()
      const hits = await window.jiwei.knowledge.search(
        query,
        scope === 'all' ? { type: 'all' } : { type: 'items', notes: [], sources: [sourceId] },
        8
      )
      return {
        ipcMs: performance.now() - start,
        hits: hits.map(({ parentId, parentType, text }) => ({ parentId, parentType, text }))
      }
    },
    { scope, sourceId, query: prefix }
  )
  const exactRank = observed.hits.findIndex((hit) => hit.parentType === 'source' && hit.parentId === sourceId && hit.text.includes(prefix))
  return { scope, query: prefix, ...observed, exactRank: exactRank < 0 ? null : exactRank + 1 }
}

async function startMainProfile(app: ElectronApplication) {
  await app.evaluate(async () => {
    const profile = new (process.getBuiltinModule('node:inspector').Session)()
    profile.connect()
    await new Promise<void>((ok, fail) => profile.post('Profiler.enable', (error) => (error ? fail(error) : ok())))
    await new Promise<void>((ok, fail) => profile.post('Profiler.start', (error) => (error ? fail(error) : ok())))
    ;(globalThis as MonitorState).m4PressureProfile = profile
  })
}

async function finishMainProfile(app: ElectronApplication) {
  return app.evaluate(async () => {
    const state = globalThis as MonitorState
    const profile = state.m4PressureProfile
    if (!profile) throw new Error('M4_PRESSURE_PROFILE_NOT_STARTED')
    try {
      return await new Promise((ok, fail) => profile.post('Profiler.stop', (error, result) => (error ? fail(error) : ok(result.profile))))
    } finally {
      profile.disconnect()
      delete state.m4PressureProfile
    }
  })
}

async function cancelActiveBackupAndRetry(app: ElectronApplication, page: Page, directory: string) {
  const stageRoot = join(directory, 'data', 'backups', 'snapshots')
  const pending = page.evaluate(() =>
    window.jiwei.backups.create(false).then(
      () => 'done' as const,
      () => 'rejected' as const
    )
  )
  let activePid: number | null = null
  try {
    await expect
      .poll(
        async () => {
          activePid = await app.evaluate(
            ({ app }) =>
              app.getAppMetrics().find(({ name, serviceName }) => name === 'jiwei-backup-storage' || serviceName === 'jiwei-backup-storage')
                ?.pid ?? null
          )
          return activePid
        },
        { timeout: 30_000 }
      )
      .not.toBeNull()
    await page.evaluate(() => window.jiwei.backups.cancel())
    expect(await pending).toBe('rejected')
    expect(await page.evaluate(() => window.jiwei.backups.status().then(({ progress }) => progress.state))).toBe('canceled')
    expect(await app.evaluate(({ app }, pid) => app.getAppMetrics().some((metric) => metric.pid === pid), activePid)).toBe(false)
    expect(readdirSync(stageRoot).some((name) => name.endsWith('.partial'))).toBe(false)
  } finally {
    await page.evaluate(() => window.jiwei.backups.cancel()).catch(() => {})
    await pending
  }
  const retry = await page.evaluate(() => window.jiwei.backups.create(false))
  expect(retry).toMatchObject({ format: 'snapshot', kind: 'manual' })
  expect((await page.evaluate(() => window.jiwei.backups.list())).some(({ name }) => name === retry.name)).toBe(true)
  return { canceledWorkerPid: activePid, retry }
}

test.skip(!process.env.JIWEI_RAG_M4_FIXTURE, 'Requires the closed T092 synthetic vault and an isolated compiled app')
// Playwright requires destructuring the first argument.
// eslint-disable-next-line no-empty-pattern
test('M4 native knowledge search meets the 10,000-source / 100,000-slice IPC and Main-loop budgets', async ({}, info) => {
  test.setTimeout(2_400_000)
  if (!process.env.JIWEI_RAG_APP_ROOT) throw new Error('M4_PRESSURE_REQUIRES_ISOLATED_BUILD')
  const fixture = realpathSync(resolve(process.env.JIWEI_RAG_M4_FIXTURE!)),
    appRoot = realpathSync(resolve(process.env.JIWEI_RAG_APP_ROOT)),
    diagnostic = process.env.JIWEI_RAG_M4_DIAGNOSTIC === '1',
    profile = process.env.JIWEI_RAG_M4_PROFILE === '1',
    afterStartupBackup = process.env.JIWEI_RAG_M4_AFTER_STARTUP_BACKUP === '1',
    checkBackupCancellation = process.env.JIWEI_RAG_M4_BACKUP_CANCEL === '1',
    { seed, dbFile } = validateFixture(fixture)
  if ((profile || afterStartupBackup) && !diagnostic) throw new Error('M4_PRESSURE_OPTIONS_REQUIRE_DIAGNOSTIC_MODE')
  if (checkBackupCancellation && !afterStartupBackup) throw new Error('M4_BACKUP_CANCEL_REQUIRES_COMPLETED_STARTUP_BACKUP')

  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'rag-m4-pressure-'))),
    mainBuild = join(appRoot, 'out/main/index.js'),
    samples: MeasuredSample[] = [],
    warmups = diagnostic ? 1 : WARMUP_PASSES,
    passes = diagnostic ? 1 : SAMPLE_PASSES,
    observation: Record<string, unknown> = {
      diagnostic,
      profile,
      afterStartupBackup,
      checkBackupCancellation,
      sourceFixture: fixture,
      appRoot,
      directory,
      seed,
      budgets: { ipcP95Ms: IPC_P95_LIMIT_MS, mainMaxMs: MAIN_DELAY_LIMIT_MS },
      environment: { platform: platform(), release: release(), arch: arch(), cpu: cpus()[0]?.model, cores: cpus().length },
      requestedWarmupsPerScope: warmups,
      requestedSamplesPerScope: passes,
      mainTimerResolutionMs: TICK_MS,
      samples
    }

  let app: ElectronApplication | undefined
  let attemptedLaunch = false
  let testError: unknown
  let closeError: unknown
  try {
    observation.mainBuildSha256 = await sha256(mainBuild)
    observation.fixtureDatabaseSha256 = await sha256(dbFile)
    const clone = prepareClone(fixture, directory, dbFile, seed)
    attemptedLaunch = true
    app = await launchRagApp(directory, '', {
      environment: {
        ...healthEnvironment(directory, { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, LANG: process.env.LANG }),
        JIWEI_MEMORY_DELAY_MS: '3600000'
      },
      denyExternalNetworkUntilRouted: true,
      reuseRetainedModelCache: true
    })
    observation.runtime = await app.evaluate(({ app }) => ({
      pid: process.pid,
      versions: process.versions,
      userData: app.getPath('userData')
    }))
    expect(observation.runtime).toMatchObject({ userData: directory })
    const page = await app.firstWindow()
    await page.waitForSelector('nav')
    const settings = await page.evaluate(() => window.jiwei.settings.get())
    expect(settings.ai.embedding.mode).toBe('off')
    expect(settings.retrieval.detailedTraces).toBe(false)
    await app.evaluate((_electron, resolution) => {
      const monitor = process.getBuiltinModule('node:perf_hooks').monitorEventLoopDelay({ resolution })
      monitor.enable()
      ;(globalThis as MonitorState).m4PressureMonitor = monitor
    }, TICK_MS)
    if (afterStartupBackup) {
      // Wait for the app's actual scheduled backup on the disposable vault.
      // The formal path keeps its normal startup and background workload.
      if (profile) await startMainProfile(app)
      let sawBackupWorker = false
      await expect
        .poll(
          async () => {
            if (!sawBackupWorker)
              sawBackupWorker = await app!.evaluate(({ app }) =>
                app
                  .getAppMetrics()
                  .some(({ name, serviceName }) => name === 'jiwei-backup-storage' || serviceName === 'jiwei-backup-storage')
              )
            return page.evaluate(async () =>
              (await window.jiwei.backups.list()).some((item) => item.kind === 'auto' && item.format === 'snapshot')
            )
          },
          { timeout: 180_000 }
        )
        .toBe(true)
      observation.startupBackup = await page.evaluate(async () => {
        const { localAt, progress } = await window.jiwei.backups.status()
        return { localAt, state: progress.state }
      })
      expect(observation.startupBackup).toMatchObject({ localAt: expect.any(Number), state: 'done' })
      observation.backupWorkerSeen = sawBackupWorker
      observation.startupBackupMain = await app.evaluate(() => {
        const monitor = (globalThis as MonitorState).m4PressureMonitor
        return { count: monitor.count, maxMs: monitor.max / 1_000_000, p99Ms: monitor.percentile(99) / 1_000_000 }
      })
      if (profile) writeFileSync(info.outputPath('main-startup-backup.cpuprofile'), JSON.stringify(await finishMainProfile(app)))
      console.log(JSON.stringify({ phase: 'startup-backup', workerSeen: sawBackupWorker, main: observation.startupBackupMain }))
    }
    observation.before = inspectClone(clone, seed)
    console.log(JSON.stringify({ phase: 'ready', runtime: observation.runtime, corpus: observation.before }))
    const sourceId = seed.hot.ref.entityId
    for (let pass = 0; pass < warmups + passes; pass++) {
      const scopes = pass % 2 === 0 ? (['all', 'hot-source'] as const) : (['hot-source', 'all'] as const)
      for (const scope of scopes) {
        const coldProfile = pass === 0 && scope === 'all'
        const collectProfile = profile && (coldProfile || pass === warmups)
        if (collectProfile) await startMainProfile(app)
        await app.evaluate(async () => {
          const monitor = (globalThis as MonitorState).m4PressureMonitor
          monitor.reset()
          await new Promise<void>((done) => setTimeout(done, 30))
        })
        console.log(JSON.stringify({ phase: 'search', scope, pass, warmup: pass < warmups }))
        const observed = await search(page, scope, sourceId, 9_000 + pass * 31),
          main = await app.evaluate(async () => {
            await new Promise<void>((done) => setTimeout(done, 30))
            const monitor = (globalThis as MonitorState).m4PressureMonitor
            return { count: monitor.count, maxMs: monitor.max / 1_000_000, p99Ms: monitor.percentile(99) / 1_000_000 }
          }),
          sample = { ...observed, main, pass, warmup: pass < warmups }
        samples.push(sample)
        const progress = { scope, pass, warmup: sample.warmup, ipcMs: sample.ipcMs, main, exactRank: sample.exactRank }
        appendFileSync(info.outputPath('progress.jsonl'), JSON.stringify(progress) + '\n')
        console.log(JSON.stringify(progress))
        if (collectProfile)
          writeFileSync(
            info.outputPath((coldProfile ? 'main-cold-' : 'main-') + scope + '.cpuprofile'),
            JSON.stringify(await finishMainProfile(app))
          )
        expect(main.count).toBeGreaterThan(1)
        expect(observed.exactRank, observed.query).not.toBeNull()
        expect(observed.hits.every((hit) => hit.parentType === 'source' && hit.parentId.startsWith(seed.sourcePrefix))).toBe(true)
        if (scope === 'hot-source')
          expect(observed.hits.every((hit) => hit.parentType === 'source' && hit.parentId === sourceId)).toBe(true)
      }
    }
    await app.evaluate(() => (globalThis as MonitorState).m4PressureMonitor.disable())
    if (checkBackupCancellation) observation.backupCancellation = await cancelActiveBackupAndRetry(app, page, directory)
    observation.after = inspectClone(clone, seed)
    observation.finalFixtureDatabaseSha256 = await sha256(dbFile)
    expect(observation.finalFixtureDatabaseSha256).toBe(observation.fixtureDatabaseSha256)
    const selected = samples.filter((sample) => !sample.warmup),
      scoped = Object.fromEntries(
        (['all', 'hot-source'] as const).map((scope) => {
          const entries = selected.filter((sample) => sample.scope === scope)
          return [
            scope,
            {
              count: entries.length,
              ipcP95Ms: diagnostic
                ? null
                : percentile(
                    entries.map((sample) => sample.ipcMs),
                    0.95
                  )
            }
          ]
        })
      ),
      mainMaxMs = Math.max(...samples.map((sample) => sample.main.maxMs)),
      meetsBudgets =
        Object.values(scoped).every((row) => row.ipcP95Ms !== null && row.ipcP95Ms <= IPC_P95_LIMIT_MS) && mainMaxMs <= MAIN_DELAY_LIMIT_MS
    observation.metrics = {
      ipcP95Ms: diagnostic
        ? null
        : percentile(
            selected.map((sample) => sample.ipcMs),
            0.95
          ),
      scoped,
      mainMaxMs,
      meetsBudgets,
      acceptance: diagnostic ? 'diagnostic_only' : meetsBudgets ? 'passed' : 'failed'
    }
    console.log(JSON.stringify(observation.metrics))
    if (!diagnostic) {
      for (const [scope, metrics] of Object.entries(scoped)) {
        expect.soft(metrics.count, scope).toBe(SAMPLE_PASSES)
        expect.soft(metrics.ipcP95Ms, scope).toBeLessThanOrEqual(IPC_P95_LIMIT_MS)
      }
      expect(mainMaxMs).toBeLessThanOrEqual(MAIN_DELAY_LIMIT_MS)
    }
  } catch (error) {
    testError = error
    observation.error = error instanceof Error ? error.message : String(error)
  } finally {
    if (app) {
      const child = app.process()
      try {
        await closeHealthApplication(app)
      } catch (error) {
        closeError = error
      }
      observation.terminal = { pid: child.pid, exitCode: child.exitCode, signalCode: child.signalCode }
      const log = join(directory, 'logs/main.log')
      if (existsSync(log)) copyFileSync(log, info.outputPath('electron-main.log'))
      if (child.exitCode !== null || child.signalCode !== null) await rm(directory, { recursive: true, force: true })
    } else if (!attemptedLaunch) await rm(directory, { recursive: true, force: true })
    const report = info.outputPath('pressure.json')
    writeFileSync(report, JSON.stringify(observation, null, 2))
    await info.attach('pressure', { path: report, contentType: 'application/json' })
  }
  if (closeError && testError) throw new AggregateError([testError, closeError], 'M4 pressure and Electron shutdown both failed')
  if (closeError) throw closeError
  if (testError) throw testError
  expect(observation.terminal).toMatchObject({ exitCode: 0, signalCode: null })
})
