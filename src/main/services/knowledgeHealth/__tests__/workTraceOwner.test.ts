import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'

const fixture = vi.hoisted(() => ({ dir: '' }))
vi.mock('electron', () => ({
  app: {
    getPath: () => fixture.dir,
    getAppPath: () => process.cwd(),
    getVersion: () => '0.14.22',
    getLocale: () => 'en-US',
    isPackaged: false,
    on() {},
    once() {}
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} },
  dialog: {}
}))
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
import { closeDatabase, getSqlite, openDatabase } from '../../../db'
import { startJobs, stopJobsAndWait, registerJobKind, enqueue } from '../../jobs'
import { createRequestReadSession } from '../../ai/requestReadSession'
import { beginWorkTrace, readChatTrace, pinChatTrace } from '../traces'
import { payloadHash, payloadScopeKey, putDerivedPayload } from '../../../db/derivedPayloads'
import { ChatTraceReader } from '../traceReadModel'
import { emit } from '../../../events'

fixture.dir = mkdtempSync(join(tmpdir(), 'jiwei-work-trace-owner-'))
const vaultId = 'work-trace-vault',
  vault = join(fixture.dir, 'vault'),
  actor = 'actual-reviewer',
  query = 'Actual confirmed reexecution query',
  root = { vaultId, entityType: 'source' as const, entityId: 'source' }
beforeEach(async () => {
  await stopJobsAndWait()
  closeDatabase()
  rmSync(vault, { recursive: true, force: true })
  mkdirSync(vault)
  writeFileSync(
    join(fixture.dir, 'jiwei-config.json'),
    JSON.stringify({ dataDir: vault, vaults: [{ id: vaultId, name: 'Fixture', path: vault }] })
  )
  await openDatabase()
  const db = getSqlite()
  db.prepare(
    "INSERT INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES('source','Actual source','file','library',1,1,1)"
  ).run()
  db.prepare(
    "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES('segment','source',0,'paragraph','{}',?,?,1,1)"
  ).run('Actual source body', payloadHash('Actual source body'))
})
afterEach(async () => {
  await stopJobsAndWait()
  vi.restoreAllMocks()
})
afterAll(() => {
  closeDatabase()
  rmSync(fixture.dir, { recursive: true, force: true })
})

async function capture(options: { wrongActor?: boolean; copiedLease?: boolean; afterStart?: () => void } = {}) {
  registerJobKind('knowledge.reexecute', {
    executionOwner: true,
    title: () => 'Actual work trace',
    maxAttempts: 1,
    run: async (_payload, ctx) => {
      const session = createRequestReadSession(
        { connection: getSqlite(), vaultId },
        {
          requestedHardScope: [root],
          currentSupplements: [root],
          conversationId: null,
          purpose: 'semantic_judgment',
          sink: { type: 'local' },
          queryEmbeddingSink: null,
          constraints: []
        }
      )
      try {
        const owner = beginWorkTrace(
          session,
          {
            executionLease: options.copiedLease ? { ...ctx.executionLease! } : ctx.executionLease!,
            actor: options.wrongActor ? 'another-reviewer' : actor,
            parentRunId: null,
            query
          },
          payloadHash('actual-config'),
          () => [root]
        )
        options.afterStart?.()
        return owner.finish('done')
      } finally {
        session.release()
      }
    }
  })
  const db = getSqlite(),
    previewId = uuidv7(),
    scope = { ownerType: 'artifact' as const, ownerId: `change_preview:${previewId}` as const, lifecycle: 'work-preview' },
    encoded = Buffer.from(JSON.stringify({ query })),
    contentHash = payloadHash(encoded),
    payloadId = putDerivedPayload(db, scope, encoded),
    now = Date.now()
  db.prepare(
    `INSERT INTO change_previews(id,payload_scope_key,action,content_hash,permission_hash,config_hash,impact_payload_id,expires_at,availability,created_at,consumed_at)
    VALUES(?,?,'reexecute',?,?,?,?,?,'available',?,?)`
  ).run(previewId, payloadScopeKey(scope), contentHash, contentHash, contentHash, payloadId, now + 600000, now, now)
  const jobId = enqueue('knowledge.reexecute', { previewId, actor, vaultId })
  db.prepare(
    "INSERT INTO governance_actions(record_type,id,preview_id,actor,idempotency_key,job_id,request_hash,receipt,created_at) VALUES('work_confirmation',?,?,?,?,?,?,?,?)"
  ).run(
    uuidv7(),
    previewId,
    actor,
    uuidv7(),
    jobId,
    contentHash,
    JSON.stringify({ vaultId, jobId, status: 'queued', actualTargets: [root], unprocessed: [] }),
    now
  )
  startJobs()
  await vi.waitFor(() => expect(db.prepare('SELECT status FROM jobs WHERE id=?').get(jobId)).toEqual({ status: 'done' }), {
    timeout: 5000,
    interval: 10
  })
  return JSON.parse((db.prepare('SELECT result FROM jobs WHERE id=?').get(jobId) as { result: string }).result) as {
    runId: string
    retentionState: string
  }
}

it('retains a real queued work trace with no fabricated chat or message and reads its actual intent', async () => {
  const finish = await capture(),
    db = getSqlite()
  expect(finish.retentionState).toBe('available')
  expect(db.prepare('SELECT conversation_id,message_id,parent_run_id,intent FROM rag_runs WHERE id=?').get(finish.runId)).toEqual({
    conversation_id: null,
    message_id: null,
    parent_run_id: null,
    intent: 'reexecute'
  })
  expect(db.prepare('SELECT count(*) n FROM conversations').get()).toEqual({ n: 0 })
  expect(db.prepare('SELECT count(*) n FROM messages').get()).toEqual({ n: 0 })
  expect(readChatTrace(db, vaultId, finish.runId)).toMatchObject({
    state: 'available',
    query,
    payload: { requestedScope: { hardScope: [root], conversationId: null, projectId: null } }
  })
  expect(new ChatTraceReader(db, vaultId).detail({ vaultId, runId: finish.runId })).toMatchObject({
    state: 'available',
    run: { messageId: null, parentRunId: null, intent: 'reexecute' }
  })
  expect(new ChatTraceReader(db, vaultId).list({ scope: { type: 'current' }, filters: {}, pageSize: 50 }).items).toHaveLength(1)
})

it.each([{ wrongActor: true }, { copiedLease: true }])(
  'does not retain text for a borrowed actor or structural execution-lease copy: %j',
  async (options) => {
    const finish = await capture(options)
    expect(finish.retentionState).toBe('not_collected')
    expect(getSqlite().prepare('SELECT count(*) n FROM rag_runs').get()).toEqual({ n: 0 })
  }
)

it('reuses source revocation and pin cleanup for work-owned query and trace bytes', async () => {
  const finish = await capture(),
    db = getSqlite()
  pinChatTrace(db, vaultId, finish.runId, true)
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
  expect(readChatTrace(db, vaultId, finish.runId).state).toBe('restricted')
  emit('sources:changed', undefined)
  expect(db.prepare('SELECT query_payload_id,trace_payload_id,availability,pinned FROM rag_runs WHERE id=?').get(finish.runId)).toEqual({
    query_payload_id: null,
    trace_payload_id: null,
    availability: 'restricted',
    pinned: 0
  })
  db.prepare("UPDATE sources SET ai_excluded=0 WHERE id='source'").run()
  expect(readChatTrace(db, vaultId, finish.runId).state).toBe('restricted')
})
