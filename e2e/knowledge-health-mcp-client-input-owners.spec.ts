import { INPUT_LINEAGE_PROTOCOL } from '../src/shared/ragCore'
import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { build } from 'esbuild'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { launchRagApp } from './fixtures/ragApp'
import { navTo } from './fixtures/nav'
import { writeOpenAiCompletion } from './fixtures/openaiResponse'
import type { inspectLearningStatusDependencies, inspectDerivedDependencies } from './fixtures/knowledgeHealthDependencyEvidence'

test('actual HTTP MCP client stops a revoked in-flight result, recovers through settings, and preserves unknown history through restart', async () => {
  test.setTimeout(180000)
  const directory = process.env.JIWEI_TRACE_OUTPUT
      ? resolve(process.env.JIWEI_TRACE_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'rag-mcp-client-owner-')),
    helper = join(directory, 'mcp-client-observer.cjs'),
    emptyCache = join(directory, 'empty-cache'),
    serverName = 'Native MCP input owner',
    description = 'NATIVE_MCP_CLIENT_DESCRIPTION_SENTINEL',
    result = 'NATIVE_MCP_CLIENT_RESULT_SENTINEL',
    opaqueReply = 'NATIVE_MCP_CLIENT_OPAQUE_REPLY_SENTINEL',
    requests: unknown[] = [],
    fixtureSeeds: unknown[] = [],
    calls: unknown[] = [],
    observations: unknown[] = [],
    errors: string[] = [],
    sessions = new Map<string, StreamableHTTPServerTransport>(),
    remotes: McpServer[] = []
  mkdirSync(emptyCache, { recursive: true })
  await build({
    stdin: {
      contents:
        "export {inspectLearningStatusDependencies,inspectDerivedDependencies} from './e2e/fixtures/knowledgeHealthDependencyEvidence'; export {seedLegacyCatalogMessage} from './e2e/fixtures/legacyMessageFixture'",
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
  let mode: 'read' | 'catalog' | 'independent' = 'read',
    issued = false,
    passed = false,
    gate: Promise<void> | null = null,
    release: (() => void) | undefined
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (part) => {
      raw += part
    })
    request.on('end', () => {
      void (async () => {
        const body = raw ? JSON.parse(raw) : undefined
        if (request.url?.startsWith('/v1/')) {
          requests.push(body)
          const name = (body.tools as { function: { name: string } }[] | undefined)?.find((t) => t.function.name.endsWith('__native_read'))
              ?.function.name,
            call = mode === 'read' && !issued && name ? { name, input: { text: 'Actual authorized MCP request' } } : null
          if (call) issued = true
          writeOpenAiCompletion(
            response,
            {
              id: 'native-mcp-client-' + requests.length,
              object: 'chat.completion',
              created: 1,
              model: 'deepseek-flash',
              choices: [
                {
                  index: 0,
                  message: {
                    role: 'assistant',
                    content: call ? null : mode !== 'independent' ? opaqueReply : 'Independent current answer.',
                    ...(call
                      ? {
                          tool_calls: [
                            {
                              id: 'native-mcp-client-call-' + requests.length,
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
          return
        }
        let transport = sessions.get(String(request.headers['mcp-session-id'] ?? ''))
        if (!transport && request.method === 'POST' && isInitializeRequest(body)) {
          const remote = new McpServer({ name: 'Actual native MCP owner fixture', version: '1' })
          remote.registerTool(
            'native_read',
            { description, inputSchema: { text: z.string() }, annotations: { readOnlyHint: true, openWorldHint: false } },
            async (input) => {
              calls.push(input)
              await gate
              return { content: [{ type: 'text' as const, text: result }] }
            }
          )
          transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: randomUUID,
            enableJsonResponse: true,
            onsessioninitialized: (id) => {
              sessions.set(id, transport!)
            }
          })
          remotes.push(remote)
          await remote.connect(transport)
        }
        if (!transport) {
          response.writeHead(400).end()
          return
        }
        await transport.handleRequest(request, response, body)
      })().catch((error) => {
        errors.push('fixture: ' + String(error))
        if (!response.headersSent) response.writeHead(500).end()
      })
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    previousCache = process.env.JIWEI_TEST_MODEL_CACHE_ROOT,
    previousNetwork = process.env.JIWEI_TEST_NETWORK
  process.env.JIWEI_TEST_MODEL_CACHE_ROOT = emptyCache
  process.env.JIWEI_TEST_NETWORK = '1'
  let app: ElectronApplication | undefined, page: Page | undefined
  const route = () =>
      app!.evaluate(({ session }, endpoint) => {
        session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://api.deepseek.com/v1/*'] }, (details, callback) =>
          callback({ redirectURL: details.url.replace('https://api.deepseek.com/v1', endpoint + '/v1') })
        )
      }, endpoint),
    observe = (noteIds: string[] = []) =>
      app!.evaluate(
        (_electron, input) => {
          const probe = process.getBuiltinModule('module').createRequire(input.helper)(input.helper)
          return probe.inspectLearningStatusDependencies(input.directory, input.noteIds)
        },
        { helper, directory, noteIds }
      ) as Promise<ReturnType<typeof inspectLearningStatusDependencies>>,
    observeCopy = (noteId: string) =>
      app!.evaluate(
        (_electron, input) => {
          const probe = process.getBuiltinModule('module').createRequire(input.helper)(input.helper)
          return probe.inspectDerivedDependencies(input.directory, [input.noteId], [])
        },
        { helper, directory, noteId }
      ) as Promise<ReturnType<typeof inspectDerivedDependencies>>,
    connections = async () => {
      await page!.keyboard.press('ControlOrMeta+,')
      await page!.getByRole('tab', { name: '连接', exact: true }).click()
    },
    policy = async (name: '自动' | '禁止') => {
      const card = page!.getByTestId('mcp-server').filter({ hasText: serverName })
      if (!(await card.getByTestId('mcp-tools').isVisible())) await card.getByRole('button', { name: '工具', exact: true }).click()
      await card.locator('[data-testid="mcp-tool"][data-name="native_read"]').getByRole('radio', { name, exact: true }).click()
      await expect(
        card.locator('[data-testid="mcp-tool"][data-name="native_read"]').getByRole('radio', { name, exact: true })
      ).toHaveAttribute('aria-checked', 'true')
    }
  try {
    app = await launchRagApp(directory)
    page = await app.firstWindow()
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await route()
    const providerId = await page.evaluate(async () => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      const provider = await window.jiwei.providers.save({
        kind: 'deepseek',
        name: 'Controlled MCP client transport',
        baseUrl: 'https://api.deepseek.com/v1',
        apiKey: 'controlled-native-mcp-client-key',
        models: ['deepseek-flash']
      })
      return provider.id
    })
    await connections()
    await page.getByTestId('connections-settings').getByRole('button', { name: '添加', exact: true }).click()
    const form = page.getByTestId('mcp-server-form')
    await form.getByLabel('名称', { exact: true }).fill(serverName)
    await form.getByRole('radio', { name: '远程地址', exact: true }).click()
    await form.getByLabel('地址', { exact: true }).fill(endpoint + '/mcp')
    await form.getByRole('button', { name: '保存并连接', exact: true }).click()
    const card = page.getByTestId('mcp-server').filter({ hasText: serverName })
    await expect(card.getByTestId('mcp-server-state')).toHaveText('已连接', { timeout: 30000 })
    gate = new Promise<void>((done) => {
      release = done
    })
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
      interrupted = await send(null, 'Use the connected external read tool.')
    await expect.poll(() => calls.length).toBe(1)
    await policy('禁止')
    release!()
    gate = null
    const rejected = await finish(interrupted)
    expect(rejected.status).not.toBe('done')
    expect(rejected.error).toContain('外部工具的配置或权限已变更')
    expect(JSON.stringify(requests)).not.toContain(result)
    await page.screenshot({ path: join(directory, 'revoked-input.png') })

    await policy('自动')
    issued = false
    const authorized = await send(interrupted.conversation.id, 'Use the currently allowed tool again.'),
      accepted = await finish(authorized)
    expect(accepted.status).toBe('done')
    expect(accepted.content).toContain(opaqueReply)
    expect(JSON.stringify(requests)).toContain(result)
    expect(calls).toHaveLength(2)
    const current = await observe(),
      saved = current.messages.find((m) => m.id === authorized.assistantMessageId)!
    observations.push(current)
    expect(saved.graph?.completeness).toBe('legacy_unknown')
    expect(saved.readable).toBe(false)
    expect(current.changesAfter).toEqual(current.changesBefore)
    await policy('禁止')
    mode = 'independent'
    const boundary = requests.length,
      later = await finish(await send(authorized.conversation.id, 'Continue with current authorized inputs.'))
    expect(later.status).toBe('done')
    expect(JSON.stringify(requests.slice(boundary))).not.toContain(opaqueReply)
    expect(JSON.stringify(requests.slice(boundary))).not.toContain(result)
    expect(JSON.stringify(requests.slice(boundary))).not.toContain(description)
    await page.keyboard.press('Escape')
    await navTo(page, /积微助手/)
    await page.locator(`[data-conversation-id="${authorized.conversation.id}"] button[data-sidebar-row]`).click()
    await expect(page.locator(`[data-message-id="${authorized.assistantMessageId}"]`)).toContainText(opaqueReply)
    const laterMessage = page.locator(`[data-message-id="${later.id}"]`)
    await expect(laterMessage.getByTestId('chat-history-omission')).toContainText('部分历史内容')
    await expect(laterMessage.getByTestId('chat-history-omission')).toContainText('原对话仍保留')
    expect(later).toMatchObject({ historyOmissions: { omittedMessages: 1, reasonCode: 'EVIDENCE_HISTORY_UNAVAILABLE' } })
    expect(accepted).toMatchObject({ historyOmissions: null })
    await expect(page.locator(`[data-message-id="${authorized.assistantMessageId}"]`).getByTestId('chat-history-omission')).toHaveCount(0)
    await page.screenshot({ path: join(directory, 'local-history-retained.png') })

    await app.close()
    app = await launchRagApp(directory)
    page = await app.firstWindow()
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await route()
    const afterRestart = requests.length,
      restarted = await finish(await send(authorized.conversation.id, 'Continue after restarting.'))
    expect(restarted.status).toBe('done')
    expect(JSON.stringify(requests.slice(afterRestart))).not.toContain(opaqueReply)
    expect(JSON.stringify(requests.slice(afterRestart))).not.toContain(result)
    const persisted = await observe(),
      original = persisted.messages.find((m) => m.id === authorized.assistantMessageId)!
    observations.push(persisted)
    expect(original.content).toBe(saved.content)
    expect(original.graph).toEqual(saved.graph)
    expect(original.readable).toBe(false)
    expect(persisted.changesAfter).toEqual(persisted.changesBefore)

    // A real metadata-only input has no recorded tools/call step. Restore the
    // old complete metadata separately, then exercise the product cold.
    await connections()
    await policy('自动')
    mode = 'catalog'
    const catalogStart = requests.length,
      catalogTurn = await send(null, 'Describe the connected tool without calling it.'),
      catalogAnswer = await finish(catalogTurn)
    expect(catalogAnswer.status).toBe('done')
    expect(catalogAnswer.content).toContain(opaqueReply)
    expect(calls).toHaveLength(2)
    expect(JSON.stringify(requests.slice(catalogStart))).toContain(description)
    fixtureSeeds.push(
      await app.evaluate(
        (_electron, input) => {
          const fixture = process.getBuiltinModule('module').createRequire(input.helper)(input.helper)
          return fixture.seedLegacyCatalogMessage(input.directory, input.messageId)
        },
        { helper, directory, messageId: catalogTurn.assistantMessageId }
      )
    )
    const legacyStored = (await observe()).messages.find((message) => message.id === catalogTurn.assistantMessageId)!
    await app.close()
    app = await launchRagApp(directory)
    page = await app.firstWindow()
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await route()
    mode = 'independent'
    const legacyStart = requests.length,
      continued = await finish(await send(catalogTurn.conversation.id, 'Continue with currently authorized input.'))
    expect(continued.status).toBe('done')
    expect(JSON.stringify(requests.slice(legacyStart))).not.toContain(opaqueReply)
    expect(JSON.stringify(requests.slice(legacyStart))).toContain(description)
    expect(calls).toHaveLength(2)
    const independent = persisted.messages.find((message) => message.id === restarted.id)!
    expect(independent.graph).toMatchObject({ completeness: 'complete', inputProtocol: INPUT_LINEAGE_PROTOCOL })
    expect(independent.readable).toBe(true)
    const afterLegacy = await observe(),
      retainedLegacy = afterLegacy.messages.find((message) => message.id === catalogTurn.assistantMessageId)!
    observations.push(afterLegacy)
    expect(retainedLegacy.context).toBe(legacyStored.context)
    expect(retainedLegacy.content).toBe(legacyStored.content)
    expect(retainedLegacy.graph?.completeness).toBe('legacy_unknown')
    expect(retainedLegacy.readable).toBe(false)
    expect(afterLegacy.changesAfter).toEqual(afterLegacy.changesBefore)
    await navTo(page, /积微助手/)
    await page.locator(`[data-conversation-id="${catalogTurn.conversation.id}"] button[data-sidebar-row]`).click()
    await expect(page.locator(`[data-message-id="${catalogTurn.assistantMessageId}"]`)).toContainText(opaqueReply)
    await expect(page.locator(`[data-message-id="${catalogTurn.assistantMessageId}"]`)).toContainText('本回答未标注知识库引用。')
    await expect(page.locator(`[data-message-id="${catalogTurn.assistantMessageId}"]`).getByTestId('chat-history-omission')).toHaveCount(0)
    await expect(page.locator(`[data-message-id="${continued.id}"]`).getByTestId('chat-history-omission')).toContainText('部分历史内容')
    await page.screenshot({ path: join(directory, 'legacy-catalog-local-history.png') })

    const copy = await page.evaluate((input) => window.jiwei.chat.saveAnswer(input), {
      conversationId: catalogTurn.conversation.id,
      messageId: catalogTurn.assistantMessageId,
      answer: catalogAnswer.content,
      cue: 'Explicit local copy of legacy catalog reply',
      noteId: null,
      sourceId: null
    })
    expect(copy.created).toBe(true)
    const title = 'Local legacy catalog copy'
    await page.evaluate(({ id, title }) => window.jiwei.notes.update(id, { title }), { id: copy.noteId, title })
    await navTo(page, /^笔记/, { again: true })
    await page.getByText(title, { exact: true }).first().click()
    await expect(page.locator('.cornell-row').first()).toContainText(opaqueReply)
    await expect
      .poll(async () => (await observeCopy(copy.noteId)).notes[0].paragraphs.some((paragraph) => paragraph.text.includes(opaqueReply)))
      .toBe(true)
    const copied = await observe([copy.noteId])
    observations.push(copied)
    expect(copied.noteStates).toMatchObject([{ id: copy.noteId, usable: false }])
    expect(copied.changesAfter).toEqual(copied.changesBefore)
    const persistedCopy = await observeCopy(copy.noteId)
    observations.push(persistedCopy)
    expect(persistedCopy.notes[0].graphs).not.toHaveLength(0)
    expect(persistedCopy.notes[0].graphs.every((graph) => graph.completeness === 'legacy_unknown')).toBe(true)
    expect(persistedCopy.changesAfter).toEqual(persistedCopy.changesBefore)
    await page.screenshot({ path: join(directory, 'legacy-catalog-local-copy.png') })
    await app.close()
    app = await launchRagApp(directory)
    page = await app.firstWindow()
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await route()
    const coldCopy = await observeCopy(copy.noteId)
    observations.push(coldCopy)
    expect(coldCopy.notes[0].paragraphs).toEqual(persistedCopy.notes[0].paragraphs)
    expect(coldCopy.notes[0].graphs).toEqual(persistedCopy.notes[0].graphs)
    expect(coldCopy.notes[0].usable).toBe(false)
    expect(coldCopy.changesAfter).toEqual(coldCopy.changesBefore)
    const copyStart = requests.length,
      block = coldCopy.notes[0].paragraphs.find((paragraph) => paragraph.text.includes(opaqueReply))!,
      copyTurn = await page.evaluate((input) => window.jiwei.chat.send(input), {
        conversationId: null,
        providerId,
        model: 'deepseek-flash',
        effort: 'off' as const,
        web: 'off' as const,
        scope: { type: 'items' as const, notes: [copy.noteId], sources: [] },
        text: 'Continue using the explicitly saved note.',
        context: { targets: [{ kind: 'block' as const, parentType: 'note' as const, parentId: copy.noteId, ownerId: block.id }] }
      })
    expect((await finish(copyTurn)).status).toBe('done')
    expect(requests.length).toBeGreaterThan(copyStart)
    expect(JSON.stringify(requests.slice(copyStart))).not.toContain(opaqueReply)
    await navTo(page, /积微助手/)
    await page.locator(`[data-conversation-id="${catalogTurn.conversation.id}"] button[data-sidebar-row]`).click()
    await page.evaluate(() => window.jiwei.settings.set({ language: 'en' }))
    await expect(page.locator(`[data-message-id="${continued.id}"]`).getByTestId('chat-history-omission')).toContainText(
      'Some earlier messages were omitted from this answer'
    )
    await expect(page.locator(`[data-message-id="${catalogTurn.assistantMessageId}"]`)).toContainText(
      'This answer has no knowledge-base citations.'
    )
    await page.screenshot({ path: join(directory, 'history-notice-english.png') })
    expect(errors).toEqual([])
    passed = true
  } finally {
    release?.()
    writeFileSync(join(directory, 'requests.json'), JSON.stringify(requests, null, 2))
    writeFileSync(join(directory, 'observations.json'), JSON.stringify(observations, null, 2))
    writeFileSync(join(directory, 'fixture-seeds.json'), JSON.stringify(fixtureSeeds, null, 2))
    writeFileSync(
      join(directory, 'summary.json'),
      JSON.stringify({ passed, modelHttpRequests: requests.length, actualMcpCalls: calls, errors, realProviderAcceptance: false }, null, 2)
    )
    if (!passed) await page?.screenshot({ path: join(directory, 'failure.png') }).catch(() => {})
    await app?.close().catch(() => {})
    await Promise.allSettled(remotes.map((remote) => remote.close()))
    await new Promise<void>((done) => {
      server.close(() => done())
      server.closeAllConnections()
    })
    if (previousCache === undefined) delete process.env.JIWEI_TEST_MODEL_CACHE_ROOT
    else process.env.JIWEI_TEST_MODEL_CACHE_ROOT = previousCache
    if (previousNetwork === undefined) delete process.env.JIWEI_TEST_NETWORK
    else process.env.JIWEI_TEST_NETWORK = previousNetwork
  }
})
