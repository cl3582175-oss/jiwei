import { test, expect } from '@playwright/test'
import { build } from 'esbuild'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { launchRagApp } from './fixtures/ragApp'
import { jsonToYState } from '../src/main/lib/yjson'
import type * as Evidence from './fixtures/knowledgeHealthDraftEvidence'

test('context relation forms survive reader replacement and share one guarded multi-unit draft', async () => {
  test.setTimeout(120_000)
  const directory = mkdtempSync(join(tmpdir(), 'rag-context-relations-')),
    helper = join(directory, 'context-relations-evidence.cjs'),
    events: object[] = [],
    texts = [
      'ORIGINAL_DRAFT_FACT primary rule.',
      'Intervening unrelated paragraph.',
      'Nonadjacent definition and header.',
      'Final exception and reference.'
    ]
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
    await page.waitForSelector('nav')
    await page.evaluate(async () => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({ ai: { ...settings.ai, embedding: { mode: 'cloud', providerId: null, model: null } } })
    })
    const note = await page.evaluate(() => window.jiwei.notes.create({ title: 'Native context relation engineering input' })),
      original = jsonToYState({
        type: 'doc',
        content: [
          {
            type: 'cornellRow',
            attrs: { id: 'context-row' },
            content: [
              { type: 'cornellCue', content: [] },
              {
                type: 'cornellBody',
                content: texts.map((text, index) => ({
                  type: 'paragraph',
                  attrs: { id: 'context-' + index },
                  content: [{ type: 'text', text }]
                }))
              }
            ]
          }
        ]
      })
    await page.evaluate(({ id, bytes }) => window.jiwei.notes.pushUpdate(id, Uint8Array.from(bytes)), { id: note.id, bytes: [...original] })
    // The real doc owner derives stable blocks asynchronously after pushUpdate.
    // Establish the original snapshot after that work, before any manual UI edit.
    await expect
      .poll(async () =>
        (await page.evaluate((id) => window.jiwei.notes.blocks(id), note.id))
          .filter((block) => texts.includes(block.text))
          .map((block) => block.text)
      )
      .toEqual(texts)
    const originalStored = await page.evaluate(async (id) => [...(await window.jiwei.notes.loadDoc(id))], note.id)
    const location = await app.evaluate(({ app }) => {
      const fs = process.getBuiltinModule('fs'),
        path = process.getBuiltinModule('path'),
        config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8'))
      return {
        dbPath: path.join(config.dataDir, 'jiwei.db'),
        vaultId: config.vaults.find((v: { path: string }) => v.path === config.dataDir).id as string
      }
    })
    const prepared: ReturnType<typeof Evidence.prepareDraftEvidence> = await app.evaluate(
      (_electron, input) =>
        process
          .getBuiltinModule('module')
          .createRequire(input.helper)(input.helper)
          .prepareDraftEvidence(input.dbPath, input.vaultId, input.noteId),
      { helper, ...location, noteId: note.id }
    )
    const machine = await page.evaluate((input) => window.jiwei.knowledgeHealth.loadRepresentation(input), {
      ref: prepared.ref,
      revisionId: prepared.revisionId,
      view: 'machine' as const
    })
    if (!machine.ok || !machine.data.sourceIR) throw new Error('NATIVE_CONTEXT_INPUT_MISSING')
    const nodes = texts.map((text) => machine.data.sourceIR!.nodes.find((node) => node.text === text)!)
    expect(nodes.every(Boolean)).toBe(true)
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
      chunk = () => editor().getByTestId('health-chunk-editor'),
      openContext = async () => {
        const summary = chunk().locator('summary').filter({ hasText: '关联上下文' })
        if (!(await summary.evaluate((element) => (element.parentElement as HTMLDetailsElement).open))) await summary.click()
      },
      openBoundary = async () => {
        const summary = chunk().locator('summary').filter({ hasText: '合并相邻切片' })
        if (!(await summary.evaluate((element) => (element.parentElement as HTMLDetailsElement).open))) await summary.click()
      },
      select = async (index: number) => {
        await editor().locator(`[data-native-unit="${nodes[index].id}"]`).click()
        await expect(chunk().getByTestId('health-selected-chunk')).toHaveText(texts[index])
        await openContext()
      },
      type = () => chunk().getByLabel('关系类型', { exact: true }),
      target = () => chunk().getByLabel('关联目标', { exact: true }),
      basis = () => chunk().getByLabel('核对依据', { exact: true }),
      loadDraft = () =>
        page.evaluate((input) => window.jiwei.knowledgeHealth.loadDraft(input), { ref: prepared.ref, baseRevisionId: prepared.revisionId })
    // Reader replacement may close presentation-only details while establishing
    // the input. Reopen that real control; retention assertions below never refill it.
    const editContext = async (edit: () => Promise<unknown>) => {
      await expect(async () => {
        await openContext()
        await edit()
      }).toPass({ timeout: 5000 })
    }
    await select(0)
    await editContext(() => type().selectOption('defines', { timeout: 500 }))
    await editContext(() => target().selectOption(nodes[3].id, { timeout: 500 }))
    await editContext(() => basis().fill('Unapplied nonadjacent context form must remain transient.', { timeout: 500 }))
    await openBoundary()
    await chunk().getByLabel('首个原件范围内的拆分字符位置', { exact: true }).fill('7')
    const mergeTarget = await chunk()
      .getByLabel('相邻切片', { exact: true })
      .locator('option')
      .evaluateAll(
        (options, text) => (options.find((option) => option.textContent?.includes(text)) as HTMLOptionElement | undefined)?.value,
        texts[1]
      )
    if (!mergeTarget) throw new Error('ADJACENT_MERGE_INPUT_MISSING')
    await chunk().getByLabel('相邻切片', { exact: true }).selectOption(mergeTarget)
    await openContext()
    await expect(type()).toHaveValue('defines')
    await expect(target()).toHaveValue(nodes[3].id)
    await expect(basis()).toHaveValue('Unapplied nonadjacent context form must remain transient.')
    const beforeReader = await basis().elementHandle()
    await editor().getByRole('separator', { name: '调整来源与结构比例' }).press('ArrowRight')
    await page.evaluate(() => window.jiwei.notes.create({ title: 'Unrelated notification for a real reader replacement' }))
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect.poll(() => beforeReader!.evaluate((element) => element.isConnected)).toBe(false)
    await openContext()
    await openBoundary()
    const observedInputs = {
      relationType: await type().inputValue(),
      target: await target().inputValue(),
      basis: await basis().inputValue(),
      splitAt: await chunk().getByLabel('首个原件范围内的拆分字符位置', { exact: true }).inputValue(),
      mergeId: await chunk().getByLabel('相邻切片', { exact: true }).inputValue()
    }
    events.push({ stage: 'same-owner-reader-input-observation', inputs: observedInputs })
    expect(observedInputs).toEqual({
      relationType: 'defines',
      target: nodes[3].id,
      basis: 'Unapplied nonadjacent context form must remain transient.',
      splitAt: '7',
      mergeId: mergeTarget
    })
    await expect(type()).toHaveValue('defines')
    await expect(target()).toHaveValue(nodes[3].id)
    await expect(basis()).toHaveValue('Unapplied nonadjacent context form must remain transient.')
    expect(await loadDraft()).toEqual({ ok: true, data: null })
    await select(1)
    await expect(basis()).toHaveValue('')
    await select(0)
    await expect(basis()).toHaveValue('Unapplied nonadjacent context form must remain transient.')
    await openBoundary()
    await expect(chunk().getByLabel('首个原件范围内的拆分字符位置', { exact: true })).toHaveValue('7')
    await expect(chunk().getByLabel('相邻切片', { exact: true })).toHaveValue(mergeTarget)
    events.push({ stage: 'reader-layout-and-unit-switch-retained-unapplied-form', draft: await loadDraft() })
    for (const operation of ['merge', 'relation'] as const)
      for (const boundary of ['reset', 'unmount'] as const) {
        await select(0)
        await openBoundary()
        if (boundary === 'reset')
          await editor()
            .getByLabel('核对文字', { exact: true })
            .fill('Temporary working text before a canceled ' + operation)
        await page.evaluate(
          (text) => {
            const subtle = crypto.subtle,
              originalDigest = subtle.digest.bind(subtle)
            let release!: () => void, finished!: () => void
            const pending = new Promise<void>((resolve) => {
                release = resolve
              }),
              done = new Promise<void>((resolve) => {
                finished = resolve
              })
            const state = {
              entered: false,
              release,
              done,
              restore: () => {
                subtle.digest = originalDigest
              }
            }
            ;(window as unknown as { contextHashGate: typeof state }).contextHashGate = state
            subtle.digest = async (algorithm, data) => {
              if (new TextDecoder().decode(data) !== text) return originalDigest(algorithm, data)
              state.entered = true
              await pending
              try {
                return await originalDigest(algorithm, data)
              } finally {
                finished()
              }
            }
          },
          operation === 'relation' ? texts[3] : texts[1]
        )
        try {
          if (operation === 'relation') await chunk().getByRole('button', { name: '添加关系', exact: true }).click()
          else await chunk().getByRole('button', { name: '合并相邻切片', exact: true }).click()
          await expect
            .poll(() => page.evaluate(() => (window as unknown as { contextHashGate: { entered: boolean } }).contextHashGate.entered))
            .toBe(true)
          if (boundary === 'reset') await editor().getByRole('button', { name: '撤销未保存修改', exact: true }).click()
          else await select(1)
          await page.evaluate(async () => {
            const state = (window as unknown as { contextHashGate: { release(): void; done: Promise<void> } }).contextHashGate
            state.release()
            await state.done
            await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
          })
          await expect(editor().getByRole('button', { name: '保存草稿', exact: true })).toBeDisabled()
          if (boundary === 'reset') await expect(chunk()).toContainText('STALE_INPUT')
          else await expect(basis()).toHaveValue('')
          expect(await loadDraft()).toEqual({ ok: true, data: null })
          events.push({ stage: 'late-' + operation + '-after-' + boundary + '-rejected' })
        } finally {
          await page.evaluate(() => {
            const state = (window as unknown as { contextHashGate?: { release(): void; restore(): void } }).contextHashGate
            state?.release()
            state?.restore()
            delete (window as unknown as { contextHashGate?: unknown }).contextHashGate
          })
        }
      }
    await select(0)
    for (const relationType of ['requires_context', 'requires_header', 'defines', 'exception', 'refers_to'] as const) {
      await editContext(() => type().selectOption(relationType, { timeout: 500 }))
      await editContext(() => target().selectOption(nodes[3].id, { timeout: 500 }))
      await editContext(() => basis().fill('Human source review: ' + relationType, { timeout: 500 }))
      await chunk().getByRole('button', { name: '添加关系', exact: true }).click()
      await expect(chunk().getByRole('button', { name: '添加关系', exact: true })).toBeEnabled()
    }
    await editor().locator(`[data-native-unit="${nodes[1].id}"]`).click()
    await editor().getByLabel('核对文字', { exact: true }).fill('Human working correction beside all context edits.')
    await editor().getByRole('button', { name: '保存草稿', exact: true }).click()
    await expect(editor().getByRole('button', { name: '保存草稿', exact: true })).toBeDisabled()
    const saved = await loadDraft()
    if (!saved.ok || !saved.data) throw new Error('CONTEXT_DRAFT_NOT_SAVED')
    expect(
      saved.data.patches
        .filter((patch) => patch.type === 'relation_edit')
        .map((patch) => patch.edit.relationType)
        .sort()
    ).toEqual(['requires_context', 'requires_header', 'defines', 'exception', 'refers_to'].sort())
    expect(saved.data.patches.filter((patch) => patch.type === 'text_correct')).toHaveLength(1)
    events.push({ stage: 'five-relations-and-text-share-one-durable-draft', draft: saved })
    await select(0)
    const savedReader = await basis().elementHandle()
    await editor().getByRole('separator', { name: '调整来源与结构比例' }).press('Home')
    await page.evaluate(() => window.jiwei.notes.create({ title: 'Reader replacement after durable relation save' }))
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect.poll(() => savedReader!.evaluate((element) => element.isConnected)).toBe(false)
    await openContext()
    await expect(type()).toHaveValue('refers_to')
    await expect(target()).toHaveValue(nodes[3].id)
    await expect(basis()).toHaveValue('Human source review: refers_to')
    expect(await loadDraft()).toEqual(saved)
    events.push({ stage: 'saved-draft-and-fields-retained-after-reader-and-layout-change' })
    await select(3)
    await editContext(() => type().selectOption('requires_context', { timeout: 500 }))
    await editContext(() => target().selectOption(nodes[0].id, { timeout: 500 }))
    await editContext(() => basis().fill('This reverse required relation would create a cycle.', { timeout: 500 }))
    await chunk().getByRole('button', { name: '添加关系', exact: true }).click()
    await editor().getByRole('button', { name: '保存草稿', exact: true }).click()
    await expect(editor()).toContainText('INVALID_INPUT')
    expect(await loadDraft()).toEqual(saved)
    events.push({ stage: 'required-cycle-rejected-with-durable-draft-unchanged' })
    await editor().getByRole('button', { name: '撤销未保存修改', exact: true }).click()
    const after: ReturnType<typeof Evidence.inspectSavedDraftEvidence> = await app.evaluate(
      (_electron, input) =>
        process.getBuiltinModule('module').createRequire(input.helper)(input.helper).inspectSavedDraftEvidence(input.dbPath, input.noteId),
      { helper, ...location, noteId: note.id }
    )
    expect(after.originals).toEqual(prepared.baseline)
    expect(await page.evaluate(async (id) => [...(await window.jiwei.notes.loadDoc(id))], note.id)).toEqual(originalStored)
    events.push({ stage: 'original-machine-active-and-publications-unchanged', before: prepared.baseline, after: after.originals })
  } finally {
    await app.close()
    writeFileSync(
      test.info().outputPath('context-relations-observation.json'),
      JSON.stringify(
        { directory, material: 'Real native-note parser and SQLite/UI engineering input; no model, activation or quality claim.', events },
        null,
        2
      ) + '\n'
    )
  }
})
