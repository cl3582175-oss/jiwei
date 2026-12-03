import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'

const fixture = vi.hoisted(() => ({
  dir: '',
  connection: null as Database.Database | null,
  orm: null as ReturnType<typeof drizzle> | null,
  closing: new Set<(db: Database.Database) => void>(),
  generationRequests: 0,
  scoringRequests: 0,
  pendingCase: '',
  supplement: false,
  modelJudge: false,
  runnerError: null as unknown
}))
vi.mock('electron', () => ({
  app: {
    getPath: () => fixture.dir,
    getAppPath: () => fixture.dir,
    getVersion: () => 'fixture',
    getLocale: () => 'en',
    isPackaged: false,
    once() {},
    on() {}
  },
  nativeTheme: {},
  Notification: class {
    static isSupported() {
      return false
    }
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} },
  utilityProcess: {
    fork() {
      throw new Error('NO_WORKER_EXPECTED')
    }
  },
  dialog: {},
  safeStorage: { decryptString: (value: Buffer) => value.toString() },
  net: {
    async fetch(input: string | URL | Request, init?: RequestInit) {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
        body = JSON.parse(String(init?.body))
      if (url !== 'https://api.deepseek.com/chat/completions' || body.model !== 'deepseek-flash')
        throw new Error('UNEXPECTED_CONTROLLED_TRANSPORT')
      fixture.generationRequests++
      const first = {
          id: 'historical-answer-fixture',
          model: 'deepseek-flash',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'Pressure is 12 kPa. [1]' }, finish_reason: null }]
        },
        last = {
          id: 'historical-answer-fixture',
          model: 'deepseek-flash',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1200, completion_tokens: 10, total_tokens: 1210 }
        }
      return new Response('data: ' + JSON.stringify(first) + '\n\ndata: ' + JSON.stringify(last) + '\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' }
      })
    }
  }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../../db', async (original) => ({
  ...(await original<object>()),
  getSqlite: () => fixture.connection,
  getDb: () => fixture.orm,
  assetsDir: () => join(fixture.dir, 'assets'),
  onDatabaseClosing: (listener: (db: Database.Database) => void) => {
    fixture.closing.add(listener)
    return () => fixture.closing.delete(listener)
  }
}))

const vaultId = 'historical-score-engineering-fixture',
  actor = 'engineering-reviewer',
  root = { vaultId, entityType: 'source' as const, entityId: 'original' },
  original = Buffer.from('Frozen physical original: pressure is 12 kPa.\n'),
  generationBudget = { maxTokens: 1000000, maxModelCalls: 4, maxDurationMs: 100000, maxCost: 1, currency: 'USD' },
  judgeBudget = { maxTokens: 0, maxModelCalls: 0, maxDurationMs: 10000, maxCost: 0, currency: 'USD' }
let db: Database.Database
const opened = () => ({ connection: db, vaultId })

beforeEach(async () => {
  vi.resetModules()
  fixture.dir = mkdtempSync(join(tmpdir(), 'jiwei-historical-score-'))
  fixture.generationRequests = 0
  fixture.scoringRequests = 0
  fixture.supplement = false
  fixture.modelJudge = false
  fixture.runnerError = null
  fixture.closing.clear()
  mkdirSync(join(fixture.dir, 'out/main'), { recursive: true })
  writeFileSync(join(fixture.dir, 'out/main/index.js'), '// original generation build\n')
  const { openKnowledgeConnection } = await import('../../../db/knowledgeConnection'),
    { payloadHash, registerPayloadFunctions } = await import('../../../db/derivedPayloads'),
    { storedAssetPath } = await import('../../assetPaths')
  db = openKnowledgeConnection(join(fixture.dir, 'jiwei.db'))
  fixture.connection = db
  fixture.orm = drizzle(db)
  ;(await import('../../jobs')).stopJobs()
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
  db.prepare("INSERT INTO meta(key,value) VALUES('user_id',?)").run(actor)
  writeFileSync(
    join(fixture.dir, 'jiwei-config.json'),
    JSON.stringify({ dataDir: fixture.dir, vaults: [{ id: vaultId, name: 'Fixture', path: fixture.dir }] })
  )
  const originalHash = payloadHash(original),
    file = storedAssetPath(join(fixture.dir, 'assets'), originalHash, 'txt')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, original)
  db.prepare('INSERT INTO assets(id,ext,mime,size,created_at) VALUES(?,?,?,?,1)').run(originalHash, 'txt', 'text/plain', original.length)
  db.prepare(
    "INSERT INTO sources(id,title,kind,asset_id,space,ai_excluded,accessed_at,created_at,updated_at) VALUES('original','Original','file',?,'library',0,1,1,1)"
  ).run(originalHash)
  db.prepare(
    "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES('segment','original',0,'paragraph','{}',?,?,1,1)"
  ).run(original.toString(), originalHash)
  db.prepare(
    "INSERT INTO providers(id,kind,name,base_url,api_key_enc,models,model_caps,created_at,updated_at) VALUES('historical-score-fixture','deepseek','Engineering SDK','https://api.deepseek.com',?,'[\"deepseek-flash\"]','{}',1,1)"
  ).run(Buffer.from('nonsecret-engineering-sentinel'))
  db.prepare("INSERT INTO settings(key,value) VALUES('ai',?)").run(
    JSON.stringify({ chat: { providerId: 'historical-score-fixture', model: 'deepseek-flash' } })
  )
  db.prepare("INSERT INTO settings(key,value) VALUES('budget',?)").run(
    JSON.stringify({ perRun: 40, daily: null, monthly: null, currency: 'USD' })
  )
})
afterEach(async () => {
  await (await import('../../jobs')).stopJobsAndWait()
  ;(await import('../../ai/chat')).stopAll()
  for (const close of [...fixture.closing]) close(db)
  db.close()
  fixture.connection = null
  fixture.orm = null
  rmSync(fixture.dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

async function registerDefinition() {
  const { registerEvaluationDefinition } = await import('../evaluation'),
    { assertEvaluationScoringLease } = await import('../evaluationScoring'),
    { payloadHash } = await import('../../../db/derivedPayloads')
  return registerEvaluationDefinition({
    evaluationMode: 'answer',
    resultKind: 'engineering_fixture',
    metricVersion: 'historical-score-fixture-v1',
    judgePromptHash: payloadHash('historical fixture rubric'),
    judgeParserHash: payloadHash('historical fixture parser'),
    dimension: 'evidence',
    unit: 'ratio',
    judgeType: fixture.modelJudge ? 'model' : 'deterministic',
    judgeTarget: fixture.modelJudge ? { providerId: 'historical-score-fixture', model: 'deepseek-flash', effort: 'off' } : undefined,
    generationBudget,
    perCellBudget: fixture.modelJudge ? { ...judgeBudget, maxTokens: 65536, maxModelCalls: 1, maxCost: 0.25 } : judgeBudget,
    evaluate(lease) {
      const input = assertEvaluationScoringLease(lease as Parameters<typeof assertEvaluationScoringLease>[0])
      fixture.scoringRequests++
      return fixture.modelJudge || (!fixture.supplement && input.caseId === fixture.pendingCase)
        ? {
            verdict: {
              status: 'unscored',
              rawScore: null,
              effectiveScore: null,
              caseVerdict: 'unscored',
              reasonCode: 'CONTROLLED_UNSCORED'
            },
            rawJudgment: { observedExecution: input.executionAttemptId }
          }
        : {
            verdict: { status: 'complete', rawScore: 0.75, effectiveScore: 0.75, caseVerdict: 'fail', reasonCode: null },
            rawJudgment: { observedExecution: input.executionAttemptId }
          }
    }
  })
}

async function actualFourAnswers(run = true) {
  const { publishSelectedFixture } = await import('../../ai/__tests__/selectedRetrievalFixture'),
    { payloadHash } = await import('../../../db/derivedPayloads'),
    datasets = await import('../datasets'),
    selected = publishSelectedFixture(db, vaultId, root, 'segment', original.toString()),
    originalHash = payloadHash(original),
    span = {
      rootRef: root,
      originalHash,
      location: { kind: 'text' as const, start: 0, end: original.length, precision: 'exact' as const }
    },
    draft = await datasets.saveDatasetDraft(opened(), actor, {
      vaultId,
      name: 'Historical score owner engineering fixture',
      expectedVersion: 0,
      cases: Array.from({ length: 2 }, (_, i) => ({
        id: uuidv7(),
        question: `What is the pressure (${i + 1})?`,
        scenario: 'boundary',
        format: 'text',
        scope: [root],
        expectedAnswer: 'Pressure is 12 kPa.',
        expectedEvidence: [
          {
            id: uuidv7(),
            datasetSourceKey: 'original',
            rootRef: root,
            originalHash,
            fact: 'pressure is 12 kPa',
            nativeSpans: [span],
            fieldAssertions: [],
            requiredContext: [],
            equivalencePolicy: { version: 'strict-v1', acceptedExpressions: [] },
            humanOrigin: null
          }
        ],
        mustPass: false,
        authorRef: null,
        annotationStatus: 'machine_suggested' as const,
        requiresEvidence: true,
        pendingEvidence: [],
        rubric: { version: 'fixture-v1', criteria: [{ id: uuidv7(), description: 'Pressure', required: true, weight: 1 }] }
      }))
    }),
    confirmed = await datasets.confirmDatasetDraft(opened(), actor, {
      vaultId,
      draftVersionId: draft.versionId,
      contentHash: draft.contentHash,
      confirmed: true,
      basis: 'Controlled engineering fixture; not human quality acceptance.'
    }),
    dataset = await datasets.freezeDatasetVersion(opened(), {
      vaultId,
      draftVersionId: confirmed.versionId,
      contentHash: confirmed.contentHash
    }),
    frozen = await datasets.readFrozenDataset(opened(), { versionId: dataset.versionId }),
    gateId = uuidv7(),
    parser = db.prepare('SELECT parser_profile_id FROM representation_revisions WHERE id=?').get(selected.bundle.revision.id) as {
      parser_profile_id: string
    }
  fixture.pendingCase = frozen.caseIds[0]
  db.prepare(
    'INSERT INTO quality_gate_policies(id,policy_version,mandatory_checks,must_pass_case_rules,scenario_thresholds,sample_rules,created_at) VALUES(?,?,?,?,?,?,1)'
  ).run(
    gateId,
    'fixture-v1',
    '["integrity","coverage"]',
    JSON.stringify([{ caseId: frozen.caseIds[0], metric: 'evidence', direction: 'at_least', threshold: 1, minimumSamples: 1 }]),
    '[]',
    '{}'
  )
  await registerDefinition()
  ;(await import('../evaluationRunner')).registerEvaluationJob()
  const work = await import('../evaluationService'),
    { healthInputs } = await import('@shared/knowledgeHealthSchemas'),
    request = healthInputs.previewWork.parse({
      type: 'evaluate',
      plan: {
        type: 'preview',
        datasetVersionId: dataset.versionId,
        baseManifestId: selected.manifest.ref.id,
        candidateManifestId: selected.manifest.ref.id,
        configurations: (['baseline', 'candidate'] as const).map((role) => ({
          id: uuidv7(),
          manifestId: selected.manifest.ref.id,
          role,
          strategyHash: payloadHash('selected-fixture'),
          parserProfileId: parser.parser_profile_id,
          parserBindings: [],
          modelProfileId: null,
          controlHash: 'a'.repeat(64),
          changedVariables: []
        })),
        repetitions: 1,
        modelProfileId: null,
        modelTarget: { providerId: 'historical-score-fixture', model: 'deepseek-flash', effort: 'off' },
        evaluationMode: 'answer',
        resultKind: 'engineering_fixture',
        metricVersion: 'historical-score-fixture-v1',
        judgePromptHash: payloadHash('historical fixture rubric'),
        judgeParserHash: payloadHash('historical fixture parser'),
        gatePolicyVersion: gateId,
        budget: {
          maxTokens: fixture.modelJudge ? 5000000 : 4000000,
          maxModelCalls: fixture.modelJudge ? 20 : 16,
          maxDurationMs: fixture.modelJudge ? 500000 : 400000,
          maxCost: 40,
          currency: 'USD'
        }
      }
    }),
    preview = await work.previewWork(request)
  if (!preview.ok) throw new Error(preview.error.code)
  const receipt = await work.confirmWork({ previewToken: preview.data.previewToken, idempotencyKey: uuidv7() })
  if (!receipt.ok) throw new Error(receipt.error.code)
  if (!run) return { planId: preview.data.evaluation!.plan.id, generationHash: preview.data.evaluation!.plan.executionPolicy!.pipelineHash }
  const jobs = await import('../../jobs'),
    redact = jobs.redactedJobFailure
  vi.spyOn(jobs, 'redactedJobFailure').mockImplementation((error, code) => {
    fixture.runnerError = error
    return redact(error, code)
  })
  ;(await import('../../jobs')).startJobs()
  const terminalJob = await vi.waitFor(
    () => {
      const job = db.prepare('SELECT status,error FROM jobs WHERE id=?').get(receipt.data.jobId) as { status: string; error: string | null }
      expect(job.status).toMatch(/^(done|failed)$/)
      return job
    },
    { timeout: 45_000 }
  )
  if (fixture.runnerError) throw fixture.runnerError
  expect(terminalJob).toEqual({ status: 'done', error: null })
  expect({
    generationRequests: fixture.generationRequests,
    scoringRequests: fixture.scoringRequests,
    run: db.prepare('SELECT status,active_cell_id,active_execution_id FROM eval_runs WHERE job_id=?').get(receipt.data.jobId),
    messages: db.prepare('SELECT role,status,error FROM messages').all()
  }).toEqual({ generationRequests: 4, scoringRequests: 4, run: expect.any(Object), messages: expect.any(Array) })
  await (await import('../../jobs')).stopJobsAndWait()
  return { planId: preview.data.evaluation!.plan.id, generationHash: preview.data.evaluation!.plan.executionPolicy!.pipelineHash }
}

async function restartWithBuild(body: string) {
  await (await import('../../jobs')).stopJobsAndWait()
  ;(await import('../../ai/chat')).stopAll()
  for (const close of [...fixture.closing]) close(db)
  fixture.closing.clear()
  db.close()
  fixture.connection = null
  fixture.orm = null
  writeFileSync(join(fixture.dir, 'out/main/index.js'), body)
  vi.resetModules()
  const { openKnowledgeConnection } = await import('../../../db/knowledgeConnection'),
    { registerPayloadFunctions } = await import('../../../db/derivedPayloads')
  db = openKnowledgeConnection(join(fixture.dir, 'jiwei.db'))
  fixture.connection = db
  fixture.orm = drizzle(db)
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  ;(await import('../../jobs')).stopJobs()
  await registerDefinition()
  ;(await import('../evaluationRunner')).registerEvaluationJob()
}

it('admits only an explicit plan identity for existing scoring and rejects renderer supplied execution or build receipts', async () => {
  const { WorkRequestSchema } = await import('@shared/knowledgeHealthSchemas'),
    planId = uuidv7()
  expect(WorkRequestSchema.parse({ type: 'evaluate', plan: { type: 'score_existing', evalPlanId: planId } })).toEqual({
    type: 'evaluate',
    plan: { type: 'score_existing', evalPlanId: planId }
  })
  expect(
    WorkRequestSchema.safeParse({ type: 'evaluate', plan: { type: 'score_existing', evalPlanId: planId, executionAttemptId: uuidv7() } })
      .success
  ).toBe(false)
  expect(
    WorkRequestSchema.safeParse({ type: 'evaluate', plan: { type: 'score_existing', evalPlanId: planId, pipelineHash: 'a'.repeat(64) } })
      .success
  ).toBe(false)
})

it('rejects scoring a genuinely confirmed matrix while any completed executions are missing', async () => {
  const plan = await actualFourAnswers(false),
    work = await import('../evaluationService')
  expect(await work.previewWork({ type: 'evaluate', plan: { type: 'score_existing', evalPlanId: plan.planId } })).toMatchObject({
    ok: false,
    error: { code: 'STALE_INPUT' }
  })
  expect(db.prepare('SELECT count(*) n FROM eval_execution_attempts').get()).toEqual({ n: 0 })
  expect(fixture.generationRequests).toBe(0)
})

it('previews a configured model judge from local input authority while ordinary cloud access still requires a confirmed scoring slot', async () => {
  fixture.modelJudge = true
  const originalRun = await actualFourAnswers(),
    { createKnowledgeAccess } = await import('../access'),
    evaluation = await import('../evaluation'),
    { captureCompiledWorkerBuild } = await import('../../../lib/workerBuild'),
    target = { providerId: 'historical-score-fixture', model: 'deepseek-flash', effort: 'off' as const },
    captured = await evaluation.captureExistingEvaluationScoringPlan(opened(), actor, originalRun.planId),
    sink = {
      type: 'cloud' as const,
      providerId: target.providerId,
      endpointIdentity: captured.plan.judgeBinding!.modelBinding.endpointIdentity
    },
    access = createKnowledgeAccess(db, vaultId),
    sendBefore = fixture.generationRequests,
    scoresBefore = fixture.scoringRequests,
    plansBefore = db.prepare('SELECT * FROM eval_plans WHERE id=?').get(originalRun.planId)
  expect(captured.plan.judgeBinding!.modelBinding.target).toEqual(target)
  expect(access.authorize({ rootRef: root, purpose: 'evaluation_judge', sink })).toMatchObject({
    decision: 'denied',
    reasonCode: 'PURPOSE_NOT_AUTHORIZED'
  })
  const work = await import('../evaluationService'),
    preview = await work.previewWork({ type: 'evaluate', plan: { type: 'score_existing', evalPlanId: originalRun.planId } })
  expect(preview.ok).toBe(true)
  if (!preview.ok) throw new Error(preview.error.code)
  expect(preview.data.authorizations).not.toHaveLength(0)
  expect(preview.data.authorizations.every((value) => value.decision === 'allowed' && value.sink.type === 'local')).toBe(true)
  expect(preview.data.evaluation?.plan.judgeBinding).toEqual(captured.plan.judgeBinding)
  expect(preview.data.evaluation?.scoring).toMatchObject({ mode: 'score_existing', existingExecutionN: 4, pendingScoringN: 4 })
  expect(preview.data.evaluation?.scoring?.scoringPipelineHash).toBe(
    captureCompiledWorkerBuild(join(fixture.dir, 'out/main/index.js')).hash
  )
  expect(preview.data.budgetScope).toBe('evaluation_judge')
  expect(preview.data.budget).toEqual(captured.budget)
  expect(access.authorize({ rootRef: root, purpose: 'evaluation_judge', sink }).reasonCode).toBe('PURPOSE_NOT_AUTHORIZED')
  expect(db.prepare('SELECT * FROM eval_plans WHERE id=?').get(originalRun.planId)).toEqual(plansBefore)
  expect(fixture.generationRequests).toBe(sendBefore)
  expect(fixture.scoringRequests).toBe(scoresBefore)
  expect(db.prepare('SELECT count(*) n FROM knowledge_work_confirmations').get()).toEqual({ n: 1 })
}, 60000)

it('scores only the two unscored first-complete executions across a scoring build change and preserves all four original answers', async () => {
  const originalRun = await actualFourAnswers(),
    planBefore = db.prepare('SELECT * FROM eval_plans WHERE id=?').get(originalRun.planId),
    executionsBefore = db.prepare('SELECT * FROM eval_execution_attempts ORDER BY rowid').all(),
    completedBefore = db.prepare("SELECT * FROM eval_case_results WHERE status='complete' ORDER BY completion_sequence").all()
  expect(executionsBefore).toHaveLength(4)
  expect(completedBefore).toHaveLength(2)
  expect(fixture.generationRequests).toBe(4)
  await restartWithBuild('// scoring owner build with a changed shared chunk\n')
  const work = await import('../evaluationService'),
    strict = await work.previewWork({ type: 'evaluate', plan: { type: 'frozen', evalPlanId: originalRun.planId } })
  expect(strict).toMatchObject({ ok: false, error: { code: 'STALE_PREVIEW' } })
  const evaluation = await import('../evaluation'),
    first = db.prepare('SELECT id,message_id,trace_refs,run_id FROM eval_execution_attempts ORDER BY rowid LIMIT 1').get() as {
      id: string
      message_id: string
      trace_refs: string
      run_id: string
    },
    originalJob = db.prepare('SELECT job_id FROM eval_runs WHERE id=?').get(first.run_id) as { job_id: string },
    faults = [
      () => db.prepare("UPDATE eval_runs SET status='invalidated' WHERE id=?").run(first.run_id),
      () => db.prepare('UPDATE messages SET content=? WHERE id=?').run('Edited historical answer', first.message_id),
      () => db.prepare('UPDATE rag_runs SET trace_payload_id=NULL WHERE id=?').run(JSON.parse(first.trace_refs)[0]),
      () => db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='original'").run(),
      () =>
        db
          .prepare("UPDATE settings SET value=? WHERE key='budget'")
          .run(JSON.stringify({ perRun: 41, daily: null, monthly: null, currency: 'USD' })),
      () =>
        db
          .prepare("UPDATE providers SET model_caps=? WHERE id='historical-score-fixture'")
          .run(JSON.stringify({ 'deepseek-flash': { price: { input: 3, output: 6, currency: 'USD' } } })),
      () => db.prepare("UPDATE jobs SET payload=json_set(payload,'$.actor','another-actor') WHERE id=?").run(originalJob.job_id)
    ]
  for (const [index, mutate] of faults.entries()) {
    db.exec('SAVEPOINT scoring_input_fault')
    try {
      mutate()
      await expect(evaluation.captureExistingEvaluationScoringPlan(opened(), actor, originalRun.planId), `fault ${index}`).rejects.toThrow()
    } finally {
      db.exec('ROLLBACK TO scoring_input_fault')
      db.exec('RELEASE scoring_input_fault')
    }
  }
  expect(fixture.generationRequests).toBe(4)
  expect(fixture.scoringRequests).toBe(4)
  const preview = await work.previewWork({ type: 'evaluate', plan: { type: 'score_existing', evalPlanId: originalRun.planId } })
  expect(preview.ok).toBe(true)
  if (!preview.ok) throw new Error(preview.error.code)
  expect(preview.data.evaluation?.scoring).toMatchObject({
    mode: 'score_existing',
    generationPipelineHash: originalRun.generationHash,
    existingExecutionN: 4,
    pendingScoringN: 2
  })
  expect(preview.data.evaluation!.scoring!.scoringPipelineHash).not.toBe(originalRun.generationHash)
  expect(preview.data.budgetScope).toBe('evaluation_judge')
  expect(preview.data.budget).toMatchObject({ maxModelCalls: 0, maxTokens: 0, maxCost: 0 })
  db.exec('SAVEPOINT scoring_preview_fault')
  try {
    db.prepare('UPDATE messages SET citations=? WHERE id=?').run('[]', first.message_id)
    // The surrounding counterexample savepoint is still open. Main cannot
    // prove that an outer transaction has settled and must keep this unknown.
    expect(await work.confirmWork({ previewToken: preview.data.previewToken, idempotencyKey: uuidv7() })).toMatchObject({
      ok: false,
      error: { code: 'STALE_PREVIEW' }
    })
  } finally {
    db.exec('ROLLBACK TO scoring_preview_fault')
    db.exec('RELEASE scoring_preview_fault')
  }
  const confirmation = { previewToken: preview.data.previewToken, idempotencyKey: uuidv7() },
    receipt = await work.confirmWork(confirmation)
  if (!receipt.ok) throw new Error(receipt.error.code)
  const execution = await import('../evaluationExecution'),
    payload = execution.assertEvaluationJobOwner(opened(), receipt.data.jobId),
    resume = await execution.evaluationDurableJobOwner.captureResume(opened(), receipt.data.jobId, payload)
  expect(payload.scoring?.pendingExecutionIds).toHaveLength(2)
  expect(() => resume.assertCurrent()).not.toThrow()
  db.exec('SAVEPOINT scoring_queue_fault')
  try {
    db.prepare("UPDATE jobs SET payload=json_remove(payload,'$.scoring') WHERE id=?").run(receipt.data.jobId)
    expect(() => execution.assertEvaluationJobOwner(opened(), receipt.data.jobId)).toThrow('EVALUATION_EXECUTION_UNCONFIRMED')
  } finally {
    db.exec('ROLLBACK TO scoring_queue_fault')
    db.exec('RELEASE scoring_queue_fault')
  }
  // Wrap the real registered runner only to inspect its actual queue lease;
  // all generation denial, scoring and persistence remain production owners.
  const jobs = await import('../../jobs'),
    register = jobs.registerJobKind
  const registration = vi.spyOn(jobs, 'registerJobKind').mockImplementation((kind, definition) => {
    const run = definition.run
    return register(
      kind,
      kind !== 'knowledge.evaluate'
        ? definition
        : {
            ...definition,
            async run(raw, ctx) {
              await expect(
                execution.claimEvaluationCell(opened(), ctx.executionLease!, {
                  evalRunId: payload.evalRunId,
                  matrixCellId: payload.scoring!.executions[0].matrixCellId,
                  signal: ctx.signal!
                })
              ).rejects.toThrow('EVALUATION_GENERATION_FORBIDDEN')
              return run(raw, ctx)
            }
          }
    )
  })
  ;(await import('../evaluationRunner')).registerEvaluationJob()
  registration.mockRestore()
  fixture.supplement = true
  ;(await import('../../jobs')).startJobs()
  await vi.waitFor(() => expect(db.prepare('SELECT status FROM jobs WHERE id=?').get(receipt.data.jobId)).toEqual({ status: 'done' }), {
    timeout: 10000
  })
  await (await import('../../jobs')).stopJobsAndWait()
  expect(fixture.generationRequests).toBe(4)
  expect(fixture.scoringRequests).toBe(6)
  expect(db.prepare('SELECT * FROM eval_plans WHERE id=?').get(originalRun.planId)).toEqual(planBefore)
  expect(db.prepare('SELECT * FROM eval_execution_attempts ORDER BY rowid').all()).toEqual(executionsBefore)
  expect(db.prepare("SELECT * FROM eval_case_results WHERE status='complete' ORDER BY completion_sequence LIMIT 2").all()).toEqual(
    completedBefore
  )
  expect(
    db
      .prepare('SELECT generation_reserved_calls,generation_reserved_tokens,generation_reserved_usd FROM eval_runs WHERE job_id=?')
      .get(receipt.data.jobId)
  ).toEqual({
    generation_reserved_calls: 0,
    generation_reserved_tokens: 0,
    generation_reserved_usd: 0
  })
  expect(db.prepare("SELECT count(*) n FROM eval_scoring_attempts WHERE status='complete'").get()).toEqual({ n: 4 })
  await expect(evaluation.captureExistingEvaluationScoringPlan(opened(), actor, originalRun.planId)).rejects.toThrow(
    'EVALUATION_NO_UNSCORED_EXECUTIONS'
  )
  expect(() => resume.assertCurrent()).not.toThrow()
  const { storedAssetPath } = await import('../../assetPaths'),
    { payloadHash } = await import('../../../db/derivedPayloads')
  writeFileSync(storedAssetPath(join(fixture.dir, 'assets'), payloadHash(original), 'txt'), 'Changed original bytes')
  expect(() => resume.assertCurrent()).toThrow()
}, 60000)

it('rejects changed scoring build bytes during confirmation and durable resume without changing the generation plan', async () => {
  const originalRun = await actualFourAnswers(),
    planBefore = db.prepare('SELECT * FROM eval_plans WHERE id=?').get(originalRun.planId)
  await restartWithBuild('// new loaded scoring build\n')
  const evaluation = await import('../evaluation'),
    execution = await import('../evaluationExecution'),
    first = await evaluation.previewEvaluationWork(opened(), actor, {
      type: 'evaluate',
      plan: { type: 'score_existing', evalPlanId: originalRun.planId }
    }),
    second = await evaluation.previewEvaluationWork(opened(), actor, {
      type: 'evaluate',
      plan: { type: 'score_existing', evalPlanId: originalRun.planId }
    }),
    receipt = await evaluation.confirmEvaluationWork(opened(), actor, { previewToken: first.previewToken, idempotencyKey: uuidv7() }),
    payload = execution.assertEvaluationJobOwner(opened(), receipt.jobId)
  writeFileSync(join(fixture.dir, 'out/main/index.js'), '// replaced build bytes after the scoring preview\n')
  await expect(
    evaluation.confirmEvaluationWork(opened(), actor, { previewToken: second.previewToken, idempotencyKey: uuidv7() })
  ).rejects.toThrow('EVALUATION_CHAT_PIPELINE_CHANGED')
  await expect(execution.evaluationDurableJobOwner.captureResume(opened(), receipt.jobId, payload)).rejects.toThrow(
    'EVALUATION_CHAT_PIPELINE_CHANGED'
  )
  expect(db.prepare('SELECT count(*) n FROM jobs').get()).toEqual({ n: 2 })
  expect(db.prepare('SELECT * FROM eval_plans WHERE id=?').get(originalRun.planId)).toEqual(planBefore)
  expect(fixture.generationRequests).toBe(4)
  expect(fixture.scoringRequests).toBe(4)
}, 60000)

it('proves precommit expiration and rollback were not applied, while a lost committed reply recovers the same job with the same key', async () => {
  const originalRun = await actualFourAnswers()
  await restartWithBuild('// explicit scoring confirmation owner\n')
  const work = await import('../evaluationService'),
    evaluation = await import('../evaluation'),
    request = { type: 'evaluate' as const, plan: { type: 'score_existing' as const, evalPlanId: originalRun.planId } },
    expired = await evaluation.previewEvaluationWork(opened(), actor, request),
    beforeJobs = db.prepare('SELECT count(*) n FROM jobs').get(),
    beforeScores = db.prepare('SELECT count(*) n FROM eval_scoring_attempts').get()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(expired.expiresAt + 1)
  try {
    expect(await work.confirmWork({ previewToken: expired.previewToken, idempotencyKey: uuidv7() })).toMatchObject({
      ok: false,
      error: { code: 'CONFIRMATION_NOT_APPLIED' }
    })
  } finally {
    vi.useRealTimers()
  }
  expect(db.prepare('SELECT count(*) n FROM jobs').get()).toEqual(beforeJobs)
  expect(db.prepare('SELECT count(*) n FROM eval_scoring_attempts').get()).toEqual(beforeScores)
  const rollback = await evaluation.previewEvaluationWork(opened(), actor, request)
  db.exec(`CREATE TEMP TRIGGER reject_scoring_confirmation BEFORE INSERT ON main.governance_actions
    WHEN NEW.record_type='work_confirmation'
    BEGIN SELECT RAISE(ABORT,'CONTROLLED_CONFIRMATION_ROLLBACK'); END`)
  try {
    expect(await work.confirmWork({ previewToken: rollback.previewToken, idempotencyKey: uuidv7() })).toMatchObject({
      ok: false,
      error: { code: 'CONFIRMATION_NOT_APPLIED' }
    })
    expect(db.prepare('SELECT count(*) n FROM jobs').get()).toEqual(beforeJobs)
    expect(db.prepare('SELECT consumed_at FROM change_previews WHERE id=?').get(rollback.previewToken)).toEqual({ consumed_at: null })
  } finally {
    db.exec('DROP TRIGGER reject_scoring_confirmation')
  }
  const pending = await evaluation.previewEvaluationWork(opened(), actor, request),
    input = { previewToken: pending.previewToken, idempotencyKey: uuidv7() },
    jobs = await import('../../jobs'),
    enqueue = jobs.enqueue,
    lostReply = vi.spyOn(jobs, 'enqueue').mockImplementation((kind, raw, options) =>
      enqueue(kind, raw, {
        ...options,
        afterCommit(effect) {
          options!.afterCommit!(() => {
            effect()
            throw new Error('CONTROLLED_LOST_CONFIRMATION_REPLY')
          })
        }
      })
    )
  try {
    expect(await work.confirmWork(input)).toMatchObject({ ok: false, error: { code: 'INTERNAL' } })
  } finally {
    lostReply.mockRestore()
  }
  const saved = db
    .prepare('SELECT job_id FROM knowledge_work_confirmations WHERE actor=? AND idempotency_key=?')
    .get(actor, input.idempotencyKey) as { job_id: string }
  expect(saved.job_id).toBeTruthy()
  expect(await work.confirmWork(input)).toMatchObject({ ok: true, data: { jobId: saved.job_id } })
  expect(await work.confirmWork({ previewToken: rollback.previewToken, idempotencyKey: input.idempotencyKey })).toMatchObject({
    ok: false,
    error: { code: 'STALE_PREVIEW' }
  })
  expect(db.prepare('SELECT count(*) n FROM jobs').get()).toEqual({ n: 2 })
  expect(db.prepare('SELECT count(*) n FROM eval_scoring_attempts').get()).toEqual(beforeScores)
  const concurrent = await evaluation.previewEvaluationWork(opened(), actor, request),
    competing = await evaluation.previewEvaluationWork(opened(), actor, request),
    concurrentInput = { previewToken: concurrent.previewToken, idempotencyKey: uuidv7() },
    datasets = await import('../datasets'),
    read = datasets.readFrozenDataset
  let entered!: () => void,
    release!: () => void,
    held = false
  const started = new Promise<void>((resolve) => {
      entered = resolve
    }),
    gate = new Promise<void>((resolve) => {
      release = resolve
    }),
    deferred = vi.spyOn(datasets, 'readFrozenDataset').mockImplementation(async (...args) => {
      const result = await read(...args)
      if (!held) {
        held = true
        entered()
        await gate
      }
      return result
    })
  try {
    const first = work.confirmWork(concurrentInput)
    await started
    const same = work.confirmWork(concurrentInput)
    expect(await work.confirmWork({ previewToken: competing.previewToken, idempotencyKey: concurrentInput.idempotencyKey })).toMatchObject({
      ok: false,
      error: { code: 'STALE_PREVIEW' }
    })
    expect(await work.confirmWork({ previewToken: concurrent.previewToken, idempotencyKey: uuidv7() })).toMatchObject({
      ok: false,
      error: { code: 'STALE_PREVIEW' }
    })
    expect(
      db
        .prepare('SELECT 1 FROM knowledge_work_confirmations WHERE actor=? AND idempotency_key=?')
        .get(actor, concurrentInput.idempotencyKey)
    ).toBeUndefined()
    release()
    const [confirmed, coalesced] = await Promise.all([first, same])
    expect(confirmed.ok).toBe(true)
    if (!confirmed.ok) throw new Error(confirmed.error.code)
    expect(coalesced).toMatchObject({ ok: true, data: { jobId: confirmed.data.jobId } })
  } finally {
    release()
    deferred.mockRestore()
  }
  expect(db.prepare('SELECT count(*) n FROM jobs').get()).toEqual({ n: 3 })
  expect(db.prepare('SELECT count(*) n FROM eval_scoring_attempts').get()).toEqual(beforeScores)
  expect(fixture.generationRequests).toBe(4)
}, 60000)
