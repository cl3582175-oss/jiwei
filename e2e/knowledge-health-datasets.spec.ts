import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import { test as base, expect, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import type { DatasetCaseDraft, DatasetDetail, DatasetSummary, HealthResult } from '../src/shared/knowledgeHealth'
import type { inspectDatasetStorage } from './fixtures/knowledgeHealthDatasetEvidence'
import { launchRagApp } from './fixtures/ragApp'
import { healthEnvironment } from './fixtures/knowledgeHealthAssets'

type DatasetNativeApp = { directory: string; app: ElectronApplication; page: Page; restart: () => Promise<void> }

async function launchDatasetApp(directory: string) {
  const environment = healthEnvironment(directory),
    emptyCache = join(directory, 'empty-model-cache')
  mkdirSync(emptyCache, { recursive: true })
  environment.JIWEI_TEST_MODEL_CACHE_ROOT = emptyCache
  for (const key of ['JIWEI_RAG_APP_ROOT', 'JIWEI_RAG_APP_OUT']) if (process.env[key]) environment[key] = process.env[key]!
  const keys = new Set(
      [...Object.keys(process.env), ...Object.keys(environment)].filter(
        (key) => key.startsWith('JIWEI_') || ['NODE_OPTIONS', 'ELECTRON_RENDERER_URL', 'ELECTRON_RUN_AS_NODE'].includes(key)
      )
    ),
    before = new Map([...keys].map((key) => [key, process.env[key]]))
  try {
    for (const key of keys) {
      if (environment[key] !== undefined) process.env[key] = environment[key]
      else delete process.env[key]
    }
    // The shared launcher keeps its exact rag-bootstrap.cjs process identity.
    // An empty owned model cache prevents resource/key/PID copying or installs.
    return await launchRagApp(directory, '')
  } finally {
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

const test = base.extend<{ health: DatasetNativeApp }>({
  // Playwright requires destructuring even when this fixture has no dependency.
  // eslint-disable-next-line no-empty-pattern
  health: async ({}, runTest, testInfo) => {
    const root = resolve(process.env.JIWEI_DATASET_EVIDENCE_OUTPUT ?? tmpdir())
    const rootOffset = relative(realpathSync(resolve('.')), root)
    if (!rootOffset || (!rootOffset.startsWith('..') && !isAbsolute(rootOffset)))
      throw new Error('DATASET_NATIVE_EVIDENCE_MUST_BE_EXTERNAL')
    mkdirSync(root, { recursive: true })
    const directory = realpathSync(mkdtempSync(join(root, 'rag-health-datasets-'))),
      offset = relative(realpathSync(resolve('.')), directory)
    if (!offset || (!offset.startsWith('..') && !isAbsolute(offset))) throw new Error('DATASET_NATIVE_EVIDENCE_MUST_BE_EXTERNAL')
    mkdirSync(join(directory, 'inputs'))
    console.info('JIWEI_DATASET_EVIDENCE_WORKSPACE ' + JSON.stringify({ directory, bootstrap: join(directory, 'rag-bootstrap.cjs') }))
    let app: ElectronApplication | undefined,
      closed = false
    try {
      app = await launchDatasetApp(directory)
      const page = await app.firstWindow()
      await page.waitForSelector('nav')
      const health: DatasetNativeApp = {
        directory,
        app,
        page,
        restart: async () => {
          await app!.close()
          app = undefined
          app = await launchDatasetApp(directory)
          health.app = app
          health.page = await app.firstWindow()
          await health.page.waitForSelector('nav')
        }
      }
      await runTest(health)
    } finally {
      try {
        if (app) {
          await app.close()
          closed = true
        }
      } finally {
        writeFileSync(
          join(directory, 'dataset-native-run.json'),
          JSON.stringify({
            directory,
            title: testInfo.title,
            testBodyStatus: testInfo.status,
            appClosed: closed,
            humanQualityAccepted: false
          }) + '\n',
          { mode: 0o600 }
        )
      }
      // Retain this owned DB/original/raw evidence for Root's independent
      // post-close review. Never copy a running SQLite database or erase it here.
    }
  }
})

function recordObservation(health: DatasetNativeApp, phase: string, snapshot: ReturnType<typeof inspectDatasetStorage>) {
  appendFileSync(join(health.directory, 'dataset-native-observations.jsonl'), JSON.stringify({ phase, at: Date.now(), snapshot }) + '\n', {
    mode: 0o600
  })
}

const originalText = 'T066 independent engineering original.\nLIMIT-017 is 12 mm only while T < 40 C.\nKeep this original unchanged.\n',
  originalBytes = Buffer.from(originalText),
  originalHash = createHash('sha256').update(originalBytes).digest('hex'),
  datasetName = 'T066 native complete dataset',
  firstQuestion = 'What is the LIMIT-017 value and its required condition?',
  tailQuestion = 'T066 independent question 101: what is the LIMIT-017 condition?',
  editedTail = 'T066_CASE_101_EDITED_THROUGH_NATIVE_SETTINGS',
  retainedQuestion = 'T066_SAVED_CLONE_AFTER_SESSION_RESTORE',
  keptDraftQuestion = 'T066_KEPT_DRAFT_SURVIVES_RESTART',
  transientQuestion = 'T066_REVOKED_UNSAVED_FORM_MUST_DISAPPEAR',
  confirmationBasis =
    'Automated native UI confirmation protocol over a generated independent original and exact text range; not independent human quality acceptance.'

function ok<T>(result: HealthResult<T>): T {
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error(result.error.code)
  return result.data
}
async function openEvaluation(page: Page) {
  await page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
  const settings = page.getByTestId('settings-dialog')
  await settings.locator('nav').getByRole('tab', { name: '知识库健康中心', exact: true }).click()
  const center = page.getByTestId('knowledge-health-center')
  await center.getByRole('tab', { name: '质量评测', exact: true }).click()
  await expect(center.getByTestId('evaluation-datasets')).toBeVisible()
  return center
}
async function detail(health: DatasetNativeApp, vaultId: string, datasetId: string, versionId?: string): Promise<DatasetDetail> {
  return ok(
    await health.page.evaluate((input) => window.jiwei.knowledgeHealth.datasetDetail(input), {
      vaultId,
      datasetId,
      ...(versionId ? { versionId } : {}),
      purpose: 'edit' as const,
      pageSize: 100
    })
  )
}
async function latest(health: DatasetNativeApp, vaultId: string, datasetId: string): Promise<DatasetSummary> {
  const page = ok(await health.page.evaluate((vaultId) => window.jiwei.knowledgeHealth.listDatasets({ vaultId, pageSize: 100 }), vaultId)),
    value = page.items.find((value) => value.datasetId === datasetId)
  expect(value).toBeTruthy()
  return value!
}
async function waitVersion(health: DatasetNativeApp, vaultId: string, datasetId: string, version: number) {
  await expect.poll(async () => (await latest(health, vaultId, datasetId)).version, { timeout: 45000 }).toBe(version)
  return latest(health, vaultId, datasetId)
}
async function openStored(center: Locator, name: string) {
  await center.getByRole('row').filter({ hasText: name }).getByTestId('dataset-open').click()
  const editor = center.getByTestId('dataset-editor')
  await expect(editor).toBeVisible()
  return editor
}
async function leaveAndKeep(page: Page, center: Locator) {
  await center.getByRole('tab', { name: '健康概览', exact: true }).click()
  const decision = page.getByTestId('health-leave-decision')
  await expect(decision).toBeVisible()
  await decision.getByRole('button', { name: '保留草稿并离开', exact: true }).click()
  await expect(decision).toHaveCount(0)
  await expect(center.getByTestId('health-overview')).toBeVisible()
  await center.getByRole('tab', { name: '质量评测', exact: true }).click()
  await expect(center.getByTestId('evaluation-datasets')).toBeVisible()
}
function gold(vaultId: string, sourceId: string): DatasetCaseDraft['expectedEvidence'][number] {
  const rootRef = { vaultId, entityType: 'source' as const, entityId: sourceId },
    start = originalText.indexOf('LIMIT-017'),
    end = originalText.indexOf('\n', start),
    span = { rootRef, originalHash, location: { kind: 'text' as const, start, end, precision: 'exact' as const } }
  // This is derived only from the independent file's literal bytes/range. No
  // candidate parser, chunk, title matching or human quality label participates.
  return {
    id: uuidv7(),
    datasetSourceKey: 't066-independent-original',
    rootRef,
    originalHash,
    nativeSpans: [span],
    fact: 'LIMIT-017 is 12 mm only while T < 40 C.',
    fieldAssertions: [{ field: 'limit', expected: 12, unit: 'mm' }],
    requiredContext: [{ spans: [span], condition: 'T < 40 C', headers: ['Temperature condition'], units: ['mm', 'C'] }],
    equivalencePolicy: { version: 't066-protocol-v1', acceptedExpressions: [] },
    humanOrigin: null
  }
}
function importedCase(vaultId: string, sourceId: string): DatasetCaseDraft {
  return {
    id: uuidv7(),
    question: firstQuestion,
    previousQuestion: 'What condition must be retained?',
    scenario: 'engineering-protocol',
    format: 'text',
    scope: [{ vaultId, entityType: 'source', entityId: sourceId }],
    expectedEvidence: [gold(vaultId, sourceId)],
    expectedAnswer: '12 mm only while T < 40 C.',
    mustPass: true,
    authorRef: null,
    annotationStatus: 'machine_suggested',
    requiresEvidence: true,
    pendingEvidence: [],
    rubric: {
      version: 't066-protocol-v1',
      criteria: [{ id: uuidv7(), description: 'Preserve the literal value, unit and required condition.', required: true, weight: 1 }]
    }
  }
}
async function prepare(health: DatasetNativeApp) {
  const file = join(health.directory, 'inputs', 'T066-independent-original.txt')
  writeFileSync(file, originalBytes, { flag: 'wx' })
  const imported = await health.page.evaluate((file) => window.jiwei.sources.importPaths([file]), file)
  expect(imported.imported).toHaveLength(1)
  const sourceId = imported.imported[0].id,
    vault = (await health.page.evaluate(() => window.jiwei.vaults.list())).find((vault) => vault.active)
  expect(vault).toBeTruthy()
  await settleSourceJobs(health, sourceId)
  const helper = join(health.directory, 'dataset-readonly-evidence.cjs')
  await build({
    entryPoints: ['e2e/fixtures/knowledgeHealthDatasetEvidence.ts'],
    outfile: helper,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@shared': resolve('src/shared') },
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(resolve('package.json'))});` }
  })
  const inspect = (datasetId: string | null = null) =>
    health.app.evaluate(
      ({ app }, input) => {
        if (app.getPath('userData') !== input.directory) throw new Error('DATASET_TEST_WRONG_APP')
        return process
          .getBuiltinModule('module')
          .createRequire(input.helper)(input.helper)
          .inspectDatasetStorage(input.directory, input.sourceId, input.datasetId)
      },
      { helper, directory: health.directory, sourceId, datasetId }
    ) as Promise<ReturnType<typeof inspectDatasetStorage>>
  const before = await inspect()
  expect(before.connectionReadOnly).toBe(true)
  expect(before.changesAfter).toEqual(before.changesBefore)
  expect(before.original).toMatchObject({ hash: originalHash, bytes: originalBytes.length, ext: 'txt' })
  expect(before.credentialProviders).toBe(0)
  expect(before.modelAttempts).toBe(0)
  expect(before.evaluations).toEqual({ plans: 0, cells: 0, runs: 0 })
  recordObservation(health, 'independent-original-imported', before)
  return { file, vaultId: vault!.id, sourceId, inspect, before }
}

async function settleSourceJobs(health: DatasetNativeApp, sourceId: string) {
  // Original-byte dataset reads do not require a model/index. Settle ordinary
  // import work first so its real invalidation events cannot race a draft.
  await expect
    .poll(
      () =>
        health.page.evaluate(
          (sourceId) =>
            window.jiwei.jobs
              .list()
              .then((rows) => rows.filter((row) => row.key?.includes(sourceId) && ['queued', 'running'].includes(row.status)).length),
          sourceId
        ),
      { timeout: 45000 }
    )
    .toBe(0)
}

test('actual Settings edits every dataset case, confirms/freezes/clones and retains identity through restart and revocation', async ({
  health
}, testInfo) => {
  test.setTimeout(300000)
  const prepared = await prepare(health),
    { vaultId, sourceId, inspect } = prepared,
    originalCase = importedCase(vaultId, sourceId)
  let center = await openEvaluation(health.page)
  await center.getByRole('button', { name: '新建题集', exact: true }).click()
  let editor = center.getByTestId('dataset-editor')
  await expect(editor).toBeVisible()
  await editor.getByLabel('题集名称', { exact: true }).fill(datasetName)
  await editor.getByRole('button', { name: '添加题目', exact: true }).click()
  await editor.getByLabel('问题', { exact: true }).fill(firstQuestion)
  await editor.getByLabel('上一问（可选）', { exact: true }).fill(originalCase.previousQuestion!)
  await editor.getByLabel('预期答案', { exact: true }).fill(originalCase.expectedAnswer)
  await editor.getByLabel('场景', { exact: true }).fill(originalCase.scenario)
  await editor.getByLabel('资料格式', { exact: true }).fill(originalCase.format)
  await editor.locator('summary').click()
  await editor.getByLabel(/^限定来源/).fill(JSON.stringify(originalCase.scope))
  await editor.getByLabel('独立原件金标（JSON）', { exact: true }).fill(JSON.stringify(originalCase.expectedEvidence))
  await editor.getByLabel('评分规则（JSON）', { exact: true }).fill(JSON.stringify(originalCase.rubric))
  await expect(editor.getByTestId('dataset-confirm')).toBeDisabled()
  await expect(editor.getByTestId('dataset-freeze')).toBeDisabled()
  await editor.getByTestId('dataset-save').click()
  await expect(editor.getByText('此版本已保存', { exact: true })).toBeVisible({ timeout: 45000 })
  const listed = ok(await health.page.evaluate((vaultId) => window.jiwei.knowledgeHealth.listDatasets({ vaultId }), vaultId)),
    created = listed.items.find((value) => value.name === datasetName)
  expect(created).toMatchObject({ version: 1, state: 'draft', caseCount: 1, annotationProvenance: 'user_draft' })
  const datasetId = created!.datasetId,
    initial = await detail(health, vaultId, datasetId),
    first = initial.cases.items[0].value!
  expect(first).toMatchObject({
    question: firstQuestion,
    previousQuestion: originalCase.previousQuestion,
    expectedAnswer: originalCase.expectedAnswer
  })
  expect(first.expectedEvidence[0]).toMatchObject({
    originalHash,
    nativeSpans: originalCase.expectedEvidence[0].nativeSpans,
    humanOrigin: null
  })
  expect(initial.confirmation).toBeNull()

  // Real IPC makes the large editing fixture; the tested native edit still
  // loads and saves the whole collection, including the 101st case.
  const cases: DatasetCaseDraft[] = [
    first,
    ...Array.from({ length: 100 }, (_, index) => ({
      ...first,
      id: uuidv7(),
      question: index === 99 ? tailQuestion : `T066 independent question ${index + 2}: retain the LIMIT-017 condition.`,
      previousQuestion: index === 99 ? 'Refer to T066 question 100.' : undefined
    }))
  ]
  ok(
    await health.page.evaluate((input) => window.jiwei.knowledgeHealth.saveDataset(input), {
      vaultId,
      datasetId,
      baseVersionId: initial.versionId,
      expectedVersion: initial.version,
      name: datasetName,
      cases
    })
  )
  await editor.getByRole('button', { name: '返回题集列表', exact: true }).click()
  await expect(center.getByRole('row').filter({ hasText: datasetName })).toContainText('101')
  editor = await openStored(center, datasetName)
  const large = await detail(health, vaultId, datasetId)
  expect(large.cases.items).toHaveLength(101)
  expect(large.cases.nextCursor).toBeNull()
  const tailIndex = large.cases.items.findIndex((value) => value.value?.question === tailQuestion)
  expect(tailIndex).toBe(100)
  await expect(editor.getByLabel(/^题目数/).locator('option')).toHaveCount(101)
  await editor.getByLabel(/^题目数/).selectOption(String(tailIndex))
  await expect(editor.getByLabel('问题', { exact: true })).toHaveValue(tailQuestion)
  await editor.getByLabel('问题', { exact: true }).fill(editedTail)
  await editor.locator('summary').click()
  const goldInput = editor.getByLabel('独立原件金标（JSON）', { exact: true }),
    validGold = await goldInput.inputValue()
  await goldInput.fill('{invalid-json')
  await editor.getByTestId('dataset-save').click()
  await expect(editor.getByRole('alert')).toBeVisible()
  expect((await latest(health, vaultId, datasetId)).version).toBe(2)
  await goldInput.fill(validGold)
  await editor.getByTestId('dataset-save').click()
  await waitVersion(health, vaultId, datasetId, 3)
  const edited = await detail(health, vaultId, datasetId)
  expect(edited.cases.items).toHaveLength(101)
  expect(edited.cases.items.map((value) => value.value?.question)).toEqual([
    ...large.cases.items.slice(0, 100).map((value) => value.value?.question),
    editedTail
  ])
  expect(edited.cases.items[100].value?.previousQuestion).toBe('Refer to T066 question 100.')
  await expect(editor.getByTestId('dataset-confirm')).toBeDisabled()
  await editor.getByLabel('人工核对依据', { exact: true }).fill(confirmationBasis)
  await editor.getByRole('checkbox', { name: /^我已逐题核对原件/ }).click()
  await expect(editor.getByTestId('dataset-confirm')).toBeEnabled()
  await expect(editor.getByTestId('dataset-freeze')).toBeDisabled()
  await editor.getByTestId('dataset-confirm').click()
  const confirmed = await waitVersion(health, vaultId, datasetId, 4)
  expect(confirmed.annotationProvenance).toBe('human_confirmed')
  const reviewed = await detail(health, vaultId, datasetId)
  expect(reviewed.confirmation).toMatchObject({ basis: confirmationBasis, actor: expect.any(String), confirmedAt: expect.any(Number) })
  expect(reviewed.cases.items.every((value) => value.value?.expectedEvidence[0].humanOrigin?.basis === confirmationBasis)).toBe(true)
  await expect(editor.getByTestId('dataset-freeze')).toBeEnabled()
  await editor.getByTestId('dataset-freeze').click()
  await expect.poll(async () => (await latest(health, vaultId, datasetId)).state, { timeout: 45000 }).toBe('frozen')
  const frozen = await detail(health, vaultId, datasetId),
    frozenIds = frozen.cases.items.map((value) => value.caseId),
    frozenStorage = (await inspect(datasetId)).versions.find((value) => value.id === frozen.versionId)!
  expect(frozen.versionId).toBe(confirmed.versionId)
  expect(frozen.contentHash).toBe(confirmed.contentHash)
  expect(frozen.caseCount).toBe(101)
  expect(frozenStorage.casesWithBodies).toBe(101)
  expect(frozenStorage.payloadCount).toBeGreaterThan(0)
  recordObservation(health, 'confirmed-collection-frozen', await inspect(datasetId))
  await expect(editor.getByTestId('dataset-save')).toBeDisabled()
  await expect(editor.getByTestId('dataset-clone')).toBeEnabled()
  await editor.getByTestId('dataset-clone').click()
  const cloned = await waitVersion(health, vaultId, datasetId, 5)
  expect(cloned).toMatchObject({ state: 'draft', annotationProvenance: 'user_draft', caseCount: 101 })
  const clone = await detail(health, vaultId, datasetId)
  expect(clone.cases.items.map((value) => value.caseId)).not.toEqual(frozenIds)
  expect(clone.cases.items.every((value) => value.value?.expectedEvidence[0].humanOrigin === null)).toBe(true)
  expect((await inspect(datasetId)).versions.find((value) => value.id === frozen.versionId)).toEqual(frozenStorage)
  recordObservation(health, 'frozen-collection-preserved-after-clone', await inspect(datasetId))
  await editor.getByLabel('问题', { exact: true }).fill(retainedQuestion)
  await leaveAndKeep(health.page, center)
  expect((await latest(health, vaultId, datasetId)).version).toBe(5)
  editor = await openStored(center, datasetName)
  await expect(editor.getByLabel('问题', { exact: true })).toHaveValue(retainedQuestion)
  expect((await detail(health, vaultId, datasetId)).cases.items.some((value) => value.value?.question === retainedQuestion)).toBe(false)
  const retained = await inspect(datasetId)
  expect(retained.uiStates).not.toContain(retainedQuestion)
  await editor.getByTestId('dataset-save').click()
  await waitVersion(health, vaultId, datasetId, 6)
  await editor.getByLabel('问题', { exact: true }).fill(keptDraftQuestion)
  await leaveAndKeep(health.page, center)
  expect((await latest(health, vaultId, datasetId)).version).toBe(6)
  const beforeRestart = await inspect(datasetId)
  expect(beforeRestart.uiStates).not.toContain(keptDraftQuestion)
  recordObservation(health, 'draft-kept-outside-ui-states-without-saving-another-version', beforeRestart)
  await health.restart()
  center = await openEvaluation(health.page)
  editor = await openStored(center, datasetName)
  await expect(editor.getByLabel('问题', { exact: true })).toHaveValue(keptDraftQuestion)
  const savedVersion = await detail(health, vaultId, datasetId)
  expect(savedVersion.version).toBe(6)
  expect(savedVersion.cases.items[0].value?.question).toBe(retainedQuestion)
  const reopened = await detail(health, vaultId, datasetId, frozen.versionId)
  expect(reopened.cases).toEqual(frozen.cases)
  expect(reopened.confirmation).toEqual(frozen.confirmation)
  expect(reopened.contentHash).toBe(frozen.contentHash)
  expect((await inspect(datasetId)).versions.find((value) => value.id === frozen.versionId)).toEqual(frozenStorage)
  recordObservation(health, 'frozen-collection-preserved-after-restart', await inspect(datasetId))
  await center.getByLabel('版本', { exact: true }).selectOption(frozen.versionId)
  await expect(editor.getByTestId('dataset-save')).toBeDisabled()
  await expect(editor.getByLabel('问题', { exact: true })).toHaveValue(firstQuestion)
  const current = await latest(health, vaultId, datasetId)
  await center.getByLabel('版本', { exact: true }).selectOption(current.versionId)
  await expect(editor.getByLabel('问题', { exact: true })).toHaveValue(keptDraftQuestion)
  await editor.getByLabel('问题', { exact: true }).fill(transientQuestion)
  await health.page.evaluate((sourceId) => window.jiwei.sources.update(sourceId, { aiExcluded: true }), sourceId)
  const visibleInputs = () =>
    health.page.locator('input,textarea').evaluateAll((items) => items.map((item) => (item as HTMLInputElement).value).join('\n'))
  await expect.poll(visibleInputs).not.toContain(transientQuestion)
  await expect.poll(visibleInputs).not.toContain(keptDraftQuestion)
  const withdrawn = await detail(health, vaultId, datasetId, frozen.versionId)
  expect(withdrawn.caseCount).toBe(101)
  expect(withdrawn.cases.items.map((value) => value.caseId)).toEqual(frozenIds)
  expect(withdrawn.cases.items.every((value) => value.availability === 'restricted' && value.value === null)).toBe(true)
  expect(withdrawn.confirmation).toBeNull()
  expect(withdrawn.contentHash).toBe(frozen.contentHash)
  await expect.poll(async () => (await inspect(datasetId)).versions.find((value) => value.id === frozen.versionId)?.payloadCount).toBe(0)
  const withdrawnStorage = (await inspect(datasetId)).versions.find((value) => value.id === frozen.versionId)!
  expect(withdrawnStorage.caseIds).toEqual(frozenIds)
  expect(withdrawnStorage.caseIdentityHash).toBe(frozenStorage.caseIdentityHash)
  expect(withdrawnStorage.atomIds).toEqual(frozenStorage.atomIds)
  expect(withdrawnStorage.atomIdentityHash).toBe(frozenStorage.atomIdentityHash)
  expect(withdrawnStorage.casesWithBodies).toBe(0)
  expect(withdrawnStorage.restrictedCases).toBe(101)
  recordObservation(health, 'source-withdrawn-derived-bodies-erased', await inspect(datasetId))
  await health.page.evaluate((sourceId) => window.jiwei.sources.update(sourceId, { aiExcluded: false }), sourceId)
  await settleSourceJobs(health, sourceId)
  const restored = await detail(health, vaultId, datasetId, frozen.versionId)
  expect(restored.cases.items.map((value) => value.caseId)).toEqual(frozenIds)
  expect(restored.cases.items.every((value) => value.value === null)).toBe(true)
  expect(restored.contentHash).toBe(frozen.contentHash)
  await expect.poll(visibleInputs).not.toContain(transientQuestion)
  editor = await openStored(center, datasetName)
  await expect(editor.getByTestId('dataset-save')).toBeDisabled()
  await expect(editor.getByTestId('dataset-confirm')).toBeDisabled()
  await expect(editor.getByLabel('题集名称', { exact: true })).toHaveValue('')
  const after = await inspect(datasetId)
  expect(after.original).toEqual(prepared.before.original)
  expect(readFileSync(prepared.file)).toEqual(originalBytes)
  expect(after.evaluations).toEqual({ plans: 0, cells: 0, runs: 0 })
  expect(after.credentialProviders).toBe(0)
  expect(after.modelAttempts).toBe(0)
  expect(after.changesAfter).toEqual(after.changesBefore)
  expect(after.versions).toHaveLength(6)
  expect(after.uiStates).not.toContain(transientQuestion)
  recordObservation(health, 'source-restored-without-body-revival', after)
  await testInfo.attach('dataset-native-engineering-evidence', {
    contentType: 'application/json',
    body: Buffer.from(
      JSON.stringify({
        kind: 'actual-native-dataset-protocol',
        humanQualityAccepted: false,
        modelQualityAccepted: false,
        pickerExercised: false,
        originalHash,
        datasetId,
        frozenVersionId: frozen.versionId,
        frozenHash: frozen.contentHash,
        frozenCaseCount: frozenIds.length,
        frozenCaseIdentityHash: frozenStorage.caseIdentityHash,
        frozenPayloadFingerprintBeforeRevocation: frozenStorage.payloadFingerprint,
        revokedPayloadCount: withdrawnStorage.payloadCount,
        originalUnchanged: after.original.hash === originalHash,
        evaluationRuns: after.evaluations.runs,
        modelAttempts: after.modelAttempts
      })
    )
  })
})

test.describe('actual dataset native import dialogs', () => {
  test.skip(process.env.JIWEI_DATASET_NATIVE_IMPORT_HANDOFF !== '1', 'Needs actual OS file selection through CUA; no picker is stubbed')
  for (const format of ['json', 'jsonl'] as const)
    test(`actual native ${format.toUpperCase()} picker imports a pending preview without a dialog stub`, async ({ health }, testInfo) => {
      test.setTimeout(300000)
      const { vaultId, sourceId, inspect } = await prepare(health),
        value = importedCase(vaultId, sourceId),
        name = `T066-native-${format}-import.${format}`,
        file = join(health.directory, 'inputs', name)
      writeFileSync(
        file,
        format === 'json' ? JSON.stringify({ schemaVersion: 'knowledge-dataset-v1', name, cases: [value] }) : JSON.stringify(value) + '\n',
        { flag: 'wx' }
      )
      const center = await openEvaluation(health.page)
      await center.getByRole('button', { name: format === 'json' ? '导入 JSON' : '导入 JSONL', exact: true }).click()
      // Root waits for this exact signal, uses CUA to operate the actual Electron
      // native dialog, and selects only this owned file. No Electron dialog API
      // or renderer bridge is replaced, wrapped or made to return a fake success.
      console.info(
        'JIWEI_DATASET_NATIVE_IMPORT_HANDOFF ' +
          JSON.stringify({
            format,
            file,
            dialogTitle: 'Import evaluation dataset / 导入评测题集',
            expectedDatasetName: name,
            expectedOriginalHash: originalHash,
            timeoutMs: 180000
          })
      )
      let editor = center.getByTestId('dataset-editor')
      await expect(editor).toBeVisible({ timeout: 180000 })
      await expect(editor.getByLabel('题集名称', { exact: true })).toHaveValue(name)
      await expect(editor.getByLabel('问题', { exact: true })).toHaveValue(firstQuestion)
      await expect(editor.getByTestId('dataset-confirm')).toBeDisabled()
      await expect(editor.getByTestId('dataset-freeze')).toBeDisabled()
      await editor.locator('summary').click()
      const proposedGold = JSON.parse(await editor.getByLabel('独立原件金标（JSON）', { exact: true }).inputValue())
      expect(proposedGold).toMatchObject([{ originalHash, humanOrigin: null }])
      expect((await inspect()).datasetCount).toBe(0)
      await leaveAndKeep(health.page, center)
      expect((await inspect()).datasetCount).toBe(0)
      await center.getByTestId('dataset-resume-draft').click()
      editor = center.getByTestId('dataset-editor')
      await expect(editor.getByLabel('题集名称', { exact: true })).toHaveValue(name)
      await expect(editor.getByLabel('问题', { exact: true })).toHaveValue(firstQuestion)
      await editor.getByTestId('dataset-save').click()
      await expect(editor.getByText('此版本已保存', { exact: true })).toBeVisible({ timeout: 45000 })
      const saved = ok(await health.page.evaluate((vaultId) => window.jiwei.knowledgeHealth.listDatasets({ vaultId }), vaultId)).items[0],
        stored = await detail(health, vaultId, saved.datasetId)
      expect(stored).toMatchObject({ state: 'draft', version: 1, annotationProvenance: 'user_draft', confirmation: null, caseCount: 1 })
      expect(stored.cases.items[0].value?.expectedEvidence[0]).toMatchObject({ originalHash, humanOrigin: null })
      const after = await inspect(saved.datasetId)
      expect(after.original.hash).toBe(originalHash)
      expect(after.evaluations).toEqual({ plans: 0, cells: 0, runs: 0 })
      expect(after.modelAttempts).toBe(0)
      recordObservation(health, 'actual-native-picker-preview-retained-and-saved', after)
      await testInfo.attach('dataset-actual-native-picker-evidence', {
        contentType: 'application/json',
        body: Buffer.from(
          JSON.stringify({
            kind: 'actual-native-dataset-picker',
            format,
            nativePickerExercised: true,
            dialogStubbed: false,
            humanQualityAccepted: false,
            modelQualityAccepted: false,
            datasetId: saved.datasetId,
            originalHash,
            state: stored.state,
            caseCount: stored.caseCount
          })
        )
      })
    })
})
