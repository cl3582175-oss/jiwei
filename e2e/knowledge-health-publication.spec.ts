import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import type { DatasetCaseDraft, EvaluationCostSummary, HealthResult, SourceRef } from '../src/shared/knowledgeHealth'
import { RETRIEVAL_EVALUATION_METRIC } from '../src/shared/ragRetrievalEvaluation'
import type { inspectPublicationStorage } from './fixtures/knowledgeHealthPublicationEvidence'
import { launchRagApp } from './fixtures/ragApp'
import { askInApp } from './fixtures/ragChat'
import { closeHealthApplication } from './fixtures/knowledgeHealthApp'
import { openHealthTab } from './fixtures/knowledgeHealthZeroProvider'
import { navTo } from './fixtures/nav'
import {
  openRealQualityHealthTab,
  publishRealQualityCandidate,
  rollbackRealQualityPublication,
  selectRealQualityUiOption
} from './fixtures/realQualityUi'
import {
  runNativeIssueResolution,
  prepareNativeIssueResolution,
  issueResolutionJudgeReply,
  ISSUE_RESOLUTION_ENGINEERING_BASIS
} from './fixtures/knowledgeHealthIssueResolutionNative'
import type { FeedbackResult } from '../src/shared/knowledgeHealth'
import { EVIDENCE_PROVIDERS, evidenceToolResults, observeEvidenceRequest, writeEvidenceReply } from './fixtures/ragTransport'
import {
  createNativeQ8FrozenInput,
  NATIVE_Q8_ORIGINAL,
  NATIVE_Q8_QUESTION,
  NATIVE_Q8_CONTROL_QUESTION
} from './fixtures/knowledgeHealthIssueResolutionFrozenInput'
import {
  installKnowledgeHealthLoopbackRoute,
  readKnowledgeHealthNetworkMeter,
  type NetworkMeter
} from './fixtures/knowledgeHealthNativeNetworkMeter'
import { inspectClosedFinalBuildTerminal, type FinalBuildTerminalState } from './fixtures/knowledgeHealthFinalBuildTerminalEvidence'
import type { inspectGovernanceContinuation } from './fixtures/knowledgeHealthGovernanceContinuationEvidence'
import type { Q8ResumeNetworkFence } from './fixtures/q8UiResumeEvidence'
import {
  captureReadonlySourceProcessTree,
  observeReadonlySourcePhase,
  readonlySourceProcessesExited,
  cleanupReadonlySourceSidecars,
  type ReadonlySourcePhase
} from './fixtures/knowledgeHealthReadonlySidecars'
import { skipWithoutLlamaRuntime } from './fixtures/externalResources'

// This is an engineering path through real parsing, local retrieval scoring,
// publication UI and the normal SDK. The loopback peer is not model quality,
// independent human review or permission to release a product version.
const issueResolutionNative = process.env.JIWEI_ISSUE_RESOLUTION_NATIVE === '1'
const correctionMode = issueResolutionNative ? undefined : process.env.JIWEI_EVALUATION_KEYWORD_CORRECTION
const switchToKeyword = correctionMode === 'after-local'
const switchToLocal = correctionMode === 'before-local'
const cloudAfterCorrection = switchToKeyword ? process.env.JIWEI_TEST_CLOUD_EMBEDDING_URL : undefined
const keywordCorrection = switchToKeyword || correctionMode === '1'
const startsWithLocal = switchToKeyword || (!keywordCorrection && !switchToLocal)
const usesLocal = startsWithLocal || switchToLocal
const correctsText = keywordCorrection || switchToLocal
test.skip(
  process.env.JIWEI_EVALUATION_NATIVE_TEST !== '1' && !issueResolutionNative && !keywordCorrection && !switchToLocal,
  'Requires the existing approved local embedding cache; no downloads'
)
const actual = <T>(result: HealthResult<T>): T => {
  if (!result.ok) throw new Error(result.error.code)
  return result.data
}
type PublicationState = ReturnType<typeof inspectPublicationStorage>

const publicationScenarioName = issueResolutionNative
  ? 'native Q8 closes actual feedback through compiled Main evaluation publication and same-question verification'
  : switchToKeyword
    ? cloudAfterCorrection
      ? 'native evaluates, publishes and rolls back a correction with metered cloud retrieval'
      : 'native repairs and rolls back retained local-vector knowledge after switching to keywords'
    : switchToLocal
      ? 'native adds local vectors and repairs an existing keyword-only source without reparsing it'
      : keywordCorrection
        ? 'native repairs an ordinary keyword-only import through evaluation, publication and rollback'
        : 'native publishes a real corrected candidate only after sufficient frozen retrieval samples and keeps ordinary chat on that version after restart'

// Playwright requires fixture destructuring even when this Electron test requests no browser fixture.
// eslint-disable-next-line no-empty-pattern
test(publicationScenarioName, async ({}, info) => {
  if (usesLocal) skipWithoutLlamaRuntime()
  test.setTimeout(issueResolutionNative ? 600_000 : 360_000)
  if (issueResolutionNative) expect(process.env.JIWEI_HEALTH_INCREMENTAL_A11Y).toBe('1')
  const explicitOutput = process.env.JIWEI_PUBLICATION_NATIVE_OUTPUT
  const output = resolve(explicitOutput ?? tmpdir())
  mkdirSync(output, { recursive: true })
  const offset = relative(realpathSync(resolve('.')), realpathSync(output))
  if (!offset || (!offset.startsWith('..') && !isAbsolute(offset))) throw new Error('PUBLICATION_NATIVE_EVIDENCE_MUST_BE_EXTERNAL')
  const directory = mkdtempSync(join(output, 'rag-health-publication-')),
    original = NATIVE_Q8_ORIGINAL,
    correctedText = original
      .trimEnd()
      .replace('Calibration does not waive approval.', 'Calibrated readings still require supervisor approval.'),
    question = NATIVE_Q8_QUESTION,
    controlQuestion = NATIVE_Q8_CONTROL_QUESTION,
    originalHash = createHash('sha256').update(original).digest('hex'),
    file = join(directory, 'publication-original.txt'),
    helper = join(directory, 'publication-evidence.cjs'),
    preset = EVIDENCE_PROVIDERS.find((provider) => provider.protocol === 'openai')!,
    appRoot = process.env.JIWEI_RAG_APP_ROOT ? realpathSync(process.env.JIWEI_RAG_APP_ROOT) : realpathSync(resolve('.')),
    appOutput = process.env.JIWEI_RAG_APP_OUT ? realpathSync(process.env.JIWEI_RAG_APP_OUT) : join(appRoot, 'out'),
    mainEntry = join(appOutput, 'main/index.js'),
    mainSha256 = createHash('sha256').update(readFileSync(mainEntry)).digest('hex'),
    frozenInput = issueResolutionNative
      ? createNativeQ8FrozenInput({ directory, mainEntry, basis: ISSUE_RESOLUTION_ENGINEERING_BASIS, model: preset.model })
      : undefined,
    auditFile = join(directory, 'request-boundary-audit.jsonl'),
    readerCohort = { journal: join(directory, 'reader-cohort.jsonl'), sessionId: uuidv7() },
    peerRequestDirectory = join(directory, 'loopback-requests'),
    ownerReceipts: { phase: string; value: unknown }[] = [],
    observations: Record<string, PublicationState> = {},
    wires: { hash: string; toolResults: number; members: ReturnType<typeof observeEvidenceRequest>['members'] }[] = [],
    backgroundDenied: { hash: string; reasonCode: 'OUTSIDE_SELECTED_CHAT' }[] = [],
    failures: string[] = [],
    rendererErrors: string[] = []
  const meters: { phase: string; value: NetworkMeter }[] = [],
    fences: { phase: string; value: Q8ResumeNetworkFence }[] = [],
    ownedProcessPids = new Set<number>()
  writeFileSync(file, original, { flag: 'wx', mode: 0o444 })
  if (issueResolutionNative) writeFileSync(auditFile, '', { flag: 'wx', mode: 0o600 })
  if (issueResolutionNative) mkdirSync(peerRequestDirectory)
  console.info('JIWEI_PUBLICATION_NATIVE_WORKSPACE ' + JSON.stringify({ directory, bootstrap: join(directory, 'rag-bootstrap.cjs') }))
  await build({
    entryPoints: ['e2e/fixtures/knowledgeHealthPublicationEvidence.ts'],
    outfile: helper,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@shared': resolve('src/shared') },
    banner: { js: `require = require('node:module').createRequire(${JSON.stringify(resolve('package.json'))});` }
  })
  let app: ElectronApplication | undefined,
    page: Page,
    sourceId = '',
    ownedRoot: SourceRef | undefined,
    q8AnswerReady = false,
    q8Judges = 0,
    cloudAnswerActive = false,
    cloudAnswerGenerations = 0,
    cloudAnswerJudges = 0,
    q8Original: Awaited<ReturnType<typeof askInApp>> | undefined,
    q8Feedback: FeedbackResult | undefined,
    q8Preparation: Awaited<ReturnType<typeof prepareNativeIssueResolution>> | undefined,
    cloudEvaluationBudget: { quoteUsd: number; observedRequests: number; reservations: EvaluationCostSummary } | undefined,
    cloudAnswerBudget: { quoteUsd: number; observedRequests: number; reservations: EvaluationCostSummary } | undefined,
    requestsReceived = 0,
    latestLiveTerminal: FinalBuildTerminalState | undefined,
    closedTerminal: Awaited<ReturnType<typeof inspectClosedFinalBuildTerminal>> | undefined,
    peerClosed = false,
    readonlySourcePhase: ReadonlySourcePhase | undefined,
    readonlySourceSidecarCleanup: ReturnType<typeof cleanupReadonlySourceSidecars> | undefined,
    passed = false,
    closed = false,
    closeFailure: unknown
  const record = (phase: string, value: unknown) => {
      appendFileSync(join(directory, 'publication-owner-observations.jsonl'), JSON.stringify({ phase, value }) + '\n', { mode: 0o600 })
      if (phase.startsWith('owner-')) {
        ownerReceipts.push({ phase, value })
        const checkpoint = join(directory, 'q8-public-owner-checkpoint.json')
        writeFileSync(
          checkpoint + '.tmp',
          JSON.stringify({ mainSha256, template: frozenInput?.receipt, requests: frozenInput?.requestReceipts(), ownerReceipts }, null, 2),
          { mode: 0o600 }
        )
        renameSync(checkpoint + '.tmp', checkpoint)
      }
    },
    server = createServer(async (request, response) => {
      const ordinal = ++requestsReceived
      try {
        const parts: Buffer[] = []
        for await (const part of request) parts.push(Buffer.from(part))
        const bytes = Buffer.concat(parts),
          raw = bytes.toString()
        if (issueResolutionNative) {
          const path = join(peerRequestDirectory, String(ordinal).padStart(3, '0') + '.json')
          writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 })
          record('actual-loopback-request-received-before-validation', {
            ordinal,
            path,
            hash: createHash('sha256').update(bytes).digest('hex'),
            method: request.method,
            pathLabel: request.url === '/v1/chat/completions' ? 'chat-completions' : 'unknown'
          })
          if (request.method !== 'POST' || request.url !== '/v1/chat/completions') throw new Error('NATIVE_Q8_UNEXPECTED_LOOPBACK_PATH')
        }
        const body = JSON.parse(raw) as Record<string, unknown>,
          tools = evidenceToolResults('openai', body),
          observed = observeEvidenceRequest('openai', body)
        if (issueResolutionNative) {
          frozenInput!.assertReadyForModels()
          const judgment = issueResolutionJudgeReply(body, original)
          record('actual-selected-loopback-request-received', {
            ordinal,
            hash: createHash('sha256').update(bytes).digest('hex'),
            kind: judgment === null ? 'generation' : 'judge'
          })
          if (judgment !== null) {
            if (++q8Judges > 8) throw new Error('NATIVE_Q8_UNEXPECTED_JUDGE_SEND')
            writeEvidenceReply(response, 'openai', body, request.url ?? '', { model: preset.model, text: judgment })
            return
          }
        }
        if (cloudAnswerActive) {
          const answer = 'Pressure is 12 kPa.'
          const judgment = issueResolutionJudgeReply(body, original, answer)
          if (judgment !== null) {
            cloudAnswerJudges++
            writeEvidenceReply(response, 'openai', body, request.url ?? '', { model: preset.model, text: judgment })
          } else {
            expect(raw).toContain('T073_PRESSURE Pressure?')
            expect(raw).not.toContain('T073_GOLD_MUST_NOT_ENTER_CHAT')
            const source = observed.members.find((member) => member.text.includes(answer))
            if (!source || source.hash !== source.actualHash) throw new Error('CLOUD_ANSWER_REQUIRES_ACTUAL_CITABLE_EVIDENCE')
            cloudAnswerGenerations++
            writeEvidenceReply(response, 'openai', body, request.url ?? '', { model: preset.model, text: `${answer} [${source.n}]` })
          }
          return
        }
        const userText = Array.isArray(body.messages)
          ? body.messages
              .filter((message) => message?.role === 'user')
              .map((message) => JSON.stringify(message.content))
              .join('\n')
          : ''
        if (!userText.includes(question) && !(issueResolutionNative && userText.includes(controlQuestion))) {
          backgroundDenied.push({ hash: createHash('sha256').update(raw).digest('hex'), reasonCode: 'OUTSIDE_SELECTED_CHAT' })
          response.writeHead(403, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ error: { message: 'OUTSIDE_SELECTED_CHAT' } }))
          return
        }
        if (
          !sourceId ||
          wires.length >= (issueResolutionNative ? 30 : 6) ||
          tools.length > 2 ||
          raw.includes('T073_GOLD_MUST_NOT_ENTER_CHAT') ||
          (issueResolutionNative && /Q8_INDEPENDENT_(GOLD|RUBRIC)_ONLY/.test(raw))
        )
          throw new Error('UNEXPECTED_PUBLICATION_CHAT_REQUEST')
        if (!Array.isArray(body.tools)) throw new Error('ORDINARY_CHAT_TOOLS_REQUIRED')
        wires.push({ hash: createHash('sha256').update(raw).digest('hex'), toolResults: tools.length, members: observed.members })
        const selected = observed.members.find((member) => member.text.includes('Pressure is 12 kPa.'))
        if (tools.length === 2) {
          if (
            !selected ||
            selected.hash !== selected.actualHash ||
            !tools.some((text) => text.includes(correctsText ? correctedText : 'Calibration does not waive approval.'))
          )
            throw new Error('ACTUAL_FULL_SOURCE_EVIDENCE_REQUIRED')
        }
        writeEvidenceReply(response, 'openai', body, request.url ?? '', {
          model: preset.model,
          ...(tools.length === 0
            ? {
                call: { id: 't073-search', name: 'knowledge_search', arguments: { query: 'T073_PRESSURE Pressure', sourceIds: [sourceId] } }
              }
            : tools.length === 1
              ? { call: { id: 't073-read', name: 'source_read', arguments: { sourceId, select: { kind: 'all' }, charLimit: 64000 } } }
              : {
                  text: issueResolutionNative
                    ? `${q8AnswerReady ? 'Pressure is 12 kPa. Calibration does not waive approval.' : 'Pressure is 12 kPa.'} [${selected!.n}]`
                    : correctsText
                      ? `Pressure is 12 kPa; calibrated readings still require supervisor approval. [${selected!.n}]`
                      : `Pressure is 12 kPa; calibration does not waive approval. [${selected!.n}]`
                })
        })
      } catch (error) {
        failures.push(error instanceof Error ? error.message : 'CONTROLLED_PUBLICATION_PEER_FAILED')
        if (!response.headersSent) response.writeHead(500, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: { message: 'CONTROLLED_PUBLICATION_PROTOCOL_REJECTED' } }))
      }
    })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('PUBLICATION_LOOPBACK_REQUIRED')
  const endpoint = `http://127.0.0.1:${address.port}/v1`,
    launchOptions = {
      denyExternalNetworkUntilRouted: true,
      ...(!usesLocal ? { reuseRetainedModelCache: true } : {}),
      ...(issueResolutionNative
        ? {
            deniedModelAuditFile: auditFile,
            nativeNetworkMeter: { auditFile, modelRoute: { original: preset.endpoint, endpoint } },
            readerCohort
          }
        : {})
    },
    route = () =>
      installKnowledgeHealthLoopbackRoute(app!, { original: preset.endpoint, endpoint, ...(issueResolutionNative ? { auditFile } : {}) }),
    beforeAppClose = async (phase: string) => {
      if (!issueResolutionNative) return
      await expect
        .poll(
          async () =>
            (await page.evaluate(() => window.jiwei.jobs.list())).filter((job) => ['queued', 'running', 'paused'].includes(job.status))
              .length,
          { timeout: 120_000 }
        )
        .toBe(0)
      record(phase + '-terminal-public-jobs', await page.evaluate(() => window.jiwei.jobs.list()))
      const value = await readKnowledgeHealthNetworkMeter(app!),
        fence = await app!.evaluate(
          () => (globalThis as unknown as { __q8ResumeNetworkFence: Q8ResumeNetworkFence }).__q8ResumeNetworkFence
        )
      meters.push({ phase, value })
      fences.push({ phase, value: fence })
      record(phase + '-network', { embedding: value, earlyFence: fence })
      if (ownedRoot && q8Original) {
        if (readonlySourcePhase) observeReadonlySourcePhase(readonlySourcePhase, phase + '-before-source-observer', app!.process().pid!)
        const source = (await app!.evaluate(
          (_electron, input) =>
            process
              .getBuiltinModule('node:module')
              .createRequire(input.helper)(input.helper)
              .inspectGovernanceContinuation(input.directory, input.root, input.messageId),
          { helper, directory, root: ownedRoot, messageId: q8Original.message.id }
        )) as ReturnType<typeof inspectGovernanceContinuation>
        if (readonlySourcePhase) observeReadonlySourcePhase(readonlySourcePhase, phase + '-after-source-observer', app!.process().pid!)
        latestLiveTerminal = source.terminal
        record(phase + '-source-terminal', {
          readonly: source.readonly,
          changesBefore: source.changesBefore,
          changesAfter: source.changesAfter,
          sourceIsCurrent: source.sourceIsCurrent,
          terminal: source.terminal
        })
        expect(source).toMatchObject({ readonly: true, changesBefore: 0, changesAfter: 0 })
      }
      for (const pid of captureReadonlySourceProcessTree(app!.process().pid!)) ownedProcessPids.add(pid)
    },
    observe = async (phase: string, messageId?: string) => {
      const value = (await app!.evaluate(
        (_electron, input) =>
          process
            .getBuiltinModule('node:module')
            .createRequire(input.helper)(input.helper)
            .inspectPublicationStorage(input.directory, input.sourceId, input.messageId),
        { helper, directory, sourceId, messageId }
      )) as PublicationState
      expect(value.connectionReadOnly).toBe(true)
      expect(value.changesAfter).toEqual(value.changesBefore)
      expect(value.evaluation.connectionReadOnly).toBe(true)
      expect(value.evaluation.changesAfter).toEqual(value.evaluation.changesBefore)
      expect(value.evaluation.originalHash).toBe(originalHash)
      observations[phase] = value
      appendFileSync(join(directory, 'publication-observations.jsonl'), JSON.stringify({ phase, value }) + '\n', { mode: 0o600 })
      return value
    },
    chooseEmbeddingMode = async (mode: 'off' | 'local') => {
      if (!(await page.getByTestId('settings-dialog').isVisible()))
        await page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
      await page.getByRole('tab', { name: 'AI 模型', exact: true }).click()
      await page.getByRole('button', { name: mode === 'off' ? '仅关键词' : '内置（本地）', exact: true }).click()
      await expect.poll(() => page.evaluate(async () => (await window.jiwei.settings.get()).ai.embedding.mode)).toBe(mode)
    }
  try {
    app = await launchRagApp(directory, '', launchOptions)
    await route()
    page = await app.firstWindow()
    page.on('pageerror', (error) => rendererErrors.push(error.message))
    await page.waitForSelector('nav')
    await navTo(page, /积微助手/)
    if (usesLocal)
      await app.evaluate(
        async (_electron, helper) =>
          process.getBuiltinModule('node:module').createRequire(helper)(helper).prepareSemanticEmbeddingResources(),
        helper
      )
    const providerId = await page.evaluate(
      async (preset) => {
        await window.jiwei.memory.setSettings({ autoLearn: false, learnSkills: false })
        const provider = await window.jiwei.providers.save({
            kind: preset.kind,
            name: 'Controlled T073 SDK peer',
            baseUrl: preset.endpoint,
            apiKey: 'controlled-nonsecret-t073-key',
            models: [preset.model]
          }),
          settings = await window.jiwei.settings.get()
        await window.jiwei.settings.set({
          ...(!preset.issueResolutionNative ? { retrieval: { ...settings.retrieval, detailedTraces: true } } : {}),
          ai: {
            ...settings.ai,
            localCompute: 'cpu',
            embedding: { mode: preset.startsWithLocal ? 'local' : 'off', providerId: null, model: null },
            chat: { providerId: provider.id, model: preset.model }
          }
        })
        if (preset.issueResolutionNative)
          await window.jiwei.settings.set({ budget: { perRun: 100, daily: null, monthly: null, currency: 'USD' } })
        if (preset.startsWithLocal) await window.jiwei.embedding.installLocal()
        return provider.id
      },
      { ...preset, issueResolutionNative, startsWithLocal }
    )
    if (switchToLocal) await page.evaluate(() => window.jiwei.embedding.reindex())
    sourceId = (await page.evaluate((file) => window.jiwei.sources.importPaths([file]), file)).imported[0].id
    await expect
      .poll(async () => (await page.evaluate((id) => window.jiwei.sources.indexStatus(id), sourceId)).serving, { timeout: 120_000 })
      .toBe('ready')
    const siblingText = 'SIBLING-013 remains searchable under its original revision.'
    let siblingId: string | undefined
    if (keywordCorrection) {
      const sibling = join(directory, 'unaffected-source.txt')
      writeFileSync(sibling, siblingText, { flag: 'wx', mode: 0o444 })
      const imported = await page.evaluate((path) => window.jiwei.sources.importPaths([path]), sibling)
      expect(imported.imported).toHaveLength(1)
      siblingId = imported.imported[0].id
      await expect
        .poll(async () => (await page.evaluate((id) => window.jiwei.sources.indexStatus(id), siblingId!)).serving, { timeout: 30_000 })
        .toBe('ready')
    }
    let initial = await observe('original-ready')
    const vaultId = initial.evaluation.vaultId,
      root = { vaultId, entityType: 'source' as const, entityId: sourceId },
      workspace = actual(await page.evaluate((ref) => window.jiwei.knowledgeHealth.loadParsingWorkspace({ ref }), root))
    ownedRoot = root
    if (!workspace.activeRevisionId) throw new Error('ACTUAL_SERVING_REVISION_REQUIRED')
    const lookup = (id: string, query: string) =>
        page.evaluate(({ id, query }) => window.jiwei.knowledge.search(query, { type: 'items', notes: [], sources: [id] }, 8), {
          id,
          query
        }),
      siblingBefore = siblingId ? await lookup(siblingId, 'SIBLING-013') : [],
      assertKeywordEdition = async (revisionId: string, phrase: string) => {
        const hits = await lookup(sourceId, 'T073_PRESSURE Pressure')
        expect(hits).toContainEqual(
          expect.objectContaining({ text: expect.stringContaining(phrase), evidence: expect.objectContaining({ versionId: revisionId }) })
        )
        expect(hits.every(({ evidence }) => evidence?.versionId === revisionId)).toBe(true)
        const sibling = await lookup(siblingId!, 'SIBLING-013')
        expect(sibling.map(({ text, evidence }) => ({ text, revision: evidence?.versionId }))).toEqual(
          siblingBefore.map(({ text, evidence }) => ({ text, revision: evidence?.versionId }))
        )
      }
    if (keywordCorrection) {
      if (!switchToKeyword) expect(initial.active.vectorBinding).toMatchObject({ state: 'vector_unavailable' })
      expect(siblingBefore).toContainEqual(
        expect.objectContaining({
          text: expect.stringContaining(siblingText),
          evidence: expect.objectContaining({ versionId: expect.any(String) })
        })
      )
      await assertKeywordEdition(workspace.activeRevisionId, 'Calibration does not waive approval.')
    }
    if (issueResolutionNative) {
      q8Preparation = await prepareNativeIssueResolution({ page, root, providerId, model: preset.model, frozenInput: frozenInput!, record })
      frozenInput!.assertReadyForModels()
      record('independent-gold-and-study-frozen-before-first-model', {
        template: frozenInput!.receipt,
        requests: frozenInput!.requestReceipts()
      })
      q8Original = await askInApp(page, {
        providerId,
        model: preset.model,
        text: question,
        scope: { type: 'items', notes: [], sources: [sourceId] }
      })
      expect(q8Original.message.status).toBe('done')
      expect(q8Original.message.content).toContain('Pressure is 12 kPa.')
      expect(q8Original.message.content).not.toContain('Calibration does not waive approval.')
      q8Feedback = actual(
        await page.evaluate((value) => window.jiwei.knowledgeHealth.submitFeedback(value), {
          vaultId,
          messageId: q8Original.message.id,
          type: 'incomplete_answer' as const,
          note: ISSUE_RESOLUTION_ENGINEERING_BASIS,
          evidenceRefs: []
        })
      )
      expect(q8Feedback.issueId).toBeTruthy()
      expect(
        actual(
          await page.evaluate((value) => window.jiwei.knowledgeHealth.readIssueResolution(value), {
            vaultId,
            messageId: q8Original.message.id,
            feedbackId: q8Feedback.feedbackId
          })
        )
      ).toMatchObject({ state: 'blocked', reasonCodes: ['SELECT_FROZEN_ANSWER_EVALUATION'], original: { question } })
      q8AnswerReady = true
    }
    const mapping = actual(
        await page.evaluate((input) => window.jiwei.knowledgeHealth.unitMap(input), {
          ref: root,
          revisionId: workspace.activeRevisionId,
          pageSize: 100
        })
      ),
      anchored = mapping.texts.find((item) => item.text.includes('Pressure is 12 kPa.'))
    if (!anchored?.span.textRange) throw new Error('ACTUAL_CORRECTION_ANCHOR_REQUIRED')
    const draft = actual(
      await page.evaluate((input) => window.jiwei.knowledgeHealth.saveDraft(input), {
        ref: root,
        baseRevisionId: workspace.activeRevisionId,
        expectedEditSequence: 0,
        patches: [
          correctsText
            ? {
                type: 'text_correct' as const,
                operationId: uuidv7(),
                baseRevisionId: workspace.activeRevisionId,
                anchor: anchored.span,
                beforeHash: anchored.span.textRange.rangeHash,
                targetSpan: anchored.span,
                replacementText: correctedText,
                reason: 'HUMAN_CORRECTION'
              }
            : {
                type: 'aux_edit' as const,
                operationId: uuidv7(),
                baseRevisionId: workspace.activeRevisionId,
                anchor: anchored.span,
                beforeHash: anchored.span.textRange.rangeHash,
                unitRef: anchored.span,
                field: 'label' as const,
                value: 'T073 engineering candidate label',
                origin: 'human' as const,
                reason: 'HUMAN_AUXILIARY_EDIT'
              }
        ]
      })
    )
    if (switchToKeyword || switchToLocal) {
      expect(initial.active.vectorBinding).toMatchObject({ state: switchToKeyword ? 'available' : 'vector_unavailable' })
      expect(initial.textRecipe.retainedId).toBe(initial.textRecipe.selectedId)
      const beforeSwitch = actual(
        await page.evaluate((input) => window.jiwei.knowledgeHealth.previewChange(input), {
          draftId: draft.draftId,
          expectedEditSequence: draft.editSequence
        })
      )
      expect(beforeSwitch.projectionChanges.state).toBe(switchToKeyword ? 'ready' : 'keyword_only')
      await chooseEmbeddingMode(switchToKeyword ? 'off' : 'local')
      if (switchToLocal) await page.evaluate(() => window.jiwei.embedding.installLocal())
      await expect
        .poll(() => page.evaluate(() => window.jiwei.embedding.status()), { timeout: 30_000 })
        .toMatchObject(switchToKeyword ? { mode: 'off', state: 'unconfigured' } : { mode: 'local', state: 'ready' })
      const phase = switchToKeyword ? 'switched-to-keyword' : 'switched-to-local'
      await expect
        .poll(
          async () => {
            const { textRecipe, active } = await observe(phase)
            return { selectedProfile: textRecipe.selectedProfile, vectorState: active.vectorBinding.state, sequence: active.sequence }
          },
          { timeout: 60_000 }
        )
        .toEqual({
          selectedProfile: switchToKeyword ? null : expect.any(String),
          vectorState: 'available',
          sequence: initial.active.sequence + (switchToLocal ? 1 : 0)
        })
      const switched = observations[phase]
      expect(switched.active.revisionId).toBe(workspace.activeRevisionId)
      if (switchToKeyword) expect(switched.active).toEqual(initial.active)
      expect(switched.textRecipe.retainedId).toBe(initial.textRecipe.retainedId)
      expect(switched.textRecipe.selectedId).not.toBe(initial.textRecipe.selectedId)
      expect(await lookup(sourceId, 'T073_PRESSURE Pressure')).toContainEqual(
        expect.objectContaining({
          via: switchToKeyword ? 'keyword' : 'both',
          evidence: expect.objectContaining({ versionId: workspace.activeRevisionId })
        })
      )
      const stale = await page.evaluate((input) => window.jiwei.knowledgeHealth.confirmChange(input), {
        previewToken: beforeSwitch.previewToken,
        idempotencyKey: uuidv7()
      })
      expect(stale).toMatchObject({ ok: false, error: { code: 'STALE_PREVIEW' } })
      expect((await page.evaluate(() => window.jiwei.jobs.list())).filter(({ kind }) => kind === 'health.correction')).toEqual([])
      initial = switched
    }
    let correctionJob: string
    if (keywordCorrection) {
      const parsing = await openHealthTab(page, '解析与切片')
      await parsing.getByLabel('选择来源', { exact: true }).selectOption(JSON.stringify([vaultId, 'source', sourceId]))
      const editor = parsing.getByTestId('health-parsing-editor')
      await editor.getByRole('button', { name: '预览全部修改并重建', exact: true }).click()
      const preview = page.getByTestId('health-change-preview'),
        confirm = preview.getByRole('button', { name: '确认并构建候选', exact: true })
      await expect(confirm).toBeEnabled()
      await expect(preview).toContainText('本次只构建关键词索引')
      await confirm.click()
      await expect(editor.getByTestId('health-candidate-state')).toBeVisible()
      const jobs = (await page.evaluate(() => window.jiwei.jobs.list())).filter(({ kind }) => kind === 'health.correction')
      expect(jobs).toHaveLength(1)
      correctionJob = jobs[0].id
    } else {
      const change = actual(
          await page.evaluate((input) => window.jiwei.knowledgeHealth.previewChange(input), {
            draftId: draft.draftId,
            expectedEditSequence: draft.editSequence
          })
        ),
        correction = actual(
          await page.evaluate((input) => window.jiwei.knowledgeHealth.confirmChange(input), {
            previewToken: change.previewToken,
            idempotencyKey: uuidv7()
          })
        )
      correctionJob = correction.job.jobId
    }
    const completedCorrection = () =>
      page.evaluate((id) => window.jiwei.jobs.list().then((jobs) => jobs.find((job) => job.id === id)), correctionJob)
    await expect.poll(async () => (await completedCorrection())?.status ?? '', { timeout: 120_000 }).toMatch(/^(done|failed|canceled)$/)
    const correction = await completedCorrection()
    expect(correction?.status, correction?.error ?? '').toBe('done')
    const built = await observe('real-correction-candidate'),
      candidate = built.evaluation.candidates.find((item) => item.jobId === correctionJob)?.candidate
    if (!candidate) throw new Error('ACTUAL_CORRECTION_CANDIDATE_REQUIRED')
    expect(candidate.state).toBe('candidate_ready')
    expect(built.active).toEqual(initial.active)
    if (keywordCorrection) {
      await assertKeywordEdition(workspace.activeRevisionId, 'Calibration does not waive approval.')
      await page.getByTestId('settings-dialog').getByRole('button', { name: '关闭', exact: true }).click()
      const leave = page.getByTestId('health-leave-decision')
      if (await leave.isVisible()) await leave.getByRole('button', { name: '保留草稿并离开', exact: true }).click()
      await expect(page.getByTestId('settings-dialog')).toBeHidden()
    }
    if (issueResolutionNative) {
      if (!q8Original || !q8Feedback) throw new Error('NATIVE_Q8_ORDINARY_FEEDBACK_REQUIRED')
      await runNativeIssueResolution({
        directory,
        app,
        page,
        info,
        root,
        original,
        originalHash,
        question,
        controlQuestion,
        providerId,
        model: preset.model,
        originalChat: q8Original,
        feedback: q8Feedback,
        candidateManifestId: candidate.manifest.id,
        baselineManifestId: initial.active.manifestId,
        frozenInput: frozenInput!,
        preparation: q8Preparation!,
        record,
        onReadonlySourcePhase: (phase) => {
          phase.readerCohort = { ...readerCohort, mainEntry, modulePath: join(appOutput, 'main/healthReader.js') }
          readonlySourcePhase = phase
          record('source-writer-exited-before-foreign-launch-sidecar-baseline', phase.baseline)
        },
        observe,
        peerCounts: () => ({ generations: wires.length, judges: q8Judges }),
        restart: async (beforeLaunch) => {
          await beforeAppClose('before-native-restart-' + meters.length)
          await closeHealthApplication(app!)
          app = undefined
          await beforeLaunch?.()
          app = await launchRagApp(directory, '', launchOptions)
          await route()
          page = await app.firstWindow()
          page.on('pageerror', (error) => rendererErrors.push(error.message))
          await page.waitForSelector('nav')
          await navTo(page, /积微助手/)
          return { app, page }
        }
      })
      expect(failures).toEqual([])
      expect(rendererErrors).toEqual([])
      expect(createHash('sha256').update(readFileSync(file)).digest('hex')).toBe(originalHash)
      expect({ generations: wires.length, judges: q8Judges, requestsReceived }).toEqual({
        generations: 30,
        judges: 8,
        requestsReceived: 38
      })
      expect(backgroundDenied).toEqual([])
      frozenInput!.assertUnchanged()
      passed = true
    } else {
      const pressure = 'Pressure is 12 kPa.',
        start = original.indexOf(pressure),
        cases: DatasetCaseDraft[] = [
          {
            id: uuidv7(),
            question: 'T073_PRESSURE Pressure?',
            scenario: 'publication-coordinate',
            format: 'text',
            scope: [root],
            expectedAnswer: 'T073_GOLD_MUST_NOT_ENTER_CHAT: 12 kPa',
            requiresEvidence: true,
            pendingEvidence: [],
            mustPass: true,
            authorRef: null,
            annotationStatus: 'machine_suggested',
            expectedEvidence: [
              {
                id: uuidv7(),
                datasetSourceKey: 'physical-original',
                rootRef: root,
                originalHash,
                nativeSpans: [
                  { rootRef: root, originalHash, location: { kind: 'text', start, end: start + pressure.length, precision: 'exact' } }
                ],
                fact: pressure,
                fieldAssertions: [],
                requiredContext: [],
                equivalencePolicy: { version: 'strict-v1', acceptedExpressions: [] },
                humanOrigin: null
              }
            ],
            rubric: {
              version: 'publication-coordinate-v1',
              criteria: [
                {
                  id: uuidv7(),
                  description: 'Return the independent original pressure span; semantic judgment is not performed.',
                  required: true,
                  weight: 1
                }
              ]
            }
          }
        ],
        saved = actual(
          await page.evaluate((input) => window.jiwei.knowledgeHealth.saveDataset(input), {
            vaultId,
            name: 'T073 coordinate publication engineering fixture',
            expectedVersion: 0,
            cases
          })
        ),
        confirmed = actual(
          await page.evaluate((input) => window.jiwei.knowledgeHealth.confirmDataset(input), {
            vaultId,
            draftVersionId: saved.versionId,
            contentHash: saved.contentHash,
            confirmed: true as const,
            basis: 'Automated engineering confirmation protocol; not independent human quality acceptance.'
          })
        ),
        frozen = actual(
          await page.evaluate((input) => window.jiwei.knowledgeHealth.freezeDataset(input), {
            vaultId,
            draftVersionId: confirmed.versionId,
            contentHash: confirmed.contentHash
          })
        ),
        detail = actual(
          await page.evaluate((input) => window.jiwei.knowledgeHealth.datasetDetail(input), {
            vaultId,
            datasetId: frozen.datasetId,
            versionId: frozen.versionId,
            purpose: 'edit' as const,
            pageSize: 100
          })
        ),
        caseId = detail.cases.items[0].caseId,
        policy = actual(
          await page.evaluate((input) => window.jiwei.knowledgeHealth.saveGatePolicy(input), {
            vaultId,
            rules: {
              mandatoryChecks: [
                'integrity' as const,
                'authorization' as const,
                'coverage' as const,
                ...(keywordCorrection && !cloudAfterCorrection ? ['budget' as const] : [])
              ],
              mustPassCaseRules: [{ caseId, metric: 'evidence_recall', direction: 'at_least' as const, threshold: 1, minimumSamples: 2 }],
              scenarioThresholds: [
                {
                  scenario: 'publication-coordinate',
                  metric: 'evidence_recall',
                  definitionVersion: RETRIEVAL_EVALUATION_METRIC,
                  unit: 'ratio',
                  direction: 'at_least' as const,
                  threshold: 1,
                  minimumSamples: 2
                }
              ]
            }
          })
        ),
        previewRetrieval = (candidateManifestId: string, repetitions: number, maxCost = 0) =>
          page.evaluate((input) => window.jiwei.knowledgeHealth.previewRetrievalEvaluation(input), {
            vaultId,
            datasetVersionId: frozen.versionId,
            candidateManifestId,
            repetitions,
            budget: {
              maxTokens: repetitions * 2 * 65536,
              maxModelCalls: repetitions * 2 * 8,
              maxDurationMs: 120_000,
              maxCost,
              currency: 'USD' as const
            },
            gatePolicyVersion: policy.id
          }),
        readCompletedEvaluation = async (jobId: string, repetitions: number) => {
          await expect
            .poll(async () => (await page.evaluate(() => window.jiwei.jobs.list())).find((job) => job.id === jobId)?.status, {
              timeout: 120_000
            })
            .toBe('done')
          const status = actual(await page.evaluate((input) => window.jiwei.knowledgeHealth.workStatus(input), { vaultId, jobId }))
          if (!('kind' in status) || status.kind !== 'evaluate' || !status.evalRunId || !status.evalPlanId)
            throw new Error('ACTUAL_FROZEN_RETRIEVAL_RUN_REQUIRED')
          const report = actual(
            await page.evaluate((input) => window.jiwei.knowledgeHealth.evaluationDetail(input), {
              vaultId,
              evalRunId: status.evalRunId,
              pageSize: 100
            })
          )
          expect(report.plan).toMatchObject({
            evaluationMode: 'retrieval',
            resultKind: 'retrieval_only',
            repetitions,
            gatePolicyVersion: policy.id
          })
          expect(report.matrix?.frozenN).toBe(repetitions * 2)
          expect(report.metrics?.overall).toMatchObject({
            frozenN: repetitions * 2,
            validN: repetitions * 2,
            officialValue: 1,
            failedN: 0,
            unscoredN: 0
          })
          return { evalRunId: status.evalRunId, evalPlanId: status.evalPlanId }
        },
        run = async (repetitions: number) => {
          const preview = actual(await previewRetrieval(candidate.manifest.id, repetitions)),
            work = actual(
              await page.evaluate((input) => window.jiwei.knowledgeHealth.confirmWork(input), {
                previewToken: preview.previewToken,
                idempotencyKey: uuidv7()
              })
            )
          return readCompletedEvaluation(work.jobId, repetitions)
        }
      // The same immutable policy requires two samples. A real one-round plan
      // remains blocked; a new two-round plan never rewrites its old matrix.
      const insufficient = await run(1),
        center = await openHealthTab(page, '质量评测')
      await center.getByRole('radio', { name: '专业', exact: true }).click()
      await center.getByTestId('dataset-open').click()
      await center.locator('#dataset-version').selectOption(frozen.versionId)
      await center.getByTestId('gate-choose-index').click()
      await center.locator('#gate-source').selectOption(JSON.stringify([vaultId, 'source', sourceId]))
      await center.locator('#gate-manifest').selectOption(candidate.manifest.id)
      await center.locator('#gate-evaluation-run').selectOption(insufficient.evalRunId)
      await center.getByTestId('gate-check').click()
      const gateWorkspace = center.getByTestId('gate-workspace'),
        actions = center.getByTestId('gate-publication-actions')
      await expect(gateWorkspace.getByTestId('gate-decision').first()).toHaveAttribute('data-decision', 'blocked')
      await expect(gateWorkspace.getByTestId('gate-decision').first()).toContainText('SCENARIO_UNSCORED')
      await actions.getByTestId('gate-preview-publish').click()
      await expect(actions.getByTestId('gate-action-preview').getByTestId('gate-decision')).toHaveAttribute('data-decision', 'blocked')
      await expect(actions.getByTestId('gate-confirm')).toBeDisabled()
      const blocked = await observe('insufficient-samples-blocked'),
        firstPlan = blocked.evaluation.plans.find((plan) => plan.id === insufficient.evalPlanId)!,
        firstCells = blocked.evaluation.cells.filter((cell) => (cell as { plan_id: string }).plan_id === insufficient.evalPlanId)
      expect(blocked.active).toEqual(initial.active)
      expect(blocked.publications).toEqual(initial.publications)
      await actions.getByTestId('gate-action-preview').getByRole('button').last().click()
      const sufficient = await run(2)
      await gateWorkspace.locator('button').first().click()
      await expect(center.locator(`#gate-evaluation-run option[value="${sufficient.evalRunId}"]`)).toHaveCount(1)
      await center.locator('#gate-evaluation-run').selectOption(sufficient.evalRunId)
      await center.getByTestId('gate-check').click()
      await expect(gateWorkspace.getByTestId('gate-decision').first()).toHaveAttribute('data-decision', 'pass')
      if (keywordCorrection && !cloudAfterCorrection) {
        const observed = actual(
          await page.evaluate((input) => window.jiwei.knowledgeHealth.gate(input), {
            vaultId,
            candidateManifestId: candidate.manifest.id,
            evalRunId: sufficient.evalRunId,
            policyVersion: policy.id
          })
        )
        expect(observed.rules.find((rule) => rule.metric === 'budget')).toMatchObject({
          value: { state: 'known', value: 1 },
          verdict: 'pass'
        })
      }
      await actions.getByTestId('gate-preview-publish').click()
      await expect(actions.getByTestId('gate-action-preview').getByTestId('gate-decision')).toHaveAttribute('data-decision', 'pass')
      await expect(actions.getByTestId('gate-confirm')).toBeEnabled()
      expect((await observe('passing-preview-no-publication')).active).toEqual(initial.active)
      await actions.getByTestId('gate-confirm').click()
      await expect(actions.getByTestId('gate-publication-receipt')).toContainText(candidate.manifest.id)
      const published = await observe('published'),
        audit = published.publications.find((publication) => publication.reason === 'HEALTH_CANDIDATE_PUBLISHED')!
      expect(published.active).toMatchObject({
        manifestId: candidate.manifest.id,
        sequence: initial.active.sequence + 1,
        state: 'active'
      })
      expect(published.publications).toHaveLength(initial.publications.length + 1)
      expect(audit).toMatchObject({
        from_manifest_id: initial.active.manifestId,
        to_manifest_id: candidate.manifest.id,
        rollback_of: null,
        gate_run_id: expect.any(String),
        preview_id: expect.any(String),
        eval_run_id: sufficient.evalRunId,
        policy_id: policy.id,
        gate_decision: 'pass'
      })
      expect(published.evaluation.plans.find((plan) => plan.id === insufficient.evalPlanId)).toEqual(firstPlan)
      expect(published.evaluation.cells.filter((cell) => (cell as { plan_id: string }).plan_id === insufficient.evalPlanId)).toEqual(
        firstCells
      )
      const assertEdition = (state: PublicationState) => {
        if (keywordCorrection) {
          expect(state.physical).toBeNull()
          expect(state.vectors).toEqual([])
          expect(state.active.vectorBinding).toMatchObject({ state: 'vector_unavailable' })
        } else {
          expect(state.physical).toMatchObject({
            manifestId: candidate.manifest.id,
            revisionId: published.active.revisionId,
            vectorErrors: []
          })
          expect(state.physical!.readyProjectionIds.length).toBeGreaterThan(0)
          expect(
            state.vectors.every((entry) => entry.state === 'ready' && state.chunks.some((chunk) => chunk.id === entry.chunk_revision_id))
          ).toBe(true)
          expect(state.vectors.map((entry) => entry.projection_id).sort()).toEqual([...state.physical!.readyProjectionIds].sort())
        }
        expect(state.chunks.length).toBeGreaterThan(0)
        expect(state.chunks.every((chunk) => chunk.revision_id === published.active.revisionId && chunk.hashMatches)).toBe(true)
        expect(state.chunks.map((chunk) => chunk.text).join('\n')).toContain(
          correctsText ? correctedText : 'Calibration does not waive approval.'
        )
        expect(state.lexical.every((entry) => entry.state === 'ready' && entry.live_rowid !== null)).toBe(true)
        expect(state.lexical.map((entry) => entry.chunk_revision_id).sort()).toEqual(state.chunks.map((chunk) => chunk.id).sort())
      }
      assertEdition(published)
      if (keywordCorrection) await assertKeywordEdition(published.active.revisionId, correctedText)
      await page.keyboard.press('Escape')
      const chat = async (phase: string) => {
        const before = wires.length,
          answer = await askInApp(page, {
            providerId,
            model: preset.model,
            text: question,
            scope: { type: 'items', notes: [], sources: [sourceId] }
          })
        expect(answer.message.status).toBe('done')
        expect(answer.message.content).toContain('12 kPa')
        expect(wires.length - before).toBe(3)
        expect(wires.slice(before).map((wire) => wire.toolResults)).toEqual([0, 1, 2])
        const state = await observe(phase, answer.message.id)
        assertEdition(state)
        expect(state.traces).toHaveLength(1)
        const trace = state.traces[0]
        // A completed chat retains an explicitly partial observational trace.
        // Keep that collector contract separate from the actual done message and
        // require complete accepted wire evidence for each of its three sends.
        expect(trace).toMatchObject({ manifest_id: candidate.manifest.id, status: 'partial', availability: 'available' })
        expect(trace.payload).toMatchObject({ captureState: 'partial', reasonCodes: [] })
        expect(trace.payload?.retention.manifestId).toBe(candidate.manifest.id)
        expect(trace.payload?.bindings).toContainEqual(
          expect.objectContaining({
            rootRef: root,
            kind: 'durable_manifest',
            manifestId: candidate.manifest.id,
            revisionId: published.active.revisionId
          })
        )
        expect(trace.payload?.lexicalBinding).toEqual(state.active.lexicalBinding)
        expect(trace.payload?.vectorBinding).toEqual(state.active.vectorBinding)
        const embeddingCalls = trace.payload?.queryEmbeddingObservation?.physicalInvocationCount
        if (keywordCorrection) expect(embeddingCalls ?? 0).toBe(0)
        else expect(embeddingCalls).toBeGreaterThan(0)
        expect(trace.payload?.attempts).toHaveLength(3)
        expect(trace.payload!.attempts.at(-1)!.captureState).toBe('complete')
        expect(trace.payload!.attempts.at(-1)!.evidence.length).toBeGreaterThan(0)
        expect(
          trace.payload!.attempts.every(
            (attempt) =>
              attempt.manifestId === candidate.manifest.id && attempt.sendStatus === 'accepted' && attempt.matchState === 'verified'
          )
        ).toBe(true)
        expect(
          trace
            .payload!.attempts.flatMap((attempt) => attempt.evidence)
            .every((evidence) => evidence.versionId === published.active.revisionId)
        ).toBe(true)
        const view = actual(
          await page.evaluate((input) => window.jiwei.knowledgeHealth.runDetail(input), {
            vaultId,
            runId: trace.id,
            conversationId: answer.conversationId
          })
        )
        expect(view).toMatchObject({ state: 'available', inputBasis: 'index_manifest', retrievalCalls: 0, modelCalls: 0 })
        expect(view.lexicalBinding).toEqual(state.active.lexicalBinding)
        expect(view.vectorBinding).toEqual(state.active.vectorBinding)
        expect(
          view.stages.some((event) => event.stage === 'channel' && event.data.operation === 'lexical' && event.status === 'completed')
        ).toBe(true)
        expect(
          view.stages.some((event) => event.stage === 'channel' && event.data.operation === 'knn' && event.status === 'completed')
        ).toBe(!keywordCorrection)
        expect(wires.length - before).toBe(3)
        return { conversationId: answer.conversationId, messageId: answer.message.id, traceId: trace.id }
      }
      const firstChat = await chat('ordinary-chat-on-published-version')
      await closeHealthApplication(app)
      app = undefined
      app = await launchRagApp(directory, '', launchOptions)
      await route()
      page = await app.firstWindow()
      page.on('pageerror', (error) => rendererErrors.push(error.message))
      await page.waitForSelector('nav')
      await navTo(page, /积微助手/)
      const restarted = await observe('restarted', firstChat.messageId)
      expect(restarted.active).toEqual(published.active)
      expect(restarted.publications).toEqual(published.publications)
      expect(restarted.evaluation.matrixRowsHash).toBe(published.evaluation.matrixRowsHash)
      expect(restarted.evaluation.results).toEqual(published.evaluation.results)
      expect(restarted.traces[0]?.manifest_id).toBe(candidate.manifest.id)
      expect(
        (await page.evaluate((id) => window.jiwei.chat.messages(id), firstChat.conversationId)).find(
          (message) => message.id === firstChat.messageId
        )?.status
      ).toBe('done')
      await chat('ordinary-chat-after-restart')
      if (keywordCorrection) {
        const historicalCitations = async () =>
          actual(
            await page.evaluate((input) => window.jiwei.knowledgeHealth.answerEvidence(input), { vaultId, messageId: firstChat.messageId })
          ).citations.filter(
            ({ state, snapshot }) => state === 'available' && snapshot?.selected?.versionId === published.active.revisionId
          )
        const beforeRollback = await historicalCitations()
        expect(beforeRollback.length).toBeGreaterThan(0)
        const rollback = await rollbackRealQualityPublication(page, {
          root,
          baselineManifestId: initial.active.manifestId,
          expectedActive: { manifestId: published.active.manifestId, sequence: published.active.sequence }
        })
        expect(rollback.state).toBe('rolled_back')
        const restored = await observe('keyword-index-restored', firstChat.messageId)
        expect(restored.active).toEqual({ ...initial.active, sequence: published.active.sequence + 1 })
        expect(restored.publications.at(-1)).toMatchObject({ from_manifest_id: candidate.manifest.id, rollback_of: audit.id })
        expect(await historicalCitations()).toEqual(beforeRollback)
        await assertKeywordEdition(workspace.activeRevisionId, 'Calibration does not waive approval.')
        if (switchToKeyword) {
          const restoredCorrection = await rollbackRealQualityPublication(page, {
            root,
            baselineManifestId: published.active.manifestId,
            expectedActive: { manifestId: restored.active.manifestId, sequence: restored.active.sequence }
          })
          expect(restoredCorrection.state).toBe('rolled_back')
          const keywordHuman = await observe('keyword-human-revision-restored')
          expect(keywordHuman.active.revisionId).toBe(published.active.revisionId)
          if (cloudAfterCorrection) {
            const address = new URL(cloudAfterCorrection)
            expect(address.href).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/u)
            const model = process.env.JIWEI_TEST_CLOUD_EMBEDDING_MODEL
            if (!model) throw new Error('EMBEDDING_TEST_MODEL_REQUIRED')
            await app!.evaluate(({ session, net }, baseUrl) => {
              const protocol = session.defaultSession.protocol
              const allowed = new Set([baseUrl + '/embeddings', new URL('/tokenize', baseUrl).href])
              protocol.unhandle('http')
              const meter = { requests: 0, draftMarkerRequests: 0 }
              Object.assign(globalThis, { cloudEmbeddingMeter: meter })
              protocol.handle('http', async (request) => {
                if (request.method !== 'POST' || !allowed.has(request.url)) return new Response(null, { status: 403 })
                meter.requests++
                const bytes = await request.arrayBuffer()
                if (Buffer.from(bytes).includes('CLOUD-DRAFT-PRIVATE-MARKER')) meter.draftMarkerRequests++
                return net.fetch(request.url, {
                  method: 'POST',
                  headers: request.headers,
                  body: bytes,
                  redirect: 'error',
                  bypassCustomProtocolHandlers: true
                })
              })
            }, address.href)
            await page.evaluate(
              async ({ baseUrl, model }) => {
                const provider = await window.jiwei.providers.save({
                  kind: 'custom',
                  name: 'Isolated embedding service',
                  baseUrl,
                  models: [model],
                  enabled: true
                })
                const { ai } = await window.jiwei.settings.get()
                await window.jiwei.settings.set({ ai: { ...ai, embedding: { mode: 'cloud', providerId: provider.id, model } } })
                await window.jiwei.embedding.reindex()
              },
              { baseUrl: address.href, model }
            )
          } else {
            await chooseEmbeddingMode('local')
          }
          const vectorPhase = cloudAfterCorrection ? 'cloud-vectors-on-human-revision' : 'local-vectors-on-human-revision'
          await expect
            .poll(async () => (await observe(vectorPhase)).active, { timeout: 60_000 })
            .toMatchObject({
              revisionId: published.active.revisionId,
              sequence: keywordHuman.active.sequence + 1,
              vectorBinding: { state: 'available' }
            })
          const vectorHuman = observations[vectorPhase]
          expect(vectorHuman.chunks).toEqual(published.chunks)
          expect(vectorHuman.publications.at(-1)?.reason).toBe('EMBEDDING_SPACE_SWITCH')
          expect(await lookup(sourceId, 'T073_PRESSURE Pressure')).toContainEqual(
            expect.objectContaining({
              via: 'both',
              text: expect.stringContaining(correctedText),
              evidence: expect.objectContaining({ versionId: published.active.revisionId })
            })
          )
          expect(await historicalCitations()).toEqual(beforeRollback)
          if (cloudAfterCorrection) {
            const retained = actual(
              await page.evaluate((input) => window.jiwei.knowledgeHealth.unitMap(input), {
                ref: root,
                revisionId: published.active.revisionId,
                pageSize: 100
              })
            )
            const span = retained.texts.find(({ text }) => text.includes(correctedText))?.span
            if (!span?.textRange) throw new Error('ACTUAL_CLOUD_CORRECTION_ANCHOR_REQUIRED')
            const saved = actual(
              await page.evaluate((input) => window.jiwei.knowledgeHealth.saveDraft(input), {
                ref: root,
                baseRevisionId: published.active.revisionId,
                expectedEditSequence: 0,
                patches: [
                  {
                    type: 'text_correct' as const,
                    operationId: uuidv7(),
                    baseRevisionId: published.active.revisionId,
                    anchor: span,
                    beforeHash: span.textRange.rangeHash,
                    targetSpan: span,
                    replacementText: correctedText + ' CLOUD-DRAFT-PRIVATE-MARKER',
                    reason: 'HUMAN_CORRECTION'
                  }
                ]
              })
            )
            const preview = actual(
              await page.evaluate((input) => window.jiwei.knowledgeHealth.previewChange(input), {
                draftId: saved.draftId,
                expectedEditSequence: saved.editSequence
              })
            )
            const meter = () =>
                app!.evaluate(
                  () =>
                    (globalThis as typeof globalThis & { cloudEmbeddingMeter: { requests: number; draftMarkerRequests: number } })
                      .cloudEmbeddingMeter
                ),
              sends = async () => (await meter()).draftMarkerRequests
            expect(await sends()).toBe(0)
            expect(preview.projectionChanges).toMatchObject({ state: 'pending_cloud' })
            expect((await observe('cloud-draft-prepared')).active).toEqual(vectorHuman.active)
            const existingJobs = new Set((await page.evaluate(() => window.jiwei.jobs.list())).map(({ id }) => id))
            const parsing = await openHealthTab(page, '解析与切片')
            await parsing.getByLabel('选择来源', { exact: true }).selectOption(JSON.stringify([vaultId, 'source', sourceId]))
            await parsing.getByTestId('health-parsing-editor').getByRole('button', { name: '预览全部修改并重建', exact: true }).click()
            const dialog = page.getByTestId('health-change-preview')
            const confirm = dialog.getByRole('button', { name: '确认并构建候选', exact: true })
            await expect(dialog).toContainText('确认后，已配置的云端向量服务')
            await expect(confirm).toBeEnabled()
            expect(await sends()).toBe(0)
            await confirm.click()
            const nextJob = async () =>
              (await page.evaluate(() => window.jiwei.jobs.list())).find(
                ({ id, kind }) => kind === 'health.correction' && !existingJobs.has(id)
              )
            await expect.poll(async () => (await nextJob())?.status ?? '', { timeout: 60_000 }).toMatch(/^(done|failed|canceled)$/)
            const job = await nextJob()
            expect(job?.status, job?.error ?? '').toBe('done')
            expect(await sends()).toBeGreaterThan(0)
            const cloudDraft = await observe('cloud-draft-candidate-ready')
            expect(cloudDraft.active).toEqual(vectorHuman.active)
            const cloudCandidate = cloudDraft.evaluation.candidates.find(({ jobId }) => jobId === job?.id)?.candidate
            if (cloudCandidate?.state !== 'candidate_ready') throw new Error('ACTUAL_CLOUD_CORRECTION_CANDIDATE_REQUIRED')
            const beforeEvaluation = await meter()
            expect(await previewRetrieval(cloudCandidate.manifest.id, 2)).toMatchObject({
              ok: false,
              error: { code: 'BUDGET_UNVERIFIABLE' }
            })
            expect(await meter()).toEqual(beforeEvaluation)
            const cloudEvaluationBlocked = await observe('cloud-draft-evaluation-budget-unverified')
            expect(cloudEvaluationBlocked.active).toEqual(vectorHuman.active)
            expect(cloudEvaluationBlocked.publications).toEqual(cloudDraft.publications)
            expect(await historicalCitations()).toEqual(beforeRollback)

            // The fixture registered the provider over IPC. Reload the renderer
            // to hydrate Settings from the stored provider and embedding selection.
            await page.reload()
            await page.waitForSelector('nav')
            await navTo(page, /积微助手/)
            expect(await historicalCitations()).toEqual(beforeRollback)
            const settings = page.getByTestId('settings-dialog')
            if (!(await settings.isVisible())) await page.getByTestId('nav-rail').getByRole('button', { name: /^设置/ }).click()
            const aiSettings = settings.locator('nav').getByRole('tab', { name: 'AI 模型', exact: true })
            await aiSettings.click()
            await expect(aiSettings).toHaveAttribute('aria-selected', 'true')
            const provider = settings.getByRole('button', { name: /Isolated embedding service/u })
            const embeddingRow = settings.locator(`[data-model="${process.env.JIWEI_TEST_CLOUD_EMBEDDING_MODEL}"]`)
            if (!(await embeddingRow.isVisible())) await provider.click()
            await embeddingRow.getByTestId('price-chip').click()
            const priceEditor = page.getByTestId('price-editor')
            await priceEditor.getByRole('button', { name: '标价币种', exact: true }).click()
            await page.getByRole('option', { name: /\bUSD\b/u }).click()
            await priceEditor.getByRole('textbox', { name: '输入', exact: true }).fill('0.125')
            await priceEditor.getByRole('textbox', { name: '输出', exact: true }).fill('0')
            await priceEditor.getByRole('textbox', { name: '每次远端分词费用上限', exact: true }).fill('0.0002')
            await priceEditor.getByRole('button', { name: '保存', exact: true }).click()
            await expect
              .poll(() =>
                page.evaluate(async () => {
                  const { ai } = await window.jiwei.settings.get()
                  const provider = (await window.jiwei.providers.list()).find(({ id }) => id === ai.embedding.providerId)
                  return ai.embedding.model && provider?.modelCaps[ai.embedding.model]?.price
                })
              )
              .toEqual({ currency: 'USD', input: 0.125, output: 0, embeddingTokenizer: 0.0002 })
            const priced = await meter()
            expect(await previewRetrieval(cloudCandidate.manifest.id, 2)).toMatchObject({ ok: false, error: { code: 'RESOURCE_LIMIT' } })
            const staleQuote = actual(await previewRetrieval(cloudCandidate.manifest.id, 2, 0.1))
            await page.evaluate(async () => {
              const { ai } = await window.jiwei.settings.get()
              const provider = (await window.jiwei.providers.list()).find(({ id }) => id === ai.embedding.providerId)
              const model = ai.embedding.model
              const price = model && provider?.modelCaps[model]?.price
              if (!provider || !model || !price) throw new Error('ACCEPTED_EMBEDDING_PRICE_REQUIRED')
              await window.jiwei.providers.save({
                id: provider.id,
                kind: provider.kind,
                modelCaps: { ...provider.modelCaps, [model]: { ...provider.modelCaps[model], price: { ...price, input: 0.126 } } }
              })
            })
            const plansBeforeRequote = cloudEvaluationBlocked.evaluation.plans
            expect(
              await page.evaluate((input) => window.jiwei.knowledgeHealth.confirmWork(input), {
                previewToken: staleQuote.previewToken,
                idempotencyKey: uuidv7()
              })
            ).toMatchObject({ ok: false, error: { code: 'STALE_PREVIEW' } })
            expect((await observe('cloud-repriced-evaluation-stale')).evaluation.plans).toEqual(plansBeforeRequote)
            expect(await meter()).toEqual(priced)
            const cloudCenter = await openRealQualityHealthTab(page, '质量评测')
            const advanced = cloudCenter.getByRole('radio', { name: '专业', exact: true })
            if (!(await advanced.isChecked())) await advanced.click()
            if (!(await cloudCenter.getByTestId('dataset-editor').isVisible())) await cloudCenter.getByTestId('dataset-open').click()
            await cloudCenter.locator('#dataset-version').selectOption(frozen.versionId)
            if (!(await cloudCenter.getByTestId('gate-source-chooser').isVisible()))
              await cloudCenter.getByTestId('gate-choose-index').click()
            await selectRealQualityUiOption(page, cloudCenter.locator('#gate-source'), JSON.stringify([vaultId, 'source', sourceId]), {
              step: 'cloud-evaluation-source',
              timeoutMs: 25_000
            })
            await selectRealQualityUiOption(page, cloudCenter.locator('#gate-manifest'), cloudCandidate.manifest.id, {
              step: 'cloud-evaluation-manifest',
              timeoutMs: 25_000,
              ready: async () => !(await cloudCenter.getByTestId('gate-source-chooser').isVisible())
            })
            const runPanel = cloudCenter.getByTestId('evaluation-run-panel')
            await runPanel.getByTestId('evaluation-run-mode').selectOption('retrieval')
            await runPanel.locator('#evaluation-repetitions').fill('2')
            const budgetLabel = '整个运行的预算上限（含独立评分）'
            for (const [label, value] of [
              ['最多 token', '262144'],
              ['最多模型调用', '32'],
              ['最长时间（秒）', '120'],
              ['最高费用（USD）', '0.1']
            ])
              await runPanel.getByRole('spinbutton', { name: `${budgetLabel} · ${label}`, exact: true }).fill(value)
            await runPanel.getByTestId('evaluation-run-preview').click()
            const quote = runPanel.getByTestId('evaluation-run-quote')
            await expect(quote).toContainText('确认后，评测题目将发送到所选索引的云端向量服务')
            await expect(quote.getByTestId('evaluation-preview-denominator')).toHaveText('4')
            const quoteUsd = Number((await quote.getByTestId('evaluation-preview-cost').innerText()).replace(' USD', ''))
            expect(quoteUsd).toBeGreaterThan(0)
            expect(quoteUsd).toBeLessThanOrEqual(0.1)
            expect(await meter()).toEqual(priced)
            const workBefore = new Set((await page.evaluate(() => window.jiwei.jobs.list())).map(({ id }) => id))
            await quote.getByTestId('evaluation-run-confirm').click()
            const currentJob = async () =>
              (await page.evaluate(() => window.jiwei.jobs.list())).find(
                ({ id, kind }) => kind === 'knowledge.evaluate' && !workBefore.has(id)
              )
            await expect.poll(async () => (await currentJob())?.id).toBeTruthy()
            const { evalRunId } = await readCompletedEvaluation((await currentJob())!.id, 2)
            const observedRequests = (await meter()).requests - priced.requests
            expect(observedRequests).toBeGreaterThanOrEqual(8)
            const reservations = actual(
              await page.evaluate((input) => window.jiwei.knowledgeHealth.readEvaluationCost(input), { vaultId, evalRunId })
            )
            expect(reservations).toMatchObject({
              reservedPhysicalCalls: { state: 'known', value: observedRequests },
              reservationUpperBoundUsd: { state: 'known', unit: 'USD' },
              actualModelUsd: { state: 'unknown' },
              reservationIsActualCost: false
            })
            expect(reservations.reservationUpperBoundUsd.value).toBeGreaterThanOrEqual(4 * 0.0002)
            expect(reservations.reservationUpperBoundUsd.value).toBeLessThanOrEqual(quoteUsd)
            cloudEvaluationBudget = { quoteUsd, observedRequests, reservations }
            expect((await observe('cloud-draft-evaluated')).active).toEqual(vectorHuman.active)

            const cloudPublish = await publishRealQualityCandidate(page, {
              root,
              candidateManifestId: cloudCandidate.manifest.id,
              evalRunId
            })
            expect(cloudPublish.state, JSON.stringify(cloudPublish.reasonCodes)).toBe('published')
            const cloudPublished = await observe('cloud-draft-published')
            expect(cloudPublished.active).toMatchObject({
              manifestId: cloudCandidate.manifest.id,
              sequence: vectorHuman.active.sequence + 1,
              vectorBinding: { state: 'available' }
            })
            const cloudAudit = cloudPublished.publications.at(-1)
            expect(cloudAudit).toMatchObject({
              from_manifest_id: vectorHuman.active.manifestId,
              to_manifest_id: cloudCandidate.manifest.id,
              eval_run_id: evalRunId,
              policy_id: policy.id,
              gate_decision: 'pass'
            })
            const pressureHits = () => lookup(sourceId, 'T073_PRESSURE Pressure')
            expect(await pressureHits()).toContainEqual(
              expect.objectContaining({
                via: 'both',
                text: expect.stringContaining('CLOUD-DRAFT-PRIVATE-MARKER'),
                evidence: expect.objectContaining({ versionId: cloudPublished.active.revisionId })
              })
            )
            expect(await historicalCitations()).toEqual(beforeRollback)

            const cloudRollback = await rollbackRealQualityPublication(page, {
              root,
              baselineManifestId: vectorHuman.active.manifestId,
              expectedActive: { manifestId: cloudCandidate.manifest.id, sequence: cloudPublished.active.sequence }
            })
            expect(cloudRollback.state).toBe('rolled_back')
            const cloudRestored = await observe('cloud-draft-rolled-back')
            expect(cloudRestored.active).toEqual({ ...vectorHuman.active, sequence: cloudPublished.active.sequence + 1 })
            expect(cloudRestored.publications.at(-1)).toMatchObject({
              from_manifest_id: cloudCandidate.manifest.id,
              rollback_of: cloudAudit?.id
            })
            const restoredHits = await pressureHits()
            expect(restoredHits).toContainEqual(
              expect.objectContaining({
                via: 'both',
                text: expect.stringContaining(correctedText),
                evidence: expect.objectContaining({ versionId: vectorHuman.active.revisionId })
              })
            )
            expect(restoredHits.some(({ text }) => text.includes('CLOUD-DRAFT-PRIVATE-MARKER'))).toBe(false)
            expect(await historicalCitations()).toEqual(beforeRollback)
            const target = { providerId, model: preset.model, effort: 'off' as const },
              perCell = { maxModelCalls: 12, maxTokens: 1_000_000, maxDurationMs: 100_000, maxCost: 1, currency: 'USD' as const },
              definition = actual(
                await page.evaluate((input) => window.jiwei.knowledgeHealth.configureEvaluationDefinition(input), {
                  vaultId,
                  judgeTarget: target,
                  generationBudget: perCell,
                  judgeBudget: { ...perCell, maxModelCalls: 1 }
                })
              ),
              answerPolicy = actual(
                await page.evaluate((input) => window.jiwei.knowledgeHealth.saveGatePolicy(input), {
                  vaultId,
                  basePolicyVersion: policy.id,
                  rules: {
                    mandatoryChecks: ['integrity' as const, 'authorization' as const, 'coverage' as const],
                    mustPassCaseRules: [
                      { caseId, metric: 'answer_quality', direction: 'at_least' as const, threshold: 1, minimumSamples: 1 }
                    ],
                    scenarioThresholds: []
                  }
                })
              ),
              beforeAnswer = await meter(),
              previewAnswer = actual(
                await page.evaluate((input) => window.jiwei.knowledgeHealth.previewConfiguredEvaluation(input), {
                  vaultId,
                  datasetVersionId: frozen.versionId,
                  candidateManifestId: cloudCandidate.manifest.id,
                  configurationId: definition.configurationId,
                  generationTarget: target,
                  repetitions: 1,
                  budget: { maxModelCalls: 26, maxTokens: 4_000_000, maxDurationMs: 400_000, maxCost: 5, currency: 'USD' as const },
                  gatePolicyVersion: answerPolicy.id
                })
              )
            expect(previewAnswer.evaluation?.sendsQueriesToCloudEmbedding).toBe(true)
            expect(previewAnswer.evaluation?.matrix.frozenN).toBe(2)
            expect(await meter()).toEqual(beforeAnswer)
            cloudAnswerActive = true
            try {
              const job = actual(
                await page.evaluate((input) => window.jiwei.knowledgeHealth.confirmWork(input), {
                  previewToken: previewAnswer.previewToken,
                  idempotencyKey: uuidv7()
                })
              )
              await expect
                .poll(async () => (await page.evaluate(() => window.jiwei.jobs.list())).find(({ id }) => id === job.jobId)?.status, {
                  timeout: 120_000
                })
                .toBe('done')
              const status = actual(
                await page.evaluate((input) => window.jiwei.knowledgeHealth.workStatus(input), { vaultId, jobId: job.jobId })
              )
              if (!('kind' in status) || status.kind !== 'evaluate' || !status.evalRunId)
                throw new Error('ACTUAL_CLOUD_ANSWER_RUN_REQUIRED')
              const reservations = actual(
                await page.evaluate((input) => window.jiwei.knowledgeHealth.readEvaluationCost(input), {
                  vaultId,
                  evalRunId: status.evalRunId
                })
              )
              const observedRequests = (await meter()).requests - beforeAnswer.requests
              expect(observedRequests).toBeGreaterThan(0)
              expect(cloudAnswerGenerations).toBe(2)
              expect(cloudAnswerJudges).toBe(2)
              expect(reservations.reservedPhysicalCalls).toMatchObject({
                state: 'known',
                value: observedRequests + cloudAnswerGenerations + cloudAnswerJudges
              })
              if (previewAnswer.cost.state !== 'known' || reservations.reservationUpperBoundUsd.state !== 'known')
                throw new Error('ACTUAL_CLOUD_ANSWER_RESERVATIONS_REQUIRED')
              expect(reservations.reservationUpperBoundUsd.value).toBeLessThanOrEqual(previewAnswer.cost.value)
              cloudAnswerBudget = { quoteUsd: previewAnswer.cost.value, observedRequests, reservations }
              expect((await observe('cloud-answer-evaluated')).active).toEqual(cloudRestored.active)
            } finally {
              cloudAnswerActive = false
            }
            await page.getByTestId('settings-dialog').getByRole('button', { name: '关闭', exact: true }).click()
            const leave = page.getByTestId('health-leave-decision')
            if (await leave.isVisible()) await leave.getByRole('button', { name: '保留草稿并离开', exact: true }).click()
            await expect(page.getByTestId('settings-dialog')).toBeHidden()
          }
        }
      }
      expect(wires).toHaveLength(6)
      expect(failures).toEqual([])
      expect(rendererErrors).toEqual([])
      expect(createHash('sha256').update(readFileSync(file)).digest('hex')).toBe(originalHash)
      passed = true
    }
  } catch (error) {
    failures.push(error instanceof Error ? error.message : 'PUBLICATION_NATIVE_PATH_FAILED')
    throw error
  } finally {
    if (app && issueResolutionNative) {
      try {
        await beforeAppClose('finally-before-close')
      } catch (error) {
        failures.push(error instanceof Error ? error.message : 'PUBLICATION_NATIVE_PRE_CLOSE_OBSERVER_FAILED')
        passed = false
      }
    }
    try {
      if (app) {
        await closeHealthApplication(app, !passed)
        closed = true
      }
    } catch (error) {
      closeFailure = error
      failures.push('PUBLICATION_NATIVE_APP_CLOSE_FAILED')
    }
    try {
      await new Promise<void>((done, reject) => server.close((error) => (error ? reject(error) : done())))
      peerClosed = true
    } catch (error) {
      closeFailure ??= error
      failures.push('PUBLICATION_NATIVE_PEER_CLOSE_FAILED')
    } finally {
      if (issueResolutionNative) {
        try {
          expect(
            Boolean(closed && peerClosed && ownedRoot && q8Original && latestLiveTerminal),
            'NATIVE_Q8_CLOSED_TERMINAL_PREREQUISITES_REQUIRED'
          ).toBe(true)
          if (readonlySourcePhase) {
            await expect
              .poll(() => readonlySourceProcessesExited([...ownedProcessPids, ...readonlySourcePhase!.ownerPids]), { timeout: 15_000 })
              .toBe(true)
            readonlySourceSidecarCleanup = cleanupReadonlySourceSidecars(readonlySourcePhase, {
              allAppsClosed: closed && peerClosed,
              additionalOwnedPids: [...ownedProcessPids]
            })
            record('owned-foreign-readonly-empty-sidecars-cleanup', readonlySourceSidecarCleanup)
          }
          closedTerminal = await inspectClosedFinalBuildTerminal(directory, ownedRoot!, q8Original!.message.id)
          record('after-app-and-peer-exit-closed-source-terminal', closedTerminal)
          expect(closedTerminal.state).toEqual(latestLiveTerminal)
          frozenInput!.assertUnchanged()
          expect(createHash('sha256').update(readFileSync(file)).digest('hex')).toBe(originalHash)
          expect(createHash('sha256').update(readFileSync(mainEntry)).digest('hex')).toBe(mainSha256)
          expect(fences.every(({ value }) => value.generations === 0 && value.judges === 0 && value.outboundSends === 0)).toBe(true)
          expect(meters.every(({ value }) => value.externalDenied === 0)).toBe(true)
          expect(
            readFileSync(auditFile, 'utf8')
              .split('\n')
              .filter(Boolean)
              .map((line) => JSON.parse(line) as { kind: string })
              .filter((row) => row.kind !== 'optional-capability')
          ).toEqual([])
          expect({ generations: wires.length, judges: q8Judges, requestsReceived }).toEqual({
            generations: 30,
            judges: 8,
            requestsReceived: 38
          })
          expect(backgroundDenied).toEqual([])
        } catch (error) {
          closeFailure ??= error
          failures.push(error instanceof Error ? error.message : 'PUBLICATION_NATIVE_CLOSED_TERMINAL_FAILED')
          passed = false
        }
      }
      const resultPath = join(directory, 'publication-native-result.json')
      const completed = passed && closed && peerClosed && !closeFailure && !failures.length
      writeFileSync(
        resultPath,
        JSON.stringify(
          {
            directory,
            passed: completed,
            finalStatus: completed ? 'NEEDS_REVIEW' : 'FAILED',
            appClosed: closed,
            peerClosed,
            mainHash: mainSha256,
            independentTemplate: frozenInput?.receipt,
            actualPublicRequests: frozenInput?.requestReceipts(),
            ownerCheckpoint: issueResolutionNative ? join(directory, 'q8-public-owner-checkpoint.json') : null,
            physicalModelSends: { generations: wires.length, judges: q8Judges, requestsReceived },
            receivedRequestBytes: issueResolutionNative ? peerRequestDirectory : null,
            network: meters,
            earlyNetworkFences: fences,
            modelAuditFile: issueResolutionNative ? auditFile : null,
            modelAuditSha256: issueResolutionNative ? createHash('sha256').update(readFileSync(auditFile)).digest('hex') : null,
            localEmbeddingMeasurement:
              'pre-Main-global-fetch-attempts-forwards-success-responses; inputs known only for string init.body; tokens unknown; no protocol double-count',
            latestLiveTerminal,
            closedTerminal,
            readonlySourceSidecarCleanup,
            observations,
            cloudEvaluationBudget,
            cloudAnswerBudget,
            wires,
            backgroundDenied,
            failures,
            rendererErrors,
            realProviderCalled: false,
            humanQualityAccepted: false,
            evidenceKind: issueResolutionNative
              ? 'controlled-loopback-compiled-main-issue-resolution-engineering'
              : 'controlled-loopback-native-publication-engineering',
            humanQ3Reviewed: '0/28',
            issueResolutionJudges: q8Judges
          },
          null,
          2
        ),
        { mode: 0o600 }
      )
      if (info.project.metadata.cleanPublicationWorkspace === true && correctionMode === '1' && !explicitOutput) {
        await info.attach('publication-native-result', { path: resultPath, contentType: 'application/json' })
        if (completed) rmSync(directory, { recursive: true })
      }
    }
  }
  expect(closeFailure).toBeUndefined()
})
