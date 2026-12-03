import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import { join, resolve } from 'node:path'
import { writeFileSync } from 'node:fs'
import { retainedTraceScenario, type TraceScenarioPage } from './fixtures/retainedTraceScenario'
import { FEEDBACK_TYPES, type FeedbackResult } from '../src/shared/knowledgeHealth'
import type { inspectAnswerFeedback } from './fixtures/knowledgeHealthFeedbackEvidence'

test.skip(process.env.JIWEI_INGEST_MODEL_TEST !== '1', 'Requires the explicitly authorized existing local model')
test('actual answer feedback uses the user bridge, preserves six reports over restart and retires notes on source revocation', async () => {
  test.setTimeout(240000)
  let before: ReturnType<typeof inspectAnswerFeedback>,
    after: ReturnType<typeof inspectAnswerFeedback>,
    revoked: ReturnType<typeof inspectAnswerFeedback>,
    evidenceId = ''
  const receipts: FeedbackResult[] = []
  const inspect = async ({ app, directory, messageId }: TraceScenarioPage) =>
    app.evaluate(
      (_electron, input) =>
        process
          .getBuiltinModule('module')
          .createRequire(input.helper)(input.helper)
          .inspectAnswerFeedback(input.directory, input.messageId),
      { helper: join(directory, 'feedback-evidence.cjs'), directory, messageId }
    ) as Promise<ReturnType<typeof inspectAnswerFeedback>>
  await retainedTraceScenario({
    async beforeRestart(context) {
      const { page, directory, messageId, conversationId, runId } = context
      await build({
        stdin: {
          contents: "export {inspectAnswerFeedback} from './e2e/fixtures/knowledgeHealthFeedbackEvidence'",
          resolveDir: process.cwd(),
          loader: 'ts'
        },
        outfile: join(directory, 'feedback-evidence.cjs'),
        bundle: true,
        platform: 'node',
        format: 'cjs',
        packages: 'external',
        alias: { '@shared': resolve('src/shared') },
        banner: { js: `require = require('node:module').createRequire(${JSON.stringify(resolve('package.json'))});` }
      })
      before = await inspect(context)
      expect(before.records).toEqual([])
      const messages = await page.evaluate((id) => window.jiwei.chat.messages(id), conversationId),
        answer = messages.find((message) => message.id === messageId)!,
        ref = answer.citations[0].binding
      expect(ref?.state).toBe('sent')
      if (ref?.state !== 'sent' || ref.evidenceRef.type !== 'evidence') throw new Error('ACTUAL_EVIDENCE_REQUIRED')
      evidenceId = ref.evidenceRef.evidenceId
      for (const type of FEEDBACK_TYPES) {
        const result = await page.evaluate((input) => window.jiwei.knowledgeHealth.submitFeedback(input), {
          vaultId: before.vaultId,
          messageId,
          type,
          note: `User report: ${type}`,
          evidenceRefs: [evidenceId]
        })
        expect(result).toMatchObject({ ok: true, data: { runRef: runId } })
        if (!result.ok) throw new Error('FEEDBACK_NOT_SAVED')
        receipts.push(result.data)
      }
      expect(
        await page.evaluate((input) => window.jiwei.knowledgeHealth.submitFeedback(input), {
          vaultId: before.vaultId,
          messageId,
          type: FEEDBACK_TYPES[0],
          note: `User report: ${FEEDBACK_TYPES[0]}`,
          evidenceRefs: [evidenceId, evidenceId]
        })
      ).toEqual({ ok: true, data: receipts[0] })
      const invalid = await page.evaluate((input) => window.jiwei.knowledgeHealth.submitFeedback(input), {
        vaultId: 'wrong-vault',
        messageId,
        type: FEEDBACK_TYPES[0],
        note: 'WRONG_VAULT_PRIVATE_NOTE',
        evidenceRefs: [evidenceId]
      })
      expect(invalid).toMatchObject({ ok: false, error: { code: 'WRONG_VAULT', message: 'WRONG_VAULT' } })
      expect(JSON.stringify(invalid)).not.toContain('WRONG_VAULT_PRIVATE_NOTE')
      after = await inspect(context)
      expect(after.records.map((record) => record.type)).toEqual([...FEEDBACK_TYPES])
      expect(
        after.records.every(
          (record) => record.state === 'available' && record.persistence === 'local' && record.evidenceRefs[0] === evidenceId
        )
      ).toBe(true)
      expect(after.feedbackPayloads).toBe(6)
      expect(
        after.issues.every(
          (issue) =>
            issue.root_type === 'message' &&
            issue.root_id === messageId &&
            issue.detector_origin === 'human' &&
            issue.review_status === 'unreviewed' &&
            issue.resolution === 'open'
        )
      ).toBe(true)
      expect(after.runCount).toBe(before.runCount)
      expect(after.evaluationDatasets).toBe(before.evaluationDatasets)
      expect(after.sourcesHash).toBe(before.sourcesHash)
      expect(after.settingsHash).toBe(before.settingsHash)
      expect(after.connectionReadOnly).toBe(true)
      expect(after.changesAfter).toEqual(after.changesBefore)
      expect(await page.evaluate((id) => window.jiwei.chat.messages(id), conversationId)).toEqual(messages)
    },
    async afterRestart(context) {
      expect(await inspect(context)).toEqual(after)
      expect(
        await context.page.evaluate((input) => window.jiwei.knowledgeHealth.submitFeedback(input), {
          vaultId: before.vaultId,
          messageId: context.messageId,
          type: FEEDBACK_TYPES[0],
          note: `User report: ${FEEDBACK_TYPES[0]}`,
          evidenceRefs: [evidenceId]
        })
      ).toEqual({ ok: true, data: receipts[0] })
    },
    async afterRevocation(context) {
      revoked = await inspect(context)
      expect(revoked.records).toHaveLength(6)
      expect(
        revoked.records.every((record) => record.state === 'restricted' && record.note === null && record.evidenceRefs.length === 0)
      ).toBe(true)
      expect(revoked.feedbackPayloads).toBe(0)
      expect(revoked.rows.every((row) => row.availability === 'restricted')).toBe(true)
      expect(revoked.runCount).toBe(before.runCount)
      expect(revoked.evaluationDatasets).toBe(before.evaluationDatasets)
      expect(revoked.changesAfter).toEqual(revoked.changesBefore)
      expect(
        await context.page.evaluate((input) => window.jiwei.knowledgeHealth.submitFeedback(input), {
          vaultId: before.vaultId,
          messageId: context.messageId,
          type: FEEDBACK_TYPES[0],
          evidenceRefs: [evidenceId],
          note: 'REVOKED_NOTE_SENTINEL'
        })
      ).toMatchObject({ ok: false, error: { code: 'RESTRICTED', message: 'RESTRICTED' } })
      writeFileSync(
        join(context.directory, 'feedback-evidence.json'),
        JSON.stringify(
          {
            kind: 'controlled-feedback-engineering',
            qualityAccepted: false,
            humanAccepted: false,
            receipts,
            before,
            after,
            revoked,
            originalAndConfigurationUnchangedByFeedback: true
          },
          null,
          2
        ) + '\n',
        { flag: 'wx' }
      )
    }
  })
})
