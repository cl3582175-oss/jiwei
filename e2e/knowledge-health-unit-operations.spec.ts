import { test, expect, type ElectronApplication } from '@playwright/test'
import { build } from 'esbuild'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, relative, isAbsolute } from 'node:path'
import { launchRagApp } from './fixtures/ragApp'
import { closeHealthApplication } from './fixtures/knowledgeHealthApp'
import type * as Evidence from './fixtures/ragSemanticEvidence'
import { skipWithoutLlamaRuntime } from './fixtures/externalResources'

test.skip(process.env.JIWEI_INGEST_MODEL_TEST !== '1', 'Explicit existing local embedding resources')
test('ordinary parsing UI materializes split, merge, enable, order, hierarchy and nonadjacent relations, retaining their reparse history', async () => {
  skipWithoutLlamaRuntime()
  test.setTimeout(360_000)
  const directory = process.env.JIWEI_UNIT_OPERATIONS_OUTPUT
    ? resolve(process.env.JIWEI_UNIT_OPERATIONS_OUTPUT)
    : mkdtempSync(join(tmpdir(), 'rag-health-unit-operations-'))
  const offset = relative(resolve('.'), directory)
  if (!offset || (!offset.startsWith('..') && !isAbsolute(offset))) throw new Error('UNIT_OPERATIONS_EVIDENCE_MUST_BE_EXTERNAL')
  mkdirSync(directory, { recursive: true })
  const path = join(directory, 'original.txt'),
    texts = [
      'SPLIT-017 甲😀乙原始完整事实。',
      'MERGE-LEFT-017 original left fact.',
      'MERGE-RIGHT-017 original right condition.',
      'DISABLE-017 retained original fact.',
      'CONTEXT-017 rule needs the distant exception.',
      'ORDER-017 independent intervening fact.',
      'EXCEPTION-017 the distant explicit exception.'
    ],
    original = texts.join('\n\n'),
    splitAt = 12,
    helper = join(directory, 'unit-operations-evidence.cjs')
  writeFileSync(path, original, { flag: 'wx' })
  await build({
    entryPoints: ['e2e/fixtures/ragSemanticEvidence.ts'],
    outfile: helper,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@shared': resolve('src/shared') },
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(resolve('package.json'))});` }
  })
  let app: ElectronApplication | undefined = await launchRagApp(directory, ''),
    page = await app.firstWindow(),
    passed = false
  page.on('pageerror', (error) =>
    writeFileSync(join(directory, 'renderer-errors.txt'), (error.stack ?? error.message) + '\n', { flag: 'a' })
  )
  const owner = <T>(operation: string, args: unknown[]): Promise<T> =>
    app!.evaluate(
      (_electron, input) => {
        const evidence = process.getBuiltinModule('module').createRequire(input.helper)(input.helper)
        return evidence[input.operation](...input.args)
      },
      { helper, operation, args }
    )
  try {
    await page.waitForSelector('nav')
    await owner('prepareSemanticEmbeddingResources', [])
    await page.evaluate(async () => {
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({
        ai: { ...settings.ai, localCompute: 'cpu', embedding: { mode: 'local', providerId: null, model: null } }
      })
      await window.jiwei.embedding.installLocal()
    })
    const source = (await page.evaluate((path) => window.jiwei.sources.importPaths([path]), path)).imported[0],
      vaultId = (await page.evaluate(() => window.jiwei.vaults.list())).find((vault) => vault.active)!.id,
      ref = { vaultId, entityType: 'source' as const, entityId: source.id }
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.sources.indexStatus(id), source.id)).serving, { timeout: 120_000 })
      .toBe('ready')
    const workspace = await page.evaluate((ref) => window.jiwei.knowledgeHealth.loadParsingWorkspace({ ref }), ref)
    if (!workspace.ok || !workspace.data.activeRevisionId) throw new Error('No ordinary serving revision')
    const revisionId = workspace.data.activeRevisionId,
      view = await page.evaluate((input) => window.jiwei.knowledgeHealth.loadRepresentation(input), {
        ref,
        revisionId,
        view: 'machine' as const
      }),
      map = await page.evaluate((input) => window.jiwei.knowledgeHealth.unitMap(input), { ref, revisionId, pageSize: 100 })
    if (!view.ok || !view.data.sourceIR || !map.ok) throw new Error('Actual source representation missing')
    const nodes = texts.map((text) => view.data.sourceIR!.nodes.find((node) => node.text === text)!),
      units = nodes.map((node) =>
        map.data.units.items.find(
          (unit) => unit.projectionRole !== 'navigation' && unit.orderedSpans.some((span) => span.unitId === node.id)
        )!
      )
    expect(nodes.every(Boolean)).toBe(true)
    expect(new Set(units.map((unit) => unit.unitId)).size).toBe(texts.length)
    if (view.data.previewId)
      await page.evaluate((previewId) => window.jiwei.knowledgeHealth.releaseSourcePreview({ previewId }), view.data.previewId)
    const before = await owner<Awaited<ReturnType<typeof Evidence.inspectCandidate>>>('inspectCandidate', [directory])
    await page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
    await page.getByTestId('settings-dialog').locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
    await page.getByTestId('knowledge-health-center').getByRole('tab', { name: '解析与切片', exact: true }).click()
    await page.getByLabel('选择来源', { exact: true }).selectOption(JSON.stringify([vaultId, 'source', source.id]))
    const editor = () => page.getByTestId('health-parsing-editor'),
      chunk = () => editor().getByTestId('health-chunk-editor'),
      preview = () => page.getByTestId('health-change-preview'),
      select = async (index: number) => {
        await editor().locator(`[data-native-unit="${nodes[index].id}"]`).click()
        await expect(editor().getByTestId('health-selected-chunk')).toContainText(texts[index])
      },
      previewAll = async () => {
        await editor().getByRole('button', { name: '预览全部修改并重建', exact: true }).click()
        await expect(preview()).toBeVisible()
        await expect(preview().getByRole('button', { name: '确认并构建候选', exact: true })).toBeEnabled()
      },
      buildCandidate = async () => {
        const previousJobs = new Set((await page.evaluate(() => window.jiwei.jobs.list())).map((job) => job.id))
        await preview().getByRole('button', { name: '确认并构建候选', exact: true }).click()
        await expect(editor().getByTestId('health-candidate-state')).toHaveAttribute('data-state', 'done', { timeout: 120_000 })
        const job = (await page.evaluate(() => window.jiwei.jobs.list())).find(
          (job) => job.kind === 'health.correction' && !previousJobs.has(job.id)
        )!
        const result = await owner<Awaited<ReturnType<typeof Evidence.inspectCandidate>>>('inspectCandidate', [directory, job.id]),
          lineage = result.candidateLineage.find((row) => (row as { root_id: string }).root_id === source.id) as { revision_id: string }
        expect(result.active).toEqual(before.active)
        expect(result.candidateState).toEqual({ state: 'candidate_ready', purpose: 'health_correction' })
        return { result, revisionId: lineage.revision_id }
      }
    await select(0)
    await chunk().locator('summary').filter({ hasText: '拆分所选切片 / 合并相邻切片' }).click()
    await chunk().getByLabel('首个原件范围内的拆分字符位置', { exact: true }).fill(String(splitAt))
    await chunk().getByRole('button', { name: '拆分所选切片', exact: true }).click()
    await test.step('split preview', async () => {
      await previewAll()
      await preview().getByRole('button', { name: '取消预览', exact: true }).click()
    })
    await select(1)
    await chunk().locator('summary').filter({ hasText: '拆分所选切片 / 合并相邻切片' }).click()
    await chunk().getByLabel('相邻切片', { exact: true }).selectOption(units[2].unitId)
    await chunk().getByRole('button', { name: '合并相邻切片', exact: true }).click()
    await test.step('split and merge preview', async () => {
      await previewAll()
      await preview().getByRole('button', { name: '取消预览', exact: true }).click()
    })
    await select(3)
    await chunk().getByRole('switch', { name: '参与检索', exact: true }).click()
    await expect(chunk().getByRole('switch', { name: '参与检索', exact: true })).not.toBeChecked()
    await test.step('enabled-state preview', async () => {
      await previewAll()
      await preview().getByRole('button', { name: '取消预览', exact: true }).click()
    })
    await select(5)
    const structure = editor().getByTestId('health-structure-editor')
    await structure.locator('summary').filter({ hasText: '阅读顺序与层级' }).click()
    await structure.getByLabel('新位置', { exact: true }).selectOption('first')
    await structure.getByRole('button', { name: '加入草稿', exact: true }).click()
    await test.step('reading-order preview', async () => {
      await previewAll()
      await preview().getByRole('button', { name: '取消预览', exact: true }).click()
    })
    await select(6)
    await structure.locator('summary').filter({ hasText: '阅读顺序与层级' }).click()
    await structure.getByLabel('父级', { exact: true }).selectOption(view.data.sourceIR.nodes.find((node) => node.parentId === null)!.id)
    await structure.getByLabel('新位置', { exact: true }).selectOption('last')
    await structure.getByRole('button', { name: '加入草稿', exact: true }).click()
    await test.step('hierarchy preview', async () => {
      await previewAll()
      await preview().getByRole('button', { name: '取消预览', exact: true }).click()
    })
    await select(4)
    await chunk().locator('summary').filter({ hasText: '关联上下文' }).click()
    await chunk().getByLabel('关系类型', { exact: true }).selectOption('exception')
    await chunk().getByLabel('关联目标', { exact: true }).selectOption(nodes[6].id)
    await chunk().getByLabel('核对依据', { exact: true }).fill('The nonadjacent original exception is required to interpret this rule.')
    try {
      await chunk().getByRole('button', { name: '添加关系', exact: true }).click()
    } catch (error) {
      writeFileSync(
        join(directory, 'relation-ui-failure.json'),
        JSON.stringify(
          {
            buttons: await page
              .locator('button')
              .allTextContents()
              .catch(() => []),
            editor: await editor()
              .innerText({ timeout: 2000 })
              .catch(() => 'EDITOR_UNAVAILABLE'),
            error: error instanceof Error ? error.message : 'RELATION_UI_FAILED'
          },
          null,
          2
        ) + '\n',
        { flag: 'wx' }
      )
      throw error
    }
    await previewAll()
    const saved = await page.evaluate((input) => window.jiwei.knowledgeHealth.loadDraft(input), { ref, baseRevisionId: revisionId })
    if (!saved.ok || !saved.data) throw new Error('Whole operations draft missing')
    expect(saved.data.patches.map((patch) => patch.type).sort()).toEqual(
      ['chunk_split', 'chunk_merge', 'chunk_toggle', 'layout_order', 'structure_move', 'relation_edit'].sort()
    )
    for (const label of ['核对拆分边界', '核对合并约束', '核对启用状态', '核对阅读顺序', '核对结构移动'])
      await expect(preview()).toContainText(label)
    await preview().getByRole('button', { name: '取消预览', exact: true }).click()
    expect((await owner<Awaited<ReturnType<typeof Evidence.inspectCandidate>>>('inspectCandidate', [directory])).active).toEqual(
      before.active
    )
    await previewAll()
    const first = await buildCandidate(),
      corrected = await page.evaluate((input) => window.jiwei.knowledgeHealth.loadRepresentation(input), {
        ref,
        revisionId: first.revisionId,
        view: 'corrected' as const
      }),
      correctedMap = await page.evaluate((input) => window.jiwei.knowledgeHealth.unitMap(input), {
        ref,
        revisionId: first.revisionId,
        pageSize: 100
      })
    if (!corrected.ok || !corrected.data.sourceIR || !correctedMap.ok) throw new Error('Actual human candidate missing')
    const bodies = corrected.data.unitTexts?.map((item) => item.text) ?? []
    expect(bodies).toContain([...texts[0]].slice(0, splitAt).join(''))
    expect(bodies).toContain([...texts[0]].slice(splitAt).join(''))
    expect(bodies).toContain(texts[1] + '\n' + texts[2])
    expect(corrected.data.sourceIR.nodes.find((node) => node.text === texts[5])!.order).toBeLessThan(
      corrected.data.sourceIR.nodes.find((node) => node.text === texts[0])!.order
    )
    expect(corrected.data.sourceIR.nodes.find((node) => node.text === texts[6])!.parentId).toBe(
      corrected.data.sourceIR.nodes.find((node) => node.parentId === null)!.id
    )
    expect(
      correctedMap.data.units.items.some((unit) => !unit.enabled && unit.orderedSpans.some((span) => span.unitId === nodes[3].id))
    ).toBe(true)
    const edges = [...new Map(correctedMap.data.units.items.flatMap((unit) => unit.relations).map((edge) => [edge.id, edge])).values()]
    const added = edges.find((edge) => edge.type === 'exception')!
    expect(added).toMatchObject({ basis: 'human', validationState: 'confirmed', version: 1 })
    expect(added.from.unitId).toBe(nodes[4].id)
    expect(added.to.unitId).toBe(nodes[6].id)
    expect(first.result.correctionVectors?.encoded).toBeGreaterThan(0)
    if (corrected.data.previewId)
      await page.evaluate((previewId) => window.jiwei.knowledgeHealth.releaseSourcePreview({ previewId }), corrected.data.previewId)

    // Confirm and remove through real revision selection; neither operation may
    // erase the old human revision or accidentally publish its candidate.
    const relationRevisions: string[] = []
    let baseId = first.revisionId
    for (const action of ['confirm', 'remove'] as const) {
      await expect(page.locator(`#health-revision option[value="${baseId}"]`)).toHaveCount(1)
      await page.locator('#health-revision').selectOption(baseId)
      const leave = page.getByTestId('health-leave-decision')
      await expect(leave).toBeVisible()
      await leave.getByRole('button', { name: '保留草稿并离开', exact: true }).click()
      await expect(leave).toHaveCount(0)
      await expect(page.locator('#health-revision')).toHaveValue(baseId)
      await expect(editor().locator(`[data-native-unit="${nodes[4].id}"]`)).toBeVisible()
      await select(4)
      await chunk().locator('summary').filter({ hasText: '关联上下文' }).click()
      await chunk()
        .getByRole('button', { name: action === 'confirm' ? '确认为人工关系' : '删除关系', exact: true })
        .click()
      await previewAll()
      const draft = await page.evaluate((input) => window.jiwei.knowledgeHealth.loadDraft(input), { ref, baseRevisionId: baseId })
      if (!draft.ok || !draft.data) throw new Error('Relation edit draft missing')
      expect(draft.data.patches).toMatchObject([{ type: 'relation_edit', edit: { action, edgeId: added.id } }])
      const next = await buildCandidate(),
        map = await page.evaluate((input) => window.jiwei.knowledgeHealth.unitMap(input), {
          ref,
          revisionId: next.revisionId,
          pageSize: 100
        })
      if (!map.ok) throw new Error(map.error.code)
      const current = map.data.units.items.flatMap((unit) => unit.relations).find((edge) => edge.id === added.id)
      if (action === 'confirm') expect(current).toMatchObject({ version: 2, basis: 'human', validationState: 'confirmed' })
      else expect(current).toBeUndefined()
      relationRevisions.push(next.revisionId)
      baseId = next.revisionId
    }
    const historical = await page.evaluate((input) => window.jiwei.knowledgeHealth.unitMap(input), {
      ref,
      revisionId: first.revisionId,
      pageSize: 100
    })
    if (!historical.ok) throw new Error(historical.error.code)
    expect(historical.data.units.items.flatMap((unit) => unit.relations).find((edge) => edge.id === added.id)).toMatchObject({ version: 1 })
    const reparseJob = await owner<string>('queueCandidate', [directory, source.id])
    await expect
      .poll(async () => (await page.evaluate(() => window.jiwei.jobs.list())).find((job) => job.id === reparseJob)?.status, {
        timeout: 120_000
      })
      .toBe('done')
    const reparsed = await owner<Awaited<ReturnType<typeof Evidence.inspectCandidate>>>('inspectCandidate', [directory, reparseJob]),
      target = reparsed.candidateLineage.find((row) => (row as { root_id: string }).root_id === source.id) as { revision_id: string },
      retained = await page.evaluate((input) => window.jiwei.knowledgeHealth.loadDraft(input), {
        ref,
        baseRevisionId: revisionId,
        draftId: saved.data.draftId
      })
    if (!retained.ok || !retained.data) throw new Error('Retained operations draft missing')
    expect(retained.data.patches).toEqual(saved.data.patches)
    const inherited = await page.evaluate((input) => window.jiwei.knowledgeHealth.prepareOverrideRebase(input), {
      ref,
      candidateRevisionId: target.revision_id,
      sourceDraft: { draftId: retained.data.draftId, expectedEditSequence: retained.data.editSequence }
    })
    if (!inherited.ok) throw new Error(inherited.error.code)
    expect(inherited.data.validity).toBe('valid')
    const inheritedDraft = await page.evaluate((input) => window.jiwei.knowledgeHealth.loadDraft(input), {
      ref,
      baseRevisionId: target.revision_id,
      draftId: inherited.data.draftId
    })
    if (!inheritedDraft.ok || !inheritedDraft.data) throw new Error('Inherited operations draft missing')
    expect(inheritedDraft.data.patches.map((patch) => patch.type).sort()).toEqual(saved.data.patches.map((patch) => patch.type).sort())
    const replay = await page.evaluate((input) => window.jiwei.knowledgeHealth.previewChange(input), {
      draftId: inherited.data.draftId,
      expectedEditSequence: inherited.data.editSequence
    })
    if (!replay.ok) throw new Error(replay.error.code)
    expect(replay.data.projectionChanges.state).toBe('ready')
    expect(readFileSync(path, 'utf8')).toBe(original)
    const settings = page.getByTestId('settings-dialog'),
      leave = page.getByTestId('health-leave-decision')
    await settings.getByRole('button', { name: '关闭', exact: true }).click()
    await expect.poll(async () => !(await settings.isVisible()) || (await leave.isVisible())).toBe(true)
    if (await leave.isVisible()) await leave.getByRole('button', { name: '保留草稿并离开', exact: true }).click()
    await expect(settings).toBeHidden()
    const closingProcess = app.process()
    await closeHealthApplication(app)
    app = undefined
    expect(closingProcess.exitCode).toBe(0)
    app = await launchRagApp(directory, '', { reuseRetainedModelCache: true })
    page = await app.firstWindow()
    await page.waitForSelector('nav')
    const restarted = await page.evaluate((input) => window.jiwei.knowledgeHealth.loadDraft(input), {
      ref,
      baseRevisionId: target.revision_id,
      draftId: inherited.data.draftId
    })
    if (!restarted.ok || !restarted.data) throw new Error('Inherited operations missing after restart')
    expect(restarted.data.validity).toBe('valid')
    expect(restarted.data.patches).toEqual(inheritedDraft.data.patches)
    expect((await owner<Awaited<ReturnType<typeof Evidence.inspectCandidate>>>('inspectCandidate', [directory])).active).toEqual(
      before.active
    )
    const served = await page.evaluate(
      (id) => window.jiwei.knowledge.search('DISABLE-017', { type: 'items', notes: [], sources: [id] }, 8),
      source.id
    )
    expect(served.map((hit) => hit.text).join('\n')).toContain(texts[3])
    expect(served.every((hit) => hit.evidence?.versionId === revisionId)).toBe(true)
    expect(readFileSync(path, 'utf8')).toBe(original)
    writeFileSync(
      join(directory, 'unit-operations-result.json'),
      JSON.stringify({
        passed: true,
        humanAcceptance: false,
        revisionId,
        humanRevisionId: first.revisionId,
        relationRevisions,
        reparseRevisionId: target.revision_id,
        operations: saved.data.patches.map((patch) => patch.type)
      }) + '\n',
      { flag: 'wx' }
    )
    passed = true
  } finally {
    if (app) await closeHealthApplication(app, !passed)
  }
})
