import { expect, test } from '@playwright/test'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { launchRagApp } from './fixtures/ragApp'
import { writeOpenAiCompletion } from './fixtures/openaiResponse'

test('actual SDK failure diagnostics exclude response bodies while local errors survive restart and independent chat recovers', async () => {
  test.setTimeout(120000)
  const directory = process.env.JIWEI_TRACE_OUTPUT
      ? resolve(process.env.JIWEI_TRACE_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'rag-chat-diagnostics-')),
    sentinel = 'NATIVE_DIAGNOSTIC_PRIVATE_ERROR_SENTINEL',
    requests: { roles: string[]; reusedFailure: boolean }[] = [],
    errors: string[] = []
  mkdirSync(directory, { recursive: true })
  const emptyCache = join(directory, 'empty-cache'),
    previousCache = process.env.JIWEI_TEST_MODEL_CACHE_ROOT
  mkdirSync(emptyCache, { recursive: true })
  process.env.JIWEI_TEST_MODEL_CACHE_ROOT = emptyCache
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (part) => {
      raw += part
    })
    request.on('end', () => {
      const body = JSON.parse(raw) as { stream?: boolean; messages?: { role?: string; content?: unknown }[] }
      requests.push({ roles: (body.messages ?? []).map((message) => message.role ?? 'unknown'), reusedFailure: raw.includes(sentinel) })
      if (requests.length === 1) {
        response.writeHead(400, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: { message: sentinel } }))
        return
      }
      writeOpenAiCompletion(
        response,
        {
          id: 'controlled-diagnostic-recovery',
          object: 'chat.completion',
          created: 1,
          model: 'deepseek-flash',
          choices: [{ index: 0, message: { role: 'assistant', content: 'Independent recovery completed.' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
        },
        body.stream === true
      )
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
    stderr = { bytes: 0, containsFailure: false }
  let app = await launchRagApp(directory),
    page = await app.firstWindow(),
    closed = false,
    passed = false,
    localErrorPreserved = false,
    fixedDiagnostics = false,
    fileContainsFailure = false
  let processClosed: Promise<void>
  const observe = () => {
    const stream = app.process().stderr
    if (!stream) throw new Error('ISOLATED_STDERR_REQUIRED')
    processClosed = new Promise<void>((done) => app.process().once('close', () => done()))
    let tail = ''
    stream.on('data', (chunk: Buffer | string) => {
      const text = tail + (typeof chunk === 'string' ? chunk : chunk.toString('utf8'))
      stderr.bytes += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length
      stderr.containsFailure ||= text.includes(sentinel)
      tail = text.slice(-sentinel.length)
    })
    page.on('pageerror', (error) => errors.push(error.message))
  }
  const stopApp = async () => {
    await app.close()
    await processClosed
    closed = true
  }
  const redirect = async () => {
    await page.waitForSelector('nav')
    await app.evaluate(({ session }, url) => {
      session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://api.deepseek.com/v1/*'] }, (details, callback) =>
        callback({ redirectURL: details.url.replace('https://api.deepseek.com/v1', url) })
      )
    }, endpoint)
  }
  observe()
  try {
    await redirect()
    const providerId = await page.evaluate(async () => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({ ai: { ...settings.ai, embedding: { mode: 'local', providerId: null, model: null } } })
      return (
        await window.jiwei.providers.save({
          kind: 'deepseek',
          name: 'Controlled diagnostic transport',
          baseUrl: 'https://api.deepseek.com/v1',
          apiKey: 'controlled-diagnostic-key',
          models: ['deepseek-flash']
        })
      ).id
    })
    const first = await page.evaluate(
      (providerId) =>
        window.jiwei.chat.send({
          conversationId: null,
          providerId,
          model: 'deepseek-flash',
          effort: 'off',
          text: 'Controlled first request.',
          scope: { type: 'none' },
          web: 'off'
        }),
      providerId
    )
    await expect
      .poll(
        async () =>
          (await page.evaluate((id) => window.jiwei.chat.messages(id), first.conversation.id)).find(
            (message) => message.id === first.assistantMessageId
          )?.status
      )
      .toBe('error')
    const failed = (await page.evaluate((id) => window.jiwei.chat.messages(id), first.conversation.id)).find(
      (message) => message.id === first.assistantMessageId
    )!
    expect(failed.error?.includes(sentinel)).toBe(true)
    await stopApp()
    app = await launchRagApp(directory)
    closed = false
    page = await app.firstWindow()
    observe()
    await redirect()
    const retained = (await page.evaluate((id) => window.jiwei.chat.messages(id), first.conversation.id)).find(
      (message) => message.id === first.assistantMessageId
    )!
    expect(retained).toMatchObject({ status: 'error', error: failed.error })
    localErrorPreserved = retained.error === failed.error
    const next = await page.evaluate(
      ({ providerId, conversationId }) =>
        window.jiwei.chat.send({
          conversationId,
          providerId,
          model: 'deepseek-flash',
          effort: 'off',
          text: 'An independent recovery question.',
          scope: { type: 'none' },
          web: 'off'
        }),
      { providerId, conversationId: first.conversation.id }
    )
    await expect
      .poll(
        async () =>
          (await page.evaluate((id) => window.jiwei.chat.messages(id), first.conversation.id)).find(
            (message) => message.id === next.assistantMessageId
          )?.status
      )
      .toBe('done')
    expect(requests).toHaveLength(2)
    expect(requests.every((request) => !request.reusedFailure)).toBe(true)
    await stopApp()
    const logFiles = readdirSync(join(directory, 'logs'), { withFileTypes: true }).filter((entry) => entry.isFile())
    expect(logFiles.length).toBeGreaterThan(0)
    const logs = logFiles.map((entry) => readFileSync(join(directory, 'logs', entry.name), 'utf8')).join('\n')
    fileContainsFailure = logs.includes(sentinel)
    fixedDiagnostics = logs.includes('MODEL_REQUEST_FAILED') && logs.includes('CHAT_GENERATION_FAILED')
    expect(stderr.containsFailure).toBe(false)
    expect(fileContainsFailure).toBe(false)
    expect(fixedDiagnostics).toBe(true)
    expect(errors).toEqual([])
    passed = true
  } finally {
    if (!closed) await stopApp()
    server.closeAllConnections()
    await new Promise<void>((done) => server.close(() => done()))
    writeFileSync(
      join(directory, 'diagnostic-evidence.json'),
      JSON.stringify(
        {
          passed,
          requests,
          stderr,
          localErrorPreserved,
          fileContainsFailure,
          fixedDiagnostics,
          errors,
          controlledProtocolOnly: true,
          realProviderAccepted: false,
          humanAccepted: false
        },
        null,
        2
      ),
      { flag: 'wx' }
    )
    if (previousCache === undefined) delete process.env.JIWEI_TEST_MODEL_CACHE_ROOT
    else process.env.JIWEI_TEST_MODEL_CACHE_ROOT = previousCache
  }
})
