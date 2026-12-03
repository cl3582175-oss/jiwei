import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import { assertReviewPayloadOwnership } from './reviewPayloadOwnershipFixture'
const fixture = await vi.hoisted(async () => {
  const fs = await import('node:fs'),
    os = await import('node:os'),
    path = await import('node:path'),
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jiwei-evaluation-execution-'))
  fs.mkdirSync(path.join(dir, 'out/main'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'out/main/index.js'), '// controlled compiled receipt fixture; no provider call\n')
  return {
    dir,
    connection: null as Database.Database | null,
    orm: null as ReturnType<typeof drizzle> | null,
    answerKey: 'nonsecret-engineering-sentinel',
    judgeKey: 'nonsecret-judge-configuration-sentinel',
    modelEnabled: false,
    modelRequests: 0,
    judgeRequests: 0,
    closing: new Set<(db: Database.Database) => void>(),
    utilityFork: null as ((...args: unknown[]) => unknown) | null
  }
})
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
    fork(...args: unknown[]) {
      if (fixture.utilityFork) return fixture.utilityFork(...args)
      throw new Error('NO_WORKER_EXPECTED')
    }
  },
  dialog: {},
  safeStorage: { decryptString: (value: Buffer) => value.toString() },
  net: {
    async fetch(input: string | URL | Request, init?: RequestInit) {
      if (!fixture.modelEnabled) throw new Error('NO_NETWORK_AUTHORIZED')
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
        body = JSON.parse(String(init?.body)),
        authorization = new Headers(init?.headers).get('authorization'),
        judge = authorization === `Bearer ${fixture.judgeKey}`
      if (
        url !== 'https://api.deepseek.com/chat/completions' ||
        body.model !== 'deepseek-flash' ||
        (!judge && authorization !== `Bearer ${fixture.answerKey}`)
      )
        throw new Error('UNEXPECTED_CONTROLLED_TRANSPORT')
      fixture.modelRequests++
      if (judge) fixture.judgeRequests++
      const first = {
          id: 'engineering-scoring-answer',
          model: 'deepseek-flash',
          choices: [
            {
              index: 0,
              delta: { role: 'assistant', content: judge ? 'ENGINEERING_MALFORMED_CONFIGURED_JUDGE' : 'Pressure is 12 kPa. [1]' },
              finish_reason: null
            }
          ]
        },
        last = {
          id: 'engineering-scoring-answer',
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
import { assertKnowledgeConnection, openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { storedAssetPath } from '../../assetPaths'
import { publishSelectedFixture, publishSelectedCorpus } from '../../ai/__tests__/selectedRetrievalFixture'
import { saveDatasetDraft, confirmDatasetDraft, freezeDatasetVersion, readFrozenDataset } from '../datasets'
import { captureEvaluationChatControl } from '../../ai/evaluationChatControl'
import {
  registerEvaluationDefinition,
  previewEvaluation,
  previewEvaluationWork,
  confirmEvaluationWork,
  readEvaluationDetail,
  readEvaluationJob,
  captureEvaluationExecutionPlan
} from '../evaluation'
import { cancelJob, registerJobKind, startJobs, stopJobs, stopJobsAndWait, isJobExecutionActive, processingJobTarget } from '../../jobs'
import {
  assertEvaluationCellLease,
  claimEvaluationCell,
  bindEvaluationChatMessage,
  evaluationDurableJobOwner,
  recoverEvaluationRun,
  executeEvaluationRetrievalCell,
  type EvaluationCellLease
} from '../evaluationExecution'
import { createDurableRequestReader } from '../../ai/requestReader'
import { createRequestReadSession, createNoteFromReadSession } from '../../ai/requestReadSession'
import { assertEvaluationScoringLease, claimEvaluationScoring, executeEvaluationScoring } from '../evaluationScoring'
const vaultId = 'execution-engineering-fixture',
  actor = 'engineering-actor',
  root = { vaultId, entityType: 'source' as const, entityId: 'original' },
  original = Buffer.from('Frozen physical original: pressure is 12 kPa.\n'),
  originalHash = payloadHash(original),
  zero = { maxTokens: 0, maxModelCalls: 0, maxDurationMs: 100000, maxCost: 0, currency: 'USD' },
  promptHash = payloadHash('engineering fixture rubric'),
  parserHash = payloadHash('engineering fixture parser')
let db: Database.Database,
  selected: ReturnType<typeof publishSelectedFixture>,
  stopDefinition = () => {}
let stopChat: (() => void) | null = null
const opened = () => ({ connection: db, vaultId })

async function registeredRead(actor: string) {
  const { createRegisteredReadAccess } = await import('../registeredReadAccess')
  const { readHealthRegistry, registryDigest } = await import('../vaultRegistryRead')
  const connection = openKnowledgeConnection(join(fixture.dir, 'jiwei.db'), { readonly: true })
  connection.pragma('query_only=ON')
  connection.pragma('trusted_schema=OFF')
  const configFile = join(fixture.dir, 'jiwei-config.json')
  const access = createRegisteredReadAccess(connection, configFile, vaultId, registryDigest(readHealthRegistry(configFile)))
  return {
    connection,
    vaultId,
    actor,
    createAccess: () => access,
    assertNamespace: () => {
      access.policyStamp()
      return assertKnowledgeConnection(connection)
    }
  }
}
beforeAll(() => {
  stopJobs()
  db = openKnowledgeConnection(join(fixture.dir, 'jiwei.db'))
  fixture.connection = db
  fixture.orm = drizzle(db)
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(fixture.orm, { migrationsFolder: 'resources/migrations' })
  db.prepare("INSERT INTO meta(key,value) VALUES('user_id',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(actor)
  writeFileSync(
    join(fixture.dir, 'jiwei-config.json'),
    JSON.stringify({ dataDir: fixture.dir, vaults: [{ id: vaultId, name: 'Fixture', path: fixture.dir }] })
  )
  const file = storedAssetPath(join(fixture.dir, 'assets'), originalHash, 'txt')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, original)
  db.prepare('INSERT INTO assets(id,ext,mime,size,created_at) VALUES(?,?,?,?,1)').run(originalHash, 'txt', 'text/plain', original.length)
  db.prepare(
    "INSERT INTO sources(id,title,kind,asset_id,space,ai_excluded,accessed_at,created_at,updated_at) VALUES('original','Original','file',?,'library',0,1,1,1)"
  ).run(originalHash)
  db.prepare(
    "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES('segment','original',0,'paragraph','{}',?,?,1,1)"
  ).run(original.toString(), originalHash)
  selected = publishSelectedFixture(db, vaultId, root, 'segment', original.toString())
  stopDefinition = registerEvaluationDefinition({
    evaluationMode: 'retrieval',
    resultKind: 'engineering_fixture',
    metricVersion: 'execution-fixture-v1',
    judgePromptHash: promptHash,
    judgeParserHash: parserHash,
    dimension: 'evidence',
    unit: 'ratio',
    judgeType: 'deterministic',
    perCellBudget: { ...zero, maxDurationMs: 10000 },
    evaluate: (lease) => {
      const input = assertEvaluationScoringLease(lease as Parameters<typeof assertEvaluationScoringLease>[0])
      expect(input).toMatchObject({ question: 'What is the pressure?', previousQuestion: 'Read the original.', answer: null })
      expect(input.traceRefs).toHaveLength(1)
      expect(input.goldAtoms).toHaveLength(1)
      return {
        verdict: { status: 'complete', rawScore: 1, effectiveScore: 1, caseVerdict: 'pass', reasonCode: null },
        rawJudgment: { measuredTrace: input.traceRefs[0], criterion: 'actual local retrieval engineering fixture' }
      }
    }
  })
})
afterAll(async () => {
  stopChat?.()
  await stopJobsAndWait()
  for (const close of [...fixture.closing]) close(db)
  const { closeProfileDb } = await import('../../../db/profile')
  closeProfileDb()
  stopDefinition()
  db.close()
  fixture.connection = null
  fixture.orm = null
  rmSync(fixture.dir, { recursive: true, force: true })
})

it('rejects raw IDs and copied/serialized cell handles before granting any frozen-manifest authority', () => {
  for (const value of [{}, { manifestId: selected.manifest.ref.id }, { jobId: uuidv7() }])
    expect(() => assertEvaluationCellLease(value as EvaluationCellLease)).toThrow('EVALUATION_CELL_UNOWNED')
  expect(() =>
    createDurableRequestReader(
      opened(),
      {
        conversationId: null,
        requestedHardScope: [root],
        purpose: 'local_preview',
        sink: { type: 'local' },
        queryEmbeddingSink: null,
        constraints: []
      },
      { fixedManifest: { manifestId: selected.manifest.ref.id } as unknown as EvaluationCellLease }
    )
  ).toThrow('EVALUATION_CELL_UNOWNED')
})

it('actual confirmation/queue claims a real frozen cell and keeps selected A after active B without manufacturing terminal facts', async () => {
  const span = {
      rootRef: root,
      originalHash,
      location: { kind: 'text' as const, start: 0, end: original.length, precision: 'exact' as const }
    },
    draft = await saveDatasetDraft(opened(), actor, {
      vaultId,
      name: 'Controlled execution owner',
      expectedVersion: 0,
      cases: [
        {
          id: uuidv7(),
          question: 'What is the pressure?',
          previousQuestion: 'Read the original.',
          scenario: 'boundary',
          format: 'text',
          scope: [root],
          expectedAnswer: original.toString(),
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
          annotationStatus: 'machine_suggested',
          requiresEvidence: true,
          pendingEvidence: [],
          rubric: { version: 'fixture-v1', criteria: [{ id: uuidv7(), description: 'Pressure', required: true, weight: 1 }] }
        }
      ]
    }),
    confirmed = await confirmDatasetDraft(opened(), actor, {
      vaultId,
      draftVersionId: draft.versionId,
      contentHash: draft.contentHash,
      confirmed: true,
      basis: 'Controlled engineering protocol, not human quality acceptance.'
    }),
    dataset = await freezeDatasetVersion(opened(), { vaultId, draftVersionId: confirmed.versionId, contentHash: confirmed.contentHash }),
    frozen = await readFrozenDataset(opened(), { versionId: dataset.versionId }),
    gateId = uuidv7(),
    configurationId = uuidv7()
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
  const parserId = (
      db.prepare('SELECT parser_profile_id FROM representation_revisions WHERE id=?').get(selected.bundle.revision.id) as {
        parser_profile_id: string
      }
    ).parser_profile_id,
    preview = await previewEvaluation(
      opened(),
      actor,
      {
        type: 'preview',
        datasetVersionId: dataset.versionId,
        baseManifestId: selected.manifest.ref.id,
        candidateManifestId: selected.manifest.ref.id,
        configurations: [
          {
            id: configurationId,
            manifestId: selected.manifest.ref.id,
            role: 'baseline',
            strategyHash: payloadHash('selected-fixture'),
            parserProfileId: parserId,
            parserBindings: [],
            modelProfileId: null,
            controlHash: 'a'.repeat(64),
            changedVariables: []
          }
        ],
        repetitions: 2,
        modelProfileId: null,
        modelTarget: null,
        evaluationMode: 'retrieval',
        resultKind: 'engineering_fixture',
        metricVersion: 'execution-fixture-v1',
        judgePromptHash: promptHash,
        judgeParserHash: parserHash,
        gatePolicyVersion: gateId,
        budget: zero
      },
      { executionPolicy: captureEvaluationChatControl({ referenceTime: 10 }).descriptor }
    )
  let release!: () => void,
    began!: () => void,
    lease: EvaluationCellLease | undefined,
    queueFailure: unknown,
    activeSeen = false
  const done = new Promise<void>((resolve) => (release = resolve)),
    started = new Promise<void>((resolve) => (began = resolve))
  registerJobKind('knowledge.evaluate', {
    executionOwner: true,
    pausable: true,
    durableOwner: evaluationDurableJobOwner,
    maxAttempts: 1,
    title: () => 'Controlled owner',
    run: async (payload: unknown, ctx) => {
      try {
        const input = payload as { evalRunId: string },
          cell = db.prepare('SELECT id FROM eval_expected_matrix WHERE plan_id=?').get(preview.plan.id) as { id: string }
        lease = await claimEvaluationCell(opened(), ctx.executionLease!, {
          evalRunId: input.evalRunId,
          matrixCellId: cell.id,
          signal: ctx.signal!
        })
        const context = assertEvaluationCellLease(lease)
        expect(context).toMatchObject({
          caseId: frozen.caseIds[0],
          manifestId: selected.manifest.ref.id,
          previousQuestions: ['Read the original.']
        })
        expect(context.questionInputHash).toBe(
          payloadHash(JSON.stringify({ text: 'What is the pressure?', previousQuestion: 'Read the original.' }))
        )
        expect(() => JSON.stringify(lease)).toThrow('EVALUATION_CELL_NOT_SERIALIZABLE')
        expect(() => assertEvaluationCellLease({ ...lease! })).toThrow('EVALUATION_CELL_UNOWNED')
        publishSelectedCorpus(db, vaultId, [{ root, units: [{ nativeId: 'segment', text: 'ACTIVE_B_MUST_NOT_REPLACE_FROZEN_A' }] }])
        const inputReader = {
            conversationId: null,
            requestedHardScope: [root],
            purpose: 'local_preview' as const,
            sink: { type: 'local' as const },
            queryEmbeddingSink: null,
            constraints: []
          },
          reader = createDurableRequestReader(opened(), inputReader, { fixedManifest: lease }),
          ordinary = createDurableRequestReader(opened(), inputReader)
        expect(reader.context.manifestId).toBe(selected.manifest.ref.id)
        expect(ordinary.context.manifestId).not.toBe(selected.manifest.ref.id)
        expect(reader.readRoot(root).revision.sourceIR).toBeTruthy()
        reader.release()
        ordinary.release()
        const session = createRequestReadSession(opened(), { ...inputReader, currentSupplements: [] }, { fixedManifest: lease })
        await expect(
          createNoteFromReadSession(session, { title: 'Forbidden write', doc: { type: 'doc', content: [] }, sourceIds: [] })
        ).rejects.toThrow('EVALUATION_KNOWLEDGE_WRITES_DISABLED')
        session.release()
        const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10001)
        try {
          expect(() => assertEvaluationCellLease(lease!)).toThrow('EVALUATION_DURATION_EXCEEDED')
        } finally {
          clock.mockRestore()
        }
        activeSeen = isJobExecutionActive(db, ctx.jobId!)
        began()
        await done
      } catch (error) {
        queueFailure = error
        began()
        throw error
      }
    }
  })
  const { evaluationTaskAction } = await import('../evaluationTaskActions')
  startJobs()
  const key = uuidv7(),
    handle = await confirmEvaluationWork(opened(), actor, { previewToken: preview.previewToken, idempotencyKey: key })
  await expect(evaluationTaskAction(opened(), 'another-actor', { vaultId, jobId: handle.jobId, action: 'pause' })).rejects.toThrow(
    'RESTRICTED'
  )
  expect((await confirmEvaluationWork(opened(), actor, { previewToken: preview.previewToken, idempotencyKey: key })).jobId).toBe(
    handle.jobId
  )
  expect(db.prepare('SELECT count(*) n FROM eval_runs WHERE job_id=?').get(handle.jobId)).toEqual({ n: 1 })
  expect(readEvaluationJob(opened(), actor, { jobId: handle.jobId })).toMatchObject({
    kind: 'evaluate',
    jobId: handle.jobId,
    evalPlanId: preview.plan.id,
    status: 'queued',
    executionActive: false
  })
  expect(processingJobTarget(handle.jobId)?.safeActions).toBe(true)
  expect(await evaluationTaskAction(opened(), actor, { vaultId, jobId: handle.jobId, action: 'pause' })).toMatchObject({ status: 'paused' })
  expect(readEvaluationJob(opened(), actor, { jobId: handle.jobId }).status).toBe('paused')
  // This owner must consume the genuine Main-created confirmation and scoped
  // preview bytes on another attested query-only connection, with no lease.
  const { assertEvaluationJobOwnerIn } = await import('../evaluationJobRead')
  const { createRegisteredReadAccess } = await import('../registeredReadAccess')
  const { readHealthRegistry, registryDigest } = await import('../vaultRegistryRead')
  const readonly = openKnowledgeConnection(join(fixture.dir, 'jiwei.db'), { readonly: true })
  readonly.pragma('query_only=ON')
  readonly.pragma('trusted_schema=OFF')
  const configFile = join(fixture.dir, 'jiwei-config.json')
  const registered = createRegisteredReadAccess(readonly, configFile, vaultId, registryDigest(readHealthRegistry(configFile)))
  const runtime = {
    connection: readonly,
    vaultId,
    assertNamespace: () => {
      registered.policyStamp()
      return assertKnowledgeConnection(readonly)
    },
    createAccess: () => registered
  }
  try {
    expect(assertEvaluationJobOwnerIn(runtime, handle.jobId)).toMatchObject({ actor, evalPlanId: preview.plan.id, vaultId })
    expect(() => assertEvaluationJobOwnerIn({ ...runtime, assertNamespace: () => '/wrong/namespace' }, handle.jobId)).toThrow(
      'EVALUATION_EXECUTION_UNCONFIRMED'
    )
    expect(readonly.prepare('SELECT total_changes() n').get()).toEqual({ n: 0 })
  } finally {
    readonly.close()
  }

  const evalRunId = (db.prepare('SELECT id FROM eval_runs WHERE job_id=?').get(handle.jobId) as { id: string }).id,
    first = await readEvaluationDetail(opened(), actor, { vaultId, evalRunId, pageSize: 1 })
  expect(first.datasetId).toBe(frozen.datasetId)
  expect(first.plan).toMatchObject({ caseCount: 1, configurations: [{ parserBindingN: 1 }] })
  expect(first.plan).not.toHaveProperty('caseIds')
  expect(first.plan!.configurations[0]).not.toHaveProperty('parserBindings')
  expect(first).not.toHaveProperty('outcomes')
  expect(first.matrix).toMatchObject({ frozenN: 2, repetitions: 2 })
  expect(first.metrics?.overall).toMatchObject({ frozenN: 2, officialValue: null, validN: 0 })
  expect(first.metrics).not.toHaveProperty('groups')
  const analysis = await import('../evaluationAnalysis'),
    grouped = await analysis.readEvaluationBreakdown(opened(), actor, { vaultId, evalRunId, groupBy: 'scenario', pageSize: 1 })
  expect(grouped).toMatchObject({
    items: [{ scenario: 'boundary', format: null, metric: { frozenN: 2, validN: 0, unscoredN: 2 } }],
    total: { state: 'known', value: 1 }
  })
  expect(grouped.items[0].byConfiguration[configurationId].frozenN).toBe(2)
  expect(await analysis.readEvaluationCost(opened(), actor, { vaultId, evalRunId })).toMatchObject({
    actualModelUsd: { state: 'unknown', value: null },
    reservationUpperBoundUsd: { state: 'known', value: 0 },
    reservationIsActualCost: false
  })
  await expect(analysis.readEvaluationBreakdown(opened(), 'another-actor', { vaultId, evalRunId })).rejects.toThrow('RESTRICTED')
  expect(first.cells.items).toHaveLength(1)
  expect(first.cells.items[0].caseOrdinal).toBe(1)
  expect(first.cells.items[0].executionAttempts).toEqual([])
  expect(first.cells.nextCursor).toBeTruthy()
  const second = await readEvaluationDetail(opened(), actor, { vaultId, evalRunId, pageSize: 1, cursor: first.cells.nextCursor! }),
    filtered = await readEvaluationDetail(opened(), actor, { vaultId, evalRunId, pageSize: 1, status: 'complete' })
  expect(second.cells.items[0].matrixCellId).not.toBe(first.cells.items[0].matrixCellId)
  expect(second.cells.items[0].caseOrdinal).toBe(first.cells.items[0].caseOrdinal)
  expect(second.cells.nextCursor).toBeNull()
  expect(filtered.cells.items).toEqual([])
  expect(filtered.metrics).toEqual(first.metrics)
  await expect(
    readEvaluationDetail(opened(), actor, { vaultId, evalRunId, pageSize: 1, status: 'complete', cursor: first.cells.nextCursor! })
  ).rejects.toThrow('INVALID_INPUT')
  expect(await evaluationTaskAction(opened(), actor, { vaultId, jobId: handle.jobId, action: 'resume' })).toMatchObject({
    status: 'queued'
  })
  expect(
    db
      .prepare('SELECT generation_reserved_calls,generation_reserved_tokens,generation_reserved_usd FROM eval_runs WHERE id=?')
      .get(evalRunId)
  ).toEqual({ generation_reserved_calls: 0, generation_reserved_tokens: 0, generation_reserved_usd: 0 })
  await started
  try {
    if (queueFailure) throw queueFailure
    const assertedClaim = assertEvaluationCellLease(lease!).executionAttemptId
    expect(activeSeen).toBe(true)
    expect(isJobExecutionActive(db, handle.jobId)).toBe(true)
    expect(readEvaluationJob(opened(), actor, { jobId: handle.jobId })).toMatchObject({
      status: 'running',
      executionActive: true
    })
    // Probe metadata-before-settlement in this synthetic queue fixture. The
    // public projection must retain the real worker's liveness for either done
    // result, even though both action arrays are empty. Roll back the row facts
    // before the actual public pause/cancel sequence below continues.
    db.exec('SAVEPOINT public_execution_liveness')
    try {
      db.prepare("UPDATE jobs SET status='done' WHERE id=?").run(handle.jobId)
      for (const status of ['complete', 'partial']) {
        db.prepare('UPDATE eval_runs SET status=? WHERE id=?').run(status, evalRunId)
        expect(readEvaluationJob(opened(), actor, { jobId: handle.jobId })).toMatchObject({
          status,
          executionActive: true,
          allowedActions: []
        })
      }
    } finally {
      db.exec('ROLLBACK TO public_execution_liveness')
      db.exec('RELEASE public_execution_liveness')
    }
    expect(await evaluationTaskAction(opened(), actor, { vaultId, jobId: handle.jobId, action: 'pause' })).toMatchObject({
      status: 'paused'
    })
    expect(readEvaluationJob(opened(), actor, { jobId: handle.jobId })).toMatchObject({
      status: 'paused',
      executionActive: true,
      allowedActions: ['cancel']
    })
    expect(db.prepare('SELECT status,active_execution_id FROM eval_runs WHERE id=?').get(evalRunId)).toEqual({
      status: 'paused',
      active_execution_id: assertedClaim
    })
    await expect(evaluationTaskAction(opened(), actor, { vaultId, jobId: handle.jobId, action: 'resume' })).rejects.toThrow(
      'TASK_NOT_PAUSABLE'
    )
    await expect(evaluationTaskAction(opened(), actor, { vaultId, jobId: handle.jobId, action: 'retry' })).rejects.toThrow(
      'TASK_NOT_PAUSABLE'
    )
    expect(await evaluationTaskAction(opened(), actor, { vaultId, jobId: handle.jobId, action: 'cancel' })).toMatchObject({
      status: 'canceled'
    })
    expect(db.prepare('SELECT status FROM jobs WHERE id=?').get(handle.jobId)).toEqual({ status: 'canceled' })
    expect(isJobExecutionActive(db, handle.jobId)).toBe(true)
    expect(() => assertEvaluationCellLease(lease!)).toThrow()
    expect(() =>
      bindEvaluationChatMessage(lease!, {
        conversationId: 'unknown',
        userMessageId: 'unknown',
        assistantMessageId: 'unknown',
        contextMessageIds: []
      })
    ).toThrow()
    expect(db.prepare('SELECT count(*) n FROM eval_execution_attempts').get()).toEqual({ n: 0 })
    expect(db.prepare('SELECT count(*) n FROM eval_case_results').get()).toEqual({ n: 0 })
  } finally {
    release()
    await stopJobsAndWait()
  }
  expect(isJobExecutionActive(db, handle.jobId)).toBe(false)
  expect(readEvaluationJob(opened(), actor, { jobId: handle.jobId })).toMatchObject({
    status: 'canceled',
    executionActive: false
  })
  let recovered: ReturnType<typeof recoverEvaluationRun> | undefined, recoveryFailure: unknown, recoveryBegan!: () => void
  const recoveredPromise = new Promise<void>((resolve) => (recoveryBegan = resolve))
  registerJobKind('knowledge.evaluate', {
    executionOwner: true,
    pausable: true,
    durableOwner: evaluationDurableJobOwner,
    maxAttempts: 1,
    title: () => 'Controlled recovery',
    run: async (_payload, ctx) => {
      try {
        recovered = recoverEvaluationRun(opened(), ctx.executionLease!, evalRunId)
      } catch (error) {
        recoveryFailure = error
      } finally {
        recoveryBegan()
      }
      throw new Error('CONTROLLED_RECOVERY_STOP_BEFORE_ANY_NEW_CELL')
    }
  })
  startJobs()
  expect(await evaluationTaskAction(opened(), actor, { vaultId, jobId: handle.jobId, action: 'retry' })).toMatchObject({ status: 'queued' })
  await recoveredPromise
  if (recoveryFailure) throw recoveryFailure
  await vi.waitFor(() => expect(isJobExecutionActive(db, handle.jobId)).toBe(false))
  expect(recovered).toMatchObject({ messageId: null })
  const terminal = db
    .prepare(
      'SELECT id,status,generation_reserved_calls,generation_reserved_tokens,generation_reserved_usd,authorization_observation FROM eval_execution_attempts WHERE run_id=?'
    )
    .get(evalRunId) as { id: string; authorization_observation: string }
  expect(terminal).toMatchObject({
    id: recovered!.executionAttemptId,
    status: 'interrupted',
    generation_reserved_calls: 0,
    generation_reserved_tokens: 0,
    generation_reserved_usd: 0
  })
  expect(JSON.parse(terminal.authorization_observation)).toMatchObject({
    state: 'unknown',
    violationCount: null,
    physicalAttemptCount: null,
    reasonCodes: ['EXECUTION_INTERRUPTED']
  })
  expect(db.prepare('SELECT active_execution_id,generation_reserved_calls FROM eval_runs WHERE id=?').get(evalRunId)).toEqual({
    active_execution_id: null,
    generation_reserved_calls: 0
  })
  expect(db.prepare('SELECT count(*) n FROM eval_case_results').get()).toEqual({ n: 0 })
  const afterRecovery = await readEvaluationDetail(opened(), actor, { vaultId, evalRunId })
  expect(afterRecovery.metrics?.overall).toMatchObject({ frozenN: 2, failedN: 1, officialValue: null })
  await stopJobsAndWait()
  const planBefore = db.prepare('SELECT * FROM eval_plans WHERE id=?').get(preview.plan.id),
    retryPreview = await previewEvaluationWork(opened(), actor, { type: 'evaluate', plan: { type: 'frozen', evalPlanId: preview.plan.id } })
  expect(retryPreview.evaluation?.planHash).toBe(preview.plan.planHash)
  expect(retryPreview.evaluation?.matrix).toMatchObject({ frozenN: 2, matrixHash: preview.matrix.matrixHash })
  const retryKey = uuidv7(),
    newRun = await confirmEvaluationWork(opened(), actor, { previewToken: retryPreview.previewToken, idempotencyKey: retryKey })
  expect(newRun.jobId).not.toBe(handle.jobId)
  expect((await confirmEvaluationWork(opened(), actor, { previewToken: retryPreview.previewToken, idempotencyKey: retryKey })).jobId).toBe(
    newRun.jobId
  )
  expect(db.prepare('SELECT * FROM eval_plans WHERE id=?').get(preview.plan.id)).toEqual(planBefore)
  expect(db.prepare('SELECT count(*) n FROM eval_expected_matrix WHERE plan_id=?').get(preview.plan.id)).toEqual({ n: 2 })
  expect(db.prepare('SELECT count(*) n FROM eval_runs WHERE eval_plan_id=?').get(preview.plan.id)).toEqual({ n: 2 })
  expect(db.prepare('SELECT count(*) n FROM eval_case_results').get()).toEqual({ n: 0 })
  let retrievalTerminal: Awaited<ReturnType<typeof executeEvaluationRetrievalCell>> | undefined,
    retrievalFailure: unknown,
    retrievalBegan!: () => void
  const retrievalPromise = new Promise<void>((resolve) => (retrievalBegan = resolve))
  registerJobKind('knowledge.evaluate', {
    executionOwner: true,
    pausable: true,
    durableOwner: evaluationDurableJobOwner,
    maxAttempts: 1,
    title: () => 'Actual local retrieval',
    run: async (payload, ctx) => {
      try {
        const cell = db.prepare('SELECT id FROM eval_expected_matrix WHERE plan_id=? ORDER BY repetition LIMIT 1').get(preview.plan.id) as {
            id: string
          },
          lease = await claimEvaluationCell(opened(), ctx.executionLease!, {
            evalRunId: payload.evalRunId,
            matrixCellId: cell.id,
            signal: ctx.signal!
          })
        retrievalTerminal = await executeEvaluationRetrievalCell(lease)
        const scoring = await claimEvaluationScoring(opened(), ctx.executionLease!, {
          evalRunId: payload.evalRunId,
          executionAttemptId: retrievalTerminal.executionAttemptId,
          signal: ctx.signal!
        })
        expect(() => assertEvaluationScoringLease({ ...scoring })).toThrow('EVALUATION_SCORING_UNOWNED')
        expect(() => JSON.stringify(scoring)).toThrow('EVALUATION_SCORING_NOT_SERIALIZABLE')
        await executeEvaluationScoring(scoring)
        expect(() => assertEvaluationScoringLease(scoring)).toThrow('EVALUATION_SCORING_UNOWNED')
        await expect(
          claimEvaluationScoring(opened(), ctx.executionLease!, {
            evalRunId: payload.evalRunId,
            executionAttemptId: retrievalTerminal.executionAttemptId,
            signal: ctx.signal!
          })
        ).rejects.toThrow('EVALUATION_SAMPLE_ALREADY_SCORED')
        await expect(
          claimEvaluationCell(opened(), ctx.executionLease!, { evalRunId: payload.evalRunId, matrixCellId: cell.id, signal: ctx.signal! })
        ).rejects.toThrow('EVALUATION_SCORING_RETRY_REQUIRED')
        return { evalRunId: payload.evalRunId, executionAttemptId: retrievalTerminal.executionAttemptId }
      } catch (error) {
        retrievalFailure = error
        throw error
      } finally {
        retrievalBegan()
      }
    }
  })
  startJobs()
  await retrievalPromise
  if (retrievalFailure) throw retrievalFailure
  await vi.waitFor(() => expect(isJobExecutionActive(db, newRun.jobId)).toBe(false))
  expect(retrievalTerminal).toMatchObject({
    status: 'complete',
    messageId: null,
    authorizationObservation: { state: 'complete', violationCount: 0, physicalAttemptCount: 0 }
  })
  expect(retrievalTerminal!.traceRefs).toHaveLength(1)
  const trace = db
    .prepare('SELECT intent,conversation_id,message_id,retention FROM rag_runs WHERE id=?')
    .get(retrievalTerminal!.traceRefs[0]) as { retention: string }
  expect(trace).toMatchObject({ intent: 'evaluation', conversation_id: null, message_id: null })
  expect(JSON.parse(trace.retention)).toMatchObject({
    schemaVersion: 'knowledge-evaluation-retention-v1',
    jobId: newRun.jobId,
    evalPlanId: preview.plan.id
  })
  expect(db.prepare('SELECT count(*) n FROM messages').get()).toEqual({ n: 0 })
  const scored = db
      .prepare('SELECT * FROM eval_scoring_attempts WHERE execution_attempt_id=?')
      .get(retrievalTerminal!.executionAttemptId) as {
      owner_run_id: string
      status: string
      raw_judgment_hash: string
      raw_judgment_payload_id: string | null
    },
    result = db.prepare('SELECT * FROM eval_case_results WHERE execution_attempt_id=?').get(retrievalTerminal!.executionAttemptId)
  expect(scored).toMatchObject({
    owner_run_id: (db.prepare('SELECT id FROM eval_runs WHERE job_id=?').get(newRun.jobId) as { id: string }).id,
    status: 'complete',
    judge_reserved_calls: 0,
    judge_reserved_tokens: 0,
    judge_reserved_usd: 0
  })
  expect(scored.raw_judgment_hash).toHaveLength(64)
  expect(scored.raw_judgment_payload_id).toBeTruthy()
  expect(result).toMatchObject({ raw_score: 1, effective_score: 1, case_verdict: 'pass' })
  const attribution = await import('../attribution').catch(() => null)
  expect(attribution?.reviewEvaluationAttribution).toBeTypeOf('function')
  const originalResult = db.prepare('SELECT * FROM eval_case_results WHERE id=?').get((result as { id: string }).id),
    human = await attribution!.reviewEvaluationAttribution(opened(), actor, {
      resultId: (result as { id: string }).id,
      category: 'retrieval',
      note: 'Human attribution note; separate from the measured score.',
      expectedVersion: 0
    })
  expect(human).toMatchObject({ resultId: (result as { id: string }).id, version: 1, author: 'human', category: 'retrieval' })
  const manualForms = await import('../manualFormAuthority'),
    manualSelector = {
      kind: 'evaluationAttribution',
      vaultId,
      evalRunId: (scored as { owner_run_id: string }).owner_run_id,
      resultId: human.resultId,
      expectedVersion: 0
    },
    manualData = {
      evalRunId: manualSelector.evalRunId,
      resultId: human.resultId,
      category: '',
      note: 'Unfinished independent note',
      expectedVersion: 0,
      retained: true
    },
    beforeManual = (db.prepare('SELECT total_changes() n').get() as { n: number }).n,
    manual = await manualForms.captureManualFormAuthority(opened(), actor, manualSelector, manualData)
  manualForms.assertManualFormLifetime(opened(), actor, manualSelector, manual.lifetime)
  manual.assertCurrent()
  expect(manual.parentIds.length).toBeGreaterThan(0)
  expect(manualData.expectedVersion).toBe(0)
  expect((db.prepare('SELECT total_changes() n').get() as { n: number }).n).toBe(beforeManual)
  const storedHuman = db.prepare('SELECT * FROM eval_attribution_reviews WHERE audit_id=?').get(human.auditId) as Record<
      string,
      string | number
    >,
    columns = Object.keys(storedHuman)
  assertReviewPayloadOwnership(db, 'eval_attribution_reviews', String(storedHuman.id), 'note_payload_id')
  expect(() => db.prepare('UPDATE eval_attribution_reviews SET category=? WHERE id=?').run('generation', storedHuman.id)).toThrow(
    'EVALUATION_ATTRIBUTION_IMMUTABLE'
  )
  expect(() => db.prepare('DELETE FROM eval_attribution_reviews WHERE id=?').run(storedHuman.id)).toThrow(
    'EVALUATION_ATTRIBUTION_IMMUTABLE'
  )
  db.pragma('recursive_triggers=OFF')
  try {
    expect(() =>
      db
        .prepare(`INSERT OR REPLACE INTO eval_attribution_reviews(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')})`)
        .run(...columns.map((key) => storedHuman[key]))
    ).toThrow('EVALUATION_ATTRIBUTION_IMMUTABLE')
  } finally {
    db.pragma('recursive_triggers=ON')
  }
  expect(() => db.prepare('UPDATE eval_attribution_reviews SET note_payload_id=NULL WHERE id=?').run(storedHuman.id)).toThrow(
    'EVALUATION_ATTRIBUTION_IMMUTABLE'
  )
  await expect(
    attribution!.reviewEvaluationAttribution(opened(), 'another-actor', {
      resultId: human.resultId,
      category: 'gold',
      note: 'Unauthorized independent conclusion',
      expectedVersion: 1
    })
  ).rejects.toThrow('RESTRICTED')
  await expect(
    attribution!.reviewEvaluationAttribution(opened(), actor, {
      resultId: human.resultId,
      category: 'gold',
      note: 'stale review',
      expectedVersion: 0
    })
  ).rejects.toThrow('DRAFT_CONFLICT')
  const revised = await attribution!.reviewEvaluationAttribution(opened(), actor, {
    resultId: human.resultId,
    category: 'unknown',
    note: 'Human follow-up remains uncertain.',
    expectedVersion: 1
  })
  expect(revised.version).toBe(2)
  expect(await attribution!.readEvaluationAttribution(opened(), actor, human.resultId)).toMatchObject({
    state: 'available',
    version: 2,
    review: revised
  })
  const humanReport = await readEvaluationDetail(opened(), actor, {
    vaultId,
    evalRunId: (db.prepare('SELECT id FROM eval_runs WHERE job_id=?').get(newRun.jobId) as { id: string }).id,
    pageSize: 1
  })
  expect(humanReport.cells.items[0]).toHaveProperty('attribution.human', { state: 'available', version: 2, review: revised })
  expect(humanReport.cells.items[0].outcome).toMatchObject({ effectiveScore: 1, caseVerdict: 'pass' })

  const readOnlyAttribution = await registeredRead(actor),
    { readEvaluationDetailIn } = await import('../evaluationRead'),
    beforeRead = db.prepare('SELECT total_changes() n').get()
  try {
    const { assertEvaluationTraceOwnerIn } = await import('../evaluationJobRead'),
      { TraceRetentionSchema } = await import('../traceRetentionRead'),
      descriptor = TraceRetentionSchema.parse(JSON.parse(trace.retention))
    if (descriptor.schemaVersion !== 'knowledge-evaluation-retention-v1') throw new Error('Expected actual evaluation trace owner')
    expect(() => assertEvaluationTraceOwnerIn(readOnlyAttribution, descriptor)).not.toThrow()
    expect(() => assertEvaluationTraceOwnerIn(readOnlyAttribution, { ...descriptor, executionAttemptId: uuidv7() })).toThrow(
      'TRACE_OWNER_ENDED'
    )
    expect(() => assertEvaluationTraceOwnerIn(readOnlyAttribution, { ...descriptor, manifestId: uuidv7() })).toThrow('TRACE_OWNER_ENDED')
    const unknownProtocol = await readEvaluationDetailIn(readOnlyAttribution, { vaultId, evalRunId: humanReport.evalRunId, pageSize: 1 })
    expect(unknownProtocol.matrix?.frozenN).toBe(2)
    expect(unknownProtocol.reasonCode).toBe('EVALUATION_SCORER_UNCONFIGURED')
    // Missing child registration cannot erase an actual latest human review.
    expect(unknownProtocol.cells.items[0].attribution?.human).toEqual({ state: 'unavailable', version: 2, review: null })
    expect(JSON.stringify(unknownProtocol)).not.toContain(revised.note)
    const remaining = await readEvaluationDetailIn(readOnlyAttribution, {
      vaultId,
      evalRunId: humanReport.evalRunId,
      pageSize: 1,
      cursor: unknownProtocol.cells.nextCursor!
    })
    expect(remaining.cells.items[0].matrixCellId).not.toBe(unknownProtocol.cells.items[0].matrixCellId)
    expect(remaining.cells.nextCursor).toBeNull()
    await expect(
      readEvaluationDetailIn(readOnlyAttribution, {
        vaultId,
        evalRunId: humanReport.evalRunId,
        pageSize: 1,
        status: 'complete',
        cursor: unknownProtocol.cells.nextCursor!
      })
    ).rejects.toThrow('INVALID_INPUT')
    let digest = '',
      channel = ''
    const paged = {
      ...readOnlyAttribution,
      pagination: {
        pageStart: (name: string, current: string, token?: string) => {
          channel = name
          if (!token) {
            digest = current
            return 0
          }
          expect(current).toBe(digest)
          expect(token).toBe('parent-owned-next-page')
          return 1
        },
        nextPage: (name: string, current: string, window: { offset: number; pageSize: number; total: number }) => {
          expect(name).toBe(channel)
          expect(current).toBe(digest)
          return window.offset + window.pageSize < window.total ? 'parent-owned-next-page' : null
        }
      }
    }
    const pageOne = await readEvaluationDetailIn(paged, { vaultId, evalRunId: humanReport.evalRunId, pageSize: 1 })
    const pageTwo = await readEvaluationDetailIn(paged, {
      vaultId,
      evalRunId: humanReport.evalRunId,
      pageSize: 1,
      cursor: pageOne.cells.nextCursor!
    })
    expect(channel).toBe('evaluation_detail')
    expect(pageOne.matrix?.frozenN).toBe(2)
    expect(pageTwo.matrix?.frozenN).toBe(2)
    expect(pageOne.cells.items[0].matrixCellId).toBe(unknownProtocol.cells.items[0].matrixCellId)
    expect(pageTwo.cells.items[0].matrixCellId).toBe(remaining.cells.items[0].matrixCellId)
    expect(db.prepare('SELECT total_changes() n').get()).toEqual(beforeRead)
    expect(readOnlyAttribution.connection.prepare('SELECT total_changes() n').get()).toEqual({ n: 0 })
  } finally {
    readOnlyAttribution.connection.close()
  }
  expect(db.prepare('SELECT * FROM eval_case_results WHERE id=?').get(human.resultId)).toEqual(originalResult)
  expect(JSON.stringify(db.prepare('SELECT * FROM safe_audit_payloads WHERE id=?').get(human.auditId))).not.toContain(
    'Human attribution note'
  )
  const bodiesBefore = (db.prepare('SELECT count(*) n FROM derived_payloads').get() as { n: number }).n
  db.exec(
    "CREATE TRIGGER controlled_attribution_audit_failure BEFORE INSERT ON safe_audit_payloads WHEN NEW.action='review_attribution' BEGIN SELECT RAISE(ABORT,'CONTROLLED_ATTRIBUTION_AUDIT_FAILURE'); END"
  )
  await expect(
    attribution!.reviewEvaluationAttribution(opened(), actor, {
      resultId: human.resultId,
      category: 'context',
      note: 'Must roll back with audit failure',
      expectedVersion: 2
    })
  ).rejects.toThrow('CONTROLLED_ATTRIBUTION_AUDIT_FAILURE')
  db.exec('DROP TRIGGER controlled_attribution_audit_failure')
  expect(db.prepare('SELECT count(*) n FROM derived_payloads').get()).toEqual({ n: bodiesBefore })
  const { readChatTrace } = await import('../traces'),
    { enforceTraceRetention } = await import('../retention')
  expect(readChatTrace(db, vaultId, retrievalTerminal!.traceRefs[0]).state).toBe('available')
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='original'").run()
  const revokedRead = await registeredRead(actor),
    { readFrozenDatasetIn } = await import('../datasetRead'),
    { readExpectedOutcomesIn } = await import('../evalMatrixRead'),
    revokedBefore = db.prepare('SELECT * FROM eval_case_results ORDER BY completion_sequence').all()
  try {
    const collection = await readFrozenDatasetIn(revokedRead, { versionId: dataset.versionId })
    expect(collection.caseIds).toEqual(frozen.caseIds)
    expect(collection.cases.every((value) => value.availability === 'restricted')).toBe(true)
    const observed = readExpectedOutcomesIn(revokedRead.connection, preview.plan.id, {
      dimension: 'evidence',
      currentCases: new Map(
        collection.cases.map((value) => [value.caseId, { availability: value.availability, reasonCode: value.reasonCode }])
      )
    })
    expect(observed.outcomes).toHaveLength(2)
    expect(observed.outcomes?.find((value) => value.resultId === human.resultId)).toMatchObject({
      resultId: human.resultId,
      attributionVersion: 0,
      status: 'invalidated',
      reasonCode: 'RESTRICTED',
      effectiveScore: null
    })
    expect(db.prepare('SELECT * FROM eval_case_results ORDER BY completion_sequence').all()).toEqual(revokedBefore)
    expect(revokedRead.connection.prepare('SELECT total_changes() n').get()).toEqual({ n: 0 })
  } finally {
    revokedRead.connection.close()
  }
  expect(readEvaluationJob(opened(), actor, { jobId: handle.jobId }).allowedActions).toEqual([])
  await expect(evaluationTaskAction(opened(), actor, { vaultId, jobId: handle.jobId, action: 'retry' })).rejects.toThrow('RESTRICTED')
  expect(db.prepare('SELECT status FROM jobs WHERE id=?').get(handle.jobId)).toEqual({ status: 'failed' })
  enforceTraceRetention(db, vaultId)
  expect(await attribution!.readEvaluationAttribution(opened(), actor, human.resultId)).toMatchObject({
    state: 'unavailable',
    version: 2,
    review: null
  })
  await expect(
    attribution!.reviewEvaluationAttribution(opened(), actor, {
      resultId: human.resultId,
      category: 'unknown',
      note: 'No new retention after revocation',
      expectedVersion: 2
    })
  ).rejects.toThrow('RESTRICTED')
  expect(readChatTrace(db, vaultId, retrievalTerminal!.traceRefs[0]).state).toBe('restricted')
  db.prepare("UPDATE sources SET ai_excluded=0 WHERE id='original'").run()
  expect(await attribution!.readEvaluationAttribution(opened(), actor, human.resultId)).toMatchObject({
    state: 'unavailable',
    version: 2,
    review: null
  })
  expect(readChatTrace(db, vaultId, retrievalTerminal!.traceRefs[0]).state).toBe('restricted')

  expect(
    db
      .prepare('SELECT raw_judgment_payload_id,raw_judgment_hash FROM eval_scoring_attempts WHERE execution_attempt_id=?')
      .get(retrievalTerminal!.executionAttemptId)
  ).toEqual({ raw_judgment_payload_id: null, raw_judgment_hash: scored.raw_judgment_hash })
  expect(db.prepare('SELECT count(*) n FROM eval_case_results WHERE attribution_of IS NOT NULL').get()).toEqual({ n: 1 })
})

// The fixture runs several independent queue jobs and durable resumes under one test.
it('runs the production public queue and retries only scoring on the same completed execution', async () => {
  await stopJobsAndWait()
  const runner = await import('../evaluationRunner').catch(() => null)
  expect(runner?.registerEvaluationJob).toBeTypeOf('function')
  const trends = await import('../trends'),
    stopTrends = trends.registerTrendSampling()
  const publicActor = (await import('../../device')).userId(),
    span = {
      rootRef: root,
      originalHash,
      location: { kind: 'text' as const, start: 0, end: original.length, precision: 'exact' as const }
    },
    draft = await saveDatasetDraft(opened(), publicActor, {
      vaultId,
      name: 'Production queue engineering fixture',
      expectedVersion: 0,
      cases: [
        {
          id: uuidv7(),
          question: 'What is the pressure?',
          previousQuestion: 'Read the original.',
          scenario: 'boundary',
          format: 'text',
          scope: [root],
          expectedAnswer: original.toString(),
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
          annotationStatus: 'machine_suggested',
          requiresEvidence: true,
          pendingEvidence: [],
          rubric: { version: 'fixture-v1', criteria: [{ id: uuidv7(), description: 'Pressure', required: true, weight: 1 }] }
        }
      ]
    }),
    confirmed = await confirmDatasetDraft(opened(), publicActor, {
      vaultId,
      draftVersionId: draft.versionId,
      contentHash: draft.contentHash,
      confirmed: true,
      basis: 'Controlled queue engineering fixture; not human quality acceptance.'
    }),
    dataset = await freezeDatasetVersion(opened(), { vaultId, draftVersionId: confirmed.versionId, contentHash: confirmed.contentHash }),
    frozen = await readFrozenDataset(opened(), { versionId: dataset.versionId }),
    gateId = uuidv7(),
    parserId = (
      db.prepare('SELECT parser_profile_id FROM representation_revisions WHERE id=?').get(selected.bundle.revision.id) as {
        parser_profile_id: string
      }
    ).parser_profile_id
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
  let scores = 0,
    pauseNext = false
  const queueJobs: string[] = []
  const stop = registerEvaluationDefinition({
    evaluationMode: 'retrieval',
    resultKind: 'engineering_fixture',
    metricVersion: 'production-runner-fixture-v1',
    judgePromptHash: promptHash,
    judgeParserHash: parserHash,
    dimension: 'evidence',
    unit: 'ratio',
    judgeType: 'deterministic',
    perCellBudget: { ...zero, maxDurationMs: 10000 },
    evaluate: async (lease) => {
      const actual = assertEvaluationScoringLease(lease as Parameters<typeof assertEvaluationScoringLease>[0])
      expect(actual.traceSnapshots).toHaveLength(1)
      scores++
      if (pauseNext) {
        pauseNext = false
        const { taskAction } = await import('../checks')
        expect(await taskAction({ vaultId, jobId: actual.jobId, action: 'pause' })).toMatchObject({ ok: true, data: { status: 'paused' } })
        expect(readEvaluationJob(opened(), publicActor, { jobId: actual.jobId })).toMatchObject({
          status: 'paused',
          executionActive: true,
          allowedActions: ['cancel']
        })
        expect(await taskAction({ vaultId, jobId: actual.jobId, action: 'resume' })).toMatchObject({
          ok: false,
          error: { code: 'TASK_NOT_PAUSABLE' }
        })
      }
      return scores === 1
        ? {
            verdict: {
              status: 'unscored',
              rawScore: null,
              effectiveScore: null,
              caseVerdict: 'unscored',
              reasonCode: 'CONTROLLED_JUDGE_UNAVAILABLE'
            },
            rawJudgment: { observedExecution: actual.executionAttemptId }
          }
        : {
            verdict: { status: 'complete', rawScore: 0, effectiveScore: 0, caseVerdict: 'fail', reasonCode: null },
            rawJudgment: { observedExecution: actual.executionAttemptId }
          }
    }
  })
  try {
    runner!.registerEvaluationJob()
    const publicWork = await import('../evaluationService'),
      preview = await publicWork.previewWork({
        type: 'evaluate',
        plan: {
          type: 'preview',
          datasetVersionId: dataset.versionId,
          baseManifestId: selected.manifest.ref.id,
          candidateManifestId: selected.manifest.ref.id,
          configurations: [
            {
              id: uuidv7(),
              manifestId: selected.manifest.ref.id,
              role: 'baseline',
              strategyHash: payloadHash('selected-fixture'),
              parserProfileId: parserId,
              parserBindings: [],
              modelProfileId: null,
              controlHash: 'a'.repeat(64),
              changedVariables: []
            }
          ],
          repetitions: 1,
          modelProfileId: null,
          modelTarget: null,
          evaluationMode: 'retrieval',
          resultKind: 'engineering_fixture',
          metricVersion: 'production-runner-fixture-v1',
          judgePromptHash: promptHash,
          judgeParserHash: parserHash,
          gatePolicyVersion: gateId,
          budget: zero
        }
      })
    expect(preview.ok).toBe(true)
    if (!preview.ok) throw new Error(preview.error.code)
    const receipt = await publicWork.confirmWork({ previewToken: preview.data.previewToken, idempotencyKey: uuidv7() })
    expect(receipt.ok).toBe(true)
    if (!receipt.ok) throw new Error(receipt.error.code)
    queueJobs.push(receipt.data.jobId)
    startJobs()
    await vi.waitFor(() => expect(db.prepare('SELECT status FROM jobs WHERE id=?').get(receipt.data.jobId)).toEqual({ status: 'done' }))
    const owner = db.prepare('SELECT id,eval_plan_id,status FROM eval_runs WHERE job_id=?').get(receipt.data.jobId) as {
        id: string
        eval_plan_id: string
        status: string
      },
      first = await readEvaluationDetail(opened(), publicActor, { vaultId, evalRunId: owner.id }),
      executionBefore = db.prepare('SELECT * FROM eval_execution_attempts WHERE run_id=?').get(owner.id)
    expect(owner.status).toBe('partial')
    expect(first.metrics?.overall).toMatchObject({ frozenN: 1, completedN: 1, validN: 0, unscoredN: 1, officialValue: null })
    await vi.waitFor(() =>
      expect(db.prepare('SELECT count(*) n FROM quality_trend_snapshots WHERE plan_id=?').get(owner.eval_plan_id)).toEqual({ n: 1 })
    )
    const firstTrends = await trends.readTrendsIn(opened(), publicActor, {
      vaultId,
      planId: owner.eval_plan_id,
      range: { from: Date.now() - 86400000, to: Date.now() + 1 }
    })
    expect(firstTrends.series.find((value) => value.metric === 'evaluation_official')?.points[0].measurement).toMatchObject({
      state: 'unknown',
      value: null,
      denominator: 1,
      sampleCount: 0,
      reasonCode: 'INCOMPLETE_METRIC'
    })
    expect(db.prepare('SELECT count(*) n FROM messages').get()).toEqual({ n: 0 })
    const secondPreview = await publicWork.previewWork({ type: 'evaluate', plan: { type: 'frozen', evalPlanId: owner.eval_plan_id } })
    expect(secondPreview.ok).toBe(true)
    if (!secondPreview.ok) throw new Error(secondPreview.error.code)
    const secondReceipt = await publicWork.confirmWork({ previewToken: secondPreview.data.previewToken, idempotencyKey: uuidv7() })
    expect(secondReceipt.ok).toBe(true)
    if (!secondReceipt.ok) throw new Error(secondReceipt.error.code)
    queueJobs.push(secondReceipt.data.jobId)
    await vi.waitFor(() =>
      expect(db.prepare('SELECT status FROM jobs WHERE id=?').get(secondReceipt.data.jobId)).toEqual({ status: 'done' })
    )
    const secondOwner = db.prepare('SELECT id,status FROM eval_runs WHERE job_id=?').get(secondReceipt.data.jobId) as {
        id: string
        status: string
      },
      second = await readEvaluationDetail(opened(), publicActor, { vaultId, evalRunId: secondOwner.id })
    expect(secondOwner.status).toBe('complete')
    expect(second.metrics?.overall).toMatchObject({ frozenN: 1, validN: 1, unscoredN: 0, diagnosticPartial: 0, officialValue: null })

    const { installKnowledgeLifecycle } = await import('../lifecycle'),
      { chatStorage } = await import('../../ai/chatStorage'),
      { listMessages } = await import('../../ai/chat'),
      { emit } = await import('../../../events'),
      { observeAttachmentChanges } = await import('../../attachments'),
      { enqueue, cancelJob } = await import('../../jobs'),
      { invalidateEvaluationResult } = await import('../evalMatrix'),
      { purgeDerivedScope: purgeLifetimeScope } = await import('../../../db/vectorIndexes'),
      storage = chatStorage(db),
      result = second.cells.items[0].outcome!,
      basisBefore = db.prepare('SELECT * FROM eval_case_results ORDER BY completion_sequence').all(),
      frozenBefore = db.prepare('SELECT * FROM eval_plans WHERE id=?').get(owner.eval_plan_id),
      ordinaryConversationId = uuidv7()
    if (!result.resultId || !result.scoringAttemptId) throw new Error('REAL_COMPLETED_EVALUATION_RESULT_REQUIRED')
    const scoringAttemptId = result.scoringAttemptId
    let stopLifecycle = installKnowledgeLifecycle(db, vaultId)
    const stopAttachmentEvents = observeAttachmentChanges(),
      ordinarySettlement = (conversationId = uuidv7(), notify: 'chat' | 'queue' = 'chat') => {
        const now = Date.now(),
          messageId = uuidv7()
        storage.insertConversation({ id: conversationId, title: 'Independent ordinary turn', createdAt: now, updatedAt: now })
        storage.insertMessage({
          id: messageId,
          conversationId,
          role: 'assistant',
          status: 'done',
          content: 'Controlled ordinary message storage fixture; no model request.',
          context: JSON.stringify({ attachmentSourceIds: [], attachmentNotes: [] }),
          createdAt: now,
          updatedAt: now
        })
        if (notify === 'queue') {
          const backgroundJob = enqueue('index.sync', {}, { runAfter: Date.now() + 60000 })
          cancelJob(backgroundJob)
        } else emit('chat:done', { message: listMessages(conversationId)[0] })
      }
    try {
      ordinarySettlement(uuidv7(), 'queue')
      expect(db.prepare('SELECT status FROM eval_runs WHERE id=?').get(secondOwner.id)).toEqual({ status: 'complete' })
      expect(db.prepare('SELECT status FROM eval_runs WHERE id=?').get(owner.id)).toEqual({ status: 'partial' })
      const epochBefore = db.prepare('SELECT epoch FROM access_policy_revision WHERE singleton=1').get() as { epoch: number }
      ordinarySettlement(ordinaryConversationId)
      const epochAfter = db.prepare('SELECT epoch FROM access_policy_revision WHERE singleton=1').get() as { epoch: number }
      expect(epochAfter.epoch).toBeGreaterThan(epochBefore.epoch)
      expect(db.prepare('SELECT status FROM eval_runs WHERE id=?').get(secondOwner.id)).toEqual({ status: 'complete' })
      // Scoring retry used the first run's genuine completed execution. The
      // selected basis must retain that owner too, without inventing a retry.
      expect(db.prepare('SELECT status FROM eval_runs WHERE id=?').get(owner.id)).toEqual({ status: 'partial' })
      expect((await readEvaluationDetail(opened(), publicActor, { vaultId, evalRunId: secondOwner.id })).metrics?.overall).toMatchObject({
        frozenN: 1,
        validN: 1,
        invalidatedN: 0
      })
      expect(db.prepare('SELECT * FROM eval_case_results ORDER BY completion_sequence').all()).toEqual(basisBefore)
      expect(db.prepare('SELECT * FROM eval_plans WHERE id=?').get(owner.eval_plan_id)).toEqual(frozenBefore)

      const rollback = new Error('ROLLBACK_COMPLETED_EVALUATION_COUNTEREXAMPLE')
      for (const fault of [
        'source',
        'privacy',
        'original',
        'control',
        'gold',
        'trace',
        'scoring',
        'expiry',
        'retention',
        'terminal'
      ] as const) {
        stopLifecycle()
        stopLifecycle = installKnowledgeLifecycle(db, vaultId)
        let restoreClock: (() => void) | undefined
        try {
          expect(() =>
            db.transaction(() => {
              if (fault === 'source') db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='original'").run()
              if (fault === 'privacy') db.prepare("UPDATE sources SET space='attachment' WHERE id='original'").run()
              if (fault === 'original') db.prepare("UPDATE sources SET title='Changed bound original input' WHERE id='original'").run()
              if (fault === 'control')
                db.prepare("INSERT INTO settings(key,value) VALUES('budget',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(
                  JSON.stringify({ perRun: 9, daily: null, monthly: null, currency: 'USD' })
                )
              if (fault === 'gold')
                db.prepare("UPDATE eval_evidence_atoms SET availability='restricted' WHERE dataset_version_id=?").run(frozen.versionId)
              if (fault === 'trace') {
                const trace = db.prepare('SELECT retention FROM rag_runs WHERE id=?').get(result.traceRefs[0]) as { retention: string }
                purgeLifetimeScope(db, { ownerType: 'run', ownerId: result.traceRefs[0], lifecycle: JSON.parse(trace.retention).lifecycle })
              }
              if (fault === 'scoring')
                purgeLifetimeScope(db, { ownerType: 'run', ownerId: scoringAttemptId, lifecycle: 'evaluation-scoring-v1' })
              if (fault === 'expiry') {
                const expiry = db.prepare('SELECT expires_at FROM eval_scoring_attempts WHERE id=?').get(scoringAttemptId) as {
                  expires_at: number
                }
                const clock = vi.spyOn(Date, 'now').mockReturnValue(expiry.expires_at + 1)
                restoreClock = () => clock.mockRestore()
              }
              if (fault === 'retention')
                db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(
                  'knowledgeHealth.traceRetention.v1',
                  JSON.stringify({ enabled: false, maxAgeDays: 30, maxRecords: 5000, maxBytes: 268435456 })
                )
              if (fault === 'terminal') invalidateEvaluationResult(db, result.resultId!, 'RUN_INVALIDATED')
              ordinarySettlement()
              expect(db.prepare('SELECT status FROM eval_runs WHERE id=?').get(secondOwner.id), fault).toEqual({ status: 'invalidated' })
              throw rollback
            })()
          ).toThrow(rollback)
        } finally {
          restoreClock?.()
        }
      }
      expect(db.prepare('SELECT * FROM eval_case_results ORDER BY completion_sequence').all()).toEqual(basisBefore)
    } finally {
      stopAttachmentEvents()
      stopLifecycle()
      storage.deleteConversation(ordinaryConversationId)
    }

    const observedRead = await registeredRead(publicActor),
      { readFrozenDatasetIn } = await import('../datasetRead'),
      { readExpectedOutcomesIn } = await import('../evalMatrixRead'),
      storedBefore = db.prepare('SELECT * FROM eval_case_results ORDER BY completion_sequence').all()
    try {
      const collection = await readFrozenDatasetIn(observedRead, { versionId: frozen.versionId }),
        currentCases = new Map(
          collection.cases.map((value) => [value.caseId, { availability: value.availability, reasonCode: value.reasonCode }])
        ),
        observed = readExpectedOutcomesIn(observedRead.connection, owner.eval_plan_id, { dimension: 'evidence', currentCases })
      expect(observed.outcomes?.[0]).toEqual(second.cells.items[0].outcome)
      expect(observed.outcomes?.[0]).toMatchObject({ attributionVersion: 0, status: 'complete', effectiveScore: 0 })
      const { readEvaluationCostIn } = await import('../evaluationAnalysisRead')
      expect(await readEvaluationCostIn(observedRead, { vaultId, evalRunId: secondOwner.id })).toMatchObject({
        actualModelUsd: { state: 'unknown', value: null },
        reservationUpperBoundUsd: { state: 'known', value: 0 },
        reservedPhysicalCalls: { state: 'known', value: 0 },
        reservationIsActualCost: false
      })
      const expiry = db
        .prepare(
          `SELECT max(s.expires_at) value FROM eval_scoring_attempts s
        JOIN eval_execution_attempts e ON e.id=s.execution_attempt_id JOIN eval_runs r ON r.id=e.run_id WHERE r.eval_plan_id=?`
        )
        .get(owner.eval_plan_id) as { value: number }
      expect(expiry.value).toBeTypeOf('number')
      const expired = readExpectedOutcomesIn(observedRead.connection, owner.eval_plan_id, {
        dimension: 'evidence',
        currentCases,
        now: expiry.value + 1
      })
      expect(expired.outcomes?.[0]).toMatchObject({
        resultId: observed.outcomes?.[0].resultId,
        attributionVersion: 0,
        status: 'invalidated',
        effectiveScore: null,
        reasonCode: 'SCORING_EXPIRED'
      })
      expect(db.prepare('SELECT * FROM eval_case_results ORDER BY completion_sequence').all()).toEqual(storedBefore)
      expect(observedRead.connection.prepare('SELECT total_changes() n').get()).toEqual({ n: 0 })
    } finally {
      observedRead.connection.close()
    }
    await vi.waitFor(() =>
      expect(db.prepare('SELECT count(*) n FROM quality_trend_snapshots WHERE plan_id=?').get(owner.eval_plan_id)).toEqual({ n: 2 })
    )
    const secondTrends = await trends.readTrendsIn(opened(), publicActor, {
      vaultId,
      planId: owner.eval_plan_id,
      range: { from: Date.now() - 86400000, to: Date.now() + 1 }
    })
    expect(secondTrends.series.find((value) => value.metric === 'evaluation_diagnostic')?.points.at(-1)?.measurement).toMatchObject({
      state: 'known',
      value: 0,
      denominator: 1,
      sampleCount: 1
    })
    expect(
      secondTrends.series.find((value) => value.metric === 'evaluation_official')?.points.every((value) => value.measurement.value === null)
    ).toBe(true)
    const analysis = await import('../evaluationAnalysis')
    expect(await analysis.readEvaluationCost(opened(), publicActor, { vaultId, evalRunId: secondOwner.id })).toMatchObject({
      scope: 'all_plan_attempts',
      actualModelUsd: { state: 'known', value: 0, unit: 'USD' },
      reservationUpperBoundUsd: { state: 'known', value: 0 },
      reservedPhysicalCalls: { state: 'known', value: 0 },
      reservationIsActualCost: false
    })
    expect(db.prepare('SELECT * FROM eval_execution_attempts WHERE run_id=?').get(owner.id)).toEqual(executionBefore)
    expect(
      db
        .prepare('SELECT count(*) n FROM eval_execution_attempts e JOIN eval_runs r ON r.id=e.run_id WHERE r.eval_plan_id=?')
        .get(owner.eval_plan_id)
    ).toEqual({ n: 1 })
    expect(
      db.prepare('SELECT count(*) n FROM eval_scoring_attempts WHERE execution_attempt_id=?').get((executionBefore as { id: string }).id)
    ).toEqual({ n: 2 })
    expect(scores).toBe(2)
    const thirdPreview = await publicWork.previewWork({ type: 'evaluate', plan: { type: 'frozen', evalPlanId: owner.eval_plan_id } })
    if (!thirdPreview.ok) throw new Error(thirdPreview.error.code)
    const thirdReceipt = await publicWork.confirmWork({ previewToken: thirdPreview.data.previewToken, idempotencyKey: uuidv7() })
    if (!thirdReceipt.ok) throw new Error(thirdReceipt.error.code)
    queueJobs.push(thirdReceipt.data.jobId)
    await vi.waitFor(() =>
      expect(db.prepare('SELECT status FROM jobs WHERE id=?').get(thirdReceipt.data.jobId)).toEqual({ status: 'done' })
    )
    expect(scores).toBe(2)
    expect(
      db
        .prepare('SELECT count(*) n FROM eval_execution_attempts e JOIN eval_runs r ON r.id=e.run_id WHERE r.eval_plan_id=?')
        .get(owner.eval_plan_id)
    ).toEqual({ n: 1 })
    const captured = await captureEvaluationExecutionPlan(opened(), publicActor, owner.eval_plan_id)
    pauseNext = true
    const pausedPreview = await publicWork.previewWork({ type: 'evaluate', plan: captured.request })
    if (!pausedPreview.ok) throw new Error(pausedPreview.error.code)
    const pausedReceipt = await publicWork.confirmWork({ previewToken: pausedPreview.data.previewToken, idempotencyKey: uuidv7() })
    if (!pausedReceipt.ok) throw new Error(pausedReceipt.error.code)
    queueJobs.push(pausedReceipt.data.jobId)
    await vi.waitFor(() => {
      expect(db.prepare('SELECT status FROM jobs WHERE id=?').get(pausedReceipt.data.jobId)).toEqual({ status: 'paused' })
      expect(isJobExecutionActive(db, pausedReceipt.data.jobId)).toBe(false)
    })
    const pausedRun = db
      .prepare('SELECT id,active_scoring_id,active_scoring_execution_id,judge_reserved_calls FROM eval_runs WHERE job_id=?')
      .get(pausedReceipt.data.jobId) as { id: string; active_scoring_id: string; active_scoring_execution_id: string }
    expect(pausedRun.active_scoring_id).toBeTruthy()
    expect(pausedRun).toMatchObject({ judge_reserved_calls: 0 })
    expect(db.prepare('SELECT count(*) n FROM eval_scoring_attempts WHERE id=?').get(pausedRun.active_scoring_id)).toEqual({ n: 0 })
    const { taskAction } = await import('../checks')
    expect(readEvaluationJob(opened(), publicActor, { jobId: pausedReceipt.data.jobId })).toMatchObject({
      status: 'paused',
      executionActive: false,
      allowedActions: ['resume', 'cancel']
    })
    expect(await taskAction({ vaultId, jobId: pausedReceipt.data.jobId, action: 'resume' })).toMatchObject({
      ok: true,
      data: { status: 'queued' }
    })
    await vi.waitFor(() =>
      expect(db.prepare('SELECT status FROM jobs WHERE id=?').get(pausedReceipt.data.jobId)).toEqual({ status: 'done' })
    )
    expect(db.prepare('SELECT status,judge_reserved_calls FROM eval_scoring_attempts WHERE id=?').get(pausedRun.active_scoring_id)).toEqual(
      { status: 'interrupted', judge_reserved_calls: 0 }
    )
    expect(db.prepare('SELECT status,active_scoring_id FROM eval_runs WHERE id=?').get(pausedRun.id)).toEqual({
      status: 'complete',
      active_scoring_id: null
    })
    expect(readEvaluationJob(opened(), publicActor, { jobId: pausedReceipt.data.jobId })).toMatchObject({
      status: 'complete',
      executionActive: false,
      allowedActions: []
    })
    expect(
      db.prepare('SELECT count(*) n FROM eval_scoring_attempts WHERE execution_attempt_id=?').get(pausedRun.active_scoring_execution_id)
    ).toEqual({ n: 2 })
    expect(db.prepare('SELECT count(*) n FROM eval_execution_attempts WHERE run_id=?').get(pausedRun.id)).toEqual({ n: 1 })
    expect(scores).toBe(4)
    const { purgeDerivedScope } = await import('../../../db/vectorIndexes'),
      completedScore = db
        .prepare("SELECT id,raw_judgment_hash FROM eval_scoring_attempts WHERE owner_run_id=? AND status='complete'")
        .get(pausedRun.id) as { id: string; raw_judgment_hash: string }
    purgeDerivedScope(db, { ownerType: 'run', ownerId: completedScore.id, lifecycle: 'evaluation-scoring-v1' })
    const lostRaw = await readEvaluationDetail(opened(), publicActor, { vaultId, evalRunId: pausedRun.id })
    expect(lostRaw.metrics?.overall).toMatchObject({ frozenN: 1, validN: 0, invalidatedN: 1, officialValue: null })
    expect(
      db.prepare('SELECT raw_judgment_payload_id,raw_judgment_hash FROM eval_scoring_attempts WHERE id=?').get(completedScore.id)
    ).toEqual({ raw_judgment_payload_id: null, raw_judgment_hash: completedScore.raw_judgment_hash })
    // These faults run after the real canonical reader returns. No owner,
    // source reader or result is replaced by a fabricated successful response.
    stopTrends()
    await stopJobsAndWait()
    const evaluationModule = await import('../evaluation'),
      canonicalRead = evaluationModule.readEvaluation,
      beforeFaults = db.prepare('SELECT count(*) n FROM quality_trend_snapshots').get()
    for (const fault of ['source_epoch', 'job_bytes', 'connection', 'cancel'] as const) {
      const cancellation = new AbortController()
      db.exec('BEGIN')
      const intercepted = vi.spyOn(evaluationModule, 'readEvaluation').mockImplementationOnce(async (...args) => {
        const result = await canonicalRead(...args)
        if (fault === 'source_epoch') db.prepare("UPDATE sources SET title='Changed after canonical capture' WHERE id='original'").run()
        if (fault === 'job_bytes') db.prepare("UPDATE jobs SET payload=payload||' ' WHERE id=?").run(pausedReceipt.data.jobId)
        if (fault === 'connection') fixture.connection = null
        if (fault === 'cancel') cancellation.abort(new Error('CANCELED'))
        return result
      })
      try {
        await expect(trends.captureTerminalTrendSnapshot(pausedReceipt.data.jobId, cancellation.signal)).rejects.toThrow(
          fault === 'source_epoch'
            ? 'STALE_INPUT'
            : fault === 'job_bytes'
              ? 'TREND_JOB_CHANGED'
              : fault === 'connection'
                ? 'WRONG_VAULT'
                : 'CANCELED'
        )
      } finally {
        intercepted.mockRestore()
        fixture.connection = db
        db.exec('ROLLBACK')
      }
      expect(db.prepare('SELECT count(*) n FROM quality_trend_snapshots').get()).toEqual(beforeFaults)
    }
  } finally {
    stopTrends()
    // A failed assertion can leave a durable job eligible for restart. This
    // case owns its receipts and the next case installs a different runner.
    try {
      for (const jobId of queueJobs) cancelJob(jobId)
    } finally {
      await stopJobsAndWait()
      stop()
    }
  }
}, 45_000)

// This case executes multiple queue lifetimes and provider/judge stages.
// Its outer Vitest deadline covers their cumulative cost under worker load.
it('keeps the live frozen reader across queue notifications and rejects edited answers before separate judging', async () => {
  await stopJobsAndWait()
  const { installKnowledgeLifecycle } = await import('../lifecycle')
  const { emit } = await import('../../../events')
  const unrelatedSource = uuidv7()
  db.prepare('INSERT INTO sources(id,title,kind,accessed_at,created_at,updated_at) VALUES(?,?,?,1,1,1)').run(
    unrelatedSource,
    'Unrelated lifecycle source',
    'file'
  )
  let stopLifecycle = () => {}
  const span = {
      rootRef: root,
      originalHash,
      location: { kind: 'text' as const, start: 0, end: original.length, precision: 'exact' as const }
    },
    draft = await saveDatasetDraft(opened(), actor, {
      vaultId,
      name: 'Actual answer integrity fixture',
      expectedVersion: 0,
      cases: [
        {
          id: uuidv7(),
          question: 'What is the pressure?',
          previousQuestion: 'Read the original.',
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
          annotationStatus: 'machine_suggested',
          requiresEvidence: true,
          pendingEvidence: [],
          rubric: { version: 'fixture-v1', criteria: [{ id: uuidv7(), description: 'Pressure', required: true, weight: 1 }] }
        }
      ]
    }),
    confirmed = await confirmDatasetDraft(opened(), actor, {
      vaultId,
      draftVersionId: draft.versionId,
      contentHash: draft.contentHash,
      confirmed: true,
      basis: 'Controlled SDK engineering fixture; not quality acceptance.'
    }),
    dataset = await freezeDatasetVersion(opened(), { vaultId, draftVersionId: confirmed.versionId, contentHash: confirmed.contentHash }),
    frozen = await readFrozenDataset(opened(), { versionId: dataset.versionId }),
    gateId = uuidv7(),
    parserId = (
      db.prepare('SELECT parser_profile_id FROM representation_revisions WHERE id=?').get(selected.bundle.revision.id) as {
        parser_profile_id: string
      }
    ).parser_profile_id,
    answerBudget = { maxTokens: 1000000, maxModelCalls: 4, maxDurationMs: 100000, maxCost: 10, currency: 'USD' }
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
  db.prepare(
    "INSERT INTO providers(id,kind,name,base_url,api_key_enc,models,model_caps,created_at,updated_at) VALUES('scoring-answer-fixture','deepseek','Engineering SDK','https://api.deepseek.com',?,'[\"deepseek-flash\"]','{}',1,1)"
  ).run(Buffer.from(fixture.answerKey))
  db.prepare("INSERT INTO settings(key,value) VALUES('ai',?)").run(
    JSON.stringify({ chat: { providerId: 'scoring-answer-fixture', model: 'deepseek-flash' } })
  )
  db.prepare("INSERT INTO settings(key,value) VALUES('budget',?)").run(
    JSON.stringify({ perRun: 10, daily: null, monthly: null, currency: 'USD' })
  )
  const stop = registerEvaluationDefinition({
    evaluationMode: 'answer',
    resultKind: 'engineering_fixture',
    metricVersion: 'scoring-answer-integrity-v1',
    judgePromptHash: promptHash,
    judgeParserHash: parserHash,
    dimension: 'evidence',
    unit: 'ratio',
    judgeType: 'deterministic',
    perCellBudget: { ...answerBudget, maxCost: 1 },
    evaluate: (lease) => {
      const input = assertEvaluationScoringLease(lease as Parameters<typeof assertEvaluationScoringLease>[0])
      expect(input.answerHash).toBe(payloadHash(input.answer!))
      return {
        verdict: { status: 'unscored', rawScore: null, effectiveScore: null, caseVerdict: 'unscored', reasonCode: 'ENGINEERING_UNSCORED' },
        rawJudgment: null
      }
    }
  })
  const { prepareEvaluationChat, stopAll } = await import('../../ai/chat')
  stopChat = stopAll
  fixture.modelEnabled = true
  try {
    let failure: unknown, settled!: () => void
    const done = new Promise<void>((resolve) => (settled = resolve)),
      preview = await previewEvaluation(
        opened(),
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
              strategyHash: payloadHash('selected-fixture'),
              parserProfileId: parserId,
              parserBindings: [],
              modelProfileId: null,
              controlHash: 'a'.repeat(64),
              changedVariables: []
            }
          ],
          repetitions: 1,
          modelProfileId: null,
          modelTarget: { providerId: 'scoring-answer-fixture', model: 'deepseek-flash', effort: 'off' },
          evaluationMode: 'answer',
          resultKind: 'engineering_fixture',
          metricVersion: 'scoring-answer-integrity-v1',
          judgePromptHash: promptHash,
          judgeParserHash: parserHash,
          gatePolicyVersion: gateId,
          budget: answerBudget
        },
        { executionPolicy: captureEvaluationChatControl().descriptor }
      )
    registerJobKind('knowledge.evaluate', {
      executionOwner: true,
      pausable: true,
      durableOwner: evaluationDurableJobOwner,
      maxAttempts: 1,
      title: () => 'Answer integrity fixture',
      run: async (payload, ctx) => {
        try {
          const lease = await claimEvaluationCell(opened(), ctx.executionLease!, {
              evalRunId: payload.evalRunId,
              matrixCellId: (db.prepare('SELECT id FROM eval_expected_matrix WHERE plan_id=?').get(preview.plan.id) as { id: string }).id,
              signal: ctx.signal!
            }),
            prepared = prepareEvaluationChat(
              {
                conversationId: null,
                text: 'What is the pressure?',
                providerId: 'scoring-answer-fixture',
                model: 'deepseek-flash',
                effort: 'off'
              },
              lease
            )
          const { observeAttachmentChanges } = await import('../../attachments'),
            { enqueue, cancelJob } = await import('../../jobs'),
            stopAttachmentEvents = observeAttachmentChanges(),
            read = () =>
              createRequestReadSession(
                opened(),
                {
                  conversationId: prepared.identity.conversationId,
                  requestedHardScope: [root],
                  purpose: 'local_preview',
                  sink: { type: 'local' },
                  queryEmbeddingSink: null,
                  constraints: [],
                  currentSupplements: []
                },
                { fixedManifest: lease }
              ),
            reader = read()
          let backgroundJob: string | undefined
          try {
            // Main's real job notification fans out through attachments after
            // this cell's validated conversation/context writes advanced ACLs.
            backgroundJob = enqueue('index.sync', {}, { runAfter: Date.now() + 60000 })
            expect(db.prepare('SELECT status FROM eval_runs WHERE id=?').get(payload.evalRunId)).toEqual({ status: 'running' })
            expect(reader.released).toBe(false)
            expect(() => reader.assertCurrent()).not.toThrow()
            expect(assertEvaluationCellLease(lease).executionAttemptId).toBeTruthy()
            expect(reader.durable?.readRoot(root).revision.sourceIR).toBeTruthy()
            const rollback = new Error('ROLLBACK_LIVE_READER_REVOCATION')
            for (const fault of ['exclude', 'privacy', 'delete', 'scope', 'permission', 'configuration', 'gold'] as const) {
              const revoked = read()
              try {
                expect(() =>
                  db.transaction(() => {
                    if (fault === 'exclude') db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='original'").run()
                    if (fault === 'privacy') db.prepare("UPDATE sources SET space='attachment' WHERE id='original'").run()
                    if (fault === 'delete') db.prepare("UPDATE sources SET deleted_at=2 WHERE id='original'").run()
                    if (fault === 'scope')
                      db.prepare('UPDATE conversations SET scope=? WHERE id=?').run(
                        JSON.stringify({ type: 'none' }),
                        prepared.identity.conversationId
                      )
                    if (fault === 'permission') db.prepare('UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1').run()
                    if (fault === 'configuration')
                      db.prepare("UPDATE settings SET value=? WHERE key='ai'").run(
                        JSON.stringify({ chat: { providerId: null, model: null } })
                      )
                    if (fault === 'gold')
                      db.prepare("UPDATE eval_evidence_atoms SET availability='restricted' WHERE dataset_version_id=?").run(
                        dataset.versionId
                      )
                    emit('attachments:changed', { sourceIds: ['original'], conversationId: prepared.identity.conversationId })
                    expect(revoked.released, fault).toBe(true)
                    expect(() => revoked.assertCurrent(), fault).toThrow()
                    expect(() => assertEvaluationCellLease(lease), fault).toThrow()
                    throw rollback
                  })()
                ).toThrow(rollback)
              } finally {
                revoked.release()
                stopLifecycle()
                stopLifecycle = installKnowledgeLifecycle(db, vaultId)
              }
            }
          } finally {
            if (backgroundJob) cancelJob(backgroundJob)
            reader.release()
            stopAttachmentEvents()
          }
          const terminal = await prepared.run(),
            outcome = (await import('../../ai/chat')).readEvaluationChatTerminal(terminal)
          expect(outcome.traceRunId).not.toBeNull()
          expect(db.prepare('SELECT count(*) n FROM model_evidence_attempts WHERE run_id=?').get(outcome.traceRunId)).toEqual({ n: 1 })
          const execution = await import('../evaluationExecution')
          expect(execution.settlingEvaluationRuns(db, vaultId)).toContain(payload.evalRunId)
          expect(execution.settlingEvaluationRuns(db, 'another-vault')).toEqual([])
          const rollback = new Error('ROLLBACK_AUTHORITY_COUNTEREXAMPLE')
          for (const mutation of [
            'UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1',
            "UPDATE sources SET ai_excluded=1 WHERE id='original'"
          ])
            expect(() =>
              db.transaction(() => {
                db.prepare(mutation).run()
                expect(execution.settlingEvaluationRuns(db, vaultId)).toEqual([])
                throw rollback
              })()
            ).toThrow(rollback)
          for (const mutation of [
            () => {
              const before = db.prepare('SELECT epoch FROM access_policy_revision WHERE singleton=1').get()
              db.prepare('UPDATE sources SET title=? WHERE id=?').run('Changed unrelated title', unrelatedSource)
              expect(db.prepare('SELECT epoch FROM access_policy_revision WHERE singleton=1').get()).toEqual(before)
              // This real source epoch is outside the cell's bound inputs.
              expect(execution.settlingEvaluationRuns(db, vaultId)).toContain(payload.evalRunId)
              emit('sources:changed', { id: unrelatedSource })
            },
            () => emit('chat:conversations-ended')
          ]) {
            try {
              expect(() =>
                db.transaction(() => {
                  mutation()
                  expect(db.prepare('SELECT status FROM eval_runs WHERE id=?').get(payload.evalRunId)).toEqual({ status: 'invalidated' })
                  throw rollback
                })()
              ).toThrow(rollback)
            } finally {
              // SQLite rolls back the counterexample, so reset the real
              // subscription's in-memory mutation stamp to that restored DB.
              stopLifecycle()
              stopLifecycle = installKnowledgeLifecycle(db, vaultId)
            }
          }
          const finished = await execution.finishEvaluationChatCell(lease, terminal)
          expect(finished.status).toBe('complete')
          expect(finished.authorizationObservation.state).toBe('complete')
          expect(execution.settlingEvaluationRuns(db, vaultId)).toEqual([])
          const scoring = await claimEvaluationScoring(opened(), ctx.executionLease!, {
            evalRunId: payload.evalRunId,
            executionAttemptId: finished.executionAttemptId,
            signal: ctx.signal!
          })
          await executeEvaluationScoring(scoring)
          const before = db.prepare('SELECT answer_hash FROM eval_execution_attempts WHERE id=?').get(finished.executionAttemptId)
          db.prepare('UPDATE messages SET content=? WHERE id=?').run(
            'Edited assistant body under the same ID',
            prepared.identity.assistantMessageId
          )
          await expect(
            claimEvaluationScoring(opened(), ctx.executionLease!, {
              evalRunId: payload.evalRunId,
              executionAttemptId: finished.executionAttemptId,
              signal: ctx.signal!
            })
          ).rejects.toThrow('EVALUATION_ANSWER_CHANGED')
          expect(db.prepare('SELECT answer_hash FROM eval_execution_attempts WHERE id=?').get(finished.executionAttemptId)).toEqual(before)
          expect(
            db.prepare('SELECT count(*) n FROM eval_scoring_attempts WHERE execution_attempt_id=?').get(finished.executionAttemptId)
          ).toEqual({ n: 1 })
        } catch (error) {
          failure = error
          throw error
        } finally {
          settled()
        }
      }
    })
    stopLifecycle = installKnowledgeLifecycle(db, vaultId)
    const receipt = await confirmEvaluationWork(opened(), actor, { previewToken: preview.previewToken, idempotencyKey: uuidv7() })
    startJobs()
    await done
    if (failure) throw failure
    await vi.waitFor(() => expect(isJobExecutionActive(db, receipt.jobId)).toBe(false))
    expect(fixture.modelRequests).toBe(1)
    await stopJobsAndWait()
    const captured = await captureEvaluationExecutionPlan(opened(), actor, preview.plan.id),
      earlyPreview = await previewEvaluation(opened(), actor, captured.request, {
        executionPolicy: captureEvaluationChatControl().descriptor
      })
    let earlyFailure: unknown, earlySettled!: () => void
    const earlyDone = new Promise<void>((resolve) => (earlySettled = resolve))
    registerJobKind('knowledge.evaluate', {
      executionOwner: true,
      pausable: true,
      durableOwner: evaluationDurableJobOwner,
      maxAttempts: 1,
      title: () => 'Premature settlement counterexample',
      run: async (payload, ctx) => {
        let reader: ReturnType<typeof createRequestReadSession> | undefined
        try {
          const lease = await claimEvaluationCell(opened(), ctx.executionLease!, {
              evalRunId: payload.evalRunId,
              matrixCellId: (db.prepare('SELECT id FROM eval_expected_matrix WHERE plan_id=?').get(earlyPreview.plan.id) as { id: string })
                .id,
              signal: ctx.signal!
            }),
            prepared = prepareEvaluationChat(
              {
                conversationId: null,
                text: 'What is the pressure?',
                providerId: 'scoring-answer-fixture',
                model: 'deepseek-flash',
                effort: 'off'
              },
              lease
            ),
            execution = await import('../evaluationExecution'),
            { listMessages } = await import('../../ai/chat')
          reader = createRequestReadSession(
            opened(),
            {
              conversationId: prepared.identity.conversationId,
              requestedHardScope: [root],
              purpose: 'local_preview',
              sink: { type: 'local' },
              queryEmbeddingSink: null,
              constraints: [],
              currentSupplements: []
            },
            { fixedManifest: lease }
          )
          expect(execution.activeEvaluationRuns(db, vaultId)).toContain(payload.evalRunId)
          expect(execution.settlingEvaluationRuns(db, vaultId)).toEqual([])
          emit('chat:done', {
            message: listMessages(prepared.identity.conversationId).find((message) => message.id === prepared.identity.assistantMessageId)!
          })
          expect(db.prepare('SELECT status FROM eval_runs WHERE id=?').get(payload.evalRunId)).toEqual({ status: 'invalidated' })
          expect(reader.released).toBe(true)
          expect(() => reader!.assertCurrent()).toThrow()
          execution.failEvaluationCell(lease, 'blocked')
        } catch (error) {
          earlyFailure = error
          throw error
        } finally {
          reader?.release()
          earlySettled()
        }
      }
    })
    stopLifecycle()
    stopLifecycle = installKnowledgeLifecycle(db, vaultId)
    const early = await confirmEvaluationWork(opened(), actor, { previewToken: earlyPreview.previewToken, idempotencyKey: uuidv7() })
    startJobs()
    await earlyDone
    if (earlyFailure) throw earlyFailure
    await vi.waitFor(() => expect(isJobExecutionActive(db, early.jobId)).toBe(false))
    expect(fixture.modelRequests).toBe(1)
    await stopJobsAndWait()
    db.prepare(
      "INSERT INTO providers(id,kind,name,base_url,api_key_enc,models,model_caps,created_at,updated_at) VALUES('configured-separate-judge','deepseek','Separate explicit judge','https://api.deepseek.com',?,'[\"deepseek-flash\"]','{}',1,1)"
    ).run(Buffer.from(fixture.judgeKey))
    emit('providers:changed')
    const publicActor = (await import('../../device')).userId(),
      { configureEvaluationDefinition, previewConfiguredEvaluationWork } = await import('../evaluationDefinitions'),
      configured = configureEvaluationDefinition(opened(), publicActor, {
        vaultId,
        judgeTarget: { providerId: 'configured-separate-judge', model: 'deepseek-flash', effort: 'off' },
        generationBudget: { ...answerBudget, maxCost: 1 },
        judgeBudget: { ...answerBudget, maxModelCalls: 1, maxCost: 0.25 }
      }),
      configuredGate = uuidv7(),
      { registerEvaluationJob } = await import('../evaluationRunner'),
      publicWork = await import('../evaluationService')
    db.prepare(
      'INSERT INTO quality_gate_policies(id,policy_version,mandatory_checks,must_pass_case_rules,scenario_thresholds,sample_rules,created_at) VALUES(?,?,?,?,?,?,1)'
    ).run(
      configuredGate,
      'configured-fixture-v1',
      '["integrity","coverage"]',
      JSON.stringify([{ caseId: frozen.caseIds[0], metric: 'answer_quality', direction: 'at_least', threshold: 1, minimumSamples: 1 }]),
      '[]',
      '{}'
    )
    registerEvaluationJob()
    const simplifiedRequest = {
        vaultId,
        datasetVersionId: dataset.versionId,
        candidateManifestId: selected.manifest.ref.id,
        configurationId: configured.configurationId,
        generationTarget: { providerId: 'scoring-answer-fixture', model: 'deepseek-flash', effort: 'off' },
        repetitions: 1,
        budget: { ...answerBudget, maxTokens: 2000000, maxModelCalls: 5, maxDurationMs: 200000 },
        gatePolicyVersion: configuredGate
      },
      configuredPreview = await previewConfiguredEvaluationWork(opened(), publicActor, simplifiedRequest)
    expect(configuredPreview.evaluation?.plan).toMatchObject({
      metricVersion: configured.metricVersion,
      configurations: [{ role: 'baseline', manifestId: selected.manifest.ref.id, parserBindingN: 1 }]
    })
    expect(configuredPreview.work.type).toBe('evaluate')
    const beforeCompare = db.prepare('SELECT count(*) n FROM jobs').get(),
      candidate = publishSelectedCorpus(db, vaultId, [{ root, units: [{ nativeId: 'segment', text: 'Actual candidate projection' }] }]),
      compared = await previewConfiguredEvaluationWork(opened(), publicActor, {
        ...simplifiedRequest,
        candidateManifestId: candidate.manifest.ref.id,
        budget: { ...simplifiedRequest.budget, maxTokens: 4000000, maxModelCalls: 10, maxDurationMs: 400000 }
      })
    expect(compared.evaluation?.matrix).toMatchObject({ frozenN: 2, configurationCount: 2 })
    expect(compared.baseManifestId).toBe(candidate.manifest.baseManifestId)
    expect(db.prepare('SELECT count(*) n FROM jobs').get()).toEqual(beforeCompare)
    expect(fixture.modelRequests).toBe(1)
    const configuredReceipt = await publicWork.confirmWork({ previewToken: configuredPreview.previewToken, idempotencyKey: uuidv7() })
    if (!configuredReceipt.ok) throw new Error(configuredReceipt.error.code)
    startJobs()
    await vi.waitFor(
      () => expect(db.prepare('SELECT status FROM jobs WHERE id=?').get(configuredReceipt.data.jobId)).toEqual({ status: 'done' }),
      { timeout: 10000 }
    )
    const configuredRun = db
        .prepare('SELECT id,status,generation_reserved_calls,judge_reserved_calls FROM eval_runs WHERE job_id=?')
        .get(configuredReceipt.data.jobId) as { id: string },
      scored = db.prepare('SELECT s.* FROM eval_scoring_attempts s WHERE s.owner_run_id=?').get(configuredRun.id) as {
        id: string
        raw_judgment_payload_id: string
        raw_judgment_hash: string
      },
      { readDerivedPayload } = await import('../../../db/derivedPayloads'),
      raw = readDerivedPayload(db, scored.raw_judgment_payload_id, {
        ownerType: 'run',
        ownerId: scored.id,
        lifecycle: 'evaluation-scoring-v1'
      })
    expect(configuredRun).toMatchObject({ status: 'partial', generation_reserved_calls: 1, judge_reserved_calls: 1 })
    assertReviewPayloadOwnership(db, 'eval_scoring_attempts', scored.id, 'raw_judgment_payload_id')
    const analysis = await import('../evaluationAnalysis'),
      costInput = { vaultId, evalRunId: configuredRun.id },
      measuredCost = await analysis.readEvaluationCost(opened(), publicActor, costInput),
      usage = db
        .prepare(
          `SELECT id,run_id,purpose,cost FROM ai_usage WHERE run_id=?
          OR run_id IN (SELECT id FROM eval_execution_attempts WHERE run_id=?) ORDER BY purpose`
        )
        .all(scored.id, configuredRun.id) as { id: string; run_id: string; purpose: string; cost: number }[]
    expect(usage.map(({ purpose }) => purpose)).toEqual(['knowledge-evaluation-judge', 'knowledge.evaluate'])
    expect(usage.every(({ cost }) => typeof cost === 'number' && cost > 0)).toBe(true)
    expect(measuredCost).toMatchObject({
      actualModelUsd: { state: 'known', value: usage.reduce((total, row) => total + row.cost, 0), unit: 'USD' },
      reservedPhysicalCalls: { state: 'known', value: 2 },
      reservationIsActualCost: false
    })
    expect(measuredCost.reservationUpperBoundUsd.state).toBe('known')
    const judgeUsage = usage.find((row) => row.run_id === scored.id)!
    db.prepare('UPDATE ai_usage SET run_id=NULL WHERE id=?').run(judgeUsage.id)
    try {
      expect((await analysis.readEvaluationCost(opened(), publicActor, costInput)).actualModelUsd).toEqual({
        state: 'unknown',
        value: null,
        reasonCode: 'ACTUAL_MODEL_COST_NOT_BOUND'
      })
    } finally {
      db.prepare('UPDATE ai_usage SET run_id=? WHERE id=?').run(scored.id, judgeUsage.id)
    }
    expect(scored).toMatchObject({ status: 'unscored', judge_type: 'model', judge_reserved_calls: 1 })
    expect(raw?.toString()).toContain('ENGINEERING_MALFORMED_CONFIGURED_JUDGE')

    const { readEvaluationDetailIn } = await import('../evaluationRead')
    const { readEvaluationCostIn, readEvaluationBreakdownIn } = await import('../evaluationAnalysisRead')
    const { listEvaluationDefinitionsIn } = await import('../evaluationDefinitionRead')
    const { createRegisteredReadAccess } = await import('../registeredReadAccess')
    const { readHealthRegistry, registryDigest } = await import('../vaultRegistryRead')
    const readonly = openKnowledgeConnection(join(fixture.dir, 'jiwei.db'), { readonly: true })
    readonly.pragma('query_only=ON')
    readonly.pragma('trusted_schema=OFF')
    const configFile = join(fixture.dir, 'jiwei-config.json'),
      access = createRegisteredReadAccess(readonly, configFile, vaultId, registryDigest(readHealthRegistry(configFile))),
      runtime = {
        connection: readonly,
        vaultId,
        actor: publicActor,
        assertNamespace: () => {
          access.policyStamp()
          return assertKnowledgeConnection(readonly)
        },
        createAccess: () => access
      },
      changes = db.prepare('SELECT total_changes() n').get()
    try {
      const detail = await readEvaluationDetailIn(runtime, { vaultId, evalRunId: configuredRun.id, pageSize: 1 })
      expect(detail.plan?.caseCount).toBe(1)
      expect(detail.matrix?.frozenN).toBe(1)
      expect(detail.cells.items).toHaveLength(1)
      expect(detail.cells.items[0].executionAttempts).toHaveLength(1)
      expect(detail.cells.items[0].scoringAttempts).toHaveLength(1)
      expect(detail.reasonCode).toBe('EVALUATION_CONTROL_UNAVAILABLE')
      expect(detail.metrics).toBeNull()
      expect(await readEvaluationCostIn(runtime, { vaultId, evalRunId: configuredRun.id })).toEqual(measuredCost)
      expect(await readEvaluationBreakdownIn(runtime, { vaultId, evalRunId: configuredRun.id, groupBy: 'scenario' })).toMatchObject({
        total: { state: 'unknown', value: null, reasonCode: 'EVALUATION_CONTROL_UNAVAILABLE' }
      })
      const definitions = listEvaluationDefinitionsIn(runtime, { vaultId, pageSize: 1 })
      expect(definitions.items).toHaveLength(1)
      expect(definitions.items[0]).toMatchObject({
        metricVersion: configured.metricVersion,
        registration: { state: 'unconfigured', reasonCode: 'EVALUATION_PROTOCOL_UNAVAILABLE' }
      })
      expect(db.prepare('SELECT total_changes() n').get()).toEqual(changes)
      expect(readonly.prepare('SELECT total_changes() n').get()).toEqual({ n: 0 })
      await expect(readEvaluationDetailIn({ ...runtime, actor: 'wrong-actor' }, { vaultId, evalRunId: configuredRun.id })).rejects.toThrow(
        'RESTRICTED'
      )
    } finally {
      readonly.close()
    }
    const { verifyRegisteredEvaluationChildFixture } = await import('./registeredEvaluationChildFixture')
    await verifyRegisteredEvaluationChildFixture({
      sourceConnection: db,
      sourceDirectory: fixture.dir,
      vaultId,
      actor: publicActor,
      evalRunId: configuredRun.id,
      expectedCost: measuredCost,
      setCurrentConnection: (connection) => {
        fixture.connection = connection
        fixture.orm = drizzle(connection)
      },
      setWorkerFork: (fork) => {
        fixture.utilityFork = fork
      }
    })
    const storage = (await import('../../ai/chatStorage')).chatStorage(db),
      unrelatedConversation = uuidv7(),
      now = Date.now()
    storage.insertConversation({
      id: unrelatedConversation,
      title: 'Later independent turn',
      scope: '{"type":"none"}',
      createdAt: now,
      updatedAt: now
    })
    storage.insertMessage({
      id: uuidv7(),
      conversationId: unrelatedConversation,
      role: 'user',
      content: 'A later independent question',
      context: '{}',
      createdAt: now,
      updatedAt: now
    })
    const { enforceEvaluationScoringRetention } = await import('../retention')
    enforceEvaluationScoringRetention(db, vaultId)
    expect(db.prepare('SELECT raw_judgment_payload_id FROM eval_scoring_attempts WHERE id=?').get(scored.id)).toEqual({
      raw_judgment_payload_id: scored.raw_judgment_payload_id
    })
    expect(
      db.prepare('SELECT status,raw_score,effective_score,reason_code FROM eval_case_results WHERE scoring_attempt_id=?').get(scored.id)
    ).toEqual({ status: 'unscored', raw_score: null, effective_score: null, reason_code: 'EVALUATION_JUDGE_SCHEMA' })
    expect((await readEvaluationDetail(opened(), publicActor, { vaultId, evalRunId: configuredRun.id })).metrics?.overall).toMatchObject({
      frozenN: 1,
      validN: 0,
      unscoredN: 1,
      officialValue: null
    })
    expect(fixture.judgeRequests).toBe(1)
    expect(fixture.modelRequests).toBe(3)
    db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='original'").run()
    enforceEvaluationScoringRetention(db, vaultId)
    expect(db.prepare('SELECT raw_judgment_payload_id FROM eval_scoring_attempts WHERE id=?').get(scored.id)).toEqual({
      raw_judgment_payload_id: null
    })
  } finally {
    fixture.modelEnabled = false
    await stopJobsAndWait()
    stopAll()
    stopLifecycle()
    stop()
  }
}, 45_000)
