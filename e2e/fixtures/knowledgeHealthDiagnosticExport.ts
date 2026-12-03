import { expect, type ElectronApplication, type Locator } from '@playwright/test'
import { mkdir, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { basename, dirname } from 'node:path'

/** Control the native chooser result while exercising actual preview and file publication. */
export async function exportHealthSafeSummary(app: ElectronApplication, surface: Locator, destination: string): Promise<string> {
  await mkdir(dirname(destination), { recursive: true })
  await app.evaluate(({ dialog }, filePath) => {
    const show = dialog.showSaveDialog
    dialog.showSaveDialog = async () => {
      dialog.showSaveDialog = show
      return { canceled: false, filePath }
    }
  }, destination)
  const exporter = surface.getByTestId('health-diagnostic-export')
  await exporter.getByRole('button', { name: '预览诊断摘要', exact: true }).click()
  await expect(exporter.getByTestId('health-diagnostic-export-preview')).toBeVisible()
  expect(existsSync(destination)).toBe(false)
  await exporter.getByRole('button', { name: '选择保存位置', exact: true }).click()
  await expect(exporter).toContainText(basename(destination))
  return readFile(destination, 'utf8')
}
