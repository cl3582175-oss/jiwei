import { expect, test } from '@playwright/test'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { launchRagApp } from './fixtures/ragApp'
import { writeOpenAiCompletion } from './fixtures/openaiResponse'

test('a real process interruption preserves partial output, ends the orphan on restart and permits a new turn without replay', async () => {
  test.setTimeout(120000)
  const directory = process.env.JIWEI_TRACE_OUTPUT
      ? resolve(process.env.JIWEI_TRACE_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'rag-chat-recovery-')),
    partial = 'SAVED_INTERRUPTED_PARTIAL',
    errors: string[] = [],
    previousCache = process.env.JIWEI_TEST_MODEL_CACHE_ROOT,
    emptyCache = join(directory, 'empty-cache')
  mkdirSync(emptyCache, { recursive: true })
  process.env.JIWEI_TEST_MODEL_CACHE_ROOT = emptyCache
  let requests = 0
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (part) => (raw += part))
    request.on('end', () => {
      requests++
      if (requests === 1) {
        response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        const chunk = (content: string) =>
          response.write(
            'data: ' +
              JSON.stringify({
                id: 'interrupted-stream',
                object: 'chat.completion.chunk',
                created: 1,
                model: 'deepseek-flash',
                choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }]
              }) +
              '\n\n'
          )
        chunk(partial.slice(0, 6))
        // Exercise the normal throttled persistence of a stream that continues
        // over time, then kill the process before any provider finish marker.
        const timer = setTimeout(() => chunk(partial.slice(6)), 600)
        response.on('close', () => clearTimeout(timer))
        return
      }
      writeOpenAiCompletion(
        response,
        {
          id: 'recovered-next-turn',
          object: 'chat.completion',
          created: 1,
          model: 'deepseek-flash',
          choices: [{ index: 0, message: { role: 'assistant', content: 'NEXT_TURN_COMPLETED' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 }
        },
        JSON.parse(raw).stream === true
      )
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`
  let app = await launchRagApp(directory),
    page = await app.firstWindow()
  const route = async () => {
    await page.waitForSelector('nav')
    page.on('pageerror', (error) => errors.push(error.message))
    await app.evaluate(({ session }, endpoint) => {
      session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://api.deepseek.com/v1/*'] }, (details, callback) =>
        callback({ redirectURL: details.url.replace('https://api.deepseek.com/v1', endpoint) })
      )
    }, endpoint)
  }
  try {
    await route()
    const providerId = await page.evaluate(async () => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({ ai: { ...settings.ai, embedding: { mode: 'local', providerId: null, model: null } } })
      return (
        await window.jiwei.providers.save({
          kind: 'deepseek',
          name: 'Controlled interrupted output',
          baseUrl: 'https://api.deepseek.com/v1',
          apiKey: 'controlled-interruption-key',
          models: ['deepseek-flash']
        })
      ).id
    })
    const turn = await page.evaluate(
      (providerId) =>
        window.jiwei.chat.send({
          conversationId: null,
          providerId,
          model: 'deepseek-flash',
          effort: 'off',
          text: 'Keep this turn pending.',
          scope: { type: 'none' },
          web: 'off'
        }),
      providerId
    )
    const read = () =>
      page.evaluate(
        ({ conversationId, messageId }) =>
          window.jiwei.chat.messages(conversationId).then((messages) => messages.find((message) => message.id === messageId)),
        { conversationId: turn.conversation.id, messageId: turn.assistantMessageId }
      )
    await expect.poll(async () => (await read())?.content).toBe(partial)
    const before = (await read())!
    expect(before.status).toBe('streaming')
    expect(requests).toBe(1)
    const exited = new Promise<void>((done) => app.process().once('exit', () => done()))
    expect(app.process().kill('SIGKILL')).toBe(true)
    await exited
    await app.close().catch(() => {})
    app = await launchRagApp(directory)
    page = await app.firstWindow()
    await route()
    const recovered = (await read())!
    expect(recovered.status).toBe('error')
    expect(recovered.error).toContain('CHAT_GENERATION_INTERRUPTED')
    expect(recovered.content).toBe(before.content)
    expect(recovered.createdAt).toBe(before.createdAt)
    expect(recovered.steps).toEqual(before.steps)
    expect(recovered.citations).toEqual(before.citations)
    expect(requests).toBe(1)
    const next = await page.evaluate(
      ({ providerId, conversationId }) =>
        window.jiwei.chat.send({
          conversationId,
          providerId,
          model: 'deepseek-flash',
          effort: 'off',
          text: 'Start the next turn.',
          scope: { type: 'none' },
          web: 'off'
        }),
      { providerId, conversationId: turn.conversation.id }
    )
    await expect
      .poll(
        async () =>
          (await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).find(
            (message) => message.id === next.assistantMessageId
          )?.status
      )
      .toBe('done')
    expect(requests).toBe(2)
    expect(errors).toEqual([])
    writeFileSync(
      join(directory, 'recovery-observation.json'),
      JSON.stringify(
        {
          interruptedMessageId: before.id,
          recoveredStatus: recovered.status,
          error: recovered.error,
          savedContentHash: createHash('sha256').update(recovered.content).digest('hex'),
          preservedCreatedAt: recovered.createdAt,
          nextMessageId: next.assistantMessageId,
          requests,
          automaticReplayRequests: 0,
          rendererErrors: errors
        },
        null,
        2
      ) + '\n',
      { flag: 'wx' }
    )
  } finally {
    await app.close().catch(() => {})
    server.closeAllConnections()
    await new Promise<void>((done) => server.close(() => done()))
    if (previousCache === undefined) delete process.env.JIWEI_TEST_MODEL_CACHE_ROOT
    else process.env.JIWEI_TEST_MODEL_CACHE_ROOT = previousCache
  }
})
