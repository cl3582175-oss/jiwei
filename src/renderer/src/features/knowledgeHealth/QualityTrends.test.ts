import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { parseHTML } from 'linkedom'
import type { QualityTrendsView } from '@shared/knowledgeTrends'
import type { HealthResult } from '@shared/knowledgeHealth'
import type { JiweiEvents } from '@shared/types'
import { subscribeKnowledgeCache } from '@/lib/knowledgeCache'
vi.mock('react-i18next', async () => {
  const { healthTranslationFixture } = await import('./translationFixture')
  return healthTranslationFixture('zh-CN')
})
const fixture = vi.hoisted(() => ({ read: vi.fn(), events: new Map<string, Set<() => void>>() }))
const point = (n: number, value: number | null, breaks: string[] = []) => ({
  snapshotId: `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`,
  sequence: n,
  capturedAt: Date.now() - 10000 + n * 100,
  windowStart: Date.now() - 10000,
  windowEnd: Date.now() - 9000,
  measurement: {
    metric: 'sqlite_main_bytes',
    value,
    state: value === null ? 'unknown' : 'known',
    unit: 'bytes',
    denominator: null,
    sampleCount: value === null ? 0 : 1,
    reasonCode: value === null ? 'OBSERVATION_UNAVAILABLE' : null,
    definitionHash: 'a'.repeat(64),
    configurationHash: 'b'.repeat(64),
    dimension: 'all'
  },
  breakBefore: breaks
})
function view(values: (number | null)[] = [3, null, 9, 20], nextSequence: number | null = 4): QualityTrendsView {
  return {
    vaultId: 'vault',
    range: { from: Date.now() - 86400000, to: Date.now() + 1 },
    collectionStartedAt: Date.now() - 20000,
    sampling: 'event_observations',
    historicalBackfill: false,
    series: [
      {
        key: 'actual-disk-series',
        metric: 'sqlite_main_bytes',
        dimension: 'all',
        scope: 'vault',
        points: values.map((value, i) =>
          point(i + 1, value, i === 0 ? ['first'] : i === 3 ? ['configuration_changed'] : i <= 2 ? ['missing'] : [])
        )
      }
    ],
    unavailableSamples: 0,
    nextSequence,
    emptyReason: null,
    diskScope: 'registered_sqlite_main_and_wal_only',
    costScope: 'vault_usage_ledger_unattributed_estimate',
    billingKnown: false
  } as QualityTrendsView
}
let root: Root, container: HTMLElement, client: QueryClient, stopCache: () => void, runtime: typeof import('./QualityTrends')
beforeEach(async () => {
  const dom = parseHTML('<html><body><div id="root"></div></body></html>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.document)
  vi.stubGlobal('navigator', dom.window.navigator)
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Object.defineProperty(window, 'platform', { configurable: true, value: { os: 'darwin' } })
  fixture.read.mockReset()
  fixture.events.clear()
  fixture.read.mockResolvedValue({ ok: true, data: view() })
  const events = {
    on: <K extends keyof JiweiEvents>(event: K, cb: (payload: JiweiEvents[K]) => void) => {
      const listener = () => cb(undefined as JiweiEvents[K])
      const set = fixture.events.get(event) ?? new Set()
      set.add(listener)
      fixture.events.set(event, set)
      return () => {
        set.delete(listener)
      }
    }
  }
  Object.defineProperty(window, 'jiwei', { configurable: true, value: { knowledgeHealth: { readTrends: fixture.read } } })
  Object.defineProperty(window, 'jiweiEvents', { configurable: true, value: events })
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  stopCache = subscribeKnowledgeCache(client, events)
  runtime = await import('./QualityTrends')
  container = document.getElementById('root')!
  root = createRoot(container)
})
afterEach(async () => {
  stopCache()
  await act(async () => root.unmount())
  client.clear()
  vi.unstubAllGlobals()
})
async function render(vaultId = 'vault') {
  await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(runtime.QualityTrends, { vaultId }))))
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5))
  })
}
async function click(id: string) {
  await act(async () => (container.querySelector(`[data-testid="${id}"]`) as HTMLButtonElement).click())
}
async function notify(event: string) {
  await act(async () => {
    for (const listener of fixture.events.get(event) ?? []) listener()
    await new Promise((resolve) => setTimeout(resolve, 5))
  })
}
it('plots actual numbers as separate segments around missing samples and configuration markers, with a readable data table', async () => {
  await render()
  expect(container.querySelectorAll('[data-testid="trend-point"]')).toHaveLength(3)
  expect([...container.querySelectorAll('[data-testid="trend-segment"]')].every((path) => !path.getAttribute('d')!.includes('L'))).toBe(
    true
  )
  expect(container.textContent).toContain('OBSERVATION_UNAVAILABLE')
  expect(container.textContent).toContain('配置变化')
  expect(container.textContent).toContain('估算')
  expect(container.textContent).toContain('SQLite')
  expect(container.querySelector('table')).not.toBeNull()
  await click('trends-next')
  expect(fixture.read.mock.calls.at(-1)![0]).toMatchObject({ vaultId: 'vault', afterSequence: 4 })
})
it('clears already displayed data through the real cache on a fresh denial and suppresses a late old response', async () => {
  await render()
  expect(container.querySelector('[data-testid="quality-trend-body"]')).not.toBeNull()
  let late!: (value: HealthResult<QualityTrendsView>) => void
  fixture.read.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        late = resolve
      })
  )
  await notify('jobs:changed')
  expect(container.querySelector('[data-testid="quality-trend-body"]')).toBeNull()
  fixture.read.mockResolvedValueOnce({ ok: false, error: { code: 'RESTRICTED', message: 'RESTRICTED', retryable: false } })
  await notify('knowledge:invalidated')
  await act(async () => {
    late({ ok: true, data: view([999]) })
    await new Promise((resolve) => setTimeout(resolve, 5))
  })
  expect(container.textContent).toContain('RESTRICTED')
  expect(container.querySelector('[data-testid="quality-trend-body"]')).toBeNull()
  fixture.read.mockResolvedValueOnce({ ok: true, data: view([11], null) })
  await notify('knowledgeHealth:changed')
  expect(container.querySelectorAll('[data-testid="trend-point"]')).toHaveLength(1)
  expect(container.textContent).not.toContain('999')
})
it('resets pagination on a vault change and displays missing collection without numeric zero placeholders', async () => {
  await render()
  await click('trends-next')
  fixture.read.mockResolvedValue({
    ok: true,
    data: { ...view([], null), vaultId: 'another-vault', series: [], collectionStartedAt: null, emptyReason: 'NOT_COLLECTED' }
  })
  await render('another-vault')
  expect(fixture.read.mock.calls.at(-1)![0]).toMatchObject({ vaultId: 'another-vault' })
  expect(fixture.read.mock.calls.at(-1)![0].afterSequence).toBeUndefined()
  expect(container.querySelectorAll('[data-testid="trend-point"]')).toHaveLength(0)
  expect(container.textContent).toContain('尚未采集')
})

function filterLabels(scope: Element) {
  return [...scope.querySelectorAll('label')].map((label) => label.textContent?.trim())
}
function labelledSelect(scope: Element, name: string) {
  const label = [...scope.querySelectorAll('label')].find((label) => label.textContent?.trim() === name)
  expect(label, `exact native accessible label: ${name}`).toBeDefined()
  const id = label!.getAttribute('for')
  expect(id, `explicit label target: ${name}`).toBeTruthy()
  const select = document.getElementById(id!) as HTMLSelectElement | null
  expect(select?.tagName).toBe('SELECT')
  expect(scope.contains(select)).toBe(true)
  expect(select!.closest('label')).toBeNull()
  return select!
}
it('keeps each native filter accessible label exact when its option text changes', async () => {
  await render()
  expect(filterLabels(container)).toEqual(['时间范围', '指标'])
  const time = labelledSelect(container, '时间范围'),
    metric = labelledSelect(container, '指标')
  expect(time.textContent).toContain('最近 365 天')
  expect(metric.textContent).toContain('SQLite 主文件字节')
  const ids = [time.id, metric.id]
  fixture.read.mockResolvedValue({
    ok: true,
    data: {
      ...view(),
      series: [...view().series, { ...view().series[0], key: 'actual-duration-series', metric: 'task_duration_ms', points: [] }]
    }
  })
  await notify('knowledgeHealth:changed')
  expect(labelledSelect(container, '指标').textContent).toContain('实际阶段耗时')
  expect(filterLabels(container)).toEqual(['时间范围', '指标'])
  expect([labelledSelect(container, '时间范围').id, labelledSelect(container, '指标').id]).toEqual(ids)
})
it('binds two trend panels to separate stable filter controls instead of colliding global ids', async () => {
  await act(async () =>
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(
          React.Fragment,
          null,
          createElement(runtime.QualityTrends, { vaultId: 'vault' }),
          createElement(runtime.QualityTrends, { vaultId: 'vault', planId: 'another-plan' })
        )
      )
    )
  )
  const panels = [...container.querySelectorAll('section[aria-label="质量与资源趋势"]')]
  expect(panels).toHaveLength(2)
  const controls = panels.flatMap((panel) => ['时间范围', '指标'].map((name) => labelledSelect(panel, name))),
    ids = controls.map((control) => control.id)
  expect(new Set(ids).size).toBe(4)
  for (const control of controls) {
    expect(control.getAttribute('data-slot')).toBe('native-select')
    expect(control.className).toContain('focus-visible:')
  }
  await notify('knowledgeHealth:changed')
  expect(panels.flatMap((panel) => ['时间范围', '指标'].map((name) => labelledSelect(panel, name).id))).toEqual(ids)
})
