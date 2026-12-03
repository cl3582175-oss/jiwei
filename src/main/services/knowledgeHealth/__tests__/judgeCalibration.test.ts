import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, readdirSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import { assertReviewPayloadOwnership } from './reviewPayloadOwnershipFixture'
import { validateRagStorageUpgrade } from '../../../db/ragStorageIntegrity'
const env = vi.hoisted(() => ({
  directory: '',
  connection: null as Database.Database | null,
  close: new Set<(connection: Database.Database) => void>(),
  sends: 0
}))
vi.mock('electron', () => ({
  app: { getPath: () => env.directory, getAppPath: () => process.cwd(), isPackaged: false, getLocale: () => 'en', on() {}, once() {} },
  ipcMain: { on() {}, handle() {} },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: {},
  safeStorage: { decryptString: () => 'nonsecret-engineering-key' },
  net: {
    fetch() {
      env.sends++
      throw new Error('NO_MODEL_EXPECTED')
    }
  }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../../events', () => ({ emit() {}, onMainEvent: () => () => {} }))
vi.mock('../../../db', async (original) => ({
  ...(await original<object>()),
  getSqlite: () => env.connection,
  getDb: () => drizzle(env.connection!),
  assetsDir: () => join(env.directory, 'assets'),
  onDatabaseClosing: (listener: (connection: Database.Database) => void) => {
    env.close.add(listener)
    return () => env.close.delete(listener)
  }
}))
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { registerPayloadFunctions, payloadHash, putDerivedPayload } from '../../../db/derivedPayloads'
import { storedAssetPath } from '../../assetPaths'
import { saveDatasetDraft, confirmDatasetDraft, freezeDatasetVersion, readFrozenDataset } from '../datasets'
import { configureEvaluationDefinition } from '../evaluationDefinitions'
import { createJudgeStudy, readJudgeStudy, listJudgeStudies, assessJudgeStudy, enforceJudgeCalibrationLifetime } from '../judgeCalibration'
const vaultId = 'human-calibration-engineering',
  author = 'actual-local-reviewer',
  root = { vaultId, entityType: 'source' as const, entityId: 'original' },
  text = 'Pressure is 12 kPa.',
  bytes = Buffer.from(text),
  originalHash = payloadHash(bytes),
  budget = { maxTokens: 100000, maxModelCalls: 1, maxDurationMs: 100000, maxCost: 0, currency: 'USD' }
let opened: { connection: Database.Database; vaultId: string },
  dataset: Awaited<ReturnType<typeof readFrozenDataset>>,
  metricVersion: string
beforeEach(async () => {
  env.sends = 0
  env.directory = mkdtempSync(join(tmpdir(), 'jiwei-judge-study-'))
  const db = (env.connection = openKnowledgeConnection(join(env.directory, 'jiwei.db')))
  opened = { connection: db, vaultId }
  db.loadExtension(getLoadablePath())
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(env.directory, 'jiwei-config.json'),
    JSON.stringify({ dataDir: env.directory, vaults: [{ id: vaultId, name: 'Engineering study', path: env.directory }] })
  )
  const file = storedAssetPath(join(env.directory, 'assets'), originalHash, 'txt')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, bytes)
  db.prepare('INSERT INTO assets(id,ext,mime,size,created_at) VALUES(?,?,?,?,1)').run(originalHash, 'txt', 'text/plain', bytes.length)
  db.prepare(
    "INSERT INTO sources(id,title,kind,asset_id,space,ai_excluded,accessed_at,created_at,updated_at) VALUES('original','Original','file',?,'library',0,1,1,1)"
  ).run(originalHash)
  db.prepare(
    "INSERT INTO providers(id,kind,name,base_url,api_key_enc,models,model_caps,created_at,updated_at) VALUES('engineering','deepseek','Engineering configuration','https://api.deepseek.com',?,'[\"deepseek-flash\"]','{}',1,1)"
  ).run(Buffer.from('nonsecret-placeholder'))
  db.prepare("INSERT INTO settings(key,value) VALUES('budget',?)").run(
    JSON.stringify({ perRun: 10, daily: null, monthly: null, currency: 'USD' })
  )
  const draft = await saveDatasetDraft(opened, author, {
    vaultId,
    name: 'Independent split engineering fixture',
    expectedVersion: 0,
    cases: [0, 1].map((index) => ({
      id: uuidv7(),
      question: 'Pressure question ' + index,
      scenario: 'pressure',
      format: 'text',
      scope: [root],
      expectedAnswer: '12 kPa',
      expectedEvidence: [
        {
          id: uuidv7(),
          datasetSourceKey: 'original',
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
      rubric: { version: 'rubric-v1', criteria: [{ id: uuidv7(), description: 'Answer accurately', required: true, weight: 1 }] }
    }))
  })
  const confirmed = await confirmDatasetDraft(opened, author, {
      vaultId,
      draftVersionId: draft.versionId,
      contentHash: draft.contentHash,
      confirmed: true,
      basis: 'Engineering confirmation protocol, not human quality acceptance.'
    }),
    frozen = await freezeDatasetVersion(opened, { vaultId, draftVersionId: confirmed.versionId, contentHash: confirmed.contentHash })
  dataset = await readFrozenDataset(opened, { versionId: frozen.versionId })
  metricVersion = configureEvaluationDefinition(opened, author, {
    vaultId,
    judgeTarget: { providerId: 'engineering', model: 'deepseek-flash', effort: 'high' },
    generationBudget: budget,
    judgeBudget: budget
  }).metricVersion
})
afterEach(() => {
  for (const callback of [...env.close]) callback(env.connection!)
  env.connection?.close()
  env.connection = null
  rmSync(env.directory, { recursive: true, force: true })
})
const request = () => ({
  datasetVersionId: dataset.versionId,
  metricVersion,
  calibrationCaseIds: [dataset.caseIds[0]],
  holdoutCaseIds: [dataset.caseIds[1]],
  minimumCalibrationCases: 1,
  minimumHoldoutCases: 1,
  scoreTolerance: 0,
  confirmedUntunedHoldout: true,
  basis: 'Explicit engineering attestation; no genuine human calibration is asserted.'
})
it('freezes an actual complete disjoint split and keeps human-confirmed gold uncalibrated', async () => {
  const study = await createJudgeStudy(opened, author, request()),
    read = await readJudgeStudy(opened, author, study.id)
  expect(read.assessment).toMatchObject({
    state: 'incomplete',
    calibration: { assigned: 1, reviewed: 0, scored: 0, unknown: 1 },
    holdout: { assigned: 1, unknown: 1 }
  })
  assertReviewPayloadOwnership(opened.connection, 'eval_judge_studies', study.id, 'attestation_payload_id')
  expect(() => validateRagStorageUpgrade(opened.connection)).not.toThrow()
  expect(await createJudgeStudy(opened, author, request())).toEqual(study)
  await expect(
    createJudgeStudy(opened, author, { ...request(), basis: 'Do not silently replace a frozen split or its attestation.' })
  ).rejects.toThrow('JUDGE_STUDY_ALREADY_FROZEN')
  const page = await listJudgeStudies(opened, author, { datasetVersionId: dataset.versionId, metricVersion, pageSize: 1 })
  expect(page.items).toEqual([{ ...study, availability: 'available' }])
  expect(page.total).toEqual({ state: 'known', value: 1, unit: 'studies' })
  expect(JSON.stringify(page)).not.toContain('Explicit engineering attestation')
  expect((await listJudgeStudies(opened, 'another-actor', { datasetVersionId: dataset.versionId, metricVersion })).items).toEqual([])
  await expect(
    listJudgeStudies(opened, author, { datasetVersionId: dataset.versionId, metricVersion, cursor: 'bad-cursor' })
  ).rejects.toThrow('JUDGE_STUDY_CURSOR_STALE')
  expect(() => opened.connection.prepare("UPDATE eval_judge_studies SET holdout_case_ids='[]' WHERE id=?").run(study.id)).toThrow(
    'JUDGE_STUDY_IMMUTABLE'
  )
  const row = opened.connection.prepare('SELECT * FROM eval_judge_studies WHERE id=?').get(study.id) as Record<
      string,
      string | number | null
    >,
    changed = { ...row, calibration_case_ids: row.holdout_case_ids, holdout_case_ids: row.calibration_case_ids }
  expect(() =>
    opened.connection
      .prepare(
        `INSERT OR REPLACE INTO eval_judge_studies(${Object.keys(changed).join(',')}) VALUES(${Object.keys(changed)
          .map(() => '?')
          .join(',')})`
      )
      .run(...Object.values(changed))
  ).toThrow('JUDGE_STUDY_IMMUTABLE')
  expect(() => opened.connection.prepare('DELETE FROM eval_judge_studies WHERE id=?').run(study.id)).toThrow('JUDGE_STUDY_IMMUTABLE')
  expect(env.sends).toBe(0)
})
it('rejects overlap, omitted denominator, missing attestation and forged ownership before creating a study', async () => {
  const original = request()
  for (const raw of [
    { ...original, holdoutCaseIds: original.calibrationCaseIds },
    { ...original, holdoutCaseIds: [uuidv7()] },
    { ...original, confirmedUntunedHoldout: false }
  ])
    await expect(createJudgeStudy(opened, author, raw)).rejects.toThrow()
  expect(opened.connection.prepare('SELECT count(*) n FROM eval_judge_studies').get()).toEqual({ n: 0 })
})
it('rejects a stored same-dataset attestation with another review lifecycle before upgrade or restore', async () => {
  const study = await createJudgeStudy(opened, author, request()),
    db = opened.connection,
    payload = db
      .prepare('SELECT d.bytes FROM eval_judge_studies s JOIN derived_payloads d ON d.id=s.attestation_payload_id WHERE s.id=?')
      .get(study.id) as { bytes: Buffer },
    scope = { ownerType: 'dataset_version' as const, ownerId: dataset.versionId, lifecycle: 'evaluation-judge-study-v1:another-study' },
    foreign = putDerivedPayload(db, scope, payload.bytes)
  // Deliberately simulate invalid older/imported storage. The live SQL guards
  // reject this mutation; upgrade preflight must independently detect it too.
  db.exec(
    'DROP TRIGGER eval_judge_study_immutable; DROP TRIGGER eval_judge_studies_payload_scope_immutable; DROP TRIGGER eval_judge_studies_payload_owner_update'
  )
  db.prepare('UPDATE eval_judge_studies SET attestation_payload_id=?,payload_scope_key=? WHERE id=?').run(
    foreign,
    JSON.stringify([scope.ownerType, scope.ownerId, scope.lifecycle]),
    study.id
  )
  expect(() => validateRagStorageUpgrade(db)).toThrow('RAG_V3_STORED_STATE_INVALID')
  expect(env.sends).toBe(0)
})
it('erases actual attestation bytes on revocation and cannot resurrect them after regrant', async () => {
  const study = await createJudgeStudy(opened, author, request()),
    row = opened.connection.prepare('SELECT attestation_payload_id FROM eval_judge_studies WHERE id=?').get(study.id) as {
      attestation_payload_id: string
    }
  opened.connection.prepare("UPDATE sources SET ai_excluded=1 WHERE id='original'").run()
  enforceJudgeCalibrationLifetime(opened.connection, vaultId)
  expect(opened.connection.prepare('SELECT availability,attestation_payload_id FROM eval_judge_studies WHERE id=?').get(study.id)).toEqual({
    availability: 'restricted',
    attestation_payload_id: null
  })
  expect(opened.connection.prepare('SELECT 1 FROM derived_payloads WHERE id=?').get(row.attestation_payload_id)).toBeUndefined()
  opened.connection.prepare("UPDATE sources SET ai_excluded=0 WHERE id='original'").run()
  await expect(readJudgeStudy(opened, author, study.id)).rejects.toThrow('JUDGE_STUDY_UNAVAILABLE')
})
it('blocks human/model disagreement, omitted holdout samples and engineering results without fabricating a score', () => {
  const study = { calibrationCaseIds: ['a'], holdoutCaseIds: ['b'], minimumCalibrationCases: 1, minimumHoldoutCases: 1, scoreTolerance: 0 }
  const agreed = { humanScore: 1, humanVerdict: 'pass' as const, modelScore: 1, modelVerdict: 'pass' as const, formal: true }
  expect(
    assessJudgeStudy(study, [
      { caseId: 'a', ...agreed },
      { caseId: 'b', ...agreed }
    ]).state
  ).toBe('ready')
  expect(
    assessJudgeStudy(study, [
      { caseId: 'a', ...agreed },
      { caseId: 'b', ...agreed, humanScore: 0, humanVerdict: 'fail' }
    ]).state
  ).toBe('needs_review')
  expect(assessJudgeStudy(study, [{ caseId: 'a', ...agreed }])).toMatchObject({ state: 'incomplete', holdout: { assigned: 1, unknown: 1 } })
  expect(
    assessJudgeStudy(study, [
      { caseId: 'a', ...agreed },
      { caseId: 'b', ...agreed, formal: false }
    ]).state
  ).toBe('unconfigured')
})
it('upgrades an actual pre-calibration database without replacing old rows or original files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jiwei-judge-study-upgrade-')),
    folder = join(dir, 'migrations'),
    db = openKnowledgeConnection(join(dir, 'legacy.db'))
  try {
    db.loadExtension(getLoadablePath())
    registerPayloadFunctions(db)
    db.pragma('foreign_keys=ON')
    mkdirSync(join(folder, 'meta'), { recursive: true })
    const journal = JSON.parse(readFileSync('resources/migrations/meta/_journal.json', 'utf8'))
    journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx < 67)
    writeFileSync(join(folder, 'meta/_journal.json'), JSON.stringify(journal))
    for (const name of readdirSync('resources/migrations').filter((name) => name.endsWith('.sql') && !name.startsWith('0067_')))
      symlinkSync(join(process.cwd(), 'resources/migrations', name), join(folder, name))
    migrate(drizzle(db), { migrationsFolder: folder })
    db.prepare(
      "INSERT INTO notes(id,title,learned_at,edited_at,created_at,updated_at) VALUES('legacy-retained','retained original metadata',1,1,1,1)"
    ).run()
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name='eval_judge_studies'").get()).toBeUndefined()
    migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
    expect(db.prepare("SELECT title FROM notes WHERE id='legacy-retained'").get()).toEqual({ title: 'retained original metadata' })
    expect(db.prepare('SELECT count(*) n FROM eval_judge_studies').get()).toEqual({ n: 0 })
    expect(db.pragma('foreign_key_check')).toEqual([])
    expect(db.pragma('quick_check')).toEqual([{ quick_check: 'ok' }])
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
