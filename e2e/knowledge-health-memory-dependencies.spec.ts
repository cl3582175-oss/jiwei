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
import type { inspectDerivedDependencies, inspectConceptDependencies } from './fixtures/knowledgeHealthDependencyEvidence'
import { skipWithoutLlamaRuntime } from './fixtures/externalResources'

test.skip(process.env.JIWEI_INGEST_MODEL_TEST !== '1', 'Requires the authorized existing local model')
const reflectionMode = process.env.JIWEI_REFLECTION_DEPENDENCIES_TEST === '1'
const explainMode = process.env.JIWEI_EXPLAIN_DEPENDENCIES_TEST === '1'
const reviewMode = process.env.JIWEI_REVIEW_DEPENDENCIES_TEST === '1'
const vocabularyMode = process.env.JIWEI_VOCABULARY_DEPENDENCIES_TEST === '1'
const conceptMode = reflectionMode || explainMode || reviewMode || vocabularyMode || process.env.JIWEI_CONCEPT_DEPENDENCIES_TEST === '1'
const scenario = vocabularyMode
  ? 'a vocabulary receipt with UI confirmation and learner notes'
  : reviewMode
    ? 'a UI review grade and learner notes'
    : explainMode
      ? 'immediate selected-concept signals and learner notes'
      : reflectionMode
        ? 'automatic episodes, concepts and cached reflection material'
        : conceptMode
          ? 'automatic concept extraction and learner notes'
          : 'memory_remember and cached user cards'
test(`actual ${scenario} retain later reply lineage after restart and honor source revocation while local history remains`, async () => {
  skipWithoutLlamaRuntime()
  test.setTimeout(180000)
  const directory = process.env.JIWEI_TRACE_OUTPUT
      ? resolve(process.env.JIWEI_TRACE_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'rag-memory-lineage-')),
    helper = join(directory, 'memory-evidence.cjs'),
    file = join(directory, 'original.txt'),
    original =
      'MEMORY_ORIGINAL_SOURCE_SENTINEL. The approved retention period is 13 days.' +
      (explainMode ? ' 条件概率。' : vocabularyMode ? ' This heuristic is a real selected example.' : ''),
    conceptName = vocabularyMode ? 'heuristic' : '条件概率',
    remembered = vocabularyMode ? 'VOCABULARY_LOCAL_GLOSS_SENTINEL' : explainMode ? '条件概率' : 'MEMORY_TOOL_DERIVED_SENTINEL',
    requests: unknown[] = [],
    errors: string[] = [],
    observedNoteIds: string[] = [],
    messageIds: string[] = []
  mkdirSync(directory, { recursive: true })
  writeFileSync(file, original, { flag: 'wx', mode: 0o444 })
  await build({
    stdin: {
      contents:
        "export {inspectDerivedDependencies,inspectConceptDependencies} from './e2e/fixtures/knowledgeHealthDependencyEvidence'; export {prepareSemanticEmbeddingResources} from './e2e/fixtures/ragSemanticEvidence'",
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
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (part) => (raw += part))
    request.on('end', () => {
      const body = JSON.parse(raw) as { stream?: boolean; tools?: { function?: { name: string } }[] },
        extraction = conceptMode && !!body.tools?.some((tool) => tool.function?.name === 'submit'),
        first = requests.length === 0 && !conceptMode,
        toolCall = first || extraction
      requests.push(body)
      writeOpenAiCompletion(
        response,
        {
          id: 'controlled-memory-lineage',
          object: 'chat.completion',
          created: 1,
          model: 'deepseek-flash',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: toolCall ? null : 'MEMORY_UNCITED_REPLY_SENTINEL',
                ...(toolCall
                  ? {
                      tool_calls: [
                        {
                          id: 'actual-memory-remember',
                          type: 'function' as const,
                          function: {
                            name: extraction ? 'submit' : 'memory_remember',
                            arguments: JSON.stringify(
                              extraction
                                ? {
                                    memories: [],
                                    concepts: [{ name: '条件概率', signal: 'confused', note: remembered }],
                                    episode: reflectionMode ? remembered : null
                                  }
                                : { kind: 'fact', content: remembered, sensitive: false }
                            )
                          }
                        }
                      ]
                    }
                  : {})
              },
              finish_reason: toolCall ? 'tool_calls' : 'stop'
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
  const owner = <T>(operation: string, args: unknown[]): Promise<T> =>
      app.evaluate(
        (_electron, input) => {
          const probe = process.getBuiltinModule('module').createRequire(input.helper)(input.helper)
          return probe[input.operation](...input.args)
        },
        { helper, operation, args }
      ),
    inspect = () =>
      owner<ReturnType<typeof inspectDerivedDependencies>>('inspectDerivedDependencies', [directory, observedNoteIds, messageIds]),
    route = () =>
      app.evaluate(({ session }, url) => {
        session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://api.deepseek.com/v1/*'] }, (details, callback) =>
          callback({ redirectURL: url + new URL(details.url).pathname.slice('/v1'.length) })
        )
      }, url),
    send = async (input: ChatSend) => {
      const turn = await page.evaluate((input) => window.jiwei.chat.send(input), input)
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
              name: 'Controlled memory lineage',
              baseUrl: 'https://api.deepseek.com/v1',
              apiKey: 'controlled-memory-key',
              models: ['deepseek-flash']
            })
          ).id
      ),
      base = { conversationId: null, providerId, model: 'deepseek-flash', effort: 'off' as const, web: 'off' as const }
    const first = await send({
      ...base,
      text: '请读取资料并记住这个信息。',
      scope: { type: 'items', notes: [], sources: [source.id] },
      context: { sourceId: source.id, targets: [] }
    })
    if (conceptMode) {
      await page.evaluate(() => window.jiwei.memory.setSettings({ autoLearn: true, learnSkills: false }))
      if (explainMode) {
        const anchor = { kind: 'source-text' as const, parentType: 'source' as const, parentId: source.id, quote: remembered }
        await send({
          ...base,
          skill: 'explain-concept',
          kind: 'inline',
          anchor,
          text: '请解释这个概念。',
          scope: { type: 'items', notes: [], sources: [source.id] },
          context: { targets: [anchor] }
        })
      } else if (!vocabularyMode) {
        expect(await page.evaluate((id) => window.jiwei.memory.learnNow(id), first.conversation.id)).toEqual({
          added: 0,
          concepts: 1,
          episode: reflectionMode
        })
      }
    }
    expect(requests).toHaveLength(vocabularyMode ? 1 : 2)
    expect(JSON.stringify(requests[0])).toContain(original)
    if (vocabularyMode) {
      const landing = await page.evaluate(
        ({ sourceId, word, sentence, gloss }) =>
          window.jiwei.reading.prepare({
            target: { kind: 'source', id: sourceId },
            word,
            sentence,
            gloss,
            language: 'en',
            concept: true
          }),
        { sourceId: source.id, word: conceptName, sentence: original, gloss: remembered }
      )
      observedNoteIds.push(landing.noteId)
      expect(landing.proposalId).toBeTruthy()
      await app.close()
      app = await launchRagApp(directory, '')
      page = await app.firstWindow()
      page.on('pageerror', (error) => errors.push(error.message))
      await page.waitForSelector('nav')
      await route()
      await navTo(page, /^笔记/)
      await page.getByPlaceholder('搜索笔记').fill('生词本 · 英语')
      await page
        .getByRole('button', { name: /生词本 · 英语/ })
        .first()
        .click()
      const notice = page.getByTestId('learning-proposal-notice')
      await expect(notice).toContainText(remembered)
      await notice.getByRole('button', { name: '确认写入生词本', exact: true }).click()
      await expect(notice).toHaveCount(0)
      await expect(page.locator('.tiptap')).toContainText(remembered)
      await expect(page.locator('.tiptap')).toContainText(original)
      await expect.poll(async () => (await page.evaluate((id) => window.jiwei.review.forNote(id), landing.noteId)).length).toBe(1)
      await page.evaluate((id) => window.jiwei.reading.complete(id, new Uint8Array()), landing.proposalId!)
      expect((await page.evaluate(() => window.jiwei.memory.concepts())).find((item) => item.name === conceptName)?.asked).toBe(1)
    }
    if (reviewMode) {
      await navTo(page, /^笔记/)
      await page.keyboard.press('ControlOrMeta+n')
      await page.getByPlaceholder('笔记标题').fill('Actual review input owner')
      await page.keyboard.press('Enter')
      await page.keyboard.type('REVIEW_LOCAL_ANSWER_SENTINEL')
      await page.keyboard.press('Shift+Tab')
      await page.keyboard.type('条件概率是什么？')
      await expect
        .poll(async () => (await page.evaluate(() => window.jiwei.notes.list({ search: 'Actual review input owner' }))).length)
        .toBe(1)
      const note = (await page.evaluate(() => window.jiwei.notes.list({ search: 'Actual review input owner' })))[0]
      observedNoteIds.push(note.id)
      await expect.poll(async () => (await page.evaluate((id) => window.jiwei.review.forNote(id), note.id)).length).toBe(1)
      await navTo(page, /^复习/)
      await page.getByTestId('plan-start').click()
      await expect(page.getByTestId('review-question')).toHaveText('条件概率是什么？')
      await page.getByRole('button', { name: /^显示答案/ }).click()
      await expect(page.getByTestId('review-answer')).toContainText('REVIEW_LOCAL_ANSWER_SENTINEL')
      await page.getByRole('group', { name: '评分', exact: true }).getByRole('button', { name: /^记得/ }).click()
      await expect.poll(async () => (await page.evaluate(() => window.jiwei.review.stats())).reviewedToday).toBe(1)
      await expect
        .poll(async () => (await page.evaluate(() => window.jiwei.memory.concepts())).find((item) => item.name === '条件概率')?.understood)
        .toBe(1)
    }
    const local = () =>
        conceptMode ? page.evaluate(() => window.jiwei.memory.concepts()) : page.evaluate(() => window.jiwei.memory.list({})),
      memory = (await local()).find((item) => ('content' in item ? item.content === remembered : item.name === conceptName))!
    expect(memory).toBeDefined()
    const conceptEvidence = conceptMode
        ? await owner<ReturnType<typeof inspectConceptDependencies>>('inspectConceptDependencies', [directory, memory.id])
        : null,
      graphs = conceptEvidence
        ? conceptEvidence.events.map((event) => event.graph)
        : 'evidence' in memory
          ? [memory.evidence?.evidenceDependencies]
          : []
    if (conceptEvidence) {
      expect(conceptEvidence.readonly).toBe(true)
      expect(conceptEvidence.changesAfter).toEqual(conceptEvidence.changesBefore)
      expect(conceptEvidence.events).toHaveLength(reviewMode ? 2 : 1)
      expect(conceptEvidence.events[0].graph.artifactRef).toBe(conceptEvidence.events[0].id)
    } else expect(graphs[0]?.artifactRef).toBe(memory.id)
    expect(graphs[0]?.completeness).toBe('complete')
    expect(
      graphs[0]?.dependencies.some(
        (dependency) =>
          dependency.parent.type === (explainMode || vocabularyMode ? 'root_metadata' : 'snapshot') &&
          dependency.parent.rootRef.entityId === source.id
      )
    ).toBe(true)
    if (reviewMode || vocabularyMode) {
      expect(graphs.every((graph) => graph?.completeness === 'complete')).toBe(true)
      expect(
        graphs.some((graph) =>
          graph?.dependencies.some(
            (dependency) => dependency.parent.type === 'root_metadata' && dependency.parent.rootRef.entityId === observedNoteIds[0]
          )
        )
      ).toBe(true)
    }
    const reflection = reflectionMode ? await page.evaluate(() => window.jiwei.reflection.start({ kind: 'weekly' })) : null,
      episode = reflectionMode
        ? (await page.evaluate(() => window.jiwei.memory.list({ kind: 'episode' }))).find((item) => item.content === remembered)!
        : null
    if (reflectionMode) {
      expect(episode).toBeDefined()
      expect(episode!.evidence?.evidenceDependencies?.completeness).toBe('complete')
      expect(reflection?.noteId).toBeTruthy()
      observedNoteIds.push(reflection!.noteId!)
    }
    const consumerRequestIndex = requests.length,
      second = await send({
        ...base,
        ...(reflection ? { reflectionId: reflection.id } : {}),
        text: reflectionMode
          ? '请根据最近的学习记录帮我复盘。'
          : conceptMode
            ? `请解释${conceptName}。`
            : '请参考我的长期记忆回答一个新问题。',
        scope: { type: 'none' }
      })
    expect(JSON.stringify(requests[consumerRequestIndex])).toContain(remembered)
    if (explainMode || reviewMode || vocabularyMode)
      expect(JSON.stringify(requests[consumerRequestIndex])).toContain('用户对相关概念的掌握情况')
    if (reflectionMode) expect(JSON.stringify(requests[consumerRequestIndex])).toContain('条件概率')
    const before = await inspect()
    expect(
      before.messages[explainMode ? 2 : 1].graph?.dependencies.some(
        (dependency) =>
          dependency.parent.type === (explainMode || vocabularyMode ? 'root_metadata' : 'snapshot') &&
          dependency.parent.rootRef.entityId === source.id
      )
    ).toBe(true)
    expect(before.readonly).toBe(true)
    if (vocabularyMode) expect(before.notes[0].usable).toBe(true)
    if (reviewMode || vocabularyMode)
      expect(
        before.messages
          .at(-1)
          ?.graph?.dependencies.some(
            (dependency) => dependency.parent.type === 'root_metadata' && dependency.parent.rootRef.entityId === observedNoteIds[0]
          )
      ).toBe(true)
    expect(before.changesAfter).toEqual(before.changesBefore)
    await app.close()
    app = await launchRagApp(directory, '')
    page = await app.firstWindow()
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await route()
    expect((await local()).find((item) => item.id === memory.id)).toEqual(memory)
    const restarted = await inspect()
    expect(restarted.notes).toEqual(before.notes)
    expect(restarted.messages).toEqual(before.messages)
    if (episode)
      expect((await page.evaluate(() => window.jiwei.memory.list({ kind: 'episode' }))).find((item) => item.id === episode.id)).toEqual(
        episode
      )
    await send({
      ...base,
      conversationId: second.conversation.id,
      text: reflectionMode ? '继续帮我复盘。' : conceptMode ? `再解释${conceptName}。` : '再根据我的记忆回答。',
      scope: { type: 'none' }
    })
    expect(JSON.stringify(requests[consumerRequestIndex + 1])).toContain(remembered)
    if (reviewMode) {
      await page.evaluate((id) => window.jiwei.notes.update(id, { aiExcluded: true }), observedNoteIds[0])
      expect((await page.evaluate((id) => window.jiwei.sources.get(id), source.id))?.aiExcluded).toBe(false)
      expect((await page.evaluate(() => window.jiwei.review.stats())).reviewedToday).toBe(1)
    } else await page.evaluate((id) => window.jiwei.sources.update(id, { aiExcluded: true }), source.id)
    await send({
      ...base,
      conversationId: second.conversation.id,
      text: explainMode || reviewMode || vocabularyMode ? `新的独立问题：${conceptName}是什么？` : '一个独立的新问题：2加2等于几？',
      scope: { type: 'none' }
    })
    for (const sentinel of [original, ...(explainMode ? [] : [remembered]), 'MEMORY_UNCITED_REPLY_SENTINEL'])
      expect(JSON.stringify(requests[consumerRequestIndex + 2])).not.toContain(sentinel)
    if (explainMode || reviewMode || vocabularyMode) {
      expect(JSON.stringify(requests[consumerRequestIndex + 2])).not.toContain('用户对相关概念的掌握情况')
      expect(JSON.stringify(requests[consumerRequestIndex + 2])).not.toContain("The user's grasp of related concepts")
    }
    if (reflectionMode) expect(JSON.stringify(requests[consumerRequestIndex + 2])).not.toContain('条件概率')
    expect((await local()).find((item) => item.id === memory.id)).toEqual(memory)
    if (episode)
      expect((await page.evaluate(() => window.jiwei.memory.list({ kind: 'episode' }))).find((item) => item.id === episode.id)).toEqual(
        episode
      )
    const after = await inspect()
    if (vocabularyMode) expect(after.notes[0].usable).toBe(false)
    expect(after.messages.slice(0, 3).map((message) => message.content)).toEqual(Array(3).fill('MEMORY_UNCITED_REPLY_SENTINEL'))
    expect(after.messages.at(-1)?.omissions?.omittedMessages).toBeGreaterThan(0)
    expect(after.changesAfter).toEqual(after.changesBefore)
    expect(after.notes.map((note) => note.stateHash)).toEqual(before.notes.map((note) => note.stateHash))
    expect(after.notes.map((note) => note.document)).toEqual(before.notes.map((note) => note.document))
    expect(createHash('sha256').update(readFileSync(file)).digest('hex')).toBe(createHash('sha256').update(original).digest('hex'))
    expect(requests).toHaveLength(consumerRequestIndex + 3)
    expect(errors).toEqual([])
    if (reflection) {
      const material = await page.evaluate((id) => window.jiwei.reflection.material(id), reflection.id)
      expect(material.text).toContain(remembered)
      expect(material.concepts.some((concept) => concept.name === '条件概率')).toBe(true)
      await navTo(page, /^复盘/)
      await page.getByTestId('weekly-card').getByRole('button', { name: '继续本周复盘', exact: true }).click()
      await expect(page.getByTestId('material').getByText(remembered, { exact: true })).toBeVisible()
      await page.screenshot({ path: join(directory, 'revoked-local-reflection.png') })
    } else {
      await page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
      const settings = page.getByTestId('settings-dialog')
      await settings.locator('nav').getByRole('tab', { name: '关于我', exact: true }).click()
      await settings.getByRole('tab', { name: conceptMode ? '学习情况' : '记忆', exact: true }).click()
      await expect(
        explainMode ? settings.getByText(remembered, { exact: true }).first() : settings.getByText(remembered, { exact: !conceptMode })
      ).toBeVisible()
      await page.screenshot({ path: join(directory, conceptMode ? 'revoked-local-concept.png' : 'revoked-local-memory.png') })
    }
    writeFileSync(
      join(directory, 'memory-evidence.json'),
      JSON.stringify({ memory, conceptEvidence, episode, reflection, before, restarted, after }, null, 2)
    )
    passed = true
  } finally {
    await app.close()
    await new Promise<void>((done) => server.close(() => done()))
    writeFileSync(join(directory, 'memory-requests.json'), JSON.stringify(requests, null, 2))
    writeFileSync(
      join(directory, 'memory-execution.json'),
      JSON.stringify(
        {
          passed,
          conceptMode,
          reflectionMode,
          explainMode,
          reviewMode,
          vocabularyMode,
          observedNoteIds,
          requests: requests.length,
          rendererErrors: errors,
          messageIds
        },
        null,
        2
      )
    )
  }
})
