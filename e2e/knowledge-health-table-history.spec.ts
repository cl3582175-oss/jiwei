import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { test, expect } from './fixtures/knowledgeHealthApp'
import { tableProjectionWorkbook } from './fixtures/knowledgeHealthTables'
import type * as Evidence from './fixtures/knowledgeHealthTableHistoryEvidence'

test('native workbook field history restores kind/value without erasing unrelated unapplied input or changing original knowledge', async ({
  health
}) => {
  test.setTimeout(120_000)
  const helper = join(health.directory, 'table-history-evidence.cjs')
  await build({
    entryPoints: ['e2e/fixtures/knowledgeHealthTableHistoryEvidence.ts'],
    outfile: helper,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@shared': resolve('src/shared') },
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(resolve('package.json'))});` }
  })
  await health.page.evaluate(async () => {
    const settings = await window.jiwei.settings.get()
    await window.jiwei.settings.set({ ai: { ...settings.ai, embedding: { mode: 'cloud', providerId: null, model: null } } })
  })
  const original = await tableProjectionWorkbook(),
    path = join(health.directory, 'table-history.xlsx'),
    sourceHash = createHash('sha256').update(original).digest('hex')
  await writeFile(path, original)
  const imported = await health.page.evaluate((path) => window.jiwei.sources.importPaths([path]), path)
  expect(imported.imported).toHaveLength(1)
  const sourceId = imported.imported[0].id
  await expect
    .poll(
      async () => {
        const jobs = (await health.page.evaluate(() => window.jiwei.jobs.list())).filter((job) => job.key?.endsWith(sourceId))
        return jobs.length > 0 && jobs.every((job) => !['queued', 'running'].includes(job.status))
      },
      { timeout: 30_000 }
    )
    .toBe(true)
  const location = await health.app.evaluate(({ app }) => {
    const fs = process.getBuiltinModule('fs'),
      path = process.getBuiltinModule('path'),
      config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8'))
    return {
      dbPath: path.join(config.dataDir, 'jiwei.db'),
      vaultId: config.vaults.find((v: { path: string }) => v.path === config.dataDir).id as string
    }
  })
  const prepared: Awaited<ReturnType<typeof Evidence.prepareTableHistoryEvidence>> = await health.app.evaluate(
    async (_electron, input) =>
      process
        .getBuiltinModule('module')
        .createRequire(input.helper)(input.helper)
        .prepareTableHistoryEvidence(input.dbPath, input.vaultId, input.sourceId),
    { helper, ...location, sourceId }
  )
  const cells = prepared.cells.filter((node) => node.cell.address === 'C2')
  expect(cells).toHaveLength(1)
  const cell = cells[0]
  expect(cell.cell).toMatchObject({ cachedValue: 1, formula: 'B2+1' })
  const events: unknown[] = []
  const editor = () => health.page.getByTestId('health-parsing-editor'),
    table = () => editor().getByTestId('health-table-verifier'),
    kind = () => table().getByLabel('值类型', { exact: true }),
    value = () => table().getByLabel('人工核验值', { exact: true }),
    apply = async () => {
      await openTable()
      await table().getByRole('button', { name: '加入草稿', exact: true }).click()
    },
    save = async () => {
      await editor().getByRole('button', { name: '保存草稿', exact: true }).click()
      await expect(editor().getByRole('button', { name: '保存草稿', exact: true })).toBeDisabled()
    },
    undo = () => editor().getByRole('button', { name: '撤销上次保存', exact: true }).click(),
    redo = () => editor().getByRole('button', { name: '重做上次保存', exact: true }).click(),
    reset = () => editor().getByRole('button', { name: '撤销未保存修改', exact: true }).click(),
    openTable = async () => {
      if (!(await table().evaluate((element) => (element as HTMLDetailsElement).open))) await table().locator('summary').click()
      await expect(kind()).toBeVisible()
    },
    loadDraft = () =>
      health.page.evaluate((input) => window.jiwei.knowledgeHealth.loadDraft(input), {
        ref: prepared.ref,
        baseRevisionId: prepared.revisionId
      }),
    open = async () => {
      await health.page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
      await health.page.getByTestId('settings-dialog').locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
      await health.page.getByTestId('knowledge-health-center').getByRole('tab', { name: '解析与切片', exact: true }).click()
      await health.page.getByLabel('选择来源', { exact: true }).selectOption(JSON.stringify([location.vaultId, 'source', sourceId]))
      await editor().locator(`[data-native-unit="${cell.id}"]`).click()
      await expect(table().locator('summary')).toHaveText('表格核验 · C2')
      await openTable()
    },
    keepDraftAndClose = async () => {
      const settings = health.page.getByTestId('settings-dialog'),
        leave = health.page.getByTestId('health-leave-decision')
      await settings.getByRole('button', { name: '关闭', exact: true }).click()
      await expect(leave).toBeVisible()
      await leave.getByRole('button', { name: '保留草稿并离开', exact: true }).click()
      await expect(settings).toHaveCount(0)
    }
  try {
    await open()
    await expect(kind()).toHaveValue('number')
    await expect(value()).toHaveValue('1')
    await kind().selectOption('boolean')
    await value().selectOption('true')
    await apply()
    await save()
    await undo()
    await expect
      .poll(async () => {
        const result = await loadDraft()
        return result.ok && result.data?.patches.length
      })
      .toBe(0)
    await expect(editor().getByRole('button', { name: '重做上次保存', exact: true })).toBeEnabled()
    events.push({ stage: 'undo-cell', kind: await kind().inputValue(), value: await value().inputValue(), draft: await loadDraft() })
    expect(await kind().inputValue()).toBe('number')
    expect(await value().inputValue()).toBe('1')
    await redo()
    await expect(kind()).toHaveValue('boolean')
    await expect(value()).toHaveValue('true')
    await openTable()
    await kind().selectOption('number')
    await value().fill('31')
    const auxiliary = editor()
      .locator('details')
      .filter({ has: health.page.locator('#health-aux-field') })
    await auxiliary.locator('summary').first().click()
    await auxiliary.getByLabel('标签', { exact: true }).fill('independent table annotation')
    await expect(kind()).toHaveValue('number')
    await expect(value()).toHaveValue('31')
    const beforeReaderRefresh = await value().elementHandle()
    await save()
    await health.page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect.poll(() => beforeReaderRefresh!.evaluate((element) => element.isConnected)).toBe(false)
    await openTable()
    events.push({ stage: 'unrelated-save-reader-refresh', kind: await kind().inputValue(), value: await value().inputValue() })
    expect(await kind().inputValue()).toBe('number')
    expect(await value().inputValue()).toBe('31')
    await expect(table().getByRole('status')).toHaveText('未保存的修改 · 加入草稿')
    const stillUnapplied = await loadDraft()
    if (!stillUnapplied.ok || !stillUnapplied.data) throw new Error('DURABLE_DRAFT_MISSING')
    expect(stillUnapplied.data.patches.filter((patch) => patch.type === 'table_correct')).toMatchObject([{ humanValue: true }])
    await undo()
    await expect(editor().getByLabel('标签', { exact: true })).toHaveValue('')
    await expect(kind()).toHaveValue('number')
    await expect(value()).toHaveValue('31')
    await redo()
    await expect(editor().getByLabel('标签', { exact: true })).toHaveValue('independent table annotation')
    await expect(value()).toHaveValue('31')
    events.push({ stage: 'unrelated-history-kept-unapplied-input', kind: await kind().inputValue(), value: await value().inputValue() })
    const beforeLayoutFailure = await loadDraft(),
      layoutFault = (enabled: boolean) =>
        health.app.evaluate(
          (_electron, input) =>
            process
              .getBuiltinModule('module')
              .createRequire(input.helper)(input.helper)
              .setTableHistoryLayoutWriteFault(input.dbPath, input.enabled),
          { helper, ...location, enabled }
        )
    if (!(await auxiliary.evaluate((element) => (element as HTMLDetailsElement).open))) await auxiliary.locator('summary').first().click()
    await editor().getByLabel('标签', { exact: true }).fill('working annotation survives preference failure')
    await layoutFault(true)
    try {
      const separator = editor().getByRole('separator', { name: '调整来源与结构比例' })
      await separator.focus()
      await separator.press('ArrowRight')
      const error = health.page.getByTestId('settings-leave-error')
      await expect(error).toContainText('未能保存设置')
      await expect(health.page.getByTestId('health-leave-decision')).toHaveCount(0)
      await layoutFault(false)
      await error.getByRole('button', { name: '丢弃并离开', exact: true }).click()
      await health.page.getByRole('alertdialog').getByRole('button', { name: '丢弃并离开', exact: true }).click()
      await expect(error).toHaveCount(0)
      await expect(editor().getByLabel('标签', { exact: true })).toHaveValue('working annotation survives preference failure')
      await openTable()
      await expect(value()).toHaveValue('31')
      expect(await loadDraft()).toEqual(beforeLayoutFailure)
      events.push({ stage: 'failed-layout-discard-retained-working-and-unapplied-input', draft: await loadDraft() })
      await reset()
      await expect(editor().getByLabel('标签', { exact: true })).toHaveValue('independent table annotation')
      await expect(value()).toHaveValue('31')
    } finally {
      await layoutFault(false)
    }
    await apply()
    await reset()
    await expect(kind()).toHaveValue('boolean')
    await expect(value()).toHaveValue('true')
    await openTable()
    await kind().selectOption('number')
    await value().fill('27')
    await apply()
    await save()
    await undo()
    await expect(kind()).toHaveValue('boolean')
    await expect(value()).toHaveValue('true')
    await redo()
    await expect(kind()).toHaveValue('number')
    await expect(value()).toHaveValue('27')
    await openTable()
    await value().fill('99')
    await apply()
    await reset()
    await expect(kind()).toHaveValue('number')
    await expect(value()).toHaveValue('27')
    events.push({ stage: 'same-cell-history-and-reset', draft: await loadDraft() })
    await editor().getByRole('button', { name: '预览全部修改并重建', exact: true }).click()
    const preview = health.page.getByTestId('health-change-preview')
    await expect(preview).toContainText('缓存值: 1 → 27')
    await preview.getByRole('button', { name: '取消预览', exact: true }).click()
    await keepDraftAndClose()
    await health.restart()
    await open()
    await expect(kind()).toHaveValue('number')
    await expect(value()).toHaveValue('27')
    const draft = await loadDraft()
    if (!draft.ok || !draft.data) throw new Error('DURABLE_DRAFT_MISSING')
    expect(draft.data.patches.filter((patch) => patch.type === 'table_correct')).toMatchObject([
      { field: 'cached_value', machineValue: 1, humanValue: 27 }
    ])
    events.push({ stage: 'restart', draft })
    expect(
      createHash('sha256')
        .update(await readFile(path))
        .digest('hex')
    ).toBe(sourceHash)
    const machine = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.loadRepresentation(input), {
      ref: prepared.ref,
      revisionId: prepared.revisionId,
      view: 'machine' as const
    })
    if (!machine.ok || !machine.data.sourceIR) throw new Error('ORIGINAL_MACHINE_MISSING')
    expect(machine.data.sourceIR.nodes.find((node) => node.id === cell.id)?.cell).toMatchObject({ cachedValue: 1, formula: 'B2+1' })
    if (machine.data.previewId)
      await health.page.evaluate((previewId) => window.jiwei.knowledgeHealth.releaseSourcePreview({ previewId }), machine.data.previewId)
    const after: ReturnType<typeof Evidence.inspectTableHistoryEvidence> = await health.app.evaluate(
      (_electron, input) =>
        process
          .getBuiltinModule('module')
          .createRequire(input.helper)(input.helper)
          .inspectTableHistoryEvidence(input.dbPath, input.sourceId),
      { helper, ...location, sourceId }
    )
    expect(after).toEqual(prepared.baseline)
    events.push({ stage: 'original-machine-active-and-publications-unchanged', before: prepared.baseline, after, sourceHash })
    await value().fill('61')
    await keepDraftAndClose()
    await open()
    await expect(value()).toHaveValue('27')
    expect(await loadDraft()).toEqual(draft)
    events.push({ stage: 'close-cleared-unapplied-input-without-saving-it', draft: await loadDraft() })
  } finally {
    await health.page.screenshot({ path: test.info().outputPath('table-history-terminal.png') })
    await writeFile(
      test.info().outputPath('table-history-observation.json'),
      JSON.stringify(
        { sourceHash, material: 'generated native XLSX engineering input; no embedding, activation, model or quality claim', events },
        null,
        2
      )
    )
  }
  await keepDraftAndClose()
})
