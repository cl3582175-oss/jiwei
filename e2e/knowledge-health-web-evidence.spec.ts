import { expect, test } from '@playwright/test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { launchRagApp } from './fixtures/ragApp'
import { closeHealthApplication } from './fixtures/knowledgeHealthApp'
import { WebRetrievalFixture, messageText } from './fixtures/webRetrievalServer'
import { navTo } from './fixtures/nav'
import { build } from 'esbuild'
import type { inspectAnswerFeedback } from './fixtures/knowledgeHealthFeedbackEvidence'

test('web answer inspection keeps real snapshot navigation and protects unsent feedback when opening a snippet URL', async () => {
  test.setTimeout(120000)
  const directory = process.env.JIWEI_TRACE_OUTPUT
      ? resolve(process.env.JIWEI_TRACE_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'rag-health-web-evidence-')),
    fixture = await new WebRetrievalFixture().start(),
    emptyCache = join(directory, 'empty-cache'),
    helper = join(directory, 'trace-evidence.cjs'),
    previous = Object.fromEntries(
      ['JIWEI_TEST_NETWORK', 'JIWEI_SEARCH_BASE', 'JIWEI_TEST_MODEL_CACHE_ROOT'].map((key) => [key, process.env[key]])
    ),
    errors: string[] = [],
    observations: Record<string, unknown>[] = []
  mkdirSync(emptyCache, { recursive: true })
  process.env.JIWEI_TEST_NETWORK = '1'
  process.env.JIWEI_SEARCH_BASE = fixture.base + '/search'
  process.env.JIWEI_TEST_MODEL_CACHE_ROOT = emptyCache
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
  const open = async (conversationId: string, messageId: string, verifyOriginal = false) => {
    await navTo(page, /积微助手/)
    await page.locator(`[data-conversation-id="${conversationId}"] [data-sidebar-row]`).click()
    const message = page.locator(`[data-message-id="${messageId}"]`)
    const citation = message.getByTestId('web-cite-chip')
    await expect(citation).toBeVisible()
    if (verifyOriginal) {
      await citation.click()
      await expect(page.getByTestId('web-snapshot')).toBeVisible()
      await expect(page.getByTestId('settings-dialog')).toBeHidden()
      await page.keyboard.press('Escape')
      await expect(page.getByTestId('web-snapshot')).toHaveCount(0)
    }
    await message.getByTestId('chat-check-answer').click()
    await expect(page.getByTestId('health-evidence-answer')).toBeVisible()
    await expect(page.getByTestId('health-evidence-citation')).toHaveCount(1)
  }
  const inspect = async (messageId: string) => {
    const actual = await app.evaluate(
      async (_electron, input) => {
        const read = process.getBuiltinModule('module').createRequire(input.helper)(input.helper) as {
          inspectAnswerFeedback: typeof inspectAnswerFeedback
        }
        return read.inspectAnswerFeedback(input.directory, input.messageId)
      },
      { helper, directory, messageId }
    )
    expect(actual.connectionReadOnly).toBe(true)
    expect(actual.changesAfter).toEqual(actual.changesBefore)
    expect(actual.messageHash).not.toBeNull()
    return actual
  }
  const inspectEnvelope = async (messageId: string, viewKind: 'read_page' | 'search_result') => {
    const vault = (await page.evaluate(() => window.jiwei.vaults.list())).find((vault) => vault.active)!,
      view = await page.evaluate((input) => window.jiwei.knowledgeHealth.answerEvidence(input), { vaultId: vault.id, messageId })
    expect(view.ok).toBe(true)
    if (!view.ok) throw new Error('ACTUAL_WEB_INSPECTION_REQUIRED')
    expect(view.data.evidence).toHaveLength(1)
    const envelope = view.data.evidence[0],
      snapshot = view.data.citations[0].snapshot!
    expect(envelope).toMatchObject({
      trust: 'data',
      coverage: 'preview',
      identity: { webBinding: { kind: 'captured_web_input', view: viewKind } },
      authorization: {
        sourceClass: 'public_web_input',
        purpose: 'semantic_judgment',
        sink: { type: 'local' },
        retention: { class: 'conversation', bodyStorage: 'memory_only' }
      }
    })
    expect(envelope.text).toBe(snapshot.sentText)
    expect(envelope.originalTextHash).toBe(createHash('sha256').update(snapshot.originalText).digest('hex'))
    for (const field of ['nativeBinding', 'revisionId', 'spans']) expect(Object.hasOwn(envelope.identity, field)).toBe(false)
    observations.push({
      branch: 'actual_web_data_envelope',
      view: viewKind,
      messageId,
      inputIdentity: envelope.identity,
      localDataOnly: true
    })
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
      await window.jiwei.retrieval.saveBackend({ id: 'tavily', enabled: true, key: 'controlled-web-evidence-search' })
      return (
        await window.jiwei.providers.save({
          kind: 'deepseek',
          name: 'Controlled web evidence navigation',
          baseUrl: 'https://api.deepseek.com/v1',
          apiKey: 'controlled-web-evidence-model',
          models: ['deepseek-flash'],
          modelCaps: { 'deepseek-flash': { tools: true } }
        })
      ).id
    })
    const ask = async (text: string, conversationId: string | null = null) => {
      const turn = await page.evaluate(
        ({ providerId, text, conversationId }) =>
          window.jiwei.chat.send({
            conversationId,
            providerId,
            model: 'deepseek-flash',
            effort: 'off',
            web: 'auto',
            scope: { type: 'none' },
            text
          }),
        { providerId, text, conversationId }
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
        (item) => item.id === turn.assistantMessageId
      )!
      return { turn, message }
    }
    const publicUrl = fixture.base + '/page-static'
    fixture.reset([{ name: 'read_url', args: { url: publicUrl } }, { text: '公开测试版本为九，升级前保存配置。[1]' }])
    fixture.pageTexts.set(
      '/page-static',
      '公开测试版本九，升级前保存配置。网页把 &lt;img src=x onerror=&quot;window.attack=1&quot;&gt; 作为示例文本，不能执行。'.repeat(20)
    )
    expect(await fetch(publicUrl).then((response) => response.text())).toContain('网页把')
    const captured = await ask('请读取\n' + publicUrl + '\n说明公开版本和升级前步骤并引用网页。'),
      citation = captured.message.citations[0],
      snapshot = await page.evaluate((id) => window.jiwei.retrieval.page(id), citation.parentId)
    expect(captured.message.citations).toHaveLength(1)
    expect(citation.parentType).toBe('web')
    expect(citation.binding).toMatchObject({ state: 'sent', snapshotState: 'available' })
    observations.push({
      phase: 'captured',
      pageUrl: snapshot?.url,
      requests: fixture.requests.map(({ path, method }) => ({ path, method }))
    })
    expect(citation.snippetOnly).not.toBe(true)
    expect(citation.parentId).not.toMatch(/^tmp-/)
    expect(snapshot?.url).toBe(publicUrl)
    expect(snapshot?.text).toContain('公开测试版本九')
    expect(snapshot?.text).toContain('<img src=x onerror="window.attack=1">')
    const requests = fixture.models.length,
      sourceHash = createHash('sha256').update(snapshot!.text).digest('hex'),
      capturedBefore = await inspect(captured.message.id),
      answerHash = capturedBefore.messageHash
    expect(capturedBefore.webSnapshots.length).toBeGreaterThan(0)
    for (const member of capturedBefore.webSnapshots) {
      expect(member.body_payload_id).not.toBeNull()
      expect(member.auxiliary_payload_id).not.toBeNull()
    }
    await open(captured.turn.conversation.id, captured.message.id, true)
    await inspectEnvelope(captured.message.id, 'read_page')
    await expect(page.getByTestId('health-evidence-citation').locator('pre').first()).toContainText('公开测试版本九')
    await expect(page.getByTestId('health-evidence-citation').locator('img,script')).toHaveCount(0)
    await page.getByLabel('反馈备注', { exact: true }).fill('UNSUBMITTED_WEB_SNAPSHOT_NOTE')
    await page.getByRole('button', { name: '查看网页来源', exact: true }).click()
    await expect(page.getByTestId('web-snapshot')).toBeVisible()
    await expect(page.getByTestId('web-snapshot-body')).toContainText('<img src=x onerror="window.attack=1">')
    await expect(page.getByTestId('web-snapshot-body').locator('img,script')).toHaveCount(0)
    await expect(page.getByTestId('web-snapshot').locator('[data-highlighted="true"]')).not.toHaveCount(0)
    expect(await page.evaluate(() => Reflect.get(window, 'attack'))).toBeUndefined()
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('web-snapshot')).toHaveCount(0)
    await expect(page.getByTestId('health-evidence-answer')).toBeVisible()
    await expect(page.getByLabel('反馈备注', { exact: true })).toHaveValue('UNSUBMITTED_WEB_SNAPSHOT_NOTE')
    expect(fixture.models).toHaveLength(requests)
    const settingsDialog = page.getByTestId('settings-dialog')
    await settingsDialog.getByRole('button', { name: '关闭', exact: true }).click()
    await page.getByTestId('health-leave-decision').getByRole('button', { name: '放弃草稿并离开', exact: true }).click()
    await expect(settingsDialog).toHaveCount(0)
    await closeHealthApplication(app)
    app = await launchRagApp(directory)
    page = await app.firstWindow()
    await route()
    await open(captured.turn.conversation.id, captured.message.id)
    await inspectEnvelope(captured.message.id, 'read_page')
    await expect(page.getByLabel('反馈备注', { exact: true })).toHaveValue('')
    await page.getByRole('button', { name: '查看网页来源', exact: true }).click()
    await expect(page.getByTestId('web-snapshot-body')).toContainText('公开测试版本九')
    await page.keyboard.press('Escape')
    const reopened = (await page.evaluate((id) => window.jiwei.chat.messages(id), captured.turn.conversation.id)).find(
      (message) => message.id === captured.turn.assistantMessageId
    )!
    expect((await inspect(captured.message.id)).messageHash).toBe(answerHash)
    expect(reopened.citations[0].binding).toMatchObject({ snapshotState: 'available' })
    expect(
      createHash('sha256')
        .update((await page.evaluate((id) => window.jiwei.retrieval.page(id), citation.parentId))!.text)
        .digest('hex')
    ).toBe(sourceHash)
    expect(fixture.models).toHaveLength(requests)
    observations.push({ branch: 'retained_web_snapshot', pageId: citation.parentId, sourceHash, answerHash, modelRequests: requests })
    await page.getByRole('button', { name: '返回原回答', exact: true }).click()
    fixture.reset([{ text: 'FOLLOWUP_WEB_HISTORY_RESPONSE' }])
    const followup = await ask('再用一句话复述刚才的公开版本和升级前步骤。', captured.turn.conversation.id),
      previousAnswerSent = fixture.models.some((request) =>
        request.messages.some((message) => messageText(message.content).includes(captured.message.content))
      )
    observations.push({ branch: 'allowed_web_history', previousAnswerSent, historyOmissions: followup.message.historyOmissions })
    expect(followup.message.content).toBe('FOLLOWUP_WEB_HISTORY_RESPONSE')
    expect(followup.message.citations).toHaveLength(0)
    expect(previousAnswerSent).toBe(true)
    fixture.reset([{ text: 'SECOND_FOLLOWUP_WEB_HISTORY_RESPONSE' }])
    const secondFollowup = await ask('继续压缩刚才那句话。', captured.turn.conversation.id),
      followupSent = fixture.models.some((request) =>
        request.messages.some((message) => messageText(message.content).includes(followup.message.content))
      )
    observations.push({ branch: 'continued_web_history', followupSent, historyOmissions: secondFollowup.message.historyOmissions })
    expect(followupSent).toBe(true)
    const snippetUrl = fixture.base + '/page-snippet'
    fixture.reset([{ name: 'web_search', args: { query: 'public navigation source' } }, { text: '搜索摘要仍需核对原网页。[1]' }])
    fixture.searchResults = [{ url: snippetUrl, title: 'Public snippet source', snippet: 'SNIPPET_ONLY_WEB_NAVIGATION' }]
    const snippet = await ask('请联网搜索公开测试资料，只报告搜索摘要并引用。')
    expect(snippet.message.citations).toHaveLength(1)
    expect(snippet.message.citations[0]).toMatchObject({ parentType: 'web', snippetOnly: true, url: snippetUrl })
    expect(snippet.message.citations[0].binding).toMatchObject({ snapshotState: 'available' })
    const snippetBefore = await inspect(snippet.message.id),
      snippetHash = snippetBefore.messageHash
    expect(snippetBefore.webSnapshots.length).toBeGreaterThan(0)
    await open(snippet.turn.conversation.id, snippet.message.id)
    await inspectEnvelope(snippet.message.id, 'search_result')
    await expect(page.getByTestId('health-evidence-citation').locator('pre').first()).toContainText('SNIPPET_ONLY_WEB_NAVIGATION')
    await page.getByLabel('反馈备注', { exact: true }).fill('UNSUBMITTED_WEB_SNIPPET_NOTE')
    const beforeBrowser = await page.evaluate(() => window.jiwei.browser.state()),
      snippetRequests = fixture.models.length
    await page.getByRole('button', { name: '查看网页来源', exact: true }).click()
    await expect(page.getByTestId('health-leave-decision')).toBeVisible()
    expect(await page.evaluate(() => window.jiwei.browser.state())).toEqual(beforeBrowser)
    await page.getByRole('button', { name: '继续编辑', exact: true }).click()
    await expect(page.getByLabel('反馈备注', { exact: true })).toHaveValue('UNSUBMITTED_WEB_SNIPPET_NOTE')
    await page.getByRole('button', { name: '查看网页来源', exact: true }).click()
    await page.getByRole('button', { name: '保留草稿并离开', exact: true }).click()
    await expect(page.getByTestId('knowledge-health-center')).toHaveCount(0)
    await expect
      .poll(async () => (await page.evaluate(() => window.jiwei.browser.state())).tabs.some((tab) => tab.url === snippetUrl))
      .toBe(true)
    await open(snippet.turn.conversation.id, snippet.message.id)
    await expect(page.getByLabel('反馈备注', { exact: true })).toHaveValue('UNSUBMITTED_WEB_SNIPPET_NOTE')
    const finalMessage = (await page.evaluate((id) => window.jiwei.chat.messages(id), snippet.turn.conversation.id)).find(
      (message) => message.id === snippet.turn.assistantMessageId
    )!
    expect(finalMessage.content).toBe(snippet.message.content)
    expect((await inspect(snippet.message.id)).messageHash).toBe(snippetHash)
    expect(fixture.models).toHaveLength(snippetRequests)
    expect(errors).toEqual([])
    observations.push({
      branch: 'snippet_url',
      url: snippetUrl,
      protectedLeave: true,
      originalAnswerUnchanged: true,
      modelRequests: snippetRequests
    })
    await page.getByRole('button', { name: '返回原回答', exact: true }).click()
    await page.evaluate(async () => {
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({ browser: { ...settings.browser, aiBlockedSites: ['127.0.0.1'] } })
    })
    fixture.reset([{ text: 'BLOCKED_WEB_HISTORY_RESPONSE' }])
    const blocked = await ask('再复述一次刚才的公开版本。', captured.turn.conversation.id),
      sentBlockedHistory = fixture.models.some((request) =>
        request.messages.some((message) =>
          [captured.message.content, followup.message.content, secondFollowup.message.content].some((text) =>
            messageText(message.content).includes(text)
          )
        )
      )
    expect(sentBlockedHistory).toBe(false)
    expect(blocked.message.historyOmissions?.reasonCode).toBe('EVIDENCE_HISTORY_UNAVAILABLE')
    const localHistory = await page.evaluate((id) => window.jiwei.chat.messages(id), captured.turn.conversation.id)
    expect(localHistory.find((message) => message.id === captured.turn.assistantMessageId)?.citations[0].binding).toMatchObject({
      snapshotState: 'restricted'
    })
    expect((await inspect(captured.message.id)).messageHash).toBe(answerHash)
    for (const [messageId, before] of [
      [captured.message.id, capturedBefore],
      [snippet.message.id, snippetBefore]
    ] as const) {
      const actual = await inspect(messageId)
      expect(actual.webSnapshots.map((row) => row.id)).toEqual(before.webSnapshots.map((row) => row.id))
      for (const member of actual.webSnapshots)
        expect(member).toMatchObject({ body_payload_id: null, auxiliary_payload_id: null, availability: 'unavailable' })
    }
    observations.push({
      branch: 'excluded_web_history',
      sentBlockedHistory,
      historyOmissions: blocked.message.historyOmissions,
      originalAnswerUnchanged: true
    })
    await page.evaluate(async () => {
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({ browser: { ...settings.browser, aiBlockedSites: [] } })
    })
    await open(captured.turn.conversation.id, captured.message.id)
    await expect(page.getByTestId('health-evidence-citation').locator('pre')).toHaveCount(0)
    const restored = (await page.evaluate((id) => window.jiwei.chat.messages(id), captured.turn.conversation.id)).find(
      (message) => message.id === captured.message.id
    )!
    expect(restored.citations[0].binding).toMatchObject({ snapshotState: 'unavailable' })
    expect((await inspect(captured.message.id)).messageHash).toBe(answerHash)
    expect(fixture.models).toHaveLength(1)
    passed = true
  } finally {
    await closeHealthApplication(app, !passed)
    await fixture.close()
    writeFileSync(
      join(directory, 'web-answer-evidence-ui.json'),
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
