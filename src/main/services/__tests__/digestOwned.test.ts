import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { openKnowledgeConnection } from '../../db/knowledgeConnection'
import { registerPayloadFunctions } from '../../db/derivedPayloads'
import { expect, it, vi } from 'vitest'
import { f, settle, source, start } from './digestFixture'
import { publishSelectedFixture, publishSelectedCorpus } from '../ai/__tests__/selectedRetrievalFixture'
import { openDigestReader } from '../digestRead'
import { sourceSize, sourceOutline, estimateDigest, startDigest, registerDigestJob } from '../digest'
import { nativeSourceOutline, replaceSegments } from '../segments'
import { buildScopeTools } from '../ai/scopeTools'
import * as jobs from '../jobs'
import { chatStorage } from '../ai/chatStorage'

const input = { sourceId: 'source', conversationId: 'own', providerId: 'controlled', model: 'controlled', task: 'summary' as const }
const root = { vaultId: 'fixture', entityType: 'source' as const, entityId: 'source' }
const publish = (text: string, nativeId = '') => publishSelectedFixture(f.sql!, 'fixture', root, nativeId, text)

it('binds size, declared outline, fee estimate and actual map/reduce to A during active/current B', async () => {
  const [id] = await source(false)
  publishSelectedCorpus(f.sql!, 'fixture', [
    {
      root,
      units: [
        {
          nativeId: id,
          text: 'SELECTED-A-BODY',
          location: {
            kind: 'text',
            start: 0,
            end: 15,
            chapterPath: ['Selected A heading'],
            precision: 'unknown',
            validationStatus: 'unverified'
          }
        }
      ]
    }
  ])
  const reader = openDigestReader(input)
  expect(sourceSize('source', reader).chars).toBe(15)
  expect(sourceOutline('source', reader)[0].title).toBe('Selected A heading')
  expect(estimateDigest(input, reader).segments).toBe(1)
  let changed = false
  f.beforeOutput = (_prompt, map) => {
    if (map && !changed) {
      changed = true
      f.sql!.prepare("UPDATE source_segments SET text='CURRENT-B-SECRET' WHERE source_id='source'").run()
      publish('ACTIVE-B-SECRET', id)
    }
  }
  registerDigestJob()
  const { jobId } = startDigest(input, reader)
  reader.release()
  jobs.startJobs()
  const result = await settle(jobId)
  expect(result.status, result.error ?? '').toBe('done')
  expect(f.calls.join('\n')).toContain('SELECTED-A-BODY')
  expect(f.calls.join('\n')).not.toMatch(/CURRENT-B-SECRET|ACTIVE-B-SECRET/)
  // A declared semantic path has no verified native segment identity.
  expect(f.sql!.prepare('SELECT sources FROM proposals').get()).toEqual({ sources: null })
})

it('rejects durable dispatch A if the selected manifest has changed before execution', async () => {
  const [id] = await source(false)
  publish('DURABLE-A', id)
  registerDigestJob()
  const { jobId } = startDigest(input)
  publish('DURABLE-B', id)
  jobs.startJobs()
  const result = await settle(jobId)
  expect(result).toMatchObject({ status: 'failed', error: 'DIGEST_SELECTED_MEMBERS_UNAVAILABLE' })
  expect(f.calls).toHaveLength(0)
  expect(f.sql!.prepare('SELECT count(*) n FROM proposals').get()).toEqual({ n: 0 })
})

it('does not expose excluded viewer text through AI outline or a missing reader', async () => {
  await source(false)
  replaceSegments('source', [{ kind: 'heading', text: '第1章 Viewer only', heading: 'Viewer only', locator: { value: 'page=1' } }])
  f.sql!.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
  expect(nativeSourceOutline('source')).toEqual([{ title: 'Viewer only', page: 1, ordinal: 0 }])
  const reader = openDigestReader(input)
  const scoped = buildScopeTools(true, { ...input, readSession: reader })
  await expect(
    scoped.tools.source_outline.execute!({ sourceId: 'source' }, { toolCallId: 'x', messages: [], context: {} })
  ).rejects.toThrow()
  reader.release()
  const absent = buildScopeTools(true, input)
  await expect(
    absent.tools.source_outline.execute!({ sourceId: 'source' }, { toolCallId: 'x', messages: [], context: {} })
  ).rejects.toThrow('DIGEST_READ_SESSION_REQUIRED')
})

it.each(['provider', 'revoke', 'conversation'])('revalidates %s around actual model output and cache writes', async (change) => {
  await source(false)
  f.beforeOutput = () => {
    if (change === 'provider') f.sql!.prepare("UPDATE providers SET base_url='https://changed.invalid' WHERE id='controlled'").run()
    else if (change === 'revoke') f.sql!.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
    else chatStorage().invalidate('own')
  }
  const { jobId } = await start()
  expect((await settle(jobId)).status).toBe('failed')
  expect(f.sql!.prepare('SELECT count(*) n FROM proposals').get()).toEqual({ n: 0 })
  expect(f.sql!.prepare('SELECT count(*) n FROM derived_payloads').get()).toEqual({ n: 0 })
})

it('persists only scoped refs and rejects corrupted payloads on the real cache-hit retry', async () => {
  await source(false)
  f.sql!.exec("CREATE TRIGGER controlled_save_block BEFORE INSERT ON proposals BEGIN SELECT RAISE(ABORT,'database is busy'); END")
  const { jobId } = await start()
  expect((await settle(jobId)).status).toBe('failed')
  const calls = f.calls.length
  const refs = f.sql!.prepare('SELECT output FROM job_steps WHERE job_id=?').all(jobId) as { output: string }[]
  expect(refs.every((r) => !r.output.includes('核心要点') && !r.output.includes('insert_row'))).toBe(true)
  expect(refs.filter((r) => JSON.parse(r.output).payloadId)).toHaveLength(2)
  const ref = JSON.parse(refs.find((r) => JSON.parse(r.output).payloadId)!.output)
  f.sql!.prepare('DELETE FROM derived_payloads WHERE id=?').run(ref.payloadId)
  f.sql!.exec('DROP TRIGGER controlled_save_block')
  jobs.retryJob(jobId)
  const result = await settle(jobId)
  expect(result).toMatchObject({ status: 'failed', error: 'DIGEST_CACHE_UNAVAILABLE' })
  expect(f.calls).toHaveLength(calls)
  expect(f.sql!.prepare('SELECT count(*) n FROM proposals').get()).toEqual({ n: 0 })
})

it('incognito cache stays in execution memory and cannot be revived after failed delivery', async () => {
  await source(false)
  chatStorage().insertConversation({ id: 'private', title: 'Private', incognito: true, createdAt: 1, updatedAt: 1 })
  f.sql!.exec("CREATE TRIGGER controlled_save_block BEFORE INSERT ON proposals BEGIN SELECT RAISE(ABORT,'database is busy'); END")
  registerDigestJob()
  const { jobId } = startDigest({ ...input, conversationId: 'private' })
  jobs.startJobs()
  const result = await settle(jobId)
  expect(result).toMatchObject({ status: 'failed', error: 'DIGEST_EPHEMERAL_RESUME_UNAVAILABLE' })
  expect(f.calls).toHaveLength(2)
  expect(f.sql!.prepare('SELECT count(*) n FROM derived_payloads').get()).toEqual({ n: 0 })
  const steps = f.sql!.prepare('SELECT output FROM job_steps WHERE job_id=?').all(jobId)
  expect(JSON.stringify(steps)).not.toMatch(/核心要点|insert_row|这是一份/)
  f.sql!.exec('DROP TRIGGER controlled_save_block')
  jobs.retryJob(jobId)
  expect((await settle(jobId)).error).toBe('DIGEST_EPHEMERAL_RESUME_UNAVAILABLE')
  expect(f.calls).toHaveLength(2)
  expect(f.sql!.prepare('SELECT count(*) n FROM proposals').get()).toEqual({ n: 0 })
})

it('resumes unchanged persistent steps through the actual scheduler stop/start', async () => {
  const ids = await source(false, 2)
  let halt = true
  f.beforeOutput = (prompt, map) => {
    if (halt && map && prompt.includes(`[${ids[1]}]`)) throw new Error('HTTP 503 overloaded')
  }
  const { jobId } = await start()
  await vi.advanceTimersByTimeAsync(1000)
  expect(
    f.sql!.prepare("SELECT count(*) n FROM job_steps WHERE job_id=? AND json_extract(output,'$.payloadId') IS NOT NULL").get(jobId)
  ).toEqual({ n: 1 })
  await jobs.stopJobsAndWait()
  halt = false
  jobs.startJobs()
  expect((await settle(jobId)).status).toBe('done')
  expect(f.calls.filter((p) => p.includes(`[${ids[0]}]`))).toHaveLength(1)
})

it('never writes digest cache, output or job status into another vault with the same job ID', async () => {
  await source(false)
  registerDigestJob()
  const { jobId } = startDigest(input)
  const oldSql = f.sql!,
    oldDb = f.db!
  const other = join(f.dir, 'other')
  mkdirSync(other)
  writeFileSync(join(other, 'jiwei.db'), oldSql.serialize())
  const next = openKnowledgeConnection(join(other, 'jiwei.db'))
  registerPayloadFunctions(next)
  next.prepare("UPDATE jobs SET status='failed',error='OTHER-VAULT-UNCHANGED',attempts=42 WHERE id=?").run(jobId)
  writeFileSync(
    join(f.dir, 'jiwei-config.json'),
    JSON.stringify({
      vaults: [
        { id: 'fixture', name: 'Fixture', path: join(f.dir, 'vault') },
        { id: 'other', name: 'Other', path: other }
      ]
    })
  )
  const snapshot = () =>
    JSON.stringify(['jobs', 'job_steps', 'proposals', 'derived_payloads'].map((table) => next.prepare(`SELECT * FROM ${table}`).all()))
  const before = snapshot()
  f.beforeOutput = () => {
    f.sql = next
    f.db = drizzle(next)
  }
  try {
    jobs.startJobs()
    await vi.advanceTimersByTimeAsync(2000)
    await jobs.stopJobsAndWait()
    expect(f.sql).toBe(next)
    expect(snapshot()).toBe(before)
    expect(oldSql.prepare('SELECT count(*) n FROM proposals').get()).toEqual({ n: 0 })
    expect(oldSql.prepare('SELECT count(*) n FROM derived_payloads').get()).toEqual({ n: 0 })
  } finally {
    f.sql = oldSql
    f.db = oldDb
    next.close()
  }
})

it('never persists or logs an incognito provider error that echoes a private prompt', async () => {
  await source(false)
  chatStorage().insertConversation({ id: 'private', title: 'Private', incognito: true, createdAt: 1, updatedAt: 1 })
  const sentinel = 'PRIVATE-DIGEST-PROVIDER-ECHO-SENTINEL'
  f.beforeOutput = () => {
    throw Object.assign(new Error(sentinel), { statusCode: 503 })
  }
  registerDigestJob()
  const { jobId } = startDigest({ ...input, conversationId: 'private' })
  jobs.startJobs()
  const result = await settle(jobId)
  expect(result).toMatchObject({ status: 'failed', error: 'DIGEST_OPERATION_FAILED' })
  expect(f.sql!.prepare('SELECT attempts FROM jobs WHERE id=?').get(jobId)).toEqual({ attempts: 3 })
  expect(f.calls.length).toBeGreaterThan(1)
  const stored = JSON.stringify(
    ['jobs', 'job_steps', 'derived_payloads', 'agent_audit', 'ai_usage'].map((t) => f.sql!.prepare(`SELECT * FROM ${t}`).all())
  )
  expect(stored).not.toContain(sentinel)
  expect(JSON.stringify(f.logs)).not.toContain(sentinel)
  expect(f.sql!.prepare('SELECT count(*) n FROM proposals').get()).toEqual({ n: 0 })
})

it('rechecks the actual grant after a persistent cache hit before using returned points', async () => {
  await source(false)
  f.sql!.exec("CREATE TRIGGER controlled_save_block BEFORE INSERT ON proposals BEGIN SELECT RAISE(ABORT,'database is busy'); END")
  const { jobId } = await start()
  expect((await settle(jobId)).status).toBe('failed')
  const calls = f.calls.length
  const payloads = await import('../../db/derivedPayloads')
  const read = payloads.readDerivedPayload
  const hook = vi.spyOn(payloads, 'readDerivedPayload').mockImplementation((...args) => {
    const result = read(...args)
    f.sql!.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
    return result
  })
  try {
    f.sql!.exec('DROP TRIGGER controlled_save_block')
    jobs.retryJob(jobId)
    const result = await settle(jobId)
    expect(result).toMatchObject({ status: 'failed', error: 'DIGEST_POLICY_CHANGED' })
    expect(f.calls).toHaveLength(calls)
    expect(f.sql!.prepare('SELECT count(*) n FROM proposals').get()).toEqual({ n: 0 })
  } finally {
    hook.mockRestore()
  }
})

it.each(['summary', 'mindmap', 'outline'] as const)('delivers real %s proposals with only actual native segment links', async (task) => {
  const [id] = await source(false)
  f.task = task
  if (task === 'mindmap') {
    const actual = await vi.importActual<typeof import('../ai/tools')>('../ai/tools')
    vi.mocked((await import('../ai/tools')).buildMindmap).mockImplementation(actual.buildMindmap)
  }
  registerDigestJob()
  const { jobId } = startDigest({ ...input, task })
  jobs.startJobs()
  const result = await settle(jobId)
  expect(result.status, result.error ?? '').toBe('done')
  const proposal = f.sql!.prepare('SELECT sources,ops FROM proposals').get() as { sources: string; ops: string }
  expect(JSON.parse(proposal.sources)).toEqual([{ type: 'segment', id }])
  if (task === 'mindmap') expect(proposal.ops).toContain(id)
})

it('keeps an unmapped semantic mindmap node without inventing a native segment anchor', async () => {
  await source(false)
  f.task = 'mindmap'
  const actual = await vi.importActual<typeof import('../ai/tools')>('../ai/tools')
  vi.mocked((await import('../ai/tools')).buildMindmap).mockImplementation(actual.buildMindmap)
  const published = publishSelectedCorpus(f.sql!, 'fixture', [
    {
      root,
      units: [
        {
          nativeId: '',
          text: 'SEMANTIC-ONLY-BODY',
          location: { kind: 'text', start: 0, end: 18, precision: 'unknown', validationStatus: 'unverified' }
        }
      ]
    }
  ])
  registerDigestJob()
  const { jobId } = startDigest({ ...input, task: 'mindmap' })
  jobs.startJobs()
  const result = await settle(jobId)
  expect(result.status, result.error ?? '').toBe('done')
  const proposal = f.sql!.prepare('SELECT sources,ops FROM proposals').get() as { sources: string | null; ops: string }
  expect(proposal.sources).toBeNull()
  expect(proposal.ops).toContain('要点')
  expect(proposal.ops).not.toContain('"anchor"')
  expect(published.bundles).toHaveLength(1)
})
