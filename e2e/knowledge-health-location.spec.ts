import type { Page } from '@playwright/test'
import { test, expect } from './fixtures/knowledgeHealthApp'

async function openHealth(page: Page) {
  await page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
  const dialog = page.getByTestId('settings-dialog')
  await dialog.locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
  return page.getByTestId('knowledge-health-center')
}

// Real native Settings + generated preload/IPC + isolated file-backed database.
// Panel content, semantic retrieval and human acceptance remain separate gates.
test('health location survives native close/reentry and direct quit with Settings open without persisting query text', async ({
  health
}) => {
  test.setTimeout(90_000)
  let page = health.page
  let center = await openHealth(page)
  await center.getByRole('tab', { name: '解析与切片', exact: true }).click()
  await center.getByRole('radio', { name: '专业', exact: true }).click()
  await page.getByTestId('settings-dialog').getByRole('button', { name: '关闭', exact: true }).click()
  await expect(page.getByTestId('settings-dialog')).toHaveCount(0)
  const vault = (await page.evaluate(() => window.jiwei.vaults.list())).find((v) => v.active)!
  const saved = await page.evaluate((vaultId) => window.jiwei.knowledgeHealth.getLocationPrefs({ vaultId }), vault.id)
  expect(saved).toMatchObject({
    ok: true,
    data: { prefs: { tab: 'parsing', mode: 'advanced', columnLayout: { source: 40, structure: 30, chunks: 30 } } }
  })
  if (!saved.ok) throw new Error('Expected persisted preferences')
  // Wire accepts the live filter shape but strips search at the main boundary.
  const marker = 'HEALTH_LOCATION_QUERY_MUST_NOT_PERSIST'
  await page.evaluate(
    ({ vaultId, prefs, marker }) =>
      window.jiwei.knowledgeHealth.saveLocationPrefs({ vaultId, prefs: { ...prefs, filters: { status: ['ready'], search: marker } } }),
    { vaultId: vault.id, prefs: saved.data.prefs, marker }
  )
  center = await openHealth(page)
  await expect(center.getByRole('tab', { name: '解析与切片', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(center.getByRole('radio', { name: '专业', exact: true })).toHaveAttribute('aria-checked', 'true')
  // A successfully settled control is durable even without closing Settings.
  await center.getByRole('tab', { name: '质量评测', exact: true }).click()
  await center.getByRole('radio', { name: '简洁', exact: true }).click()
  await expect(center).toHaveAttribute('data-location-save-state', 'saved')
  await expect(center.getByText('位置偏好已保存', { exact: true })).toHaveCount(0)
  await expect(page.getByTestId('settings-dialog')).toBeVisible()
  await health.restart()
  page = health.page
  center = await openHealth(page)
  await expect(center.getByRole('tab', { name: '质量评测', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(center.getByRole('radio', { name: '简洁', exact: true })).toHaveAttribute('aria-checked', 'true')
  const content = await health.app.evaluate(({ app }) => {
    const { createRequire } = process.getBuiltinModule('module')
    const fs = process.getBuiltinModule('fs'),
      path = process.getBuiltinModule('path')
    const config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8'))
    const Database = createRequire(path.join(app.getAppPath(), 'package.json'))('better-sqlite3')
    const db = new Database(path.join(config.dataDir, 'jiwei.db'), { readonly: true })
    try {
      return JSON.stringify(db.prepare('SELECT * FROM ui_states').all())
    } finally {
      db.close()
    }
  })
  expect(content).toContain('@jiwei/ui-owner/knowledge-health/')
  expect(content).toContain('location-prefs:v1')
  expect(content).not.toContain(marker)
  expect(content).not.toContain('search')
  expect(
    await page.evaluate((prefs) => window.jiwei.knowledgeHealth.saveLocationPrefs({ vaultId: 'not-current', prefs }), saved.data.prefs)
  ).toMatchObject({ ok: false, error: { code: 'WRONG_VAULT' } })
})

test('real IPC reauthorizes a removed native object and Settings explains the list fallback', async ({ health }) => {
  const { page } = health
  const imported = await page.evaluate((path) => window.jiwei.sources.importPaths([path]), health.files.markdown)
  expect(imported.imported).toHaveLength(1)
  const sourceId = imported.imported[0].id
  const vault = (await page.evaluate(() => window.jiwei.vaults.list())).find((v) => v.active)!
  const loaded = await page.evaluate((vaultId) => window.jiwei.knowledgeHealth.getLocationPrefs({ vaultId }), vault.id)
  if (!loaded.ok) throw new Error('Expected preferences')
  const restored = await page.evaluate(
    ({ vaultId, sourceId, prefs }) =>
      window.jiwei.knowledgeHealth.saveLocationPrefs({
        vaultId,
        prefs: { ...prefs, tab: 'parsing', restore: { type: 'source', ref: { vaultId, entityType: 'source', entityId: sourceId } } }
      }),
    { vaultId: vault.id, sourceId, prefs: loaded.data.prefs }
  )
  expect(restored).toMatchObject({ ok: true, data: { notice: null, prefs: { restore: { type: 'source' } } } })
  await page.evaluate((id) => window.jiwei.sources.trash(id), sourceId)
  const center = await openHealth(page)
  await expect(center.getByRole('alert')).toContainText('已返回列表')
  const fallback = await page.evaluate((vaultId) => window.jiwei.knowledgeHealth.getLocationPrefs({ vaultId }), vault.id)
  expect(fallback).toMatchObject({ ok: true, data: { prefs: { restore: { type: 'list' } }, notice: 'target_unavailable' } })
})
