import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { RagRunView, ReexecutionJobStatus } from '../src/shared/knowledgeHealth'
import type { SourceRef, SourceSpanRef } from '../src/shared/ragCore'
import type { inspectReexecution } from './fixtures/knowledgeHealthReexecutionEvidence'
import { navTo } from './fixtures/nav'
import { retainedTraceScenario, type TraceScenarioPage } from './fixtures/retainedTraceScenario'

// This exercises the production UI, queue, SDK, source readers and local
// embedding with a controlled HTTP peer. It cannot establish answer quality.
test.skip(
  process.env.JIWEI_INGEST_MODEL_TEST !== '1' || process.env.JIWEI_REEXECUTION_NATIVE_TEST !== '1',
  'Requires the explicitly authorized existing local model and native reexecution acceptance'
)

test('real chat diagnoses an actual unit and confirms separate retrieval and answer runs across restart and revocation', async () => {
  test.setTimeout(300000)
  type Observation = ReturnType<typeof inspectReexecution>
  const checkpoints: Record<string, Observation> = {},
    publicRuns: Record<string, RagRunView> = {},
    publicJobs: Record<string, ReexecutionJobStatus> = {}
  let vaultId = '',
    directory = '',
    retrievalRunId = '',
    generatedRunId = '',
    retrievalJobId = '',
    generatedJobId = '',
    canceledPreviewId = '',
    source: SourceRef | undefined,
    selectedSpan: SourceSpanRef | undefined,
    initial: Observation

  const inspect = (context: TraceScenarioPage) =>
    context.app.evaluate(
      (_electron, input) =>
        process.getBuiltinModule('module').createRequire(input.helper)(input.helper).inspectReexecution(input.directory, input.messageId),
      { helper: join(context.directory, 'reexecution-evidence.cjs'), directory: context.directory, messageId: context.messageId }
    ) as Promise<Observation>
  const stable = (observed: Observation) => {
    expect(observed.connectionReadOnly).toBe(true)
    expect(observed.changesAfter).toEqual(observed.changesBefore)
    expect(observed.originalRowsHash).toBe(initial.originalRowsHash)
    expect(observed.activeHash).toBe(initial.activeHash)
    expect(observed.sourcesHash).toBe(initial.sourcesHash)
  }
  const detail = async (context: TraceScenarioPage, runId: string) => {
    const reply = await context.page.evaluate((input) => window.jiwei.knowledgeHealth.runDetail(input), { vaultId, runId })
    expect(reply.ok).toBe(true)
    if (!reply.ok) throw new Error('ACTUAL_RUN_DETAIL_REQUIRED')
    expect(reply.data.retrievalCalls).toBe(0)
    expect(reply.data.modelCalls).toBe(0)
    return reply.data
  }
  const status = async (context: TraceScenarioPage, jobId: string) => {
    const reply = await context.page.evaluate((input) => window.jiwei.knowledgeHealth.workStatus(input), { vaultId, jobId })
    expect(reply.ok).toBe(true)
    if (!reply.ok) throw new Error('ACTUAL_WORK_STATUS_REQUIRED')
    return reply.data
  }
  const openChatRun = async ({ page, conversationId }: TraceScenarioPage) => {
    const settings = page.getByTestId('settings-dialog')
    if (await settings.isVisible()) {
      await settings.getByRole('button', { name: '关闭', exact: true }).click()
      await expect(settings).toHaveCount(0)
    }
    await navTo(page, /积微助手/)
    await page.locator(`[data-conversation-id="${conversationId}"] [data-sidebar-row]`).click()
    await page.getByTestId('chat-retrieval-diagnostics').click()
    await expect(page.getByTestId('retrieval-run-detail')).toBeVisible()
    await expect(page.getByTestId('retrieval-run-detail')).toContainText('聊天记录')
    await expect(page.getByTestId('retrieval-run-detail')).toContainText('回放新增检索 0 次、模型调用 0 次')
  }
  const waitForJob = async (context: TraceScenarioPage, count: number) => {
    await expect
      .poll(
        async () => {
          const observed = await inspect(context)
          return { jobs: observed.jobs.length, status: observed.jobs.at(-1)?.status }
        },
        { timeout: 120000 }
      )
      .toEqual({ jobs: count, status: 'done' })
    const observed = await inspect(context),
      job = observed.jobs[count - 1]
    stable(observed)
    expect(observed.confirmationCount).toBe(count)
    expect(observed.runCount).toBe(count + 1)
    expect(job.previewId).not.toBeNull()
    expect(job.result).toMatchObject({
      vaultId,
      jobId: job.id,
      parentRunId: context.runId,
      status: 'partial',
      externalStateReproduced: false
    })
    expect(job.result!.runId).not.toBe(context.runId)
    expect(job.result!.retrieval.returnedCount).toBeGreaterThan(0)
    const polled = await status(context, job.id)
    expect(polled).toEqual({ jobId: job.id, status: 'partial', runId: job.result!.runId, parentRunId: context.runId, reasonCodes: [] })
    publicJobs[count === 1 ? 'retrieval' : 'generation'] = polled
    return { observed, job, runId: job.result!.runId }
  }

  await retainedTraceScenario({
    additionalOpenAiGeneration: 1,
    async beforeRestart(context) {
      const { page } = context
      directory = context.directory
      await build({
        stdin: {
          contents: "export {inspectReexecution} from './e2e/fixtures/knowledgeHealthReexecutionEvidence'",
          resolveDir: process.cwd(),
          loader: 'ts'
        },
        outfile: join(directory, 'reexecution-evidence.cjs'),
        bundle: true,
        platform: 'node',
        format: 'cjs',
        packages: 'external',
        alias: { '@shared': resolve('src/shared') },
        banner: { js: `require = require('node:module').createRequire(${JSON.stringify(resolve('package.json'))});` }
      })
      // Only the fixture's existing controlled provider is selected. No key,
      // calibration or historical profile is copied into this application.
      const target = await page.evaluate(async () => {
        const candidates = (await window.jiwei.providers.list()).filter(
          (provider) => provider.name === 'Controlled trace protocol' && provider.kind === 'deepseek' && provider.enabled
        )
        if (candidates.length !== 1 || !candidates[0].models.includes('deepseek-flash')) throw new Error('CONTROLLED_FLASH_TARGET_REQUIRED')
        const settings = await window.jiwei.settings.get(),
          target = { providerId: candidates[0].id, model: 'deepseek-flash', effort: 'off' as const }
        await window.jiwei.settings.set({
          ai: { ...settings.ai, chat: { providerId: target.providerId, model: target.model }, effort: target.effort },
          budget: { perRun: 1, daily: 1, monthly: 1, currency: 'USD' }
        })
        return target
      })
      initial = await inspect(context)
      checkpoints.initial = initial
      vaultId = initial.vaultId
      expect(initial.originalRunId).toBe(context.runId)
      expect(initial.runCount).toBe(1)
      expect(initial.formalCitationAttemptCount).toBe(1)
      expect(initial.jobs).toEqual([])
      expect(initial.confirmationCount).toBe(0)
      expect(initial.previews).toEqual([])
      expect(initial.sourceIds).toHaveLength(1)
      source = { vaultId, entityType: 'source', entityId: initial.sourceIds[0] }
      stable(initial)

      await openChatRun(context)
      const original = await detail(context, context.runId)
      expect(original.reexecutionContext).toMatchObject({
        state: 'ready',
        request: { includeAnswer: false, origin: { type: 'run', originRunId: context.runId } },
        answer: { state: 'available', modelTarget: target },
        externalStateReproduced: false
      })
      publicRuns.original = original
      const workspace = await page.evaluate((ref) => window.jiwei.knowledgeHealth.loadParsingWorkspace({ ref, pageSize: 50 }), source)
      if (!workspace.ok) throw new Error('ACTUAL_SOURCE_WORKSPACE_REQUIRED')
      const revision = workspace.data.revisions.items.find((item) => item.current) ?? workspace.data.revisions.items[0]
      if (!revision) throw new Error('ACTUAL_SOURCE_REVISION_REQUIRED')
      const map = await page.evaluate((input) => window.jiwei.knowledgeHealth.unitMap(input), {
        ref: source,
        revisionId: revision.revisionId,
        pageSize: 50
      })
      if (!map.ok) throw new Error('ACTUAL_SOURCE_UNITS_REQUIRED')
      const selected = map.data.units.items.find((unit) => {
        const spans = unit.orderedSpans.length ? unit.orderedSpans : unit.nativeRefs
        return (
          spans.length &&
          map.data.texts.some((item) => spans.some((span) => span.unitId === item.span.unitId) && item.text.includes('TRACE-SOURCE-017'))
        )
      })
      if (!selected) throw new Error('ACTUAL_ORIGINAL_TEXT_UNIT_REQUIRED')
      selectedSpan = (selected.orderedSpans.length ? selected.orderedSpans : selected.nativeRefs)[0]
      const expected = page.getByTestId('health-expected-evidence'),
        sourceKey = JSON.stringify([vaultId, source.entityType, source.entityId])
      await expected.locator('#health-expected-source').selectOption(sourceKey)
      await expected.locator('#health-expected-revision').selectOption(revision.revisionId)
      await expected.locator('#health-expected-unit').selectOption(selected.unitId)
      await expect(expected.locator('#health-expected-source')).toHaveValue(sourceKey)
      await expect(expected.locator('#health-expected-revision')).toHaveValue(revision.revisionId)
      await expect(expected.locator('#health-expected-unit')).toHaveValue(selected.unitId)
      await expected.getByRole('button', { name: '添加到应命中范围', exact: true }).click()
      await page.getByTestId('health-expected-diagnose').click()
      await expect(page.getByTestId('health-expected-result')).toContainText('新增检索 0 次、模型调用 0 次')
      await expect(page.getByTestId('health-expected-result')).toContainText('EXPECTED_SPAN_OBSERVED_IN_ACTUAL_SEND')
      const diagnosed = await page.evaluate((input) => window.jiwei.knowledgeHealth.runDetail(input), {
        vaultId,
        runId: context.runId,
        expectedSpans: [selectedSpan]
      })
      expect(diagnosed).toMatchObject({
        ok: true,
        data: {
          expectedEvidence: {
            state: 'available',
            retrievalCalls: 0,
            modelCalls: 0,
            items: [{ span: selectedSpan, state: 'sent', sendStatus: 'accepted', answerSupport: 'unknown', repairTarget: source }]
          }
        }
      })
      await page.getByTestId('health-expected-result').getByRole('button', { name: '进入解析与修复', exact: true }).click()
      await expect(page.getByTestId('health-parsing')).toBeVisible()
      await expect(page.locator('#health-parsing-source')).toHaveValue(sourceKey)
      await expect(page.getByTestId('health-pane-source')).toContainText('TRACE-SOURCE-017')
      checkpoints.diagnosisAndRepairEntry = await inspect(context)
      stable(checkpoints.diagnosisAndRepairEntry)
      expect(checkpoints.diagnosisAndRepairEntry.jobs).toEqual([])
      expect(checkpoints.diagnosisAndRepairEntry.runCount).toBe(1)
      expect(checkpoints.diagnosisAndRepairEntry.formalCitationAttemptCount).toBe(1)

      await openChatRun(context)
      await expect(page.locator('#health-reexecution-answer')).toHaveValue('retrieval')
      await page.getByTestId('health-reexecution-preview-button').click()
      await expect(page.getByTestId('health-reexecution-preview')).toBeVisible()
      await expect(page.getByTestId('health-reexecution-preview')).toContainText('0 tokens')
      await expect(page.getByTestId('health-reexecution-preview')).toContainText('实际费用: 未知 / 未采集')
      const prepared = await inspect(context),
        canceled = prepared.previews.at(-1)!
      stable(prepared)
      expect(prepared.jobs).toEqual([])
      expect(canceled.preview).toMatchObject({
        work: { includeAnswer: false },
        budget: { maxTokens: 0, maxModelCalls: 0, maxCost: 0 },
        cost: { state: 'unknown' }
      })
      canceledPreviewId = canceled.id
      await page.getByTestId('health-reexecution-preview').getByRole('button', { name: '取消预览', exact: true }).click()
      await expect(page.getByTestId('health-reexecution-preview')).toHaveCount(0)
      checkpoints.canceled = await inspect(context)
      stable(checkpoints.canceled)
      expect(checkpoints.canceled.jobs).toEqual([])
      expect(checkpoints.canceled.confirmationCount).toBe(0)
      expect(checkpoints.canceled.runCount).toBe(1)
      expect(checkpoints.canceled.formalCitationAttemptCount).toBe(1)
      expect(checkpoints.canceled.previews.find((item) => item.id === canceledPreviewId)?.consumedAt).toBeNull()

      await page.getByTestId('health-reexecution-preview-button').click()
      await page.getByTestId('health-reexecution-confirm').click()
      const retrieved = await waitForJob(context, 1)
      retrievalJobId = retrieved.job.id
      retrievalRunId = retrieved.runId
      checkpoints.retrieval = retrieved.observed
      expect(retrieved.observed.formalCitationAttemptCount).toBe(1)
      expect(retrieved.job.result!.model).toEqual({ state: 'not_requested' })
      publicRuns.retrieval = await detail(context, retrievalRunId)
      expect(publicRuns.retrieval).toMatchObject({
        state: 'available',
        run: { id: retrievalRunId, intent: 'reexecute', parentRunId: context.runId },
        attempts: []
      })
      expect(publicRuns.retrieval.answer).toBeUndefined()
      expect(publicRuns.retrieval.stages.some((event) => event.stage === 'channel' && event.status === 'completed')).toBe(true)
      await page.getByTestId('health-reexecution-status').getByRole('button', { name: '打开新运行', exact: true }).click()
      await expect(page.getByTestId('retrieval-run-detail')).toContainText('重执行记录')
      await expect(page.getByTestId('retrieval-model-attempt')).toHaveCount(0)
      await page.getByTestId('retrieval-run-detail').getByRole('button', { name: '查看原运行', exact: true }).click()
      await expect(page.getByTestId('retrieval-run-detail')).toContainText('聊天记录')

      await page.locator('#health-reexecution-answer').selectOption('answer')
      await expect(page.getByTestId('health-reexecution')).toContainText('deepseek-flash')
      await page.getByTestId('health-reexecution-preview-button').click()
      await expect(page.getByTestId('health-reexecution-preview')).toContainText('回答生成额度')
      await expect(page.getByTestId('health-reexecution-preview')).toContainText('3 次生成请求上限')
      await expect(page.getByTestId('health-reexecution-preview')).toContainText('实际费用: 未知 / 未采集')
      const generationPreview = await inspect(context),
        preview = generationPreview.previews.at(-1)!.preview!
      stable(generationPreview)
      expect(generationPreview.jobs).toHaveLength(1)
      expect(generationPreview.formalCitationAttemptCount).toBe(1)
      expect(preview).toMatchObject({
        budgetScope: 'generation',
        budgetState: 'within',
        cost: { state: 'unknown' },
        work: { includeAnswer: true, configuration: { modelTarget: target } }
      })
      expect(preview.budget.maxModelCalls).toBe(3)
      expect(preview.budget.maxTokens).toBeGreaterThan(0)
      expect(preview.budget.maxCost).toBeGreaterThan(0)
      expect(preview.budget.maxCost).toBeLessThanOrEqual(1)
      await expect(page.getByTestId('health-reexecution-preview')).toContainText(`${preview.budget.maxTokens} tokens`)
      await expect(page.getByTestId('health-reexecution-preview')).toContainText(`生成费用上限: ${preview.budget.maxCost} USD`)
      checkpoints.generationPreview = generationPreview
      await page.getByTestId('health-reexecution-confirm').click()
      const generated = await waitForJob(context, 2)
      generatedJobId = generated.job.id
      generatedRunId = generated.runId
      expect(generatedJobId).not.toBe(retrievalJobId)
      expect(generatedRunId).not.toBe(retrievalRunId)
      checkpoints.generated = generated.observed
      expect(generated.observed.formalCitationAttemptCount).toBe(1)
      expect(generated.observed.usageCount).toBe(2)
      expect(generated.job.result!.model).toMatchObject({ state: 'generated', attempts: 1 })
      publicRuns.generated = await detail(context, generatedRunId)
      expect(publicRuns.generated).toMatchObject({
        state: 'available',
        run: { id: generatedRunId, intent: 'reexecute', parentRunId: context.runId },
        answer: '保留期为 13 天，校准不免除审批。[1]',
        attempts: [{ protocol: 'openai', sendStatus: 'accepted', httpStatus: 200 }]
      })
      expect(publicRuns.generated.attempts).toHaveLength(1)
      expect(publicRuns.generated.attempts[0].evidence.length).toBeGreaterThan(0)
      expect(publicRuns.generated.attempts[0].evidence.every((item) => item.occurrences > 0)).toBe(true)
      await page.getByTestId('health-reexecution-status').getByRole('button', { name: '打开新运行', exact: true }).click()
      await expect(page.getByTestId('health-reexecution-answer')).toContainText(publicRuns.generated.answer!)
      await expect(page.getByTestId('health-reexecution-answer')).toContainText('回答支持度尚未核验')
      await expect(page.getByTestId('retrieval-run-detail').getByRole('button', { name: '查看原运行', exact: true })).toBeVisible()
      expect(await detail(context, context.runId)).toEqual(original)
    },
    async afterRestart(context) {
      checkpoints.restarted = await inspect(context)
      stable(checkpoints.restarted)
      expect(checkpoints.restarted.jobs).toEqual(checkpoints.generated.jobs)
      expect(checkpoints.restarted.runCount).toBe(3)
      expect(checkpoints.restarted.formalCitationAttemptCount).toBe(1)
      expect(checkpoints.restarted.usageCount).toBe(2)
      expect(await detail(context, retrievalRunId)).toEqual(publicRuns.retrieval)
      expect(await detail(context, generatedRunId)).toEqual(publicRuns.generated)
      expect(await status(context, retrievalJobId)).toEqual(publicJobs.retrieval)
      expect(await status(context, generatedJobId)).toEqual(publicJobs.generation)
      await openChatRun(context)
      await context.page.getByRole('button', { name: '查看全部记录', exact: true }).click()
      const all = await context.page.evaluate(() =>
        window.jiwei.knowledgeHealth.listRuns({ scope: { type: 'current' }, filters: {}, pageSize: 50 })
      )
      expect(all.ok).toBe(true)
      if (!all.ok) throw new Error('ACTUAL_RETAINED_RUN_LIST_REQUIRED')
      expect(all.data.items.map((item) => item.id)).toEqual([generatedRunId, retrievalRunId, context.runId])
      const reexecuted = context.page.getByRole('button', { name: /重执行记录/ })
      await expect(reexecuted).toHaveCount(2)
      await reexecuted.first().click()
      await expect(context.page.getByTestId('health-reexecution-answer')).toContainText(publicRuns.generated.answer!)
      await context.page.getByTestId('retrieval-run-detail').getByRole('button', { name: '查看原运行', exact: true }).click()
      await expect(context.page.getByTestId('retrieval-run-detail')).toContainText('聊天记录')
      await reexecuted.first().click()
      await expect(context.page.getByTestId('health-reexecution-answer')).toContainText(publicRuns.generated.answer!)
    },
    async afterRevocation(context) {
      await expect(context.page.getByTestId('retrieval-run-detail')).toHaveCount(0)
      await expect(context.page.getByTestId('health-reexecution-answer')).toHaveCount(0)
      await expect(context.page.getByTestId('health-reexecution')).toHaveCount(0)
      await expect(context.page.getByTestId('health-expected-evidence')).toHaveCount(0)
      await expect(context.page.getByTestId('health-retrieval-tab')).not.toContainText('TRACE-SOURCE-017')
      await expect(context.page.getByTestId('health-retrieval-tab')).not.toContainText('保留期为 13 天')
      for (const [name, runId] of [
        ['original', context.runId],
        ['retrieval', retrievalRunId],
        ['generated', generatedRunId]
      ] as const) {
        const revoked = await detail(context, runId)
        expect(revoked).toMatchObject({ state: 'restricted', run: null, stages: [], attempts: [] })
        expect(revoked.answer).toBeUndefined()
        expect(JSON.stringify(revoked)).not.toContain('TRACE-SOURCE-017')
        expect(JSON.stringify(revoked)).not.toContain('保留期为 13 天')
        publicRuns[`revoked_${name}`] = revoked
      }
      for (const [name, jobId] of [
        ['retrieval', retrievalJobId],
        ['generation', generatedJobId]
      ] as const) {
        const revoked = await status(context, jobId)
        expect(revoked).toEqual({ jobId, status: 'partial', runId: null, parentRunId: null, reasonCodes: ['WORK_SOURCE_RESTRICTED'] })
        publicJobs[`revoked_${name}`] = revoked
      }
      const all = await context.page.evaluate(() =>
        window.jiwei.knowledgeHealth.listRuns({ scope: { type: 'current' }, filters: {}, pageSize: 50 })
      )
      expect(all).toMatchObject({ ok: true, data: { items: [] } })
      checkpoints.revoked = await inspect(context)
      expect(checkpoints.revoked.connectionReadOnly).toBe(true)
      expect(checkpoints.revoked.changesAfter).toEqual(checkpoints.revoked.changesBefore)
      expect(checkpoints.revoked.runCount).toBe(3)
      expect(checkpoints.revoked.formalCitationAttemptCount).toBe(1)
      expect(checkpoints.revoked.usageCount).toBe(2)
      expect(checkpoints.revoked.jobs).toHaveLength(2)
      expect(checkpoints.revoked.previews.every((item) => !item.payloadAttached && item.preview === null)).toBe(true)
    }
  })
  if (!source || !selectedSpan) throw new Error('ACTUAL_REEXECUTION_SOURCE_SELECTION_REQUIRED')
  const transport = JSON.parse(readFileSync(join(directory, 'trace-evidence.json'), 'utf8')) as {
    actualTransportCalls: number
    allProtocolRequests: number
    wireFrames: { dataBoundaryPresent: boolean; sourceInSystem: boolean; maxOutput: number }[]
  }
  expect(transport.actualTransportCalls).toBe(2)
  expect(transport.allProtocolRequests).toBe(2)
  expect(transport.wireFrames).toHaveLength(2)
  expect(transport.wireFrames[1]).toMatchObject({ dataBoundaryPresent: true, sourceInSystem: false })
  expect(transport.wireFrames[1].maxOutput).toBeGreaterThan(0)
  writeFileSync(
    join(directory, 'reexecution-native-result.json'),
    JSON.stringify(
      {
        kind: 'controlled-reexecution-native-engineering',
        passed: true,
        controlledProtocolOnly: true,
        qualityAccepted: false,
        humanAccepted: false,
        actualTransportCalls: transport.actualTransportCalls,
        additionalGenerationRequests: 1,
        canceledPreviewId,
        source,
        selectedSpan,
        checkpoints,
        publicRuns,
        publicJobs
      },
      null,
      2
    ) + '\n',
    { flag: 'wx' }
  )
})
