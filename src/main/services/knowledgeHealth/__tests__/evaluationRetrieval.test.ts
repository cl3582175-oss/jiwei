import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
const fixture = await vi.hoisted(async () => {
  const fs = await import('node:fs'),
    os = await import('node:os'),
    path = await import('node:path'),
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jiwei-retrieval-evaluation-'))
  fs.mkdirSync(path.join(dir, 'out/main'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'out/main/index.js'), '// controlled compiled receipt; no model/provider\n')
  return {
    dir,
    sends: 0,
    embedCalls: 0,
    embeddingFailure: false,
    blockEmbedding: false,
    connection: null as Database.Database | null,
    orm: null as ReturnType<typeof drizzle> | null,
    closing: new Set<(db: Database.Database) => void>()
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
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} },
  nativeTheme: {},
  dialog: {},
  Notification: class {
    static isSupported() {
      return false
    }
  },
  safeStorage: { decryptString: (value: Buffer) => value.toString() },
  net: {
    fetch() {
      fixture.sends++
      throw new Error('RETRIEVAL_MUST_NOT_SEND_MODEL_REQUESTS')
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
vi.mock('../../ai/localEmbedding', async (original) => ({
  ...(await original<object>()),
  withInstalledEmbeddingSession: async (
    operation: (session: import('../../ai/localEmbedding').LocalEmbeddingSession) => Promise<unknown>,
    owner: { assertCurrent(): void; signal?: AbortSignal }
  ) => {
    owner.assertCurrent()
    return operation(embeddingSession(owner))
  }
}))
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions, readDerivedPayload } from '../../../db/derivedPayloads'
import { storedAssetPath } from '../../assetPaths'
import { publishSelectedCorpus } from '../../ai/__tests__/selectedRetrievalFixture'
import { saveDatasetDraft, confirmDatasetDraft, freezeDatasetVersion, readFrozenDataset } from '../datasets'
import { startJobs, stopJobs, stopJobsAndWait } from '../../jobs'
import { readEvaluationDetail } from '../evaluation'
import { readEvaluationBreakdown, readEvaluationCost } from '../evaluationAnalysis'
import { freezeEmbeddingSpace, localEmbeddingProfile } from '../../ai/embeddingProfile'
import { RETRIEVAL_COORDINATE_ALIAS_POLICY } from '../retrievalCoordinateAliases'
function embeddingSession(
  owner: { assertCurrent(): void; signal?: AbortSignal } = { assertCurrent() {} }
): import('../../ai/localEmbedding').LocalEmbeddingSession {
  return {
    artifactHash: 'a'.repeat(64),
    runtimeHash: 'b'.repeat(64),
    configurationIdentity: 'controlled-local-query-engineering',
    maxInputTokens: { state: 'known', value: 8192 },
    assertCurrent: owner.assertCurrent,
    count: async () => ({ state: 'known', value: 10 }),
    embed: async (texts) => {
      fixture.embedCalls++
      if (fixture.blockEmbedding)
        return new Promise<number[][]>((_resolve, reject) =>
          owner.signal!.addEventListener('abort', () => reject(owner.signal!.reason), { once: true })
        )
      if (fixture.embeddingFailure) throw new Error('CONTROLLED_QUERY_EMBEDDING_FAILURE')
      return texts.map(() => [1, ...Array(767).fill(0)])
    }
  }
}
const vaultId = 'production-retrieval-engineering-fixture',
  root = { vaultId, entityType: 'source' as const, entityId: 'original' },
  parts = ['Pressure header.\n', 'Pressure value is 12 kPa.\n', 'Thermal boundary is 40 C.\n'],
  original = Buffer.from(parts.join('')),
  originalHash = payloadHash(original),
  budget = { maxTokens: 131072, maxModelCalls: 16, maxDurationMs: 100000, maxCost: 0, currency: 'USD' }
let db: Database.Database
const opened = () => ({ connection: db, vaultId })
beforeAll(() => {
  stopJobs()
  db = openKnowledgeConnection(join(fixture.dir, 'jiwei.db'))
  fixture.connection = db
  fixture.orm = drizzle(db)
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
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
  parts.forEach((text, index) =>
    db
      .prepare(
        "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES(?,'original',?,'paragraph','{}',?,?,1,1)"
      )
      .run(`segment-${index}`, index, text, payloadHash(text))
  )
})
afterAll(async () => {
  await stopJobsAndWait()
  for (const close of [...fixture.closing]) close(db)
  const { closeProfileDb } = await import('../../../db/profile')
  closeProfileDb()
  db.close()
  fixture.connection = null
  rmSync(fixture.dir, { recursive: true, force: true })
})
it('scores real selected native-span union with the production retrieval definition and preserves failed groups across pages', async () => {
  const definitions = await import('../evaluationDefinitions')
  expect(definitions).toHaveProperty('previewRetrievalEvaluationWork')
  const actor = (await import('../../device')).userId(),
    selected = publishSelectedCorpus(
      db,
      vaultId,
      [
        {
          root,
          units: parts.map((text, index) => ({
            nativeId: `segment-${index}`,
            text,
            location: {
              kind: 'text' as const,
              start: parts.slice(0, index).join('').length,
              end: parts.slice(0, index + 1).join('').length,
              precision: 'exact' as const,
              validationStatus: 'verified' as const
            }
          }))
        }
      ],
      { originalSnapshots: [{ rootRef: root, snapshotHash: originalHash }] }
    ),
    anchor = (start: number, end: number) => ({
      rootRef: root,
      originalHash,
      location: { kind: 'text' as const, start, end, precision: 'exact' as const }
    }),
    cases = [
      { scenario: 'returned_union', expected: anchor(0, parts[0].length + parts[1].length) },
      { scenario: 'missing_boundary', expected: anchor(parts[0].length + parts[1].length, original.length) }
    ].map(({ scenario, expected }) => ({
      id: uuidv7(),
      question: 'pressure',
      scenario,
      format: 'text',
      scope: [root],
      expectedAnswer: 'Engineering evidence availability only',
      expectedEvidence: [
        {
          id: uuidv7(),
          datasetSourceKey: 'original',
          rootRef: root,
          originalHash,
          fact: 'Engineering coordinate target',
          nativeSpans: [expected],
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
      rubric: { version: 'fixture-v1', criteria: [{ id: uuidv7(), description: 'Original span availability', required: true, weight: 1 }] }
    })),
    draft = await saveDatasetDraft(opened(), actor, { vaultId, name: 'Native retrieval engineering fixture', expectedVersion: 0, cases }),
    confirmed = await confirmDatasetDraft(opened(), actor, {
      vaultId,
      draftVersionId: draft.versionId,
      contentHash: draft.contentHash,
      confirmed: true,
      basis: 'Controlled engineering review; no provider or human product-quality acceptance.'
    }),
    dataset = await freezeDatasetVersion(opened(), { vaultId, draftVersionId: confirmed.versionId, contentHash: confirmed.contentHash }),
    gateId = uuidv7(),
    frozen = await readFrozenDataset(opened(), { versionId: dataset.versionId })
  db.prepare(
    'INSERT INTO quality_gate_policies(id,policy_version,mandatory_checks,must_pass_case_rules,scenario_thresholds,sample_rules,created_at) VALUES(?,?,?,?,?,?,1)'
  ).run(
    gateId,
    'fixture-v1',
    '["integrity","coverage"]',
    JSON.stringify([{ caseId: frozen.caseIds[0], metric: 'evidence_recall', direction: 'at_least', threshold: 1, minimumSamples: 1 }]),
    '[]',
    '{}'
  )
  const { previewRetrievalEvaluation } = await import('../evaluationService'),
    previewReceipt = await previewRetrievalEvaluation({
      vaultId,
      datasetVersionId: dataset.versionId,
      candidateManifestId: selected.manifest.ref.id,
      repetitions: 1,
      budget,
      gatePolicyVersion: gateId
    })
  expect(previewReceipt.ok).toBe(true)
  if (!previewReceipt.ok) throw new Error(previewReceipt.error.code)
  const preview = previewReceipt.data
  expect(preview.evaluation?.plan).toMatchObject({
    evaluationMode: 'retrieval',
    resultKind: 'retrieval_only',
    modelBinding: null,
    judgeBinding: null,
    judgeParserHash: expect.stringMatching(/^[a-f0-9]{64}$/)
  })
  expect(preview.evaluation!.plan.judgeParserHash).not.toBe(
    payloadHash('original-span-recall-v1:gold-original-coordinate-union-v1;incomparable-or-zero-denominator-is-unscored')
  )
  const { confirmWork } = await import('../evaluationService'),
    { registerEvaluationJob } = await import('../evaluationRunner')
  registerEvaluationJob()
  const receipt = await confirmWork({ previewToken: preview.previewToken, idempotencyKey: uuidv7() })
  if (!receipt.ok) throw new Error(receipt.error.code)
  startJobs()
  await vi.waitFor(
    () =>
      expect(
        db.prepare('SELECT status FROM jobs WHERE id=?').get(receipt.data.jobId),
        JSON.stringify(
          db.prepare('SELECT status,active_execution_id,active_scoring_id FROM eval_runs WHERE job_id=?').get(receipt.data.jobId)
        )
      ).toEqual({ status: 'done' }),
    { timeout: 10000 }
  )
  const run = db.prepare('SELECT id,status FROM eval_runs WHERE job_id=?').get(receipt.data.jobId) as { id: string; status: string },
    report = await readEvaluationDetail(opened(), actor, { vaultId, evalRunId: run.id, pageSize: 1 }),
    filtered = await readEvaluationDetail(opened(), actor, { vaultId, evalRunId: run.id, status: 'complete', pageSize: 1 })
  expect(run.status).toBe('complete')
  expect(report.metrics?.overall).toMatchObject({ frozenN: 2, validN: 2, failedN: 0, unscoredN: 0, officialValue: 0.5 })
  expect(filtered.metrics).toEqual(report.metrics)
  expect(report.metrics).not.toHaveProperty('groups')
  const first = await readEvaluationBreakdown(opened(), actor, { vaultId, evalRunId: run.id, groupBy: 'scenario', pageSize: 1 }),
    second = await readEvaluationBreakdown(opened(), actor, {
      vaultId,
      evalRunId: run.id,
      groupBy: 'scenario',
      pageSize: 1,
      cursor: first.nextCursor!
    })
  expect(first.total).toMatchObject({ state: 'known', value: 2 })
  expect(first.nextCursor).toBeTruthy()
  expect(second.nextCursor).toBeNull()
  expect([...first.items, ...second.items].map((item) => item.metric.officialValue).sort()).toEqual([0, 1])
  expect([...first.items, ...second.items].every((item) => item.metric.frozenN === 1)).toBe(true)
  await expect(
    readEvaluationBreakdown(opened(), actor, { vaultId, evalRunId: run.id, groupBy: 'format', pageSize: 1, cursor: first.nextCursor! })
  ).rejects.toThrow('INVALID_INPUT')
  expect(await readEvaluationCost(opened(), actor, { vaultId, evalRunId: run.id })).toMatchObject({
    actualModelUsd: { state: 'known', value: 0 },
    reservedPhysicalCalls: { state: 'known', value: 0 }
  })
  const scores = db.prepare('SELECT * FROM eval_scoring_attempts WHERE owner_run_id=?').all(run.id) as {
    id: string
    raw_judgment_payload_id: string
  }[]
  for (const score of scores) {
    const raw = JSON.parse(
      readDerivedPayload(db, score.raw_judgment_payload_id, {
        ownerType: 'run',
        ownerId: score.id,
        lifecycle: 'evaluation-scoring-v1'
      })!.toString()
    )
    expect(raw.rawJudgment).toMatchObject({
      schemaVersion: 'original-span-recall-v1',
      k: 8,
      semanticJudgment: 'not_performed',
      coordinateProjectionPolicy: RETRIEVAL_COORDINATE_ALIAS_POLICY,
      selectedUnitN: 2,
      goldAtomN: 1
    })
  }
  expect(fixture.sends).toBe(0)
  expect(db.prepare('SELECT count(*) n FROM messages').get()).toEqual({ n: 0 })
  const space = freezeEmbeddingSpace(db, localEmbeddingProfile(embeddingSession())),
    hybrid = publishSelectedCorpus(
      db,
      vaultId,
      [
        {
          root,
          units: parts.map((text, index) => ({
            nativeId: `segment-${index}`,
            text,
            vectors: [[index < 2 ? 1 : -1, ...Array(767).fill(0)]],
            location: {
              kind: 'text' as const,
              start: parts.slice(0, index).join('').length,
              end: parts.slice(0, index + 1).join('').length,
              precision: 'exact' as const,
              validationStatus: 'verified' as const
            }
          }))
        }
      ],
      { space, originalSnapshots: [{ rootRef: root, snapshotHash: originalHash }] }
    ),
    hybridBudget = { ...budget, maxTokens: 524288, maxModelCalls: 64, maxDurationMs: 200000 }
  const executionOwner = await import('../evaluationExecution'),
    reserve = executionOwner.consumeEvaluationQueryEmbedding,
    reservationErrors: string[] = []
  const { readQueryEmbeddingInvocation } = await import('../../ai/embedding')
  vi.spyOn(executionOwner, 'consumeEvaluationQueryEmbedding').mockImplementation((...args) => {
    expect(() => readQueryEmbeddingInvocation({ ...args[2] }, args[1])).toThrow('QUERY_EMBEDDING_INVOCATION_UNOWNED')
    expect(() => JSON.stringify(args[2])).toThrow('QUERY_EMBEDDING_INVOCATION_NOT_SERIALIZABLE')
    try {
      const result = reserve(...args)
      expect(() => reserve(...args)).toThrow('EVALUATION_QUERY_EMBEDDING_UNVERIFIED')
      return result
    } catch (error) {
      reservationErrors.push(error instanceof Error ? error.message : 'unknown')
      throw error
    }
  })
  for (const failure of [false, true]) {
    fixture.embeddingFailure = failure
    const before = fixture.embedCalls,
      preview = await definitions.previewRetrievalEvaluationWork(opened(), actor, {
        vaultId,
        datasetVersionId: dataset.versionId,
        candidateManifestId: hybrid.manifest.ref.id,
        repetitions: 1,
        budget: hybridBudget,
        gatePolicyVersion: gateId
      }),
      receipt = await confirmWork({ previewToken: preview.previewToken, idempotencyKey: uuidv7() })
    if (!receipt.ok) throw new Error(receipt.error.code)
    await vi.waitFor(() => expect(db.prepare('SELECT status FROM jobs WHERE id=?').get(receipt.data.jobId)).toEqual({ status: 'done' }), {
      timeout: 10000
    })
    const run = db.prepare('SELECT id FROM eval_runs WHERE job_id=?').get(receipt.data.jobId) as { id: string },
      executions = db
        .prepare(
          'SELECT authorization_observation,generation_reserved_calls,generation_reserved_tokens FROM eval_execution_attempts WHERE run_id=?'
        )
        .all(run.id) as {
        authorization_observation: string
        generation_reserved_calls: number
        generation_reserved_tokens: number
      }[],
      observations = executions.map((row) => JSON.parse(row.authorization_observation))
    expect(fixture.embedCalls - before, JSON.stringify(reservationErrors)).toBe(2)
    expect(observations.map((row) => row.queryEmbeddingInvocationCount).sort()).toEqual([0, 0, 1, 1])
    expect(
      observations.every(
        (row) =>
          row.schemaVersion === 'evaluation-authorization-observation-v2' && row.state === 'complete' && row.llmHttpAttemptCount === 0
      )
    ).toBe(true)
    expect(executions.reduce((sum, row) => sum + row.generation_reserved_calls, 0)).toBe(2)
    expect(executions.reduce((sum, row) => sum + row.generation_reserved_tokens, 0)).toBe(20)
    const report = await readEvaluationDetail(opened(), actor, { vaultId, evalRunId: run.id })
    expect(report.metrics?.overall).toMatchObject({ frozenN: 4, validN: 4, officialValue: failure ? 0.5 : 0.75 })
    const { readChatTrace } = await import('../traces'),
      traces = report.cells.items
        .flatMap((cell) => cell.executionAttempts.flatMap((attempt) => attempt.traceRefs))
        .map((id) => readChatTrace(db, vaultId, id)),
      invocations = traces.flatMap((trace) =>
        trace.state === 'available' ? (trace.payload.queryEmbeddingObservation?.invocations ?? []) : []
      )
    const status = failure ? 'failed' : 'complete'
    expect(invocations).toMatchObject([
      { sink: 'local', status },
      { sink: 'local', status }
    ])
    expect(await readEvaluationCost(opened(), actor, { vaultId, evalRunId: run.id })).toMatchObject({
      actualModelUsd: { state: 'known', value: 0, unit: 'USD' },
      reservationUpperBoundUsd: { state: 'known', value: 0, unit: 'USD' },
      reservedPhysicalCalls: { state: 'known', value: 2 }
    })
  }
  expect(reservationErrors).toEqual([])
  fixture.embeddingFailure = false
  fixture.blockEmbedding = true
  const { taskAction } = await import('../checks'),
    { isJobExecutionActive } = await import('../../jobs'),
    pausePreview = await definitions.previewRetrievalEvaluationWork(opened(), actor, {
      vaultId,
      datasetVersionId: dataset.versionId,
      candidateManifestId: hybrid.manifest.ref.id,
      repetitions: 1,
      budget: hybridBudget,
      gatePolicyVersion: gateId
    }),
    pauseReceipt = await confirmWork({ previewToken: pausePreview.previewToken, idempotencyKey: uuidv7() }),
    beforePause = fixture.embedCalls
  if (!pauseReceipt.ok) throw new Error(pauseReceipt.error.code)
  await vi.waitFor(() => expect(fixture.embedCalls).toBe(beforePause + 1), { timeout: 10000 })
  expect(await taskAction({ vaultId, jobId: pauseReceipt.data.jobId, action: 'pause' })).toMatchObject({
    ok: true,
    data: { status: 'paused' }
  })
  await vi.waitFor(() => expect(isJobExecutionActive(db, pauseReceipt.data.jobId)).toBe(false))
  const paused = db
    .prepare('SELECT id,generation_reserved_calls,active_generation_reserved_calls FROM eval_runs WHERE job_id=?')
    .get(pauseReceipt.data.jobId) as { id: string }
  expect(paused).toMatchObject({ generation_reserved_calls: 1, active_generation_reserved_calls: 1 })
  fixture.blockEmbedding = false
  expect(await taskAction({ vaultId, jobId: pauseReceipt.data.jobId, action: 'resume' })).toMatchObject({
    ok: true,
    data: { status: 'queued' }
  })
  await vi.waitFor(
    () => expect(db.prepare('SELECT status FROM jobs WHERE id=?').get(pauseReceipt.data.jobId)).toEqual({ status: 'done' }),
    { timeout: 10000 }
  )
  const interrupted = db
    .prepare(
      "SELECT generation_reserved_calls,authorization_observation FROM eval_execution_attempts WHERE run_id=? AND status='interrupted'"
    )
    .get(paused.id) as { authorization_observation: string }
  expect(interrupted).toMatchObject({ generation_reserved_calls: 1 })
  expect(JSON.parse(interrupted.authorization_observation)).toMatchObject({
    state: 'unknown',
    physicalAttemptCount: null,
    reasonCodes: ['EXECUTION_INTERRUPTED']
  })
  expect(db.prepare('SELECT generation_reserved_calls FROM eval_runs WHERE id=?').get(paused.id)).toEqual({ generation_reserved_calls: 3 })
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='original'").run()
  const hidden = await readEvaluationDetail(opened(), actor, { vaultId, evalRunId: run.id }),
    hiddenGroups = await readEvaluationBreakdown(opened(), actor, { vaultId, evalRunId: run.id })
  expect(hidden.metrics?.overall).toMatchObject({ frozenN: 2, invalidatedN: 2 })
  expect(JSON.stringify([hidden, hiddenGroups])).not.toContain('returned_union')
  expect(JSON.stringify([hidden, hiddenGroups])).not.toContain('missing_boundary')
  expect(hidden.cells.items.every((item) => item.scenario === 'unavailable' && item.format === 'unavailable')).toBe(true)
  expect(hiddenGroups.items).toMatchObject([{ scenario: 'unavailable', metric: { frozenN: 2, invalidatedN: 2 } }])
  db.prepare("UPDATE sources SET ai_excluded=0 WHERE id='original'").run()
  expect((await readEvaluationDetail(opened(), actor, { vaultId, evalRunId: run.id })).metrics?.overall).toMatchObject({
    frozenN: 2,
    invalidatedN: 2,
    officialValue: null
  })
}, 30000)
