import { afterAll, beforeAll, expect, it, vi } from 'vitest'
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
  db: null as Database.Database | null,
  sends: 0,
  closing: new Set<(db: Database.Database) => void>()
}))
vi.mock('electron', () => ({
  app: {
    getPath: () => fixture.dir,
    getAppPath: () => process.cwd(),
    getVersion: () => 'fixture',
    getLocale: () => 'en',
    isPackaged: false,
    on() {},
    once() {}
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} },
  dialog: {},
  safeStorage: { decryptString: () => 'engineering-nonsecret' },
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
  getSqlite: () => fixture.db,
  getDb: () => drizzle(fixture.db!),
  assetsDir: () => join(fixture.dir, 'assets'),
  onDatabaseClosing: (cb: (db: Database.Database) => void) => {
    fixture.closing.add(cb)
    return () => fixture.closing.delete(cb)
  }
}))
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { storedAssetPath } from '../../assetPaths'
import { userId } from '../../device'
import { saveDatasetDraft, confirmDatasetDraft, freezeDatasetVersion, readDatasetDetail } from '../datasets'
import { configureEvaluationDefinition } from '../evaluationDefinitions'
import { QualityGates } from '../gates'
import { publishSelectedCorpus } from '../../ai/__tests__/selectedRetrievalFixture'
import { recordAnswerFeedback } from '../feedback'
import { captureManualFormAuthority, assertManualFormLifetime } from '../manualFormAuthority'
import { saveManualDraftsIn, readManualDraftsIn } from '../manualDrafts'
import { ManualDraftEntriesSchema } from '@shared/knowledgeManualDrafts'
const vaultId = 'manual-form-vault',
  root = { vaultId, entityType: 'source' as const, entityId: 'original' },
  bytes = Buffer.from('Pressure is 12 kPa.'),
  originalHash = payloadHash(bytes),
  budget = { maxTokens: 100000, maxModelCalls: 1, maxDurationMs: 100000, maxCost: 0, currency: 'USD' }
let db: Database.Database,
  actor: string,
  datasetId: string,
  versionId: string,
  contentHash: string,
  configurationId: string,
  metricVersion: string,
  policyVersion: string,
  manifestId: string,
  datasetVersion: number,
  mandatoryCaseId: string
const opened = () => ({ connection: db, vaultId }),
  emptyBudget = { tokens: '', calls: '', seconds: '', cost: '' },
  emptyTarget = { providerId: null, model: null },
  gateData = () => ({
    basePolicyVersion: policyVersion,
    mandatoryChecks: ['integrity', 'authorization', 'coverage'],
    caseRules: [],
    scenarioRules: [],
    retained: true
  }),
  datasetSelector = () => ({
    kind: 'dataset',
    vaultId,
    target: { type: 'version', datasetId, versionId, contentHash, expectedVersion: datasetVersion }
  }),
  gateRules = () => ({
    mandatoryChecks: ['integrity', 'authorization', 'coverage'] as ('integrity' | 'authorization' | 'coverage')[],
    mustPassCaseRules: [
      { caseId: mandatoryCaseId, metric: 'answer_quality', direction: 'at_least' as const, threshold: 0, minimumSamples: 1 }
    ],
    scenarioThresholds: []
  })
beforeAll(async () => {
  fixture.dir = mkdtempSync(join(tmpdir(), 'jiwei-manual-forms-'))
  db = fixture.db = openKnowledgeConnection(join(fixture.dir, 'jiwei.db'))
  db.pragma('foreign_keys=ON')
  db.loadExtension(getLoadablePath())
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(fixture.dir, 'jiwei-config.json'),
    JSON.stringify({ dataDir: fixture.dir, vaults: [{ id: vaultId, name: 'Engineering fixture', path: fixture.dir }] })
  )
  actor = userId()
  const file = storedAssetPath(join(fixture.dir, 'assets'), originalHash, 'txt')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, bytes)
  db.prepare('INSERT INTO assets(id,ext,mime,size,created_at) VALUES(?,?,?,?,1)').run(originalHash, 'txt', 'text/plain', bytes.length)
  db.prepare(
    "INSERT INTO sources(id,title,kind,asset_id,space,ai_excluded,accessed_at,created_at,updated_at) VALUES('original','Original','file',?,'library',0,1,1,1)"
  ).run(originalHash)
  db.prepare(
    "INSERT INTO providers(id,kind,name,base_url,api_key_enc,models,model_caps,created_at,updated_at) VALUES('engineering','deepseek','Engineering metadata','https://api.deepseek.com',?,'[\"deepseek-flash\"]','{}',1,1)"
  ).run(Buffer.from('fixture-nonsecret'))
  const draft = await saveDatasetDraft(opened(), actor, {
      vaultId,
      name: 'Actual manual form fixture',
      expectedVersion: 0,
      cases: [0, 1].map((i) => ({
        id: uuidv7(),
        question: 'Pressure ' + i,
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
            nativeSpans: [
              { rootRef: root, originalHash, location: { kind: 'text', start: 0, end: [...bytes.toString()].length, precision: 'exact' } }
            ],
            fact: '12 kPa',
            fieldAssertions: [],
            requiredContext: [],
            equivalencePolicy: { version: 'strict-v1', acceptedExpressions: [] },
            humanOrigin: null
          }
        ],
        mustPass: false,
        authorRef: null,
        annotationStatus: 'user_draft',
        requiresEvidence: true,
        pendingEvidence: [],
        rubric: { version: 'rubric', criteria: [{ id: uuidv7(), description: 'Read pressure', required: true, weight: 1 }] }
      }))
    }),
    confirmed = await confirmDatasetDraft(opened(), actor, {
      vaultId,
      draftVersionId: draft.versionId,
      contentHash: draft.contentHash,
      confirmed: true,
      basis: 'Engineering fixture only; no human acceptance.'
    }),
    frozen = await freezeDatasetVersion(opened(), { vaultId, draftVersionId: confirmed.versionId, contentHash: confirmed.contentHash })
  datasetId = frozen.datasetId
  versionId = frozen.versionId
  contentHash = frozen.contentHash
  datasetVersion = frozen.version
  mandatoryCaseId = (await readDatasetDetail(opened(), { vaultId, datasetId, versionId, purpose: 'edit', pageSize: 100 })).cases.items[0]
    .caseId
  const definition = configureEvaluationDefinition(opened(), actor, {
    vaultId,
    judgeTarget: { providerId: 'engineering', model: 'deepseek-flash', effort: 'high' },
    generationBudget: budget,
    judgeBudget: budget
  })
  configurationId = definition.configurationId
  metricVersion = definition.metricVersion
  policyVersion = new QualityGates(opened(), actor).savePolicy({
    vaultId,
    rules: gateRules()
  }).id
  manifestId = publishSelectedCorpus(
    db,
    vaultId,
    [
      {
        root,
        units: [
          {
            nativeId: 'paragraph',
            text: bytes.toString(),
            location: { kind: 'text', start: 0, end: bytes.length, precision: 'exact', validationStatus: 'verified' }
          }
        ]
      }
    ],
    { originalSnapshots: [{ rootRef: root, snapshotHash: originalHash }], registerStoredRecipe: true }
  ).manifest.ref.id
  db.prepare("INSERT INTO conversations(id,created_at,updated_at) VALUES('chat',1,1)").run()
  db.prepare(
    "INSERT INTO messages(id,conversation_id,role,content,status,context,created_at,updated_at) VALUES('answer','chat','assistant','Ordinary actual answer','done','{}',1,1)"
  ).run()
})
afterAll(() => {
  for (const cb of fixture.closing) cb(db)
  db.close()
  fixture.db = null
  rmSync(fixture.dir, { recursive: true, force: true })
})
it('retains actual complete form snapshots outside transaction awaits and reads them without writes or model calls', async () => {
  const entries = ManualDraftEntriesSchema.parse([
    {
      kind: 'form',
      value: {
        bucket: 'evaluationDefinitionDrafts',
        key: vaultId,
        selector: { kind: 'evaluationDefinition', vaultId },
        data: { target: emptyTarget, effort: 'off', generation: emptyBudget, judge: emptyBudget, retained: false }
      }
    },
    {
      kind: 'form',
      value: {
        bucket: 'gatePolicyDrafts',
        key: `${vaultId}:${versionId}`,
        selector: { kind: 'gatePolicy', vaultId, datasetId, datasetVersionId: versionId, basePolicyVersion: policyVersion },
        data: gateData()
      }
    }
  ])
  const receipt = await saveManualDraftsIn(opened(), actor, { vaultId, entries })
  expect(receipt.saved).toHaveLength(2)
  const writes = db.prepare('SELECT total_changes() n').get(),
    view = await readManualDraftsIn(opened(), actor, { vaultId })
  expect(view).toEqual({ vaultId, entries, unavailableCount: 0 })
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(writes)
  expect(await saveManualDraftsIn(opened(), actor, { vaultId, entries })).toEqual(receipt)
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(writes)
  expect(fixture.sends).toBe(0)
})
it('captures actual dataset/policy/configuration/manifest owners with zero writes and no preview or model calls', async () => {
  const before = (db.prepare('SELECT total_changes() n').get() as { n: number }).n,
    values = [
      await captureManualFormAuthority(
        opened(),
        actor,
        { kind: 'evaluationDefinition', vaultId },
        { target: emptyTarget, effort: 'off', generation: emptyBudget, judge: emptyBudget, retained: true }
      ),
      await captureManualFormAuthority(
        opened(),
        actor,
        { kind: 'gatePolicy', vaultId, datasetId, datasetVersionId: versionId, basePolicyVersion: policyVersion },
        gateData()
      ),
      await captureManualFormAuthority(
        opened(),
        actor,
        {
          kind: 'evaluationRun',
          vaultId,
          candidateManifestId: manifestId,
          datasetVersionId: versionId,
          configurationId,
          gatePolicyVersion: policyVersion
        },
        { target: emptyTarget, effort: 'off', repetitions: '-', budget: emptyBudget, retained: true }
      ),
      await captureManualFormAuthority(
        opened(),
        actor,
        { kind: 'judgeStudy', vaultId, datasetVersionId: versionId, metricVersion },
        {
          groups: {},
          minimumCalibrationCases: '',
          minimumHoldoutCases: '',
          scoreTolerance: '.',
          basis: 'Unfinished basis',
          confirmed: false,
          retained: true
        }
      ),
      await captureManualFormAuthority(opened(), actor, datasetSelector())
    ]
  for (const captured of values) {
    expect(captured.signature).toMatch(/^[a-f0-9]{64}$/)
    captured.assertCurrent()
  }
  expect(values[1].parentIds.length).toBeGreaterThan(0)
  expect(values[1].lifetime.roots).toContainEqual(root)
  expect((db.prepare('SELECT total_changes() n').get() as { n: number }).n).toBe(before)
  expect(db.prepare('SELECT id FROM change_previews').all()).toEqual([])
  expect(fixture.sends).toBe(0)
})
it('retains incomplete dataset JSON through its actual seed without treating raw text as a source grant', async () => {
  const detail = await readDatasetDetail(opened(), { vaultId, datasetId, versionId, purpose: 'edit', pageSize: 100 }),
    data = {
      name: '',
      cases: detail.cases.items.map((item) => ({ value: item.value!, scope: '[', gold: '{', rubric: '-', pending: '' })),
      selected: 0,
      retained: true
    },
    before = (db.prepare('SELECT total_changes() n').get() as { n: number }).n,
    captured = await captureManualFormAuthority(opened(), actor, datasetSelector(), data)
  expect(captured.parentIds.length).toBeGreaterThan(0)
  expect(data.cases[0].gold).toBe('{')
  expect((db.prepare('SELECT total_changes() n').get() as { n: number }).n).toBe(before)
})
it('keeps a stable signature across unrelated authority epochs and newer policy versions while rejecting an old live lease', async () => {
  const selector = { kind: 'gatePolicy', vaultId, datasetId, datasetVersionId: versionId, basePolicyVersion: policyVersion },
    first = await captureManualFormAuthority(opened(), actor, selector, gateData())
  db.prepare("INSERT INTO conversations(id,created_at,updated_at) VALUES('unrelated',1,1)").run()
  db.prepare(
    "INSERT INTO messages(id,conversation_id,role,content,status,created_at,updated_at) VALUES('unrelated-msg','unrelated','user','Unrelated','done',1,1)"
  ).run()
  expect(() => first.assertCurrent()).toThrow()
  new QualityGates(opened(), actor).savePolicy({
    vaultId,
    basePolicyVersion: policyVersion,
    rules: gateRules()
  })
  const again = await captureManualFormAuthority(opened(), actor, selector, gateData())
  expect(again.signature).toBe(first.signature)
  expect(selector.basePolicyVersion).toBe(policyVersion)
})
it('binds incomplete feedback to its actual message and immutable local report, with zero writes', async () => {
  const report = recordAnswerFeedback(db, vaultId, {
      vaultId,
      messageId: 'answer',
      type: 'other',
      note: 'Actual local report',
      evidenceRefs: []
    }),
    before = (db.prepare('SELECT total_changes() n').get() as { n: number }).n,
    feedback = await captureManualFormAuthority(
      opened(),
      actor,
      { kind: 'feedback', vaultId, messageId: 'answer' },
      { type: 'other', note: 'Unfinished', evidenceRefs: [], retained: true }
    ),
    pending = await captureManualFormAuthority(
      opened(),
      actor,
      { kind: 'feedbackCase', vaultId, messageId: 'answer', feedbackId: report.value.feedbackId, seed: null },
      { question: '', expectedAnswer: '', evidenceRefs: [], retained: true }
    )
  expect(feedback.lifetime.messageIds).toEqual(['answer'])
  expect(pending.parentIds.length).toBeGreaterThan(0)
  expect((db.prepare('SELECT total_changes() n').get() as { n: number }).n).toBe(before)
  await expect(
    captureManualFormAuthority(
      opened(),
      actor,
      { kind: 'feedbackCase', vaultId, messageId: 'answer', feedbackId: uuidv7(), seed: null },
      { question: '', expectedAnswer: '', evidenceRefs: [], retained: true }
    )
  ).rejects.toThrow('RESTRICTED')
})
it('keeps old model/effort/budget input after the provider is disabled or deleted', async () => {
  const selector = {
      kind: 'evaluationRun',
      vaultId,
      candidateManifestId: manifestId,
      datasetVersionId: versionId,
      configurationId,
      gatePolicyVersion: policyVersion
    },
    data = {
      target: { providerId: 'engineering', model: 'deepseek-flash' },
      effort: 'high',
      repetitions: '1',
      budget: emptyBudget,
      retained: true
    },
    first = await captureManualFormAuthority(opened(), actor, selector, data),
    definitionData = { target: data.target, effort: 'high', generation: emptyBudget, judge: emptyBudget, retained: true },
    definition = await captureManualFormAuthority(opened(), actor, { kind: 'evaluationDefinition', vaultId }, definitionData)
  db.prepare("UPDATE providers SET enabled=0 WHERE id='engineering'").run()
  expect((await captureManualFormAuthority(opened(), actor, selector, data)).signature).toBe(first.signature)
  db.prepare("DELETE FROM providers WHERE id='engineering'").run()
  assertManualFormLifetime(opened(), actor, selector, first.lifetime)
  expect((await captureManualFormAuthority(opened(), actor, selector, data)).signature).toBe(first.signature)
  expect((await captureManualFormAuthority(opened(), actor, { kind: 'evaluationDefinition', vaultId }, definitionData)).signature).toBe(
    definition.signature
  )
  expect(data.target).toEqual({ providerId: 'engineering', model: 'deepseek-flash' })
})
it('refuses foreign vault/actor/targets and transaction-await use instead of returning a cached grant', async () => {
  await expect(captureManualFormAuthority(opened(), 'foreign', datasetSelector())).rejects.toThrow('RESTRICTED')
  await expect(captureManualFormAuthority(opened(), actor, { ...datasetSelector(), vaultId: 'other' })).rejects.toThrow('WRONG_VAULT')
  await expect(
    captureManualFormAuthority(opened(), actor, {
      kind: 'judgeHumanReview',
      vaultId,
      studyId: uuidv7(),
      executionAttemptId: uuidv7(),
      expectedVersion: 0
    })
  ).rejects.toThrow()
  await expect(
    captureManualFormAuthority(opened(), actor, {
      kind: 'evaluationAttribution',
      vaultId,
      evalRunId: uuidv7(),
      resultId: uuidv7(),
      expectedVersion: 0
    })
  ).rejects.toThrow()
  let attempted!: Promise<unknown>
  db.transaction(() => {
    attempted = captureManualFormAuthority(opened(), actor, { kind: 'evaluationDefinition', vaultId })
    void attempted.catch(() => {})
  })()
  await expect(attempted).rejects.toThrow('INVALID_INPUT')
})
it('reports original drift as unavailable rather than permission revocation and performs no cleanup', async () => {
  const captured = await captureManualFormAuthority(opened(), actor, datasetSelector()),
    file = storedAssetPath(join(fixture.dir, 'assets'), originalHash, 'txt'),
    before = (db.prepare('SELECT total_changes() n').get() as { n: number }).n
  try {
    writeFileSync(file, 'Changed physical original bytes.')
    expect(() => assertManualFormLifetime(opened(), actor, datasetSelector(), captured.lifetime)).toThrow(
      /STALE_INPUT|SOURCE_INTEGRITY|SOURCE_UNAVAILABLE/
    )
    await expect(captureManualFormAuthority(opened(), actor, datasetSelector())).rejects.toThrow('NO_PAYLOAD')
    expect((db.prepare('SELECT total_changes() n').get() as { n: number }).n).toBe(before)
  } finally {
    writeFileSync(file, bytes)
  }
})
it('rejects revoked or erased actual parents, including a permission change across an async capture', async () => {
  const pending = captureManualFormAuthority(opened(), actor, datasetSelector())
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='original'").run()
  await expect(pending).rejects.toThrow()
  await expect(captureManualFormAuthority(opened(), actor, datasetSelector())).rejects.toThrow()
  db.prepare("UPDATE sources SET ai_excluded=0 WHERE id='original'").run()
  const captured = await captureManualFormAuthority(opened(), actor, datasetSelector())
  const source = fixture.db!.prepare("SELECT ai_excluded FROM sources WHERE id='original'").get()
  expect(source).toEqual({ ai_excluded: 0 })
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='original'").run()
  expect(() => assertManualFormLifetime(opened(), actor, datasetSelector(), captured.lifetime)).toThrow('RESTRICTED')
  db.prepare("UPDATE sources SET ai_excluded=0 WHERE id='original'").run()
  db.prepare('DELETE FROM derived_payloads WHERE id=?').run(captured.parentIds[0])
  expect(() => captured.assertCurrent()).toThrow()
  await expect(captureManualFormAuthority(opened(), actor, datasetSelector())).rejects.toThrow()
  expect(fixture.sends).toBe(0)
})
