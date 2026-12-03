import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import * as Y from 'yjs'
import { DOC_FIELD } from '../src/shared/types'
import type { ChatSendRequest } from '../src/shared/schemas'
import type { AiTask } from '../src/shared/tasks'
import type {
  inspectTaskDependencies,
  inspectTaskTriggerDependencies,
  inspectDerivedDependencies
} from './fixtures/knowledgeHealthDependencyEvidence'
import { launchRagApp } from './fixtures/ragApp'
import { navTo } from './fixtures/nav'
import { writeOpenAiCompletion } from './fixtures/openaiResponse'

test('actual reminder triggers rebuild admitted metadata and preserve all local output ancestry through acceptance and restart', async () => {
  test.setTimeout(180000)
  const directory = process.env.JIWEI_TRACE_OUTPUT
      ? resolve(process.env.JIWEI_TRACE_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'rag-task-trigger-dependencies-')),
    emptyCache = join(directory, 'empty-cache'),
    helper = join(directory, 'task-trigger-evidence.cjs'),
    originalTitle = 'TRIGGER_ORIGINAL_NOTE_SENTINEL',
    eventTitle = 'TRIGGER_DERIVED_EVENT_SENTINEL',
    outputA = 'TRIGGER_INDEPENDENT_OUTPUT_A',
    outputB = 'TRIGGER_DERIVED_OUTPUT_B',
    requests: { phase: string; body: unknown }[] = [],
    observations: unknown[] = [],
    errors: string[] = []
  mkdirSync(emptyCache, { recursive: true })
  await build({
    stdin: {
      contents:
        "export {inspectTaskDependencies,inspectTaskTriggerDependencies,inspectDerivedDependencies} from './e2e/fixtures/knowledgeHealthDependencyEvidence'",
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
  let phase = 'create',
    step = 0,
    noteId = '',
    targetA = '',
    targetB = '',
    passed = false
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (part) => {
      raw += part
    })
    request.on('end', () => {
      const body = JSON.parse(raw) as { stream?: boolean; tools?: { function: { name: string } }[] },
        structured = body.tools?.[0]?.function.name === 'submit',
        task = body.tools?.some((t) => t.function.name === 'task_output_action'),
        recordPhase = structured ? phase + ':briefing' : task ? phase + ':task' : phase
      requests.push({ phase: recordPhase, body })
      let call: { name: string; input: unknown } | null = null
      if (structured) call = { name: 'submit', input: { text: 'A fresh briefing from admitted inputs.' } }
      else if (task) {
        if (++step === 1) call = { name: 'task_output_action', input: { title: phase === 'omitted' ? outputA : outputB } }
      } else if (phase === 'create' && body.tools?.length) {
        step++
        if (step === 1) call = { name: 'note_read', input: { noteId } }
        if (step === 2)
          call = {
            name: 'plan_event_create',
            input: { title: eventTitle, startAt: Date.now() - 1000, endAt: Date.now() + 3600000, kind: 'event' }
          }
      }
      writeOpenAiCompletion(
        response,
        {
          id: 'controlled-task-trigger-' + requests.length,
          object: 'chat.completion',
          created: 1,
          model: 'deepseek-flash',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: call ? null : task ? (phase === 'omitted' ? outputA : outputB) : 'Independent response from admitted inputs.',
                ...(call
                  ? {
                      tool_calls: [
                        {
                          id: 'trigger-call-' + requests.length,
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
    owner = <T>(operation: string, args: unknown[]): Promise<T> =>
      app.evaluate(
        (_electron, input) => {
          const probe = process.getBuiltinModule('module').createRequire(input.helper)(input.helper)
          return probe[input.operation](...input.args)
        },
        { helper, operation, args }
      ),
    inspect = () => owner<ReturnType<typeof inspectTaskTriggerDependencies>>('inspectTaskTriggerDependencies', [directory]),
    runEvidence = (runId: string) => owner<ReturnType<typeof inspectTaskDependencies>>('inspectTaskDependencies', [directory, runId]),
    notes = () =>
      owner<ReturnType<typeof inspectDerivedDependencies>>('inspectDerivedDependencies', [
        directory,
        [noteId, targetA, targetB].filter(Boolean),
        []
      ]),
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
      return turn
    },
    send = async (input: ChatSendRequest) => {
      step = 0
      return finish(await page.evaluate((input) => window.jiwei.chat.send(input), input))
    },
    waitTask = async (task: AiTask) => {
      await expect
        .poll(async () => (await page.evaluate((id) => window.jiwei.tasks.runs(id), task.id))[0]?.status, { timeout: 45000 })
        .toBe('ok')
      return (await page.evaluate((id) => window.jiwei.tasks.runs(id), task.id))[0]
    }
  try {
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await route()
    const providerId = await page.evaluate(async () => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      const p = await window.jiwei.providers.save({
          kind: 'deepseek',
          name: 'Controlled task trigger provenance',
          baseUrl: 'https://api.deepseek.com/v1',
          apiKey: 'controlled-trigger-key',
          models: ['deepseek-flash']
        }),
        settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({
        capture: { ...settings.capture, daily: false },
        ai: { ...settings.ai, chat: { providerId: p.id, model: 'deepseek-flash' } }
      })
      return p.id
    })
    const original = await page.evaluate((title) => window.jiwei.notes.create({ title }), originalTitle)
    noteId = original.id
    const doc = new Y.Doc()
    try {
      Y.applyUpdate(doc, Uint8Array.from(await page.evaluate(async (id) => [...(await window.jiwei.notes.loadDoc(id))], noteId)))
      const vector = Y.encodeStateVector(doc),
        row = doc.getXmlFragment(DOC_FIELD).toArray()[0] as Y.XmlElement,
        column = row.toArray().find((n) => n instanceof Y.XmlElement && n.nodeName === 'cornellBody') as Y.XmlElement,
        p = column.toArray()[0] as Y.XmlElement,
        value = new Y.XmlText()
      value.insert(0, 'Actual original learning material behind the requested event.')
      p.insert(0, [value])
      await page.evaluate(({ id, update }) => window.jiwei.notes.pushUpdate(id, Uint8Array.from(update)), {
        id: noteId,
        update: [...Y.encodeStateAsUpdate(doc, vector)]
      })
    } finally {
      doc.destroy()
    }
    const base = {
        conversationId: null,
        providerId,
        model: 'deepseek-flash',
        effort: 'off' as const,
        web: 'off' as const,
        scope: { type: 'all' as const }
      },
      created = await page.evaluate((input) => window.jiwei.chat.send(input), {
        ...base,
        text: 'Read this note and create the requested calendar event.',
        context: { targets: [], noteId }
      })
    await navTo(page, /积微助手/)
    await page.locator(`[data-conversation-id="${created.conversation.id}"] button[data-sidebar-row]`).click()
    await page.getByRole('button', { name: '允许', exact: true }).last().click()
    await finish(created)
    const event = (
      await page.evaluate(() => window.jiwei.plan.events({ startAt: Date.now() - 3600000, endAt: Date.now() + 7200000 }))
    ).find((e) => e.title === eventTitle)!
    expect(event).toBeTruthy()
    targetA = (await page.evaluate(() => window.jiwei.notes.create({ title: 'Trigger independent local target A' }))).id
    const taskA = await page.evaluate(
      (noteId) =>
        window.jiwei.tasks.save({
          name: 'Trigger omission task A',
          instruction: 'Use the admitted trigger metadata and submit every selected local result.',
          trigger: { type: 'calendar', minutesBefore: 0 },
          tools: [],
          outputs: { inbox: true, actions: true, briefing: true, noteId }
        }),
      targetA
    )
    await page.evaluate((id) => window.jiwei.notes.update(id, { aiExcluded: true }), noteId)
    phase = 'omitted'
    step = 0
    const omitted = await waitTask(taskA),
      omittedWire = JSON.stringify(requests.filter((r) => r.phase === 'omitted:task').map((r) => r.body))
    expect(omittedWire).not.toContain(eventTitle)
    expect(omittedWire).toContain('omittedInputs')
    expect(omitted.summary).toContain('部分触发材料')
    expect(omitted.resultRefs.map((r) => r.type).sort()).toEqual(['action', 'briefing', 'inbox', 'proposal'])
    const omittedEvidence = await runEvidence(omitted.id)
    expect(JSON.stringify(omittedEvidence.graph)).not.toContain(noteId)
    expect(omittedEvidence.readable).toBe(true)
    observations.push({ omitted, omittedEvidence, triggers: await inspect() })
    await page.keyboard.press('ControlOrMeta+,')
    await page.getByRole('tab', { name: 'AI 任务', exact: true }).click()
    await expect(page.locator(`[data-task-id="${taskA.id}"]`)).toContainText('部分触发材料无法用于 AI，本次已省略。')
    await page.screenshot({ path: join(directory, 'omitted-trigger-inputs.png') })
    await page.evaluate((task) => window.jiwei.tasks.save({ ...task, enabled: false }), taskA)
    await app.close()
    app = await launchRagApp(directory)
    page = await app.firstWindow()
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await route()
    await page.evaluate((id) => window.jiwei.notes.update(id, { aiExcluded: false }), noteId)
    // User editing the original event retains its inherited original-note graph.
    await page.evaluate(
      (event) => window.jiwei.plan.eventSave({ ...event, startAt: Date.now() - 1000, endAt: Date.now() + 3600000 }),
      event
    )
    await page.keyboard.press('ControlOrMeta+n')
    await page.getByPlaceholder('笔记标题').fill('Trigger derived local target B')
    await page.keyboard.press('Enter')
    await expect
      .poll(async () => (await page.evaluate(() => window.jiwei.notes.list({ search: 'Trigger derived local target B' }))).length)
      .toBe(1)
    targetB = (await page.evaluate(() => window.jiwei.notes.list({ search: 'Trigger derived local target B' })))[0].id
    phase = 'admitted'
    step = 0
    const taskB = await page.evaluate(
      (noteId) =>
        window.jiwei.tasks.save({
          name: 'Trigger admitted task B',
          instruction: 'Use the admitted trigger metadata and submit every selected local result.',
          trigger: { type: 'calendar', minutesBefore: 0 },
          tools: [],
          outputs: { inbox: true, actions: true, briefing: true, noteId }
        }),
      targetB
    )
    await page.keyboard.press('ControlOrMeta+,')
    await page.getByRole('tab', { name: 'AI 任务', exact: true }).click()
    const admitted = await waitTask(taskB)
    await expect(page.getByTestId('tasks-settings')).toContainText(outputB)
    const wire = JSON.stringify(requests.filter((r) => r.phase === 'admitted:task').map((r) => r.body))
    expect(wire).toContain(eventTitle)
    expect(admitted.resultRefs.map((r) => r.type).sort()).toEqual(['action', 'briefing', 'inbox', 'proposal'])
    const admittedEvidence = await runEvidence(admitted.id)
    expect(JSON.stringify(admittedEvidence.graph)).toContain(noteId)
    expect(admittedEvidence).toMatchObject({ readable: true, payloadMatches: true, graphMatches: true })
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: '全部接受', exact: true }).click()
    await expect(page.locator('.cornell-doc')).toContainText(outputB)
    await expect
      .poll(async () =>
        (await notes()).notes
          .find((n) => n.id === targetB)
          ?.paragraphs.map((p) => p.text)
          .join('\n')
      )
      .toContain(outputB)
    const accepted = await notes(),
      triggers = await inspect()
    expect(triggers.receipts).toHaveLength(2)
    for (const receipt of triggers.receipts) {
      expect(receipt).toMatchObject({
        valueMatches: true,
        graphMatches: true,
        jobMatches: true,
        saved: { claimedRunId: expect.any(String) },
        job: { status: 'done' }
      })
      const recordedPhase = receipt.saved.taskId === taskA.id ? 'omitted:task' : 'admitted:task',
        contents = requests
          .filter((r) => r.phase === recordedPhase)
          .flatMap((r) => (r.body as { messages: { content: unknown }[] }).messages.map((m) => m.content))
      expect(contents.some((content) => typeof content === 'string' && content.includes(JSON.stringify(receipt.saved.value)))).toBe(true)
    }
    observations.push({ admitted, admittedEvidence, accepted, triggers })
    phase = 'before'
    await page.evaluate(() => window.jiwei.today.briefing(true))
    expect(JSON.stringify(requests.filter((r) => r.phase === 'before:briefing').map((r) => r.body))).toContain(outputB)
    await page.screenshot({ path: join(directory, 'accepted-trigger-output.png') })
    await app.close()
    app = await launchRagApp(directory)
    page = await app.firstWindow()
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await route()
    expect((await notes()).notes.find((n) => n.id === targetB)?.stateHash).toBe(accepted.notes.find((n) => n.id === targetB)?.stateHash)
    phase = 'revoked'
    await page.evaluate((id) => window.jiwei.notes.update(id, { aiExcluded: true }), noteId)
    const afterA = await runEvidence(omitted.id),
      afterB = await runEvidence(admitted.id),
      afterNotes = await notes()
    expect(afterA.readable).toBe(true)
    expect(afterB.readable).toBe(false)
    expect(afterNotes.notes.find((n) => n.id === targetB)?.usable).toBe(false)
    expect(afterNotes.notes.find((n) => n.id === targetB)?.stateHash).toBe(accepted.notes.find((n) => n.id === targetB)?.stateHash)
    await page.evaluate(() => window.jiwei.today.briefing(true))
    const laterWire = JSON.stringify(requests.filter((r) => r.phase === 'revoked:briefing').map((r) => r.body))
    expect(laterWire).not.toContain(outputB)
    expect(laterWire).not.toContain(eventTitle)
    expect(laterWire).toContain(outputA)
    await send({ ...base, conversationId: created.conversation.id, text: 'Continue using only currently admitted inputs.' })
    expect(JSON.stringify(requests.filter((r) => r.phase === 'revoked').map((r) => r.body))).not.toContain(eventTitle)
    expect(
      (await page.evaluate(() => window.jiwei.plan.events({ startAt: Date.now() - 3600000, endAt: Date.now() + 7200000 }))).some(
        (e) => e.title === eventTitle
      )
    ).toBe(true)
    await navTo(page, /今日/)
    await expect(page.getByTestId('today-task-results')).toContainText(outputB)
    await page.screenshot({ path: join(directory, 'revoked-local-trigger-history.png') })
    observations.push({ afterA, afterB, afterNotes, triggers: await inspect() })
    for (const value of [omittedEvidence, admittedEvidence, accepted, triggers, afterA, afterB, afterNotes]) {
      expect(value.readonly).toBe(true)
      expect(value.changesBefore).toEqual(value.changesAfter)
    }
    expect(errors).toEqual([])
    passed = true
  } finally {
    writeFileSync(join(directory, 'requests.json'), JSON.stringify(requests, null, 2))
    writeFileSync(join(directory, 'observations.json'), JSON.stringify(observations, null, 2))
    writeFileSync(
      join(directory, 'summary.json'),
      JSON.stringify({ passed, httpRequests: requests.length, errors, actualReminderTimers: true, realProviderAcceptance: false }, null, 2)
    )
    if (!passed) await page.screenshot({ path: join(directory, 'failure.png') }).catch(() => {})
    await app.close().catch(() => {})
    await new Promise<void>((done) => {
      server.close(() => done())
      server.closeAllConnections()
    })
    if (previousCache === undefined) delete process.env.JIWEI_TEST_MODEL_CACHE_ROOT
    else process.env.JIWEI_TEST_MODEL_CACHE_ROOT = previousCache
  }
})
