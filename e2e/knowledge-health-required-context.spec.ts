import { test, expect } from '@playwright/test'
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import { launchRagApp } from './fixtures/ragApp'
import type * as Evidence from './fixtures/knowledgeHealthRequiredContextEvidence'

test.skip(process.env.JIWEI_REQUIRED_CONTEXT_MODEL_TEST !== '1', 'Explicit installed-model required context guard verification')

// eslint-disable-next-line no-empty-pattern
test('disabling a human-required table header blocks correction before publication while the nonempty ordinary index still serves', async ({}, testInfo) => {
  test.setTimeout(180_000)
  const directory = testInfo.outputPath('app'),
    input = join(directory, 'required-context.csv'),
    helper = join(directory, 'required-context-evidence.cjs'),
    original = 'record,power,condition\r\nCONTEXT-017,13 kW,Read the original column header.\r\n',
    originalHash = createHash('sha256').update(original).digest('hex'),
    events: object[] = []
  mkdirSync(directory, { recursive: true })
  writeFileSync(input, original, { flag: 'wx' })
  await build({
    entryPoints: ['e2e/fixtures/knowledgeHealthRequiredContextEvidence.ts'],
    outfile: helper,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@shared': resolve('src/shared') },
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(resolve('package.json'))});` }
  })
  const app = await launchRagApp(directory, '')
  try {
    const page = await app.firstWindow()
    await page.waitForSelector('nav')
    const resources: Awaited<ReturnType<typeof Evidence.assertSemanticEmbeddingResources>> = await app.evaluate(
      (_electron, helper) => process.getBuiltinModule('module').createRequire(helper)(helper).assertSemanticEmbeddingResources(),
      helper
    )
    events.push({ stage: 'existing-isolated-resources-verified', resources })
    await page.evaluate(async () => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({
        ai: { ...settings.ai, localCompute: 'cpu', embedding: { mode: 'local', providerId: null, model: null } }
      })
      await window.jiwei.embedding.installLocal()
    })
    const imported = await page.evaluate((input) => window.jiwei.sources.importPaths([input]), input)
    expect(imported.imported).toHaveLength(1)
    const sourceId = imported.imported[0].id
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.sources.indexStatus(id), sourceId)).serving, { timeout: 120_000 })
      .toBe('ready')
    const location = await app.evaluate(({ app }) => {
      const fs = process.getBuiltinModule('fs'),
        path = process.getBuiltinModule('path'),
        config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8'))
      return {
        dbPath: path.join(config.dataDir, 'jiwei.db'),
        vaultId: config.vaults.find((vault: { path: string }) => vault.path === config.dataDir).id as string
      }
    })
    const ref = { vaultId: location.vaultId, entityType: 'source' as const, entityId: sourceId },
      workspace = await page.evaluate((ref) => window.jiwei.knowledgeHealth.loadParsingWorkspace({ ref }), ref)
    if (!workspace.ok || !workspace.data.activeRevisionId) throw new Error('ORDINARY_NONEMPTY_BASELINE_UNAVAILABLE')
    const revisionId = workspace.data.activeRevisionId,
      mapping = await page.evaluate((input) => window.jiwei.knowledgeHealth.unitMap(input), { ref, revisionId, pageSize: 100 })
    if (!mapping.ok) throw new Error(mapping.error.code)
    events.push({ stage: 'real-native-unit-mapping', mapping: mapping.data })
    const target = mapping.data.texts.find((text) => text.text === 'power'),
      source = mapping.data.texts.find((text) => text.text === 'CONTEXT-017'),
      sourceUnit = mapping.data.units.items.find(
        (unit) => unit.kind === 'record' && unit.orderedSpans.some((span) => span.unitId === source?.span.unitId)
      ),
      targetUnit = mapping.data.units.items.find(
        (unit) => unit.kind === 'record' && unit.orderedSpans.some((span) => span.unitId === target?.span.unitId)
      )
    if (!target?.span.textRange || !source?.span.textRange || !sourceUnit || !targetUnit) throw new Error('REAL_CSV_RECORD_ANCHORS_MISSING')
    const inspect = (): Promise<ReturnType<typeof Evidence.inspectRequiredContextMetadata>> =>
        app.evaluate(
          (_electron, p) =>
            process.getBuiltinModule('module').createRequire(p.helper)(p.helper).inspectRequiredContextMetadata(p.dbPath, p.vaultId),
          { helper, ...location }
        ),
      physical = (): Promise<ReturnType<typeof Evidence.inspectSemanticPhysical>> =>
        app.evaluate(
          (_electron, p) => process.getBuiltinModule('module').createRequire(p.helper)(p.helper).inspectSemanticPhysical(p.dbPath, p.ref),
          { helper, ...location, ref }
        ),
      search = () =>
        page.evaluate((id) => window.jiwei.knowledge.search('CONTEXT-017 power', { type: 'items', notes: [], sources: [id] }, 8), sourceId),
      before = await inspect(),
      beforePhysical = await physical(),
      beforeIndex = await page.evaluate((id) => window.jiwei.sources.indexStatus(id), sourceId),
      beforeHits = await search()
    expect(before.providerCount).toBe(0)
    expect(before.active.length).toBeGreaterThan(0)
    expect(before.humanRevisions).toEqual([])
    expect(before.correctionJobs).toEqual([])
    expect(beforePhysical?.readyProjectionIds.length).toBeGreaterThan(0)
    expect(beforePhysical?.vectorErrors).toEqual([])
    expect(beforeIndex.embedded).toBeGreaterThan(0)
    expect(beforeHits.some((hit) => hit.text.includes('13 kW') && hit.evidence?.versionId === revisionId)).toBe(true)
    events.push({
      stage: 'nonempty-ordinary-serving-baseline',
      metadata: before,
      physical: beforePhysical,
      index: beforeIndex,
      hits: beforeHits
    })
    const check = await page.evaluate(
      (ref) =>
        window.jiwei.knowledgeHealth.startCheck({
          scope: { type: 'current' },
          selection: { type: 'ids', refs: [ref] },
          detectorSet: ['processing']
        }),
      ref
    )
    if (!check.ok) throw new Error(check.error.code)
    await expect
      .poll(async () => (await page.evaluate(() => window.jiwei.jobs.list())).find((job) => job.id === check.data.jobId)?.status)
      .toBe('done')
    await page.setViewportSize({ width: 1120, height: 1000 })
    await page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
    await page.getByTestId('settings-dialog').locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
    await page.getByTestId('knowledge-health-center').getByRole('tab', { name: '解析与切片', exact: true }).click()
    await page.getByLabel('选择来源', { exact: true }).selectOption(JSON.stringify([ref.vaultId, ref.entityType, ref.entityId]))
    const editor = page.getByTestId('health-parsing-editor'),
      chunks = editor.getByTestId('health-chunk-editor'),
      save = editor.getByRole('button', { name: '保存草稿', exact: true }),
      openContext = async () => {
        const summary = chunks.locator('summary').filter({ hasText: /^关联上下文/ })
        if (!(await summary.evaluate((element) => (element.parentElement as HTMLDetailsElement).open))) await summary.click()
      },
      editContext = async (edit: () => Promise<unknown>) => {
        await expect(async () => {
          await openContext()
          await edit()
        }).toPass({ timeout: 5000 })
      }
    await editor.getByTestId('health-chunk-list').locator(`[data-semantic-unit="${sourceUnit.unitId}"]`).click()
    await expect(chunks.getByTestId('health-selected-chunk')).toContainText('CONTEXT-017')
    await expect(chunks.getByRole('switch', { name: '参与检索', exact: true })).toBeEnabled()
    await editContext(() => chunks.getByLabel('关系类型', { exact: true }).selectOption('requires_header', { timeout: 500 }))
    await editContext(() => chunks.getByLabel('关联目标', { exact: true }).selectOption(target.span.unitId, { timeout: 500 }))
    await editContext(() =>
      chunks.getByLabel('核对依据', { exact: true }).fill('此数据行的功率必须读取同源 power 表头。', { timeout: 500 })
    )
    await openContext()
    await chunks.getByRole('button', { name: '添加关系', exact: true }).click()
    await expect(save).toBeEnabled()
    await editor.getByTestId('health-chunk-list').locator(`[data-semantic-unit="${targetUnit.unitId}"]`).click()
    await expect(chunks.getByTestId('health-selected-chunk')).toContainText('condition')
    await expect(chunks.getByRole('switch', { name: '参与检索', exact: true })).toBeEnabled()
    await chunks.getByRole('switch', { name: '参与检索', exact: true }).click()
    await expect(chunks.getByRole('switch', { name: '参与检索', exact: true })).not.toBeChecked()
    await save.click()
    await expect(editor).toContainText('草稿已保存，尚未生效')
    const saved = await page.evaluate((input) => window.jiwei.knowledgeHealth.loadDraft(input), { ref, baseRevisionId: revisionId })
    if (!saved.ok || !saved.data) throw new Error('REAL_UI_REQUIRED_CONTEXT_DRAFT_MISSING')
    expect(saved.data.patches).toHaveLength(2)
    expect(saved.data.patches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'relation_edit',
          edit: expect.objectContaining({ action: 'add', relationType: 'requires_header' })
        }),
        expect.objectContaining({ type: 'chunk_toggle', enabled: false })
      ])
    )
    const preview = await page.evaluate((input) => window.jiwei.knowledgeHealth.previewChange(input), {
      draftId: saved.data.draftId,
      expectedEditSequence: saved.data.editSequence
    })
    if (!preview.ok) throw new Error(preview.error.code)
    expect(preview.data.projectionChanges).toMatchObject({
      state: 'unavailable',
      reasonCode: 'PROJECTION_REQUIRED_CONTEXT_DISABLED',
      count: { state: 'unknown', value: null }
    })
    expect(
      preview.data.logicalChanges
        .flatMap((change) => change.after?.relations ?? [])
        .some(
          (edge) =>
            edge.type === 'requires_header' &&
            edge.basis === 'human' &&
            edge.validationState === 'confirmed' &&
            edge.from.unitId === source.span.unitId &&
            edge.to.unitId === target.span.unitId
        )
    ).toBe(true)
    const confirmation = await page.evaluate((input) => window.jiwei.knowledgeHealth.confirmChange(input), {
      previewToken: preview.data.previewToken,
      idempotencyKey: 'required-context-disabled-' + uuidv7()
    })
    expect(confirmation).toMatchObject({ ok: false, error: { code: 'UNSUPPORTED' } })
    await editor.getByRole('button', { name: '预览全部修改并重建', exact: true }).click()
    const dialog = page.getByTestId('health-change-preview')
    await expect(dialog).toBeVisible()
    await expect(dialog).toContainText('PROJECTION_REQUIRED_CONTEXT_DISABLED')
    await expect(dialog.getByRole('button', { name: '确认并构建候选', exact: true })).toBeDisabled()
    events.push({ stage: 'real-human-required-disabled-dependency-preview-and-confirm-rejected', saved, preview, confirmation })
    const after = await inspect(),
      afterPhysical = await physical(),
      afterHits = await search(),
      afterIndex = await page.evaluate((id) => window.jiwei.sources.indexStatus(id), sourceId)
    expect(after).toEqual(before)
    expect(afterPhysical).toEqual(beforePhysical)
    expect(afterIndex.serving).toBe('ready')
    expect(afterHits.some((hit) => hit.text.includes('13 kW') && hit.evidence?.versionId === revisionId)).toBe(true)
    expect(afterHits.every((hit) => hit.parentId === sourceId)).toBe(true)
    expect(createHash('sha256').update(readFileSync(input)).digest('hex')).toBe(originalHash)
    events.push({
      stage: 'old-nonempty-active-and-retrieval-preserved',
      metadata: after,
      physical: afterPhysical,
      index: afterIndex,
      hits: afterHits,
      originalHash
    })
  } finally {
    await app.close()
    writeFileSync(
      testInfo.outputPath('required-context-observation.json'),
      JSON.stringify(
        {
          directory,
          originalHash,
          events,
          scope:
            'Real ordinary import and installed local model, with a header requirement added through the supported human relation UI; no invented parser relation, approved human revision, gate/score, publication or semantic quality claim.'
        },
        null,
        2
      ) + '\n'
    )
  }
})
