import { test, expect } from '@playwright/test'
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, relative, isAbsolute } from 'node:path'
import { launchRagApp } from './fixtures/ragApp'
import { closeHealthApplication } from './fixtures/knowledgeHealthApp'
import { generateHealthFormats } from './fixtures/knowledgeHealthFormats'
import type * as Evidence from './fixtures/ragSemanticEvidence'
import { RecognitionInputFrameSchema } from '../src/shared/recognitionFrame'
import { skipWithoutLlamaRuntime } from './fixtures/externalResources'

test.skip(
  process.env.JIWEI_INGEST_MODEL_TEST !== '1' || process.env.JIWEI_OCR !== '1',
  'Explicit existing OCR and embedding resources; this UI test does not establish human format quality'
)
test('actual OCR text can be corrected through three panes, previewed and built as a durable human candidate while the original index serves', async () => {
  skipWithoutLlamaRuntime()
  test.setTimeout(300_000)
  const directory = process.env.JIWEI_OCR_CORRECTION_OUTPUT
      ? resolve(process.env.JIWEI_OCR_CORRECTION_OUTPUT)
      : await mkdtemp(join(tmpdir(), 'rag-health-ocr-correction-')),
    offset = relative(resolve('.'), directory)
  if (!offset || (!offset.startsWith('..') && !isAbsolute(offset))) throw new Error('OCR_UI_EVIDENCE_MUST_BE_EXTERNAL')
  await mkdir(directory, { recursive: true })
  const originals = join(directory, 'originals')
  await mkdir(originals, { recursive: true })
  const formats = await generateHealthFormats(originals),
    originalPath = formats.files['scan.jpg'],
    originalBytes = await readFile(originalPath),
    originalHash = createHash('sha256').update(originalBytes).digest('hex'),
    helper = join(directory, 'ocr-ui-evidence.cjs')
  await build({
    entryPoints: ['e2e/fixtures/ragSemanticEvidence.ts'],
    outfile: helper,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@shared': resolve('src/shared') },
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(resolve('package.json'))});` }
  })
  const evidence: Record<string, unknown> = { originalHash, humanAcceptance: false, qualityAccepted: false }
  let app = await launchRagApp(directory, ''),
    page = await app.firstWindow(),
    passed = false
  const owner = <T>(operation: string, args: unknown[]): Promise<T> =>
    app.evaluate(
      (_electron, input) => {
        const evidence = process.getBuiltinModule('module').createRequire(input.helper)(input.helper)
        return evidence[input.operation](...input.args)
      },
      { helper, operation, args }
    )
  try {
    await page.waitForSelector('nav')
    evidence.resources = await owner('prepareSemanticEmbeddingResources', [])
    const location = await app.evaluate(({ app }) => {
      const fs = process.getBuiltinModule('fs'),
        path = process.getBuiltinModule('path'),
        config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8'))
      return {
        dbPath: path.join(config.dataDir, 'jiwei.db'),
        vaultId: config.vaults.find((vault: { path: string }) => vault.path === config.dataDir).id as string
      }
    })
    await owner('observeProjectionWire', [location.dbPath, '', null])
    await page.evaluate(async () => {
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({
        ai: {
          ...settings.ai,
          localCompute: 'cpu',
          embedding: { mode: 'local', providerId: null, model: null },
          recognition: { mode: 'local', providerId: null, model: null, auto: true, figures: true, localModel: 'fast' }
        }
      })
      await window.jiwei.embedding.installLocal()
    })
    expect((await page.evaluate(() => window.jiwei.recognition.status())).state).toBe('ready')
    const imported = await page.evaluate((path) => window.jiwei.sources.importPaths([path]), originalPath),
      id = imported.imported[0].id,
      ref = { vaultId: location.vaultId, entityType: 'source' as const, entityId: id },
      load = async () => {
        const workspace = await page.evaluate((ref) => window.jiwei.knowledgeHealth.loadParsingWorkspace({ ref }), ref)
        if (!workspace.ok || !workspace.data.activeRevisionId) return null
        const revisionId = workspace.data.activeRevisionId,
          result = await page.evaluate((input) => window.jiwei.knowledgeHealth.loadRepresentation(input), {
            ref,
            revisionId,
            view: 'machine' as const
          })
        if (!result.ok || !result.data.sourceIR) return null
        if (result.data.previewId)
          await page.evaluate((previewId) => window.jiwei.knowledgeHealth.releaseSourcePreview({ previewId }), result.data.previewId)
        return { revisionId, ir: result.data.sourceIR }
      }
    await expect
      .poll(async () => (await load())?.ir.nodes.some((node) => node.text?.includes('XJ-TAIL-250') && node.text.includes('13')), {
        timeout: 180_000,
        intervals: [500]
      })
      .toBe(true)
    const machine = (await load())!,
      revisionId = machine.revisionId,
      node = machine.ir.nodes.find((node) => node.text?.includes('XJ-TAIL-250') && node.text.includes('13'))!,
      record = node.nativeRefs.find((span) => span.location.kind === 'native' && span.location.validationStatus === 'verified')!,
      replacement = node.text!.replace('13', '17') + '\nOCR_UI_REVIEW_FACT: explicit draft text.'
    expect(machine.ir.snapshotHash).toBe(originalHash)
    expect(record).toBeTruthy()
    expect(node.nativeRefs.some((span) => span.location.kind === 'page' && span.location.validationStatus === 'unverified')).toBe(true)
    expect(
      node.nativeRefs.some(
        (span) =>
          span.location.kind === 'page' &&
          span.location.page === 1 &&
          span.location.validationStatus === 'verified' &&
          !span.location.rects?.length
      )
    ).toBe(true)
    expect(
      node.nativeRefs
        .filter((span) => span.location.kind === 'page' && span.location.rects?.length)
        .every((span) => span.location.validationStatus === 'unverified')
    ).toBe(true)
    const receipts = await owner<ReturnType<typeof Evidence.inspectRecognitionInputFrames>>('inspectRecognitionInputFrames', [
        location.dbPath,
        ref
      ]),
      receipt = receipts.find((row) => row.page === 1 && row.status === 'done'),
      frame = RecognitionInputFrameSchema.parse(JSON.parse(receipt?.inputFrame ?? 'null')),
      originalWire = await owner<ReturnType<typeof Evidence.inspectProjectionEvidence>>('inspectProjectionEvidence', [location.dbPath, ''])
    expect(frame).toMatchObject({ sourceHash: originalHash, page: 1, renderer: 'electron-native-image-v1' })
    expect(originalWire.wire.recognitionInputs).toContainEqual(
      expect.objectContaining({ hash: frame.raster.sha256, width: frame.raster.width, height: frame.raster.height, status: 200 })
    )
    evidence.recognitionInputs = { receipts, wire: originalWire.wire.recognitionInputs }
    const before = await owner<Awaited<ReturnType<typeof Evidence.inspectCandidate>>>('inspectCandidate', [directory])
    const open = async () => {
      await page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
      await page.getByTestId('settings-dialog').locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
      await page.getByTestId('knowledge-health-center').getByRole('tab', { name: '解析与切片', exact: true }).click()
      await page.getByLabel('选择来源', { exact: true }).selectOption(JSON.stringify([ref.vaultId, ref.entityType, ref.entityId]))
    }
    await open()
    await page.getByLabel('表示版本', { exact: true }).selectOption(revisionId)
    let editor = page.getByTestId('health-parsing-editor')
    await editor.locator(`[data-native-unit="${node.id}"]`).click()
    const corrected = editor.getByTestId('health-corrected-text')
    await expect(corrected).toBeEnabled()
    await expect(corrected).toHaveValue(node.text!)
    for (const width of [1120, 560]) {
      await page.setViewportSize({ width, height: 1000 })
      const panes = ['source', 'structure', 'chunks'].map((name) => editor.getByTestId('health-pane-' + name))
      for (const pane of panes) await expect(pane).toBeVisible()
      const boxes = await Promise.all(panes.map((pane) => pane.boundingBox()))
      expect(boxes.every(Boolean)).toBe(true)
      expect(boxes[0]!.x + boxes[0]!.width).toBeLessThanOrEqual(boxes[1]!.x + 2)
      expect(boxes[1]!.x + boxes[1]!.width).toBeLessThanOrEqual(boxes[2]!.x + 2)
      await expect(editor.getByTestId('health-pane-source').getByRole('img')).toBeVisible()
      await expect
        .poll(() =>
          editor
            .getByTestId('health-pane-source')
            .getByRole('img')
            .evaluate((image) => (image as HTMLImageElement).naturalWidth)
        )
        .toBeGreaterThan(0)
      await expect(corrected).toBeVisible()
      await expect(editor.getByTestId('health-selected-chunk')).toContainText('XJ-TAIL-250')
    }
    await page.setViewportSize({ width: 1120, height: 1000 })
    await corrected.fill(replacement)
    await editor.getByRole('button', { name: '预览全部修改并重建', exact: true }).click()
    const preview = page.getByTestId('health-change-preview')
    await expect(preview).toContainText(replacement)
    await expect(preview).toContainText('旧有效索引继续服务')
    await expect(preview.getByRole('button', { name: '确认并构建候选', exact: true })).toBeEnabled()
    const draft = await page.evaluate((input) => window.jiwei.knowledgeHealth.loadDraft(input), { ref, baseRevisionId: revisionId })
    if (!draft.ok || !draft.data) throw new Error('Actual OCR draft was not saved')
    expect(draft.data.patches).toHaveLength(1)
    expect(draft.data.patches[0]).toMatchObject({
      type: 'text_correct',
      anchor: { location: record.location },
      replacementText: replacement
    })
    await preview.getByRole('button', { name: '取消预览', exact: true }).click()
    await expect(corrected).toHaveValue(replacement)
    expect((await owner<Awaited<ReturnType<typeof Evidence.inspectCandidate>>>('inspectCandidate', [directory])).active).toEqual(
      before.active
    )
    await editor.getByRole('button', { name: '预览全部修改并重建', exact: true }).click()
    await preview.getByRole('button', { name: '确认并构建候选', exact: true }).click()
    await expect(editor.getByTestId('health-candidate-state')).toHaveAttribute('data-state', 'done', { timeout: 120_000 })
    await expect(editor.getByTestId('health-candidate-state')).toContainText('等待评测与发布')
    const job = (await page.evaluate(() => window.jiwei.jobs.list())).find((job) => job.kind === 'health.correction')!
    expect(job).toBeTruthy()
    const candidate = await owner<Awaited<ReturnType<typeof Evidence.inspectCandidate>>>('inspectCandidate', [directory, job.id]),
      human = candidate.candidateLineage.find((row) => (row as { root_id: string }).root_id === id) as
        { revision_id: string; parent_revision_id: string; origin: string } | undefined
    expect(candidate.active).toEqual(before.active)
    expect(candidate.publications).toBe(before.publications)
    expect(candidate.candidateState).toEqual({ state: 'candidate_ready', purpose: 'health_correction' })
    expect(candidate.correctionVectors?.encoded).toBeGreaterThan(0)
    expect(human).toMatchObject({ parent_revision_id: revisionId, origin: 'human' })
    const view = await page.evaluate((input) => window.jiwei.knowledgeHealth.loadRepresentation(input), {
      ref,
      revisionId: human!.revision_id,
      view: 'corrected' as const
    })
    if (!view.ok || !view.data.sourceIR) throw new Error('Actual human OCR candidate unavailable')
    expect(view.data.sourceIR.nodes.find((item) => item.id === node.id)?.text).toBe(replacement)
    const correctedRefs = view.data.sourceIR.nodes.find((item) => item.id === node.id)!.nativeRefs,
      originalGeometry = node.nativeRefs.map(({ location: { revisionId: _revision, ...geometry } }) => geometry)
    expect(correctedRefs.every((span) => span.location.revisionId === human!.revision_id)).toBe(true)
    expect(correctedRefs.map(({ location: { revisionId: _revision, ...geometry } }) => geometry)).toEqual(
      expect.arrayContaining(originalGeometry)
    )
    const captured = await owner<ReturnType<typeof Evidence.inspectProjectionEvidence>>('inspectProjectionEvidence', [location.dbPath, '']),
      input = captured.wire.embeddings.find((input) => input.status === 200 && input.text.includes('OCR_UI_REVIEW_FACT'))
    expect(input).toBeTruthy()
    expect(input!.dimensions).toEqual([768])
    expect(createHash('sha256').update(input!.text).digest('hex')).toBe(input!.hash)
    expect(view.data.projections?.some((projection) => projection.actualInputHash === input!.hash)).toBe(true)
    if (view.data.previewId)
      await page.evaluate((previewId) => window.jiwei.knowledgeHealth.releaseSourcePreview({ previewId }), view.data.previewId)
    const oldHits = await page.evaluate(
      (id) => window.jiwei.knowledge.search('XJ-TAIL-250', { type: 'items', sources: [id], notes: [] }, 8),
      id
    )
    expect(oldHits.some((hit) => hit.text.includes('13'))).toBe(true)
    expect(oldHits.every((hit) => hit.evidence?.versionId === revisionId)).toBe(true)
    expect(oldHits.some((hit) => hit.text.includes('OCR_UI_REVIEW_FACT'))).toBe(false)
    expect((await readFile(originalPath)).equals(originalBytes)).toBe(true)
    evidence.result = {
      revisionId,
      humanRevisionId: human!.revision_id,
      jobId: job.id,
      active: candidate.active,
      correctedInputHash: input!.hash
    }
    await owner('stopProjectionWire', [])
    const settings = page.getByTestId('settings-dialog'),
      leave = page.getByTestId('health-leave-decision')
    await settings.getByRole('button', { name: '关闭', exact: true }).click()
    await expect.poll(async () => !(await settings.isVisible()) || (await leave.isVisible())).toBe(true)
    if (await leave.isVisible()) await leave.getByRole('button', { name: '保留草稿并离开', exact: true }).click()
    await expect(settings).toBeHidden()
    await closeHealthApplication(app)
    app = await launchRagApp(directory, '', { reuseRetainedModelCache: true })
    page = await app.firstWindow()
    await page.waitForSelector('nav')
    expect(
      (await owner<Awaited<ReturnType<typeof Evidence.inspectCandidate>>>('inspectCandidate', [directory, job.id])).candidateState
    ).toEqual(candidate.candidateState)
    await open()
    await page.getByLabel('表示版本', { exact: true }).selectOption(human!.revision_id)
    editor = page.getByTestId('health-parsing-editor')
    await editor.locator(`[data-native-unit="${node.id}"]`).click()
    await expect(editor.getByTestId('health-corrected-text')).toHaveValue(replacement)
    await expect(editor.getByTestId('health-pane-source').getByRole('img')).toBeVisible()
    const originalUrl = await editor.getByTestId('health-pane-source').getByRole('img').getAttribute('src')
    expect(await page.evaluate(async (url) => [...new Uint8Array(await (await fetch(url!)).arrayBuffer())], originalUrl)).toEqual([
      ...originalBytes
    ])
    await page.evaluate((id) => window.jiwei.sources.update(id, { aiExcluded: true }), id)
    await expect(page.getByTestId('health-corrected-text')).toHaveCount(0)
    await expect(page.getByTestId('health-pane-source').getByRole('img')).toHaveCount(0)
    expect(await page.evaluate(async (url) => (await fetch(url!)).status, originalUrl)).toBe(403)
    evidence.checks = {
      threePanes: true,
      previewCanceled: true,
      humanCandidate: true,
      actualEncoding: true,
      oldIndex: true,
      restart: true,
      revoked: true
    }
    passed = true
  } finally {
    await writeFile(join(directory, 'ocr-ui-evidence.json'), JSON.stringify({ ...evidence, passed }, null, 2) + '\n')
    await owner('stopProjectionWire', []).catch(() => {})
    await closeHealthApplication(app, !passed)
    if (passed && !process.env.JIWEI_OCR_CORRECTION_OUTPUT) await rm(directory, { recursive: true, force: true })
  }
})
