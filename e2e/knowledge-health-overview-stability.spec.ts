import { test, expect } from './fixtures/knowledgeHealthApp'

test('native Overview keeps the checked list visible and stable during a health check burst', async ({ health }) => {
  test.setTimeout(180_000)
  for (let index = 0; index < 100; index++)
    await health.page.evaluate((value) => window.jiwei.notes.create({ title: 'overview stability note ' + value }), index)
  await health.page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
  await health.page.getByTestId('settings-dialog').locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
  const overview = health.page.getByTestId('health-overview')
  await overview.getByLabel('搜索来源名称', { exact: true }).fill('overview stability note')
  await expect(overview.getByTestId('health-source-list').locator('tbody tr')).toHaveCount(50)
  const panel = health.page.locator('[data-health-panel="overview"]')
  await panel.evaluate((element) => {
    element.scrollTop = 300
  })
  await expect.poll(() => panel.evaluate((element) => element.scrollTop)).toBe(300)
  await health.page.evaluate(() => {
    const probe = window as unknown as {
      __healthProbe: { events: number; clicks: number; loading: number; tops: number[] }
    }
    probe.__healthProbe = { events: 0, clicks: 0, loading: 0, tops: [] }
    const stop = window.jiweiEvents.on('knowledgeHealth:changed', () => probe.__healthProbe.events++)
    document.addEventListener(
      'click',
      (event) => {
        const button = event.target instanceof Element ? event.target.closest('button') : null
        if (button?.textContent?.includes('立即检查')) probe.__healthProbe.clicks++
      },
      true
    )
    const timer = setInterval(() => {
      probe.__healthProbe.tops.push(document.querySelector<HTMLElement>('[data-health-panel="overview"]')?.scrollTop ?? -1)
      if (document.body.textContent?.includes('正在读取授权范围')) probe.__healthProbe.loading++
    }, 20)
    probe.__healthProbe.stop = () => {
      clearInterval(timer)
      stop()
    }
  })
  await overview.getByRole('button', { name: '立即检查', exact: true }).click()
  await panel.evaluate((element) => {
    element.scrollTop = 300
  })
  await expect
    .poll(
      async () => {
        const jobs = await health.page.evaluate(() => window.jiwei.jobs.list())
        return jobs.filter((job) => job.kind === 'knowledge.health_check' && job.status === 'done').length
      },
      { timeout: 120_000 }
    )
    .toBe(1)
  await health.page.waitForTimeout(1000)
  const probe = await health.page.evaluate(() => {
    const value = (
      window as unknown as { __healthProbe: { events: number; clicks: number; loading: number; tops: number[]; stop: () => void } }
    ).__healthProbe
    value.stop()
    return { events: value.events, clicks: value.clicks, loading: value.loading, tops: value.tops }
  })
  const jobs = (await health.page.evaluate(() => window.jiwei.jobs.list())).filter((job) => job.kind === 'knowledge.health_check')
  expect(probe.clicks).toBe(1)
  expect(jobs).toHaveLength(1)
  expect(probe.events).toBeGreaterThan(0)
  expect(probe.events).toBeLessThanOrEqual(6)
  expect(probe.loading).toBe(0)
  expect(Math.min(...probe.tops)).toBeGreaterThan(250)
  expect(await panel.evaluate((element) => element.scrollTop)).toBeGreaterThan(250)
})
