import { test, expect } from './fixtures/knowledgeHealthApp'
import type { Locator } from '@playwright/test'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { HealthFilters } from '../src/shared/knowledgeHealth'
import { registeredFixture } from './fixtures/knowledgeHealthRegisteredVaults'
import { openHealthTab } from './fixtures/knowledgeHealthZeroProvider'
import { jsonToYState } from '../src/main/lib/yjson'

async function openOverviewFilters(overview: Locator) {
  const filters = overview.getByTestId('health-overview-filters')
  if ((await filters.getAttribute('open')) === null) await filters.getByText('更多筛选', { exact: true }).click()
}

test('shows measured index publication and current retrieval for a keyword-only import after restart', async ({ health }) => {
  test.setTimeout(90_000)
  const file = join(health.directory, 'inputs', 'ordinary-index-history.txt')
  await writeFile(file, 'The ordinary index history marker belongs to this original text.\n')
  await health.page.evaluate(async () => {
    const { ai } = await window.jiwei.settings.get()
    await window.jiwei.settings.set({ ai: { ...ai, embedding: { mode: 'off', providerId: null, model: null } } })
  })
  const imported = await health.page.evaluate((file) => window.jiwei.sources.importPaths([file]), file)
  expect(imported.imported).toHaveLength(1)
  const id = imported.imported[0].id
  const vault = (await health.page.evaluate(() => window.jiwei.vaults.list())).find(({ active }) => active)!
  const ref = { vaultId: vault.id, entityType: 'source' as const, entityId: id }
  const ready = () => health.page.evaluate((id) => window.jiwei.sources.indexStatus(id).then(({ serving }) => serving), id)
  await expect.poll(ready, { timeout: 60_000 }).toBe('ready')

  const inspect = async () => {
    const detail = await health.page.evaluate((ref) => window.jiwei.knowledgeHealth.sourceDetail({ ref }), ref)
    if (!detail.ok) throw new Error(detail.error.code)
    expect(detail.data.activeRevisionId).not.toBeNull()
    const fileImport = detail.data.stages.find(({ stage }) => stage === 'import')
    expect(fileImport).toMatchObject({ status: 'ready', jobId: null, startedAt: expect.any(Number), endedAt: expect.any(Number) })
    expect(fileImport!.endedAt!).toBeGreaterThanOrEqual(fileImport!.startedAt!)
    const lexical = detail.data.stages.find(({ stage, status }) => stage === 'lexical_index' && status === 'ready')
    expect(lexical).toMatchObject({ startedAt: expect.any(Number), endedAt: expect.any(Number) })
    expect(lexical!.endedAt!).toBeGreaterThanOrEqual(lexical!.startedAt!)
    const units = detail.data.stages.find(
      ({ stage, jobId, attempt }) => stage === 'semantic_units' && jobId === lexical!.jobId && attempt === lexical!.attempt
    )
    expect(units).toMatchObject({ status: 'ready', startedAt: expect.any(Number), endedAt: expect.any(Number) })
    expect(units!.endedAt!).toBeGreaterThanOrEqual(units!.startedAt!)
    const owner = (await health.page.evaluate(() => window.jiwei.jobs.list())).find(({ id }) => id === lexical!.jobId)
    expect(owner).toMatchObject({ kind: 'ingest.project', key: `ingest:source:${id}`, status: 'done' })
    expect(detail.data.stages).toContainEqual(
      expect.objectContaining({ jobId: lexical!.jobId, stage: 'vector_index', status: 'skipped', reasonCode: 'LEXICAL_ONLY_INGEST' })
    )

    await openHealthTab(health.page, '健康概览')
    const overview = health.page.getByTestId('health-overview')
    await overview.getByLabel('搜索来源名称', { exact: true }).fill('ordinary-index-history')
    await overview.getByTestId('health-source-list').getByRole('button', { name: '查看详情', exact: true }).click()
    const timeline = health.page.getByRole('region', { name: '六阶段处理时间线', exact: true })
    const importStage = timeline.locator('li').filter({ has: health.page.getByText('导入', { exact: true }) })
    await expect(importStage).toContainText(/耗时 \d+ ms/)
    const indexing = timeline.locator('li').filter({ has: health.page.getByText('建立索引', { exact: true }) })
    const retrievable = timeline.locator('li').filter({ has: health.page.getByText('可检索', { exact: true }) })
    await expect(indexing).toContainText('词法索引')
    await expect(indexing).toContainText(/耗时 \d+ ms/)
    await expect(indexing).toContainText('本次仅构建词法索引')
    await expect(retrievable).toContainText('当前可用关键词检索')
    await expect(timeline.getByText('语义单位', { exact: true })).toBeVisible()
    return { fileImport, units, lexical }
  }

  const recorded = await inspect()
  await health.page.getByTestId('health-source-detail').getByRole('button', { name: '关闭详情', exact: true }).click()
  await health.restart()
  await expect.poll(ready, { timeout: 30_000 }).toBe('ready')
  expect(await inspect()).toEqual(recorded)
})

test('retains actual processing attempts for an indexed note after restart', async ({ health }) => {
  test.setTimeout(90_000)
  await health.page.evaluate(async () => {
    const { ai } = await window.jiwei.settings.get()
    await window.jiwei.settings.set({ ai: { ...ai, embedding: { mode: 'off', providerId: null, model: null } } })
  })
  const title = 'Timeline note fixture',
    body = 'NOTE-HISTORY-025 allows the synthetic archive to remain searchable.',
    note = await health.page.evaluate((title) => window.jiwei.notes.create({ title }), title),
    update = jsonToYState({
      type: 'doc',
      content: [{ type: 'paragraph', attrs: { id: 'timeline-note-body' }, content: [{ type: 'text', text: body }] }]
    }),
    vault = (await health.page.evaluate(() => window.jiwei.vaults.list())).find(({ active }) => active)!,
    ref = { vaultId: vault.id, entityType: 'note' as const, entityId: note.id }
  await health.page.evaluate(({ id, bytes }) => window.jiwei.notes.pushUpdate(id, Uint8Array.from(bytes)), {
    id: note.id,
    bytes: [...update]
  })
  const searchable = () =>
    health.page.evaluate(
      async ({ id, body }) => {
        try {
          const result = await window.jiwei.knowledge.search('NOTE-HISTORY-025', { type: 'items', notes: [id], sources: [] }, 8)
          return result.some(({ parentId, parentType, text }) => parentType === 'note' && parentId === id && text.includes(body))
        } catch {
          return false
        }
      },
      { id: note.id, body }
    )
  await expect.poll(searchable, { timeout: 60_000 }).toBe(true)
  const inspect = async (jobId?: string) => {
    const detail = await health.page.evaluate((ref) => window.jiwei.knowledgeHealth.sourceDetail({ ref }), ref)
    if (!detail.ok) throw new Error(detail.error.code)
    const index = detail.data.stages
      .filter((fact) => fact.stage === 'lexical_index' && fact.status === 'ready' && (!jobId || fact.jobId === jobId))
      .at(-1)
    expect(index).toMatchObject({ jobId: expect.any(String), startedAt: expect.any(Number), endedAt: expect.any(Number) })
    const attempt = detail.data.stages.filter((fact) => fact.jobId === index!.jobId && fact.attempt === index!.attempt)
    const parse = attempt.find((fact) => fact.stage === 'parse'),
      units = attempt.find((fact) => fact.stage === 'semantic_units')
    expect(parse).toMatchObject({ status: 'partial', reasonCode: 'NATIVE_SOURCE_COVERAGE_UNVERIFIED' })
    expect(units).toMatchObject({ status: 'ready' })
    for (const fact of [parse!, units!, index!]) {
      expect(fact.startedAt).toEqual(expect.any(Number))
      expect(fact.endedAt).toEqual(expect.any(Number))
      expect(fact.endedAt!).toBeGreaterThanOrEqual(fact.startedAt!)
    }
    const owner = (await health.page.evaluate(() => window.jiwei.jobs.list())).find(({ id }) => id === index!.jobId)
    expect(owner).toMatchObject({ kind: 'ingest.project', key: `ingest:note:${note.id}`, status: 'done' })
    await openHealthTab(health.page, '健康概览')
    const overview = health.page.getByTestId('health-overview')
    await overview.getByLabel('搜索来源名称', { exact: true }).fill(title)
    await overview.getByTestId('health-source-list').getByRole('button', { name: '查看详情', exact: true }).click()
    const drawer = health.page.getByTestId('health-source-detail')
    await expect(drawer).toContainText(title)
    const timeline = drawer.getByRole('region', { name: '六阶段处理时间线', exact: true })
    await expect(timeline).toContainText('语义单位')
    await expect(timeline).toContainText('当前可用关键词检索')
    return { index, parse, units }
  }
  const initial = await inspect()
  const drawer = health.page.getByTestId('health-source-detail')
  await drawer.getByRole('button', { name: '关闭详情', exact: true }).click()
  await expect(drawer).toBeHidden()
  await health.restart()
  await expect.poll(searchable, { timeout: 30_000 }).toBe(true)
  expect(await inspect(initial.index!.jobId!)).toEqual(initial)
})

test('exports a current source diagnostic through preview, chooser cancellation and a real JSON file', async ({ health }, info) => {
  const input = join(health.directory, 'inputs', 'diagnostic-export.txt'),
    target = info.outputPath('diagnostic-summary.json'),
    original = 'EXPORT-PRIVATE-BODY-SENTINEL Only the authorized summary belongs in this file.'
  await mkdir(info.outputDir, { recursive: true })
  await writeFile(input, original)
  const selection = await health.page.evaluate((file) => window.jiwei.sources.importPaths([file]), input)
  expect(selection.imported).toHaveLength(1)
  const source = selection.imported[0]
  await expect
    .poll(async () => (await health.page.evaluate((id) => window.jiwei.sources.indexStatus(id), source.id)).serving, { timeout: 30_000 })
    .toBe('ready')
  await health.app.evaluate(({ dialog }, output) => {
    let canceled = false
    dialog.showSaveDialog = async () => {
      if (!canceled) {
        canceled = true
        return { canceled: true, filePath: '' }
      }
      return { canceled: false, filePath: output }
    }
  }, target)
  await openHealthTab(health.page, '健康概览')
  const overview = health.page.getByTestId('health-overview')
  await overview.getByLabel('搜索来源名称', { exact: true }).fill('diagnostic-export')
  await overview.getByTestId('health-source-list').getByRole('button', { name: '查看详情', exact: true }).click()
  const detail = health.page.getByTestId('health-source-detail'),
    exporter = detail.getByTestId('health-diagnostic-export')
  const openPreview = () => exporter.getByRole('button', { name: '预览诊断摘要', exact: true }).click(),
    chooseDestination = () => exporter.getByRole('button', { name: '选择保存位置', exact: true }).click()
  await openPreview()
  await expect(exporter.getByTestId('health-diagnostic-export-preview')).toBeVisible()
  expect(existsSync(target)).toBe(false)
  await chooseDestination()
  await expect(exporter).toContainText('已取消导出')
  expect(existsSync(target)).toBe(false)
  await openPreview()
  await chooseDestination()
  await expect(exporter).toContainText('diagnostic-summary.json')
  const file = await readFile(target, 'utf8')
  expect(JSON.parse(file)).toEqual({
    format: 1,
    mode: 'safe_summary',
    summary: { target: 'source', status: 'available', evidence: 'omitted', dependencies: 'source_scoped_only' }
  })
  expect(file).not.toContain(original)
  expect(file).not.toContain(source.id)
})

// T022 maintained Overview acceptance. Real disposable importer/queue/bridge and Settings;
// no component mocks, user documents, provider calls, or fake check results.
test('native Overview checks, filters, reviews and returns from real source and note routes', async ({ health }) => {
  test.setTimeout(120_000)
  const input = join(health.directory, 'inputs', 'overview-generated.pdf')
  await writeFile(input, 'Generated malformed PDF for a real local parser failure.\n')
  const imported = await health.page.evaluate((path) => window.jiwei.sources.importPaths([path]), input)
  expect(imported.imported).toHaveLength(1)
  const sourceId = imported.imported[0].id
  const note = await health.page.evaluate(() => window.jiwei.notes.create({ title: 'Overview generated note' }))
  const vault = (await health.page.evaluate(() => window.jiwei.vaults.list())).find((v) => v.active)!
  await expect
    .poll(async () => (await health.page.evaluate(() => window.jiwei.jobs.list())).find((j) => j.key === `segment:${sourceId}`)?.status, {
      timeout: 60_000
    })
    .toBe('failed')

  const enter = async () => {
    await health.page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
    await health.page.getByTestId('settings-dialog').locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
  }
  await enter()
  const dialog = health.page.getByTestId('settings-dialog')
  await expect(dialog.locator('nav').getByRole('tab')).toHaveCount(17)
  await expect(dialog.locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true })).toHaveCount(1)
  await expect(health.page.getByTestId('nav-rail').getByRole('button', { name: '知识库健康中心', exact: true })).toHaveCount(0)
  const center = health.page.getByTestId('knowledge-health-center')
  await expect(center.getByRole('tab')).toHaveText(['健康概览', '解析与切片', '检索调试', '答案证据', '质量评测', '知识治理'])
  await expect(center.getByRole('tab', { name: '健康概览', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(center.getByRole('radio', { name: '简洁', exact: true })).toHaveAttribute('aria-checked', 'true')
  let overview = health.page.getByTestId('health-overview')
  await overview.getByLabel('搜索来源名称', { exact: true }).fill('overview-generated')
  await expect(overview.getByTestId('health-overview-conclusion').getByTestId('health-overview-failed')).toHaveText('1')
  const statusFilter = overview.getByLabel('状态', { exact: true })
  await expect(statusFilter).toBeHidden()
  await center.getByRole('radio', { name: '专业', exact: true }).click()
  await expect(statusFilter).toBeVisible()
  await center.getByRole('radio', { name: '简洁', exact: true }).click()
  await expect(statusFilter).toBeHidden()
  await expect(overview.getByTestId('health-source-list').locator('tbody tr')).toHaveCount(1)
  await overview.getByRole('button', { name: '立即检查', exact: true }).click()
  await expect
    .poll(async () => {
      const jobs = await health.page.evaluate(() => window.jiwei.jobs.list())
      return jobs.find((job) => job.kind === 'knowledge.health_check')?.status
    })
    .toBe('done')
  await expect(overview.getByTestId('health-issue-list')).toContainText('处理流程失败')
  await expect(overview.getByTestId('health-issue-list').getByRole('button', { name: 'overview-generated', exact: true })).toBeVisible()
  await expect(overview.getByTestId('health-issue-list')).not.toContainText('PROCESSING_FAILED')
  await overview.getByText('更多筛选', { exact: true }).click()
  await overview.getByLabel('格式', { exact: true }).selectOption('pdf')
  await overview.getByLabel('状态', { exact: true }).selectOption('failed')
  await expect(overview.getByTestId('health-source-list').locator('tbody tr')).toHaveCount(1)
  await overview.locator('[data-health-card="total"]').getByRole('button').click()
  await expect(overview.getByLabel('状态', { exact: true })).toHaveValue('failed')
  await expect(overview.getByTestId('health-source-list').locator('tbody tr')).toHaveCount(1)
  await expect(overview.locator('[data-health-card="ready"]').getByRole('button')).toBeDisabled()
  await expect(overview.locator('[data-health-card="ready"]')).toContainText('无匹配来源')
  await overview.getByTestId('health-source-list').getByRole('button', { name: '查看详情', exact: true }).click()
  let detail = health.page.getByTestId('health-source-detail')
  await expect(detail).toContainText('六阶段处理时间线')
  await expect(detail).toContainText('独立覆盖与缺失原因')
  await expect(detail).toContainText('当前索引还未经核实')
  await expect(detail).not.toContainText('CURRENT_INDEX_NOT_ATTESTED')
  await expect(detail).toContainText('能力未知（未测量）')
  await expect(detail.getByTestId('health-native-risk-map')).toContainText('风险地图暂不可用')
  // Simple mode must retain actual failure, coverage impact and honest action limits.
  await expect(detail.getByRole('region', { name: '六阶段处理时间线', exact: true }).locator('ol > li')).toHaveCount(6)
  await expect(detail.getByRole('region', { name: '六阶段处理时间线', exact: true })).toContainText('失败')
  await expect(detail).toContainText('历史执行记录不证明当前检索已就绪')
  await expect(detail).toContainText('局部重处理与内容修正暂不可用')
  await expect(detail).toContainText('精确原文联动与解析编辑暂不可用')
  await expect(detail.getByRole('button', { name: '立即检查', exact: true })).toBeEnabled()
  const sourceRef = { vaultId: vault.id, entityType: 'source' as const, entityId: sourceId }
  const beforeReview = await health.page.evaluate((ref) => window.jiwei.knowledgeHealth.sourceDetail({ ref }), sourceRef)
  expect(beforeReview).toMatchObject({ ok: true, data: { status: 'failed', activeRevisionId: null } })
  if (!beforeReview.ok) throw new Error('Expected real failed source detail')
  expect(beforeReview.data.stages.some((stage) => stage.status === 'failed')).toBe(true)
  const issue = detail.locator('article').filter({ hasText: '处理流程失败' })
  await issue.getByRole('button', { name: '已复核', exact: true }).click()
  await expect(issue.getByRole('button', { name: '已复核', exact: true })).toBeDisabled()
  await issue.getByRole('button', { name: '暂不处理', exact: true }).click()
  await expect(issue.getByRole('button', { name: '暂不处理', exact: true })).toBeDisabled()
  await expect(issue).toContainText('未解决')
  const afterReview = await health.page.evaluate((ref) => window.jiwei.knowledgeHealth.sourceDetail({ ref }), sourceRef)
  expect(afterReview).toMatchObject({ ok: true, data: { activeRevisionId: beforeReview.data.activeRevisionId } })
  await detail.getByRole('button', { name: '关闭详情', exact: true }).click()
  const panel = health.page.locator('[data-health-panel="overview"]')
  const trigger = overview.getByTestId('health-source-list').getByRole('button', { name: '查看详情', exact: true })
  await trigger.scrollIntoViewIfNeeded()
  const sourceScroll = await panel.evaluate((element) => element.scrollTop)
  expect(sourceScroll).toBeGreaterThan(100)
  await trigger.click()
  await detail.getByRole('button', { name: '打开来源', exact: true }).click()
  await expect(health.page.getByTestId('settings-dialog')).toHaveCount(0)
  await expect(health.page.locator('[data-activity-area="source"]')).toContainText('overview-generated')
  await health.page.getByRole('button', { name: '返回知识库健康中心', exact: true }).click()
  await expect(health.page.getByTestId('settings-dialog')).toBeVisible()
  detail = health.page.getByTestId('health-source-detail')
  await detail.getByRole('button', { name: '关闭详情', exact: true }).click()
  await expect.poll(async () => Math.abs((await panel.evaluate((element) => element.scrollTop)) - sourceScroll)).toBeLessThanOrEqual(1)
  await expect(trigger).toBeFocused()
  await expect(overview.getByLabel('搜索来源名称', { exact: true })).toHaveValue('overview-generated')
  await openOverviewFilters(overview)
  await expect(overview.getByLabel('格式', { exact: true })).toHaveValue('pdf')
  const review = await health.page.evaluate(() =>
    window.jiwei.knowledgeHealth.listIssues({ scope: { type: 'current' }, filters: {}, pageSize: 50 })
  )
  expect(review).toMatchObject({
    ok: true,
    data: {
      items: expect.arrayContaining([
        expect.objectContaining({
          ref: { vaultId: vault.id, entityType: 'source', entityId: sourceId },
          reviewStatus: 'deferred',
          resolution: 'open'
        })
      ])
    }
  })
  const prefs = await health.page.evaluate((vaultId) => window.jiwei.knowledgeHealth.getLocationPrefs({ vaultId }), vault.id)
  expect(JSON.stringify(prefs)).not.toContain('overview-generated')

  await overview.getByLabel('查看范围', { exact: true }).selectOption('all-accessible')
  await expect(overview.getByRole('button', { name: '立即检查', exact: true })).toBeDisabled()
  await overview.locator('[data-health-card="total"]').getByRole('button').click()
  await expect(overview.getByLabel('查看范围', { exact: true })).toHaveValue('vault')
  await expect(overview.getByLabel('状态', { exact: true })).toHaveValue('failed')
  await expect(overview.getByTestId('health-source-list').locator('tbody tr')).toHaveCount(1)
  await overview.getByTestId('health-source-list').getByRole('button', { name: '查看详情', exact: true }).click()
  detail = health.page.getByTestId('health-source-detail')
  await expect(detail.getByRole('button', { name: '打开来源', exact: true })).toBeDisabled()
  await expect(detail.getByRole('button', { name: '已复核', exact: true })).toBeDisabled()
  await detail.getByRole('button', { name: '关闭详情', exact: true }).click()

  await overview.getByLabel('查看范围', { exact: true }).selectOption('current')
  await overview.getByLabel('格式', { exact: true }).selectOption('')
  await overview.getByLabel('状态', { exact: true }).selectOption('')
  await overview.getByLabel('搜索来源名称', { exact: true }).fill('Overview generated note')
  await trigger.scrollIntoViewIfNeeded()
  const noteScroll = await panel.evaluate((element) => element.scrollTop)
  expect(noteScroll).toBeGreaterThan(100)
  await trigger.click()
  await health.page.getByTestId('health-source-detail').getByRole('button', { name: '打开笔记', exact: true }).click()
  await expect(health.page.getByTestId('settings-dialog')).toHaveCount(0)
  await expect(health.page.getByPlaceholder('笔记标题', { exact: true })).toHaveValue('Overview generated note')
  await health.page.getByRole('button', { name: '返回知识库健康中心', exact: true }).click()
  await expect(health.page.getByTestId('health-source-detail')).toContainText('Overview generated note')
  await health.page.getByTestId('health-source-detail').getByRole('button', { name: '关闭详情', exact: true }).click()
  await expect.poll(async () => Math.abs((await panel.evaluate((element) => element.scrollTop)) - noteScroll)).toBeLessThanOrEqual(1)
  await expect(trigger).toBeFocused()
  await overview.getByLabel('来源类型', { exact: true }).selectOption('note')
  await overview.getByLabel('使用范围', { exact: true }).selectOption('ai_allowed')
  await center.getByRole('radio', { name: '专业', exact: true }).click()
  await trigger.click()
  await health.restart()
  await enter()
  overview = health.page.getByTestId('health-overview')
  await openOverviewFilters(overview)
  await expect(overview.getByLabel('搜索来源名称', { exact: true })).toHaveValue('')
  await expect(overview.getByLabel('来源类型', { exact: true })).toHaveValue('note')
  await expect(overview.getByLabel('使用范围', { exact: true })).toHaveValue('ai_allowed')
  await expect(health.page.getByTestId('health-source-detail')).toContainText('Overview generated note')
  const restored = await health.page.evaluate((vaultId) => window.jiwei.knowledgeHealth.getLocationPrefs({ vaultId }), vault.id)
  expect(restored).toMatchObject({
    ok: true,
    data: {
      prefs: {
        tab: 'overview',
        mode: 'advanced',
        filters: { sourceKind: ['note'], privacy: ['ai_allowed'] },
        restore: { type: 'source', ref: { vaultId: vault.id, entityType: 'note', entityId: note.id } }
      }
    }
  })
  const restartedDetail = await health.page.evaluate((ref) => window.jiwei.knowledgeHealth.sourceDetail({ ref }), sourceRef)
  expect(restartedDetail).toMatchObject({
    ok: true,
    data: {
      status: 'failed',
      activeRevisionId: beforeReview.data.activeRevisionId,
      stages: beforeReview.data.stages,
      checkedAt: beforeReview.data.checkedAt,
      nativeRisks: expect.arrayContaining([
        expect.objectContaining({ reasonCode: 'PROCESSING_FAILED', reviewStatus: 'deferred', resolution: 'open' })
      ])
    }
  })
  expect((await health.page.evaluate(() => window.jiwei.jobs.list())).find((job) => job.key === `segment:${sourceId}`)?.status).toBe(
    'failed'
  )
  await health.page.getByTestId('health-source-detail').getByRole('button', { name: '关闭详情', exact: true }).click()
  await expect(health.page.getByTestId('knowledge-health-center').getByRole('radio', { name: '专业', exact: true })).toHaveAttribute(
    'aria-checked',
    'true'
  )
  await overview.getByLabel('来源类型', { exact: true }).selectOption('')
  await overview.getByLabel('搜索来源名称', { exact: true }).fill('overview-generated')
  await overview.getByTestId('health-source-list').getByRole('button', { name: '查看详情', exact: true }).click()
  const technical = health.page.getByTestId('health-source-detail').locator('details').filter({ hasText: 'PROCESSING_FAILED' }).first()
  await expect(technical.getByText('PROCESSING_FAILED', { exact: true })).toBeHidden()
  await technical.locator('summary').click()
  await expect(technical.getByText('PROCESSING_FAILED', { exact: true })).toBeVisible()
  await expect(health.page.getByTestId('health-source-detail')).toContainText('暂不处理')
  await expect(health.page.getByTestId('health-source-detail')).toContainText('未解决')
})

// Real durable engineering fixture; no renderer/IPC mock. Native producer quality is outside this test.
test('native Overview maps stored units and exposes supported, partial, preview-only and unavailable capabilities', async ({ health }) => {
  const { build } = await import('esbuild')
  const artifact = join(health.directory, 'overview-evidence.cjs')
  await build({
    entryPoints: ['e2e/fixtures/knowledgeHealthOverviewEvidence.ts'],
    outfile: artifact,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@shared': join(process.cwd(), 'src/shared') },
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(join(process.cwd(), 'package.json'))});` }
  })
  const cases = (await health.app.evaluate(async ({ app }, artifact) => {
    const fs = process.getBuiltinModule('fs'),
      path = process.getBuiltinModule('path')
    const { createRequire } = process.getBuiltinModule('module')
    const config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8'))
    const vault = config.vaults.find((v: { path: string }) => v.path === config.dataDir)
    return createRequire(path.join(app.getAppPath(), 'package.json'))(artifact).installOverviewEvidence(
      path.join(config.dataDir, 'jiwei.db'),
      vault.id
    )
  }, artifact)) as {
    ref: { vaultId: string; entityType: 'note'; entityId: string }
    revisionId: string
    capabilities: Record<string, unknown>
  }[]
  await health.page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
  await health.page.getByTestId('settings-dialog').locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
  const overview = health.page.getByTestId('health-overview')
  await overview.getByLabel('搜索来源名称', { exact: true }).fill('Overview evidence')
  await openOverviewFilters(overview)
  await expect(overview.getByTestId('health-source-list').locator('tbody tr')).toHaveCount(4)
  await expect(overview.getByTestId('health-source-list')).toContainText('能力未知（未测量）')
  await overview.locator('[data-health-card="not_started"]').getByRole('button').click()
  await expect(overview.getByTestId('health-source-list').locator('tbody tr')).toHaveCount(2)
  await expect(overview.getByLabel('状态', { exact: true })).toHaveValue('__multiple')
  await overview.locator('[data-health-card="total"]').getByRole('button').click()
  await expect(overview.getByTestId('health-source-list').locator('tbody tr')).toHaveCount(2)
  await expect(overview.locator('[data-health-card="failed"]').getByRole('button')).toBeDisabled()
  await overview.getByLabel('状态', { exact: true }).selectOption('queued')
  await overview.locator('[data-health-card="not_started"]').getByRole('button').click()
  await expect(overview.getByLabel('状态', { exact: true })).toHaveValue('queued')
  await expect(overview.getByTestId('health-source-list').locator('tbody tr')).toHaveCount(1)
  await overview.getByLabel('状态', { exact: true }).selectOption('')
  await expect(overview.getByTestId('health-source-list').locator('tbody tr')).toHaveCount(4)
  // Compare complete authorized membership and every status bucket, not a screenshot or page length alone.
  const assertFilteredCounts = async (filters: HealthFilters, expectedCount: number) => {
    const input = { scope: { type: 'current' as const }, filters: { search: 'Overview evidence', ...filters } }
    const [rows, summary] = await Promise.all([
      health.page.evaluate((input) => window.jiwei.knowledgeHealth.listSources(input), input),
      health.page.evaluate((input) => window.jiwei.knowledgeHealth.summary(input), input)
    ])
    expect(rows).toMatchObject({ ok: true, data: { total: { state: 'known', value: expectedCount }, nextCursor: null } })
    if (!rows.ok || !summary.ok) throw new Error('Expected real filtered health responses')
    expect(rows.data.items).toHaveLength(expectedCount)
    const expectedKeys = rows.data.items.map((row) => JSON.stringify([row.ref.vaultId, row.ref.entityType, row.ref.entityId])).sort()
    await expect
      .poll(() =>
        overview.locator('[data-source-key]').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-source-key')).sort())
      )
      .toEqual(expectedKeys)
    const buckets = summary.data.vaults[0].sourceCounts
    for (const bucket of buckets)
      expect(bucket.count).toMatchObject({ state: 'known', value: rows.data.items.filter((row) => row.status === bucket.status).length })
    await expect(overview.locator('[data-health-card="total"] [data-slot="card-content"]')).toHaveText(String(expectedCount))
    const cardStatuses = {
      ready: ['ready'],
      partial: ['partial'],
      not_started: ['not_started', 'queued', 'running', 'paused'],
      failed: ['failed']
    }
    for (const [card, statuses] of Object.entries(cardStatuses)) {
      const count = rows.data.items.filter((row) => statuses.includes(row.status)).length
      await expect(overview.locator(`[data-health-card="${card}"] [data-slot="card-content"]`)).toHaveText(String(count))
      if (count === 0) await expect(overview.locator(`[data-health-card="${card}"]`).getByRole('button')).toBeDisabled()
    }
    return rows.data.items
  }
  const allRows = await assertFilteredCounts({}, 4)
  expect(allRows.map((row) => row.status).sort()).toEqual(['failed', 'partial', 'queued', 'running'])
  for (const row of allRows) expect(row.issueCount).toEqual({ state: 'unknown', value: null, reasonCode: 'CHECK_INCOMPLETE' })
  await expect(overview.getByTestId('health-source-list')).toContainText('暂未统计 · 检查尚未完成')
  await expect(overview.getByTestId('health-source-list')).not.toContainText('CHECK_INCOMPLETE')
  // A partial producer fact is not ready. SourceIR covers one of four native units.
  expect(allRows.every((row) => row.status !== 'ready')).toBe(true)
  await overview.getByLabel('来源类型', { exact: true }).selectOption('note')
  await overview.getByLabel('使用范围', { exact: true }).selectOption('ai_allowed')
  await overview.getByLabel('异常', { exact: true }).selectOption('unresolved')
  await assertFilteredCounts({ sourceKind: ['note'], privacy: ['ai_allowed'], unresolvedOnly: true }, 4)
  await overview.getByLabel('状态', { exact: true }).selectOption('failed')
  await assertFilteredCounts({ sourceKind: ['note'], privacy: ['ai_allowed'], unresolvedOnly: true, status: ['failed'] }, 1)
  await overview.locator('[data-health-card="total"]').getByRole('button').click()
  await expect(overview.getByLabel('状态', { exact: true })).toHaveValue('failed')
  await assertFilteredCounts({ sourceKind: ['note'], privacy: ['ai_allowed'], unresolvedOnly: true, status: ['failed'] }, 1)
  await overview.getByLabel('状态', { exact: true }).selectOption('')
  await overview.getByLabel('异常', { exact: true }).selectOption('')
  await overview.getByLabel('来源类型', { exact: true }).selectOption('')
  await overview.getByLabel('使用范围', { exact: true }).selectOption('')
  const activeIndex = () =>
    health.app.evaluate(({ app }) => {
      const fs = process.getBuiltinModule('fs'),
        path = process.getBuiltinModule('path')
      const { createRequire } = process.getBuiltinModule('module')
      const config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8'))
      const Database = createRequire(path.join(app.getAppPath(), 'package.json'))('better-sqlite3')
      const db = new Database(path.join(config.dataDir, 'jiwei.db'), { readonly: true })
      try {
        return db.prepare("SELECT manifest_id,sequence FROM active_index WHERE key='retrieval'").get()
      } finally {
        db.close()
      }
    })
  const beforeReviewIndex = await activeIndex()
  expect(beforeReviewIndex).toMatchObject({ manifest_id: expect.any(String), sequence: expect.any(Number) })
  for (const [index, entry] of cases.entries()) {
    const raw = await health.page.evaluate((ref) => window.jiwei.knowledgeHealth.sourceDetail({ ref }), entry.ref)
    expect(raw).toMatchObject({ ok: true, data: { activeRevisionId: entry.revisionId, capabilities: entry.capabilities } })
    const row = overview
      .locator('[data-source-key]')
      .filter({ hasText: `Overview evidence ${['supported', 'partial', 'preview', 'unavailable'][index]}` })
    await row.getByRole('button', { name: '查看详情', exact: true }).click()
    const detail = health.page.getByTestId('health-source-detail')
    const capabilities = detail.getByRole('region', { name: '处理与定位能力', exact: true })
    await expect(capabilities).toContainText(['支持解析', '部分支持', '仅可预览（解析不可用）', '不可用'][index])
    await expect(capabilities.locator('[data-capability]')).toHaveCount(4)
    const map = detail.getByTestId('health-native-risk-map')
    await expect(map.locator('[data-native-unit]')).toHaveCount(4)
    const selected = map.getByRole('region', { name: '已选单元', exact: true })
    await expect(selected.locator('article')).toHaveCount(2)
    await expect(selected).toContainText('单元级')
    await expect(selected).toContainText('已验证')
    await expect(selected).toContainText('机器表示')
    await expect(selected).not.toContainText(entry.revisionId)
    if (index === 0) {
      const issue = selected.locator('article').first()
      await issue.getByRole('button', { name: '已复核', exact: true }).click()
      await expect(issue.getByRole('button', { name: '已复核', exact: true })).toBeDisabled()
      await issue.getByRole('button', { name: '暂不处理', exact: true }).click()
      await expect(issue.getByRole('button', { name: '暂不处理', exact: true })).toBeDisabled()
      await expect(issue).toContainText('未解决')
      expect(await activeIndex()).toEqual(beforeReviewIndex)
      expect(await health.page.evaluate((ref) => window.jiwei.knowledgeHealth.sourceDetail({ ref }), entry.ref)).toMatchObject({
        ok: true,
        data: {
          activeRevisionId: entry.revisionId,
          nativeRisks: expect.arrayContaining([expect.objectContaining({ reviewStatus: 'deferred', resolution: 'open' })])
        }
      })
    }
    await expect(map).toContainText('未可靠关联到地图的问题')
    await expect(map).toContainText('未验证')
    await map.locator('[data-native-unit]').nth(1).click()
    await expect(selected).toContainText('覆盖未知')
    await expect(selected.locator('article')).toHaveCount(0)
    await expect(selected).toContainText('检查完整性未知')
    await map.getByText('查看对应单元表', { exact: true }).click()
    await expect(map.getByTestId('health-native-risk-table').locator('tbody tr')).toHaveCount(4)
    await expect(map.getByTestId('health-native-risk-table')).toContainText('内容不可用')
    await expect(map.getByTestId('health-native-risk-table')).toContainText('明确排除')
    await map.getByRole('button', { name: '在只读视图中定位', exact: true }).click()
    const comparison = health.page.getByTestId('source-comparison')
    await expect(comparison.getByRole('radio', { name: '机器提取', exact: true })).toHaveAttribute('aria-checked', 'true')
    await expect(comparison.getByRole('status').filter({ hasText: /单元级定位|定位不可用/ })).toBeVisible()
    await expect(comparison.locator('[data-original-target]')).toHaveCount(0)
    await comparison.getByRole('button', { name: '返回来源详情', exact: true }).click()
    await detail.getByRole('button', { name: '关闭详情', exact: true }).click()
  }
})

// Generated clones preserve database identities; registry ids must still isolate every UI action.
test('native Overview shows unavailable libraries as unknown and makes current-looking clone rows read only', async ({ health }) => {
  const fixture = await registeredFixture(health)
  await health.page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
  await health.page.getByTestId('settings-dialog').locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
  const overview = health.page.getByTestId('health-overview')
  await overview.getByLabel('搜索来源名称', { exact: true }).fill('registered reader native fixture')
  await overview.getByLabel('查看范围', { exact: true }).selectOption('all-accessible')
  await expect(overview.getByTestId('health-source-list').locator('tbody tr')).toHaveCount(2)
  await expect(overview.getByRole('alert')).toContainText(['只读', '当前应用版本无法读取此知识库的数据格式'])
  await expect(overview).toContainText('暂时无法读取此知识库')
  await expect(overview).not.toContainText('VAULT_UNAVAILABLE')
  await expect(overview.getByRole('region', { name: '来源清单', exact: true })).toContainText('暂未统计 · 部分知识库的记录还无法读取')
  await expect(overview.getByRole('button', { name: '立即检查', exact: true })).toBeDisabled()
  for (const vaultId of [fixture.activeId, 'registered-clone']) {
    const section = overview.locator(`[data-testid="health-vault-summary"][data-vault-id="${vaultId}"]`)
    await expect(section.locator('[data-health-card="total"] [data-slot="card-content"]')).toHaveText('1')
    await expect(section).toContainText('暂未统计 · 部分资料尚未检查')
    const row = overview.locator(`[data-source-key][data-vault-id="${vaultId}"]`)
    await expect(row).toHaveAttribute('data-source-key', JSON.stringify([vaultId, 'source', 'cross-clone-source']))
    await row.getByRole('button', { name: '查看详情', exact: true }).click()
    const detail = health.page.getByTestId('health-source-detail')
    for (const name of ['立即检查', '打开来源', '已复核', '暂不处理', '忽略误报'])
      await expect(detail.getByRole('button', { name, exact: true })).toBeDisabled()
    if (vaultId === 'registered-clone') await expect(detail).toContainText('当前为只读范围，证据详情暂不可用')
    await expect(detail).toContainText('未解决')
    await detail.getByRole('button', { name: '关闭详情', exact: true }).click()
  }
  // A card targets its registered library, even when the underlying database UUIDs are cloned.
  await overview
    .locator('[data-testid="health-vault-summary"][data-vault-id="registered-clone"]')
    .locator('[data-health-card="total"]')
    .getByRole('button')
    .click()
  await expect(overview.getByLabel('查看范围', { exact: true })).toHaveValue('vault')
  await expect(overview.getByTestId('health-source-list').locator('tbody tr')).toHaveCount(1)
  await expect(overview.getByTestId('health-source-list').locator('tbody tr')).toHaveAttribute(
    'data-source-key',
    JSON.stringify(['registered-clone', 'source', 'cross-clone-source'])
  )
  await expect(overview.getByRole('button', { name: '立即检查', exact: true })).toBeDisabled()
  const after = await health.app.evaluate(({ app }) => {
    const fs = process.getBuiltinModule('fs'),
      path = process.getBuiltinModule('path'),
      crypto = process.getBuiltinModule('crypto')
    const { createRequire } = process.getBuiltinModule('module')
    const Database = createRequire(path.join(app.getAppPath(), 'package.json'))('better-sqlite3')
    const config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8'))
    const result = config.vaults.slice(0, 2).map((vault: { path: string }) => {
      const db = new Database(path.join(vault.path, 'jiwei.db'), { readonly: true })
      try {
        return db.prepare("SELECT review_status,version FROM health_issues WHERE identity_key='cross-clone-issue'").get()
      } finally {
        db.close()
      }
    })
    return {
      result,
      cloneHash: crypto
        .createHash('sha256')
        .update(fs.readFileSync(path.join(app.getPath('userData'), 'registered-clone', 'jiwei.db')))
        .digest('hex')
    }
  })
  expect(after).toEqual({
    cloneHash: fixture.cloneHash,
    result: [
      { review_status: 'unreviewed', version: 0 },
      { review_status: 'unreviewed', version: 0 }
    ]
  })
})

test('native Overview excludes private attachments, retains permitted restricted metadata and removes mounted deleted targets', async ({
  health
}) => {
  // The real attachment owner creates a private draft relation; no AI-exclusion visibility shortcut.
  const attachment = await health.page.evaluate(() =>
    window.jiwei.attachments.add({
      files: [{ name: 'T022_PRIVATE_ATTACHMENT_SENTINEL.md', data: new TextEncoder().encode('Generated private attachment body') }],
      incognito: true,
      draftId: 't022-private-draft'
    })
  )
  expect(attachment).toHaveLength(1)
  expect(attachment[0].sourceId).toBeTruthy()
  expect(attachment[0].status).not.toBe('failed')
  const note = await health.page.evaluate(() => window.jiwei.notes.create({ title: 'T022 visible metadata' }))
  await health.page.evaluate((id) => window.jiwei.notes.update(id, { aiExcluded: true }), note.id)
  const vault = (await health.page.evaluate(() => window.jiwei.vaults.list())).find((v) => v.active)!
  const input = { scope: { type: 'current' as const }, filters: { search: 'T022' } }
  const visible = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.listSources(input), input)
  expect(visible).toMatchObject({
    ok: true,
    data: {
      total: { state: 'known', value: 1 },
      items: [{ ref: { vaultId: vault.id, entityType: 'note', entityId: note.id }, privacy: 'ai_excluded' }]
    }
  })
  const privateDetail = await health.page.evaluate((ref) => window.jiwei.knowledgeHealth.sourceDetail({ ref }), {
    vaultId: vault.id,
    entityType: 'source' as const,
    entityId: attachment[0].sourceId
  })
  expect(privateDetail).toMatchObject({ ok: false, error: { code: 'RESTRICTED' } })
  await health.page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
  await health.page.getByTestId('settings-dialog').locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
  const overview = health.page.getByTestId('health-overview')
  await overview.getByLabel('搜索来源名称', { exact: true }).fill('T022')
  await expect(overview.getByTestId('health-source-list').locator('tbody tr')).toHaveCount(1)
  await expect(overview).not.toContainText('T022_PRIVATE_ATTACHMENT_SENTINEL')
  await expect(overview.locator('[data-health-card="total"] [data-slot="card-content"]')).toHaveText('1')
  await openOverviewFilters(overview)
  await overview.getByLabel('使用范围', { exact: true }).selectOption('private_attachment')
  await expect(overview.locator('[data-health-card="total"] [data-slot="card-content"]')).toHaveText('0')
  await expect(overview.getByTestId('health-source-list')).toHaveCount(0)
  await overview.getByLabel('使用范围', { exact: true }).selectOption('ai_excluded')
  await expect(overview.getByTestId('health-source-list').locator('tbody tr')).toHaveCount(1)
  await overview.getByTestId('health-source-list').getByRole('button', { name: '查看详情', exact: true }).click()
  const detail = health.page.getByTestId('health-source-detail')
  await expect(detail).toContainText('不给 AI（仅元数据可见）')
  await expect(detail).toContainText('暂未统计')
  await expect(detail).not.toContainText('Generated private attachment body')
  await health.page.evaluate((id) => window.jiwei.notes.trash(id), note.id)
  await expect(detail).not.toContainText('T022 visible metadata')
  await expect(overview).not.toContainText('T022 visible metadata')
  await expect(overview.locator('[data-health-card="total"] [data-slot="card-content"]')).toHaveText('0')
  const removed = await health.page.evaluate((ref) => window.jiwei.knowledgeHealth.sourceDetail({ ref }), {
    vaultId: vault.id,
    entityType: 'note' as const,
    entityId: note.id
  })
  expect(removed).toMatchObject({ ok: false, error: { code: 'RESTRICTED' } })
  // Refresh after the invalidation and actual IPC completions cannot revive removed metadata.
  await expect(detail).toHaveCount(0)
  await overview.getByRole('button', { name: '刷新', exact: true }).click()
  await expect(overview.locator('[data-health-card="total"] [data-slot="card-content"]')).toHaveText('0')
  await expect(overview).not.toContainText('T022 visible metadata')
})

// The foreign database exists before the removable note, so no legitimate clone has its identity.
test('native Overview does not restore a removed row when blocked registered reads complete late', async ({ health }) => {
  await registeredFixture(health)
  const note = await health.page.evaluate(() => window.jiwei.notes.create({ title: 'T022 late removal sentinel' }))
  const vault = (await health.page.evaluate(() => window.jiwei.vaults.list())).find((v) => v.active)!
  const key = JSON.stringify([vault.id, 'note', note.id])
  await health.page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
  await health.page.getByTestId('settings-dialog').locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
  const overview = health.page.getByTestId('health-overview')
  await overview.getByLabel('搜索来源名称', { exact: true }).fill('T022 late removal sentinel')
  await overview.getByLabel('查看范围', { exact: true }).selectOption('all-accessible')
  await expect(overview.locator('[data-source-key]')).toHaveCount(1)
  await expect(overview.locator('[data-source-key]')).toHaveAttribute('data-source-key', key)
  const readers = () =>
    health.app.evaluate(({ app }) => app.getAppMetrics().filter((process) => process.name === 'jiwei-health-reader').length)
  await expect.poll(readers).toBe(0)
  await health.app.evaluate(({ app }) => {
    const { createRequire } = process.getBuiltinModule('module'),
      path = process.getBuiltinModule('path')
    const Database = createRequire(path.join(app.getAppPath(), 'package.json'))('better-sqlite3')
    const lock = new Database(path.join(app.getPath('userData'), 'registered-clone', 'jiwei.db'))
    lock.pragma('journal_mode=DELETE')
    lock.exec('BEGIN EXCLUSIVE')
    ;(globalThis as unknown as { healthOverviewLock: typeof lock }).healthOverviewLock = lock
  })
  try {
    await overview.getByRole('button', { name: '刷新', exact: true }).click()
    // This is an actual Electron utility reader blocked on SQLite, not an intercepted bridge promise.
    await expect.poll(readers).toBeGreaterThan(0)
    await health.page.evaluate((id) => window.jiwei.notes.trash(id), note.id)
    await expect(overview).not.toContainText('T022 late removal sentinel')
    await health.page.evaluate((key) => {
      const state = {
        returned: false,
        observer: new MutationObserver(() => {
          if ([...document.querySelectorAll('[data-source-key]')].some((row) => row.getAttribute('data-source-key') === key))
            state.returned = true
        })
      }
      state.observer.observe(document.body, { childList: true, subtree: true })
      ;(window as unknown as { overviewRemovalWatch: typeof state }).overviewRemovalWatch = state
    }, key)
  } finally {
    await health.app.evaluate(() => {
      const state = globalThis as unknown as { healthOverviewLock?: { exec(sql: string): void; close(): void } }
      state.healthOverviewLock?.exec('ROLLBACK')
      state.healthOverviewLock?.close()
      delete state.healthOverviewLock
    })
  }
  await expect.poll(readers).toBe(0)
  // Revocation deliberately clears transient scope/search as well as cached rows.
  await expect(overview.getByLabel('查看范围', { exact: true })).toHaveValue('current')
  await expect(overview.getByLabel('搜索来源名称', { exact: true })).toHaveValue('')
  // Re-entering all-accessible performs fresh real reads after the blocked generation has exited.
  await overview.getByLabel('搜索来源名称', { exact: true }).fill('T022 late removal sentinel')
  await overview.getByLabel('查看范围', { exact: true }).selectOption('all-accessible')
  await expect(
    overview
      .locator('[data-testid="health-vault-summary"][data-vault-id="registered-clone"]')
      .locator('[data-health-card="total"] [data-slot="card-content"]')
  ).toHaveText('0')
  await expect(
    overview
      .locator(`[data-testid="health-vault-summary"][data-vault-id="${vault.id}"]`)
      .locator('[data-health-card="total"] [data-slot="card-content"]')
  ).toHaveText('0')
  await expect.poll(readers).toBe(0)
  await expect(overview.locator('[data-source-key]')).toHaveCount(0)
  expect(
    await health.page.evaluate(() => {
      const state = window as unknown as { overviewRemovalWatch: { returned: boolean; observer: MutationObserver } }
      state.overviewRemovalWatch.observer.disconnect()
      return state.overviewRemovalWatch.returned
    })
  ).toBe(false)
  const result = await health.page.evaluate(() =>
    window.jiwei.knowledgeHealth.listSources({ scope: { type: 'all-accessible' }, filters: { search: 'T022 late removal sentinel' } })
  )
  expect(result).toMatchObject({ ok: true, data: { items: [], total: { state: 'unknown', reasonCode: 'INCOMPLETE_VAULTS' } } })
  await expect.poll(readers).toBe(0)
})
