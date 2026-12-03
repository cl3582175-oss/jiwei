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
import type {
  inspectTaskDependencies,
  inspectInboxDependencies,
  inspectActionDependencies,
  inspectDerivedDependencies
} from './fixtures/knowledgeHealthDependencyEvidence'
import { skipWithoutLlamaRuntime } from './fixtures/externalResources'

test.skip(process.env.JIWEI_INGEST_MODEL_TEST !== '1', 'Requires the authorized existing local model')
test('actual background task reads a source and persists all output ancestry through UI acceptance, restart and morning-brief revocation', async () => {
  skipWithoutLlamaRuntime()
  test.setTimeout(180000)
  const directory = process.env.JIWEI_TRACE_OUTPUT
      ? resolve(process.env.JIWEI_TRACE_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'rag-task-dependencies-')),
    helper = join(directory, 'task-evidence.cjs'),
    file = join(directory, 'original.txt'),
    original = 'TASK_SOURCE_ORIGINAL_SENTINEL. The approved retention period is 13 days.',
    markers = {
      inbox: 'TASK_INBOX_RESULT_SENTINEL',
      proposal: 'TASK_PROPOSAL_RESULT_SENTINEL',
      action: 'TASK_ACTION_RESULT_SENTINEL',
      summary: 'TASK_SUMMARY_RESULT_SENTINEL'
    },
    requests: { mode: string; body: unknown }[] = [],
    errors: string[] = [],
    sha = (text: string) => createHash('sha256').update(text).digest('hex')
  mkdirSync(directory, { recursive: true })
  writeFileSync(file, original, { flag: 'wx', mode: 0o444 })
  await build({
    stdin: {
      contents:
        "export {inspectTaskDependencies,inspectInboxDependencies,inspectActionDependencies,inspectDerivedDependencies} from './e2e/fixtures/knowledgeHealthDependencyEvidence'; export {prepareSemanticEmbeddingResources} from './e2e/fixtures/ragSemanticEvidence'",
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
  let mode: 'task' | 'before' | 'revoked' = 'task',
    step = 0,
    sourceId = ''
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (part) => (raw += part))
    request.on('end', () => {
      const body = JSON.parse(raw) as { stream?: boolean },
        n = ++step
      requests.push({ mode, body })
      const calls = [
          { name: 'source_read', input: { sourceId, select: { kind: 'all' }, charLimit: 64000 } },
          { name: 'task_output_inbox', input: { text: markers.inbox } },
          { name: 'task_output_note_proposal', input: { title: '实际任务提案', text: markers.proposal } },
          { name: 'task_output_action', input: { title: markers.action } },
          { name: 'task_output_briefing', input: { text: 'Task submitted the requested local results.' } }
        ],
        call = mode === 'task' ? calls[n - 1] : { name: 'submit', input: { text: 'A fresh independent morning briefing for the user.' } }
      writeOpenAiCompletion(
        response,
        {
          id: `controlled-task-${mode}-${n}`,
          object: 'chat.completion',
          created: 1,
          model: 'deepseek-flash',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: call ? null : markers.summary,
                ...(call
                  ? {
                      tool_calls: [
                        { id: `task-${n}`, type: 'function' as const, function: { name: call.name, arguments: JSON.stringify(call.input) } }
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
    passed = false,
    taskId = '',
    runId = '',
    noteId = '',
    itemId = '',
    actionId = ''
  const owner = <T>(operation: string, args: unknown[]): Promise<T> =>
      app.evaluate(
        (_electron, input) => {
          const probe = process.getBuiltinModule('module').createRequire(input.helper)(input.helper)
          return probe[input.operation](...input.args)
        },
        { helper, operation, args }
      ),
    inspect = () => owner<ReturnType<typeof inspectTaskDependencies>>('inspectTaskDependencies', [directory, runId]),
    inbox = () => owner<ReturnType<typeof inspectInboxDependencies>>('inspectInboxDependencies', [directory, [itemId]]),
    actions = () => owner<ReturnType<typeof inspectActionDependencies>>('inspectActionDependencies', [directory, [actionId]]),
    notes = () => owner<ReturnType<typeof inspectDerivedDependencies>>('inspectDerivedDependencies', [directory, [noteId], []]),
    route = () =>
      app.evaluate(
        ({ session }, url) =>
          session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://api.deepseek.com/v1/*'] }, (details, callback) =>
            callback({ redirectURL: details.url.replace('https://api.deepseek.com/v1', url) })
          ),
        url
      ),
    setModel = (providerId: string | null) =>
      page.evaluate(async (providerId) => {
        const settings = await window.jiwei.settings.get()
        await window.jiwei.settings.set({ ai: { ...settings.ai, chat: { providerId, model: providerId ? 'deepseek-flash' : null } } })
      }, providerId)
  try {
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await owner('prepareSemanticEmbeddingResources', [])
    const providerId = await page.evaluate(async () => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({
        capture: { ...settings.capture, daily: false },
        ai: { ...settings.ai, localCompute: 'cpu', embedding: { mode: 'local', providerId: null, model: null } }
      })
      await window.jiwei.embedding.installLocal()
      return (
        await window.jiwei.providers.save({
          kind: 'deepseek',
          name: 'Controlled task ancestry',
          baseUrl: 'https://api.deepseek.com/v1',
          apiKey: 'controlled-task-key',
          models: ['deepseek-flash']
        })
      ).id
    })
    const source = (await page.evaluate((file) => window.jiwei.sources.importPaths([file]), file)).imported[0]
    sourceId = source.id
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.sources.indexStatus(id), sourceId)).serving, { timeout: 120000 })
      .toBe('ready')
    await page.keyboard.press('ControlOrMeta+n')
    await page.getByPlaceholder('笔记标题').fill('实际后台任务目标')
    await page.keyboard.press('Enter')
    await expect.poll(async () => (await page.evaluate(() => window.jiwei.notes.list({ search: '实际后台任务目标' }))).length).toBe(1)
    noteId = (await page.evaluate(() => window.jiwei.notes.list({ search: '实际后台任务目标' })))[0].id
    await route()
    await setModel(providerId)
    const task = await page.evaluate(
      async ({ noteId, sourceId }) =>
        window.jiwei.tasks.save({
          name: '实际来源链任务',
          instruction: `Read the authorized source ${sourceId} and submit the selected local outputs.`,
          trigger: { type: 'manual' },
          tools: ['source_read'],
          outputs: { inbox: true, briefing: true, noteId, actions: true }
        }),
      { noteId, sourceId }
    )
    taskId = task.id
    await page.keyboard.press('ControlOrMeta+,')
    await page.getByRole('tab', { name: 'AI 任务', exact: true }).click()
    await expect(page.getByTestId('tasks-settings')).toContainText('实际来源链任务')
    await page.getByRole('button', { name: '运行一次', exact: true }).click()
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.tasks.runs(id), taskId))[0]?.status, { timeout: 40000 })
      .toBe('ok')
    const run = (await page.evaluate((id) => window.jiwei.tasks.runs(id), taskId))[0]
    runId = run.id
    expect(run.summary).toBe(markers.summary)
    expect(run.resultRefs.map((ref) => ref.type).sort()).toEqual(['action', 'briefing', 'inbox', 'proposal'])
    expect(requests).toHaveLength(6)
    expect(JSON.stringify(requests[1].body)).toContain(original)
    itemId = run.resultRefs.find((ref) => ref.type === 'inbox')!.id
    actionId = run.resultRefs.find((ref) => ref.type === 'action')!.id
    const generated = await inspect(),
      generatedInbox = await inbox(),
      generatedActions = await actions()
    for (const graph of [generated.graph, generatedInbox.items[0].input!.graph, generatedActions.actions[0].graph]) {
      expect(graph.completeness).toBe('complete')
      expect(
        graph.dependencies.some((dependency) => dependency.parent.type === 'snapshot' && dependency.parent.rootRef.entityId === sourceId)
      ).toBe(true)
    }
    expect(generated.payloadMatches && generated.graphMatches && generated.readable).toBe(true)
    writeFileSync(join(directory, 'task-generated.json'), JSON.stringify({ generated, generatedInbox, generatedActions }, null, 2))
    await page.keyboard.press('Escape')
    await expect(page.getByText('实际任务提案').first()).toBeVisible()
    await page.getByRole('button', { name: '全部接受', exact: true }).click()
    await expect(page.locator('.cornell-doc')).toContainText(markers.proposal)
    // Rendering precedes the normal debounced Yjs push. Capture the persisted
    // document, so restart compares the actual accepted state, not an old one.
    await expect
      .poll(async () => (await notes()).notes[0].paragraphs.map((paragraph) => paragraph.text).join('\n'))
      .toContain(markers.proposal)
    const confirmed = await notes()
    expect(confirmed.notes[0].usable).toBe(true)
    writeFileSync(join(directory, 'task-confirmed.json'), JSON.stringify(confirmed, null, 2))
    mode = 'before'
    step = 0
    await page.evaluate(() => window.jiwei.today.briefing(true))
    const firstBriefing = requests.filter((request) => request.mode === 'before')
    expect(firstBriefing).toHaveLength(1)
    expect(JSON.stringify(firstBriefing[0].body)).toContain(markers.summary)
    await setModel(null)
    await app.close()
    app = await launchRagApp(directory, '')
    page = await app.firstWindow()
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await route()
    expect((await inspect()).row).toEqual(generated.row)
    expect((await notes()).notes[0].stateHash).toBe(confirmed.notes[0].stateHash)
    expect((await inbox()).items[0].input).toEqual(generatedInbox.items[0].input)
    await page.keyboard.press('ControlOrMeta+0')
    await page.evaluate((id) => window.jiwei.sources.update(id, { aiExcluded: true }), sourceId)
    mode = 'revoked'
    step = 0
    await setModel(providerId)
    await page.evaluate(() => window.jiwei.today.briefing(true))
    await setModel(null)
    const later = requests.filter((request) => request.mode === 'revoked')
    expect(later).toHaveLength(1)
    const serialized = JSON.stringify(later[0].body)
    for (const marker of [original, ...Object.values(markers)]) expect(serialized).not.toContain(marker)
    expect(serialized).toContain('selected_authorized_task_results')
    expect(serialized).toContain('omittedInputs')
    const after = await inspect(),
      afterInbox = await inbox(),
      afterActions = await actions(),
      afterNotes = await notes()
    expect(after.row).toEqual(generated.row)
    expect(after.readable).toBe(false)
    expect(afterInbox.items[0].row).toEqual(generatedInbox.items[0].row)
    expect(afterInbox.items[0].input?.readable).toBe(false)
    expect(afterActions.actions[0].row).toEqual(generatedActions.actions[0].row)
    expect(afterActions.actions[0].readable).toBe(false)
    expect(afterNotes.notes[0].stateHash).toBe(confirmed.notes[0].stateHash)
    expect(afterNotes.notes[0].usable).toBe(false)
    await navTo(page, /^今日/)
    await expect(page.getByTestId('today-task-results')).toContainText(markers.summary)
    await page.screenshot({ path: join(directory, 'revoked-local-task-results.png') })
    for (const observation of [generated, generatedInbox, generatedActions, confirmed, after, afterInbox, afterActions, afterNotes]) {
      expect(observation.readonly).toBe(true)
      expect(observation.changesBefore).toEqual(observation.changesAfter)
    }
    expect(sha(readFileSync(file, 'utf8'))).toBe(sha(original))
    expect(requests).toHaveLength(8)
    expect(errors).toEqual([])
    writeFileSync(
      join(directory, 'task-observations.json'),
      JSON.stringify({ generated, generatedInbox, generatedActions, confirmed, after, afterInbox, afterActions, afterNotes }, null, 2)
    )
    passed = true
  } finally {
    await app.close()
    await new Promise<void>((done) => server.close(() => done()))
    writeFileSync(join(directory, 'task-requests.json'), JSON.stringify(requests, null, 2))
    writeFileSync(
      join(directory, 'task-execution.json'),
      JSON.stringify({ passed, requests: requests.length, rendererErrors: errors, taskId, runId, noteId, itemId, actionId }, null, 2)
    )
  }
})
