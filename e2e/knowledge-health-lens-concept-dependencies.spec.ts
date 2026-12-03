import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { launchRagApp } from './fixtures/ragApp'
import { navTo } from './fixtures/nav'
import { controlledOutput, seedTranscript } from './fixtures/lensApp'
import { writeOpenAiCompletion } from './fixtures/openaiResponse'
import type {
  inspectConceptDependencies,
  inspectDerivedDependencies,
  inspectLensDependencies
} from './fixtures/knowledgeHealthDependencyEvidence'

test('actual Lens lecture confirmation persists concept ancestry, and note revocation stops learner context while preserving local cards and history', async () => {
  test.setTimeout(120000)
  const directory = process.env.JIWEI_TRACE_OUTPUT
      ? resolve(process.env.JIWEI_TRACE_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'rag-lens-concept-')),
    helper = join(directory, 'lens-concept-evidence.cjs'),
    requests: unknown[] = [],
    errors: string[] = [],
    messageIds: string[] = [],
    replyText = 'LENS_CONCEPT_DERIVED_REPLY',
    learnerPrefix = '用户对相关概念的掌握情况'
  mkdirSync(directory, { recursive: true })
  await build({
    stdin: {
      contents:
        "export {inspectConceptDependencies,inspectDerivedDependencies,inspectLensDependencies} from './e2e/fixtures/knowledgeHealthDependencyEvidence'",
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
      const body = JSON.parse(raw) as { stream?: boolean; tools?: { function?: { name?: string } }[] },
        extraction = !!body.tools?.some((tool) => tool.function?.name === 'submit')
      requests.push(body)
      writeOpenAiCompletion(
        response,
        {
          id: 'controlled-lens-concept',
          object: 'chat.completion',
          created: 1,
          model: 'deepseek-flash',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: extraction ? null : replyText,
                ...(extraction
                  ? {
                      tool_calls: [
                        {
                          id: 'lecture-submit',
                          type: 'function' as const,
                          function: {
                            name: 'submit',
                            arguments: JSON.stringify(controlledOutput('lecture', ''))
                          }
                        }
                      ]
                    }
                  : {})
              },
              finish_reason: extraction ? 'tool_calls' : 'stop'
            }
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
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
    providerId = '',
    conceptId = '',
    noteId = '',
    derivationId = ''
  const owner = <T>(operation: string, args: unknown[]): Promise<T> =>
      app.evaluate(
        (_electron, input) => {
          const probe = process.getBuiltinModule('module').createRequire(input.helper)(input.helper)
          return probe[input.operation](...input.args)
        },
        { helper, operation, args }
      ),
    inspectConcept = () => owner<ReturnType<typeof inspectConceptDependencies>>('inspectConceptDependencies', [directory, conceptId]),
    inspectNotes = () =>
      owner<ReturnType<typeof inspectDerivedDependencies>>('inspectDerivedDependencies', [directory, [noteId], messageIds]),
    inspectGeneration = () => owner<ReturnType<typeof inspectLensDependencies>>('inspectLensDependencies', [directory, [derivationId]]),
    model = (enabled: boolean) =>
      page.evaluate(
        async ({ enabled, providerId }) => {
          const settings = await window.jiwei.settings.get()
          await window.jiwei.settings.set({
            ai: { ...settings.ai, chat: { providerId: enabled ? providerId : null, model: enabled ? 'deepseek-flash' : null } }
          })
        },
        { enabled, providerId }
      ),
    route = () =>
      app.evaluate(
        ({ session }, url) =>
          session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://api.deepseek.com/v1/*'] }, (details, callback) =>
            callback({ redirectURL: details.url.replace('https://api.deepseek.com/v1', url) })
          ),
        url
      ),
    send = async (conversationId: string | null) => {
      const turn = await page.evaluate((input) => window.jiwei.chat.send(input), {
        conversationId,
        providerId,
        model: 'deepseek-flash',
        effort: 'off' as const,
        web: 'off' as const,
        scope: { type: 'none' as const },
        text: '请解释间隔重复。'
      })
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
    // The transcript fixture uses a second synchronous SQLite writer. Let the
    // startup online backup finish on the app connection before that writer can
    // block its event loop while waiting for the backup's read transaction.
    await expect
      .poll(async () => (await page.evaluate(() => window.jiwei.backups.list())).some((backup) => backup.format === 'snapshot'))
      .toBe(true)
    providerId = await page.evaluate(async () => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      return (
        await window.jiwei.providers.save({
          kind: 'deepseek',
          name: 'Controlled Lens concept',
          baseUrl: 'https://api.deepseek.com/v1',
          apiKey: 'controlled-lens-concept-key',
          models: ['deepseek-flash']
        })
      ).id
    })
    const source = await seedTranscript({ app, page }, 'lecture', { title: '概念来源课堂' })
    await page.reload()
    await page.waitForSelector('nav')
    await navTo(page, /资料库/)
    await page.getByText('概念来源课堂', { exact: true }).dblclick()
    await expect(page.getByTestId('dialogue-transcript')).toBeVisible()
    await route()
    await model(true)
    await page.getByRole('button', { name: '整理', exact: true }).click()
    const panel = page.getByTestId('lens-panel')
    await panel.getByRole('button', { name: '开始整理', exact: true }).click()
    await expect.poll(() => panel.getByTestId('lens-item').count()).toBe(7)
    derivationId = (await page.evaluate((id) => window.jiwei.lenses.history(id), source.sourceId))[0].id
    await panel.getByRole('button', { name: '落地', exact: true }).click()
    await expect.poll(async () => (await page.evaluate((id) => window.jiwei.lenses.landings(id), derivationId))[0]?.status).toBe('applied')
    const landed = (await page.evaluate((id) => window.jiwei.lenses.landings(id), derivationId))[0]
    noteId = landed.noteId!
    await expect.poll(async () => (await page.evaluate((id) => window.jiwei.review.forNote(id), noteId)).length).toBe(5)
    const concept = (await page.evaluate(() => window.jiwei.memory.concepts())).find((value) => value.name === '间隔重复')!
    conceptId = concept.id
    expect(concept.asked).toBe(1)
    const beforeConcept = await inspectConcept(),
      beforeNotes = await inspectNotes(),
      generation = await inspectGeneration()
    expect(beforeConcept.events).toHaveLength(1)
    expect(beforeNotes.notes[0].usable).toBe(true)
    expect(generation.derivations[0].readable).toBe(true)
    for (const rootId of [source.sourceId, noteId])
      expect(
        beforeConcept.events[0].graph.dependencies.some(
          (dependency) => dependency.parent.type === 'root_metadata' && dependency.parent.rootRef.entityId === rootId
        )
      ).toBe(true)
    await model(false)
    await app.close()
    app = await launchRagApp(directory, '')
    page = await app.firstWindow()
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    await navTo(page, /资料库/)
    await page.getByText('概念来源课堂', { exact: true }).dblclick()
    await expect(page.getByTestId('dialogue-transcript')).toBeVisible()
    await route()
    await model(true)
    expect((await inspectConcept()).events).toEqual(beforeConcept.events)
    expect((await inspectNotes()).notes.map((note) => note.stateHash)).toEqual(beforeNotes.notes.map((note) => note.stateHash))
    const initial = await send(null)
    expect(JSON.stringify(requests[1])).toContain(learnerPrefix)
    const sent = await inspectNotes()
    expect(
      sent.messages[0].graph?.dependencies.some(
        (dependency) => dependency.parent.type === 'root_metadata' && dependency.parent.rootRef.entityId === noteId
      )
    ).toBe(true)
    await page.evaluate((id) => window.jiwei.notes.update(id, { aiExcluded: true }), noteId)
    expect((await page.evaluate((id) => window.jiwei.sources.get(id), source.sourceId))?.aiExcluded).toBe(false)
    await send(initial.conversation.id)
    expect(JSON.stringify(requests[2])).not.toContain(learnerPrefix)
    expect(JSON.stringify(requests[2])).not.toContain(replyText)
    const afterConcept = await inspectConcept(),
      afterNotes = await inspectNotes()
    expect(afterConcept.events).toEqual(beforeConcept.events)
    expect(afterNotes.notes.map((note) => note.stateHash)).toEqual(beforeNotes.notes.map((note) => note.stateHash))
    expect(afterNotes.messages[0].content).toBe(replyText)
    expect(afterNotes.messages.at(-1)?.omissions?.omittedMessages).toBeGreaterThan(0)
    expect((await page.evaluate((id) => window.jiwei.review.forNote(id), noteId)).length).toBe(5)
    expect((await page.evaluate(() => window.jiwei.memory.concepts())).find((value) => value.id === conceptId)?.asked).toBe(1)
    await page.getByRole('button', { name: '整理', exact: true }).click()
    await page.getByTestId('lens-receipt').getByRole('button', { name: '打开笔记', exact: true }).click()
    await expect(page.locator('.cornell-doc')).toContainText('把复习分散到不同时间')
    await page.screenshot({ path: join(directory, 'lens-revoked-local-note.png') })
    for (const observation of [beforeConcept, beforeNotes, generation, sent, afterConcept, afterNotes]) {
      expect(observation.readonly).toBe(true)
      expect(observation.changesAfter).toEqual(observation.changesBefore)
    }
    expect(requests).toHaveLength(3)
    expect(errors).toEqual([])
    writeFileSync(
      join(directory, 'lens-concept-observations.json'),
      JSON.stringify({ source, concept, beforeConcept, beforeNotes, generation, sent, afterConcept, afterNotes }, null, 2)
    )
    passed = true
  } finally {
    await app.close()
    await new Promise<void>((done) => server.close(() => done()))
    writeFileSync(join(directory, 'lens-concept-requests.json'), JSON.stringify(requests, null, 2))
    writeFileSync(
      join(directory, 'lens-concept-execution.json'),
      JSON.stringify({ passed, requests: requests.length, rendererErrors: errors, conceptId, noteId, derivationId, messageIds }, null, 2)
    )
  }
})
