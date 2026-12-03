import { test, expect } from '@playwright/test'
import { build } from 'esbuild'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import { launchRagApp } from './fixtures/ragApp'
import { closeHealthApplication } from './fixtures/knowledgeHealthApp'
import type * as CandidateOwner from './fixtures/knowledgeHealthCandidate'

test.skip(process.env.JIWEI_INGEST_MODEL_TEST !== '1', 'Explicit real installed local model test')
// eslint-disable-next-line no-empty-pattern
test('a frozen whole-draft preview builds one real human candidate with unchanged-vector reuse while the old index serves', async ({}, testInfo) => {
  test.setTimeout(240_000)
  const directory = testInfo.outputPath('app'),
    path = join(directory, 'original.txt'),
    originalText = 'CORRECTION-017 的归档期限是 250 天。\n\n第二段：审批负责人为周明。\n\n最后一段：交付地点为杭州，原件永久保留。'
  mkdirSync(directory, { recursive: true })
  writeFileSync(path, originalText)
  let app = await launchRagApp(directory)
  let passed = false
  try {
    let page = await app.firstWindow()
    await page.waitForSelector('nav')
    await page.evaluate(async () => {
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({ ai: { ...settings.ai, localCompute: 'cpu' } })
      await window.jiwei.embedding.installLocal()
    })
    const imported = await page.evaluate((path) => window.jiwei.sources.importPaths([path]), path),
      sourceId = imported.imported[0].id
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.sources.indexStatus(id), sourceId)).serving, { timeout: 120_000 })
      .toBe('ready')
    const vaultId = await app.evaluate(({ app }) => {
        const fs = process.getBuiltinModule('fs'),
          path = process.getBuiltinModule('path'),
          config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8'))
        return config.vaults.find((item: { path: string }) => item.path === config.dataDir).id as string
      }),
      ref = { vaultId, entityType: 'source' as const, entityId: sourceId },
      workspace = await page.evaluate((ref) => window.jiwei.knowledgeHealth.loadParsingWorkspace({ ref }), ref)
    if (!workspace.ok || !workspace.data.activeRevisionId) throw new Error('Actual serving revision missing')
    const revisionId = workspace.data.activeRevisionId,
      mapping = await page.evaluate((input) => window.jiwei.knowledgeHealth.unitMap(input), { ref, revisionId, pageSize: 100 })
    if (!mapping.ok) throw new Error('Actual source mapping missing: ' + mapping.error.code)
    const first = mapping.data.texts.find((item) => item.text.includes('250 天'))!,
      second = mapping.data.texts.find((item) => item.text.includes('审批负责人'))!
    expect(first.span.unitId).not.toBe(second.span.unitId)
    const saved = await page.evaluate((input) => window.jiwei.knowledgeHealth.saveDraft(input), {
      ref,
      baseRevisionId: revisionId,
      expectedEditSequence: 0,
      patches: [
        {
          type: 'text_correct' as const,
          operationId: uuidv7(),
          baseRevisionId: revisionId,
          anchor: first.span,
          beforeHash: first.span.textRange!.rangeHash,
          targetSpan: first.span,
          replacementText: first.text.replace('250 天', '300 天'),
          reason: 'HUMAN_CORRECTION'
        },
        {
          type: 'aux_edit' as const,
          operationId: uuidv7(),
          baseRevisionId: revisionId,
          anchor: second.span,
          beforeHash: second.span.textRange!.rangeHash,
          unitRef: second.span,
          field: 'label' as const,
          value: '人工核对负责人',
          origin: 'human' as const,
          reason: 'HUMAN_AUXILIARY_EDIT'
        }
      ]
    })
    if (!saved.ok) throw new Error('Actual draft save failed: ' + saved.error.code)
    const preview = await page.evaluate((input) => window.jiwei.knowledgeHealth.previewChange(input), {
      draftId: saved.data.draftId,
      expectedEditSequence: saved.data.editSequence
    })
    if (!preview.ok) throw new Error('Actual preview failed: ' + preview.error.code)
    expect(preview.data.patches).toHaveLength(2)
    expect(preview.data.projectionChanges.state).toBe('ready')
    expect(preview.data.draftValidity).toBe('valid')
    expect(preview.data.beforeProjections.length).toBeGreaterThan(0)
    expect(preview.data.plannedProjections.length).toBeGreaterThan(0)
    expect(preview.data.encodingChanges.some((item) => item.text?.includes('300 天') && item.state === 'pending')).toBe(true)
    expect(preview.data.encodingChanges.every((item) => item.reasonCode === 'CANDIDATE_NOT_BUILT')).toBe(true)
    expect(preview.data.logicalChanges.some((change) => change.after?.auxiliary?.some((item) => item.value === '人工核对负责人'))).toBe(
      true
    )
    const helper = join(directory, 'candidate-test-owner.cjs')
    await build({
      entryPoints: ['e2e/fixtures/knowledgeHealthCandidate.ts'],
      outfile: helper,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      alias: { '@shared': resolve('src/shared') },
      banner: { js: `require = require('node:module').createRequire(${JSON.stringify(resolve('package.json'))});` }
    })
    const inspect = (jobId?: string): ReturnType<typeof CandidateOwner.inspectCandidate> =>
      app.evaluate(
        (_electron, p) => process.getBuiltinModule('module').createRequire(p.helper)(p.helper).inspectCandidate(p.directory, p.jobId),
        { helper, directory, jobId }
      )
    const before = await inspect(),
      idempotencyKey = 'actual-correction-confirm-' + uuidv7(),
      confirmed = await page.evaluate((input) => window.jiwei.knowledgeHealth.confirmChange(input), {
        previewToken: preview.data.previewToken,
        idempotencyKey
      })
    if (!confirmed.ok) throw new Error('Actual confirmation failed: ' + confirmed.error.code)
    expect(confirmed.data.state).toBe('building')
    const replay = await page.evaluate((input) => window.jiwei.knowledgeHealth.confirmChange(input), {
      previewToken: preview.data.previewToken,
      idempotencyKey
    })
    expect(replay).toEqual(confirmed)
    await expect
      .poll(
        async () => {
          const status = (await page.evaluate(() => window.jiwei.jobs.list())).find((job) => job.id === confirmed.data.job.jobId)?.status
          return status && ['done', 'failed', 'canceled'].includes(status)
        },
        {
          timeout: 120_000,
          intervals: [500]
        }
      )
      .toBe(true)
    const completed = (await page.evaluate(() => window.jiwei.jobs.list())).find((job) => job.id === confirmed.data.job.jobId)!
    expect(completed.status, completed.error ?? '').toBe('done')
    const candidate = await inspect(confirmed.data.job.jobId)
    expect(candidate.candidate?.manifest.id).toBe(confirmed.data.candidateManifestId)
    expect(candidate.candidateState).toEqual({ state: 'candidate_ready', purpose: 'health_correction' })
    expect(candidate.correctionConfirmations).toBe(1)
    expect(candidate.correctionVectors?.reused).toBeGreaterThanOrEqual(1)
    expect(candidate.correctionVectors?.encoded).toBeGreaterThanOrEqual(2)
    expect(candidate.active).toEqual(before.active)
    expect(candidate.publications).toBe(before.publications)
    const human = candidate.candidateLineage.find((row) => (row as { root_id: string }).root_id === sourceId) as {
      revision_id: string
      parent_revision_id: string
      origin: string
    }
    expect(human).toMatchObject({ parent_revision_id: revisionId, origin: 'human' })
    const corrected = await page.evaluate((input) => window.jiwei.knowledgeHealth.unitMap(input), {
      ref,
      revisionId: human.revision_id,
      pageSize: 100
    })
    if (!corrected.ok) throw new Error('Human candidate read failed: ' + corrected.error.code)
    expect(corrected.data.texts.some((item) => item.text.includes('300 天'))).toBe(true)
    expect(corrected.data.texts.some((item) => item.text.includes('人工核对负责人'))).toBe(false)
    const served = await page.evaluate(
      (id) => window.jiwei.knowledge.search('CORRECTION-017 的归档期限', { type: 'items', notes: [], sources: [id] }, 8),
      sourceId
    )
    expect(served.map((hit) => hit.text).join('\n')).toContain('250 天')
    expect(served.every((hit) => hit.evidence?.versionId === revisionId)).toBe(true)
    expect(readFileSync(path, 'utf8')).toBe(originalText)
    await closeHealthApplication(app)
    app = await launchRagApp(directory)
    page = await app.firstWindow()
    await page.waitForSelector('nav')
    expect((await inspect(confirmed.data.job.jobId)).active).toEqual(before.active)
    expect((await inspect(confirmed.data.job.jobId)).candidateState).toEqual(candidate.candidateState)
    // The actual Settings entry previews and confirms the same durable draft;
    // no UI-only success state or replacement index is seeded by this test.
    await page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
    await page.getByTestId('settings-dialog').locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
    await page.getByTestId('knowledge-health-center').getByRole('tab', { name: '解析与切片', exact: true }).click()
    await page.getByLabel('选择来源', { exact: true }).selectOption(JSON.stringify([ref.vaultId, ref.entityType, ref.entityId]))
    await page.getByLabel('表示版本', { exact: true }).selectOption(revisionId)
    const editor = page.getByTestId('health-parsing-editor')
    await editor.getByRole('button', { name: '预览全部修改并重建', exact: true }).click()
    const dialog = page.getByTestId('health-change-preview')
    await expect(dialog).toContainText('300 天')
    await expect(dialog).toContainText('人工核对负责人')
    await expect(dialog.getByRole('button', { name: '确认并构建候选', exact: true })).toBeEnabled()
    await dialog.getByRole('button', { name: '确认并构建候选', exact: true }).click()
    await expect(editor.getByTestId('health-candidate-state')).toHaveAttribute('data-state', 'done', { timeout: 120_000 })
    await expect(editor.getByTestId('health-candidate-state')).toContainText('等待评测与发布')
    expect((await inspect()).active).toEqual(before.active)
    expect(readFileSync(path, 'utf8')).toBe(originalText)

    // An ordinary producer creates this machine reparse. Explicitly discarding
    // inherited intent is itself a reviewable action even when no patch remains.
    const reparsing = (await app.evaluate(
      (_electron, input) =>
        process.getBuiltinModule('module').createRequire(input.helper)(input.helper).queueCandidate(input.directory, input.sourceId),
      { helper, directory, sourceId }
    )) as Awaited<ReturnType<typeof CandidateOwner.queueCandidate>>
    await expect
      .poll(async () => (await page.evaluate(() => window.jiwei.jobs.list())).find((job) => job.id === reparsing)?.status, {
        timeout: 120_000
      })
      .toBe('done')
    const reparsed = await inspect(reparsing),
      machine = reparsed.candidateLineage.find((row) => (row as { root_id: string }).root_id === sourceId) as {
        revision_id: string
        parent_revision_id: string
        origin: string
      }
    expect(machine).toMatchObject({ parent_revision_id: revisionId, origin: 'machine' })
    const inherited = await page.evaluate((input) => window.jiwei.knowledgeHealth.prepareOverrideRebase(input), {
      ref,
      candidateRevisionId: machine.revision_id,
      sourceDraft: { draftId: saved.data.draftId, expectedEditSequence: saved.data.editSequence }
    })
    if (!inherited.ok || !inherited.data.rebase) throw new Error('Actual inheritance could not be prepared')
    const inheritedPreview = await page.evaluate((input) => window.jiwei.knowledgeHealth.previewChange(input), {
      draftId: inherited.data.draftId,
      expectedEditSequence: inherited.data.editSequence
    })
    if (!inheritedPreview.ok) throw new Error('Inherited preview failed: ' + inheritedPreview.error.code)
    expect(inheritedPreview.data.draftValidity).toBe('valid')
    expect(inheritedPreview.data.projectionChanges.state).toBe('ready')
    expect(inheritedPreview.data.overrideChanges.every((item) => item.state === 'mapped')).toBe(true)
    expect(inheritedPreview.data.patches).toHaveLength(2)
    expect(inheritedPreview.data.logicalChanges.some((item) => item.afterText?.includes('300 天'))).toBe(true)
    expect(
      inheritedPreview.data.logicalChanges.some((item) => item.after?.auxiliary?.some((field) => field.value === '人工核对负责人'))
    ).toBe(true)
    const inheritedConfirmation = await page.evaluate((input) => window.jiwei.knowledgeHealth.confirmChange(input), {
      previewToken: inheritedPreview.data.previewToken,
      idempotencyKey: 'actual-unique-inheritance-' + uuidv7()
    })
    if (!inheritedConfirmation.ok) throw new Error('Inherited confirmation failed: ' + inheritedConfirmation.error.code)
    await expect
      .poll(
        async () =>
          (await page.evaluate(() => window.jiwei.jobs.list())).find((job) => job.id === inheritedConfirmation.data.job.jobId)?.status,
        { timeout: 120_000 }
      )
      .toBe('done')
    const inheritedCandidate = await inspect(inheritedConfirmation.data.job.jobId),
      inheritedHuman = inheritedCandidate.candidateLineage.find((row) => (row as { root_id: string }).root_id === sourceId) as {
        revision_id: string
        parent_revision_id: string
        origin: string
      }
    expect(inheritedHuman).toMatchObject({ origin: 'human', parent_revision_id: machine.revision_id })
    expect(inheritedCandidate.active).toEqual(before.active)
    expect(inheritedCandidate.publications).toBe(before.publications)
    const inheritedView = await page.evaluate((input) => window.jiwei.knowledgeHealth.unitMap(input), {
      ref,
      revisionId: inheritedHuman.revision_id,
      pageSize: 100
    })
    if (!inheritedView.ok) throw new Error('Inherited human candidate unreadable: ' + inheritedView.error.code)
    expect(inheritedView.data.texts.some((item) => item.text.includes('300 天'))).toBe(true)
    expect(inheritedView.data.units.items.some((unit) => unit.manualConstraintRefs.length > 0)).toBe(true)
    let discarded = inherited.data
    for (const constraintId of saved.data.constraintIds) {
      const result = await page.evaluate((input) => window.jiwei.knowledgeHealth.resolveOverrideConflict(input), {
        ref,
        candidateRevisionId: machine.revision_id,
        rebaseId: discarded.rebase!.rebaseId,
        expectedVersion: discarded.rebase!.currentVersion,
        constraintId,
        decision: 'discard' as const,
        reason: '核对原件后明确放弃旧工作稿修改'
      })
      if (!result.ok) throw new Error('Actual discard failed: ' + result.error.code)
      discarded = result.data.draft
    }
    const emptyPreview = await page.evaluate((input) => window.jiwei.knowledgeHealth.previewChange(input), {
      draftId: discarded.draftId,
      expectedEditSequence: discarded.editSequence
    })
    if (!emptyPreview.ok) throw new Error('Explicit discard preview failed: ' + emptyPreview.error.code)
    expect(emptyPreview.data.patches).toEqual([])
    expect(emptyPreview.data.draftValidity).toBe('valid')
    expect(emptyPreview.data.overrideChanges.map((item) => item.state)).toEqual(['discarded', 'discarded'])
    expect(emptyPreview.data.projectionChanges.state).toBe('ready')
    const confirmedDiscard = await page.evaluate((input) => window.jiwei.knowledgeHealth.confirmChange(input), {
      previewToken: emptyPreview.data.previewToken,
      idempotencyKey: 'actual-full-discard-' + uuidv7()
    })
    if (!confirmedDiscard.ok) throw new Error('Explicit discard confirmation failed: ' + confirmedDiscard.error.code)
    await expect
      .poll(
        async () => (await page.evaluate(() => window.jiwei.jobs.list())).find((job) => job.id === confirmedDiscard.data.job.jobId)?.status,
        { timeout: 120_000 }
      )
      .toBe('done')
    const afterDiscard = await inspect(confirmedDiscard.data.job.jobId),
      discardedHuman = afterDiscard.candidateLineage.find((row) => (row as { root_id: string }).root_id === sourceId) as {
        revision_id: string
        parent_revision_id: string
        origin: string
      }
    expect(discardedHuman).toMatchObject({ parent_revision_id: machine.revision_id, origin: 'human' })
    expect(afterDiscard.correctionVectors?.encoded).toBe(0)
    expect(afterDiscard.correctionVectors?.reused).toBeGreaterThan(0)
    expect(afterDiscard.active).toEqual(before.active)
    const discardedView = await page.evaluate((input) => window.jiwei.knowledgeHealth.unitMap(input), {
      ref,
      revisionId: discardedHuman.revision_id,
      pageSize: 100
    })
    if (!discardedView.ok) throw new Error('Explicit discard candidate is unreadable')
    expect(discardedView.data.units.items.every((unit) => unit.manualConstraintRefs.length === 0)).toBe(true)
    expect(discardedView.data.texts.some((item) => item.text.includes('250 天'))).toBe(true)
    expect(readFileSync(path, 'utf8')).toBe(originalText)
    const settingsDialog = page.getByTestId('settings-dialog')
    await settingsDialog.getByRole('button', { name: '关闭', exact: true }).click()
    const leave = page.getByTestId('health-leave-decision')
    if (await leave.isVisible()) await leave.getByRole('button', { name: '保留草稿并离开', exact: true }).click()
    await expect(settingsDialog).toBeHidden()
    writeFileSync(
      testInfo.outputPath('inheritance-observations.json'),
      JSON.stringify(
        {
          evidence: 'real unactivated human candidates; explicit working-draft inheritance; no quality or publication approval',
          originalText,
          before,
          reparsed,
          inheritedDraft: inherited.data,
          inheritedPreview: inheritedPreview.data,
          inheritedCandidate,
          afterDiscard
        },
        null,
        2
      )
    )
    passed = true
  } finally {
    await closeHealthApplication(app, !passed)
    // Retain the isolated originals/database/logs at Playwright's owned output
    // path, including on failure; runtime copies can be removed after shutdown.
  }
})

test('a confirmed correction pauses across restart, rolls back a real index write failure, retries and cancels without replacing the serving index', async () => {
  test.setTimeout(240_000)
  const directory = mkdtempSync(join(tmpdir(), 'rag-correction-recovery-')),
    path = join(directory, 'original.txt'),
    text = 'RECOVERY-019 的保存期限为 250 天。\n\n审批负责人为周明。\n\n末段：杭州交付，原件保留。'
  writeFileSync(path, text)
  let app = await launchRagApp(directory)
  try {
    let page = await app.firstWindow()
    await page.waitForSelector('nav')
    await page.evaluate(async () => {
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({ ai: { ...settings.ai, localCompute: 'cpu' } })
      await window.jiwei.embedding.installLocal()
    })
    const imported = await page.evaluate((path) => window.jiwei.sources.importPaths([path]), path),
      sourceId = imported.imported[0].id
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.sources.indexStatus(id), sourceId)).serving, { timeout: 120_000 })
      .toBe('ready')
    const vaultId = await app.evaluate(({ app }) => {
        const fs = process.getBuiltinModule('fs'),
          path = process.getBuiltinModule('path'),
          config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'jiwei-config.json'), 'utf8'))
        return config.vaults.find((item: { path: string }) => item.path === config.dataDir).id as string
      }),
      ref = { vaultId, entityType: 'source' as const, entityId: sourceId },
      workspace = await page.evaluate((ref) => window.jiwei.knowledgeHealth.loadParsingWorkspace({ ref }), ref)
    if (!workspace.ok || !workspace.data.activeRevisionId) throw new Error('Actual baseline missing')
    const revisionId = workspace.data.activeRevisionId,
      map = await page.evaluate((input) => window.jiwei.knowledgeHealth.unitMap(input), { ref, revisionId, pageSize: 100 })
    if (!map.ok) throw new Error('Actual original mapping missing')
    const first = map.data.texts.find((item) => item.text.includes('250 天'))!,
      saved = await page.evaluate((input) => window.jiwei.knowledgeHealth.saveDraft(input), {
        ref,
        baseRevisionId: revisionId,
        expectedEditSequence: 0,
        patches: [
          {
            type: 'text_correct' as const,
            operationId: uuidv7(),
            baseRevisionId: revisionId,
            anchor: first.span,
            targetSpan: first.span,
            beforeHash: first.span.textRange!.rangeHash,
            replacementText: first.text.replace('250 天', '300 天'),
            reason: 'HUMAN_CORRECTION'
          }
        ]
      })
    if (!saved.ok) throw new Error('Actual draft save failed: ' + saved.error.code)
    const helper = join(directory, 'candidate-test-owner.cjs')
    await build({
      entryPoints: ['e2e/fixtures/knowledgeHealthCandidate.ts'],
      outfile: helper,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      alias: { '@shared': resolve('src/shared') },
      banner: { js: `require = require('node:module').createRequire(${JSON.stringify(resolve('package.json'))});` }
    })
    const schedule = (enabled: boolean) =>
        app.evaluate(
          (_electron, p) =>
            process.getBuiltinModule('module').createRequire(p.helper)(p.helper).deferCorrectionJobs(p.directory, p.enabled),
          { helper, directory, enabled }
        ),
      fault = (enabled: boolean) =>
        app.evaluate(
          (_electron, p) => process.getBuiltinModule('module').createRequire(p.helper)(p.helper).setIndexWriteFault(p.directory, p.enabled),
          { helper, directory, enabled }
        ),
      inspect = (jobId?: string): ReturnType<typeof CandidateOwner.inspectCandidate> =>
        app.evaluate(
          (_electron, p) => process.getBuiltinModule('module').createRequire(p.helper)(p.helper).inspectCandidate(p.directory, p.jobId),
          { helper, directory, jobId }
        ),
      before = await inspect(),
      previewInput = { draftId: saved.data.draftId, expectedEditSequence: saved.data.editSequence }
    await schedule(true)
    const preview = await page.evaluate((input) => window.jiwei.knowledgeHealth.previewChange(input), previewInput)
    if (!preview.ok) throw new Error('Actual preview failed: ' + preview.error.code)
    const confirmed = await page.evaluate((input) => window.jiwei.knowledgeHealth.confirmChange(input), {
      previewToken: preview.data.previewToken,
      idempotencyKey: 'actual-recovery-' + uuidv7()
    })
    if (!confirmed.ok) throw new Error('Actual confirmation failed: ' + confirmed.error.code)
    const pause = await page.evaluate((input) => window.jiwei.knowledgeHealth.taskAction(input), {
      vaultId,
      jobId: confirmed.data.job.jobId,
      action: 'pause' as const
    })
    expect(pause).toMatchObject({ ok: true, data: { status: 'paused' } })
    expect((await inspect(confirmed.data.job.jobId)).correctionRevisionCount).toBe(0)
    const addedCase = (await app.evaluate(
      (_electron, p) => process.getBuiltinModule('module').createRequire(p.helper)(p.helper).addRelatedCase(p.directory, p.ref),
      { helper, directory, ref }
    )) as string
    expect(preview.data.impact.caseIds).not.toContain(addedCase)
    await app.close()
    app = await launchRagApp(directory)
    page = await app.firstWindow()
    await page.waitForSelector('nav')
    expect((await page.evaluate(() => window.jiwei.jobs.list())).find((job) => job.id === confirmed.data.job.jobId)?.status).toBe('paused')
    await fault(true)
    const resumed = await page.evaluate((input) => window.jiwei.knowledgeHealth.taskAction(input), {
      vaultId,
      jobId: confirmed.data.job.jobId,
      action: 'resume' as const
    })
    expect(resumed.ok).toBe(true)
    await expect
      .poll(async () => (await page.evaluate(() => window.jiwei.jobs.list())).find((job) => job.id === confirmed.data.job.jobId)?.status, {
        timeout: 120_000
      })
      .toBe('failed')
    const failed = await inspect(confirmed.data.job.jobId)
    expect(failed.job?.error).toContain('CONTROLLED_INDEX_WRITE_FAILURE')
    expect(failed.correctionRevisionCount).toBe(0)
    expect(failed.correctionManifestCount).toBe(0)
    expect(failed.active).toEqual(before.active)
    expect(failed.publications).toBe(before.publications)
    const oldHits = await page.evaluate(
      (id) => window.jiwei.knowledge.search('RECOVERY-019 的保存期限', { type: 'items', notes: [], sources: [id] }, 8),
      sourceId
    )
    expect(oldHits.map((hit) => hit.text).join('\n')).toContain('250 天')
    await fault(false)
    const retry = await page.evaluate((input) => window.jiwei.knowledgeHealth.taskAction(input), {
      vaultId,
      jobId: confirmed.data.job.jobId,
      action: 'retry' as const
    })
    expect(retry.ok).toBe(true)
    await expect
      .poll(async () => (await page.evaluate(() => window.jiwei.jobs.list())).find((job) => job.id === confirmed.data.job.jobId)?.status, {
        timeout: 120_000
      })
      .toBe('done')
    const completed = await inspect(confirmed.data.job.jobId)
    expect(completed.candidateState).toEqual({ state: 'candidate_ready', purpose: 'health_correction' })
    expect(completed.correctionRevisionCount).toBe(1)
    expect(completed.correctionManifestCount).toBe(1)
    expect(completed.correctionVectors?.encoded).toBe(0)
    expect(completed.correctionVectors?.reused).toBeGreaterThanOrEqual(3)
    expect(completed.active).toEqual(before.active)
    const publication = (await app.evaluate(
      (_electron, p) =>
        process.getBuiltinModule('module').createRequire(p.helper)(p.helper).queueUnapprovedPublication(p.directory, p.candidate),
      { helper, directory, candidate: completed.candidate }
    )) as string
    await expect
      .poll(async () => (await page.evaluate(() => window.jiwei.jobs.list())).find((job) => job.id === publication)?.status, {
        timeout: 30_000
      })
      .toBe('failed')
    expect((await inspect(publication)).job?.error).toContain('HEALTH_GATE_REQUIRED')
    const cancelPreview = await page.evaluate((input) => window.jiwei.knowledgeHealth.previewChange(input), previewInput)
    if (!cancelPreview.ok) throw new Error('Cancellation preview failed: ' + cancelPreview.error.code)
    expect(cancelPreview.data.impact.caseIds).toContain(addedCase)
    const cancelBuild = await page.evaluate((input) => window.jiwei.knowledgeHealth.confirmChange(input), {
      previewToken: cancelPreview.data.previewToken,
      idempotencyKey: 'actual-cancel-' + uuidv7()
    })
    if (!cancelBuild.ok) throw new Error('Cancellation confirmation failed: ' + cancelBuild.error.code)
    const canceled = await page.evaluate((input) => window.jiwei.knowledgeHealth.taskAction(input), {
      vaultId,
      jobId: cancelBuild.data.job.jobId,
      action: 'cancel' as const
    })
    expect(canceled).toMatchObject({ ok: true, data: { status: 'canceled' } })
    const final = await inspect(cancelBuild.data.job.jobId)
    expect(final.correctionRevisionCount).toBe(0)
    expect(final.correctionManifestCount).toBe(0)
    expect(final.active).toEqual(before.active)
    expect(final.publications).toBe(before.publications)
    expect(readFileSync(path, 'utf8')).toBe(text)
    await schedule(false)
  } finally {
    await app.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
