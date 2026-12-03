import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import type { DatasetCaseDraft } from '@shared/knowledgeHealth'
import type { EvaluationPreviewRequest } from '@shared/knowledgeHealthSchemas'
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { storedAssetPath } from '../../assetPaths'
import { publishSelectedFixture, publishSelectedCorpus } from '../../ai/__tests__/selectedRetrievalFixture'
import { stopJobs } from '../../jobs'
import { saveDatasetDraft, confirmDatasetDraft, freezeDatasetVersion, readFrozenDataset } from '../datasets'

const fixture = vi.hoisted(() => ({
  dir: '',
  connection: null as Database.Database | null,
  closing: new Set<(db: Database.Database) => void>()
}))
vi.mock('electron', () => ({
  app: {
    getPath: () => fixture.dir,
    getAppPath: () => process.cwd(),
    getVersion: () => '0.14.22',
    getLocale: () => 'en',
    isPackaged: false
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} },
  dialog: {},
  safeStorage: { decryptString: (value: Buffer) => value.toString() },
  net: {
    fetch: () => {
      throw new Error('PLAN_ADMISSION_MUST_NOT_SEND_NETWORK_REQUESTS')
    }
  }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../../db', () => ({
  getSqlite: () => fixture.connection,
  getDb: () => drizzle(fixture.connection!),
  onDatabaseClosing: (listener: (db: Database.Database) => void) => {
    fixture.closing.add(listener)
    return () => fixture.closing.delete(listener)
  }
}))

const vaultId = 'evaluation-plan-engineering-fixture',
  actor = 'engineering-reviewer',
  root = { vaultId, entityType: 'source' as const, entityId: 'original' },
  original = Buffer.from('Limit 12 mm, provided T < 40 C.\n'),
  originalHash = payloadHash(original),
  promptHash = payloadHash('deterministic engineering rubric, not a model judge'),
  parserHash = payloadHash('engineering score parser v1'),
  budget = { maxTokens: 0, maxModelCalls: 0, maxDurationMs: 1000000, maxCost: 0, currency: 'USD' }
let db: Database.Database, assetPath: string, selected: ReturnType<typeof publishSelectedFixture>, cleanup: (() => void)[]
const opened = () => ({ connection: db, vaultId })
function attach(filename: string) {
  db = openKnowledgeConnection(filename)
  fixture.connection = db
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
}
beforeEach(() => {
  fixture.dir = mkdtempSync(join(tmpdir(), 'jiwei-evaluation-plan-'))
  cleanup = []
  attach(join(fixture.dir, 'jiwei.db'))
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(fixture.dir, 'jiwei-config.json'),
    JSON.stringify({ dataDir: fixture.dir, vaults: [{ id: vaultId, name: 'Fixture', path: fixture.dir }] })
  )
  assetPath = storedAssetPath(join(fixture.dir, 'assets'), originalHash, 'txt')
  mkdirSync(dirname(assetPath), { recursive: true })
  writeFileSync(assetPath, original)
  db.prepare('INSERT INTO assets(id,ext,mime,size,created_at) VALUES(?,?,?,?,1)').run(originalHash, 'txt', 'text/plain', original.length)
  db.prepare(
    "INSERT INTO sources(id,title,kind,asset_id,space,ai_excluded,accessed_at,created_at,updated_at) VALUES('original','Physical engineering original','file',?,'library',0,1,1,1)"
  ).run(originalHash)
  db.prepare(
    "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES('segment','original',0,'paragraph','{}',?,?,1,1)"
  ).run(original.toString(), originalHash)
  selected = publishSelectedFixture(db, vaultId, root, 'segment', original.toString())
})
afterEach(() => {
  cleanup.forEach((stop) => stop())
  vi.restoreAllMocks()
  for (const close of [...fixture.closing]) close(db)
  db.close()
  fixture.connection = null
  rmSync(fixture.dir, { recursive: true, force: true })
})
function caseDraft(): DatasetCaseDraft {
  const span = {
    rootRef: root,
    originalHash,
    location: { kind: 'text' as const, start: 0, end: original.length, precision: 'exact' as const }
  }
  return {
    id: uuidv7(),
    question: 'What is the limit and its condition?',
    scenario: 'boundary',
    format: 'text',
    scope: [root],
    expectedEvidence: [
      {
        id: uuidv7(),
        datasetSourceKey: 'physical-original',
        rootRef: root,
        originalHash,
        nativeSpans: [span],
        fact: original.toString(),
        fieldAssertions: [{ field: 'limit', expected: 12, unit: 'mm' }],
        requiredContext: [{ spans: [span], condition: 'T < 40 C', headers: [], units: ['C'] }],
        equivalencePolicy: { version: '1', acceptedExpressions: [] },
        humanOrigin: null
      }
    ],
    expectedAnswer: original.toString(),
    mustPass: true,
    authorRef: null,
    annotationStatus: 'machine_suggested',
    requiresEvidence: true,
    pendingEvidence: [],
    rubric: {
      version: 'engineering-contract-v1',
      criteria: [{ id: uuidv7(), description: 'Value, unit and condition.', required: true, weight: 1 }]
    }
  }
}
async function api() {
  const value = await import('../evaluation').catch(() => null)
  expect(value?.previewEvaluation, 'Main must preview real frozen dataset metadata before any plan/matrix is admitted').toBeTypeOf(
    'function'
  )
  return value!
}
async function request(count = 1, repetitions = 1, configurations = 1) {
  const a = await api()
  cleanup.push(
    a.registerEvaluationDefinition({
      metricVersion: 'engineering-evidence-v1',
      evaluationMode: 'retrieval',
      resultKind: 'engineering_fixture',
      judgePromptHash: promptHash,
      judgeParserHash: parserHash,
      dimension: 'evidence',
      unit: 'ratio',
      judgeType: 'deterministic',
      perCellBudget: { ...budget, maxDurationMs: 1 },
      evaluate: async (observed: unknown) => ({
        rawScore: Array.isArray(observed) && observed.length ? 1 : 0,
        effectiveScore: Array.isArray(observed) && observed.length ? 1 : 0
      })
    })
  )
  const draft = await saveDatasetDraft(opened(), actor, {
      vaultId,
      name: 'Synthetic evaluation contracts',
      cases: Array.from({ length: count }, caseDraft),
      expectedVersion: 0
    }),
    confirmed = await confirmDatasetDraft(opened(), actor, {
      vaultId,
      draftVersionId: draft.versionId,
      contentHash: draft.contentHash,
      confirmed: true,
      basis: 'Synthetic action protocol; not actual human acceptance.'
    }),
    dataset = await freezeDatasetVersion(opened(), { vaultId, draftVersionId: confirmed.versionId, contentHash: confirmed.contentHash }),
    snapshot = await readFrozenDataset(opened(), { versionId: dataset.versionId }),
    gateId = uuidv7()
  db.prepare(
    'INSERT INTO quality_gate_policies(id,policy_version,mandatory_checks,must_pass_case_rules,scenario_thresholds,sample_rules,created_at) VALUES(?,?,?,?,?,?,1)'
  ).run(
    gateId,
    'engineering-only-v1',
    '["integrity","coverage"]',
    JSON.stringify(
      snapshot.cases.map((value) => ({ caseId: value.caseId, metric: 'evidence', direction: 'at_least', threshold: 1, minimumSamples: 1 }))
    ),
    '[]',
    '{}'
  )
  const parserId = (
    db.prepare('SELECT parser_profile_id FROM representation_revisions WHERE id=?').get(selected.bundle.revision.id) as {
      parser_profile_id: string
    }
  ).parser_profile_id
  const value: EvaluationPreviewRequest = {
    type: 'preview',
    datasetVersionId: dataset.versionId,
    candidateManifestId: selected.manifest.ref.id,
    baseManifestId: selected.manifest.ref.id,
    configurations: Array.from({ length: configurations }, (_, index) => ({
      id: uuidv7(),
      manifestId: selected.manifest.ref.id,
      role: index ? 'candidate' : 'baseline',
      modelProfileId: null,
      strategyHash: payloadHash('selected-fixture'),
      parserProfileId: parserId,
      parserBindings: [],
      controlHash: 'a'.repeat(64),
      changedVariables: []
    })),
    modelProfileId: null,
    modelTarget: null,
    evaluationMode: 'retrieval',
    resultKind: 'engineering_fixture',
    metricVersion: 'engineering-evidence-v1',
    judgePromptHash: promptHash,
    judgeParserHash: parserHash,
    gatePolicyVersion: gateId,
    repetitions,
    budget
  }
  return { value, dataset, snapshot }
}
function record(plan: { planId: string }, score: number, cellIndex = 0) {
  const p = db.prepare('SELECT * FROM eval_plans WHERE id=?').get(plan.planId) as Record<string, string>,
    cells = db
      .prepare('SELECT id FROM eval_expected_matrix WHERE plan_id=? ORDER BY case_id,configuration_id,repetition')
      .all(plan.planId) as { id: string }[],
    runId = uuidv7(),
    executionId = uuidv7(),
    scoringId = uuidv7(),
    resultId = uuidv7(),
    now = Date.now()
  db.prepare(
    'INSERT INTO eval_runs(id,eval_plan_id,parser_version,metric_version,status,budget,result_kind,control_hash,rubric_hash,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)'
  ).run(runId, plan.planId, 'engineering', p.metric_version, 'complete', p.budget, p.result_kind, p.control_hash, p.rubric_hash, now, now)
  db.prepare(
    "INSERT INTO eval_execution_attempts(id,run_id,matrix_cell_id,attempt,status,trace_refs,created_at) VALUES(?,?,?,1,'complete','[]',?)"
  ).run(executionId, runId, cells[cellIndex].id, now)
  db.prepare(
    "INSERT INTO eval_scoring_attempts(id,execution_attempt_id,attempt,judge_type,judge_profile,metric_version,rubric_hash,status,created_at) VALUES(?,?,1,'deterministic','{}',?,?,'complete',?)"
  ).run(scoringId, executionId, p.metric_version, p.rubric_hash, now)
  db.prepare(
    "INSERT INTO eval_case_results(id,matrix_cell_id,run_id,execution_attempt_id,scoring_attempt_id,dimension,status,raw_score,effective_score,case_verdict,trace_refs,judge_type,result_kind,control_hash,rubric_hash,created_at) VALUES(?,?,?,?,?,'evidence','complete',?,?,?,'[]','deterministic',?,?,?,?)"
  ).run(
    resultId,
    cells[cellIndex].id,
    runId,
    executionId,
    scoringId,
    score,
    score,
    score ? 'pass' : 'fail',
    p.result_kind,
    p.control_hash,
    p.rubric_hash,
    now
  )
  return resultId
}

it('previews without execution and explicitly freezes one durable idempotent plan with the exact four-cell denominator', async () => {
  const { value } = await request(1, 2, 2),
    a = await api(),
    preview = await a.previewEvaluation(opened(), actor, value)
  expect(db.prepare('SELECT count(*) n FROM eval_plans').get()).toEqual({ n: 0 })
  expect(db.prepare('SELECT count(*) n FROM eval_runs').get()).toEqual({ n: 0 })
  expect(db.prepare('SELECT count(*) n FROM jobs').get()).toEqual({ n: 0 })
  expect(preview.matrix.cells).toHaveLength(4)
  await expect(
    a.freezeEvaluationPlan(opened(), actor, { previewToken: preview.previewToken, idempotencyKey: uuidv7(), confirmed: false })
  ).rejects.toThrow()
  const key = uuidv7(),
    plan = await a.freezeEvaluationPlan(opened(), actor, { previewToken: preview.previewToken, idempotencyKey: key, confirmed: true })
  expect(
    await a.freezeEvaluationPlan(opened(), actor, { previewToken: preview.previewToken, idempotencyKey: key, confirmed: true })
  ).toEqual(plan)
  const first = await a.readEvaluation(opened(), { planId: plan.planId })
  expect(first.metrics?.overall).toMatchObject({ frozenN: 4, attemptedN: 0, unscoredN: 4, officialValue: null })
  const next = await a.previewEvaluation(opened(), actor, { ...value, repetitions: 1 }),
    second = await a.freezeEvaluationPlan(opened(), actor, { previewToken: next.previewToken, idempotencyKey: uuidv7(), confirmed: true })
  expect(second.planId).not.toBe(plan.planId)
  expect((await a.readEvaluation(opened(), { planId: plan.planId })).matrix).toEqual(first.matrix)
  expect(db.prepare('SELECT count(*) n FROM eval_expected_matrix WHERE plan_id=?').get(second.planId)).toEqual({ n: 2 })
  expect(readFileSync(assetPath)).toEqual(original)
})

it.each([
  { kind: 'plan', update: 'consumed_at ON change_previews', error: 'EVALUATION_PREVIEW_STALE' },
  { kind: 'work', update: 'consumed_at ON change_previews', error: 'EVALUATION_PREVIEW_STALE' },
  { kind: 'plan', update: 'frozen_at ON eval_plans', error: 'EVALUATION_PLAN_NOT_FROZEN' }
])('rejects evaluation $kind confirmation if SQLite skips updating $update', async ({ kind, update, error }) => {
  // Keep the queue receipt available for replay before any worker claims it.
  stopJobs()
  const { value } = await request(),
    a = await api()
  const { previewToken } =
    kind === 'plan'
      ? await a.previewEvaluation(opened(), actor, value)
      : await a.previewEvaluationWork(opened(), actor, { type: 'evaluate', plan: value })
  const input = { previewToken, idempotencyKey: uuidv7() }
  const confirm = () =>
    kind === 'plan'
      ? a.freezeEvaluationPlan(opened(), actor, { ...input, confirmed: true })
      : a.confirmEvaluationWork(opened(), actor, input)
  db.exec(`CREATE TEMP TRIGGER skip_evaluation_update
    BEFORE UPDATE OF ${update}
    BEGIN SELECT RAISE(IGNORE); END`)

  await expect.soft(confirm()).rejects.toThrow(error)
  expect.soft(db.prepare('SELECT consumed_at FROM change_previews WHERE id=?').get(previewToken)).toEqual({ consumed_at: null })
  expect(
    db
      .prepare(
        `SELECT (SELECT count(*) FROM eval_plans) plans, (SELECT count(*) FROM eval_expected_matrix) cells,
      (SELECT count(*) FROM eval_runs) runs, (SELECT count(*) FROM jobs) jobs,
      (SELECT count(*) FROM governance_actions WHERE preview_id=?) receipts`
      )
      .get(previewToken)
  ).toEqual({ plans: 0, cells: 0, runs: 0, jobs: 0, receipts: 0 })

  db.exec('DROP TRIGGER skip_evaluation_update')
  const receipt = await confirm()
  expect(await confirm()).toEqual(receipt)
})

it('keeps all 100 cases through one perfect fixture result, filtering and a reopened connection', async () => {
  const { value } = await request(100),
    a = await api(),
    preview = await a.previewEvaluation(opened(), actor, value),
    plan = await a.freezeEvaluationPlan(opened(), actor, { previewToken: preview.previewToken, idempotencyKey: uuidv7(), confirmed: true })
  record(plan, 1)
  const full = await a.readEvaluation(opened(), { planId: plan.planId })
  expect(full.metrics?.overall).toMatchObject({
    frozenN: 100,
    attemptedN: 1,
    validN: 1,
    unscoredN: 99,
    officialValue: null,
    diagnosticPartial: 1
  })
  const filtered = await a.readEvaluation(opened(), { planId: plan.planId, caseIds: [full.matrix.caseIds[0]] })
  expect(filtered.visibleCells).toHaveLength(1)
  expect(filtered.metrics).toEqual(full.metrics)
  expect(filtered.matrix).toEqual(full.matrix)
  db.close()
  attach(join(fixture.dir, 'jiwei.db'))
  expect((await a.readEvaluation(opened(), { planId: plan.planId })).matrix).toEqual(full.matrix)
  expect(db.prepare('SELECT count(*) n FROM jobs').get()).toEqual({ n: 0 })
}, 15000) // Actual canonical 100-case writes, original-file leases and reopened reads exceed five seconds under parallel migration suites.

it('rejects stale confirmation and untrusted plan inputs without freezing partial matrices', async () => {
  const { value } = await request(),
    a = await api(),
    preview = await a.previewEvaluation(opened(), actor, value)
  db.prepare("INSERT INTO settings(key,value) VALUES('retrieval',?)").run(JSON.stringify({ changed: true }))
  await expect(
    a.freezeEvaluationPlan(opened(), actor, { previewToken: preview.previewToken, idempotencyKey: uuidv7(), confirmed: true })
  ).rejects.toThrow('EVALUATION_PREVIEW_STALE')
  for (const patch of [
    { gatePolicyVersion: uuidv7() },
    { modelProfileId: uuidv7() },
    { candidateManifestId: uuidv7() },
    { metricVersion: 'unregistered' },
    { resultKind: 'unknown-kind' },
    { budget: { ...budget, maxDurationMs: 0 } }
  ])
    await expect(a.previewEvaluation(opened(), actor, { ...value, ...patch })).rejects.toThrow()
  expect(db.prepare('SELECT count(*) n FROM eval_plans').get()).toEqual({ n: 0 })
  expect(db.prepare('SELECT count(*) n FROM eval_expected_matrix').get()).toEqual({ n: 0 })
})

it('retains the denominator and original result after an original disappears, with no automatic score revival when restored', async () => {
  const { value } = await request(),
    a = await api(),
    preview = await a.previewEvaluation(opened(), actor, value),
    plan = await a.freezeEvaluationPlan(opened(), actor, { previewToken: preview.previewToken, idempotencyKey: uuidv7(), confirmed: true }),
    resultId = record(plan, 1)
  expect((await a.readEvaluation(opened(), { planId: plan.planId })).metrics?.overall.validN).toBe(1)
  rmSync(assetPath)
  const lost = await a.readEvaluation(opened(), { planId: plan.planId })
  expect(lost.metrics?.overall).toMatchObject({ frozenN: 1, validN: 0, invalidatedN: 1, officialValue: null, diagnosticPartial: null })
  writeFileSync(assetPath, original)
  expect((await a.readEvaluation(opened(), { planId: plan.planId })).metrics?.overall.invalidatedN).toBe(1)
  expect(db.prepare('SELECT raw_score,effective_score FROM eval_case_results WHERE id=?').get(resultId)).toEqual({
    raw_score: 1,
    effective_score: 1
  })
})

it('binds a configured model to its actual Main snapshot without copying fixture key bytes or issuing a request, and rejects unknown monetary limits', async () => {
  const { value } = await request(),
    a = await api()
  cleanup.push(
    a.registerEvaluationDefinition({
      metricVersion: value.metricVersion,
      evaluationMode: 'answer',
      resultKind: 'engineering_fixture',
      judgePromptHash: promptHash,
      judgeParserHash: parserHash,
      dimension: 'evidence',
      unit: 'ratio',
      judgeType: 'deterministic',
      perCellBudget: { maxTokens: 2000, maxModelCalls: 2, maxDurationMs: 1, maxCost: 0, currency: 'USD' },
      evaluate: async () => null
    })
  )
  db.prepare(
    "INSERT INTO providers(id,kind,name,base_url,api_key_enc,models,model_caps,created_at,updated_at) VALUES('fixture-provider','deepseek','Engineering provider','https://api.deepseek.com',?,'[\"deepseek-flash\"]','{}',1,1)"
  ).run(Buffer.from('engineering-nonsecret-sentinel'))
  db.prepare("INSERT INTO settings(key,value) VALUES('ai',?)").run(
    JSON.stringify({ chat: { providerId: 'fixture-provider', model: 'deepseek-flash' } })
  )
  db.prepare("INSERT INTO settings(key,value) VALUES('budget',?)").run(
    JSON.stringify({ perRun: 10, daily: null, monthly: null, currency: 'USD' })
  )
  const answer = {
    ...value,
    evaluationMode: 'answer',
    modelTarget: { providerId: 'fixture-provider', model: 'deepseek-flash', effort: 'off' },
    budget: { ...budget, maxTokens: 2000, maxModelCalls: 2, maxCost: 1 }
  }
  const preview = await a.previewEvaluation(opened(), actor, answer)
  expect(preview.plan.modelProfileId).not.toBeNull()
  expect(preview.plan.modelBinding).toMatchObject({
    id: preview.plan.modelProfileId,
    target: answer.modelTarget,
    profile: { model: 'deepseek-flash' }
  })
  const plan = await a.freezeEvaluationPlan(opened(), actor, {
      previewToken: preview.previewToken,
      idempotencyKey: uuidv7(),
      confirmed: true
    }),
    stored = db.prepare('SELECT model_binding FROM eval_plans WHERE id=?').get(plan.planId) as { model_binding: string }
  expect(stored.model_binding).not.toContain('engineering-nonsecret-sentinel')
  expect(stored.model_binding).not.toContain('apiKeyEnc')
  expect(db.prepare('SELECT count(*) n FROM eval_runs').get()).toEqual({ n: 0 })
  db.prepare("UPDATE settings SET value=? WHERE key='budget'").run(
    JSON.stringify({ perRun: 10, daily: null, monthly: null, currency: 'XYZ' })
  )
  await expect(a.previewEvaluation(opened(), actor, answer)).rejects.toThrow('MODEL_BUDGET_UNKNOWN')
})

it.each([
  { generationTokens: 2000000, judgeTokens: 1000000, generationCap: 1, judgeCap: 0.25, generationBound: 2, judgeBound: 0.5 },
  { generationTokens: 2000, judgeTokens: 1000, generationCap: 1, judgeCap: 0.25, generationBound: 0.0048, judgeBound: 0.0024 },
  { generationTokens: 2000, judgeTokens: 1000, generationCap: 0, judgeCap: 0, generationBound: 0, judgeBound: 0 }
])('honours explicit per-cell USD caps without adding the token quote to them: %j', async (limits) => {
  const { value } = await request(2),
    a = await api(),
    generationBudget = {
      maxTokens: limits.generationTokens,
      maxModelCalls: 2,
      maxDurationMs: 1000,
      maxCost: limits.generationCap,
      currency: 'USD'
    },
    judgeBudget = { ...generationBudget, maxTokens: limits.judgeTokens, maxModelCalls: 1, maxCost: limits.judgeCap },
    judgeTarget = { providerId: 'capped-model', model: 'deepseek-flash', effort: 'off' as const }
  db.prepare(
    "INSERT INTO providers(id,kind,name,base_url,api_key_enc,models,model_caps,created_at,updated_at) VALUES('capped-model','deepseek','Capped engineering model','https://api.deepseek.com',?,'[\"deepseek-flash\"]','{}',1,1)"
  ).run(Buffer.from('engineering-nonsecret-sentinel'))
  db.prepare("INSERT INTO settings(key,value) VALUES('ai',?)").run(JSON.stringify({ chat: judgeTarget }))
  cleanup.push(
    a.registerEvaluationDefinition({
      metricVersion: value.metricVersion,
      evaluationMode: 'answer',
      resultKind: 'engineering_fixture',
      judgePromptHash: promptHash,
      judgeParserHash: parserHash,
      dimension: 'evidence',
      unit: 'ratio',
      judgeType: 'model',
      generationBudget,
      perCellBudget: judgeBudget,
      judgeTarget,
      evaluate: async () => null
    })
  )
  const preview = await a.previewEvaluation(opened(), actor, {
    ...value,
    evaluationMode: 'answer',
    modelTarget: judgeTarget,
    budget: {
      maxTokens: (limits.generationTokens + limits.judgeTokens) * 2,
      maxModelCalls: 6,
      maxDurationMs: 4000,
      maxCost: limits.generationBound + limits.judgeBound,
      currency: 'USD'
    }
  })
  expect(preview.plan.modelBinding?.maxCost).toBeCloseTo(limits.generationBound, 12)
  expect(preview.plan.judgeBinding?.modelBinding.maxCost).toBeCloseTo(limits.judgeBound, 12)
  expect(preview.plan.judgeBinding?.perCellBudget.maxCost).toBeCloseTo(limits.judgeBound / 2, 12)
  expect(preview.plan.judgeBinding?.budget.maxCost).toBeCloseTo(limits.judgeBound, 12)
  expect(preview.plan.budget.maxTokens).toBe((limits.generationTokens + limits.judgeTokens) * 2)
  expect(db.prepare('SELECT count(*) n FROM eval_runs').get()).toEqual({ n: 0 })
})

it('freezes an explicitly separate judge model and both budgets, without inheriting the chat target or sending requests', async () => {
  const { value } = await request(),
    a = await api(),
    generationBudget = { maxTokens: 2000, maxModelCalls: 2, maxDurationMs: 1, maxCost: 1, currency: 'USD' },
    judgeBudget = { ...generationBudget, maxTokens: 1000, maxModelCalls: 1 },
    judgeTarget = { providerId: 'fixture-judge', model: 'deepseek-flash', effort: 'off' as const },
    definition = {
      metricVersion: value.metricVersion,
      evaluationMode: 'answer' as const,
      resultKind: 'engineering_fixture' as const,
      judgePromptHash: promptHash,
      judgeParserHash: parserHash,
      dimension: 'evidence',
      unit: 'ratio',
      judgeType: 'model' as const,
      generationBudget,
      perCellBudget: judgeBudget,
      judgeTarget,
      evaluate: async () => null
    }
  for (const provider of ['fixture-generation', 'fixture-judge'])
    db.prepare(
      "INSERT INTO providers(id,kind,name,base_url,api_key_enc,models,model_caps,created_at,updated_at) VALUES(?,'deepseek',?,'https://api.deepseek.com',?,'[\"deepseek-flash\"]','{}',1,1)"
    ).run(provider, provider, Buffer.from('engineering-nonsecret-sentinel'))
  db.prepare("INSERT INTO settings(key,value) VALUES('ai',?)").run(
    JSON.stringify({ chat: { providerId: 'fixture-generation', model: 'deepseek-flash' } })
  )
  db.prepare("INSERT INTO settings(key,value) VALUES('budget',?)").run(
    JSON.stringify({ perRun: 10, daily: null, monthly: null, currency: 'USD' })
  )
  let stop = a.registerEvaluationDefinition(definition)
  cleanup.push(() => stop())
  const answer = {
      ...value,
      evaluationMode: 'answer',
      modelTarget: { providerId: 'fixture-generation', model: 'deepseek-flash', effort: 'off' },
      budget: { ...budget, maxTokens: 3000, maxModelCalls: 3, maxCost: 1 }
    },
    preview = await a.previewEvaluation(opened(), actor, answer)
  expect(preview.plan.judgeBinding).toMatchObject({
    version: 'evaluation-model-judge-v1',
    purpose: 'evaluation_judge',
    modelBinding: { target: judgeTarget, profile: { model: 'deepseek-flash' } },
    perCellBudget: { maxTokens: 1000, maxModelCalls: 1 },
    budget: { maxTokens: 1000, maxModelCalls: 1 }
  })
  expect(preview.plan.judgeBinding?.modelBinding.id).not.toBe(preview.plan.modelProfileId)
  expect(preview.plan.judgeBinding?.modelBinding.maxCost).toBeGreaterThan(0)
  await expect(a.previewEvaluation(opened(), actor, { ...answer, budget: { ...answer.budget, maxTokens: 2000 } })).rejects.toThrow(
    'EVALUATION_BUDGET_EXCEEDED'
  )
  const plan = await a.freezeEvaluationPlan(opened(), actor, {
      previewToken: preview.previewToken,
      idempotencyKey: uuidv7(),
      confirmed: true
    }),
    read = await a.readEvaluation(opened(), { planId: plan.planId }),
    stored = db.prepare('SELECT judge_binding FROM eval_plans WHERE id=?').get(plan.planId) as { judge_binding: string }
  expect(read.plan?.judgeBinding).toEqual(preview.plan.judgeBinding)
  expect(read.plan?.planHash).toBe(preview.plan.planHash)
  expect(JSON.parse(stored.judge_binding)).toEqual(preview.plan.judgeBinding)
  expect(stored.judge_binding).not.toContain('engineering-nonsecret-sentinel')
  expect(db.prepare('SELECT count(*) n FROM eval_runs').get()).toEqual({ n: 0 })
  stop()
  const { judgeTarget: _target, ...unconfigured } = definition
  stop = a.registerEvaluationDefinition(unconfigured)
  await expect(a.previewEvaluation(opened(), actor, answer)).rejects.toThrow('EVALUATION_JUDGE_UNCONFIGURED')
  stop()
  stop = a.registerEvaluationDefinition({ ...definition, judgeTarget: { ...judgeTarget, providerId: 'missing-judge' } })
  await expect(a.previewEvaluation(opened(), actor, answer)).rejects.toThrow()
})

it('persists immutable production definition versions and restores old plans without inheriting or replacing their judge configuration', async () => {
  const module = await import('../evaluationDefinitions').catch(() => null)
  expect(module?.configureEvaluationDefinition).toBeTypeOf('function')
  const { value } = await request(),
    a = await api(),
    caps = { maxTokens: 2000, maxModelCalls: 1, maxDurationMs: 1000, maxCost: 0, currency: 'USD' },
    input = {
      vaultId,
      judgeTarget: { providerId: 'production-judge-fixture', model: 'deepseek-flash', effort: 'off' as const },
      generationBudget: caps,
      judgeBudget: caps
    }
  db.prepare(
    "INSERT INTO providers(id,kind,name,base_url,api_key_enc,models,model_caps,created_at,updated_at) VALUES('production-judge-fixture','deepseek','Engineering configuration','https://api.deepseek.com',?,'[\"deepseek-flash\"]','{}',1,1)"
  ).run(Buffer.from('nonsecret-configuration-sentinel'))
  db.prepare("INSERT INTO settings(key,value) VALUES('ai',?)").run(
    JSON.stringify({ chat: { providerId: 'production-judge-fixture', model: 'deepseek-flash' } })
  )
  db.prepare("INSERT INTO settings(key,value) VALUES('budget',?)").run(
    JSON.stringify({ perRun: 10, daily: null, monthly: null, currency: 'USD' })
  )
  const configuredGateId = uuidv7()
  db.prepare(
    'INSERT INTO quality_gate_policies(id,policy_version,mandatory_checks,must_pass_case_rules,scenario_thresholds,sample_rules,created_at) VALUES(?,?,?, ?,?,?,1)'
  ).run(
    configuredGateId,
    'configuration-fixture-v1',
    '["integrity","coverage"]',
    JSON.stringify([
      {
        caseId: (await readFrozenDataset(opened(), { versionId: value.datasetVersionId })).caseIds[0],
        metric: 'answer_quality',
        direction: 'at_least',
        threshold: 1,
        minimumSamples: 1
      }
    ]),
    '[]',
    '{}'
  )
  const first = module!.configureEvaluationDefinition(opened(), actor, input)
  expect(first).toMatchObject({
    resultKind: 'normal_chain_answer',
    dimension: 'answer_quality',
    registration: { state: 'registered', reasonCode: null },
    judgeTarget: input.judgeTarget
  })
  expect(first.metricVersion).toBe(`${first.metricBaseVersion}:config:${first.configurationHash}`)
  const judgeCapture = module!.captureConfiguredJudge(opened(), first.metricVersion)
  expect(judgeCapture.binding.modelBinding.target).toEqual(input.judgeTarget)
  expect(module!.configureEvaluationDefinition(opened(), actor, input)).toEqual(first)
  const answer = {
      ...value,
      gatePolicyVersion: configuredGateId,
      evaluationMode: 'answer',
      resultKind: first.resultKind,
      metricVersion: first.metricVersion,
      judgePromptHash: first.judgePromptHash,
      judgeParserHash: first.judgeParserHash,
      modelTarget: input.judgeTarget,
      budget: { ...budget, maxModelCalls: 2, maxTokens: 4000, maxCost: 1 }
    },
    preview = await a.previewEvaluation(opened(), actor, answer),
    plan = await a.freezeEvaluationPlan(opened(), actor, { previewToken: preview.previewToken, idempotencyKey: uuidv7(), confirmed: true }),
    old = (await a.readEvaluation(opened(), { planId: plan.planId })).plan,
    page = module!.listEvaluationDefinitions(opened(), { vaultId, pageSize: 1 }),
    second = module!.configureEvaluationDefinition(opened(), actor, { ...input, judgeBudget: { ...caps, maxTokens: 1000 } })
  expect(second.metricVersion).not.toBe(first.metricVersion)
  judgeCapture.assertCurrent()
  expect((await a.readEvaluation(opened(), { planId: plan.planId })).plan).toEqual(old)
  expect(module!.listEvaluationDefinitions(opened(), { vaultId, pageSize: 1 }).total).toMatchObject({ state: 'known', value: 2 })
  expect(page.items[0].configurationId).toBe(first.configurationId)
  const paged = module!.listEvaluationDefinitions(opened(), { vaultId, pageSize: 1 })
  expect(module!.listEvaluationDefinitions(opened(), { vaultId, pageSize: 1, cursor: paged.nextCursor! }).items).toEqual([second])
  const third = module!.configureEvaluationDefinition(opened(), actor, { ...input, generationBudget: { ...caps, maxTokens: 1000 } })
  expect(() => module!.listEvaluationDefinitions(opened(), { vaultId, pageSize: 1, cursor: paged.nextCursor! })).toThrow('INVALID_INPUT')
  expect(() =>
    module!.configureEvaluationDefinition(opened(), actor, {
      ...input,
      judgeTarget: { ...input.judgeTarget, providerId: 'missing-target' }
    })
  ).toThrow('INVALID_INPUT')
  expect(() => module!.configureEvaluationDefinition(opened(), actor, { ...input, judgeBudget: { ...caps, maxModelCalls: 0 } })).toThrow()
  const persisted = db.prepare("SELECT value FROM settings WHERE key='knowledgeHealth.evaluationDefinitions.v1'").get() as { value: string }
  expect(persisted.value).not.toContain('nonsecret-configuration-sentinel')
  const filename = join(fixture.dir, 'jiwei.db')
  for (const close of [...fixture.closing]) close(db)
  db.close()
  attach(filename)
  const { registerEvaluationJob } = await import('../evaluationRunner')
  registerEvaluationJob()
  expect((await a.previewEvaluation(opened(), actor, answer)).plan.metricVersion).toBe(first.metricVersion)
  expect(module!.captureConfiguredJudge(opened(), first.metricVersion).judgeIdentityHash).toBe(judgeCapture.judgeIdentityHash)
  expect(() => judgeCapture.assertCurrent()).toThrow('WRONG_VAULT')
  expect(module!.listEvaluationDefinitions(opened(), { vaultId, pageSize: 100 }).items).toEqual([first, second, third])
  expect((await a.readEvaluation(opened(), { planId: plan.planId })).plan).toEqual(old)
})

it('rolls a failed freeze back to the still-unconsumed preview and succeeds on the same real confirmation after recovery', async () => {
  const { value } = await request(1, 2, 2),
    a = await api(),
    preview = await a.previewEvaluation(opened(), actor, value),
    key = uuidv7()
  db.exec(
    "CREATE TRIGGER controlled_matrix_write_failure BEFORE INSERT ON eval_expected_matrix WHEN (SELECT count(*) FROM eval_expected_matrix)>0 BEGIN SELECT RAISE(ABORT,'CONTROLLED_MATRIX_WRITE_FAILURE'); END"
  )
  await expect(
    a.freezeEvaluationPlan(opened(), actor, { previewToken: preview.previewToken, idempotencyKey: key, confirmed: true })
  ).rejects.toThrow('CONTROLLED_MATRIX_WRITE_FAILURE')
  expect(db.prepare('SELECT count(*) n FROM eval_plans').get()).toEqual({ n: 0 })
  expect(db.prepare('SELECT count(*) n FROM eval_expected_matrix').get()).toEqual({ n: 0 })
  expect(db.prepare('SELECT consumed_at FROM change_previews WHERE id=?').get(preview.previewToken)).toEqual({ consumed_at: null })
  db.exec('DROP TRIGGER controlled_matrix_write_failure')
  expect(
    (await a.freezeEvaluationPlan(opened(), actor, { previewToken: preview.previewToken, idempotencyKey: key, confirmed: true })).matrix
      .cells
  ).toHaveLength(4)
  await expect(
    a.freezeEvaluationPlan(opened(), 'other-actor', { previewToken: preview.previewToken, idempotencyKey: key, confirmed: true })
  ).rejects.toThrow()
})

it('admits a real manifest containing multiple parser profiles by freezing exact per-root bindings', async () => {
  const { value } = await request(),
    a = await api(),
    secondRoot = { vaultId, entityType: 'source' as const, entityId: 'second-original' }
  db.prepare(
    "INSERT INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES('second-original','Other format','file','library',1,1,1)"
  ).run()
  db.prepare(
    "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES('second-segment','second-original',0,'paragraph','{}',?,?,1,1)"
  ).run('Second physical format fixture', payloadHash('Second physical format fixture'))
  const corpus = publishSelectedCorpus(db, vaultId, [
      { root, units: [{ nativeId: 'segment', text: original.toString() }] },
      { root: secondRoot, units: [{ nativeId: 'second-segment', text: 'Second physical format fixture' }] }
    ]),
    strategy = (db.prepare('SELECT strategy_hash FROM index_manifests WHERE id=?').get(corpus.manifest.ref.id) as { strategy_hash: string })
      .strategy_hash,
    mixed = {
      ...value,
      baseManifestId: corpus.manifest.ref.id,
      candidateManifestId: corpus.manifest.ref.id,
      configurations: [
        {
          ...value.configurations[0],
          manifestId: corpus.manifest.ref.id,
          parserProfileId: null,
          parserBindings: [],
          strategyHash: strategy
        }
      ]
    }
  const preview = await a.previewEvaluation(opened(), actor, mixed),
    config = preview.plan.configurations[0]
  expect(config.parserProfileId).toBeNull()
  expect(config.parserBindings).toHaveLength(2)
  expect(new Set(config.parserBindings.map((binding) => binding.parserProfileId)).size).toBe(2)
  const actual = db
    .prepare(
      'SELECT m.root_type,m.root_id,m.revision_id,r.parser_profile_id FROM index_manifest_entries m JOIN representation_revisions r ON r.id=m.revision_id WHERE m.manifest_id=? ORDER BY m.root_type,m.root_id'
    )
    .all(corpus.manifest.ref.id) as { root_type: string; root_id: string; revision_id: string; parser_profile_id: string }[]
  expect(
    config.parserBindings.map((binding) => ({
      root_type: binding.rootRef.entityType,
      root_id: binding.rootRef.entityId,
      revision_id: binding.revisionId,
      parser_profile_id: binding.parserProfileId
    }))
  ).toEqual(actual)
  const plan = await a.freezeEvaluationPlan(opened(), actor, {
    previewToken: preview.previewToken,
    idempotencyKey: uuidv7(),
    confirmed: true
  })
  expect((await a.readEvaluation(opened(), { planId: plan.planId })).plan?.configurations[0].parserBindings).toEqual(config.parserBindings)
  await expect(
    a.previewEvaluation(opened(), actor, {
      ...mixed,
      configurations: [{ ...mixed.configurations[0], parserBindings: config.parserBindings.slice(0, 1) }]
    })
  ).rejects.toThrow('EVALUATION_PARSER_BINDINGS_CONFLICT')
})

it('refuses a stored rubric binding that disagrees with the canonical readable frozen dataset', async () => {
  const { value } = await request(),
    a = await api(),
    preview = await a.previewEvaluation(opened(), actor, value),
    receipt = await a.freezeEvaluationPlan(opened(), actor, {
      previewToken: preview.previewToken,
      idempotencyKey: uuidv7(),
      confirmed: true
    }),
    report = await a.readEvaluation(opened(), { planId: receipt.planId }),
    corrupt = { ...report.plan!, rubricHash: '0'.repeat(64) }
  // Isolated damaged-file fixture. Ordinary owners cannot change either field.
  db.exec('DROP TRIGGER eval_plans_immutable; DROP TRIGGER eval_plans_provenance_immutable')
  db.prepare('UPDATE eval_plans SET rubric_hash=?,plan_hash=? WHERE id=?').run(
    corrupt.rubricHash,
    a.evaluationPlanHash(corrupt),
    receipt.planId
  )
  await expect(a.readEvaluation(opened(), { planId: receipt.planId })).rejects.toThrow('EVALUATION_DATASET_BINDING_INVALID')
})

it('records observed dependency loss even while the scorer is unregistered, so re-registration cannot revive an old score', async () => {
  const { value } = await request(),
    a = await api(),
    preview = await a.previewEvaluation(opened(), actor, value),
    receipt = await a.freezeEvaluationPlan(opened(), actor, {
      previewToken: preview.previewToken,
      idempotencyKey: uuidv7(),
      confirmed: true
    })
  record(receipt, 1)
  cleanup[0]()
  rmSync(assetPath)
  expect((await a.readEvaluation(opened(), { planId: receipt.planId })).metrics).toBeNull()
  writeFileSync(assetPath, original)
  cleanup.push(
    a.registerEvaluationDefinition({
      metricVersion: value.metricVersion,
      evaluationMode: 'retrieval',
      resultKind: 'engineering_fixture',
      judgePromptHash: promptHash,
      judgeParserHash: parserHash,
      dimension: 'evidence',
      unit: 'ratio',
      judgeType: 'deterministic',
      perCellBudget: { ...budget, maxDurationMs: 1 },
      evaluate: async (input: unknown) => (Array.isArray(input) ? input.length : null)
    })
  )
  expect((await a.readEvaluation(opened(), { planId: receipt.planId })).metrics?.overall).toMatchObject({
    frozenN: 1,
    validN: 0,
    invalidatedN: 1,
    officialValue: null,
    diagnosticPartial: null
  })
})
