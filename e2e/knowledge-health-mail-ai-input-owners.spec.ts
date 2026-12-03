import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { build } from 'esbuild'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { launchRagApp } from './fixtures/ragApp'
import { navTo } from './fixtures/nav'
import { writeOpenAiCompletion } from './fixtures/openaiResponse'
import type { inspectLearningStatusDependencies } from './fixtures/knowledgeHealthDependencyEvidence'

test('actual mail tools preserve opaque EML ancestry, omit old AI inputs after account disable and restart, and recover through the real settings UI', async () => {
  test.setTimeout(180000)
  const legacy = process.env.JIWEI_TEST_LEGACY_MAIL_INPUT === '1',
    fixtureSeeds: unknown[] = []
  const directory = process.env.JIWEI_TRACE_OUTPUT
      ? resolve(process.env.JIWEI_TRACE_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'rag-mail-ai-owner-')),
    helper = join(directory, 'mail-ai-observer.cjs'),
    emptyCache = join(directory, 'empty-cache'),
    mailDirectory = join(directory, 'mail-input'),
    mailText = 'MAIL_NATIVE_ACTUAL_BODY_SENTINEL',
    opaqueReply = 'MAIL_NATIVE_OPAQUE_REPLY_SENTINEL',
    requests: unknown[] = [],
    observations: unknown[] = [],
    errors: string[] = [],
    prior = new Map<string, string | undefined>()
  mkdirSync(emptyCache, { recursive: true })
  mkdirSync(mailDirectory, { recursive: true })
  writeFileSync(
    join(mailDirectory, '1-native.eml'),
    'From: Teacher <teacher@example.invalid>\nTo: Learner <learner@example.invalid>\nSubject: Actual native lesson\nDate: Fri, 06 Nov 2026 08:00:00 +0800\nMIME-Version: 1.0\nContent-Type: text/plain; charset=utf-8\n\n' +
      mailText +
      '\n> Old quoted mail must remain omitted.\n'
  )
  await build({
    stdin: {
      contents:
        "export {inspectLearningStatusDependencies} from './e2e/fixtures/knowledgeHealthDependencyEvidence'; export {seedLegacyOpaqueMailMessage} from './e2e/fixtures/legacyMessageFixture'",
      resolveDir: process.cwd(),
      loader: 'ts'
    },
    outfile: helper,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@shared': resolve('src/shared') },
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(resolve('package.json'))});` }
  })
  let accountId = '',
    read = true,
    issued = false,
    passed = false
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (part) => {
      raw += part
    })
    request.on('end', () => {
      const body = JSON.parse(raw) as { stream?: boolean; tools?: { function: { name: string } }[] }
      requests.push(body)
      const call =
        read && !issued && body.tools?.some((tool) => tool.function.name === 'mail_read')
          ? { name: 'mail_read', input: { id: accountId + ':fixture-1:1' } }
          : null
      if (call) issued = true
      writeOpenAiCompletion(
        response,
        {
          id: 'mail-native-' + requests.length,
          object: 'chat.completion',
          created: 1,
          model: 'deepseek-flash',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: call ? null : read ? opaqueReply : 'Independent current answer.',
                ...(call
                  ? {
                      tool_calls: [
                        {
                          id: 'mail-native-call-' + requests.length,
                          type: 'function' as const,
                          function: { name: call.name, arguments: JSON.stringify(call.input) }
                        }
                      ]
                    }
                  : {})
              },
              finish_reason: call ? 'tool_calls' : 'stop'
            }
          ],
          usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 }
        },
        body.stream ?? false
      )
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  for (const [key, value] of [
    ['JIWEI_TEST_MODEL_CACHE_ROOT', emptyCache],
    ['JIWEI_TEST_NETWORK', '1'],
    ['JIWEI_TEST_MAIL', 'fixture'],
    ['JIWEI_TEST_MAIL_DIR', mailDirectory]
  ]) {
    prior.set(key, process.env[key])
    process.env[key] = value
  }
  let app: ElectronApplication | undefined, page: Page | undefined
  const route = () =>
      app!.evaluate(({ session }, endpoint) => {
        session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://api.deepseek.com/v1/*'] }, (details, callback) =>
          callback({ redirectURL: details.url.replace('https://api.deepseek.com/v1', endpoint + '/v1') })
        )
      }, endpoint),
    observe = () =>
      app!.evaluate(
        (_electron, input) => {
          const probe = process.getBuiltinModule('module').createRequire(input.helper)(input.helper)
          return probe.inspectLearningStatusDependencies(input.directory, [])
        },
        { helper, directory }
      ) as Promise<ReturnType<typeof inspectLearningStatusDependencies>>,
    connections = async () => {
      await page!.keyboard.press('ControlOrMeta+,')
      await page!.getByRole('tab', { name: '连接', exact: true }).click()
    }
  try {
    app = await launchRagApp(directory)
    page = await app.firstWindow()
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await route()
    const providerId = await page.evaluate(async () => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      return (
        await window.jiwei.providers.save({
          kind: 'deepseek',
          name: 'Controlled native mail consumer',
          baseUrl: 'https://api.deepseek.com/v1',
          apiKey: 'controlled-native-mail-key',
          models: ['deepseek-flash']
        })
      ).id
    })
    await connections()
    await page.getByTestId('mail-settings').getByRole('button', { name: '添加邮箱', exact: true }).click()
    const form = page.getByTestId('mail-form')
    await form.getByLabel('邮箱名称', { exact: true }).fill('Actual native mail owner')
    await form.getByLabel('邮箱服务', { exact: true }).selectOption('custom')
    await form.getByLabel('IMAP 地址', { exact: true }).fill('imap.example.invalid')
    await form.getByLabel('邮箱账号', { exact: true }).fill('learner@example.invalid')
    await form.getByLabel('授权码或应用专用密码', { exact: true }).fill('controlled-mail-fixture-password')
    await form.getByRole('button', { name: '保存', exact: true }).click()
    await expect.poll(async () => (await page!.evaluate(() => window.jiwei.mail.accounts())).length).toBe(1)
    accountId = (await page.evaluate(() => window.jiwei.mail.accounts()))[0].id
    const send = (conversationId: string | null, text: string) =>
        page!.evaluate((input) => window.jiwei.chat.send(input), {
          conversationId,
          providerId,
          model: 'deepseek-flash',
          effort: 'off' as const,
          web: 'off' as const,
          scope: { type: 'all' as const },
          text,
          context: { targets: [] }
        }),
      finish = async (turn: Awaited<ReturnType<typeof send>>) => {
        await expect
          .poll(
            async () =>
              (await page!.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).find(
                (m) => m.id === turn.assistantMessageId
              )?.status,
            { timeout: 30000 }
          )
          .not.toBe('streaming')
        return (await page!.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).find(
          (m) => m.id === turn.assistantMessageId
        )!
      },
      first = await send(null, 'Read the currently connected mail account.'),
      answer = await finish(first)
    expect(answer.status, answer.error ?? undefined).toBe('done')
    expect(JSON.stringify(requests)).toContain(mailText)
    expect(JSON.stringify(requests)).not.toContain('Old quoted mail must remain omitted.')
    if (legacy) {
      fixtureSeeds.push(
        await app.evaluate(
          (_electron, input) => {
            const fixture = process.getBuiltinModule('module').createRequire(input.helper)(input.helper)
            return fixture.seedLegacyOpaqueMailMessage(input.directory, input.messageId)
          },
          { helper, directory, messageId: first.assistantMessageId }
        )
      )
      await app.close()
      app = await launchRagApp(directory)
      page = await app.firstWindow()
      page.on('pageerror', (error) => errors.push(error.message))
      await page.waitForSelector('nav')
      await route()
      await connections()
    }
    const initial = await observe(),
      saved = initial.messages.find((m) => m.id === first.assistantMessageId)!
    observations.push(initial)
    // The compatibility reader now projects unversioned complete records as
    // unknown even without a step lookup. The original stored bytes stay old.
    expect(JSON.parse(saved.context!).evidenceDependencies.completeness).toBe(legacy ? 'complete' : 'legacy_unknown')
    expect(saved.graph?.completeness).toBe('legacy_unknown')
    expect(saved.readable).toBe(false)
    expect(initial.changesBefore).toEqual(initial.changesAfter)
    await page.locator(`[data-mail-id="${accountId}"]`).getByRole('switch', { name: '启用邮箱', exact: true }).click()
    await expect.poll(async () => (await page!.evaluate(() => window.jiwei.mail.accounts()))[0].enabled).toBe(false)
    read = false
    const boundary = requests.length,
      later = await finish(await send(first.conversation.id, 'Continue with only current authorized inputs.'))
    expect(later.status).toBe('done')
    expect(JSON.stringify(requests.slice(boundary))).not.toContain(mailText)
    expect(JSON.stringify(requests.slice(boundary))).not.toContain(opaqueReply)
    await page.keyboard.press('Escape')
    await navTo(page, /积微助手/)
    await page.locator(`[data-conversation-id="${first.conversation.id}"] button[data-sidebar-row]`).click()
    await expect(page.locator(`[data-message-id="${first.assistantMessageId}"]`)).toContainText(opaqueReply)
    await page.screenshot({ path: join(directory, 'local-mail-history.png') })
    await app.close()
    app = await launchRagApp(directory)
    page = await app.firstWindow()
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await route()
    const afterRestart = requests.length,
      restarted = await finish(await send(first.conversation.id, 'Continue after restarting.'))
    expect(restarted.status).toBe('done')
    expect(JSON.stringify(requests.slice(afterRestart))).not.toContain(mailText)
    expect(JSON.stringify(requests.slice(afterRestart))).not.toContain(opaqueReply)
    const persisted = await observe(),
      previous = persisted.messages.find((m) => m.id === first.assistantMessageId)!
    observations.push(persisted)
    expect(previous.content).toBe(saved.content)
    expect(previous.context).toBe(saved.context)
    expect(previous.graph).toEqual(saved.graph)
    expect(previous.readable).toBe(false)
    expect(persisted.changesBefore).toEqual(persisted.changesAfter)
    await connections()
    await page.locator(`[data-mail-id="${accountId}"]`).getByRole('switch', { name: '启用邮箱', exact: true }).click()
    await expect.poll(async () => (await page!.evaluate(() => window.jiwei.mail.accounts()))[0].enabled).toBe(true)
    read = true
    issued = false
    const resumeBoundary = requests.length,
      recovered = await finish(await send(first.conversation.id, 'Read the current mail after I re-enable the account.'))
    expect(recovered.status).toBe('done')
    expect(JSON.stringify(requests.slice(resumeBoundary))).toContain(mailText)
    const recoveredState = await observe()
    observations.push(recoveredState)
    expect(recoveredState.messages.find((m) => m.id === recovered.id)?.graph?.completeness).toBe('legacy_unknown')
    expect(recoveredState.changesBefore).toEqual(recoveredState.changesAfter)
    await page.screenshot({ path: join(directory, 'mail-account-restored.png') })
    expect(errors).toEqual([])
    passed = true
  } finally {
    writeFileSync(join(directory, 'requests.json'), JSON.stringify(requests, null, 2))
    writeFileSync(join(directory, 'observations.json'), JSON.stringify(observations, null, 2))
    writeFileSync(join(directory, 'fixture-seeds.json'), JSON.stringify(fixtureSeeds, null, 2))
    writeFileSync(
      join(directory, 'summary.json'),
      JSON.stringify(
        {
          passed,
          legacyFixture: legacy,
          modelHttpRequests: requests.length,
          errors,
          actualEmlDecoding: true,
          realImapProviderAcceptance: false
        },
        null,
        2
      )
    )
    if (!passed) await page?.screenshot({ path: join(directory, 'failure.png') }).catch(() => {})
    await app?.close().catch(() => {})
    await new Promise<void>((done) => {
      server.close(() => done())
      server.closeAllConnections()
    })
    for (const [key, value] of prior) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})
