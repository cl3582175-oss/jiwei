import { test, expect, type Page } from '@playwright/test'
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { createReadStream, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { arch, cpus, platform, release, totalmem } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { isolatedElectron } from './fixtures/isolateElectron'
import { healthEnvironment } from './fixtures/knowledgeHealthAssets'
import { defaultHealthLocationPrefs } from '../src/shared/knowledgeHealth'
import type { HealthPerformanceSeed } from './fixtures/knowledgeHealthPerformance'
import type { inspectHealthPerformanceFile } from './fixtures/knowledgeHealthPerformanceRead'

const WARMUP = 3,
  SAMPLES = 20,
  LIMIT_MS = 2_000
type UiReady = { total: number; rows: number; search?: string; firstKey?: string; differentFirstKey?: string; status?: string }
type UiTiming = { ms: number; sourceRows: number; documentElements: number }

function metric(samplesMs: number[]) {
  const sorted = [...samplesMs].sort((a, b) => a - b)
  return {
    samplesMs,
    sampleCount: sorted.length,
    p50Ms: sorted[Math.ceil(sorted.length * 0.5) - 1],
    p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1],
    minMs: sorted[0],
    maxMs: sorted.at(-1)
  }
}

/** Actual renderer input to the first frame containing all three real query results.
 * A changed first identity/total prevents old results from satisfying readiness. */
async function measureUi(page: Page, eventName: 'pointerdown' | 'input' | 'change', desired: UiReady, action: () => Promise<unknown>) {
  await page.evaluate(
    ({ eventName, desired }) => {
      const state = window as typeof window & { healthPerformance?: Promise<UiTiming> }
      state.healthPerformance = new Promise((resolve, reject) => {
        const start = () => {
          document.removeEventListener(eventName, start, true)
          const at = performance.now(),
            frame = () => {
              const overview = document.querySelector('[data-testid="health-overview"]'),
                rows = [...(overview?.querySelectorAll('[data-testid="health-source-list"] [data-source-key]') ?? [])],
                firstKey = rows[0]?.getAttribute('data-source-key'),
                ready =
                  overview &&
                  overview.querySelector('[data-health-card="total"] .tabular-nums')?.textContent === String(desired.total) &&
                  rows.length === desired.rows &&
                  !overview.querySelector('[data-slot="spinner"]') &&
                  !overview.querySelector('[role="alert"]') &&
                  (!desired.search || rows.every((row) => row.textContent?.includes(desired.search!))) &&
                  (!desired.firstKey || firstKey === desired.firstKey) &&
                  (!desired.differentFirstKey || firstKey !== desired.differentFirstKey) &&
                  (desired.status === undefined || document.querySelector<HTMLSelectElement>('#health-status')?.value === desired.status)
              if (ready)
                resolve({ ms: performance.now() - at, sourceRows: rows.length, documentElements: document.querySelectorAll('*').length })
              else if (performance.now() - at > 30_000) reject(new Error('PERFORMANCE_ACTUAL_OVERVIEW_NOT_READY'))
              else requestAnimationFrame(frame)
            }
          requestAnimationFrame(frame)
        }
        document.addEventListener(eventName, start, true)
      })
    },
    { eventName, desired }
  )
  await action()
  return page.evaluate(() => (window as typeof window & { healthPerformance: Promise<UiTiming> }).healthPerformance)
}

async function sha256(filename: string) {
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(filename)) hash.update(bytes)
  return hash.digest('hex')
}

test.skip(!process.env.JIWEI_HEALTH_PERFORMANCE_DIRECTORY, 'Requires the explicitly prepared owned 10k-source/100k-active-unit vault')
test('native health first screen, search, filters and pagination stay bounded at 10k sources and 100k active logical units', async () => {
  test.setTimeout(900_000)
  const directory = realpathSync(resolve(process.env.JIWEI_HEALTH_PERFORMANCE_DIRECTORY!)),
    offset = relative(realpathSync(process.cwd()), directory),
    ownership = JSON.parse(readFileSync(join(directory, 'performance-ownership.json'), 'utf8')),
    prepared = JSON.parse(readFileSync(join(directory, 'performance-sqlite.json'), 'utf8')) as {
      seed: HealthPerformanceSeed
      database: { filename: string; closed: boolean; sha256: string }
    },
    config = JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8')),
    seed = prepared.seed,
    dbPath = join(directory, 'data', 'jiwei.db')
  if (
    !offset ||
    (!offset.startsWith('..') && !isAbsolute(offset)) ||
    ownership.createdBy !== 'codex-t092-mkdtemp' ||
    ownership.synthetic !== true ||
    ownership.directory !== directory ||
    prepared.database.closed !== true ||
    prepared.database.filename !== dbPath ||
    seed.producer !== 'health-performance-synthetic-metadata-v1' ||
    config.dataDir !== join(directory, 'data') ||
    config.vaults?.[0]?.id !== seed.vaultId
  )
    throw new Error('PERFORMANCE_REQUIRES_CLOSED_OWNED_SYNTHETIC_VAULT')
  expect(seed).toMatchObject({
    sourceCount: 10_000,
    activeLogicalUnitCount: 100_000,
    inactiveLogicalUnitCount: 0,
    hot: { unitCount: 10_000 }
  })
  const helper = join(directory, 'performance-read.cjs'),
    mainBuild = resolve('out/main/index.js'),
    application = { mainSha256: await sha256(mainBuild), initialDatabaseSha256: await sha256(dbPath) },
    samples: Record<string, number[]> = {},
    uiDom: UiTiming[] = [],
    rendererErrors: string[] = []
  await build({
    entryPoints: ['e2e/fixtures/knowledgeHealthPerformanceRead.ts'],
    outfile: helper,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(resolve('package.json'))});` }
  })
  const app = await isolatedElectron.launch({
    args: ['.', `--user-data-dir=${directory}`],
    env: { ...healthEnvironment(directory), JIWEI_MEMORY_DELAY_MS: '3600000' }
  })
  let passed = false,
    cpuProfile: unknown = null,
    environment: Record<string, unknown> = {},
    before: ReturnType<typeof inspectHealthPerformanceFile> | undefined,
    after: ReturnType<typeof inspectHealthPerformanceFile> | undefined,
    parsingDom: Record<string, unknown> | undefined,
    coldOverview: UiTiming | undefined
  const inspect = () =>
    app.evaluate(
      (_electron, input) =>
        process
          .getBuiltinModule('node:module')
          .createRequire(input.helper)(input.helper)
          .inspectHealthPerformanceFile(input.dbPath, input.manifestId),
      { helper, dbPath, manifestId: seed.manifestId }
    ) as Promise<ReturnType<typeof inspectHealthPerformanceFile>>
  try {
    const page = await app.firstWindow()
    page.on('pageerror', (error) => rendererErrors.push(error.message))
    await page.waitForSelector('nav')
    if (process.env.JIWEI_HEALTH_PERFORMANCE_PROFILE === '1')
      await app.evaluate(async () => {
        const state = globalThis as unknown as { healthPerformanceProfile?: import('node:inspector').Session }
        if (state.healthPerformanceProfile) throw new Error('PERFORMANCE_PROFILE_ALREADY_OWNED')
        const session = new (process.getBuiltinModule('node:inspector').Session)()
        session.connect()
        await new Promise<void>((resolve, reject) => session.post('Profiler.enable', (error) => (error ? reject(error) : resolve())))
        await new Promise<void>((resolve, reject) => session.post('Profiler.start', (error) => (error ? reject(error) : resolve())))
        state.healthPerformanceProfile = session
      })
    const reset = await page.evaluate((input) => window.jiwei.knowledgeHealth.saveLocationPrefs(input), {
      vaultId: seed.vaultId,
      prefs: defaultHealthLocationPrefs()
    })
    if (!reset.ok) throw new Error('PERFORMANCE_ACTUAL_PREFERENCES_RESET_FAILED')
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].setSize(1440, 1000)
      BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1.25)
    })
    environment = {
      platform: platform(),
      release: release(),
      arch: arch(),
      cpu: cpus()[0]?.model,
      cores: cpus().length,
      totalMemoryBytes: totalmem(),
      runtime: await app.evaluate(({ BrowserWindow }) => ({
        versions: process.versions,
        bounds: BrowserWindow.getAllWindows()[0].getBounds(),
        zoom: BrowserWindow.getAllWindows()[0].webContents.getZoomFactor()
      })),
      viewport: await page.evaluate(() => ({ width: innerWidth, height: innerHeight, devicePixelRatio })),
      sourceRoot: process.cwd(),
      directory
    }
    before = await inspect()
    expect(before).toMatchObject({
      sourceCount: 10_000,
      activeSourceCount: 10_000,
      activeLogicalUnitCount: 100_000,
      inactiveLogicalUnitCount: 0,
      activeLexicalEntryCount: 100_000,
      activeProjectionCount: seed.activeProjectionCount,
      activeVectorMemberCount: seed.activeVectorMemberCount,
      activeLogicalIdentityHash: seed.activeLogicalIdentityHash
    })
    const settings = () => page.getByTestId('settings-dialog'),
      center = () => page.getByTestId('knowledge-health-center'),
      overview = () => page.getByTestId('health-overview'),
      sourceRegion = () => overview().getByRole('region', { name: '来源清单', exact: true }),
      firstKey = () => overview().locator('[data-source-key]').first().getAttribute('data-source-key'),
      add = (name: string, ms: number) => (samples[name] ??= []).push(ms),
      ui = async (
        name: string,
        event: 'pointerdown' | 'input' | 'change',
        desired: UiReady,
        action: () => Promise<unknown>,
        record: boolean
      ) => {
        const result = await measureUi(page, event, desired, action)
        uiDom.push(result)
        if (record) add(name, result.ms)
      }
    await page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
    coldOverview = await measureUi(page, 'pointerdown', { total: 10_000, rows: 50 }, () =>
      settings().locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
    )
    for (let index = 0; index < WARMUP + SAMPLES; index++) {
      await page.keyboard.press('Escape')
      await expect(settings()).toHaveCount(0)
      await ui(
        'overview-first-screen',
        'pointerdown',
        { total: 10_000, rows: 50 },
        () => page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click(),
        index >= WARMUP
      )
    }
    for (let index = 0; index < WARMUP + SAMPLES; index++) {
      const search = 'PERF bucket ' + (index % 2 ? '01' : '02')
      await ui(
        'search-feedback',
        'input',
        { total: 1_000, rows: 50, search },
        () => overview().locator('#health-search').fill(search),
        index >= WARMUP
      )
    }
    const filters = overview().getByTestId('health-overview-filters')
    if ((await filters.getAttribute('open')) === null) await filters.getByText('更多筛选', { exact: true }).click()
    await expect(filters).toHaveAttribute('open', '')
    for (let index = 0; index < WARMUP + SAMPLES; index++) {
      const status = index % 2 ? 'unknown' : 'ready'
      await ui(
        'status-filter-feedback',
        'change',
        { total: status === 'unknown' ? 1_000 : 0, rows: status === 'unknown' ? 50 : 0, status },
        () => overview().locator('#health-status').selectOption(status),
        index >= WARMUP
      )
    }
    await ui(
      'status-reset',
      'change',
      { total: 1_000, rows: 50, status: '' },
      () => overview().locator('#health-status').selectOption(''),
      false
    )
    const initialKey = await firstKey()
    if (!initialKey) throw new Error('PERFORMANCE_SOURCE_IDENTITY_REQUIRED')
    for (let index = 0; index < WARMUP + SAMPLES; index++) {
      await ui(
        'source-next-page',
        'pointerdown',
        { total: 1_000, rows: 50, differentFirstKey: initialKey },
        () => sourceRegion().getByRole('button', { name: '下一页', exact: true }).click(),
        index >= WARMUP
      )
      await ui(
        'source-previous-page',
        'pointerdown',
        { total: 1_000, rows: 50, firstKey: initialKey },
        () => sourceRegion().getByRole('button', { name: '上一页', exact: true }).click(),
        index >= WARMUP
      )
    }
    // Public IPC is measured separately from UI rendering. Every sample reopens
    // the real immutable hot revision; there is no query/body result substitute.
    for (let index = 0; index < WARMUP + SAMPLES; index++) {
      const timing = await page.evaluate(async (hot) => {
        const at = performance.now(),
          first = await window.jiwei.knowledgeHealth.unitMap({ ref: hot.ref, revisionId: hot.revisionId, pageSize: 50 }),
          firstMs = performance.now() - at
        if (!first.ok || !first.data.units.nextCursor || first.data.units.items.length !== 50 || first.data.units.total.value !== 10_000)
          throw new Error('PERFORMANCE_REAL_UNIT_FIRST_PAGE_REQUIRED')
        const nextAt = performance.now(),
          next = await window.jiwei.knowledgeHealth.unitMap({
            ref: hot.ref,
            revisionId: hot.revisionId,
            pageSize: 50,
            cursor: first.data.units.nextCursor
          }),
          nextMs = performance.now() - nextAt
        if (
          !next.ok ||
          next.data.units.items.length !== 50 ||
          next.data.units.items.some((unit) => first.data.units.items.some((old) => old.unitId === unit.unitId))
        )
          throw new Error('PERFORMANCE_REAL_DISTINCT_NEXT_UNIT_PAGE_REQUIRED')
        return { firstMs, nextMs }
      }, seed.hot)
      if (index >= WARMUP) {
        add('unit-map-first-page-ipc', timing.firstMs)
        add('unit-map-next-page-ipc', timing.nextMs)
      }
    }
    await center().getByRole('tab', { name: '解析与切片', exact: true }).click()
    await page.locator('#health-parsing-source').selectOption(JSON.stringify([seed.vaultId, 'source', seed.hot.ref.entityId]))
    const editor = page.getByTestId('health-parsing-editor')
    await expect(editor.getByTestId('health-chunk-list').locator('[data-semantic-unit]')).toHaveCount(100)
    const outline = editor.getByTestId('health-structure-outline'),
      details = outline.locator('xpath=ancestor::details[1]')
    if ((await details.getAttribute('open')) === null) await details.locator('summary').click()
    await expect(outline.locator('[data-native-unit]')).toHaveCount(100)
    const chunks = editor.getByTestId('health-chunk-list'),
      firstChunk = await chunks.locator('[data-semantic-unit]').first().getAttribute('data-semantic-unit')
    await chunks.getByRole('button', { name: '下一页', exact: true }).click()
    await expect(chunks.locator('[data-semantic-unit]')).toHaveCount(100)
    await expect(chunks.locator('[data-semantic-unit]').first()).not.toHaveAttribute('data-semantic-unit', firstChunk!)
    parsingDom = await editor.evaluate((element) => ({
      sourceRows: element.querySelectorAll('[data-testid="controlled-text"] [data-preview-row]').length,
      originalTextElements: element.querySelectorAll('[data-testid="controlled-original-text"]').length,
      outlineRows: element.querySelectorAll('[data-testid="health-structure-outline"] [data-native-unit]').length,
      chunkRows: element.querySelectorAll('[data-testid="health-chunk-list"] [data-semantic-unit]').length,
      editorElements: element.querySelectorAll('*').length,
      selectedUnitVisible: !!element.querySelector('[data-testid="health-selected-chunk"]')
    }))
    expect(parsingDom.outlineRows).toBe(100)
    expect(parsingDom.chunkRows).toBe(100)
    expect(parsingDom.sourceRows as number).toBeLessThanOrEqual(100)
    expect(parsingDom.originalTextElements).toBe(1)
    expect(parsingDom.editorElements as number).toBeLessThan(10_000)
    expect(uiDom.every((entry) => entry.sourceRows <= 50)).toBe(true)
    after = await inspect()
    expect(after).toEqual(before)
    expect(await sha256(mainBuild)).toBe(application.mainSha256)
    expect(rendererErrors).toEqual([])
    for (const [name, values] of Object.entries(samples)) {
      expect(values.length, name).toBe(SAMPLES)
      expect(metric(values).p95Ms, name + ' p95 exceeds 2 seconds').toBeLessThanOrEqual(LIMIT_MS)
    }
    passed = true
  } finally {
    if (process.env.JIWEI_HEALTH_PERFORMANCE_PROFILE === '1')
      cpuProfile = await app.evaluate(async () => {
        const state = globalThis as unknown as { healthPerformanceProfile?: import('node:inspector').Session },
          session = state.healthPerformanceProfile
        if (!session) throw new Error('PERFORMANCE_PROFILE_OWNER_UNAVAILABLE')
        try {
          const profile = await new Promise<import('node:inspector').Profiler.Profile>((resolve, reject) =>
            session.post('Profiler.stop', (error, result) => (error ? reject(error) : resolve(result.profile)))
          )
          const counts = new Map<number, number>()
          for (const id of profile.samples ?? []) counts.set(id, (counts.get(id) ?? 0) + 1)
          return {
            diagnostic: true,
            durationMs: (profile.endTime - profile.startTime) / 1000,
            sampleCount: profile.samples?.length ?? 0,
            topSelf: profile.nodes
              .map((node) => ({
                functionName: node.callFrame.functionName,
                url: node.callFrame.url,
                line: node.callFrame.lineNumber + 1,
                samples: counts.get(node.id) ?? 0
              }))
              .sort((a, b) => b.samples - a.samples)
              .slice(0, 60)
          }
        } finally {
          delete state.healthPerformanceProfile
          session.disconnect()
        }
      })
    await app.close()
    const output = join(directory, 'performance-native.json')
    writeFileSync(
      output,
      JSON.stringify(
        {
          schemaVersion: 1,
          passed,
          nativeAcceptance: passed && cpuProfile === null,
          humanAcceptance: false,
          systemDisplayScalingVerified: false,
          appClosed: true,
          collectedAt: new Date().toISOString(),
          method:
            (cpuProfile ? 'Diagnostic Main CPU profiling enabled. ' : '') +
            'Actual renderer input capture to first frame with current summary/source/issue query results. Nearest-rank p95; 3 warmups and 20 samples per interaction. Public unit-map IPC is labeled separately.',
          thresholdMs: LIMIT_MS,
          warmup: WARMUP,
          samples: SAMPLES,
          environment,
          application,
          seed,
          actualBefore: before,
          actualAfter: after,
          coldOverview,
          cpuProfile,
          parsingDom,
          uiDom,
          metrics: Object.fromEntries(Object.entries(samples).map(([name, values]) => [name, metric(values)])),
          rendererErrors,
          database: { filename: dbPath, bytes: statSync(dbPath).size, sha256: await sha256(dbPath), closed: true },
          limitations:
            'Synthetic immutable metadata/lexical engineering corpus. Actual projections and vector members are reported; no parser/model quality or human/system display acceptance claim. Existing 18-combination v33 layout evidence is not rerun.',
          cleanup:
            'Retained single owned synthetic vault. Cleanup requires closed ownership-attested data; no environment-derived deletion.'
        },
        null,
        2
      ) + '\n',
      { mode: 0o600 }
    )
    await test.info().attach('knowledge-health-performance', { path: output, contentType: 'application/json' })
  }
})
