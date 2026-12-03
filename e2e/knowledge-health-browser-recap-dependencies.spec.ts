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
import type { inspectDerivedDependencies } from './fixtures/knowledgeHealthDependencyEvidence'
import { skipWithoutLlamaRuntime } from './fixtures/externalResources'

const componentSource = process.env.JIWEI_DOCUMENT_COMPONENT_SOURCE
test.skip(process.env.JIWEI_INGEST_MODEL_TEST !== '1' || !componentSource, 'Requires existing local model and document components')
test('actual browser recap proposals preserve source ancestry and website policy through acceptance, restart and history reuse', async () => {
  skipWithoutLlamaRuntime()
  test.setTimeout(240000)
  const directory = process.env.JIWEI_TRACE_OUTPUT
      ? resolve(process.env.JIWEI_TRACE_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'rag-browser-recap-')),
    helper = join(directory, 'recap-evidence.cjs'),
    file = join(directory, 'original.txt'),
    original = 'RECAP_ORIGINAL_SENTINEL. The approved retention period is thirteen days.',
    capturedText = 'RECAP_DERIVED_SENTINEL. The retention requirement remains thirteen days.',
    webText = 'RECAP_WEB_ORIGINAL_SENTINEL. The website describes a separate twenty-day review period.',
    annotationBodies = ['RECAP_DERIVED_ANNOTATION_SENTINEL', 'RECAP_WEB_ANNOTATION_SENTINEL'],
    noteBodies = ['RECAP_DERIVED_NOTE_SENTINEL', 'RECAP_WEB_NOTE_SENTINEL'],
    reply = 'RECAP_NOTE_REPLY_SENTINEL',
    requests: { mode: string; body: unknown; output?: unknown }[] = [],
    webRequests: string[] = [],
    errors: string[] = [],
    noteIds: string[] = [],
    sourceIds: string[] = [],
    messageIds: string[] = [],
    heldResponse = { release: null as (() => void) | null },
    sha = (value: string) => createHash('sha256').update(value).digest('hex')
  mkdirSync(directory, { recursive: true })
  writeFileSync(file, original, { flag: 'wx', mode: 0o444 })
  await build({
    stdin: {
      contents:
        "export {inspectDerivedDependencies} from './e2e/fixtures/knowledgeHealthDependencyEvidence'; export {prepareSemanticEmbeddingResources,inspectSemanticPhysical,installDocumentEvidenceComponents} from './e2e/fixtures/ragSemanticEvidence'",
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
  let mode = 'capture',
    step = 0,
    originalId = '',
    currentNote = 0,
    passed = false
  const server = createServer((request, response) => {
    if (request.url === '/article') {
      webRequests.push(request.url)
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      response.end(`<html><head><title>Actual recap website</title></head><body><article><p>${webText}</p></article></body></html>`)
      return
    }
    let raw = ''
    request.on('data', (part) => (raw += part))
    request.on('end', () => {
      const body = JSON.parse(raw) as { stream?: boolean },
        n = ++step,
        recap = mode.startsWith('recap-'),
        output = recap
          ? { rows: [{ cue: '实际回顾问题', body: noteBodies[currentNote], quote: currentNote ? webText : capturedText }] }
          : undefined,
        call = recap
          ? { name: 'submit', input: output }
          : mode === 'capture' && n === 1
            ? { name: 'source_read', input: { sourceId: originalId, select: { kind: 'all' }, charLimit: 64000 } }
            : mode === 'capture' && n === 2
              ? { name: 'inbox_add', input: { text: capturedText } }
              : mode.startsWith('note-read-') && n === 1
                ? { name: 'note_read', input: { noteId: noteIds[currentNote], charLimit: 12000 } }
                : null
      requests.push({ mode, body, ...(output ? { output } : {}) })
      const respond = () =>
        writeOpenAiCompletion(
          response,
          {
            id: `recap-${mode}-${n}`,
            object: 'chat.completion',
            created: 1,
            model: 'deepseek-flash',
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: call ? null : reply,
                  ...(call
                    ? {
                        tool_calls: [
                          {
                            id: `recap-${mode}-${n}`,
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
      if (mode === 'recap-late-block') heldResponse.release = respond
      else respond()
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    webUrl = origin + '/article'
  let app = await launchRagApp(directory, ''),
    page = await app.firstWindow()
  const owner = <T>(operation: string, args: unknown[]): Promise<T> =>
      app.evaluate(
        (_electron, input) => {
          const probe = process.getBuiltinModule('module').createRequire(input.helper)(input.helper)
          return probe[input.operation](...input.args)
        },
        { helper, operation, args }
      ),
    inspect = () => owner<ReturnType<typeof inspectDerivedDependencies>>('inspectDerivedDependencies', [directory, noteIds, messageIds]),
    route = () =>
      app.evaluate(
        ({ session }, url) =>
          session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://api.deepseek.com/v1/*'] }, (details, callback) =>
            callback({ redirectURL: details.url.replace('https://api.deepseek.com/v1', url) })
          ),
        origin + '/v1'
      ),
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
    },
    blockWebsite = (blocked: boolean) =>
      page.evaluate(async (blocked) => {
        const settings = await window.jiwei.settings.get()
        await window.jiwei.settings.set({ browser: { ...settings.browser, aiBlockedSites: blocked ? ['127.0.0.1'] : [] } })
      }, blocked),
    outputs = () =>
      page.evaluate(async () => {
        const notes = await window.jiwei.notes.list({})
        return Promise.all(notes.map(async (note) => ({ id: note.id, proposals: await window.jiwei.proposals.list(note.id) })))
      }),
    attemptRecap = () =>
      page.evaluate(async (sourceId) => {
        try {
          return { result: await window.jiwei.browser.recap(sourceId, null), error: null }
        } catch (error) {
          return { result: null, error: String(error) }
        }
      }, sourceIds[1]),
    waitSource = (id: string) =>
      expect
        .poll(async () => (await page.evaluate((id) => window.jiwei.sources.indexStatus(id), id)).serving, { timeout: 120000 })
        .toBe('ready')
  try {
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await owner('prepareSemanticEmbeddingResources', [])
    await owner('installDocumentEvidenceComponents', [resolve(componentSource!)])
    const providerId = await page.evaluate(async () => {
        await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
        const settings = await window.jiwei.settings.get()
        await window.jiwei.settings.set({
          capture: { ...settings.capture, daily: false },
          browser: { ...settings.browser, proactivity: 'quiet' },
          ai: { ...settings.ai, localCompute: 'cpu', embedding: { mode: 'local', providerId: null, model: null } }
        })
        await window.jiwei.embedding.installLocal()
        return (
          await window.jiwei.providers.save({
            kind: 'deepseek',
            name: 'Controlled browser recap',
            baseUrl: 'https://api.deepseek.com/v1',
            apiKey: 'controlled-recap-key',
            models: ['deepseek-flash']
          })
        ).id
      }),
      base = { conversationId: null, providerId, model: 'deepseek-flash', effort: 'off' as const, web: 'off' as const }
    originalId = (await page.evaluate((file) => window.jiwei.sources.importPaths([file]), file)).imported[0].id
    await waitSource(originalId)
    await route()
    const capturing = await begin({
      ...base,
      text: '读取获准资料，把要求记入收件箱。',
      scope: { type: 'items', notes: [], sources: [originalId] }
    })
    const approval = page.getByTestId('approval-card')
    await expect(approval).toContainText(capturedText)
    await approval.getByRole('button', { name: '允许', exact: true }).click()
    await finish(capturing)
    const item = (await page.evaluate(() => window.jiwei.inbox.list())).find((item) => item.text === capturedText)!
    await page.keyboard.press('ControlOrMeta+0')
    await page
      .getByTestId('inbox-' + item.id)
      .getByRole('combobox')
      .selectOption('save_source')
    await expect.poll(async () => (await page.evaluate((id) => window.jiwei.inbox.get(id), item.id))?.status).toBe('filed')
    sourceIds.push((await page.evaluate((id) => window.jiwei.inbox.get(id), item.id))!.filedTo!.sourceIds![0])
    await waitSource(sourceIds[0])
    await navTo(page, /^笔记/)
    await page.keyboard.press('ControlOrMeta+n')
    await page.getByPlaceholder('笔记标题').fill('网页回顾工作区')
    await page.keyboard.press('Enter')
    await page.getByRole('button', { name: '在笔记旁打开浏览器' }).click()
    await expect(page.getByTestId('browser-pane')).toBeVisible()
    const browserId = await page.evaluate((url) => window.jiwei.browser.open(url, { newTab: true }), webUrl)
    await expect
      .poll(() =>
        page.evaluate((id) => window.jiwei.browser.state().then((state) => state.tabs.find((tab) => tab.id === id)?.loading), browserId)
      )
      .toBe(false)
    sourceIds.push(await page.evaluate((id) => window.jiwei.browser.saveSource(id), browserId))
    await waitSource(sourceIds[1])
    await page.evaluate((id) => window.jiwei.browser.close(id), browserId)
    const annotations = []
    for (const [i, sourceId] of sourceIds.entries()) {
      annotations.push(
        await page.evaluate((input) => window.jiwei.annotations.create(input), {
          targetType: 'source' as const,
          targetId: sourceId,
          selector: { quote: i ? webText : capturedText },
          motivation: 'commenting' as const,
          body: annotationBodies[i]
        })
      )
    }
    await navTo(page, /^笔记/)
    await page.evaluate(async (providerId) => {
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({ ai: { ...settings.ai, chat: { providerId, model: 'deepseek-flash' } } })
    }, providerId)
    for (const [i, sourceId] of sourceIds.entries()) {
      mode = 'recap-' + i
      currentNote = i
      const result = await page.evaluate((id) => window.jiwei.browser.recap(id, null), sourceId)
      noteIds.push(result.noteId)
      await navTo(page, /^笔记/)
      await page.locator(`[data-note-id="${result.noteId}"]`).click()
      await expect(page.getByRole('button', { name: '全部接受', exact: true })).toBeVisible()
      await page.getByRole('button', { name: '全部接受', exact: true }).click()
      await expect(page.locator('.cornell-doc')).toContainText(noteBodies[i])
      await expect
        .poll(async () => {
          const saved = (await inspect()).notes[i]
          return (
            JSON.stringify(saved.document).includes(noteBodies[i]) &&
            saved.proposals.every((proposal) => (proposal as { status: string }).status === 'resolved')
          )
        })
        .toBe(true)
      const saved = (await inspect()).notes[i],
        src = (await page.evaluate((id) => window.jiwei.sources.get(id), sourceId))!,
        metadataHash = sha(JSON.stringify({ source: { title: src.title, url: src.url }, annotations: [annotations[i]] }))
      expect(saved.usable).toBe(true)
      expect(
        saved.graphs.some((graph) =>
          graph.dependencies.some(
            (edge) =>
              edge.parent.type === 'root_metadata' &&
              edge.parent.rootRef.entityId === sourceId &&
              edge.parent.capturedMetadataHash === metadataHash
          )
        )
      ).toBe(true)
      const root = saved.graphs[0].dependencies.flatMap((edge) => (edge.parent.type === 'root_metadata' ? [edge.parent.rootRef] : []))[0]
      await expect
        .poll(
          async () =>
            (
              await owner<{ readyProjectionIds: string[] } | null>('inspectSemanticPhysical', [
                join(directory, 'data/jiwei.db'),
                { vaultId: root.vaultId, entityType: 'note', entityId: result.noteId }
              ])
            )?.readyProjectionIds.length ?? 0,
          { timeout: 120000 }
        )
        .toBeGreaterThan(0)
      expect(JSON.stringify(requests.filter((request) => request.mode === mode))).toContain(annotationBodies[i])
      await page.screenshot({ path: join(directory, `recap-${i}-accepted.png`) })
    }
    const generated = await inspect()
    expect(
      generated.notes[0].graphs.some((graph) =>
        graph.dependencies.some((edge) => edge.parent.type === 'snapshot' && edge.parent.rootRef.entityId === originalId)
      )
    ).toBe(true)
    expect(
      generated.notes[1].graphs.some((graph) =>
        graph.dependencies.some((edge) => edge.parent.type === 'web_metadata' && edge.parent.url === webUrl)
      )
    ).toBe(true)
    const beforeOutputs = await outputs(),
      beforeRequests = requests.length
    await blockWebsite(true)
    mode = 'recap-preblocked'
    expect((await attemptRecap()).error).toBeTruthy()
    expect(requests).toHaveLength(beforeRequests)
    expect(await outputs()).toEqual(beforeOutputs)
    await blockWebsite(false)
    mode = 'recap-late-block'
    const pending = attemptRecap()
    await expect.poll(() => !!heldResponse.release).toBe(true)
    await blockWebsite(true)
    heldResponse.release!()
    heldResponse.release = null
    expect((await pending).error).toBeTruthy()
    expect(requests).toHaveLength(beforeRequests + 1)
    expect(await outputs()).toEqual(beforeOutputs)
    await blockWebsite(false)
    const turns = []
    for (const [i, id] of noteIds.entries()) {
      currentNote = i
      mode = 'note-read-' + i
      turns.push(await finish(await begin({ ...base, text: '读取刚确认的回顾笔记。', scope: { type: 'items', notes: [id], sources: [] } })))
      expect(JSON.stringify(requests.filter((request) => request.mode === mode))).toContain(noteBodies[i])
    }
    const before = await inspect()
    await page.evaluate(async () => {
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({ ai: { ...settings.ai, chat: { providerId: null, model: null } } })
    })
    await app.close()
    app = await launchRagApp(directory, '')
    page = await app.firstWindow()
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await route()
    const restarted = await inspect()
    expect(restarted.notes).toEqual(before.notes)
    await page.evaluate((id) => window.jiwei.sources.update(id, { aiExcluded: true }), originalId)
    const revoked = await inspect()
    expect(revoked.notes.map((note) => note.usable)).toEqual([false, true])
    await blockWebsite(true)
    const blocked = await inspect()
    expect(blocked.notes.every((note) => !note.usable)).toBe(true)
    for (const [i, turn] of turns.entries()) {
      mode = 'resume-' + i
      const resumed = await finish(
        await begin({
          ...base,
          conversationId: turn.conversation.id,
          text: '只使用当前获准的内容。',
          scope: { type: 'items', notes: [], sources: [] }
        })
      )
      const sent = JSON.stringify(requests.filter((request) => request.mode === mode))
      for (const marker of [original, capturedText, webText, ...annotationBodies, ...noteBodies, reply]) expect(sent).not.toContain(marker)
      expect((await inspect()).messages.find((message) => message.id === resumed.assistantMessageId)?.omissions).toEqual({
        omittedMessages: 1,
        reasonCode: 'EVIDENCE_HISTORY_UNAVAILABLE'
      })
    }
    const after = await inspect()
    for (const [i, note] of after.notes.entries()) {
      expect(note.stateHash).toBe(before.notes[i].stateHash)
      expect(note.graphs).toEqual(before.notes[i].graphs)
      expect(note.document).toEqual(before.notes[i].document)
      expect(await page.evaluate((id) => window.jiwei.annotations.list('source', id), sourceIds[i])).toEqual([annotations[i]])
    }
    expect(after.messages.slice(0, before.messages.length).map((message) => message.content)).toEqual(
      before.messages.map((message) => message.content)
    )
    for (const observation of [generated, before, restarted, revoked, blocked, after]) {
      expect(observation.readonly).toBe(true)
      expect(observation.changesBefore).toEqual(observation.changesAfter)
    }
    expect(sha(readFileSync(file, 'utf8'))).toBe(sha(original))
    expect(errors).toEqual([])
    writeFileSync(
      join(directory, 'recap-observations.json'),
      JSON.stringify({ generated, before, restarted, revoked, blocked, after }, null, 2)
    )
    passed = true
  } catch (error) {
    writeFileSync(
      join(directory, 'recap-failure.json'),
      JSON.stringify({ message: String(error), stack: error instanceof Error ? error.stack : null }, null, 2)
    )
    throw error
  } finally {
    heldResponse.release?.()
    writeFileSync(join(directory, 'recap-diagnostic.json'), JSON.stringify(await inspect().catch(() => ({ unavailable: true })), null, 2))
    writeFileSync(
      join(directory, 'recap-jobs.json'),
      JSON.stringify(await page.evaluate(() => window.jiwei.jobs.list()).catch(() => []), null, 2)
    )
    await app.close()
    await new Promise<void>((done) => server.close(() => done()))
    writeFileSync(join(directory, 'recap-requests.json'), JSON.stringify(requests, null, 2))
    writeFileSync(
      join(directory, 'recap-execution.json'),
      JSON.stringify({ passed, requests: requests.length, webRequests, errors, originalId, sourceIds, noteIds, messageIds }, null, 2)
    )
  }
})
