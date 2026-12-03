import { test, expect } from '@playwright/test'
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { FEEDBACK_TYPES } from '../src/shared/knowledgeHealth'
import { retainedTraceScenario, type TraceScenarioPage } from './fixtures/retainedTraceScenario'
import { navTo } from './fixtures/nav'
import { build } from 'esbuild'
import { resolve } from 'node:path'
import type { inspectAnswerFeedback } from './fixtures/knowledgeHealthFeedbackEvidence'

test.skip(process.env.JIWEI_INGEST_MODEL_TEST !== '1', 'Requires the explicitly authorized existing local model')
test('a stopped request keeps its retrieval hit unread and accepts feedback without certifying a sent citation', async () => {
  test.setTimeout(240000)
  const open = async ({ page, conversationId, messageId }: TraceScenarioPage) => {
    await navTo(page, /积微助手/)
    await page.locator(`[data-conversation-id="${conversationId}"] [data-sidebar-row]`).click()
    await page.locator(`[data-message-id="${messageId}"]`).getByTestId('chat-check-answer').click()
    const active = (await page.evaluate(() => window.jiwei.vaults.list())).find((vault) => vault.active)!
    const reply = await page.evaluate((input) => window.jiwei.knowledgeHealth.answerEvidence(input), { vaultId: active.id, messageId })
    expect(reply).toMatchObject({
      ok: true,
      data: {
        messageStatus: 'stopped',
        citations: [],
        supportState: 'unverified',
        readingInspection: { inputs: [{ reading: { state: 'unread', evidenceRefs: [] }, lookup: { state: 'hit' } }] }
      }
    })
    await expect(page.getByTestId('health-reading-inspection')).toContainText('未读取')
    await expect(page.getByTestId('health-reading-inspection')).toContainText('有检索命中')
    await expect(page.getByTestId('health-reading-inspection')).toContainText('未证明整份来源不包含')
    await expect(page.getByTestId('health-evidence-citation')).toHaveCount(0)
  }
  await retainedTraceScenario({
    stopBeforeCompletion: true,
    async beforeRestart(context) {
      await open(context)
      await context.page.getByLabel('反馈类型', { exact: true }).selectOption('other')
      await context.page.getByLabel('反馈备注', { exact: true }).fill('Stopped request still needs review')
      await context.page.getByRole('button', { name: '提交反馈', exact: true }).click()
      await expect(context.page.getByTestId('health-feedback-record')).toHaveCount(1)
      await context.page.getByRole('button', { name: '返回原回答', exact: true }).click()
      await expect(context.page.getByTestId('knowledge-health-center')).toHaveCount(0)
    },
    async afterRestart(context) {
      await open(context)
      await expect(context.page.getByTestId('health-feedback-record')).toHaveCount(1)
      await expect(context.page.getByTestId('health-feedback-record').first()).toContainText('Stopped request still needs review')
    },
    async afterRevocation({ page }) {
      await expect(page.getByTestId('health-reading-inspection')).toHaveCount(0)
      await expect(page.getByTestId('health-feedback-record')).toHaveCount(0)
    }
  })
})

test('a real answer inspects immutable evidence, submits six feedback types and returns through Settings across restart and revocation', async () => {
  test.setTimeout(240000)
  let saved: unknown[] = []
  const open = async ({ page, conversationId, messageId }: TraceScenarioPage) => {
    await navTo(page, /积微助手/)
    await page.locator(`[data-conversation-id="${conversationId}"] [data-sidebar-row]`).click()
    await page.locator(`[data-message-id="${messageId}"]`).getByTestId('chat-check-answer').click()
    await expect(page.getByTestId('health-evidence-answer')).toContainText('保留期为 13 天，校准不免除审批。[1]')
    await expect(page.getByTestId('health-evidence-citation')).toContainText('[1]')
    await expect(page.getByTestId('health-evidence-citation')).toContainText('TRACE-SOURCE-017')
    await expect(page.getByTestId('health-reading-inspection')).toContainText('未证明整份来源不包含')
  }
  await retainedTraceScenario({
    async beforeRestart(context) {
      const { page, messageId, directory } = context
      await open(context)
      for (const [index, type] of FEEDBACK_TYPES.entries()) {
        await page.getByLabel('反馈类型', { exact: true }).selectOption(type)
        await page.getByLabel('反馈备注', { exact: true }).fill(`UI report ${index}`)
        const checkbox = page.getByTestId('feedback-evidence-choice').first()
        if (!(await checkbox.isChecked())) await checkbox.check()
        await page.getByRole('button', { name: '提交反馈', exact: true }).click()
        await expect(page.getByTestId('health-feedback-record')).toHaveCount(index + 1)
      }
      const active = (await page.evaluate(() => window.jiwei.vaults.list())).find((vault) => vault.active)!
      const result = await page.evaluate((input) => window.jiwei.knowledgeHealth.answerEvidence(input), { vaultId: active.id, messageId })
      expect(result.ok).toBe(true)
      if (!result.ok) throw new Error('ANSWER_REQUIRED')
      saved = result.data.feedback
      expect(saved).toHaveLength(6)
      expect(result.data.readingInspection?.inputs[0].reading.state).toBe('read')
      expect(result.data.attempts).toMatchObject([{ sendStatus: 'accepted', citationNos: [1] }])
      expect(result.data.attempts.every((attempt) => attempt.runId === result.data.runId)).toBe(true)
      expect(result.data.citations[0].snapshot?.sendCertification).toBe('formal_send_members')
      await page.getByTestId('health-evidence-answer').scrollIntoViewIfNeeded()
      await expect(page.getByTestId('health-evidence-answer')).toBeInViewport()
      await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
      const png = await context.app.evaluate(async ({ BrowserWindow }) => {
        const native = BrowserWindow.getAllWindows().find((window) => window.isVisible())
        if (!native) throw new Error('ACTUAL_WINDOW_REQUIRED')
        const image = await native.webContents.capturePage()
        return { bytes: image.toPNG().toString('base64'), dimensions: image.getSize(), bounds: native.getBounds() }
      })
      writeFileSync(join(directory, 'answer-evidence.png'), Buffer.from(png.bytes, 'base64'), { flag: 'wx' })
      await page.getByRole('button', { name: '查看引用原文', exact: true }).first().click()
      await expect(page.getByTestId('source-comparison')).toBeVisible()
      await expect(page.getByTestId('source-comparison')).toContainText('TRACE-SOURCE-017')
      await page.getByRole('button', { name: '返回回答证据', exact: true }).click()
      await page.getByLabel('反馈备注', { exact: true }).fill('UNSUBMITTED_UI_DRAFT')
      await page.getByRole('button', { name: '返回原回答', exact: true }).click()
      await expect(page.getByTestId('health-leave-decision')).toBeVisible()
      await expect(page.getByTestId('health-leave-decision')).toContainText('草稿保留不等于提交业务修改')
      await page.getByRole('button', { name: '保留草稿并离开', exact: true }).click()
      await expect(page.getByTestId('knowledge-health-center')).toHaveCount(0)
      const answer = page.locator(`[data-message-id="${messageId}"]`)
      await expect(answer).toContainText('保留期为 13 天，校准不免除审批。')
      await answer
        .getByRole('button', { name: /^\[1\]/ })
        .first()
        .click()
      const original = page.getByTestId('chat-cited-original')
      await expect(original.getByTestId('controlled-original-text').locator('mark')).toContainText('TRACE-SOURCE-017 retention is 13 days.')
      await original.getByRole('button', { name: '返回原回答', exact: true }).click()
      await expect(original).toBeHidden()
      await answer.getByTestId('chat-check-answer').click()
      await expect(page.getByTestId('health-evidence-answer')).toBeVisible()
      await expect(page.getByLabel('反馈备注', { exact: true })).toHaveValue('UNSUBMITTED_UI_DRAFT')
      await expect(page.getByTestId('health-feedback-record')).toHaveCount(6)
      writeFileSync(
        join(directory, 'answer-evidence-ui.json'),
        JSON.stringify(
          {
            kind: 'controlled-answer-evidence-ui',
            feedback: saved,
            originalReplyUnchanged: true,
            controlledProtocolOnly: true,
            qualityAccepted: false,
            humanAccepted: false
          },
          null,
          2
        ) + '\n',
        { flag: 'wx' }
      )
    },
    async afterRestart(context) {
      await open(context)
      await expect(context.page.getByTestId('health-feedback-record')).toHaveCount(6)
      await expect(context.page.getByTestId('health-feedback-record').first()).toContainText('UI report 0')
      await expect(context.page.getByLabel('反馈备注', { exact: true })).toHaveValue('UNSUBMITTED_UI_DRAFT')
    },
    async afterRevocation({ page }) {
      await expect(page.getByTestId('health-evidence-answer')).toHaveCount(0)
      await expect(page.getByTestId('health-evidence-citation')).toHaveCount(0)
      await expect(page.getByTestId('health-feedback-record')).toHaveCount(0)
      await expect(page.getByTestId('health-evidence-tab')).not.toContainText('TRACE-SOURCE-017')
      await expect(page.getByTestId('health-evidence-tab')).not.toContainText('UI report')
      await expect
        .poll(() => page.locator('textarea').evaluateAll((elements) => elements.map((element) => (element as HTMLTextAreaElement).value)))
        .not.toContain('UNSUBMITTED_UI_DRAFT')
    }
  })
})

test('feedback creates reviewable evaluation drafts with protected input, cold restart and source revocation', async () => {
  test.setTimeout(240000)
  let feedbackId = '',
    vaultId = '',
    savedVersion = '',
    before: Awaited<ReturnType<typeof inspectAnswerFeedback>>
  const inspect = (context: TraceScenarioPage) =>
    context.app.evaluate(
      (_electron, p) =>
        process.getBuiltinModule('module').createRequire(p.helper)(p.helper).inspectAnswerFeedback(p.directory, p.messageId),
      { helper: join(context.directory, 'feedback-draft-evidence.cjs'), directory: context.directory, messageId: context.messageId }
    ) as Promise<ReturnType<typeof inspectAnswerFeedback>>
  const open = async ({ page, messageId, conversationId }: TraceScenarioPage) => {
    await navTo(page, /积微助手/)
    await page.locator(`[data-conversation-id="${conversationId}"] [data-sidebar-row]`).click()
    await page.locator(`[data-message-id="${messageId}"]`).getByTestId('chat-check-answer').click()
  }
  await retainedTraceScenario({
    async beforeRestart(context) {
      const { page, messageId, directory } = context
      await build({
        stdin: {
          contents: "export {inspectAnswerFeedback} from './e2e/fixtures/knowledgeHealthFeedbackEvidence'",
          resolveDir: process.cwd(),
          loader: 'ts'
        },
        outfile: join(directory, 'feedback-draft-evidence.cjs'),
        bundle: true,
        platform: 'node',
        format: 'cjs',
        packages: 'external',
        alias: { '@shared': resolve('src/shared') },
        banner: { js: `require = require('node:module').createRequire(${JSON.stringify(resolve('package.json'))});` }
      })
      before = await inspect(context)
      await open(context)
      await page.getByLabel('反馈备注', { exact: true }).fill('Draft this regression')
      await page.getByTestId('feedback-evidence-choice').first().check()
      await page.getByRole('button', { name: '提交反馈', exact: true }).click()
      await expect(page.getByTestId('health-feedback-record')).toHaveCount(1)
      const record = page.getByTestId('health-feedback-record').first()
      await record.getByRole('button', { name: '加入评测草稿', exact: true }).click()
      const editor = page.getByTestId('feedback-evaluation-editor')
      await expect(editor.getByLabel('评测问题', { exact: true })).toHaveValue('')
      await expect(editor.getByLabel('预期答案草稿', { exact: true })).toHaveValue('')
      await editor.getByLabel('评测问题', { exact: true }).fill('What is the retention period?')
      await editor.getByLabel('预期答案草稿', { exact: true }).fill('13 days; calibration does not waive approval.')
      expect((await inspect(context)).evaluationDatasets).toBe(0)
      await page.getByRole('button', { name: '返回原回答', exact: true }).click()
      await expect(page.getByTestId('health-leave-decision')).toBeVisible()
      await page.getByRole('button', { name: '保留草稿并离开', exact: true }).click()
      await expect(page.getByTestId('knowledge-health-center')).toHaveCount(0)
      await page.locator(`[data-message-id="${messageId}"]`).getByTestId('chat-check-answer').click()
      await expect(page.getByLabel('评测问题', { exact: true })).toHaveValue('What is the retention period?')
      await expect(page.getByTestId('feedback-evaluation-saved')).toHaveCount(0)
      await page.getByRole('button', { name: '保存评测草稿', exact: true }).click()
      await expect(page.getByTestId('feedback-evaluation-saved')).toContainText('待人工确认')
      const evidence = await inspect(context)
      vaultId = evidence.vaultId
      feedbackId = evidence.records[0].feedbackId
      expect(evidence.evaluationDatasets).toBe(1)
      expect(evidence.evaluationVersions).toMatchObject([{ state: 'draft', frozen_at: null, version: 1 }])
      expect(evidence.evaluationCases).toMatchObject([{ status: 'user_draft', expected_atom_refs: '[]', must_pass: 0 }])
      expect(evidence.evaluationAtoms).toBe(0)
      expect(evidence.evaluationPlans).toBe(0)
      expect(evidence.evaluationRuns).toBe(0)
      expect(evidence.publications).toBe(before.publications)
      expect(evidence.settingsHash).toBe(before.settingsHash)
      expect(evidence.sourcesHash).toBe(before.sourcesHash)
      const request = { vaultId, messageId, feedbackId }
      const saved = await page.evaluate((input) => window.jiwei.knowledgeHealth.feedbackEvaluationDraft(input), request)
      if (!saved.ok || saved.data.state !== 'available') throw new Error('ACTUAL_DRAFT_REQUIRED')
      savedVersion = saved.data.draft.versionId
      const repeat = await page.evaluate((input) => window.jiwei.knowledgeHealth.saveFeedbackEvaluationDraft(input), {
        ...request,
        question: saved.data.draft.question,
        expectedAnswer: saved.data.draft.expectedAnswer,
        evidenceRefs: saved.data.draft.evidenceRefs
      })
      expect(repeat).toEqual(saved)
      expect((await inspect(context)).evaluationVersions).toHaveLength(1)
      await page.getByLabel('预期答案草稿', { exact: true }).fill('UNSAVED_EXPECTATION_CLEARS_ON_RESTART')
    },
    async afterRestart(context) {
      await open(context)
      await context.page.getByRole('button', { name: '加入评测草稿', exact: true }).click()
      await expect(context.page.getByTestId('feedback-evaluation-saved')).toContainText('待人工确认')
      await expect(context.page.getByLabel('预期答案草稿', { exact: true })).toHaveValue('13 days; calibration does not waive approval.')
      const saved = await context.page.evaluate((input) => window.jiwei.knowledgeHealth.feedbackEvaluationDraft(input), {
        vaultId,
        feedbackId,
        messageId: context.messageId
      })
      expect(saved).toMatchObject({ ok: true, data: { draft: { versionId: savedVersion, confirmation: 'pending' } } })
      expect((await inspect(context)).changesAfter).toEqual((await inspect(context)).changesBefore)
    },
    async afterRevocation(context) {
      await expect(context.page.getByTestId('feedback-evaluation-editor')).toHaveCount(0)
      const evidence = await inspect(context)
      expect(evidence.evaluationDraftPayloads).toBe(0)
      expect(evidence.evaluationCases).toMatchObject([{ availability: 'restricted' }])
      expect(evidence.evaluationVersions).toHaveLength(1)
      expect(evidence.evaluationAtoms).toBe(0)
      expect(evidence.evaluationPlans).toBe(0)
      expect(evidence.evaluationRuns).toBe(0)
      writeFileSync(
        join(context.directory, 'feedback-evaluation-draft.json'),
        JSON.stringify(
          {
            kind: 'controlled-feedback-evaluation-draft',
            savedVersion,
            evidence,
            protectedInput: true,
            coldRestart: true,
            userDraftOnly: true,
            originalUnchanged: true,
            qualityAccepted: false,
            humanAccepted: false
          },
          null,
          2
        ) + '\n',
        { flag: 'wx' }
      )
    }
  })
})
