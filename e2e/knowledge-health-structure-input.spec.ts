import { test, expect } from '@playwright/test'
import { build } from 'esbuild'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { launchRagApp } from './fixtures/ragApp'
import { jsonToYState } from '../src/main/lib/yjson'
import type * as Evidence from './fixtures/knowledgeHealthDraftEvidence'

// eslint-disable-next-line no-empty-pattern
test('unapplied structure parent, position and neighbor survive readers, layouts and unit switches', async ({}, testInfo) => {
  test.setTimeout(120_000)
  const directory = testInfo.outputPath('app'),
    helper = join(directory, 'structure-input-evidence.cjs'),
    events: unknown[] = [],
    pageErrors: string[] = [],
    consoleErrors: string[] = [],
    texts = ['ORIGINAL_DRAFT_FACT structure one.', 'Structure two.', 'Other parent three.', 'Other parent four.']
  mkdirSync(directory, { recursive: true })
  await build({
    entryPoints: ['e2e/fixtures/knowledgeHealthDraftEvidence.ts'],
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
    page.on('pageerror', (error) => pageErrors.push(error.message))
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(message.text())
    })
    await page.waitForSelector('nav')
    expect(page.url()).toContain('/renderer/')
    expect(await page.title()).toContain('积微')
    await page.evaluate(async () => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({ ai: { ...settings.ai, embedding: { mode: 'cloud', providerId: null, model: null } } })
    })
    const note = await page.evaluate(() => window.jiwei.notes.create({ title: 'Transient structure input native test' })),
      original = jsonToYState({
        type: 'doc',
        content: [0, 1].map((row) => ({
          type: 'cornellRow',
          attrs: { id: 'structure-row-' + row },
          content: [
            { type: 'cornellCue', content: [] },
            {
              type: 'cornellBody',
              content: texts.slice(row * 2, row * 2 + 2).map((text, index) => ({
                type: 'paragraph',
                attrs: { id: 'structure-' + (row * 2 + index) },
                content: [{ type: 'text', text }]
              }))
            }
          ]
        }))
      })
    await page.evaluate(({ id, bytes }) => window.jiwei.notes.pushUpdate(id, Uint8Array.from(bytes)), { id: note.id, bytes: [...original] })
    await expect
      .poll(async () =>
        (await page.evaluate((id) => window.jiwei.notes.blocks(id), note.id))
          .filter((block) => texts.includes(block.text))
          .map((block) => block.text)
      )
      .toEqual(texts)
    const originalStored = await page.evaluate(async (id) => [...(await window.jiwei.notes.loadDoc(id))], note.id),
      location = await app.evaluate(({ app }) => {
        const fs = process.getBuiltinModule('fs'),
          path = process.getBuiltinModule('path'),
          config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8'))
        return {
          dbPath: path.join(config.dataDir, 'jiwei.db'),
          vaultId: config.vaults.find((v: { path: string }) => v.path === config.dataDir).id as string
        }
      }),
      prepared: ReturnType<typeof Evidence.prepareDraftEvidence> = await app.evaluate(
        (_electron, input) =>
          process
            .getBuiltinModule('module')
            .createRequire(input.helper)(input.helper)
            .prepareDraftEvidence(input.dbPath, input.vaultId, input.noteId),
        { helper, ...location, noteId: note.id }
      ),
      machine = await page.evaluate((input) => window.jiwei.knowledgeHealth.loadRepresentation(input), {
        ref: prepared.ref,
        revisionId: prepared.revisionId,
        view: 'machine' as const
      })
    if (!machine.ok || !machine.data.sourceIR) throw new Error('STRUCTURE_INPUT_SOURCE_MISSING')
    const ir = machine.data.sourceIR,
      nodes = texts.map((text) => ir.nodes.find((node) => node.text === text)!),
      parentNode = ir.nodes.find(
        (node) =>
          node.id !== nodes[0].parentId &&
          node.id !== nodes[0].id &&
          (node.text === null || ir.nodes.some((child) => child.parentId === node.id)) &&
          ir.nodes.some((child) => child.parentId === node.id && child.id !== nodes[0].id)
      )!,
      neighborNode = ir.nodes.find((node) => node.parentId === parentNode.id && node.id !== nodes[0].id)!,
      expected = { parent: parentNode.id, position: 'before', neighbor: neighborNode.id }
    expect(nodes.every(Boolean)).toBe(true)
    expect(parentNode.id).not.toBe(nodes[0].parentId)
    if (machine.data.previewId)
      await page.evaluate((previewId) => window.jiwei.knowledgeHealth.releaseSourcePreview({ previewId }), machine.data.previewId)
    const warmup = await page.evaluate(
      (ref) =>
        window.jiwei.knowledgeHealth.startCheck({
          scope: { type: 'current' },
          selection: { type: 'ids', refs: [ref] },
          detectorSet: ['processing']
        }),
      prepared.ref
    )
    if (!warmup.ok) throw new Error(warmup.error.code)
    await expect
      .poll(async () => (await page.evaluate(() => window.jiwei.jobs.list())).find((job) => job.id === warmup.data.jobId)?.status)
      .toBe('done')
    await page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
    await page.getByTestId('settings-dialog').locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
    await page.getByTestId('knowledge-health-center').getByRole('tab', { name: '解析与切片', exact: true }).click()
    await page.getByLabel('选择来源', { exact: true }).selectOption(JSON.stringify([location.vaultId, 'note', note.id]))
    const editor = () => page.getByTestId('health-parsing-editor'),
      structure = () => editor().getByTestId('health-structure-editor'),
      parent = () => structure().getByLabel('父级', { exact: true }),
      position = () => structure().getByLabel('新位置', { exact: true }),
      neighbor = () => structure().getByLabel('相邻位置', { exact: true }),
      open = async () => {
        const summary = structure().locator('summary').filter({ hasText: '阅读顺序与层级' })
        await expect(summary).toBeVisible()
        if (!(await summary.evaluate((element) => (element.parentElement as HTMLDetailsElement).open))) await summary.click()
        await expect(parent()).toBeVisible()
      },
      select = async (index: number) => {
        await editor().locator(`[data-native-unit="${nodes[index].id}"]`).click()
        await open()
      },
      readFields = async () => ({
        parent: await parent().inputValue(),
        position: await position().inputValue(),
        neighbor: (await neighbor().count()) ? await neighbor().inputValue() : null
      }),
      loadDraft = () =>
        page.evaluate((input) => window.jiwei.knowledgeHealth.loadDraft(input), { ref: prepared.ref, baseRevisionId: prepared.revisionId })
    await page.setViewportSize({ width: 1120, height: 1000 })
    await select(0)
    await expect(async () => {
      await open()
      await parent().selectOption(expected.parent, { timeout: 500 })
      await position().selectOption(expected.position, { timeout: 500 })
      await neighbor().selectOption(expected.neighbor, { timeout: 500 })
      expect(await readFields()).toEqual(expected)
    }).toPass({ timeout: 5000 })
    expect(await loadDraft()).toEqual({ ok: true, data: null })
    await expect(editor().getByRole('button', { name: '保存草稿', exact: true })).toBeDisabled()
    await page.screenshot({ path: testInfo.outputPath('structure-input-before.png') })
    const retired = await parent().elementHandle()
    await editor().getByRole('separator', { name: '调整来源与结构比例' }).press('ArrowRight')
    await page.evaluate(() => window.jiwei.notes.create({ title: 'Unrelated actual notification retires the structure reader' }))
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect.poll(() => retired!.evaluate((element) => element.isConnected)).toBe(false)
    await open()
    const afterReader = await readFields()
    events.push({ stage: 'reader-and-layout-replacement', expected, observed: afterReader })
    expect.soft(afterReader).toEqual(expected)
    await page.setViewportSize({ width: 560, height: 1000 })
    await editor().getByRole('separator', { name: '调整来源与结构比例' }).press('Home')
    await open()
    const afterLayout = await readFields()
    events.push({ stage: 'narrow-layout-restoration', expected, observed: afterLayout })
    expect.soft(afterLayout).toEqual(expected)
    await select(1)
    await expect(parent()).toHaveValue(nodes[1].parentId!)
    await expect(position()).toHaveValue('last')
    await select(0)
    const afterUnit = await readFields()
    events.push({ stage: 'cross-unit-return', expected, observed: afterUnit })
    expect.soft(afterUnit).toEqual(expected)
    expect(await loadDraft()).toEqual({ ok: true, data: null })
    await expect(editor().getByRole('button', { name: '保存草稿', exact: true })).toBeDisabled()
    await expect(page.getByTestId('health-leave-decision')).toHaveCount(0)
    await page.screenshot({ path: testInfo.outputPath('structure-input-after-narrow.png') })
    // Only this explicit apply enters the existing real draft path.
    await parent().selectOption(nodes[0].parentId!)
    await position().selectOption('first')
    await structure().getByRole('button', { name: '加入草稿', exact: true }).click()
    await editor().getByRole('button', { name: '保存草稿', exact: true }).click()
    await expect(editor().getByRole('button', { name: '保存草稿', exact: true })).toBeDisabled()
    const saved = await loadDraft()
    if (!saved.ok || !saved.data) throw new Error('STRUCTURE_INPUT_DRAFT_NOT_SAVED')
    expect(saved.data.patches).toHaveLength(1)
    expect(saved.data.patches[0]).toMatchObject({ type: 'layout_order', unitRef: { unitId: nodes[0].id }, position: { type: 'first' } })
    const after: ReturnType<typeof Evidence.inspectSavedDraftEvidence> = await app.evaluate(
      (_electron, input) =>
        process.getBuiltinModule('module').createRequire(input.helper)(input.helper).inspectSavedDraftEvidence(input.dbPath, input.noteId),
      { helper, ...location, noteId: note.id }
    )
    expect(after.originals).toEqual(prepared.baseline)
    expect(await page.evaluate(async (id) => [...(await window.jiwei.notes.loadDoc(id))], note.id)).toEqual(originalStored)
    await page.evaluate((id) => window.jiwei.notes.update(id, { aiExcluded: true }), note.id)
    await expect(structure()).toHaveCount(0)
    await expect(editor().getByLabel('父级', { exact: true })).toHaveCount(0)
    await expect(page.locator('vite-error-overlay')).toHaveCount(0)
    expect(pageErrors).toEqual([])
    expect(consoleErrors).toEqual([])
    events.push({ stage: 'explicit-apply-saved-one-real-patch-and-revocation-retired-inputs', saved, originalUnchanged: true })
  } finally {
    await app.close()
    writeFileSync(
      testInfo.outputPath('structure-input-observations.json'),
      JSON.stringify(
        {
          material:
            'Real native-note parser/SQLite/UI; Browser plugin not available, existing Playwright Electron workflow; no model or activation.',
          directory,
          events,
          pageErrors,
          consoleErrors
        },
        null,
        2
      ) + '\n'
    )
  }
})
