import { expect, test } from '@playwright/test'
import { createServer } from 'node:http'
import { build } from 'esbuild'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { launchRagApp } from './fixtures/ragApp'
import type { inspectCalendarDependencies } from './fixtures/knowledgeHealthDependencyEvidence'

test('actual ICS refresh binds observed origins, hides tokens, and rejects a feed URL changed in flight', async () => {
  test.setTimeout(60000)
  const directory = process.env.JIWEI_CALENDAR_TRACE_OUTPUT
      ? resolve(process.env.JIWEI_CALENDAR_TRACE_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'rag-calendar-dependencies-')),
    helper = join(directory, 'calendar-evidence.cjs'),
    emptyCache = join(directory, 'empty-cache'),
    requests: { url: string; conditional: string | undefined }[] = [],
    observations: unknown[] = []
  mkdirSync(emptyCache, { recursive: true })
  await build({
    stdin: {
      contents: "export { inspectCalendarDependencies } from './e2e/fixtures/knowledgeHealthDependencyEvidence'",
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
  let origin = '',
    delay = false,
    release: (() => void) | undefined,
    passed = false
  const date = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10).replaceAll('-', ''),
    calendar = (title: string) =>
      `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:actual-calendar-observation\r\nDTSTART:${date}T100000Z\r\nDTEND:${date}T110000Z\r\nSUMMARY:${title}\r\nEND:VEVENT\r\nEND:VCALENDAR`,
    server = createServer((request, response) => {
      requests.push({ url: request.url!, conditional: request.headers['if-none-match'] as string | undefined })
      if (request.url === '/start') {
        response.writeHead(302, { location: origin.replace('127.0.0.1', 'localhost') + '/calendar.ics' }).end()
        return
      }
      if (request.url === '/calendar.ics' && request.headers['if-none-match'] && !delay) {
        response.writeHead(304).end()
        return
      }
      const send = () =>
        response
          .writeHead(200, { 'content-type': 'text/calendar', etag: 'actual-calendar-v1' })
          .end(calendar(request.url!.includes('token=') ? 'TOKEN_LOCAL_CALENDAR' : 'ACTUAL_PUBLIC_CALENDAR'))
      if (delay) release = send
      else send()
    })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const previousCache = process.env.JIWEI_TEST_MODEL_CACHE_ROOT,
    previousNetwork = process.env.JIWEI_TEST_NETWORK
  process.env.JIWEI_TEST_MODEL_CACHE_ROOT = emptyCache
  process.env.JIWEI_TEST_NETWORK = '1'
  const app = await launchRagApp(directory),
    page = await app.firstWindow(),
    inspect = (feedId: string) =>
      app.evaluate(
        (_electron, input) =>
          process
            .getBuiltinModule('module')
            .createRequire(input.helper)(input.helper)
            .inspectCalendarDependencies(input.directory, input.feedId) as ReturnType<typeof inspectCalendarDependencies>,
        { helper, directory, feedId }
      )
  try {
    await page.waitForSelector('nav')
    const feed = await page.evaluate((url) => window.jiwei.plan.icsSave({ name: 'Actual public calendar', url }), origin + '/start')
    await page.evaluate((id) => window.jiwei.plan.icsRefresh(id), feed.id)
    const first = await inspect(feed.id)
    expect(first.records).toHaveLength(1)
    expect(first.records[0]).toMatchObject({ readable: true, payloadMatches: true })
    const graph = JSON.stringify(first.records[0].receipt.graph)
    expect(graph).toContain('127.0.0.1')
    expect(graph).toContain('localhost')
    await page.evaluate((id) => window.jiwei.plan.icsRefresh(id), feed.id)
    const conditional = await inspect(feed.id)
    expect(conditional.records[0].receipt).toEqual(first.records[0].receipt)
    expect(requests.some((r) => r.conditional === 'actual-calendar-v1')).toBe(true)
    await page.evaluate(async () => {
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({ browser: { ...settings.browser, aiBlockedSites: ['localhost'] } })
    })
    const blocked = await inspect(feed.id)
    expect(blocked.records[0].readable).toBe(false)
    const secret = 'CONTROLLED_SUBSCRIPTION_TOKEN',
      privateFeed = await page.evaluate(
        (url) => window.jiwei.plan.icsSave({ name: 'Local token calendar', url }),
        origin + '/private.ics?token=' + secret
      )
    await page.evaluate((id) => window.jiwei.plan.icsRefresh(id), privateFeed.id)
    const privateState = await inspect(privateFeed.id)
    expect(privateState.records[0]).toMatchObject({ readable: false, payloadMatches: true })
    expect(JSON.stringify(privateState.records[0].receipt)).not.toContain(secret)
    expect(JSON.stringify(privateState.records[0].receipt)).not.toContain('?token=')
    delay = true
    const pending = page.evaluate((id) => window.jiwei.plan.icsRefresh(id), feed.id)
    await expect.poll(() => !!release).toBe(true)
    await page.evaluate(({ id, url }) => window.jiwei.plan.icsSave({ id, name: 'Changed while pending', url, enabled: false }), {
      id: feed.id,
      url: origin + '/replacement.ics'
    })
    const unblock = release!
    release = undefined
    unblock()
    await pending
    const changed = await inspect(feed.id)
    expect(changed.records[0].receipt).toEqual(first.records[0].receipt)
    expect(changed.records[0].row.title).toBe('ACTUAL_PUBLIC_CALENDAR')
    observations.push({ first, conditional, blocked, privateState, changed })
    for (const snapshot of [first, conditional, blocked, privateState, changed])
      expect(snapshot).toMatchObject({ readonly: true, changesBefore: { n: 0 }, changesAfter: { n: 0 } })
    passed = true
  } finally {
    release?.()
    await app.close().catch(() => {})
    await new Promise<void>((done) => server.close(() => done()))
    if (previousCache === undefined) delete process.env.JIWEI_TEST_MODEL_CACHE_ROOT
    else process.env.JIWEI_TEST_MODEL_CACHE_ROOT = previousCache
    if (previousNetwork === undefined) delete process.env.JIWEI_TEST_NETWORK
    else process.env.JIWEI_TEST_NETWORK = previousNetwork
    writeFileSync(join(directory, 'calendar-observations.json'), JSON.stringify(observations, null, 2))
    writeFileSync(join(directory, 'calendar-requests.json'), JSON.stringify(requests, null, 2))
    writeFileSync(join(directory, 'calendar-execution.json'), JSON.stringify({ passed, requestCount: requests.length }, null, 2))
  }
})
