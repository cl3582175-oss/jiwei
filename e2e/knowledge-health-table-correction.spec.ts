import { test, expect } from '@playwright/test'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launchRagApp } from './fixtures/ragApp'
import { closeHealthApplication } from './fixtures/knowledgeHealthApp'
import { tableProjectionWorkbook } from './fixtures/knowledgeHealthTables'

test.skip(process.env.JIWEI_INGEST_MODEL_TEST !== '1', 'Explicit existing local model test; generated workbook is engineering input')
test('native workbook facts stay original while a verified cache correction builds a human candidate and the old index serves', async () => {
  test.setTimeout(240_000)
  const directory = mkdtempSync(join(tmpdir(), 'rag-health-table-correction-')),
    path = join(directory, 'original.xlsx'),
    bytes = await tableProjectionWorkbook()
  writeFileSync(path, bytes)
  const app = await launchRagApp(directory)
  let passed = false
  try {
    const page = await app.firstWindow()
    await page.waitForSelector('nav')
    await page.evaluate(async () => {
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({ ai: { ...settings.ai, localCompute: 'cpu' } })
      await window.jiwei.embedding.installLocal()
    })
    const imported = await page.evaluate((path) => window.jiwei.sources.importPaths([path]), path),
      id = imported.imported[0].id
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.sources.indexStatus(id), id)).serving, { timeout: 120_000 })
      .toBe('ready')
    const vaultId = await app.evaluate(({ app }) => {
        const fs = process.getBuiltinModule('fs'),
          path = process.getBuiltinModule('path'),
          config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8'))
        return config.vaults.find((v: { path: string }) => v.path === config.dataDir).id as string
      }),
      ref = { vaultId, entityType: 'source' as const, entityId: id },
      workspace = await page.evaluate((ref) => window.jiwei.knowledgeHealth.loadParsingWorkspace({ ref }), ref)
    if (!workspace.ok || !workspace.data.activeRevisionId) throw new Error('No serving workbook revision')
    const revisionId = workspace.data.activeRevisionId,
      original = await page.evaluate((input) => window.jiwei.knowledgeHealth.loadRepresentation(input), {
        ref,
        revisionId,
        view: 'machine' as const
      })
    if (!original.ok || !original.data.sourceIR) throw new Error('No actual native workbook')
    const cell = original.data.sourceIR.nodes.find((node) => node.cell?.address === 'C2' && node.cell.formula === 'B2+1')!
    expect(cell.cell).toMatchObject({ cachedValue: 1, formula: 'B2+1' })
    await page.evaluate((previewId) => window.jiwei.knowledgeHealth.releaseSourcePreview({ previewId }), original.data.previewId!)
    await page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
    await page.getByTestId('settings-dialog').locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
    await page.getByTestId('knowledge-health-center').getByRole('tab', { name: '解析与切片', exact: true }).click()
    await page.getByLabel('选择来源', { exact: true }).selectOption(JSON.stringify([vaultId, 'source', id]))
    const editor = page.getByTestId('health-parsing-editor'),
      table = editor.getByTestId('health-table-verifier')
    await expect(editor.getByTestId('controlled-native-table')).toContainText('FIRST_TABLE_FACT')
    await expect(editor.getByTestId('controlled-native-table')).toContainText('SECOND_SHEET_FACT')
    await editor.locator(`[data-native-unit="${cell.id}"]`).click()
    const originalCell = editor
      .getByTestId('controlled-native-table')
      .getByRole('row')
      .filter({
        has: page.getByRole('button', { name: '定位此单元格 Measures C2', exact: true })
      })
    await expect(originalCell).toHaveAttribute('aria-current', 'true')
    await page.setViewportSize({ width: 560, height: 1000 })
    await expect
      .poll(async () =>
        originalCell
          .locator('td')
          .first()
          .evaluate((cell) => {
            const range = document.createRange()
            range.selectNodeContents(cell)
            const text = range.getBoundingClientRect(),
              pane = cell.closest('table')!.parentElement!.getBoundingClientRect()
            return text.left >= pane.left - 1 && text.right <= pane.right + 1 && text.top >= pane.top - 1 && text.bottom <= pane.bottom + 1
          })
      )
      .toBe(true)
    await page.screenshot({ path: test.info().outputPath('xlsx-narrow.png') })
    await page.setViewportSize({ width: 1120, height: 1000 })
    await table.locator('summary').click()
    await expect(table).toContainText('B2+1')
    await expect(table.getByLabel('人工核验值', { exact: true })).toHaveValue('1')
    await table.getByLabel('人工核验值', { exact: true }).fill('9')
    await table.getByRole('button', { name: '加入草稿', exact: true }).click()
    await editor.getByRole('button', { name: '预览全部修改并重建', exact: true }).click()
    const preview = page.getByTestId('health-change-preview')
    await expect(preview).toContainText('缓存值: 1 → 9')
    await preview.getByRole('button', { name: '确认并构建候选', exact: true }).click()
    await expect(editor.getByTestId('health-candidate-state')).toHaveAttribute('data-state', 'done', { timeout: 120_000 })
    const after = await page.evaluate((ref) => window.jiwei.knowledgeHealth.loadParsingWorkspace({ ref }), ref)
    if (!after.ok) throw new Error(after.error.code)
    expect(after.data.activeRevisionId).toBe(revisionId)
    const human = after.data.revisions.items.find((revision) => revision.origin === 'human')!
    expect(human).toBeTruthy()
    const corrected = await page.evaluate((input) => window.jiwei.knowledgeHealth.loadRepresentation(input), {
      ref,
      revisionId: human.revisionId,
      view: 'corrected' as const
    })
    if (!corrected.ok) throw new Error(corrected.error.code)
    expect(corrected.data.sourceIR!.nodes.find((node) => node.id === cell.id)?.cell).toMatchObject({ cachedValue: 9, formula: 'B2+1' })
    const retainedOriginal = await page.evaluate((input) => window.jiwei.knowledgeHealth.loadRepresentation(input), {
      ref,
      revisionId: human.revisionId,
      view: 'original' as const
    })
    if (!retainedOriginal.ok || retainedOriginal.data.reading?.original.state !== 'available')
      throw new Error('Original workbook proof missing')
    expect(retainedOriginal.data.reading.nativeTable?.cells.find((original) => original.boundUnitId === cell.id)?.value).toMatchObject({
      cachedValue: 1,
      formula: 'B2+1'
    })
    const url = retainedOriginal.data.reading.original.url
    expect(await page.evaluate(async (url) => [...new Uint8Array(await (await fetch(url)).arrayBuffer())], url)).toEqual([...bytes])
    expect(readFileSync(path).equals(bytes)).toBe(true)
    await page.evaluate((id) => window.jiwei.sources.update(id, { aiExcluded: true }), id)
    await expect(page.getByTestId('controlled-native-table')).toHaveCount(0)
    expect(await page.evaluate(async (url) => (await fetch(url)).status, url)).toBe(403)
    passed = true
  } finally {
    await closeHealthApplication(app, !passed)
    rmSync(directory, { recursive: true, force: true })
  }
})

test('a BOM UTF16 CSV keeps quoted original records and string values while its cell correction remains a candidate', async () => {
  test.setTimeout(240_000)
  const directory = mkdtempSync(join(tmpdir(), 'rag-health-csv-correction-')),
    path = join(directory, 'utf16.csv'),
    text = 'ID;Limit;Note\r\nCSV-017;001;"第一行😀\r\n第二行"\r\n',
    bytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')])
  writeFileSync(path, bytes)
  const app = await launchRagApp(directory)
  let passed = false
  try {
    const page = await app.firstWindow()
    await page.waitForSelector('nav')
    await page.evaluate(async () => {
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({ ai: { ...settings.ai, localCompute: 'cpu' } })
      await window.jiwei.embedding.installLocal()
    })
    const imported = await page.evaluate((path) => window.jiwei.sources.importPaths([path]), path),
      id = imported.imported[0].id
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.sources.indexStatus(id), id)).serving, { timeout: 120_000 })
      .toBe('ready')
    const vaultId = await app.evaluate(({ app }) => {
        const fs = process.getBuiltinModule('fs'),
          path = process.getBuiltinModule('path'),
          config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8'))
        return config.vaults.find((vault: { path: string }) => vault.path === config.dataDir).id as string
      }),
      ref = { vaultId, entityType: 'source' as const, entityId: id },
      workspace = await page.evaluate((ref) => window.jiwei.knowledgeHealth.loadParsingWorkspace({ ref }), ref)
    if (!workspace.ok || !workspace.data.activeRevisionId) throw new Error('No serving CSV revision')
    const revisionId = workspace.data.activeRevisionId,
      original = await page.evaluate((input) => window.jiwei.knowledgeHealth.loadRepresentation(input), {
        ref,
        revisionId,
        view: 'original' as const
      })
    if (!original.ok || !original.data.sourceIR) throw new Error('No original CSV structure')
    const cell = original.data.sourceIR.nodes.find((node) => node.cell?.address === 'B2')!
    expect(cell.cell?.cachedValue).toBe('001')
    expect(original.data.reading?.nativeTable?.csv).toMatchObject({
      encoding: 'utf-16le',
      delimiter: ';',
      encodingAmbiguity: false,
      originalText: text
    })
    await page.evaluate((previewId) => window.jiwei.knowledgeHealth.releaseSourcePreview({ previewId }), original.data.previewId!)
    await page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
    await page.getByTestId('settings-dialog').locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
    await page.getByTestId('knowledge-health-center').getByRole('tab', { name: '解析与切片', exact: true }).click()
    await page.getByLabel('选择来源', { exact: true }).selectOption(JSON.stringify([vaultId, 'source', id]))
    const editor = page.getByTestId('health-parsing-editor'),
      grid = editor.getByTestId('controlled-native-table')
    await grid.locator('summary').filter({ hasText: '原文件编码' }).click()
    await expect(grid.locator('p').filter({ hasText: 'utf-16le' })).toBeVisible()
    await grid.locator('summary').filter({ hasText: '原始文本' }).click()
    await expect(grid.getByTestId('controlled-original-csv-text')).toBeVisible()
    expect(await grid.getByTestId('controlled-original-csv-text').textContent()).toBe(text)
    await editor.locator(`[data-native-unit="${cell.id}"]`).click()
    const table = editor.getByTestId('health-table-verifier')
    await table.locator('summary').click()
    await expect(table.getByLabel('人工核验值', { exact: true })).toHaveValue('001')
    await table.getByLabel('人工核验值', { exact: true }).fill('002')
    await table.getByRole('button', { name: '加入草稿', exact: true }).click()
    await editor.getByRole('button', { name: '预览全部修改并重建', exact: true }).click()
    const preview = page.getByTestId('health-change-preview')
    await expect(preview).toContainText('缓存值: "001" → "002"')
    await preview.getByRole('button', { name: '确认并构建候选', exact: true }).click()
    await expect(editor.getByTestId('health-candidate-state')).toHaveAttribute('data-state', 'done', { timeout: 120_000 })
    const after = await page.evaluate((ref) => window.jiwei.knowledgeHealth.loadParsingWorkspace({ ref }), ref)
    if (!after.ok) throw new Error(after.error.code)
    expect(after.data.activeRevisionId).toBe(revisionId)
    const human = after.data.revisions.items.find((revision) => revision.origin === 'human')!,
      corrected = await page.evaluate((input) => window.jiwei.knowledgeHealth.loadRepresentation(input), {
        ref,
        revisionId: human.revisionId,
        view: 'corrected' as const
      })
    if (!corrected.ok) throw new Error(corrected.error.code)
    expect(corrected.data.sourceIR!.nodes.find((node) => node.id === cell.id)?.cell?.cachedValue).toBe('002')
    expect(corrected.data.sourceIR!.nodes.find((node) => node.id === cell.id)?.text).toBe('002')
    expect(corrected.data.unitTexts?.some((unit) => unit.text?.includes('002'))).toBe(true)
    const serving = await page.evaluate(
      (id) => window.jiwei.knowledge.search('CSV-017', { type: 'items', notes: [], sources: [id] }, 8),
      id
    )
    expect(serving.map((hit) => hit.text).join('\n')).toContain('001')
    expect(serving.every((hit) => hit.evidence?.versionId === revisionId)).toBe(true)
    expect(readFileSync(path).equals(bytes)).toBe(true)

    const settings = page.getByTestId('settings-dialog')
    await settings.getByRole('button', { name: '关闭', exact: true }).click()
    const leave = page.getByTestId('health-leave-decision')
    if (await leave.isVisible()) await leave.getByRole('button', { name: '保留草稿并离开', exact: true }).click()
    await expect(settings).toHaveCount(0)
    passed = true
  } finally {
    await closeHealthApplication(app, !passed)
    rmSync(directory, { recursive: true, force: true })
  }
})
