import { expect, test } from '@playwright/test'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { launchRagApp } from './fixtures/ragApp'

test('actual scheduled web polling stops an obsolete redirect, retains its cursor and recovers through the task settings UI', async () => {
  test.setTimeout(150000)
  const directory = process.env.JIWEI_TRACE_OUTPUT
      ? resolve(process.env.JIWEI_TRACE_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'rag-task-trigger-owner-')),
    emptyCache = join(directory, 'empty-cache'),
    requests: string[] = [],
    observations: unknown[] = [],
    errors: string[] = []
  mkdirSync(emptyCache, { recursive: true })
  let release: (() => void) | undefined,
    passed = false
  const server = createServer((request, response) => {
    requests.push(request.url!)
    if (request.url === '/old') {
      release = () => response.writeHead(302, { Location: endpoint.replace('127.0.0.1', 'localhost') + '/obsolete-redirect' }).end()
    } else
      response
        .setHeader('content-type', 'text/html')
        .end(
          `<html><head><title>${request.url === '/new' ? 'CURRENT_WEB_OBSERVATION' : 'Independent second task'}</title></head><body><article><p>Actual public HTTP trigger content for ${request.url}.</p></article></body></html>`
        )
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    previousCache = process.env.JIWEI_TEST_MODEL_CACHE_ROOT,
    previousNetwork = process.env.JIWEI_TEST_NETWORK
  process.env.JIWEI_TEST_MODEL_CACHE_ROOT = emptyCache
  process.env.JIWEI_TEST_NETWORK = '1'
  const app = await launchRagApp(directory),
    page = await app.firstWindow(),
    inspect = () =>
      app.evaluate(({ app }, directory) => {
        const load = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json'),
          fs = load('node:fs'),
          path = load('node:path')
        if (fs.realpathSync(directory) !== fs.realpathSync(app.getPath('userData'))) throw new Error('ISOLATED_OWNER_REQUIRED')
        const Database = load('better-sqlite3'),
          db = new Database(path.join(directory, 'data/jiwei.db'), { readonly: true, fileMustExist: true })
        try {
          const before = db.prepare('SELECT total_changes() n').get()
          return {
            states: db.prepare("SELECT key,value FROM meta WHERE key LIKE 'task.trigger:%'").all() as { key: string; value: string }[],
            tasks: db.prepare('SELECT id,trigger,enabled FROM ai_tasks WHERE deleted_at IS NULL').all() as {
              id: string
              trigger: string
              enabled: number
            }[],
            jobs: db.prepare("SELECT id,payload,status FROM jobs WHERE kind='ai.task'").all(),
            runs: db.prepare('SELECT id,status FROM ai_task_runs').all(),
            readonly: db.readonly as boolean,
            before,
            after: db.prepare('SELECT total_changes() n').get()
          }
        } finally {
          db.close()
        }
      }, directory)
  try {
    page.on('pageerror', (error) => errors.push(error.message))
    await page.waitForSelector('nav')
    const tasks = await page.evaluate(async (endpoint) => {
      const result = []
      for (const [name, path] of [
        ['Observed web task', '/old'],
        ['Independent second web task', '/public']
      ])
        result.push(
          await window.jiwei.tasks.save({
            name,
            instruction: 'Read the explicitly configured current page and keep the local result.',
            trigger: { type: 'web', url: endpoint + path },
            tools: [],
            outputs: { inbox: true },
            enabled: true
          })
        )
      return result
    }, endpoint)
    await page.keyboard.press('ControlOrMeta+,')
    await page.getByRole('tab', { name: 'AI 任务', exact: true }).click()
    await expect(page.getByTestId('tasks-settings')).toContainText(tasks[0].name)
    await expect.poll(() => !!release, { timeout: 40000 }).toBe(true)
    await page.locator(`[data-task-id="${tasks[0].id}"]`).getByRole('button', { name: '编辑任务', exact: true }).click()
    await page.getByLabel('网页地址', { exact: true }).fill(endpoint + '/new')
    await page.screenshot({ path: join(directory, 'changed-config.png') })
    await page.getByTestId('task-editor').getByRole('button', { name: '保存', exact: true }).click()
    await expect(page.getByTestId('task-editor')).toHaveCount(0)
    await expect
      .poll(async () => (await page.evaluate(() => window.jiwei.tasks.list())).find((task) => task.id === tasks[0].id)?.trigger)
      .toEqual({ type: 'web', url: endpoint + '/new' })
    release!()
    release = undefined
    await expect.poll(() => requests.includes('/public'), { timeout: 15000 }).toBe(true)
    await expect
      .poll(async () => JSON.parse((await inspect()).states.find((state) => state.key === 'task.trigger:' + tasks[1].id)!.value).webHash, {
        timeout: 10000
      })
      .toMatch(/^[a-f0-9]{64}$/)
    const changed = await inspect()
    observations.push({ changed })
    expect(requests).not.toContain('/obsolete-redirect')
    expect(JSON.parse(changed.states.find((state) => state.key === 'task.trigger:' + tasks[0].id)!.value)).toEqual({})
    expect(changed.jobs).toEqual([])
    expect(changed.runs).toEqual([])
    // The normal next reminder tick, without injected clocks or scheduler calls,
    // retries the retained task configuration and establishes its new baseline.
    await expect.poll(() => requests.includes('/new'), { timeout: 75000 }).toBe(true)
    await expect
      .poll(async () => JSON.parse((await inspect()).states.find((state) => state.key === 'task.trigger:' + tasks[0].id)!.value).webHash, {
        timeout: 10000
      })
      .toMatch(/^[a-f0-9]{64}$/)
    const recovered = await inspect()
    observations.push({ recovered })
    expect(requests).toEqual(['/old', '/public', '/new'])
    expect(recovered.jobs).toEqual([])
    expect(recovered.runs).toEqual([])
    for (const value of [changed, recovered]) expect(value).toMatchObject({ readonly: true, before: { n: 0 }, after: { n: 0 } })
    expect(errors).toEqual([])
    passed = true
  } finally {
    release?.()
    writeFileSync(join(directory, 'requests.json'), JSON.stringify(requests, null, 2))
    writeFileSync(join(directory, 'observations.json'), JSON.stringify(observations, null, 2))
    writeFileSync(
      join(directory, 'summary.json'),
      JSON.stringify({ passed, errors, httpRequests: requests.length, actualReminderTimers: true, mailProviderAcceptance: false }, null, 2)
    )
    if (!passed) await page.screenshot({ path: join(directory, 'failure.png') }).catch(() => {})
    await app.close().catch(() => {})
    await new Promise<void>((done) => {
      server.close(() => done())
      server.closeAllConnections()
    })
    if (previousCache === undefined) delete process.env.JIWEI_TEST_MODEL_CACHE_ROOT
    else process.env.JIWEI_TEST_MODEL_CACHE_ROOT = previousCache
    if (previousNetwork === undefined) delete process.env.JIWEI_TEST_NETWORK
    else process.env.JIWEI_TEST_NETWORK = previousNetwork
  }
})
