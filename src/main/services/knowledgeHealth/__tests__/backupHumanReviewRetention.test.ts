import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest'
import { readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
const fixture = await vi.hoisted(async () => {
  const fs = await import('node:fs'),
    os = await import('node:os'),
    path = await import('node:path'),
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jiwei-backup-human-review-')),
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

import { closeDatabase, getSqlite, onDatabaseClosing, openDatabase } from '../../../db'
import { closeProfileDb } from '../../../db/profile'
import { payloadHash } from '../../../db/derivedPayloads'
import { writeBootConfig } from '../../../lib/config'
import { openBackupKnowledgeDatabase } from '../../../lib/backupManifest'
import { fullBackupNow, previewBackup, restoreBackup } from '../../fullBackup'
import { replaceDoc } from '../../docs'
import { readOpenedNoteState } from '../../noteStoredState'
import { publishSelectedCorpus } from '../../ai/__tests__/selectedRetrievalFixture'
import { chatStorage } from '../../ai/chatStorage'
import { prepareEvaluationChat, stopAll } from '../../ai/chat'
import { captureEvaluationChatControl } from '../../ai/evaluationChatControl'
import { registerJobKind, startJobs, stopJobsAndWait } from '../../jobs'
import { claimEvaluationCell, evaluationDurableJobOwner, finishEvaluationChatCell } from '../evaluationExecution'
import { previewEvaluation, confirmEvaluationWork, registerEvaluationDefinition } from '../evaluation'
import { configureEvaluationDefinition } from '../evaluationDefinitions'
import { modelAnswerEvaluationDefinition } from '../judge'
import {
  createJudgeStudy,
  prepareJudgeHumanReview,
  submitJudgeHumanReview,
  listJudgeHumanReviews,
  enforceJudgeCalibrationLifetime,
  captureJudgeHumanReviewRetentionOwner
} from '../judgeCalibration'
import { saveDatasetDraft, confirmDatasetDraft, freezeDatasetVersion, readFrozenDataset } from '../datasets'
import { userId } from '../../device'
import { pinChatTrace } from '../traces'

const vault = join(fixture.dir, 'vault'),
  budget = { maxTokens: 1000000, maxModelCalls: 4, maxDurationMs: 100000, maxCost: 10, currency: 'USD' }
const REVIEW_WORKFLOW_TIMEOUT_MS = 45_000
let stopDefinition = () => {}
beforeEach(async () => {
  await stopJobsAndWait()
  closeDatabase()
  closeProfileDb()
  writeBootConfig({ dataDir: vault, vaults: [{ id: 'vault', name: 'Human review restore fixture', path: vault }] })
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

/** Follows the existing evaluationChat human_review SDK/queue fixture. Only an
 * actual execution terminal and a fresh blind-review token can produce basis. */
async function actualHumanReview(options: { afterReview?(reviewId: string): Promise<void>; completeRemaining?: boolean } = {}) {
  const db = getSqlite(),
    opened = { connection: db, vaultId: 'vault' },
    actor = userId(),
    noteId = uuidv7(),
    blockId = uuidv7(),
    root = { vaultId: 'vault', entityType: 'note' as const, entityId: noteId },
    text = 'Native original pressure context. Pressure is 12 kPa.'
  db.prepare('INSERT INTO notes(id,title,learned_at,edited_at,created_at,updated_at) VALUES(?,?,1,1,1,1)').run(noteId, 'Native original')
  replaceDoc(noteId, { type: 'doc', content: [{ type: 'paragraph', attrs: { id: blockId }, content: [{ type: 'text', text }] }] })
  const original = Buffer.from(readOpenedNoteState(db, noteId)),
    selected = publishSelectedCorpus(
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
        format: 'note',
        scope: [root],
        expectedAnswer: 'Unverified engineering gold annotation.',
        expectedEvidence: [],
        mustPass: false,
        authorRef: null,
        annotationStatus: 'machine_suggested',
        requiresEvidence: false,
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
    savedId = '',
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
        const target = await prepareJudgeHumanReview(opened, actor, { studyId: study.id, executionAttemptId: executionId })
        expect(target.answerHash).toBe(payloadHash(chatStorage(db).message(answerId)!.content))
        expect(target).not.toHaveProperty('modelScore')
        const saved = submitJudgeHumanReview(opened, actor, {
          reviewToken: target.reviewToken,
          idempotencyKey: uuidv7(),
          expectedVersion: 0,
          humanScore: 0,
          humanVerdict: 'fail',
          basis: 'Engineering author records workflow failure, not actual human quality acceptance.',
          confirmedIndependentReview: true
        })
        savedId = saved.id
        await options.afterReview?.(savedId)
        if (options.completeRemaining) {
          const next = db
              .prepare('SELECT id FROM eval_expected_matrix WHERE plan_id=? AND id<>? ORDER BY id LIMIT 1')
              .get(preview.plan.id, cell.id) as { id: string },
            nextLease = await claimEvaluationCell(opened, context.executionLease!, {
              evalRunId: payload.evalRunId,
              matrixCellId: next.id,
              signal: context.signal!
            }),
            nextChat = prepareEvaluationChat(
              { conversationId: null, text: 'What is its pressure?', providerId: 'engineering', model: 'deepseek-flash', effort: 'off' },
              nextLease
            ),
            nextTerminal = await nextChat.run(),
            nextFinished = await finishEvaluationChatCell(nextLease, nextTerminal)
          expect(nextFinished.status).toBe('complete')
        }
        return { kind: 'engineering_partial_execution', executionId, reviewId: savedId }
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
    // The mid-run backup case includes two SDK cells and durable backup I/O.
    { timeout: 30_000 }
  )
  await stopJobsAndWait()
  if (failure) throw failure
  expect(db.prepare('SELECT status FROM jobs WHERE id=?').get(receipt.jobId)).toEqual({ status: 'done' })
  expect(savedId).not.toBe('')
  expect(fixture.sdkRequests).toBe(options.completeRemaining ? 2 : 1)
  expect(db.prepare('SELECT status,message_id FROM eval_execution_attempts WHERE id=?').get(executionId)).toEqual({
    status: 'complete',
    message_id: answerId
  })
  expect(db.prepare('SELECT count(*) n FROM eval_case_results').get()).toEqual({ n: 0 })
  return { actor, noteId, original, studyId: study.id, executionId, savedId, planId: preview.plan.id }
}

it('retires real review tokens before connection close and refuses an in-flight preparation across that close', async () => {
  const actual = await actualHumanReview(),
    input = { studyId: actual.studyId, executionAttemptId: actual.executionId },
    opened = { connection: getSqlite(), vaultId: 'vault' },
    first = await prepareJudgeHumanReview(opened, actual.actor, input),
    second = await prepareJudgeHumanReview(opened, actual.actor, input),
    sends = fixture.sdkRequests,
    observations: { open: boolean; outcomes: string[] }[] = []
  const observeClose = (owner: typeof opened, targets: (typeof first)[]) =>
    onDatabaseClosing((connection) => {
      if (connection !== owner.connection) return
      observations.push({
        open: connection.open,
        outcomes: targets.map((target) => {
          try {
            submitJudgeHumanReview(owner, actual.actor, {
              reviewToken: target.reviewToken,
              idempotencyKey: uuidv7(),
              expectedVersion: target.expectedVersion,
              humanScore: 0,
              humanVerdict: 'fail',
              basis: 'A closing connection must not accept this unsubmitted engineering review.',
              confirmedIndependentReview: true
            })
            return 'ACCEPTED_AFTER_CLOSE_NOTIFICATION'
          } catch (error) {
            return error instanceof Error ? error.message : String(error)
          }
        })
      })
    })
  const stop = observeClose(opened, [first, second]),
    pending = prepareJudgeHumanReview(opened, actual.actor, input)
  void pending.catch(() => {})
  closeDatabase()
  stop()
  expect(opened.connection.open).toBe(false)
  expect(observations).toEqual([{ open: true, outcomes: ['JUDGE_REVIEW_TOKEN_EXPIRED', 'JUDGE_REVIEW_TOKEN_EXPIRED'] }])
  await expect(pending).rejects.toThrow()

  await openDatabase()
  const reopened = { connection: getSqlite(), vaultId: 'vault' },
    fresh = await prepareJudgeHumanReview(reopened, actual.actor, input),
    stopReopened = observeClose(reopened, [fresh])
  expect(reopened.connection).not.toBe(opened.connection)
  closeDatabase()
  stopReopened()
  expect(observations.at(-1)).toEqual({ open: true, outcomes: ['JUDGE_REVIEW_TOKEN_EXPIRED'] })
  expect(reopened.connection.open).toBe(false)
  expect(fixture.sdkRequests).toBe(sends)
}, REVIEW_WORKFLOW_TIMEOUT_MS)

it.each(['allowed', 'revoked', 'purged-live', 'pinned-live'] as const)(
  'reconciles actual SDK-bound human-review basis before restore: %s',
  async (change) => {
    const retained = change === 'allowed' || change === 'pinned-live',
      db = getSqlite(),
      actual = await actualHumanReview(),
      rowBefore = db.prepare('SELECT * FROM eval_judge_human_reviews WHERE id=?').get(actual.savedId) as {
        basis_payload_id: string
        payload_scope_key: string
      },
      owner = await captureJudgeHumanReviewRetentionOwner({ connection: db, vaultId: 'vault' }, actual.savedId),
      bodyBefore = db.prepare('SELECT * FROM derived_payloads WHERE id=?').get(rowBefore.basis_payload_id),
      matrix = db.prepare('SELECT * FROM eval_expected_matrix WHERE plan_id=? ORDER BY id').all(actual.planId),
      snapshot = await fullBackupNow(false),
      backup = join(vault, 'backups', snapshot.name, 'jiwei.db'),
      backupHash = payloadHash(readFileSync(backup))
    expect(bodyBefore).toBeDefined()
    owner.assertCurrent()
    expect(owner.validUntil).toBeGreaterThan(Date.now())
    if (change === 'revoked') db.prepare('UPDATE notes SET ai_excluded=1 WHERE id=?').run(actual.noteId)
    if (change === 'pinned-live') {
      pinChatTrace(db, 'vault', owner.traceRefs[0], true)
      owner.assertCurrent()
      const current = await captureJudgeHumanReviewRetentionOwner({ connection: db, vaultId: 'vault' }, actual.savedId)
      expect(current.rowHash).toBe(owner.rowHash)
    }
    if (change === 'purged-live') {
      db.prepare('UPDATE notes SET ai_excluded=1 WHERE id=?').run(actual.noteId)
      enforceJudgeCalibrationLifetime(db, 'vault')
      db.prepare('UPDATE notes SET ai_excluded=0 WHERE id=?').run(actual.noteId)
      expect(db.prepare('SELECT count(*) n FROM derived_payloads WHERE scope_key=?').get(rowBefore.payload_scope_key)).toEqual({ n: 0 })
    }
    if (!retained) expect(() => owner.assertCurrent()).toThrow()
    const preview = await previewBackup(snapshot.name)
    await restoreBackup({ token: preview!.token, mode: 'replace', includeProfile: false, confirmed: true })
    const restored = openBackupKnowledgeDatabase(join(vault, 'jiwei.db'))
    try {
      expect(restored.prepare('SELECT count(*) n FROM derived_payloads WHERE scope_key=?').get(rowBefore.payload_scope_key)).toEqual({
        n: retained ? 1 : 0
      })
      if (retained)
        expect(restored.prepare('SELECT * FROM derived_payloads WHERE id=?').get(rowBefore.basis_payload_id)).toEqual(bodyBefore)
      expect(restored.prepare('SELECT * FROM eval_judge_human_reviews WHERE id=?').get(actual.savedId)).toEqual(
        retained ? rowBefore : { ...rowBefore, basis_payload_id: null, availability: 'restricted' }
      )
      expect(restored.prepare('SELECT * FROM eval_expected_matrix WHERE plan_id=? ORDER BY id').all(actual.planId)).toEqual(matrix)
      expect(Buffer.from(readOpenedNoteState(restored, actual.noteId))).toEqual(actual.original)
      expect(payloadHash(readFileSync(backup))).toBe(backupHash)
      expect(restored.pragma('foreign_key_check')).toEqual([])
    } finally {
      restored.close()
    }
    await openDatabase()
    if (retained) {
      const history = await listJudgeHumanReviews({ connection: getSqlite(), vaultId: 'vault' }, actual.actor, {
        studyId: actual.studyId,
        executionAttemptId: actual.executionId,
        pageSize: 10
      })
      expect(history.items).toMatchObject([{ id: actual.savedId, version: 1, availability: 'available' }])
    }
  },
  REVIEW_WORKFLOW_TIMEOUT_MS
)

it('keeps human basis when another actual SDK cell advances its owning run after backup', async () => {
  const db = getSqlite(),
    checkpoint = {
      snapshot: null as Awaited<ReturnType<typeof fullBackupNow>> | null,
      basis: null as unknown,
      run: null as unknown
    },
    actual = await actualHumanReview({
      completeRemaining: true,
      async afterReview(reviewId) {
        const owner = await captureJudgeHumanReviewRetentionOwner({ connection: db, vaultId: 'vault' }, reviewId)
        checkpoint.basis = db.prepare('SELECT * FROM eval_judge_human_reviews WHERE id=?').get(reviewId)
        checkpoint.run = db.prepare('SELECT * FROM eval_runs WHERE id=?').get(owner.runId)
        checkpoint.snapshot = await fullBackupNow(false)
      }
    }),
    owner = await captureJudgeHumanReviewRetentionOwner({ connection: db, vaultId: 'vault' }, actual.savedId)
  owner.assertCurrent()
  expect(db.prepare('SELECT * FROM eval_runs WHERE id=?').get(owner.runId)).not.toEqual(checkpoint.run)
  expect(db.prepare("SELECT count(*) n FROM eval_execution_attempts WHERE status='complete'").get()).toEqual({ n: 2 })
  if (!checkpoint.snapshot) throw new Error('ACTUAL_MID_RUN_BACKUP_REQUIRED')
  const backup = join(vault, 'backups', checkpoint.snapshot.name, 'jiwei.db'),
    hash = payloadHash(readFileSync(backup)),
    preview = await previewBackup(checkpoint.snapshot.name)
  await restoreBackup({ token: preview!.token, mode: 'replace', includeProfile: false, confirmed: true })
  const restored = openBackupKnowledgeDatabase(join(vault, 'jiwei.db'))
  try {
    expect(restored.prepare('SELECT * FROM eval_judge_human_reviews WHERE id=?').get(actual.savedId)).toEqual(checkpoint.basis)
    expect(restored.prepare('SELECT count(*) n FROM eval_expected_matrix WHERE plan_id=?').get(actual.planId)).toEqual({ n: 2 })
    expect(restored.prepare('SELECT count(*) n FROM eval_case_results').get()).toEqual({ n: 0 })
    expect(Buffer.from(readOpenedNoteState(restored, actual.noteId))).toEqual(actual.original)
    expect(payloadHash(readFileSync(backup))).toBe(hash)
    expect(restored.pragma('foreign_key_check')).toEqual([])
  } finally {
    restored.close()
  }
  await openDatabase()
  const history = await listJudgeHumanReviews({ connection: getSqlite(), vaultId: 'vault' }, actual.actor, {
    studyId: actual.studyId,
    executionAttemptId: actual.executionId,
    pageSize: 10
  })
  expect(history.items).toMatchObject([{ id: actual.savedId, availability: 'available' }])
}, REVIEW_WORKFLOW_TIMEOUT_MS)

it('keeps a historical human-review retention owner when the judge is disabled for new work', async () => {
  const db = getSqlite(),
    actual = await actualHumanReview(),
    opened = { connection: db, vaultId: 'vault' },
    owner = await captureJudgeHumanReviewRetentionOwner(opened, actual.savedId)
  db.prepare("UPDATE providers SET enabled=0 WHERE id='engineering'").run()
  const current = await captureJudgeHumanReviewRetentionOwner(opened, actual.savedId)
  expect(current.rowHash).toBe(owner.rowHash)
  expect(current.studyHash).toBe(owner.studyHash)
  current.assertCurrent()
  expect(db.prepare('SELECT count(*) n FROM eval_case_results').get()).toEqual({ n: 0 })
  expect(fixture.sdkRequests).toBe(1)
}, REVIEW_WORKFLOW_TIMEOUT_MS)
