import { test, expect } from '@playwright/test'
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve, relative, isAbsolute, join } from 'node:path'
import { createHash } from 'node:crypto'
import type { SourceRef } from '../src/shared/ragCore'
import type { SemanticCorpus } from './fixtures/ragSemanticCorpus'
import { launchRagApp } from './fixtures/ragApp'

const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
test.skip(
  !process.env.JIWEI_PDF_FRAME_REPORT || !process.env.JIWEI_PDF_FRAME_UI_OUTPUT,
  'Explicit real PDF matrix and isolated UI evidence'
)
test('verified native PDF page navigation keeps all three panes visible and preserves the original and saved run', async () => {
  test.setTimeout(180_000)
  const reportPath = resolve(process.env.JIWEI_PDF_FRAME_REPORT!),
    output = resolve(process.env.JIWEI_PDF_FRAME_UI_OUTPUT!),
    offset = relative(resolve('.'), output)
  if (!offset || (!offset.startsWith('..') && !isAbsolute(offset))) throw new Error('PDF_UI_EVIDENCE_MUST_BE_EXTERNAL')
  await mkdir(output, { recursive: false })
  const reportBytes = await readFile(reportPath),
    corpusBytes = await readFile(join(dirname(reportPath), 'corpus.json')),
    corpus = JSON.parse(corpusBytes.toString()) as SemanticCorpus,
    report = JSON.parse(reportBytes.toString()) as {
      bindings: Record<string, SourceRef>
      details: Record<string, { revisionId?: string }>
    },
    source = corpus.sources.find((source) => source.key === 'document-layout')!,
    ref = report.bindings[source.key],
    revisionId = report.details[source.key]?.revisionId,
    runtime = join(dirname(reportPath), 'runtime'),
    app = await launchRagApp(runtime, ''),
    page = await app.firstWindow(),
    errors: string[] = [],
    evidence: Record<string, unknown> = {
      sourceReportHash: hash(reportBytes),
      corpusHash: corpus.corpusHash,
      originalHash: source.originalHash,
      humanAcceptance: false,
      qualityAccepted: false
    }
  let passed = false
  page.on('pageerror', (error) => errors.push(error.message))
  try {
    expect(revisionId).toBeTruthy()
    await page.waitForSelector('nav')
    const view = await page.evaluate((input) => window.jiwei.knowledgeHealth.loadRepresentation(input), {
      ref,
      revisionId,
      view: 'machine' as const
    })
    if (!view.ok || !view.data.sourceIR) throw new Error('ACTUAL_PDF_REPRESENTATION_UNAVAILABLE')
    const node = view.data.sourceIR.nodes.find(
      (node) => node.text?.includes('LAST_PDF_FACT') && node.document?.role !== 'native_text_evidence'
    )!
    expect(node).toBeTruthy()
    expect(
      node.nativeRefs.some(
        (span) => span.location.kind === 'page' && span.location.page === 2 && span.location.validationStatus === 'verified'
      )
    ).toBe(true)
    expect(
      node.nativeRefs
        .filter((span) => span.location.kind === 'page' && span.location.rects?.length)
        .every((span) => span.location.validationStatus === 'unverified')
    ).toBe(true)
    expect(node.nativeRefs.find((span) => span.location.validationStatus === 'verified')?.location.kind).toBe('native')
    if (view.data.previewId)
      await page.evaluate((previewId) => window.jiwei.knowledgeHealth.releaseSourcePreview({ previewId }), view.data.previewId)
    await page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
    await page.getByTestId('settings-dialog').locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
    await page.getByTestId('knowledge-health-center').getByRole('tab', { name: '解析与切片', exact: true }).click()
    await page.getByLabel('选择来源', { exact: true }).selectOption(JSON.stringify([ref.vaultId, ref.entityType, ref.entityId]))
    await page.getByLabel('表示版本', { exact: true }).selectOption(revisionId!)
    const editor = page.getByTestId('health-parsing-editor'),
      sourcePane = editor.getByTestId('health-pane-source')
    await expect(editor.locator('#health-link-selection')).toBeChecked()
    await editor.locator(`[data-native-unit="${node.id}"]`).click()
    await expect(sourcePane.getByText('2 / 2', { exact: true })).toBeVisible()
    await expect(sourcePane.getByTestId('controlled-pdf').locator('[data-page-number="2"] canvas')).toBeInViewport()
    await expect(editor).not.toContainText('LOCATION_NOT_VERIFIED')
    const layouts: unknown[] = []
    for (const width of [1280, 760]) {
      await app.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0].setBounds({ width, height: 860 }), width)
      const panes = ['source', 'structure', 'chunks'].map((id) => editor.getByTestId('health-pane-' + id))
      for (const pane of panes) await expect(pane).toBeInViewport({ ratio: 0.2 })
      const rects = await Promise.all(panes.map((pane) => pane.boundingBox()))
      expect(rects.every((rect) => rect && rect.width > 80 && rect.height > 80)).toBe(true)
      expect(rects[0]!.x).toBeLessThan(rects[1]!.x)
      expect(rects[1]!.x).toBeLessThan(rects[2]!.x)
      expect(Math.max(...rects.map((rect) => rect!.y)) - Math.min(...rects.map((rect) => rect!.y))).toBeLessThan(2)
      const actualBounds = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getBounds()),
        viewport = await page.evaluate(() => ({
          width: window.innerWidth,
          height: window.innerHeight,
          devicePixelRatio: window.devicePixelRatio
        }))
      layouts.push({ requestedWidth: width, actualBounds, viewport, rects })
    }
    const canvasCount = await sourcePane.getByTestId('controlled-pdf').locator('canvas').count()
    expect(canvasCount).toBeGreaterThan(0)
    expect(hash(await readFile(source.path!))).toBe(source.originalHash)
    expect(hash(await readFile(reportPath))).toBe(hash(reportBytes))
    expect(hash(await readFile(join(dirname(reportPath), 'corpus.json')))).toBe(hash(corpusBytes))
    expect(errors).toEqual([])
    evidence.result = { ref, revisionId, nodeId: node.id, page: 2, layouts }
    passed = true
  } finally {
    await writeFile(join(output, 'pdf-frame-ui.json'), JSON.stringify({ ...evidence, passed, rendererErrors: errors }, null, 2) + '\n', {
      flag: 'wx'
    })
    await app.close()
  }
})
