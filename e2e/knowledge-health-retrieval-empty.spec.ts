import { createServer } from 'node:http'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import { test, expect } from './fixtures/knowledgeHealthApp'
import { navTo } from './fixtures/nav'
import { writeOpenAiCompletion } from './fixtures/openaiResponse'

// Genuine ordinary chat and UI with retrieval disabled and no installed local
// model. The loopback peer verifies protocol/UI behavior, not answer quality.
test('chat diagnostics show actual partial capture and explain a record lost at its memory lifetime without starting new requests', async ({
  health
}) => {
  test.setTimeout(90000)
  const errors: string[] = []
  let requests = 0
  const server = createServer((request, response) => {
    requests++
    let raw = ''
    request.on('data', (part) => (raw += part))
    request.on('end', () => {
      const body = JSON.parse(raw) as { stream?: boolean }
      writeOpenAiCompletion(
        response,
        {
          id: 'empty-retrieval-chat',
          object: 'chat.completion',
          created: 1,
          model: 'deepseek-flash',
          choices: [{ index: 0, message: { role: 'assistant', content: '这是一次不检索资料的普通对话。' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 }
        },
        body.stream ?? false
      )
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`
  const route = () =>
    health.app.evaluate(({ session }, url) => {
      session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://api.deepseek.com/v1/*'] }, (details, callback) =>
        callback({ redirectURL: details.url.replace('https://api.deepseek.com/v1', url) })
      )
    }, url)
  try {
    health.page.on('pageerror', (error) => errors.push(error.message))
    await route()
    await health.page.evaluate(async () => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      const provider = await window.jiwei.providers.save({
        kind: 'deepseek',
        name: '本地诊断协议验证',
        baseUrl: 'https://api.deepseek.com/v1',
        apiKey: 'controlled-empty-trace-key',
        models: ['deepseek-flash'],
        modelCaps: { 'deepseek-flash': { vision: false, tools: true, tier: 'strong' } }
      })
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({
        ai: { ...settings.ai, chat: { providerId: provider.id, model: 'deepseek-flash' }, effort: 'off' },
        retrieval: { autoUpgrade: false, mode: 'off' }
      })
    })
    const embedding = await health.page.evaluate(() => window.jiwei.embedding.status())
    expect(embedding).toMatchObject({ mode: 'local', state: 'missing' })
    await navTo(health.page, /积微助手/)
    const input = health.page.getByRole('textbox').last()
    await input.fill('请给出简短说明。')
    await input.press('Enter')
    let conversationId = ''
    await expect
      .poll(async () => {
        const messages = await health.page.evaluate(async () => {
          const conversation = (await window.jiwei.chat.conversations())[0]
          return conversation ? window.jiwei.chat.messages(conversation.id) : []
        })
        conversationId = messages[0]?.conversationId ?? ''
        const last = messages.at(-1)
        return last?.role === 'assistant' ? last.status : null
      })
      .toBe('done')
    await health.page.getByTestId('chat-retrieval-diagnostics').click()
    await expect(health.page.getByTestId('retrieval-run-detail')).toBeVisible()
    await expect(health.page.getByTestId('retrieval-model-attempt')).toContainText('HTTP 已接受')
    await expect(health.page.getByTestId('retrieval-run-detail')).toContainText('部分采集')
    await expect(health.page.getByTestId('retrieval-model-evidence')).toContainText('尚未完整绑定')
    const before = requests
    await health.page.getByRole('radio', { name: '专业', exact: true }).click()
    await health.page.getByTestId('retrieval-model-evidence').getByText('证据顺序与版本', { exact: true }).last().click()
    await expect(health.page.getByTestId('retrieval-model-evidence')).toContainText('model-evidence-capture-v1')
    await health.page.getByRole('button', { name: '重新读取记录', exact: true }).click()
    await expect(health.page.getByTestId('retrieval-model-attempt')).toContainText('HTTP 已接受')
    expect(requests).toBe(before)
    const output = process.env.JIWEI_TRACE_EMPTY_OUTPUT ? resolve(process.env.JIWEI_TRACE_EMPTY_OUTPUT) : null
    if (output) {
      mkdirSync(output, { recursive: true })
      const native = await health.app.evaluate(async ({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows().find((item) => item.isVisible())
        if (!window) throw new Error('NATIVE_WINDOW_REQUIRED')
        const image = await window.webContents.capturePage()
        return { png: image.toPNG().toString('base64'), dimensions: image.getSize(), bounds: window.getBounds() }
      })
      writeFileSync(join(output, 'partial-trace-native.png'), Buffer.from(native.png, 'base64'), { flag: 'wx' })
    }
    await health.restart()
    health.page.on('pageerror', (error) => errors.push(error.message))
    await route()
    await navTo(health.page, /积微助手/)
    await health.page.locator(`[data-conversation-id="${conversationId}"] [data-sidebar-row]`).click()
    await health.page.getByTestId('chat-retrieval-diagnostics').click()
    await expect(health.page.getByTestId('health-retrieval-tab')).toContainText('没有可回放的记录')
    await expect(health.page.getByTestId('retrieval-run-detail')).toHaveCount(0)
    expect(requests).toBe(before)
    expect(errors).toEqual([])
    expect(await health.page.evaluate(() => window.jiwei.embedding.status())).toMatchObject({ mode: 'local', state: 'missing' })
    if (output)
      writeFileSync(
        join(output, 'partial-trace-evidence.json'),
        JSON.stringify(
          {
            kind: 'controlled-protocol-engineering',
            observedEmbeddingBefore: embedding,
            observedEmbeddingAfter: await health.page.evaluate(() => window.jiwei.embedding.status()),
            actualProtocolRequests: requests,
            replayAddedRequests: requests - before,
            memoryRecordAbsentAfterRestart: true,
            rendererErrors: errors,
            mainSha256: createHash('sha256')
              .update(readFileSync(resolve('out/main/index.js')))
              .digest('hex'),
            qualityAccepted: false,
            humanAccepted: false
          },
          null,
          2
        ) + '\n',
        { flag: 'wx' }
      )
  } finally {
    server.closeAllConnections()
    await new Promise<void>((done) => server.close(() => done()))
  }
})
