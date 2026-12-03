import { expect, test } from '@playwright/test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { navTo } from './fixtures/nav'
import { launchRagApp } from './fixtures/ragApp'

test('a rapid note switch and an immediate quit preserve both notes on cold start', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'jiwei-note-save-'))
  const launch = () =>
    launchRagApp(directory, '', {
      denyExternalNetworkUntilRouted: true,
      environment: { ...process.env, JIWEI_TEST_MODEL_CACHE_ROOT: directory }
    })
  let app = await launch()
  try {
    let page = await app.firstWindow()
    await page.waitForSelector('nav')
    const samples = [
      { title: '纸鸢目录', body: '侧翼夹在杏色纸页中。' },
      { title: '纸帆目录', body: '帆角夹在藤色纸页中。' }
    ]
    for (const { title, body } of samples) {
      await page.keyboard.press('ControlOrMeta+n')
      const input = page.getByPlaceholder('笔记标题')
      await expect(input).toHaveValue('')
      await input.fill(title)
      await input.press('Enter')
      await page.keyboard.insertText(body)
    }
    // The first editor unmounts on navigation. The second still has debounced writes when quit starts.
    await app.close()
    app = await launch()
    page = await app.firstWindow()
    await page.waitForSelector('nav')
    await navTo(page, /^笔记/)
    const expand = page.getByTestId('sidebar-expand-pin')
    if (await expand.isVisible()) await expand.click()
    for (const { title, body } of samples) {
      const rows = await page.evaluate((search) => window.jiwei.notes.list({ search }), body)
      expect(rows.map((note) => note.title)).toEqual([title])
      await page.getByText(title, { exact: true }).first().click()
      await expect(page.getByPlaceholder('笔记标题')).toHaveValue(title)
      await expect(page.locator('.cornell-body').first()).toHaveText(body)
    }
  } finally {
    await app.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
