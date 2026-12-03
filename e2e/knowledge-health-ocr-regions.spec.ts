import { test, expect, type ElectronApplication, type Page } from '@playwright/test'
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join, resolve, relative, isAbsolute } from 'node:path'
import { tmpdir } from 'node:os'
import { launchRagApp } from './fixtures/ragApp'
import { closeHealthApplication } from './fixtures/knowledgeHealthApp'
import { generateHealthFormats } from './fixtures/knowledgeHealthFormats'
import type * as Evidence from './fixtures/knowledgeHealthOcrRegions'
import { skipWithoutLlamaRuntime } from './fixtures/externalResources'

test.use({ video: 'off', trace: 'off', screenshot: 'off' })
test.skip(
  process.env.JIWEI_INGEST_MODEL_TEST !== '1' || process.env.JIWEI_OCR_REGION_NATIVE_TEST !== '1',
  'Explicit engineering editing-chain test with existing local embedding resources; no OCR or semantic-quality result'
)
const rects = [{ x: 0.15, y: 0.2, width: 0.6, height: 0.4, coordinateSystem: 'normalized' as const }]
function external(path: string) {
  const offset = relative(resolve('.'), resolve(path))
  if (!offset || (!offset.startsWith('..') && !isAbsolute(offset))) throw new Error('OCR_REGION_EVIDENCE_MUST_BE_EXTERNAL')
}

for (const kind of ['image', 'pdf'] as const)
  test(`engineering ${kind} OCR-region UI preserves drafts, real original frames and candidate boundaries`, async () => {
    skipWithoutLlamaRuntime()
    test.setTimeout(300_000)
    if (process.env.JIWEI_OCR === '1') throw new Error('OCR_REGION_ENGINEERING_TEST_MUST_NOT_ENABLE_OCR_MODEL')
    external(test.info().outputDir)
    const base = resolve(process.env.JIWEI_OCR_REGION_OUTPUT ?? tmpdir())
    external(base)
    await mkdir(base, { recursive: true })
    const directory = await mkdtemp(join(base, `ocr-regions-${kind}-`)),
      originals = join(directory, 'originals')
    await mkdir(originals)
    const formats = await generateHealthFormats(originals),
      originalPath = formats.files[kind === 'image' ? 'scan.jpg' : 'scan.pdf'],
      originalBytes = await readFile(originalPath),
      originalHash = createHash('sha256').update(originalBytes).digest('hex'),
      sentinelPath = join(originals, 'serving-sentinel.txt'),
      sentinelText = 'OCR_REGION_SERVING_SENTINEL unchanged original fact.',
      helper = join(directory, 'ocr-region-ui-owner.cjs'),
      events: Record<string, unknown>[] = [],
      imageResponses = new Map<string, Promise<{ status: number; sha256: string | null; size: number | null }>>(),
      pageErrors: string[] = [],
      consoleErrors: string[] = []
    await writeFile(sentinelPath, sentinelText, { flag: 'wx' })
    await build({
      entryPoints: ['e2e/fixtures/knowledgeHealthOcrRegions.ts'],
      outfile: helper,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      alias: { '@shared': resolve('src/shared') },
      banner: { js: `require = require('node:module').createRequire(${JSON.stringify(resolve('package.json'))});` }
    })
    let app: ElectronApplication | undefined,
      page: Page,
      passed = false,
      closeFailure: string | null = null,
      fixture: Awaited<ReturnType<typeof Evidence.prepareOcrRegionInput>> | undefined
    const owner = <T>(operation: string, args: unknown[]): Promise<T> =>
      app!.evaluate(
        (_electron, input) => {
          const evidence = process.getBuiltinModule('module').createRequire(input.helper)(input.helper)
          return evidence[input.operation](...input.args)
        },
        { helper, operation, args }
      )
    const attach = async () => {
      page = await app!.firstWindow()
      page.on('response', (response) => {
        if (!response.url().startsWith('jiwei://health-preview/') || !response.headers()['content-type']?.startsWith('image/')) return
        // Observe the exact response which painted the original. A later fetch
        // would be a new read against a possibly retired preview receipt.
        imageResponses.set(
          response.url(),
          response
            .body()
            .then((bytes) => ({
              status: response.status(),
              sha256: createHash('sha256').update(bytes).digest('hex'),
              size: bytes.length
            }))
            .catch(() => ({ status: response.status(), sha256: null, size: null }))
        )
      })
      page.on('pageerror', (error) => pageErrors.push(error.message))
      page.on('console', (message) => {
        if (message.type() === 'error') consoleErrors.push(message.text())
      })
      await page.waitForSelector('nav')
      return page
    }
    const editor = () => page.getByTestId('health-parsing-editor'),
      decision = () => page.getByTestId('health-leave-decision'),
      closeKeep = async () => {
        const dialog = page.getByTestId('settings-dialog')
        await dialog.getByRole('button', { name: '关闭', exact: true }).click()
        await expect.poll(async () => !(await dialog.isVisible()) || (await decision().isVisible())).toBe(true)
        if (await decision().isVisible()) await decision().getByRole('button', { name: '保留草稿并离开', exact: true }).click()
        await expect(dialog).toBeHidden()
      },
      open = async (revisionId: string, nodeId: string) => {
        await page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
        await page.getByTestId('settings-dialog').locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
        await page.getByTestId('knowledge-health-center').getByRole('tab', { name: '解析与切片', exact: true }).click()
        await page
          .getByLabel('选择来源', { exact: true })
          .selectOption(JSON.stringify([fixture!.ref.vaultId, 'source', fixture!.ref.entityId]))
        await page.getByLabel('表示版本', { exact: true }).selectOption(revisionId)
        if (await decision().isVisible()) await decision().getByRole('button', { name: '保留草稿并离开', exact: true }).click()
        await expect(page.getByLabel('表示版本', { exact: true })).toHaveValue(revisionId)
        await editor().locator(`[data-native-unit="${nodeId}"]`).click()
        const panel = editor().getByTestId('health-ocr-region-editor')
        await expect(panel).toBeVisible()
        if (!(await panel.evaluate((element) => (element as HTMLDetailsElement).open))) await panel.locator('summary').click()
        return panel
      },
      draft = async (revisionId: string) => {
        const value = await page.evaluate((input) => window.jiwei.knowledgeHealth.loadDraft(input), {
          ref: fixture!.ref,
          baseRevisionId: revisionId
        })
        if (!value.ok || !value.data) throw new Error('OCR_REGION_DURABLE_DRAFT_MISSING')
        return value.data
      },
      representation = async (revisionId: string, view: 'machine' | 'corrected' = 'machine') => {
        const value = await page.evaluate((input) => window.jiwei.knowledgeHealth.loadRepresentation(input), {
          ref: fixture!.ref,
          revisionId,
          view
        })
        if (!value.ok || !value.data.sourceIR) throw new Error('OCR_REGION_REPRESENTATION_MISSING')
        if (value.data.previewId)
          await page.evaluate((previewId) => window.jiwei.knowledgeHealth.releaseSourcePreview({ previewId }), value.data.previewId)
        return value.data.sourceIR
      },
      overlay = () => editor().getByTestId('controlled-human-ocr-regions'),
      verifyOverlay = async () => {
        await expect(overlay()).toBeVisible()
        await expect(overlay()).toHaveAttribute('aria-label', /人工区域/)
        const box = overlay().locator('[data-human-ocr-rect]')
        await expect(box).toHaveCount(1)
        expect(
          await box.evaluate((element) => ({
            left: (element as HTMLElement).style.left,
            top: (element as HTMLElement).style.top,
            width: (element as HTMLElement).style.width,
            height: (element as HTMLElement).style.height
          }))
        ).toEqual({ left: '15%', top: '20%', width: '60%', height: '40%' })
        if (kind === 'pdf') {
          await expect(editor().getByTestId('controlled-pdf')).toBeVisible()
          expect(await box.evaluate((element) => element.closest<HTMLElement>('[data-page-number]')?.dataset.pageNumber)).toBe('1')
        } else {
          const image = editor().getByTestId('health-pane-source').getByRole('img')
          await expect(image).toBeVisible()
          const url = await image.getAttribute('src')
          await expect.poll(() => url !== null && imageResponses.has(url)).toBe(true)
          expect(await imageResponses.get(url!)!).toEqual({ status: 200, sha256: originalHash, size: originalBytes.length })
        }
      },
      buildCandidate = async () => {
        await editor().getByRole('button', { name: '预览全部修改并重建', exact: true }).click()
        const preview = page.getByTestId('health-change-preview')
        await expect(preview).toContainText('人工区域')
        await expect(preview.getByRole('button', { name: '确认并构建候选', exact: true })).toBeEnabled()
        await preview.getByRole('button', { name: '确认并构建候选', exact: true }).click()
        await expect(editor().getByTestId('health-candidate-state')).toHaveAttribute('data-state', 'done', { timeout: 120_000 })
        await expect(editor().getByTestId('health-candidate-state')).toContainText('等待评测与发布')
        const job = (await page.evaluate(() => window.jiwei.jobs.list()))
          .filter((job) => job.kind === 'health.correction' && job.status === 'done')
          .sort((a, b) => b.createdAt - a.createdAt)[0]
        if (!job) throw new Error('OCR_REGION_ACTUAL_CORRECTION_JOB_MISSING')
        const result = await owner<Awaited<ReturnType<typeof Evidence.inspectCandidate>>>('inspectCandidate', [directory, job.id]),
          human = result.candidateLineage.find((row) => (row as { root_id: string }).root_id === fixture!.ref.entityId) as {
            revision_id: string
            origin: string
          }
        expect(human.origin).toBe('human')
        expect(result.candidateState).toEqual({ state: 'candidate_ready', purpose: 'health_correction' })
        return { result, revisionId: human.revision_id, jobId: job.id }
      }
    try {
      app = await launchRagApp(directory, '')
      page = await attach()
      await owner('prepareSemanticEmbeddingResources', []) // Existing files are hashed before installLocal; absent files fail, never download.
      await page.evaluate(async () => {
        const settings = await window.jiwei.settings.get()
        await window.jiwei.settings.set({
          // Retain serving recipes. New sources still undergo normal initial
          // ingestion before the manual-candidate baseline is frozen below.
          retrieval: { autoUpgrade: false },
          ai: {
            ...settings.ai,
            localCompute: 'cpu',
            embedding: { mode: 'local', providerId: null, model: null },
            recognition: { mode: 'off', providerId: null, model: null, auto: false, figures: false }
          }
        })
        await window.jiwei.embedding.installLocal()
      })
      const sentinel = (await page.evaluate((path) => window.jiwei.sources.importPaths([path]), sentinelPath)).imported[0]
      await expect
        .poll(async () => (await page.evaluate((id) => window.jiwei.sources.indexStatus(id), sentinel.id)).serving, { timeout: 120_000 })
        .toBe('ready')
      const source = (await page.evaluate((path) => window.jiwei.sources.importPaths([path]), originalPath)).imported[0]
      await expect
        .poll(
          async () =>
            (await page.evaluate(() => window.jiwei.jobs.list())).every((job) => !['pending', 'queued', 'running'].includes(job.status)),
          { timeout: 120_000 }
        )
        .toBe(true)
      fixture = await owner<Awaited<ReturnType<typeof Evidence.prepareOcrRegionInput>>>('prepareOcrRegionInput', [
        directory,
        source.id,
        originalPath,
        kind
      ])
      if (kind === 'image') {
        const seeded = fixture
        await closeHealthApplication(app)
        app = undefined
        app = await launchRagApp(directory, '', { reuseRetainedModelCache: true })
        page = await attach()
        await expect
          .poll(async () => (await page.evaluate((id) => window.jiwei.sources.indexStatus(id), source.id)).serving, { timeout: 120_000 })
          .toBe('ready')
        await expect
          .poll(
            async () =>
              (await page.evaluate(() => window.jiwei.jobs.list())).every((job) => !['pending', 'queued', 'running'].includes(job.status)),
            { timeout: 120_000 }
          )
          .toBe(true)
        // Capture the current proof after ordinary ingestion. Reuse the exact
        // seeded raster/cache, including updated_at; rewriting it would create
        // another real observation change at the following application start.
        fixture = await owner<Awaited<ReturnType<typeof Evidence.prepareOcrRegionInput>>>('prepareOcrRegionInput', [
          directory,
          source.id,
          originalPath,
          kind,
          true
        ])
        expect(fixture.frame).toEqual(seeded.frame)
        events.push({
          event: 'ordinary-initial-image-ingest-settled-before-manual-baseline',
          beforeInitialIngest: seeded.baseline,
          frozenManualBaseline: fixture.baseline
        })
      }
      expect(fixture.frame.sourceHash).toBe(originalHash)
      expect(
        createHash('sha256')
          .update(await readFile(fixture.capturedRaster))
          .digest('hex')
      ).toBe(fixture.frame.raster.sha256)
      test.info().annotations.push({ type: 'engineering-basis', description: fixture.basis })
      const originalIr = await representation(fixture.revisionId),
        machineNode = originalIr.nodes.find((node) => node.id === fixture!.nodeId)!,
        machineGeometry = machineNode.nativeRefs.map(({ location: { revisionId: _revision, ...geometry } }) => geometry)
      expect(machineNode.ocrPageFrame).toEqual(fixture.frame)
      expect(
        machineNode.nativeRefs
          .filter((ref) => ref.location.kind === 'page' && ref.location.rects?.length)
          .every((ref) => ref.location.validationStatus === 'unverified')
      ).toBe(true)
      let panel = await open(fixture.revisionId, fixture.nodeId)
      for (const field of ['x', 'y', 'width', 'height'] as const)
        await panel.locator(`#health-ocr-region-0-${field}`).fill(String(rects[0][field]))
      await panel.getByTestId('health-ocr-region-apply').click()
      await verifyOverlay()
      await editor().getByRole('button', { name: '保存草稿', exact: true }).click()
      const saved = await draft(fixture.revisionId)
      expect(saved.patches).toMatchObject([{ type: 'ocr_region', frame: fixture.frame, beforeRects: null, rects }])
      events.push({ event: 'region-entered-and-saved-through-real-ui', draft: saved })
      await closeKeep()
      panel = await open(fixture.revisionId, fixture.nodeId)
      await expect(panel.locator('#health-ocr-region-0-x')).toHaveValue('0.15')
      await verifyOverlay()
      await closeKeep()
      await closeHealthApplication(app)
      app = undefined
      app = await launchRagApp(directory, '', { reuseRetainedModelCache: true })
      page = await attach()
      panel = await open(fixture.revisionId, fixture.nodeId)
      await expect(panel.locator('#health-ocr-region-0-width')).toHaveValue('0.6')
      await verifyOverlay()
      expect((await draft(fixture.revisionId)).patches).toEqual(saved.patches)
      await editor().getByRole('button', { name: '撤销上次保存', exact: true }).click()
      await expect(overlay()).toHaveCount(0)
      expect((await draft(fixture.revisionId)).patches).toEqual([])
      await editor().getByRole('button', { name: '重做上次保存', exact: true }).click()
      await verifyOverlay()
      expect((await draft(fixture.revisionId)).patches).toEqual(saved.patches)
      events.push({ event: 'leave-return-restart-undo-redo-restored-region', draft: await draft(fixture.revisionId) })
      await editor().getByRole('button', { name: '预览全部修改并重建', exact: true }).click()
      const preview = page.getByTestId('health-change-preview')
      await expect(preview).toContainText('人工区域')
      await expect(preview).toContainText('0.15')
      await expect(preview).toContainText('旧有效索引继续服务')
      await preview.getByRole('button', { name: '取消预览', exact: true }).click()
      await verifyOverlay()
      expect(await owner('inspectOcrRegionIntegrity', [directory, source.id, [fixture.legacyRevisionId, fixture.revisionId]])).toEqual(
        fixture.baseline
      )
      const first = await buildCandidate()
      const vectors = first.result.correctionVectors
      expect(vectors).not.toBeNull()
      expect(vectors!.projections).toBeGreaterThan(0)
      expect(vectors!.encoded + vectors!.reused).toBe(vectors!.projections)
      if (kind === 'image') {
        // Initial ingestion already encoded this exact text. Geometry-only
        // correction must reuse all actual vectors rather than encode it again.
        expect(vectors!.encoded).toBe(0)
        expect(vectors!.reused).toBe(vectors!.projections)
      } else expect(vectors!.encoded).toBeGreaterThan(0)
      expect(first.result.active).toEqual(
        fixture.baseline.active[0] && {
          manifest_id: (fixture.baseline.active[0] as { manifest_id: string }).manifest_id,
          sequence: (fixture.baseline.active[0] as { sequence: number }).sequence
        }
      )
      const humanIr = await representation(first.revisionId, 'corrected'),
        humanNode = humanIr.nodes.find((node) => node.id === fixture!.nodeId)!
      expect(humanNode.ocrRegionOverride).toMatchObject({ origin: 'human', frame: fixture.frame, rects, revisionId: first.revisionId })
      expect(humanNode.nativeRefs.map(({ location: { revisionId: _revision, ...geometry } }) => geometry)).toEqual(machineGeometry)
      await closeKeep()
      panel = await open(first.revisionId, fixture.nodeId)
      await verifyOverlay()
      await panel.getByTestId('health-ocr-region-clear').click()
      await expect(overlay()).toHaveCount(0)
      await editor().getByRole('button', { name: '保存草稿', exact: true }).click()
      expect((await draft(first.revisionId)).patches).toMatchObject([{ type: 'ocr_region', beforeRects: rects, rects: null }])
      await closeKeep()
      await closeHealthApplication(app)
      app = undefined
      app = await launchRagApp(directory, '', { reuseRetainedModelCache: true })
      page = await attach()
      await open(first.revisionId, fixture.nodeId)
      await expect(overlay()).toHaveCount(0)
      expect((await draft(first.revisionId)).patches).toMatchObject([{ type: 'ocr_region', rects: null }])
      const cleared = await buildCandidate(),
        clearedIr = await representation(cleared.revisionId, 'corrected')
      expect(clearedIr.nodes.find((node) => node.id === fixture!.nodeId)?.ocrRegionOverride).toBeUndefined()
      expect(
        (await representation(first.revisionId, 'corrected')).nodes.find((node) => node.id === fixture!.nodeId)?.ocrRegionOverride
      ).toEqual(humanNode.ocrRegionOverride)
      expect(await representation(fixture.revisionId)).toEqual(originalIr)
      events.push({ event: 'two-real-candidates-preserved-human-history-and-clear', first, cleared })
      await closeKeep()
      panel = await open(fixture.legacyRevisionId, fixture.legacyNodeId)
      await expect(panel).toContainText('没有可核验的原件页坐标框架')
      await expect(panel.getByTestId('health-ocr-region-apply')).toBeDisabled()
      for (const field of ['x', 'y', 'width', 'height']) await expect(panel.locator(`#health-ocr-region-0-${field}`)).toBeDisabled()
      await expect(overlay()).toHaveCount(0)
      expect(
        (await representation(fixture.legacyRevisionId)).nodes.find((node) => node.id === fixture!.legacyNodeId)?.ocrPageFrame
      ).toBeUndefined()
      expect(await owner('inspectOcrRegionIntegrity', [directory, source.id, [fixture.legacyRevisionId, fixture.revisionId]])).toEqual(
        fixture.baseline
      )
      expect(await readFile(originalPath)).toEqual(originalBytes)
      const hits = await page.evaluate(
        (id) => window.jiwei.knowledge.search('OCR_REGION_SERVING_SENTINEL', { type: 'items', sources: [id], notes: [] }, 8),
        sentinel.id
      )
      expect(hits.some((hit) => hit.text.includes(sentinelText))).toBe(true)
      events.push({ event: 'legacy-frame-unavailable-and-original-machine-active-conserved', baseline: fixture.baseline })
      expect(pageErrors).toEqual([])
      expect(consoleErrors).toEqual([])
      passed = true
    } finally {
      if (app)
        try {
          await closeHealthApplication(app, !passed)
        } catch (error) {
          closeFailure = error instanceof Error ? error.message : String(error)
          passed = false
        }
      await writeFile(
        join(directory, 'ocr-region-ui-result.json'),
        JSON.stringify(
          {
            passed,
            engineeringOnly: true,
            ocrExecuted: false,
            autoUpgrade: false,
            humanAcceptance: false,
            qualityAccepted: false,
            appClosed: closeFailure === null,
            closeFailure,
            kind,
            originalHash,
            basis: fixture?.basis ?? 'engineering-cached-ocr-input-not-yet-prepared',
            frame: fixture?.frame ?? null,
            events,
            pageErrors,
            consoleErrors
          },
          null,
          2
        ) + '\n',
        { flag: 'wx' }
      )
      // Raw result/originals remain external. Root cleans reproducible bundles and
      // isolated model copies only after observing process/database closure.
    }
    expect(closeFailure).toBeNull()
  })
