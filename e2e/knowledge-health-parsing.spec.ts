import { build } from 'esbuild'
import { join } from 'node:path'
import { jsonToYState } from '../src/main/lib/yjson'
import { test, expect } from './fixtures/knowledgeHealthApp'
import type { prepareDraftEvidence } from './fixtures/knowledgeHealthDraftEvidence'
import { defaultHealthLocationPrefs } from '../src/shared/knowledgeHealth'

test('three persistent parsing panes share a durable multi-unit draft and guard retain, discard and stay without changing originals', async ({
  health
}) => {
  test.setTimeout(120_000)
  const helper = join(health.directory, 'parsing-editor-evidence.cjs')
  await build({
    entryPoints: ['e2e/fixtures/knowledgeHealthDraftEvidence.ts'],
    outfile: helper,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@shared': join(process.cwd(), 'src/shared') },
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(join(process.cwd(), 'package.json'))});` }
  })
  const note = await health.page.evaluate(() => window.jiwei.notes.create({ title: '三栏人工草稿验收' })),
    texts = ['ORIGINAL_DRAFT_FACT 第一段😀原始事实', '第二段原始事实'],
    original = jsonToYState({
      type: 'doc',
      content: [
        {
          type: 'cornellRow',
          attrs: { id: 'parsing-ui-row' },
          content: [
            { type: 'cornellCue', content: [] },
            {
              type: 'cornellBody',
              content: texts.map((text, index) => ({
                type: 'paragraph',
                attrs: { id: 'parsing-ui-' + index },
                content: [{ type: 'text', text }]
              }))
            }
          ]
        }
      ]
    })
  await health.page.evaluate(({ id, bytes }) => window.jiwei.notes.pushUpdate(id, Uint8Array.from(bytes)), {
    id: note.id,
    bytes: [...original]
  })
  await expect
    .poll(
      () =>
        health.page.evaluate(async (entityId) => {
          const vaults = await window.jiwei.vaults.list(),
            vaultId = vaults.find((vault) => vault.active)!.id,
            source = await window.jiwei.knowledgeHealth.sourceDetail({ ref: { vaultId, entityType: 'note', entityId } }),
            jobs = await window.jiwei.jobs.list()
          return {
            ready: source.ok && source.data.status === 'ready',
            preparing: jobs.some((job) => job.kind === 'ingest.project' && ['queued', 'running'].includes(job.status))
          }
        }, note.id),
      { timeout: 30_000 }
    )
    .toEqual({ ready: true, preparing: false })
  const fixture = (await health.app.evaluate(
    ({ app }, input) => {
      const fs = process.getBuiltinModule('fs'),
        path = process.getBuiltinModule('path'),
        config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8')),
        vault = config.vaults.find((v: { path: string }) => v.path === config.dataDir)
      return process
        .getBuiltinModule('module')
        .createRequire(input.helper)(input.helper)
        .prepareDraftEvidence(path.join(config.dataDir, 'jiwei.db'), vault.id, input.noteId)
    },
    { helper, noteId: note.id }
  )) as ReturnType<typeof prepareDraftEvidence>
  const before = await health.page.evaluate(async (id) => [...(await window.jiwei.notes.loadDoc(id))], note.id)
  const warmup = await health.page.evaluate(
    (ref) =>
      window.jiwei.knowledgeHealth.startCheck({
        scope: { type: 'current' },
        selection: { type: 'ids', refs: [ref] },
        detectorSet: ['processing']
      }),
    fixture.ref
  )
  if (!warmup.ok) throw new Error(warmup.error.code)
  await expect
    .poll(async () => (await health.page.evaluate(() => window.jiwei.jobs.list())).find((job) => job.id === warmup.data.jobId)?.status)
    .toBe('done')
  const open = async () => {
    await health.page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
    await health.page.getByTestId('settings-dialog').locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
    await health.page.getByTestId('knowledge-health-center').getByRole('tab', { name: '解析与切片', exact: true }).click()
    await health.page
      .getByLabel('选择来源', { exact: true })
      .selectOption(JSON.stringify([fixture.ref.vaultId, fixture.ref.entityType, fixture.ref.entityId]))
    await health.page.locator('#health-revision').selectOption(fixture.revisionId)
  }
  await open()
  const editor = () => health.page.getByTestId('health-parsing-editor'),
    corrected = () => editor().getByLabel('核对文字', { exact: true }),
    close = () => health.page.getByTestId('settings-dialog').getByRole('button', { name: '关闭', exact: true }),
    decision = () => health.page.getByTestId('health-leave-decision')
  await expect(corrected()).toHaveValue(texts[0])
  for (const width of [1120, 800, 560]) {
    await health.page.setViewportSize({ width, height: 1000 })
    await expect(corrected()).toBeVisible()
    await expect(editor().getByTestId('health-pane-source')).toContainText(texts[0])
    await expect(editor().getByTestId('health-selected-chunk')).toContainText(texts[0])
    const sourceWidth = await editor()
      .getByTestId('controlled-text')
      .evaluate((element) => ({
        available: element.clientWidth,
        content: element.scrollWidth
      }))
    expect(sourceWidth.content, 'the selected original wraps within its visible pane').toBeLessThanOrEqual(sourceWidth.available + 1)
    const boxes = await Promise.all(
      ['source', 'structure', 'chunks'].map(async (id) => {
        const pane = editor().getByTestId('health-pane-' + id)
        await expect(pane).toBeVisible()
        return pane.boundingBox()
      })
    )
    expect(boxes.every(Boolean), `Three live panes at viewport width ${width}: ${JSON.stringify(boxes)}`).toBe(true)
    expect(boxes[0]!.x + boxes[0]!.width).toBeLessThanOrEqual(boxes[1]!.x + 2)
    expect(boxes[1]!.x + boxes[1]!.width).toBeLessThanOrEqual(boxes[2]!.x + 2)
    expect(Math.max(...boxes.map((box) => box!.y)) - Math.min(...boxes.map((box) => box!.y))).toBeLessThan(3)
    const body = await corrected().evaluate((element) => {
      const box = element.getBoundingClientRect()
      return { x: box.x, width: box.width }
    })
    expect(body.x).toBeGreaterThanOrEqual(boxes[1]!.x)
    expect(body.x + body.width).toBeLessThanOrEqual(boxes[1]!.x + boxes[1]!.width + 1)
    if (width === 560) await health.page.screenshot({ path: test.info().outputPath('parsing-editor-narrow.png') })
  }
  await health.page.setViewportSize({ width: 1120, height: 1000 })
  const linked = editor().getByRole('switch', { name: '联动定位', exact: true })
  await expect(linked).toBeChecked()
  await editor().locator(`[data-native-unit="${fixture.editableSpans[1].unitId}"]`).click()
  await expect(corrected()).toHaveValue(texts[1])
  await expect(editor().getByTestId('health-selected-chunk')).toContainText(texts[1])
  await expect(editor().locator('[data-preview-row="parsing-ui-1"]')).toHaveAttribute('aria-current', 'true')
  await linked.click()
  await editor().locator(`[data-native-unit="${fixture.editableSpans[0].unitId}"]`).click()
  await expect(corrected()).toHaveValue(texts[0])
  await expect(editor().getByTestId('health-selected-chunk')).toContainText(texts[1])
  await linked.click()
  await expect(editor().getByTestId('health-selected-chunk')).toContainText(texts[0])
  await editor().locator('[data-preview-row="parsing-ui-1"]').getByRole('button', { name: '定位此单元' }).click()
  await expect(corrected()).toHaveValue(texts[1])
  await editor()
    .getByTestId('health-chunk-list')
    .locator('[data-semantic-unit]')
    .filter({ hasText: texts[0], hasNotText: texts[1] })
    .first()
    .click()
  await expect(corrected()).toHaveValue(texts[0])
  await expect(editor().locator('[data-preview-row="parsing-ui-0"]')).toHaveAttribute('aria-current', 'true')
  await corrected().fill('第一段😀人工核验事实')
  await editor().locator(`[data-native-unit="${fixture.editableSpans[1].unitId}"]`).click()
  await expect(corrected()).toHaveValue(texts[1])
  await corrected().fill('第二段人工核验事实')
  const check = await health.page.evaluate(
    (ref) =>
      window.jiwei.knowledgeHealth.startCheck({
        scope: { type: 'current' },
        selection: { type: 'ids', refs: [ref] },
        detectorSet: ['processing']
      }),
    fixture.ref
  )
  if (!check.ok) throw new Error(check.error.code)
  await expect
    .poll(async () => (await health.page.evaluate(() => window.jiwei.jobs.list())).find((job) => job.id === check.data.jobId)?.status)
    .toBe('done')
  await expect(corrected()).toHaveValue('第二段人工核验事实')
  const separator = editor().getByRole('separator', { name: '调整来源与结构比例' })
  await separator.focus()
  await separator.press('ArrowRight')
  await expect(decision()).toHaveCount(0)
  const readLayout = async () => {
    const result = await health.page.evaluate((vaultId) => window.jiwei.knowledgeHealth.getLocationPrefs({ vaultId }), fixture.ref.vaultId)
    if (!result.ok) throw new Error(result.error.code)
    return result.data.prefs.columnLayout
  }
  await expect.poll(readLayout).not.toEqual(defaultHealthLocationPrefs().columnLayout)
  const empty = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.loadDraft(input), {
    ref: fixture.ref,
    baseRevisionId: fixture.revisionId
  })
  expect(empty).toEqual({ ok: true, data: null })
  await separator.press('Home')
  await expect.poll(readLayout).toEqual(defaultHealthLocationPrefs().columnLayout)
  await editor().locator(`[data-native-unit="${fixture.editableSpans[0].unitId}"]`).click()
  await expect(corrected()).toHaveValue('第一段😀人工核验事实')
  await editor().getByRole('button', { name: '保存草稿', exact: true }).click()
  await expect(editor()).toContainText('草稿已保存，尚未生效')
  await editor().getByRole('button', { name: '预览全部修改并重建', exact: true }).click()
  const preview = health.page.getByTestId('health-change-preview')
  const encoding = preview.getByTestId('health-preview-encoding')
  await expect(preview).toBeVisible()
  await expect(preview).toContainText('第一段😀人工核验事实')
  await expect(preview).toContainText('第二段人工核验事实')
  await encoding.locator(':scope > summary').click()
  await expect(encoding).toContainText('第一段😀人工核验事实')
  await expect(encoding).toContainText('第二段人工核验事实')
  await expect(preview).toContainText('编码规划不可用')
  await expect(encoding).not.toContainText('RECIPE_UNCONFIGURED')
  await expect(encoding).not.toContainText('parsing-ui-0')
  await expect(preview.getByRole('button', { name: '确认并构建候选', exact: true })).toBeDisabled()
  await preview.screenshot({ path: test.info().outputPath('parsing-preview-simple.png') })
  await preview.getByRole('button', { name: '取消预览', exact: true }).click()
  const center = health.page.getByTestId('knowledge-health-center')
  await center.getByRole('radio', { name: '专业', exact: true }).click()
  await editor().getByRole('button', { name: '预览全部修改并重建', exact: true }).click()
  await encoding.locator(':scope > summary').click()
  const reasonDetails = encoding.locator('details').filter({ hasText: 'RECIPE_UNCONFIGURED' }).first()
  await expect(reasonDetails.getByText('RECIPE_UNCONFIGURED', { exact: true })).toBeHidden()
  await reasonDetails.locator('summary').press('Enter')
  await expect(reasonDetails.getByText('RECIPE_UNCONFIGURED', { exact: true })).toBeVisible()
  await expect(encoding.getByText('parsing-ui-0', { exact: false }).first()).toBeHidden()
  await preview.getByRole('button', { name: '取消预览', exact: true }).click()
  await center.getByRole('radio', { name: '简洁', exact: true }).click()
  await corrected().fill('第一段😀继续核对后的事实')
  await close().click()
  await expect(decision()).toBeVisible()
  await decision().getByRole('button', { name: '继续编辑', exact: true }).click()
  await expect(corrected()).toHaveValue('第一段😀继续核对后的事实')
  await close().click()
  const fault = (enabled: boolean) =>
    health.app.evaluate(
      ({ app }, p) => {
        const fs = process.getBuiltinModule('fs'),
          path = process.getBuiltinModule('path'),
          config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8'))
        process
          .getBuiltinModule('module')
          .createRequire(p.helper)(p.helper)
          .setDraftWriteFault(path.join(config.dataDir, 'jiwei.db'), p.enabled)
      },
      { helper, enabled }
    )
  await fault(true)
  await decision().getByRole('button', { name: '保留草稿并离开', exact: true }).click()
  await expect(decision()).toContainText('未能处理草稿，当前页面已保留')
  await expect(corrected()).toHaveValue('第一段😀继续核对后的事实')
  await fault(false)
  await decision().getByRole('button', { name: '保留草稿并离开', exact: true }).click()
  await expect(health.page.getByTestId('settings-dialog')).toHaveCount(0)
  await health.restart()
  await open()
  await expect(corrected()).toHaveValue('第一段😀继续核对后的事实')
  await health.page.getByTestId('knowledge-health-center').getByRole('tab', { name: '健康概览', exact: true }).click()
  await expect(decision()).toBeVisible()
  await decision().getByRole('button', { name: '放弃草稿并离开', exact: true }).click()
  const discarded = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.loadDraft(input), {
    ref: fixture.ref,
    baseRevisionId: fixture.revisionId
  })
  expect(discarded).toEqual({ ok: true, data: null })
  expect(await health.page.evaluate(async (id) => [...(await window.jiwei.notes.loadDoc(id))], note.id)).toEqual(before)
  await health.page.getByRole('button', { name: '关闭详情', exact: true }).click()
  await health.page.getByTestId('knowledge-health-center').getByRole('tab', { name: '解析与切片', exact: true }).click()
  await health.page
    .getByLabel('选择来源', { exact: true })
    .selectOption(JSON.stringify([fixture.ref.vaultId, fixture.ref.entityType, fixture.ref.entityId]))
  await expect(corrected()).toHaveValue(texts[0])
  await corrected().fill('撤权后不能显示的工作草稿')
  await health.page.evaluate((id) => window.jiwei.notes.update(id, { aiExcluded: true }), note.id)
  await expect(editor().getByTestId('health-corrected-text')).toHaveCount(0)
  await expect(health.page.locator('body')).not.toContainText('撤权后不能显示的工作草稿')
  expect(
    await health.page.locator('textarea').evaluateAll((elements) => elements.map((element) => (element as HTMLTextAreaElement).value))
  ).not.toContain('撤权后不能显示的工作草稿')
})
