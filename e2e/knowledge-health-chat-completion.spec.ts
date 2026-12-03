import { createServer } from 'node:http'
import { writeFile } from 'node:fs/promises'
import { test, expect } from './fixtures/knowledgeHealthApp'
import { navTo } from './fixtures/nav'
import { writeOpenAiCompletion } from './fixtures/openaiResponse'
import type { ChatMessage } from '../src/shared/types'
type TransportSummary = {
  schemaVersion: 'model-transport-summary-v1'
  captureState: 'partial' | 'not_collected'
  detailState: 'not_retained'
  observedAttempts: number
  httpAcceptedAttempts: number
  unknownTextMatches: number
}

// Loopback protocol peers verify completion, UI and persistence, not model quality.
// The frozen Q0 corpus is evaluated separately against the real provider.
test('ordinary chat exposes incomplete tool turns, retains history and can continue after errors and choices', async ({ health }) => {
  test.setTimeout(120_000)
  let mode: 'tools' | 'last-answer' | 'choices' | 'answer' | 'cancel' = 'tools',
    calls = 0
  const facts: { mode: string; sequence: number; toolsAvailable: boolean }[] = [],
    rendererErrors: string[] = [],
    server = createServer((request, response) => {
      let raw = ''
      request.on('data', (chunk) => (raw += chunk))
      request.on('end', () => {
        const body = JSON.parse(raw) as { stream?: boolean; tools?: { function: { name: string } }[] }
        if (!body.stream) {
          writeOpenAiCompletion(
            response,
            {
              id: 'completion-title',
              object: 'chat.completion',
              created: 1,
              model: 'deepseek-flash',
              choices: [{ index: 0, message: { role: 'assistant', content: '完成状态工程验证' }, finish_reason: 'stop' }]
            },
            false
          )
          return
        }
        const sequence = ++calls
        facts.push({ mode, sequence, toolsAvailable: body.tools?.some((tool) => tool.function.name === 'knowledge_search') ?? false })
        if (mode === 'cancel') {
          response.writeHead(200, { 'content-type': 'text/event-stream' })
          response.write(
            `data: ${JSON.stringify({
              id: 'partial-cancel',
              object: 'chat.completion.chunk',
              created: 1,
              model: 'deepseek-flash',
              choices: [{ index: 0, delta: { role: 'assistant', content: '取消前的部分正文' }, finish_reason: null }]
            })}\n\n`
          )
          return
        }
        const tool = mode === 'tools' || (mode === 'last-answer' && sequence < 10),
          choices = mode === 'choices',
          call = {
            id: `completion-read-${sequence}`,
            type: 'function' as const,
            function: choices
              ? { name: 'ask_user', arguments: JSON.stringify({ question: '选择受控范围', options: ['范围甲', '范围乙'] }) }
              : { name: 'knowledge_search', arguments: JSON.stringify({ query: '受控完成边界，不使用外部材料' }) }
          }
        writeOpenAiCompletion(
          response,
          {
            id: `completion-${sequence}`,
            object: 'chat.completion',
            created: 1,
            model: 'deepseek-flash',
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: tool || choices ? null : '这是实际传输返回的最终回答。',
                  ...(tool || choices ? { tool_calls: [call] } : {})
                },
                finish_reason: tool || choices ? 'tool_calls' : 'stop'
              }
            ],
            usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 }
          },
          true
        )
      })
    })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
    route = async () =>
      health.app.evaluate(
        ({ session }, url) =>
          session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://api.deepseek.com/v1/*'] }, (details, callback) =>
            callback({ redirectURL: details.url.replace('https://api.deepseek.com/v1', url) })
          ),
        url
      )
  let conversationId = ''
  const read = async () =>
      health.page.evaluate(async (id) => {
        const conversation = id || (await window.jiwei.chat.conversations())[0]?.id
        return conversation ? window.jiwei.chat.messages(conversation) : []
      }, conversationId),
    submit = async (text: string) => {
      const input = health.page.getByRole('textbox').last()
      await input.fill(text)
      await input.press('Enter')
      await expect.poll(async () => (await read()).some((message) => message.role === 'user' && message.content === text)).toBe(true)
      conversationId = (await read())[0].conversationId
    },
    terminal = async () => {
      let message: ChatMessage | undefined
      await expect
        .poll(async () => {
          message = (await read()).at(-1)
          return message?.role === 'assistant' && message.status !== 'streaming'
        })
        .toBe(true)
      return message!
    }
  const transportSummary = async (messageId: string) =>
    health.app.evaluate(({ app }, messageId) => {
      const { createRequire } = process.getBuiltinModule('module'),
        path = process.getBuiltinModule('path')
      const Database = createRequire(path.join(app.getAppPath(), 'package.json'))('better-sqlite3')
      const db = new Database(path.join(app.getPath('userData'), 'data', 'jiwei.db'), { readonly: true })
      try {
        const row = db.prepare('SELECT context FROM messages WHERE id=?').get(messageId) as { context: string } | undefined
        return row ? (JSON.parse(row.context).modelTransport ?? null) : null
      } finally {
        db.close()
      }
    }, messageId) as Promise<TransportSummary | null>
  try {
    health.page.on('pageerror', (error) => rendererErrors.push(error.message))
    await route()
    await health.page.evaluate(async () => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      const provider = await window.jiwei.providers.save({
        kind: 'deepseek',
        name: '本地协议工程验证',
        baseUrl: 'https://api.deepseek.com/v1',
        apiKey: 'controlled-test-key',
        models: ['deepseek-flash'],
        modelCaps: { 'deepseek-flash': { vision: false, tools: true, tier: 'strong' } }
      })
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({
        ai: { ...settings.ai, chat: { providerId: provider.id, model: 'deepseek-flash' }, effort: 'off' },
        retrieval: { autoUpgrade: false, mode: 'off' }
      })
    })
    await navTo(health.page, /积微助手/)
    await submit('请检索受控材料后回答完成边界问题。')
    const incomplete = await terminal()
    expect(calls).toBe(10)
    expect(facts.every((fact) => fact.toolsAvailable)).toBe(true)
    expect(incomplete).toMatchObject({ status: 'error', content: '' })
    expect(incomplete.error).toContain('CHAT_NO_FINAL_ANSWER')
    expect(incomplete.usage).toMatchObject({ inputTokens: 40, outputTokens: 20 })
    expect(incomplete.steps).toHaveLength(10)
    expect(await transportSummary(incomplete.id)).toMatchObject({
      schemaVersion: 'model-transport-summary-v1',
      captureState: 'partial',
      detailState: 'not_retained',
      observedAttempts: 10,
      httpAcceptedAttempts: 10,
      unknownTextMatches: 0
    })
    await expect(health.page.locator(`[data-message-id="${incomplete.id}"]`)).toContainText('未生成最终回答')
    mode = 'last-answer'
    calls = 0
    await submit('请完成下一次受控请求。')
    const answered = await terminal()
    expect(calls).toBe(10)
    expect(answered).toMatchObject({ status: 'done', error: null, content: '这是实际传输返回的最终回答。' })
    await expect(health.page.locator(`[data-message-id="${answered.id}"]`)).toContainText(answered.content)
    mode = 'choices'
    calls = 0
    await submit('请给出可选范围。')
    const choice = await terminal()
    expect(calls).toBe(1)
    expect(choice).toMatchObject({ status: 'done', error: null, content: '' })
    const choiceMessage = health.page.locator(`[data-message-id="${choice.id}"]`)
    await expect(choiceMessage.getByRole('button', { name: '范围甲', exact: true })).toBeVisible()
    mode = 'answer'
    calls = 0
    await choiceMessage.getByRole('button', { name: '范围甲', exact: true }).click()
    await expect.poll(async () => (await read()).filter((message) => message.role === 'assistant').length).toBe(4)
    const continued = await terminal()
    expect(continued).toMatchObject({ status: 'done', content: '这是实际传输返回的最终回答。' })
    expect(calls).toBe(1)
    mode = 'cancel'
    calls = 0
    await submit('请开始一段可以取消的回答。')
    await expect(health.page.locator('.chat-md').last()).toContainText('取消前的部分正文')
    await health.page.getByRole('button', { name: '停止生成', exact: true }).click()
    const stopped = await terminal()
    expect(calls).toBe(1)
    expect(stopped).toMatchObject({ status: 'stopped', error: null, content: '取消前的部分正文' })
    await expect(health.page.locator(`[data-message-id="${stopped.id}"]`)).toContainText('已停止')
    server.closeAllConnections()
    const before = await read()
    const summaries = await Promise.all(
      before
        .filter((message) => message.role === 'assistant')
        .map(async (message) => ({
          messageId: message.id,
          summary: await transportSummary(message.id)
        }))
    )
    await health.restart()
    expect(await read()).toEqual(before)
    for (const item of summaries) expect(await transportSummary(item.messageId)).toEqual(item.summary)
    expect(rendererErrors).toEqual([])
    await writeFile(
      test.info().outputPath('completion-evidence.json'),
      JSON.stringify(
        {
          kind: 'controlled-protocol-engineering',
          qualityEvaluation: false,
          humanAcceptance: false,
          requests: facts,
          conversationId,
          messages: before,
          transportSummaries: summaries,
          rendererErrors,
          persistedAcrossRestart: true
        },
        null,
        2
      )
    )
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
