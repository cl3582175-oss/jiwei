import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { v7 as uuidv7 } from 'uuid'
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { publishSelectedCorpus } from '../../ai/__tests__/selectedRetrievalFixture'
import { RepresentationStore, type StoredManifest } from '../../ai/representationStore'
import { storedAssetPath } from '../../assetPaths'
import { userId } from '../../device'
import * as device from '../../device'
import { PublicationOwner } from '../publication'
import {
  saveGatePolicy,
  gate,
  gateContext,
  previewPublication,
  confirmPublication,
  previewRejection,
  confirmRejection
} from '../evaluationService'
import { QualityGates } from '../gates'
import { saveDatasetDraft, confirmDatasetDraft, freezeDatasetVersion, readFrozenDataset } from '../datasets'
import { registerEvaluationDefinition, previewEvaluation, confirmEvaluationWork } from '../evaluation'
import { captureEvaluationChatControl } from '../../ai/evaluationChatControl'
import { stopJobs, stopJobsAndWait } from '../../jobs'

const fixture = await vi.hoisted(async () => {
  const fs = await import('node:fs'),
    os = await import('node:os'),
    path = await import('node:path'),
    appDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'jiwei-gate-context-compiled-'))
  fs.mkdirSync(path.join(appDirectory, 'out/main'), { recursive: true })
  fs.writeFileSync(path.join(appDirectory, 'out/main/index.js'), '// controlled engineering compilation receipt; never executed\n')
  return { appDirectory, directory: '', connection: null as Database.Database | null, notificationFailure: false }
})
vi.mock('electron', () => ({
  app: {
    getPath: () => fixture.directory,
    getAppPath: () => fixture.appDirectory,
    getVersion: () => '0.14.22',
    getLocale: () => 'en',
    isPackaged: false,
    on() {},
    once() {}
  },
  BrowserWindow: {
    getAllWindows: () =>
      fixture.notificationFailure
        ? [
            {
              isDestroyed: () => false,
              webContents: {
                send: () => {
                  throw new Error('WINDOW_CLOSED')
                }
              }
            }
          ]
        : []
  },
  ipcMain: { on() {}, handle() {} }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../../db', async (original) => ({
  ...(await original<object>()),
  getSqlite: () => fixture.connection,
  getDb: () => drizzle(fixture.connection!)
}))
const vaultId = 'publication-adapter',
  actor = 'actual-local-actor',
  root = { vaultId, entityType: 'source' as const, entityId: 'source' },
  units = [{ nativeId: 'segment', text: 'Engineering fixture text.' }],
  original = Buffer.from(JSON.stringify(units)),
  originalHash = payloadHash(original)
let db: Database.Database, candidate: StoredManifest, baseline: StoredManifest, asset: string
let cleanup: (() => void)[] = [],
  definitionReady = false
const opened = () => ({ connection: db, vaultId }),
  actualVersion = () => new PublicationOwner(opened(), userId()).candidateVersion(candidate.ref.id)
beforeEach(() => {
  stopJobs()
  cleanup = []
  definitionReady = false
  fixture.notificationFailure = false
  fixture.directory = mkdtempSync(join(tmpdir(), 'jiwei-publication-adapter-'))
  db = openKnowledgeConnection(join(fixture.directory, 'jiwei.db'))
  fixture.connection = db
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(fixture.directory, 'jiwei-config.json'),
    JSON.stringify({ dataDir: fixture.directory, vaults: [{ id: vaultId, path: fixture.directory }] })
  )
  db.prepare("INSERT INTO meta(key,value) VALUES('user_id',?)").run(actor)
  expect(userId()).toBe(actor)
  asset = storedAssetPath(join(fixture.directory, 'assets'), originalHash, 'txt')
  mkdirSync(dirname(asset), { recursive: true })
  writeFileSync(asset, original)
  db.prepare("INSERT INTO assets(id,ext,mime,size,created_at) VALUES(?,'txt','text/plain',?,1)").run(originalHash, original.length)
  db.prepare(
    "INSERT INTO sources(id,title,kind,asset_id,space,accessed_at,created_at,updated_at) VALUES('source','Fixture source','file',?,'library',1,1,1)"
  ).run(originalHash)
  db.prepare(
    "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES('segment','source',0,'paragraph','{}',?,?,1,1)"
  ).run(units[0].text, payloadHash(units[0].text))
  baseline = publishSelectedCorpus(db, vaultId, [{ root, units }]).manifest
  candidate = new RepresentationStore(opened()).createManifest({
    id: { vaultId, id: uuidv7() },
    baseManifest: baseline.ref,
    roots: baseline.roots.map((row) => ({ root, revision: { vaultId, id: row.revisionId } })),
    projectionEntries: baseline.projectionEntries.map((id) => ({ vaultId, id })),
    lexicalEntries: baseline.lexicalEntries.map((id) => ({ vaultId, id })),
    lexicalBinding: baseline.lexicalBinding,
    vectorBinding: baseline.vectorBinding,
    embeddingProfileId: baseline.embeddingProfileId,
    compatibilityEpoch: baseline.compatibilityEpoch,
    strategyHash: payloadHash('selected-corpus-fixture'),
    purpose: 'health_correction'
  })
})
afterEach(async () => {
  await stopJobsAndWait()
  vi.restoreAllMocks()
  cleanup.forEach((stop) => stop())
  if (db?.open) db.close()
  fixture.connection = null
  rmSync(fixture.directory, { recursive: true, force: true })
})
afterAll(() => rmSync(fixture.appDirectory, { recursive: true, force: true }))

// Queued-only engineering records use the actual confirmation owner. No runner,
// model, scorer, provider-quality result or production build is supplied here.
async function queuedEvaluation(principal = actor) {
  const metricVersion = 'gate-context-engineering-v1',
    promptHash = payloadHash('gate context rubric'),
    parserHash = payloadHash('gate context parser'),
    budget = { maxTokens: 0, maxModelCalls: 0, maxDurationMs: 100000, maxCost: 0, currency: 'USD' as const },
    draft = await saveDatasetDraft(opened(), principal, {
      vaultId,
      name: 'Context engineering fixture',
      expectedVersion: 0,
      cases: [
        {
          id: uuidv7(),
          question: 'What is recorded?',
          scenario: 'context',
          format: 'text',
          scope: [root],
          expectedAnswer: original.toString(),
          expectedEvidence: [
            {
              id: uuidv7(),
              datasetSourceKey: 'physical-original',
              rootRef: root,
              originalHash,
              nativeSpans: [
                { rootRef: root, originalHash, location: { kind: 'text', start: 0, end: original.length, precision: 'exact' } }
              ],
              fact: original.toString(),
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
          rubric: { version: 'context-v1', criteria: [{ id: uuidv7(), description: 'Recorded original', required: true, weight: 1 }] }
        }
      ]
    }),
    confirmed = await confirmDatasetDraft(opened(), principal, {
      vaultId,
      draftVersionId: draft.versionId,
      contentHash: draft.contentHash,
      confirmed: true,
      basis: 'Controlled engineering metadata fixture; not human quality acceptance.'
    }),
    dataset = await freezeDatasetVersion(opened(), { vaultId, draftVersionId: confirmed.versionId, contentHash: confirmed.contentHash }),
    frozen = await readFrozenDataset(opened(), { versionId: dataset.versionId }),
    current = db.prepare('SELECT id FROM quality_gate_policies ORDER BY rowid DESC LIMIT 1').get() as { id: string } | undefined,
    policy = new QualityGates(opened(), principal).savePolicy({
      vaultId,
      ...(current ? { basePolicyVersion: current.id } : {}),
      rules: {
        mandatoryChecks: ['integrity', 'authorization', 'coverage'],
        mustPassCaseRules: [{ caseId: frozen.caseIds[0], metric: 'quality', direction: 'at_least', threshold: 1, minimumSamples: 1 }],
        scenarioThresholds: []
      }
    })
  if (!definitionReady) {
    cleanup.push(
      registerEvaluationDefinition({
        evaluationMode: 'retrieval',
        resultKind: 'engineering_fixture',
        metricVersion,
        judgePromptHash: promptHash,
        judgeParserHash: parserHash,
        dimension: 'quality',
        unit: 'ratio',
        judgeType: 'deterministic',
        perCellBudget: { ...budget, maxDurationMs: 1 },
        evaluate: () => {
          throw new Error('ENGINEERING_DEFINITION_MUST_NOT_EXECUTE')
        }
      })
    )
    definitionReady = true
  }
  const preview = await previewEvaluation(
      opened(),
      principal,
      {
        type: 'preview',
        datasetVersionId: dataset.versionId,
        baseManifestId: baseline.ref.id,
        candidateManifestId: candidate.ref.id,
        configurations: [baseline, candidate].map((manifest, index) => ({
          id: uuidv7(),
          manifestId: manifest.ref.id,
          role: index ? ('candidate' as const) : ('baseline' as const),
          strategyHash: payloadHash('selected-corpus-fixture'),
          parserProfileId: null,
          parserBindings: [],
          modelProfileId: null,
          controlHash: 'a'.repeat(64),
          changedVariables: []
        })),
        repetitions: 1,
        modelProfileId: null,
        modelTarget: null,
        evaluationMode: 'retrieval',
        resultKind: 'engineering_fixture',
        metricVersion,
        judgePromptHash: promptHash,
        judgeParserHash: parserHash,
        gatePolicyVersion: policy.id,
        budget
      },
      { executionPolicy: captureEvaluationChatControl({ referenceTime: 10 }).descriptor }
    ),
    handle = await confirmEvaluationWork(opened(), principal, { previewToken: preview.previewToken, idempotencyKey: uuidv7() }),
    run = db.prepare('SELECT id FROM eval_runs WHERE job_id=?').get(handle.jobId) as { id: string }
  return { evalRunId: run.id, evalPlanId: preview.plan.id, policy, caseId: frozen.caseIds[0] }
}

it('persists actual immutable gate-policy versions and applies the real base-version CAS without asserting any quality result', async () => {
  const rules = {
      mandatoryChecks: ['integrity', 'authorization', 'coverage'] as const,
      mustPassCaseRules: [{ caseId: uuidv7(), metric: 'quality', direction: 'at_least' as const, threshold: 1, minimumSamples: 1 }],
      scenarioThresholds: []
    },
    input = { vaultId, rules: { ...rules, mandatoryChecks: [...rules.mandatoryChecks] } },
    first = await saveGatePolicy(input)
  expect(first.ok).toBe(true)
  if (!first.ok) throw new Error('Expected actual saved policy')
  expect(db.prepare('SELECT id FROM quality_gate_policies').all()).toEqual([{ id: first.data.id }])
  expect(first.data.rules).toEqual(input.rules)
  expect(await saveGatePolicy(input)).toMatchObject({ ok: false, error: { code: 'STALE_INPUT' } })
  const second = await saveGatePolicy({ ...input, basePolicyVersion: first.data.id })
  expect(second).toMatchObject({ ok: true, data: { basePolicyVersion: first.data.id } })
})

it('returns the real unconfigured publication preview and refuses to activate it without a real passing gate', async () => {
  const active = new RepresentationStore(opened()).active()!,
    preview = await previewPublication({
      vaultId,
      target: { type: 'candidate', candidateManifestId: candidate.ref.id },
      expectedActiveSequence: active.sequence
    })
  expect(preview.ok).toBe(true)
  if (!preview.ok) throw new Error('Expected actual publication preview')
  expect(preview.data).toMatchObject({
    action: 'publish',
    fromManifestId: baseline.ref.id,
    toManifestId: candidate.ref.id,
    gate: { decision: 'unconfigured' }
  })
  expect(await confirmPublication({ previewToken: preview.data.previewToken, idempotencyKey: uuidv7() })).toMatchObject({
    ok: false,
    error: { code: 'STALE_PREVIEW' }
  })
  expect(new RepresentationStore(opened()).active()).toEqual(active)
  expect(readFileSync(asset)).toEqual(original)
})

it('confirms and replays the exact real rejection receipt once while preserving active selection and original bytes', async () => {
  const active = new RepresentationStore(opened()).active(),
    preview = await previewRejection({
      vaultId,
      candidateManifestId: candidate.ref.id,
      expectedCandidateVersion: actualVersion(),
      reason: 'Engineering action test.'
    })
  expect(preview.ok).toBe(true)
  if (!preview.ok) throw new Error('Expected actual rejection preview')
  const input = { previewToken: preview.data.previewToken, idempotencyKey: uuidv7() },
    result = await confirmRejection(input)
  expect(result).toMatchObject({ ok: true, data: { candidateId: candidate.ref.id, state: 'rejected' } })
  expect(await confirmRejection(input)).toEqual(result)
  expect(db.prepare('SELECT count(*) n FROM index_candidate_decisions').get()).toEqual({ n: 1 })
  expect(new RepresentationStore(opened()).active()).toEqual(active)
  expect(readFileSync(asset)).toEqual(original)
})

it('rejects foreign scope, caller-supplied receipt facts, stale rollback and revoked candidate bodies at the adapter boundary', async () => {
  expect(
    await previewPublication({
      vaultId: 'foreign',
      target: { type: 'candidate', candidateManifestId: candidate.ref.id },
      expectedActiveSequence: 0
    })
  ).toMatchObject({ ok: false, error: { code: 'WRONG_VAULT' } })
  expect(
    await previewPublication({ vaultId, target: { type: 'rollback', rollbackToManifestId: baseline.ref.id }, expectedActiveSequence: 0 })
  ).toMatchObject({ ok: false, error: { code: 'STALE_INPUT' } })
  expect(await confirmPublication({ previewToken: uuidv7(), idempotencyKey: uuidv7(), gate: { decision: 'pass' } } as never)).toMatchObject(
    { ok: false, error: { code: 'INVALID_INPUT' } }
  )
  expect(await confirmRejection({ previewToken: uuidv7(), idempotencyKey: uuidv7() })).toMatchObject({
    ok: false,
    error: { code: 'STALE_PREVIEW' }
  })
  expect(await gate({ vaultId, candidateManifestId: candidate.ref.id, evalRunId: uuidv7(), policyVersion: uuidv7() })).toMatchObject({
    ok: false,
    error: { code: 'NOT_FOUND' }
  })
  const version = actualVersion()
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
  expect(await previewRejection({ vaultId, candidateManifestId: candidate.ref.id, expectedCandidateVersion: version })).toMatchObject({
    ok: false,
    error: { code: 'RESTRICTED' }
  })
})

it('returns the real saved policy version when a closing window rejects its post-commit notification', async () => {
  fixture.notificationFailure = true
  const saved = await saveGatePolicy({
    vaultId,
    rules: {
      mandatoryChecks: ['integrity'],
      mustPassCaseRules: [{ caseId: uuidv7(), metric: 'quality', direction: 'at_least', threshold: 1, minimumSamples: 1 }],
      scenarioThresholds: []
    }
  })
  expect(saved.ok).toBe(true)
  if (!saved.ok) throw new Error('Expected committed policy receipt')
  expect(db.prepare('SELECT id FROM quality_gate_policies').get()).toEqual({ id: saved.data.id })
})

it('reads exact active sequence and candidate version without inventing an evaluation, policy, pass or write', async () => {
  const before = db.prepare('SELECT total_changes() n').get(),
    active = new RepresentationStore(opened()).active()!,
    context = await gateContext({ vaultId, candidateManifestId: candidate.ref.id })
  expect(context).toMatchObject({
    ok: true,
    data: {
      candidate: {
        manifestId: candidate.ref.id,
        version: actualVersion(),
        currentness: { state: 'unavailable', reasonCodes: ['NO_PAYLOAD'] }
      },
      active: { manifestId: active.manifest.id, sequence: active.sequence },
      evaluations: { items: [], total: { state: 'known', value: 0 } },
      selectedEvaluation: null,
      frozenPolicy: null,
      currentPolicyVersion: null
    }
  })
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
  expect(await gateContext({ vaultId, candidateManifestId: candidate.ref.id })).toMatchObject({ ok: false, error: { code: 'RESTRICTED' } })
})

it('pages only actual actor-owned confirmed runs and reads their exact frozen policy instead of the newest policy', async () => {
  const first = await queuedEvaluation(),
    second = await queuedEvaluation(),
    other = await queuedEvaluation('other-actor'),
    page = await gateContext({ vaultId, candidateManifestId: candidate.ref.id, pageSize: 1 })
  expect(page.ok).toBe(true)
  if (!page.ok) throw new Error('Expected actual gate context')
  expect(page.data.evaluations.total).toEqual({ state: 'known', value: 2 })
  expect(page.data.evaluations.items).toHaveLength(1)
  const cursor = page.data.evaluations.nextCursor!
  expect(cursor).toBeTruthy()
  const tail = await gateContext({ vaultId, candidateManifestId: candidate.ref.id, pageSize: 1, cursor })
  expect(tail.ok).toBe(true)
  if (!tail.ok) throw new Error('Expected actual second page')
  expect(new Set([...page.data.evaluations.items, ...tail.data.evaluations.items].map((row) => row.evalRunId))).toEqual(
    new Set([first.evalRunId, second.evalRunId])
  )
  const selected = await gateContext({ vaultId, candidateManifestId: candidate.ref.id, evalRunId: first.evalRunId })
  const actualPlan = db.prepare('SELECT dataset_version_id FROM eval_plans WHERE id=?').get(first.evalPlanId) as {
    dataset_version_id: string
  }
  expect(selected).toMatchObject({
    ok: true,
    data: {
      selectedEvaluation: {
        evalRunId: first.evalRunId,
        datasetVersionId: actualPlan.dataset_version_id,
        status: 'queued',
        resultKind: 'engineering_fixture'
      },
      frozenPolicy: { id: first.policy.id },
      currentPolicyVersion: other.policy.id
    }
  })
  expect(JSON.stringify(selected)).not.toContain(other.caseId)
  expect(JSON.stringify(selected)).not.toContain(other.evalRunId)
  expect(await gateContext({ vaultId, candidateManifestId: candidate.ref.id, evalRunId: other.evalRunId })).toMatchObject({
    ok: false,
    error: { code: 'NOT_FOUND' }
  })
  expect(
    await gateContext({ vaultId, candidateManifestId: candidate.ref.id, evalRunId: first.evalRunId, pageSize: 1, cursor })
  ).toMatchObject({ ok: false, error: { code: 'STALE_INPUT' } })
  expect(db.prepare('SELECT count(*) n FROM eval_execution_attempts').get()).toEqual({ n: 0 })
})

it('requires an already initialized current identity without creating one during the read', async () => {
  vi.spyOn(device, 'readCurrentUserId').mockReturnValue(null)
  const before = db.prepare('SELECT total_changes() n').get()
  expect(await gateContext({ vaultId, candidateManifestId: candidate.ref.id })).toMatchObject({
    ok: false,
    error: { code: 'RESTRICTED' }
  })
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
})

it('retains the current-vault boundary instead of reading another registered vault through publication authority', async () => {
  const before = db.prepare('SELECT total_changes() n').get()
  expect(await gateContext({ vaultId: 'another-vault', candidateManifestId: candidate.ref.id })).toMatchObject({
    ok: false,
    error: { code: 'WRONG_VAULT' }
  })
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
})

it('rejects an identity change across the asynchronous currentness read before exposing the old owner context', async () => {
  let reached!: () => void, release!: () => void
  const captured = new Promise<void>((resolve) => {
      reached = resolve
    }),
    resume = new Promise<void>((resolve) => {
      release = resolve
    }),
    original = PublicationOwner.prototype.captureCandidateCurrentness,
    identity = vi.spyOn(device, 'readCurrentUserId').mockReturnValue(actor)
  vi.spyOn(PublicationOwner.prototype, 'captureCandidateCurrentness').mockImplementation(async function (
    this: PublicationOwner,
    candidateId
  ) {
    const result = await original.call(this, candidateId)
    reached()
    await resume
    return result
  })
  const before = db.prepare('SELECT total_changes() n').get(),
    pending = gateContext({ vaultId, candidateManifestId: candidate.ref.id })
  await captured
  identity.mockReturnValue(null)
  release()
  expect(await pending).toMatchObject({ ok: false, error: { code: 'PERMISSION_CHANGED' } })
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
})

it('delegates real historical rollback eligibility independently from an ungraded ingest gate and confirms its actual receipt', async () => {
  const rejection = await previewRejection({ vaultId, candidateManifestId: candidate.ref.id, expectedCandidateVersion: actualVersion() })
  if (!rejection.ok) throw new Error('Expected real rejection preview')
  expect((await confirmRejection({ previewToken: rejection.data.previewToken, idempotencyKey: uuidv7() })).ok).toBe(true)
  const second = publishSelectedCorpus(db, vaultId, [{ root, units }]).manifest,
    active = new RepresentationStore(opened()).active()!,
    preview = await previewPublication({
      vaultId,
      target: { type: 'rollback', rollbackToManifestId: baseline.ref.id },
      expectedActiveSequence: active.sequence
    })
  expect(preview).toMatchObject({
    ok: true,
    data: {
      action: 'rollback',
      fromManifestId: second.ref.id,
      toManifestId: baseline.ref.id,
      gate: { decision: 'incomparable' },
      rollbackEligibility: { state: 'eligible' }
    }
  })
  if (!preview.ok) throw new Error('Expected real rollback preview')
  const confirmed = await confirmPublication({ previewToken: preview.data.previewToken, idempotencyKey: uuidv7() })
  expect(confirmed).toMatchObject({
    ok: true,
    data: { fromManifestId: second.ref.id, toManifestId: baseline.ref.id, sequence: active.sequence + 1 }
  })
  expect(new RepresentationStore(opened()).active()?.manifest.id).toBe(baseline.ref.id)
  expect(readFileSync(asset)).toEqual(original)
})
