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
import type { inspectDerivedDependencies } from './fixtures/knowledgeHealthDependencyEvidence'
import type { ChatSend } from '../src/shared/schemas'
import { skipWithoutLlamaRuntime } from './fixtures/externalResources'

test.skip(process.env.JIWEI_INGEST_MODEL_TEST !== '1', 'Requires the explicitly authorized existing local model')
const directCreate = process.env.JIWEI_DERIVED_CREATE_TOOL_TEST === '1'
const recapMode = process.env.JIWEI_DERIVED_RECAP_TEST === '1'
const scenarioName = recapMode
  ? 'browser recap and a subsequently saved reply retain actual Q&A provenance after UI acceptance, restart and revocation'
  : directCreate
    ? 'confirmed note_create and a subsequently saved reply retain transitive source permissions after restart without changing local history'
    : 'uncited replies saved and auto-applied through the note UI retain transitive source permissions after restart without changing local history'
test(scenarioName, async () => {
  skipWithoutLlamaRuntime()
  test.setTimeout(240000)
  const directory = process.env.JIWEI_TRACE_OUTPUT
      ? resolve(process.env.JIWEI_TRACE_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'rag-derived-permissions-')),
    helper = join(directory, 'dependency-evidence.cjs'),
    file = join(directory, 'original.txt'),
    original = 'DERIVED_ORIGINAL_SOURCE_SENTINEL. The approved retention period is 13 days.',
    replies = ['DERIVED_FIRST_UNCITED_SENTINEL', 'DERIVED_SECOND_UNCITED_SENTINEL', 'DERIVED_HISTORY_UNCITED_SENTINEL', 'Fresh answer.'],
    sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex'),
    wireOffset = directCreate || recapMode ? 1 : 0,
    directTitle = 'First derived permission note'
  mkdirSync(directory, { recursive: true })
  writeFileSync(file, original, { flag: 'wx', mode: 0o444 })
  await build({
    stdin: {
      contents:
        "export {inspectDerivedDependencies} from './e2e/fixtures/knowledgeHealthDependencyEvidence'; export {prepareSemanticEmbeddingResources,inspectSemanticPhysical} from './e2e/fixtures/ragSemanticEvidence'",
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
  const requests: unknown[] = []
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (part) => (raw += part))
    request.on('end', () => {
      const body = JSON.parse(raw) as { stream?: boolean }
      requests.push(body)
      const create = directCreate && requests.length === 1,
        recap = recapMode && requests.length === 2
      writeOpenAiCompletion(
        response,
        {
          id: 'derived-permission-protocol',
          object: 'chat.completion',
          created: 1,
          model: 'deepseek-flash',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content:
                  create || recap
                    ? null
                    : recapMode && requests.length === 1
                      ? replies[0]
                      : (replies[requests.length - 1 - wireOffset] ?? 'Unexpected extra request.'),
                ...(create || recap
                  ? {
                      tool_calls: [
                        {
                          id: 'actual-note-create',
                          type: 'function' as const,
                          function: {
                            name: recap ? 'submit' : 'note_create',
                            arguments: JSON.stringify(
                              recap
                                ? { rows: [{ cue: 'Explicit recap output', body: replies[0] }] }
                                : {
                                    title: directTitle,
                                    rows: [{ cue: 'Explicit created output', body: replies[0] }]
                                  }
                            )
                          }
                        }
                      ]
                    }
                  : {})
              },
              finish_reason: create || recap ? 'tool_calls' : 'stop'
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
  const errors: string[] = [],
    noteIds: string[] = [],
    messageIds: string[] = [],
    owner = <T>(operation: string, args: unknown[]): Promise<T> =>
      app.evaluate(
        (_electron, input) => {
          const probe = process.getBuiltinModule('module').createRequire(input.helper)(input.helper)
          return probe[input.operation](...input.args)
        },
        { helper, operation, args }
      ),
    inspect = () => owner<ReturnType<typeof inspectDerivedDependencies>>('inspectDerivedDependencies', [directory, noteIds, messageIds]),
    waitIndexed = async (noteId: string) => {
      const actual = (await inspect()).notes.find((note) => note.id === noteId)!,
        parent = actual.graphs.flatMap((graph) => graph.dependencies).find((dependency) => dependency.parent.type === 'snapshot')!.parent
      if (parent.type !== 'snapshot') throw new Error('CONTROLLED_DERIVED_ROOT_MISSING')
      let terminal = 'pending'
      await expect
        .poll(
          async () => {
            const physical = await owner<{ readyProjectionIds: string[] } | null>('inspectSemanticPhysical', [
              join(directory, 'data', 'jiwei.db'),
              { vaultId: parent.rootRef.vaultId, entityType: 'note', entityId: noteId }
            ])
            if ((physical?.readyProjectionIds.length ?? 0) > 0) terminal = 'ready'
            else {
              const latest = (await page.evaluate(() => window.jiwei.jobs.list()))
                .filter((job) => job.key === 'ingest:note:' + noteId)
                .sort((a, b) => b.createdAt - a.createdAt)[0]
              if (latest?.status === 'failed') terminal = 'failed:' + latest.error
            }
            return terminal !== 'pending'
          },
          { timeout: 120000 }
        )
        .toBe(true)
      expect(terminal).toBe('ready')
    },
    route = () =>
      app.evaluate(({ session }, url) => {
        session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://api.deepseek.com/v1/*'] }, (details, callback) =>
          callback({ redirectURL: details.url.replace('https://api.deepseek.com/v1', url) })
        )
      }, url),
    send = async (input: ChatSend) => {
      const turn = await page.evaluate((input) => window.jiwei.chat.send(input), input)
      if (directCreate && messageIds.length === 0) {
        await expect
          .poll(async () => (await page.evaluate(() => window.jiwei.agent.pending())).some((request) => request.tool === 'note_create'))
          .toBe(true)
        expect((await page.evaluate(() => window.jiwei.notes.list({}))).filter((note) => note.title === directTitle)).toEqual([])
        const approval = (await page.evaluate(() => window.jiwei.agent.pending())).find((request) => request.tool === 'note_create')!
        expect(await page.evaluate((id) => window.jiwei.agent.decide({ id, allow: true }), approval.id)).toBe(true)
      }
      await expect
        .poll(
          async () =>
            (await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).find(
              (message) => message.id === turn.assistantMessageId
            )?.status
        )
        .toBe('done')
      const answer = (await page.evaluate((id) => window.jiwei.chat.messages(id), turn.conversation.id)).find(
        (message) => message.id === turn.assistantMessageId
      )!
      expect(answer.citations).toEqual([])
      messageIds.push(answer.id)
      return { turn, answer }
    },
    saveAndApply = async (conversationId: string, messageId: string, answer: string, title: string) => {
      const saved = await page.evaluate((input) => window.jiwei.chat.saveAnswer(input), {
        conversationId,
        messageId,
        answer,
        cue: 'Explicit saved answer',
        noteId: null,
        sourceId: null
      })
      expect(saved.created).toBe(true)
      noteIds.push(saved.noteId)
      await page.evaluate(({ id, title }) => window.jiwei.notes.update(id, { title }), { id: saved.noteId, title })
      await navTo(page, /^笔记/, { again: true })
      await page.getByText(title, { exact: true }).first().click()
      await expect(page.locator('.cornell-row')).toHaveCount(1)
      await expect(page.locator('.cornell-row').first()).toContainText(answer)
      await expect(page.getByRole('button', { name: '全部接受' })).toHaveCount(0)
      // The editor pushes its real Yjs update after its normal 400ms debounce.
      // Visible text is not proof that a later AI request can read the stored doc.
      await expect
        .poll(async () =>
          (await inspect()).notes.find((note) => note.id === saved.noteId)?.paragraphs.some((paragraph) => paragraph.text.includes(answer))
        )
        .toBe(true)
      return saved.noteId
    }
  try {
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await owner('prepareSemanticEmbeddingResources', [])
    await page.evaluate(async () => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({
        ai: { ...settings.ai, localCompute: 'cpu', embedding: { mode: 'local', providerId: null, model: null } }
      })
      await window.jiwei.embedding.installLocal()
    })
    const source = (await page.evaluate((file) => window.jiwei.sources.importPaths([file]), file)).imported[0]
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.sources.indexStatus(id), source.id)).serving, { timeout: 120000 })
      .toBe('ready')
    await route()
    const providerId = await page.evaluate(
        async () =>
          (
            await window.jiwei.providers.save({
              kind: 'deepseek',
              name: 'Controlled derived permissions',
              baseUrl: 'https://api.deepseek.com/v1',
              apiKey: 'controlled-derived-key',
              models: ['deepseek-flash']
            })
          ).id
      ),
      base = { conversationId: null, providerId, model: 'deepseek-flash', effort: 'off' as const, web: 'off' as const }
    const first = await send({
      ...base,
      ...(recapMode
        ? { kind: 'inline' as const, anchor: { kind: 'source-text' as const, parentType: 'source' as const, parentId: source.id } }
        : {}),
      text: '请读取当前资料。',
      scope: { type: 'items', notes: [], sources: [source.id] },
      context: { sourceId: source.id, targets: [] }
    })
    expect(JSON.stringify(requests[0])).toContain(original)
    expect(first.answer.content).toBe(replies[0])
    const middle = recapMode
        ? await (async () => {
            // Recap uses the default model. Leave Today before configuring it so
            // its unrelated briefing never changes this scenario's wire order.
            await navTo(page, /^笔记/, { again: true })
            const result = await page.evaluate(
                async ({ sourceId, providerId }) => {
                  const settings = await window.jiwei.settings.get()
                  try {
                    await window.jiwei.settings.set({ ai: { ...settings.ai, chat: { providerId, model: 'deepseek-flash' } } })
                    return await window.jiwei.browser.recap(sourceId, null)
                  } finally {
                    const current = await window.jiwei.settings.get()
                    await window.jiwei.settings.set({ ai: { ...current.ai, chat: settings.ai.chat } })
                  }
                },
                { sourceId: source.id, providerId }
              ),
              note = (await page.evaluate(() => window.jiwei.notes.list({}))).find((note) => note.id === result.noteId)!
            expect(JSON.stringify(requests[1])).toContain(replies[0])
            noteIds.push(note.id)
            await navTo(page, /^笔记/, { again: true })
            await page.getByText(note.title, { exact: true }).first().click()
            await expect(page.getByRole('button', { name: '全部接受', exact: true })).toBeVisible()
            await page.getByRole('button', { name: '全部接受', exact: true }).click()
            await expect
              .poll(async () => (await inspect()).notes[0]?.paragraphs.some((paragraph) => paragraph.text.includes(replies[0])))
              .toBe(true)
            await expect(page.locator('.cornell-row').first()).toContainText(replies[0])
            return note.id
          })()
        : directCreate
          ? await (async () => {
              const note = (await page.evaluate(() => window.jiwei.notes.list({}))).find((note) => note.title === directTitle)!
              expect(note).toBeDefined()
              noteIds.push(note.id)
              await navTo(page, /^笔记/, { again: true })
              await page.getByText('First derived permission note', { exact: true }).first().click()
              await expect(page.locator('.cornell-row').first()).toContainText(replies[0])
              return note.id
            })()
          : await saveAndApply(first.turn.conversation.id, first.answer.id, first.answer.content, 'First derived permission note'),
      middleProbe = (await inspect()).notes[0],
      middleBlock = middleProbe.paragraphs.find((paragraph) => paragraph.text.includes(replies[0]))
    writeFileSync(join(directory, 'first-save.json'), JSON.stringify(middleProbe, null, 2))
    expect(middleBlock).toBeDefined()
    expect(middleProbe.usable).toBe(true)
    expect(middleProbe.graphs.every((graph) => graph.completeness === 'complete')).toBe(true)
    expect(
      middleProbe.graphs.some((graph) =>
        graph.dependencies.some((dependency) => dependency.parent.type === 'snapshot' && dependency.parent.rootRef.entityId === source.id)
      )
    ).toBe(true)
    if (directCreate || recapMode) await waitIndexed(middle)
    const second = await send({
      ...base,
      text: '请读取当前笔记。',
      scope: { type: 'items', notes: [middle], sources: [] },
      context: { targets: [{ kind: 'block', parentType: 'note', parentId: middle, ownerId: middleBlock!.id }] }
    })
    expect(JSON.stringify(requests[1 + wireOffset])).toContain(replies[0])
    expect(second.answer.content).toBe(replies[1])
    const final = await saveAndApply(
        second.turn.conversation.id,
        second.answer.id,
        second.answer.content,
        'Second derived permission note'
      ),
      before = await inspect(),
      finalBlock = before.notes[1].paragraphs.find((paragraph) => paragraph.text.includes(replies[1]))
    expect(finalBlock).toBeDefined()
    expect(before.notes.every((note) => note.usable && note.graphs.length)).toBe(true)
    expect(before.notes.map((note) => note.proposals.length)).toEqual([directCreate ? 0 : 1, 1])
    expect(
      before.notes[1].graphs.some((graph) =>
        graph.dependencies.some((dependency) => dependency.parent.type === 'snapshot' && dependency.parent.rootRef.entityId === middle)
      )
    ).toBe(true)
    if (directCreate || recapMode) await waitIndexed(final)
    await page.screenshot({ path: join(directory, 'saved-derived-note.png') })
    await app.close()
    app = await launchRagApp(directory, '')
    page = await app.firstWindow()
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    const restarted = await inspect()
    expect(restarted.notes).toEqual(before.notes)
    expect(restarted.messages).toEqual(before.messages)
    await route()
    const third = await send({
      ...base,
      text: '请读取当前笔记。',
      scope: { type: 'items', notes: [final], sources: [] },
      context: { targets: [{ kind: 'block', parentType: 'note', parentId: final, ownerId: finalBlock!.id }] }
    })
    expect(JSON.stringify(requests[2 + wireOffset])).toContain(replies[1])
    expect(third.answer.content).toBe(replies[2])
    await page.evaluate((id) => window.jiwei.sources.update(id, { aiExcluded: true }), source.id)
    const revoked = await inspect()
    expect(revoked.notes.every((note) => !note.usable)).toBe(true)
    expect(revoked.notes.map((note) => note.document)).toEqual(before.notes.map((note) => note.document))
    expect(revoked.notes.map((note) => note.stateHash)).toEqual(before.notes.map((note) => note.stateHash))
    await send({ ...base, conversationId: third.turn.conversation.id, text: '新问题：2加2等于几？', scope: { type: 'none' } })
    for (const sentinel of [original, ...replies.slice(0, 3)]) expect(JSON.stringify(requests[3 + wireOffset])).not.toContain(sentinel)
    const history = await page.evaluate((id) => window.jiwei.chat.messages(id), third.turn.conversation.id)
    expect(history.find((message) => message.id === third.answer.id)?.content).toBe(replies[2])
    const after = await inspect()
    expect(after.messages.at(-1)!.omissions).toEqual({ omittedMessages: 1, reasonCode: 'EVIDENCE_HISTORY_UNAVAILABLE' })
    expect(after.notes.map((note) => note.stateHash)).toEqual(before.notes.map((note) => note.stateHash))
    for (const inspection of [before, restarted, revoked, after]) {
      expect(inspection.readonly).toBe(true)
      expect(inspection.changesAfter).toEqual(inspection.changesBefore)
    }
    await navTo(page, /^笔记/, { again: true })
    await page.getByText('Second derived permission note', { exact: true }).first().click()
    await expect(page.locator('.cornell-row').first()).toContainText(replies[1])
    await page.screenshot({ path: join(directory, 'revoked-local-note.png') })
    expect(sha(readFileSync(file))).toBe(sha(original))
    expect(requests).toHaveLength(4 + wireOffset)
    expect(errors).toEqual([])
    writeFileSync(
      join(directory, 'derived-evidence.json'),
      JSON.stringify({ before, restarted, revoked, after, originalHash: sha(original), requests }, null, 2)
    )
    passed = true
  } finally {
    const jobs = await page.evaluate(() => window.jiwei.jobs.list()).catch(() => [])
    await app.close()
    await new Promise<void>((done) => server.close(() => done()))
    writeFileSync(join(directory, 'derived-requests.json'), JSON.stringify(requests, null, 2))
    writeFileSync(
      join(directory, 'derived-execution.json'),
      JSON.stringify(
        { passed, directCreate, recapMode, requests: requests.length, rendererErrors: errors, noteIds, messageIds, jobs },
        null,
        2
      )
    )
  }
})
