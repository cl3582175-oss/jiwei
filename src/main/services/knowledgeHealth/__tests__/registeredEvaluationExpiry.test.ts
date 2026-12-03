import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { realpathSync, statSync, openSync } from 'fs'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
const f = vi.hoisted(() => ({
  dir: '',
  worker: '',
  clock: 0,
  connection: null as Database.Database | null,
  live: new Set<import('node:child_process').ChildProcess>()
}))
vi.mock('fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  return { ...fs, realpathSync: vi.fn(fs.realpathSync), statSync: vi.fn(fs.statSync), openSync: vi.fn(fs.openSync) }
})
vi.mock('../../../db', async (original) => ({
  ...(await original<object>()),
  getSqlite: () => f.connection,
  getDb: () => drizzle(f.connection!),
  onDatabaseClosing: () => () => {}
}))
vi.mock('electron', async () => {
  const { fork } = await import('node:child_process')
  return {
    app: {
      getPath: () => f.dir,
      getAppPath: () => process.cwd(),
      getVersion: () => '0.14.22',
      getLocale: () => 'en',
      isPackaged: false,
      on() {},
      once() {}
    },
    BrowserWindow: { getAllWindows: () => [] },
    ipcMain: { on() {}, handle() {} },
    utilityProcess: {
      fork: () => {
        const child = fork(f.worker, [], {
          env: { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules'), JIWEI_READ_FIXTURE_CLOCK: String(f.clock) },
          stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
          serialization: 'advanced'
        })
        f.live.add(child)
        child.once('exit', () => f.live.delete(child))
        child.stderr?.on('data', (data) => process.stderr.write(data))
        return {
          postMessage: (value: import('node:child_process').Serializable) => child.send(value),
          kill: () => child.kill('SIGKILL'),
          on: child.on.bind(child)
        }
      }
    }
  }
})
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { registerPayloadFunctions, payloadHash } from '../../../db/derivedPayloads'
import { evaluationDetail } from '../evaluationService'
import { answerEvidence } from '../evidenceService'
import { readEvaluationBreakdown, readEvaluationCost } from '../evaluationService'
import { listEvaluationDefinitions } from '../evaluationService'
import { userId } from '../../device'
// Replay an existing actual completed evaluation, including one retained by the
// opt-in issue-resolution integration. This test never generates or scores cells,
// changes its source registry, or creates an application build receipt.
const sourcePath = process.env.JIWEI_REGISTERED_EVALUATION_FIXTURE_DB ?? '',
  vaultId = process.env.JIWEI_REGISTERED_EVALUATION_FIXTURE_VAULT_ID ?? '',
  evalRunId = process.env.JIWEI_REGISTERED_EVALUATION_FIXTURE_RUN_ID ?? ''
let source: Database.Database, current: Database.Database, expiry: { lo: number; hi: number }, before: string
describe.skipIf(!sourcePath || !vaultId || !evalRunId)('retained actual registered evaluation expiry', () => {
  beforeAll(async () => {
    f.dir = mkdtempSync(join(tmpdir(), 'jiwei-expiry-probe-'))
    mkdirSync(join(f.dir, 'current'))
    source = openKnowledgeConnection(sourcePath, { readonly: true })
    source.pragma('query_only=ON')
    const actor = (
      source
        .prepare('SELECT p.confirmation_actor actor FROM eval_runs r JOIN eval_plans p ON p.id=r.eval_plan_id WHERE r.id=?')
        .get(evalRunId) as { actor: string }
    ).actor
    expiry = source
      .prepare('SELECT min(expires_at) lo,max(expires_at) hi FROM eval_scoring_attempts WHERE owner_run_id=?')
      .get(evalRunId) as typeof expiry
    expect(Number.isSafeInteger(expiry.lo) && expiry.lo > 0).toBe(true)
    expect(Number.isSafeInteger(expiry.hi) && expiry.hi >= expiry.lo).toBe(true)
    f.clock = expiry.lo - 1
    current = openKnowledgeConnection(join(f.dir, 'current/jiwei.db'))
    current.loadExtension(getLoadablePath())
    registerPayloadFunctions(current)
    current.pragma('foreign_keys=ON')
    migrate(drizzle(current), { migrationsFolder: 'resources/migrations' })
    current.prepare("INSERT INTO meta(key,value) VALUES('user_id',?)").run(actor)
    f.connection = current
    expect(userId()).toBe(actor)
    writeFileSync(
      join(f.dir, 'jiwei-config.json'),
      JSON.stringify({
        dataDir: join(f.dir, 'current'),
        vaults: [
          { id: 'current', name: 'Current', path: join(f.dir, 'current') },
          { id: vaultId, name: 'Actual retained completed fixture', path: dirname(sourcePath) }
        ]
      })
    )
    const { build } = await import('esbuild')
    await build({
      entryPoints: ['src/main/services/knowledgeHealth/vaultReadCore.ts'],
      outfile: join(f.dir, 'core.cjs'),
      bundle: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      alias: { '@shared': join(process.cwd(), 'src/shared') },
      logLevel: 'silent'
    })
    f.worker = join(f.dir, 'worker.cjs')
    writeFileSync(
      f.worker,
      `Date.now=()=>Number(process.env.JIWEI_READ_FIXTURE_CLOCK);const {readRegisteredVaultAsync}=require('./core.cjs');process.once('message',async req=>{const result=await readRegisteredVaultAsync(req);process.once('message',ack=>{if(ack.close)process.exit(0)});process.send(result)})`
    )
    before = payloadHash(readFileSync(sourcePath))
    vi.spyOn(Date, 'now').mockImplementation(() => f.clock)
  })
  afterAll(async () => {
    await vi.waitFor(() => expect(f.live.size).toBe(0))
    vi.restoreAllMocks()
    source?.close()
    current?.close()
    f.connection = null
    rmSync(f.dir, { recursive: true, force: true })
  })
  it('keeps actual registered evaluation filesystem observations inside children across all four public read APIs', async () => {
    f.clock = expiry.lo - 1
    const reads = [
        () => evaluationDetail({ vaultId, evalRunId, pageSize: 1 }),
        () => readEvaluationBreakdown({ vaultId, evalRunId }),
        () => readEvaluationCost({ vaultId, evalRunId }),
        () => listEvaluationDefinitions({ vaultId, pageSize: 1 })
      ],
      currentBefore = current.prepare('SELECT total_changes() n').get()
    for (const read of reads) {
      for (const inspect of [realpathSync, statSync, openSync]) vi.mocked(inspect).mockClear()
      const result = await read()
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true })
      for (const inspect of [realpathSync, statSync, openSync])
        expect(vi.mocked(inspect).mock.calls.filter(([path]) => String(path).startsWith(dirname(sourcePath)))).toEqual([])
    }
    expect(payloadHash(readFileSync(sourcePath))).toBe(before)
    expect(source.prepare('SELECT total_changes() n').get()).toEqual({ n: 0 })
    expect(current.prepare('SELECT total_changes() n').get()).toEqual(currentBefore)
  }, 30000)
  it('rejects a real completed evaluation cursor after only scoring expiry changes the filtered view', async () => {
    const input = { vaultId, evalRunId, status: 'complete' as const, pageSize: 1 },
      currentBefore = current.prepare('SELECT total_changes() n').get(),
      first = await evaluationDetail(input)
    expect(first, JSON.stringify(first)).toMatchObject({
      ok: true,
      data: { cells: { nextCursor: expect.any(String), total: { state: 'known', value: expect.any(Number) } } }
    })
    if (!first.ok || !first.data.cells.nextCursor) throw new Error('Expected actual complete-cell continuation')
    expect(first.data.cells.total.value).toBeGreaterThan(1)
    const unchanged = await evaluationDetail({ ...input, cursor: first.data.cells.nextCursor })
    expect(unchanged, JSON.stringify(unchanged)).toMatchObject({
      ok: true,
      data: { cells: { items: [expect.any(Object)], total: first.data.cells.total } }
    })
    if (unchanged.ok) expect(unchanged.data.cells.items).not.toEqual(first.data.cells.items)
    f.clock = expiry.hi + 1
    const next = await evaluationDetail({ ...input, cursor: first.data.cells.nextCursor })
    expect(next, JSON.stringify(next)).toMatchObject({ ok: false, error: { code: 'STALE_INPUT' } })
    expect(payloadHash(readFileSync(sourcePath))).toBe(before)
    expect(source.prepare('SELECT total_changes() n').get()).toEqual({ n: 0 })
    expect(current.prepare('SELECT total_changes() n').get()).toEqual(currentBefore)
  }, 30000)
  it('denies the actual terminal evaluation answer through the foreign ordinary-answer API while retaining its real ordinary owner', async () => {
    f.clock = expiry.lo - 1
    const evaluation = source
        .prepare(
          `SELECT e.message_id id,r.status runStatus,e.status executionStatus FROM eval_execution_attempts e
          JOIN eval_runs r ON r.id=e.run_id WHERE e.run_id=? AND e.message_id IS NOT NULL
          AND r.result_kind='normal_chain_answer' LIMIT 1`
        )
        .get(evalRunId) as { id: string; runStatus: string; executionStatus: string },
      ordinary = source
        .prepare(
          `SELECT m.id,m.conversation_id conversationId,m.content FROM messages m WHERE m.role='assistant'
          AND NOT EXISTS(SELECT 1 FROM eval_execution_attempts e WHERE e.message_id=m.id)
          AND NOT EXISTS(SELECT 1 FROM eval_runs r WHERE r.active_message_id=m.id) ORDER BY m.created_at DESC LIMIT 1`
        )
        .get() as { id: string; conversationId: string; content: string },
      currentBefore = current.prepare('SELECT total_changes() n').get()
    expect(evaluation).toMatchObject({ id: expect.any(String), runStatus: 'complete', executionStatus: 'complete' })
    expect(ordinary).toMatchObject({ id: expect.any(String), conversationId: expect.any(String), content: expect.any(String) })
    const denied = await answerEvidence({ vaultId, messageId: evaluation.id })
    expect(denied, JSON.stringify(denied)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
    const readable = await answerEvidence({ vaultId, messageId: ordinary.id })
    expect(readable, JSON.stringify(readable)).toMatchObject({
      ok: true,
      data: { messageId: ordinary.id, conversationId: ordinary.conversationId, answer: ordinary.content }
    })
    expect(payloadHash(readFileSync(sourcePath))).toBe(before)
    expect(source.prepare('SELECT total_changes() n').get()).toEqual({ n: 0 })
    expect(current.prepare('SELECT total_changes() n').get()).toEqual(currentBefore)
  }, 30000)
})
