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
import type { ReadingBatch } from '../src/shared/reading'
import type { inspectReadingDependencies, inspectDerivedDependencies } from './fixtures/knowledgeHealthDependencyEvidence'
import { skipWithoutLlamaRuntime } from './fixtures/externalResources'

const componentSource = process.env.JIWEI_DOCUMENT_COMPONENT_SOURCE
test.skip(process.env.JIWEI_INGEST_MODEL_TEST !== '1' || !componentSource, 'Requires existing local model and document components')
test('actual reading cache and browser vocabulary retain generating ancestors through restart, revocation and independent regeneration', async () => {
  skipWithoutLlamaRuntime()
  test.setTimeout(240000)
  const directory = process.env.JIWEI_TRACE_OUTPUT
      ? resolve(process.env.JIWEI_TRACE_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'rag-reading-lineage-')),
    helper = join(directory, 'reading-evidence.cjs'),
    file = join(directory, 'original.txt'),
    original = 'READING_ORIGINAL_SENTINEL. Epistemology clarifies the methodology of a heuristic paradigm.',
    capturedText =
      'READING_DERIVED_SENTINEL. Epistemology clarifies the methodology of a heuristic paradigm. The retention period is thirteen days.',
    gloss = '阅读来源释义',
    reply = 'READING_NOTE_REPLY_SENTINEL',
    requests: { mode: string; body: unknown; output?: unknown }[] = [],
    webRequests: string[] = [],
    errors: string[] = [],
    noteIds: string[] = [],
    messageIds: string[] = [],
    sha = (value: string) => createHash('sha256').update(value).digest('hex')
  mkdirSync(directory, { recursive: true })
  writeFileSync(file, original, { flag: 'wx', mode: 0o444 })
  await build({
    stdin: {
      contents:
        "export {inspectReadingDependencies,inspectDerivedDependencies} from './e2e/fixtures/knowledgeHealthDependencyEvidence'; export {prepareSemanticEmbeddingResources,inspectSemanticPhysical,installDocumentEvidenceComponents} from './e2e/fixtures/ragSemanticEvidence'",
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
    derivedId = '',
    sharedText = '',
    browserId = '',
    passed = false
  const server = createServer((request, response) => {
    if (request.url === '/article') {
      webRequests.push(request.url)
      const escaped = sharedText.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      response.end(
        `<html lang="en"><head><title>Independent reading page</title></head><body><article><p id="first">${escaped}</p></article></body></html>`
      )
      return
    }
    let raw = ''
    request.on('data', (part) => (raw += part))
    request.on('end', () => {
      const body = JSON.parse(raw) as { stream?: boolean; messages: { role: string; content: string | null }[] },
        prompt = body.messages
          .filter((message) => message.role === 'user')
          .map((message) => message.content ?? '')
          .join('\n'),
        data = /<reading_data>\s*([\s\S]*?)\s*<\/reading_data>/.exec(prompt),
        n = ++step,
        paragraphs = data ? (JSON.parse(data[1]) as { id: string; text: string; translate: boolean; candidates: string[] }[]) : [],
        output = data
          ? {
              paragraphs: paragraphs.map((paragraph) => ({
                id: paragraph.id,
                translation: paragraph.translate ? '阅读译文：' + paragraph.text : '',
                annotations: paragraph.candidates.map((word) => ({ word, gloss }))
              }))
            }
          : undefined,
        call = data
          ? { name: 'submit', input: output }
          : mode === 'capture' && n === 1
            ? { name: 'source_read', input: { sourceId: originalId, select: { kind: 'all' }, charLimit: 64000 } }
            : mode === 'capture' && n === 2
              ? { name: 'inbox_add', input: { text: capturedText } }
              : (mode === 'note-read' || mode === 'note-revoked') && n === 1
                ? { name: 'note_read', input: { noteId: noteIds[0], charLimit: 12000 } }
                : null
      requests.push({ mode, body, ...(output ? { output } : {}) })
      writeOpenAiCompletion(
        response,
        {
          id: `reading-lineage-${mode}-${n}`,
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
                          id: `reading-lineage-${mode}-${n}`,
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
    inspectCache = () => owner<ReturnType<typeof inspectReadingDependencies>>('inspectReadingDependencies', [directory]),
    inspectNotes = () =>
      owner<ReturnType<typeof inspectDerivedDependencies>>('inspectDerivedDependencies', [directory, noteIds, messageIds]),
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
    openSource = async (id: string) => {
      await navTo(page, /^资料库/)
      const source = (await page.evaluate((id) => window.jiwei.sources.get(id), id))!
      await page.getByPlaceholder('搜索资料').fill(source.title)
      await page.getByText(source.title, { exact: true }).dblclick()
      await expect(page.locator('article').filter({ hasText: capturedText }).first()).toBeVisible()
    },
    selectReading = async (name: string, browser = false) => {
      const surface = browser ? page.getByTestId('browser-pane') : page
      await surface.getByTestId('reading-control').first().click()
      await page.getByRole('menuitem', { name, exact: true }).click()
    },
    pageEval = <T>(code: string): Promise<T> =>
      app.evaluate(
        async ({ webContents }, { url, code }) => {
          const wc = webContents.getAllWebContents().find((wc) => wc.getURL() === url)
          if (!wc) throw new Error('Actual reading page missing')
          return wc.executeJavaScript(code)
        },
        { url: webUrl, code }
      ) as Promise<T>,
    openBrowser = async () => {
      if (!(await page.getByTestId('browser-pane').count())) {
        // The global new-item shortcut creates a conversation in the assistant.
        // Enter the actual notes workspace before using its note/browser flow.
        await navTo(page, /^笔记/)
        if (!(await page.getByRole('button', { name: '在笔记旁打开浏览器' }).count())) {
          await page.keyboard.press('ControlOrMeta+n')
          await page.getByPlaceholder('笔记标题').fill('独立网页阅读')
          await page.keyboard.press('Enter')
        }
        await page.getByRole('button', { name: '在笔记旁打开浏览器' }).click()
      }
      await expect(page.getByTestId('browser-pane')).toBeVisible()
      browserId = await page.evaluate((url) => window.jiwei.browser.open(url, { newTab: true }), webUrl)
      await expect
        .poll(() =>
          page.evaluate((id) => window.jiwei.browser.state().then((state) => state.tabs.find((tab) => tab.id === id)?.loading), browserId)
        )
        .toBe(false)
      await expect.poll(() => pageEval<string>('document.querySelector("#first")?.textContent')).toBe(sharedText)
      await expect.poll(() => pageEval<number>('innerWidth')).toBeGreaterThan(100)
      await expect.poll(() => pageEval<number>('innerHeight')).toBeGreaterThan(100)
    }
  try {
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await app.evaluate(({ app }) => {
      const diagnostics: unknown[] = []
      ;(globalThis as typeof globalThis & { readingPreloadDiagnostics?: unknown[] }).readingPreloadDiagnostics = diagnostics
      app.on('web-contents-created', (_event, wc) => {
        wc.on('preload-error', (_event, path, error) => diagnostics.push({ kind: 'preload-error', path, message: error.message }))
        wc.on('console-message', (...args: unknown[]) =>
          diagnostics.push({
            kind: 'console',
            url: wc.getURL(),
            messages: args.flatMap((arg) =>
              typeof arg === 'string' ? [arg] : arg && typeof arg === 'object' && 'message' in arg ? [String(arg.message)] : []
            )
          })
        )
      })
    })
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
            name: 'Controlled reading lineage',
            baseUrl: 'https://api.deepseek.com/v1',
            apiKey: 'controlled-reading-key',
            models: ['deepseek-flash']
          })
        ).id
      }),
      base = { conversationId: null, providerId, model: 'deepseek-flash', effort: 'off' as const, web: 'off' as const }
    originalId = (await page.evaluate((file) => window.jiwei.sources.importPaths([file]), file)).imported[0].id
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.sources.indexStatus(id), originalId)).serving, { timeout: 120000 })
      .toBe('ready')
    await route()
    const capturing = await begin({
      ...base,
      text: '读取资料后把阅读段落记入收件箱。',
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
    derivedId = (await page.evaluate((id) => window.jiwei.inbox.get(id), item.id))!.filedTo!.sourceIds![0]
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.sources.indexStatus(id), derivedId)).serving, { timeout: 120000 })
      .toBe('ready')
    await openSource(derivedId)
    await page.evaluate(async (providerId) => {
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({ ai: { ...settings.ai, chat: { providerId, model: 'deepseek-flash' } } })
    }, providerId)
    mode = 'source-reading'
    await selectReading('对照')
    const cost = page.getByRole('dialog', { name: '开启对照阅读' })
    await expect(cost).toBeVisible()
    await cost.getByRole('radio', { name: /四级/ }).click()
    await cost.getByLabel('以后不再提示费用').check()
    await cost.getByRole('button', { name: '开始阅读', exact: true }).click()
    await expect(page.getByTestId('reading-translation').first()).toContainText('阅读译文')
    await selectReading('按水平注释')
    await expect(page.getByTestId('reading-annotations').first()).toContainText(gloss)
    const sourceReading = requests.filter((entry) => entry.mode === mode),
      wire = sourceReading[0].body as { messages: { role: string; content: string }[] },
      sent = JSON.parse(
        /<reading_data>\n([\s\S]*?)\n<\/reading_data>/.exec(wire.messages.find((message) => message.role === 'user')!.content)![1]
      ) as { id: string; text: string }[]
    expect(sourceReading).toHaveLength(2)
    sharedText = sent.find((paragraph) => paragraph.text.includes('Epistemology'))!.text
    const actualBatch: ReadingBatch = {
        target: { kind: 'source', id: derivedId },
        paragraphs: sent,
        translation: true,
        annotations: true,
        targetLanguage: 'zh-CN'
      },
      sourceCache = await inspectCache()
    expect(sourceCache.caches.length).toBeGreaterThan(1)
    for (const cache of sourceCache.caches) {
      expect(cache.ownerMatches && cache.payloadMatches && cache.graphMatches && cache.inputUrlsMatch && cache.readable).toBe(true)
      expect(
        cache.saved.graph.dependencies.some(
          (dependency) => dependency.parent.type === 'snapshot' && dependency.parent.rootRef.entityId === originalId
        )
      ).toBe(true)
      const matching = sourceReading.find((entry) => {
        const request = entry.body as { messages: { role: string; content: string }[] }
        return (
          sha(request.messages.find((message) => message.role === 'system')!.content) === cache.saved.logicalStep.systemHash &&
          sha(request.messages.find((message) => message.role === 'user')!.content) === cache.saved.logicalStep.promptHash &&
          sha(JSON.stringify(entry.output)) === cache.saved.logicalStep.resultHash
        )
      })
      expect(matching).toBeDefined()
    }
    mode = 'browser-cached'
    await openBrowser()
    await selectReading('对照', true)
    await expect.poll(() => pageEval<number>('document.querySelectorAll("jiwei-reading").length')).toBeGreaterThan(0)
    await selectReading('按水平注释', true)
    await expect
      .poll(() =>
        pageEval<{ word: string; x: number; y: number }[]>(
          'JSON.parse(document.querySelector("#first + jiwei-reading")?.getAttribute("data-gloss-buttons") || "[]")'
        )
      )
      .not.toEqual([])
    expect(requests.filter((entry) => entry.mode === mode)).toEqual([])
    const buttons = await pageEval<{ word: string; x: number; y: number }[]>(
        'JSON.parse(document.querySelector("#first + jiwei-reading").getAttribute("data-gloss-buttons"))'
      ),
      selected = buttons[0]
    await app.evaluate(
      ({ webContents }, { url, x, y }) => {
        const wc = webContents.getAllWebContents().find((wc) => wc.getURL() === url)!,
          zoom = wc.getZoomFactor()
        wc.sendInputEvent({ type: 'mouseDown', x: Math.round(x * zoom), y: Math.round(y * zoom), button: 'left', clickCount: 1 })
        wc.sendInputEvent({ type: 'mouseUp', x: Math.round(x * zoom), y: Math.round(y * zoom), button: 'left', clickCount: 1 })
      },
      { url: webUrl, x: selected.x, y: selected.y }
    )
    await expect(page.getByTestId('reading-word-card')).toContainText(gloss)
    await page.getByRole('button', { name: '加入生词本', exact: true }).click()
    await page.getByRole('button', { name: '确认写入生词本', exact: true }).click()
    await expect.poll(() => page.evaluate(() => window.jiwei.notes.list({ search: '生词本 · 英语' }).then((notes) => notes.length))).toBe(1)
    noteIds.push((await page.evaluate(() => window.jiwei.notes.list({ search: '生词本 · 英语' })))[0].id)
    await page.getByRole('dialog').getByRole('button', { name: '打开生词笔记' }).click()
    await expect(page.locator('.tiptap')).toContainText(gloss)
    await page.screenshot({ path: join(directory, 'reading-vocabulary-confirmed.png') })
    await expect
      .poll(async () =>
        (await inspectNotes()).notes[0]?.proposals.every((proposal) => (proposal as { status: string }).status === 'resolved')
      )
      .toBe(true)
    await expect
      .poll(
        async () =>
          (
            await owner<{ readyProjectionIds: string[] } | null>('inspectSemanticPhysical', [
              join(directory, 'data/jiwei.db'),
              { vaultId: sourceCache.vaultId, entityType: 'note', entityId: noteIds[0] }
            ])
          )?.readyProjectionIds.length ?? 0,
        { timeout: 120000 }
      )
      .toBeGreaterThan(0)
    // The browser's real saved source and the otherwise empty support note are
    // also ordinary production inputs; a ready vocabulary note cannot conceal
    // their failed parsing/publication jobs.
    const savedWebId = (await page.evaluate(() => window.jiwei.browser.state())).tabs.find((tab) => tab.id === browserId)!.sourceId!
    expect(savedWebId).toBeTruthy()
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.sources.indexStatus(id), savedWebId)).serving, { timeout: 120000 })
      .toBe('ready')
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.segments.list(id), savedWebId)).map((segment) => segment.text).join('\n'))
      .toContain('READING_DERIVED_SENTINEL')
    const blankNotes = await page.evaluate(() => window.jiwei.notes.list({ search: '独立网页阅读' })),
      blankPhysical = []
    expect(blankNotes.length).toBeGreaterThan(0)
    for (const note of blankNotes) {
      await expect
        .poll(
          () =>
            owner('inspectSemanticPhysical', [
              join(directory, 'data/jiwei.db'),
              { vaultId: sourceCache.vaultId, entityType: 'note', entityId: note.id }
            ]),
          { timeout: 120000 }
        )
        .not.toBeNull()
      const physical = await owner<{ readyProjectionIds: string[]; vectorErrors: string[] }>('inspectSemanticPhysical', [
        join(directory, 'data/jiwei.db'),
        { vaultId: sourceCache.vaultId, entityType: 'note', entityId: note.id }
      ])
      expect(physical.readyProjectionIds).toEqual([])
      expect(physical.vectorErrors).toEqual([])
      blankPhysical.push({ noteId: note.id, physical })
    }
    const editableId = blankNotes[0].id,
      editablePhysical = () =>
        owner<{ revisionId: string; readyProjectionIds: string[]; vectorErrors: string[] } | null>('inspectSemanticPhysical', [
          join(directory, 'data/jiwei.db'),
          { vaultId: sourceCache.vaultId, entityType: 'note', entityId: editableId }
        ])
    await navTo(page, /^笔记/)
    await page.locator(`[data-note-id="${editableId}"]`).click()
    const body = page.locator('.cornell-body p').first(),
      marker = 'EMPTY_NOTE_REPLACEMENT_SENTINEL'
    await body.click()
    await page.keyboard.insertText(marker)
    await expect(body).toContainText(marker)
    await expect.poll(async () => (await editablePhysical())?.readyProjectionIds.length ?? 0, { timeout: 120000 }).toBeGreaterThan(0)
    const withText = (await editablePhysical())!
    await body.click()
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('Backspace')
    await expect(body).toHaveText('')
    await expect
      .poll(
        async () => {
          const current = await editablePhysical()
          return !!current && current.revisionId !== withText.revisionId && current.readyProjectionIds.length === 0
        },
        { timeout: 120000 }
      )
      .toBe(true)
    const cleared = (await editablePhysical())!
    expect(cleared.vectorErrors).toEqual([])
    writeFileSync(
      join(directory, 'reading-local-processing.json'),
      JSON.stringify({ savedWebId, blankPhysical, editableId, withText, cleared }, null, 2)
    )
    mode = 'note-read'
    const noteTurn = await finish(
      await begin({ ...base, text: '读取刚确认的生词笔记。', scope: { type: 'items', notes: noteIds, sources: [] } })
    )
    expect(JSON.stringify(requests.filter((entry) => entry.mode === mode))).toContain(gloss)
    const beforeCache = await inspectCache(),
      before = await inspectNotes(),
      proposal = JSON.parse((beforeCache.proposals[0] as { ops: string }).ops)
    expect(sourceCache.caches.some((cache) => cache.saved.receiptId === proposal.vocabulary.input.readingReceiptId)).toBe(true)
    expect(before.notes[0].usable).toBe(true)
    expect(
      before.notes[0].graphs.some((graph) =>
        graph.dependencies.some((dependency) => dependency.parent.type === 'web_metadata' && dependency.parent.url === webUrl)
      )
    ).toBe(true)
    await page.screenshot({ path: join(directory, 'reading-note-read-before-revocation.png') })
    await page.evaluate(async (id) => {
      await window.jiwei.browser.close(id)
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({ ai: { ...settings.ai, chat: { providerId: null, model: null } } })
    }, browserId)
    const firstRuntime = await app.evaluate(
      () => (globalThis as typeof globalThis & { readingPreloadDiagnostics?: { kind: string }[] }).readingPreloadDiagnostics ?? []
    )
    expect(firstRuntime.filter((entry) => entry.kind === 'preload-error')).toEqual([])
    writeFileSync(join(directory, 'reading-preload-first-runtime.json'), JSON.stringify(firstRuntime, null, 2))
    await app.close()
    app = await launchRagApp(directory, '')
    page = await app.firstWindow()
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await route()
    expect((await inspectNotes()).notes).toEqual(before.notes)
    await page.evaluate((id) => window.jiwei.sources.update(id, { aiExcluded: true }), originalId)
    const revoked = await inspectNotes(),
      revokedCache = await inspectCache(),
      countBefore = requests.length
    expect(revoked.notes[0].usable).toBe(false)
    expect(revokedCache.caches.every((cache) => !cache.readable)).toBe(true)
    const denied = await page.evaluate(async (batch) => {
      try {
        await window.jiwei.reading.translate(batch)
        return 'unexpected-success'
      } catch (error) {
        return String(error)
      }
    }, actualBatch)
    expect(denied).toMatch(/不提供对照阅读|Reading is unavailable/)
    expect(requests).toHaveLength(countBefore)
    mode = 'note-revoked'
    const resumed = await finish(
      await begin({
        ...base,
        conversationId: noteTurn.conversation.id,
        text: '只读取当前获准的内容。',
        scope: { type: 'items', notes: [], sources: [] }
      })
    )
    const sentAfter = JSON.stringify(requests.filter((entry) => entry.mode === mode))
    for (const marker of [original, capturedText, gloss, reply]) expect(sentAfter).not.toContain(marker)
    expect((await inspectNotes()).messages.find((message) => message.id === resumed.assistantMessageId)?.omissions).toEqual({
      omittedMessages: 1,
      reasonCode: 'EVIDENCE_HISTORY_UNAVAILABLE'
    })
    mode = 'independent-regeneration'
    await page.evaluate(async (providerId) => {
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({ ai: { ...settings.ai, chat: { providerId, model: 'deepseek-flash' } } })
    }, providerId)
    await openBrowser()
    await expect.poll(() => pageEval<number>('document.querySelectorAll("jiwei-reading[data-gloss-buttons]").length')).toBeGreaterThan(0)
    expect(requests.filter((entry) => entry.mode === mode)).toHaveLength(1)
    const regenerated = await inspectCache(),
      afterRegeneration = await inspectNotes()
    expect(regenerated.caches.every((cache) => cache.readable && cache.payloadMatches && cache.graphMatches)).toBe(true)
    expect(
      regenerated.caches.every(
        (cache) =>
          !cache.saved.graph.dependencies.some(
            (dependency) => dependency.parent.type === 'snapshot' && dependency.parent.rootRef.entityId === originalId
          )
      )
    ).toBe(true)
    expect(afterRegeneration.notes[0].usable).toBe(false)
    expect(afterRegeneration.notes[0].stateHash).toBe(before.notes[0].stateHash)
    await page.evaluate(async () => {
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({ browser: { ...settings.browser, aiBlockedSites: ['127.0.0.1'] } })
    })
    const blocked = await inspectCache(),
      after = await inspectNotes()
    expect(blocked.caches.every((cache) => !cache.readable)).toBe(true)
    expect(after.notes[0].stateHash).toBe(before.notes[0].stateHash)
    expect(after.notes[0].graphs).toEqual(before.notes[0].graphs)
    expect(after.messages.slice(0, before.messages.length).map((message) => message.content)).toEqual(
      before.messages.map((message) => message.content)
    )
    await page.keyboard.press('Escape')
    await openSource(derivedId)
    await expect(page.locator('article').filter({ hasText: capturedText }).first()).toBeVisible()
    expect(await page.getByTestId('reading-translation').count()).toBe(0)
    await page.screenshot({ path: join(directory, 'reading-local-content-after-revocation.png') })
    for (const observation of [sourceCache, beforeCache, before, revoked, revokedCache, regenerated, afterRegeneration, blocked, after]) {
      expect(observation.readonly).toBe(true)
      expect(observation.changesBefore).toEqual(observation.changesAfter)
    }
    expect(sha(readFileSync(file, 'utf8'))).toBe(sha(original))
    expect(errors).toEqual([])
    writeFileSync(
      join(directory, 'reading-observations.json'),
      JSON.stringify({ sourceCache, beforeCache, before, revoked, revokedCache, regenerated, afterRegeneration, blocked, after }, null, 2)
    )
    passed = true
  } catch (error) {
    writeFileSync(
      join(directory, 'reading-failure.json'),
      JSON.stringify({ message: String(error), stack: error instanceof Error ? error.stack : null }, null, 2)
    )
    throw error
  } finally {
    writeFileSync(
      join(directory, 'reading-preload-diagnostic.json'),
      JSON.stringify(
        await app
          .evaluate(() => (globalThis as typeof globalThis & { readingPreloadDiagnostics?: unknown[] }).readingPreloadDiagnostics ?? [])
          .catch(() => []),
        null,
        2
      )
    )
    writeFileSync(
      join(directory, 'reading-page-diagnostic.json'),
      JSON.stringify(
        await pageEval(
          '({ready:document.readyState,width:innerWidth,height:innerHeight,first:document.querySelector("#first")?.getBoundingClientRect().toJSON(),html:document.body.innerHTML})'
        ).catch(() => ({ unavailable: true })),
        null,
        2
      )
    )
    writeFileSync(
      join(directory, 'reading-ui-diagnostic.json'),
      JSON.stringify(
        await page
          .evaluate(
            async (ids) => ({
              browser: await window.jiwei.browser.state(),
              reading: await Promise.all(ids.map((id) => window.jiwei.reading.state({ kind: 'source', id }))),
              controls: Array.from(document.querySelectorAll('[data-testid="reading-control"]')).map((control) => ({
                browser: !!control.closest('[data-testid="browser-pane"]'),
                text: control.textContent
              }))
            }),
            [originalId, derivedId]
          )
          .catch(() => ({ unavailable: true })),
        null,
        2
      )
    )
    writeFileSync(
      join(directory, 'reading-diagnostic.json'),
      JSON.stringify(await inspectCache().catch(() => ({ unavailable: true })), null, 2)
    )
    writeFileSync(
      join(directory, 'reading-jobs.json'),
      JSON.stringify(await page.evaluate(() => window.jiwei.jobs.list()).catch(() => []), null, 2)
    )
    await app.close()
    await new Promise<void>((done) => server.close(() => done()))
    writeFileSync(join(directory, 'reading-requests.json'), JSON.stringify(requests, null, 2))
    writeFileSync(
      join(directory, 'reading-execution.json'),
      JSON.stringify({ passed, requests: requests.length, webRequests, errors, originalId, derivedId, noteIds, messageIds }, null, 2)
    )
  }
})
