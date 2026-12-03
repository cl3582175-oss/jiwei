import { build } from 'esbuild'
import { join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import * as Y from 'yjs'
import { jsonToYState } from '../src/main/lib/yjson'
import { DOC_FIELD } from '../src/shared/types'
import { test, expect } from './fixtures/knowledgeHealthApp'
import type { prepareDraftEvidence } from './fixtures/knowledgeHealthDraftEvidence'
import type * as OverrideEvidence from './fixtures/knowledgeHealthOverrideEvidence'
import { writeFileSync } from 'node:fs'
import type { ElectronApplication } from '@playwright/test'
import { launchRagApp } from './fixtures/ragApp'

test('a user discovers, reviews and remaps real saved constraints in Settings and recovers them after restart', async ({ health }) => {
  test.setTimeout(120_000)
  const helper = join(health.directory, 'rebase-ui-evidence.cjs')
  await build({
    entryPoints: ['e2e/fixtures/knowledgeHealthOverrideEvidence.ts'],
    outfile: helper,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@shared': join(process.cwd(), 'src/shared') },
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(join(process.cwd(), 'package.json'))});` }
  })
  const note = await health.page.evaluate(() => window.jiwei.notes.create({ title: '重解析界面真实草稿' })),
    state = jsonToYState({
      type: 'doc',
      content: ['原始证据甲', '原始证据乙', 'ORIGINAL_DRAFT_FACT 原始证据丙'].map((text, index) => ({
        type: 'paragraph',
        attrs: { id: 'rebase-ui-' + index },
        content: [{ type: 'text', text }]
      }))
    })
  await health.page.evaluate(({ id, bytes }) => window.jiwei.notes.pushUpdate(id, Uint8Array.from(bytes)), {
    id: note.id,
    bytes: [...state]
  })
  const source = (await health.app.evaluate(
    ({ app }, input) => {
      const fs = process.getBuiltinModule('node:fs'),
        path = process.getBuiltinModule('node:path'),
        config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8')),
        vault = config.vaults.find((item: { path: string }) => item.path === config.dataDir),
        dbPath = path.join(config.dataDir, 'jiwei.db'),
        fixture = process.getBuiltinModule('node:module').createRequire(input.helper)(input.helper)
      return { ...fixture.prepareDraftEvidence(dbPath, vault.id, input.noteId), dbPath }
    },
    { helper, noteId: note.id }
  )) as ReturnType<typeof prepareDraftEvidence> & { dbPath: string }
  const saved = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.saveDraft(input), {
    ref: source.ref,
    baseRevisionId: source.revisionId,
    expectedEditSequence: 0,
    patches: [source.editableSpans[0], source.editableSpans[2]].map((anchor, index) => ({
      type: 'aux_edit' as const,
      operationId: uuidv7(),
      baseRevisionId: source.revisionId,
      anchor,
      beforeHash: anchor.textRange!.rangeHash,
      unitRef: anchor,
      field: 'label' as const,
      value: '人工标签' + index,
      origin: 'human' as const,
      reason: 'HUMAN_AUXILIARY_EDIT'
    }))
  })
  if (!saved.ok) throw new Error('Source draft failed: ' + saved.error.code)
  const existing = await health.page.evaluate(async (id) => [...(await window.jiwei.notes.loadDoc(id))], note.id),
    doc = new Y.Doc()
  Y.applyUpdate(doc, Uint8Array.from(existing))
  const before = Y.encodeStateVector(doc),
    block = doc
      .getXmlFragment(DOC_FIELD)
      .toArray()
      .find((item): item is Y.XmlElement => item instanceof Y.XmlElement && item.getAttribute('id') === 'rebase-ui-0'),
    text = block?.toArray().find((item): item is Y.XmlText => item instanceof Y.XmlText)
  if (!text) throw new Error('Original block missing')
  doc.transact(() => {
    text.delete(0, text.length)
    text.insert(0, '已变更的真实证据甲')
  })
  const update = [...Y.encodeStateAsUpdate(doc, before)]
  doc.destroy()
  await health.page.evaluate(({ id, bytes }) => window.jiwei.notes.pushUpdate(id, Uint8Array.from(bytes)), { id: note.id, bytes: update })
  const target = (await health.app.evaluate(
    (_electron, input) => {
      const fixture = process.getBuiltinModule('node:module').createRequire(input.helper)(input.helper)
      return fixture.prepareDraftEvidence(input.dbPath, input.ref.vaultId, input.ref.entityId, input.parent)
    },
    { helper, dbPath: source.dbPath, ref: source.ref, parent: source.revisionId }
  )) as ReturnType<typeof prepareDraftEvidence>

  const openParsing = async () => {
    await health.page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
    await health.page.getByTestId('settings-dialog').locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
    await health.page.getByTestId('knowledge-health-center').getByRole('tab', { name: '解析与切片', exact: true }).click()
  }
  // Establish the queue's initial input observation before editing. A genuine
  // authority invalidation must clear pending decisions; later job-only events
  // must preserve them.
  const warmup = await health.page.evaluate(
    (ref) =>
      window.jiwei.knowledgeHealth.startCheck({
        scope: { type: 'current' },
        selection: { type: 'ids', refs: [ref] },
        detectorSet: ['processing']
      }),
    source.ref
  )
  if (!warmup.ok) throw new Error('Initial check failed: ' + warmup.error.code)
  await expect
    .poll(async () => (await health.page.evaluate(() => window.jiwei.jobs.list())).find((job) => job.id === warmup.data.jobId)?.status)
    .toBe('done')
  await openParsing()
  const panel = () => health.page.getByTestId('health-parsing')
  await expect(panel().getByLabel('选择来源', { exact: true })).toBeVisible()
  await panel()
    .getByLabel('选择来源', { exact: true })
    .selectOption(JSON.stringify([source.ref.vaultId, source.ref.entityType, source.ref.entityId]))
  await panel().getByLabel('表示版本', { exact: true }).selectOption(target.revisionId)
  await panel().getByLabel('继承范围', { exact: true }).selectOption('working_draft')
  await panel().getByRole('button', { name: '检查并继承人工修改', exact: true }).click()
  await expect(panel().getByTestId('override-conflict-panel')).toBeVisible()
  await expect(panel().getByTestId('rebase-draft-state')).toHaveAttribute('data-state', 'conflicted')
  const conflict = panel().getByTestId('override-conflict-row').filter({ hasText: 'ANCHOR_CONTENT_CHANGED' })
  await expect(conflict).toHaveCount(1)
  await expect(conflict).toContainText('人工标签0')
  await expect(conflict).toContainText('原始证据甲')
  await panel().getByRole('button', { name: '预览全部修改并重建', exact: true }).click()
  const blockedPreview = health.page.getByTestId('health-change-preview')
  await expect(blockedPreview).toBeVisible()
  await expect(blockedPreview.getByTestId('health-preview-conflicts')).toContainText('人工标签0')
  await expect(blockedPreview.getByTestId('health-preview-conflicts')).toContainText('原始证据甲')
  await expect(blockedPreview.getByTestId('health-preview-conflicts')).toContainText('ANCHOR_CONTENT_CHANGED')
  await expect(blockedPreview.getByTestId('health-preview-encoding')).toContainText('DRAFT_CONFLICT')
  await expect(blockedPreview.getByRole('button', { name: '确认并构建候选', exact: true })).toBeDisabled()
  await blockedPreview.getByRole('button', { name: '取消预览', exact: true }).click()
  await expect(conflict).toContainText('人工标签0')
  await conflict.getByLabel('决定依据', { exact: true }).fill('人工对照原件，标签仍适用于变更后的证据')
  await conflict.getByText('选择重定位后的原件位置', { exact: true }).click()
  await conflict.getByLabel('目标位置 1', { exact: true }).selectOption({
    label: `解析文本第 ${target.editableSpans[0].textRange!.start + 1}–${target.editableSpans[0].textRange!.end} 个字符 · 已变更的真实证据甲`
  })
  const check = await health.page.evaluate(
    (ref) =>
      window.jiwei.knowledgeHealth.startCheck({
        scope: { type: 'current' },
        selection: { type: 'ids', refs: [ref] },
        detectorSet: ['processing']
      }),
    source.ref
  )
  if (!check.ok) throw new Error('Actual check could not start: ' + check.error.code)
  await expect
    .poll(async () => (await health.page.evaluate(() => window.jiwei.jobs.list())).find((job) => job.id === check.data.jobId)?.status)
    .toBe('done')
  await expect(conflict.getByLabel('决定依据', { exact: true })).toHaveValue('人工对照原件，标签仍适用于变更后的证据')
  await conflict.getByRole('button', { name: '确认重定位', exact: true }).click()
  await expect(panel().getByTestId('rebase-draft-state')).toHaveAttribute('data-state', 'ready')
  const mapped = panel().getByTestId('override-conflict-row').filter({ hasText: '人工标签1' })
  await mapped.getByLabel('决定依据', { exact: true }).fill('原位置及人工标签核对一致，保留此项')
  await mapped.getByRole('button', { name: '确认原映射', exact: true }).click()
  await expect(mapped).toContainText('HUMAN_RETAINED')
  await expect(panel()).toContainText('尚未生效')
  const loaded = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.loadDraft(input), {
    ref: source.ref,
    baseRevisionId: target.revisionId
  })
  if (!loaded.ok || !loaded.data) throw new Error('Adopted draft missing')
  expect(loaded.data.patches.map((patch) => (patch.type === 'aux_edit' ? patch.value : null))).toEqual(['人工标签0', '人工标签1'])
  expect(loaded.data.rebase?.state).toBe('ready')
  const adoptedId = loaded.data.draftId
  await health.restart()
  await openParsing()
  await expect(panel().getByLabel('选择来源', { exact: true })).toHaveValue(
    JSON.stringify([source.ref.vaultId, source.ref.entityType, source.ref.entityId])
  )
  await panel().getByLabel('表示版本', { exact: true }).selectOption(target.revisionId)
  await expect(panel().getByTestId('rebase-draft-state')).toHaveAttribute('data-state', 'ready')
  expect(
    await health.page.evaluate((input) => window.jiwei.knowledgeHealth.loadDraft(input), {
      ref: source.ref,
      baseRevisionId: target.revisionId
    })
  ).toMatchObject({ ok: true, data: { draftId: adoptedId } })
  for (const value of ['人工标签0', '人工标签1']) {
    const row = panel().getByTestId('override-conflict-row').filter({ hasText: value })
    await row.getByLabel('决定依据', { exact: true }).fill('已核对原件，明确放弃 ' + value)
    await row.getByRole('button', { name: '放弃此项修改', exact: true }).click()
    await expect(row).toContainText('HUMAN_DISCARDED')
  }
  const emptyPreviewAction = panel().getByRole('button', { name: '预览全部修改并重建', exact: true })
  await expect(emptyPreviewAction).toBeEnabled()
  await emptyPreviewAction.click()
  const discardPreview = health.page.getByTestId('health-change-preview')
  await expect(discardPreview).toBeVisible()
  await expect(discardPreview.getByTestId('health-preview-override-changes')).toContainText('人工标签0')
  await expect(discardPreview.getByTestId('health-preview-override-changes')).toContainText('人工标签1')
  await expect(discardPreview.getByTestId('health-preview-override-changes')).toContainText('HUMAN_DISCARDED')
  await expect(discardPreview.getByRole('button', { name: '确认并构建候选', exact: true })).toBeDisabled()
  await discardPreview.getByRole('button', { name: '取消预览', exact: true }).click()
  await health.page.getByTestId('settings-dialog').getByRole('button', { name: '关闭', exact: true }).click()
  const leave = health.page.getByTestId('health-leave-decision')
  await expect(leave).toBeVisible()
  await leave.getByRole('button', { name: '继续编辑', exact: true }).click()
  await expect(emptyPreviewAction).toBeEnabled()
  await panel().getByLabel('取消继承的依据', { exact: true }).fill('取消此次继承演练，保留原人工草稿')
  await panel().getByRole('button', { name: '取消本次继承，保留原草稿', exact: true }).click()
  await expect(panel().getByTestId('rebase-draft-state')).toHaveAttribute('data-state', 'canceled')
  await expect(panel().getByRole('button', { name: '预览全部修改并重建', exact: true })).toBeDisabled()
  expect(
    await health.page.evaluate((input) => window.jiwei.knowledgeHealth.loadDraft(input), {
      ref: source.ref,
      baseRevisionId: source.revisionId,
      draftId: saved.data.draftId
    })
  ).toMatchObject({
    ok: true,
    data: {
      draftId: saved.data.draftId,
      editSequence: 1,
      patches: expect.arrayContaining([expect.objectContaining({ value: '人工标签0' }), expect.objectContaining({ value: '人工标签1' })])
    }
  })
  const originals = await health.app.evaluate(
    (_electron, input) =>
      process
        .getBuiltinModule('node:module')
        .createRequire(input.helper)(input.helper)
        .inspectSavedDraftEvidence(input.dbPath, input.noteId).originals,
    { helper, dbPath: source.dbPath, noteId: note.id }
  )
  expect(originals).toEqual(target.baseline)
  await health.page.evaluate((id) => window.jiwei.notes.update(id, { aiExcluded: true }), note.id)
  await expect(panel().getByTestId('override-conflict-panel')).toHaveCount(0)
  await expect(health.page.locator('body')).not.toContainText('人工标签0')
  expect(
    await health.page.locator('textarea').evaluateAll((elements) => elements.map((element) => (element as HTMLTextAreaElement).value))
  ).not.toContain('人工标签0')
})

// eslint-disable-next-line no-empty-pattern
test('orphaned relation endpoints use distinguishable source positions and share one durable decision draft with an explicit discard', async ({}, testInfo) => {
  test.setTimeout(120_000)
  const directory = testInfo.outputPath('app')
  let application: ElectronApplication | undefined = await launchRagApp(directory, '')
  try {
    const health = {
      directory,
      app: application,
      page: await application.firstWindow(),
      restart: async () => {
        await application!.close()
        application = undefined
        application = await launchRagApp(directory, '')
        health.app = application
        health.page = await application.firstWindow()
        await health.page.waitForSelector('nav')
      }
    }
    await health.page.waitForSelector('nav')
    await health.page.evaluate(async () => {
      await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({
        ai: {
          ...settings.ai,
          embedding: { mode: 'cloud', providerId: null, model: null },
          recognition: { ...settings.ai.recognition, mode: 'off', auto: false, figures: false, providerId: null, model: null }
        },
        retrieval: { autoUpgrade: false }
      })
    })
    const helper = join(health.directory, 'relation-rebase-ui-evidence.cjs'),
      events: object[] = [],
      repeated = '同文😀目标定义',
      oldTexts = ['ORIGINAL_DRAFT_FACT 保留的原文', '被移除的关系起点', '被移除的关系终点', '被移除的标签依据'],
      newTexts = [oldTexts[0], repeated, '两个同文位置之间的原文', repeated],
      relationBasis = '逐项核对孤立关系的两个原文端点',
      orphanLabel = '需要明确放弃的孤立标签'
    await build({
      entryPoints: ['e2e/fixtures/knowledgeHealthOverrideEvidence.ts'],
      outfile: helper,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      alias: { '@shared': join(process.cwd(), 'src/shared') },
      banner: { js: `require = require('node:module').createRequire(${JSON.stringify(join(process.cwd(), 'package.json'))});` }
    })
    const note = await health.page.evaluate(() => window.jiwei.notes.create({ title: '孤立关系两端的位置核验' })),
      state = jsonToYState({
        type: 'doc',
        content: oldTexts.map((text, index) => ({
          type: 'paragraph',
          attrs: { id: 'orphan-original-' + index },
          content: [{ type: 'text', text }]
        }))
      })
    await health.page.evaluate(({ id, bytes }) => window.jiwei.notes.pushUpdate(id, Uint8Array.from(bytes)), {
      id: note.id,
      bytes: [...state]
    })
    const readParagraphs = async () => {
      const snapshot = new Y.Doc()
      try {
        Y.applyUpdate(
          snapshot,
          Uint8Array.from(await health.page.evaluate(async (id) => [...(await window.jiwei.notes.loadDoc(id))], note.id))
        )
        return snapshot
          .getXmlFragment(DOC_FIELD)
          .toArray()
          .flatMap((node) =>
            node instanceof Y.XmlElement && node.nodeName === 'paragraph'
              ? [
                  node
                    .toArray()
                    .filter((child): child is Y.XmlText => child instanceof Y.XmlText)
                    .map((child) => child.toString())
                    .join('')
                ]
              : []
          )
      } finally {
        snapshot.destroy()
      }
    }
    await expect.poll(async () => (await readParagraphs()).filter((text) => oldTexts.includes(text))).toEqual(oldTexts)
    const location = await health.app.evaluate(({ app }) => {
      const fs = process.getBuiltinModule('node:fs'),
        path = process.getBuiltinModule('node:path'),
        config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8')),
        vault = config.vaults.find((item: { path: string }) => item.path === config.dataDir)
      return { dbPath: path.join(config.dataDir, 'jiwei.db'), vaultId: vault.id as string }
    })
    const prepare = (parent?: string): Promise<ReturnType<typeof prepareDraftEvidence>> =>
      health.app.evaluate(
        (_electron, input) =>
          process
            .getBuiltinModule('node:module')
            .createRequire(input.helper)(input.helper)
            .prepareDraftEvidence(input.dbPath, input.vaultId, input.noteId, input.parent),
        { helper, ...location, noteId: note.id, parent }
      )
    const original = await prepare(),
      originalMap = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.unitMap(input), {
        ref: original.ref,
        revisionId: original.revisionId,
        pageSize: 100
      })
    if (!originalMap.ok) throw new Error(originalMap.error.code)
    const from = originalMap.data.texts.find((item) => item.text === oldTexts[1])!.span,
      to = originalMap.data.texts.find((item) => item.text === oldTexts[2])!.span,
      auxiliary = originalMap.data.texts.find((item) => item.text === oldTexts[3])!.span,
      relationOperation = uuidv7(),
      sourceDraft = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.saveDraft(input), {
        ref: original.ref,
        baseRevisionId: original.revisionId,
        expectedEditSequence: 0,
        patches: [
          {
            type: 'relation_edit' as const,
            operationId: relationOperation,
            baseRevisionId: original.revisionId,
            anchor: from,
            beforeHash: from.textRange!.rangeHash,
            edit: {
              action: 'add' as const,
              from,
              to,
              relationType: 'requires_context' as const,
              reason: 'HUMAN_CONTEXT_REVIEW',
              basis: relationBasis
            }
          },
          {
            type: 'aux_edit' as const,
            operationId: uuidv7(),
            baseRevisionId: original.revisionId,
            anchor: auxiliary,
            beforeHash: auxiliary.textRange!.rangeHash,
            unitRef: auxiliary,
            field: 'label' as const,
            value: orphanLabel,
            origin: 'human' as const,
            reason: 'HUMAN_AUXILIARY_EDIT'
          }
        ]
      })
    if (!sourceDraft.ok) throw new Error(sourceDraft.error.code)
    const stored = await health.page.evaluate(async (id) => [...(await window.jiwei.notes.loadDoc(id))], note.id),
      doc = new Y.Doc()
    Y.applyUpdate(doc, Uint8Array.from(stored))
    const before = Y.encodeStateVector(doc),
      body = doc.getXmlFragment(DOC_FIELD),
      removed = body
        .toArray()
        .flatMap((node, index) =>
          node instanceof Y.XmlElement &&
          ['orphan-original-1', 'orphan-original-2', 'orphan-original-3'].includes(String(node.getAttribute('id')))
            ? [index]
            : []
        )
    expect(removed).toHaveLength(3)
    doc.transact(() => {
      for (const index of [...removed].reverse()) body.delete(index, 1)
      body.insert(
        removed[0],
        newTexts.slice(1).map((value, index) => {
          const paragraph = new Y.XmlElement('paragraph'),
            text = new Y.XmlText()
          paragraph.setAttribute('id', 'opaque-orphan-target-' + index)
          text.insert(0, value)
          paragraph.insert(0, [text])
          return paragraph
        })
      )
    })
    const update = [...Y.encodeStateAsUpdate(doc, before)]
    doc.destroy()
    await health.page.evaluate(({ id, bytes }) => window.jiwei.notes.pushUpdate(id, Uint8Array.from(bytes)), { id: note.id, bytes: update })
    await expect.poll(async () => (await readParagraphs()).filter((text) => newTexts.includes(text))).toEqual(newTexts)
    const target = await prepare(original.revisionId),
      map = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.unitMap(input), {
        ref: target.ref,
        revisionId: target.revisionId,
        pageSize: 100
      })
    if (!map.ok) throw new Error(map.error.code)
    const endpoints = map.data.texts
      .filter((item) => item.text === repeated)
      .sort((a, b) => a.span.textRange!.start - b.span.textRange!.start)
    expect(endpoints).toHaveLength(2)
    const sourceBefore = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.loadDraft(input), {
        ref: original.ref,
        baseRevisionId: original.revisionId,
        draftId: sourceDraft.data.draftId
      }),
      inspect = (): Promise<ReturnType<typeof OverrideEvidence.inspectOverrideEvidence>> =>
        health.app.evaluate(
          (_electron, input) =>
            process.getBuiltinModule('node:module').createRequire(input.helper)(input.helper).inspectOverrideEvidence(input.dbPath),
          { helper, ...location }
        ),
      loadTarget = async () => {
        const result = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.loadDraft(input), {
          ref: target.ref,
          baseRevisionId: target.revisionId
        })
        if (!result.ok || !result.data) throw new Error('REAL_REBASE_TARGET_DRAFT_MISSING')
        return result.data
      },
      openParsing = async () => {
        await health.page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
        await health.page.getByTestId('settings-dialog').locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
        await health.page.getByTestId('knowledge-health-center').getByRole('tab', { name: '解析与切片', exact: true }).click()
      }
    expect(sourceBefore).toMatchObject({
      ok: true,
      data: {
        draftId: sourceDraft.data.draftId,
        editSequence: sourceDraft.data.editSequence,
        patches: expect.arrayContaining([
          expect.objectContaining({ operationId: relationOperation, type: 'relation_edit', beforeHash: from.textRange!.rangeHash }),
          expect.objectContaining({ type: 'aux_edit', value: orphanLabel, beforeHash: auxiliary.textRange!.rangeHash })
        ])
      }
    })
    try {
      const check = await health.page.evaluate(
        (ref) =>
          window.jiwei.knowledgeHealth.startCheck({
            scope: { type: 'current' },
            selection: { type: 'ids', refs: [ref] },
            detectorSet: ['processing']
          }),
        target.ref
      )
      if (!check.ok) throw new Error(check.error.code)
      await expect
        .poll(async () => (await health.page.evaluate(() => window.jiwei.jobs.list())).find((job) => job.id === check.data.jobId)?.status)
        .toBe('done')
      await openParsing()
      const panel = health.page.getByTestId('health-parsing'),
        rows = panel.getByTestId('override-conflict-row'),
        relation = rows.filter({ hasText: relationBasis }),
        orphan = rows.filter({ hasText: orphanLabel })
      await panel
        .getByLabel('选择来源', { exact: true })
        .selectOption(JSON.stringify([target.ref.vaultId, target.ref.entityType, target.ref.entityId]))
      await panel.getByLabel('表示版本', { exact: true }).selectOption(target.revisionId)
      await panel.getByLabel('继承范围', { exact: true }).selectOption('working_draft')
      await panel.getByRole('button', { name: '检查并继承人工修改', exact: true }).click()
      await expect(panel.getByTestId('rebase-draft-state')).toHaveAttribute('data-state', 'conflicted')
      const initial = await loadTarget(),
        historyBefore = await inspect(),
        conflicts = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.overrideConflicts(input), {
          ref: target.ref,
          candidateRevisionId: target.revisionId,
          rebaseId: initial.rebase!.rebaseId
        })
      if (!conflicts.ok) throw new Error(conflicts.error.code)
      expect(conflicts.data.items.every((item) => item.state === 'orphaned')).toBe(true)
      expect(conflicts.data.items.find((item) => item.originalPatch?.type === 'relation_edit')?.remapAnchors).toHaveLength(2)
      events.push({ stage: 'real-orphaned-source-intent', conflicts, initial, history: historyBefore })
      await panel.getByRole('button', { name: '预览全部修改并重建', exact: true }).click()
      const blocked = health.page.getByTestId('health-change-preview')
      await expect(blocked.getByRole('button', { name: '确认并构建候选', exact: true })).toBeDisabled()
      await blocked.getByRole('button', { name: '取消预览', exact: true }).click()
      await relation.getByText('选择重定位后的原件位置', { exact: true }).click()
      const comparisons = relation.getByTestId('override-anchor-comparison')
      await expect(comparisons).toHaveCount(2)
      for (const [index, original] of oldTexts.slice(1, 3).entries()) {
        await expect(comparisons.nth(index).getByTestId('override-original-text')).toHaveText(original)
        await expect(comparisons.nth(index).getByTestId('override-target-comparison')).toContainText('尚未选择候选位置')
        await expect(comparisons.nth(index).getByTestId('override-target-text')).toHaveCount(0)
      }
      const choices = await relation
        .getByLabel('目标位置 1', { exact: true })
        .locator('option')
        .evaluateAll(
          (options, repeated) =>
            options
              .filter((option) => option.textContent?.includes(repeated))
              .map((option) => ({ label: option.textContent, value: (option as HTMLOptionElement).value })),
          repeated
        )
      events.push({ stage: 'real-same-text-target-options', choices, endpoints })
      expect(choices).toHaveLength(endpoints.length)
      expect(new Set(choices.map((choice) => choice.label)).size).toBe(endpoints.length)
      const targetLabels = endpoints.map(
        (item) => `解析文本第 ${item.span.textRange!.start + 1}–${item.span.textRange!.end} 个字符 · ${repeated}`
      )
      expect(choices.map((choice) => choice.label)).toEqual(targetLabels)
      expect(choices.every((choice) => !choice.label?.includes('opaque-orphan-target-'))).toBe(true)
      await relation.getByLabel('目标位置 1', { exact: true }).selectOption({ label: targetLabels[0] })
      await relation.getByLabel('目标位置 2', { exact: true }).selectOption({ label: targetLabels[1] })
      for (const [index, endpoint] of endpoints.entries()) {
        const comparison = comparisons.nth(index)
        await expect(comparison.getByTestId('override-target-text')).toHaveText(repeated)
        await expect(comparison.getByTestId('override-selected-text')).toHaveText(repeated)
        await expect(comparison.getByTestId('override-target-range')).toHaveText(
          `解析文本第 ${endpoint.span.textRange!.start + 1}–${endpoint.span.textRange!.end} 个字符`
        )
        await expect(comparison.getByTestId('override-original-text')).toHaveText(oldTexts[index + 1])
      }
      await comparisons.nth(0).getByTestId('override-target-text').focus()
      await health.page.keyboard.press('Tab')
      await expect(relation.getByLabel('目标位置 2', { exact: true })).toBeFocused()
      const previousViewport = health.page.viewportSize()
      await health.page.setViewportSize({ width: 640, height: 760 })
      const geometry = await comparisons.nth(0).evaluate((element) => {
        const original = element.querySelector<HTMLElement>('[data-testid="override-original-comparison"]')!,
          target = element.querySelector<HTMLElement>('[data-testid="override-target-comparison"]')!,
          left = original.getBoundingClientRect(),
          right = target.getBoundingClientRect()
        return {
          sideBySide: right.x >= left.right && Math.abs(left.y - right.y) < 1,
          originalFits: original.scrollWidth <= original.clientWidth,
          targetFits: target.scrollWidth <= target.clientWidth
        }
      })
      expect(geometry).toEqual({ sideBySide: true, originalFits: true, targetFits: true })
      // A first-note celebration can overlap this narrow comparison while it
      // expires. Capture the actual unobstructed UI rather than hiding it.
      await health.page.mouse.move(0, 0)
      await expect(health.page.locator('[data-sonner-toast]')).toHaveCount(0, { timeout: 10_000 })
      await comparisons.nth(0).screenshot({ path: testInfo.outputPath('orphaned-relation-comparison-narrow.png') })
      if (previousViewport) await health.page.setViewportSize(previousViewport)
      // Choosing and comparing positions alone must not commit a decision.
      expect((await inspect()).decisions).toEqual(historyBefore.decisions)
      expect((await loadTarget()).editSequence).toBe(initial.editSequence)
      await relation.getByLabel('决定依据', { exact: true }).fill('按两个解析文本位置分别核对关系起点和终点')
      await relation.getByRole('button', { name: '确认重定位', exact: true }).click()
      await expect(relation).toContainText('HUMAN_REMAPPED')
      const remapped = await loadTarget()
      expect(remapped.draftId).toBe(initial.draftId)
      expect(remapped.editSequence).toBeGreaterThan(initial.editSequence)
      expect(remapped.rebase?.state).toBe('conflicted')
      await orphan.getByLabel('决定依据', { exact: true }).fill('原标签依据已删除，明确放弃该项并保留原记录')
      await orphan.getByRole('button', { name: '放弃此项修改', exact: true }).click()
      await expect(orphan).toContainText('HUMAN_DISCARDED')
      await expect(panel.getByTestId('rebase-draft-state')).toHaveAttribute('data-state', 'ready')
      const ready = await loadTarget(),
        preview = await health.page.evaluate((input) => window.jiwei.knowledgeHealth.previewChange(input), {
          draftId: ready.draftId,
          expectedEditSequence: ready.editSequence
        }),
        history = await inspect()
      if (!preview.ok) throw new Error(preview.error.code)
      expect(ready.draftId).toBe(initial.draftId)
      expect(ready.editSequence).toBeGreaterThan(remapped.editSequence)
      expect(ready.patches).toHaveLength(1)
      expect(ready.patches[0]).toMatchObject({
        operationId: relationOperation,
        type: 'relation_edit',
        edit: { action: 'add', from: endpoints[0].span, to: endpoints[1].span }
      })
      expect(preview.data.logicalChanges.flatMap((change) => change.after?.relations ?? [])).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: relationOperation,
            type: 'requires_context',
            basis: 'human',
            validationState: 'confirmed',
            from: expect.objectContaining({ unitId: endpoints[0].span.unitId, textRange: endpoints[0].span.textRange }),
            to: expect.objectContaining({ unitId: endpoints[1].span.unitId, textRange: endpoints[1].span.textRange })
          })
        ])
      )
      expect(preview.data.overrideChanges.map((item) => item.state).sort()).toEqual(['discarded', 'mapped'])
      expect(history.decisions.slice(0, historyBefore.decisions.length)).toEqual(historyBefore.decisions)
      expect(history.decisions).toHaveLength(historyBefore.decisions.length + 2)
      expect(history.decisions.slice(historyBefore.decisions.length)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            original_constraint_id: conflicts.data.items.find((item) => item.originalPatch?.type === 'relation_edit')!.constraintId,
            state: 'mapped'
          }),
          expect.objectContaining({
            original_constraint_id: conflicts.data.items.find((item) => item.originalPatch?.type === 'aux_edit')!.constraintId,
            state: 'discarded'
          })
        ])
      )
      expect(history.planEdits.map((item) => (item as { version: number }).version)).toEqual([0, 1, 2])
      events.push({ stage: 'real-dual-remap-and-explicit-discard', ready, preview, history })
      await health.restart()
      await openParsing()
      await health.page.getByTestId('health-parsing').getByLabel('表示版本', { exact: true }).selectOption(target.revisionId)
      await expect(health.page.getByTestId('rebase-draft-state')).toHaveAttribute('data-state', 'ready')
      expect(await loadTarget()).toEqual(ready)
      const restartedHistory = await inspect()
      expect(restartedHistory.decisions).toEqual(history.decisions)
      expect(restartedHistory.planEdits).toEqual(history.planEdits)
      expect(restartedHistory.draftEdits).toEqual(history.draftEdits)
      expect(
        await health.page.evaluate((input) => window.jiwei.knowledgeHealth.loadDraft(input), {
          ref: original.ref,
          baseRevisionId: original.revisionId,
          draftId: sourceDraft.data.draftId
        })
      ).toEqual(sourceBefore)
      const preserved = await health.app.evaluate(
        (_electron, input) =>
          process
            .getBuiltinModule('node:module')
            .createRequire(input.helper)(input.helper)
            .inspectSavedDraftEvidence(input.dbPath, input.noteId).originals,
        { helper, ...location, noteId: note.id }
      )
      expect(preserved).toEqual(target.baseline)
      events.push({ stage: 'restart-preserved-exact-draft-audits-and-originals', preserved, draft: await loadTarget() })
    } finally {
      writeFileSync(
        testInfo.outputPath('orphaned-relation-observation.json'),
        JSON.stringify(
          {
            directory: health.directory,
            events,
            scope:
              'Engineering Yjs/native parser/store fixture and public UI decisions. Ordinary ingest/model-chain, publication and semantic quality are outside this evidence; no human active revision, approval or score is seeded.'
          },
          null,
          2
        ) + '\n'
      )
    }
  } finally {
    if (application) await application.close()
  }
})
