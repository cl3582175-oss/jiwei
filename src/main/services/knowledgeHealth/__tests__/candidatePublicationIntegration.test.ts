import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import { RETRIEVAL_EVALUATION_METRIC } from '@shared/ragRetrievalEvaluation'

const fixture = await vi.hoisted(async () => {
  const fs = await import('node:fs'),
    os = await import('node:os'),
    path = await import('node:path'),
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'jiwei-candidate-publication-'))
  fs.mkdirSync(path.join(directory, 'out/main'), { recursive: true })
  fs.writeFileSync(path.join(directory, 'out/main/index.js'), '// local engineering compilation receipt; never executed\n')
  return {
    directory,
    sends: 0,
    notifications: [] as { event: string; payload: unknown }[],
    errors: [] as unknown[][],
    connection: null as Database.Database | null,
    orm: null as ReturnType<typeof drizzle> | null,
    closing: new Set<(db: Database.Database) => void>()
  }
})
vi.mock('electron', () => ({
  app: {
    getPath: () => fixture.directory,
    getAppPath: () => fixture.directory,
    getVersion: () => 'fixture',
    getLocale: () => 'en',
    isPackaged: false,
    once() {},
    on() {}
  },
  BrowserWindow: {
    getAllWindows: () => [
      {
        isDestroyed: () => false,
        webContents: { send: (event: string, payload: unknown) => fixture.notifications.push({ event, payload }) }
      }
    ]
  },
  ipcMain: { on() {}, handle() {} },
  nativeTheme: {},
  dialog: {},
  Notification: class {
    static isSupported() {
      return false
    }
  },
  net: {
    fetch() {
      fixture.sends++
      throw new Error('CANDIDATE_PUBLICATION_MUST_NOT_SEND_MODEL_REQUESTS')
    }
  }
}))
vi.mock('electron-log/main', () => ({
  default: { info() {}, warn: (...args: unknown[]) => fixture.errors.push(args), error: (...args: unknown[]) => fixture.errors.push(args) }
}))
vi.mock('../../../db', async (original) => ({
  ...(await original<object>()),
  getSqlite: () => fixture.connection,
  getDb: () => fixture.orm,
  assetsDir: () => join(fixture.directory, 'assets'),
  onDatabaseClosing: (listener: (db: Database.Database) => void) => {
    fixture.closing.add(listener)
    return () => fixture.closing.delete(listener)
  }
}))

import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, readDerivedPayload, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { storedAssetPath } from '../../assetPaths'
import { userId } from '../../device'
import { publishSelectedCorpus } from '../../ai/__tests__/selectedRetrievalFixture'
import { RepresentationStore } from '../../ai/representationStore'
import { freezeEmbeddingSpace, localEmbeddingProfile } from '../../ai/embeddingProfile'
import { createRequestReadSession } from '../../ai/requestReadSession'
import { createScopePlanner } from '../../ai/scopePlan'
import { retrieve } from '../../ai/retrieve'
import { saveDatasetDraft, confirmDatasetDraft, freezeDatasetVersion, readFrozenDataset } from '../datasets'
import { previewRetrievalEvaluation } from '../evaluationService'
import { confirmWork } from '../evaluationService'
import { readEvaluationDetail } from '../evaluation'
import { registerEvaluationJob } from '../evaluationRunner'
import { saveGatePolicy, gate, previewPublication, confirmPublication } from '../evaluationService'
import { startJobs, stopJobs, stopJobsAndWait } from '../../jobs'

const vaultId = 'candidate-publication-integration',
  root = { vaultId, entityType: 'source' as const, entityId: 'original' },
  parts = ['Pressure header.\n', 'Pressure value is 12 kPa.\n'],
  original = Buffer.from(parts.join('')),
  originalHash = payloadHash(original),
  budget = { maxTokens: 131072, maxModelCalls: 16, maxDurationMs: 100000, maxCost: 0, currency: 'USD' as const }
let db: Database.Database, asset: string
const opened = () => ({ connection: db, vaultId })
const readInput = () => ({
  requestedHardScope: [root],
  currentSupplements: [],
  conversationId: null,
  purpose: 'semantic_judgment' as const,
  sink: { type: 'local' as const },
  queryEmbeddingSink: null,
  constraints: []
})

beforeAll(() => {
  stopJobs()
  db = openKnowledgeConnection(join(fixture.directory, 'jiwei.db'))
  fixture.connection = db
  fixture.orm = drizzle(db)
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(fixture.directory, 'jiwei-config.json'),
    JSON.stringify({ dataDir: fixture.directory, vaults: [{ id: vaultId, path: fixture.directory }] })
  )
  db.prepare("INSERT INTO meta(key,value) VALUES('user_id','local-publication-actor')").run()
  asset = storedAssetPath(join(fixture.directory, 'assets'), originalHash, 'txt')
  mkdirSync(dirname(asset), { recursive: true })
  writeFileSync(asset, original)
  db.prepare("INSERT INTO assets(id,ext,mime,size,created_at) VALUES(?,'txt','text/plain',?,1)").run(originalHash, original.length)
  db.prepare(
    "INSERT INTO sources(id,title,kind,asset_id,space,accessed_at,created_at,updated_at) VALUES('original','Pressure original','file',?,'library',1,1,1)"
  ).run(originalHash)
  parts.forEach((text, ordinal) =>
    db
      .prepare(
        "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES(?,'original',?,'paragraph','{}',?,?,1,1)"
      )
      .run(`segment-${ordinal}`, ordinal, text, payloadHash(text))
  )
})
afterAll(async () => {
  await stopJobsAndWait()
  for (const close of [...fixture.closing]) close(db)
  const { closeProfileDb } = await import('../../../db/profile')
  closeProfileDb()
  if (db.open) db.close()
  fixture.connection = null
  rmSync(fixture.directory, { recursive: true, force: true })
})

// Catches a broken normal-candidate gate/publication transition that rollback-
// only tests cannot detect. Storage inputs are disposable engineering fixtures;
// every score and authorization observation comes from the production local
// retrieval queue/scorer. This measures native-span recall, not semantic quality.
it('publishes a normal candidate only after real frozen retrieval cells pass and persists one CAS receipt', async () => {
  const actor = userId(),
    store = new RepresentationStore(opened()),
    // Physical vec0 coverage is required even when the actual local query
    // engine is unavailable and retrieval honestly falls back to lexical.
    // These stored vectors are engineering inputs, never semantic scores.
    space = freezeEmbeddingSpace(
      db,
      localEmbeddingProfile({
        artifactHash: payloadHash('disposable-engineering-index-model'),
        runtimeHash: payloadHash('disposable-engineering-index-runtime'),
        configurationIdentity: 'engineering-index-only',
        maxInputTokens: { state: 'known', value: 8192 },
        assertCurrent() {},
        count: async () => {
          throw new Error('INDEX_FIXTURE_IS_NOT_A_QUERY_ENGINE')
        },
        embed: async () => {
          throw new Error('INDEX_FIXTURE_IS_NOT_A_QUERY_ENGINE')
        }
      })
    ),
    vector = [1, ...Array(767).fill(0)],
    baseline = publishSelectedCorpus(
      db,
      vaultId,
      [
        {
          root,
          units: parts.map((text, index) => ({
            nativeId: `segment-${index}`,
            text,
            vectors: [vector],
            location: {
              kind: 'text' as const,
              start: index ? parts[0].length : 0,
              end: index ? original.length : parts[0].length,
              precision: 'exact' as const,
              validationStatus: 'verified' as const
            }
          }))
        }
      ],
      { space, originalSnapshots: [{ rootRef: root, snapshotHash: originalHash }] }
    ).manifest,
    before = store.active()!,
    candidate = publishSelectedCorpus(
      db,
      vaultId,
      [
        {
          root,
          units: [
            {
              nativeId: 'segment-0',
              text: original.toString(),
              vectors: [vector],
              location: { kind: 'text', start: 0, end: original.length, precision: 'exact', validationStatus: 'verified' }
            }
          ]
        }
      ],
      {
        originalSnapshots: [{ rootRef: root, snapshotHash: originalHash }],
        space,
        generation: 2,
        purpose: 'health_correction',
        activate: false,
        revisionOrigin: 'human',
        author: actor
      }
    ).manifest,
    draft = await saveDatasetDraft(opened(), actor, {
      vaultId,
      name: 'Original-span publication engineering check',
      expectedVersion: 0,
      cases: [
        {
          id: uuidv7(),
          question: 'pressure',
          scenario: 'original_span',
          format: 'text',
          scope: [root],
          expectedAnswer: 'Pressure value is 12 kPa.',
          expectedEvidence: [
            {
              id: uuidv7(),
              datasetSourceKey: 'physical-original',
              rootRef: root,
              originalHash,
              fact: 'Pressure value is 12 kPa.',
              nativeSpans: [
                {
                  rootRef: root,
                  originalHash,
                  location: { kind: 'text', start: parts[0].length, end: original.length, precision: 'exact' }
                }
              ],
              fieldAssertions: [],
              requiredContext: [],
              equivalencePolicy: { version: 'strict-v1', acceptedExpressions: [] },
              humanOrigin: null
            }
          ],
          mustPass: true,
          authorRef: null,
          annotationStatus: 'machine_suggested',
          requiresEvidence: true,
          pendingEvidence: [],
          rubric: {
            version: 'coordinate-v1',
            criteria: [{ id: uuidv7(), description: 'Original span returned', required: true, weight: 1 }]
          }
        }
      ]
    }),
    confirmed = await confirmDatasetDraft(opened(), actor, {
      vaultId,
      draftVersionId: draft.versionId,
      contentHash: draft.contentHash,
      confirmed: true,
      basis: 'Engineering coordinate fixture; no semantic-quality or human product acceptance.'
    }),
    dataset = await freezeDatasetVersion(opened(), { vaultId, draftVersionId: confirmed.versionId, contentHash: confirmed.contentHash }),
    frozen = await readFrozenDataset(opened(), { versionId: dataset.versionId }),
    policy = await saveGatePolicy({
      vaultId,
      rules: {
        mandatoryChecks: ['integrity', 'authorization', 'coverage'],
        mustPassCaseRules: [
          { caseId: frozen.caseIds[0], metric: 'evidence_recall', direction: 'at_least', threshold: 1, minimumSamples: 1 }
        ],
        scenarioThresholds: [
          {
            scenario: 'original_span',
            metric: 'evidence_recall',
            definitionVersion: RETRIEVAL_EVALUATION_METRIC,
            unit: 'ratio',
            direction: 'at_least',
            threshold: 1,
            minimumSamples: 1
          }
        ]
      }
    })
  expect(policy.ok).toBe(true)
  if (!policy.ok) throw new Error(policy.error.code)
  expect(candidate.purpose).toBe('health_correction')
  expect(candidate.state).toBe('candidate_ready')
  expect(store.active()).toEqual(before)
  const evaluationPreview = await previewRetrievalEvaluation({
    vaultId,
    datasetVersionId: dataset.versionId,
    candidateManifestId: candidate.ref.id,
    repetitions: 1,
    budget,
    gatePolicyVersion: policy.data.id
  })
  expect(evaluationPreview.ok).toBe(true)
  if (!evaluationPreview.ok) throw new Error(evaluationPreview.error.code)
  const plan = evaluationPreview.data.evaluation!.plan
  expect(plan).toMatchObject({ evaluationMode: 'retrieval', resultKind: 'retrieval_only', modelBinding: null, judgeBinding: null })
  expect(plan.configurations.map(({ manifestId, role }) => ({ manifestId, role }))).toEqual([
    { manifestId: baseline.ref.id, role: 'baseline' },
    { manifestId: candidate.ref.id, role: 'candidate' }
  ])
  registerEvaluationJob()
  const work = await confirmWork({ previewToken: evaluationPreview.data.previewToken, idempotencyKey: uuidv7() })
  expect(work.ok).toBe(true)
  if (!work.ok) throw new Error(work.error.code)
  const run = db.prepare('SELECT id FROM eval_runs WHERE job_id=?').get(work.data.jobId) as { id: string },
    gateInput = { vaultId, candidateManifestId: candidate.ref.id, evalRunId: run.id, policyVersion: policy.data.id },
    pending = await gate(gateInput)
  expect(pending).toMatchObject({ ok: true, data: { decision: 'blocked' } })
  expect(store.active()).toEqual(before)
  const stillServing = createRequestReadSession(opened(), readInput())
  try {
    expect(stillServing.durable!.context.manifestId).toBe(baseline.ref.id)
    expect(stillServing.durable!.readRoot(root).revision.units.map((unit) => unit.text)).toEqual(parts)
  } finally {
    stillServing.release()
  }
  startJobs()
  await vi.waitFor(
    () => {
      const job = db.prepare('SELECT status,error,result FROM jobs WHERE id=?').get(work.data.jobId) as { status: string }
      expect(['done', 'failed']).toContain(job.status)
      expect(
        job.status,
        JSON.stringify({
          job,
          errors: fixture.errors.map((entry) =>
            entry.map((value) => (value instanceof Error ? { message: value.message, stack: value.stack } : value))
          ),
          run: db.prepare('SELECT status,active_execution_id,active_scoring_id FROM eval_runs WHERE id=?').get(run.id),
          executions: db.prepare('SELECT status FROM eval_execution_attempts WHERE run_id=?').all(run.id),
          scores: db.prepare('SELECT status FROM eval_scoring_attempts WHERE owner_run_id=?').all(run.id)
        })
      ).toBe('done')
    },
    { timeout: 10000 }
  )
  const report = await readEvaluationDetail(opened(), actor, { vaultId, evalRunId: run.id })
  expect(report.metrics?.overall).toMatchObject({ frozenN: 2, validN: 2, failedN: 0, unscoredN: 0, officialValue: 1 })
  const decision = await gate(gateInput)
  expect(fixture.notifications).toContainEqual({
    event: 'event:knowledgeHealth:changed',
    payload: { kind: 'gate', vaultId, ids: [gateInput.candidateManifestId, gateInput.evalRunId], sequence: expect.any(Number) }
  })
  expect(decision).toMatchObject({ ok: true, data: { decision: 'pass', reasons: [], caseVerdicts: [{ verdict: 'pass' }] } })
  const publication = await previewPublication({
    vaultId,
    target: { type: 'candidate', candidateManifestId: candidate.ref.id },
    expectedActiveSequence: before.sequence
  })
  expect(publication).toMatchObject({
    ok: true,
    data: {
      action: 'publish',
      gate: { decision: 'pass' },
      integrity: 'complete',
      fromManifestId: baseline.ref.id,
      toManifestId: candidate.ref.id
    }
  })
  if (!publication.ok) throw new Error(publication.error.code)
  expect(store.active()).toEqual(before)
  const input = { previewToken: publication.data.previewToken, idempotencyKey: uuidv7() }
  db.exec(`CREATE TRIGGER candidate_publication_crash BEFORE INSERT ON index_publications
    WHEN NEW.reason='HEALTH_CANDIDATE_PUBLISHED' BEGIN SELECT RAISE(ABORT,'CONTROLLED_PUBLICATION_CRASH'); END`)
  expect(await confirmPublication(input)).toMatchObject({ ok: false, error: { code: 'INTERNAL' } })
  expect(store.active()).toEqual(before)
  expect(store.getManifest(candidate.ref).state).toBe('gate_passed')
  expect(db.prepare('SELECT consumed_at FROM change_previews WHERE id=?').get(input.previewToken)).toEqual({ consumed_at: null })
  expect(db.prepare("SELECT count(*) n FROM index_publications WHERE reason='HEALTH_CANDIDATE_PUBLISHED'").get()).toEqual({ n: 0 })
  db.exec('DROP TRIGGER candidate_publication_crash')
  const [result, concurrent] = await Promise.all([confirmPublication(input), confirmPublication(input)])
  expect(result).toMatchObject({
    ok: true,
    data: { fromManifestId: baseline.ref.id, toManifestId: candidate.ref.id, sequence: before.sequence + 1 }
  })
  if (!result.ok) throw new Error(result.error.code)
  expect(concurrent).toEqual(result)
  expect(store.active()).toMatchObject({ manifest: candidate.ref, sequence: before.sequence + 1 })
  expect(await confirmPublication(input)).toEqual(result)
  expect(db.prepare("SELECT count(*) n FROM index_publications WHERE reason='HEALTH_CANDIDATE_PUBLISHED'").get()).toEqual({ n: 1 })
  expect(
    db.prepare('SELECT preview_id,gate_run_id,rollback_of,actor FROM index_publications WHERE id=?').get(result.data.auditId)
  ).toMatchObject({ preview_id: input.previewToken, gate_run_id: expect.any(String), rollback_of: null, actor })
  const reader = createRequestReadSession(opened(), {
    requestedHardScope: [root],
    currentSupplements: [],
    conversationId: null,
    purpose: 'semantic_judgment',
    sink: { type: 'local' },
    queryEmbeddingSink: null,
    constraints: []
  })
  try {
    expect(reader.durable!.context.manifestId).toBe(candidate.ref.id)
    expect(reader.durable!.readRoot(root).revision.units.map((unit) => unit.text)).toEqual([original.toString()])
    const retrieved = await retrieve('pressure', { type: 'all' }, 8, {}, undefined, undefined, { readSession: reader })
    expect(retrieved.method).toBe('lexical')
    expect(retrieved.hits.map((hit) => hit.text)).toEqual([original.toString()])
  } finally {
    reader.release()
  }
  const scores = db.prepare('SELECT id,raw_judgment_payload_id FROM eval_scoring_attempts WHERE owner_run_id=?').all(run.id) as {
    id: string
    raw_judgment_payload_id: string
  }[]
  expect(scores).toHaveLength(2)
  for (const score of scores) {
    const raw = JSON.parse(
      readDerivedPayload(db, score.raw_judgment_payload_id, {
        ownerType: 'run',
        ownerId: score.id,
        lifecycle: 'evaluation-scoring-v1'
      })!.toString()
    )
    expect(raw.rawJudgment).toMatchObject({ semanticJudgment: 'not_performed', goldAtomN: 1, coveredAtomN: 1 })
  }
  expect(readFileSync(asset)).toEqual(original)
  expect(fixture.sends).toBe(0)
  expect(db.prepare('SELECT count(*) n FROM messages').get()).toEqual({ n: 0 })
  expect(db.pragma('foreign_key_check')).toEqual([])
  await stopJobsAndWait()
  for (const close of [...fixture.closing]) close(db)
  db.close()
  db = openKnowledgeConnection(join(fixture.directory, 'jiwei.db'))
  fixture.connection = db
  fixture.orm = drizzle(db)
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  expect(await confirmPublication(input)).toEqual(result)
  expect(new RepresentationStore(opened()).active()).toMatchObject({ manifest: candidate.ref, sequence: before.sequence + 1 })
  expect(db.prepare("SELECT count(*) n FROM index_publications WHERE reason='HEALTH_CANDIDATE_PUBLISHED'").get()).toEqual({ n: 1 })
}, 30000)

it.each(['failed', 'canceled', 'rejecting', 'rejected'] as const)(
  'keeps a %s candidate unreadable and leaves ordinary readers on the actual active version',
  (state) => {
    const store = new RepresentationStore(opened()),
      active = store.active()!,
      candidate = publishSelectedCorpus(db, vaultId, [{ root, units: [{ nativeId: 'segment-0', text: original.toString() }] }], {
        activate: false,
        purpose: 'health_correction',
        originalSnapshots: [{ rootRef: root, snapshotHash: originalHash }]
      }).manifest
    // Exercise the real guarded failure/cancel/rejection transitions; no gate
    // score, passing assessment or activation receipt is manufactured.
    const transitions = state === 'rejected' ? ['rejecting', 'rejected'] : [state]
    for (const next of transitions) db.prepare('UPDATE index_manifests SET state=? WHERE id=?').run(next, candidate.ref.id)
    const { currentSupplements: _supplements, ...scopeInput } = readInput()
    expect(() => createScopePlanner(opened()).plan({ ...scopeInput, manifestId: candidate.ref.id })).toThrow('SCOPE_MANIFEST_UNAVAILABLE')
    const reader = createRequestReadSession(opened(), readInput())
    try {
      expect(reader.durable!.context.manifestId).toBe(active.manifest.id)
      expect(store.active()).toEqual(active)
    } finally {
      reader.release()
    }
    expect(db.prepare("SELECT count(*) n FROM index_pins WHERE manifest_id=? AND owner_type='reader'").get(candidate.ref.id)).toEqual({
      n: 0
    })
  }
)
