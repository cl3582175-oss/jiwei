import { expect, test, type ElectronApplication, type Page, type TestInfo } from '@playwright/test'
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import type { SourceIR } from '../src/shared/ragCore'
import { launchRagApp } from './fixtures/ragApp'
import { finalizeStalePreviewApp, observeStalePreviewAppProcess } from './fixtures/ragStalePreviewLifecycle'
import {
  formulaRelationBody,
  formulaRelationFormula,
  formulaRelationSheet,
  formulaRelationWorkbook,
  type inspectNativeCorrectionPreview,
  type invalidateNativeCorrectionPreview
} from './fixtures/ragStalePreview'
import type * as CitationRegistration from './fixtures/ragCorrectionCitationRegistration'

test.skip(
  process.env.JIWEI_INGEST_MODEL_TEST !== '1',
  'Requires existing authorized local embedding resources; no downloads or model substitute'
)

type Observation = Awaited<ReturnType<typeof inspectNativeCorrectionPreview>>
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

function assertCells(ir: SourceIR, originalHash: string) {
  expect(ir.snapshotHash).toBe(originalHash)
  const cells = ir.nodes.filter((node) => node.cell)
  expect(cells.map((node) => node.cell!.address)).toEqual(['A1', 'D8'])
  const [body, formula] = cells
  expect(body.text).toBe(formulaRelationBody)
  expect(body.nativeRefs[0].location).toMatchObject({ kind: 'sheet', sheetName: formulaRelationSheet, region: 'A1' })
  expect(formula.text).toBeNull()
  expect(formula.cell).toMatchObject({
    address: 'D8',
    formula: formulaRelationFormula,
    cachedValue: null,
    display: null,
    cacheState: 'missing'
  })
  expect(formula.nativeRefs[0].location).toMatchObject({ kind: 'sheet', sheetName: formulaRelationSheet, region: 'D8' })
  expect(formula.nativeRefs[0].textRange).toBeUndefined()
  return { body, formula }
}

type BeforeEditor = (input: {
  app: ElectronApplication
  directory: string
  helper: string
  sourceId: string
  revisionId: string
}) => Promise<void>
async function prepareScenario(
  app: ElectronApplication,
  page: Page,
  directory: string,
  helper: string,
  bytes: Buffer,
  events: unknown[],
  beforeEditor?: BeforeEditor
) {
  const original = join(directory, 'original.xlsx'),
    originalHash = hash(bytes)
  await page.waitForSelector('nav')
  const resources = await app.evaluate(async (_electron, helper) => {
    return process.getBuiltinModule('module').createRequire(helper)(helper).prepareStructuredEvidenceResources()
  }, helper)
  events.push({ stage: 'existing-local-resources-verified', resources })
  await page.evaluate(async () => {
    await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
    const settings = await window.jiwei.settings.get()
    await window.jiwei.settings.set({
      ai: { ...settings.ai, localCompute: 'cpu', embedding: { mode: 'local', providerId: null, model: null } },
      retrieval: { autoUpgrade: false }
    })
    await window.jiwei.embedding.installLocal()
  })
  const imported = await page.evaluate((file) => window.jiwei.sources.importPaths([file]), original)
  expect(imported.imported).toHaveLength(1)
  const sourceId = imported.imported[0].id,
    vaultId = (await page.evaluate(() => window.jiwei.vaults.list())).find((vault) => vault.active)!.id,
    ref = { vaultId, entityType: 'source' as const, entityId: sourceId }
  await expect
    .poll(async () => (await page.evaluate((id) => window.jiwei.sources.indexStatus(id), sourceId)).serving, { timeout: 150_000 })
    .toBe('ready')
  const workspace = await page.evaluate((ref) => window.jiwei.knowledgeHealth.loadParsingWorkspace({ ref }), ref)
  if (!workspace.ok || !workspace.data.activeRevisionId) throw new Error('STALE_PREVIEW_REAL_SERVING_REVISION_REQUIRED')
  const revisionId = workspace.data.activeRevisionId,
    machine = await page.evaluate((input) => window.jiwei.knowledgeHealth.loadRepresentation(input), {
      ref,
      revisionId,
      view: 'machine' as const
    })
  if (!machine.ok || !machine.data.sourceIR) throw new Error('STALE_PREVIEW_REAL_NATIVE_TABLE_REQUIRED')
  const originalIR = machine.data.sourceIR,
    { body, formula } = assertCells(originalIR, originalHash),
    observe = (): Promise<Observation> =>
      app.evaluate(
        (_electron, input) =>
          process
            .getBuiltinModule('module')
            .createRequire(input.helper)(input.helper)
            .inspectNativeCorrectionPreview(input.directory, input.sourceId),
        { helper, directory, sourceId }
      ),
    loadDraft = () => page.evaluate((input) => window.jiwei.knowledgeHealth.loadDraft(input), { ref, baseRevisionId: revisionId })
  if (machine.data.previewId)
    await page.evaluate((previewId) => window.jiwei.knowledgeHealth.releaseSourcePreview({ previewId }), machine.data.previewId)
  await beforeEditor?.({ app, directory, helper, sourceId, revisionId })
  const baseline = await observe()
  expect(baseline).toMatchObject({ readonly: true, totalChanges: { before: 0, after: 0 }, vaultId })
  expect(baseline.previews).toEqual([])
  expect(baseline.confirmations).toEqual([])
  expect(baseline.jobs).toEqual([])
  expect(baseline.candidates).toEqual([])
  expect(baseline.originals.machine.find((row) => (row as { id: string }).id === revisionId)).toBeDefined()
  expect(baseline.epochs).toHaveLength(1)
  expect(baseline.epochs[0]).toMatchObject({ state: 'verified', reasonCode: 'PINNED_IDENTITY' })
  events.push({ stage: 'ordinary-import-real-serving-index', ref, revisionId, originalHash, baseline })

  await page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
  await page.getByTestId('settings-dialog').locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
  await page.getByTestId('knowledge-health-center').getByRole('tab', { name: '解析与切片', exact: true }).click()
  await page.getByLabel('选择来源', { exact: true }).selectOption(JSON.stringify([vaultId, 'source', sourceId]))
  const editor = page.getByTestId('health-parsing-editor'),
    chunk = editor.getByTestId('health-chunk-editor')
  await editor.locator(`[data-native-unit="${body.id}"]`).click()
  await expect(chunk.getByTestId('health-selected-chunk')).toContainText(formulaRelationBody)
  const context = chunk.locator('summary').filter({ hasText: '关联上下文' })
  if (!(await context.evaluate((element) => (element.parentElement as HTMLDetailsElement).open))) await context.click()
  const target = chunk.getByLabel('关联目标', { exact: true })
  await expect(target).toBeEnabled()
  const formulaOption = target.locator(`option[value="${formula.id}"]`)
  await expect(formulaOption).toContainText('D8')
  await expect(formulaOption).toContainText(formulaRelationFormula)
  await expect(formulaOption).toContainText('缺少缓存值')
  await chunk.getByLabel('关系类型', { exact: true }).selectOption('requires_context')
  await target.selectOption(formula.id)
  await chunk.getByLabel('核对依据', { exact: true }).fill('已核对原件 A1 正文与 D8 原始公式，缺缓存不补零。')
  await chunk.getByRole('button', { name: '添加关系', exact: true }).click()
  const save = editor.getByRole('button', { name: '保存草稿', exact: true })
  await expect(save).toBeEnabled()
  await save.click()
  await expect(save).toBeDisabled()
  const saved = await loadDraft()
  if (!saved.ok || !saved.data) throw new Error('STALE_PREVIEW_UI_RELATION_DRAFT_REQUIRED')
  const draft = saved.data
  expect(draft.validity).toBe('valid')
  expect(draft.conflicts).toEqual([])
  expect(draft.patches).toHaveLength(1)
  const relation = draft.patches[0]
  if (relation.type !== 'relation_edit') throw new Error('STALE_PREVIEW_UI_RELATION_PATCH_REQUIRED')
  expect(relation).toMatchObject({
    baseRevisionId: revisionId,
    edit: {
      action: 'add',
      relationType: 'requires_context',
      from: { unitId: body.id, revisionId },
      to: { unitId: formula.id, revisionId },
      basis: '已核对原件 A1 正文与 D8 原始公式，缺缓存不补零。'
    }
  })
  expect(relation.edit.to.textRange).toBeUndefined()
  await expect(editor.getByTestId('health-candidate-state')).toHaveCount(0)
  events.push({ stage: 'real-ui-saved-A1-to-D8-native-relation', draft })

  const assertOriginalAndDraft = async () => {
      expect(readFileSync(original).equals(bytes)).toBe(true)
      expect(hash(readFileSync(original))).toBe(originalHash)
      expect(await loadDraft()).toEqual(saved)
      const state = await observe()
      expect(state).toMatchObject({ readonly: true, totalChanges: { before: 0, after: 0 } })
      expect(state.originals.source).toEqual(baseline.originals.source)
      expect(state.originals.active).toEqual(baseline.originals.active)
      expect(state.originals.publications).toEqual(baseline.originals.publications)
      expect(state.originals.machine.find((row) => (row as { id: string }).id === revisionId)).toEqual(
        baseline.originals.machine.find((row) => (row as { id: string }).id === revisionId)
      )
      const retained = await page.evaluate((input) => window.jiwei.knowledgeHealth.loadRepresentation(input), {
        ref,
        revisionId,
        view: 'machine' as const
      })
      if (!retained.ok || !retained.data.sourceIR) throw new Error('STALE_PREVIEW_RETAINED_ORIGINAL_REQUIRED')
      expect(retained.data.sourceIR).toEqual(originalIR)
      assertCells(retained.data.sourceIR, originalHash)
      if (retained.data.previewId)
        await page.evaluate((previewId) => window.jiwei.knowledgeHealth.releaseSourcePreview({ previewId }), retained.data.previewId)
      return state
    },
    openPreview = async () => {
      const previous = new Set((await observe()).previews.map((row) => row.previewToken))
      await editor.getByRole('button', { name: '预览全部修改并重建', exact: true }).click()
      const dialog = page.getByTestId('health-change-preview')
      await expect(dialog).toBeVisible({ timeout: 60_000 })
      await expect(dialog.getByRole('button', { name: '确认并构建候选', exact: true })).toBeEnabled({ timeout: 60_000 })
      await expect(dialog).toContainText('D8')
      await expect(dialog).toContainText('已核对原件 A1 正文与 D8 原始公式')
      const current = await observe(),
        added = current.previews.filter((row) => !previous.has(row.previewToken))
      expect(added).toHaveLength(1)
      expect(added[0]).toMatchObject({
        draftId: draft.draftId,
        baseRevisionId: revisionId,
        editSequence: draft.editSequence,
        consumedAt: null
      })
      events.push({ stage: 'real-ui-preview-ready', preview: added[0], jobs: current.jobs })
      return { dialog, row: added[0] }
    },
    confirmCandidate = async (preview: Awaited<ReturnType<typeof openPreview>>) => {
      const before = await observe()
      await preview.dialog.getByRole('button', { name: '确认并构建候选', exact: true }).click()
      await expect(preview.dialog).not.toBeVisible()
      await expect(editor.getByTestId('health-candidate-state')).toHaveAttribute('data-state', 'done', { timeout: 120_000 })
      const after = await assertOriginalAndDraft(),
        added = after.confirmations.filter((entry) => !before.confirmations.some((old) => old.previewToken === entry.previewToken))
      expect(added).toHaveLength(1)
      expect(added[0]).toMatchObject({
        previewToken: preview.row.previewToken,
        receipt: { purpose: 'health_correction', candidateManifestId: preview.row.candidateManifestId }
      })
      expect(after.jobs).toHaveLength(before.jobs.length + 1)
      expect(after.jobs.find((job) => job.id === added[0].jobId)).toMatchObject({ status: 'done', error: null })
      expect(after.candidates.find((candidate) => candidate.id === added[0].receipt.candidateManifestId)).toMatchObject({
        state: 'candidate_ready',
        purpose: 'health_correction'
      })
      expect(after.previews.find((row) => row.previewToken === preview.row.previewToken)?.consumedAt).toEqual(expect.any(Number))
      const corrected = await page.evaluate((input) => window.jiwei.knowledgeHealth.loadRepresentation(input), {
        ref,
        revisionId: preview.row.revisionId,
        view: 'corrected' as const
      })
      if (!corrected.ok || !corrected.data.sourceIR) throw new Error('STALE_PREVIEW_REAL_HUMAN_CANDIDATE_REQUIRED')
      assertCells(corrected.data.sourceIR, originalHash)
      const edges = corrected.data.units.items.flatMap((unit) => unit.relations),
        edge = edges.find((edge) => edge.from.unitId === body.id && edge.to.unitId === formula.id && edge.type === 'requires_context')
      expect(edge).toMatchObject({ basis: 'human', validationState: 'confirmed' })
      expect(edge!.to.textRange).toBeUndefined()
      if (corrected.data.previewId)
        await page.evaluate((previewId) => window.jiwei.knowledgeHealth.releaseSourcePreview({ previewId }), corrected.data.previewId)
      events.push({ stage: 'real-ui-confirmed-unactivated-candidate', preview: preview.row, after })
      return after
    }
  return {
    app,
    page,
    directory,
    helper,
    sourceId,
    ref,
    revisionId,
    editor,
    observe,
    loadDraft,
    saved,
    baseline,
    events,
    openPreview,
    confirmCandidate,
    assertOriginalAndDraft
  }
}

async function runScenario(
  testInfo: TestInfo,
  work: (scenario: Awaited<ReturnType<typeof prepareScenario>>) => Promise<void>,
  beforeEditor?: BeforeEditor
) {
  const directory = mkdtempSync(join(tmpdir(), 'rag-stale-preview-ui-')),
    helper = join(directory, 'stale-preview-owner.cjs'),
    bytes = await formulaRelationWorkbook(),
    events: unknown[] = [],
    rendererErrors: string[] = []
  writeFileSync(join(directory, 'original.xlsx'), bytes, { flag: 'wx', mode: 0o444 })
  let app: ElectronApplication | undefined,
    readAppProcess: ReturnType<typeof observeStalePreviewAppProcess> | undefined,
    passed = false,
    shutdownFailure: { cause: unknown } | null = null
  try {
    await build({
      stdin: {
        contents:
          "export * from './e2e/fixtures/ragStalePreview'; export * from './e2e/fixtures/ragCorrectionCitationRegistration'; export { prepareStructuredEvidenceResources } from './e2e/fixtures/knowledgeHealthStructuredEvidence';",
        resolveDir: resolve('.'),
        loader: 'ts'
      },
      outfile: helper,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      alias: { '@shared': resolve('src/shared') },
      banner: { js: `require = require('node:module').createRequire(${JSON.stringify(resolve('package.json'))});` }
    })
    app = await launchRagApp(directory, '')
    readAppProcess = observeStalePreviewAppProcess(app.process())
    events.push({ stage: 'actual-app-process-observation', appProcess: readAppProcess() })
    const page = await app.firstWindow()
    page.on('pageerror', (error) => rendererErrors.push(error.message))
    await work(await prepareScenario(app, page, directory, helper, bytes, events, beforeEditor))
    expect(rendererErrors).toEqual([])
    passed = true
  } finally {
    if (app && beforeEditor) {
      let ownerCloseTimer: ReturnType<typeof setTimeout> | undefined
      try {
        const closed = await Promise.race([
          app.evaluate(
            (_electron, input) =>
              process
                .getBuiltinModule('module')
                .createRequire(input.helper)(input.helper)
                .closeNativeCorrectionCitationRegistrations(input.directory),
            { helper, directory }
          ),
          new Promise<never>((_resolve, reject) => {
            ownerCloseTimer = setTimeout(() => reject(new Error('CITATION_REGISTRATION_CLOSE_TIMEOUT')), 1000)
          })
        ])
        events.push({ stage: 'registered-evidence-owners-released', closed })
      } catch {
        passed = false
        shutdownFailure = { cause: new Error('CITATION_REGISTRATION_CLOSE_UNCONFIRMED') }
        events.push({ stage: 'registered-evidence-owner-release-failed', reasonCode: 'CITATION_REGISTRATION_CLOSE_UNCONFIRMED' })
      } finally {
        clearTimeout(ownerCloseTimer)
      }
    }
    const lifecycle = await finalizeStalePreviewApp({
      closeApp: app ? () => app!.close() : null,
      readProcess: () => readAppProcess?.() ?? null,
      persistClose: (receipt) =>
        writeFileSync(join(directory, 'stale-preview-close.json'), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 }),
      inspectDatabases: () => {
        const databases = [join(directory, 'data/jiwei.db'), join(directory, 'profile/memory.db')],
          paths = databases.flatMap((file) => [file, file + '-wal', file + '-shm'].filter(existsSync))
        if (databases.some((file) => !existsSync(file)))
          return { paths, status: null, signal: null, errorCode: 'DATABASE_PATH_MISSING', pids: [], stderrPresent: false }
        const audit = spawnSync('lsof', ['-t', ...paths], { encoding: 'utf8', timeout: 5000, maxBuffer: 65536 })
        return {
          paths,
          status: audit.status,
          signal: audit.signal,
          errorCode: (audit.error as NodeJS.ErrnoException | undefined)?.code ?? (audit.error ? 'LSOF_FAILED' : null),
          pids: audit.stdout.trim().split(/\s+/).filter(Boolean),
          stderrPresent: !!audit.stderr.trim()
        }
      },
      // The external supervisor owns birth-verified subtree termination. Here
      // only proven root exit + closed DB handles may reach the path-level gate.
      cleanupResources: () =>
        [helper, join(directory, 'rag-bootstrap.cjs'), join(directory, 'model-appdata')].map((path) => {
          try {
            if (!existsSync(path)) return { path, state: 'absent' }
            const audit = spawnSync('lsof', ['-t', ...(lstatSync(path).isDirectory() ? ['+D', path] : [path])], {
              encoding: 'utf8',
              timeout: 5000,
              maxBuffer: 65536
            })
            if (audit.status !== 1 || audit.error || audit.signal || audit.stdout.trim() || audit.stderr.trim())
              return { path, state: 'preserved_pending_process_audit' }
            rmSync(path, { recursive: true, force: true })
            return { path, state: 'removed_after_no_open_handles' }
          } catch {
            return { path, state: 'preserved_pending_process_audit', errorCode: 'RESOURCE_CLEANUP_FAILED' }
          }
        })
    })
    if (!lifecycle.complete) {
      passed = false
      shutdownFailure = { cause: new Error(lifecycle.appClose.reasonCode ?? lifecycle.cleanup.reasonCode ?? 'APP_SHUTDOWN_UNCONFIRMED') }
    }
    const result = {
      passed,
      scenario: testInfo.title,
      directory,
      material: 'Generated original XLSX; ordinary importer, real worker/local embedding, actual UI and live SQLite. Not human gold.',
      scope:
        'Each case uses a fresh isolated vault. Unsent citation registration is not a model send, final citation or complete namespace; invalidated previews are never used to build a candidate.',
      originalHash: hash(bytes),
      events,
      rendererErrors,
      lifecycle,
      cleanup: lifecycle.cleanup.paths,
      qualityAccepted: false,
      humanAccepted: false
    }
    writeFileSync(join(directory, 'stale-preview-result.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    writeFileSync(testInfo.outputPath('stale-preview-result.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  }
  if (shutdownFailure) throw shutdownFailure.cause
}

// eslint-disable-next-line no-empty-pattern
test('a real embedding-space revocation retires the formula relation preview without a new job and cancellation preserves the draft and prior candidate', async ({}, testInfo) => {
  test.setTimeout(360_000)
  await runScenario(testInfo, async (scenario) => {
    // Establish a genuine prior candidate so failure must preserve existing UI /
    // durable candidate state as well as the original saved native relation.
    await scenario.confirmCandidate(await scenario.openPreview())
    const preview = await scenario.openPreview(),
      before = await scenario.observe(),
      candidate = scenario.editor.getByTestId('health-candidate-state'),
      candidateText = await candidate.textContent(),
      fault: Awaited<ReturnType<typeof invalidateNativeCorrectionPreview>> = await scenario.app.evaluate(
        (_electron, input) =>
          process
            .getBuiltinModule('module')
            .createRequire(input.helper)(input.helper)
            .invalidateNativeCorrectionPreview(input.directory, input.sourceId, input.previewToken),
        { helper: scenario.helper, directory: scenario.directory, sourceId: scenario.sourceId, previewToken: preview.row.previewToken }
      )
    expect(fault).toMatchObject({
      previewToken: preview.row.previewToken,
      epochId: before.epochs[0].id,
      before: { state: 'verified', reasonCode: 'PINNED_IDENTITY' },
      after: { state: 'drifted', reasonCode: 'OBSERVED_SPACE_DRIFT' },
      changedRows: 1
    })
    scenario.events.push({ stage: 'real-Main-invalidateEmbeddingSpace', fault })
    const confirm = preview.dialog.getByRole('button', { name: '确认并构建候选', exact: true })
    await confirm.click()
    await expect(preview.dialog.getByRole('alert')).toContainText('请取消预览，再重新预览全部修改后确认')
    await expect(confirm).toBeDisabled()
    await expect(preview.dialog.getByRole('button', { name: '取消预览', exact: true })).toBeEnabled()
    await expect(candidate).toHaveAttribute('data-state', 'done')
    expect(await candidate.textContent()).toBe(candidateText)
    const rejected = await scenario.assertOriginalAndDraft()
    expect(rejected.jobs).toEqual(before.jobs)
    expect(rejected.confirmations).toEqual(before.confirmations)
    expect(rejected.candidates).toEqual(before.candidates)
    expect(rejected.previews.find((row) => row.previewToken === preview.row.previewToken)?.consumedAt).toBeNull()
    // A native DOM click on the disabled control must not enqueue another job.
    await confirm.evaluate((button: HTMLButtonElement) => button.click())
    expect((await scenario.observe()).jobs).toEqual(before.jobs)
    await preview.dialog.getByRole('button', { name: '取消预览', exact: true }).click()
    await expect(preview.dialog).not.toBeVisible()
    const canceled = await scenario.assertOriginalAndDraft()
    expect(canceled.jobs).toEqual(before.jobs)
    expect(canceled.confirmations).toEqual(before.confirmations)
    expect(canceled.candidates).toEqual(before.candidates)
    await expect(candidate).toHaveAttribute('data-state', 'done')
    expect(await candidate.textContent()).toBe(candidateText)
    scenario.events.push({ stage: 'localized-stale-rejection-disabled-retry-cancel-preserved', rejected, canceled })
    // No epoch is reset here. Recovery from drift for this same profile remains
    // separate work; the next test's new vault is not evidence of that recovery.
  })
})

// eslint-disable-next-line no-empty-pattern
test('registered citation impact alone invalidates a whole-draft preview and explicit repreview displays the new unsent count', async ({}, testInfo) => {
  test.setTimeout(360_000)
  let registration: Awaited<ReturnType<typeof CitationRegistration.prepareNativeCorrectionCitationRegistration>>,
    first: Awaited<ReturnType<typeof CitationRegistration.registerNativeCorrectionCitation>>
  await runScenario(
    testInfo,
    async (scenario) => {
      const inspect = (): Promise<Awaited<ReturnType<typeof CitationRegistration.inspectNativeCorrectionCitationImpact>>> =>
          scenario.app.evaluate(
            (_electron, input) =>
              process
                .getBuiltinModule('module')
                .createRequire(input.helper)(input.helper)
                .inspectNativeCorrectionCitationImpact(input.directory, input.sourceId, input.revisionId),
            { helper: scenario.helper, directory: scenario.directory, sourceId: scenario.sourceId, revisionId: scenario.revisionId }
          ),
        assertCounts = async (dialog: ReturnType<Page['getByTestId']>, count: number) => {
          await expect(
            dialog
              .locator('dt', { hasText: /^已登记引用$/ })
              .locator('..')
              .locator('dd')
          ).toHaveText(String(count))
          await expect(
            dialog
              .locator('dt', { hasText: /^历史引用总数$/ })
              .locator('..')
              .locator('dd')
          ).toHaveText('未知')
          await expect(
            dialog
              .locator('dt', { hasText: /^关联题$/ })
              .locator('..')
              .locator('dd')
          ).toHaveText('暂不可统计')
          await expect(dialog).toContainText('不表示已发送或被最终引用')
        },
        preview = await scenario.openPreview(),
        before = await inspect(),
        correctionBefore = await scenario.observe()
      expect(first.impact.observedCitationCount).toBe(1)
      expect(before).toMatchObject({
        readonly: true,
        totalChanges: { before: 0, after: 0 },
        observedCitationCount: 1,
        sends: { modelAttempts: 0, sendMembers: 0, finalLinks: 0 }
      })
      expect(before.entries.every((entry) => entry.revisionId === scenario.revisionId)).toBe(true)
      expect(before.previews.find((row) => row.previewToken === preview.row.previewToken)).toMatchObject({
        observedCitationCount: 1,
        citationCount: { state: 'unknown', value: null },
        caseCount: { state: 'unavailable', value: null }
      })
      await assertCounts(preview.dialog, first.impact.observedCitationCount)
      const second: Awaited<ReturnType<typeof CitationRegistration.registerNativeCorrectionCitation>> = await scenario.app.evaluate(
          (_electron, input) =>
            process
              .getBuiltinModule('module')
              .createRequire(input.helper)(input.helper)
              .registerNativeCorrectionCitation(input.directory, input.ownerId),
          { helper: scenario.helper, directory: scenario.directory, ownerId: registration.ownerId }
        ),
        registered = await inspect()
      expect(second.messageId).toBe(first.messageId)
      expect(second.n).toBe(2)
      expect(second.evidenceId).not.toBe(first.evidenceId)
      expect(second.namespace).toMatchObject({ state: 'not_collected', ledger: null, reasonCode: 'LEDGER_METADATA_NOT_COLLECTED' })
      expect(second.impact.observedCitationCount).toBe(2)
      expect(second.impact.hash).not.toBe(first.impact.hash)
      expect(registered.bindings).toEqual(before.bindings)
      expect(registered.observedCitationCount).toBe(2)
      expect(registered.sends).toEqual(before.sends)
      await assertCounts(preview.dialog, 1)
      expect(preview.row.expiresAt).toBeGreaterThan(Date.now() + 5000)
      const confirm = preview.dialog.getByRole('button', { name: '确认并构建候选', exact: true })
      await confirm.click()
      await expect(preview.dialog.getByRole('alert')).toContainText('请取消预览，再重新预览全部修改后确认')
      await expect(confirm).toBeDisabled()
      const rejected = await scenario.assertOriginalAndDraft(),
        rejectedCitations = await inspect()
      expect(rejected.jobs).toEqual(correctionBefore.jobs)
      expect(rejected.confirmations).toEqual(correctionBefore.confirmations)
      expect(rejected.candidates).toEqual(correctionBefore.candidates)
      expect(rejected.previews.find((row) => row.previewToken === preview.row.previewToken)?.consumedAt).toBeNull()
      expect(rejectedCitations.bindings).toEqual(before.bindings)
      expect(rejectedCitations.sends).toEqual(before.sends)
      await preview.dialog.getByRole('button', { name: '取消预览', exact: true }).click()
      await expect(preview.dialog).not.toBeVisible()
      const fresh = await scenario.openPreview(),
        refreshed = await inspect(),
        correctionAfter = await scenario.observe()
      expect(fresh.row.previewToken).not.toBe(preview.row.previewToken)
      await assertCounts(fresh.dialog, second.impact.observedCitationCount)
      expect(refreshed.previews.find((row) => row.previewToken === fresh.row.previewToken)?.observedCitationCount).toBe(2)
      expect(refreshed.bindings).toEqual(before.bindings)
      expect(refreshed.sends).toEqual(before.sends)
      expect(correctionAfter.jobs).toEqual(correctionBefore.jobs)
      expect(correctionAfter.confirmations).toEqual(correctionBefore.confirmations)
      expect(correctionAfter.previews.every((row) => row.consumedAt === null)).toBe(true)
      await fresh.dialog.getByRole('button', { name: '取消预览', exact: true }).click()
      await expect(fresh.dialog).not.toBeVisible()
      scenario.events.push({
        stage: 'same-policy-unsent-registration-impact-stale-and-explicit-repreview',
        registration,
        first,
        second,
        before,
        registered,
        rejected,
        rejectedCitations,
        refreshed,
        correctionAfter
      })
    },
    async (input) => {
      registration = await input.app.evaluate(
        (_electron, input) =>
          process
            .getBuiltinModule('module')
            .createRequire(input.helper)(input.helper)
            .prepareNativeCorrectionCitationRegistration(input.directory, input.sourceId, input.revisionId),
        { helper: input.helper, directory: input.directory, sourceId: input.sourceId, revisionId: input.revisionId }
      )
      first = await input.app.evaluate(
        (_electron, input) =>
          process
            .getBuiltinModule('module')
            .createRequire(input.helper)(input.helper)
            .registerNativeCorrectionCitation(input.directory, input.ownerId),
        { helper: input.helper, directory: input.directory, ownerId: registration.ownerId }
      )
    }
  )
})

// eslint-disable-next-line no-empty-pattern
test('a separate verified-space formula relation cancels and explicitly repreviews before building only an unactivated candidate', async ({}, testInfo) => {
  test.setTimeout(360_000)
  await runScenario(testInfo, async (scenario) => {
    const first = await scenario.openPreview()
    await first.dialog.getByRole('button', { name: '取消预览', exact: true }).click()
    await expect(first.dialog).not.toBeVisible()
    const canceled = await scenario.assertOriginalAndDraft()
    expect(canceled.jobs).toEqual([])
    expect(canceled.confirmations).toEqual([])
    expect(canceled.candidates).toEqual([])
    expect(canceled.previews).toHaveLength(1)
    expect(canceled.previews[0].consumedAt).toBeNull()
    const second = await scenario.openPreview()
    expect(second.row.previewToken).not.toBe(first.row.previewToken)
    expect((await scenario.observe()).jobs).toEqual([])
    const confirmed = await scenario.confirmCandidate(second)
    expect(confirmed.confirmations).toHaveLength(1)
    expect(confirmed.confirmations[0].previewToken).toBe(second.row.previewToken)
    expect(confirmed.previews.find((row) => row.previewToken === first.row.previewToken)?.consumedAt).toBeNull()
    expect(confirmed.epochs).toEqual(scenario.baseline.epochs)
    const hits = await scenario.page.evaluate(
      (sourceId) => window.jiwei.knowledge.search('FORMULA_CONTEXT_BODY_A1', { type: 'items', notes: [], sources: [sourceId] }, 8),
      scenario.sourceId
    )
    expect(hits.length).toBeGreaterThan(0)
    expect(hits.map((hit) => hit.text).join('\n')).toContain('FORMULA_CONTEXT_BODY_A1')
    expect(hits.every((hit) => hit.evidence?.versionId === scenario.revisionId)).toBe(true)
    scenario.events.push({ stage: 'separate-valid-space-explicit-repreview-confirm-only-candidate-old-index-serves', canceled, confirmed })
  })
})
