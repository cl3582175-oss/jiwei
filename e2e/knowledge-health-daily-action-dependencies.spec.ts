import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { launchRagApp } from './fixtures/ragApp'
import { navTo } from './fixtures/nav'
import { writeOpenAiCompletion } from './fixtures/openaiResponse'
import type { inspectActionDependencies, inspectDerivedDependencies } from './fixtures/knowledgeHealthDependencyEvidence'

test('actual daily reflection saves and replaces owned actions through the form, restart and note revocation', async () => {
  test.setTimeout(90000)
  const directory = process.env.JIWEI_TRACE_OUTPUT
      ? resolve(process.env.JIWEI_TRACE_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'rag-daily-action-')),
    helper = join(directory, 'daily-action-evidence.cjs'),
    titles = ['DAILY_FIRST_LOCAL_ACTION', 'DAILY_REPLACED_LOCAL_ACTION', 'DAILY_FINAL_LOCAL_ACTION'],
    requests: unknown[] = [],
    errors: string[] = [],
    actionIds: string[] = [],
    messageIds: string[] = []
  mkdirSync(directory, { recursive: true })
  await build({
    stdin: {
      contents: "export {inspectActionDependencies,inspectDerivedDependencies} from './e2e/fixtures/knowledgeHealthDependencyEvidence'",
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
  let step = 0
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (part) => (raw += part))
    request.on('end', () => {
      const body = JSON.parse(raw) as { stream?: boolean },
        call = ++step === 1
      requests.push(body)
      writeOpenAiCompletion(
        response,
        {
          id: 'controlled-daily-action',
          object: 'chat.completion',
          created: 1,
          model: 'deepseek-flash',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: call ? null : 'DAILY_DERIVED_MODEL_REPLY',
                ...(call
                  ? {
                      tool_calls: [
                        {
                          id: 'daily-actions-list',
                          type: 'function' as const,
                          function: { name: 'actions_list', arguments: JSON.stringify({ status: 'all', includeMetadata: true }) }
                        }
                      ]
                    }
                  : {})
              },
              finish_reason: call ? 'tool_calls' : 'stop'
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
    noteId = ''
  const owner = <T>(operation: string, args: unknown[]): Promise<T> =>
      app.evaluate(
        (_electron, input) => {
          const probe = process.getBuiltinModule('module').createRequire(input.helper)(input.helper)
          return probe[input.operation](...input.args)
        },
        { helper, operation, args }
      ),
    inspect = () => owner<ReturnType<typeof inspectActionDependencies>>('inspectActionDependencies', [directory, actionIds]),
    inspectNotes = () =>
      owner<ReturnType<typeof inspectDerivedDependencies>>('inspectDerivedDependencies', [directory, [noteId], messageIds]),
    route = () =>
      app.evaluate(({ session }, url) => {
        session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://api.deepseek.com/v1/*'] }, (details, callback) =>
          callback({ redirectURL: details.url.replace('https://api.deepseek.com/v1', url) })
        )
      }, url)
  try {
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    const providerId = await page.evaluate(async () => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      return (
        await window.jiwei.providers.save({
          kind: 'deepseek',
          name: 'Controlled daily actions',
          baseUrl: 'https://api.deepseek.com/v1',
          apiKey: 'controlled-daily-action-key',
          models: ['deepseek-flash']
        })
      ).id
    })
    await navTo(page, /复盘/)
    const card = page.getByTestId('daily-card')
    await card.getByRole('textbox').nth(0).fill('DAILY_ACTUAL_USER_LEARNING')
    await card.getByRole('textbox').nth(2).fill(titles[0])
    await card.getByRole('button', { name: '保存', exact: true }).click()
    await expect(page.getByTestId('actions-card')).toContainText(titles[0])
    const reflection = (await page.evaluate(() => window.jiwei.reflection.overview())).today!
    noteId = reflection.noteId!
    const first = (await page.evaluate(() => window.jiwei.actions.list('open')))[0]
    await page.getByTestId('actions-card').getByRole('checkbox').click()
    await expect.poll(async () => (await page.evaluate(() => window.jiwei.actions.list('done'))).length).toBe(1)
    for (const title of titles.slice(1)) {
      await card.getByRole('button', { name: '修改', exact: true }).click()
      await card.getByRole('textbox').nth(2).fill(title)
      await card.getByRole('button', { name: '保存', exact: true }).click()
      await expect(page.getByTestId('actions-card')).toContainText(title)
    }
    expect((await page.evaluate(() => window.jiwei.actions.list('done'))).map((action) => action.id)).toEqual([first.id])
    const open = await page.evaluate(() => window.jiwei.actions.list('open'))
    expect(open.map((action) => action.title)).toEqual([titles[2]])
    actionIds.push(first.id, open[0].id)
    expect(await page.evaluate((id) => window.jiwei.reflection.answers(id), reflection.id)).toEqual([
      'DAILY_ACTUAL_USER_LEARNING',
      '',
      titles[2]
    ])
    const before = await inspect(),
      beforeNotes = await inspectNotes()
    for (const action of before.actions) {
      expect(action.payloadMatches).toBe(true)
      expect(action.readable).toBe(true)
      expect(action.row.reviewId).toBe(reflection.id)
      expect(
        action.graph.dependencies.some(
          (dependency) => dependency.parent.type === 'root_metadata' && dependency.parent.rootRef.entityId === noteId
        )
      ).toBe(true)
      expect(action.graph.dependencies.some((dependency) => dependency.parent.type === 'snapshot')).toBe(false)
    }
    await page.screenshot({ path: join(directory, 'daily-form-saved.png') })
    await app.close()
    app = await launchRagApp(directory, '')
    page = await app.firstWindow()
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    expect((await inspect()).actions).toEqual(before.actions)
    expect((await inspectNotes()).notes.map((note) => note.stateHash)).toEqual(beforeNotes.notes.map((note) => note.stateHash))
    await route()
    const send = async (conversationId: string | null) => {
      step = 0
      const turn = await page.evaluate((input) => window.jiwei.chat.send(input), {
        conversationId,
        providerId,
        model: 'deepseek-flash',
        effort: 'off' as const,
        web: 'off' as const,
        scope: { type: 'items' as const, notes: [], sources: [] },
        text: '请列出目前可供本次模型使用的行动项。'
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
    const initial = await send(null)
    expect(JSON.stringify(requests.at(-1))).toContain(titles[0])
    expect(JSON.stringify(requests.at(-1))).toContain(titles[2])
    const sent = await inspectNotes()
    expect(
      sent.messages[0].graph?.dependencies.some(
        (dependency) => dependency.parent.type === 'root_metadata' && dependency.parent.rootRef.entityId === noteId
      )
    ).toBe(true)
    await page.evaluate((id) => window.jiwei.notes.update(id, { aiExcluded: true }), noteId)
    const revoked = await inspect()
    expect(revoked.actions.every((action) => !action.readable && action.payloadMatches)).toBe(true)
    await send(initial.conversation.id)
    for (const title of [...titles, 'DAILY_DERIVED_MODEL_REPLY']) expect(JSON.stringify(requests.at(-1))).not.toContain(title)
    const after = await inspect(),
      afterNotes = await inspectNotes()
    expect(after.actions.map((action) => action.row)).toEqual(before.actions.map((action) => action.row))
    expect(afterNotes.notes.map((note) => note.stateHash)).toEqual(beforeNotes.notes.map((note) => note.stateHash))
    expect(afterNotes.messages[0].content).toBe('DAILY_DERIVED_MODEL_REPLY')
    expect(afterNotes.messages.at(-1)?.omissions?.omittedMessages).toBeGreaterThan(0)
    for (const observation of [before, beforeNotes, sent, revoked, after, afterNotes]) {
      expect(observation.readonly).toBe(true)
      expect(observation.changesAfter).toEqual(observation.changesBefore)
    }
    await navTo(page, /复盘/)
    await expect(page.getByTestId('daily-card')).toContainText(titles[2])
    await expect(page.getByTestId('actions-card')).toContainText(titles[2])
    await page.screenshot({ path: join(directory, 'daily-revoked-local-state.png') })
    expect(requests).toHaveLength(4)
    expect(errors).toEqual([])
    writeFileSync(
      join(directory, 'daily-observations.json'),
      JSON.stringify({ before, beforeNotes, sent, revoked, after, afterNotes }, null, 2)
    )
    passed = true
  } finally {
    await app.close()
    await new Promise<void>((done) => server.close(() => done()))
    writeFileSync(join(directory, 'daily-requests.json'), JSON.stringify(requests, null, 2))
    writeFileSync(
      join(directory, 'daily-execution.json'),
      JSON.stringify({ passed, requests: requests.length, rendererErrors: errors, noteId, actionIds, messageIds }, null, 2)
    )
  }
})
