import { expect, test } from '@playwright/test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { launchRagApp } from './fixtures/ragApp'
import { WebRetrievalFixture } from './fixtures/webRetrievalServer'

test('the last permitted model request asks for an answer after bounded tool reading', async () => {
  test.setTimeout(120000)
  const directory = process.env.JIWEI_TRACE_OUTPUT
      ? resolve(process.env.JIWEI_TRACE_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'rag-bounded-completion-')),
    fixture = await new WebRetrievalFixture().start(),
    cache = join(directory, 'empty-cache'),
    previous = Object.fromEntries(['JIWEI_TEST_NETWORK', 'JIWEI_TEST_MODEL_CACHE_ROOT'].map((key) => [key, process.env[key]])),
    errors: string[] = [],
    observations: Record<string, unknown>[] = []
  mkdirSync(cache, { recursive: true })
  process.env.JIWEI_TEST_NETWORK = '1'
  process.env.JIWEI_TEST_MODEL_CACHE_ROOT = cache
  const app = await launchRagApp(directory),
    page = await app.firstWindow()
  let passed = false
  try {
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await app.evaluate(({ session }, origin) => {
      session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://api.deepseek.com/v1/*'] }, (details, callback) =>
        callback({ redirectURL: details.url.replace('https://api.deepseek.com/v1', origin + '/v1') })
      )
    }, fixture.base)
    const providerId = await page.evaluate(async () => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({
        capture: { ...settings.capture, daily: false },
        browser: { ...settings.browser, proactivity: 'quiet' },
        ai: { ...settings.ai, embedding: { mode: 'cloud', providerId: null, model: null } },
        retrieval: { mode: 'auto', cautious: false, academic: false, autoUpgrade: false }
      })
      return (
        await window.jiwei.providers.save({
          kind: 'deepseek',
          name: 'Controlled bounded completion',
          baseUrl: 'https://api.deepseek.com/v1',
          apiKey: 'controlled-bounded-completion',
          models: ['deepseek-flash'],
          modelCaps: { 'deepseek-flash': { tools: true } }
        })
      ).id
    })
    const url = fixture.base + '/page-static'
    fixture.reset(Array.from({ length: 10 }, () => ({ name: 'read_url', args: { url } })))
    fixture.pageTexts.set('/page-static', 'Bounded reading source: retention is thirteen days and approval is required. '.repeat(25))
    const boundary = fixture.pauseNext((request) => request.path === '/v1/chat/completions' && fixture.models.length === 9),
      turn = await page.evaluate(
        ({ providerId, text }) =>
          window.jiwei.chat.send({
            conversationId: null,
            providerId,
            model: 'deepseek-flash',
            effort: 'off',
            web: 'auto',
            scope: { type: 'none' },
            text
          }),
        { providerId, text: 'Read the source and report only supported facts, with citations.\n' + url }
      ),
      finalRequest = await boundary.reached,
      completionRequested = finalRequest.data.tool_choice === 'none'
    if (completionRequested) fixture.steps[9] = { text: 'LIMITED_FINAL_ANSWER: retention is thirteen days; approval is required. [1]' }
    boundary.release()
    await expect
      .poll(
        async () =>
          (await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).find(
            (message) => message.id === turn.assistantMessageId
          )?.status
      )
      .not.toBe('streaming')
    const message = (await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).find(
      (message) => message.id === turn.assistantMessageId
    )!
    observations.push({
      completionRequested,
      modelRequests: fixture.models.length,
      status: message.status,
      toolSteps: message.steps.map(({ tool, status }) => ({ tool, status })),
      finalCharacters: message.content.length,
      errorCode: message.error?.split(':', 1)[0] ?? null
    })
    expect(completionRequested).toBe(true)
    expect(fixture.models).toHaveLength(10)
    expect(message).toMatchObject({
      status: 'done',
      error: null,
      content: 'LIMITED_FINAL_ANSWER: retention is thirteen days; approval is required. [1]'
    })
    expect(message.steps.filter((step) => step.tool === 'read_url' && !step.id.startsWith('direct-read-'))).toHaveLength(9)
    expect(message.steps.every((step) => step.status === 'done')).toBe(true)
    expect(message.citations).toHaveLength(1)
    expect(message.citations[0]).toMatchObject({ parentType: 'web', binding: { state: 'sent' } })
    expect(errors).toEqual([])
    passed = true
  } finally {
    await app.close()
    await fixture.close()
    writeFileSync(
      join(directory, 'bounded-completion-ui.json'),
      JSON.stringify(
        { passed, observations, errors, controlledProtocolOnly: true, qualityAccepted: false, humanAccepted: false },
        null,
        2
      ) + '\n',
      { flag: 'wx' }
    )
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})
