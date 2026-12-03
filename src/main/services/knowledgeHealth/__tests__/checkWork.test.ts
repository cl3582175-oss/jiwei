import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'

const fixture = vi.hoisted(() => ({ directory: '', sends: 0 }))
vi.mock('electron', () => ({
  app: {
    getPath: () => fixture.directory,
    getAppPath: () => process.cwd(),
    getVersion: () => 'fixture',
    getLocale: () => 'en',
    isPackaged: false,
    once() {},
    on() {}
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} },
  dialog: {},
  net: {
    fetch() {
      fixture.sends++
      throw new Error('NO_NETWORK_AUTHORIZED')
    }
  }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
import { openDatabase, closeDatabase, getSqlite } from '../../../db'
import { startJobs, stopJobsAndWait } from '../../jobs'
import { registerHealthCheckJob, taskAction, HEALTH_CHECK_KIND } from '../checks'
import { previewWork, confirmWork, workStatus } from '../evaluationService'
import { listSources } from '../summary'
import { publishSelectedFixture } from '../../ai/__tests__/selectedRetrievalFixture'
import { payloadHash } from '../../../db/derivedPayloads'

fixture.directory = mkdtempSync(join(tmpdir(), 'jiwei-check-work-'))
const vaultId = 'check-work-vault',
  vault = join(fixture.directory, 'data'),
  ref = { vaultId, entityType: 'source' as const, entityId: 'source' },
  request = { type: 'check_ai' as const, selection: { type: 'ids' as const, refs: [ref, ref] }, detectorSet: ['processing' as const] }
beforeEach(async () => {
  await stopJobsAndWait()
  closeDatabase()
  rmSync(vault, { recursive: true, force: true })
  mkdirSync(vault)
  writeFileSync(
    join(fixture.directory, 'jiwei-config.json'),
    JSON.stringify({ dataDir: vault, vaults: [{ id: vaultId, name: 'Fixture', path: vault }] })
  )
  await openDatabase()
  fixture.sends = 0
  getSqlite().exec(
    "INSERT INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES('source','Actual metadata source','document','library',1,1,1); INSERT INTO processing_stage_events(id,root_type,root_id,job_id,attempt,stage,status,started_at,ended_at,count,reason_code,created_at) VALUES('failure','source','source','old-job',1,'parse','failed',1,2,NULL,'PROCESSING_FAILED',2)"
  )
  registerHealthCheckJob()
})
afterEach(async () => {
  await stopJobsAndWait()
  vi.restoreAllMocks()
})
afterAll(() => {
  closeDatabase()
  rmSync(fixture.directory, { recursive: true, force: true })
})

it('routes a legal check_ai through real preview, immutable confirmation, health-check queue and public status without model sends', async () => {
  const preview = await previewWork(request)
  expect(preview).toMatchObject({
    ok: true,
    data: {
      work: { type: 'check_ai' },
      actualTargets: [ref],
      baseManifestId: null,
      cost: { state: 'known', value: 0 },
      budget: { maxModelCalls: 0, maxCost: 0 },
      budgetState: 'within'
    }
  })
  if (!preview.ok) throw new Error(preview.error.code)
  expect(getSqlite().prepare('SELECT count(*) n FROM jobs').get()).toEqual({ n: 0 })
  expect(getSqlite().prepare('SELECT count(*) n FROM health_checks').get()).toEqual({ n: 0 })
  const input = { previewToken: preview.data.previewToken, idempotencyKey: uuidv7() },
    first = await confirmWork(input)
  expect(first).toMatchObject({ ok: true, data: { vaultId, status: 'queued', actualTargets: [ref] } })
  if (!first.ok) throw new Error(first.error.code)
  expect(await confirmWork(input)).toEqual(first)
  expect(getSqlite().prepare('SELECT kind FROM jobs WHERE id=?').get(first.data.jobId)).toEqual({ kind: HEALTH_CHECK_KIND })
  expect(getSqlite().prepare('SELECT count(*) n FROM knowledge_work_confirmations').get()).toEqual({ n: 1 })
  expect(await workStatus({ vaultId, jobId: first.data.jobId })).toMatchObject({
    ok: true,
    data: { status: 'queued', runId: null, parentRunId: null }
  })
  startJobs()
  await vi.waitFor(
    () => expect(getSqlite().prepare('SELECT status FROM jobs WHERE id=?').get(first.data.jobId)).toEqual({ status: 'done' }),
    { timeout: 5000 }
  )
  const beforePoll = getSqlite().prepare('SELECT total_changes() n').get()
  expect(await workStatus({ vaultId, jobId: first.data.jobId })).toMatchObject({
    ok: true,
    data: { status: 'complete', runId: null, parentRunId: null, reasonCodes: [] }
  })
  expect(getSqlite().prepare('SELECT total_changes() n').get()).toEqual(beforePoll)
  expect(getSqlite().prepare("SELECT reason_code,detector_origin FROM health_issues WHERE root_id='source'").all()).toEqual([
    { reason_code: 'PROCESSING_FAILED', detector_origin: 'detector' }
  ])
  expect(fixture.sends).toBe(0)
})

it('returns capability and budget uncertainty for missing AI detectors and never confirms a substitute local job', async () => {
  const preview = await previewWork({ ...request, detectorSet: ['quality'] })
  expect(preview).toMatchObject({
    ok: true,
    data: {
      budgetState: 'unknown',
      cost: { state: 'unknown' },
      requiredCapabilities: expect.arrayContaining([expect.objectContaining({ state: 'missing' })])
    }
  })
  if (!preview.ok) throw new Error(preview.error.code)
  expect(await confirmWork({ previewToken: preview.data.previewToken, idempotencyKey: uuidv7() })).toMatchObject({
    ok: false,
    error: { code: 'BUDGET_UNVERIFIABLE' }
  })
  expect(getSqlite().prepare('SELECT count(*) n FROM jobs').get()).toEqual({ n: 0 })
  expect(fixture.sends).toBe(0)
})

it('retains the existing task-action cancellation/retry policy for the same confirmed health-check job', async () => {
  startJobs()
  const preview = await previewWork(request)
  if (!preview.ok) throw new Error(preview.error.code)
  const confirmed = await confirmWork({ previewToken: preview.data.previewToken, idempotencyKey: uuidv7() })
  if (!confirmed.ok) throw new Error(confirmed.error.code)
  const jobId = confirmed.data.jobId
  expect(await taskAction({ vaultId, jobId, action: 'pause' })).toMatchObject({ ok: false, error: { code: 'TASK_NOT_PAUSABLE' } })
  expect(await taskAction({ vaultId, jobId, action: 'cancel' })).toMatchObject({ ok: true, data: { status: 'canceled' } })
  expect(await workStatus({ vaultId, jobId })).toMatchObject({ ok: true, data: { status: 'canceled' } })
  expect(await taskAction({ vaultId, jobId, action: 'retry' })).toMatchObject({ ok: true, data: { status: 'queued' } })
  expect(getSqlite().prepare('SELECT count(*) n FROM jobs').get()).toEqual({ n: 1 })
})

it('rejects changed source epochs and stale filter selections before consuming a token or creating a job', async () => {
  const listing = await listSources({ scope: { type: 'current' }, filters: {}, pageSize: 1 })
  if (!listing.ok || !listing.data.filterSnapshotId) throw new Error('REAL_FILTER_SNAPSHOT_REQUIRED')
  const selected = await previewWork({ ...request, selection: { type: 'filter', filterSnapshotId: listing.data.filterSnapshotId } }),
    direct = await previewWork(request)
  if (!selected.ok || !direct.ok) throw new Error('REAL_CHECK_PREVIEW_REQUIRED')
  getSqlite().prepare("UPDATE sources SET title='changed input' WHERE id='source'").run()
  expect(await confirmWork({ previewToken: direct.data.previewToken, idempotencyKey: uuidv7() })).toMatchObject({
    ok: false,
    error: { code: 'STALE_PREVIEW' }
  })
  expect(await confirmWork({ previewToken: selected.data.previewToken, idempotencyKey: uuidv7() })).toMatchObject({
    ok: false,
    error: { code: 'STALE_INPUT' }
  })
  expect(getSqlite().prepare('SELECT count(*) n FROM jobs').get()).toEqual({ n: 0 })
  expect(getSqlite().prepare('SELECT count(*) n FROM change_previews WHERE consumed_at IS NOT NULL').get()).toEqual({ n: 0 })
})

it('reauthorizes private withdrawal before confirm and actual queue execution without writing check facts', async () => {
  const first = await previewWork(request)
  if (!first.ok) throw new Error(first.error.code)
  getSqlite().prepare("UPDATE sources SET space='attachment' WHERE id='source'").run()
  expect(await confirmWork({ previewToken: first.data.previewToken, idempotencyKey: uuidv7() })).toMatchObject({
    ok: false,
    error: { code: 'RESTRICTED' }
  })
  getSqlite().prepare("UPDATE sources SET space='library' WHERE id='source'").run()
  const preview = await previewWork(request)
  if (!preview.ok) throw new Error(preview.error.code)
  const queued = await confirmWork({ previewToken: preview.data.previewToken, idempotencyKey: uuidv7() })
  if (!queued.ok) throw new Error(queued.error.code)
  getSqlite().prepare("UPDATE sources SET space='attachment' WHERE id='source'").run()
  startJobs()
  await vi.waitFor(() =>
    expect(getSqlite().prepare('SELECT status FROM jobs WHERE id=?').get(queued.data.jobId)).toEqual({ status: 'failed' })
  )
  expect(await workStatus({ vaultId, jobId: queued.data.jobId })).toMatchObject({ ok: false, error: { code: 'RESTRICTED' } })
  expect(getSqlite().prepare('SELECT count(*) n FROM health_checks').get()).toEqual({ n: 0 })
  expect(fixture.sends).toBe(0)
})

it('does not trust a cosmetic done status or arbitrary jobs.result as a completed check receipt', async () => {
  const preview = await previewWork(request)
  if (!preview.ok) throw new Error(preview.error.code)
  const queued = await confirmWork({ previewToken: preview.data.previewToken, idempotencyKey: uuidv7() })
  if (!queued.ok) throw new Error(queued.error.code)
  getSqlite()
    .prepare("UPDATE jobs SET status='done',result=? WHERE id=?")
    .run(JSON.stringify({ status: 'complete', secret: 'NOT_A_CHECK_RECEIPT' }), queued.data.jobId)
  const result = await workStatus({ vaultId, jobId: queued.data.jobId })
  expect(result).toMatchObject({ ok: true, data: { status: 'failed', runId: null, reasonCodes: ['WORK_RESULT_UNAVAILABLE'] } })
  expect(JSON.stringify(result)).not.toContain('NOT_A_CHECK_RECEIPT')
  getSqlite().prepare("UPDATE jobs SET status='unknown-corrupt-status' WHERE id=?").run(queued.data.jobId)
  expect(await workStatus({ vaultId, jobId: queued.data.jobId })).toMatchObject({
    ok: true,
    data: { status: 'failed', reasonCodes: ['WORK_RESULT_UNAVAILABLE'] }
  })
  expect(await workStatus({ vaultId: 'wrong', jobId: queued.data.jobId })).toMatchObject({ ok: false, error: { code: 'WRONG_VAULT' } })
})

it('keeps unknown coverage partial and replays the same actual completed job after a database close/reopen', async () => {
  const preview = await previewWork({ ...request, detectorSet: ['coverage'] })
  if (!preview.ok) throw new Error(preview.error.code)
  const input = { previewToken: preview.data.previewToken, idempotencyKey: uuidv7() },
    queued = await confirmWork(input)
  if (!queued.ok) throw new Error(queued.error.code)
  startJobs()
  await vi.waitFor(() =>
    expect(getSqlite().prepare('SELECT status FROM jobs WHERE id=?').get(queued.data.jobId)).toEqual({ status: 'done' })
  )
  expect(await workStatus({ vaultId, jobId: queued.data.jobId })).toMatchObject({
    ok: true,
    data: { status: 'partial', reasonCodes: ['DETECTOR_UNAVAILABLE'] }
  })
  await stopJobsAndWait()
  closeDatabase()
  await openDatabase()
  expect(await confirmWork(input)).toEqual(queued)
  expect(await workStatus({ vaultId, jobId: queued.data.jobId })).toMatchObject({ ok: true, data: { status: 'partial' } })
  expect(getSqlite().prepare('SELECT count(*) n FROM jobs').get()).toEqual({ n: 1 })
  expect(fixture.sends).toBe(0)
})

it('binds preview and execution to the actual active manifest and refuses a replacement activation', async () => {
  const db = getSqlite(),
    text = 'Actual immutable manifest fixture'
  db.prepare(
    "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES('segment','source',0,'paragraph','{}',?,?,1,1)"
  ).run(text, payloadHash(text))
  const first = publishSelectedFixture(db, vaultId, ref, 'segment', text),
    preview = await previewWork(request)
  expect(preview).toMatchObject({ ok: true, data: { baseManifestId: first.manifest.ref.id } })
  if (!preview.ok) throw new Error(preview.error.code)
  const second = publishSelectedFixture(db, vaultId, ref, 'segment', text)
  expect(await confirmWork({ previewToken: preview.data.previewToken, idempotencyKey: uuidv7() })).toMatchObject({
    ok: false,
    error: { code: 'STALE_PREVIEW' }
  })
  const current = await previewWork(request)
  if (!current.ok) throw new Error(current.error.code)
  expect(current.data.baseManifestId).toBe(second.manifest.ref.id)
  const queued = await confirmWork({ previewToken: current.data.previewToken, idempotencyKey: uuidv7() })
  if (!queued.ok) throw new Error(queued.error.code)
  publishSelectedFixture(db, vaultId, ref, 'segment', text)
  startJobs()
  await vi.waitFor(() => expect(db.prepare('SELECT status FROM jobs WHERE id=?').get(queued.data.jobId)).toEqual({ status: 'failed' }))
  expect(db.prepare('SELECT count(*) n FROM health_checks').get()).toEqual({ n: 0 })
})

it('expires unconsumed tokens and rejects an idempotency key already bound to another preview', async () => {
  const first = await previewWork(request)
  if (!first.ok) throw new Error(first.error.code)
  const input = { previewToken: first.data.previewToken, idempotencyKey: uuidv7() },
    queued = await confirmWork(input)
  if (!queued.ok) throw new Error(queued.error.code)
  const second = await previewWork(request)
  if (!second.ok) throw new Error(second.error.code)
  expect(await confirmWork({ ...input, previewToken: second.data.previewToken })).toMatchObject({
    ok: false,
    error: { code: 'STALE_PREVIEW' }
  })
  vi.spyOn(Date, 'now').mockReturnValue(second.data.expiresAt + 1)
  expect(await confirmWork({ previewToken: second.data.previewToken, idempotencyKey: uuidv7() })).toMatchObject({
    ok: false,
    error: { code: 'STALE_PREVIEW' }
  })
  expect(getSqlite().prepare('SELECT count(*) n FROM jobs').get()).toEqual({ n: 1 })
})

it.each([
  ['missing actor', "json_remove(NEW.payload,'$.work.actor')"],
  ['different actor', "json_set(NEW.payload,'$.work.actor','wrong-owner')"],
  ['different request hash', "json_set(NEW.payload,'$.work.requestHash','bad')"],
  ['stale source epoch', "json_set(NEW.payload,'$.targets[0].epoch',9999)"],
  ['different policy', "json_set(NEW.payload,'$.policyEpoch',9999)"],
  ['unexpected model detector', "json_set(NEW.payload,'$.detectorSet[0]','quality')"]
])('0078 rejects %s in the actual enqueued row and atomically rolls back token, job and immutable receipt', async (_name, corrupt) => {
  const preview = await previewWork(request)
  if (!preview.ok) throw new Error(preview.error.code)
  getSqlite().exec(
    `CREATE TEMP TRIGGER corrupt_check_work AFTER INSERT ON jobs WHEN NEW.kind='knowledge.health_check' BEGIN UPDATE jobs SET payload=${corrupt} WHERE id=NEW.id; END;`
  )
  expect(await confirmWork({ previewToken: preview.data.previewToken, idempotencyKey: uuidv7() })).toMatchObject({
    ok: false,
    error: { code: 'INTERNAL' }
  })
  expect(getSqlite().prepare('SELECT count(*) n FROM jobs').get()).toEqual({ n: 0 })
  expect(getSqlite().prepare('SELECT count(*) n FROM knowledge_work_confirmations').get()).toEqual({ n: 0 })
  expect(getSqlite().prepare('SELECT consumed_at FROM change_previews WHERE id=?').get(preview.data.previewToken)).toEqual({
    consumed_at: null
  })
})
