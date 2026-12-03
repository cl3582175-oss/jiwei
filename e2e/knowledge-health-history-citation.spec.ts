import { test, expect, type ElectronApplication, type Page } from '@playwright/test'
import { build } from 'esbuild'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { launchRagApp } from './fixtures/ragApp'
import { navTo } from './fixtures/nav'
import {
  installHistoryNavigationDiagnostics,
  takeHistoryNavigationDiagnostics,
  inspectHistoryNavigationFreshProof
} from './fixtures/historyNavigationDiagnostics'
import type * as History from './fixtures/knowledgeHealthHistoryEvidence'
import type * as Candidate from './fixtures/knowledgeHealthCandidate'

test.skip(process.env.JIWEI_INGEST_MODEL_TEST !== '1', 'Explicit ordinary serving and real local candidate/reparse resources required')
test('a stopped engineering message keeps its real old citation through human and reparse candidates and restart', async () => {
  test.setTimeout(360_000)
  const directory = process.env.JIWEI_HISTORY_CITATION_OUTPUT
      ? resolve(process.env.JIWEI_HISTORY_CITATION_OUTPUT)
      : mkdtempSync(join(tmpdir(), 'rag-health-history-citation-')),
    offset = relative(resolve('.'), directory)
  if (!offset || (!offset.startsWith('..') && !isAbsolute(offset))) throw new Error('HISTORY_EVIDENCE_MUST_BE_EXTERNAL')
  // An explicit path must be new: never reopen or copy an older evidence DB.
  if (process.env.JIWEI_HISTORY_CITATION_OUTPUT) mkdirSync(directory, { recursive: false })
  const sourcePath = join(directory, 'original.txt'),
    original = 'HISTORY-013 原件保留期为13天😀；仍需独立审批。',
    correction = 'HISTORY-013 人工修正候选保留期为300天😀；仍需独立审批。',
    originalFile = original + '\r\n\r\nHISTORY-CONTEXT-017 原件独立上下文保持不变。\r\n',
    hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex'),
    helper = join(directory, 'history-citation-evidence.cjs'),
    stages: unknown[] = [],
    deliveries: { hash: string; bytes: number }[] = [],
    rendererErrors: string[] = [],
    diagnosticSessions: unknown[] = []
  writeFileSync(sourcePath, originalFile, { flag: 'wx' })
  await build({
    entryPoints: ['e2e/fixtures/knowledgeHealthHistoryEvidence.ts'],
    outfile: helper,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@shared': resolve('src/shared') },
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(resolve('package.json'))});` }
  })
  const receiver = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/history-receipt') {
      response.writeHead(404).end()
      return
    }
    const parts: Buffer[] = []
    for await (const part of request) parts.push(Buffer.from(part))
    const bytes = Buffer.concat(parts)
    deliveries.push({ hash: hash(bytes), bytes: bytes.length })
    response.writeHead(204).end()
  })
  await new Promise<void>((done) => receiver.listen(0, '127.0.0.1', done))
  const address = receiver.address()
  if (!address || typeof address === 'string') throw new Error('OWNED_HISTORY_RECEIVER_REQUIRED')
  let app: ElectronApplication | undefined,
    page: Page,
    passed = false,
    diagnosticsInstalled = false,
    diagnosticPage: Page | undefined,
    diagnosticTarget: { ref: import('../src/shared/knowledgeHealth').SourceRef; revisionId: string } | undefined,
    learningFootprint: ReturnType<typeof History.inspectHistoryLearningFootprint> | null = null
  const owner = <T>(operation: string, args: unknown[]): Promise<T> =>
    app!.evaluate(
      (_electron, input) => {
        const evidence = process.getBuiltinModule('module').createRequire(input.helper)(input.helper)
        return evidence[input.operation](...input.args)
      },
      { helper, operation, args }
    )
  const watch = () => page.on('pageerror', (error) => rendererErrors.push(error.message))
  try {
    app = await launchRagApp(directory, '')
    page = await app.firstWindow()
    watch()
    await page.waitForSelector('nav')
    await installHistoryNavigationDiagnostics(page)
    diagnosticsInstalled = true
    diagnosticPage = page
    const initialLearning = await page.evaluate(() => window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false }))
    expect(initialLearning).toEqual({ autoLearn: false, learnSkills: false })
    expect(await page.evaluate(() => window.jiwei.memory.settings())).toEqual(initialLearning)
    stages.push({ stage: 'learning-disabled-before-inputs', settings: initialLearning })
    // This fails before install if existing verified bytes are missing. No
    // downloader, seeded counter, parser receipt or cached candidate is used.
    const modelResources = await owner<Awaited<ReturnType<typeof History.assertSemanticEmbeddingResources>>>(
      'assertSemanticEmbeddingResources',
      []
    )
    await page.evaluate(async () => {
      const settings = await window.jiwei.settings.get()
      await window.jiwei.settings.set({
        ai: { ...settings.ai, localCompute: 'cpu', embedding: { mode: 'local', providerId: null, model: null } },
        retrieval: { autoUpgrade: false }
      })
      await window.jiwei.embedding.installLocal()
    })
    const source = (await page.evaluate((path) => window.jiwei.sources.importPaths([path]), sourcePath)).imported[0],
      vaultId = (await page.evaluate(() => window.jiwei.vaults.list())).find((vault) => vault.active)!.id,
      ref = { vaultId, entityType: 'source' as const, entityId: source.id }
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.sources.indexStatus(id), source.id)).serving, { timeout: 120_000 })
      .toBe('ready')
    const workspace = await page.evaluate((ref) => window.jiwei.knowledgeHealth.loadParsingWorkspace({ ref }), ref)
    if (!workspace.ok || !workspace.data.activeRevisionId) throw new Error('ORDINARY_SERVING_REVISION_REQUIRED')
    const revisionId = workspace.data.activeRevisionId,
      fixture = await owner<Awaited<ReturnType<typeof History.createHistoryNavigationMessage>>>('createHistoryNavigationMessage', [
        directory,
        source.id,
        original,
        `http://127.0.0.1:${address.port}/history-receipt`
      ])
    // The engineering message was persisted through an independent connection.
    // Complete the real Main lifetime recheck before mounting a manual draft;
    // this ordinary settings API keeps the serving configuration unchanged.
    const policyBeforeMainRecheck = await owner<ReturnType<typeof History.inspectHistoryPolicyEpoch>>('inspectHistoryPolicyEpoch', [
        directory
      ]),
      unchangedSettings = await page.evaluate(async () => {
        const mainRecheckStartedAt = Date.now(),
          before = await window.jiwei.settings.get()
        if (before.retrieval.autoUpgrade !== false) throw new Error('ISOLATED_AUTO_UPGRADE_MUST_STAY_DISABLED')
        const applied = await window.jiwei.settings.set({ retrieval: { autoUpgrade: false } }),
          after = await window.jiwei.settings.get()
        return {
          mainRecheckStartedAt,
          mainRecheckFinishedAt: Date.now(),
          retrievalBefore: before.retrieval,
          retrievalApplied: applied.retrieval,
          retrievalAfter: after.retrieval
        }
      }),
      policyAfterMainRecheck = await owner<ReturnType<typeof History.inspectHistoryPolicyEpoch>>('inspectHistoryPolicyEpoch', [directory]),
      baseline = await owner<ReturnType<typeof History.inspectHistoryNavigationMessage>>('inspectHistoryNavigationMessage', [
        directory,
        fixture.messageId
      ])
    expect(unchangedSettings.retrievalApplied).toEqual(unchangedSettings.retrievalBefore)
    expect(unchangedSettings.retrievalAfter).toEqual(unchangedSettings.retrievalBefore)
    expect(policyBeforeMainRecheck).toMatchObject({ readonly: true, changesBefore: 0, changesAfter: 0 })
    expect(policyAfterMainRecheck).toEqual(policyBeforeMainRecheck)
    stages.push({
      stage: 'normal-main-lifetime-recheck-before-manual-draft',
      reason: 'engineering-message-persisted-through-independent-connection',
      policyBeforeMainRecheck,
      policyAfterMainRecheck,
      mainEventWindow: [unchangedSettings.mainRecheckStartedAt, unchangedSettings.mainRecheckFinishedAt],
      retrievalSettingsUnchanged: unchangedSettings.retrievalAfter
    })
    diagnosticTarget = { ref, revisionId }
    expect(fixture.receipt).toMatchObject({ nonModelHttpDeliveries: 1, modelInferenceRequests: 0, modelCompletion: 'not_requested' })
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0].hash).toBe(fixture.receipt.inputHash)
    expect(deliveries[0].bytes).toBeGreaterThan(0)
    expect(baseline).toMatchObject({ status: 'stopped', providerId: null, model: null, usage: null, providers: 0, formalSendMembers: 0 })
    expect(baseline.snapshots[0]).toMatchObject({
      originalTextHash: hash(original),
      selected: { versionId: revisionId },
      sendCertification: 'message_receipt_only'
    })
    const clickOldCitation = async (stage: string) => {
      await navTo(page, /积微助手/)
      await page.locator(`[data-conversation-id="${fixture.conversationId}"] [data-sidebar-row]`).click()
      const message = page.locator(`[data-message-id="${fixture.messageId}"]`)
      await expect(message).toContainText('工程导航夹具（未生成模型回答）')
      await message.locator('.cite-chip').first().click()
      const originalDialog = page.getByTestId('chat-cited-original')
      const originalReader = originalDialog.getByTestId('controlled-original-text')
      await expect(originalReader.locator('mark')).toHaveText(original)
      await expect(originalReader).not.toContainText(correction)
      await expect(page.getByTestId('settings-dialog')).toBeHidden()
      await originalDialog.getByRole('button', { name: '返回原回答', exact: true }).click()
      await expect(originalDialog).toBeHidden()
      await message.getByTestId('chat-check-answer').click()
      const citation = page.getByTestId('health-evidence-citation').first()
      await expect(citation).toContainText(original)
      await expect(citation).not.toContainText(correction)
      const actual = await page.evaluate((input) => window.jiwei.knowledgeHealth.answerEvidence(input), {
        vaultId,
        messageId: fixture.messageId
      })
      if (!actual.ok) throw new Error(actual.error.code)
      expect(actual.data).toMatchObject({ messageStatus: 'stopped', runId: null, supportState: 'unverified' })
      expect(actual.data.citations[0]).toMatchObject({
        state: 'available',
        snapshot: {
          originalText: original,
          originalTextHash: baseline.snapshots[0].originalTextHash,
          contentHash: baseline.snapshots[0].contentHash,
          selected: { versionId: revisionId },
          sendCertification: 'message_receipt_only'
        }
      })
      const nativeRefs = actual.data.citations[0].snapshot?.selected?.nativeRefs ?? []
      expect(nativeRefs).toEqual(baseline.snapshots[0].selected?.nativeRefs)
      expect(nativeRefs[0]).toMatchObject({
        rootRef: ref,
        sourceSnapshotHash: hash(originalFile),
        revisionId,
        location: {
          kind: 'text',
          precision: 'exact',
          validationStatus: 'verified',
          revisionId,
          start: 0,
          end: Array.from(original).length
        }
      })
      // Retained native locations offer the original; current-source navigation
      // is the honest fallback only when the citation has no native locations.
      await citation.getByRole('button', { name: '查看引用原文', exact: true }).first().click()
      const comparison = page.getByTestId('source-comparison')
      await expect(comparison).toContainText('已保存的不可变表示')
      await expect(comparison).toContainText(original)
      await expect(comparison).not.toContainText(correction)
      await comparison.getByRole('button', { name: '返回回答证据', exact: true }).click()
      await expect(citation).toContainText(original)
      await expect(citation).not.toContainText(correction)
      await page.getByRole('button', { name: '返回原回答', exact: true }).click()
      await expect(message).toBeInViewport()
      const stored = await owner<ReturnType<typeof History.inspectHistoryNavigationMessage>>('inspectHistoryNavigationMessage', [
        directory,
        fixture.messageId
      ])
      expect(stored).toEqual(baseline)
      expect(hash(readFileSync(sourcePath))).toBe(hash(originalFile))
      stages.push({
        stage,
        messageHash: stored.messageHash,
        snapshots: stored.snapshots,
        active: stored.active,
        nativeLocation: nativeRefs[0].location
      })
    }
    await clickOldCitation('before-correction')
    await page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
    await page.getByTestId('settings-dialog').locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
    await page.getByTestId('knowledge-health-center').getByRole('tab', { name: '解析与切片', exact: true }).click()
    await page.getByLabel('选择来源', { exact: true }).selectOption(JSON.stringify([vaultId, 'source', source.id]))
    const editor = page.getByTestId('health-parsing-editor'),
      corrected = editor.getByTestId('health-corrected-text')
    await expect(corrected).toHaveValue(original)
    await corrected.fill(correction)
    await editor.getByRole('button', { name: '预览全部修改并重建', exact: true }).click()
    const preview = page.getByTestId('health-change-preview')
    await expect(preview).toContainText(correction)
    await expect(preview.getByRole('button', { name: '确认并构建候选', exact: true })).toBeEnabled()
    const previousJobs = new Set((await page.evaluate(() => window.jiwei.jobs.list())).map((job) => job.id))
    await preview.getByRole('button', { name: '确认并构建候选', exact: true }).click()
    await expect(editor.getByTestId('health-candidate-state')).toHaveAttribute('data-state', 'done', { timeout: 120_000 })
    await expect(editor.getByTestId('health-candidate-state')).toContainText('等待评测与发布')
    const job = (await page.evaluate(() => window.jiwei.jobs.list())).find(
      (job) => job.kind === 'health.correction' && !previousJobs.has(job.id)
    )
    if (!job) throw new Error('REAL_CORRECTION_JOB_REQUIRED')
    const candidate = await owner<Awaited<ReturnType<typeof Candidate.inspectCandidate>>>('inspectCandidate', [directory, job.id])
    expect(candidate.candidateState).toEqual({ state: 'candidate_ready', purpose: 'health_correction' })
    expect(candidate.correctionVectors?.encoded).toBeGreaterThan(0)
    await page.getByTestId('settings-dialog').getByRole('button', { name: '关闭', exact: true }).click()
    const decision = page.getByTestId('health-leave-decision')
    await expect(decision).toBeVisible()
    await decision.getByRole('button', { name: '保留草稿并离开', exact: true }).click()
    await clickOldCitation('after-human-candidate')
    const reparseJobId = await owner<string>('queueCandidate', [directory, source.id])
    await expect
      .poll(async () => (await page.evaluate(() => window.jiwei.jobs.list())).find((job) => job.id === reparseJobId)?.status, {
        timeout: 120_000
      })
      .toBe('done')
    const reparsed = await owner<Awaited<ReturnType<typeof Candidate.inspectCandidate>>>('inspectCandidate', [directory, reparseJobId])
    expect(reparsed.candidateLineage.some((row) => (row as { root_id: string }).root_id === source.id)).toBe(true)
    await clickOldCitation('after-reparse-candidate')
    diagnosticSessions.push({ stage: 'before-restart', data: await takeHistoryNavigationDiagnostics(page) })
    diagnosticsInstalled = false
    diagnosticPage = undefined
    await app.close()
    app = undefined
    app = await launchRagApp(directory, '', { reuseRetainedModelCache: true })
    page = await app.firstWindow()
    watch()
    await page.waitForSelector('nav')
    await installHistoryNavigationDiagnostics(page)
    diagnosticsInstalled = true
    diagnosticPage = page
    const restartedLearning = await page.evaluate(() => window.jiwei.memory.settings())
    expect(restartedLearning).toEqual({ autoLearn: false, learnSkills: false })
    stages.push({ stage: 'learning-remains-disabled-after-restart', settings: restartedLearning })
    await clickOldCitation('after-restart')
    learningFootprint = await owner<ReturnType<typeof History.inspectHistoryLearningFootprint>>('inspectHistoryLearningFootprint', [
      directory
    ])
    expect(learningFootprint).toEqual({
      readonly: true,
      counts: { memories: 0, concepts: 0, concept_events: 0, skill_feedback: 0, extract_state: 0 },
      switches: { autoLearn: '0', learnSkills: '0' },
      changesBefore: 0,
      changesAfter: 0
    })
    expect(deliveries).toHaveLength(1)
    expect(rendererErrors).toEqual([])
    stages.push({ modelResources, correction: candidate.candidateState, correctionVectors: candidate.correctionVectors, reparseJobId })
    passed = true
  } finally {
    let extraFreshProof: unknown = { state: 'unknown', reason: 'NOT_REQUESTED_AFTER_FAILURE' },
      failureScreenshot: unknown = { state: 'unknown', reason: 'NOT_REQUESTED' }
    if (app && diagnosticsInstalled && diagnosticPage) {
      diagnosticSessions.push({
        stage: passed ? 'passed-before-close' : 'failed-before-close',
        data: await takeHistoryNavigationDiagnostics(diagnosticPage)
      })
      if (!passed) {
        try {
          const path = join(directory, 'history-native-failure.png')
          await diagnosticPage.screenshot({ path })
          failureScreenshot = { path, capturedFromOwnedGeneratedInputWindow: true }
        } catch {
          failureScreenshot = { state: 'unknown', reason: 'PAGE_SCREENSHOT_UNAVAILABLE' }
        }
        if (diagnosticTarget)
          extraFreshProof = await inspectHistoryNavigationFreshProof(diagnosticPage, diagnosticTarget.ref, diagnosticTarget.revisionId)
      }
    }
    writeFileSync(
      join(directory, 'history-native-diagnostics.json'),
      JSON.stringify({ sessions: diagnosticSessions, extraFreshProof, failureScreenshot }, null, 2) + '\n',
      { flag: 'wx' }
    )
    if (app) await app.close()
    await new Promise<void>((done, reject) => receiver.close((error) => (error ? reject(error) : done())))
    writeFileSync(
      join(directory, 'history-citation-result.json'),
      JSON.stringify(
        {
          passed,
          generatedEngineeringInput: true,
          assistantMessageStatus: 'stopped',
          chatModelCompletion: 'not_requested',
          humanAcceptance: false,
          qualityAccepted: false,
          publicationApproved: false,
          localServingAndCandidateModels: 'real execution required',
          originalHash: hash(originalFile),
          deliveries,
          learningFootprint,
          stages,
          rendererErrors
        },
        null,
        2
      ) + '\n',
      { flag: 'wx' }
    )
  }
})
