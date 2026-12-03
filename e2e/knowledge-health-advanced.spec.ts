import { build } from 'esbuild'
import { join } from 'node:path'
import { test, expect } from './fixtures/knowledgeHealthApp'
import {
  installZeroProviderFence,
  readZeroProviderFence,
  openHealthTab,
  pushStableHealthNote,
  healthCornellState
} from './fixtures/knowledgeHealthZeroProvider'
import { checkHealthIncrementalAccessibility } from './fixtures/knowledgeHealthIncrementalAccessibility'
import type {
  prepareGraphEvidence,
  inspectGraphEvidence,
  prepareRetainedGapEvidence,
  inspectGapEvidence
} from './fixtures/knowledgeHealthAdvancedEvidence'

// Q8 native user paths, with generated originals and no real provider calls.
// These tests are not model/relationship truth or human-quality acceptance.
test('Q8 F40: the existing graph projects 100/300 authorized nodes, opens the exact native unit and retires denied metadata', async ({
  health
}, info) => {
  test.setTimeout(240_000)
  const pageErrors: string[] = [],
    recordPageError = (error: Error) => pageErrors.push(error.message)
  health.page.on('pageerror', recordPageError)
  await expect(health.page).toHaveTitle('积微')
  await installZeroProviderFence(health.app)
  const helper = join(health.directory, 'advanced-evidence.cjs')
  await build({
    entryPoints: ['e2e/fixtures/knowledgeHealthAdvancedEvidence.ts'],
    outfile: helper,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@shared': join(process.cwd(), 'src/shared') },
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(join(process.cwd(), 'package.json'))});` }
  })
  const center = await health.page.evaluate(() => window.jiwei.notes.create({ title: 'Q8 actual graph center' })),
    state = healthCornellState('q8-actual-graph-block', 'ORIGINAL_DRAFT_FACT GRAPH_NATIVE_ORIGINAL a source epoch is not semantic quality.')
  await pushStableHealthNote(health.page, center.id, state, {
    blockId: 'q8-actual-graph-block',
    text: 'ORIGINAL_DRAFT_FACT GRAPH_NATIVE_ORIGINAL a source epoch is not semantic quality.'
  })
  await expect
    .poll(
      async () =>
        health.page.evaluate(async (id) => {
          const vaultId = (await window.jiwei.vaults.list()).find((vault) => vault.active)?.id
          if (!vaultId) return null
          const result = await window.jiwei.knowledgeHealth.sourceDetail({ ref: { vaultId, entityType: 'note', entityId: id } })
          return result.ok ? result.data.status : result.error.code
        }, center.id),
      { timeout: 30_000 }
    )
    .toBe('ready')
  const otherIds = await health.page.evaluate(async () => {
      const result: string[] = []
      for (let i = 0; i < 310; i++)
        result.push((await window.jiwei.notes.create({ title: `Q8 graph local node ${String(i).padStart(3, '0')}` })).id)
      return result
    }),
    excluded = await health.page.evaluate(() => window.jiwei.notes.create({ title: 'Q8_EXCLUDED_GRAPH_TITLE_SENTINEL' }))
  await health.page.evaluate((id) => window.jiwei.notes.update(id, { aiExcluded: true }), excluded.id)
  const prepared = (await health.app.evaluate(
    ({ app }, input) => {
      const fs = process.getBuiltinModule('node:fs'),
        path = process.getBuiltinModule('node:path'),
        config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8')),
        vault = config.vaults.find((v: { id: string; path: string }) => v.path === config.dataDir),
        dbPath = path.join(config.dataDir, 'jiwei.db'),
        fixture = process.getBuiltinModule('node:module').createRequire(input.helper)(input.helper)
      return {
        dbPath,
        vaultId: vault.id,
        ...fixture.prepareGraphEvidence(dbPath, vault.id, input.centerId, input.otherIds, input.excludedId)
      }
    },
    { helper, centerId: center.id, otherIds, excludedId: excluded.id }
  )) as ReturnType<typeof prepareGraphEvidence> & { dbPath: string; vaultId: string }
  const inspect = () =>
      health.app.evaluate(
        (_electron, input) =>
          process
            .getBuiltinModule('node:module')
            .createRequire(input.helper)(input.helper)
            .inspectGraphEvidence(input.dbPath, input.centerId),
        { helper, dbPath: prepared.dbPath, centerId: center.id }
      ) as Promise<ReturnType<typeof inspectGraphEvidence>>,
    ref = { vaultId: prepared.vaultId, entityType: 'note' as const, entityId: center.id },
    open = async () => {
      await health.page.keyboard.press('ControlOrMeta+6')
      await expect(health.page.getByRole('heading', { name: '知识结构', exact: true })).toBeVisible()
      await health.page.getByTestId('graph-quality-toggle').click()
      await expect(health.page.getByTestId('quality-graph-controls')).toBeVisible()
    },
    selectCenter = async () => {
      await health.page.getByRole('textbox', { name: '查找笔记', exact: true }).fill(center.title)
      await health.page.getByRole('option', { name: center.title, exact: true }).click()
      await expect(health.page.getByTestId('quality-node')).toBeVisible()
    }
  await open()
  await expect(health.page.getByTestId('graph-count')).toContainText('100 篇笔记')
  await expect(health.page.getByTestId('quality-graph-controls')).toContainText('局部投影')
  await expect(health.page.getByTestId('quality-graph-controls')).toContainText('非完整图谱')
  await health.page.locator('#quality-graph-limit').selectOption('300')
  await expect(health.page.getByTestId('graph-count')).toContainText('300 篇笔记')
  const larger = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.readGraphQuality(input), {
    vaultId: prepared.vaultId,
    focus: ref,
    nodeLimit: 300
  })
  expect(larger).toMatchObject({
    ok: true,
    data: { nodeLimit: 300, state: 'partial', reasonCodes: expect.arrayContaining(['GRAPH_NODE_LIMIT']) }
  })
  if (!larger.ok) throw new Error(larger.error.code)
  expect(larger.data.graph.nodes).toHaveLength(300)
  const centerMetadata = larger.data.nodes.find((node) => node.ref.entityId === center.id)
  expect(centerMetadata).toMatchObject({
    versionState: 'epoch_current',
    activeRevisionId: expect.any(String)
  })
  expect(JSON.stringify(larger.data)).not.toMatch(/Q8_EXCLUDED_GRAPH_TITLE_SENTINEL|GRAPH_NATIVE_ORIGINAL/)
  expect(larger.data.graph.nodes.every((n) => n.excerpt === '')).toBe(true)
  expect(larger.data.graph.edges.every((e) => e.reason === null)).toBe(true)
  expect(larger.data.nodes.some((n) => n.learning.state === 'unknown' && n.learning.value === null)).toBe(true)
  expect(
    await health.page.evaluate((input) => window.jiwei.knowledgeHealth.readGraphQuality(input), {
      vaultId: prepared.vaultId,
      nodeLimit: 301
    })
  ).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
  await health.page.getByRole('tab', { name: '关系列表', exact: true }).click()
  await expect(health.page.getByTestId('graph-list').locator('tbody tr').first()).toBeVisible()
  await selectCenter()
  await expect(health.page.getByTestId('quality-node')).toContainText('不证明事实支持或冲突')
  await expect(health.page.getByTestId('quality-node')).toContainText('源版本一致；不代表质量通过')
  for (const layer of ['来源', '引用', '冲突记录', '版本', '待确认', '学习状态']) {
    const control = health.page.getByTestId('quality-graph-controls').getByRole('button', { name: layer, exact: true })
    await control.click()
    await expect(control).toHaveAttribute('aria-pressed', 'false')
    await control.click()
    await expect(control).toHaveAttribute('aria-pressed', 'true')
  }
  await selectCenter()
  const nodePanel = health.page.getByTestId('quality-node'),
    versionId = centerMetadata!.activeRevisionId!,
    versionButton = nodePanel.getByRole('button', { name: '查看索引版本', exact: true }),
    versionDetails = nodePanel.locator('details').filter({ has: health.page.locator('code').filter({ hasText: versionId }) }),
    versionSummary = versionDetails.locator(':scope > summary')
  await expect(versionButton).toBeVisible()
  expect(await nodePanel.ariaSnapshot()).not.toContain(versionId)
  await versionSummary.click()
  await expect(versionDetails.locator('code')).toBeVisible()
  await expect(versionDetails.locator('code')).toHaveText(versionId)
  await versionSummary.click()
  if (process.env.SHOTS_DIR) await nodePanel.screenshot({ path: join(process.env.SHOTS_DIR, 'f40-index-version.png') })
  await versionButton.click()
  await expect(health.page.getByTestId('governance-revision-viewer')).toContainText('GRAPH_NATIVE_ORIGINAL')
  await health.page.keyboard.press('Escape')
  await expect(health.page.getByTestId('settings-dialog')).toHaveCount(0)

  const recordedUnit = `[data-governance-target-id="${prepared.revision.anchor.unitId}"]`
  const edge = health.page
    .getByTestId('quality-node')
    .getByTestId('governance-edge')
    .filter({ has: health.page.locator(recordedUnit) })
    .first()
  await expect(edge).toBeVisible()
  const edgeDetails = edge.locator(':scope > details')
  await edgeDetails.locator(':scope > summary').click()
  await expect(edgeDetails).toHaveAttribute('open', '')
  await checkHealthIncrementalAccessibility({
    app: health.app,
    page: health.page,
    info,
    name: 'graph-quality-node-native-minimum',
    surface: health.page.getByTestId('quality-node'),
    workspaceWidth: null
  })
  const target = edge.locator(recordedUnit).first()
  await expect(target).toBeVisible()
  await target.click()
  await expect(health.page.getByTestId('knowledge-health-center').getByRole('radio', { name: '简洁', exact: true })).toBeChecked()
  const viewer = health.page.getByTestId('governance-revision-viewer')
  await expect(viewer).toBeVisible()
  await expect(viewer).toContainText('GRAPH_NATIVE_ORIGINAL')
  const locate = viewer.getByRole('button', { name: '定位已记录的单元', exact: true })
  await expect(locate).toBeEnabled()
  await locate.click()
  await expect(viewer.locator('[data-preview-row][aria-current="true"]')).toContainText('GRAPH_NATIVE_ORIGINAL')
  await health.page.keyboard.press('Escape')
  await expect(health.page.getByTestId('settings-dialog')).toHaveCount(0)
  const beforeRestart = await readZeroProviderFence(health.app)
  expect(beforeRestart).toEqual({ outboundDenied: 0, loopbackRequests: 0 })
  await health.restart()
  health.page.on('pageerror', recordPageError)
  await installZeroProviderFence(health.app)
  await open()
  await expect(health.page.getByTestId('graph-count')).toContainText('100 篇笔记')
  await selectCenter()
  await health.page.getByTestId('quality-node').getByRole('button', { name: '以此为中心', exact: true }).click()
  await expect(health.page.getByTestId('graph-focus')).toContainText(center.title)
  await health.page.evaluate((id) => window.jiwei.notes.update(id, { aiExcluded: true }), center.id)
  const denied = health.page.getByTestId('quality-graph-state')
  await expect(denied.getByRole('alert')).toContainText('当前权限无法查看此处的图谱。')
  expect(await denied.ariaSnapshot()).not.toContain('RESTRICTED')
  if (process.env.SHOTS_DIR) await denied.screenshot({ path: join(process.env.SHOTS_DIR, 'f40-access-restricted.png') })
  await denied.locator('summary').click()
  await expect(denied.locator('code')).toHaveText('RESTRICTED')
  await expect(health.page.getByTestId('quality-node')).toHaveCount(0)
  await expect(health.page.getByTestId('graph-count')).toHaveCount(0)
  await expect(health.page.locator('body')).not.toContainText('GRAPH_NATIVE_ORIGINAL')
  expect(
    await health.page.evaluate((input) => window.jiwei.knowledgeHealth.readGraphQuality(input), { vaultId: prepared.vaultId, focus: ref })
  ).toMatchObject({ ok: false, error: { code: 'RESTRICTED' } })
  await expect.poll(async () => (await inspect()).derivedBodyCount).toBe(0)
  const retired = await inspect(),
    network = await readZeroProviderFence(health.app)
  expect(retired.originalHash).toBe(prepared.originalHash)
  expect(retired.linkHash).toBe(prepared.linkHash)
  expect(retired.modelAttempts).toBe(0)
  expect(retired.changesAfter).toEqual(retired.changesBefore)
  expect(network).toEqual({ outboundDenied: 0, loopbackRequests: 0 })
  await health.page.evaluate(() => window.jiwei.settings.set({ language: 'en' }))
  await expect(denied.getByRole('alert')).toContainText('Your current access does not allow you to view this part of the graph.')
  await expect(health.page.locator('vite-error-overlay')).toHaveCount(0)
  expect(pageErrors).toEqual([])
  await info.attach('q8-local-graph-native-engineering', {
    body: JSON.stringify({
      kind: 'controlled-native-local-graph',
      realProviderCalled: false,
      qualityAccepted: false,
      humanAccepted: false,
      modelCalls: 0,
      beforeRestart,
      network,
      baseline: { originalHash: prepared.originalHash, linkHash: prepared.linkHash },
      projection: { nodes: larger.data.graph.nodes.length, reasonCodes: larger.data.reasonCodes },
      retired
    }),
    contentType: 'application/json'
  })
})

test('Q8 F39: retained real retrievals become explicit candidates and lifecycle changes retire their question projections', async ({
  health
}, info) => {
  test.setTimeout(240_000)
  await installZeroProviderFence(health.app)
  const helper = join(health.directory, 'gap-evidence.cjs')
  await build({
    entryPoints: ['e2e/fixtures/knowledgeHealthAdvancedEvidence.ts'],
    outfile: helper,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@shared': join(process.cwd(), 'src/shared') },
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(join(process.cwd(), 'package.json'))});` }
  })
  const noteIds: string[] = []
  for (let i = 0; i < 3; i++) {
    const note = await health.page.evaluate((title) => window.jiwei.notes.create({ title }), `Q8 actual retrieval original ${i}`)
    noteIds.push(note.id)
    const state = healthCornellState(`q8-garden-${i}`, '原件仅说明花园浇水和土壤；不包含采购记录。')
    await pushStableHealthNote(health.page, note.id, state, {
      blockId: `q8-garden-${i}`,
      text: '原件仅说明花园浇水和土壤；不包含采购记录。'
    })
  }
  // Note derivation can finish before its lexical publication commits. Each
  // fixture retrieval needs a stable read across the worker round trip.
  await expect
    .poll(
      () =>
        health.page.evaluate(async (idList) => {
          const registry = await window.jiwei.vaults.list(),
            vaultId = registry.find((vault) => vault.active)!.id,
            sources = await Promise.all(
              idList.map((entityId) => window.jiwei.knowledgeHealth.sourceDetail({ ref: { vaultId, entityType: 'note', entityId } }))
            ),
            jobs = await window.jiwei.jobs.list()
          return {
            ready: sources.filter((source) => source.ok && source.data.status === 'ready').length,
            pending: jobs.filter((job) => job.kind === 'ingest.project' && (job.status === 'queued' || job.status === 'running')).length
          }
        }, noteIds),
      { timeout: 30_000 }
    )
    .toEqual({ ready: noteIds.length, pending: 0 })
  const prepared = (await health.app.evaluate(
    async ({ app }, input) => {
      const fs = process.getBuiltinModule('node:fs'),
        path = process.getBuiltinModule('node:path'),
        config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8')),
        vault = config.vaults.find((v: { id: string; path: string }) => v.path === config.dataDir),
        fixture = process.getBuiltinModule('node:module').createRequire(input.helper)(input.helper)
      return {
        dbPath: path.join(config.dataDir, 'jiwei.db'),
        vaultId: vault.id,
        ...(await fixture.prepareRetainedGapEvidence(vault.id, input.noteIds))
      }
    },
    { helper, noteIds }
  )) as ReturnType<typeof prepareRetainedGapEvidence> extends Promise<infer Value> ? Value & { dbPath: string; vaultId: string } : never
  expect(prepared.runs).toHaveLength(3)
  expect(prepared.modelAttempts).toBe(0)
  const runIds = prepared.runs.map((run) => run.runId),
    read = () => health.page.evaluate((vaultId) => window.jiwei.knowledgeHealth.readKnowledgeGaps({ vaultId }), prepared.vaultId),
    inspect = () =>
      health.app.evaluate(
        (_electron, input) =>
          process.getBuiltinModule('node:module').createRequire(input.helper)(input.helper).inspectGapEvidence(input.dbPath, input.runIds),
        { helper, dbPath: prepared.dbPath, runIds }
      ) as Promise<ReturnType<typeof inspectGapEvidence>>,
    open = async () => {
      await openHealthTab(health.page, '检索调试')
      await health.page.getByTestId('knowledge-gaps-open').click()
      await expect(health.page.getByTestId('knowledge-gaps-workspace')).toBeVisible()
    },
    questionRetired = async (question: string) => {
      // Fresh authorization may retire the complete workspace. Its absence is
      // valid, but no visible text or retained control value may keep the body.
      await expect(health.page.locator('body')).not.toContainText(question)
      await expect
        .poll(() =>
          health.page
            .locator('input,textarea')
            .evaluateAll((fields, text) => fields.some((field) => (field as HTMLInputElement).value.includes(text)), question)
        )
        .toBe(false)
    }
  const baseline = await inspect()
  expect(baseline.modelAttempts).toBe(0)
  expect(baseline.retainedRunPayloads).toBeGreaterThan(0)
  expect(await read()).toMatchObject({ ok: true, data: { items: { items: [] }, modelCalls: 0, retrievalCalls: 0 } })
  await open()
  await expect(health.page.getByTestId('knowledge-gaps-workspace')).toContainText('不证明知识缺失')
  for (const run of prepared.runs)
    await health.page.getByTestId('knowledge-gap-run').filter({ hasText: run.question }).getByRole('checkbox').check()
  await health.page.getByTestId('knowledge-gaps-collect').click()
  await expect
    .poll(async () => {
      const result = await read()
      return result.ok ? result.data.items.items.filter((item) => item.availability === 'available').length : -1
    })
    .toBe(3)
  const collected = await read()
  if (!collected.ok) throw new Error(collected.error.code)
  const ids = prepared.runs.map((run) => {
    const candidate = collected.data.items.items.find((item) => item.question === run.question)
    if (!candidate) throw new Error('ACTUAL_CANDIDATE_REQUIRED')
    return candidate.id
  })
  expect(
    collected.data.items.items.every(
      (item) =>
        item.assertion === 'unverified_candidate' &&
        item.observations.every((observation) => observation.fieldCoverage.state === 'unknown' && observation.fieldCoverage.value === null)
    )
  ).toBe(true)
  await checkHealthIncrementalAccessibility({
    app: health.app,
    page: health.page,
    info,
    name: 'knowledge-gaps',
    surface: health.page.getByTestId('knowledge-gaps-workspace')
  })
  const candidate = health.page.locator(`[data-gap-id="${ids[0]}"]`)
  await expect(candidate).toContainText('未证实候选')
  const collection = health.page.getByTestId('knowledge-gaps-collection'),
    center = health.page.getByTestId('knowledge-health-center')
  await expect(collection).toContainText(prepared.runs[0].question)
  expect(await collection.ariaSnapshot()).not.toContain(runIds[0])
  expect(await candidate.ariaSnapshot()).not.toContain(runIds[0])
  await center.getByRole('radio', { name: '专业', exact: true }).click()
  const details = candidate.locator('details').filter({ hasText: runIds[0] }),
    observationCount = collected.data.items.items
      .find((item) => item.id === ids[0])!
      .observations.filter((observation) => observation.runId === runIds[0]).length
  expect(observationCount).toBeGreaterThan(0)
  await expect(details).toHaveCount(observationCount)
  expect(await candidate.ariaSnapshot()).not.toContain(runIds[0])
  await details.first().locator('summary').click()
  expect(await candidate.ariaSnapshot()).toContain(runIds[0])
  await center.getByRole('radio', { name: '简洁', exact: true }).click()
  await candidate.locator('[data-gap-status="resolved"]').click()
  await expect(health.page.getByTestId('knowledge-gap-preview')).toContainText(prepared.runs[0].question)
  expect(await read()).toMatchObject({
    ok: true,
    data: { items: { items: expect.arrayContaining([expect.objectContaining({ id: ids[0], version: 0, status: 'unreviewed' })]) } }
  })
  await health.page.getByTestId('knowledge-gap-confirm').click()
  await expect(health.page.getByTestId('knowledge-gap-receipt')).toBeVisible()
  await expect
    .poll(async () => {
      const result = await read()
      return result.ok ? result.data.items.items.find((item) => item.id === ids[0])?.version : -1
    })
    .toBe(1)
  const beforeRestart = await readZeroProviderFence(health.app)
  expect(beforeRestart).toEqual({ outboundDenied: 0, loopbackRequests: 0 })
  await health.restart()
  await installZeroProviderFence(health.app)
  await open()
  await expect(health.page.locator(`[data-gap-id="${ids[0]}"]`)).toContainText('材料已补充')
  expect(await read()).toMatchObject({
    ok: true,
    data: { items: { items: expect.arrayContaining([expect.objectContaining({ id: ids[0], version: 1, status: 'resolved' })]) } }
  })
  await health.page.evaluate((id) => window.jiwei.notes.update(id, { aiExcluded: true }), noteIds[1])
  await expect
    .poll(async () => {
      const result = await read()
      return result.ok ? result.data.items.items.find((item) => item.id === ids[1])?.question : 'ERROR'
    })
    .toBeNull()
  await questionRetired(prepared.runs[1].question)
  await health.page.evaluate((id) => window.jiwei.chat.remove(id), prepared.runs[2].conversationId)
  await expect
    .poll(async () => {
      const result = await read()
      return result.ok ? result.data.items.items.find((item) => item.id === ids[2])?.question : 'ERROR'
    })
    .toBeNull()
  await questionRetired(prepared.runs[2].question)
  // Re-enter the actual tab after the retired owner before using its controls.
  await openHealthTab(health.page, '检索调试')
  await expect(health.page.getByTestId('health-retrieval-tab')).toBeVisible()
  await health.page.getByTestId('trace-retention-open').click()
  const retention = health.page.getByTestId('trace-retention-settings'),
    policy = retention.getByTestId('trace-retention-policy')
  await expect(policy).toHaveAttribute('data-enabled', 'true')
  await retention.getByTestId('trace-retention-prepare').click()
  await expect(retention.getByTestId('trace-retention-confirmation')).toBeVisible()
  await checkHealthIncrementalAccessibility({ app: health.app, page: health.page, info, name: 'trace-retention', surface: retention })
  await retention.getByTestId('trace-retention-confirm').click()
  await expect(policy).toHaveAttribute('data-enabled', 'false')
  await expect.poll(async () => (await inspect()).retainedRunPayloads).toBe(0)
  const retired = await read()
  if (!retired.ok) throw new Error(retired.error.code)
  expect(
    retired.data.items.items.every(
      (item) => item.question === null && item.observations.length === 0 && item.observedRuns.state === 'unknown'
    )
  ).toBe(true)
  for (const run of prepared.runs) await questionRetired(run.question)
  await retention.getByTestId('trace-retention-prepare').click()
  await retention.getByTestId('trace-retention-confirm').click()
  await expect(policy).toHaveAttribute('data-enabled', 'true')
  const recollected = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.collectKnowledgeGaps(input), {
    vaultId: prepared.vaultId,
    runIds
  })
  expect(recollected).toMatchObject({ ok: true, data: { createdIds: [], modelCalls: 0, retrievalCalls: 0 } })
  const after = await inspect(),
    network = await readZeroProviderFence(health.app)
  expect(after.retainedRunPayloads).toBe(0)
  expect(after.modelAttempts).toBe(0)
  expect(after.changesAfter).toEqual(after.changesBefore)
  expect(network).toEqual({ outboundDenied: 0, loopbackRequests: 0 })
  await info.attach('q8-retained-gaps-native-engineering', {
    body: JSON.stringify({
      kind: 'controlled-native-retained-query-candidates',
      realProviderCalled: false,
      qualityAccepted: false,
      humanAccepted: false,
      modelCalls: 0,
      beforeRestart,
      network,
      runIds,
      gapIds: ids,
      baseline,
      after
    }),
    contentType: 'application/json'
  })
})
