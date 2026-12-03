import { test, expect } from '@playwright/test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { retainedTraceScenario, type TraceScenarioPage } from './fixtures/retainedTraceScenario'
import { navTo } from './fixtures/nav'
import { openHealthTab } from './fixtures/knowledgeHealthZeroProvider'
import { exportHealthSafeSummary } from './fixtures/knowledgeHealthDiagnosticExport'

test.skip(process.env.JIWEI_INGEST_MODEL_TEST !== '1', 'Requires the explicitly authorized existing local model')
test('a real chat opens retained observations through Settings, replays without new calls, restores after restart and clears on revocation', async () => {
  test.setTimeout(240000)
  const open = async ({ page, conversationId }: TraceScenarioPage) => {
    await navTo(page, /积微助手/)
    await page.locator(`[data-conversation-id="${conversationId}"] [data-sidebar-row]`).click()
    await page.getByTestId('chat-retrieval-diagnostics').click()
    await expect(page.getByTestId('health-retrieval-tab')).toBeVisible()
    const detail = page.getByTestId('retrieval-run-detail')
    await expect(detail).toBeVisible()
    await expect(detail).not.toContainText(/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/i)
    await expect(page.getByTestId('retrieval-model-attempt')).toContainText('HTTP 已接受')
    await expect(page.getByTestId('retrieval-timeline')).toContainText('阶段完成')
    await expect(page.getByTestId('retrieval-candidates')).toContainText('trace-original')
  }
  await retainedTraceScenario({
    strictLoopbackTransport: true,
    beforeFirstChat: async (page) => {
      await openHealthTab(page, '检索调试')
      const capture = page.getByRole('switch', { name: '为后续聊天记录详细检索过程' })
      await expect(capture).toBeEnabled()
      await expect(capture).not.toBeChecked()
      await capture.click()
      await expect.poll(async () => page.evaluate(async () => (await window.jiwei.settings.get()).retrieval.detailedTraces)).toBe(true)
      expect((await page.evaluate(() => window.jiwei.settings.set({ retrieval: { dailyLimit: 400 } }))).retrieval.detailedTraces).toBe(true)
      await page.keyboard.press('Escape')
      await expect(page.getByTestId('settings-dialog')).toHaveCount(0)
    },
    beforeRestart: async (input) => {
      await open(input)
      const diagnostic = await exportHealthSafeSummary(
        input.app,
        input.page.getByTestId('retrieval-run-detail'),
        test.info().outputPath('retrieval-diagnostic.json')
      )
      expect(JSON.parse(diagnostic)).toEqual({
        format: 1,
        mode: 'safe_summary',
        summary: { target: 'run', status: 'available', evidence: 'omitted' }
      })
      expect(diagnostic).not.toContain(input.runId)
      expect(diagnostic).not.toContain('TRACE-SOURCE-017')
      await input.page.getByRole('radio', { name: '专业', exact: true }).click()
      const scope = input.page.getByTestId('retrieval-run-detail').locator('details').filter({ hasText: '当时的范围与索引' })
      await expect(scope.locator('pre')).toBeHidden()
      await scope.locator('summary').click()
      await expect(scope.locator('pre')).toContainText(/"manifestId": "[0-9a-f-]+"/i)
      await expect(input.page.getByTestId('retrieval-candidates')).toContainText('RRF 分')
      await input.page.getByTestId('retrieval-model-evidence').getByText('证据顺序与版本', { exact: true }).last().click()
      await expect(input.page.getByTestId('retrieval-model-evidence')).toContainText('model-evidence-capture-v1')
      await input.page.getByTestId('retrieval-model-attempt').first().scrollIntoViewIfNeeded()
      await expect(input.page.getByTestId('retrieval-model-attempt').first()).toBeInViewport()
      const png = await input.app.evaluate(async ({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows().find((item) => item.isVisible())
        if (!window) throw new Error('ACTUAL_WINDOW_REQUIRED')
        const image = await window.webContents.capturePage()
        return {
          bytes: image.toPNG().toString('base64'),
          dimensions: image.getSize(),
          bounds: window.getBounds(),
          zoom: window.webContents.getZoomFactor()
        }
      })
      writeFileSync(join(input.directory, 'retrieval-advanced.png'), Buffer.from(png.bytes, 'base64'), { flag: 'wx' })
      writeFileSync(
        join(input.directory, 'retrieval-ui.json'),
        JSON.stringify({ dimensions: png.dimensions, bounds: png.bounds, zoom: png.zoom, qualityAccepted: false, humanAccepted: false }) +
          '\n',
        { flag: 'wx' }
      )
      await input.page.getByRole('radio', { name: '简洁', exact: true }).click()
      await expect(input.page.getByTestId('retrieval-candidates')).not.toContainText('RRF 分')
      await expect(input.page.getByTestId('retrieval-model-evidence')).toContainText('历史证据正文按各来源留存状态读取')
    },
    afterRestart: open,
    afterRevocation: async ({ page }) => {
      await expect(page.getByTestId('retrieval-run-detail')).toHaveCount(0)
      await expect(page.getByTestId('retrieval-model-attempt')).toHaveCount(0)
      await expect(page.getByTestId('health-retrieval-tab')).not.toContainText('TRACE-SOURCE-017')
    }
  })
})
