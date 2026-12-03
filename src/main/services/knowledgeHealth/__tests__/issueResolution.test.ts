import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { v7 as uuidv7 } from 'uuid'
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
import { recordAnswerFeedback } from '../feedback'
import * as operations from '../evidenceService'
import { createRequestReadSession } from '../../ai/requestReadSession'
import { beginChatTrace, readChatTrace } from '../traces'
import { chatStorage } from '../../ai/chatStorage'
import { payloadHash } from '../../../db/derivedPayloads'
import { prepareIssueResolutionProof } from '../issueResolutionProof'
import { userId } from '../../device'

const vaultId = 'issue-resolution',
  api = operations as unknown as Record<string, (input: unknown) => Promise<unknown>>
let db: Database.Database, feedbackId: string, issueId: string
const input = () => ({ vaultId, messageId: 'answer', feedbackId })
beforeEach(() => {
  env.dir = mkdtempSync(join(tmpdir(), 'jiwei-issue-resolution-'))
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
  db.exec(`INSERT INTO conversations(id,incognito,created_at,updated_at) VALUES('chat',0,1,1);
    INSERT INTO messages(id,conversation_id,role,content,status,created_at,updated_at) VALUES('question','chat','user','Actual original question','done',1,1);
    INSERT INTO messages(id,conversation_id,role,content,context,status,created_at,updated_at) VALUES('answer','chat','assistant','Original answer','{"userMessageId":"question"}','done',2,2);`)
  const receipt = recordAnswerFeedback(db, vaultId, {
    vaultId,
    messageId: 'answer',
    type: 'incomplete_answer',
    note: 'Actual feedback',
    evidenceRefs: []
  }).value
  feedbackId = receipt.feedbackId
  issueId = receipt.issueId!
})
afterEach(() => {
  db.close()
  env.connection = null
  rmSync(env.dir, { recursive: true, force: true })
})

it('keeps a real feedback issue open when its original retained question owner is missing', async () => {
  const before = db.prepare('SELECT resolution,version FROM health_issues WHERE id=?').get(issueId)
  expect(await api.readIssueResolution?.(input())).toMatchObject({
    ok: true,
    data: { state: 'blocked', reasonCodes: ['ORIGINAL_QUESTION_TRACE_UNAVAILABLE'] }
  })
  expect(db.prepare('SELECT resolution,version FROM health_issues WHERE id=?').get(issueId)).toEqual(before)
})

it('cannot close real feedback using user comparisons without the original, frozen results and ordinary chat', async () => {
  expect(
    await api.previewIssueResolution?.({
      ...input(),
      evalRunId: uuidv7(),
      caseId: uuidv7(),
      verificationRunId: uuidv7(),
      expectedIssueVersion: 0,
      humanReview: { originalsCompared: true, newAnswerCompared: true, note: 'Engineering workflow fixture, not actual human acceptance.' }
    })
  ).toMatchObject({ ok: true, data: { state: 'blocked', reasonCodes: ['ORIGINAL_QUESTION_TRACE_UNAVAILABLE'] } })
  expect(db.prepare('SELECT resolution,version FROM health_issues WHERE id=?').get(issueId)).toEqual({ resolution: 'open', version: 0 })
})

it('does not allow foreign-vault closure or revive a deleted message owner', async () => {
  expect(await api.readIssueResolution?.({ ...input(), vaultId: 'foreign' })).toMatchObject({ ok: false, error: { code: 'WRONG_VAULT' } })
  db.exec("UPDATE conversations SET deleted_at=3 WHERE id='chat'")
  expect(await api.readIssueResolution?.(input())).toMatchObject({ ok: false, error: { code: 'RESTRICTED' } })
})

async function originalTrace(change: 'none' | 'ref' | 'question' | 'previous' = 'none') {
  const userId = uuidv7(),
    previousId = uuidv7()
  db.prepare(
    "INSERT INTO messages(id,conversation_id,role,content,status,created_at,updated_at) VALUES(?,'chat','user','Actual original question','done',3,3)"
  ).run(userId)
  db.prepare(
    "INSERT INTO messages(id,conversation_id,role,content,status,created_at,updated_at) VALUES(?,'chat','user','Actual preceding question','done',1,1)"
  ).run(previousId)
  db.prepare("UPDATE messages SET status='streaming',context=? WHERE id='answer'").run(JSON.stringify({ userMessageId: userId }))
  const stop = chatStorage(db).beginOutput('answer', new AbortController())
  const session = createRequestReadSession(
    { connection: db, vaultId },
    {
      requestedHardScope: [],
      currentSupplements: [],
      conversationId: 'chat',
      purpose: 'semantic_judgment',
      sink: { type: 'local' },
      queryEmbeddingSink: null,
      constraints: []
    },
    {
      query: {
        text: 'Actual original question',
        ref: change === 'ref' ? uuidv7() : userId,
        previous: { ref: previousId, text: 'Actual preceding question' }
      }
    }
  )
  try {
    const trace = beginChatTrace(session, 'answer', payloadHash('real-original-owner-engineering-test'), () => []).finish('done')
    expect(readChatTrace(db, vaultId, trace.runId)).toMatchObject({ state: 'available', retention: 'persistent' })
    db.prepare("UPDATE messages SET status='done',context=? WHERE id='answer'").run(
      JSON.stringify({ userMessageId: userId, previousUserMessageId: previousId, knowledgeTrace: { runId: trace.runId } })
    )
    if (change === 'question') db.prepare('UPDATE messages SET content=? WHERE id=?').run('A later replacement question', userId)
    if (change === 'previous') db.prepare('UPDATE messages SET content=? WHERE id=?').run('A different preceding question', previousId)
    const report = recordAnswerFeedback(db, vaultId, {
      vaultId,
      messageId: 'answer',
      type: 'incomplete_answer',
      note: 'Original-owner protocol fixture only.',
      evidenceRefs: []
    }).value
    feedbackId = report.feedbackId
    issueId = report.issueId!
    return trace.runId
  } finally {
    stop()
    session.release()
  }
}

it('reads the actual original question and preceding question from their retained production owners without a model call', async () => {
  const runId = await originalTrace()
  expect(await api.readIssueResolution(input())).toMatchObject({
    ok: true,
    data: {
      state: 'blocked',
      reasonCodes: ['SELECT_FROZEN_ANSWER_EVALUATION'],
      original: { runId, question: 'Actual original question', previousQuestion: 'Actual preceding question' }
    }
  })
  expect(db.prepare('SELECT resolution,version FROM health_issues WHERE id=?').get(issueId)).toEqual({ resolution: 'open', version: 0 })
})
it.each(['ref', 'question', 'previous'] as const)('rejects an original trace when its actual %s identity differs', async (change) => {
  await originalTrace(change)
  expect(await api.readIssueResolution(input())).toMatchObject({
    ok: true,
    data: { state: 'blocked', reasonCodes: ['ORIGINAL_QUESTION_OWNER_MISMATCH'], original: null }
  })
  expect(db.prepare('SELECT resolution,version FROM health_issues WHERE id=?').get(issueId)).toEqual({ resolution: 'open', version: 0 })
})
it('rejects a preceding-question mutation at the synchronous publication check after an asynchronous proof read', async () => {
  const runId = await originalTrace(),
    trace = readChatTrace(db, vaultId, runId)
  if (trace.state !== 'available') throw new Error('Expected retained trace fixture')
  const prepared = await prepareIssueResolutionProof({ connection: db, vaultId }, userId(), input())
  expect(prepared.view.reasonCodes).toEqual(['SELECT_FROZEN_ANSWER_EVALUATION'])
  db.prepare('UPDATE messages SET content=? WHERE id=?').run('Later preceding question', trace.payload.queryInput!.previous!.ref)
  expect(() => prepared.assertCurrent()).toThrow('STALE_INPUT')
})
