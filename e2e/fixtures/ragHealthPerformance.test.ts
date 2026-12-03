import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { createReadStream, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { arch, cpus, platform, release, tmpdir, totalmem } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { v7 as uuidv7 } from 'uuid'

const fixture = vi.hoisted(() => ({ directory: '', preserve: false, reuse: false, report: null as Record<string, unknown> | null }))
vi.mock('electron', () => ({
  app: {
    getPath: () => fixture.directory,
    getAppPath: () => process.cwd(),
    getVersion: () => '0.14.22',
    getLocale: () => 'en-US',
    isPackaged: false,
    once() {},
    on() {}
  },
  ipcMain: { on() {}, handle() {} },
  BrowserWindow: { getAllWindows: () => [] }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))

const vaultId = 'health-performance-fixture-vault'
let database: typeof import('../../src/main/db'), connection: Database.Database
beforeEach(async ({ task }) => {
  vi.resetModules()
  fixture.reuse = task.name.startsWith('remeasures the owned') && !!process.env.JIWEI_HEALTH_PERFORMANCE_REUSE_DIRECTORY
  fixture.preserve = fixture.reuse || (task.name.startsWith('prepares the owned') && !!process.env.JIWEI_HEALTH_PERFORMANCE_PREPARE_OUTPUT)
  fixture.report = null
  if (fixture.reuse) {
    fixture.directory = realpathSync(resolve(process.env.JIWEI_HEALTH_PERFORMANCE_REUSE_DIRECTORY!))
    const ownership = JSON.parse(readFileSync(join(fixture.directory, 'performance-ownership.json'), 'utf8')),
      previous = JSON.parse(readFileSync(join(fixture.directory, 'performance-sqlite.json'), 'utf8')),
      config = JSON.parse(readFileSync(join(fixture.directory, 'jiwei-config.json'), 'utf8'))
    if (
      ownership.createdBy !== 'codex-t092-mkdtemp' ||
      ownership.synthetic !== true ||
      ownership.directory !== fixture.directory ||
      previous.database?.closed !== true ||
      previous.seed?.producer !== 'health-performance-synthetic-metadata-v1' ||
      config.dataDir !== join(fixture.directory, 'data') ||
      config.vaults?.[0]?.id !== vaultId
    )
      throw new Error('PERFORMANCE_REUSE_REQUIRES_CLOSED_OWNED_SYNTHETIC_VAULT')
    database = await import('../../src/main/db')
    await database.openDatabase()
    connection = database.getSqlite()
    return
  }
  const output = fixture.preserve ? resolve(process.env.JIWEI_HEALTH_PERFORMANCE_PREPARE_OUTPUT!) : tmpdir()
  if (fixture.preserve) {
    const offset = relative(realpathSync(process.cwd()), output)
    if (!offset || (!offset.startsWith('..') && !isAbsolute(offset))) throw new Error('PERFORMANCE_OUTPUT_MUST_BE_EXTERNAL')
    mkdirSync(output, { recursive: true })
  }
  fixture.directory = mkdtempSync(join(output, 'rag-health-performance-'))
  writeFileSync(
    join(fixture.directory, 'performance-ownership.json'),
    JSON.stringify({
      schemaVersion: 1,
      ownershipId: uuidv7(),
      createdBy: 'codex-t092-mkdtemp',
      synthetic: true,
      directory: realpathSync(fixture.directory)
    }) + '\n',
    { flag: 'wx', mode: 0o600 }
  )
  const vault = join(fixture.directory, 'data')
  mkdirSync(vault)
  writeFileSync(
    join(fixture.directory, 'jiwei-config.json'),
    JSON.stringify({ dataDir: vault, vaults: [{ id: vaultId, name: 'Synthetic metadata performance', path: vault }] })
  )
  database = await import('../../src/main/db')
  await database.openDatabase()
  connection = database.getSqlite()
})
afterEach(async () => {
  vi.restoreAllMocks()
  database?.closeDatabase()
  if (!fixture.preserve) rmSync(fixture.directory, { recursive: true, force: true })
  else if (fixture.report) {
    const filename = join(fixture.directory, 'data', 'jiwei.db'),
      hash = createHash('sha256'),
      receipt = join(fixture.directory, fixture.reuse ? 'performance-sqlite-reuse.json' : 'performance-sqlite.json')
    for await (const part of createReadStream(filename)) hash.update(part)
    writeFileSync(
      receipt,
      JSON.stringify(
        {
          ...fixture.report,
          database: { filename, bytes: statSync(filename).size, sha256: hash.digest('hex'), closed: true },
          nativeAcceptance: false,
          cleanup: 'retained_once_for_root_native_reuse'
        },
        null,
        2
      ) + '\n',
      { mode: 0o600 }
    )
    console.info(
      'HEALTH_PERFORMANCE_PREPARED ' +
        JSON.stringify({
          directory: fixture.directory,
          receipt,
          bytes: statSync(filename).size
        })
    )
  }
})

it.runIf(!!process.env.JIWEI_HEALTH_PERFORMANCE_PREPARE_OUTPUT)(
  'prepares the owned 10k-source 100k-active-unit corpus and measures actual Main metadata owners without Electron',
  async () => {
    const { seedHealthPerformance, HEALTH_PERFORMANCE_DIMENSIONS } = await import('./knowledgeHealthPerformance'),
      seed = await seedHealthPerformance(connection.name, vaultId, HEALTH_PERFORMANCE_DIMENSIONS),
      { listSources, summary } = await import('../../src/main/services/knowledgeHealth/summary'),
      { unitMap } = await import('../../src/main/services/knowledgeHealth/parsingService'),
      scope = { type: 'current' as const }
    fixture.report = {
      schemaVersion: 1,
      stage: 'sqlite-preflight-not-native-p95-acceptance',
      collectedAt: new Date().toISOString(),
      directory: fixture.directory,
      seed,
      environment: {
        platform: platform(),
        release: release(),
        arch: arch(),
        cpu: cpus()[0]?.model,
        cores: cpus().length,
        totalMemoryBytes: totalmem(),
        node: process.versions.node,
        rssBytes: process.memoryUsage().rss
      },
      metrics: {}
    }
    ;(await import('../../src/main/services/device')).userId()
    const timings: Record<string, number[]> = {},
      initialUnitsAt = performance.now(),
      firstUnits = await unitMap({ ref: seed.hot.ref, revisionId: seed.hot.revisionId, pageSize: 50 })
    timings['units-cold-first-page'] = [performance.now() - initialUnitsAt]
    console.info(
      'HEALTH_PERFORMANCE_SQLITE_SAMPLE ' +
        JSON.stringify({ name: 'units-cold-first-page', sample: 0, ms: timings['units-cold-first-page'][0] })
    )
    if (!firstUnits.ok || !firstUnits.data.units.nextCursor) throw new Error('PERFORMANCE_REAL_UNIT_PAGES_REQUIRED')
    const operations: Record<string, () => Promise<unknown>> = {
      'sources-first-page': async () => {
        const value = await listSources({ scope, filters: {}, pageSize: 50 })
        expect(value).toMatchObject({ ok: true, data: { total: { value: 10_000 } } })
        if (!value.ok || value.data.items.length !== 50) throw new Error('PERFORMANCE_SOURCE_PAGE_MISMATCH')
      },
      summary: async () => {
        expect(await summary({ scope, filters: {} })).toMatchObject({
          ok: true,
          data: {
            vaults: [
              { sourceCounts: expect.arrayContaining([{ status: 'unknown', count: { state: 'known', value: 10_000, unit: 'source' } }]) }
            ]
          }
        })
      },
      'sources-search-filter': async () => {
        const value = await listSources({ scope, filters: { search: 'PERF bucket 01' }, pageSize: 50 })
        expect(value).toMatchObject({ ok: true, data: { total: { value: 1000 } } })
        if (!value.ok || value.data.items.length !== 50 || value.data.items.some((item) => !item.title?.includes('PERF bucket 01')))
          throw new Error('PERFORMANCE_FILTER_MISMATCH')
      },
      'units-first-page': async () => {
        const value = await unitMap({ ref: seed.hot.ref, revisionId: seed.hot.revisionId, pageSize: 50 })
        if (!value.ok || value.data.units.items.length !== 50 || value.data.units.total.value !== 10_000)
          throw new Error('PERFORMANCE_UNIT_PAGE_MISMATCH')
      },
      'units-second-page': async () => {
        const value = await unitMap({
          ref: seed.hot.ref,
          revisionId: seed.hot.revisionId,
          pageSize: 50,
          cursor: firstUnits.data.units.nextCursor!
        })
        if (
          !value.ok ||
          value.data.units.items.length !== 50 ||
          value.data.units.items.some((unit) => firstUnits.data.units.items.some((first) => first.unitId === unit.unitId))
        )
          throw new Error('PERFORMANCE_UNIT_PAGINATION_MISMATCH')
      }
    }
    for (const [name, operation] of Object.entries(operations)) {
      timings[name] = []
      for (let sample = 0; sample < 3; sample++) {
        const at = performance.now()
        await operation()
        const ms = performance.now() - at
        timings[name].push(ms)
        console.info('HEALTH_PERFORMANCE_SQLITE_SAMPLE ' + JSON.stringify({ name, sample, ms }))
        if (ms > 20_000) break
      }
    }
    const metrics = Object.fromEntries(
      Object.entries(timings).map(([name, samplesMs]) => {
        const sorted = [...samplesMs].sort((a, b) => a - b)
        return [
          name,
          {
            samplesMs,
            sampleCount: samplesMs.length,
            p50Ms: sorted[Math.ceil(sorted.length * 0.5) - 1],
            p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1]
          }
        ]
      })
    )
    fixture.report = {
      schemaVersion: 1,
      stage: 'sqlite-preflight-not-native-p95-acceptance',
      collectedAt: new Date().toISOString(),
      directory: fixture.directory,
      seed,
      environment: {
        platform: platform(),
        release: release(),
        arch: arch(),
        cpu: cpus()[0]?.model,
        cores: cpus().length,
        totalMemoryBytes: totalmem(),
        node: process.versions.node,
        sqlite: process.versions.sqlite,
        rssBytes: process.memoryUsage().rss
      },
      metrics
    }
    expect(seed.activeLogicalUnitCount).toBe(100_000)
  },
  1800000
)

it.runIf(!!process.env.JIWEI_HEALTH_PERFORMANCE_REUSE_DIRECTORY)(
  'remeasures the owned closed full-scale corpus without creating a second copy',
  async () => {
    const previous = JSON.parse(readFileSync(join(fixture.directory, 'performance-sqlite.json'), 'utf8')),
      { inspectHealthPerformance } = await import('./knowledgeHealthPerformance'),
      { listSources, summary } = await import('../../src/main/services/knowledgeHealth/summary'),
      { listIssues } = await import('../../src/main/services/knowledgeHealth/issues'),
      { healthContext } = await import('../../src/main/services/knowledgeHealth/healthContext'),
      { selectedHealthRowsIn, stateStampIn } = await import('../../src/main/services/knowledgeHealth/readModels')
    ;(await import('../../src/main/services/device')).userId()
    expect(inspectHealthPerformance(connection, previous.seed.manifestId)).toMatchObject({
      sourceCount: 10_000,
      activeSourceCount: 10_000,
      activeLogicalUnitCount: 100_000,
      inactiveLogicalUnitCount: 0,
      activeProjectionCount: 0,
      activeVectorMemberCount: 0
    })
    const before = connection.prepare('SELECT total_changes() n').get(),
      prepare = connection.prepare.bind(connection),
      costs = new Map<string, { prepares: number; prepareMs: number; executions: number; executionMs: number }>(),
      prepareSpy = vi.spyOn(connection, 'prepare').mockImplementation((sql) => {
        const entry = costs.get(sql) ?? { prepares: 0, prepareMs: 0, executions: 0, executionMs: 0 },
          at = performance.now(),
          statement = prepare(sql)
        entry.prepares++
        entry.prepareMs += performance.now() - at
        costs.set(sql, entry)
        return new Proxy(statement, {
          get(target, property) {
            const value = Reflect.get(target, property, target)
            if (typeof value !== 'function') return value
            if (!['all', 'get', 'run'].includes(String(property))) return value.bind(target)
            return (...args: unknown[]) => {
              const at = performance.now()
              try {
                return Reflect.apply(value, target, args)
              } finally {
                entry.executions++
                entry.executionMs += performance.now() - at
              }
            }
          }
        })
      }),
      phaseTimings: Record<string, number> = {},
      sourceRead = async () => {
        const result = await listSources({ scope: { type: 'current' }, filters: {}, pageSize: 50 })
        expect(result).toMatchObject({ ok: true, data: { total: { state: 'known', value: 10_000 } } })
        if (!result.ok || result.data.items.length !== 50) throw new Error('PERFORMANCE_REAL_SOURCE_PAGE_REQUIRED')
      },
      summaryRead = async () => {
        const result = await summary({ scope: { type: 'current' }, filters: {} })
        expect(result).toMatchObject({
          ok: true,
          data: {
            vaults: [
              { sourceCounts: expect.arrayContaining([{ status: 'unknown', count: { state: 'known', value: 10_000, unit: 'source' } }]) }
            ]
          }
        })
      },
      issuesRead = async () => {
        const result = await listIssues({ scope: { type: 'current' }, filters: {}, pageSize: 50 })
        expect(result).toMatchObject({ ok: true, data: { items: [], total: { state: 'unknown', value: null } } })
      },
      phases: Record<string, () => unknown> = {
        metadata: () => healthContext().access.listMetadata(),
        rows: () => selectedHealthRowsIn(healthContext(), {}),
        stamp: () => stateStampIn(healthContext()),
        sources: sourceRead,
        summary: summaryRead,
        issues: issuesRead,
        'overview-three-owners': () => Promise.all([summaryRead(), sourceRead(), issuesRead()])
      }
    for (const [name, run] of Object.entries(phases)) {
      const at = performance.now()
      await run()
      phaseTimings[name] = performance.now() - at
      console.info('HEALTH_PERFORMANCE_REUSE_PHASE ' + JSON.stringify({ name, ms: phaseTimings[name] }))
    }
    prepareSpy.mockRestore()
    expect(connection.prepare('SELECT total_changes() n').get()).toEqual(before)
    fixture.report = {
      schemaVersion: 1,
      stage: 'instrumented-sqlite-owner-profile-not-native-acceptance',
      collectedAt: new Date().toISOString(),
      directory: fixture.directory,
      seed: previous.seed,
      environment: {
        platform: platform(),
        release: release(),
        arch: arch(),
        cpu: cpus()[0]?.model,
        cores: cpus().length,
        totalMemoryBytes: totalmem()
      },
      phaseTimings,
      queries: [...costs].map(([sql, cost]) => ({ sql, ...cost })).sort((a, b) => b.prepareMs + b.executionMs - a.prepareMs - a.executionMs)
    }
    for (const name of ['sources', 'summary', 'issues', 'overview-three-owners'])
      expect(phaseTimings[name], name + ' metadata owner exceeds 2 seconds').toBeLessThanOrEqual(2_000)
  },
  180_000
)

it('seeds actual active logical rows and lexical members rather than counts or retained inactive history', async () => {
  const producer = await import('./knowledgeHealthPerformance').catch(() => null)
  expect(producer?.seedHealthPerformance, 'the scale test must use a real immutable metadata producer').toBeTypeOf('function')
  const receipt = await producer!.seedHealthPerformance(connection.name, vaultId, {
    sourceCount: 3,
    logicalUnitCount: 12,
    hotUnitCount: 6
  })
  expect(receipt).toMatchObject({
    synthetic: true,
    sourceCount: 3,
    activeSourceCount: 3,
    activeLogicalUnitCount: 12,
    inactiveLogicalUnitCount: 0,
    activeLexicalEntryCount: 12,
    activeProjectionCount: 0,
    activeVectorMemberCount: 0,
    hot: { unitCount: 6 }
  })
  const { listSources, summary } = await import('../../src/main/services/knowledgeHealth/summary'),
    { unitMap } = await import('../../src/main/services/knowledgeHealth/parsingService')
  ;(await import('../../src/main/services/device')).userId()
  const before = connection.prepare('SELECT total_changes() n').get(),
    input = { scope: { type: 'current' as const }, filters: {}, pageSize: 1 },
    first = await listSources(input)
  expect(first).toMatchObject({ ok: true, data: { items: [expect.anything()], total: { state: 'known', value: 3 } } })
  if (!first.ok || !first.data.nextCursor) throw new Error('GENUINE_SOURCE_PAGINATION_REQUIRED')
  const next = await listSources({ ...input, cursor: first.data.nextCursor })
  expect(next).toMatchObject({ ok: true, data: { items: [expect.anything()], total: { value: 3 } } })
  if (!next.ok) throw new Error('GENUINE_SOURCE_PAGE_REQUIRED')
  expect(next.data.items[0].ref).not.toEqual(first.data.items[0].ref)
  expect(await summary({ scope: input.scope, filters: input.filters })).toMatchObject({
    ok: true,
    data: {
      vaults: [{ sourceCounts: expect.arrayContaining([{ status: 'unknown', count: { state: 'known', value: 3, unit: 'source' } }]) }]
    }
  })
  const units = await unitMap({ ref: receipt.hot.ref, revisionId: receipt.hot.revisionId, pageSize: 2 })
  expect(units).toMatchObject({ ok: true, data: { units: { items: [expect.anything(), expect.anything()], total: { value: 6 } } } })
  if (!units.ok || !units.data.units.nextCursor) throw new Error('GENUINE_UNIT_PAGINATION_REQUIRED')
  const more = await unitMap({ ref: receipt.hot.ref, revisionId: receipt.hot.revisionId, pageSize: 2, cursor: units.data.units.nextCursor })
  expect(more).toMatchObject({ ok: true, data: { units: { items: [expect.anything(), expect.anything()], total: { value: 6 } } } })
  if (!more.ok) throw new Error('GENUINE_UNIT_PAGE_REQUIRED')
  expect(new Set([...units.data.units.items, ...more.data.units.items].map((unit) => unit.unitId)).size).toBe(4)
  expect(connection.prepare('SELECT total_changes() n').get()).toEqual(before)
})
