import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { launchRagApp } from './fixtures/ragApp'
import { navTo } from './fixtures/nav'
import { controlledOutput, seedTranscript } from './fixtures/lensApp'
import { writeOpenAiCompletion } from './fixtures/openaiResponse'
import type { inspectActionDependencies, inspectLensDependencies } from './fixtures/knowledgeHealthDependencyEvidence'
import { LENS_SCHEMAS } from '../src/shared/lens'

test('actual Lens generation and landing preserve authorized series ancestry through restart, reuse and inherited revocation', async () => {
  test.setTimeout(120000)
  const directory = process.env.JIWEI_TRACE_OUTPUT
      ? resolve(process.env.JIWEI_TRACE_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'rag-lens-series-')),
    helper = join(directory, 'lens-series-evidence.cjs'),
    sentinel = 'SERIES_CONFIRMED_LOCAL_ACTION',
    requests: unknown[] = [],
    errors: string[] = [],
    actionIds: string[] = [],
    derivationIds: string[] = [],
    hash = (value: string) => createHash('sha256').update(value).digest('hex')
  mkdirSync(directory, { recursive: true })
  await build({
    stdin: {
      contents: "export {inspectActionDependencies,inspectLensDependencies} from './e2e/fixtures/knowledgeHealthDependencyEvidence'",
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
      const body = JSON.parse(raw) as { stream?: boolean }
      requests.push(body)
      writeOpenAiCompletion(
        response,
        {
          id: 'controlled-lens-series',
          object: 'chat.completion',
          created: 1,
          model: 'deepseek-flash',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'controlled-lens-submit',
                    type: 'function' as const,
                    function: {
                      name: 'submit',
                      arguments: JSON.stringify(controlledOutput('meeting', ''))
                    }
                  }
                ]
              },
              finish_reason: 'tool_calls'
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
    seriesId = ''
  const inspect = () =>
      app.evaluate(
        (_electron, input) => {
          const probe = process.getBuiltinModule('module').createRequire(input.helper)(input.helper)
          return probe.inspectActionDependencies(input.directory, input.actionIds) as ReturnType<typeof inspectActionDependencies>
        },
        { helper, directory, actionIds }
      ),
    inspectGenerations = () =>
      app.evaluate(
        (_electron, input) => {
          const probe = process.getBuiltinModule('module').createRequire(input.helper)(input.helper)
          return probe.inspectLensDependencies(input.directory, input.derivationIds) as ReturnType<typeof inspectLensDependencies>
        },
        { helper, directory, derivationIds }
      ),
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
    route = () =>
      app.evaluate(({ session }, url) => {
        session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://api.deepseek.com/v1/*'] }, (details, callback) =>
          callback({ redirectURL: details.url.replace('https://api.deepseek.com/v1', url) })
        )
      }, url),
    open = async (title: string) => {
      await navTo(page, /资料库/)
      await page.getByText(title, { exact: true }).dblclick()
      await expect(page.getByTestId('dialogue-transcript')).toBeVisible()
      await route()
      await model(true)
      await page.getByRole('button', { name: '整理', exact: true }).click()
      await page.getByTestId('lens-panel').getByRole('button', { name: '开始整理', exact: true }).click()
      await expect.poll(() => page.getByTestId('lens-panel').getByTestId('lens-item').count()).toBe(5)
    }
  try {
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    const configured = await page.evaluate(async () => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      const provider = await window.jiwei.providers.save({
        kind: 'deepseek',
        name: 'Controlled Lens series',
        baseUrl: 'https://api.deepseek.com/v1',
        apiKey: 'controlled-lens-series-key',
        models: ['deepseek-flash']
      })
      const series = await window.jiwei.series.save({ name: '来源受限的系列行动项', scene: 'meeting' })
      return { providerId: provider.id, seriesId: series.id }
    })
    providerId = configured.providerId
    seriesId = configured.seriesId
    // Original transcript fixtures only: no derivation, action or provenance is
    // seeded. Both model results and the confirmed action use production paths.
    const first = await seedTranscript({ app, page }, 'meeting', { seriesId, title: '系列来源第一次' })
    const second = await seedTranscript({ app, page }, 'meeting', { seriesId, title: '系列来源第二次' })
    await page.reload()
    await page.waitForSelector('nav')
    await open('系列来源第一次')
    derivationIds.push((await page.evaluate((id) => window.jiwei.lenses.history(id), first.sourceId))[0].id)
    const panel = page.getByTestId('lens-panel'),
      action = panel.getByTestId('lens-item').filter({ hasText: '准备预算表' })
    await action.getByLabel('正文', { exact: true }).fill(sentinel + '：老李明天准备预算表，把三个必填字段写清楚。')
    await panel.getByRole('button', { name: '落地', exact: true }).click()
    await expect(panel.getByText('已落地 5 条。', { exact: true })).toBeVisible()
    const local = await page.evaluate((id) => window.jiwei.series.openActions(id), seriesId)
    expect(local).toHaveLength(1)
    expect(local[0].title).toContain(sentinel)
    expect(local[0].origin?.sourceId).toBe(first.sourceId)
    actionIds.push(local[0].id)
    const before = await inspect()
    expect(before.actions[0].payloadMatches).toBe(true)
    expect(before.actions[0].readable).toBe(true)
    expect(before.actions[0].graph.completeness).toBe('complete')
    const generated = await inspectGenerations()
    expect(generated.derivations[0].readable).toBe(true)
    await model(false)
    await app.close()
    app = await launchRagApp(directory, '')
    page = await app.firstWindow()
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    expect((await inspect()).actions).toEqual(before.actions)
    expect(await page.evaluate((id) => window.jiwei.series.openActions(id), seriesId)).toEqual(local)
    await navTo(page, /录音/)
    await page.getByTestId('recording-start').getByLabel('系列', { exact: true }).selectOption(seriesId)
    await expect(page.getByTestId('series-pending')).toContainText(sentinel)
    await page.screenshot({ path: join(directory, 'series-local-action-after-restart.png') })
    await open('系列来源第二次')
    derivationIds.push((await page.evaluate((id) => window.jiwei.lenses.history(id), second.sourceId))[0].id)
    expect(requests).toHaveLength(2)
    const request = requests[1] as { messages: { role: string; content: string | { type: string; text?: string }[] }[] },
      prompt = request.messages
        .map((message) =>
          typeof message.content === 'string' ? message.content : message.content.map((part) => part.text ?? '').join('\n')
        )
        .join('\n'),
      rawContext = /<context_data>\s*([\s\S]+?)\s*<\/context_data>/.exec(prompt)
    expect(rawContext).not.toBeNull()
    const context = JSON.parse(rawContext![1]) as {
      series: { actions: { id: string }[]; summaries: { sourceId: string }[]; omittedActions?: boolean }
    }
    expect(context.series.actions.map((item) => item.id)).toEqual(actionIds)
    expect(context.series.summaries.map((item) => item.sourceId)).toEqual([first.sourceId])
    expect(prompt).toContain(sentinel)
    const supplied = await inspectGenerations()
    expect(supplied.derivations.every((value) => value.readable)).toBe(true)
    expect(
      supplied.derivations[1].receipt?.graph.dependencies.some(
        (dependency) => dependency.parent.type === 'root_metadata' && dependency.parent.rootRef.entityId === first.sourceId
      )
    ).toBe(true)
    await page.evaluate((id) => window.jiwei.sources.update(id, { aiExcluded: true }), first.sourceId)
    await page.getByTestId('lens-panel').getByRole('button', { name: '开始整理', exact: true }).click()
    await expect.poll(() => requests.length).toBe(3)
    await expect.poll(async () => (await page.evaluate((id) => window.jiwei.lenses.history(id), second.sourceId))[0].status).toBe('ready')
    derivationIds.push((await page.evaluate((id) => window.jiwei.lenses.history(id), second.sourceId))[0].id)
    const revokedRequest = requests[2] as typeof request,
      revokedPrompt = revokedRequest.messages
        .map((message) =>
          typeof message.content === 'string' ? message.content : message.content.map((part) => part.text ?? '').join('\n')
        )
        .join('\n'),
      revokedContext = JSON.parse(/<context_data>\s*([\s\S]+?)\s*<\/context_data>/.exec(revokedPrompt)![1]) as typeof context
    expect(revokedContext.series.actions).toEqual([])
    expect(revokedContext.series.summaries).toEqual([])
    expect(revokedContext.series.omittedActions).toBe(true)
    expect(revokedPrompt).not.toContain(sentinel)
    const after = await inspect()
    expect(after.actions[0].readable).toBe(false)
    expect(after.actions[0].row).toEqual(before.actions[0].row)
    expect(after.actions[0].graph).toEqual(before.actions[0].graph)
    const afterGenerations = await inspectGenerations()
    expect(afterGenerations.derivations.map((value) => value.readable)).toEqual([false, false, true])
    for (const [index, value] of afterGenerations.derivations.entries()) {
      const serialized = requests[index] as typeof request,
        text = (role: string) =>
          serialized.messages
            .filter((message) => message.role === role)
            .map((message) =>
              typeof message.content === 'string' ? message.content : message.content.map((part) => part.text ?? '').join('\n')
            )
            .join('\n'),
        step = value.receipt!.steps[0]
      expect(value.receipt!.steps).toHaveLength(1)
      expect(step.kind).toBe('map')
      expect(step.parents).toEqual([])
      expect(step.systemHash).toBe(hash(text('system')))
      expect(step.promptHash).toBe(hash(text('user')))
      expect(step.resultHash).toBe(hash(JSON.stringify(LENS_SCHEMAS.meeting.parse(controlledOutput('meeting', '')))))
    }
    expect(await page.evaluate((id) => window.jiwei.series.openActions(id), seriesId)).toEqual(local)
    for (const observation of [before, after, generated, supplied, afterGenerations]) {
      expect(observation.readonly).toBe(true)
      expect(observation.changesAfter).toEqual(observation.changesBefore)
    }
    expect(errors).toEqual([])
    writeFileSync(
      join(directory, 'lens-series-observations.json'),
      JSON.stringify({ first, second, before, after, generated, supplied, afterGenerations, context, revokedContext, local }, null, 2)
    )
    passed = true
  } finally {
    await app.close()
    await new Promise<void>((done) => server.close(() => done()))
    writeFileSync(join(directory, 'lens-series-requests.json'), JSON.stringify(requests, null, 2))
    writeFileSync(
      join(directory, 'lens-series-execution.json'),
      JSON.stringify({ passed, requests: requests.length, rendererErrors: errors, seriesId, actionIds, derivationIds }, null, 2)
    )
  }
})
