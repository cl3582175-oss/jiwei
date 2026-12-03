import { build } from 'esbuild'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { v7 as uuidv7 } from 'uuid'
import type { ElectronApplication } from '@playwright/test'
import { test, expect, closeHealthApplication } from './fixtures/knowledgeHealthApp'
import {
  installZeroProviderFence,
  readZeroProviderFence,
  openHealthTab,
  pushStableHealthNote,
  healthCornellState
} from './fixtures/knowledgeHealthZeroProvider'
import type {
  prepareDuplicateEvidence,
  prepareTrendEvidence,
  inspectDuplicateEvidence,
  prepareMultimodalEvidence,
  prepareStrategyEvidence,
  inspectStrategyEvidence,
  prepareUnsearchedCoverageTrace,
  prepareExperimentSubset,
  inspectExperimentEvidence
} from './fixtures/knowledgeHealthEnhancementsEvidence'
import type { DuplicateDraftSnapshot } from '../src/shared/knowledgeDuplicateDraft'
import type { DuplicateMembersPage } from '../src/shared/knowledgeDuplicates'
import { retainedTraceScenario, readRetainedTraceTransport, type TraceScenarioPage } from './fixtures/retainedTraceScenario'
import { navTo } from './fixtures/nav'
import { launchRagApp } from './fixtures/ragApp'
import type { DatasetCaseDraft, HealthResult } from '../src/shared/knowledgeHealth'
import { checkHealthIncrementalAccessibility } from './fixtures/knowledgeHealthIncrementalAccessibility'
import { skipWithoutLlamaRuntime } from './fixtures/externalResources'
import { exportHealthSafeSummary } from './fixtures/knowledgeHealthDiagnosticExport'

function duplicateMemberLocation({ unit }: DuplicateMembersPage['members'][number]) {
  return `${unit.sourceTitle} · 第 ${unit.ordinal + 1} 个单元`
}

// Q7 engineering user paths. Actual providers and semantic-quality acceptance
// remain separate. Every generated original belongs to this disposable vault.
test('Q7 F38: actual duplicate/near-source UI preserves versions and references over review, undo, restart and revocation', async ({
  health
}, info) => {
  test.setTimeout(180_000)
  await installZeroProviderFence(health.app)
  const helper = join(health.directory, 'enhancements-evidence.cjs')
  await build({
    entryPoints: ['e2e/fixtures/knowledgeHealthEnhancementsEvidence.ts'],
    outfile: helper,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@shared': join(process.cwd(), 'src/shared') },
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(join(process.cwd(), 'package.json'))});` }
  })
  const original =
      'ORIGINAL_DRAFT_FACT A durable knowledge review preserves every original, source revision and reference under the human recorded conditions.',
    bodies = [original, original, original + '!', 'ORIGINAL_DRAFT_FACT Completely unrelated gardening instructions.'],
    noteIds: string[] = []
  for (const [index, body] of bodies.entries()) {
    const note = await health.page.evaluate((title) => window.jiwei.notes.create({ title }), `Q7 duplicate original ${index + 1}`)
    noteIds.push(note.id)
    const state = healthCornellState(`q7-duplicate-block-${index}`, body)
    await pushStableHealthNote(health.page, note.id, state, { blockId: `q7-duplicate-block-${index}`, text: body })
  }
  const prepared = (await health.app.evaluate(
    ({ app }, input) => {
      const fs = process.getBuiltinModule('node:fs'),
        path = process.getBuiltinModule('node:path'),
        config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8')),
        vault = config.vaults.find((v: { id: string; path: string }) => v.path === config.dataDir),
        dbPath = path.join(config.dataDir, 'jiwei.db'),
        fixture = process.getBuiltinModule('node:module').createRequire(input.helper)(input.helper)
      return { dbPath, vaultId: vault.id, items: fixture.prepareDuplicateEvidence(dbPath, vault.id, input.noteIds) }
    },
    { helper, noteIds }
  )) as { dbPath: string; vaultId: string; items: ReturnType<typeof prepareDuplicateEvidence> }
  const inspect = () =>
      health.app.evaluate(
        (_electron, input) =>
          process
            .getBuiltinModule('node:module')
            .createRequire(input.helper)(input.helper)
            .inspectDuplicateEvidence(input.dbPath, input.noteIds),
        { helper, dbPath: prepared.dbPath, noteIds }
      ) as Promise<ReturnType<typeof inspectDuplicateEvidence>>,
    readGroups = () => health.page.evaluate((vaultId) => window.jiwei.knowledgeHealth.readDuplicateGroups({ vaultId }), prepared.vaultId),
    open = async () => {
      await openHealthTab(health.page, '知识治理')
      await health.page.getByTestId('duplicate-workspace-open').click()
      await expect(health.page.getByTestId('duplicate-groups')).toBeVisible()
    },
    select = async (index: number) => {
      const panel = health.page.getByTestId('duplicate-groups'),
        item = prepared.items[index]
      await panel.getByLabel('Duplicate source', { exact: true }).selectOption(JSON.stringify([prepared.vaultId, 'note', noteIds[index]]))
      const revisions = panel.getByLabel('Duplicate revision', { exact: true })
      const choice = revisions.locator(`option[value="${item.revisionId}"]`)
      await expect(choice).toContainText(/自动版本|人工修订/)
      await expect(choice).not.toContainText(item.revisionId)
      await revisions.selectOption(item.revisionId)
      let cursor: string | undefined
      for (;;) {
        const units = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.readDuplicateUnits(input), {
          vaultId: prepared.vaultId,
          ref: prepared.items[index].ref,
          revisionId: prepared.items[index].revisionId,
          pageSize: 10,
          ...(cursor ? { cursor } : {})
        })
        if (!units.ok) throw new Error(units.error.code)
        for (const empty of units.data.items.filter((unit) => unit.textLength === 0))
          await expect(panel.getByRole('checkbox', { name: `Select unit ${empty.ordinal + 1}`, exact: true })).toBeDisabled()
        const actual = units.data.items.find((unit) => unit.kind === 'paragraph' && unit.preview.includes('ORIGINAL_DRAFT_FACT'))
        if (actual) {
          await panel.getByRole('checkbox', { name: `Select unit ${actual.ordinal + 1}`, exact: true }).check()
          break
        }
        if (!units.data.page.nextCursor) throw new Error('ACTUAL_COMPARABLE_PARAGRAPH_REQUIRED')
        cursor = units.data.page.nextCursor
        await panel.getByRole('button', { name: 'Next duplicate units', exact: true }).click()
      }
    }
  const baseline = await inspect()
  expect(baseline.connectionReadOnly).toBe(true)
  expect(baseline.groups).toEqual([])
  expect(baseline.modelAttempts).toBe(0)
  await open()
  await select(0)
  await select(1)
  await health.page.getByTestId('duplicate-create-preview').click()
  await expect(health.page.getByTestId('duplicate-preview')).toContainText('文字相同')
  await expect(health.page.getByTestId('duplicate-preview')).not.toContainText('exact-bytes-v1')
  expect((await inspect()).groups).toEqual([])
  await health.page.getByTestId('duplicate-confirm').click()
  await expect
    .poll(async () => {
      const result = await readGroups()
      return result.ok ? result.data.items.length : -1
    })
    .toBe(1)
  await select(0)
  await select(2)
  await health.page.getByTestId('duplicate-create-preview').click()
  await expect(health.page.getByTestId('duplicate-preview')).toContainText('文字近似')
  await expect(health.page.getByTestId('duplicate-preview')).not.toContainText('character-trigrams-v1')
  await health.page.getByTestId('duplicate-confirm').click()
  await expect
    .poll(async () => {
      const result = await readGroups()
      return result.ok ? result.data.items.length : -1
    })
    .toBe(2)
  const listed = await readGroups()
  if (!listed.ok) throw new Error(listed.error.code)
  const group = listed.data.items.find((g) => g.kind === 'exact')!
  expect(group.memberCount).toBe(2)
  expect(group.algorithm?.method).toBe('exact-bytes-v1')
  expect(listed.data.items.find((g) => g.kind === 'near')?.algorithm?.method).toBe('character-trigrams-v1')
  const openExactGroup = () =>
    health.page
      .getByTestId('duplicate-group')
      .filter({ hasText: '文字相同' })
      .getByRole('button', { name: /^展开分组/ })
      .click()
  await openExactGroup()
  const members = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.readDuplicateGroupMembers(input), {
    vaultId: prepared.vaultId,
    groupId: group.groupId
  })
  if (!members.ok) throw new Error(members.error.code)
  const form = health.page.getByTestId('duplicate-review-form'),
    [first, second] = members.data.members,
    firstLocation = duplicateMemberLocation(first),
    secondLocation = duplicateMemberLocation(second)
  const center = health.page.getByTestId('knowledge-health-center'),
    viewer = center.getByTestId('governance-revision-viewer'),
    exactRevision = first.unit.selection.revisionId
  await form.locator('article').filter({ hasText: firstLocation }).getByRole('button', { name: '查看此版本原文', exact: true }).click()
  await expect(viewer).toContainText(first.unit.sourceTitle)
  await expect(viewer).toContainText(original)
  expect(await viewer.ariaSnapshot()).not.toContain(exactRevision)
  await center.getByRole('radio', { name: '专业', exact: true }).click()
  const identity = viewer.locator('details').filter({ hasText: exactRevision })
  await expect(identity).toHaveCount(1)
  expect(await viewer.ariaSnapshot()).not.toContain(exactRevision)
  await identity.locator('summary').click()
  expect(await viewer.ariaSnapshot()).toContain(exactRevision)
  await center.getByRole('radio', { name: '简洁', exact: true }).click()
  await viewer.getByRole('button', { name: '返回谱系', exact: true }).click()
  await form.getByLabel('Duplicate decision', { exact: true }).selectOption('duplicate')
  await form.getByLabel('Duplicate review note', { exact: true }).fill('Human review: Country A warranty only; preserve all references.')
  await form.getByLabel(`角色 · ${firstLocation}`, { exact: true }).selectOption('template')
  await form.getByLabel(`角色 · ${secondLocation}`, { exact: true }).selectOption('copy')
  await form.getByLabel(`版本标记（未知则留空） · ${firstLocation}`, { exact: true }).fill('v3 human annotation')
  await form.getByLabel(`适用条件（未知则留空） · ${firstLocation}`, { exact: true }).fill('Country A warranty only')
  await form.locator('input[name="preferred-duplicate-member"]').nth(1).check()
  await checkHealthIncrementalAccessibility({
    app: health.app,
    page: health.page,
    info,
    name: 'q7-duplicate-review',
    surface: health.page.getByTestId('duplicate-groups')
  })
  await form.getByTestId('duplicate-review-preview').click()
  expect(await readGroups()).toMatchObject({
    ok: true,
    data: { items: expect.arrayContaining([expect.objectContaining({ groupId: group.groupId, version: 0 })]) }
  })
  await expect(health.page.getByTestId('duplicate-preview')).toContainText('Country A warranty only')
  await expect(health.page.getByTestId('duplicate-preview')).toContainText(`优先来源: ${firstLocation}`)
  await expect(health.page.getByTestId('duplicate-preview')).toContainText(secondLocation)
  expect(await health.page.getByTestId('duplicate-preview').ariaSnapshot()).not.toContain(first.memberId)
  await health.page.getByTestId('duplicate-confirm').click()
  await expect
    .poll(async () => {
      const result = await readGroups()
      return result.ok ? result.data.items.find((g) => g.groupId === group.groupId)?.version : -1
    })
    .toBe(1)
  const reviewed = await inspect()
  expect(reviewed.originals).toEqual(baseline.originals)
  expect(reviewed.liveNotes.n).toBe(4)
  expect(reviewed.members).toHaveLength(4)
  const beforeRestart = await readZeroProviderFence(health.app)
  expect(beforeRestart).toEqual({ outboundDenied: 0, loopbackRequests: 0 })
  await health.restart()
  await installZeroProviderFence(health.app)
  await open()
  const restored = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.readDuplicateReviewHistory(input), {
    vaultId: prepared.vaultId,
    groupId: group.groupId
  })
  expect(restored).toMatchObject({
    ok: true,
    data: {
      version: 1,
      events: [
        {
          kind: 'review',
          preferredUnit: { sourceTitle: first.unit.sourceTitle, ordinal: first.unit.ordinal },
          review: {
            preferredMemberId: first.memberId,
            keepAllReferences: true,
            note: 'Human review: Country A warranty only; preserve all references.'
          }
        }
      ]
    }
  })
  await openExactGroup()
  await expect(health.page.getByLabel('Duplicate review note', { exact: true })).toHaveValue(
    'Human review: Country A warranty only; preserve all references.'
  )
  await health.page.getByRole('button', { name: '展开/收起历史', exact: true }).click()
  const history = health.page.getByTestId('duplicate-review-history')
  await expect(history).toContainText(`优先来源: ${firstLocation}`)
  expect(await history.ariaSnapshot()).not.toContain(first.memberId)
  await health.page.getByRole('button', { name: '预览撤销最新人工标记', exact: true }).click()
  await expect(health.page.getByTestId('duplicate-preview')).toContainText(`优先来源: ${firstLocation}`)
  await health.page.getByTestId('duplicate-confirm').click()
  await expect
    .poll(async () => {
      const result = await readGroups()
      return result.ok ? result.data.items.find((g) => g.groupId === group.groupId)?.version : -1
    })
    .toBe(2)
  const undone = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.readDuplicateReviewHistory(input), {
    vaultId: prepared.vaultId,
    groupId: group.groupId
  })
  expect(undone).toMatchObject({
    ok: true,
    data: {
      events: [{ kind: 'undo', review: { decision: 'unreviewed', preferredMemberId: null, keepAllReferences: true } }, { kind: 'review' }]
    }
  })
  await select(0)
  await select(3)
  await health.page.getByTestId('duplicate-create-preview').click()
  await expect(health.page.getByTestId('duplicate-preview')).toContainText('所选单元没有可分组的相同或近似文字。')
  await expect(health.page.getByTestId('duplicate-confirm')).toHaveCount(0)
  await health.page.getByRole('button', { name: '关闭预览', exact: true }).click()
  await health.page.getByLabel('Duplicate decision', { exact: true }).selectOption('similar')
  await health.page.getByLabel('Duplicate review note', { exact: true }).fill('REVOKED_Q7_REVIEW_SENTINEL')
  await health.page.getByTestId('duplicate-review-preview').click()
  await expect(health.page.getByTestId('duplicate-preview')).toBeVisible()
  await health.page.evaluate((id) => window.jiwei.notes.update(id, { aiExcluded: true }), noteIds[0])
  await expect(health.page.getByTestId('duplicate-preview')).toHaveCount(0)
  await expect(history).toHaveCount(0)
  // Revocation may retire the entire duplicate owner. Check the surviving
  // document and current form values, including hidden retained controls.
  await expect(health.page.locator('body')).not.toContainText('REVOKED_Q7_REVIEW_SENTINEL')
  await expect
    .poll(() =>
      health.page
        .locator('input,textarea')
        .evaluateAll((fields) => fields.some((field) => (field as HTMLInputElement).value.includes('REVOKED_Q7_REVIEW_SENTINEL')))
    )
    .toBe(false)
  await expect
    .poll(async () => {
      const result = await readGroups()
      return result.ok ? result.data.items.filter((g) => g.state === 'unavailable').length : -1
    })
    .toBe(2)
  await expect.poll(async () => (await inspect()).groupPayloads).toBe(0)
  const retired = await inspect(),
    network = await readZeroProviderFence(health.app)
  expect(retired.previewPayloads).toBe(0)
  expect(retired.originals).toEqual(baseline.originals)
  expect(retired.liveNotes.n).toBe(4)
  expect(retired.members).toHaveLength(4)
  expect(retired.modelAttempts).toBe(0)
  expect(retired.changesAfter).toEqual(retired.changesBefore)
  expect(network).toEqual({ outboundDenied: 0, loopbackRequests: 0 })
  await info.attach('q7-duplicates-native-engineering', {
    body: JSON.stringify({
      kind: 'controlled-native-duplicate-governance',
      realProviderCalled: false,
      qualityAccepted: false,
      humanAccepted: false,
      modelCalls: 0,
      beforeRestart,
      network,
      baseline,
      reviewed,
      retired
    }),
    contentType: 'application/json'
  })
})

test('Q7 F35: real health-check observations keep configuration breaks and unknown billing out of numeric trend lines', async ({
  health
}, info) => {
  test.setTimeout(150_000)
  await installZeroProviderFence(health.app)
  const helper = join(health.directory, 'trend-native-evidence.cjs')
  await build({
    entryPoints: ['e2e/fixtures/knowledgeHealthEnhancementsEvidence.ts'],
    outfile: helper,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@shared': join(process.cwd(), 'src/shared') },
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(join(process.cwd(), 'package.json'))});` }
  })
  const file = join(health.directory, 'inputs', 'trend-original.txt'),
    body = 'A real source for measured original coverage; no evaluation score or usage bill has been collected.\n',
    originalHash = createHash('sha256').update(body).digest('hex')
  await writeFile(file, body, { mode: 0o444, flag: 'wx' })
  const imported = await health.page.evaluate((file) => window.jiwei.sources.importPaths([file]), file)
  expect(imported.imported).toHaveLength(1)
  const prepared = (await health.app.evaluate(
      async ({ app }, input) => {
        const fs = process.getBuiltinModule('node:fs'),
          path = process.getBuiltinModule('node:path'),
          config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8')),
          vaultId = config.vaults.find((vault: { id: string; path: string }) => vault.path === config.dataDir).id,
          fixture = process.getBuiltinModule('node:module').createRequire(input.helper)(input.helper)
        return fixture.prepareTrendEvidence(path.join(config.dataDir, 'jiwei.db'), vaultId, input.sourceId)
      },
      { helper, sourceId: imported.imported[0].id }
    )) as Awaited<ReturnType<typeof prepareTrendEvidence>>,
    { ref } = prepared,
    vaultId = ref.vaultId,
    range = { from: Date.now() - 60_000, to: Date.now() + 300_000 },
    read = () => health.page.evaluate((input) => window.jiwei.knowledgeHealth.readTrends(input), { vaultId, range }),
    jobIds: string[] = []
  expect(prepared.lexicalN).toBeGreaterThan(0)
  expect(prepared.projectionN).toBe(0)
  expect(prepared.ref.entityId).toBe(imported.imported[0].id)
  expect(prepared.original.snapshotHash).toBe(originalHash)
  const readiness = await health.page.evaluate((ref) => window.jiwei.knowledgeHealth.sourceDetail({ ref }), ref)
  await info.attach('q7-trend-public-readiness', {
    body: JSON.stringify({ prepared, readiness }),
    contentType: 'application/json'
  })
  expect(readiness).toMatchObject({
    ok: true,
    data: {
      ref,
      activeRevisionId: prepared.revisionId,
      sourceEpoch: prepared.original.sourceEpoch,
      projectionTokenMeasurements: [],
      coverageMeasurements: expect.arrayContaining([
        expect.objectContaining({
          metric: 'original',
          value: expect.objectContaining({ state: 'known' }),
          denominator: expect.objectContaining({ state: 'known' }),
          provenance: expect.objectContaining({
            revisionId: prepared.revisionId,
            manifestId: prepared.manifestId,
            sourceSnapshotHash: originalHash,
            currentSource: 'verified'
          })
        })
      ])
    }
  })
  // Both jobs use the real queue and detector writer. Different detector sets
  // are an actual recorded configuration change, not edited historical rows.
  for (const detectorSet of [['coverage'] as const, ['coverage', 'location'] as const]) {
    const submitted = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.startCheck(input), {
      scope: { type: 'current' as const },
      selection: { type: 'ids' as const, refs: [ref] },
      detectorSet: [...detectorSet]
    })
    if (!submitted.ok) throw new Error(submitted.error.code)
    jobIds.push(submitted.data.jobId)
    await expect
      .poll(
        () =>
          health.page.evaluate(async (id) => (await window.jiwei.jobs.list()).find((job) => job.id === id)?.status, submitted.data.jobId),
        { timeout: 40_000 }
      )
      .toBe('done')
    await expect
      .poll(async () => {
        const result = await read()
        return result.ok
          ? result.data.series.find((series) => series.scope === 'source' && series.metric === 'coverage_original')?.points.length
          : -1
      })
      .toBe(jobIds.length)
  }
  const observed = await read()
  if (!observed.ok) throw new Error(observed.error.code)
  const original = observed.data.series.find((series) => series.metric === 'coverage_original' && series.scope === 'source')!,
    billing = observed.data.series.find((series) => series.metric === 'actual_billed_usd')!,
    estimated = observed.data.series.find((series) => series.metric === 'usage_estimated_usd')!,
    disk = observed.data.series.find((series) => series.metric === 'sqlite_main_bytes')!
  expect(original.points).toHaveLength(2)
  expect(original.points.every((point) => point.measurement.state === 'known' && point.measurement.value !== null)).toBe(true)
  expect(original.points[1].breakBefore).toContain('configuration_changed')
  expect(original.points[1].measurement.configurationHash).not.toBe(original.points[0].measurement.configurationHash)
  expect(billing.points.every((point) => point.measurement.value === null && point.measurement.reasonCode === 'NOT_BILLING')).toBe(true)
  expect(estimated.points.every((point) => point.measurement.value === null && point.measurement.reasonCode === 'COST_UNKNOWN')).toBe(true)
  expect(disk.points.some((point) => point.measurement.state === 'known' && point.measurement.value! > 0)).toBe(true)
  await openHealthTab(health.page, '健康概览')
  await health.page.getByTestId('knowledge-health-center').getByRole('radio', { name: '专业', exact: true }).click()
  const trends = health.page.getByRole('region', { name: '质量与资源趋势', exact: true }),
    view = trends.getByTestId('quality-trend-body')
  await expect(view).toBeVisible()
  await expect(trends).toContainText('费用为整个库的调用台账估算')
  await trends.getByLabel('指标', { exact: true }).selectOption('coverage_original')
  const originalFigure = view.locator('figure').filter({ hasText: '原件覆盖数量' })
  await expect(originalFigure.getByTestId('trend-point')).toHaveCount(2)
  const paths = await originalFigure
    .getByTestId('trend-segment')
    .evaluateAll((elements) => elements.map((element) => element.getAttribute('d')))
  expect(paths).toHaveLength(2)
  expect(paths.every((path) => path?.startsWith('M') && !path.includes('L'))).toBe(true)
  await originalFigure.locator('summary').click()
  await expect(originalFigure).toContainText('配置变化')
  await trends.getByLabel('指标', { exact: true }).selectOption('actual_billed_usd')
  const billingFigure = view.locator('figure').filter({ hasText: '账单实付' })
  await expect(billingFigure.getByTestId('trend-point')).toHaveCount(0)
  await expect(billingFigure.getByTestId('trend-segment')).toHaveCount(0)
  await billingFigure.locator('summary').click()
  await expect(billingFigure).toContainText('未知 USD')
  await expect(billingFigure).toContainText('NOT_BILLING')
  await trends.getByLabel('指标', { exact: true }).selectOption('usage_estimated_usd')
  const costFigure = view.locator('figure').filter({ hasText: '调用台账费用估算' })
  await expect(costFigure.getByTestId('trend-point')).toHaveCount(0)
  await expect(costFigure.getByTestId('trend-segment')).toHaveCount(0)
  await costFigure.locator('summary').click()
  await expect(costFigure).toContainText('COST_UNKNOWN')
  await checkHealthIncrementalAccessibility({ app: health.app, page: health.page, info, name: 'quality-trends', surface: trends })
  const history = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.readTrends(input), {
    vaultId,
    range: { from: range.from - 3 * 86400000, to: range.from - 2 * 86400000 }
  })
  expect(history).toMatchObject({ ok: true, data: { series: [], emptyReason: 'NO_SAMPLES_IN_RANGE' } })
  expect(await health.page.evaluate(() => window.jiwei.providers.list())).toEqual([])
  const network = await readZeroProviderFence(health.app)
  expect(network).toEqual({ outboundDenied: 0, loopbackRequests: 0 })
  await info.attach('q7-observed-trends-native-engineering', {
    body: JSON.stringify({
      kind: 'controlled-native-real-health-check-trends',
      realProviderCalled: false,
      qualityAccepted: false,
      humanAccepted: false,
      prepared,
      jobIds,
      original,
      billing,
      estimated,
      disk,
      network
    }),
    contentType: 'application/json'
  })
})

test('Q7 F38: an actual quit keeps the complete unsubmitted review and restores its original version before a server conflict', async ({
  health
}, info) => {
  test.setTimeout(180_000)
  await installZeroProviderFence(health.app)
  const helper = join(health.directory, 'quit-draft-evidence.cjs')
  await build({
    entryPoints: ['e2e/fixtures/knowledgeHealthEnhancementsEvidence.ts'],
    outfile: helper,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@shared': join(process.cwd(), 'src/shared') },
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(join(process.cwd(), 'package.json'))});` }
  })
  const noteIds: string[] = []
  for (let index = 0; index < 2; index++) {
    const note = await health.page.evaluate((title) => window.jiwei.notes.create({ title }), `Q7 actual quit original ${index}`),
      state = healthCornellState(`q7-quit-${index}`, 'ORIGINAL_DRAFT_FACT Actual quit must preserve every unsubmitted human annotation.')
    noteIds.push(note.id)
    await pushStableHealthNote(health.page, note.id, state, {
      blockId: `q7-quit-${index}`,
      text: 'ORIGINAL_DRAFT_FACT Actual quit must preserve every unsubmitted human annotation.'
    })
  }
  const prepared = (await health.app.evaluate(
    ({ app }, input) => {
      const fs = process.getBuiltinModule('node:fs'),
        path = process.getBuiltinModule('node:path'),
        config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8')),
        vault = config.vaults.find((v: { id: string; path: string }) => v.path === config.dataDir),
        dbPath = path.join(config.dataDir, 'jiwei.db'),
        fixture = process.getBuiltinModule('node:module').createRequire(input.helper)(input.helper)
      return { dbPath, vaultId: vault.id, items: fixture.prepareDuplicateEvidence(dbPath, vault.id, input.noteIds) }
    },
    { helper, noteIds }
  )) as { dbPath: string; vaultId: string; items: ReturnType<typeof prepareDuplicateEvidence> }
  const open = async () => {
      await openHealthTab(health.page, '知识治理')
      await health.page.getByTestId('duplicate-workspace-open').click()
      await expect(health.page.getByTestId('duplicate-groups')).toBeVisible()
    },
    select = async (index: number) => {
      const panel = health.page.getByTestId('duplicate-groups')
      await panel.getByLabel('Duplicate source', { exact: true }).selectOption(JSON.stringify([prepared.vaultId, 'note', noteIds[index]]))
      await panel.getByLabel('Duplicate revision', { exact: true }).selectOption(prepared.items[index].revisionId)
      let cursor: string | undefined
      for (;;) {
        const units = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.readDuplicateUnits(input), {
          vaultId: prepared.vaultId,
          ref: prepared.items[index].ref,
          revisionId: prepared.items[index].revisionId,
          pageSize: 10,
          ...(cursor ? { cursor } : {})
        })
        if (!units.ok) throw new Error(units.error.code)
        for (const empty of units.data.items.filter((unit) => unit.textLength === 0))
          await expect(panel.getByRole('checkbox', { name: `Select unit ${empty.ordinal + 1}`, exact: true })).toBeDisabled()
        const actual = units.data.items.find((unit) => unit.kind === 'paragraph' && unit.preview.includes('ORIGINAL_DRAFT_FACT'))
        if (actual) {
          await panel.getByRole('checkbox', { name: `Select unit ${actual.ordinal + 1}`, exact: true }).check()
          break
        }
        if (!units.data.page.nextCursor) throw new Error('ACTUAL_COMPARABLE_PARAGRAPH_REQUIRED')
        cursor = units.data.page.nextCursor
        await panel.getByRole('button', { name: 'Next duplicate units', exact: true }).click()
      }
    },
    groups = () => health.page.evaluate((vaultId) => window.jiwei.knowledgeHealth.readDuplicateGroups({ vaultId }), prepared.vaultId)
  await open()
  await select(0)
  await select(1)
  await health.page.getByTestId('duplicate-create-preview').click()
  await health.page.getByTestId('duplicate-confirm').click()
  await expect
    .poll(async () => {
      const value = await groups()
      return value.ok ? value.data.items.length : -1
    })
    .toBe(1)
  const listed = await groups()
  if (!listed.ok) throw new Error(listed.error.code)
  const groupId = listed.data.items[0].groupId,
    members = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.readDuplicateGroupMembers(input), {
      vaultId: prepared.vaultId,
      groupId
    })
  if (!members.ok) throw new Error(members.error.code)
  const [first, second] = members.data.members,
    firstLocation = duplicateMemberLocation(first),
    secondLocation = duplicateMemberLocation(second)
  await select(0)
  await select(1)
  await health.page.getByRole('button', { name: '展开分组 1', exact: true }).click()
  let form = health.page.getByTestId('duplicate-review-form')
  const note = 'UNSUBMITTED_Q7_QUIT_NOTE: both member labels, selections and effective dates must survive.',
    version = 'v3-unsubmitted',
    condition = 'Country A warranty only'
  await form.getByLabel('Duplicate decision', { exact: true }).selectOption('similar')
  await form.getByLabel('Duplicate review note', { exact: true }).fill(note)
  await form.getByLabel(`角色 · ${firstLocation}`, { exact: true }).selectOption('template')
  await form.getByLabel(`版本标记（未知则留空） · ${firstLocation}`, { exact: true }).fill(version)
  await form.getByLabel(`适用条件（未知则留空） · ${firstLocation}`, { exact: true }).fill(condition)
  await form.getByLabel(`起始日期 · ${firstLocation}`, { exact: true }).fill('2026-01-01')
  await form.getByLabel(`结束日期 · ${firstLocation}`, { exact: true }).fill('2026-12-31')
  await form.getByLabel(`角色 · ${secondLocation}`, { exact: true }).selectOption('copy')
  await form.getByLabel(`版本标记（未知则留空） · ${secondLocation}`, { exact: true }).fill('v2-reference')
  await form.getByLabel(`适用条件（未知则留空） · ${secondLocation}`, { exact: true }).fill('Country B only')
  await form.locator('article').nth(1).getByRole('checkbox', { name: '人工确认所有时间均适用', exact: true }).check()
  await form.locator('input[name="preferred-duplicate-member"]').nth(2).check()
  expect(await groups()).toMatchObject({ ok: true, data: { items: [expect.objectContaining({ version: 0 })] } })
  await expect(health.page.getByTestId('duplicate-preview')).toHaveCount(0)
  const beforeQuit = await readZeroProviderFence(health.app),
    child = health.app.process(),
    exit = new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', (code, signal) => resolve({ code, signal }))
    })
  void exit.catch(() => undefined)
  await health.app.evaluate(({ app }) => app.quit())
  const decision = health.page.getByTestId('health-leave-decision')
  await expect(decision).toBeVisible()
  await expect(decision.getByRole('button', { name: '继续编辑', exact: true })).toBeVisible()
  await expect(decision.getByRole('button', { name: '放弃草稿并离开', exact: true })).toBeVisible()
  const [exited] = await Promise.all([exit, decision.getByRole('button', { name: '保留草稿并离开', exact: true }).click()])
  expect(exited).toEqual({ code: 0, signal: null })
  expect(child.exitCode).toBe(0)
  // Node's built-in read-only SQLite adapter avoids a second Electron process
  // and observes only the isolated database after its actual owner exited.
  const { DatabaseSync } = await import('node:sqlite'),
    db = new DatabaseSync(prepared.dbPath, { readOnly: true })
  let durable: DuplicateDraftSnapshot, protectedEvidence: unknown
  try {
    const rows = db
      .prepare(
        "SELECT d.id,d.kind,d.draft_key,d.content_hash,d.payload_id,d.availability,p.bytes,(SELECT count(*) FROM manual_form_draft_parents a WHERE a.draft_id=d.id) parent_n FROM manual_form_drafts d LEFT JOIN derived_payloads p ON p.id=d.payload_id WHERE d.kind='duplicate'"
      )
      .all()
    expect(rows).toHaveLength(1)
    const row = rows[0],
      bytes = Buffer.from(row.bytes as Uint8Array),
      body = JSON.parse(bytes.toString()) as {
        schemaVersion: string
        vaultId: string
        entry: { kind: string; value: DuplicateDraftSnapshot }
      }
    expect(row).toMatchObject({ kind: 'duplicate', draft_key: 'duplicate', availability: 'available' })
    expect(row.parent_n).toBeGreaterThan(0)
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(row.content_hash)
    expect(body).toMatchObject({ schemaVersion: 'manual-form-body-v1', vaultId: prepared.vaultId, entry: { kind: 'duplicate' } })
    durable = body.entry.value
    expect(durable.dirty).toBe(true)
    expect(durable.selections.map((selection) => selection.ref.entityId).sort()).toEqual([...noteIds].sort())
    expect(durable.reviews).toEqual([
      {
        groupId,
        expectedVersion: 0,
        review: {
          decision: 'similar',
          note,
          preferredMemberId: second.memberId,
          keepAllReferences: true,
          labels: [
            {
              memberId: first.memberId,
              role: 'template',
              version: { state: 'known', text: version, origin: 'human' },
              condition: { state: 'known', text: condition, origin: 'human' },
              effectiveTime: { state: 'range', from: '2026-01-01', to: '2026-12-31', origin: 'human' }
            },
            {
              memberId: second.memberId,
              role: 'copy',
              version: { state: 'known', text: 'v2-reference', origin: 'human' },
              condition: { state: 'known', text: 'Country B only', origin: 'human' },
              effectiveTime: { state: 'all_time', origin: 'human' }
            }
          ]
        }
      }
    ])
    protectedEvidence = { id: row.id, contentHash: row.content_hash, payloadId: row.payload_id, parentCount: row.parent_n }
    expect(db.prepare('SELECT count(*) n FROM similarity_review_events').get()).toEqual({ n: 0 })
  } finally {
    db.close()
  }
  await health.restart()
  await installZeroProviderFence(health.app)
  await open()
  form = health.page.getByTestId('duplicate-review-form')
  await expect(health.page.getByTestId('duplicate-groups')).toContainText('已选择: 2')
  await health.page.getByRole('button', { name: '展开分组 1', exact: true }).click()
  await expect(form.getByLabel('Duplicate decision', { exact: true })).toHaveValue('similar')
  await expect(form.getByLabel('Duplicate review note', { exact: true })).toHaveValue(note)
  await expect(form.getByLabel(`角色 · ${firstLocation}`, { exact: true })).toHaveValue('template')
  await expect(form.getByLabel(`版本标记（未知则留空） · ${firstLocation}`, { exact: true })).toHaveValue(version)
  await expect(form.getByLabel(`适用条件（未知则留空） · ${firstLocation}`, { exact: true })).toHaveValue(condition)
  await expect(form.getByLabel(`起始日期 · ${firstLocation}`, { exact: true })).toHaveValue('2026-01-01')
  await expect(form.getByLabel(`结束日期 · ${firstLocation}`, { exact: true })).toHaveValue('2026-12-31')
  await expect(form.getByLabel(`角色 · ${secondLocation}`, { exact: true })).toHaveValue('copy')
  await expect(form.getByLabel(`版本标记（未知则留空） · ${secondLocation}`, { exact: true })).toHaveValue('v2-reference')
  await expect(form.getByLabel(`适用条件（未知则留空） · ${secondLocation}`, { exact: true })).toHaveValue('Country B only')
  await expect(form.locator('article').nth(1).getByRole('checkbox', { name: '人工确认所有时间均适用', exact: true })).toBeChecked()
  await expect(form.locator('input[name="preferred-duplicate-member"]').nth(2)).toBeChecked()
  const server = await health.page.evaluate(
    async (input) => {
      const api = window.jiwei.knowledgeHealth,
        preview = await api.previewDuplicateReview({
          vaultId: input.vaultId,
          action: {
            action: 'review_group',
            groupId: input.groupId,
            expectedVersion: 0,
            review: {
              decision: 'distinct',
              note: 'Separate current server review; the restored draft must retain its original version.',
              labels: input.labels,
              preferredMemberId: null,
              keepAllReferences: true
            }
          }
        })
      if (!preview.ok) throw new Error(preview.error.code)
      if (preview.data.state !== 'ready') throw new Error('ACTUAL_SERVER_PREVIEW_REQUIRED')
      return api.confirmDuplicateReview({
        vaultId: input.vaultId,
        previewToken: preview.data.previewToken,
        idempotencyKey: crypto.randomUUID()
      })
    },
    { vaultId: prepared.vaultId, groupId, labels: members.data.members.map((member) => member.label) }
  )
  expect(server).toMatchObject({ ok: true, data: { changes: [expect.objectContaining({ groupId, version: 1 })] } })
  await health.page.getByTestId('duplicate-groups').getByRole('button', { name: '重新读取', exact: true }).click()
  await expect(form).toContainText('分组已有新记录，旧草稿未覆盖新状态。')
  await expect(form.getByLabel('Duplicate review note', { exact: true })).toHaveValue(note)
  await expect(form.getByLabel(`版本标记（未知则留空） · ${firstLocation}`, { exact: true })).toHaveValue(version)
  await expect(form.getByTestId('duplicate-review-preview')).toBeDisabled()
  const stale = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.previewDuplicateReview(input), {
    vaultId: prepared.vaultId,
    action: { action: 'review_group' as const, ...durable.reviews[0] }
  })
  expect(stale).toMatchObject({ ok: false, error: { code: 'DRAFT_CONFLICT' } })
  expect(await groups()).toMatchObject({ ok: true, data: { items: [expect.objectContaining({ version: 1, decision: 'distinct' })] } })
  const afterRestart = await readZeroProviderFence(health.app)
  expect(beforeQuit).toEqual({ outboundDenied: 0, loopbackRequests: 0 })
  expect(afterRestart).toEqual({ outboundDenied: 0, loopbackRequests: 0 })
  // Explicitly discard the still-unsubmitted restored draft through the same
  // real three-way decision so teardown cannot silently retain or lose it.
  await health.page.getByTestId('knowledge-health-center').getByRole('tab', { name: '检索调试', exact: true }).click()
  await expect(health.page.getByTestId('health-leave-decision')).toBeVisible()
  await health.page.getByTestId('health-leave-decision').getByRole('button', { name: '放弃草稿并离开', exact: true }).click()
  await expect(health.page.getByTestId('health-leave-decision')).toHaveCount(0)
  await info.attach('q7-actual-quit-unsubmitted-draft', {
    body: JSON.stringify({
      kind: 'controlled-native-actual-quit-keep-restore-conflict',
      realProviderCalled: false,
      qualityAccepted: false,
      humanAccepted: false,
      exited,
      protectedEvidence,
      beforeQuit,
      afterRestart,
      preservedExpectedVersion: durable.reviews[0].expectedVersion,
      staleVersionRejected: !stale.ok
    }),
    contentType: 'application/json'
  })
})

test('Q7 F11: actual formula and subtitle bytes keep native timing and unverified descriptions separate from retained extraction', async ({
  health
}, info) => {
  test.setTimeout(240_000)
  await installZeroProviderFence(health.app)
  const plain = await health.page.evaluate(() => window.jiwei.notes.create({ title: 'Q7 no multimodal result collected' })),
    plainText = 'ORIGINAL_DRAFT_FACT A plain note has no collected formula, image description or timed transcript.'
  await pushStableHealthNote(health.page, plain.id, healthCornellState('q7-plain-modalities', plainText), {
    blockId: 'q7-plain-modalities',
    text: plainText
  })
  const imported = await health.page.evaluate(
    (paths) => window.jiwei.sources.importPaths(paths),
    [health.formats.files['boundary.xlsx'], health.formats.files['speech.srt'], health.formats.files['scan.jpg']]
  )
  expect(imported.imported).toHaveLength(3)
  const sourceIds = {
    sheet: imported.imported.find((source) => source.originalName === 'boundary.xlsx')!.id,
    subtitles: imported.imported.find((source) => source.originalName === 'speech.srt')!.id,
    recognition: imported.imported.find((source) => source.originalName === 'scan.jpg')!.id
  }
  // Wait for the actual import/segment owner to stop mutating native inputs.
  // A failed parser stays observable and is not rewritten as an engine pass.
  await expect
    .poll(
      () =>
        health.page.evaluate(async (ids) => {
          const jobs = await window.jiwei.jobs.list()
          return jobs
            .filter(
              (job) => job.key && ids.some((id) => job.key === `segment:${id}`) && ['queued', 'running', 'paused'].includes(job.status)
            )
            .map((job) => ({ id: job.id, status: job.status }))
        }, Object.values(sourceIds)),
      { timeout: 90_000 }
    )
    .toEqual([])
  const helper = join(health.directory, 'multimodal-evidence.cjs')
  await build({
    entryPoints: ['e2e/fixtures/knowledgeHealthEnhancementsEvidence.ts'],
    outfile: helper,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@shared': join(process.cwd(), 'src/shared') },
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(join(process.cwd(), 'package.json'))});` }
  })
  const prepared = (await health.app.evaluate(
    async ({ app }, input) => {
      const fs = process.getBuiltinModule('node:fs'),
        path = process.getBuiltinModule('node:path'),
        config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8')),
        vault = config.vaults.find((v: { path: string }) => v.path === config.dataDir),
        fixture = process.getBuiltinModule('node:module').createRequire(input.helper)(input.helper)
      return fixture.prepareMultimodalEvidence(path.join(config.dataDir, 'jiwei.db'), vault.id, input.sourceIds, input.plainNoteId)
    },
    { helper, sourceIds, plainNoteId: plain.id }
  )) as Awaited<ReturnType<typeof prepareMultimodalEvidence>>
  expect(prepared.modelAttempts).toBe(0)
  // Profile changes intentionally retire previously opened evidence views.
  // Create this real picker entry before selecting the source to be edited.
  const personName = 'PRIVATE_PROFILE_NAME_NOT_FOR_SOURCE_DRAFT',
    person = await health.page.evaluate((name) => window.jiwei.people.save({ name }), personName)
  const open = async (record: Pick<typeof prepared.sheet, 'ref' | 'revisionId'>) => {
    await openHealthTab(health.page, '解析与切片')
    await health.page
      .locator('#health-parsing-source')
      .selectOption(JSON.stringify([record.ref.vaultId, record.ref.entityType, record.ref.entityId]))
    const leave = health.page.getByTestId('health-leave-decision')
    await expect
      .poll(async () => {
        if (await leave.isVisible()) return 'decision'
        return (await health.page.locator(`#health-revision option[value="${record.revisionId}"]`).count()) ? 'revision' : 'loading'
      })
      .toMatch(/^(decision|revision)$/)
    if (await leave.isVisible()) await leave.getByRole('button', { name: '保留草稿并离开', exact: true }).click()
    await health.page.locator('#health-revision').selectOption(record.revisionId)
    await health.page.getByTestId('health-multimodal-open').click()
    await expect(health.page.getByTestId('multimodal-verifier')).toBeVisible()
  }
  await open(prepared.sheet)
  await health.page.getByTestId('health-multimodal-kind').selectOption('formula')
  const verifier = () => health.page.getByTestId('multimodal-verifier')
  await expect(verifier().getByTestId('multimodal-record-choice')).toHaveCount(2)
  await verifier().getByTestId('multimodal-record-choice').nth(0).click()
  await expect(verifier()).toContainText('SUM(B3:B301)')
  // Native XLSX fields are machine extraction from the actual archive. The
  // original subtitle text below has its separate original-view provenance.
  await expect(verifier().getByTestId('multimodal-text-basis')).toContainText('提取结果')
  await expect(verifier().getByTestId('multimodal-cached-value')).toHaveText(String(health.formats.manifest.referenceAssertions.cachedSum))
  await expect(verifier()).toContainText('原公式（未重算）')
  await checkHealthIncrementalAccessibility({
    app: health.app,
    page: health.page,
    info,
    name: 'q7-multimodal',
    surface: health.page.getByTestId('health-multimodal-workspace')
  })
  await verifier().getByTestId('multimodal-record-choice').nth(1).click()
  await expect(verifier()).toContainText('NOW()')
  await expect(verifier().getByTestId('multimodal-cached-value')).toHaveText('未知')
  await open(prepared.subtitles)
  const center = health.page.getByTestId('knowledge-health-center')
  await center.getByRole('radio', { name: '简洁', exact: true }).click()
  await health.page.getByTestId('health-multimodal-kind').selectOption('time_range')
  await expect(verifier().getByTestId('multimodal-record-choice')).toHaveCount(2)
  await verifier().getByTestId('multimodal-record-choice').nth(0).click()
  await expect(verifier().getByTestId('multimodal-text')).toContainText('校验完成')
  await expect(verifier().getByTestId('multimodal-selected-record')).toContainText('0–500 ms')
  await expect(verifier().getByTestId('multimodal-text-basis')).toContainText('直接来源文本')
  await expect(verifier()).toContainText('不证明 OCR、ASR 或人物引擎当前可运行')
  const annotation = () => health.page.getByTestId('health-media-annotation-editor'),
    parsing = () => health.page.getByTestId('health-parsing-editor')
  await verifier().getByTestId('multimodal-media-time-edit').click()
  await annotation().getByTestId('health-media-startMs').fill('100')
  await annotation().getByTestId('health-media-endMs').fill('400')
  await checkHealthIncrementalAccessibility({
    app: health.app,
    page: health.page,
    info,
    name: 'q7-native-time-draft',
    surface: annotation()
  })
  await annotation().getByTestId('health-media-stage').click()
  await verifier().getByTestId('multimodal-speaker-reference-edit').click()
  await annotation().getByTestId('health-media-speaker-kind').selectOption('person')
  await annotation().getByTestId('health-media-people-load').click()
  await expect(annotation().getByTestId('health-media-person-choice').locator('option', { hasText: personName })).toHaveCount(1)
  await annotation().getByTestId('health-media-person-choice').selectOption({ label: personName })
  await checkHealthIncrementalAccessibility({
    app: health.app,
    page: health.page,
    info,
    name: 'q7-person-reference-draft',
    surface: annotation()
  })
  await annotation().getByTestId('health-media-stage').click()
  await parsing().getByRole('button', { name: '保存草稿', exact: true }).click()
  await expect(parsing()).toContainText('草稿已保存，尚未生效')
  const saved = await health.page.evaluate(
    (record) => window.jiwei.knowledgeHealth.loadDraft({ ref: record.ref, baseRevisionId: record.revisionId }),
    prepared.subtitles
  )
  if (!saved.ok || !saved.data) throw new Error('ACTUAL_MULTIMODAL_DRAFT_REQUIRED')
  expect(saved.data.patches).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ type: 'media_time', beforeRange: null, range: { startMs: 100, endMs: 400 } }),
      expect.objectContaining({
        type: 'speaker_reference',
        beforeReference: null,
        reference: expect.objectContaining({ kind: 'person', personRef: expect.objectContaining({ personId: person.id }) })
      })
    ])
  )
  expect(JSON.stringify(saved)).not.toContain(personName)
  await parsing().getByRole('button', { name: '预览全部修改并重建', exact: true }).click()
  const mediaPreview = health.page.getByTestId('health-change-preview')
  await expect(mediaPreview).toBeVisible()
  await expect(mediaPreview.getByTestId('health-media-time-preview')).toContainText('0–500 ms')
  await expect(mediaPreview.getByTestId('health-media-time-preview')).toContainText('100–400 ms')
  const speakerPreview = mediaPreview.getByTestId('health-media-speaker-preview')
  await expect(speakerPreview).toContainText('新选择的人物')
  await expect(mediaPreview).not.toContainText(person.id)
  await expect(mediaPreview).not.toContainText('MEDIA_DURATION_NOT_PROVEN')
  await expect(mediaPreview).not.toContainText(personName)
  await expect(mediaPreview.getByRole('button', { name: '确认并构建候选', exact: true })).toBeDisabled()
  await mediaPreview.getByRole('button', { name: '取消预览', exact: true }).click()
  await center.getByRole('radio', { name: '专业', exact: true }).click()
  await parsing().getByRole('button', { name: '预览全部修改并重建', exact: true }).click()
  await expect(speakerPreview.getByText(person.id, { exact: false })).toBeHidden()
  await speakerPreview.getByText('技术详情', { exact: true }).click()
  await expect(speakerPreview.getByText(person.id, { exact: false })).toBeVisible()
  await expect(mediaPreview).not.toContainText(personName)
  await mediaPreview.getByRole('button', { name: '取消预览', exact: true }).click()
  await expect(verifier().getByTestId('multimodal-selected-record')).toContainText('0–500 ms')
  const retainedCue = await health.page.evaluate(
    (record) =>
      window.jiwei.knowledgeHealth.readMultimodalVerification({ ref: record.ref, revisionId: record.revisionId, kinds: ['time_range'] }),
    prepared.subtitles
  )
  expect(retainedCue).toMatchObject({
    ok: true,
    data: { records: [expect.objectContaining({ humanTime: null, humanSpeaker: null }), expect.anything()] }
  })
  await open(prepared.recognition)
  await health.page.getByTestId('health-multimodal-kind').selectOption('image')
  const chooseRetained = async (kind: 'image' | 'description', text: string) => {
    const actual = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.readMultimodalVerification(input), {
      ref: prepared.recognition.ref,
      revisionId: prepared.recognition.revisionId,
      kinds: [kind],
      pageSize: 20
    })
    if (!actual.ok) throw new Error(actual.error.code)
    const index = actual.data.records.findIndex((record) => record.text === text)
    expect(index).toBeGreaterThanOrEqual(0)
    await expect(verifier().getByTestId('multimodal-record-choice')).toHaveCount(actual.data.records.length)
    await verifier().getByTestId('multimodal-record-choice').nth(index).click()
  }
  await chooseRetained('image', 'CONTROLLED_RETAINED_EXTRACTED_TEXT')
  await expect(verifier().getByTestId('multimodal-text-basis')).toContainText('提取结果')
  await expect(verifier().getByTestId('multimodal-text')).toHaveText('CONTROLLED_RETAINED_EXTRACTED_TEXT')
  await health.page.getByTestId('health-multimodal-kind').selectOption('description')
  await chooseRetained('description', 'CONTROLLED_RETAINED_MODEL_DESCRIPTION_UNVERIFIED')
  await expect(verifier().getByTestId('multimodal-text-basis')).toContainText('模型推断（未核验）')
  await expect(verifier().getByTestId('multimodal-text')).toHaveText('CONTROLLED_RETAINED_MODEL_DESCRIPTION_UNVERIFIED')
  await open(prepared.plain)
  await expect(verifier().getByTestId('multimodal-record-choice')).toHaveCount(0)
  await expect(verifier()).toContainText('本页没有已保存的多模态结果；不能据此判断原件不存在这些内容')
  await expect(verifier().getByTestId('multimodal-summaries')).toContainText('未采集 · 未知')
  await health.page.getByRole('button', { name: '核对来源处理状态', exact: true }).click()
  await expect(health.page.getByTestId('knowledge-health-center').locator('[role="tab"][aria-selected="true"]')).toHaveText('健康概览')
  await expect(
    health.page.getByTestId('health-source-detail').getByRole('heading', { name: 'Q7 no multimodal result collected' })
  ).toBeVisible()
  await health.page.evaluate((id) => window.jiwei.sources.update(id, { aiExcluded: true }), sourceIds.recognition)
  const denied = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.readMultimodalVerification(input), {
    ref: prepared.recognition.ref,
    revisionId: prepared.recognition.revisionId
  })
  // The local human preview permission does not make an erased machine
  // revision available again after exclusion retires its derived payloads.
  expect(denied).toMatchObject({
    ok: true,
    data: {
      state: 'unavailable',
      snapshotHash: null,
      parser: null,
      records: [],
      total: { state: 'unknown', value: null, reasonCode: 'MULTIMODAL_REVISION_UNAVAILABLE' },
      reasonCodes: ['MULTIMODAL_REVISION_UNAVAILABLE']
    }
  })
  expect(JSON.stringify(denied)).not.toContain('CONTROLLED_RETAINED_MODEL_DESCRIPTION_UNVERIFIED')
  const network = await readZeroProviderFence(health.app)
  expect(network).toEqual({ outboundDenied: 0, loopbackRequests: 0 })
  await info.attach('q7-native-multimodal-provenance', {
    body: JSON.stringify({
      kind: 'controlled-native-retained-multimodal-reader',
      realProviderCalled: false,
      qualityAccepted: false,
      humanAccepted: false,
      enginesAttested: false,
      recognitionInput: 'controlled-retained-observation-not-an-executed-model-result',
      modelAttempts: prepared.modelAttempts,
      network,
      originals: Object.values(prepared).filter((item) => typeof item === 'object' && 'originalHash' in item)
    }),
    contentType: 'application/json'
  })
})

test('Q7 F14 F15: real same-original boundaries compare locally while attributed auxiliary edits save and undo without publication', async ({
  health
}, info) => {
  test.setTimeout(180_000)
  await installZeroProviderFence(health.app)
  const noteIds: string[] = []
  for (let index = 0; index < 2; index++) {
    const note = await health.page.evaluate((title) => window.jiwei.notes.create({ title }), `Q7 strategy original ${index}`),
      text = 'ORIGINAL_DRAFT_FACT Knowledge review keeps original text, explicit boundaries and separately attributed auxiliary context.'
    noteIds.push(note.id)
    await pushStableHealthNote(health.page, note.id, healthCornellState(`q7-strategy-${index}`, text), {
      blockId: `q7-strategy-${index}`,
      text
    })
  }
  const helper = join(health.directory, 'strategy-evidence.cjs')
  await build({
    entryPoints: ['e2e/fixtures/knowledgeHealthEnhancementsEvidence.ts'],
    outfile: helper,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@shared': join(process.cwd(), 'src/shared') },
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(join(process.cwd(), 'package.json'))});` }
  })
  const prepared = (await health.app.evaluate(
    async ({ app }, input) => {
      const fs = process.getBuiltinModule('node:fs'),
        path = process.getBuiltinModule('node:path'),
        config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8')),
        vault = config.vaults.find((v: { path: string }) => v.path === config.dataDir),
        dbPath = path.join(config.dataDir, 'jiwei.db'),
        fixture = process.getBuiltinModule('node:module').createRequire(input.helper)(input.helper)
      return { dbPath, ...(await fixture.prepareStrategyEvidence(dbPath, vault.id, input.noteIds[0], input.noteIds[1])) }
    },
    { helper, noteIds }
  )) as Awaited<ReturnType<typeof prepareStrategyEvidence>> & { dbPath: string }
  const inspect = () =>
      health.app.evaluate(
        (_electron, input) =>
          process
            .getBuiltinModule('node:module')
            .createRequire(input.helper)(input.helper)
            .inspectStrategyEvidence(input.dbPath, input.noteIds),
        { helper, dbPath: prepared.dbPath, noteIds }
      ) as Promise<ReturnType<typeof inspectStrategyEvidence>>,
    open = async (ref: typeof prepared.ref) => {
      await openHealthTab(health.page, '解析与切片')
      await health.page.getByTestId('knowledge-health-center').getByRole('radio', { name: '专业', exact: true }).click()
      await health.page.locator('#health-parsing-source').selectOption(JSON.stringify([ref.vaultId, ref.entityType, ref.entityId]))
    }
  expect(prepared.rightUnitN).not.toBe(prepared.leftUnitN)
  await open(prepared.ref)
  await health.page.locator('#health-strategy-left').selectOption(`${prepared.left.revisionId}:${prepared.left.manifestId}`)
  await health.page.locator('#health-strategy-right').selectOption(`${prepared.right.revisionId}:${prepared.right.manifestId}`)
  await health.page.getByRole('button', { name: '预览两个版本', exact: true }).click()
  const sides = health.page.getByTestId('health-strategy-side')
  await expect(sides).toHaveCount(2)
  await expect(sides.nth(0)).toContainText('native-structure v2')
  await expect(sides.nth(1)).toContainText('native-human-boundaries v1')
  await expect(sides.nth(0)).toContainText('分段依据')
  await expect(sides.nth(1)).toContainText('实际语义状态')
  await expect(health.page.getByTestId('health-strategy-query-result')).toHaveCount(0)
  expect(await inspect()).toEqual(prepared.baseline)
  await health.page.locator('#health-strategy-query').fill('ORIGINAL_DRAFT_FACT')
  await health.page.locator('#health-strategy-calls').fill('0')
  await health.page.locator('#health-strategy-tokens').fill('0')
  await health.page.getByRole('button', { name: '运行本地检索比较', exact: true }).click()
  await expect(health.page.getByTestId('health-strategy-query-result')).toHaveCount(2)
  const comparison = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.strategyComparison(input), {
    ref: prepared.ref,
    left: prepared.left,
    right: prepared.right,
    pageSize: 20,
    query: 'ORIGINAL_DRAFT_FACT',
    budget: { maxTokens: 0, maxModelCalls: 0, maxDurationMs: 120000, maxCost: 0, currency: 'USD' as const }
  })
  if (!comparison.ok || !comparison.data.query) throw new Error('ACTUAL_STRATEGY_QUERY_REQUIRED')
  expect(comparison.data.comparability.state).toBe('same_original')
  expect(comparison.data.publication).toBe('separate_gate_required')
  for (const side of [comparison.data.query.left, comparison.data.query.right]) {
    expect(side.hitN).toMatchObject({ state: 'known', value: expect.any(Number) })
    expect(side.hits.length).toBeGreaterThan(0)
    expect(side.queryModelCalls).toMatchObject({ state: 'known', value: 0 })
  }
  await health.page.locator('#health-revision').selectOption(prepared.left.revisionId)
  const metadata = () => health.page.getByTestId('health-metadata-editor')
  await metadata().locator('summary').click()
  await metadata().locator('#health-aux-field').selectOption('aliases')
  await expect(metadata().getByTestId('health-aux-attribution')).toHaveCount(0)
  await health.page.locator('#health-revision').selectOption(prepared.right.revisionId)
  await metadata().locator('summary').click()
  await metadata().locator('#health-aux-field').selectOption('aliases')
  await expect(metadata().locator('#health-aux-value')).toHaveValue('SAVED_HUMAN_AUXILIARY_ALIAS')
  await expect(metadata()).toContainText(prepared.actor)
  await expect(metadata()).toContainText('人工')
  await expect(metadata()).toContainText(prepared.right.revisionId)
  await checkHealthIncrementalAccessibility({
    app: health.app,
    page: health.page,
    info,
    name: 'q7-strategy-comparison',
    surface: health.page.getByTestId('health-strategy-comparison')
  })
  await checkHealthIncrementalAccessibility({
    app: health.app,
    page: health.page,
    info,
    name: 'q7-auxiliary-fields',
    surface: metadata()
  })
  const value = 'UI_HUMAN_ALIAS_EDIT_ONLY'
  await metadata().locator('#health-aux-value').fill(value)
  await expect(metadata()).toContainText('人工填写')
  await health.page.getByTestId('health-draft-actions').getByRole('button', { name: '保存草稿', exact: true }).click()
  const load = () =>
    health.page.evaluate((input) => window.jiwei.knowledgeHealth.loadDraft(input), {
      ref: prepared.ref,
      baseRevisionId: prepared.right.revisionId
    })
  await expect
    .poll(async () => {
      const saved = await load()
      return saved.ok ? saved.data?.patches.some((patch) => patch.type === 'aux_edit' && patch.value === value) : false
    })
    .toBe(true)
  await health.page.getByTestId('health-draft-actions').getByRole('button', { name: '撤销上次保存', exact: true }).click()
  await expect
    .poll(async () => {
      const saved = await load()
      return saved.ok ? saved.data?.patches.length : -1
    })
    .toBe(0)
  await expect(metadata().locator('#health-aux-field')).toHaveValue('aliases')
  await expect(metadata().locator('#health-aux-value')).toHaveValue('SAVED_HUMAN_AUXILIARY_ALIAS')
  const afterEdit = await inspect()
  expect(afterEdit.originals).toEqual(prepared.baseline.originals)
  expect(afterEdit.activeHash).toBe(prepared.baseline.activeHash)
  expect(afterEdit.publicationN).toBe(prepared.baseline.publicationN)
  expect(afterEdit.modelAttempts).toBe(0)
  await open(prepared.single.ref)
  const noRecipeVersion = `${prepared.single.revisionId}:none`
  await health.page.locator('#health-strategy-left').selectOption(noRecipeVersion)
  await health.page.locator('#health-strategy-right').selectOption(noRecipeVersion)
  await health.page.getByRole('button', { name: '预览两个版本', exact: true }).click()
  await expect(sides).toHaveCount(2)
  for (const side of [sides.nth(0), sides.nth(1)]) {
    const recipeDetails = side.locator('details').filter({ hasText: 'RECIPE_METADATA_UNAVAILABLE' })
    await expect(side.getByText('暂无可用解析配方', { exact: true })).toBeVisible()
    await expect(recipeDetails.getByText(prepared.single.revisionId, { exact: true })).toBeHidden()
    await expect(recipeDetails.getByText('RECIPE_METADATA_UNAVAILABLE', { exact: true })).toBeHidden()
    await recipeDetails.locator('summary').click()
    await expect(recipeDetails.getByText(prepared.single.revisionId, { exact: true })).toBeVisible()
    await expect(recipeDetails.getByText('RECIPE_METADATA_UNAVAILABLE', { exact: true })).toBeVisible()
  }
  await expect(health.page.getByTestId('health-strategy-query-result')).toHaveCount(0)
  const network = await readZeroProviderFence(health.app)
  expect(network).toEqual({ outboundDenied: 0, loopbackRequests: 0 })
  await info.attach('q7-native-strategy-and-auxiliary-engineering', {
    body: JSON.stringify({
      kind: 'controlled-native-same-original-lexical-comparison',
      realProviderCalled: false,
      qualityAccepted: false,
      humanAccepted: false,
      publicationAccepted: false,
      originalHash: prepared.originalHash,
      left: prepared.left,
      right: prepared.right,
      leftUnitN: prepared.leftUnitN,
      rightUnitN: prepared.rightUnitN,
      actualQuery: comparison.data.query,
      baseline: prepared.baseline,
      afterEdit,
      network
    }),
    contentType: 'application/json'
  })
})

// The scenario owns its isolated native application; requesting the health
// fixture here would launch a second unused Electron process.
// eslint-disable-next-line no-empty-pattern
test('Q7 F23 F24: real accepted ranges populate object fields and deadline-exhausted lookup stays unread with unknown usage and cost', async ({}, info) => {
  test.setTimeout(300_000)
  let unsearched: Awaited<ReturnType<typeof prepareUnsearchedCoverageTrace>> | undefined
  const open = async ({
    page,
    conversationId,
    searchTitle
  }: Pick<TraceScenarioPage, 'page' | 'conversationId'> & { searchTitle?: string }) => {
    if (await page.getByTestId('settings-dialog').isVisible()) await page.keyboard.press('Escape')
    await navTo(page, /积微助手/)
    if (searchTitle) {
      // This deliberate no-send fixture was written by the real trace owner
      // after the sidebar mounted. Use the user search path to read it fresh.
      await page.getByRole('button', { name: '搜索对话', exact: true }).click()
      const search = page.getByRole('dialog', { name: '搜索对话', exact: true })
      await search.getByRole('combobox').fill(searchTitle)
      await search
        .getByRole('option')
        .filter({ has: page.getByText(searchTitle, { exact: true }) })
        .first()
        .click()
      await expect(search).toHaveCount(0)
    } else await page.locator(`[data-conversation-id="${conversationId}"] [data-sidebar-row]`).click()
    await page.getByTestId('chat-retrieval-diagnostics').click()
    await expect(page.getByTestId('coverage-matrix')).toBeVisible()
  }
  const observe = async ({ page, runId, conversationId }: TraceScenarioPage) => {
    const vaultId = (await page.evaluate(() => window.jiwei.vaults.list())).find((vault) => vault.active)!.id,
      input = { vaultId, runId, conversationId },
      matrix = await page.evaluate((input) => window.jiwei.knowledgeHealth.readCoverageMatrix(input), input),
      resources = await page.evaluate((input) => window.jiwei.knowledgeHealth.readResourceWaterfall(input), input)
    if (!matrix.ok || !resources.ok) throw new Error('ACTUAL_COVERAGE_AND_RESOURCE_READ_REQUIRED')
    return { vaultId, matrix: matrix.data, resources: resources.data }
  }
  await retainedTraceScenario({
    strictLoopbackTransport: true,
    query: 'TRACE-SOURCE-017的响应时间和保修期限；TRACE-SOURCE-018的响应时间和金额。',
    originalText:
      'TRACE-SOURCE-017 retention is 13 days. Approval is not waived by calibration.\nTRACE-SOURCE-017 响应时间：4h；保修期限：12月。',
    async beforeRestart(context) {
      const { page, app, directory } = context
      await open(context)
      const actual = await observe(context),
        cells = actual.matrix.cells,
        literal = cells.find(
          (cell) => cell.objectLabel.includes('017') && cell.field === '响应时间' && cell.fieldState === 'literal_witness'
        ),
        missing = cells.find((cell) => cell.objectLabel.includes('018') && cell.field === '金额')
      expect(new Set(cells.map((cell) => cell.objectLabel)).size).toBeGreaterThanOrEqual(2)
      expect(literal).toBeDefined()
      expect(literal!.witnesses.length).toBeGreaterThan(0)
      expect(literal!.reading).toBe('read')
      expect(missing?.fieldState).toBe('not_supplied')
      expect(cells.every((cell) => cell.sourceAbsence === 'unverified')).toBe(true)
      expect(actual.matrix.answerSupport).toBe('unverified')
      expect(actual.resources.rows.some((row) => row.durationMs.state === 'known')).toBe(true)
      expect(
        actual.resources.rows.every(
          (row) => row.actualUsage.state === 'unknown' && row.actualUsage.value === null && row.cost.value === null
        )
      ).toBe(true)
      expect(actual.resources).toMatchObject({
        cost: { state: 'unknown', value: null },
        cpu: { state: 'unknown', value: null },
        memoryBytes: { state: 'unknown', value: null }
      })
      await expect(page.getByTestId('coverage-matrix-table')).toContainText('017')
      await expect(page.getByTestId('coverage-matrix-table')).toContainText('018')
      await expect(page.getByTestId('coverage-matrix-table')).toContainText('有字面字段证据')
      await expect(page.getByTestId('resource-waterfall')).toContainText('输入计数不等于服务商实际用量')
      await expect(page.getByTestId('resource-unknown-totals')).toContainText('未知')
      await checkHealthIncrementalAccessibility({
        app,
        page,
        info,
        name: 'q7-coverage-resources',
        surface: page.getByTestId('coverage-workspace')
      })
      await page.locator(`[data-cell-key="${literal!.key}"]`).getByTestId('coverage-witness').first().click()
      await expect(page.getByTestId('coverage-witness-text')).toContainText('响应时间：4h')
      await page.getByTestId('coverage-witness-close').click()
      await page.getByTestId('coverage-source-picker').getByRole('checkbox').first().check()
      const originalJobs = (await page.evaluate(() => window.jiwei.jobs.list())).filter((job) => job.kind === 'knowledge.reexecute'),
        beforeJobs = originalJobs.length,
        beforeNetwork = await readRetainedTraceTransport(app)
      await page.locator(`[data-cell-key="${missing!.key}"]`).getByTestId('coverage-supplement').click()
      const supplement = page.getByTestId('coverage-supplement-panel')
      await expect(supplement).toContainText('本格及勾选来源')
      await expect(supplement.getByTestId('health-reexecution-mode')).toHaveValue('retrieval')
      await expect(supplement.getByTestId('health-reexecution-mode').locator('option')).toHaveCount(1)
      await supplement.getByTestId('health-reexecution-preview-button').click()
      await expect(supplement.getByTestId('health-reexecution-preview')).toBeVisible()
      expect((await page.evaluate(() => window.jiwei.jobs.list())).filter((job) => job.kind === 'knowledge.reexecute')).toHaveLength(
        beforeJobs
      )
      expect(await readRetainedTraceTransport(app)).toEqual(beforeNetwork)
      await supplement.getByRole('button', { name: '取消预览', exact: true }).click()
      await supplement.getByTestId('health-reexecution-preview-button').click()
      await expect(supplement.getByTestId('health-reexecution-confirm')).toBeEnabled()
      await supplement.getByTestId('health-reexecution-confirm').click()
      await expect(
        supplement.getByTestId('health-reexecution-status').getByRole('button', { name: '打开新运行', exact: true })
      ).toBeVisible({ timeout: 60_000 })
      const created = (await page.evaluate(() => window.jiwei.jobs.list())).filter(
        (job) => job.kind === 'knowledge.reexecute' && !originalJobs.some((previous) => previous.id === job.id)
      )
      expect(created).toHaveLength(1)
      expect(created[0].status).toBe('done')
      const status = await page.evaluate((input) => window.jiwei.knowledgeHealth.workStatus(input), {
        vaultId: actual.vaultId,
        jobId: created[0].id
      })
      if (!status.ok || !('runId' in status.data) || !status.data.runId) throw new Error('ACTUAL_SUPPLEMENTARY_RUN_REQUIRED')
      // Re-execution explicitly keeps external historical state unreproduced;
      // the job finishes, while its public diagnostic result remains partial.
      expect(status.data.status).toBe('partial')
      expect(status.data.reasonCodes).toEqual([])
      const supplementaryRunId = status.data.runId,
        detail = await page.evaluate((input) => window.jiwei.knowledgeHealth.runDetail(input), {
          vaultId: actual.vaultId,
          runId: supplementaryRunId,
          conversationId: context.conversationId
        })
      if (!detail.ok || detail.data.state !== 'available') throw new Error('ACTUAL_SUPPLEMENTARY_TRACE_REQUIRED')
      const queries = detail.data.stages.flatMap((event) =>
        event.stage === 'channel' && event.status === 'completed' && event.data.operation === 'lexical' ? [event.data.queryText] : []
      )
      expect(queries.length).toBeGreaterThan(0)
      expect(queries.join('\n')).toMatch(/trace-source-018/i)
      expect(queries.join('\n')).toContain('金额')
      expect(queries.join('\n')).not.toMatch(/trace-source-017|响应时间|保修期限/i)
      expect(detail.data.attempts).toHaveLength(0)
      await supplement.getByRole('button', { name: '打开新运行', exact: true }).click()
      await expect(page.getByTestId('coverage-matrix-table')).toContainText('该子问题尚未检索')
      const supplementary = await observe({ ...context, runId: supplementaryRunId })
      const untouched = supplementary.matrix.cells.filter((cell) => cell.objectLabel.includes('017'))
      expect(untouched.length).toBeGreaterThan(0)
      expect(untouched.every((cell) => cell.lookup === 'not_searched')).toBe(true)
      expect(
        supplementary.matrix.cells.some(
          (cell) => cell.objectLabel.includes('018') && cell.field === '金额' && (cell.lookup === 'hit' || cell.lookup === 'not_hit')
        )
      ).toBe(true)
      expect(supplementary.resources.rows.some((row) => row.stage === 'supplement' && row.durationMs.state === 'known')).toBe(true)
      expect(await readRetainedTraceTransport(app)).toEqual(beforeNetwork)
      await info.attach('q7-actual-limited-supplement', {
        body: JSON.stringify({
          originalRunId: context.runId,
          supplementaryRunId,
          status: status.data.status,
          actualLexicalQueries: queries,
          matrix: supplementary.matrix,
          resources: supplementary.resources,
          providerAttempts: detail.data.attempts.length
        }),
        contentType: 'application/json'
      })
      const helper = join(directory, 'q7-unsearched-evidence.cjs')
      await build({
        entryPoints: ['e2e/fixtures/knowledgeHealthEnhancementsEvidence.ts'],
        outfile: helper,
        bundle: true,
        platform: 'node',
        format: 'cjs',
        packages: 'external',
        alias: { '@shared': join(process.cwd(), 'src/shared') },
        banner: { js: `require = require('node:module').createRequire(${JSON.stringify(join(process.cwd(), 'package.json'))});` }
      })
      unsearched = (await app.evaluate(
        async (_electron, input) =>
          process
            .getBuiltinModule('node:module')
            .createRequire(input.helper)(input.helper)
            .prepareUnsearchedCoverageTrace(input.vaultId, input.root),
        { helper, vaultId: actual.vaultId, root: actual.matrix.sources[0].ref }
      )) as Awaited<ReturnType<typeof prepareUnsearchedCoverageTrace>>
      await open({ page, conversationId: unsearched.conversationId, searchTitle: 'Q7 intentionally unsearched request' })
      const absent = await observe({ ...context, ...unsearched })
      expect(absent.matrix.cells.length).toBeGreaterThan(0)
      expect(
        absent.matrix.cells.every(
          (cell) =>
            cell.lookup === 'not_searched' && cell.reading === 'unread' && cell.witnesses.length === 0 && cell.fieldState === 'unknown'
        )
      ).toBe(true)
      await expect(page.getByTestId('coverage-matrix-table')).toContainText('该子问题尚未检索')
      await expect(page.getByTestId('coverage-matrix-table')).toContainText('未读取（无已发送范围）')
      expect(absent.resources.rows.every((row) => row.actualUsage.value === null && row.cost.value === null)).toBe(true)
      const transport = await readRetainedTraceTransport(app)
      expect(transport.outboundDenied).toBe(0)
      expect(transport.loopbackRequests).toBe(1)
      await info.attach('q7-coverage-resources-before-restart', {
        body: JSON.stringify({
          kind: 'controlled-loopback-formal-chat-and-deadline-retrieval',
          realProviderCalled: false,
          qualityAccepted: false,
          humanAccepted: false,
          actual,
          absent,
          deadlineObservation: unsearched.retrieval,
          transport
        }),
        contentType: 'application/json'
      })
    },
    async afterRestart(context) {
      await open(context)
      await expect(context.page.getByTestId('coverage-matrix-table')).toContainText('有字面字段证据')
      if (!unsearched) throw new Error('ACTUAL_UNSEARCHED_RUN_REQUIRED')
      await open({ page: context.page, conversationId: unsearched.conversationId })
      await expect(context.page.getByTestId('coverage-matrix-table')).toContainText('该子问题尚未检索')
      await open(context)
    },
    async afterRevocation(context) {
      await expect(context.page.getByTestId('coverage-witness-text')).toHaveCount(0)
      await expect(context.page.getByTestId('coverage-matrix-table')).toHaveCount(0)
      const denied = await observe(context)
      expect(denied.matrix).toMatchObject({ state: 'restricted', cells: [], sources: [], total: { state: 'unknown', value: null } })
      expect(denied.resources).toMatchObject({ state: 'restricted', rows: [] })
      const transport = await readRetainedTraceTransport(context.app)
      expect(transport).toMatchObject({ outboundDenied: 0, loopbackRequests: 0 })
      await info.attach('q7-coverage-resources-after-authority-retirement', {
        body: JSON.stringify({ realProviderCalled: false, qualityAccepted: false, humanAccepted: false, denied, transport }),
        contentType: 'application/json'
      })
    }
  })
})

// This scenario owns its single isolated native application.
// eslint-disable-next-line no-empty-pattern
test('Q7 F26 F27: actual answer selections keep model suggestions, human history and condition/time conflicts independent', async ({}, info) => {
  test.setTimeout(360_000)
  const answer = '保修期内，TRACE-SOURCE-017 的保留期限是 13 天；保修期外，TRACE-SOURCE-017 的保留期限是 30 天。[1]'
  const open = async ({ page, conversationId, messageId }: TraceScenarioPage) => {
    const settings = page.getByTestId('settings-dialog')
    if (await settings.isVisible()) {
      await page.keyboard.press('Escape')
      const leave = page.getByTestId('health-leave-decision')
      await expect
        .poll(async () => ((await leave.isVisible()) ? 'decision' : (await settings.isVisible()) ? 'waiting' : 'closed'))
        .toMatch(/^(decision|closed)$/)
      if (await leave.isVisible()) await leave.getByRole('button', { name: '保留草稿并离开', exact: true }).click()
      await expect(settings).not.toBeVisible()
    }
    await navTo(page, /积微助手/)
    await page.locator(`[data-conversation-id="${conversationId}"] [data-sidebar-row]`).click()
    await page.locator(`[data-message-id="${messageId}"]`).getByTestId('chat-check-answer').click()
    await page.getByTestId('knowledge-health-center').getByRole('radio', { name: '专业', exact: true }).click()
    await expect(page.getByTestId('claim-review')).toBeVisible()
  }
  const read = async ({ page, messageId }: TraceScenarioPage) => {
    const vaultId = (await page.evaluate(() => window.jiwei.vaults.list())).find((vault) => vault.active)!.id,
      result = await page.evaluate((input) => window.jiwei.knowledgeHealth.readClaimReview(input), { vaultId, messageId })
    if (!result.ok) throw new Error(result.error.code)
    return { vaultId, view: result.data }
  }
  await retainedTraceScenario({
    strictLoopbackTransport: true,
    additionalOpenAiGeneration: 1,
    answerText: answer,
    async beforeRestart(context) {
      const { page } = context
      await page.evaluate(async () => {
        const candidates = (await window.jiwei.providers.list()).filter(
          (provider) =>
            provider.name === 'Controlled trace protocol' &&
            provider.kind === 'deepseek' &&
            provider.enabled &&
            provider.models.includes('deepseek-flash')
        )
        if (candidates.length !== 1) throw new Error('EXISTING_CONTROLLED_PROTOCOL_TARGET_REQUIRED')
        const settings = await window.jiwei.settings.get()
        await window.jiwei.settings.set({
          ai: { ...settings.ai, chat: { providerId: candidates[0].id, model: 'deepseek-flash' }, effort: 'off' },
          budget: { perRun: 1, daily: 1, monthly: 1, currency: 'USD' }
        })
      })
      await open(context)
      const initial = await read(context)
      expect(initial.view).toMatchObject({ state: 'available', answer, claims: [], conflicts: [] })
      const form = page.getByTestId('claim-review'),
        selected = form.getByRole('textbox', { name: '原回答', exact: true }),
        split = answer.indexOf('；'),
        select = async (start: number, end: number) => {
          await selected.focus()
          await selected.press('ControlOrMeta+A')
          await selected.press('ArrowLeft')
          for (let index = 0; index < start; index++) await selected.press('ArrowRight')
          for (let index = start; index < end; index++) await selected.press('Shift+ArrowRight')
          await expect(form.getByRole('button', { name: '预览保存论断', exact: true })).toBeEnabled()
        },
        fillContext = async (second: boolean, unknown = false) => {
          for (const [label, value] of [
            ['实体', 'TRACE-SOURCE-017'],
            ['字段', '保留期限'],
            ['值', second ? '30天' : '13天'],
            ['适用条件', second ? '保修期外' : '保修期内'],
            ['版本', second ? '2027' : '2026']
          ])
            await form.getByRole('textbox', { name: label, exact: true }).fill(unknown ? '' : value)
          await form.getByLabel('我明确记录为不限时间', { exact: true }).uncheck()
          await form.getByLabel('生效日期', { exact: true }).fill(unknown ? '' : second ? '2027-01-01' : '2026-01-01')
          await form.getByLabel('失效日期', { exact: true }).fill(unknown ? '' : second ? '2027-12-31' : '2026-12-31')
        },
        confirm = async () => {
          await expect(page.getByTestId('claim-review-preview')).toBeVisible()
          await page.getByTestId('claim-review-preview').getByRole('button', { name: '确认追加记录', exact: true }).click()
          await expect(page.getByTestId('claim-review-preview')).toHaveCount(0)
        }
      await select(0, split)
      await fillContext(false)
      await form.getByTestId('claim-evidence-option').first().getByRole('checkbox').check()
      await form.getByRole('button', { name: '预览保存论断', exact: true }).click()
      expect((await read(context)).view.claims).toHaveLength(0)
      await expect(page.getByTestId('claim-review-preview')).toContainText('13 天')
      await confirm()
      await expect(page.getByTestId('claim-review-item')).toHaveCount(1)
      const firstId = (await read(context)).view.claims[0].id
      await select(split + 1, answer.indexOf('。[1]'))
      await fillContext(true)
      await form.getByTestId('claim-evidence-option').first().getByRole('checkbox').uncheck()
      await form.getByRole('button', { name: '预览保存论断', exact: true }).click()
      await confirm()
      await expect(page.getByTestId('claim-review-item')).toHaveCount(2)
      const first = page.getByTestId('claim-review-item').first()
      await expect(first).toContainText('当前无可读取的模型建议')
      await first.getByRole('button', { name: '准备模型核对任务', exact: true }).click()
      const work = page.getByTestId('claim-model-work')
      await work.getByTestId('health-reexecution-mode').selectOption('answer')
      await work.getByTestId('health-reexecution-preview-button').click()
      await expect(work.getByTestId('health-reexecution-preview')).toBeVisible()
      expect((await read(context)).view.claims.find((claim) => claim.id === firstId)?.modelSuggestions).toEqual([])
      await work.getByTestId('health-reexecution-confirm').click()
      await expect
        .poll(
          async () => {
            const jobs = await page.evaluate((input) => window.jiwei.knowledgeHealth.readClaimModelJobs(input), {
              vaultId: initial.vaultId,
              messageId: context.messageId,
              claimId: firstId,
              pageSize: 20
            })
            return jobs.ok ? jobs.data.jobs.some((job) => job.status === 'partial' && job.runId) : false
          },
          { timeout: 90_000 }
        )
        .toBe(true)
      await first.getByRole('button', { name: '查看已有模型任务', exact: true }).click()
      await first.getByRole('button', { name: '预览导入该任务建议', exact: true }).click()
      await expect(page.getByTestId('claim-review-preview')).toContainText('模型建议（语义未核验）')
      await confirm()
      await expect
        .poll(async () => (await read(context)).view.claims.find((claim) => claim.id === firstId)?.modelSuggestions.length)
        .toBe(1)
      const machine = (await read(context)).view.claims.find((claim) => claim.id === firstId)!.modelSuggestions[0]
      expect(machine).toMatchObject({ kind: 'model_suggestion', verdict: 'pending', semanticSupport: 'unverified' })
      await expect(first.getByRole('region', { name: '最新模型建议', exact: true })).toContainText('不是事实证明')
      // Every manual change is a separate confirmed version. Recording pending
      // at the end withdraws the current conclusion without deleting history.
      for (const [index, verdict] of (['supported', 'contradicted', 'not_found', 'pending'] as const).entries()) {
        const reset = first.getByRole('button', { name: '清空此草稿并使用当前版本', exact: true })
        if (await reset.count()) await reset.click()
        await first.getByLabel('人工结论', { exact: true }).selectOption(verdict)
        await first
          .getByLabel('人工核对依据', { exact: true })
          .fill(`CONTROLLED_HUMAN_REVIEW_${verdict}: scope and conditions remain explicit.`)
        const before = (await read(context)).view.claims.find((claim) => claim.id === firstId)!
        await first.getByRole('button', { name: '预览人工结论', exact: true }).click()
        expect((await read(context)).view.claims.find((claim) => claim.id === firstId)?.version).toBe(before.version)
        await confirm()
        await expect.poll(async () => (await read(context)).view.claims.find((claim) => claim.id === firstId)?.version).toBe(index + 2)
        const changed = (await read(context)).view.claims.find((claim) => claim.id === firstId)!
        expect(changed.conclusion).toBe(verdict)
        expect(changed.modelSuggestions).toEqual([machine])
        expect(changed.humanConclusions[0]).toMatchObject({ kind: 'human_conclusion', verdict, semanticSupport: 'unverified' })
      }
      await first.getByRole('button', { name: '打开完整历史首页', exact: true }).click()
      await expect(first.getByTestId('claim-paged-history')).toContainText('CONTROLLED_HUMAN_REVIEW_supported')
      await expect(first.getByTestId('claim-paged-history')).toContainText('CONTROLLED_HUMAN_REVIEW_pending')
      await select(0, split)
      await fillContext(false, true)
      await form.getByRole('button', { name: '预览保存论断', exact: true }).click()
      await confirm()
      await expect(page.getByTestId('claim-review-item')).toHaveCount(3)
      const claims = page.getByTestId('claim-review-item')
      await claims.nth(0).getByLabel('加入比较', { exact: true }).check()
      await claims.nth(1).getByLabel('加入比较', { exact: true }).check()
      await form.getByRole('button', { name: '预览条件与时效比较', exact: true }).click()
      await expect(page.getByTestId('claim-review-preview')).toContainText('适用条件不同')
      await expect(page.getByTestId('claim-review-preview')).toContainText('不重叠')
      await confirm()
      await claims.nth(1).getByLabel('加入比较', { exact: true }).uncheck()
      await claims.nth(2).getByLabel('加入比较', { exact: true }).check()
      await form.getByRole('button', { name: '预览条件与时效比较', exact: true }).click()
      await expect(page.getByTestId('claim-review-preview')).toContainText('条件信息不全，待确认')
      await confirm()
      const reviewed = await read(context)
      expect(reviewed.view.claims[1]).toMatchObject({ conclusion: 'pending', content: { evidence: [] } })
      expect(reviewed.view.claims[2]).toMatchObject({
        conclusion: 'pending',
        content: { context: { condition: { state: 'unknown' }, effectiveTime: { state: 'unknown' } } }
      })
      expect(reviewed.view.conflicts).toHaveLength(2)
      expect(reviewed.view.conflicts.map((conflict) => conflict.comparison?.state).sort()).toEqual(['conditions_differ', 'pending'])
      expect(
        reviewed.view.conflicts.every(
          (conflict) => conflict.comparison?.automaticResolution === null && conflict.comparison.semanticSupport === 'unverified'
        )
      ).toBe(true)
      const transport = await readRetainedTraceTransport(context.app)
      expect(transport).toMatchObject({ loopbackRequests: 2, outboundDenied: 0 })
      await info.attach('q7-claims-and-conditions-before-restart', {
        body: JSON.stringify({
          kind: 'controlled-loopback-formal-claim-work-and-human-governance',
          realProviderCalled: false,
          qualityAccepted: false,
          humanAccepted: false,
          reviewed,
          machine,
          transport
        }),
        contentType: 'application/json'
      })
      await page.getByTestId('knowledge-health-center').getByRole('tab', { name: '检索调试', exact: true }).click()
      await expect(page.getByTestId('health-leave-decision')).toBeVisible()
      await page.getByTestId('health-leave-decision').getByRole('button', { name: '放弃草稿并离开', exact: true }).click()
    },
    async afterRestart(context) {
      await open(context)
      await expect(context.page.getByTestId('claim-review-item')).toHaveCount(3)
      await expect(context.page.getByTestId('claim-conflict-item')).toHaveCount(2)
      const restored = await read(context)
      expect(restored.view.claims[0]).toMatchObject({
        version: 5,
        conclusion: 'pending',
        modelSuggestions: [{ verdict: 'pending', semanticSupport: 'unverified' }]
      })
      await context.page.getByTestId('claim-review-item').first().getByRole('button', { name: '打开完整历史首页', exact: true }).click()
      await expect(context.page.getByTestId('claim-review-item').first()).toContainText('CONTROLLED_HUMAN_REVIEW_supported')
      await checkHealthIncrementalAccessibility({
        app: context.app,
        page: context.page,
        info,
        name: 'q7-claims-conflicts',
        surface: context.page.getByTestId('claim-workspace')
      })
    },
    async afterRevocation(context) {
      await expect(context.page.locator('body')).not.toContainText('CONTROLLED_HUMAN_REVIEW_supported')
      await expect
        .poll(() =>
          context.page
            .locator('input, textarea')
            .evaluateAll((elements) =>
              elements.some((element) =>
                (element as HTMLInputElement | HTMLTextAreaElement).value.includes('CONTROLLED_HUMAN_REVIEW_supported')
              )
            )
        )
        .toBe(false)
      const denied = await read(context)
      expect(denied.view).toMatchObject({ state: 'unavailable', answer: null, evidenceOptions: [] })
      expect(
        denied.view.claims.every((claim) => claim.content === null && !claim.modelSuggestions.length && !claim.humanConclusions.length)
      ).toBe(true)
      const transport = await readRetainedTraceTransport(context.app)
      expect(transport).toMatchObject({ loopbackRequests: 0, outboundDenied: 0 })
      await info.attach('q7-claims-after-authority-retirement', {
        body: JSON.stringify({ realProviderCalled: false, qualityAccepted: false, humanAccepted: false, denied, transport }),
        contentType: 'application/json'
      })
    }
  })
})

// Existing local resources are required; this test never downloads or substitutes
// an embedding engine and does not request the separate health application.
// eslint-disable-next-line no-empty-pattern
test('Q7 F33: actual frozen retrieval plans clone one member strategy, expose paired regression and keep paused cells unscored', async ({}, info) => {
  skipWithoutLlamaRuntime()
  test.setTimeout(360_000)
  const directory = await mkdtemp(join(tmpdir(), 'q7-native-experiment-')),
    helper = join(directory, 'experiment-evidence.cjs'),
    file = join(directory, 'experiment-original.txt'),
    original = 'PRESSURE_ROW Pressure is 12 kPa.\n\nTHERMAL_ROW Thermal limit is 40 C.\n',
    originalHash = createHash('sha256').update(original).digest('hex'),
    actual = <T>(result: HealthResult<T>): T => {
      if (!result.ok) throw new Error(result.error.code)
      return result.data
    }
  let app: ElectronApplication | undefined,
    passed = false
  await writeFile(file, original, { mode: 0o444, flag: 'wx' })
  await build({
    stdin: {
      contents:
        "export {prepareSemanticEmbeddingResources} from './e2e/fixtures/ragSemanticEvidence'; export {prepareExperimentSubset,inspectExperimentEvidence} from './e2e/fixtures/knowledgeHealthEnhancementsEvidence'",
      resolveDir: process.cwd(),
      loader: 'ts'
    },
    outfile: helper,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@shared': join(process.cwd(), 'src/shared') },
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(join(process.cwd(), 'package.json'))});` }
  })
  try {
    app = await launchRagApp(directory, '')
    const page = await app.firstWindow()
    await page.waitForSelector('nav')
    await installZeroProviderFence(app)
    await app.evaluate(
      async (_electron, helper) =>
        process.getBuiltinModule('node:module').createRequire(helper)(helper).prepareSemanticEmbeddingResources(),
      helper
    )
    await page.evaluate(async () => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({
        ai: { ...settings.ai, localCompute: 'cpu', embedding: { mode: 'local', providerId: null, model: null } }
      })
      await window.jiwei.embedding.installLocal()
    })
    const source = (await page.evaluate((file) => window.jiwei.sources.importPaths([file]), file)).imported[0]
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.sources.indexStatus(id), source.id)).serving, { timeout: 120_000 })
      .toBe('ready')
    const vaultId = (await page.evaluate(() => window.jiwei.vaults.list())).find((vault) => vault.active)!.id,
      ref = { vaultId, entityType: 'source' as const, entityId: source.id },
      prepared = (await app.evaluate(
        ({ app }, input) => {
          const fs = process.getBuiltinModule('node:fs'),
            path = process.getBuiltinModule('node:path'),
            config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8')),
            dbPath = path.join(config.dataDir, 'jiwei.db'),
            fixture = process.getBuiltinModule('node:module').createRequire(input.helper)(input.helper)
          return { dbPath, ...fixture.prepareExperimentSubset(dbPath, input.vaultId, input.sourceId) }
        },
        { helper, vaultId, sourceId: source.id }
      )) as ReturnType<typeof prepareExperimentSubset> & { dbPath: string },
      inspect = () =>
        app!.evaluate(
          (_electron, input) =>
            process.getBuiltinModule('node:module').createRequire(input.helper)(input.helper).inspectExperimentEvidence(input.dbPath),
          { helper, dbPath: prepared.dbPath }
        ) as Promise<ReturnType<typeof inspectExperimentEvidence>>,
      mapping = actual(
        await page.evaluate((input) => window.jiwei.knowledgeHealth.unitMap(input), { ref, revisionId: prepared.revisionId, pageSize: 100 })
      )
    expect(prepared.subsetLexicalN).toBeLessThan(prepared.originalLexicalN)
    const cases: DatasetCaseDraft[] = ['PRESSURE_ROW', 'THERMAL_ROW'].map((marker, index) => {
      const native = mapping.texts.find((item) => item.text.includes(marker) && !item.text.includes(index ? 'PRESSURE_ROW' : 'THERMAL_ROW'))
      if (!native || native.span.location.kind !== 'text') throw new Error('ACTUAL_DISTINCT_NATIVE_ORIGINAL_TEXT_RANGE_REQUIRED')
      const { start, end } = native.span.location
      if (!original.slice(start, end).includes(marker)) throw new Error('INDEPENDENT_ORIGINAL_RANGE_MISMATCH')
      return {
        id: uuidv7(),
        question: index ? 'What is the THERMAL_ROW thermal limit?' : 'What is the PRESSURE_ROW pressure?',
        scenario: 'native-member-strategy',
        format: 'text',
        scope: [ref],
        expectedAnswer: index ? '40 C' : '12 kPa',
        requiresEvidence: true,
        pendingEvidence: [],
        mustPass: false,
        authorRef: null,
        annotationStatus: 'machine_suggested',
        expectedEvidence: [
          {
            id: uuidv7(),
            datasetSourceKey: 'original',
            rootRef: ref,
            originalHash,
            nativeSpans: [{ rootRef: ref, originalHash, location: { kind: 'text', start, end, precision: 'exact' } }],
            fact: index ? '40 C' : '12 kPa',
            fieldAssertions: [],
            requiredContext: [],
            equivalencePolicy: { version: 'strict-v1', acceptedExpressions: [] },
            humanOrigin: null
          }
        ],
        rubric: {
          version: 'native-retrieval-coordinate-v1',
          criteria: [
            {
              id: uuidv7(),
              description: 'Return the actual retained original range; no answer-quality judgment.',
              required: true,
              weight: 1
            }
          ]
        }
      }
    })
    const draft = actual(
        await page.evaluate((input) => window.jiwei.knowledgeHealth.saveDataset(input), {
          vaultId,
          name: 'Q7 native frozen member comparison',
          expectedVersion: 0,
          cases
        })
      ),
      confirmed = actual(
        await page.evaluate((input) => window.jiwei.knowledgeHealth.confirmDataset(input), {
          vaultId,
          draftVersionId: draft.versionId,
          contentHash: draft.contentHash,
          confirmed: true as const,
          basis: 'Automated coordinate-fixture confirmation; no independent human or answer quality acceptance.'
        })
      ),
      frozen = actual(
        await page.evaluate((input) => window.jiwei.knowledgeHealth.freezeDataset(input), {
          vaultId,
          draftVersionId: confirmed.versionId,
          contentHash: confirmed.contentHash
        })
      ),
      frozenDetail = actual(
        await page.evaluate((input) => window.jiwei.knowledgeHealth.datasetDetail(input), {
          vaultId,
          datasetId: frozen.datasetId,
          versionId: frozen.versionId,
          purpose: 'edit' as const,
          pageSize: 100
        })
      ),
      policy = actual(
        await page.evaluate((input) => window.jiwei.knowledgeHealth.saveGatePolicy(input), {
          vaultId,
          rules: {
            mandatoryChecks: ['integrity' as const, 'coverage' as const],
            mustPassCaseRules: [
              {
                caseId: frozenDetail.cases.items[0].caseId,
                metric: 'evidence_recall',
                direction: 'at_least' as const,
                threshold: 1,
                minimumSamples: 1
              }
            ],
            scenarioThresholds: []
          }
        })
      )
    const previewInput = {
      vaultId,
      datasetVersionId: frozen.versionId,
      candidateManifestId: prepared.baseManifestId,
      repetitions: 3,
      // Two cases × three repetitions reserve the actual local protocol's
      // per-cell generation cap. This permits no paid/provider generation.
      budget: { maxTokens: 6 * 65536, maxModelCalls: 6 * 8, maxDurationMs: 120000, maxCost: 0, currency: 'USD' as const },
      gatePolicyVersion: policy.id
    }
    expect(
      await page.evaluate((input) => window.jiwei.knowledgeHealth.previewRetrievalEvaluation(input), {
        ...previewInput,
        budget: { ...previewInput.budget, maxTokens: 262144 }
      })
    ).toMatchObject({ ok: false, error: { code: 'RESOURCE_LIMIT' } })
    expect((await inspect()).plans).toHaveLength(0)
    const preview = actual(await page.evaluate((input) => window.jiwei.knowledgeHealth.previewRetrievalEvaluation(input), previewInput))
    expect((await inspect()).plans).toHaveLength(0)
    const sourceWork = actual(
      await page.evaluate((input) => window.jiwei.knowledgeHealth.confirmWork(input), {
        previewToken: preview.previewToken,
        idempotencyKey: uuidv7()
      })
    )
    await expect
      .poll(async () => (await page.evaluate(() => window.jiwei.jobs.list())).find((job) => job.id === sourceWork.jobId)?.status, {
        timeout: 120_000
      })
      .toBe('done')
    const sourceStatus = actual(
      await page.evaluate((input) => window.jiwei.knowledgeHealth.workStatus(input), { vaultId, jobId: sourceWork.jobId })
    )
    if (!('kind' in sourceStatus) || sourceStatus.kind !== 'evaluate' || !sourceStatus.evalRunId || !sourceStatus.evalPlanId)
      throw new Error('ACTUAL_FROZEN_EVALUATION_REQUIRED')
    const sourceReport = actual(
      await page.evaluate((input) => window.jiwei.knowledgeHealth.evaluationDetail(input), {
        vaultId,
        evalRunId: sourceStatus.evalRunId,
        pageSize: 100
      })
    )
    if (!sourceReport.plan) throw new Error('ACTUAL_SOURCE_PLAN_REQUIRED')
    const configurationId = sourceReport.plan.configurations[0].id,
      sourceSnapshot = (await inspect()).plans.find((plan) => plan.id === sourceStatus.evalPlanId)!
    expect(sourceReport.matrix?.frozenN).toBe(6)
    const center = await openHealthTab(page, '质量评测')
    await center.getByRole('radio', { name: '专业', exact: true }).click()
    await center.getByTestId('dataset-open').click()
    await center.locator('#dataset-version').selectOption(frozen.versionId)
    await center.getByTestId('gate-choose-index').click()
    await center.locator('#gate-source').selectOption(JSON.stringify([vaultId, 'source', source.id]))
    await center.locator('#gate-manifest').selectOption(prepared.baseManifestId)
    await center.locator('#gate-evaluation-run').selectOption(sourceStatus.evalRunId)
    const diagnostic = await exportHealthSafeSummary(
      app,
      center.getByTestId('evaluation-report'),
      info.outputPath('evaluation-diagnostic.json')
    )
    expect(JSON.parse(diagnostic)).toEqual({
      format: 1,
      mode: 'safe_summary',
      summary: { target: 'evaluation', status: 'unavailable', reason: 'DEPENDENCIES_UNPROVEN', evidence: 'omitted' }
    })
    expect(diagnostic).not.toContain(sourceStatus.evalRunId)
    expect(diagnostic).not.toContain(original)
    const work = center.getByTestId('experiment-workspace')
    await expect(work).toBeVisible()
    await work.getByTestId('experiment-change').selectOption('generation')
    await expect(work.getByText('请先运行回答评测，再比较生成模型。')).toBeVisible()
    await expect(work.getByTestId('experiment-clone-prepare')).toBeDisabled()
    await work.getByTestId('experiment-open-evaluation-setup').click()
    await expect(center.getByTestId('evaluation-run-setup')).toBeFocused()
    await work.getByTestId('experiment-change').selectOption('manifest')
    await work.getByTestId('experiment-manifest').selectOption(prepared.subsetManifestId)
    await work.getByTestId('experiment-clone-prepare').click()
    await expect(work.getByTestId('experiment-clone-preview')).toContainText('单变量条件有实际依据')
    await expect(work.getByTestId('experiment-clone-preview')).toContainText('检索策略与成员')
    const cost = work.getByTestId('experiment-actual-cost')
    const details = cost.locator('details')
    const toggle = details.locator('summary')
    await expect(cost).toContainText('运行实验后才会记录实际费用。')
    await expect(details).toHaveJSProperty('open', false)
    expect(await cost.ariaSnapshot()).not.toContain('EVALUATION_NOT_EXECUTED')
    await toggle.click()
    await expect(details).toHaveJSProperty('open', true)
    expect(await cost.ariaSnapshot()).toContain('EVALUATION_NOT_EXECUTED')
    await toggle.click()
    expect((await inspect()).runs).toHaveLength(1)
    expect((await inspect()).plans.find((plan) => plan.id === sourceStatus.evalPlanId)).toEqual(sourceSnapshot)
    await work.getByTestId('experiment-clone-confirm').click()
    await expect.poll(async () => (await inspect()).runs.length).toBe(2)
    const clone = (await inspect()).runs.find((run) => run.id !== sourceStatus.evalRunId)!
    await expect
      .poll(async () => (await page.evaluate(() => window.jiwei.jobs.list())).find((job) => job.id === clone.job_id)?.status, {
        timeout: 120_000
      })
      .toBe('done')
    const comparisonInput = {
        vaultId,
        left: { evalRunId: sourceStatus.evalRunId, configurationId },
        right: { evalRunId: clone.id, configurationId },
        pageSize: 100
      },
      comparison = actual(await page.evaluate((input) => window.jiwei.knowledgeHealth.readExperimentComparison(input), comparisonInput))
    expect(comparison.controls).toMatchObject({ state: 'single_variable', variable: 'strategy', changedVariables: ['strategy'] })
    expect(comparison.counts).toMatchObject({ leftFrozenN: 6, rightFrozenN: 6, pairSlots: 6 })
    expect(comparison.counts.regressedN).toBeGreaterThan(0)
    expect(comparison.rows.items.some((row) => row.state === 'regressed' && row.delta! < 0)).toBe(true)
    await expect(work.getByTestId('experiment-case-row')).toHaveCount(6)
    await expect(work.getByTestId('experiment-case-open').first()).toHaveText(/^第 [1-9]\d* 题$/)
    await expect(work.getByTestId('experiment-comparison')).toContainText('退步')
    await checkHealthIncrementalAccessibility({ app, page, info, name: 'frozen-experiment', surface: work })
    await work.getByTestId('experiment-another-clone').click()
    await work.getByTestId('experiment-change').selectOption('none')
    await work.getByTestId('experiment-clone-prepare').click()
    await expect(work.getByTestId('experiment-clone-preview')).toContainText('NO_CHANGED_VARIABLE')
    await expect(work.getByTestId('experiment-clone-preview')).toContainText('不能称为单变量 A/B')
    const beforePauseClone = await inspect()
    expect(beforePauseClone.runs).toHaveLength(2)
    await work.getByTestId('experiment-clone-confirm').click()
    await expect.poll(async () => (await inspect()).runs.length).toBe(3)
    const paused = (await inspect()).runs.find((run) => !beforePauseClone.runs.some((old) => old.id === run.id))!
    actual(
      await page.evaluate((input) => window.jiwei.knowledgeHealth.taskAction(input), {
        vaultId,
        jobId: paused.job_id,
        action: 'pause' as const
      })
    )
    await expect
      .poll(async () => {
        const status = actual(
          await page.evaluate((input) => window.jiwei.knowledgeHealth.workStatus(input), { vaultId, jobId: paused.job_id })
        )
        return 'kind' in status && status.kind === 'evaluate' && status.status === 'paused' && status.allowedActions.includes('resume')
      })
      .toBe(true)
    const incomplete = actual(
      await page.evaluate((input) => window.jiwei.knowledgeHealth.readExperimentComparison(input), {
        ...comparisonInput,
        right: { evalRunId: paused.id, configurationId }
      })
    )
    expect(incomplete.controls.state).toBe('incomparable')
    expect(incomplete.counts).toMatchObject({ leftFrozenN: 6, rightFrozenN: 6, pairSlots: 6 })
    const notRun = incomplete.rows.items.filter((row) => row.right?.status === 'not_run')
    expect(notRun.length).toBeGreaterThan(0)
    expect(notRun.every((row) => row.right?.effectiveScore === null && row.delta === null)).toBe(true)
    await expect(work.getByTestId('experiment-overall-delta')).toContainText('不可比较')
    const after = await inspect(),
      network = await readZeroProviderFence(app)
    expect(after.plans.find((plan) => plan.id === sourceStatus.evalPlanId)).toEqual(sourceSnapshot)
    expect(after.activeHash).toBe(prepared.baseline.activeHash)
    expect(after.publicationN).toBe(prepared.baseline.publicationN)
    expect(after.modelAttempts).toBe(0)
    expect(after.changesAfter).toEqual(after.changesBefore)
    expect(network.outboundDenied).toBe(0)
    expect(await page.evaluate(() => window.jiwei.providers.list())).toEqual([])
    actual(
      await page.evaluate((input) => window.jiwei.knowledgeHealth.taskAction(input), {
        vaultId,
        jobId: paused.job_id,
        action: 'cancel' as const
      })
    )
    await info.attach('q7-native-frozen-retrieval-experiment', {
      body: JSON.stringify({
        kind: 'native-real-retrieval-diagnostic-not-answer-quality',
        realProviderCalled: false,
        qualityAccepted: false,
        humanAccepted: false,
        originalHash,
        sourceSnapshot,
        subset: prepared,
        comparison,
        incomplete,
        notRunN: notRun.length,
        after,
        network
      }),
      contentType: 'application/json'
    })
    await page.keyboard.press('Escape')
    if (await page.getByTestId('health-leave-decision').count())
      await page.getByTestId('health-leave-decision').getByRole('button', { name: '放弃草稿并离开', exact: true }).click()
    await expect(page.getByTestId('settings-dialog')).toHaveCount(0)
    passed = true
  } finally {
    if (app) await closeHealthApplication(app, !passed)
    // Passed runs retain their compact Playwright attachments. Their copied
    // model/runtime cache and SQLite process files are immediately released.
    if (passed) await rm(directory, { recursive: true, force: true })
  }
})
