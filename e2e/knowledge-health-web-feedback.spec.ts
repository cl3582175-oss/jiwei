import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { launchRagApp } from './fixtures/ragApp'
import { WebRetrievalFixture } from './fixtures/webRetrievalServer'
import { navTo } from './fixtures/nav'
import type { inspectAnswerFeedback } from './fixtures/knowledgeHealthFeedbackEvidence'

test('web page and search citations accept referenced feedback and retain only an unavailable report after URL revocation', async () => {
  test.setTimeout(120000)
  const directory = process.env.JIWEI_TRACE_OUTPUT
      ? resolve(process.env.JIWEI_TRACE_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'rag-health-web-feedback-')),
    fixture = await new WebRetrievalFixture().start(),
    cache = join(directory, 'empty-cache'),
    helper = join(directory, 'trace-evidence.cjs'),
    previous = Object.fromEntries(
      ['JIWEI_TEST_NETWORK', 'JIWEI_SEARCH_BASE', 'JIWEI_TEST_MODEL_CACHE_ROOT'].map((key) => [key, process.env[key]])
    ),
    errors: string[] = [],
    observations: Record<string, unknown>[] = []
  mkdirSync(cache, { recursive: true })
  process.env.JIWEI_TEST_NETWORK = '1'
  process.env.JIWEI_SEARCH_BASE = fixture.base + '/search'
  process.env.JIWEI_TEST_MODEL_CACHE_ROOT = cache
  await build({
    entryPoints: ['e2e/fixtures/knowledgeHealthFeedbackEvidence.ts'],
    outfile: helper,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@shared': resolve('src/shared') },
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(resolve('package.json'))});` }
  })
  let app = await launchRagApp(directory),
    page = await app.firstWindow(),
    passed = false
  const route = async () => {
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await app.evaluate(({ session }, origin) => {
      session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://api.deepseek.com/v1/*'] }, (details, callback) =>
        callback({ redirectURL: details.url.replace('https://api.deepseek.com/v1', origin + '/v1') })
      )
    }, fixture.base)
  }
  const open = async (conversationId: string) => {
    await navTo(page, /积微助手/)
    await page.locator(`[data-conversation-id="${conversationId}"] [data-sidebar-row]`).click()
    await expect(page.getByTestId('web-cite-chip')).toBeVisible()
    await page.getByTestId('chat-check-answer').click()
    await expect(page.getByTestId('health-evidence-answer')).toBeVisible()
  }
  const inspect = async (messageId: string) => {
    const observation = await app.evaluate(
      async (_electron, input) => {
        const read = process.getBuiltinModule('module').createRequire(input.helper)(input.helper) as {
          inspectAnswerFeedback: typeof inspectAnswerFeedback
        }
        return read.inspectAnswerFeedback(input.directory, input.messageId)
      },
      { helper, directory, messageId }
    )
    expect(observation.connectionReadOnly).toBe(true)
    expect(observation.changesAfter).toEqual(observation.changesBefore)
    expect(observation.messageHash).not.toBeNull()
    return observation
  }
  try {
    await route()
    const providerId = await page.evaluate(async () => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({
        capture: { ...settings.capture, daily: false },
        browser: { ...settings.browser, proactivity: 'quiet' },
        ai: { ...settings.ai, embedding: { mode: 'cloud', providerId: null, model: null } },
        retrieval: { mode: 'auto', cautious: false, academic: false, preferZh: 'tavily', preferEn: 'tavily', autoUpgrade: false }
      })
      await window.jiwei.retrieval.saveBackend({ id: 'tavily', enabled: true, key: 'controlled-feedback-search' })
      return (
        await window.jiwei.providers.save({
          kind: 'deepseek',
          name: 'Controlled web feedback',
          baseUrl: 'https://api.deepseek.com/v1',
          apiKey: 'controlled-feedback-model',
          models: ['deepseek-flash'],
          modelCaps: { 'deepseek-flash': { tools: true } }
        })
      ).id
    })
    const active = (await page.evaluate(() => window.jiwei.vaults.list())).find((vault) => vault.active)!,
      answers: { conversationId: string; messageId: string; evidenceId: string; note: string; before: string }[] = []
    for (const branch of ['page', 'snippet'] as const) {
      const url = fixture.base + '/page-' + (branch === 'page' ? 'static' : 'snippet'),
        note = 'USER_AUTHORED_' + branch.toUpperCase() + '_REFERENCE_FEEDBACK'
      fixture.reset(
        branch === 'page'
          ? [{ name: 'read_url', args: { url } }, { text: '网页测试版本为九，升级前保存配置。[1]' }]
          : [{ name: 'web_search', args: { query: 'public feedback source' } }, { text: '搜索摘要说明测试版本九。[1]' }]
      )
      fixture.pageTexts.set('/page-static', '网页测试版本为九，升级前保存配置。'.repeat(30))
      fixture.searchResults = [{ url, title: 'Public feedback source', snippet: '搜索摘要说明测试版本九。' }]
      const turn = await page.evaluate(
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
        { providerId, text: branch === 'page' ? '请读取\n' + url + '\n说明升级步骤并引用。' : '请联网搜索公开版本并引用搜索摘要。' }
      )
      await expect
        .poll(
          async () =>
            (await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).find(
              (message) => message.id === turn.assistantMessageId
            )?.status
        )
        .toBe('done')
      const message = (await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).find(
          (message) => message.id === turn.assistantMessageId
        )!,
        citation = message.citations[0]
      expect(message.citations).toHaveLength(1)
      expect(citation).toMatchObject({ parentType: 'web', binding: { state: 'sent' } })
      if (citation.binding?.state !== 'sent' || citation.binding.evidenceRef.type !== 'evidence')
        throw new Error('ACTUAL_WEB_EVIDENCE_REQUIRED')
      const before = (await inspect(message.id)).messageHash!,
        settings = await page.evaluate(() => window.jiwei.settings.get()),
        requests = fixture.models.length
      await open(turn.conversation.id)
      await page.getByTestId('feedback-evidence-choice').check()
      await page.getByLabel('反馈备注', { exact: true }).fill(note)
      await page.getByRole('button', { name: '提交反馈', exact: true }).click()
      await expect(page.getByTestId('health-feedback-record')).toHaveCount(1)
      await expect(page.getByTestId('health-feedback-record')).toContainText(note)
      const view = await page.evaluate((input) => window.jiwei.knowledgeHealth.answerEvidence(input), {
        vaultId: active.id,
        messageId: message.id
      })
      expect(view).toMatchObject({
        ok: true,
        data: { feedback: [{ state: 'available', persistence: 'local', note, evidenceRefs: [citation.binding.evidenceRef.evidenceId] }] }
      })
      expect(await page.evaluate(() => window.jiwei.settings.get())).toEqual(settings)
      expect((await inspect(message.id)).messageHash).toBe(before)
      expect(fixture.models).toHaveLength(requests)
      answers.push({
        conversationId: turn.conversation.id,
        messageId: message.id,
        evidenceId: citation.binding.evidenceRef.evidenceId,
        note,
        before
      })
      observations.push({ branch, savedWithActualEvidenceId: true, modelRequests: requests })
      await page.getByRole('button', { name: '返回原回答', exact: true }).click()
    }
    const requests = fixture.models.length
    await app.close()
    app = await launchRagApp(directory)
    page = await app.firstWindow()
    await route()
    for (const answer of answers) {
      await open(answer.conversationId)
      await expect(page.getByTestId('health-feedback-record')).toContainText(answer.note)
      expect((await inspect(answer.messageId)).messageHash).toBe(answer.before)
      await page.getByRole('button', { name: '返回原回答', exact: true }).click()
    }
    await page.evaluate(async () => {
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({ browser: { ...settings.browser, aiBlockedSites: ['127.0.0.1'] } })
    })
    for (const answer of answers) {
      const denied = await page.evaluate((input) => window.jiwei.knowledgeHealth.submitFeedback(input), {
        vaultId: active.id,
        messageId: answer.messageId,
        type: 'other' as const,
        note: 'DENIED_AFTER_URL_EXCLUSION',
        evidenceRefs: [answer.evidenceId]
      })
      expect(denied.ok).toBe(false)
    }
    await page.evaluate(async () => {
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({ browser: { ...settings.browser, aiBlockedSites: [] } })
    })
    for (const answer of answers) {
      await open(answer.conversationId)
      await expect(page.getByTestId('health-feedback-record')).toHaveCount(1)
      await expect(page.getByTestId('health-feedback-record')).not.toContainText(answer.note)
      const view = await page.evaluate((input) => window.jiwei.knowledgeHealth.answerEvidence(input), {
        vaultId: active.id,
        messageId: answer.messageId
      })
      expect(view).toMatchObject({ ok: true, data: { feedback: [{ state: 'restricted', note: null, evidenceRefs: [] }] } })
      const actual = await inspect(answer.messageId)
      expect(actual.messageHash).toBe(answer.before)
      expect(actual.feedbackPayloads).toBe(0)
      await page.getByRole('button', { name: '返回原回答', exact: true }).click()
    }
    expect(fixture.models).toHaveLength(requests)
    expect(errors).toEqual([])
    observations.push({
      branch: 'cold_restart_and_revocation',
      originalAnswersUnchanged: true,
      revokedFeedbackNotRevived: true,
      newModelRequests: 0
    })
    passed = true
  } finally {
    await app.close()
    await fixture.close()
    writeFileSync(
      join(directory, 'web-feedback-ui.json'),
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
