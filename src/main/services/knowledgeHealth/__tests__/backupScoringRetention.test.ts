import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest'
import { readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'

const fixture = await vi.hoisted(async () => {
  const fs = await import('node:fs'),
    os = await import('node:os'),
    path = await import('node:path'),
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jiwei-backup-scoring-')),
    build = path.resolve('out/main/index.js'),
    target = path.join(dir, 'out/main/index.js')
  fs.mkdirSync(path.dirname(target), { recursive: true })
  if (fs.existsSync(build)) fs.copyFileSync(build, target)
  else fs.writeFileSync(target, '// Controlled Main build identity for an isolated unit harness; no worker/model/engine admission.\n')
  fs.symlinkSync(path.resolve('resources'), path.join(dir, 'resources'), 'dir')
  return { dir, sends: 0 }
})
vi.mock('electron', () => ({
  app: {
    getPath: () => fixture.dir,
    getAppPath: () => fixture.dir,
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
import { replaceDoc } from '../../docs'
import { readOpenedNoteState } from '../../noteStoredState'
import { saveDatasetDraft, confirmDatasetDraft, freezeDatasetVersion } from '../datasets'
import { publishSelectedCorpus } from '../../ai/__tests__/selectedRetrievalFixture'
import { previewRetrievalEvaluation } from '../evaluationService'
import { confirmWork } from '../evaluationService'
import { registerEvaluationJob } from '../evaluationRunner'
import { startJobs, stopJobsAndWait } from '../../jobs'
import { captureAttributionRetentionOwner, readEvaluationAttribution, reviewEvaluationAttribution } from '../attribution'
import { userId } from '../../device'
import { captureEvaluationScoringRetentionOwner, enforceEvaluationScoringRetention, setTraceRetention } from '../retention'
import { readEvaluationDetail } from '../evaluation'

const vault = join(fixture.dir, 'vault')
beforeEach(async () => {
  await stopJobsAndWait()
  closeDatabase()
  closeProfileDb()
  writeBootConfig({ dataDir: vault, vaults: [{ id: 'vault', name: 'Scoring restore fixture', path: vault }] })
  await openDatabase()
  getSqlite().prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('vault_id','vault')").run()
  fixture.sends = 0
})
afterEach(async () => {
  await stopJobsAndWait()
  closeDatabase()
  closeProfileDb()
  for (const name of readdirSync(fixture.dir))
    if (!['out', 'resources'].includes(name)) rmSync(join(fixture.dir, name), { recursive: true, force: true })
})
afterAll(() => rmSync(fixture.dir, { recursive: true, force: true }))

/** Actual Main preview/confirm/queue/execution/scorer and human-note producer.
 * The no-gold case remains unscored; no provider, model score or quality claim. */
async function actualScoredReview() {
  const db = getSqlite(),
    opened = { connection: db, vaultId: 'vault' },
    actor = userId(),
    noteId = uuidv7(),
    blockId = uuidv7(),
    root = { vaultId: 'vault', entityType: 'note' as const, entityId: noteId },
    text = 'Native original pressure context.'
  db.prepare('INSERT INTO notes(id,title,learned_at,edited_at,created_at,updated_at) VALUES(?,?,1,1,1,1)').run(noteId, 'Native original')
  replaceDoc(noteId, { type: 'doc', content: [{ type: 'paragraph', attrs: { id: blockId }, content: [{ type: 'text', text }] }] })
  const original = Buffer.from(readOpenedNoteState(db, noteId)),
    originalHash = payloadHash(original),
    selected = publishSelectedCorpus(
      db,
      'vault',
      [
        {
          root,
          units: [
            {
              nativeId: blockId,
              text,
              location: { kind: 'text', start: 0, end: text.length, precision: 'exact', validationStatus: 'verified' }
            }
          ]
        }
      ],
      { originalSnapshots: [{ rootRef: root, snapshotHash: originalHash }] }
    ),
    draft = await saveDatasetDraft(opened, actor, {
      vaultId: 'vault',
      name: 'Restore scoring lifetime',
      expectedVersion: 0,
      cases: [
        {
          id: uuidv7(),
          question: 'pressure',
          scenario: 'zero-gold-denominator',
          format: 'note',
          scope: [root],
          expectedAnswer: 'No gold annotation in this engineering case.',
          expectedEvidence: [],
          mustPass: false,
          authorRef: null,
          annotationStatus: 'machine_suggested',
          requiresEvidence: false,
          pendingEvidence: [],
          rubric: {
            version: 'engineering-v1',
            criteria: [{ id: uuidv7(), description: 'No semantic quality judgment', required: true, weight: 1 }]
          }
        }
      ]
    }),
    confirmed = await confirmDatasetDraft(opened, actor, {
      vaultId: 'vault',
      draftVersionId: draft.versionId,
      contentHash: draft.contentHash,
      confirmed: true,
      basis: 'Engineering lifetime check only; no human quality acceptance.'
    }),
    dataset = await freezeDatasetVersion(opened, {
      vaultId: 'vault',
      draftVersionId: confirmed.versionId,
      contentHash: confirmed.contentHash
    }),
    caseId = (db.prepare('SELECT id FROM eval_cases WHERE version_id=?').get(dataset.versionId) as { id: string }).id,
    gateId = uuidv7()
  db.prepare(
    'INSERT INTO quality_gate_policies(id,policy_version,mandatory_checks,must_pass_case_rules,scenario_thresholds,sample_rules,created_at) VALUES(?,?,?,?,?,?,1)'
  ).run(
    gateId,
    'engineering-v1',
    '["integrity","coverage"]',
    JSON.stringify([{ caseId, metric: 'evidence_recall', direction: 'at_least', threshold: 1, minimumSamples: 1 }]),
    '[]',
    '{}'
  )
  registerEvaluationJob()
  const preview = await previewRetrievalEvaluation({
    vaultId: 'vault',
    datasetVersionId: dataset.versionId,
    candidateManifestId: selected.manifest.ref.id,
    repetitions: 1,
    budget: { maxTokens: 131072, maxModelCalls: 16, maxDurationMs: 100000, maxCost: 0, currency: 'USD' },
    gatePolicyVersion: gateId
  })
  if (!preview.ok) throw new Error(preview.error.code)
  const receipt = await confirmWork({ previewToken: preview.data.previewToken, idempotencyKey: uuidv7() })
  if (!receipt.ok) throw new Error(receipt.error.code)
  startJobs()
  await vi.waitFor(() => expect(db.prepare('SELECT status FROM jobs WHERE id=?').get(receipt.data.jobId)).toEqual({ status: 'done' }), {
    timeout: 10000
  })
  await stopJobsAndWait()
  const run = db.prepare('SELECT id,eval_plan_id FROM eval_runs WHERE job_id=?').get(receipt.data.jobId) as {
      id: string
      eval_plan_id: string
    },
    score = db.prepare('SELECT * FROM eval_scoring_attempts WHERE owner_run_id=?').get(run.id) as {
      id: string
      raw_judgment_payload_id: string
      payload_scope_key: string
    },
    result = db.prepare('SELECT * FROM eval_case_results WHERE scoring_attempt_id=? AND attribution_of IS NULL').get(score.id) as {
      id: string
      raw_score: number | null
      effective_score: number | null
    },
    review = await reviewEvaluationAttribution(opened, actor, {
      resultId: result.id,
      category: 'unknown',
      note: 'Engineering attribution: absent gold remains unknown.',
      expectedVersion: 0
    }),
    human = db.prepare('SELECT * FROM eval_attribution_reviews WHERE audit_id=?').get(review.auditId) as {
      id: string
      note_payload_id: string
      payload_scope_key: string
    }
  expect(score.raw_judgment_payload_id).toBeTruthy()
  expect(human.note_payload_id).toBeTruthy()
  expect(result).toMatchObject({ raw_score: null, effective_score: null })
  expect(fixture.sends).toBe(0)
  return { actor, noteId, original, score, human, result, run }
}

it.each(['allowed', 'revoked', 'purged-live'] as const)(
  'reconciles actual scoring and attribution bodies on restore: %s',
  async (change) => {
    const db = getSqlite(),
      actual = await actualScoredReview(),
      plan = db.prepare('SELECT * FROM eval_plans WHERE id=?').get(actual.run.eval_plan_id),
      matrix = db.prepare('SELECT * FROM eval_expected_matrix WHERE plan_id=? ORDER BY id').all(actual.run.eval_plan_id),
      result = db.prepare('SELECT * FROM eval_case_results WHERE id=?').get(actual.result.id),
      scoreBody = db.prepare('SELECT * FROM derived_payloads WHERE id=?').get(actual.score.raw_judgment_payload_id),
      noteBody = db.prepare('SELECT * FROM derived_payloads WHERE id=?').get(actual.human.note_payload_id),
      scoreProof = captureEvaluationScoringRetentionOwner(db, 'vault', actual.score.id),
      humanProof = captureAttributionRetentionOwner({ connection: db, vaultId: 'vault' }, actual.human.id),
      snapshot = await fullBackupNow(false),
      backup = join(vault, 'backups', snapshot.name, 'jiwei.db'),
      backupHash = payloadHash(readFileSync(backup))
    scoreProof.assertCurrent()
    humanProof.assertCurrent()
    expect(scoreProof.validUntil).toBeGreaterThan(Date.now())
    if (change === 'revoked') db.prepare('UPDATE notes SET ai_excluded=1 WHERE id=?').run(actual.noteId)
    if (change === 'purged-live') {
      setTraceRetention(db, 'vault', { enabled: false })
      setTraceRetention(db, 'vault', { enabled: true })
    }
    if (change !== 'allowed') expect(() => scoreProof.assertCurrent()).toThrow()
    if (change === 'revoked') expect(() => humanProof.assertCurrent()).toThrow()
    const preview = await previewBackup(snapshot.name)
    await restoreBackup({ token: preview!.token, mode: 'replace', includeProfile: false, confirmed: true })
    const restored = openBackupKnowledgeDatabase(join(vault, 'jiwei.db'))
    try {
      const counts = [actual.score.payload_scope_key, actual.human.payload_scope_key].map(
        (scope) => (restored.prepare('SELECT count(*) n FROM derived_payloads WHERE scope_key=?').get(scope) as { n: number }).n
      )
      expect(counts).toEqual(change === 'allowed' ? [1, 1] : change === 'revoked' ? [0, 0] : [0, 1])
      if (change === 'allowed') {
        expect(restored.prepare('SELECT * FROM derived_payloads WHERE id=?').get(actual.score.raw_judgment_payload_id)).toEqual(scoreBody)
      }
      if (change !== 'revoked')
        expect(restored.prepare('SELECT * FROM derived_payloads WHERE id=?').get(actual.human.note_payload_id)).toEqual(noteBody)
      expect(restored.prepare('SELECT * FROM eval_plans WHERE id=?').get(actual.run.eval_plan_id)).toEqual(plan)
      expect(restored.prepare('SELECT * FROM eval_expected_matrix WHERE plan_id=? ORDER BY id').all(actual.run.eval_plan_id)).toEqual(
        matrix
      )
      expect(restored.prepare('SELECT * FROM eval_case_results WHERE id=?').get(actual.result.id)).toEqual(result)
      expect(Buffer.from(readOpenedNoteState(restored, actual.noteId))).toEqual(actual.original)
      expect(payloadHash(readFileSync(backup))).toBe(backupHash)
      expect(restored.pragma('foreign_key_check')).toEqual([])
      expect(fixture.sends).toBe(0)
    } finally {
      restored.close()
    }
    await openDatabase()
    enforceEvaluationScoringRetention(getSqlite(), 'vault')
    expect(getSqlite().prepare('SELECT raw_judgment_payload_id FROM eval_scoring_attempts WHERE id=?').get(actual.score.id)).toEqual({
      raw_judgment_payload_id: change === 'allowed' ? actual.score.raw_judgment_payload_id : null
    })
    const human = await readEvaluationAttribution({ connection: getSqlite(), vaultId: 'vault' }, actual.actor, actual.result.id)
    expect(human.state).toBe(change !== 'revoked' ? 'available' : 'unavailable')
    expect(human.version).toBe(1)
    if (change === 'allowed') {
      const report = await readEvaluationDetail({ connection: getSqlite(), vaultId: 'vault' }, actual.actor, {
        vaultId: 'vault',
        evalRunId: actual.run.id,
        pageSize: 1
      })
      expect(report.metrics?.overall).toMatchObject({ frozenN: 1, officialValue: null })
    }
  },
  15000
)
