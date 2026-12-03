import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { dirname, join } from 'node:path'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { v7 as uuidv7 } from 'uuid'
const fixture = await vi.hoisted(async () => {
  const fs = await import('node:fs'),
    os = await import('node:os'),
    path = await import('node:path'),
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jiwei-experiments-'))
  fs.mkdirSync(path.join(dir, 'out/main'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'out/main/index.js'), '// controlled build receipt; no model\n')
  return {
    dir,
    conn: null as Database.Database | null,
    orm: null as ReturnType<typeof drizzle> | null,
    sends: 0,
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
    on() {},
    once() {}
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle() {}, on() {} },
  nativeTheme: {},
  dialog: {},
  Notification: class {
    static isSupported() {
      return false
    }
  },
  safeStorage: { decryptString: (v: Buffer) => v.toString() },
  net: {
    fetch() {
      fixture.sends++
      throw new Error('NO_PROVIDER_EXPECTED')
    }
  }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../../db', async (original) => ({
  ...(await original<object>()),
  getSqlite: () => fixture.conn,
  getDb: () => fixture.orm,
  assetsDir: () => join(fixture.dir, 'assets'),
  onDatabaseClosing: (cb: (db: Database.Database) => void) => {
    fixture.closing.add(cb)
    return () => fixture.closing.delete(cb)
  }
}))
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { storedAssetPath } from '../../assetPaths'
import { publishSelectedCorpus } from '../../ai/__tests__/selectedRetrievalFixture'
import { RepresentationStore } from '../../ai/representationStore'
import { saveDatasetDraft, confirmDatasetDraft, freezeDatasetVersion, readFrozenDataset } from '../datasets'
import { startJobs, stopJobs, stopJobsAndWait } from '../../jobs'
import { userId } from '../../device'
import { previewRetrievalEvaluationWork } from '../evaluationDefinitions'
import { confirmWork } from '../evaluationService'
import { registerEvaluationJob } from '../evaluationRunner'
import { previewCloneExperimentIn, readExperimentComparisonIn, readExperimentComparison } from '../experiments'

const vaultId = 'experiments-vault',
  root = { vaultId, entityType: 'source' as const, entityId: 'source' },
  parts = ['Pressure header.\n', 'Pressure value is 12 kPa.\n', 'Thermal boundary is 40 C.\n'],
  original = Buffer.from(parts.join('')),
  originalHash = payloadHash(original),
  budget = { maxTokens: 131072, maxModelCalls: 16, maxDurationMs: 100000, maxCost: 0, currency: 'USD' }
let db: Database.Database
const opened = () => ({ connection: db, vaultId })
beforeAll(() => {
  stopJobs()
  db = openKnowledgeConnection(join(fixture.dir, 'jiwei.db'))
  fixture.conn = db
  fixture.orm = drizzle(db)
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(fixture.orm, { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(fixture.dir, 'jiwei-config.json'),
    JSON.stringify({ dataDir: fixture.dir, vaults: [{ id: vaultId, name: 'Engineering fixture', path: fixture.dir }] })
  )
  const path = storedAssetPath(join(fixture.dir, 'assets'), originalHash, 'txt')
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, original)
  db.prepare("INSERT INTO assets(id,ext,size,created_at) VALUES(?,'txt',?,1)").run(originalHash, original.length)
  db.prepare(
    "INSERT INTO sources(id,title,kind,asset_id,accessed_at,created_at,updated_at) VALUES('source','PRIVATE SOURCE TITLE','file',?,1,1,1)"
  ).run(originalHash)
  parts.forEach((text, i) =>
    db
      .prepare(
        "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES(?,'source',?,'paragraph','{}',?,?,1,1)"
      )
      .run(`segment-${i}`, i, text, payloadHash(text))
  )
})
afterAll(async () => {
  await stopJobsAndWait()
  for (const close of fixture.closing) close(db)
  const { closeProfileDb } = await import('../../../db/profile')
  closeProfileDb()
  db.close()
  fixture.conn = null
  rmSync(fixture.dir, { recursive: true, force: true })
})

it('clones a real frozen plan, compares actual single-strategy regression by case, and keeps unrun cells in both denominators', async () => {
  const actor = userId(),
    selected = publishSelectedCorpus(
      db,
      vaultId,
      [
        {
          root,
          units: parts.map((text, i) => ({
            nativeId: `segment-${i}`,
            text,
            location: {
              kind: 'text' as const,
              start: parts.slice(0, i).join('').length,
              end: parts.slice(0, i + 1).join('').length,
              precision: 'exact' as const,
              validationStatus: 'verified' as const
            }
          }))
        }
      ],
      { originalSnapshots: [{ rootRef: root, snapshotHash: originalHash }], registerStoredRecipe: true }
    ),
    caseIds = [uuidv7(), uuidv7()],
    cases = caseIds.map((id, i) => ({
      id,
      question: 'pressure',
      scenario: i ? 'boundary' : 'returned',
      format: 'text',
      scope: [root],
      expectedAnswer: 'Engineering original span availability',
      expectedEvidence: [
        {
          id: uuidv7(),
          datasetSourceKey: 'source',
          rootRef: root,
          originalHash,
          fact: 'Coordinate availability only',
          nativeSpans: [
            {
              rootRef: root,
              originalHash,
              location: {
                kind: 'text' as const,
                start: i ? parts[0].length + parts[1].length : 0,
                end: i ? original.length : parts[0].length + parts[1].length,
                precision: 'exact' as const
              }
            }
          ],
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
      rubric: { version: 'engineering-v1', criteria: [{ id: uuidv7(), description: 'Actual span coverage', required: true, weight: 1 }] }
    })),
    draft = await saveDatasetDraft(opened(), actor, { vaultId, name: 'Clone engineering evidence', expectedVersion: 0, cases }),
    confirmed = await confirmDatasetDraft(opened(), actor, {
      vaultId,
      draftVersionId: draft.versionId,
      contentHash: draft.contentHash,
      confirmed: true,
      basis: 'Engineering fixture review, no human product acceptance.'
    }),
    frozen = await freezeDatasetVersion(opened(), { vaultId, draftVersionId: confirmed.versionId, contentHash: confirmed.contentHash }),
    frozenSnapshot = await readFrozenDataset(opened(), { versionId: frozen.versionId }),
    gateId = uuidv7()
  db.prepare(
    'INSERT INTO quality_gate_policies(id,policy_version,mandatory_checks,must_pass_case_rules,scenario_thresholds,sample_rules,created_at) VALUES(?,?,?,?,?,?,1)'
  ).run(
    gateId,
    'engineering-v1',
    '["integrity","coverage"]',
    JSON.stringify([
      { caseId: frozenSnapshot.caseIds[0], metric: 'evidence_recall', direction: 'at_least', threshold: 1, minimumSamples: 1 }
    ]),
    '[]',
    '{}'
  )
  registerEvaluationJob()
  const preview = await previewRetrievalEvaluationWork(opened(), actor, {
      vaultId,
      datasetVersionId: frozen.versionId,
      candidateManifestId: selected.manifest.ref.id,
      repetitions: 1,
      budget,
      gatePolicyVersion: gateId
    }),
    confirmedWork = await confirmWork({ previewToken: preview.previewToken, idempotencyKey: uuidv7() })
  if (!confirmedWork.ok) throw new Error(confirmedWork.error.code)
  startJobs()
  await vi.waitFor(
    () => expect(db.prepare('SELECT status FROM jobs WHERE id=?').get(confirmedWork.data.jobId)).toEqual({ status: 'done' }),
    { timeout: 10000 }
  )
  const source = db.prepare('SELECT id,eval_plan_id FROM eval_runs WHERE job_id=?').get(confirmedWork.data.jobId) as {
      id: string
      eval_plan_id: string
    },
    sourcePlan = db.prepare('SELECT * FROM eval_plans WHERE id=?').get(source.eval_plan_id) as { configurations: string },
    sourceMatrix = db.prepare('SELECT * FROM eval_expected_matrix WHERE plan_id=? ORDER BY id').all(source.eval_plan_id),
    configurationId = JSON.parse(sourcePlan.configurations)[0].id as string,
    beforeJobs = db.prepare('SELECT count(*) n FROM jobs').get()
  const exact = await previewCloneExperimentIn(opened(), actor, { vaultId, sourceRunId: source.id, change: { type: 'none' } })
  expect(exact).toMatchObject({ state: 'ready', execution: 'not_started', actualCost: { state: 'unknown', value: null } })
  expect(exact.proposed!.planId).not.toBe(source.eval_plan_id)
  expect(exact.proposed!.frozenN).toBe(2)
  expect(db.prepare('SELECT count(*) n FROM jobs').get()).toEqual(beforeJobs)
  expect(db.prepare('SELECT * FROM eval_plans WHERE id=?').get(source.eval_plan_id)).toEqual(sourcePlan)
  expect(db.prepare('SELECT * FROM eval_expected_matrix WHERE plan_id=? ORDER BY id').all(source.eval_plan_id)).toEqual(sourceMatrix)

  const store = new RepresentationStore(opened()),
    old = store.getManifest(selected.manifest.ref),
    lexical = old.lexicalEntries.slice(0, 1),
    subset = store.createManifest({
      id: { vaultId, id: uuidv7() },
      baseManifest: old.ref,
      roots: old.roots.map((r) => ({
        root: { vaultId, entityType: r.rootType as 'source', entityId: r.rootId },
        revision: { vaultId, id: r.revisionId }
      })),
      lexicalEntries: lexical.map((id) => ({ vaultId, id })),
      projectionEntries: [],
      lexicalBinding: { ...old.lexicalBinding, memberHash: payloadHash(JSON.stringify([...lexical].sort())) },
      vectorBinding: old.vectorBinding,
      embeddingProfileId: old.embeddingProfileId,
      compatibilityEpoch: old.compatibilityEpoch,
      strategyHash: payloadHash('actual lexical member subset'),
      purpose: 'ingest'
    })
  const changed = await previewCloneExperimentIn(opened(), actor, {
    vaultId,
    sourceRunId: source.id,
    change: { type: 'manifest', configurationId, manifestId: subset.ref.id }
  })
  expect(changed.controls).toMatchObject({ state: 'single_variable', variable: 'strategy', changedVariables: ['strategy'] })
  const cloneReceipt = await confirmWork({ previewToken: changed.previewToken!, idempotencyKey: uuidv7() })
  if (!cloneReceipt.ok) throw new Error(cloneReceipt.error.code)
  await vi.waitFor(
    () => expect(db.prepare('SELECT status FROM jobs WHERE id=?').get(cloneReceipt.data.jobId)).toEqual({ status: 'done' }),
    { timeout: 10000 }
  )
  const cloneRun = db.prepare('SELECT id FROM eval_runs WHERE job_id=?').get(cloneReceipt.data.jobId) as { id: string },
    input = { vaultId, left: { evalRunId: source.id, configurationId }, right: { evalRunId: cloneRun.id, configurationId }, pageSize: 1 },
    first = await readExperimentComparisonIn(opened(), actor, input),
    second = await readExperimentComparisonIn(opened(), actor, { ...input, cursor: first.rows.nextCursor! })
  expect(first.controls).toMatchObject({ state: 'single_variable', variable: 'strategy' })
  expect(first.counts).toMatchObject({ leftFrozenN: 2, rightFrozenN: 2, pairSlots: 2, comparableN: 2, regressedN: 1, unchangedN: 1 })
  expect(first.overall.state).toBe('comparable')
  expect(first.overall.delta!).toBeLessThan(0)
  const submittedPairs = [...first.rows.items, ...second.rows.items]
  expect(submittedPairs.map((r) => r.state).sort()).toEqual(['regressed', 'unchanged'])
  expect(submittedPairs.map((r) => r.caseOrdinal).sort()).toEqual([1, 2])
  await expect(readExperimentComparisonIn(opened(), actor, { ...input, pageSize: 2, cursor: first.rows.nextCursor! })).rejects.toThrow(
    'INVALID_INPUT'
  )
  await expect(readExperimentComparisonIn(opened(), 'foreign-actor', input)).rejects.toThrow('RESTRICTED')
  expect(JSON.stringify(first)).not.toMatch(/PRIVATE SOURCE TITLE|Pressure value/)
  db.exec('BEGIN')
  try {
    db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('language','\"zh-CN\"')").run()
    const missingProof = await readExperimentComparisonIn(opened(), actor, input)
    expect(missingProof.controls).toMatchObject({ state: 'incomparable', basisHash: null })
    expect(missingProof.controls.reasonCodes).toContain('CONTROL_EVIDENCE_UNAVAILABLE')
    expect(missingProof.rows.items.every((row) => row.delta === null)).toBe(true)
  } finally {
    db.exec('ROLLBACK')
  }
  await stopJobsAndWait()
  const queued = await confirmWork({ previewToken: exact.previewToken!, idempotencyKey: uuidv7() })
  if (!queued.ok) throw new Error(queued.error.code)
  const queuedRun = db.prepare('SELECT id FROM eval_runs WHERE job_id=?').get(queued.data.jobId) as { id: string },
    unrun = await readExperimentComparisonIn(opened(), actor, {
      ...input,
      right: { evalRunId: queuedRun.id, configurationId },
      pageSize: 100
    })
  expect(unrun.counts).toMatchObject({ leftFrozenN: 2, rightFrozenN: 2, pairSlots: 2, unmeasuredN: 2 })
  expect(unrun.rows.items.every((row) => row.delta === null && row.right?.status === 'not_run')).toBe(true)
  const different = publishSelectedCorpus(
      db,
      vaultId,
      [{ root, units: [{ nativeId: 'segment-0', text: 'Different engineering representation' }] }],
      { originalSnapshots: [{ rootRef: root, snapshotHash: originalHash }], registerStoredRecipe: true }
    ),
    planCount = db.prepare('SELECT count(*) n FROM eval_plans').get(),
    rejected = await previewCloneExperimentIn(opened(), actor, {
      vaultId,
      sourceRunId: source.id,
      change: { type: 'manifest', configurationId, manifestId: different.manifest.ref.id }
    })
  expect(rejected).toMatchObject({ state: 'incomparable', previewToken: null, proposed: null, controls: { state: 'incomparable' } })
  expect(rejected.controls.changedVariables.length).toBeGreaterThan(1)
  expect(rejected.controls.reasonCodes).toContain('MULTIPLE_CHANGED_VARIABLES')
  expect(db.prepare('SELECT count(*) n FROM eval_plans').get()).toEqual(planCount)
  expect(db.prepare('SELECT availability,impact_payload_id FROM change_previews ORDER BY rowid DESC LIMIT 1').get()).toEqual({
    availability: 'unavailable',
    impact_payload_id: null
  })
  const evaluationModule = await import('../evaluation'),
    canonicalRead = evaluationModule.readEvaluation
  const canonicalPreview = evaluationModule.previewEvaluation
  for (const fault of ['source_epoch', 'job_bytes', 'connection'] as const) {
    db.exec('BEGIN')
    const interception = vi.spyOn(evaluationModule, 'previewEvaluation').mockImplementationOnce(async (...args) => {
      const value = await canonicalPreview(...args)
      if (fault === 'source_epoch') db.prepare("UPDATE sources SET title='Changed during clone preview' WHERE id='source'").run()
      if (fault === 'job_bytes') db.prepare("UPDATE jobs SET payload=payload||' ' WHERE id=?").run(confirmedWork.data.jobId)
      if (fault === 'connection') fixture.conn = null
      return value
    })
    try {
      await expect(
        previewCloneExperimentIn(opened(), actor, { vaultId, sourceRunId: source.id, change: { type: 'none' } })
      ).rejects.toThrow(fault === 'connection' ? 'WRONG_VAULT' : 'STALE_INPUT')
      expect(db.prepare('SELECT availability,impact_payload_id FROM change_previews ORDER BY rowid DESC LIMIT 1').get()).toEqual({
        availability: 'unavailable',
        impact_payload_id: null
      })
    } finally {
      fixture.conn = db
      interception.mockRestore()
      db.exec('ROLLBACK')
    }
  }
  for (const fault of ['source_epoch', 'job_bytes', 'connection'] as const) {
    db.exec('BEGIN')
    const interception = vi.spyOn(evaluationModule, 'readEvaluation').mockImplementationOnce(async (...args) => {
      const value = await canonicalRead(...args)
      if (fault === 'source_epoch') db.prepare("UPDATE sources SET title='Changed during compare' WHERE id='source'").run()
      if (fault === 'job_bytes') db.prepare("UPDATE jobs SET payload=payload||' ' WHERE id=?").run(confirmedWork.data.jobId)
      if (fault === 'connection') fixture.conn = null
      return value
    })
    try {
      await expect(readExperimentComparisonIn(opened(), actor, input)).rejects.toThrow(
        fault === 'connection' ? 'WRONG_VAULT' : 'STALE_INPUT'
      )
    } finally {
      fixture.conn = db
      interception.mockRestore()
      db.exec('ROLLBACK')
    }
  }
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
  const denied = await readExperimentComparison(input)
  expect(denied).toMatchObject({ ok: false, error: { code: 'RESTRICTED', message: 'RESTRICTED' } })
  expect(JSON.stringify(denied)).not.toMatch(/PRIVATE SOURCE TITLE|Pressure value/)
  expect(fixture.sends).toBe(0)
  expect(db.prepare('SELECT * FROM eval_plans WHERE id=?').get(source.eval_plan_id)).toEqual(sourcePlan)
}, 20000)
