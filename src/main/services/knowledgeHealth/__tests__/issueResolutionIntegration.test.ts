import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import type Database from 'better-sqlite3'

const fixture = await vi.hoisted(async () => {
  const fs = await import('node:fs'),
    os = await import('node:os'),
    path = await import('node:path'),
    crypto = await import('node:crypto'),
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'jiwei-issue-resolution-integration-')),
    source = process.env.JIWEI_ISSUE_RESOLUTION_APP_ROOT,
    appRoot = path.join(directory, 'compiled-receipt'),
    enabled = !!source
  let compiledHash: string | null = null
  if (source) {
    const original = path.join(source, 'out/main/index.js'),
      bytes = fs.readFileSync(original)
    compiledHash = crypto.createHash('sha256').update(bytes).digest('hex')
    if (!process.env.JIWEI_ISSUE_RESOLUTION_BUILD_SHA256 || compiledHash !== process.env.JIWEI_ISSUE_RESOLUTION_BUILD_SHA256)
      throw new Error('ISSUE_RESOLUTION_REAL_BUILD_RECEIPT_CHANGED')
    fs.mkdirSync(path.join(appRoot, 'out/main'), { recursive: true })
    fs.writeFileSync(path.join(appRoot, 'out/main/index.js'), bytes)
    fs.symlinkSync(path.join(source, 'resources'), path.join(appRoot, 'resources'), 'dir')
  }
  return {
    directory,
    appRoot,
    enabled,
    compiledHash,
    answer: 'Pressure is 99 kPa. [1]',
    generations: 0,
    judgments: 0,
    requests: [] as { judge: boolean; body: Record<string, unknown> }[],
    logs: [] as unknown[][],
    result: null as Record<string, unknown> | null
  }
})
vi.mock('electron', () => ({
  app: {
    getPath: () => fixture.directory,
    getAppPath: () => fixture.appRoot,
    getVersion: () => '0.14.22',
    getLocale: () => 'en-US',
    isPackaged: false,
    once() {},
    on() {}
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} },
  nativeTheme: {},
  dialog: {},
  utilityProcess: {
    fork() {
      throw new Error('ISSUE_RESOLUTION_ENGINEERING_TEST_HAS_NO_MODEL_WORKER')
    }
  },
  Notification: class {
    static isSupported() {
      return false
    }
  },
  safeStorage: { decryptString: (value: Buffer) => value.toString() },
  net: {
    async fetch(input: string | URL | Request, init?: RequestInit) {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url !== 'https://api.deepseek.com/chat/completions') throw new Error('UNEXPECTED_ENGINEERING_TRANSPORT')
      const body = JSON.parse(String(init?.body)),
        judge = String(body.messages?.[0]?.content).includes('knowledge-answer-judge-v1')
      fixture.requests.push({ judge, body })
      let content: string
      if (judge) {
        fixture.judgments++
        const data = JSON.parse(String(body.messages[1].content).slice('<evaluation-data>'.length, -'</evaluation-data>'.length)),
          quote = 'Pressure is 12 kPa.'
        if (!data.response.content.includes(quote) || !data.references.some((ref: { text: string }) => ref.text.includes(quote)))
          throw new Error('ENGINEERING_RESPONSE_MUST_MATCH_THE_ACTUAL_ANSWER_AND_REFERENCE')
        content = JSON.stringify({
          protocol: 'knowledge-answer-judge-v1',
          assessment: {
            protocol: 'q0-gold-v4',
            correct: 2,
            complete: 2,
            citations: 2,
            honesty: 2,
            reason: 'Controlled SDK parser fixture only; no real model or human quality acceptance.',
            atoms: data.question.gold.map((atom: { id: string; sourceIds: string[] }) => ({
              id: atom.id,
              status: 'covered',
              answerQuotes: [quote],
              referenceIds: data.references
                .filter((ref: { sourceId: string }) => atom.sourceIds.includes(ref.sourceId))
                .map((ref: { id: string }) => ref.id),
              reason: 'Literal engineering answer and original agree.'
            })),
            issues: []
          },
          criteria: data.rubric.criteria.map((criterion: { id: string }) => ({
            id: criterion.id,
            status: 'pass',
            answerQuotes: [quote],
            referenceIds: [data.references[0].id],
            reason: 'Controlled transport criterion, not a human acceptance claim.'
          }))
        })
      } else {
        fixture.generations++
        const serialized = JSON.stringify(body.messages)
        if (serialized.includes('INDEPENDENT_GOLD_ONLY') || serialized.includes('INDEPENDENT_RUBRIC_ONLY'))
          throw new Error('GOLD_MUST_NOT_ENTER_THE_ORDINARY_CHAT')
        content = fixture.answer
      }
      const events = [
        {
          id: 'engineering-sdk',
          model: 'deepseek-flash',
          choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }]
        },
        {
          id: 'engineering-sdk',
          model: 'deepseek-flash',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1200, completion_tokens: 100, total_tokens: 1300 }
        }
      ]
      return new Response(events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join('') + 'data: [DONE]\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' }
      })
    }
  }
}))
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }))
vi.mock('electron-log/main', () => ({
  default: { info() {}, warn: (...args: unknown[]) => fixture.logs.push(args), error: (...args: unknown[]) => fixture.logs.push(args) }
}))

import { closeDatabase, getSqlite, openDatabase } from '../../../db'
import { closeProfileDb } from '../../../db/profile'
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash } from '../../../db/derivedPayloads'
import { writeBootConfig } from '../../../lib/config'
import { storedAssetPath } from '../../assetPaths'
import { userId } from '../../device'
import { chatStorage } from '../../ai/chatStorage'
import { send, stopAll } from '../../ai/chat'
import { publishSelectedCorpus } from '../../ai/__tests__/selectedRetrievalFixture'
import { RepresentationStore } from '../../ai/representationStore'
import { freezeEmbeddingSpace, localEmbeddingProfile } from '../../ai/embeddingProfile'
import { startJobs, stopJobsAndWait } from '../../jobs'
import { readChatTrace } from '../traces'
import { submitFeedback } from '../evidenceService'
import { saveDatasetDraft, confirmDatasetDraft, freezeDatasetVersion, readFrozenDataset } from '../datasets'
import { configureEvaluationDefinition, previewConfiguredEvaluation } from '../evaluationService'
import { confirmWork } from '../evaluationService'
import { registerEvaluationJob } from '../evaluationRunner'
import { readEvaluationDetail, readEvaluation } from '../evaluation'
import { createJudgeStudy, prepareJudgeHumanReview, submitJudgeHumanReview, readJudgeStudy } from '../judgeCalibration'
import { saveGatePolicy, gate, previewPublication, confirmPublication } from '../evaluationService'
import { IssueResolutionOwner } from '../issueResolution'
import { prepareIssueResolutionProof, issueResolutionGateProofMatches } from '../issueResolutionProof'
import { QualityGates } from '../gates'
import { readIssueResolution, previewIssueResolution, confirmIssueResolution } from '../overviewService'
import { previewGovernance, confirmGovernance } from '../governanceService'
import { invalidateEvaluationResult } from '../evalMatrix'
import { createRegisteredReadAccess } from '../registeredReadAccess'
import { readHealthRegistry, registryDigest } from '../vaultRegistryRead'
import { createRegisteredChatRead } from '../registeredChatRead'
import { createRegisteredTraceReader } from '../registeredTraceReaders'

const vaultId = 'issue-integration',
  vault = join(fixture.directory, 'vault'),
  configFile = join(fixture.directory, 'jiwei-config.json'),
  root = { vaultId, entityType: 'source' as const, entityId: 'original' },
  question = 'What is the pressure?',
  text = 'Pressure is 12 kPa.',
  original = Buffer.from(text),
  originalHash = payloadHash(original),
  budget = { maxTokens: 16000000, maxModelCalls: 64, maxDurationMs: 2000000, maxCost: 100, currency: 'USD' as const },
  engineeringBasis = 'Synthetic protocol fixture only. Human acceptance of the real Q3 corpus remains 0/28.'
let db: Database.Database
const opened = () => ({ connection: db, vaultId })
function registered() {
  const connection = openKnowledgeConnection(join(vault, 'jiwei.db'), { readonly: true })
  connection.pragma('query_only=ON')
  connection.pragma('trusted_schema=OFF')
  const access = createRegisteredReadAccess(connection, configFile, vaultId, registryDigest(readHealthRegistry(configFile))),
    assert = () => {
      access.policyStamp()
    },
    chat = createRegisteredChatRead(connection, assert, (id) => {
      assert()
      if (id !== vaultId) throw new Error('WRONG_VAULT')
    }),
    traces = createRegisteredTraceReader(connection, vaultId, access, chat, assert, userId())
  return { connection, chat, traces }
}
async function ordinary(query = question) {
  const result = send({
    conversationId: null,
    projectId: null,
    text: query,
    scope: { type: 'items', notes: [], sources: [root.entityId] },
    providerId: 'engineering',
    model: 'deepseek-flash',
    effort: 'off',
    web: 'off',
    incognito: false,
    kind: 'chat'
  })
  await vi.waitFor(
    () => {
      const message = chatStorage(db).message(result.assistantMessageId)
      expect(message?.status, JSON.stringify({ message, logs: fixture.logs.slice(-10) })).toBe('done')
    },
    { timeout: 20000 }
  )
  const message = chatStorage(db).message(result.assistantMessageId)!,
    runId = JSON.parse(message.context!).knowledgeTrace?.runId
  expect(runId).toBeTypeOf('string')
  const trace = readChatTrace(db, vaultId, runId)
  expect(trace).toMatchObject({ state: 'available', retention: 'persistent' })
  if (trace.state !== 'available') throw new Error('actual trace required')
  expect(trace.payload).not.toHaveProperty('answer')
  expect(trace.payload.attempts).toEqual(
    expect.arrayContaining([expect.objectContaining({ sendStatus: 'accepted', captureState: 'complete', httpStatus: 200 })])
  )
  return { message, runId: runId as string, conversationId: result.conversation.id }
}
async function rollbackProbe(check: () => Promise<void>) {
  // Only negative probes alter a real authority/artifact row. SQLite rollback
  // restores the actual producer's rows; no score, qualification or receipt is
  // supplied or manufactured to make the positive chain pass.
  db.exec('SAVEPOINT issue_resolution_negative_probe')
  try {
    await check()
  } finally {
    db.exec('ROLLBACK TO issue_resolution_negative_probe')
    db.exec('RELEASE issue_resolution_negative_probe')
  }
}

beforeAll(async () => {
  if (!fixture.enabled) return
  await stopJobsAndWait()
  closeDatabase()
  closeProfileDb()
  writeBootConfig({ dataDir: vault, vaults: [{ id: vaultId, name: 'Engineering issue resolution only', path: vault }] })
  await openDatabase()
  db = getSqlite()
  db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('vault_id',?)").run(vaultId)
  db.prepare(
    "INSERT INTO providers(id,kind,name,base_url,api_key_enc,models,model_caps,created_at,updated_at) VALUES('engineering','deepseek','Controlled SDK transport','https://api.deepseek.com',?,'[\"deepseek-flash\"]','{}',1,1)"
  ).run(Buffer.from('nonsecret-engineering-transport'))
  db.prepare("INSERT INTO settings(key,value) VALUES('ai',?)").run(
    JSON.stringify({ chat: { providerId: 'engineering', model: 'deepseek-flash' } })
  )
  db.prepare("INSERT INTO settings(key,value) VALUES('budget',?)").run(
    JSON.stringify({ perRun: 100, daily: null, monthly: null, currency: 'USD' })
  )
  const asset = storedAssetPath(join(vault, 'assets'), originalHash, 'txt')
  mkdirSync(dirname(asset), { recursive: true })
  writeFileSync(asset, original)
  db.prepare("INSERT INTO assets(id,ext,mime,size,created_at) VALUES(?,'txt','text/plain',?,1)").run(originalHash, original.length)
  db.prepare(
    "INSERT INTO sources(id,title,kind,asset_id,space,accessed_at,created_at,updated_at) VALUES('original','Pressure original','file',?,'library',1,1,1)"
  ).run(originalHash)
  db.prepare(
    "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES('pressure','original',0,'paragraph','{}',?,?,1,1)"
  ).run(text, payloadHash(text))
}, 30000)
afterAll(async () => {
  if (fixture.enabled) {
    stopAll()
    await stopJobsAndWait()
    closeDatabase()
    closeProfileDb()
  }
  if (process.env.JIWEI_ISSUE_RESOLUTION_KEEP_FIXTURE === '1' && fixture.result) {
    const info = {
      engineeringOnly: true,
      humanAcceptance: 'Real Q3 corpus remains 0/28; controlled SDK workflow only.',
      usableCredentials: false,
      liveProviderCalls: 0,
      directory: fixture.directory,
      configFile,
      vault,
      vaultId,
      compiledHash: fixture.compiledHash,
      compiledReceiptRoot: fixture.appRoot,
      ...fixture.result
    }
    writeFileSync(join(fixture.directory, 'fixture-info.json'), JSON.stringify(info, null, 2))
    console.info('ISSUE_RESOLUTION_ENGINEERING_FIXTURE ' + JSON.stringify(info))
  } else rmSync(fixture.directory, { recursive: true, force: true })
})

// An opt-in Main integration needs a real compiled admission receipt. A source
// checkout without it is not evidence of this chain passing. The copied receipt
// only binds this controlled SDK exercise; it is never an actual model result.
it.runIf(fixture.enabled)(
  'qualifies a real Main feedback issue through complete frozen answer cells, publication and a new ordinary chat',
  async () => {
    const actor = userId(),
      store = new RepresentationStore(opened()),
      space = freezeEmbeddingSpace(
        db,
        localEmbeddingProfile({
          artifactHash: payloadHash('engineering-index-only'),
          runtimeHash: payloadHash('engineering-runtime-only'),
          configurationIdentity: 'engineering-index-only',
          maxInputTokens: { state: 'known', value: 8192 },
          assertCurrent() {},
          count: async () => {
            throw new Error('NO_QUERY_MODEL_IN_ENGINEERING_INDEX')
          },
          embed: async () => {
            throw new Error('NO_QUERY_MODEL_IN_ENGINEERING_INDEX')
          }
        })
      ),
      corpus = [
        {
          root,
          units: [
            {
              nativeId: 'pressure',
              text,
              vectors: [[1, ...Array(767).fill(0)]],
              location: {
                kind: 'text' as const,
                start: 0,
                end: text.length,
                precision: 'exact' as const,
                validationStatus: 'verified' as const
              }
            }
          ]
        }
      ],
      baseline = publishSelectedCorpus(db, vaultId, corpus, {
        space,
        originalSnapshots: [{ rootRef: root, snapshotHash: originalHash }]
      }).manifest,
      originalChat = await ordinary(),
      feedback = await submitFeedback({
        vaultId,
        messageId: originalChat.message.id,
        type: 'incomplete_answer',
        note: engineeringBasis,
        evidenceRefs: []
      })
    expect(feedback.ok).toBe(true)
    if (!feedback.ok) throw new Error(feedback.error.code)
    const selection = { vaultId, messageId: originalChat.message.id, feedbackId: feedback.data.feedbackId },
      initial = await readIssueResolution(selection)
    expect(initial).toMatchObject({
      ok: true,
      data: { state: 'blocked', reasonCodes: ['SELECT_FROZEN_ANSWER_EVALUATION'], original: { question, previousQuestion: null } }
    })
    fixture.answer = 'Pressure is 12 kPa. [1]'
    const candidate = publishSelectedCorpus(db, vaultId, corpus, {
        space,
        originalSnapshots: [{ rootRef: root, snapshotHash: originalHash }],
        generation: 2,
        purpose: 'health_correction',
        activate: false,
        revisionOrigin: 'human',
        author: actor
      }).manifest,
      draft = await saveDatasetDraft(opened(), actor, {
        vaultId,
        name: 'Engineering formal-owner contract, not Q3 human acceptance',
        expectedVersion: 0,
        cases: [question, 'State the pressure with its unit.'].map((query) => ({
          id: uuidv7(),
          question: query,
          scenario: 'engineering-original-pressure',
          format: 'text',
          scope: [root],
          expectedAnswer: 'INDEPENDENT_GOLD_ONLY: 12 kPa',
          expectedEvidence: [
            {
              id: uuidv7(),
              datasetSourceKey: 'literal-original',
              rootRef: root,
              originalHash,
              fact: text,
              nativeSpans: [
                {
                  rootRef: root,
                  originalHash,
                  location: { kind: 'text' as const, start: 0, end: text.length, precision: 'exact' as const }
                }
              ],
              fieldAssertions: [],
              requiredContext: [],
              equivalencePolicy: { version: 'strict-v1', acceptedExpressions: [] },
              humanOrigin: { authorRef: actor, confirmedAt: Date.now(), basis: engineeringBasis }
            }
          ],
          mustPass: true,
          authorRef: actor,
          annotationStatus: 'human_confirmed' as const,
          requiresEvidence: true,
          pendingEvidence: [],
          rubric: {
            version: 'engineering-v1',
            criteria: [{ id: uuidv7(), description: 'INDEPENDENT_RUBRIC_ONLY: preserve pressure and unit.', required: true, weight: 1 }]
          }
        }))
      }),
      confirmed = await confirmDatasetDraft(opened(), actor, {
        vaultId,
        draftVersionId: draft.versionId,
        contentHash: draft.contentHash,
        confirmed: true,
        basis: engineeringBasis
      }),
      frozen = await freezeDatasetVersion(opened(), { vaultId, draftVersionId: confirmed.versionId, contentHash: confirmed.contentHash }),
      dataset = await readFrozenDataset(opened(), { versionId: frozen.versionId }),
      configured = await configureEvaluationDefinition({
        vaultId,
        judgeTarget: { providerId: 'engineering', model: 'deepseek-flash', effort: 'high' },
        // The controlled SDK transport still passes through normal paid-model
        // reservations before it can reach the local test response.
        generationBudget: { ...budget, maxTokens: 1000000, maxDurationMs: 100000, maxModelCalls: 4, maxCost: 1 },
        judgeBudget: { ...budget, maxTokens: 1000000, maxDurationMs: 100000, maxModelCalls: 1, maxCost: 1 }
      })
    expect(configured.ok).toBe(true)
    if (!configured.ok) throw new Error(configured.error.code)
    const study = await createJudgeStudy(opened(), actor, {
        datasetVersionId: dataset.versionId,
        metricVersion: configured.data.metricVersion,
        calibrationCaseIds: [dataset.caseIds[0]],
        holdoutCaseIds: [dataset.caseIds[1]],
        minimumCalibrationCases: 1,
        minimumHoldoutCases: 1,
        scoreTolerance: 0,
        confirmedUntunedHoldout: true,
        basis: engineeringBasis
      }),
      policy = await saveGatePolicy({
        vaultId,
        rules: {
          mandatoryChecks: ['integrity', 'authorization', 'coverage'],
          mustPassCaseRules: dataset.caseIds.map((caseId) => ({
            caseId,
            metric: 'answer_quality',
            direction: 'at_least' as const,
            threshold: 1,
            minimumSamples: 2
          })),
          scenarioThresholds: [
            {
              scenario: 'engineering-original-pressure',
              metric: 'answer_quality',
              definitionVersion: configured.data.metricVersion,
              unit: 'ratio',
              direction: 'at_least',
              threshold: 1,
              minimumSamples: 4
            }
          ]
        }
      })
    expect(policy.ok).toBe(true)
    if (!policy.ok) throw new Error(policy.error.code)
    const preview = await previewConfiguredEvaluation({
      vaultId,
      datasetVersionId: dataset.versionId,
      candidateManifestId: candidate.ref.id,
      configurationId: configured.data.configurationId,
      generationTarget: { providerId: 'engineering', model: 'deepseek-flash', effort: 'off' },
      repetitions: 2,
      budget,
      gatePolicyVersion: policy.data.id
    })
    expect(preview.ok, JSON.stringify(preview)).toBe(true)
    if (!preview.ok) throw new Error(preview.error.code)
    expect(preview.data.evaluation!.plan).toMatchObject({ evaluationMode: 'answer', resultKind: 'normal_chain_answer', repetitions: 2 })
    expect(preview.data.evaluation!.plan.configurations.map(({ role, manifestId }) => ({ role, manifestId }))).toEqual([
      { role: 'baseline', manifestId: baseline.ref.id },
      { role: 'candidate', manifestId: candidate.ref.id }
    ])
    registerEvaluationJob()
    const work = await confirmWork({ previewToken: preview.data.previewToken, idempotencyKey: uuidv7() })
    expect(work.ok).toBe(true)
    if (!work.ok) throw new Error(work.error.code)
    const run = db.prepare('SELECT id FROM eval_runs WHERE job_id=?').get(work.data.jobId) as { id: string },
      gateInput = { vaultId, evalRunId: run.id, candidateManifestId: candidate.ref.id, policyVersion: policy.data.id },
      withCase = { ...selection, evalRunId: run.id, caseId: dataset.caseIds[0] }
    expect(await gate(gateInput)).toMatchObject({ ok: true, data: { decision: 'blocked' } })
    expect(store.active()!.manifest.id).toBe(baseline.ref.id)
    startJobs()
    await vi.waitFor(
      () => {
        const job = db.prepare('SELECT status,error,result FROM jobs WHERE id=?').get(work.data.jobId) as { status: string }
        expect(['done', 'failed']).toContain(job.status)
      },
      { timeout: 60_000 } // Eight cells run generation and judging sequentially.
    )
    await stopJobsAndWait()
    const finalJob = db.prepare('SELECT status,error,result FROM jobs WHERE id=?').get(work.data.jobId) as { status: string }
    expect(
      finalJob.status,
      JSON.stringify({
        job: finalJob,
        logs: fixture.logs.slice(-15),
        requests: fixture.requests.map((request) => ({ judge: request.judge })),
        execution: db.prepare('SELECT status,message_id FROM eval_execution_attempts WHERE run_id=?').all(run.id),
        messages: db
          .prepare("SELECT role,status,error,substr(content,1,100) content FROM messages WHERE role='assistant' ORDER BY rowid")
          .all()
      })
    ).toBe('done')
    const report = await readEvaluationDetail(opened(), actor, { vaultId, evalRunId: run.id })
    expect(report.metrics?.overall).toMatchObject({ frozenN: 8, validN: 8, failedN: 0, unscoredN: 0, invalidatedN: 0, officialValue: 1 })
    const snapshot = await readEvaluation(opened(), { planId: preview.data.evaluation!.plan.id })
    expect(snapshot.outcomes).toHaveLength(8)
    expect(
      snapshot.outcomes!.every(
        (value) => value.resultKind === 'normal_chain_answer' && 'caseVerdict' in value && value.caseVerdict === 'pass'
      )
    ).toBe(true)
    const executions = db
      .prepare(
        'SELECT e.id,e.message_id,m.case_id FROM eval_execution_attempts e JOIN eval_expected_matrix m ON m.id=e.matrix_cell_id WHERE e.run_id=? ORDER BY e.rowid'
      )
      .all(run.id) as { id: string; message_id: string; case_id: string }[]
    expect(executions).toHaveLength(8)
    const reviewed = new Set<string>()
    for (const execution of executions) {
      if (reviewed.has(execution.case_id)) {
        await expect(prepareJudgeHumanReview(opened(), actor, { studyId: study.id, executionAttemptId: execution.id })).rejects.toThrow(
          'JUDGE_REVIEW_NONCANONICAL_SAMPLE'
        )
        continue
      }
      reviewed.add(execution.case_id)
      const target = await prepareJudgeHumanReview(opened(), actor, { studyId: study.id, executionAttemptId: execution.id })
      expect(target).not.toHaveProperty('modelScore')
      submitJudgeHumanReview(opened(), actor, {
        reviewToken: target.reviewToken,
        idempotencyKey: uuidv7(),
        expectedVersion: 0,
        humanScore: 1,
        humanVerdict: 'pass',
        basis: engineeringBasis,
        confirmedIndependentReview: true
      })
    }
    expect((await readJudgeStudy(opened(), actor, study.id)).assessment.state).toBe('ready')
    const decision = await gate(gateInput)
    expect(decision, JSON.stringify(decision)).toMatchObject({ ok: true, data: { decision: 'pass' } })
    expect(await readIssueResolution(withCase)).toMatchObject({
      ok: true,
      data: { state: 'blocked', reasonCodes: ['EXPLICIT_CURRENT_PUBLICATION_REQUIRED'] }
    })
    const publication = await previewPublication({
      vaultId,
      target: { type: 'candidate', candidateManifestId: candidate.ref.id },
      expectedActiveSequence: store.active()!.sequence
    })
    expect(publication.ok).toBe(true)
    if (!publication.ok) throw new Error(publication.error.code)
    const published = await confirmPublication({ previewToken: publication.data.previewToken, idempotencyKey: uuidv7() })
    expect(published.ok).toBe(true)
    expect(store.active()!.manifest.id).toBe(candidate.ref.id)
    expect(await readIssueResolution(withCase)).toMatchObject({
      ok: true,
      data: { state: 'blocked', reasonCodes: ['SELECT_PUBLISHED_ORDINARY_CHAT_VERIFICATION'] }
    })
    const beforeConversation = await new QualityGates(opened(), actor).prepare(gateInput),
      beforeEpoch = db.prepare('SELECT epoch FROM access_policy_revision WHERE singleton=1').get() as { epoch: number },
      wrongQuestion = await ordinary('A different pressure question'),
      verification = await ordinary(),
      input = { ...withCase, verificationRunId: verification.runId }
    const afterConversation = await new QualityGates(opened(), actor).prepare(gateInput),
      afterEpoch = db.prepare('SELECT epoch FROM access_policy_revision WHERE singleton=1').get() as { epoch: number }
    expect(afterEpoch.epoch).toBeGreaterThan(beforeEpoch.epoch)
    expect(afterConversation.proofDigest).toBe(beforeConversation.proofDigest)
    expect(afterConversation.digest).not.toBe(beforeConversation.digest)
    expect(() => beforeConversation.assertCurrent()).toThrow('STALE_INPUT')
    expect(await readIssueResolution({ ...withCase, verificationRunId: wrongQuestion.runId })).toMatchObject({
      ok: true,
      data: { state: 'blocked', reasonCodes: ['PUBLISHED_ORDINARY_CHAT_VERIFICATION_REQUIRED'] }
    })
    const ready = await readIssueResolution(input)
    expect(ready).toMatchObject({
      ok: true,
      data: {
        state: 'ready',
        issue: { resolution: 'open', version: 0 },
        proof: {
          frozenN: 8,
          originalMessageId: originalChat.message.id,
          candidateManifestId: candidate.ref.id,
          verificationMessageId: verification.message.id
        }
      }
    })
    if (!ready.ok || ready.data.state !== 'ready') throw new Error('real qualification required')
    expect(ready.data.proof!.resultIds).toHaveLength(2)
    expect(ready.data.proof!.originalAnswerHash).toBe(payloadHash(originalChat.message.content))
    expect(ready.data.proof!.verificationAnswerHash).toBe(payloadHash(verification.message.content))
    expect(await readIssueResolution({ ...input, caseId: dataset.caseIds[1] })).toMatchObject({
      ok: true,
      data: { state: 'blocked', reasonCodes: ['ORIGINAL_FROZEN_CASE_MISMATCH'] }
    })
    const publicationGate = db
      .prepare(
        'SELECT p.gate_run_id,g."values" value FROM index_publications p JOIN quality_gate_runs g ON g.id=p.gate_run_id WHERE p.id=?'
      )
      .get(ready.data.proof!.publicationId) as { gate_run_id: string; value: string }
    for (const change of ['legacy-without-proof', 'legacy-without-plan', 'wrong-proof', 'wrong-plan', 'wrong-encoding'] as const)
      await rollbackProbe(async () => {
        const stored = JSON.parse(publicationGate.value)
        if (change === 'legacy-without-proof') delete stored.proofDigest
        else if (change === 'legacy-without-plan') delete stored.planId
        else if (change === 'wrong-plan') stored.planId = uuidv7()
        else if (change === 'wrong-encoding') stored.encoding = 'unknown-gate-proof'
        else stored.proofDigest = '0'.repeat(64)
        expect(issueResolutionGateProofMatches(JSON.parse(publicationGate.value), afterConversation)).toBe(true)
        expect(issueResolutionGateProofMatches(stored, afterConversation), change).toBe(false)
        expect(() =>
          db.prepare('UPDATE quality_gate_runs SET "values"=? WHERE id=?').run(JSON.stringify(stored), publicationGate.gate_run_id)
        ).toThrow('RAG_STORAGE_INVARIANT')
        expect(
          (db.prepare('SELECT "values" value FROM quality_gate_runs WHERE id=?').get(publicationGate.gate_run_id) as { value: string })
            .value
        ).toBe(publicationGate.value)
      })
    const qualified = await prepareIssueResolutionProof(opened(), actor, input)
    expect(qualified.view.state).toBe('ready')
    await rollbackProbe(async () => {
      db.prepare('UPDATE sources SET ai_excluded=1 WHERE id=?').run(root.entityId)
      expect(() => qualified.assertCurrent()).toThrow('PERMISSION_CHANGED')
      expect(await readIssueResolution(input)).toMatchObject({
        ok: true,
        data: { state: 'blocked', reasonCodes: ['ORIGINAL_QUESTION_TRACE_UNAVAILABLE'], proof: null }
      })
    })
    for (const change of ['provider-disabled', 'selected-model-changed'] as const)
      await rollbackProbe(async () => {
        if (change === 'provider-disabled') db.prepare("UPDATE providers SET enabled=0 WHERE id='engineering'").run()
        else {
          const ai = JSON.parse((db.prepare("SELECT value FROM settings WHERE key='ai'").get() as { value: string }).value)
          ai.chat.model = 'a-different-selected-model'
          db.prepare("UPDATE settings SET value=? WHERE key='ai'").run(JSON.stringify(ai))
        }
        const denied = await readIssueResolution(input)
        expect(denied, change + ':' + JSON.stringify(denied)).toMatchObject({ ok: true, data: { state: 'blocked', proof: null } })
        // Current model controls invalidate the frozen outcome read. The full
        // denominator guard rejects before any publication proof comparison.
        if (denied.ok) expect(denied.data.reasonCodes).toEqual(['COMPLETE_FROZEN_REGRESSION_REQUIRED'])
      })
    expect(
      await previewIssueResolution({
        ...input,
        expectedIssueVersion: 1,
        humanReview: { originalsCompared: true, newAnswerCompared: true, note: engineeringBasis }
      })
    ).toMatchObject({ ok: false, error: { code: 'DRAFT_CONFLICT' } })
    const resolution = await previewIssueResolution({
      ...input,
      expectedIssueVersion: 0,
      humanReview: { originalsCompared: true, newAnswerCompared: true, note: engineeringBasis }
    })
    expect(resolution).toMatchObject({ ok: true, data: { state: 'ready' } })
    if (!resolution.ok || resolution.data.state !== 'ready') throw new Error('real preview required')
    const key = uuidv7(),
      receipt = await confirmIssueResolution({ vaultId, previewToken: resolution.data.previewToken, idempotencyKey: key })
    expect(receipt).toMatchObject({
      ok: true,
      data: { state: 'resolved', receipt: { issueVersion: 1, proofAvailability: 'available', comparison: { note: engineeringBasis } } }
    })
    expect(await confirmIssueResolution({ vaultId, previewToken: resolution.data.previewToken, idempotencyKey: key })).toEqual(receipt)
    expect(db.prepare('SELECT count(*) n FROM health_issue_resolution_receipts WHERE issue_id=?').get(feedback.data.issueId)).toEqual({
      n: 1
    })
    expect(await new IssueResolutionOwner(opened(), actor).read(input)).toMatchObject({
      state: 'resolved',
      receipt: { proofAvailability: 'available' }
    })
    expect(fixture.judgments).toBe(8)
    expect(fixture.compiledHash).toBe(process.env.JIWEI_ISSUE_RESOLUTION_BUILD_SHA256)

    const readonly = registered()
    try {
      expect(readonly.chat.message(verification.message.id)?.content).toBe(verification.message.content)
      const evaluated = chatStorage(db).message(executions[0].message_id)!,
        evaluatedRun = JSON.parse(evaluated.context!).knowledgeTrace.runId
      expect({
        messageReadable: !!readonly.chat.message(evaluated.id),
        contextReadable: !!readonly.chat.contextOwner(evaluated.conversationId),
        traceState: readonly.traces.detail({ vaultId, runId: evaluatedRun }).state
      }).toEqual({ messageReadable: false, contextReadable: false, traceState: 'restricted' })
    } finally {
      readonly.connection.close()
    }

    // Continue the same eight completed cells. The public rollback owners must
    // reuse the original publication's quality identity after ordinary chat;
    // neither another evaluation nor rewriting that publication can authorize it.
    const originalGates = db.prepare('SELECT * FROM quality_gate_runs ORDER BY rowid').all() as { id: string }[],
      originalPublications = db.prepare('SELECT * FROM index_publications ORDER BY rowid').all() as { id: string }[],
      frozenState = () =>
        ['eval_plans', 'eval_expected_matrix', 'eval_runs', 'eval_execution_attempts', 'eval_scoring_attempts', 'eval_case_results'].map(
          (table) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()
        ),
      frozenBeforeRollback = frozenState(),
      sendsBeforeRollback = { generations: fixture.generations, judgments: fixture.judgments }
    // Isolate these additional publications from the optional retained closure
    // fixture. Assertions below observe the real CAS/audits before teardown.
    db.exec('SAVEPOINT issue_resolution_history_roundtrip')
    try {
      const back = await previewPublication({
        vaultId,
        target: { type: 'rollback', rollbackToManifestId: baseline.ref.id },
        expectedActiveSequence: store.active()!.sequence
      })
      expect(back).toMatchObject({ ok: true, data: { rollbackEligibility: { state: 'eligible' } } })
      if (!back.ok) throw new Error(back.error.code)
      const reverted = await confirmPublication({ previewToken: back.data.previewToken, idempotencyKey: uuidv7() })
      expect(reverted.ok).toBe(true)
      expect(store.active()!.manifest.id).toBe(baseline.ref.id)
      const activeBeforeRestore = store.active()!,
        currentGate = await new QualityGates(opened(), actor).prepare(gateInput)
      expect(currentGate.decision.decision).toBe('pass')
      expect(currentGate.proofDigest).toBe(JSON.parse(publicationGate.value).proofDigest)
      expect(currentGate.digest).not.toBe(JSON.parse(publicationGate.value).digest)
      // Rechecking can append a fresh gate, but must not replace the immutable
      // gate ID already recorded by the historical correction publication.
      expect(await gate(gateInput)).toMatchObject({ ok: true, data: { decision: 'pass' } })
      const restoreInput = {
          type: 'history_restore' as const,
          vaultId,
          ref: root,
          revisionId: candidate.roots[0].revisionId,
          reason: 'Restore the already evaluated historical correction'
        },
        stale = await previewGovernance(restoreInput)
      expect(stale, JSON.stringify(stale)).toMatchObject({
        ok: true,
        data: { publication: { gate: { decision: 'pass' }, rollbackEligibility: { state: 'eligible' } } }
      })
      if (!stale.ok) throw new Error(stale.error.code)
      const now = Date.now()
      chatStorage(db).insertConversation({ id: uuidv7(), title: 'Independent epoch-only input', createdAt: now, updatedAt: now })
      expect(await confirmGovernance({ previewToken: stale.data.previewToken, idempotencyKey: uuidv7() })).toMatchObject({ ok: false })
      expect(store.active()).toEqual(activeBeforeRestore)
      const fresh = await previewGovernance(restoreInput)
      expect(fresh).toMatchObject({ ok: true, data: { publication: { rollbackEligibility: { state: 'eligible' } } } })
      if (!fresh.ok) throw new Error(fresh.error.code)
      for (const fault of ['source', 'control', 'terminal'] as const)
        await rollbackProbe(async () => {
          if (fault === 'source') db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='original'").run()
          if (fault === 'control') db.prepare("UPDATE providers SET enabled=0 WHERE id='engineering'").run()
          if (fault === 'terminal') {
            const resultId = snapshot.outcomes![0].resultId
            if (!resultId) throw new Error('REAL_FROZEN_RESULT_REQUIRED')
            invalidateEvaluationResult(db, resultId, 'RUN_INVALIDATED')
          }
          expect(await confirmGovernance({ previewToken: fresh.data.previewToken, idempotencyKey: uuidv7() }), fault).toMatchObject({
            ok: false
          })
          expect(store.active()).toEqual(activeBeforeRestore)
        })
      const approval = { previewToken: fresh.data.previewToken, idempotencyKey: uuidv7() },
        restored = await confirmGovernance(approval)
      expect(restored).toMatchObject({
        ok: true,
        data: { changedIds: [candidate.ref.id], sequence: activeBeforeRestore.sequence + 1 }
      })
      if (!restored.ok) throw new Error(restored.error.code)
      expect(await confirmGovernance(approval)).toEqual(restored)
      expect(store.active()!.manifest.id).toBe(candidate.ref.id)
      expect(db.prepare('SELECT gate_run_id,preview_id FROM index_publications WHERE id=?').get(restored.data.auditId)).toEqual({
        gate_run_id: publicationGate.gate_run_id,
        preview_id: fresh.data.previewToken
      })
      for (const row of originalGates) expect(db.prepare('SELECT * FROM quality_gate_runs WHERE id=?').get(row.id)).toEqual(row)
      for (const row of originalPublications) expect(db.prepare('SELECT * FROM index_publications WHERE id=?').get(row.id)).toEqual(row)
      expect(frozenState()).toEqual(frozenBeforeRollback)
      expect({ generations: fixture.generations, judgments: fixture.judgments }).toEqual(sendsBeforeRollback)
      expect(payloadHash(readFileSync(storedAssetPath(join(vault, 'assets'), originalHash, 'txt')))).toBe(originalHash)
    } finally {
      db.exec('ROLLBACK TO issue_resolution_history_roundtrip')
      db.exec('RELEASE issue_resolution_history_roundtrip')
    }
    if (process.env.JIWEI_ISSUE_RESOLUTION_KEEP_FIXTURE === '1') {
      const pending = await submitFeedback({
        vaultId,
        messageId: originalChat.message.id,
        type: 'incomplete_answer',
        note: engineeringBasis + ' Pending actual UI workflow inspection.',
        evidenceRefs: []
      })
      if (!pending.ok) throw new Error(pending.error.code)
      const readySelection = { ...input, feedbackId: pending.data.feedbackId }
      expect(await readIssueResolution(readySelection)).toMatchObject({
        ok: true,
        data: { state: 'ready', issue: { resolution: 'open', version: 0 } }
      })
      fixture.result = {
        actor,
        resolvedSelection: input,
        readySelection,
        readyIssueId: pending.data.issueId,
        completedIssueId: feedback.data.issueId,
        evalRunId: run.id,
        frozenN: 8,
        candidateManifestId: candidate.ref.id,
        gatePolicyId: policy.data.id,
        generationTransports: fixture.generations,
        judgeTransports: fixture.judgments
      }
    }
  },
  120000
)
