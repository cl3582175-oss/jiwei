import { test, expect } from '@playwright/test'
import { build } from 'esbuild'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, relative, isAbsolute } from 'node:path'
import { launchRagApp } from './fixtures/ragApp'
import { closeHealthApplication } from './fixtures/knowledgeHealthApp'
import type * as Evidence from './fixtures/ragSemanticEvidence'
import { skipWithoutLlamaRuntime } from './fixtures/externalResources'

test.skip(process.env.JIWEI_INGEST_MODEL_TEST !== '1', 'Explicit existing local embedding resources')
test('a boundary moved through the parsing UI preserves Unicode source coverage and survives a real machine reparse', async () => {
  skipWithoutLlamaRuntime()
  test.setTimeout(240_000)
  const directory = process.env.JIWEI_BOUNDARY_OUTPUT
    ? resolve(process.env.JIWEI_BOUNDARY_OUTPUT)
    : mkdtempSync(join(tmpdir(), 'rag-health-boundary-'))
  const offset = relative(resolve('.'), directory)
  if (!offset || (!offset.startsWith('..') && !isAbsolute(offset))) throw new Error('BOUNDARY_UI_EVIDENCE_MUST_BE_EXTERNAL')
  mkdirSync(directory, { recursive: true })
  const path = join(directory, 'original.txt'),
    firstText = 'BOUNDARY-017 甲😀A',
    originalText = firstText + '\n\n乙😀BC\n\nUNCHANGED-017 original third fact.',
    helper = join(directory, 'boundary-evidence.cjs')
  writeFileSync(path, originalText, { flag: 'wx' })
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
  let app = await launchRagApp(directory, ''),
    page = await app.firstWindow()
  let passed = false
  const owner = <T>(operation: string, args: unknown[]): Promise<T> =>
    app.evaluate(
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
    if (!workspace.ok || !workspace.data.activeRevisionId) throw new Error('No ordinary serving text revision')
    const revisionId = workspace.data.activeRevisionId,
      view = await page.evaluate((input) => window.jiwei.knowledgeHealth.loadRepresentation(input), {
        ref,
        revisionId,
        view: 'machine' as const
      }),
      map = await page.evaluate((input) => window.jiwei.knowledgeHealth.unitMap(input), { ref, revisionId, pageSize: 100 })
    if (!view.ok || !view.data.sourceIR || !map.ok) throw new Error('Actual source representation missing')
    const firstNode = view.data.sourceIR.nodes.find((node) => node.text === firstText)!,
      secondNode = view.data.sourceIR.nodes.find((node) => node.text === '乙😀BC')!,
      secondUnit = map.data.units.items.find(
        (unit) => unit.projectionRole !== 'navigation' && unit.orderedSpans.some((span) => span.unitId === secondNode.id)
      )!
    if (view.data.previewId)
      await page.evaluate((previewId) => window.jiwei.knowledgeHealth.releaseSourcePreview({ previewId }), view.data.previewId)
    const before = await owner<Awaited<ReturnType<typeof Evidence.inspectCandidate>>>('inspectCandidate', [directory])
    await page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
    await page.getByTestId('settings-dialog').locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
    await page.getByTestId('knowledge-health-center').getByRole('tab', { name: '解析与切片', exact: true }).click()
    await page.getByLabel('选择来源', { exact: true }).selectOption(JSON.stringify([vaultId, 'source', source.id]))
    const editor = page.getByTestId('health-parsing-editor')
    await editor.locator(`[data-native-unit="${firstNode.id}"]`).click()
    const boundary = editor.getByTestId('health-boundary-editor')
    await expect(boundary).toBeVisible()
    await boundary.locator('summary').click()
    await boundary.getByLabel('相邻的后一个切片', { exact: true }).selectOption(secondUnit.unitId)
    await boundary.getByLabel('前一切片保留的原文字符数', { exact: true }).fill(String([...firstText].length + 2))
    await expect(boundary.getByTestId('health-boundary-after')).toContainText(firstText + '乙😀')
    await boundary.getByRole('button', { name: '加入草稿', exact: true }).click()
    await editor.getByRole('button', { name: '预览全部修改并重建', exact: true }).click()
    const preview = page.getByTestId('health-change-preview')
    await expect(preview.getByRole('button', { name: '确认并构建候选', exact: true })).toBeEnabled()
    const saved = await page.evaluate((input) => window.jiwei.knowledgeHealth.loadDraft(input), { ref, baseRevisionId: revisionId })
    if (!saved.ok || !saved.data) throw new Error('Boundary intent was not durably saved')
    expect(saved.data.patches).toMatchObject([{ type: 'chunk_boundary', newUnitSpanSets: [expect.any(Array), expect.any(Array)] }])
    await preview.getByRole('button', { name: '取消预览', exact: true }).click()
    expect((await owner<Awaited<ReturnType<typeof Evidence.inspectCandidate>>>('inspectCandidate', [directory])).active).toEqual(
      before.active
    )
    await editor.getByRole('button', { name: '预览全部修改并重建', exact: true }).click()
    await preview.getByRole('button', { name: '确认并构建候选', exact: true }).click()
    await expect(editor.getByTestId('health-candidate-state')).toHaveAttribute('data-state', 'done', { timeout: 120_000 })
    const humanJob = (await page.evaluate(() => window.jiwei.jobs.list())).find((job) => job.kind === 'health.correction')!,
      candidate = await owner<Awaited<ReturnType<typeof Evidence.inspectCandidate>>>('inspectCandidate', [directory, humanJob.id]),
      human = candidate.candidateLineage.find((row) => (row as { root_id: string }).root_id === source.id) as { revision_id: string },
      corrected = await page.evaluate((input) => window.jiwei.knowledgeHealth.loadRepresentation(input), {
        ref,
        revisionId: human.revision_id,
        view: 'corrected' as const
      })
    if (!corrected.ok) throw new Error(corrected.error.code)
    expect(
      corrected.data.unitTexts?.some((unit) => unit.text?.includes(firstText) && unit.text.includes('乙😀') && !unit.text.includes('BC'))
    ).toBe(true)
    expect(corrected.data.unitTexts?.some((unit) => unit.text === 'BC')).toBe(true)
    expect(candidate.correctionVectors?.encoded).toBeGreaterThan(0)
    expect(candidate.correctionVectors?.reused).toBeGreaterThan(0)
    expect(candidate.active).toEqual(before.active)
    if (corrected.data.previewId)
      await page.evaluate((previewId) => window.jiwei.knowledgeHealth.releaseSourcePreview({ previewId }), corrected.data.previewId)
    const reparseJob = await owner<string>('queueCandidate', [directory, source.id])
    await expect
      .poll(async () => (await page.evaluate(() => window.jiwei.jobs.list())).find((job) => job.id === reparseJob)?.status, {
        timeout: 120_000
      })
      .toBe('done')
    const reparsed = await owner<Awaited<ReturnType<typeof Evidence.inspectCandidate>>>('inspectCandidate', [directory, reparseJob]),
      target = reparsed.candidateLineage.find((row) => (row as { root_id: string }).root_id === source.id) as { revision_id: string },
      inherited = await page.evaluate((input) => window.jiwei.knowledgeHealth.prepareOverrideRebase(input), {
        ref,
        candidateRevisionId: target.revision_id,
        sourceDraft: { draftId: saved.data.draftId, expectedEditSequence: saved.data.editSequence }
      })
    if (!inherited.ok) throw new Error(inherited.error.code)
    expect(inherited.data.validity).toBe('valid')
    const replay = await page.evaluate((input) => window.jiwei.knowledgeHealth.previewChange(input), {
      draftId: inherited.data.draftId,
      expectedEditSequence: inherited.data.editSequence
    })
    if (!replay.ok) throw new Error(replay.error.code)
    expect(replay.data.projectionChanges.state).toBe('ready')
    expect(replay.data.patches.some((patch) => patch.type === 'chunk_boundary' && patch.newUnitSpanSets?.length === 2)).toBe(true)
    expect((await owner<Awaited<ReturnType<typeof Evidence.inspectCandidate>>>('inspectCandidate', [directory])).active).toEqual(
      before.active
    )
    expect(readFileSync(path, 'utf8')).toBe(originalText)

    const settings = page.getByTestId('settings-dialog')
    await settings.getByRole('button', { name: '关闭', exact: true }).click()
    const leave = page.getByTestId('health-leave-decision')
    if (await leave.isVisible()) await leave.getByRole('button', { name: '保留草稿并离开', exact: true }).click()
    await expect(settings).toHaveCount(0)
    await closeHealthApplication(app)
    app = await launchRagApp(directory, '', { reuseRetainedModelCache: true })
    page = await app.firstWindow()
    await page.waitForSelector('nav')
    const restarted = await page.evaluate((input) => window.jiwei.knowledgeHealth.loadDraft(input), {
      ref,
      baseRevisionId: target.revision_id,
      draftId: inherited.data.draftId
    })
    if (!restarted.ok || !restarted.data) throw new Error('Inherited boundary missing after restart')
    expect(restarted.data.validity).toBe('valid')
    expect(restarted.data.patches).toEqual(replay.data.patches)
    expect((await owner<Awaited<ReturnType<typeof Evidence.inspectCandidate>>>('inspectCandidate', [directory])).active).toEqual(
      before.active
    )
    expect(readFileSync(path, 'utf8')).toBe(originalText)
    writeFileSync(
      join(directory, 'boundary-result.json'),
      JSON.stringify({
        passed: true,
        humanAcceptance: false,
        revisionId,
        humanRevisionId: human.revision_id,
        targetRevisionId: target.revision_id,
        candidateState: candidate.candidateState
      }) + '\n',
      { flag: 'wx' }
    )
    passed = true
  } finally {
    await closeHealthApplication(app, !passed)
  }
})
