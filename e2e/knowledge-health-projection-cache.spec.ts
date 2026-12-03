import { test, expect, type ElectronApplication } from '@playwright/test'
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import {
  createReadStream,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { join, resolve } from 'node:path'
import { isolatedElectron } from './fixtures/isolateElectron'
import { closeHealthApplication } from './fixtures/knowledgeHealthApp'
import { healthEnvironment } from './fixtures/knowledgeHealthAssets'
import { pinnedLocalEmbeddingFixture } from './fixtures/embeddingCache'
import type * as Evidence from './fixtures/knowledgeHealthProjectionCacheEvidence'

const localFixture = pinnedLocalEmbeddingFixture(
  process.env,
  process.env.JIWEI_TEST_LLAMA_RUNTIME_DIR ?? process.env.JIWEI_E2E_LLAMA_RUNTIME ?? process.env.JIWEI_PROJECTION_CACHE_RUNTIME
)
test.skip(
  process.env.JIWEI_INGEST_MODEL_TEST !== '1' || process.platform !== 'darwin' || process.arch !== 'arm64' || !localFixture,
  'Explicit existing pinned macOS ARM local model resources, never a download or quality claim'
)

async function fileHash(path: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}
function linkRuntime(from: string, to: string) {
  mkdirSync(to, { recursive: true })
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    if (/^\.lease-|\.pid$/.test(entry.name)) continue
    const source = join(from, entry.name),
      target = join(to, entry.name)
    if (entry.isDirectory()) linkRuntime(source, target)
    // The installed-runtime owner deliberately discovers regular executable
    // files. A hard link keeps its bytes shared without weakening discovery.
    else if (entry.name === 'llama-server') linkSync(realpathSync(source), target)
    else symlinkSync(realpathSync(source), target)
  }
}

// eslint-disable-next-line no-empty-pattern
test('ordinary fresh-parser retry reuses complete model vectors and a confirmed correction remains an unactivated candidate', async ({}, testInfo) => {
  test.setTimeout(240_000)
  const { model, runtime } = localFixture!,
    directory = testInfo.outputPath('app'),
    ownedModels = join(directory, 'model-appdata', 'jiwei-models'),
    modelHash = '2188ac1deca4b77dffefd603c2776a9d76d9d74ec01841392982ebb840b09135',
    runtimeHash = '1bf5602a2be50097c44282a6ecc63234d94ee8f96d39fd45fed6eff4e74b6b41'
  expect(await fileHash(model)).toBe(modelHash)
  expect(await fileHash(join(runtime, 'llama-server'))).toBe(runtimeHash)
  mkdirSync(ownedModels, { recursive: true })
  symlinkSync(realpathSync(model), join(ownedModels, 'embeddinggemma-2-Q8_0.gguf'))
  linkRuntime(runtime, join(ownedModels, 'llama-b11491'))
  expect(lstatSync(join(ownedModels, 'embeddinggemma-2-Q8_0.gguf')).isSymbolicLink()).toBe(true)
  const helper = join(directory, 'projection-cache-evidence.cjs')
  await build({
    entryPoints: ['e2e/fixtures/knowledgeHealthProjectionCacheEvidence.ts'],
    outfile: helper,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@shared': resolve('src/shared') },
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(resolve('package.json'))});` }
  })
  let app: ElectronApplication | undefined
  const observations: unknown[] = [],
    errors: string[] = []
  const owner = <T>(method: string, args: unknown[] = []): Promise<T> =>
    app!.evaluate(
      (_electron, input) => {
        const evidence = process.getBuiltinModule('module').createRequire(input.helper)(input.helper)
        return evidence[input.method](...input.args)
      },
      { helper, method, args }
    )
  try {
    app = await isolatedElectron.launch({ args: ['.', '--user-data-dir=' + directory], env: healthEnvironment(directory) })
    const page = await app.firstWindow()
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await page.evaluate(async () => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({
        ai: { ...settings.ai, localCompute: 'cpu', embedding: { mode: 'local', providerId: null, model: null } }
      })
    })
    expect(await page.evaluate(() => window.jiwei.embedding.status())).toMatchObject({ mode: 'local', state: 'ready', size: 0 })
    // The existing application lifecycle configures installed parser recipes.
    // Both named resource hashes were checked above; no resource is downloaded.
    await page.evaluate(() => window.jiwei.embedding.installLocal())
    await owner('observeProjectionCacheWire')
    await owner('setProjectionRevisionFault', [true])
    const paragraphs = ['ALPHA-017 原始完整事实😀。', 'BETA-017 unchanged complete condition.'],
      original = paragraphs.join('\n\n'),
      path = join(directory, 'cache-original.txt'),
      sourceHash = createHash('sha256').update(original).digest('hex')
    writeFileSync(path, original, { flag: 'wx' })
    const source = (await page.evaluate((path) => window.jiwei.sources.importPaths([path]), path)).imported[0]
    expect(source).toBeTruthy()
    const producer = async () =>
      (await page.evaluate(() => window.jiwei.jobs.list())).find(
        (job) => job.kind === 'ingest.project' && job.key === 'ingest:source:' + source.id
      )
    await expect.poll(async () => (await producer())?.status, { timeout: 120_000 }).toBe('failed')
    const failed = (await producer())!,
      beforeRetry = await owner<ReturnType<typeof Evidence.inspectProjectionCache>>('inspectProjectionCache', [source.id]),
      firstWire = await owner<ReturnType<typeof Evidence.projectionCacheWire>>('projectionCacheWire'),
      expectedInputs = paragraphs
        .map((text) =>
          createHash('sha256')
            .update('title: ' + source.title + ' | text: ' + text)
            .digest('hex')
        )
        .sort()
    const encodedInputs = (wire: typeof firstWire) =>
      wire
        .filter((item) => item.path === '/v1/embeddings')
        .flatMap((item) => item.inputHashes)
        .sort()
    observations.push({ phase: 'actual-pre-revision-failure', job: failed, snapshot: beforeRetry, wire: firstWire })
    expect(failed.error).toContain('CONTROLLED_PROJECTION_REVISION_FAILURE')
    expect(beforeRetry.revisions).toEqual([])
    expect(beforeRetry.active).toEqual([])
    expect(beforeRetry.legacy).toEqual({ chunks: 0, jobs: 0 })
    expect(encodedInputs(firstWire)).toEqual(expectedInputs)
    expect(beforeRetry.cache.map((item) => item.actual_input_hash).sort()).toEqual(expectedInputs)
    await owner('setProjectionRevisionFault', [false])
    await owner('observeProjectionCacheWire')
    await page.evaluate((id) => window.jiwei.jobs.retry(id), failed.id)
    await expect.poll(async () => (await producer())?.status, { timeout: 120_000 }).toBe('done')
    expect((await producer())!.id).toBe(failed.id)
    const retryWire = await owner<ReturnType<typeof Evidence.projectionCacheWire>>('projectionCacheWire'),
      afterRetry = await owner<ReturnType<typeof Evidence.inspectProjectionCache>>('inspectProjectionCache', [source.id])
    observations.push({ phase: 'same-ordinary-job-fresh-parser-retry', job: await producer(), snapshot: afterRetry, wire: retryWire })
    expect(encodedInputs(retryWire)).toEqual([])
    expect(afterRetry.legacy).toEqual({ chunks: 0, jobs: 0 })
    expect(
      retryWire
        .filter((item) => item.path === '/tokenize')
        .flatMap((item) => item.inputHashes)
        .sort()
    ).toEqual(expectedInputs)
    expect(afterRetry.revisions).toHaveLength(1)
    expect(afterRetry.cache).toEqual(beforeRetry.cache)
    expect(afterRetry.active).toHaveLength(1)
    expect(await page.evaluate((id) => window.jiwei.sources.indexStatus(id), source.id)).toMatchObject({ serving: 'ready' })
    await owner('observeProjectionCacheWire')
    await page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
    await page.getByTestId('settings-dialog').locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
    await page.getByTestId('knowledge-health-center').getByRole('tab', { name: '解析与切片', exact: true }).click()
    await page.getByLabel('选择来源', { exact: true }).selectOption(JSON.stringify([afterRetry.vaultId, 'source', source.id]))
    const editor = page.getByTestId('health-parsing-editor'),
      corrected = editor.getByLabel('核对文字', { exact: true }),
      replacement = 'ALPHA-017 人工核验后的完整事实😀。'
    await expect(corrected).toHaveValue(paragraphs[0])
    await corrected.fill(replacement)
    await editor.getByRole('button', { name: '预览全部修改并重建', exact: true }).click()
    const preview = page.getByTestId('health-change-preview')
    await expect(preview).toContainText(replacement)
    await preview.getByRole('button', { name: '确认并构建候选', exact: true }).click()
    await expect(editor.getByTestId('health-candidate-state')).toHaveAttribute('data-state', 'done', { timeout: 120_000 })
    const correctionWire = await owner<ReturnType<typeof Evidence.projectionCacheWire>>('projectionCacheWire'),
      afterCorrection = await owner<ReturnType<typeof Evidence.inspectProjectionCache>>('inspectProjectionCache', [source.id]),
      changedHash = createHash('sha256')
        .update('title: ' + source.title + ' | text: ' + replacement)
        .digest('hex')
    observations.push({ phase: 'confirmed-correction-candidate', snapshot: afterCorrection, wire: correctionWire })
    expect(encodedInputs(correctionWire)).toEqual([changedHash])
    expect(afterCorrection.legacy).toEqual({ chunks: 0, jobs: 0 })
    expect(afterCorrection.active).toEqual(afterRetry.active)
    expect(afterCorrection.publications).toEqual(afterRetry.publications)
    expect(afterCorrection.revisions).toHaveLength(2)
    expect(createHash('sha256').update(readFileSync(path)).digest('hex')).toBe(sourceHash)
    expect(errors).toEqual([])
    await owner('stopProjectionCacheWire')
    const closingProcess = app.process()
    await app.evaluate(({ app }) => app.quit())
    const decision = page.getByTestId('health-leave-decision')
    await expect(decision).toBeVisible()
    await decision.getByRole('button', { name: '保留草稿并离开', exact: true }).click()
    await expect.poll(() => closingProcess.exitCode, { timeout: 30_000 }).toBe(0)
    app = undefined
    app = await isolatedElectron.launch({ args: ['.', '--user-data-dir=' + directory], env: healthEnvironment(directory) })
    const reopened = await app.firstWindow()
    await reopened.waitForSelector('nav')
    expect(await owner('inspectProjectionCache', [source.id])).toEqual(afterCorrection)
    expect(await reopened.evaluate((id) => window.jiwei.sources.indexStatus(id), source.id)).toMatchObject({ serving: 'ready' })
    observations.push({
      phase: 'cold-reopen',
      originalHash: sourceHash,
      modelHash,
      runtimeHash,
      originalUnchanged: true,
      sharedResourcesOnlyLinked: true,
      qualityAccepted: false
    })
  } finally {
    writeFileSync(testInfo.outputPath('projection-cache-observation.json'), JSON.stringify({ observations, errors }, null, 2), {
      flag: 'wx'
    })
    if (app) {
      await owner('stopProjectionCacheWire').catch(() => {})
      await closeHealthApplication(app, testInfo.status !== testInfo.expectedStatus)
    }
  }
})
