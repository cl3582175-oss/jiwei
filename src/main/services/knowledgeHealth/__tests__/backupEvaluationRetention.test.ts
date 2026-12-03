import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'

const fixture = vi.hoisted(() => ({ dir: '', sends: 0 }))
vi.mock('electron', () => ({
  app: {
    getPath: () => fixture.dir,
    getAppPath: () => process.cwd(),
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
  safeStorage: { decryptString: () => 'nonsecret-engineering-placeholder' },
  net: {
    fetch() {
      fixture.sends++
      throw new Error('NO_PROVIDER_EXPECTED')
    }
  }
}))
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))

import { closeDatabase, getSqlite, openDatabase } from '../../../db'
import { closeProfileDb } from '../../../db/profile'
import { payloadHash } from '../../../db/derivedPayloads'
import { openBackupKnowledgeDatabase } from '../../../lib/backupManifest'
import { writeBootConfig } from '../../../lib/config'
import { fullBackupNow, previewBackup, restoreBackup } from '../../fullBackup'
import { storedAssetPath } from '../../assetPaths'
import { saveDatasetDraft, confirmDatasetDraft, freezeDatasetVersion, readFrozenDataset } from '../datasets'
import { configureEvaluationDefinition, captureConfiguredJudge } from '../evaluationDefinitions'
import { createJudgeStudy, readJudgeStudy } from '../judgeCalibration'
import { replaceDoc } from '../../docs'
import { userId } from '../../device'

fixture.dir = mkdtempSync(join(tmpdir(), 'jiwei-backup-evaluation-'))
const vault = join(fixture.dir, 'vault'),
  root = { vaultId: 'vault', entityType: 'source' as const, entityId: 'source' },
  original = Buffer.from('Pressure is 12 kPa.'),
  originalHash = payloadHash(original),
  asset = storedAssetPath(join(vault, 'assets'), originalHash, 'txt')
beforeEach(async () => {
  closeDatabase()
  closeProfileDb()
  mkdirSync(fixture.dir, { recursive: true })
  writeBootConfig({ dataDir: vault, vaults: [{ id: 'vault', name: 'Evaluation restore fixture', path: vault }] })
  await openDatabase()
  const db = getSqlite()
  db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('vault_id','vault')").run()
  mkdirSync(dirname(asset), { recursive: true })
  writeFileSync(asset, original)
  db.prepare('INSERT INTO assets(id,ext,mime,size,created_at) VALUES(?,?,?,?,1)').run(originalHash, 'txt', 'text/plain', original.length)
  db.prepare(
    "INSERT INTO sources(id,title,kind,asset_id,space,ai_excluded,accessed_at,created_at,updated_at) VALUES('source','Original','file',?,'library',0,1,1,1)"
  ).run(originalHash)
  // Explicit engineering-only configuration. No real credential is read/copied
  // and neither this study producer nor its restore may invoke the provider.
  db.prepare(
    "INSERT INTO providers(id,kind,name,base_url,api_key_enc,models,model_caps,created_at,updated_at) VALUES('engineering','deepseek','Engineering configuration','https://api.deepseek.com',?,'[\"deepseek-flash\"]','{}',1,1)"
  ).run(Buffer.from('nonsecret-engineering-placeholder'))
  db.prepare("INSERT INTO settings(key,value) VALUES('budget',?)").run(
    JSON.stringify({ perRun: 10, daily: null, monthly: null, currency: 'USD' })
  )
  fixture.sends = 0
})
afterEach(() => {
  closeDatabase()
  closeProfileDb()
  rmSync(fixture.dir, { recursive: true, force: true })
})

async function actualStudy(nativeNote: boolean) {
  const opened = { connection: getSqlite(), vaultId: 'vault' },
    actor = userId()
  const selectedRoot = nativeNote ? { vaultId: 'vault', entityType: 'note' as const, entityId: uuidv7() } : root
  if (nativeNote) {
    getSqlite()
      .prepare('INSERT INTO notes(id,title,learned_at,edited_at,created_at,updated_at) VALUES(?,?,1,1,1,1)')
      .run(selectedRoot.entityId, 'Original native note')
    replaceDoc(selectedRoot.entityId, {
      type: 'doc',
      content: [{ type: 'paragraph', attrs: { id: uuidv7() }, content: [{ type: 'text', text: original.toString() }] }]
    })
  }
  const draft = await saveDatasetDraft(opened, actor, {
      vaultId: 'vault',
      name: 'Restore ownership fixture',
      expectedVersion: 0,
      cases: [0, 1].map((index) => ({
        id: uuidv7(),
        question: 'Pressure question ' + index,
        scenario: 'pressure',
        format: 'text',
        scope: [selectedRoot],
        expectedAnswer: '12 kPa',
        expectedEvidence: nativeNote
          ? []
          : [
              {
                id: uuidv7(),
                datasetSourceKey: 'source',
                rootRef: root,
                originalHash,
                nativeSpans: [
                  { rootRef: root, originalHash, location: { kind: 'text', start: 0, end: original.length, precision: 'exact' } }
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
        annotationStatus: 'machine_suggested',
        requiresEvidence: !nativeNote,
        pendingEvidence: [],
        rubric: { version: 'rubric-v1', criteria: [{ id: uuidv7(), description: 'Engineering source binding', required: true, weight: 1 }] }
      }))
    }),
    confirmed = await confirmDatasetDraft(opened, actor, {
      vaultId: 'vault',
      draftVersionId: draft.versionId,
      contentHash: draft.contentHash,
      confirmed: true,
      basis: 'Engineering confirmation; no human quality acceptance.'
    }),
    frozen = await freezeDatasetVersion(opened, {
      vaultId: 'vault',
      draftVersionId: confirmed.versionId,
      contentHash: confirmed.contentHash
    }),
    dataset = await readFrozenDataset(opened, { versionId: frozen.versionId }),
    budget = { maxTokens: 100000, maxModelCalls: 1, maxDurationMs: 100000, maxCost: 0, currency: 'USD' },
    metricVersion = configureEvaluationDefinition(opened, actor, {
      vaultId: 'vault',
      judgeTarget: { providerId: 'engineering', model: 'deepseek-flash', effort: 'high' },
      generationBudget: budget,
      judgeBudget: budget
    }).metricVersion,
    study = await createJudgeStudy(opened, actor, {
      datasetVersionId: dataset.versionId,
      metricVersion,
      calibrationCaseIds: [dataset.caseIds[0]],
      holdoutCaseIds: [dataset.caseIds[1]],
      minimumCalibrationCases: 1,
      minimumHoldoutCases: 1,
      scoreTolerance: 0,
      confirmedUntunedHoldout: true,
      basis: 'Engineering attestation only; no model call or calibrated claim.'
    })
  return { study, dataset, actor, selectedRoot }
}

it.each(['note-allowed', 'note-config-changed', 'note-revoked', 'file-stale', 'file-revoked'] as const)(
  'reconciles an actual judge-study attestation before same-origin restore: %s',
  async (change) => {
    const db = getSqlite(),
      { study, dataset, actor, selectedRoot } = await actualStudy(change.startsWith('note')),
      rowBefore = db.prepare('SELECT * FROM eval_judge_studies WHERE id=?').get(study.id) as {
        payload_scope_key: string
        attestation_payload_id: string
      },
      bodyBefore = db.prepare('SELECT * FROM derived_payloads WHERE id=?').get(rowBefore.attestation_payload_id),
      immutableStudy = db
        .prepare('SELECT original_bindings,attestation_hash,dataset_hash,payload_scope_key FROM eval_judge_studies WHERE id=?')
        .get(study.id),
      versionBefore = db.prepare('SELECT * FROM eval_dataset_versions WHERE id=?').get(dataset.versionId),
      casesBefore = db
        .prepare('SELECT id,version_id,payload_scope_key FROM eval_cases WHERE version_id=? ORDER BY id')
        .all(dataset.versionId),
      snapshot = await fullBackupNow(false),
      backup = join(vault, 'backups', snapshot.name, 'jiwei.db'),
      backupHash = payloadHash(readFileSync(backup)),
      retainHistory = change === 'note-allowed' || change === 'note-config-changed'
    expect(bodyBefore).toBeDefined()
    if (change === 'note-config-changed') db.prepare("UPDATE providers SET enabled=0 WHERE id='engineering'").run()
    if (change.endsWith('revoked'))
      db.prepare(`UPDATE ${selectedRoot.entityType === 'note' ? 'notes' : 'sources'} SET ai_excluded=1 WHERE id=?`).run(
        selectedRoot.entityId
      )
    const preview = await previewBackup(snapshot.name)
    await restoreBackup({ token: preview!.token, mode: 'replace', includeProfile: false, confirmed: true })
    const restored = openBackupKnowledgeDatabase(join(vault, 'jiwei.db'))
    try {
      expect(restored.prepare('SELECT count(*) n FROM derived_payloads WHERE scope_key=?').get(rowBefore.payload_scope_key)).toEqual({
        n: retainHistory ? 1 : 0
      })
      if (retainHistory) {
        expect(restored.prepare('SELECT * FROM eval_judge_studies WHERE id=?').get(study.id)).toEqual(rowBefore)
        expect(restored.prepare('SELECT * FROM derived_payloads WHERE id=?').get(rowBefore.attestation_payload_id)).toEqual(bodyBefore)
      } else
        expect(restored.prepare('SELECT availability,attestation_payload_id FROM eval_judge_studies WHERE id=?').get(study.id)).toEqual({
          availability: 'restricted',
          attestation_payload_id: null
        })
      expect(restored.prepare('SELECT * FROM eval_dataset_versions WHERE id=?').get(dataset.versionId)).toEqual(versionBefore)
      expect(
        restored
          .prepare('SELECT original_bindings,attestation_hash,dataset_hash,payload_scope_key FROM eval_judge_studies WHERE id=?')
          .get(study.id)
      ).toEqual(immutableStudy)
      expect(
        restored.prepare('SELECT id,version_id,payload_scope_key FROM eval_cases WHERE version_id=? ORDER BY id').all(dataset.versionId)
      ).toEqual(casesBefore)
      expect(readFileSync(asset)).toEqual(original)
      expect(payloadHash(readFileSync(backup))).toBe(backupHash)
      expect(restored.pragma('foreign_key_check')).toEqual([])
      expect(fixture.sends).toBe(0)
    } finally {
      restored.close()
    }
    await openDatabase()
    if (retainHistory) {
      if (change === 'note-config-changed') {
        const reopened = { connection: getSqlite(), vaultId: 'vault' }
        expect(() => captureConfiguredJudge(reopened, study.metricVersion)).toThrow('MODEL_TARGET_UNAUTHORIZED')
        await expect(readJudgeStudy(reopened, actor, study.id)).rejects.toThrow('MODEL_TARGET_UNAUTHORIZED')
        // Disabling an execution target does not revoke the original note or
        // erase its history. Restoring the same target makes that history
        // readable again without recreating the study or its attestation.
        getSqlite().prepare("UPDATE providers SET enabled=1 WHERE id='engineering'").run()
      }
      const report = await readJudgeStudy({ connection: getSqlite(), vaultId: 'vault' }, actor, study.id)
      expect(report.study.id).toBe(study.id)
      expect(report.samples).toHaveLength(2)
      expect(
        report.samples.every((sample) => sample.executionAttemptId === null && sample.review === null && sample.modelResultId === null)
      ).toBe(true)
    } else
      await expect(readJudgeStudy({ connection: getSqlite(), vaultId: 'vault' }, actor, study.id)).rejects.toThrow(
        'JUDGE_STUDY_UNAVAILABLE'
      )
    expect(fixture.sends).toBe(0)
  }
)
