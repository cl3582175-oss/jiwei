import { expect, test } from '@playwright/test'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { build } from 'esbuild'
import type {
  inspectBrowserCaptureDependencies,
  inspectDerivedDependencies,
  inspectMistakeDependencies
} from './fixtures/knowledgeHealthDependencyEvidence'
import { launchRagApp } from './fixtures/ragApp'
import { navTo } from './fixtures/nav'
import { writeOpenAiCompletion } from './fixtures/openaiResponse'
import { skipWithoutLlamaRuntime } from './fixtures/externalResources'

test.skip(process.env.JIWEI_INGEST_MODEL_TEST !== '1', 'Requires explicit isolated native validation')

test('isolates generated reading text from webpage attributes', async () => {
  test.setTimeout(120000)
  const directory = process.env.JIWEI_TRACE_OUTPUT
      ? join(resolve(process.env.JIWEI_TRACE_OUTPUT), 'signature')
      : mkdtempSync(join(tmpdir(), 'rag-capture-signature-')),
    translation = 'PRIVATE_TRANSLATION_SENTINEL：知识通过提取练习得到巩固。',
    requests: unknown[] = [],
    errors: string[] = []
  mkdirSync(directory, { recursive: true })
  const server = createServer((request, response) => {
    if (request.url === '/reading') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      response.end(
        '<html lang="en"><head><title>Reading isolation</title></head><body><article><p>Epistemology clarifies the methodology of a heuristic paradigm. Retrieval practice consolidates knowledge.</p></article></body></html>'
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
        paragraphs = data ? (JSON.parse(data[1]) as { id: string }[]) : []
      requests.push(body)
      writeOpenAiCompletion(
        response,
        {
          id: 'native-reading-signature',
          object: 'chat.completion',
          created: 1,
          model: 'deepseek-flash',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'reading-translation',
                    type: 'function',
                    function: {
                      name: 'submit',
                      arguments: JSON.stringify({ paragraphs: paragraphs.map((p) => ({ id: p.id, translation, annotations: [] })) })
                    }
                  }
                ]
              },
              finish_reason: 'tool_calls'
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
    url = origin + '/reading',
    app = await launchRagApp(directory, ''),
    page = await app.firstWindow()
  let passed = false
  try {
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await navTo(page, /^笔记/)
    await page.keyboard.press('ControlOrMeta+n')
    await page.getByPlaceholder('笔记标题').fill('网页阅读隔离验证')
    await page.keyboard.press('Enter')
    await page.getByRole('button', { name: '在笔记旁打开浏览器' }).click()
    await app.evaluate(
      ({ session }, origin) =>
        session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://api.deepseek.com/v1/*'] }, (details, callback) =>
          callback({ redirectURL: details.url.replace('https://api.deepseek.com/v1', origin + '/v1') })
        ),
      origin
    )
    const providerId = await page.evaluate(async () => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      const settings = await window.jiwei.settings.get(),
        provider = await window.jiwei.providers.save({
          kind: 'deepseek',
          name: 'Controlled capture reading',
          baseUrl: 'https://api.deepseek.com/v1',
          apiKey: 'controlled-capture-key',
          models: ['deepseek-flash']
        })
      await window.jiwei.settings.set({
        capture: { ...settings.capture, daily: false },
        browser: { ...settings.browser, proactivity: 'quiet' },
        ai: { ...settings.ai, chat: { providerId: provider.id, model: 'deepseek-flash' } }
      })
      return provider.id
    })
    expect(providerId).toBeTruthy()
    const tabId = await page.evaluate((url) => window.jiwei.browser.open(url, { newTab: true }), url)
    await expect
      .poll(() => page.evaluate((id) => window.jiwei.browser.state().then((state) => state.tabs.find((tab) => tab.id === id)?.url), tabId))
      .toBe(url)
    await expect
      .poll(() =>
        page.evaluate((id) => window.jiwei.browser.state().then((state) => state.tabs.find((tab) => tab.id === id)?.loading), tabId)
      )
      .toBe(false)
    await page.evaluate(
      (id) =>
        window.jiwei.reading.configure({
          target: { kind: 'browser', id },
          mode: 'parallel',
          annotations: false,
          skipCostPrompt: true,
          initialThreshold: 8000
        }),
      tabId
    )
    const inspect = () =>
      app.evaluate(async ({ webContents }, url) => {
        const wc = webContents.getAllWebContents().find((wc) => wc.getURL() === url)!
        return wc.executeJavaScript(
          'Array.from(document.querySelectorAll("jiwei-reading")).map(host => ({attributes:Array.from(host.attributes).map(attribute=>[attribute.name,attribute.value]),shadowVisible:host.shadowRoot !== null,height:host.getBoundingClientRect().height}))'
        )
      }, url) as Promise<{ attributes: string[][]; shadowVisible: boolean; height: number }[]>
    await expect.poll(async () => (await inspect()).length).toBeGreaterThan(0)
    const actual = await inspect()
    writeFileSync(join(directory, 'page-readable-attributes.json'), JSON.stringify(actual, null, 2))
    expect(requests.length).toBeGreaterThan(0)
    expect(actual.every((host) => !host.shadowVisible && host.height > 0)).toBe(true)
    expect(JSON.stringify(actual)).not.toContain(translation)
    expect(JSON.stringify(actual)).not.toContain('PRIVATE_TRANSLATION_SENTINEL')
    expect(errors).toEqual([])
    await page.screenshot({ path: join(directory, 'reading-isolated.png') })
    passed = true
  } finally {
    await app.close()
    await new Promise<void>((done) => server.close(() => done()))
    writeFileSync(join(directory, 'signature-requests.json'), JSON.stringify(requests, null, 2))
    writeFileSync(join(directory, 'signature-execution.json'), JSON.stringify({ passed, errors, requests: requests.length }, null, 2))
  }
})

test('actual browser crops retain cached reading ancestry through chat, multi-page save, mistakes, navigation and restart', async () => {
  skipWithoutLlamaRuntime()
  test.skip(
    !process.env.JIWEI_DOCUMENT_COMPONENT_SOURCE || process.env.JIWEI_OCR !== '1',
    'Requires existing document components and local OCR'
  )
  test.setTimeout(360000)
  const directory = process.env.JIWEI_TRACE_OUTPUT
      ? join(resolve(process.env.JIWEI_TRACE_OUTPUT), 'capture')
      : mkdtempSync(join(tmpdir(), 'rag-capture-input-')),
    helper = join(directory, 'capture-evidence.cjs'),
    file = join(directory, 'original.txt'),
    original = 'Epistemology clarifies the methodology of a heuristic paradigm. Retrieval practice consolidates knowledge.',
    translation = 'CAPTURE_TRANSLATION_SENTINEL：提取练习帮助巩固知识。',
    firstText = 'FIRST_EDITED_EXCERPT：提取练习帮助巩固知识。',
    secondText = 'SECOND_EDITED_EXCERPT：保留另一页的原始网址。',
    requests: { mode: string; body: unknown; output: unknown }[] = [],
    webRequests: string[] = [],
    errors: string[] = [],
    noteIds: string[] = [],
    messageIds: string[] = [],
    observations: unknown[] = [],
    sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
  mkdirSync(directory, { recursive: true })
  writeFileSync(file, original, { flag: 'wx', mode: 0o444 })
  await build({
    stdin: {
      contents:
        "export {inspectBrowserCaptureDependencies,inspectReadingDependencies,inspectDerivedDependencies,inspectMistakeDependencies} from './e2e/fixtures/knowledgeHealthDependencyEvidence'; export {prepareSemanticEmbeddingResources,inspectSemanticPhysical,installDocumentEvidenceComponents} from './e2e/fixtures/ragSemanticEvidence'",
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
  let mode = 'source-reading',
    sourceId = '',
    browserId = '',
    noteId = '',
    mistakeId = '',
    passed = false,
    delayed = 0,
    commonConversationId = '',
    captureConversationId = ''
  const server = createServer((request, response) => {
    if (request.url === '/delayed') {
      delayed++
      request.on('close', () => response.destroy())
      return
    }
    if (request.url === '/article' || request.url === '/second') {
      webRequests.push(request.url)
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      const text = request.url === '/second' ? 'SECOND_PAGE_ORIGINAL. A separate page keeps its own source and address.' : original
      response.end(
        `<html lang="en"><head><title>${request.url === '/second' ? 'Second capture page' : 'Independent capture reading'}</title><style>body{font:20px/1.5 sans-serif;margin:20px;color:#123;background:white}</style></head><body><article><p id="first">${text}</p></article></body></html>`
      )
      return
    }
    let raw = ''
    request.on('data', (part) => (raw += part))
    request.on('end', () => {
      const body = JSON.parse(raw) as { stream?: boolean; messages: { role: string; content: unknown }[] },
        prompt = body.messages
          .filter((message) => message.role === 'user')
          .map((message) => (typeof message.content === 'string' ? message.content : JSON.stringify(message.content)))
          .join('\n'),
        data = /<reading_data>\s*([\s\S]*?)\s*<\/reading_data>/.exec(prompt),
        paragraphs = data ? (JSON.parse(data[1]) as { id: string; translate: boolean }[]) : [],
        output = data
          ? { paragraphs: paragraphs.map((p) => ({ id: p.id, translation: p.translate ? translation : '', annotations: [] })) }
          : mode === 'cue'
            ? { cue: 'CAPTURE_CUE_SENTINEL' }
            : null,
        text =
          mode === 'general-start'
            ? 'Independent general reply.'
            : mode === 'captured-general'
              ? 'CAPTURED_GENERAL_REPLY_SENTINEL'
              : mode === 'history-after-revoke'
                ? 'Independent followup after an omission.'
                : 'CAPTURE_CHAT_REPLY_SENTINEL'
      requests.push({ mode, body, output })
      writeOpenAiCompletion(
        response,
        {
          id: 'capture-native-' + requests.length,
          object: 'chat.completion',
          created: 1,
          model: 'deepseek-flash',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: output ? null : text,
                ...(output
                  ? {
                      tool_calls: [
                        {
                          id: 'capture-submit-' + requests.length,
                          type: 'function' as const,
                          function: { name: 'submit', arguments: JSON.stringify(output) }
                        }
                      ]
                    }
                  : {})
              },
              finish_reason: output ? 'tool_calls' : 'stop'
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
    inspect = () =>
      owner<ReturnType<typeof inspectBrowserCaptureDependencies>>('inspectBrowserCaptureDependencies', [directory, noteId, messageIds]),
    derived = () => owner<ReturnType<typeof inspectDerivedDependencies>>('inspectDerivedDependencies', [directory, noteIds, messageIds]),
    mistake = () => owner<ReturnType<typeof inspectMistakeDependencies>>('inspectMistakeDependencies', [directory, mistakeId]),
    route = () =>
      app.evaluate(
        ({ session }, origin) =>
          session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://api.deepseek.com/v1/*'] }, (details, callback) =>
            callback({ redirectURL: details.url.replace('https://api.deepseek.com/v1', origin + '/v1') })
          ),
        origin
      ),
    pageEval = <T>(code: string): Promise<T> =>
      app.evaluate(
        async ({ webContents }, input) => {
          const wc = webContents.getAllWebContents().find((wc) => wc.getURL().startsWith(input.url))
          if (!wc) throw new Error('Actual capture page missing')
          return wc.executeJavaScript(input.code)
        },
        { url: webUrl, code }
      ) as Promise<T>,
    finish = async (turn: { conversation: { id: string }; assistantMessageId: string }) => {
      await expect
        .poll(
          async () =>
            (await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).find(
              (m) => m.id === turn.assistantMessageId
            )?.status,
          { timeout: 120000 }
        )
        .toBe('done')
      messageIds.push(turn.assistantMessageId)
      return turn
    },
    setModel = (providerId: string | null) =>
      page.evaluate(async (providerId) => {
        const settings = await window.jiwei.settings.get()
        await window.jiwei.settings.set({ ai: { ...settings.ai, chat: { providerId, model: providerId ? 'deepseek-flash' : null } } })
      }, providerId),
    navigate = async (url: string) => {
      await page.evaluate(({ id, url }) => window.jiwei.browser.navigate(id, url), { id: browserId, url })
      await expect
        .poll(() =>
          page.evaluate((id) => window.jiwei.browser.state().then((state) => state.tabs.find((tab) => tab.id === id)?.url), browserId)
        )
        .toBe(url)
      await expect
        .poll(() =>
          page.evaluate((id) => window.jiwei.browser.state().then((state) => state.tabs.find((tab) => tab.id === id)?.loading), browserId)
        )
        .toBe(false)
    },
    select = async (label: string) => {
      await page.getByRole('button', { name: '框选识别', exact: true }).click()
      const selection = page.getByTestId('browser-capture-selection')
      await expect(selection.locator('img')).toBeVisible()
      const frame = (await selection.locator('img').getAttribute('src'))!,
        b = (await selection.boundingBox())!
      writeFileSync(join(directory, label + '-frame.png'), Buffer.from(frame.split(',')[1], 'base64'))
      await page.mouse.move(b.x + b.width * 0.02, b.y + b.height * 0.02)
      await page.mouse.down()
      await page.mouse.move(b.x + b.width * 0.98, b.y + b.height * 0.7, { steps: 8 })
      await page.mouse.up()
      const card = page.getByTestId('browser-recognition-card')
      await expect(card).toBeVisible({ timeout: 120000 })
      await expect(card.getByRole('textbox', { name: '识别文字' })).not.toHaveValue('')
      const image = (await card.getByRole('img').getAttribute('src'))!
      writeFileSync(join(directory, label + '-crop.png'), Buffer.from(image.split(',')[1], 'base64'))
      return { frame, image, card }
    }
  try {
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await owner('prepareSemanticEmbeddingResources', [])
    await owner('installDocumentEvidenceComponents', [resolve(process.env.JIWEI_DOCUMENT_COMPONENT_SOURCE!)])
    const providerId = await page.evaluate(async () => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({
        capture: { ...settings.capture, daily: false },
        browser: { ...settings.browser, proactivity: 'quiet' },
        ai: {
          ...settings.ai,
          localCompute: 'cpu',
          embedding: { mode: 'local', providerId: null, model: null },
          recognition: { mode: 'local', auto: false, figures: false, providerId: null, model: null }
        }
      })
      await window.jiwei.embedding.installLocal()
      return (
        await window.jiwei.providers.save({
          kind: 'deepseek',
          name: 'Controlled native capture',
          baseUrl: 'https://api.deepseek.com/v1',
          apiKey: 'controlled-native-capture-key',
          models: ['deepseek-flash']
        })
      ).id
    })
    sourceId = (await page.evaluate((file) => window.jiwei.sources.importPaths([file]), file)).imported[0].id
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.sources.indexStatus(id), sourceId)).serving, { timeout: 120000 })
      .toBe('ready')
    await route()
    await navTo(page, /^资料库/)
    const source = (await page.evaluate((id) => window.jiwei.sources.get(id), sourceId))!
    await page.getByPlaceholder('搜索资料').fill(source.title)
    await page.getByText(source.title, { exact: true }).dblclick()
    await setModel(providerId)
    await page.getByTestId('reading-control').first().click()
    await page.getByRole('menuitem', { name: '对照', exact: true }).click()
    const cost = page.getByRole('dialog', { name: '开启对照阅读' })
    await expect(cost).toBeVisible()
    await cost.getByRole('radio', { name: /四级/ }).click()
    await cost.getByLabel('以后不再提示费用').check()
    await cost.getByRole('button', { name: '开始阅读', exact: true }).click()
    await expect(page.getByTestId('reading-translation').first()).toContainText(translation)
    expect(requests.filter((request) => request.mode === mode)).toHaveLength(1)
    await navTo(page, /^笔记/)
    await page.keyboard.press('ControlOrMeta+n')
    await page.getByPlaceholder('笔记标题').fill('网页截图来源验证')
    await page.keyboard.press('Enter')
    await expect
      .poll(() => page.evaluate(() => window.jiwei.notes.list({ search: '网页截图来源验证' }).then((notes) => notes.length)))
      .toBe(1)
    noteId = (await page.evaluate(() => window.jiwei.notes.list({ search: '网页截图来源验证' })))[0].id
    noteIds.push(noteId)
    await page.getByRole('button', { name: '在笔记旁打开浏览器' }).click()
    mode = 'browser-cached'
    browserId = await page.evaluate((url) => window.jiwei.browser.open(url, { newTab: true }), webUrl)
    await expect
      .poll(() =>
        page.evaluate((id) => window.jiwei.browser.state().then((state) => state.tabs.find((tab) => tab.id === id)?.loading), browserId)
      )
      .toBe(false)
    await page.evaluate(
      (id) =>
        window.jiwei.reading.configure({ target: { kind: 'browser', id }, mode: 'parallel', annotations: false, skipCostPrompt: true }),
      browserId
    )
    await expect
      .poll(() => pageEval<number>('document.querySelectorAll("jiwei-reading[data-mode=parallel][data-empty=false]").length'))
      .toBeGreaterThan(0)
    expect(requests.filter((request) => request.mode === mode)).toEqual([])
    expect(await pageEval<string>('document.body.innerHTML')).not.toContain(translation)
    await pageEval('history.pushState({}, "", "#retained-reading")')
    await setModel(null)
    const first = await select('first')
    await first.card.getByRole('textbox', { name: '识别文字' }).fill(firstText)
    await first.card.getByRole('button', { name: '问 AI', exact: true }).click()
    const answer = page.getByRole('dialog', { name: '就地答复' })
    await expect(answer).toBeVisible()
    await expect(answer.getByAltText('框选提问')).toBeVisible()
    await setModel(providerId)
    mode = 'capture-inline'
    await answer.getByRole('button', { name: '解释这部分', exact: true }).click()
    await expect(answer).toContainText('CAPTURE_CHAT_REPLY_SENTINEL', { timeout: 120000 })
    const savedWebId = (await page.evaluate(() => window.jiwei.browser.state())).tabs.find((tab) => tab.id === browserId)!.sourceId!,
      threads = await page.evaluate((id) => window.jiwei.chat.threads(id), savedWebId)
    captureConversationId = threads[0].id
    const inlineMessages = await page.evaluate((id) => window.jiwei.chat.messages(id), captureConversationId)
    messageIds.push(...inlineMessages.map((message) => message.id))
    const capturedState = await inspect(),
      user = capturedState.messages.find((message) => message.context.browserCaptureId)!
    const initialResult = await page.evaluate((id) => window.jiwei.browser.capturePrepare(id, false, true), user.context.browserCaptureId!)
    expect(initialResult.recognition?.text.length).toBeGreaterThan(10)
    expect(initialResult.image).toBe(first.image)
    const pixels = await app.evaluate(
      ({ nativeImage }, input) => {
        const full = nativeImage.createFromDataURL(input.frame),
          crop = nativeImage.createFromDataURL(input.image),
          size = full.getSize(),
          r = input.rect,
          x = Math.floor(r.x * size.width),
          y = Math.floor(r.y * size.height),
          expected = full.crop({
            x,
            y,
            width: Math.min(size.width, Math.ceil((r.x + r.w) * size.width)) - x,
            height: Math.min(size.height, Math.ceil((r.y + r.h) * size.height)) - y
          })
        return { same: expected.toBitmap().equals(crop.toBitmap()), size: crop.getSize() }
      },
      { frame: first.frame, image: first.image, rect: initialResult.anchor.rect! }
    )
    expect(pixels.same).toBe(true)
    writeFileSync(
      join(directory, 'capture-pixel-proof.json'),
      JSON.stringify(
        {
          pixels,
          recognition: initialResult.recognition,
          frameHash: sha(Buffer.from(first.frame.split(',')[1], 'base64')),
          cropHash: sha(Buffer.from(first.image.split(',')[1], 'base64'))
        },
        null,
        2
      )
    )
    const base = { providerId, model: 'deepseek-flash', effort: 'off' as const, scope: { type: 'none' as const }, web: 'off' as const }
    mode = 'general-start'
    commonConversationId = (
      await finish(
        await page.evaluate((input) => window.jiwei.chat.send(input), {
          ...base,
          conversationId: null,
          text: 'Begin an independent conversation.'
        })
      )
    ).conversation.id
    mode = 'captured-general'
    const general = await finish(
      await page.evaluate((input) => window.jiwei.chat.send(input), {
        ...base,
        conversationId: commonConversationId,
        text: 'QUOTED_CAPTURE_QUESTION_SENTINEL',
        images: [initialResult.image],
        anchor: initialResult.anchor,
        context: { targets: [initialResult.anchor], browserCaptureId: initialResult.id }
      })
    )
    messageIds.push(
      (await page.evaluate((id) => window.jiwei.chat.messages(id), general.conversation.id))
        .filter((message) => message.role === 'user')
        .at(-1)!.id
    )
    await page.keyboard.press('Escape')
    await first.card.getByRole('button', { name: '加入摘抄' }).click()
    await expect(page.getByTestId('browser-excerpt')).toHaveCount(1)
    await navigate(origin + '/second')
    const second = await select('second')
    await second.card.getByRole('textbox', { name: '识别文字' }).fill(secondText)
    await expect(page.getByTestId('browser-excerpt')).toHaveCount(2)
    mode = 'cue'
    await page.getByRole('button', { name: '合并存入笔记' }).click()
    await expect(page.locator('.tiptap')).toContainText(firstText)
    await expect(page.locator('.tiptap')).toContainText(secondText)
    await expect(page.getByTestId('browser-excerpt')).toHaveCount(0)
    await expect
      .poll(
        async () => {
          const index = (await inspect()).index
          return !!index && index.sourceEpoch === index.currentEpoch
        },
        { timeout: 120000 }
      )
      .toBe(true)
    const saved = await inspect(),
      before = await derived(),
      captureProposal = saved.proposals.at(-1)!,
      receipt = captureProposal.ops.browserCapture
    expect(captureProposal.status).toBe('resolved')
    expect(receipt.snapshots).toHaveLength(2)
    expect(receipt.snapshots[0]).toMatchObject({
      captureId: initialResult.id,
      frameHash: sha(Buffer.from(first.frame.split(',')[1], 'base64')),
      cropHash: sha(Buffer.from(first.image.split(',')[1], 'base64')),
      recognitionHash: sha(JSON.stringify(initialResult.recognition)),
      editedTextHash: sha(firstText)
    })
    expect(receipt.snapshots[1]).toMatchObject({
      frameHash: sha(Buffer.from(second.frame.split(',')[1], 'base64')),
      cropHash: sha(Buffer.from(second.image.split(',')[1], 'base64')),
      editedTextHash: sha(secondText)
    })
    expect(before.notes[0].usable).toBe(true)
    expect(JSON.stringify(before.notes[0].graphs)).toContain(sourceId)
    const cache = await owner<{ vaultId: string }>('inspectReadingDependencies', [directory]),
      physical = await owner<{ readyProjectionIds: string[]; vectorErrors: string[] }>('inspectSemanticPhysical', [
        join(directory, 'data/jiwei.db'),
        { vaultId: cache.vaultId, entityType: 'note', entityId: noteId }
      ])
    expect(physical.readyProjectionIds.length).toBeGreaterThan(0)
    expect(physical.vectorErrors).toEqual([])
    observations.push({ saved, before, physical })
    await page.screenshot({ path: join(directory, 'capture-note-persisted.png') })
    await navigate(webUrl)
    await expect
      .poll(() => pageEval<number>('document.querySelectorAll("jiwei-reading[data-mode=parallel][data-empty=false]").length'))
      .toBeGreaterThan(0)
    const frame = await page.evaluate(() => window.jiwei.browser.captureBegin()),
      result = await page.evaluate((id) => window.jiwei.browser.captureRecognize(id, { x: 0.02, y: 0.02, w: 0.96, h: 0.68 }), frame.id)
    await setModel(null)
    const ingested = await page.evaluate((id) => window.jiwei.mistakes.fromBrowserCapture(id), result.id)
    mistakeId = ingested.items[0].id
    await page.evaluate((id) => window.jiwei.browser.captureRelease(id), result.id)
    await expect.poll(async () => (await page.evaluate((id) => window.jiwei.mistakes.get(id), mistakeId))?.flags).toContain('no-model')
    const beforeMistake = await mistake()
    expect(beforeMistake.readable && beforeMistake.graphMatches && beforeMistake.payloadMatches).toBe(true)
    expect(JSON.stringify(beforeMistake.graph)).toContain(sourceId)
    observations.push({ beforeMistake })
    await page.evaluate((id) => window.jiwei.sources.update(id, { aiExcluded: true }), sourceId)
    await pageEval('history.pushState({}, "", "#revoked-old-document")')
    const denied = () =>
      page.evaluate(() =>
        window.jiwei.browser.captureBegin().then(
          () => false,
          () => true
        )
      )
    expect(await denied()).toBe(true)
    await app.evaluate(
      ({ webContents }, input) => {
        const wc = webContents.getAllWebContents().find((wc) => wc.getURL().startsWith(input.web))!
        void wc.loadURL(input.delayed).catch(() => {})
      },
      { web: webUrl, delayed: origin + '/delayed' }
    )
    await expect.poll(() => delayed).toBe(1)
    await app.evaluate(
      ({ webContents }, web) =>
        webContents
          .getAllWebContents()
          .find((wc) => wc.getURL().startsWith(web))!
          .stop(),
      webUrl
    )
    await expect.poll(() => pageEval<string>('location.href')).toBe(webUrl + '#revoked-old-document')
    expect(await denied()).toBe(true)
    mode = 'history-after-revoke'
    await setModel(providerId)
    const followup = await finish(
      await page.evaluate((input) => window.jiwei.chat.send(input), {
        ...base,
        conversationId: commonConversationId,
        text: 'Explain an independent topic.',
        context: { targets: [] }
      })
    )
    const followupWire = JSON.stringify(requests.filter((entry) => entry.mode === mode))
    expect(followupWire).not.toContain('QUOTED_CAPTURE_QUESTION_SENTINEL')
    expect(followupWire).not.toContain('CAPTURED_GENERAL_REPLY_SENTINEL')
    const revoked = await derived(),
      revokedMistake = await mistake()
    expect(revoked.notes[0].usable).toBe(false)
    expect(revoked.notes[0].stateHash).toBe(before.notes[0].stateHash)
    expect(revokedMistake.readable).toBe(false)
    expect(
      revoked.messages.find((message) => message.id === followup.assistantMessageId)!.omissions.omittedMessages
    ).toBeGreaterThanOrEqual(2)
    observations.push({ revoked, revokedMistake })
    mode = 'fresh-document'
    await navigate(webUrl)
    await expect.poll(() => requests.filter((request) => request.mode === mode).length).toBeGreaterThan(0)
    await expect
      .poll(() => pageEval<number>('document.querySelectorAll("jiwei-reading[data-mode=parallel][data-empty=false]").length'))
      .toBeGreaterThan(0)
    const fresh = await page.evaluate(() => window.jiwei.browser.captureBegin()),
      independent = await page.evaluate((id) => window.jiwei.browser.captureRecognize(id, { x: 0.02, y: 0.02, w: 0.96, h: 0.68 }), fresh.id)
    mode = 'fresh-capture'
    const independentTurn = await finish(
      await page.evaluate((input) => window.jiwei.chat.send(input), {
        ...base,
        conversationId: null,
        kind: 'inline' as const,
        text: 'Inspect this newly loaded frame.',
        images: [independent.image],
        anchor: independent.anchor,
        context: { targets: [independent.anchor], browserCaptureId: independent.id }
      })
    )
    await page.evaluate((id) => window.jiwei.browser.captureRelease(id), independent.id)
    const freshState = await derived()
    expect(JSON.stringify(freshState.messages.find((message) => message.id === independentTurn.assistantMessageId)!.graph)).not.toContain(
      sourceId
    )
    expect(freshState.notes[0].usable).toBe(false)
    observations.push({ freshState })
    await page.evaluate(async () => {
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({
        browser: { ...settings.browser, aiBlockedSites: ['127.0.0.1'] },
        ai: { ...settings.ai, chat: { providerId: null, model: null } }
      })
    })
    expect(await denied()).toBe(true)
    await page.evaluate((id) => window.jiwei.browser.close(id), browserId)
    await app.close()
    app = await launchRagApp(directory, '')
    page = await app.firstWindow()
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    const reopened = await derived(),
      reopenedMistake = await mistake()
    expect(reopened.notes[0].stateHash).toBe(before.notes[0].stateHash)
    expect(reopened.notes[0].graphs).toEqual(before.notes[0].graphs)
    expect(reopened.notes[0].usable).toBe(false)
    expect(reopenedMistake.graph).toEqual(beforeMistake.graph)
    expect(reopenedMistake.readable).toBe(false)
    await navTo(page, /^笔记/)
    await page.locator(`[data-note-id="${noteId}"]`).click()
    await expect(page.locator('.tiptap')).toContainText(firstText)
    await expect(page.locator('.tiptap')).toContainText(secondText)
    await page.screenshot({ path: join(directory, 'capture-local-note-after-restart.png') })
    for (const observation of [saved, before, beforeMistake, revoked, revokedMistake, freshState, reopened, reopenedMistake]) {
      expect(observation.readonly).toBe(true)
      expect(observation.changesBefore).toEqual(observation.changesAfter)
    }
    expect(sha(readFileSync(file))).toBe(sha(original))
    expect(errors).toEqual([])
    observations.push({ reopened, reopenedMistake })
    passed = true
  } catch (error) {
    writeFileSync(
      join(directory, 'capture-failure.json'),
      JSON.stringify({ message: String(error), stack: error instanceof Error ? error.stack : null }, null, 2)
    )
    throw error
  } finally {
    writeFileSync(
      join(directory, 'capture-jobs.json'),
      JSON.stringify(await page.evaluate(() => window.jiwei.jobs.list()).catch(() => []), null, 2)
    )
    writeFileSync(join(directory, 'capture-inspection.json'), JSON.stringify(await inspect().catch(() => null), null, 2))
    await app.close()
    await new Promise<void>((done) => server.close(() => done()))
    writeFileSync(join(directory, 'capture-observations.json'), JSON.stringify(observations, null, 2))
    writeFileSync(join(directory, 'capture-requests.json'), JSON.stringify(requests, null, 2))
    writeFileSync(
      join(directory, 'capture-execution.json'),
      JSON.stringify(
        {
          passed,
          sourceId,
          browserId,
          noteId,
          mistakeId,
          captureConversationId,
          commonConversationId,
          messageIds,
          requests: requests.length,
          webRequests,
          delayed,
          errors
        },
        null,
        2
      )
    )
  }
})
