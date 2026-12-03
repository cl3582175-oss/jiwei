import { expect, type ElectronApplication, type Page, type TestInfo } from '@playwright/test'
import { v7 as uuidv7 } from 'uuid'
import { createHash } from 'node:crypto'
import type { IssueResolutionProof, IssueResolutionSelection, IssueResolutionView } from '../../src/shared/knowledgeIssueResolution'
import type { FeedbackResult, HealthResult, SourceRef } from '../../src/shared/knowledgeHealth'
import type { inspectPublicationStorage } from './knowledgeHealthPublicationEvidence'
import { askInApp } from './ragChat'
import { navTo } from './nav'
import { openHealthTab } from './knowledgeHealthZeroProvider'
import { checkHealthIncrementalAccessibility } from './knowledgeHealthIncrementalAccessibility'
import { runNativeForeignAnswer } from './knowledgeHealthForeignAnswerNative'
import type { NativeQ8FrozenInput, NativeQ8StudyBinding } from './knowledgeHealthIssueResolutionFrozenInput'
import type { ReadonlySourcePhase } from './knowledgeHealthReadonlySidecars'

const actual = <T>(value: HealthResult<T>): T => {
  if (!value.ok) throw new Error(value.error.code)
  return value.data
}
export const ISSUE_RESOLUTION_ENGINEERING_BASIS =
  'Native compiled-Main automated engineering comparison of literal originals and answers; controlled SDK peer, not real provider quality or independent human acceptance. Real Q3 human review remains 0/28.'

/** This is a loopback SDK response, not an inserted score or a replacement for
 * Main's parser, immutable physical-send owner, runner, gate or review owner. */
export function issueResolutionJudgeReply(
  body: Record<string, unknown>,
  original: string,
  quote = 'Pressure is 12 kPa. Calibration does not waive approval.'
): string | null {
  const messages = body.messages as { role: string; content: unknown }[] | undefined
  const system = messages?.find((message) => message.role === 'system')?.content
  if (typeof system !== 'string') return null
  const checksClaims = system.includes('knowledge-answer-judge-v4')
  const usesAnswerLines = checksClaims || system.includes('knowledge-answer-judge-v3')
  if (!usesAnswerLines && !system.includes('knowledge-answer-judge-v1')) return null
  if (Array.isArray(body.tools) && body.tools.length) throw new Error('NATIVE_Q8_JUDGE_MUST_HAVE_NO_TOOLS')
  const envelope = messages?.find((message) => message.role === 'user')?.content
  if (typeof envelope !== 'string' || !envelope.startsWith('<evaluation-data>') || !envelope.endsWith('</evaluation-data>'))
    throw new Error('NATIVE_Q8_ACTUAL_JUDGE_INPUT_REQUIRED')
  const data = JSON.parse(envelope.slice('<evaluation-data>'.length, -'</evaluation-data>'.length)) as {
    response: { content?: string; lines?: { id: number; text: string }[] }
    citationUses?: { n: number }[]
    references: { id: string; sourceId: string; text: string }[]
    question: { gold: { id: string; sourceIds?: string[]; referenceIds?: string[] }[] }
    rubric: { criteria: { id: string }[] }
  }
  const lines = data.response.lines
  if (
    usesAnswerLines &&
    ((body.response_format as { type?: string } | undefined)?.type !== 'json_object' ||
      data.response.content !== undefined ||
      !lines?.length ||
      lines.some((line, index) => line.id !== index + 1 || typeof line.text !== 'string'))
  )
    throw new Error('NATIVE_Q8_NUMBERED_ANSWER_REQUIRED')
  const line = lines?.find(({ text }) => text.includes(quote))
  const refs = data.references.filter((reference) => reference.text.includes(quote))
  if (
    !original.includes(quote) ||
    !(usesAnswerLines ? line : data.response.content?.includes(quote)) ||
    !refs.length ||
    !data.question.gold.length ||
    !data.rubric.criteria.length
  )
    throw new Error('NATIVE_Q8_ACTUAL_ANSWER_AND_ORIGINAL_REQUIRED')

  const answerEvidence = usesAnswerLines ? { answerLineIds: [line!.id] } : { answerQuotes: [quote] }
  const atoms = data.question.gold.map((atom) => {
    const referenceIds = refs
      .filter((reference) => (atom.referenceIds ? atom.referenceIds.includes(reference.id) : atom.sourceIds?.includes(reference.sourceId)))
      .map((reference) => reference.id)
    if (!referenceIds.length) throw new Error('NATIVE_Q8_GOLD_ORIGINAL_BINDING_REQUIRED')
    return {
      id: atom.id,
      status: 'covered',
      ...answerEvidence,
      referenceIds,
      reason: 'Literal controlled answer matches actual original.'
    }
  })
  const criteria = data.rubric.criteria.map((criterion) => ({
    id: criterion.id,
    status: 'pass',
    ...answerEvidence,
    referenceIds: refs.map((reference) => reference.id),
    reason: ISSUE_RESOLUTION_ENGINEERING_BASIS
  }))
  const summary = {
    citations: 2,
    honesty: 2,
    reason: ISSUE_RESOLUTION_ENGINEERING_BASIS,
    atoms,
    issues: []
  }
  return JSON.stringify(
    checksClaims
      ? {
          protocol: 'knowledge-answer-judge-v4',
          reason: summary.reason,
          atoms,
          issues: [],
          criteria,
          citationChecks: (data.citationUses ?? []).map(({ n }) => ({ n, support: 'supported' })),
          readingClaims: []
        }
      : usesAnswerLines
        ? { protocol: 'knowledge-answer-judge-v3', ...summary, criteria }
        : {
            protocol: 'knowledge-answer-judge-v1',
            assessment: {
              protocol: 'q0-gold-v4',
              correct: 2,
              complete: 2,
              ...summary
            },
            criteria
          }
  )
}

type NativeInput = {
  directory: string
  app: ElectronApplication
  page: Page
  info: TestInfo
  root: SourceRef
  original: string
  originalHash: string
  question: string
  controlQuestion: string
  providerId: string
  model: string
  originalChat: { conversationId: string; message: { id: string; content: string } }
  feedback: FeedbackResult
  candidateManifestId: string
  baselineManifestId: string
  observe(phase: string, messageId?: string): Promise<ReturnType<typeof inspectPublicationStorage>>
  restart(beforeLaunch?: () => void | Promise<void>): Promise<{ app: ElectronApplication; page: Page }>
  peerCounts(): { generations: number; judges: number }
  frozenInput: NativeQ8FrozenInput
  preparation: NativeQ8Preparation
  record(phase: string, value: unknown): void
  onReadonlySourcePhase?(phase: ReadonlySourcePhase): void
}

type NativePreparationInput = Pick<NativeInput, 'page' | 'root' | 'providerId' | 'model' | 'frozenInput' | 'record'>

/** Enrollment completes before the first ordinary/model request. Request files
 * contain the real owner IDs; the pre-App template contains independent intent. */
export async function prepareNativeIssueResolution(input: NativePreparationInput) {
  const { page, root, providerId, model, frozenInput } = input,
    vaultId = root.vaultId
  frozenInput.bind(root, { providerId, model, effort: 'off' })
  const call = async <T, R>(
    phase: string,
    value: T,
    operation: (value: T) => Promise<HealthResult<R>>,
    binding?: NativeQ8StudyBinding
  ): Promise<R> => {
    const request = frozenInput.request(phase, value, binding)
    input.record('frozen-q8-public-request', request.receipt)
    const response = actual(await operation(request.value))
    input.record('owner-q8-' + phase, response)
    return response
  }
  const saved = await call(
      'save-dataset',
      {
        vaultId,
        name: frozenInput.template.datasetName,
        expectedVersion: 0,
        cases: frozenInput.cases()
      },
      (value) => page.evaluate((value) => window.jiwei.knowledgeHealth.saveDataset(value), value)
    ),
    confirmed = await call(
      'confirm-dataset',
      {
        vaultId,
        draftVersionId: saved.versionId,
        contentHash: saved.contentHash,
        confirmed: true as const,
        basis: frozenInput.template.basis
      },
      (value) => page.evaluate((value) => window.jiwei.knowledgeHealth.confirmDataset(value), value)
    ),
    frozen = await call(
      'freeze-dataset',
      {
        vaultId,
        draftVersionId: confirmed.versionId,
        contentHash: confirmed.contentHash
      },
      (value) => page.evaluate((value) => window.jiwei.knowledgeHealth.freezeDataset(value), value)
    ),
    dataset = await call(
      'dataset-detail',
      {
        vaultId,
        datasetId: frozen.datasetId,
        versionId: frozen.versionId,
        purpose: 'edit' as const,
        pageSize: 100
      },
      (value) => page.evaluate((value) => window.jiwei.knowledgeHealth.datasetDetail(value), value)
    ),
    originalCase = dataset.cases.items.find((item) => item.value?.question === frozenInput.template.questions[0]),
    controlCase = dataset.cases.items.find((item) => item.value?.question === frozenInput.template.questions[1])
  if (!originalCase?.value || !controlCase?.value) throw new Error('NATIVE_Q8_FULL_FROZEN_CASES_REQUIRED')
  const configured = await call(
      'configure-definition',
      {
        vaultId,
        judgeTarget: { providerId, model, effort: 'off' as const },
        generationBudget: frozenInput.template.generationBudget,
        judgeBudget: { ...frozenInput.template.generationBudget, maxModelCalls: frozenInput.template.judgeMaxModelCalls }
      },
      (value) => page.evaluate((value) => window.jiwei.knowledgeHealth.configureEvaluationDefinition(value), value)
    ),
    binding = {
      datasetVersionId: frozen.versionId,
      metricVersion: configured.metricVersion,
      originalCaseId: originalCase.caseId,
      controlCaseId: controlCase.caseId
    },
    study = await call(
      'create-study',
      { vaultId, input: frozenInput.studyInput(binding) },
      (value) => page.evaluate((value) => window.jiwei.knowledgeHealth.createJudgeStudy(value), value),
      binding
    ),
    policy = await call(
      'save-policy',
      { vaultId, rules: frozenInput.policyRules(binding) },
      (value) => page.evaluate((value) => window.jiwei.knowledgeHealth.saveGatePolicy(value), value),
      binding
    )
  frozenInput.assertReadyForModels()
  return { frozen, originalCase, controlCase, configured, study, policy }
}
export type NativeQ8Preparation = Awaited<ReturnType<typeof prepareNativeIssueResolution>>

/** Consume those same enrolled owners; never create replacement study/data. */
export async function runNativeIssueResolution(input: NativeInput): Promise<void> {
  const { app, page, frozenInput } = input
  const { root, providerId, model, question } = input,
    vaultId = root.vaultId,
    pressure = frozenInput.template.fact,
    { frozen, originalCase, configured, study, policy } = input.preparation,
    request = frozenInput.request('preview-evaluation', {
      vaultId,
      datasetVersionId: frozen.versionId,
      candidateManifestId: input.candidateManifestId,
      configurationId: configured.configurationId,
      generationTarget: { providerId, model, effort: 'off' as const },
      repetitions: frozenInput.template.evaluation.repetitions,
      budget: frozenInput.template.evaluation.budget,
      gatePolicyVersion: policy.id
    }),
    preview = actual(await page.evaluate((value) => window.jiwei.knowledgeHealth.previewConfiguredEvaluation(value), request.value))
  input.record('owner-q8-evaluation-preview', { request: request.receipt, response: preview })
  frozenInput.assertReadyForModels()
  expect(preview.evaluation?.plan).toMatchObject({ evaluationMode: 'answer', resultKind: 'normal_chain_answer', repetitions: 2 })
  expect(preview.evaluation?.plan.configurations.map((value) => ({ role: value.role, manifestId: value.manifestId }))).toEqual([
    { role: 'baseline', manifestId: input.baselineManifestId },
    { role: 'candidate', manifestId: input.candidateManifestId }
  ])
  const workRequest = frozenInput.request('confirm-work', { previewToken: preview.previewToken, idempotencyKey: uuidv7() }),
    work = actual(await page.evaluate((value) => window.jiwei.knowledgeHealth.confirmWork(value), workRequest.value))
  input.record('owner-q8-evaluation-work-confirmed', { request: workRequest.receipt, response: work })
  const firstStatus = actual(await page.evaluate((value) => window.jiwei.knowledgeHealth.workStatus(value), { vaultId, jobId: work.jobId }))
  input.record('owner-q8-evaluation-first-status', firstStatus)
  await expect
    .poll(async () => (await page.evaluate(() => window.jiwei.jobs.list())).find((job) => job.id === work.jobId)?.status, {
      timeout: 180_000
    })
    .toMatch(/^(done|failed|canceled)$/)
  const terminalJob = (await page.evaluate(() => window.jiwei.jobs.list())).find((job) => job.id === work.jobId)
  expect(terminalJob?.status, terminalJob?.error ?? '').toBe('done')
  const status = actual(await page.evaluate((value) => window.jiwei.knowledgeHealth.workStatus(value), { vaultId, jobId: work.jobId }))
  if (!('kind' in status) || status.kind !== 'evaluate' || !status.evalRunId) throw new Error('NATIVE_Q8_CONFIRMED_RUN_REQUIRED')
  const evalRunId = status.evalRunId,
    report = actual(
      await page.evaluate((value) => window.jiwei.knowledgeHealth.evaluationDetail(value), { vaultId, evalRunId, pageSize: 100 })
    )
  expect(report.matrix?.frozenN).toBe(8)
  expect(report.cells.total).toMatchObject({ state: 'known', value: 8 })
  expect(report.metrics?.overall).toMatchObject({ frozenN: 8, validN: 8, failedN: 0, unscoredN: 0, invalidatedN: 0, officialValue: 1 })
  expect(
    report.cells.items.every((cell) => cell.outcome?.resultId && cell.executionAttempts.length === 1 && cell.scoringAttempts.length === 1)
  ).toBe(true)
  expect(input.peerCounts()).toEqual({ generations: 27, judges: 8 }) // initial ordinary + 8 real 3-send cells
  const measured = await input.observe('native-q8-eight-sdk-cells')
  expect(measured.evaluation.executions).toHaveLength(8)
  expect(measured.evaluation.scoring).toHaveLength(8)
  expect(
    measured.evaluation.scoring.every(
      (row) => row.status === 'complete' && row.judge_reserved_calls === 1 && row.raw_judgment_hash && row.raw_judgment_payload_id
    )
  ).toBe(true)
  expect(measured.evaluation.results).toHaveLength(8)
  expect(
    measured.evaluation.results.every(
      (row) => row.result_kind === 'normal_chain_answer' && row.status === 'complete' && row.case_verdict === 'pass'
    )
  ).toBe(true)
  for (const [index, cell] of report.cells.items.entries()) {
    const messageId = cell.executionAttempts[0].messageId
    if (!messageId) throw new Error('NATIVE_Q8_ACTUAL_ANSWER_MESSAGE_REQUIRED')
    const cellState = await input.observe(`native-q8-physical-cell-${index}`, messageId)
    expect(cellState.traces).toHaveLength(1)
    const trace = cellState.traces[0],
      configuration = report.plan!.configurations.find((value) => value.id === cell.cell.configurationId)
    expect(trace.payload?.retention.manifestId).toBe(configuration!.manifestId)
    expect(trace.payload?.attempts).toHaveLength(3)
    expect(trace.payload!.attempts.every((attempt) => attempt.sendStatus === 'accepted' && attempt.matchState === 'verified')).toBe(true)
    expect(trace.payload!.attempts.at(-1)!.evidence.length).toBeGreaterThan(0)
  }
  const samples = actual(await page.evaluate((value) => window.jiwei.knowledgeHealth.readJudgeStudy(value), { vaultId, studyId: study.id }))
  expect(samples.samples).toHaveLength(2)
  for (const sample of samples.samples) {
    if (!sample.executionAttemptId) throw new Error('NATIVE_Q8_CANONICAL_STUDY_SAMPLE_REQUIRED')
    const target = actual(
      await page.evaluate((value) => window.jiwei.knowledgeHealth.prepareJudgeHumanReview(value), {
        vaultId,
        input: { studyId: study.id, executionAttemptId: sample.executionAttemptId }
      })
    )
    expect(target).not.toHaveProperty('modelScore')
    expect(target.answer).toContain(pressure)
    expect(target.references.some((reference) => reference.text.includes(pressure))).toBe(true)
    actual(
      await page.evaluate((value) => window.jiwei.knowledgeHealth.submitJudgeHumanReview(value), {
        vaultId,
        input: {
          reviewToken: target.reviewToken,
          idempotencyKey: uuidv7(),
          expectedVersion: target.expectedVersion,
          humanScore: 1,
          humanVerdict: 'pass' as const,
          basis: ISSUE_RESOLUTION_ENGINEERING_BASIS,
          confirmedIndependentReview: true as const
        }
      })
    )
  }
  expect(
    actual(await page.evaluate((value) => window.jiwei.knowledgeHealth.readJudgeStudy(value), { vaultId, studyId: study.id })).assessment
      .state
  ).toBe('ready')
  const center = await openHealthTab(page, '质量评测')
  await expect(center.getByRole('radio', { name: '简洁', exact: true })).toBeChecked()
  const steps = center.getByRole('navigation', { name: '评测步骤' })
  await steps.getByRole('button', { name: '准备题集' }).click()
  await center.getByTestId('dataset-open').click()
  await center.locator('#dataset-version').selectOption(frozen.versionId)
  await steps.getByRole('button', { name: '运行评测' }).click()
  await center.getByTestId('gate-choose-index').click()
  await center.locator('#gate-source').selectOption(JSON.stringify([vaultId, 'source', root.entityId]))
  await center.locator('#gate-manifest').selectOption(input.candidateManifestId)
  await steps.getByRole('button', { name: '发布版本' }).click()
  await center.locator('#gate-evaluation-run').selectOption(evalRunId)
  await center.getByTestId('gate-check').click()
  const gate = center.getByTestId('gate-workspace'),
    actions = center.getByTestId('gate-publication-actions')
  await expect(gate.getByTestId('gate-decision').first()).toHaveAttribute('data-decision', 'pass')
  await actions.getByTestId('gate-preview-publish').click()
  await expect(actions.getByTestId('gate-action-preview').getByTestId('gate-decision')).toHaveAttribute('data-decision', 'pass')
  await actions.getByTestId('gate-confirm').click()
  const receipt = actions.getByTestId('gate-publication-receipt')
  await expect(receipt).toContainText('发布操作已提交')
  await expect(receipt).not.toContainText(input.candidateManifestId)
  const published = await input.observe('native-q8-published')
  expect(published.active.manifestId).toBe(input.candidateManifestId)
  await page.keyboard.press('Escape')
  await navTo(page, /积微助手/)
  const verification = await askInApp(page, {
    providerId,
    model,
    text: question,
    scope: { type: 'items', notes: [], sources: [root.entityId] }
  })
  expect(verification.message.status).toBe('done')
  expect(verification.message.content).toContain(pressure)
  expect(input.peerCounts()).toEqual({ generations: 30, judges: 8 })
  const verified = await input.observe('native-q8-ordinary-verification', verification.message.id)
  expect(verified.traces).toHaveLength(1)
  expect(verified.traces[0].payload?.retention.manifestId).toBe(input.candidateManifestId)
  // A new ordinary conversation changes the global access epoch, but cannot
  // retire an unchanged completed regression's actual retained dependencies.
  expect(verified.evaluation.runs.find((run) => run.id === evalRunId)?.status).toBe('complete')
  expect(verified.evaluation.results).toEqual(published.evaluation.results)
  const afterOrdinaryChat = actual(
    await page.evaluate((value) => window.jiwei.knowledgeHealth.evaluationDetail(value), { vaultId, evalRunId, pageSize: 100 })
  )
  expect(afterOrdinaryChat.metrics?.overall).toMatchObject({
    frozenN: 8,
    validN: 8,
    failedN: 0,
    unscoredN: 0,
    invalidatedN: 0,
    officialValue: 1
  })
  const selection = {
      vaultId,
      messageId: input.originalChat.message.id,
      feedbackId: input.feedback.feedbackId,
      evalRunId,
      caseId: originalCase.caseId,
      verificationRunId: verified.traces[0].id
    },
    ready = actual(await page.evaluate((value) => window.jiwei.knowledgeHealth.readIssueResolution(value), selection))
  expect(ready.state, JSON.stringify(ready.reasonCodes)).toBe('ready')
  expect(ready.proof?.frozenN).toBe(8)
  expect(ready.newAnswer?.text).toBe(verification.message.content)
  if (!ready.proof) throw new Error('NATIVE_Q8_READY_PROOF_REQUIRED')
  await runNativeIssueResolutionUi({
    ...input,
    app,
    page,
    selection,
    expectedProof: ready.proof,
    verificationAnswer: verification.message.content,
    expectedResults: published.evaluation.results
  })
}

type NativeUiInput = Pick<
  NativeInput,
  | 'directory'
  | 'app'
  | 'page'
  | 'info'
  | 'root'
  | 'original'
  | 'originalHash'
  | 'originalChat'
  | 'feedback'
  | 'observe'
  | 'restart'
  | 'peerCounts'
  | 'onReadonlySourcePhase'
> & {
  selection: IssueResolutionSelection
  expectedProof: IssueResolutionProof
  verificationAnswer: string
  expectedResults: ReturnType<typeof inspectPublicationStorage>['evaluation']['results']
  /** Resume binds historical peer evidence separately from this run's attempts. */
  historicalPeerCounts?: { generations: number; judges: number }
  observationHelper?: string
}

/** Fresh and explicit retained-state resumes use the same real UI controls,
 * accessibility checks, receipt, restart and foreign read-only acceptance. An
 * already committed receipt is verified, never reset to an open/ready issue. */
export async function runNativeIssueResolutionUi(input: NativeUiInput): Promise<IssueResolutionView> {
  let { app, page } = input
  const { root, original, originalHash, selection, verificationAnswer } = input,
    { evalRunId } = selection,
    hash = (value: string) => createHash('sha256').update(value).digest('hex'),
    before = await input.observe('native-q8-ui-preflight', input.originalChat.message.id),
    current = actual(await page.evaluate((value) => window.jiwei.knowledgeHealth.readIssueResolution(value), selection)),
    assertProof = (proof: IssueResolutionProof | null) => {
      expect(proof).toEqual(input.expectedProof)
      expect(proof).toMatchObject({
        issueId: input.feedback.issueId,
        originalRunId: input.feedback.runRef,
        originalMessageId: selection.messageId,
        originalAnswerHash: hash(input.originalChat.message.content),
        evalRunId,
        caseId: selection.caseId,
        candidateManifestId: before.active.manifestId,
        activeSequence: before.active.sequence,
        verificationRunId: selection.verificationRunId,
        verificationAnswerHash: hash(verificationAnswer),
        frozenN: 8,
        originals: [{ root, originalHash }]
      })
      expect(proof!.resultIds).toHaveLength(2)
      expect(new Set(proof!.resultIds).size).toBe(2)
      expect(proof!.resultIds.every((id) => input.expectedResults.some((result) => result.id === id))).toBe(true)
    },
    assertClosed = (view: IssueResolutionView) => {
      expect(view.state, JSON.stringify(view.reasonCodes)).toBe('resolved')
      expect(view.receipt).toMatchObject({
        issueId: input.feedback.issueId,
        proofAvailability: 'available',
        comparison: { originalsCompared: true, newAnswerCompared: true, note: ISSUE_RESOLUTION_ENGINEERING_BASIS }
      })
      expect(view.receipt!.receiptId).not.toBe('')
      expect(view.receipt!.actor).not.toBe('')
      expect(view.receipt!.confirmedAt).toBeGreaterThan(0)
      assertProof(view.receipt!.proof)
    }
  expect(hash(original)).toBe(originalHash)
  expect(before.evaluation.originalHash).toBe(originalHash)
  expect(before.evaluation.results).toEqual(input.expectedResults)
  expect(['ready', 'resolved'], JSON.stringify(current.reasonCodes)).toContain(current.state)
  if (current.state === 'resolved') assertClosed(current)
  else {
    assertProof(current.proof)
    expect(current.newAnswer?.text).toBe(verificationAnswer)
  }
  const enterFeedback = async () => {
    if (await page.getByTestId('settings-dialog').isVisible()) await page.keyboard.press('Escape')
    await navTo(page, /积微助手/)
    await page.locator(`[data-conversation-id="${input.originalChat.conversationId}"] [data-sidebar-row]`).click()
    await page.locator(`[data-message-id="${input.originalChat.message.id}"]`).getByTestId('chat-check-answer').click()
    return page
      .getByTestId('health-feedback-record')
      .filter({ hasText: ISSUE_RESOLUTION_ENGINEERING_BASIS })
      .getByTestId('health-issue-resolution')
  }
  let closed = current
  if (current.state === 'ready') {
    // Read the real current original before creating a dirty resolution draft.
    await enterFeedback()
    await page.getByTestId('health-evidence-citation').first().getByRole('button', { name: '查看引用原文', exact: true }).first().click()
    const comparison = page.getByTestId('source-comparison')
    const originalView = comparison.locator('button[data-slot="toggle-group-item"]').filter({ hasText: /^原件$/ })
    await originalView.click()
    await expect(originalView).toHaveAttribute('data-state', 'on')
    await expect(comparison.getByTestId('controlled-original-text')).toContainText(original.trim())
    await comparison.getByRole('button', { name: '返回回答证据', exact: true }).click()
    const panel = page
      .getByTestId('health-feedback-record')
      .filter({ hasText: ISSUE_RESOLUTION_ENGINEERING_BASIS })
      .getByTestId('health-issue-resolution')
    await panel.getByRole('button', { name: '复验与关闭这条反馈', exact: true }).click()
    await panel.getByLabel('选择原问题的比较评测', { exact: true }).selectOption(evalRunId)
    await panel.getByLabel('选择冻结的原问题用例', { exact: true }).selectOption(selection.caseId)
    await panel.getByLabel('选择发布后的同问聊天', { exact: true }).selectOption(selection.verificationRunId)
    await expect(panel).toContainText(verificationAnswer)
    await expect(panel.getByRole('button', { name: '检查全部依据并预览关闭', exact: true })).toBeDisabled()
    await checkHealthIncrementalAccessibility({ app, page, info: input.info, name: 'issue-resolution-native-ready', surface: panel })
    await panel.getByRole('checkbox', { name: '我已对照所列当前原件', exact: true }).check()
    await panel.getByRole('checkbox', { name: '我已对照这次普通聊天的新回答', exact: true }).check()
    await panel.getByLabel('独立人工对照说明', { exact: true }).fill(ISSUE_RESOLUTION_ENGINEERING_BASIS)
    await panel.getByRole('button', { name: '检查全部依据并预览关闭', exact: true }).click()
    await panel.locator('summary').filter({ hasText: '查看依据身份' }).click()
    expect(JSON.parse(await panel.locator('pre').innerText())).toMatchObject({
      frozenN: 8,
      originalMessageId: selection.messageId,
      evalRunId,
      caseId: selection.caseId,
      verificationRunId: selection.verificationRunId
    })
    await panel.getByRole('button', { name: '确认记录本人的对照并关闭', exact: true }).click()
    await expect(panel).toContainText('这条反馈已关闭')
    closed = actual(await page.evaluate((value) => window.jiwei.knowledgeHealth.readIssueResolution(value), selection))
    assertClosed(closed)
  }
  await input.info.attach('issue-resolution-native-receipt', { body: JSON.stringify(closed, null, 2), contentType: 'application/json' })
  ;({ app, page } = await input.restart())
  const restarted = actual(await page.evaluate((value) => window.jiwei.knowledgeHealth.readIssueResolution(value), selection))
  assertClosed(restarted)
  expect(restarted.receipt).toEqual(closed.receipt)
  const restoredPanel = await enterFeedback()
  await restoredPanel.getByRole('button', { name: '复验与关闭这条反馈', exact: true }).click()
  await expect(restoredPanel).toContainText('这条反馈已关闭')
  await expect(restoredPanel).toContainText(ISSUE_RESOLUTION_ENGINEERING_BASIS)
  await checkHealthIncrementalAccessibility({
    app,
    page,
    info: input.info,
    name: 'issue-resolution-native-resolved',
    surface: restoredPanel
  })
  const stable = await input.observe('native-q8-restarted-resolved', input.originalChat.message.id)
  expect(stable.evaluation.results).toEqual(input.expectedResults)
  if (process.env.JIWEI_Q8_FOREIGN_UI === '1')
    await runNativeForeignAnswer({
      app,
      directory: input.directory,
      info: input.info,
      root,
      originalChat: input.originalChat,
      feedback: input.feedback,
      expectedResults: stable.evaluation.results,
      engineeringBasis: ISSUE_RESOLUTION_ENGINEERING_BASIS,
      restart: input.restart,
      peerCounts: input.peerCounts,
      historicalPeerCounts: input.historicalPeerCounts,
      observationHelper: input.observationHelper,
      onReadonlySourcePhase: input.onReadonlySourcePhase
    })
  return restarted
}
