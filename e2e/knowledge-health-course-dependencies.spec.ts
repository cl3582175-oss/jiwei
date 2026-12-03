import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { launchRagApp } from './fixtures/ragApp'
import { navTo } from './fixtures/nav'
import { writeOpenAiCompletion } from './fixtures/openaiResponse'
import { inCoursePage, renderCourseMedia, startCourseSite } from './fixtures/coursePage'
import type { ChatSend } from '../src/shared/schemas'
import type { inspectDerivedDependencies, inspectCourseDependencies } from './fixtures/knowledgeHealthDependencyEvidence'
import { skipWithoutLlamaRuntime } from './fixtures/externalResources'

const componentSource = process.env.JIWEI_DOCUMENT_COMPONENT_SOURCE,
  ffmpeg = join(homedir(), 'Library/Application Support/jiwei-models/ffmpeg/ffmpeg')
test.skip(
  process.env.JIWEI_INGEST_MODEL_TEST !== '1' || !componentSource || process.platform !== 'darwin' || !existsSync(ffmpeg),
  'Requires existing local embedding, document components, macOS speech and ffmpeg'
)
test('actual course captions, map/reduce, learner-note ancestry and quiz review retain their input policies through restart', async () => {
  skipWithoutLlamaRuntime()
  test.setTimeout(360000)
  const directory = process.env.JIWEI_TRACE_OUTPUT
      ? resolve(process.env.JIWEI_TRACE_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'rag-course-lineage-')),
    helper = join(directory, 'course-evidence.cjs'),
    file = join(directory, 'original.txt'),
    original = 'COURSE_ORIGINAL_SENTINEL. Retention is thirteen days; verify the source before reusing a generated learner note.',
    rawNote = 'COURSE_LEARNER_NOTE_SENTINEL 原话保留。',
    organized = 'COURSE_ORGANIZED_OUTPUT_SENTINEL',
    question = 'COURSE_QUIZ_QUESTION_SENTINEL',
    reference = 'COURSE_QUIZ_REFERENCE_SENTINEL',
    feedback = 'COURSE_FEEDBACK_SENTINEL',
    reply = 'COURSE_NOTE_REPLY_SENTINEL',
    requests: { mode: string; kind: string; body: unknown; result?: unknown }[] = [],
    siteRequests: string[] = [],
    noteIds: string[] = [],
    messageIds: string[] = [],
    errors: string[] = [],
    sha = (value: string) => createHash('sha256').update(value).digest('hex')
  mkdirSync(directory, { recursive: true })
  writeFileSync(file, original, { flag: 'wx', mode: 0o444 })
  renderCourseMedia(directory, ffmpeg)
  const cueTexts = Array.from({ length: 10 }, (_, i) => `COURSE_CAPTION_${i}_SENTINEL。` + '间隔重复与提取练习。'.repeat(70)),
    stamp = (time: number) => `00:00:${String(time).padStart(2, '0')}.000`
  writeFileSync(
    join(directory, 'v.vtt'),
    'WEBVTT\n\n' + cueTexts.map((text, i) => `${stamp(i * 4)} --> ${stamp(i * 4 + 4)}\n${text}\n`).join('\n')
  )
  await build({
    stdin: {
      contents:
        "export {inspectDerivedDependencies,inspectCourseDependencies} from './e2e/fixtures/knowledgeHealthDependencyEvidence'; export {prepareSemanticEmbeddingResources,inspectSemanticPhysical,installDocumentEvidenceComponents} from './e2e/fixtures/ragSemanticEvidence'",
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
  const site = await startCourseSite(directory),
    webUrl = site.base + '/course'
  site.server.on('request', (request) => siteRequests.push(request.url ?? ''))
  let mode = 'capture',
    step = 0,
    originalId = '',
    courseId = '',
    passed = false
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (part) => (raw += part))
    request.on('end', () => {
      const body = JSON.parse(raw) as {
          stream?: boolean
          messages: { role: string; content: string }[]
          tools?: { function: { name: string } }[]
        },
        system = body.messages.find((message) => message.role === 'system')?.content ?? '',
        prompt = body.messages.find((message) => message.role === 'user')?.content ?? '',
        structured = body.tools?.some((tool) => tool.function.name === 'submit'),
        kind = !structured
          ? 'chat'
          : /提取练习题|retrieval practice question/.test(system)
            ? 'quiz'
            : /对比课程练习|compare the response/.test(system)
              ? 'feedback'
              : system.includes('从课程材料提取要点')
                ? 'map'
                : 'organize',
        t = Number(/\[transcript t=(\d+(?:\.\d+)?)/.exec(prompt)?.[1] ?? 0),
        result =
          kind === 'quiz'
            ? { question, answer: reference, t }
            : kind === 'feedback'
              ? { feedback }
              : structured
                ? {
                    rows: [
                      {
                        cue: 'COURSE_GENERATED_CUE_SENTINEL',
                        body: kind === 'map' ? 'COURSE_MAP_OUTPUT_' + requests.length : organized,
                        t,
                        emphasis: false
                      }
                    ],
                    summary: 'COURSE_SUMMARY_SENTINEL'
                  }
                : undefined,
        n = ++step,
        call = structured
          ? { name: 'submit', input: result }
          : mode === 'capture' && n === 1
            ? { name: 'source_read', input: { sourceId: originalId, select: { kind: 'all' }, charLimit: 64000 } }
            : mode === 'capture' && n === 2
              ? {
                  name: 'note_create',
                  input: {
                    title: '真实课程速记',
                    rows: [{ cue: 'Actual learner cue', body: `[▶ 0](jiwei://source/${courseId}?t=0) ${rawNote}` }]
                  }
                }
              : mode === 'note-read' && n === 1
                ? { name: 'note_read', input: { noteId: noteIds[0], charLimit: 12000 } }
                : null
      requests.push({ mode, kind, body, ...(result ? { result } : {}) })
      writeOpenAiCompletion(
        response,
        {
          id: `course-${mode}-${n}`,
          object: 'chat.completion',
          created: 1,
          model: 'deepseek-flash',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: call ? null : mode === 'resume' ? 'CURRENT_ALLOWED_COURSE_REPLY' : reply,
                ...(call
                  ? {
                      tool_calls: [
                        {
                          id: `course-${mode}-${n}`,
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
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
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
    inspectCourse = () => owner<ReturnType<typeof inspectCourseDependencies>>('inspectCourseDependencies', [directory, noteIds[0]]),
    route = () =>
      app.evaluate(
        ({ session }, url) =>
          session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://api.deepseek.com/v1/*'] }, (details, callback) =>
            callback({ redirectURL: details.url.replace('https://api.deepseek.com/v1', url) })
          ),
        origin + '/v1'
      ),
    active = () =>
      page.evaluate(async () => {
        const state = await window.jiwei.browser.state()
        return state.tabs.find((tab) => tab.id === state.activeId)!
      }),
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
    block = (blocked: boolean) =>
      page.evaluate(async (blocked) => {
        const settings = await window.jiwei.settings.get()
        await window.jiwei.settings.set({ browser: { ...settings.browser, aiBlockedSites: blocked ? ['127.0.0.1'] : [] } })
      }, blocked),
    panel = () => page.getByTestId('course-panel')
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
          browser: { ...settings.browser, proactivity: 'quiet', course: { autoTimestamp: false, autoSlides: false, quiz: false } },
          ai: { ...settings.ai, localCompute: 'cpu', embedding: { mode: 'local', providerId: null, model: null } }
        })
        await window.jiwei.embedding.installLocal()
        return (
          await window.jiwei.providers.save({
            kind: 'deepseek',
            name: 'Controlled course lineage',
            baseUrl: 'https://api.deepseek.com/v1',
            apiKey: 'controlled-course-key',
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
    await navTo(page, /^笔记/)
    await page.keyboard.press('ControlOrMeta+n')
    await page.getByPlaceholder('笔记标题').fill('课程观察工作区')
    await page.keyboard.press('Enter')
    await page.getByRole('button', { name: '在笔记旁打开浏览器' }).click()
    const tabId = await page.evaluate((url) => window.jiwei.browser.open(url, { newTab: true }), webUrl)
    await expect(panel()).toBeVisible()
    await expect.poll(() => active().then((tab) => tab.sourceId)).toBeTruthy()
    courseId = (await active()).sourceId!
    await expect
      .poll(() =>
        page.evaluate(
          (id) => window.jiwei.segments.list(id).then((segments) => segments.filter((segment) => segment.kind === 'transcript').length),
          courseId
        )
      )
      .toBe(10)
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.sources.indexStatus(id), courseId)).serving, { timeout: 120000 })
      .toBe('ready')
    const capturing = await begin({
      ...base,
      text: '读取获准来源，创建带课程时间链接的速记笔记。',
      scope: { type: 'items', notes: [], sources: [originalId] }
    })
    const approval = page.getByTestId('approval-card')
    await expect(approval).toContainText('新建笔记《真实课程速记》')
    await expect(approval).toContainText('Actual learner cue')
    await approval.getByRole('button', { name: '允许', exact: true }).click()
    await finish(capturing)
    noteIds.push((await page.evaluate(() => window.jiwei.notes.list({ search: '真实课程速记' })))[0].id)
    await expect.poll(async () => JSON.stringify((await inspect()).notes[0].document)).toContain(rawNote)
    await navTo(page, /^笔记/)
    await page.locator(`[data-note-id="${noteIds[0]}"]`).click()
    if (!(await page.getByTestId('browser-pane').count())) await page.getByRole('button', { name: '在笔记旁打开浏览器' }).click()
    await page.evaluate((id) => window.jiwei.browser.activate(id), tabId)
    await expect(panel()).toBeVisible()
    await page.evaluate(async (providerId) => {
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({ ai: { ...settings.ai, chat: { providerId, model: 'deepseek-flash' } } })
    }, providerId)
    mode = 'organize'
    await panel().getByLabel('课后整理', { exact: true }).click()
    await expect(page.getByRole('button', { name: '全部接受', exact: true })).toBeVisible()
    await page.getByRole('button', { name: '全部接受', exact: true }).click()
    await expect(page.locator('.cornell-doc')).toContainText(organized)
    await expect(page.locator('.cornell-doc')).toContainText(rawNote)
    await expect.poll(async () => (await inspectCourse()).proposals[0]?.status).toBe('resolved')
    const organizedReceipt = (await inspectCourse()).proposals[0],
      steps = organizedReceipt.generation.steps,
      organizedRequests = requests.filter((entry) => entry.mode === 'organize')
    expect(steps.map((step) => step.kind)).toEqual(['map', 'map', 'organize'])
    expect(steps.at(-1)!.parents).toEqual(steps.slice(0, -1).map((step) => step.id))
    expect(organizedReceipt.payloadMatches && organizedReceipt.graphMatches && organizedReceipt.stepsMatch).toBe(true)
    expect(organizedRequests).toHaveLength(3)
    for (const [i, step] of steps.entries()) {
      const wire = organizedRequests[i].body as { messages: { role: string; content: string }[] }
      expect(step.systemHash).toBe(sha(wire.messages.find((message) => message.role === 'system')!.content))
      expect(step.promptHash).toBe(sha(wire.messages.find((message) => message.role === 'user')!.content))
      expect(step.resultHash).toBe(sha(JSON.stringify(organizedRequests[i].result)))
    }
    const vaultId = organizedReceipt.generation.vaultId,
      physical = () =>
        owner<{ revisionId: string; readyProjectionIds: string[]; vectorErrors: string[] } | null>('inspectSemanticPhysical', [
          join(directory, 'data/jiwei.db'),
          { vaultId, entityType: 'note', entityId: noteIds[0] }
        ])
    await expect.poll(async () => (await physical())?.readyProjectionIds.length ?? 0, { timeout: 120000 }).toBeGreaterThan(0)
    const organizedPhysical = (await physical())!
    await page.screenshot({ path: join(directory, 'course-organization-accepted.png') })
    mode = 'quiz'
    const quizUrl = webUrl + '?quiz=1'
    await page.evaluate(({ id, url }) => window.jiwei.browser.navigate(id, url), { id: tabId, url: quizUrl })
    await expect.poll(() => active().then((tab) => tab.url)).toBe(quizUrl)
    await expect(panel()).toBeVisible()
    const expand = panel().getByRole('button', { name: '展开课程面板' })
    if (await expand.isVisible()) await expand.click()
    await expect(page.getByTestId('course-transcript')).toContainText(cueTexts[0])
    await panel().getByLabel('幻灯片', { exact: true }).click()
    await panel().getByLabel('边看边测', { exact: true }).click()
    await page.evaluate((id) => window.jiwei.browser.seek(id, 26, false), tabId)
    await inCoursePage(app, quizUrl, 'document.querySelector("video").play()')
    const quizPanel = page.getByTestId('course-quiz')
    await expect(quizPanel.getByRole('textbox')).toBeVisible({ timeout: 30000 })
    await expect(quizPanel).toContainText(question)
    await quizPanel.getByRole('textbox').fill('Actual course learner response')
    await quizPanel.getByRole('button', { name: '对照答案', exact: true }).click()
    await expect(quizPanel).toContainText(feedback)
    await page.screenshot({ path: join(directory, 'course-quiz-feedback.png') })
    const cardsBefore = (await inspectCourse()).cards.length
    await quizPanel.getByRole('button', { name: '加入复习', exact: true }).click()
    await expect(quizPanel).toHaveCount(0)
    await expect
      .poll(
        async () =>
          (await inspectCourse()).proposals.filter(
            (proposal) => proposal.generation.steps[0].kind === 'quiz' && proposal.status === 'resolved'
          ).length
      )
      .toBe(1)
    await expect.poll(async () => (await inspectCourse()).cards.length).toBeGreaterThan(cardsBefore)
    await expect(page.locator('.cornell-doc')).toContainText(question)
    await expect(page.locator('.cornell-doc')).toContainText(reference)
    await page.evaluate((id) => window.jiwei.course.configure(id, { slides: false }), tabId)
    await page.evaluate((id) => window.jiwei.browser.playback(id, false), tabId)
    await expect
      .poll(
        async () => {
          const current = (await inspectCourse()).index
          return !!current && current.sourceEpoch === current.currentEpoch && current.revisionId !== organizedPhysical.revisionId
        },
        { timeout: 120000 }
      )
      .toBe(true)
    const reviewPhysical = (await physical())!
    expect(reviewPhysical.readyProjectionIds.length).toBeGreaterThan(0)
    expect(reviewPhysical.vectorErrors).toEqual([])
    expect(reviewPhysical.revisionId).toBe((await inspectCourse()).index!.revisionId)
    writeFileSync(
      join(directory, 'course-index-publication.json'),
      JSON.stringify({ organizedPhysical, reviewPhysical, currentIndex: (await inspectCourse()).index }, null, 2)
    )
    mode = 'cached-quiz'
    const cachedQuiz = await page.evaluate((id) => window.jiwei.course.quiz(id), tabId),
      beforeDenied = requests.length,
      beforeBlock = await inspect()
    await block(true)
    const denied = await page.evaluate(async (id) => {
      const results: string[] = []
      try {
        await window.jiwei.course.check(id, 'Blocked answer')
        results.push('unexpected-feedback')
      } catch (error) {
        results.push(String(error))
      }
      try {
        await window.jiwei.course.review(id, null)
        results.push('unexpected-review')
      } catch (error) {
        results.push(String(error))
      }
      return results
    }, cachedQuiz.id)
    expect(denied).toHaveLength(2)
    expect(denied.every((error) => !error.startsWith('unexpected'))).toBe(true)
    expect(requests).toHaveLength(beforeDenied)
    expect((await inspect()).notes[0].stateHash).toBe(beforeBlock.notes[0].stateHash)
    await block(false)
    mode = 'note-read'
    const turn = await finish(
      await begin({ ...base, text: '读取已确认的课程笔记。', scope: { type: 'items', notes: noteIds, sources: [] } })
    )
    expect(JSON.stringify(requests.filter((entry) => entry.mode === 'note-read'))).toContain(organized)
    const before = await inspect(),
      courseBefore = await inspectCourse()
    expect(before.notes[0].usable).toBe(true)
    await page.evaluate(async (id) => {
      await window.jiwei.browser.close(id)
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({ ai: { ...settings.ai, chat: { providerId: null, model: null } } })
    }, tabId)
    await app.close()
    app = await launchRagApp(directory, '')
    page = await app.firstWindow()
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await route()
    const restarted = await inspect()
    expect(restarted.notes).toEqual(before.notes)
    await page.evaluate((id) => window.jiwei.sources.update(id, { aiExcluded: true }), originalId)
    const ancestorRevoked = await inspect()
    expect(ancestorRevoked.notes[0].usable).toBe(false)
    await page.evaluate((id) => window.jiwei.sources.update(id, { aiExcluded: false }), originalId)
    expect((await inspect()).notes[0].usable).toBe(true)
    await block(true)
    const websiteBlocked = await inspect()
    expect(websiteBlocked.notes[0].usable).toBe(false)
    mode = 'resume'
    const resumed = await finish(
        await begin({
          ...base,
          conversationId: turn.conversation.id,
          text: '只使用当前获准的材料。',
          scope: { type: 'items', notes: [], sources: [] }
        })
      ),
      sent = JSON.stringify(requests.filter((entry) => entry.mode === 'resume'))
    for (const marker of [original, rawNote, organized, question, reference, reply, ...cueTexts]) expect(sent).not.toContain(marker)
    const after = await inspect(),
      courseAfter = await inspectCourse()
    expect(after.messages.find((message) => message.id === resumed.assistantMessageId)?.omissions).toEqual({
      omittedMessages: 1,
      reasonCode: 'EVIDENCE_HISTORY_UNAVAILABLE'
    })
    expect(after.notes[0].stateHash).toBe(before.notes[0].stateHash)
    expect(after.notes[0].graphs).toEqual(before.notes[0].graphs)
    expect(courseAfter.proposals).toEqual(courseBefore.proposals)
    expect(courseAfter.cards).toEqual(courseBefore.cards)
    for (const observation of [beforeBlock, before, courseBefore, restarted, ancestorRevoked, websiteBlocked, after, courseAfter]) {
      expect(observation.readonly).toBe(true)
      expect(observation.changesBefore).toEqual(observation.changesAfter)
    }
    expect(sha(readFileSync(file, 'utf8'))).toBe(sha(original))
    expect(errors).toEqual([])
    writeFileSync(
      join(directory, 'course-observations.json'),
      JSON.stringify({ beforeBlock, before, courseBefore, restarted, ancestorRevoked, websiteBlocked, after, courseAfter }, null, 2)
    )
    passed = true
  } catch (error) {
    writeFileSync(
      join(directory, 'course-failure.json'),
      JSON.stringify({ message: String(error), stack: error instanceof Error ? error.stack : null }, null, 2)
    )
    throw error
  } finally {
    writeFileSync(join(directory, 'course-diagnostic.json'), JSON.stringify(await inspect().catch(() => ({ unavailable: true })), null, 2))
    writeFileSync(
      join(directory, 'course-generation-diagnostic.json'),
      JSON.stringify(await inspectCourse().catch(() => ({ unavailable: true })), null, 2)
    )
    writeFileSync(
      join(directory, 'course-jobs.json'),
      JSON.stringify(await page.evaluate(() => window.jiwei.jobs.list()).catch(() => []), null, 2)
    )
    await app.close()
    await new Promise<void>((done) => server.close(() => done()))
    await new Promise<void>((done) => site.server.close(() => done()))
    writeFileSync(join(directory, 'course-requests.json'), JSON.stringify(requests, null, 2))
    writeFileSync(
      join(directory, 'course-execution.json'),
      JSON.stringify({ passed, requests: requests.length, siteRequests, errors, originalId, courseId, noteIds, messageIds }, null, 2)
    )
  }
})
