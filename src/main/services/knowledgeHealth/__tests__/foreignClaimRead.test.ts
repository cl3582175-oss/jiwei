import { beforeAll, beforeEach, afterEach, afterAll, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { realpathSync, statSync, openSync } from 'fs'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { v7 as uuidv7 } from 'uuid'
const env = vi.hoisted(() => ({
  dir: '',
  connection: null as Database.Database | null
}))
vi.mock('fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  return { ...fs, realpathSync: vi.fn(fs.realpathSync), statSync: vi.fn(fs.statSync), openSync: vi.fn(fs.openSync) }
})
vi.mock('../../../db', async (original) => ({
  ...(await original<object>()),
  getSqlite: () => env.connection,
  getDb: () => drizzle(env.connection!),
  assetsDir: () => join(env.dir, 'foreign', 'assets')
}))
vi.mock('electron', () => ({
  app: {
    getPath: () => env.dir,
    getAppPath: () => process.cwd(),
    getVersion: () => '0.14.22',
    getLocale: () => 'en',
    on() {},
    once() {}
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} },
  utilityProcess: { fork: () => reader.fork() }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { registerPayloadFunctions } from '../../../db/derivedPayloads'
import { ClaimReviewService, previewConflictGovernanceIn, confirmConflictGovernanceIn } from '../claims'
import { createBackupClaim } from './backupClaimFixture'
import { userId } from '../../device'
import * as api from '../evidenceService'
import { governanceView } from '../governanceView'
import { lineage, history } from '../governanceService'
import { answerEvidence, submitFeedback } from '../evidenceService'
import { readAnswerEvidence } from '../answerEvidence'
import { recordAnswerFeedback } from '../feedback'
import { chatStorage } from '../../ai/chatStorage'
import { createForeignVaultReaderFixture } from './foreignVaultReaderFixture'

env.dir = mkdtempSync(join(tmpdir(), 'jiwei-foreign-claim-'))
const activeDir = join(env.dir, 'active'),
  foreignDir = join(env.dir, 'foreign'),
  actor = 'actual-claim-owner'
let active: Database.Database, foreign: Database.Database, reader: Awaited<ReturnType<typeof createForeignVaultReaderFixture>>
beforeAll(async () => {
  reader = await createForeignVaultReaderFixture(env.dir)
  expect(
    reader.imports.filter((file) =>
      /(?:\/db\/index\.ts$|\/ai\/requestReadSession\.ts$|\/knowledgeHealth\/evaluationExecution\.ts$|\/ai\/embedding\.ts$|\/services\/browser\/)/.test(
        file
      )
    )
  ).toEqual([])
})
beforeEach(() => {
  mkdirSync(activeDir)
  mkdirSync(foreignDir)
  writeFileSync(
    join(env.dir, 'jiwei-config.json'),
    JSON.stringify({
      dataDir: activeDir,
      vaults: [
        { id: 'active', name: 'Active', path: activeDir },
        { id: 'vault', name: 'Foreign', path: foreignDir }
      ]
    })
  )
  for (const path of [activeDir, foreignDir]) {
    const db = openKnowledgeConnection(join(path, 'jiwei.db'))
    db.loadExtension(getLoadablePath())
    db.pragma('foreign_keys=ON')
    registerPayloadFunctions(db)
    migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
    db.prepare("INSERT INTO meta(key,value) VALUES('user_id',?)").run(actor)
    if (path === activeDir) active = db
    else foreign = db
  }
  env.connection = active
  expect(userId()).toBe(actor)
})
afterEach(async () => {
  await reader.waitForIdle()
  active.close()
  foreign.close()
  env.connection = null
  rmSync(activeDir, { recursive: true, force: true })
  rmSync(foreignDir, { recursive: true, force: true })
})
afterAll(() => rmSync(env.dir, { recursive: true, force: true }))
async function seedClaims(historyCount = 1, feedback = false) {
  const configPath = join(env.dir, 'jiwei-config.json'),
    originalConfig = readFileSync(configPath, 'utf8')
  writeFileSync(configPath, JSON.stringify({ ...JSON.parse(originalConfig), dataDir: foreignDir }))
  env.connection = foreign
  try {
    foreign
      .prepare(
        "INSERT INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES('source','Actual claim original','file','library',1,1,1)"
      )
      .run()
    const prepared = await createBackupClaim(foreign),
      owner = new ClaimReviewService({ connection: foreign, vaultId: 'vault' }, actor),
      first = owner.read({ messageId: prepared.answerId }),
      content = first.claims[0].content!,
      second = owner.preview({
        action: 'create_claim',
        messageId: prepared.answerId,
        answerHash: first.answerHash!,
        range: content.range,
        context: content.context,
        evidence: content.evidence.map(({ citationNo, quoteRange }) => ({ citationNo, quoteRange }))
      })
    owner.confirm({ previewToken: second.previewToken, idempotencyKey: uuidv7() })
    owner.confirm({
      previewToken: owner.preview({
        action: 'human_conclusion',
        subject: { kind: 'claim', id: prepared.subjectId },
        expectedVersion: 0,
        verdict: 'pending',
        note: 'Actual independent human review rationale.'
      }).previewToken,
      idempotencyKey: uuidv7()
    })
    for (let version = 1; version < historyCount; version++)
      owner.confirm({
        previewToken: owner.preview({
          action: 'human_conclusion',
          subject: { kind: 'claim', id: prepared.subjectId },
          expectedVersion: version,
          verdict: 'pending',
          note: `Actual later human rationale ${version}.`
        }).previewToken,
        idempotencyKey: uuidv7()
      })
    const conflict = owner.confirm({
        previewToken: owner.preview({ action: 'compare_claims', claimIds: [prepared.subjectId, second.subject.id] }).previewToken,
        idempotencyKey: uuidv7()
      }),
      conflictPreview = previewConflictGovernanceIn({ connection: foreign, vaultId: 'vault' }, actor, {
        type: 'conflict_review',
        vaultId: 'vault',
        groupId: conflict.subject.id,
        expectedVersion: 0,
        conclusion: 'deferred',
        reason: 'Actual human conflict governance conclusion.'
      })
    confirmConflictGovernanceIn({ connection: foreign, vaultId: 'vault' }, actor, {
      previewToken: conflictPreview.previewToken,
      idempotencyKey: uuidv7()
    })
    if (feedback) {
      const citation = foreign
        .prepare("SELECT evidence_id id FROM citation_entries WHERE scope_type='message' AND scope_id=? AND citation_no=1")
        .get(prepared.answerId) as { id: string }
      recordAnswerFeedback(foreign, 'vault', {
        vaultId: 'vault',
        messageId: prepared.answerId,
        type: 'other',
        note: 'Actual retained foreign user feedback.',
        evidenceRefs: [citation.id]
      })
    }
    return {
      ...prepared,
      secondId: second.subject.id,
      conflictId: conflict.subject.id,
      mainAnswer: readAnswerEvidence(foreign, 'vault', prepared.answerId)
    }
  } finally {
    env.connection = active
    writeFileSync(configPath, originalConfig)
  }
}
const hash = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')
it('keeps registered claim and governance filesystem observations in actual children for every public reader', async () => {
  const prepared = await seedClaims(),
    ref = { vaultId: 'vault', entityType: 'source' as const, entityId: 'source' },
    reads = [
      () => api.readClaimReview({ vaultId: 'vault', messageId: prepared.answerId }),
      () =>
        api.readClaimReviewHistory({
          vaultId: 'vault',
          messageId: prepared.answerId,
          subject: { kind: 'claim', id: prepared.subjectId }
        }),
      () => api.readClaimModelJobs({ vaultId: 'vault', messageId: prepared.answerId, claimId: prepared.subjectId }),
      () => lineage({ ref }),
      () => history({ ref }),
      () => governanceView({ scope: { type: 'vault', vaultId: 'vault' }, filters: {}, kind: 'conflicts' })
    ],
    before = active.prepare('SELECT total_changes() n').get(),
    foreignBefore = foreign.prepare('SELECT total_changes() n').get(),
    bytes = hash(join(foreignDir, 'jiwei.db'))
  for (const read of reads) {
    for (const inspect of [realpathSync, statSync, openSync]) vi.mocked(inspect).mockClear()
    const result = await read()
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true })
    for (const inspect of [realpathSync, statSync, openSync])
      expect(vi.mocked(inspect).mock.calls.filter(([path]) => String(path).startsWith(foreignDir))).toEqual([])
  }
  expect(active.prepare('SELECT total_changes() n').get()).toEqual(before)
  expect(foreign.prepare('SELECT total_changes() n').get()).toEqual(foreignBefore)
  expect(hash(join(foreignDir, 'jiwei.db'))).toBe(bytes)
}, 30000)
it('keeps every foreign answer filesystem observation in the actual child rather than the public Main dispatcher', async () => {
  const prepared = await seedClaims()
  for (const inspect of [realpathSync, statSync, openSync]) vi.mocked(inspect).mockClear()
  const result = await answerEvidence({ vaultId: 'vault', messageId: prepared.answerId })
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, data: { answer: 'Recorded response time.[1]' } })
  for (const inspect of [realpathSync, statSync, openSync])
    expect(vi.mocked(inspect).mock.calls.filter(([path]) => String(path).startsWith(foreignDir))).toEqual([])
}, 30000)
it('reads the full actual registered answer, citations, accepted transport, coverage and durable feedback through the public Main route', async () => {
  const prepared = await seedClaims(1, true),
    before = active.prepare('SELECT total_changes() n').get(),
    foreignBefore = foreign.prepare('SELECT total_changes() n').get(),
    bytes = hash(join(foreignDir, 'jiwei.db')),
    result = await answerEvidence({ vaultId: 'vault', messageId: prepared.answerId })
  expect(result, JSON.stringify(result)).toMatchObject({
    ok: true,
    data: {
      messageId: prepared.answerId,
      conversationId: prepared.mainAnswer.conversationId,
      answer: 'Recorded response time.[1]',
      state: 'partial',
      citations: [{ state: 'available', snapshot: { originalText: 'Response time is 4 hours.' } }],
      attempts: [expect.any(Object)],
      coverage: [expect.any(Object)],
      feedback: [{ state: 'available', note: 'Actual retained foreign user feedback.' }],
      reasonCodes: expect.arrayContaining(['READ_ONLY_MEMORY_FEEDBACK_UNAVAILABLE'])
    }
  })
  if (!result.ok) throw new Error(result.error.code)
  const { state: _state, reasonCodes, ...value } = result.data,
    { state: _mainState, reasonCodes: mainReasons, ...actual } = prepared.mainAnswer
  expect(value).toEqual(actual)
  expect(reasonCodes.filter((reason) => reason !== 'READ_ONLY_MEMORY_FEEDBACK_UNAVAILABLE')).toEqual(mainReasons)
  expect(
    await submitFeedback({ vaultId: 'vault', messageId: prepared.answerId, type: 'other', note: 'Foreign writes must stay denied.' })
  ).toMatchObject({ ok: false, error: { code: 'WRONG_VAULT' } })
  expect(active.prepare('SELECT total_changes() n').get()).toEqual(before)
  expect(foreign.prepare('SELECT total_changes() n').get()).toEqual(foreignBefore)
  expect(hash(join(foreignDir, 'jiwei.db'))).toBe(bytes)
}, 30000)
it('clears the actual foreign answer, citation and feedback bodies after source authority is revoked', async () => {
  const prepared = await seedClaims(1, true)
  foreign.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
  const before = active.prepare('SELECT total_changes() n').get(),
    foreignBefore = foreign.prepare('SELECT total_changes() n').get(),
    bytes = hash(join(foreignDir, 'jiwei.db')),
    result = await answerEvidence({ vaultId: 'vault', messageId: prepared.answerId })
  expect(result).toMatchObject({
    ok: true,
    data: { state: 'restricted', answer: null, citations: [], evidence: [], feedback: [], attempts: [], coverage: [] }
  })
  for (const content of ['Recorded response time.', 'Response time is 4 hours.', 'Actual retained foreign user feedback.'])
    expect(JSON.stringify(result)).not.toContain(content)
  expect(active.prepare('SELECT total_changes() n').get()).toEqual(before)
  expect(foreign.prepare('SELECT total_changes() n').get()).toEqual(foreignBefore)
  expect(hash(join(foreignDir, 'jiwei.db'))).toBe(bytes)
}, 30000)
it('rejects a foreign answer revoked between the actual sampling and verification children', async () => {
  const prepared = await seedClaims(1, true)
  const result = await reader.afterSample(
    'vault',
    () => answerEvidence({ vaultId: 'vault', messageId: prepared.answerId }),
    () => foreign.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
  )
  expect(result).toMatchObject({ ok: false, error: { code: 'STALE_INPUT' } })
  expect(JSON.stringify(result)).not.toContain('Actual retained foreign user feedback.')
}, 30000)
it('requires the selected registered answer owner and never falls back to an active answer with the same message ID', async () => {
  const prepared = await seedClaims(),
    storage = chatStorage(active),
    conversationId = uuidv7()
  storage.insertConversation({ id: conversationId, createdAt: 1, updatedAt: 1 })
  storage.insertMessage({
    id: prepared.answerId,
    conversationId,
    role: 'assistant',
    content: 'Actual active-vault answer with a colliding message ID.',
    context: '{}',
    status: 'done',
    createdAt: 2,
    updatedAt: 2
  })
  expect(await answerEvidence({ vaultId: 'active', messageId: prepared.answerId })).toMatchObject({
    ok: true,
    data: { conversationId, answer: 'Actual active-vault answer with a colliding message ID.' }
  })
  expect(await answerEvidence({ vaultId: 'vault', messageId: prepared.answerId })).toMatchObject({
    ok: true,
    data: { conversationId: prepared.mainAnswer.conversationId, answer: 'Recorded response time.[1]' }
  })
  expect(await answerEvidence({ vaultId: 'unregistered-vault', messageId: prepared.answerId })).toMatchObject({
    ok: false,
    error: { code: 'VAULT_UNAVAILABLE' }
  })
  foreign.prepare('DELETE FROM messages WHERE id=?').run(prepared.answerId)
  const unavailable = await answerEvidence({ vaultId: 'vault', messageId: prepared.answerId })
  expect(unavailable).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
  expect(JSON.stringify(unavailable)).not.toContain('Actual active-vault answer')
}, 30000)
it('reads actual foreign ordinary claims, retained accepted evidence, human history and conflict governance through isolated owners', async () => {
  const prepared = await seedClaims(),
    before = active.prepare('SELECT total_changes() n').get(),
    foreignBefore = foreign.prepare('SELECT total_changes() n').get(),
    bytes = hash(join(foreignDir, 'jiwei.db')),
    result = await api.readClaimReview({ vaultId: 'vault', messageId: prepared.answerId, pageSize: 1 })
  expect(result, JSON.stringify(result)).toMatchObject({
    ok: true,
    data: {
      state: 'available',
      answer: 'Recorded response time.[1]',
      claims: [
        {
          id: prepared.subjectId,
          state: 'available',
          content: { text: 'Recorded response time.' },
          humanConclusions: [{ note: 'Actual independent human review rationale.' }]
        }
      ],
      evidenceOptions: [{ quote: 'Response time is 4 hours.' }],
      pages: { claims: { nextCursor: expect.any(String) } }
    }
  })
  if (!result.ok || !result.data.pages.claims.nextCursor) throw new Error('Expected actual foreign claim continuation')
  expect(
    await api.readClaimReview({
      vaultId: 'vault',
      messageId: prepared.answerId,
      pageSize: 1,
      claimsCursor: result.data.pages.claims.nextCursor
    })
  ).toMatchObject({ ok: true, data: { claims: [{ id: prepared.secondId, state: 'available' }], pages: { claims: { nextCursor: null } } } })
  expect(
    await api.readClaimReviewHistory({ vaultId: 'vault', messageId: prepared.answerId, subject: { kind: 'claim', id: prepared.subjectId } })
  ).toMatchObject({ ok: true, data: { state: 'available', events: [{ event: { note: 'Actual independent human review rationale.' } }] } })
  expect(await api.readClaimModelJobs({ vaultId: 'vault', messageId: prepared.answerId, claimId: prepared.subjectId })).toMatchObject({
    ok: true,
    data: { state: 'unavailable', jobs: [], reasonCode: 'CLAIM_MODEL_JOB_OWNER_UNAVAILABLE', total: { state: 'unknown', value: null } }
  })
  expect(await governanceView({ scope: { type: 'vault', vaultId: 'vault' }, filters: {}, kind: 'conflicts' })).toMatchObject({
    ok: true,
    data: { state: 'complete', items: { items: [{ type: 'conflicts', id: prepared.conflictId, humanConclusion: 'deferred' }] } }
  })
  expect(
    await governanceView({ scope: { type: 'all-accessible' }, filters: { search: 'Actual claim original' }, kind: 'conflicts' })
  ).toMatchObject({
    ok: true,
    data: {
      state: 'complete',
      items: { items: [expect.objectContaining({ type: 'conflicts', id: prepared.conflictId, humanConclusion: 'deferred' })] }
    }
  })
  expect(active.prepare('SELECT total_changes() n').get()).toEqual(before)
  expect(foreign.prepare('SELECT total_changes() n').get()).toEqual(foreignBefore)
  expect(hash(join(foreignDir, 'jiwei.db'))).toBe(bytes)
  expect(env.connection).toBe(active)
}, 30000)
it('removes foreign claim bodies and histories after a real source authority revocation', async () => {
  const prepared = await seedClaims()
  foreign.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
  const result = await api.readClaimReview({ vaultId: 'vault', messageId: prepared.answerId })
  expect(result).toMatchObject({ ok: true, data: { state: 'unavailable', answer: null, claims: [], evidenceOptions: [] } })
  expect(JSON.stringify(result)).not.toContain('Recorded response time.')
  expect(
    await api.readClaimReviewHistory({ vaultId: 'vault', messageId: prepared.answerId, subject: { kind: 'claim', id: prepared.subjectId } })
  ).toMatchObject({ ok: false, error: { code: 'RESTRICTED' } })
}, 30000)
it('keeps each registered claim cursor bound to its actual channel, operation, selector and current parent state', async () => {
  const prepared = await seedClaims(),
    result = await api.readClaimReview({ vaultId: 'vault', messageId: prepared.answerId, pageSize: 1 })
  if (!result.ok || !result.data.pages.claims.nextCursor) throw new Error('Expected claim continuation')
  const cursor = result.data.pages.claims.nextCursor
  for (const field of ['conflictsCursor', 'evidenceCursor', 'answerCursor'])
    expect(await api.readClaimReview({ vaultId: 'vault', messageId: prepared.answerId, pageSize: 1, [field]: cursor })).toMatchObject({
      ok: false,
      error: { code: 'STALE_INPUT' }
    })
  expect(await api.readClaimReview({ vaultId: 'vault', messageId: uuidv7(), pageSize: 1, claimsCursor: cursor })).toMatchObject({
    ok: false,
    error: { code: 'STALE_INPUT' }
  })
  expect(
    await api.readClaimReviewHistory({
      vaultId: 'vault',
      messageId: prepared.answerId,
      subject: { kind: 'claim', id: prepared.subjectId },
      pageSize: 1,
      cursor
    })
  ).toMatchObject({ ok: false, error: { code: 'STALE_INPUT' } })
  foreign.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
  const denied = await api.readClaimReview({ vaultId: 'vault', messageId: prepared.answerId, pageSize: 1, claimsCursor: cursor })
  expect(denied).toMatchObject({ ok: false, error: { code: 'STALE_INPUT' } })
  expect(JSON.stringify(denied)).not.toContain('Recorded response time.')
}, 30000)
it('pages actual foreign human history and rejects borrowing that cursor for another claim or model work', async () => {
  const prepared = await seedClaims(2),
    input = { vaultId: 'vault', messageId: prepared.answerId, subject: { kind: 'claim' as const, id: prepared.subjectId }, pageSize: 1 },
    first = await api.readClaimReviewHistory(input)
  expect(first).toMatchObject({
    ok: true,
    data: { events: [{ version: 2, event: { note: 'Actual later human rationale 1.' } }], page: { nextCursor: expect.any(String) } }
  })
  if (!first.ok || !first.data.page.nextCursor) throw new Error('Expected human history continuation')
  const cursor = first.data.page.nextCursor
  expect(await api.readClaimReviewHistory({ ...input, cursor })).toMatchObject({
    ok: true,
    data: { events: [{ version: 1, event: { note: 'Actual independent human review rationale.' } }], page: { nextCursor: null } }
  })
  expect(await api.readClaimReviewHistory({ ...input, subject: { kind: 'claim', id: prepared.secondId }, cursor })).toMatchObject({
    ok: false,
    error: { code: 'STALE_INPUT' }
  })
  expect(
    await api.readClaimModelJobs({ vaultId: 'vault', messageId: prepared.answerId, claimId: prepared.subjectId, pageSize: 1, cursor })
  ).toMatchObject({ ok: false, error: { code: 'STALE_INPUT' } })
}, 30000)
it('rejects registered claim content revoked between the actual sample and verification children', async () => {
  const prepared = await seedClaims()
  const result = await reader.afterSample(
    'vault',
    () => api.readClaimReview({ vaultId: 'vault', messageId: prepared.answerId }),
    () => foreign.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
  )
  expect(result).toMatchObject({ ok: false, error: { code: 'STALE_INPUT' } })
}, 30000)
