import { expect, test } from '@playwright/test'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { build } from 'esbuild'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import * as Y from 'yjs'
import { DOC_FIELD } from '../src/shared/types'
import { addDays, dayStart, localDay, ScheduleDraft } from '../src/shared/plan'
import { launchRagApp } from './fixtures/ragApp'
import { navTo } from './fixtures/nav'
import { writeOpenAiCompletion } from './fixtures/openaiResponse'
import type { inspectScheduleDependencies } from './fixtures/knowledgeHealthDependencyEvidence'

test('actual schedule preview, confirmation, restart and assistant reuse preserve input revocation and local history', async () => {
  test.setTimeout(150000)
  const directory = process.env.JIWEI_TRACE_OUTPUT
      ? resolve(process.env.JIWEI_TRACE_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'rag-schedule-dependencies-')),
    helper = join(directory, 'schedule-evidence.cjs'),
    emptyCache = join(directory, 'empty-cache'),
    noteTitle = 'SCHEDULE_ORIGINAL_INPUT_SENTINEL',
    goalTitle = '实际排期学习方向',
    requests: { mode: string; body: unknown; output: unknown }[] = [],
    errors: string[] = [],
    observations: unknown[] = [],
    messageIds: string[] = []
  mkdirSync(emptyCache, { recursive: true })
  await build({
    stdin: {
      contents: "export { inspectScheduleDependencies } from './e2e/fixtures/knowledgeHealthDependencyEvidence'",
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
  let mode = 'schedule',
    step = 0,
    goalId = '',
    noteId = '',
    release: (() => void) | undefined,
    passed = false
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (part) => {
      raw += part
    })
    request.on('end', () => {
      const body = JSON.parse(raw) as {
          stream?: boolean
          messages: { role: string; content: string }[]
          tools?: { function: { name: string; parameters: { properties: Record<string, unknown> } } }[]
        },
        structured = body.tools?.[0]?.function.name === 'submit',
        auxiliary = !body.tools?.length,
        properties = body.tools?.[0]?.function.parameters.properties ?? {},
        record = { mode: auxiliary ? 'auxiliary' : mode, body, output: null as unknown }
      requests.push(record)
      let call: { name: string; input: unknown } | null = null
      if (structured && 'text' in properties && !('phases' in properties)) {
        record.mode = 'briefing'
        record.output = { text: 'Independent controlled briefing' }
        call = { name: 'submit', input: record.output }
      } else if (structured && 'phases' in properties) {
        const prompt = body.messages.find((m) => m.role === 'user')!.content,
          input = JSON.parse(/<external-data[^>]*>\s*([\s\S]*?)\s*<\/external-data>/.exec(prompt)![1]),
          day = localDay(input.options.startAt)
        record.output = {
          phases: [
            { title: 'SCHEDULE_GENERATED_PHASE', start: day, end: localDay(input.options.targetAt), objective: 'Practice and review' }
          ],
          milestones: [{ title: 'SCHEDULE_GENERATED_MILESTONE', date: day }],
          sessions: [{ title: 'SCHEDULE_GENERATED_SESSION', date: day, time: '18:00', minutes: 60, phase: 0 }],
          tradeoffs: 'A confirmed local study plan'
        }
        call = { name: 'submit', input: record.output }
      } else if (structured) {
        record.mode = 'unexpected'
        response.writeHead(400).end('Unexpected controlled request')
        return
      } else if (!auxiliary) {
        step++
        if (step === 1) call = { name: 'plan_list', input: { startAt: dayStart(), endAt: addDays(dayStart(), 10), goalId } }
        else if (step === 2) call = { name: 'goals_list', input: { includeMetadata: true } }
      }
      const send = () =>
        writeOpenAiCompletion(
          response,
          {
            id: 'controlled-schedule',
            object: 'chat.completion',
            created: 1,
            model: 'deepseek-flash',
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: call
                    ? null
                    : auxiliary
                      ? 'Independent metadata'
                      : mode === 'read'
                        ? 'SCHEDULE_DERIVED_REPLY_SENTINEL'
                        : 'Independent fresh reply',
                  ...(call
                    ? {
                        tool_calls: [
                          {
                            id: 'schedule-call-' + step,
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
      if (mode === 'late' && structured && 'phases' in properties) release = send
      else send()
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
    previousCache = process.env.JIWEI_TEST_MODEL_CACHE_ROOT
  process.env.JIWEI_TEST_MODEL_CACHE_ROOT = emptyCache
  let app = await launchRagApp(directory),
    page = await app.firstWindow()
  const route = () =>
      app.evaluate(({ session }, endpoint) => {
        session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://api.deepseek.com/v1/*'] }, (details, callback) =>
          callback({ redirectURL: details.url.replace('https://api.deepseek.com/v1', endpoint) })
        )
      }, endpoint),
    inspect = () =>
      app.evaluate(
        (_electron, input) =>
          process
            .getBuiltinModule('module')
            .createRequire(input.helper)(input.helper)
            .inspectScheduleDependencies(input.directory, input.goalId, input.messageIds) as ReturnType<typeof inspectScheduleDependencies>,
        { helper, directory, goalId, messageIds }
      ),
    finish = async (turn: { conversation: { id: string }; assistantMessageId: string }) => {
      await expect
        .poll(
          async () =>
            (await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).find(
              (m) => m.id === turn.assistantMessageId
            )?.status,
          { timeout: 60000 }
        )
        .toBe('done')
      messageIds.push(turn.assistantMessageId)
      return turn
    }
  try {
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await route()
    const providerId = await page.evaluate(async () => {
      const provider = await window.jiwei.providers.save({
          kind: 'deepseek',
          name: 'Controlled schedule provenance',
          baseUrl: 'https://api.deepseek.com/v1',
          apiKey: 'controlled-schedule-key',
          models: ['deepseek-flash']
        }),
        settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({ ai: { ...settings.ai, chat: { providerId: provider.id, model: 'deepseek-flash' } } })
      return provider.id
    })
    noteId = (await page.evaluate((title) => window.jiwei.notes.create({ title }), noteTitle)).id
    const doc = new Y.Doc()
    try {
      Y.applyUpdate(doc, Uint8Array.from(await page.evaluate(async (id) => [...(await window.jiwei.notes.loadDoc(id))], noteId)))
      const vector = Y.encodeStateVector(doc),
        row = doc.getXmlFragment(DOC_FIELD).toArray()[0] as Y.XmlElement,
        body = row.toArray().find((node) => node instanceof Y.XmlElement && node.nodeName === 'cornellBody') as Y.XmlElement,
        paragraph = body.toArray()[0] as Y.XmlElement,
        text = new Y.XmlText()
      text.insert(0, 'Actual user-authored scheduling material about retrieval practice.')
      paragraph.insert(0, [text])
      await page.evaluate(({ id, update }) => window.jiwei.notes.pushUpdate(id, Uint8Array.from(update)), {
        id: noteId,
        update: [...Y.encodeStateAsUpdate(doc, vector)]
      })
    } finally {
      doc.destroy()
    }
    await expect.poll(async () => (await page.evaluate((id) => window.jiwei.notes.get(id), noteId))?.wordCount).toBeGreaterThan(0)
    goalId = (
      await page.evaluate(
        async ({ title, noteId, startAt, targetAt }) =>
          window.jiwei.goals.save({ title, noteIds: [noteId], startAt, targetAt, weekdayMinutes: [120, 120, 120, 120, 120, 120, 120] }),
        { title: goalTitle, noteId, startAt: addDays(dayStart(), 1), targetAt: addDays(dayStart(), 8) }
      )
    ).id
    await navTo(page, /方向/)
    await page.getByTestId('goals-view').getByText(goalTitle, { exact: true }).click()
    await page.getByRole('button', { name: '排计划', exact: true }).click()
    const dialog = page.getByTestId('schedule-dialog')
    await dialog.getByRole('button', { name: '生成预览', exact: true }).click()
    await expect(dialog.getByTestId('schedule-preview')).toContainText('SCHEDULE_GENERATED_SESSION')
    expect((await inspect()).events).toEqual([])
    await page.screenshot({ path: join(directory, 'schedule-preview.png') })
    await dialog.getByRole('button', { name: '确认写入', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    const saved = await inspect()
    expect(saved.events).toHaveLength(1)
    expect(saved.milestones).toHaveLength(1)
    expect(saved.phases).toHaveLength(1)
    const generation = requests.find((r) => r.mode === 'schedule' && r.output)!,
      wire = generation.body as { messages: { role: string; content: string }[] },
      sha = (text: string) => createHash('sha256').update(text).digest('hex')
    for (const record of [...saved.events, ...saved.milestones, ...saved.phases]) {
      expect(record).toMatchObject({ readable: true, payloadMatches: true, graphMatches: true })
      expect(JSON.stringify(record.receipt.graph)).toContain(noteId)
      expect(record.receipt.steps[0]).toMatchObject({
        purpose: 'plan.schedule',
        systemHash: sha(wire.messages.find((m) => m.role === 'system')!.content),
        promptHash: sha(wire.messages.find((m) => m.role === 'user')!.content),
        resultHash: sha(JSON.stringify(ScheduleDraft.parse(generation.output)))
      })
    }
    expect(JSON.stringify(requests.filter((r) => r.mode === 'schedule'))).toContain(noteTitle)
    observations.push({ saved })
    await page.screenshot({ path: join(directory, 'schedule-saved.png') })
    mode = 'read'
    step = 0
    const base = {
        conversationId: null,
        providerId,
        model: 'deepseek-flash',
        effort: 'off' as const,
        web: 'off' as const,
        scope: { type: 'all' as const }
      },
      turn = await finish(
        await page.evaluate((input) => window.jiwei.chat.send(input), { ...base, text: 'Read the stored direction and calendar.' })
      )
    const before = await inspect()
    expect(before.messages[0].graph).toBeTruthy()
    expect(JSON.stringify(before.messages[0].graph)).toContain(noteId)
    await app.close()
    app = await launchRagApp(directory)
    page = await app.firstWindow()
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await route()
    const reopened = await inspect()
    expect(reopened.events[0]).toMatchObject({ readable: true, payloadMatches: true })
    observations.push({ before, reopened })
    await page.evaluate((id) => window.jiwei.notes.update(id, { aiExcluded: true }), noteId)
    const revoked = await inspect()
    for (const record of [...revoked.events, ...revoked.milestones, ...revoked.phases])
      expect(record).toMatchObject({ readable: false, payloadMatches: true })
    expect(revoked.messages[0].readable).toBe(false)
    mode = 'after'
    step = 0
    await finish(
      await page.evaluate((input) => window.jiwei.chat.send(input), {
        ...base,
        conversationId: turn.conversation.id,
        text: 'Read the current admitted calendar and direction only.'
      })
    )
    const afterWire = JSON.stringify(requests.filter((r) => r.mode === 'after'))
    expect(afterWire).not.toContain('SCHEDULE_GENERATED_')
    expect(afterWire).not.toContain('SCHEDULE_DERIVED_REPLY_SENTINEL')
    expect(afterWire).not.toContain(noteTitle)
    expect(
      (await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).some(
        (m) => m.content === 'SCHEDULE_DERIVED_REPLY_SENTINEL'
      )
    ).toBe(true)
    expect(
      (
        await page.evaluate(({ startAt, endAt }) => window.jiwei.plan.events({ startAt, endAt }), {
          startAt: dayStart(),
          endAt: addDays(dayStart(), 10)
        })
      ).some((e) => e.title === 'SCHEDULE_GENERATED_SESSION')
    ).toBe(true)
    await navTo(page, /方向/)
    await page.getByTestId('goals-view').getByText(goalTitle, { exact: true }).click()
    await page.getByRole('button', { name: '排计划', exact: true }).click()
    await page.getByTestId('schedule-dialog').getByRole('button', { name: '生成预览', exact: true }).click()
    await expect(page.getByTestId('schedule-input-coverage')).toContainText('未发送给 AI')
    await page.screenshot({ path: join(directory, 'schedule-omitted-inputs.png') })
    await page.keyboard.press('Escape')
    await page.evaluate((id) => window.jiwei.notes.update(id, { aiExcluded: false }), noteId)
    mode = 'late'
    const late = page.evaluate(
      ({ goalId, startAt, targetAt }) =>
        window.jiwei.plan.schedulePreview({ goalId, startAt, targetAt, weekdayMinutes: [120, 120, 120, 120, 120, 120, 120] }).then(
          () => ({ succeeded: true, error: '' }),
          (e) => ({ succeeded: false, error: String(e) })
        ),
      { goalId, startAt: addDays(dayStart(), 1), targetAt: addDays(dayStart(), 8) }
    )
    await expect.poll(() => !!release).toBe(true)
    await page.evaluate((id) => window.jiwei.notes.update(id, { title: 'Changed while generation was pending' }), noteId)
    const unblock = release!
    release = undefined
    unblock()
    expect(await late).toMatchObject({ succeeded: false, error: expect.stringMatching(/INPUT_CHANGED|INPUT_UNAVAILABLE/) })
    const final = await inspect()
    expect(final.events).toHaveLength(1)
    expect(final.phases).toHaveLength(1)
    for (const snapshot of [saved, before, reopened, revoked, final])
      expect(snapshot).toMatchObject({ readonly: true, changesBefore: { n: 0 }, changesAfter: { n: 0 } })
    observations.push({ revoked, final })
    expect(errors).toEqual([])
    passed = true
  } catch (error) {
    await page.screenshot({ path: join(directory, 'schedule-failure.png') }).catch(() => {})
    throw error
  } finally {
    release?.()
    await app.close().catch(() => {})
    await new Promise<void>((done) => server.close(() => done()))
    if (previousCache === undefined) delete process.env.JIWEI_TEST_MODEL_CACHE_ROOT
    else process.env.JIWEI_TEST_MODEL_CACHE_ROOT = previousCache
    writeFileSync(join(directory, 'schedule-requests.json'), JSON.stringify(requests, null, 2))
    writeFileSync(join(directory, 'schedule-observations.json'), JSON.stringify(observations, null, 2))
    writeFileSync(
      join(directory, 'schedule-execution.json'),
      JSON.stringify({ passed, goalId, noteId, messageIds, modelRequests: requests.length, rendererErrors: errors }, null, 2)
    )
  }
})
