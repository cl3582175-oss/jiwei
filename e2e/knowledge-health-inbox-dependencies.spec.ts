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
import { InboxSuggestionSchema } from '../src/shared/inbox'
import type { ChatSend } from '../src/shared/schemas'
import type {
  inspectInboxDependencies,
  inspectActionDependencies,
  inspectDerivedDependencies
} from './fixtures/knowledgeHealthDependencyEvidence'
import { skipWithoutLlamaRuntime } from './fixtures/externalResources'

test.skip(process.env.JIWEI_INGEST_MODEL_TEST !== '1', 'Requires the authorized existing local model')
test('actual inbox tool, classification and confirmed filing retain dependencies through restart and source revocation', async () => {
  skipWithoutLlamaRuntime()
  test.setTimeout(180000)
  const directory = process.env.JIWEI_TRACE_OUTPUT
      ? resolve(process.env.JIWEI_TRACE_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'rag-inbox-lineage-')),
    helper = join(directory, 'inbox-evidence.cjs'),
    file = join(directory, 'original.txt'),
    original = 'INBOX_ORIGINAL_SOURCE_SENTINEL. The approved retention period is 13 days.',
    captures = ['INBOX_NOTE_INPUT_SENTINEL', 'INBOX_ACTION_INPUT_SENTINEL', 'INBOX_UNFILED_INPUT_SENTINEL'],
    rowText = 'INBOX_CONFIRMED_ROW_SENTINEL',
    actionText = 'INBOX_CONFIRMED_ACTION_SENTINEL',
    replyText = 'INBOX_DERIVED_REPLY_SENTINEL',
    requests: { mode: string; body: unknown }[] = [],
    errors: string[] = [],
    buildObservations: unknown[] = [],
    itemIds: string[] = [],
    messageIds: string[] = [],
    sha = (text: string) => createHash('sha256').update(text).digest('hex')
  mkdirSync(directory, { recursive: true })
  writeFileSync(file, original, { flag: 'wx', mode: 0o444 })
  await build({
    stdin: {
      contents:
        "export {inspectInboxDependencies,inspectActionDependencies,inspectDerivedDependencies} from './e2e/fixtures/knowledgeHealthDependencyEvidence'; export {prepareSemanticEmbeddingResources,inspectSemanticPhysical} from './e2e/fixtures/ragSemanticEvidence'; export {captureCompiledWorkerBuild} from './src/main/lib/workerBuild'",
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
  let mode: 'capture' | 'classify' | 'read' | 'revoked' = 'capture',
    step = 0,
    classified: unknown = null
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (part) => (raw += part))
    request.on('end', () => {
      const body = JSON.parse(raw) as { stream?: boolean },
        currentStep = ++step
      requests.push({ mode, body })
      let call: { name: string; input: unknown } | null = null
      if (mode === 'capture' && currentStep <= captures.length) call = { name: 'inbox_add', input: { text: captures[currentStep - 1] } }
      if (mode === 'classify') {
        classified = {
          suggestions: [
            {
              id: itemIds[0],
              suggestion: InboxSuggestionSchema.parse({
                type: 'idea',
                action: 'new_note',
                newNoteTitle: '实际收件箱归档笔记',
                rows: [{ cue: '保留时长', body: rowText }],
                reason: 'Preserve the actual captured note'
              })
            },
            {
              id: itemIds[1],
              suggestion: InboxSuggestionSchema.parse({
                type: 'todo',
                action: 'action_item',
                actionTitle: actionText,
                reason: 'Preserve the actual captured task'
              })
            }
          ]
        }
        call = { name: 'submit', input: classified }
      }
      if ((mode === 'read' || mode === 'revoked') && currentStep === 1)
        call = { name: 'actions_list', input: { status: 'all', includeMetadata: true } }
      writeOpenAiCompletion(
        response,
        {
          id: `controlled-inbox-${mode}-${currentStep}`,
          object: 'chat.completion',
          created: 1,
          model: 'deepseek-flash',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: call ? null : replyText,
                ...(call
                  ? {
                      tool_calls: [
                        {
                          id: `inbox-${mode}-${currentStep}`,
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
    passed = false,
    noteId = '',
    actionId = ''
  const owner = <T>(operation: string, args: unknown[]): Promise<T> =>
      app.evaluate(
        (_electron, input) => {
          const probe = process.getBuiltinModule('module').createRequire(input.helper)(input.helper)
          return probe[input.operation](...input.args)
        },
        { helper, operation, args }
      ),
    observeBuild = () =>
      app.evaluate(({ app }, helper) => {
        const require = process.getBuiltinModule('module').createRequire(helper),
          probe = require(helper),
          fs = require('node:fs') as typeof import('node:fs'),
          path = require('node:path') as typeof import('node:path'),
          entry = path.join(app.getAppPath(), 'out', 'main', 'worker.js'),
          root = path.dirname(entry),
          stamps = () => {
            const values: { path: string; identity: string }[] = [],
              pending = [root]
            while (pending.length) {
              const current = pending.pop()!,
                stat = fs.lstatSync(current, { bigint: true })
              values.push({
                path: path.relative(root, current),
                identity: [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
              })
              if (stat.isDirectory())
                for (const item of fs.readdirSync(current, { withFileTypes: true })) {
                  if (item.isDirectory() || item.name.endsWith('.js')) pending.push(path.join(current, item.name))
                }
            }
            return values.sort((a, b) => a.path.localeCompare(b.path))
          },
          state = globalThis as typeof globalThis & {
            inboxBuildProbe?: { receipt: { hash: string; files: unknown; assertCurrent(): void }; initial: ReturnType<typeof stamps> }
          }
        if (!state.inboxBuildProbe) state.inboxBuildProbe = { receipt: probe.captureCompiledWorkerBuild(entry), initial: stamps() }
        const saved = state.inboxBuildProbe
        let reasonCode: string | null = null
        try {
          saved.receipt.assertCurrent()
        } catch (error) {
          reasonCode = error instanceof Error && /^[A-Z_]+$/.test(error.message) ? error.message : 'BUILD_CHECK_FAILED'
        }
        return {
          runtime: process.versions.electron,
          hash: saved.receipt.hash,
          freshHash: probe.captureCompiledWorkerBuild(entry).hash,
          reasonCode,
          initial: saved.initial,
          current: stamps(),
          files: saved.receipt.files
        }
      }, helper),
    inspect = () => owner<ReturnType<typeof inspectInboxDependencies>>('inspectInboxDependencies', [directory, itemIds]),
    notes = () =>
      owner<ReturnType<typeof inspectDerivedDependencies>>('inspectDerivedDependencies', [directory, noteId ? [noteId] : [], messageIds]),
    actions = () => owner<ReturnType<typeof inspectActionDependencies>>('inspectActionDependencies', [directory, [actionId]]),
    route = () =>
      app.evaluate(
        ({ session }, url) =>
          session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://api.deepseek.com/v1/*'] }, (details, callback) =>
            callback({ redirectURL: details.url.replace('https://api.deepseek.com/v1', url) })
          ),
        url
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
    }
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
            name: 'Controlled inbox lineage',
            baseUrl: 'https://api.deepseek.com/v1',
            apiKey: 'controlled-inbox-key',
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
    buildObservations.push(await observeBuild())
    const capture = await begin({
      ...base,
      text: '请读取资料，并把三条结果分别放入收件箱。',
      scope: { type: 'items', notes: [], sources: [source.id] },
      context: { sourceId: source.id, targets: [] }
    })
    for (const text of captures) {
      const approval = page.getByTestId('approval-card')
      await expect(approval).toContainText(text)
      await approval.getByRole('button', { name: '允许', exact: true }).click()
    }
    await finish(capture)
    expect(requests).toHaveLength(4)
    expect(JSON.stringify(requests[0].body)).toContain(original)
    const items = await page.evaluate(() => window.jiwei.inbox.list())
    for (const text of captures) itemIds.push(items.find((item) => item.text === text)!.id)
    const captured = await inspect()
    expect(captured.items.every((item) => item.input?.readable)).toBe(true)
    for (const item of captured.items)
      expect(
        item.input!.graph.dependencies.some(
          (dependency) => dependency.parent.type === 'snapshot' && dependency.parent.rootRef.entityId === source.id
        )
      ).toBe(true)
    await page.evaluate(async (providerId) => {
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({ ai: { ...settings.ai, chat: { providerId, model: 'deepseek-flash' } } })
    }, providerId)
    mode = 'classify'
    step = 0
    await page.keyboard.press('ControlOrMeta+0')
    await page.getByRole('button', { name: '整理收件箱', exact: true }).click()
    for (const id of itemIds.slice(0, 2))
      await expect.poll(async () => (await page.evaluate((id) => window.jiwei.inbox.get(id), id))?.status).toBe('suggested')
    const classifiedState = await inspect(),
      classificationRequest = requests.find((entry) => entry.mode === 'classify')!.body as {
        messages: { role: string; content: string | { type: string; text?: string }[] }[]
      },
      textFor = (role: string) =>
        classificationRequest.messages
          .filter((message) => message.role === role)
          .map((message) =>
            typeof message.content === 'string' ? message.content : message.content.map((part) => part.text ?? '').join('')
          )
          .join('\n')
    expect(requests.filter((entry) => entry.mode === 'classify')).toHaveLength(1)
    for (const item of classifiedState.items.slice(0, 2)) {
      expect(item.suggestion?.readable).toBe(true)
      expect(item.suggestion?.systemHash).toBe(sha(textFor('system')))
      expect(item.suggestion?.promptHash).toBe(sha(textFor('user')))
      expect(item.suggestion?.resultHash).toBe(sha(JSON.stringify(classified)))
    }
    // Persist the explicit test provider only for the inbox classifier. Each
    // chat below supplies its provider, so restarting on Today cannot launch an
    // unrelated automatic briefing against this task's controlled responder.
    await page.evaluate(async () => {
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({ ai: { ...settings.ai, chat: { providerId: null, model: null } } })
    })
    buildObservations.push(await observeBuild())
    await app.close()
    app = await launchRagApp(directory, '')
    page = await app.firstWindow()
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await route()
    buildObservations.push(await observeBuild())
    expect((await inspect()).items).toEqual(classifiedState.items)
    await page.keyboard.press('ControlOrMeta+0')
    for (const id of itemIds.slice(0, 2)) {
      await page.getByTestId(`inbox-${id}`).getByRole('button', { name: '接受建议', exact: true }).click()
      await expect.poll(async () => (await page.evaluate((id) => window.jiwei.inbox.get(id), id))?.status).toBe('filed')
    }
    noteId = (await page.evaluate((id) => window.jiwei.inbox.get(id), itemIds[0]))!.filedTo!.noteId!
    actionId = (await page.evaluate((id) => window.jiwei.inbox.get(id), itemIds[1]))!.filedTo!.actionId!
    const before = await inspect(),
      beforeNotes = await notes(),
      beforeActions = await actions(),
      vaultId = beforeNotes.notes[0].graphs[0].dependencies.find((dependency) => dependency.parent.type === 'snapshot')!
        .authorizationContext!.rootRef.vaultId
    expect(beforeNotes.notes[0].usable).toBe(true)
    expect(beforeActions.actions[0].readable).toBe(true)
    buildObservations.push(await observeBuild())
    await expect
      .poll(
        async () =>
          (
            await owner<{ readyProjectionIds: string[] } | null>('inspectSemanticPhysical', [
              join(directory, 'data/jiwei.db'),
              { vaultId, entityType: 'note', entityId: noteId }
            ])
          )?.readyProjectionIds.length ?? 0,
        { timeout: 120000 }
      )
      .toBeGreaterThan(0)
    buildObservations.push(await observeBuild())
    mode = 'read'
    const block = (await page.evaluate((id) => window.jiwei.notes.blocks(id), noteId)).find((block) => block.text.includes(rowText))!
    const reading = await finish(
      await begin({
        ...base,
        text: '请读取归档笔记并列出行动项。',
        scope: { type: 'items', notes: [noteId], sources: [] },
        context: { targets: [{ kind: 'block', parentType: 'note', parentId: noteId, ownerId: block.id }] }
      })
    )
    expect(JSON.stringify(requests.filter((request) => request.mode === 'read'))).toContain(rowText)
    expect(JSON.stringify(requests.filter((request) => request.mode === 'read'))).toContain(actionText)
    const sent = await notes()
    buildObservations.push(await observeBuild())
    await app.close()
    app = await launchRagApp(directory, '')
    page = await app.firstWindow()
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await route()
    expect((await notes()).notes.map((note) => note.stateHash)).toEqual(sent.notes.map((note) => note.stateHash))
    await page.evaluate((id) => window.jiwei.sources.update(id, { aiExcluded: true }), source.id)
    await page.keyboard.press('ControlOrMeta+0')
    await page.evaluate(async (providerId) => {
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({ ai: { ...settings.ai, chat: { providerId, model: 'deepseek-flash' } } })
    }, providerId)
    const countBefore = requests.length
    expect(await page.evaluate((id) => window.jiwei.inbox.triage([id]), itemIds[2])).toBe(0)
    expect(requests).toHaveLength(countBefore)
    await page.evaluate(async () => {
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({ ai: { ...settings.ai, chat: { providerId: null, model: null } } })
    })
    mode = 'revoked'
    await finish(
      await begin({
        ...base,
        conversationId: reading.conversation.id,
        text: '列出当前允许提供给模型的行动项。',
        scope: { type: 'items', notes: [], sources: [] }
      })
    )
    const after = await inspect(),
      afterNotes = await notes(),
      afterActions = await actions(),
      afterRequests = JSON.stringify(requests.filter((request) => request.mode === 'revoked'))
    for (const marker of [original, ...captures, rowText, actionText, replyText]) expect(afterRequests).not.toContain(marker)
    expect(afterRequests).toContain('omittedInputs')
    expect(after.items.map((item) => item.row)).toEqual(before.items.map((item) => item.row))
    expect(after.items.every((item) => !item.input?.readable)).toBe(true)
    expect(afterActions.actions[0].readable).toBe(false)
    expect(afterActions.actions[0].row).toEqual(beforeActions.actions[0].row)
    expect(afterNotes.notes[0].usable).toBe(false)
    expect(afterNotes.notes[0].stateHash).toBe(beforeNotes.notes[0].stateHash)
    expect(afterNotes.messages.slice(0, sent.messages.length).map((message) => message.content)).toEqual(
      sent.messages.map((message) => message.content)
    )
    await page.keyboard.press('ControlOrMeta+0')
    await page.getByRole('checkbox', { name: '显示已归档和已忽略' }).check()
    await page.getByTestId(`inbox-${itemIds[0]}`).getByRole('button', { name: '打开笔记（可撤销）', exact: true }).click()
    await expect(page.locator('.cornell-doc')).toContainText(rowText)
    await page.screenshot({ path: join(directory, 'revoked-local-inbox-note.png') })
    for (const observation of [captured, classifiedState, before, beforeNotes, beforeActions, sent, after, afterNotes, afterActions]) {
      expect(observation.readonly).toBe(true)
      expect(observation.changesBefore).toEqual(observation.changesAfter)
    }
    expect(sha(readFileSync(file, 'utf8'))).toBe(sha(original))
    for (const observation of buildObservations as {
      hash: string
      freshHash: string
      initial: unknown
      current: unknown
      reasonCode: string | null
    }[]) {
      expect(observation.reasonCode).toBeNull()
      expect(observation.hash).toBe(observation.freshHash)
      expect(observation.initial).toEqual(observation.current)
    }
    expect(requests).toHaveLength(9)
    expect(errors).toEqual([])
    writeFileSync(
      join(directory, 'inbox-observations.json'),
      JSON.stringify({ captured, classifiedState, before, beforeNotes, beforeActions, sent, after, afterNotes, afterActions }, null, 2)
    )
    passed = true
  } finally {
    try {
      buildObservations.push(await observeBuild())
    } catch {
      buildObservations.push({ reasonCode: 'BUILD_OBSERVATION_UNAVAILABLE' })
    }
    const jobs = await page.evaluate(() => window.jiwei.jobs.list()).catch(() => [])
    writeFileSync(join(directory, 'inbox-build-observations.json'), JSON.stringify(buildObservations, null, 2))
    writeFileSync(join(directory, 'inbox-jobs.json'), JSON.stringify(jobs, null, 2))
    await app.close()
    await new Promise<void>((done) => server.close(() => done()))
    writeFileSync(join(directory, 'inbox-requests.json'), JSON.stringify(requests, null, 2))
    writeFileSync(
      join(directory, 'inbox-execution.json'),
      JSON.stringify({ passed, requests: requests.length, rendererErrors: errors, noteId, actionId, itemIds, messageIds }, null, 2)
    )
  }
})
