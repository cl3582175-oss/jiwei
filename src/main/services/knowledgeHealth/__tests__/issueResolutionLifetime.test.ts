import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { v7 as uuidv7 } from 'uuid'
import type { IssueResolutionProof } from '@shared/knowledgeIssueResolution'
const env = vi.hoisted(() => ({ dir: '', connection: null as Database.Database | null }))
vi.mock('electron', () => ({
  app: { getPath: () => env.dir, getAppPath: () => process.cwd(), getLocale: () => 'en', on() {}, once() {} },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../../db', async (original) => ({
  ...(await original<object>()),
  getSqlite: () => env.connection,
  getDb: () => drizzle(env.connection!)
}))
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions, putDerivedPayload } from '../../../db/derivedPayloads'
import { purgeDerivedScope } from '../../../db/vectorIndexes'
import { recordAnswerFeedback } from '../feedback'
import { userId } from '../../device'
import { IssueResolutionOwner } from '../issueResolution'
import * as qualification from '../issueResolutionProof'
import {
  captureIssueResolutionRetention,
  captureIssueResolutionRetentionProofs,
  enforceIssueResolutionLifetime,
  issueResolutionNamespaceStamp
} from '../issueResolutionRetention'
import type { IssueResolutionPreviewRow } from '../issueResolutionRecord'
import { saveDatasetDraft, confirmDatasetDraft, freezeDatasetVersion } from '../datasets'
import { createRequestReadSession } from '../../ai/requestReadSession'
import { readEvidenceText } from '../../ai/evidenceReader'
import { beginChatTrace } from '../traces'
import { setTraceRetention } from '../retention'
import { chatStorage } from '../../ai/chatStorage'
import { storedAssetPath } from '../../assetPaths'
import { captureRestorePolicy } from '../restorePolicy'
import { reconcileRestoredIssueResolutions } from '../restoreIssueResolutions'
import { captureIssueResolutionPublication } from '../issueResolutionPublication'
import { issueResolutionScope } from '../issueResolutionRecord'

const vaultId = 'issue-lifetime',
  actor = 'lifetime-owner',
  original = Buffer.from('A physical engineering original.\n'),
  originalHash = payloadHash(original)
const root = { vaultId, entityType: 'source' as const, entityId: 'source' }
let db: Database.Database,
  proof: IssueResolutionProof,
  row: IssueResolutionPreviewRow,
  feedbackId: string,
  messageId: string,
  owner: IssueResolutionOwner
let staged: Database.Database | null
const opened = () => ({ connection: db, vaultId })
// Only the initial qualification seam is controlled: the engineering plan
// below is NEVER eligible for formal closure. Every lifetime/restore owner,
// real original, trace, protected parent and erasure is exercised without mocks.
beforeEach(async () => {
  env.dir = mkdtempSync(join(tmpdir(), 'jiwei-issue-lifetime-'))
  const vault = join(env.dir, 'vault')
  mkdirSync(vault)
  writeFileSync(join(env.dir, 'jiwei-config.json'), JSON.stringify({ dataDir: vault, vaults: [{ id: vaultId, path: vault }] }))
  db = openKnowledgeConnection(join(vault, 'jiwei.db'))
  env.connection = db
  staged = null
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
  db.prepare("INSERT INTO meta(key,value) VALUES('user_id',?),('vault_id','content-origin')").run(actor)
  const file = storedAssetPath(join(vault, 'assets'), originalHash, 'txt')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, original)
  db.prepare('INSERT INTO assets(id,ext,mime,size,created_at) VALUES(?,?,?,?,1)').run(originalHash, 'txt', 'text/plain', original.length)
  db.prepare(
    "INSERT INTO sources(id,title,kind,asset_id,space,ai_excluded,accessed_at,created_at,updated_at) VALUES('source','Physical original','file',?,'library',0,1,1,1)"
  ).run(originalHash)
  db.prepare(
    "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES('segment','source',0,'paragraph','{}',?,?,1,1)"
  ).run(original.toString(), originalHash)
  const first = trace('original'),
    second = trace('verification')
  messageId = first.messageId
  const report = recordAnswerFeedback(db, vaultId, {
    vaultId,
    messageId,
    type: 'incomplete_answer',
    note: 'User feedback remains separate from a disposable comparison.',
    evidenceRefs: []
  }).value
  feedbackId = report.feedbackId
  const draft = await saveDatasetDraft(opened(), actor, {
    vaultId,
    name: 'Lifetime engineering fixture',
    expectedVersion: 0,
    cases: [
      {
        id: uuidv7(),
        question: 'Frozen question',
        scenario: 'lifetime',
        format: 'text',
        scope: [root],
        expectedAnswer: original.toString(),
        expectedEvidence: [
          {
            id: uuidv7(),
            datasetSourceKey: 'physical',
            rootRef: root,
            originalHash,
            nativeSpans: [{ rootRef: root, originalHash, location: { kind: 'text', start: 0, end: original.length, precision: 'exact' } }],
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
        rubric: {
          version: 'engineering-v1',
          criteria: [{ id: uuidv7(), description: 'A lifetime fixture only', required: true, weight: 1 }]
        }
      }
    ]
  })
  const confirmed = await confirmDatasetDraft(opened(), actor, {
    vaultId,
    draftVersionId: draft.versionId,
    contentHash: draft.contentHash,
    confirmed: true,
    basis: 'Engineering lifetime protocol only; not actual human acceptance.'
  })
  const dataset = await freezeDatasetVersion(opened(), { vaultId, draftVersionId: confirmed.versionId, contentHash: confirmed.contentHash })
  const caseId = (db.prepare('SELECT id FROM eval_cases WHERE version_id=?').get(dataset.versionId) as { id: string }).id
  const measured = engineeringRows(dataset.versionId, caseId)
  proof = {
    issueId: report.issueId!,
    originalRunId: first.runId,
    originalMessageId: first.messageId,
    originalAnswerHash: payloadHash(chatStorage(db).message(first.messageId)!.content),
    evalRunId: measured.runId,
    evalPlanId: measured.planId,
    caseId,
    datasetVersionId: dataset.versionId,
    resultIds: [measured.resultId],
    frozenN: 1,
    candidateManifestId: measured.manifestId,
    publicationId: measured.publicationId,
    activeSequence: 1,
    verificationRunId: second.runId,
    verificationMessageId: second.messageId,
    verificationAnswerHash: payloadHash(chatStorage(db).message(second.messageId)!.content),
    originals: [{ root, originalHash }]
  }
  vi.spyOn(qualification, 'prepareIssueResolutionProof').mockResolvedValue({
    view: {
      state: 'ready',
      reasonCodes: [],
      issue: { id: proof.issueId, version: 0, resolution: 'open' },
      original: null,
      evaluations: [],
      cases: [],
      verifications: [],
      newAnswer: null,
      gold: [],
      proof,
      receipt: null
    },
    proofHash: 'a'.repeat(64),
    issueIdentity: `answer-feedback:${feedbackId}`,
    assertCurrent() {}
  })
  owner = new IssueResolutionOwner(opened(), userId())
  const preview = await owner.preview({
    vaultId,
    messageId,
    feedbackId,
    evalRunId: proof.evalRunId,
    caseId,
    verificationRunId: proof.verificationRunId,
    expectedIssueVersion: 0,
    humanReview: { originalsCompared: true, newAnswerCompared: true, note: 'DISPOSABLE_COMPARISON_NOTE, engineering protocol only.' }
  })
  if (preview.state !== 'ready') throw new Error('Expected engineering lifetime preview')
  row = db.prepare('SELECT * FROM health_issue_resolution_previews WHERE id=?').get(preview.previewToken) as IssueResolutionPreviewRow
})
afterEach(() => {
  vi.restoreAllMocks()
  staged?.close()
  db.close()
  env.connection = null
  rmSync(env.dir, { recursive: true, force: true })
})
function trace(label: string) {
  const user = uuidv7(),
    answer = uuidv7(),
    chat = uuidv7()
  db.prepare('INSERT INTO conversations(id,incognito,created_at,updated_at) VALUES(?,0,1,1)').run(chat)
  db.prepare(
    "INSERT INTO messages(id,conversation_id,role,content,status,created_at,updated_at) VALUES(?,?,'user','Frozen question','done',1,1)"
  ).run(user, chat)
  db.prepare(
    "INSERT INTO messages(id,conversation_id,role,content,context,status,created_at,updated_at) VALUES(?,?,'assistant',?,?,'streaming',2,2)"
  ).run(answer, chat, `Engineering ${label} answer`, JSON.stringify({ userMessageId: user }))
  const stop = chatStorage(db).beginOutput(answer, new AbortController()),
    session = createRequestReadSession(
      opened(),
      {
        requestedHardScope: [root],
        currentSupplements: [root],
        conversationId: chat,
        purpose: 'semantic_judgment',
        sink: { type: 'local' },
        queryEmbeddingSink: null,
        constraints: []
      },
      { query: { text: 'Frozen question', ref: user } }
    )
  try {
    readEvidenceText(session, root)
    const value = beginChatTrace(session, answer, payloadHash('lifetime-engineering'), () => [root]).finish('done')
    db.prepare("UPDATE messages SET status='done',context=? WHERE id=?").run(
      JSON.stringify({ userMessageId: user, knowledgeTrace: { runId: value.runId } }),
      answer
    )
    return { runId: value.runId, messageId: answer }
  } finally {
    stop()
    session.release()
  }
}
function insert(table: string, values: Record<string, string | number | null>) {
  const value = { id: uuidv7(), created_at: 1, ...values }
  db.prepare(
    `INSERT INTO ${table}(${Object.keys(value)
      .map((key) => `"${key}"`)
      .join(',')}) VALUES(${Object.keys(value)
      .map(() => '?')
      .join(',')})`
  ).run(...Object.values(value))
  return value.id
}
function engineeringRows(versionId: string, caseId: string) {
  const hash = 'b'.repeat(64),
    manifestId = insert('index_manifests', {
      member_hash: hash,
      lexical_binding: '{"state":"unavailable"}',
      vector_binding: '{"state":"vector_unavailable","reasonCode":"ENGINEERING"}',
      strategy_hash: hash,
      purpose: 'ingest',
      state: 'building'
    }),
    gateId = insert('quality_gate_policies', {
      policy_version: 'lifetime-engineering',
      mandatory_checks: '[]',
      must_pass_case_rules: '{}',
      scenario_thresholds: '{}',
      sample_rules: '{}'
    }),
    config = uuidv7(),
    planId = insert('eval_plans', {
      dataset_version_id: versionId,
      configurations: JSON.stringify([
        {
          id: config,
          manifestId,
          role: 'baseline',
          modelProfileId: null,
          strategyHash: hash,
          parserProfileId: config,
          controlHash: hash,
          changedVariables: []
        }
      ]),
      baseline_manifest_id: manifestId,
      candidate_manifest_id: manifestId,
      model_hash: null,
      strategy_hash: hash,
      control_hash: hash,
      repetitions: 1,
      budget: '{}',
      matrix_hash: hash,
      result_selection_policy: '{"selection":"first_valid_completion"}',
      model_profile_id: null,
      metric_version: 'lifetime-engineering',
      gate_policy_id: gateId,
      judge_prompt_hash: hash,
      judge_parser_hash: hash,
      plan_hash: hash,
      evaluation_mode: 'retrieval',
      result_kind: 'engineering_fixture',
      dataset_hash: (
        db.prepare('SELECT collection_hash FROM eval_dataset_versions WHERE id=?').get(versionId) as { collection_hash: string }
      ).collection_hash,
      rubric_hash: hash
    }),
    cellId = insert('eval_expected_matrix', {
      plan_id: planId,
      dataset_version_id: versionId,
      case_id: caseId,
      configuration_id: config,
      repetition: 1,
      source_bindings: '[]'
    })
  db.prepare('UPDATE eval_plans SET matrix_hash=?,frozen_at=3 WHERE id=?').run(
    payloadHash(JSON.stringify([{ planId, caseId, configurationId: config, repetition: 1 }])),
    planId
  )
  const runId = insert('eval_runs', {
      eval_plan_id: planId,
      parser_version: 'engineering',
      metric_version: 'lifetime-engineering',
      status: 'running',
      budget: '{}',
      updated_at: 1,
      result_kind: 'engineering_fixture',
      control_hash: hash,
      rubric_hash: hash
    }),
    executionId = insert('eval_execution_attempts', {
      run_id: runId,
      matrix_cell_id: cellId,
      attempt: 1,
      status: 'complete',
      trace_refs: '[]'
    }),
    scoringId = insert('eval_scoring_attempts', {
      execution_attempt_id: executionId,
      attempt: 1,
      judge_type: 'deterministic',
      judge_profile: '{}',
      metric_version: 'lifetime-engineering',
      status: 'complete',
      rubric_hash: hash
    }),
    resultId = insert('eval_case_results', {
      matrix_cell_id: cellId,
      run_id: runId,
      execution_attempt_id: executionId,
      scoring_attempt_id: scoringId,
      dimension: 'retrieval',
      status: 'complete',
      raw_score: 1,
      effective_score: 1,
      case_verdict: 'pass',
      trace_refs: '[]',
      judge_type: 'deterministic',
      result_kind: 'engineering_fixture',
      control_hash: hash,
      rubric_hash: hash
    }),
    previewId = insert('change_previews', {
      action: 'publish',
      content_hash: hash,
      permission_hash: hash,
      config_hash: hash,
      expires_at: 600001,
      consumed_at: 2,
      availability: 'available'
    }),
    gateRunId = insert('quality_gate_runs', {
      policy_id: gateId,
      eval_run_id: runId,
      values: '{"encoding":"engineering-only"}',
      denominators: '[]',
      decision: 'unconfigured',
      reasons: '[]'
    }),
    publicationId = insert('index_publications', {
      from_manifest_id: null,
      to_manifest_id: manifestId,
      actor,
      gate_run_id: gateRunId,
      preview_id: previewId,
      idempotency_key_hash: hash,
      reason: 'ENGINEERING_LIFETIME_ONLY',
      availability: 'available'
    })
  return { planId, runId, resultId, publicationId, manifestId }
}
const payload = (connection = db) =>
  connection.prepare('SELECT data_payload_id FROM health_issue_resolution_previews WHERE id=?').get(row.id) as {
    data_payload_id: string | null
  }
function stage() {
  const path = join(env.dir, `stage-${uuidv7()}.db`)
  writeFileSync(path, db.serialize())
  staged = openKnowledgeConnection(path)
  registerPayloadFunctions(staged)
  staged.pragma('foreign_keys=ON')
  return staged
}

it('retains a live comparison with exact real parents and rejects a subsequent basis mutation at the final synchronous check', () => {
  const captured = captureIssueResolutionRetention(opened(), row)
  expect(captured.parentIds.length).toBeGreaterThan(6)
  expect(captured.roots).toHaveLength(1)
  expect(() => captured.assertCurrent()).not.toThrow()
  db.prepare("UPDATE eval_runs SET status='invalidated',updated_at=4 WHERE id=?").run(proof.evalRunId)
  // Mutable run status is not permission to change the immutable evaluation basis.
  expect(() => captured.assertCurrent()).not.toThrow()
  db.prepare("UPDATE messages SET content='Changed actual answer' WHERE id=?").run(proof.verificationMessageId)
  expect(() => captured.assertCurrent()).toThrow('STALE_INPUT')
})
it('rejects the engineering producer on the unmocked public owner even though its stored score and independent comparison look complete', async () => {
  vi.mocked(qualification.prepareIssueResolutionProof).mockRestore()
  expect(
    await owner.read({
      vaultId,
      messageId,
      feedbackId,
      evalRunId: proof.evalRunId,
      caseId: proof.caseId,
      verificationRunId: proof.verificationRunId
    })
  ).toMatchObject({ state: 'blocked', reasonCodes: ['FORMAL_ANSWER_EVALUATION_REQUIRED'], proof: null })
  expect(db.prepare('SELECT resolution,version FROM health_issues WHERE id=?').get(proof.issueId)).toEqual({
    resolution: 'open',
    version: 0
  })
  expect(db.prepare('SELECT count(*) n FROM health_issue_resolution_receipts').get()).toEqual({ n: 0 })
})
it.each(['source', 'message', 'retention'] as const)(
  'erases only the comparison after its %s lifetime ends and never revives it',
  (change) => {
    expect(() => captureIssueResolutionRetention(opened(), row).assertCurrent()).not.toThrow()
    if (change === 'source') db.exec("UPDATE sources SET ai_excluded=1 WHERE id='source'")
    if (change === 'message') db.prepare('DELETE FROM messages WHERE id=?').run(proof.verificationMessageId)
    if (change === 'retention') setTraceRetention(db, vaultId, { enabled: false })
    if (change !== 'retention') enforceIssueResolutionLifetime(opened())
    expect(payload().data_payload_id).toBeNull()
    expect(db.prepare('SELECT note_payload_id FROM answer_feedback WHERE id=?').get(feedbackId)).toMatchObject({
      note_payload_id: expect.any(String)
    })
    if (change === 'source') db.exec("UPDATE sources SET ai_excluded=0 WHERE id='source'")
    if (change === 'retention') setTraceRetention(db, vaultId, { enabled: true })
    enforceIssueResolutionLifetime(opened())
    expect(payload().data_payload_id).toBeNull()
  }
)
it('preserves exact staged parents but refuses an older message basis and detects a live change before publication', () => {
  const target = stage(),
    proofs = reconcileRestoredIssueResolutions(target, captureRestorePolicy())
  expect(proofs).toHaveLength(1)
  expect(payload(target).data_payload_id).toBe(row.data_payload_id)
  db.prepare("UPDATE messages SET content='Later live answer' WHERE id=?").run(proof.verificationMessageId)
  expect(() => proofs[0].assertCurrent()).toThrow('STALE_INPUT')
  expect(reconcileRestoredIssueResolutions(target, captureRestorePolicy())).toHaveLength(1)
  expect(payload(target).data_payload_id).toBeNull()
})
it('does not revive a comparison from an older backup after live erasure and reauthorization', () => {
  const target = stage()
  db.exec("UPDATE sources SET ai_excluded=1 WHERE id='source'")
  enforceIssueResolutionLifetime(opened())
  db.exec("UPDATE sources SET ai_excluded=0 WHERE id='source'")
  expect(reconcileRestoredIssueResolutions(target, captureRestorePolicy())).toHaveLength(1)
  expect(payload(target).data_payload_id).toBeNull()
})
it('rejects staged user-question bytes that differ even when the assistant and retained trace identities agree', () => {
  const target = stage(),
    meta = JSON.parse((target.prepare('SELECT context FROM messages WHERE id=?').get(messageId) as { context: string }).context)
  target.prepare("UPDATE messages SET content='Older staged question' WHERE id=?").run(meta.userMessageId)
  expect(reconcileRestoredIssueResolutions(target, captureRestorePolicy())).toHaveLength(1)
  expect(payload(target).data_payload_id).toBeNull()
})
it('rechecks the private stage at the final restore barrier after reconciliation succeeded', () => {
  const target = stage(),
    proofs = reconcileRestoredIssueResolutions(target, captureRestorePolicy())
  expect(proofs).toHaveLength(1)
  target.prepare("UPDATE messages SET content='Stage changed after reconciliation' WHERE id=?").run(proof.verificationMessageId)
  expect(() => proofs[0].assertCurrent()).toThrow('RESTORE_ISSUE_RESOLUTION_PARENT_CHANGED')
})
it.each(['dataset', 'conversation'] as const)('rechecks the staged %s owner at the final restore barrier', (kind) => {
  const target = stage(),
    proofs = reconcileRestoredIssueResolutions(target, captureRestorePolicy())
  if (kind === 'dataset')
    target
      .prepare('UPDATE eval_datasets SET deleted_at=4 WHERE id=(SELECT dataset_id FROM eval_dataset_versions WHERE id=?)')
      .run(proof.datasetVersionId)
  else
    target
      .prepare('UPDATE conversations SET incognito=1 WHERE id=(SELECT conversation_id FROM messages WHERE id=?)')
      .run(proof.verificationMessageId)
  expect(() => proofs[0].assertCurrent()).toThrow('RESTORE_ISSUE_RESOLUTION_PARENT_CHANGED')
})
it.each([false, true])('protects the complete staged namespace, including an initially empty namespace: %s', (empty) => {
  const target = stage()
  if (empty) purgeDerivedScope(target, issueResolutionScope(row.id))
  const proofs = reconcileRestoredIssueResolutions(target, captureRestorePolicy())
  expect(proofs).toHaveLength(1)
  putDerivedPayload(target, issueResolutionScope(uuidv7()), Buffer.from('UNVALIDATED_LATE_COMPARISON'))
  expect(() => proofs[0].assertCurrent()).toThrow('STALE_INPUT')
})
it('purges an orphan comparison scope instead of retaining bytes with no current comparison owner', () => {
  const target = stage(),
    scope = issueResolutionScope(uuidv7()),
    id = putDerivedPayload(target, scope, Buffer.from('ORPHAN_COMPARISON'))
  reconcileRestoredIssueResolutions(target, captureRestorePolicy())
  expect(target.prepare('SELECT 1 FROM derived_payloads WHERE id=?').get(id)).toBeUndefined()
})
it.each(['publication', 'preview'] as const)('keeps joined %s metadata fixed at the final synchronous closure check', (kind) => {
  const captured = captureIssueResolutionPublication(db, proof.candidateManifestId, proof.evalRunId)
  expect(captured.publication?.id).toBe(proof.publicationId)
  expect(() => captured.assertCurrent()).not.toThrow()
  if (kind === 'publication') db.prepare("UPDATE index_publications SET availability='unavailable' WHERE id=?").run(proof.publicationId)
  else
    db.prepare("UPDATE change_previews SET availability='unavailable' WHERE id=(SELECT preview_id FROM index_publications WHERE id=?)").run(
      proof.publicationId
    )
  expect(() => captured.assertCurrent()).toThrow('STALE_INPUT')
})
it('erases a comparison when its actual user question no longer matches the retained trace', () => {
  const meta = JSON.parse((db.prepare('SELECT context FROM messages WHERE id=?').get(messageId) as { context: string }).context)
  db.prepare("UPDATE messages SET content='Replaced current question' WHERE id=?").run(meta.userMessageId)
  enforceIssueResolutionLifetime(opened())
  expect(payload().data_payload_id).toBeNull()
})
it('does not attach an old human comparison to replacement answer text under the same message id', () => {
  db.prepare("UPDATE messages SET content='Replacement answer under the same id' WHERE id=?").run(proof.verificationMessageId)
  enforceIssueResolutionLifetime(opened())
  expect(payload().data_payload_id).toBeNull()
})
it('rejects membership changes in the backup retention aggregate even after all individual proofs were captured', () => {
  const aggregate = captureIssueResolutionRetentionProofs(opened())
  expect(() => aggregate.assertCurrent()).not.toThrow()
  db.prepare('DELETE FROM derived_payloads WHERE id=?').run(row.data_payload_id)
  expect(() => aggregate.assertCurrent()).toThrow('STALE_INPUT')
  expect(
    db
      .prepare('SELECT count(*) n FROM derived_payloads WHERE scope_key=?')
      .get(JSON.stringify(['artifact', `issue_resolution:${row.id}`, 'issue-resolution-v1']))
  ).toEqual({ n: 0 })
})
it('uses the namespace index for backup retention and includes valid scope keys formatted with whitespace', () => {
  const before = issueResolutionNamespaceStamp(db),
    bytes = Buffer.from('Another protected comparison'),
    scopeKey = JSON.stringify(['artifact', `issue_resolution:${uuidv7()}`, 'issue-resolution-v1'], null, 2)
  db.prepare('INSERT INTO derived_payloads(id,scope_key,content_hash,bytes,created_at) VALUES(?,?,?,?,1)').run(
    uuidv7(),
    scopeKey,
    payloadHash(bytes),
    bytes
  )
  const prepare = vi.spyOn(db, 'prepare')
  let namespaceQuery: string | undefined
  try {
    expect(issueResolutionNamespaceStamp(db)).not.toBe(before)
    namespaceQuery = prepare.mock.calls.find(([query]) => query.includes('FROM derived_payloads'))?.[0]
  } finally {
    prepare.mockRestore()
  }
  expect(namespaceQuery).toBeDefined()
  const plan = db.prepare(`EXPLAIN QUERY PLAN ${namespaceQuery}`).all() as { detail: string }[]
  expect(plan.map(({ detail }) => detail)).toContainEqual(expect.stringContaining('derived_payloads_issue_resolution_idx'))
})
