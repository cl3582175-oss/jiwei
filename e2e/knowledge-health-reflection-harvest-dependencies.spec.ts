import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { launchRagApp } from './fixtures/ragApp'
import { navTo } from './fixtures/nav'
import { writeOpenAiCompletion } from './fixtures/openaiResponse'
import type {
  inspectActionDependencies,
  inspectDerivedDependencies,
  inspectHarvestDependencies
} from './fixtures/knowledgeHealthDependencyEvidence'

test('actual harvest candidate survives restart, preserves confirmed revisions and refuses revoked dependencies on model reuse', async () => {
  test.setTimeout(120000)
  const directory = process.env.JIWEI_TRACE_OUTPUT
      ? resolve(process.env.JIWEI_TRACE_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'rag-reflection-harvest-')),
    helper = join(directory, 'reflection-harvest-evidence.cjs'),
    bodyText = 'HARVEST_USER_PLAN. 我认识到需要自己验证流程，明天会完成一次实际验证。',
    generatedInsight = 'HARVEST_GENERATED_INSIGHT',
    confirmedInsight = 'HARVEST_USER_CONFIRMED_INSIGHT',
    revisedInsight = 'HARVEST_SECOND_CONFIRMED_INSIGHT',
    generatedAction = 'HARVEST_GENERATED_ACTION',
    confirmedAction = 'HARVEST_USER_CONFIRMED_ACTION',
    replyText = 'HARVEST_ACTION_MODEL_REPLY',
    requests: unknown[] = [],
    errors: string[] = [],
    actionIds: string[] = [],
    insightIds: string[] = [],
    messageIds: string[] = []
  mkdirSync(directory, { recursive: true })
  await build({
    stdin: {
      contents:
        "export {inspectActionDependencies,inspectDerivedDependencies,inspectHarvestDependencies} from './e2e/fixtures/knowledgeHealthDependencyEvidence'",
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
  let harvests = 0,
    chatStep = 0
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (part) => (raw += part))
    request.on('end', () => {
      const body = JSON.parse(raw) as { stream?: boolean; tools?: { function?: { name?: string } }[] },
        harvest = !!body.tools?.some((tool) => tool.function?.name === 'submit'),
        toolCall = harvest || ++chatStep === 1,
        candidate =
          harvest && ++harvests === 1
            ? {
                insights: [{ statement: generatedInsight, confidence: 'believed', evidence: '实际复盘中的计划' }],
                revisions: [],
                actions: [{ title: generatedAction, dueInDays: 1 }]
              }
            : {
                insights: [],
                revisions: [{ ref: 'i1', statement: revisedInsight, confidence: 'verified', reason: '用户再次检查实际流程' }],
                actions: []
              }
      requests.push(body)
      writeOpenAiCompletion(
        response,
        {
          id: 'controlled-reflection-harvest',
          object: 'chat.completion',
          created: 1,
          model: 'deepseek-flash',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: toolCall ? null : replyText,
                ...(toolCall
                  ? {
                      tool_calls: [
                        {
                          id: 'reflection-harvest-tool',
                          type: 'function' as const,
                          function: {
                            name: harvest ? 'submit' : 'actions_list',
                            arguments: JSON.stringify(harvest ? candidate : { status: 'all', includeMetadata: true })
                          }
                        }
                      ]
                    }
                  : {})
              },
              finish_reason: toolCall ? 'tool_calls' : 'stop'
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
    noteId = '',
    reflectionId = '',
    providerId = ''
  const owner = <T>(operation: string, args: unknown[]): Promise<T> =>
      app.evaluate(
        (_electron, input) => {
          const probe = process.getBuiltinModule('module').createRequire(input.helper)(input.helper)
          return probe[input.operation](...input.args)
        },
        { helper, operation, args }
      ),
    inspect = () =>
      owner<ReturnType<typeof inspectHarvestDependencies>>('inspectHarvestDependencies', [directory, reflectionId, insightIds]),
    inspectActions = () => owner<ReturnType<typeof inspectActionDependencies>>('inspectActionDependencies', [directory, actionIds]),
    inspectNotes = () =>
      owner<ReturnType<typeof inspectDerivedDependencies>>('inspectDerivedDependencies', [directory, [noteId], messageIds]),
    route = () =>
      app.evaluate(({ session }, url) => {
        session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://api.deepseek.com/v1/*'] }, (details, callback) =>
          callback({ redirectURL: details.url.replace('https://api.deepseek.com/v1', url) })
        )
      }, url),
    model = (enabled: boolean) =>
      page.evaluate(
        async ({ enabled, providerId }) => {
          const settings = await window.jiwei.settings.get()
          await window.jiwei.settings.set({
            ai: {
              ...settings.ai,
              chat: {
                providerId: enabled ? providerId : null,
                model: enabled ? 'deepseek-flash' : null
              }
            }
          })
        },
        { enabled, providerId }
      ),
    openWeek = async () => {
      await navTo(page, /复盘/)
      await page
        .getByTestId('weekly-card')
        .getByRole('button', { name: /本周复盘/ })
        .click()
      await expect(page.locator('.cornell-doc')).toContainText(bodyText)
      await route()
      await model(true)
    },
    restart = async () => {
      await model(false)
      await app.close()
      app = await launchRagApp(directory, '')
      page = await app.firstWindow()
      page.on('pageerror', (error) => errors.push(error.message))
      await page.waitForSelector('nav')
      await openWeek()
    }
  try {
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    providerId = await page.evaluate(async () => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      return (
        await window.jiwei.providers.save({
          kind: 'deepseek',
          name: 'Controlled reflection harvest',
          baseUrl: 'https://api.deepseek.com/v1',
          apiKey: 'controlled-reflection-harvest-key',
          models: ['deepseek-flash']
        })
      ).id
    })
    await navTo(page, /复盘/)
    await page.getByTestId('weekly-card').getByRole('button', { name: '开始本周复盘', exact: true }).click()
    const reflection = (await page.evaluate(() => window.jiwei.reflection.overview())).week!
    reflectionId = reflection.id
    noteId = reflection.noteId!
    await page.locator('.cornell-body p').first().click()
    await page.keyboard.type(bodyText)
    await expect.poll(async () => (await page.evaluate((id) => window.jiwei.reflection.answers(id), reflectionId))[0]).toBe(bodyText)
    await expect.poll(async () => JSON.stringify(await page.evaluate((id) => window.jiwei.notes.blocks(id), noteId))).toContain(bodyText)
    await route()
    await model(true)
    await page.getByRole('button', { name: '完成复盘', exact: true }).click()
    await expect(page.getByTestId('harvest')).toBeVisible()
    expect(requests).toHaveLength(1)
    expect(JSON.stringify(requests[0])).toContain(bodyText)
    const candidate = await inspect()
    expect(candidate.receipt?.result.insights[0].statement).toBe(generatedInsight)
    expect(candidate.receipt?.result.actions[0].title).toBe(generatedAction)
    expect(candidate.receipt?.applied).toBeUndefined()
    await page.screenshot({ path: join(directory, 'harvest-unconfirmed.png') })
    await restart()
    await page.getByRole('button', { name: '完成复盘', exact: true }).click()
    const dialog = page.getByTestId('harvest')
    await expect(dialog).toBeVisible()
    expect((await inspect()).receipt).toEqual(candidate.receipt)
    expect(requests).toHaveLength(1)
    await dialog.getByRole('textbox', { name: '洞见', exact: true }).fill(confirmedInsight)
    await dialog.getByRole('textbox', { name: '行动项', exact: true }).fill(confirmedAction)
    await dialog.getByRole('button', { name: '完成', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    await expect.poll(async () => (await page.evaluate((id) => window.jiwei.reflection.get(id), reflectionId))?.status).toBe('done')
    const action = (await page.evaluate(() => window.jiwei.actions.list('open')))[0],
      insight = (await page.evaluate(() => window.jiwei.insights.list()))[0]
    actionIds.push(action.id)
    insightIds.push(insight.id)
    expect(action.title).toBe(confirmedAction)
    expect(insight.statement).toBe(confirmedInsight)
    const confirmed = await inspect(),
      actions = await inspectActions()
    expect(confirmed.receipt?.id).toBe(candidate.receipt?.id)
    expect(confirmed.receipt?.applied?.commitHash).toMatch(/^[a-f0-9]{64}$/)
    expect(confirmed.receipt?.result.insights[0].statement).toBe(generatedInsight)
    expect(confirmed.insights[0].payloadMatches).toBe(true)
    expect(confirmed.insights[0].readable).toBe(true)
    expect(actions.actions[0].payloadMatches).toBe(true)
    expect(actions.actions[0].readable).toBe(true)
    await page.getByRole('button', { name: '再次整理', exact: true }).click()
    await expect(dialog).toBeVisible()
    expect(requests).toHaveLength(2)
    expect(JSON.stringify(requests[1])).toContain(confirmedInsight)
    expect(JSON.stringify(requests[1])).not.toContain(generatedInsight)
    await expect(dialog).toContainText(revisedInsight)
    const revision = await inspect()
    expect(revision.receipt?.result.revisions[0].insightId).toBe(insight.id)
    await dialog.getByRole('button', { name: '完成', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    const revised = await inspect(),
      notes = await inspectNotes()
    expect(revised.insights[0].row.version).toBe(2)
    expect(revised.insights[0].versions.map((version) => (version as { statement: string }).statement)).toEqual([
      confirmedInsight,
      revisedInsight
    ])
    expect(revised.insights[0].payloadMatches).toBe(true)
    expect(revised.insights[0].readable).toBe(true)
    for (const output of [confirmed.insights[0], revised.insights[0], actions.actions[0]]) {
      expect(
        output.graph.dependencies.some(
          (dependency) => dependency.parent.type === 'root_metadata' && dependency.parent.rootRef.entityId === noteId
        )
      ).toBe(true)
      expect(
        output.graph.dependencies.some(
          (dependency) => dependency.parent.type === 'artifact' && dependency.parent.artifactRef === candidate.receipt?.id
        )
      ).toBe(true)
    }
    await restart()
    expect((await inspect()).insights).toEqual(revised.insights)
    expect((await inspectActions()).actions).toEqual(actions.actions)
    expect((await inspectNotes()).notes.map((note) => note.stateHash)).toEqual(notes.notes.map((note) => note.stateHash))
    const send = async (conversationId: string | null) => {
      chatStep = 0
      const turn = await page.evaluate((input) => window.jiwei.chat.send(input), {
        conversationId,
        providerId,
        model: 'deepseek-flash',
        effort: 'off' as const,
        web: 'off' as const,
        scope: { type: 'items' as const, notes: [], sources: [] },
        text: '请读取当前获准使用的行动项。'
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
    expect(JSON.stringify(requests.at(-1))).toContain(confirmedAction)
    const sent = await inspectNotes()
    expect(
      sent.messages[0].graph?.dependencies.some(
        (dependency) => dependency.parent.type === 'artifact' && dependency.parent.artifactRef === candidate.receipt?.id
      )
    ).toBe(true)
    await page.evaluate((id) => window.jiwei.notes.update(id, { aiExcluded: true }), noteId)
    const revoked = await inspect(),
      revokedActions = await inspectActions()
    expect(revoked.insights[0].readable).toBe(false)
    expect(revokedActions.actions[0].readable).toBe(false)
    await send(initial.conversation.id)
    for (const value of [bodyText, confirmedAction, generatedAction, generatedInsight, confirmedInsight, revisedInsight, replyText]) {
      expect(JSON.stringify(requests.at(-1))).not.toContain(value)
    }
    const after = await inspect(),
      afterNotes = await inspectNotes(),
      afterActions = await inspectActions()
    expect(after.insights.map((value) => value.row)).toEqual(revised.insights.map((value) => value.row))
    expect(after.insights.map((value) => value.versions)).toEqual(revised.insights.map((value) => value.versions))
    expect(afterActions.actions.map((value) => value.row)).toEqual(actions.actions.map((value) => value.row))
    expect(afterNotes.notes.map((note) => note.stateHash)).toEqual(notes.notes.map((note) => note.stateHash))
    expect(afterNotes.messages[0].content).toBe(replyText)
    expect(afterNotes.messages.at(-1)?.omissions?.omittedMessages).toBeGreaterThan(0)
    for (const observation of [
      candidate,
      confirmed,
      actions,
      revision,
      revised,
      notes,
      sent,
      revoked,
      revokedActions,
      after,
      afterNotes,
      afterActions
    ]) {
      expect(observation.readonly).toBe(true)
      expect(observation.changesAfter).toEqual(observation.changesBefore)
    }
    await page.getByRole('button', { name: '返回复盘首页', exact: true }).click()
    await expect(page.getByTestId('insights-card')).toContainText(revisedInsight)
    await expect(page.getByTestId('actions-card')).toContainText(confirmedAction)
    await page
      .getByTestId('insights-card')
      .getByRole('button', { name: new RegExp(revisedInsight) })
      .click()
    await expect(page.getByTestId('insight-history').locator('li')).toHaveCount(2)
    await expect(page.getByTestId('insight-history')).toContainText(confirmedInsight)
    await page.screenshot({ path: join(directory, 'harvest-revoked-local-history.png') })
    expect(requests).toHaveLength(6)
    expect(harvests).toBe(2)
    expect(errors).toEqual([])
    writeFileSync(
      join(directory, 'harvest-observations.json'),
      JSON.stringify(
        { candidate, confirmed, actions, revision, revised, notes, sent, revoked, revokedActions, after, afterNotes, afterActions },
        null,
        2
      )
    )
    passed = true
  } finally {
    await app.close()
    await new Promise<void>((done) => server.close(() => done()))
    writeFileSync(join(directory, 'harvest-requests.json'), JSON.stringify(requests, null, 2))
    writeFileSync(
      join(directory, 'harvest-execution.json'),
      JSON.stringify(
        { passed, harvests, requests: requests.length, rendererErrors: errors, reflectionId, noteId, actionIds, insightIds, messageIds },
        null,
        2
      )
    )
  }
})
