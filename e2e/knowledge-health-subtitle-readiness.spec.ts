import { expect, test, type ElectronApplication } from '@playwright/test'
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { launchRagApp } from './fixtures/ragApp'
import { navTo } from './fixtures/nav'

test.skip(process.env.JIWEI_INGEST_MODEL_TEST !== '1', 'Requires the explicitly authorized existing local embedding model')

// Playwright requires destructuring even when the callback only uses testInfo.
// eslint-disable-next-line no-empty-pattern
test('original SRT and VTT imports recover the same ordinary producer through the real library and remain privately scoped', async ({}, testInfo) => {
  test.setTimeout(240000)
  const directory = mkdtempSync(join(tmpdir(), 'rag-subtitle-readiness-')),
    observations: unknown[] = [],
    errors: string[] = []
  let ownedApp: ElectronApplication | undefined
  try {
    const app = await launchRagApp(directory)
    ownedApp = app
    const page = await app.firstWindow(),
      helper = join(directory, 'subtitle-index-fault.cjs')
    await page.waitForSelector('nav')
    page.on('pageerror', (error) => errors.push(error.message))
    await page.evaluate(async () => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({ ai: { ...settings.ai, localCompute: 'cpu' } })
      await window.jiwei.embedding.installLocal()
    })
    await build({
      entryPoints: ['e2e/fixtures/knowledgeHealthCandidate.ts'],
      outfile: helper,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      alias: { '@shared': resolve('src/shared') },
      banner: { js: `require = require('node:module').createRequire(${JSON.stringify(resolve('package.json'))});` }
    })
    const writeFault = (enabled: boolean) =>
      app.evaluate(
        (_electron, input) =>
          process.getBuiltinModule('module').createRequire(input.helper)(input.helper).setIndexWriteFault(input.directory, input.enabled),
        { directory, helper, enabled }
      )
    for (const ext of ['srt', 'vtt'] as const) {
      const original =
          ext === 'srt'
            ? '\uFEFF1\r\n00:00:01,000 --> 00:00:03,000\r\nOriginal SRT cue requires thirteen days.\r\n'
            : 'WEBVTT\n\noriginal\n00:00:01.000 --> 00:00:03.000\nOriginal VTT cue keeps the safety interlock.\n',
        path = join(directory, `original.${ext}`),
        hash = createHash('sha256').update(original).digest('hex')
      writeFileSync(path, original, { flag: 'wx' })
      await writeFault(true)
      const source = (await page.evaluate((file) => window.jiwei.sources.importPaths([file]), path)).imported[0]
      expect(source).toBeTruthy()
      const producer = async () =>
        (await page.evaluate(() => window.jiwei.jobs.list())).find(
          (job) => job.kind === 'ingest.project' && job.key === `ingest:source:${source.id}`
        )
      await expect.poll(async () => (await producer())?.status, { timeout: 120000 }).toBe('failed')
      const failed = (await producer())!
      expect(failed.error).toContain('CONTROLLED_INDEX_WRITE_FAILURE')
      expect((await page.evaluate((id) => window.jiwei.sources.readiness([id]), source.id))[source.id]).toEqual({
        state: 'unreadable',
        reason: 'failed',
        action: null
      })
      await navTo(page, /资料库/)
      const card = page.locator(`[data-source-id="${source.id}"]`)
      await expect(card).toBeVisible()
      await expect(card).not.toContainText('暂时读不了这种格式')
      await writeFault(false)
      await card.getByRole('button', { name: '重新读取', exact: true }).click()
      await expect.poll(async () => (await producer())?.status, { timeout: 120000 }).toBe('done')
      const done = (await producer())!
      expect(done.id).toBe(failed.id)
      expect((await page.evaluate((id) => window.jiwei.sources.readiness([id]), source.id))[source.id]).toEqual({ state: 'ready' })
      expect(await page.evaluate((id) => window.jiwei.sources.indexStatus(id), source.id)).toMatchObject({ serving: 'ready' })
      await expect(card.getByTestId('readiness-label')).toHaveCount(0)
      const jobs = await page.evaluate(() => window.jiwei.jobs.list())
      expect(jobs.filter((job) => job.kind === 'ingest.project' && job.key === `ingest:source:${source.id}`)).toHaveLength(1)
      expect(jobs.some((job) => job.kind === 'source.segment' && job.key === `segment:${source.id}`)).toBe(false)
      expect(createHash('sha256').update(readFileSync(path)).digest('hex')).toBe(hash)
      expect((await page.evaluate((id) => window.jiwei.sources.get(id), source.id))?.assetUrl).toBe(`jiwei://asset/${hash}.${ext}`)
      await page.evaluate((id) => window.jiwei.sources.update(id, { aiExcluded: true }), source.id)
      expect(await page.evaluate((id) => window.jiwei.sources.readiness([id]), source.id)).toEqual({})
      await expect(page.evaluate((id) => window.jiwei.sources.retry(id), source.id)).rejects.toThrow('Source is outside the allowed scope')
      observations.push({
        ext,
        sourceId: source.id,
        originalHash: hash,
        failedJobId: failed.id,
        resumedJobId: done.id,
        failedStatus: failed.status,
        resumedStatus: done.status,
        sameOrdinaryJob: true,
        selectedReadiness: 'ready',
        realNativeParser: true,
        realLocalEmbedding: true,
        fixtureActivation: false,
        revokedReadiness: {},
        semanticQualityAccepted: false
      })
    }
    expect(errors).toEqual([])
    const receipt = testInfo.outputPath('subtitle-readiness-native-retry.json')
    writeFileSync(receipt, JSON.stringify(observations, null, 2) + '\n', { flag: 'wx' })
    await testInfo.attach('subtitle-readiness-native-retry', {
      path: receipt,
      contentType: 'application/json'
    })
  } finally {
    if (ownedApp) await ownedApp.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
