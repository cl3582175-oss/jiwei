import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import { test, expect } from './fixtures/knowledgeHealthApp'

test('preview a different visual reading order for verified PDF blocks', async ({ health }, info) => {
  test.setTimeout(90_000)
  const { page } = health
  const pdf = await PDFDocument.create()
  const font = await pdf.embedFont(StandardFonts.Helvetica)
  const first = 'Calibration block LAYOUT-ALPHA-017.'
  const second = 'Operating limits block LAYOUT-BETA-024.'
  const originalPage = pdf.addPage([612, 792])
  originalPage.drawText(first, { x: 60, y: 680, size: 14, font })
  originalPage.drawText('The first block contains a second line.', { x: 60, y: 662, size: 14, font })
  originalPage.drawText(second, { x: 60, y: 390, size: 14, font })
  originalPage.drawText('The second block contains a second line.', { x: 60, y: 372, size: 14, font })
  const bytes = Buffer.from(await pdf.save()),
    file = join(health.directory, 'inputs', 'Visual block order.pdf')
  writeFileSync(file, bytes, { flag: 'wx' })
  const { imported } = await page.evaluate((file) => window.jiwei.sources.importPaths([file]), file)
  expect(imported).toHaveLength(1)
  const vault = (await page.evaluate(() => window.jiwei.vaults.list())).find((item) => item.active)!
  const ref = { vaultId: vault.id, entityType: 'source' as const, entityId: imported[0].id }
  await expect
    .poll(async () => (await page.evaluate((id) => window.jiwei.sources.indexStatus(id), ref.entityId)).serving, { timeout: 30_000 })
    .toBe('ready')
  const workspace = await page.evaluate((ref) => window.jiwei.knowledgeHealth.loadParsingWorkspace({ ref }), ref)
  if (!workspace.ok || !workspace.data.activeRevisionId) throw new Error('No serving revision for the native PDF')
  const revisionId = workspace.data.activeRevisionId
  const machine = await page.evaluate((input) => window.jiwei.knowledgeHealth.loadRepresentation(input), {
    ref,
    revisionId,
    view: 'machine' as const
  })
  if (!machine.ok || !machine.data.sourceIR) throw new Error('No saved native PDF representation')
  if (machine.data.previewId)
    await page.evaluate((previewId) => window.jiwei.knowledgeHealth.releaseSourcePreview({ previewId }), machine.data.previewId)
  const nodes = machine.data.sourceIR.nodes
  const a = nodes.find((node) => node.text?.startsWith(first)),
    b = nodes.find((node) => node.text?.startsWith(second))
  writeFileSync(
    info.outputPath('pdf-layout-nodes.json'),
    JSON.stringify(
      nodes.map(({ id, parentId, kind, text, order, nativeRefs }) => ({ id, parentId, kind, text, order, nativeRefs })),
      null,
      2
    )
  )
  expect(a).toBeDefined()
  expect(b).toBeDefined()
  expect(a!.parentId).toBeTruthy()
  expect(b!.parentId).toBe(a!.parentId)
  expect(b!.order).toBeGreaterThan(a!.order)
  expect(
    b!.nativeRefs.some(({ location }) => location.kind === 'page' && location.page === 1 && location.validationStatus === 'verified')
  ).toBe(true)
  const settings = page.getByTestId('settings-dialog')
  await page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
  await settings.locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
  await page.getByTestId('knowledge-health-center').getByRole('tab', { name: '解析与切片', exact: true }).click()
  await page.getByLabel('选择来源', { exact: true }).selectOption(JSON.stringify([ref.vaultId, ref.entityType, ref.entityId]))
  const editor = page.getByTestId('health-parsing-editor')
  await expect(editor.getByTestId('controlled-pdf').locator('canvas').first()).toBeVisible()
  await editor.locator('[data-native-unit="' + b!.id + '"]').click()
  const structure = editor.getByTestId('health-structure-editor')
  await structure.locator('summary').filter({ hasText: '阅读顺序与层级' }).click()
  await structure.getByLabel('新位置', { exact: true }).selectOption('first')
  await structure.getByRole('button', { name: '加入草稿', exact: true }).click()
  await editor.getByRole('button', { name: '预览全部修改并重建', exact: true }).click()
  const preview = page.getByTestId('health-change-preview')
  await expect(preview).toContainText('核对阅读顺序')
  const draft = await page.evaluate((input) => window.jiwei.knowledgeHealth.loadDraft(input), { ref, baseRevisionId: revisionId })
  if (!draft.ok || !draft.data) throw new Error('No reading-order draft persisted')
  expect(draft.data.patches).toMatchObject([
    {
      type: 'layout_order',
      unitRef: { unitId: b!.id },
      targetParentRef: { unitId: a!.parentId, location: { kind: 'native', precision: 'unit', validationStatus: 'verified' } },
      position: { type: 'first' }
    }
  ])
  await preview.getByRole('button', { name: '取消预览', exact: true }).click()
  const hits = await page.evaluate(
    (id) => window.jiwei.knowledge.search('LAYOUT-ALPHA-017', { type: 'items', notes: [], sources: [id] }, 8),
    ref.entityId
  )
  expect(hits.some((hit) => hit.text.includes('LAYOUT-ALPHA-017') && hit.evidence?.versionId === revisionId)).toBe(true)
  expect(readFileSync(file).equals(bytes)).toBe(true)
  const leave = page.getByTestId('health-leave-decision')
  await settings.getByRole('button', { name: '关闭', exact: true }).click()
  await expect.poll(async () => !(await settings.isVisible()) || (await leave.isVisible())).toBe(true)
  if (await leave.isVisible()) await leave.getByRole('button', { name: '保留草稿并离开', exact: true }).click()
  await expect(settings).toBeHidden()
})
