import { test, expect, type ElectronApplication, type Page } from '@playwright/test'
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile, readdir, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { isolatedElectron } from './fixtures/isolateElectron'
import { closeHealthApplication } from './fixtures/knowledgeHealthApp'
import {
  auditPreparedInstallPlan,
  auditOwnedInstalledModelCache,
  canonicalMetadataWitness,
  componentProfiles,
  PreparedInstallPlan
} from './fixtures/documentComponentInstallResources'
import type { inspectDocumentComponentInstall } from './fixtures/documentComponentInstallMain'

test.skip(process.env.JIWEI_T002_NATIVE_DIALOGS !== '1', 'Root-only manual native chooser; never stub a successful selection')
test.skip(process.platform !== 'darwin' || process.arch !== 'arm64', 'Current reviewed local host only')
const canonicalRoot = process.env.JIWEI_T002_CANONICAL_ROOT
type Observation = ReturnType<typeof inspectDocumentComponentInstall>
type Running = { app: ElectronApplication; page: Page; directory: string; helper: string; mainHash: string }

async function launch(directory: string, modelAppData?: string): Promise<Running> {
  const mainHash = createHash('sha256')
      .update(await readFile('out/main/index.js'))
      .digest('hex'),
    helper = join(directory, 't002-install-observer.cjs')
  if (process.env.JIWEI_T002_EXPECTED_MAIN_SHA256) expect(mainHash).toBe(process.env.JIWEI_T002_EXPECTED_MAIN_SHA256)
  await build({
    entryPoints: ['e2e/fixtures/documentComponentInstallMain.ts'],
    outfile: helper,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(resolve('package.json'))});` }
  })
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key, value]) =>
        value !== undefined && ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', 'TERM'].includes(key)
    )
  ) as Record<string, string>
  const app = await isolatedElectron.launch({
    args: ['.', `--user-data-dir=${directory}`],
    env: {
      ...env,
      JIWEI_LANG: 'zh-CN',
      JIWEI_SKIP_ONBOARDING: '1',
      JIWEI_IMPORT_PROVIDERS_FROM: '',
      ...(modelAppData ? { JIWEI_TEST_MODEL_CACHE_ROOT: modelAppData } : {})
    }
  })
  try {
    const page = await app.firstWindow()
    await page.waitForSelector('nav')
    await app.evaluate(
      (_electron, helper) => process.getBuiltinModule('module').createRequire(helper)(helper).observeDocumentComponentInstall(),
      helper
    )
    await page.evaluate(() => window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false }))
    await page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
    await page.getByTestId('settings-dialog').locator('nav').getByRole('tab', { name: 'AI 模型', exact: true }).click()
    await expect(page.getByTestId('document-component-settings')).toBeVisible()
    return { app, page, directory, helper, mainHash }
  } catch (error) {
    await closeHealthApplication(app)
    throw error
  }
}
function observe(run: Running): Promise<Observation> {
  return run.app.evaluate(
    (_electron, helper) => process.getBuiltinModule('module').createRequire(helper)(helper).inspectDocumentComponentInstall(),
    run.helper
  )
}
async function save(run: Running, name: string, extra: unknown = null) {
  const result = await observe(run),
    mainHashAfter = createHash('sha256')
      .update(await readFile('out/main/index.js'))
      .digest('hex')
  await writeFile(
    test.info().outputPath(`${name}.json`),
    JSON.stringify({ directory: run.directory, mainHashBefore: run.mainHash, mainHashAfter, extra, observation: result }, null, 2) + '\n'
  )
  expect(mainHashAfter).toBe(run.mainHash)
  return result
}
async function choose(run: Running, engine: 'docling' | 'native', expectedPath: string | null) {
  const sequence = (await observe(run)).dialogs.length
  await run.app.evaluate(
    (_electron, input) =>
      process.getBuiltinModule('module').createRequire(input.helper)(input.helper).expectNativeComponentSelection(input.path),
    { helper: run.helper, path: expectedPath }
  )
  const request = {
    sequence,
    engine,
    expectedPath,
    action: expectedPath ? 'Choose this exact reviewed folder in the real native dialog' : 'Cancel the real native dialog with Escape'
  }
  await writeFile(test.info().outputPath('t002-native-picker-request.json'), JSON.stringify(request, null, 2) + '\n')
  console.log('T002_NATIVE_PICKER_REQUEST ' + JSON.stringify(request))
  await run.page
    .getByTestId(`document-component-${engine}`)
    .getByRole('button', { name: /选择文件夹并安装/ })
    .click()
  await expect.poll(async () => (await observe(run)).dialogs[sequence]?.settled, { timeout: 180_000 }).toBe(true)
  expect((await observe(run)).dialogs[sequence]).toMatchObject(
    expectedPath ? { canceled: false, selectedExpected: true } : { canceled: true }
  )
}
async function close(run: Running, retain = false) {
  try {
    await run.app.evaluate(
      (_electron, helper) => process.getBuiltinModule('module').createRequire(helper)(helper).stopDocumentComponentInstallObservation(),
      run.helper
    )
  } finally {
    await closeHealthApplication(run.app)
    if (!retain) await rm(run.directory, { recursive: true, force: true })
  }
}

async function verifyExplicitReindex(run: Running, gates: Record<string, unknown>, requireUnconfigured: boolean) {
  const embedding = await run.page.evaluate(() => window.jiwei.embedding.status())
  if (embedding.state !== 'ready') throw new Error('T002_INSTALLED_EMBEDDING_REQUIRED_NO_DOWNLOAD')
  if (requireUnconfigured) expect((await observe(run)).documentRecipe).toBeNull()
  // The retained continuation reopens an installed application. Startup may
  // configure its verified resources; record that real lifecycle separately.
  gates.reopenedDocumentRecipe = (await observe(run)).documentRecipe
  const file = join(run.directory, 'source-table.html'),
    body =
      '<!doctype html><html><body><table><tr><th>Code</th><th>Count</th></tr><tr><td>T002_NATIVE_CHAIN</td><td>17</td></tr></table></body></html>'
  await writeFile(file, body)
  const importSource = async () => {
    const imported = await run.page.evaluate((file) => window.jiwei.sources.importPaths([file]), file)
    expect(imported.imported).toHaveLength(1)
    const id = imported.imported[0].id
    await expect.poll(() => run.page.evaluate((id) => window.jiwei.segments.list(id).then((rows) => rows.length), id)).toBeGreaterThan(0)
    return id
  }
  // A fresh install still verifies that source import does not configure its
  // missing document recipe. The restarted continuation records the different
  // startup state and imports only after the explicit reindex gesture.
  let sourceId = requireUnconfigured ? await importSource() : null
  if (requireUnconfigured) expect((await observe(run)).documentRecipe).toBeNull()
  await run.page.getByRole('button', { name: '重建索引', exact: true }).click()
  await expect.poll(async () => (await observe(run)).documentRecipe, { timeout: 180_000 }).not.toBeNull()
  sourceId ??= await importSource()
  const sourceHash = createHash('sha256').update(body).digest('hex')
  gates.workerReindex = { status: 'running', sourceId, sourceHash }
  await expect
    .poll(
      async () =>
        (await observe(run)).workers.filter(
          (worker) => worker.sourceHash === sourceHash && worker.hello && worker.result && worker.exit === 0
        ).length,
      { timeout: 600_000 }
    )
    .toBeGreaterThan(0)
  await expect
    .poll(
      async () =>
        (await observe(run)).jobs.some((row: unknown) => {
          const job = row as { kind: string; status: string; payload: string }
          return job.kind === 'ingest.project' && job.payload.includes(sourceId) && ['done', 'failed', 'canceled'].includes(job.status)
        }),
      { timeout: 180_000 }
    )
    .toBe(true)
  const finished = await save(run, 'native-install-worker-reindex', gates)
  expect(
    finished.jobs.some((row: unknown) => {
      const value = row as { kind: string; status: string; payload: string }
      return value.kind === 'ingest.project' && value.status === 'done' && value.payload.includes(sourceId)
    })
  ).toBe(true)
  gates.workerReindex = { status: 'verified_actual_worker_after_explicit_reindex', sourceId, sourceHash, qualityAccepted: false }
}

test('real native cancellation and an owned wrong folder leave no installed component', async () => {
  test.setTimeout(480_000)
  const directory = await mkdtemp(join(tmpdir(), 'rag-t002-install-ui-')),
    wrong = join(directory, 'wrong-prepared-folder')
  await mkdir(wrong)
  const run = await launch(directory)
  try {
    const before = await observe(run)
    await choose(run, 'docling', null)
    await expect(run.page.getByTestId('document-component-docling').getByRole('button', { name: /选择文件夹并安装/ })).toBeEnabled()
    expect((await observe(run)).jobs).toEqual(before.jobs)
    await choose(run, 'docling', wrong)
    await expect
      .poll(async () => (await observe(run)).jobs.find((row: unknown) => (row as { kind: string }).kind === 'document-component.install'), {
        timeout: 60_000
      })
      .toMatchObject({ status: 'failed', attempts: 1, error: 'COMPONENT_INSTALL_FAILED' })
    expect((await readdir(wrong)).length).toBe(0)
    expect(existsSync(join(directory, 'components/docling', componentProfiles.docling.inventoryHash))).toBe(false)
    const result = await save(run, 'native-cancel-and-wrong-folder')
    expect(result.counts).toEqual(before.counts)
    expect(result.workers).toEqual([])
  } finally {
    try {
      await save(run, 'native-cancel-final')
    } finally {
      await close(run)
    }
  }
})

test('existing component entry is read-only and disables installation through a canonical root alias', async () => {
  test.skip(!canonicalRoot, 'Requires an explicitly named canonical component root; only read-only probes are allowed')
  test.setTimeout(240_000)
  const before = await canonicalMetadataWitness(resolve(canonicalRoot!)),
    directory = await mkdtemp(join(tmpdir(), 'rag-t002-installed-ui-'))
  await mkdir(join(directory, 'components'))
  await symlink(before.canonicalRoot, join(directory, 'components/docling'), 'dir')
  const run = await launch(directory)
  try {
    for (const engine of ['docling', 'native'] as const) {
      const row = run.page.getByTestId(`document-component-${engine}`)
      await expect(row).toContainText('本机已校验，可用', { timeout: 180_000 })
      await expect(row.getByRole('button', { name: /选择文件夹并安装/ })).toBeDisabled()
    }
    const observed = await save(run, 'native-existing-entry', { witness: before })
    expect(observed.dialogs).toEqual([])
    expect(observed.workers).toEqual([])
    expect(observed.jobs).toEqual([])
    expect(await canonicalMetadataWitness(before.canonicalRoot)).toEqual(before)
  } finally {
    await close(run)
    expect(await canonicalMetadataWitness(before.canonicalRoot)).toEqual(before)
  }
})

test('reviewed independent prepared selection installs through native jobs and reports the explicit reindex worker gate', async () => {
  const planPath = process.env.JIWEI_T002_PREPARED_PLAN
  test.skip(!planPath, 'Requires Root-created independent clonefile preparations; no automatic resource copy')
  test.setTimeout(900_000)
  const plan = PreparedInstallPlan.parse(JSON.parse(await readFile(resolve(planPath!), 'utf8'))),
    ownedRoot = await realpath(plan.ownedRoot),
    directory = join(ownedRoot, 'app-user-data')
  if (existsSync(directory)) throw new Error('T002_FRESH_APP_DIRECTORY_REQUIRED')
  await mkdir(directory, { mode: 0o700 })
  const audit = await auditPreparedInstallPlan(plan, directory),
    before = await canonicalMetadataWitness(plan.canonicalRoot)
  await writeFile(test.info().outputPath('prepared-component-audit.json'), JSON.stringify(audit, null, 2) + '\n')
  if (plan.modelAppData) await auditOwnedInstalledModelCache(ownedRoot, plan.modelAppData)
  const run = await launch(directory, plan.modelAppData)
  const gates: Record<string, unknown> = {
    preparedAudit: audit,
    installation: 'not_started',
    workerReindex: 'not_started',
    retainedOwnedRoot: ownedRoot
  }
  try {
    if (plan.modelAppData) {
      // index.ts configures installed default ingest resources asynchronously
      // after embedding readiness. Capture a settled native-default baseline,
      // rather than attributing those startup writes to component installation.
      await expect
        .poll(async () => (await observe(run)).recipeSelections.map((row) => row.selector), { timeout: 180_000 })
        .toContain('subtitles-projection-v1')
    }
    const initial = await observe(run)
    for (const engine of ['docling', 'native'] as const) {
      await expect(run.page.getByTestId(`document-component-${engine}`).getByRole('button', { name: /选择文件夹并安装/ })).toBeEnabled({
        timeout: 120_000
      })
      await choose(run, engine, plan.prepared[engine])
      await expect
        .poll(
          async () =>
            (await observe(run)).jobs.filter((row: unknown) => (row as { kind: string }).kind === 'document-component.install').at(-1),
          { timeout: 180_000 }
        )
        .toMatchObject({ status: 'done', error: null, attempts: 1 })
      expect(existsSync(plan.prepared[engine])).toBe(false)
      await expect(run.page.getByTestId(`document-component-${engine}`)).toContainText('本机已校验，可用', { timeout: 180_000 })
    }
    const installed = await observe(run)
    expect(installed.counts).toEqual(initial.counts)
    expect(installed.recipeSelections).toEqual(initial.recipeSelections)
    expect(installed.workers).toEqual([])
    for (const row of installed.jobs as { payload: string }[]) {
      expect(Object.keys(JSON.parse(row.payload)).sort()).toEqual(['engine', 'selectionId'])
      expect(row.payload).not.toContain(ownedRoot)
    }
    gates.installation = 'verified_native_selection_and_real_queue'
    if (!plan.modelAppData) {
      gates.workerReindex = {
        status: 'blocked',
        reason: 'No independent installed local embedding cache was provided; no model install/download called'
      }
      test.info().annotations.push({
        type: 'external-gate',
        description: 'T002 reindex/worker remains blocked by independent installed model resources'
      })
      return
    }
    await verifyExplicitReindex(run, gates, true)
  } finally {
    try {
      await save(run, 'native-install-final', gates)
    } finally {
      await close(run, true)
      expect(await canonicalMetadataWitness(plan.canonicalRoot)).toEqual(before)
      console.log('T002_ROOT_CLEANUP_REQUIRED ' + JSON.stringify({ ownedRoot, directory }))
    }
  }
})

test('retained native installation continues through restart explicit reindex and the actual document worker', async () => {
  const receiptPath = process.env.JIWEI_T002_CONTINUE_FROM_RECEIPT,
    planPath = process.env.JIWEI_T002_PREPARED_PLAN
  test.skip(!receiptPath || !planPath, 'Root-only continuation of a retained real installation; never reinstall or synthesize its result')
  test.setTimeout(900_000)
  const plan = PreparedInstallPlan.parse(JSON.parse(await readFile(resolve(planPath!), 'utf8'))),
    ownedRoot = await realpath(plan.ownedRoot),
    directory = join(ownedRoot, 'app-user-data'),
    receiptBytes = await readFile(resolve(receiptPath!)),
    prior = z
      .object({
        directory: z.string(),
        mainHashBefore: z.string(),
        mainHashAfter: z.string(),
        observation: z.object({
          dialogs: z.array(z.object({ settled: z.literal(true), canceled: z.literal(false), selectedExpected: z.literal(true) })).length(2),
          workers: z.array(z.unknown()).length(0),
          jobs: z
            .array(
              z.object({
                id: z.string(),
                kind: z.literal('document-component.install'),
                status: z.literal('done'),
                attempts: z.literal(1),
                error: z.null(),
                payload: z.string(),
                result: z.string()
              })
            )
            .length(2),
          documentRecipe: z.null()
        })
      })
      .parse(JSON.parse(receiptBytes.toString('utf8'))),
    before = await canonicalMetadataWitness(plan.canonicalRoot)
  expect(await realpath(prior.directory)).toBe(await realpath(directory))
  expect(existsSync(join(directory, 'source-table.html'))).toBe(false)
  for (const engine of ['docling', 'native'] as const) {
    expect(existsSync(plan.prepared[engine])).toBe(false)
    expect(
      prior.observation.jobs.some(
        (job) =>
          JSON.parse(job.payload).engine === engine && JSON.parse(job.result).inventoryHash === componentProfiles[engine].inventoryHash
      )
    ).toBe(true)
  }
  if (!plan.modelAppData) throw new Error('T002_INDEPENDENT_INSTALLED_MODEL_REQUIRED')
  await auditOwnedInstalledModelCache(ownedRoot, plan.modelAppData)
  const run = await launch(directory, plan.modelAppData),
    gates: Record<string, unknown> = {
      installation: 'reused_real_native_installation_receipt',
      priorNativeInstallReceipt: { path: resolve(receiptPath!), sha256: createHash('sha256').update(receiptBytes).digest('hex') },
      workerReindex: 'not_started',
      retainedOwnedRoot: ownedRoot
    }
  try {
    expect(prior.mainHashBefore).toBe(run.mainHash)
    expect(prior.mainHashAfter).toBe(run.mainHash)
    for (const engine of ['docling', 'native'] as const)
      await expect(run.page.getByTestId(`document-component-${engine}`)).toContainText('本机已校验，可用', { timeout: 180_000 })
    const reopened = await observe(run)
    expect(reopened.dialogs).toEqual([])
    expect(reopened.workers).toEqual([])
    expect(reopened.jobs).toEqual(prior.observation.jobs)
    await verifyExplicitReindex(run, gates, false)
    expect((await observe(run)).dialogs).toEqual([])
    expect((await observe(run)).jobs.filter((row: unknown) => (row as { kind: string }).kind === 'document-component.install')).toEqual(
      prior.observation.jobs
    )
  } finally {
    try {
      await save(run, 'native-install-continuation-final', gates)
    } finally {
      await close(run, true)
      expect(await canonicalMetadataWitness(plan.canonicalRoot)).toEqual(before)
    }
  }
})
