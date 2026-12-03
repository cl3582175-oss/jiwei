import { test, expect } from '@playwright/test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launchRagApp } from './fixtures/ragApp'
import { attachmentModel } from './fixtures/attachment-model'
import { askInApp } from './fixtures/ragChat'

test('unknown counter stops the real chat path before sending, with a persisted actionable error', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'jiwei-context-budget-'))
  const model = await attachmentModel()
  const app = await launchRagApp(directory)
  try {
    const page = await app.firstWindow()
    await page.waitForSelector('nav')
    const providerId = await page.evaluate(
      async (baseUrl) =>
        (
          await window.jiwei.providers.save({
            kind: 'openai',
            name: 'Unknown counter fixture',
            baseUrl,
            apiKey: 'controlled-test-key',
            models: ['unknown-counter'],
            modelCaps: { 'unknown-counter': { context: 65536 } }
          })
        ).id,
      model.url
    )
    const response = await askInApp(page, {
      providerId,
      model: 'unknown-counter',
      text: 'Explain this question.',
      scope: { type: 'items', notes: [], sources: [] }
    })
    expect(response.message.status).toBe('error')
    expect(response.message.error).toContain('BUDGET_UNVERIFIABLE')
    expect(response.message.error).toContain('发送前停止')
    expect(response.message.usage).toBeNull()
    expect(model.requests.filter((request) => request.stream)).toHaveLength(0)
    const saved = await page.evaluate((id) => window.jiwei.chat.messages(id), response.conversationId)
    expect(saved.find((message) => message.id === response.message.id)?.error).toBe(response.message.error)
  } finally {
    await app.close()
    await new Promise<void>((resolve) => model.server.close(() => resolve()))
  }
})
