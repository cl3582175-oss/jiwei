import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { v7 as uuidv7 } from 'uuid'
import type { IssueResolutionProof, IssueResolutionView } from '@shared/knowledgeIssueResolution'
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
import { registerPayloadFunctions } from '../../../db/derivedPayloads'
import { purgeDerivedScope } from '../../../db/vectorIndexes'
import { recordAnswerFeedback } from '../feedback'
import { userId } from '../../device'
import { IssueResolutionOwner } from '../issueResolution'
import * as qualification from '../issueResolutionProof'
import * as retention from '../issueResolutionRetention'
import { readIssueResolutionRecord, issueResolutionScope } from '../issueResolutionRecord'

const vaultId = 'issue-resolution-confirmation',
  actor = 'engineering-reviewer'
let db: Database.Database, feedbackId: string, issueId: string, owner: IssueResolutionOwner, proofHash: string, proof: IssueResolutionProof
// This suite tests the real SQLite transaction AFTER qualification. The two
// owner seams below are engineering fixtures, not semantic, gate or human
// acceptance evidence. The public real-owner rejection suite remains unmocked.
beforeEach(() => {
  env.dir = mkdtempSync(join(tmpdir(), 'jiwei-issue-confirmation-'))
  mkdirSync(join(env.dir, 'vault'))
  writeFileSync(
    join(env.dir, 'jiwei-config.json'),
    JSON.stringify({ dataDir: join(env.dir, 'vault'), vaults: [{ id: vaultId, path: join(env.dir, 'vault') }] })
  )
  db = openKnowledgeConnection(join(env.dir, 'vault', 'jiwei.db'))
  env.connection = db
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
  db.exec(`INSERT INTO meta(key,value) VALUES('user_id','engineering-reviewer');
    INSERT INTO conversations(id,incognito,created_at,updated_at) VALUES('chat',0,1,1);
    INSERT INTO messages(id,conversation_id,role,content,status,created_at,updated_at) VALUES('answer','chat','assistant','Engineering protocol only','done',2,2);`)
  const report = recordAnswerFeedback(db, vaultId, {
    vaultId,
    messageId: 'answer',
    type: 'incomplete_answer',
    note: 'Engineering transaction fixture only.',
    evidenceRefs: []
  }).value
  feedbackId = report.feedbackId
  issueId = report.issueId!
  proofHash = 'a'.repeat(64)
  proof = {
    issueId,
    originalRunId: uuidv7(),
    originalMessageId: 'answer',
    originalAnswerHash: 'a'.repeat(64),
    evalRunId: uuidv7(),
    evalPlanId: uuidv7(),
    caseId: uuidv7(),
    datasetVersionId: uuidv7(),
    resultIds: [uuidv7()],
    frozenN: 2,
    candidateManifestId: uuidv7(),
    publicationId: uuidv7(),
    activeSequence: 2,
    verificationRunId: uuidv7(),
    verificationMessageId: 'new-answer',
    verificationAnswerHash: 'b'.repeat(64),
    originals: [{ root: { vaultId, entityType: 'source', entityId: 'original' }, originalHash: 'b'.repeat(64) }]
  }
  vi.spyOn(qualification, 'prepareIssueResolutionProof').mockImplementation(async () => {
    const issue = db.prepare('SELECT id,version,resolution FROM health_issues WHERE id=?').get(issueId) as NonNullable<
        IssueResolutionView['issue']
      >,
      version = issue.version
    return {
      view: {
        state: 'ready',
        reasonCodes: [],
        issue,
        original: null,
        evaluations: [],
        cases: [],
        verifications: [],
        newAnswer: null,
        gold: [],
        proof,
        receipt: null
      },
      proofHash,
      issueIdentity: `answer-feedback:${feedbackId}`,
      assertCurrent: () => {
        if ((db.prepare('SELECT version FROM health_issues WHERE id=?').get(issueId) as { version: number }).version !== version)
          throw new Error('DRAFT_CONFLICT')
      }
    }
  })
  vi.spyOn(retention, 'captureIssueResolutionRetention').mockImplementation((_opened, row) => ({
    record: readIssueResolutionRecord(db, row),
    parentIds: [],
    roots: [],
    validUntil: Date.now() + 600000,
    assertCurrent() {}
  }))
  owner = new IssueResolutionOwner({ connection: db, vaultId }, userId())
})
afterEach(() => {
  vi.restoreAllMocks()
  db.close()
  env.connection = null
  rmSync(env.dir, { recursive: true, force: true })
})
const previewInput = () => ({
  vaultId,
  messageId: 'answer',
  feedbackId,
  evalRunId: proof.evalRunId,
  caseId: proof.caseId,
  verificationRunId: proof.verificationRunId,
  expectedIssueVersion: 0,
  humanReview: {
    originalsCompared: true as const,
    newAnswerCompared: true as const,
    note: 'Engineering confirmation protocol, not actual human quality acceptance.'
  }
})
async function preview() {
  const value = await owner.preview(previewInput())
  if (value.state !== 'ready') throw new Error('Expected engineering transaction preview')
  return value
}

it('atomically stores a separate authored comparison and closes once, with a stable idempotent receipt', async () => {
  const value = await preview(),
    input = { vaultId, previewToken: value.previewToken, idempotencyKey: uuidv7() },
    result = await owner.confirm(input)
  expect(result).toMatchObject({
    state: 'resolved',
    receipt: {
      issueId,
      issueVersion: 1,
      actor,
      comparison: previewInput().humanReview,
      proof: { originalMessageId: 'answer', verificationMessageId: 'new-answer' }
    }
  })
  expect(await owner.confirm(input)).toEqual(result)
  expect(db.prepare('SELECT resolution,version FROM health_issues WHERE id=?').get(issueId)).toEqual({ resolution: 'resolved', version: 1 })
  expect(db.prepare('SELECT count(*) n FROM health_issue_resolution_receipts').get()).toEqual({ n: 1 })
  const loaded = await owner.read({ vaultId, messageId: 'answer', feedbackId })
  expect(loaded).toMatchObject({ state: 'resolved', receipt: { actor, comparison: previewInput().humanReview } })
  purgeDerivedScope(db, issueResolutionScope(value.previewToken))
  expect(await owner.read({ vaultId, messageId: 'answer', feedbackId })).toMatchObject({
    state: 'resolved',
    receipt: { proofAvailability: 'unavailable', proof: null, comparison: null }
  })
})

it.each(['proof', 'version', 'actor', 'expiry'] as const)(
  'keeps the issue open when %s changes after the actual preview',
  async (change) => {
    const value = await preview()
    if (change === 'proof') proofHash = 'c'.repeat(64)
    if (change === 'version') db.prepare("UPDATE health_issues SET review_status='confirmed',version=version+1 WHERE id=?").run(issueId)
    if (change === 'actor') owner = new IssueResolutionOwner({ connection: db, vaultId }, 'another-actor')
    if (change === 'expiry') vi.spyOn(Date, 'now').mockReturnValue(value.expiresAt + 1)
    await expect(owner.confirm({ vaultId, previewToken: value.previewToken, idempotencyKey: uuidv7() })).rejects.toThrow()
    expect(db.prepare('SELECT resolution FROM health_issues WHERE id=?').get(issueId)).toEqual({ resolution: 'open' })
    expect(db.prepare('SELECT count(*) n FROM health_issue_resolution_receipts').get()).toEqual({ n: 0 })
    expect(db.prepare('SELECT consumed_at FROM health_issue_resolution_previews WHERE id=?').get(value.previewToken)).toEqual({
      consumed_at: null
    })
  }
)

it('rolls the receipt, audit and consumed token back if the real issue CAS cannot commit', async () => {
  const value = await preview(),
    before = db.prepare('SELECT count(*) n FROM safe_audit_payloads').get()
  db.exec(
    "CREATE TRIGGER fixture_issue_failure BEFORE UPDATE OF resolution ON health_issues BEGIN SELECT RAISE(ABORT,'ENGINEERING_COMMIT_FAILURE'); END"
  )
  await expect(owner.confirm({ vaultId, previewToken: value.previewToken, idempotencyKey: uuidv7() })).rejects.toThrow(
    'ENGINEERING_COMMIT_FAILURE'
  )
  expect(db.prepare('SELECT resolution,version FROM health_issues WHERE id=?').get(issueId)).toEqual({ resolution: 'open', version: 0 })
  expect(db.prepare('SELECT count(*) n FROM health_issue_resolution_receipts').get()).toEqual({ n: 0 })
  expect(db.prepare('SELECT count(*) n FROM safe_audit_payloads').get()).toEqual(before)
  expect(db.prepare('SELECT consumed_at FROM health_issue_resolution_previews WHERE id=?').get(value.previewToken)).toEqual({
    consumed_at: null
  })
})

it('rejects a stale preview if its payload binding is lost while registering a receipt', async () => {
  const value = await preview(),
    input = { vaultId, previewToken: value.previewToken, idempotencyKey: uuidv7() },
    auditBefore = db.prepare('SELECT count(*) n FROM safe_audit_payloads').get(),
    previewBefore = db
      .prepare('SELECT consumed_at,data_payload_id FROM health_issue_resolution_previews WHERE id=?')
      .get(value.previewToken)
  db.exec(`
    CREATE TRIGGER fixture_revoke_issue_preview AFTER INSERT ON health_issue_resolution_receipts
    BEGIN
      UPDATE health_issue_resolution_previews SET data_payload_id=NULL WHERE id=NEW.preview_id;
    END
  `)
  await expect(owner.confirm(input)).rejects.toThrow('STALE_PREVIEW')
  expect(db.prepare('SELECT resolution,version FROM health_issues WHERE id=?').get(issueId)).toEqual({ resolution: 'open', version: 0 })
  expect(db.prepare('SELECT count(*) n FROM health_issue_resolution_receipts').get()).toEqual({ n: 0 })
  expect(db.prepare('SELECT count(*) n FROM safe_audit_payloads').get()).toEqual(auditBefore)
  expect(db.prepare('SELECT consumed_at,data_payload_id FROM health_issue_resolution_previews WHERE id=?').get(value.previewToken)).toEqual(
    previewBefore
  )

  db.exec('DROP TRIGGER fixture_revoke_issue_preview')
  const result = await owner.confirm(input)
  expect(result).toMatchObject({ state: 'resolved', receipt: { issueId, issueVersion: 1 } })
  expect(await owner.confirm(input)).toEqual(result)
})

it('returns the committed identity on retry after current qualification or protected content is unavailable', async () => {
  const value = await preview(),
    input = { vaultId, previewToken: value.previewToken, idempotencyKey: uuidv7() },
    result = await owner.confirm(input)
  vi.mocked(qualification.prepareIssueResolutionProof).mockRejectedValue(new Error('EVALUATION_NO_LONGER_CURRENT'))
  expect(await owner.confirm(input)).toEqual(result)
  purgeDerivedScope(db, issueResolutionScope(value.previewToken))
  expect(await owner.confirm(input)).toMatchObject({
    state: 'resolved',
    receipt: {
      receiptId: result.state === 'resolved' ? result.receipt.receiptId : '',
      proofAvailability: 'unavailable',
      proof: null,
      comparison: null
    }
  })
})
it('converges simultaneous confirmations using the same key on one durable receipt', async () => {
  const value = await preview(),
    input = { vaultId, previewToken: value.previewToken, idempotencyKey: uuidv7() }
  const results = await Promise.all([owner.confirm(input), owner.confirm(input)])
  expect(results[0]).toEqual(results[1])
  expect(db.prepare('SELECT count(*) n FROM health_issue_resolution_receipts').get()).toEqual({ n: 1 })
  expect(db.prepare('SELECT resolution,version FROM health_issues WHERE id=?').get(issueId)).toEqual({ resolution: 'resolved', version: 1 })
})

it.each([
  "UPDATE health_issues SET resolution='resolved' WHERE id=?",
  "UPDATE health_issues SET resolution='resolved',version=version+1 WHERE id=?",
  'UPDATE health_issues SET version=version+1 WHERE id=?'
])('rejects a direct issue mutation without its independent receipt: %s', (sql) => {
  expect(() => db.prepare(sql).run(issueId)).toThrow('HEALTH_REVIEW_VERSION')
  expect(db.prepare('SELECT resolution,version,review_status FROM health_issues WHERE id=?').get(issueId)).toEqual({
    resolution: 'open',
    version: 0,
    review_status: 'unreviewed'
  })
})
