import type { Page } from '@playwright/test'
import { test, expect } from './fixtures/knowledgeHealthApp'

const names = [
  '通用',
  '关于我',
  '学习',
  'AI 模型',
  '技能',
  '插件',
  '视角',
  '外观',
  '费用与权限',
  '连接',
  '联网搜索',
  '知识库健康中心',
  'AI 任务',
  '发现',
  '数据',
  '浏览器',
  '关于'
]
const internalNames = ['健康概览', '解析与切片', '检索调试', '答案证据', '质量评测', '知识治理']
const emptyPanelMessages: Record<string, string> = {
  检索调试: '没有可回放的记录',
  答案证据: '从一条回答进入证据检查',
  质量评测: '尚无题集',
  知识治理: '请选择来源以读取其谱系。'
}

async function expectSize(page: Page, expanded: boolean) {
  const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
  await expect
    .poll(async () => {
      const box = await page.getByTestId('settings-dialog').boundingBox()
      if (!box) return false
      const width = Math.min(viewport.width * (expanded ? 0.96 : 0.94), expanded ? 1480 : 906)
      const height = Math.min(viewport.height * (expanded ? 0.92 : 0.88), expanded ? 960 : 560, viewport.height - 60)
      return Math.abs(box.width - width) < 2 && Math.abs(box.height - height) < 2
    })
    .toBe(true)
}

// Native shell acceptance only. No health data, editing, checking or publication claims.
test('native Settings retains navigation and hosts six keyboard-accessible health tabs without main navigation', async ({ health }) => {
  const { page } = health
  const rail = page.getByTestId('nav-rail')
  const selectedNavigation = () =>
    rail.locator('[aria-current="page"]').evaluateAll((items) => items.map((item) => item.getAttribute('aria-label')))
  const before = await selectedNavigation()
  const settings = rail.getByRole('button', { name: /^设置/ })
  await settings.click()
  const dialog = page.getByTestId('settings-dialog')
  const navigation = dialog.locator('nav').getByRole('tab')
  await expect(navigation).toHaveText(names)
  await expect(navigation.first()).toBeFocused()
  await expectSize(page, false)
  await navigation.filter({ hasText: '知识库健康中心' }).click()
  const center = page.getByTestId('knowledge-health-center')
  const tabs = center.getByRole('tab')
  await expect(tabs).toHaveText(internalNames)
  const tabTops = await tabs.evaluateAll((items) => items.map((item) => item.getBoundingClientRect().top))
  expect(Math.max(...tabTops) - Math.min(...tabTops)).toBeLessThan(2)
  await expect(center.getByRole('tablist')).toHaveAttribute('aria-orientation', 'horizontal')
  const indicator = await tabs.first().evaluate((element) => {
    const style = getComputedStyle(element, '::after')
    return { width: parseFloat(style.width), height: parseFloat(style.height), bottom: style.bottom, opacity: style.opacity }
  })
  expect(indicator.height).toBe(2)
  expect(indicator.width).toBeGreaterThan(indicator.height)
  expect(indicator.bottom).toBe('-5px')
  expect(indicator.opacity).toBe('1')
  await expectSize(page, false)
  for (const name of internalNames) {
    await center.getByRole('tab', { name, exact: true }).click()
    await expect(center.getByRole('tabpanel')).toHaveCount(1)
    if (name === '健康概览') await expect(center.getByTestId('health-overview').getByLabel('搜索来源名称', { exact: true })).toBeVisible()
    else if (name === '解析与切片') {
      await expect(center.getByTestId('health-parsing').getByLabel('选择来源', { exact: true })).toBeVisible()
      await expect(center.getByRole('tabpanel')).toContainText('选择来源后，可核对已有表示和人工修改')
    } else await expect(center.getByRole('tabpanel')).toContainText(emptyPanelMessages[name])
    await expectSize(page, name === '解析与切片')
    await expect(page.getByRole('dialog')).toHaveCount(1)
  }
  await tabs.first().focus()
  await page.keyboard.press('ArrowRight')
  await expect(tabs.nth(1)).toBeFocused()
  await expect(tabs.nth(5)).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Enter')
  await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true')
  await expectSize(page, true)
  await expect(center).not.toHaveAttribute('data-location-save-state', 'saving')
  await expect(tabs.nth(1)).toBeFocused()
  await navigation.first().click()
  await expectSize(page, false)
  await navigation.filter({ hasText: '知识库健康中心' }).click()
  await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true')
  await expectSize(page, true)

  await navigation.first().click()
  await dialog.getByRole('radio', { name: 'English', exact: true }).click()
  await expect(navigation.first()).toHaveText('General')
  await navigation.filter({ hasText: 'Knowledge Health Center' }).click()
  await expect(tabs).toHaveText([
    'Health overview',
    'Parsing & chunks',
    'Retrieval debugging',
    'Answer evidence',
    'Quality evaluation',
    'Knowledge governance'
  ])
  await center.getByRole('tab', { name: 'Health overview', exact: true }).click()
  await expect(center.getByTestId('health-overview').getByLabel('Search source names', { exact: true })).toBeVisible()
  await center.getByRole('tab', { name: 'Quality evaluation', exact: true }).click()
  await expect(center.getByRole('button', { name: 'Prepare questions', exact: true })).toBeVisible()
  await expect(center.getByRole('tabpanel')).toContainText('No datasets yet')
  await center.getByRole('tab', { name: 'Retrieval debugging', exact: true }).click()
  await expect(center.getByRole('tabpanel')).toContainText('No replayable record')

  await navigation.first().click()
  await dialog.getByRole('radio', { name: '简体中文', exact: true }).click()
  await expect(navigation).toHaveText(names)
  await navigation.filter({ hasText: '知识库健康中心' }).click()
  await expect(tabs).toHaveText(internalNames)
  await dialog.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect(settings).toBeFocused()
  // Settings interactions must not change the selected underlying navigation.
  expect(await selectedNavigation()).toEqual(before)
})

test('manual expansion survives parsing round trips and original settings restore default dimensions', async ({ health }) => {
  const { page } = health
  await page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
  const dialog = page.getByTestId('settings-dialog')
  await dialog.locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
  const center = page.getByTestId('knowledge-health-center')
  await center.getByRole('button', { name: '展开工作区' }).click()
  await expectSize(page, true)
  await center.getByRole('tab', { name: '解析与切片' }).click()
  await expect(center.getByRole('button', { name: '恢复工作区尺寸' })).toHaveCount(0)
  await center.getByRole('tab', { name: '健康概览' }).click()
  await expectSize(page, true)
  await center.getByRole('button', { name: '恢复工作区尺寸' }).click()
  await expectSize(page, false)
  await center.getByRole('tab', { name: '解析与切片' }).click()
  await expectSize(page, true)
  await center.getByRole('tab', { name: '答案证据' }).click()
  await expectSize(page, false)
  await dialog.locator('nav').getByRole('tab', { name: '关于', exact: true }).click()
  await expectSize(page, false)
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await page.keyboard.press('Meta+,')
  await expect(dialog.locator('nav').getByRole('tab', { name: '关于', exact: true })).toBeFocused()
  await expectSize(page, false)
})
