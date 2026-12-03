import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
const fixture = await vi.hoisted(async () => {
  const fs = await import('node:fs'),
    os = await import('node:os'),
    path = await import('node:path'),
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jiwei-historical-human-review-')),
    entry = path.join(dir, 'out/main/index.js'),
    actual = path.resolve('out/main/index.js')
  fs.mkdirSync(path.dirname(entry), { recursive: true })
  if (fs.existsSync(actual)) fs.copyFileSync(actual, entry)
  else fs.writeFileSync(entry, '// Isolated ordinary-SDK unit build receipt; no actual engine or provider admission.\n')
  fs.symlinkSync(path.resolve('resources'), path.join(dir, 'resources'), 'dir')
  return { dir, sdkRequests: 0 }
})
vi.mock('electron', () => ({
  app: {
    getPath: () => fixture.dir,
    getAppPath: () => fixture.dir,
    getVersion: () => '0.14.22',
    getLocale: () => 'en-US',
    isPackaged: false,
    on() {},
    once() {},
    relaunch() {},
    exit() {}
  },
  dialog: {},
  ipcMain: { on() {}, handle() {} },
  BrowserWindow: { getAllWindows: () => [] },
  nativeTheme: {},
  Notification: class {
    static isSupported() {
      return false
    }
  },
  utilityProcess: {
    fork() {
      throw new Error('NO_MODEL_WORKER_EXPECTED')
    }
  },
  safeStorage: { decryptString: (value: Buffer) => value.toString() },
  net: {
    async fetch(input: string | URL | Request) {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url !== 'https://api.deepseek.com/chat/completions') throw new Error('UNEXPECTED_UNIT_TRANSPORT')
      fixture.sdkRequests++
      const events = [
        {
          id: 'unit-sdk-answer',
          model: 'deepseek-flash',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'ENGINEERING_PROTOCOL_REPLY [1]' }, finish_reason: null }]
        },
        {
          id: 'unit-sdk-answer',
          model: 'deepseek-flash',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1200, completion_tokens: 10, total_tokens: 1210 }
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
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))

import { assetsDir, closeDatabase, getSqlite, openDatabase } from '../../../db'
import { closeProfileDb } from '../../../db/profile'
import { payloadHash } from '../../../db/derivedPayloads'
import { writeBootConfig } from '../../../lib/config'
import { storedAssetPath } from '../../assetPaths'
import { captureCompiledWorkerBuild } from '../../../lib/workerBuild'
import { publishSelectedCorpus } from '../../ai/__tests__/selectedRetrievalFixture'
import { chatStorage } from '../../ai/chatStorage'
import { prepareEvaluationChat, stopAll } from '../../ai/chat'
import { captureEvaluationChatControl } from '../../ai/evaluationChatControl'
import { registerJobKind, startJobs, stopJobsAndWait } from '../../jobs'
import { claimEvaluationCell, evaluationDurableJobOwner, finishEvaluationChatCell } from '../evaluationExecution'
import { previewEvaluation, confirmEvaluationWork, registerEvaluationDefinition } from '../evaluation'
import { configureEvaluationDefinition } from '../evaluationDefinitions'
import { modelAnswerEvaluationDefinition } from '../judge'
import { createJudgeStudy } from '../judgeCalibration'
import { saveDatasetDraft, confirmDatasetDraft, freezeDatasetVersion, readFrozenDataset } from '../datasets'
import { userId } from '../../device'

const vault = join(fixture.dir, 'vault'),
  budget = { maxTokens: 1000000, maxModelCalls: 4, maxDurationMs: 100000, maxCost: 10, currency: 'USD' }
let stopDefinition = () => {}
beforeEach(async () => {
  await stopJobsAndWait()
  closeDatabase()
  closeProfileDb()
  writeBootConfig({ dataDir: vault, vaults: [{ id: 'vault', name: 'Historical human review fixture', path: vault }] })
  await openDatabase()
  const db = getSqlite()
  db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('vault_id','vault')").run()
  db.prepare(
    "INSERT INTO providers(id,kind,name,base_url,api_key_enc,models,model_caps,created_at,updated_at) VALUES('engineering','deepseek','Isolated SDK fixture','https://api.deepseek.com',?,'[\"deepseek-flash\"]','{}',1,1)"
  ).run(Buffer.from('nonsecret-unit-only-placeholder'))
  db.prepare("INSERT INTO settings(key,value) VALUES('ai',?)").run(
    JSON.stringify({ chat: { providerId: 'engineering', model: 'deepseek-flash' } })
  )
  db.prepare("INSERT INTO settings(key,value) VALUES('budget',?)").run(
    JSON.stringify({ perRun: 10, daily: null, monthly: null, currency: 'USD' })
  )
  fixture.sdkRequests = 0
})
afterEach(async () => {
  stopAll()
  await stopJobsAndWait()
  stopDefinition()
  closeDatabase()
  closeProfileDb()
  for (const name of readdirSync(fixture.dir))
    if (!['out', 'resources'].includes(name)) rmSync(join(fixture.dir, name), { recursive: true, force: true })
})
afterAll(() => rmSync(fixture.dir, { recursive: true, force: true }))

/** Produce historical state through the real migrated Main database, frozen
 * dataset/study, confirmed plan, job queue, SDK, ledger and completion owner.
 * No execution, job, trace or human-review authority is fabricated. */
async function completedHistoricalAnswer() {
  const db = getSqlite(),
    opened = { connection: db, vaultId: 'vault' },
    actor = userId(),
    sourceId = uuidv7(),
    blockId = uuidv7(),
    root = { vaultId: 'vault', entityType: 'source' as const, entityId: sourceId },
    text = 'Original pressure context. Pressure is 12 kPa.',
    original = Buffer.from(text),
    originalHash = payloadHash(original),
    originalFile = storedAssetPath(assetsDir(), originalHash, 'txt')
  mkdirSync(dirname(originalFile), { recursive: true })
  writeFileSync(originalFile, original)
  db.prepare('INSERT INTO assets(id,ext,mime,size,created_at) VALUES(?,?,?,?,1)').run(originalHash, 'txt', 'text/plain', original.length)
  db.prepare(
    "INSERT INTO sources(id,title,kind,asset_id,space,ai_excluded,accessed_at,created_at,updated_at) VALUES(?,?,'file',?,'library',0,1,1,1)"
  ).run(sourceId, 'Historical original', originalHash)
  db.prepare(
    "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES(?,?,0,'paragraph','{}',?,?,1,1)"
  ).run(blockId, sourceId, text, originalHash)
  const selected = publishSelectedCorpus(
      db,
      'vault',
      [
        {
          root,
          units: [
            {
              nativeId: blockId,
              text,
              location: { kind: 'text', start: 0, end: text.length, precision: 'exact', validationStatus: 'verified' }
            }
          ]
        }
      ],
      { originalSnapshots: [{ rootRef: root, snapshotHash: payloadHash(original) }] }
    ),
    definition = modelAnswerEvaluationDefinition({
      judgeTarget: { providerId: 'engineering', model: 'deepseek-flash', effort: 'high' },
      generationBudget: { ...budget, maxCost: 1 },
      perCellBudget: { ...budget, maxModelCalls: 1, maxCost: 0 }
    }),
    metricVersion = configureEvaluationDefinition(opened, actor, {
      vaultId: 'vault',
      judgeTarget: definition.judgeTarget,
      generationBudget: definition.generationBudget,
      judgeBudget: definition.perCellBudget
    }).metricVersion
  stopDefinition = registerEvaluationDefinition({ ...definition, metricVersion, resultKind: 'engineering_fixture' })
  const draft = await saveDatasetDraft(opened, actor, {
      vaultId: 'vault',
      name: 'SDK human basis lifetime',
      expectedVersion: 0,
      cases: [0, 1].map(() => ({
        id: uuidv7(),
        question: 'What is its pressure?',
        previousQuestion: 'Read the native pressure context.',
        scenario: 'engineering-human-review',
        format: 'text',
        scope: [root],
        expectedAnswer: 'Unverified engineering gold annotation.',
        expectedEvidence: [
          {
            id: uuidv7(),
            datasetSourceKey: 'historical-original',
            rootRef: root,
            originalHash,
            nativeSpans: [{ rootRef: root, originalHash, location: { kind: 'text', start: 0, end: [...text].length, precision: 'exact' } }],
            fact: '12 kPa',
            fieldAssertions: [],
            requiredContext: [],
            equivalencePolicy: { version: 'strict-v1', acceptedExpressions: [] },
            humanOrigin: null
          }
        ],
        mustPass: false,
        authorRef: null,
        annotationStatus: 'machine_suggested',
        requiresEvidence: true,
        pendingEvidence: [],
        rubric: { version: 'unit-v1', criteria: [{ id: uuidv7(), description: 'Engineering workflow only.', required: true, weight: 1 }] }
      }))
    }),
    confirmed = await confirmDatasetDraft(opened, actor, {
      vaultId: 'vault',
      draftVersionId: draft.versionId,
      contentHash: draft.contentHash,
      confirmed: true,
      basis: 'Engineering protocol only; no actual human quality acceptance.'
    }),
    frozen = await freezeDatasetVersion(opened, {
      vaultId: 'vault',
      draftVersionId: confirmed.versionId,
      contentHash: confirmed.contentHash
    }),
    dataset = await readFrozenDataset(opened, { versionId: frozen.versionId }),
    study = await createJudgeStudy(opened, actor, {
      datasetVersionId: dataset.versionId,
      metricVersion,
      calibrationCaseIds: [dataset.caseIds[0]],
      holdoutCaseIds: [dataset.caseIds[1]],
      minimumCalibrationCases: 1,
      minimumHoldoutCases: 1,
      scoreTolerance: 0,
      confirmedUntunedHoldout: true,
      basis: 'Engineering blind-review workflow; no calibrated quality claim.'
    }),
    gateId = uuidv7(),
    parserId = (
      db.prepare('SELECT parser_profile_id FROM representation_revisions WHERE id=?').get(selected.bundles[0].revision.id) as {
        parser_profile_id: string
      }
    ).parser_profile_id
  db.prepare(
    'INSERT INTO quality_gate_policies(id,policy_version,mandatory_checks,must_pass_case_rules,scenario_thresholds,sample_rules,created_at) VALUES(?,?,?,?,?,?,1)'
  ).run(
    gateId,
    'unit-v1',
    '["integrity","coverage"]',
    JSON.stringify([{ caseId: dataset.caseIds[0], metric: 'answer_quality', direction: 'at_least', threshold: 1, minimumSamples: 1 }]),
    '[]',
    '{}'
  )
  const preview = await previewEvaluation(
    opened,
    actor,
    {
      type: 'preview',
      datasetVersionId: dataset.versionId,
      baseManifestId: selected.manifest.ref.id,
      candidateManifestId: selected.manifest.ref.id,
      configurations: [
        {
          id: uuidv7(),
          manifestId: selected.manifest.ref.id,
          role: 'baseline',
          strategyHash: payloadHash('selected-corpus-fixture'),
          parserProfileId: parserId,
          parserBindings: [],
          modelProfileId: null,
          controlHash: 'a'.repeat(64),
          changedVariables: []
        }
      ],
      repetitions: 1,
      modelProfileId: null,
      modelTarget: { providerId: 'engineering', model: 'deepseek-flash', effort: 'off' },
      evaluationMode: 'answer',
      resultKind: 'engineering_fixture',
      metricVersion,
      judgePromptHash: definition.judgePromptHash,
      judgeParserHash: definition.judgeParserHash,
      gatePolicyVersion: gateId,
      budget: { ...budget, maxTokens: 4000000, maxModelCalls: 10, maxDurationMs: 400000 }
    },
    { executionPolicy: captureEvaluationChatControl({ referenceTime: 10 }).descriptor }
  )
  let failure: unknown,
    executionId = '',
    answerId = ''
  registerJobKind('knowledge.evaluate', {
    executionOwner: true,
    pausable: true,
    durableOwner: evaluationDurableJobOwner,
    maxAttempts: 1,
    title: () => 'Isolated normal SDK review workflow',
    async run(payload: { evalRunId: string }, context) {
      try {
        const cell = db.prepare('SELECT id FROM eval_expected_matrix WHERE plan_id=? ORDER BY id LIMIT 1').get(preview.plan.id) as {
            id: string
          },
          lease = await claimEvaluationCell(opened, context.executionLease!, {
            evalRunId: payload.evalRunId,
            matrixCellId: cell.id,
            signal: context.signal!
          }),
          prepared = prepareEvaluationChat(
            { conversationId: null, text: 'What is its pressure?', providerId: 'engineering', model: 'deepseek-flash', effort: 'off' },
            lease
          ),
          terminal = await prepared.run(),
          finished = await finishEvaluationChatCell(lease, terminal)
        executionId = finished.executionAttemptId
        answerId = prepared.identity.assistantMessageId
        expect(finished.status).toBe('complete')
        return { kind: 'engineering_partial_execution', executionId }
      } catch (error) {
        failure = error
        throw error
      }
    }
  })
  const receipt = await confirmEvaluationWork(opened, actor, { previewToken: preview.previewToken, idempotencyKey: uuidv7() })
  startJobs()
  await vi.waitFor(
    () =>
      expect(['done', 'failed', 'canceled']).toContain(
        (db.prepare('SELECT status FROM jobs WHERE id=?').get(receipt.jobId) as { status: string }).status
      ),
    { timeout: 10000 }
  )
  await stopJobsAndWait()
  if (failure) throw failure
  expect(db.prepare('SELECT status FROM jobs WHERE id=?').get(receipt.jobId)).toEqual({ status: 'done' })
  expect(fixture.sdkRequests).toBe(1)
  expect(db.prepare('SELECT status,message_id FROM eval_execution_attempts WHERE id=?').get(executionId)).toEqual({
    status: 'complete',
    message_id: answerId
  })
  expect(db.prepare('SELECT count(*) n FROM eval_case_results').get()).toEqual({ n: 0 })
  return { actor, sourceId, originalFile, original, studyId: study.id, executionId, answerId, planId: preview.plan.id }
}

// This isolated process first completes the genuine old execution, closes its
// Main services, then reloads those services against new compiled bytes. No
// capture/lease/owner function is mocked and no frozen identity is rewritten.
it('prepares a completed historical answer in a newer Main while rejecting live ownership or evidence changes', async () => {
  const actual = await completedHistoricalAnswer(),
    entry = join(fixture.dir, 'out/main/index.js'),
    historicalControl = captureEvaluationChatControl({ referenceTime: 10 }).descriptor,
    sends = fixture.sdkRequests,
    input = { studyId: actual.studyId, executionAttemptId: actual.executionId }
  closeDatabase()
  closeProfileDb()
  writeFileSync(entry, readFileSync(entry, 'utf8') + '\n// New compiled build; historical plan identity is unchanged.\n')
  vi.resetModules()
  const currentDatabase = await import('../../../db'),
    currentProfile = await import('../../../db/profile'),
    currentJobs = await import('../../jobs'),
    currentCalibration = await import('../judgeCalibration'),
    currentControl = await import('../../ai/evaluationChatControl'),
    currentEvaluation = await import('../evaluation'),
    currentRetention = await import('../retention'),
    currentTraces = await import('../traces'),
    currentOriginal = await import('../sourceInput')
  await currentDatabase.openDatabase()
  try {
    const db = currentDatabase.getSqlite(),
      opened = { connection: db, vaultId: 'vault' },
      rebuilt = captureCompiledWorkerBuild(entry),
      currentDescriptor = currentControl.captureEvaluationChatControl({ referenceTime: 10 }).descriptor,
      preserved = () =>
        JSON.stringify({
          plans: db.prepare('SELECT * FROM eval_plans ORDER BY id').all(),
          executions: db.prepare('SELECT * FROM eval_execution_attempts ORDER BY id').all(),
          studies: db.prepare('SELECT * FROM eval_judge_studies ORDER BY id').all(),
          results: db.prepare('SELECT * FROM eval_case_results ORDER BY id').all()
        }),
      originalState = preserved()
    expect(currentDescriptor.pipelineHash).toBe(rebuilt.hash)
    expect(currentDescriptor.pipelineHash).not.toBe(historicalControl.pipelineHash)
    rebuilt.assertCurrent()
    // The new Main admits its own build, while the old generation plan remains
    // inadmissible for new execution. Manual inspection grants no model lease.
    await expect(currentEvaluation.captureEvaluationExecutionPlan(opened, actual.actor, actual.planId)).rejects.toThrow(
      'EVALUATION_CONTROL_CHANGED'
    )
    const beforeChanges = (db.prepare('SELECT total_changes() n').get() as { n: number }).n,
      prepare = () => currentCalibration.prepareJudgeHumanReview(opened, actual.actor, input),
      target = await prepare(),
      submit = (pending: typeof target) =>
        currentCalibration.submitJudgeHumanReview(opened, actual.actor, {
          reviewToken: pending.reviewToken,
          idempotencyKey: uuidv7(),
          expectedVersion: pending.expectedVersion,
          humanScore: 0,
          humanVerdict: 'fail',
          basis: 'Engineering stale-input rejection, not human acceptance.',
          confirmedIndependentReview: true
        })
    expect(target).toMatchObject({
      studyId: actual.studyId,
      executionAttemptId: actual.executionId,
      answerHash: payloadHash(chatStorage(db).message(actual.answerId)!.content),
      answer: 'ENGINEERING_PROTOCOL_REPLY [1]',
      expectedVersion: 0
    })
    expect(target.references[0].text).toBe(actual.original.toString())
    expect(target).not.toHaveProperty('modelScore')
    expect(preserved()).toBe(originalState)
    expect((db.prepare('SELECT total_changes() n').get() as { n: number }).n).toBe(beforeChanges)
    await expect(currentCalibration.prepareJudgeHumanReview(opened, 'another-actor', input)).rejects.toThrow('JUDGE_STUDY_RESTRICTED')
    const rejectMutation = async (mutate: () => void, restore: () => void) => {
      const pending = await prepare()
      mutate()
      try {
        await expect(prepare()).rejects.toThrow()
        expect(() => submit(pending)).toThrow()
      } finally {
        restore()
      }
      expect((await prepare()).answerHash).toBe(target.answerHash)
    }
    const message = chatStorage(db).message(actual.answerId)!
    await rejectMutation(
      () => db.prepare('UPDATE messages SET content=? WHERE id=?').run('Changed answer body', message.id),
      () => db.prepare('UPDATE messages SET content=? WHERE id=?').run(message.content, message.id)
    )
    await rejectMutation(
      () => db.prepare('UPDATE messages SET context=? WHERE id=?').run('{}', message.id),
      () => db.prepare('UPDATE messages SET context=? WHERE id=?').run(message.context, message.id)
    )
    await rejectMutation(
      () => db.prepare('UPDATE sources SET ai_excluded=1 WHERE id=?').run(actual.sourceId),
      () => db.prepare('UPDATE sources SET ai_excluded=0 WHERE id=?').run(actual.sourceId)
    )
    const owner = db
      .prepare('SELECT j.id,j.payload FROM jobs j JOIN eval_runs r ON r.job_id=j.id WHERE r.eval_plan_id=?')
      .get(actual.planId) as { id: string; payload: string }
    await rejectMutation(
      () =>
        db
          .prepare('UPDATE jobs SET payload=? WHERE id=?')
          .run(JSON.stringify({ ...JSON.parse(owner.payload), actor: 'another-actor' }), owner.id),
      () => db.prepare('UPDATE jobs SET payload=? WHERE id=?').run(owner.payload, owner.id)
    )
    const execution = db.prepare('SELECT trace_refs FROM eval_execution_attempts WHERE id=?').get(actual.executionId) as {
        trace_refs: string
      },
      traceId = JSON.parse(execution.trace_refs)[0]
    expect(() => db.prepare('UPDATE rag_runs SET trace_hash=? WHERE id=?').run('f'.repeat(64), traceId)).toThrow('TRACE_IDENTITY_IMMUTABLE')
    const pending = await prepare()
    expect(currentTraces.readChatTrace(db, 'vault', traceId).state).toBe('available')
    currentRetention.setTraceRetention(db, 'vault', { enabled: false })
    await expect(prepare()).rejects.toThrow('RESTRICTED')
    expect(() => submit(pending)).toThrow()
    expect(currentTraces.readChatTrace(db, 'vault', traceId).state).not.toBe('available')
    // Physical source identity is independently checked before unavailable trace
    // reads. Keeping this irreversible file change last preserves all prior tests.
    writeFileSync(actual.originalFile, 'Changed physical original bytes.')
    await expect(prepare()).rejects.toThrow('STALE_INPUT')
    expect(() => submit(pending)).toThrow('STALE_INPUT')
    await expect(
      currentOriginal.captureOriginal(opened, { vaultId: 'vault', entityType: 'source', entityId: actual.sourceId })
    ).rejects.toThrow()
    expect(preserved()).toBe(originalState)
    expect(db.prepare('SELECT count(*) n FROM eval_judge_human_reviews').get()).toEqual({ n: 0 })
    expect(fixture.sdkRequests).toBe(sends)
  } finally {
    await currentJobs.stopJobsAndWait()
    currentDatabase.closeDatabase()
    currentProfile.closeProfileDb()
  }
}, 20000)
