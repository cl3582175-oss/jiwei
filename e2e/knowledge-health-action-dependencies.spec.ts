import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { launchRagApp } from './fixtures/ragApp'
import { navTo } from './fixtures/nav'
import { writeOpenAiCompletion } from './fixtures/openaiResponse'
import type { ChatSend } from '../src/shared/schemas'
import { localDay } from '../src/shared/plan'
import type { inspectActionDependencies, inspectDerivedDependencies } from './fixtures/knowledgeHealthDependencyEvidence'
import { skipWithoutLlamaRuntime } from './fixtures/externalResources'

test.skip(process.env.JIWEI_INGEST_MODEL_TEST !== '1', 'Requires the authorized existing local model')
test('actual action tools and both confirmed UI task paths retain lineage through restart, completion and source revocation', async () => {
  skipWithoutLlamaRuntime()
  test.setTimeout(180000)
  const directory = process.env.JIWEI_TRACE_OUTPUT
      ? resolve(process.env.JIWEI_TRACE_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'rag-action-lineage-')),
    helper = join(directory, 'action-evidence.cjs'),
    file = join(directory, 'original.txt'),
    original = 'ACTION_ORIGINAL_SOURCE_SENTINEL. The approved retention period is 13 days.',
    markers = { tool: 'ACTION_TOOL_LOCAL_SENTINEL', list: 'ACTION_UI_LIST_SENTINEL', tasks: 'ACTION_UI_TASKS_SENTINEL' },
    requests: { mode: string; body: unknown }[] = [],
    actionIds: string[] = [],
    messageIds: string[] = [],
    errors: string[] = []
  mkdirSync(directory, { recursive: true })
  writeFileSync(file, original, { flag: 'wx', mode: 0o444 })
  await build({
    stdin: {
      contents:
        "export {inspectActionDependencies,inspectDerivedDependencies} from './e2e/fixtures/knowledgeHealthDependencyEvidence'; export {prepareSemanticEmbeddingResources} from './e2e/fixtures/ragSemanticEvidence'",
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
  let mode: 'create' | 'complete' | 'calendar' | 'overview' | 'revoked' = 'create',
    step = 0,
    targetAction = ''
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (part) => (raw += part))
    request.on('end', () => {
      const body = JSON.parse(raw) as { stream?: boolean }
      step++
      const call =
          mode === 'create' && step === 1
            ? { name: 'action_create', input: { title: markers.tool, due: localDay() } }
            : mode === 'complete' && step === 2
              ? { name: 'action_complete', input: { actionId: targetAction } }
              : mode === 'revoked' && step === 2
                ? { name: 'actions_list', input: { status: 'all', includeMetadata: true } }
                : step === 1
                  ? mode === 'overview'
                    ? { name: 'today_overview', input: {} }
                    : mode === 'calendar' || mode === 'revoked'
                      ? { name: 'plan_list', input: { startAt: Date.now() - 86400000, endAt: Date.now() + 86400000 } }
                      : { name: 'actions_list', input: { status: 'all', includeMetadata: true } }
                  : null,
        ui =
          mode === 'create'
            ? [
                'ACTION_CREATE_REPLY_SENTINEL',
                '```jiwei-ui\n' + JSON.stringify({ type: 'list', checkable: true, items: [{ text: markers.list }] }) + '\n```',
                '```jiwei-ui\n' + JSON.stringify({ type: 'tasks', drafts: [{ title: markers.tasks, due: localDay() }] }) + '\n```'
              ].join('\n\n')
            : mode === 'revoked'
              ? 'A fresh independent reply.'
              : 'ACTION_DERIVED_REPLY_SENTINEL'
      requests.push({ mode, body })
      writeOpenAiCompletion(
        response,
        {
          id: 'controlled-action-lineage',
          object: 'chat.completion',
          created: 1,
          model: 'deepseek-flash',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: call ? null : ui,
                ...(call
                  ? {
                      tool_calls: [
                        {
                          id: `action-${mode}-${step}`,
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
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`
  let app = await launchRagApp(directory, ''),
    page = await app.firstWindow(),
    passed = false
  const owner = <T>(operation: string, args: unknown[]): Promise<T> =>
      app.evaluate(
        (_electron, input) => {
          const probe = process.getBuiltinModule('module').createRequire(input.helper)(input.helper)
          return probe[input.operation](...input.args)
        },
        { helper, operation, args }
      ),
    inspect = () => owner<ReturnType<typeof inspectActionDependencies>>('inspectActionDependencies', [directory, actionIds]),
    messages = () => owner<ReturnType<typeof inspectDerivedDependencies>>('inspectDerivedDependencies', [directory, [], messageIds]),
    route = () =>
      app.evaluate(({ session }, url) => {
        session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://api.deepseek.com/v1/*'] }, (details, callback) =>
          callback({ redirectURL: details.url.replace('https://api.deepseek.com/v1', url) })
        )
      }, url),
    begin = async (input: ChatSend) => {
      step = 0
      const turn = await page.evaluate((input) => window.jiwei.chat.send(input), input)
      await navTo(page, /积微助手/)
      await page.locator(`[data-conversation-id="${turn.conversation.id}"] button[data-sidebar-row]`).click()
      return turn
    },
    finish = async (turn: { conversation: { id: string }; assistantMessageId: string }) => {
      await expect
        .poll(
          async () =>
            (await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).find(
              (message) => message.id === turn.assistantMessageId
            )?.status
        )
        .toBe('done')
      messageIds.push(turn.assistantMessageId)
      return turn
    }
  try {
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await owner('prepareSemanticEmbeddingResources', [])
    const providerId = await page.evaluate(async () => {
        await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
        const settings = await window.jiwei.settings.get()
        await window.jiwei.settings.set({
          ai: { ...settings.ai, localCompute: 'cpu', embedding: { mode: 'local', providerId: null, model: null } }
        })
        await window.jiwei.embedding.installLocal()
        return (
          await window.jiwei.providers.save({
            kind: 'deepseek',
            name: 'Controlled action lineage',
            baseUrl: 'https://api.deepseek.com/v1',
            apiKey: 'controlled-action-key',
            models: ['deepseek-flash']
          })
        ).id
      }),
      source = (await page.evaluate((file) => window.jiwei.sources.importPaths([file]), file)).imported[0],
      base = { conversationId: null, providerId, model: 'deepseek-flash', effort: 'off' as const, web: 'off' as const }
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.sources.indexStatus(id), source.id)).serving, { timeout: 120000 })
      .toBe('ready')
    await route()
    const first = await begin({
      ...base,
      text: '读取资料并创建行动项。',
      scope: { type: 'items', notes: [], sources: [source.id] },
      context: { sourceId: source.id, targets: [] }
    })
    const approval = page.getByTestId('approval-card')
    await expect(approval).toContainText(markers.tool)
    expect(await page.evaluate(() => window.jiwei.actions.list())).toEqual([])
    await page.screenshot({ path: join(directory, 'create-approval.png') })
    await approval.getByRole('button', { name: '允许', exact: true }).click()
    await finish(first)
    expect(requests).toHaveLength(2)
    expect(JSON.stringify(requests[0].body)).toContain(original)
    for (const label of ['变成待办', '新建这些待办']) {
      await page.getByRole('button', { name: label, exact: true }).click()
      await page.getByTestId('ui-confirm').getByRole('button', { name: '确认', exact: true }).click()
      await expect(page.getByTestId('ui-confirm')).toHaveCount(0)
    }
    const local = await page.evaluate(() => window.jiwei.actions.list())
    expect(local.map((action) => action.title).sort()).toEqual(Object.values(markers).sort())
    actionIds.push(...local.map((action) => action.id))
    targetAction = local.find((action) => action.title === markers.tool)!.id
    const before = await inspect()
    for (const action of before.actions) {
      expect(action.payloadMatches).toBe(true)
      expect(action.readable).toBe(true)
      expect(action.graph.completeness).toBe('complete')
      expect(
        action.graph.dependencies.some(
          (dependency) =>
            dependency.parent.type === 'snapshot' &&
            dependency.parent.rootRef.entityType === 'source' &&
            dependency.parent.rootRef.entityId === source.id
        )
      ).toBe(true)
    }
    await page.screenshot({ path: join(directory, 'ui-actions-confirmed.png') })
    await app.close()
    app = await launchRagApp(directory, '')
    page = await app.firstWindow()
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await route()
    const restarted = await inspect()
    expect(restarted.actions).toEqual(before.actions)
    mode = 'complete'
    const readStart = requests.length,
      reading = await begin({ ...base, text: '列出行动项并完成第一项。', scope: { type: 'items', notes: [], sources: [] } })
    await expect(page.getByTestId('approval-card')).toContainText(markers.tool)
    await page.getByTestId('approval-card').getByRole('button', { name: '允许', exact: true }).click()
    await finish(reading)
    expect(requests.length - readStart).toBe(3)
    expect(JSON.stringify(requests[readStart + 1].body)).toContain(markers.tool)
    expect(JSON.stringify(requests[readStart + 2].body)).toContain('已标记完成')
    expect((await page.evaluate(() => window.jiwei.actions.list('done'))).map((action) => action.id)).toEqual([targetAction])
    mode = 'calendar'
    await finish(await begin({ ...base, text: '日历里有哪些行动截止标记？', scope: { type: 'items', notes: [], sources: [] } }))
    expect(JSON.stringify(requests.at(-1)!.body)).toContain(markers.tasks)
    mode = 'overview'
    const overview = await begin({ ...base, text: '今天还有什么行动？', scope: { type: 'items', notes: [], sources: [] } })
    await finish(overview)
    expect(JSON.stringify(requests.at(-1)!.body)).toContain(markers.list)
    expect(JSON.stringify(requests.at(-1)!.body)).toContain(markers.tasks)
    const completed = await inspect(),
      storedMessages = await messages()
    for (const message of storedMessages.messages) {
      expect(message.graph?.completeness).toBe('complete')
      expect(
        message.graph?.dependencies.some(
          (dependency) => dependency.parent.type === 'snapshot' && dependency.parent.rootRef.entityId === source.id
        )
      ).toBe(true)
    }
    await page.evaluate((id) => window.jiwei.sources.update(id, { aiExcluded: true }), source.id)
    const revoked = await inspect()
    expect(revoked.actions.every((action) => !action.readable && action.payloadMatches)).toBe(true)
    expect(revoked.actions.map((action) => action.row)).toEqual(completed.actions.map((action) => action.row))
    mode = 'revoked'
    const afterStart = requests.length,
      later = await begin({
        ...base,
        conversationId: overview.conversation.id,
        text: '再列出目前可以提供给模型的行动项。',
        scope: { type: 'items', notes: [], sources: [] }
      })
    await finish(later)
    const sentAfter = JSON.stringify(requests.slice(afterStart))
    for (const marker of [original, ...Object.values(markers), 'ACTION_CREATE_REPLY_SENTINEL', 'ACTION_DERIVED_REPLY_SENTINEL'])
      expect(sentAfter).not.toContain(marker)
    expect(sentAfter).toContain('omittedInputs')
    expect(sentAfter).toContain('omittedActionInputs')
    expect(sentAfter).toContain('true')
    const after = await inspect(),
      finalMessages = await messages()
    expect(after.actions).toEqual(revoked.actions)
    expect(finalMessages.messages.at(-1)?.omissions?.omittedMessages).toBeGreaterThan(0)
    expect(finalMessages.messages.slice(0, storedMessages.messages.length).map((message) => message.content)).toEqual(
      storedMessages.messages.map((message) => message.content)
    )
    for (const observation of [before, restarted, completed, revoked, after, storedMessages, finalMessages]) {
      expect(observation.readonly).toBe(true)
      expect(observation.changesBefore).toEqual(observation.changesAfter)
    }
    await navTo(page, /复盘/)
    await expect(page.getByTestId('actions-card')).toContainText(markers.list)
    await expect(page.getByTestId('actions-card')).toContainText(markers.tasks)
    await page.screenshot({ path: join(directory, 'revoked-local-actions.png') })
    expect(createHash('sha256').update(readFileSync(file)).digest('hex')).toBe(createHash('sha256').update(original).digest('hex'))
    expect(requests).toHaveLength(12)
    expect(errors).toEqual([])
    writeFileSync(
      join(directory, 'action-observations.json'),
      JSON.stringify({ before, restarted, completed, revoked, after, storedMessages, finalMessages }, null, 2)
    )
    passed = true
  } finally {
    await app.close()
    await new Promise<void>((done) => server.close(() => done()))
    writeFileSync(join(directory, 'action-requests.json'), JSON.stringify(requests, null, 2))
    writeFileSync(
      join(directory, 'action-execution.json'),
      JSON.stringify({ passed, requests: requests.length, rendererErrors: errors, actionIds, messageIds }, null, 2)
    )
  }
})
