import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { getLoadablePath } from 'sqlite-vec'
import { readFileSync, readdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openKnowledgeConnection } from '../../db/knowledgeConnection'
import { registerPayloadFunctions } from '../../db/derivedPayloads'
import type { JobContext } from '../jobs'

const f = vi.hoisted(() => ({
  dir: '',
  sql: null as Database.Database | null,
  db: null as ReturnType<typeof drizzle> | null,
  embedded: [] as number[]
}))
vi.mock('../../db', () => ({ getDb: () => f.db, getSqlite: () => f.sql }))
vi.mock('../../events', () => ({ emit: () => {} }))
vi.mock('electron', () => ({ app: { getPath: () => f.dir }, utilityProcess: { fork: vi.fn() } }))
vi.mock('electron-log/main', () => ({ default: { info: () => {}, warn: () => {} } }))
vi.mock('../settings', () => ({ getSettings: () => ({ ai: { embedding: { mode: 'local' } }, retrieval: { autoUpgrade: false } }) }))
vi.mock('../ai/embedding', () => ({
  currentModelId: () => 'controlled',
  isReady: async () => true,
  setStatus: () => {},
  embed: async (texts: string[]) => {
    f.embedded.push(texts.length)
    return texts.map(() => [1, ...Array(511).fill(0)])
  }
}))
import * as jobs from '../jobs'
import * as ingest from '../ai/ingestIndex'
import { registerIndexJob, syncIndex } from '../ai/indexer'
import { replaceSegments } from '../segments'

beforeEach(() => {
  f.dir = mkdtempSync(join(tmpdir(), 'jiwei-index-yield-'))
  f.sql = openKnowledgeConnection(join(f.dir, 'jiwei.db'))
  registerPayloadFunctions(f.sql)
  writeFileSync(
    join(f.dir, 'jiwei-config.json'),
    JSON.stringify({ dataDir: f.dir, vaults: [{ id: 'fixture-vault', name: 'Fixture', path: f.dir }] })
  )
  f.sql.loadExtension(getLoadablePath())
  for (const file of readdirSync(join(process.cwd(), 'resources/migrations'))
    .filter((p) => p.endsWith('.sql'))
    .sort())
    f.sql.exec(readFileSync(join(process.cwd(), 'resources/migrations', file), 'utf8'))
  f.db = drizzle(f.sql)
  f.embedded = []
  f.sql.exec("INSERT INTO sources(id,title,kind,accessed_at,created_at,updated_at) VALUES('source','Controlled source','pdf',1,1,1)")
  replaceSegments(
    'source',
    Array.from({ length: 65 }, (_, i) => ({ kind: 'text', text: `第 ${i + 1} 条用于验证分批索引续跑的合成文字。`, locator: {} }))
  )
})
afterEach(() => {
  f.sql?.close()
  rmSync(f.dir, { recursive: true, force: true })
})

it('yields after a durable batch and resumes without removing or re-embedding that batch', async () => {
  const deferred = new jobs.JobDeferred(0, 'yield')
  await expect(
    syncIndex(
      () => {},
      () => false,
      () => {
        throw deferred
      }
    )
  ).rejects.toBe(deferred)
  expect(f.sql!.prepare('SELECT count(*) n FROM chunks').get()).toEqual({ n: 32 })
  expect(f.sql!.prepare('SELECT count(*) n FROM vec_chunks').get()).toEqual({ n: 32 })
  expect(
    await syncIndex(
      () => {},
      () => false
    )
  ).toEqual({ added: 33, removed: 0 })
  expect(f.embedded).toEqual([32, 32, 1])
  expect(f.sql!.prepare('SELECT count(*) n FROM vec_chunks').get()).toEqual({ n: 65 })
})

it('routes a legacy queued index job to guarded ingestion without re-embedding into archived storage', async () => {
  const registered = vi.spyOn(jobs, 'registerJobKind'),
    enqueueIngest = vi.spyOn(ingest, 'enqueueIngestBuilds')
  const ctx: JobContext = {
    progress: () => {},
    isCanceled: () => false,
    yieldPoint: () => {
      throw new Error('Archived index must not run the legacy batch loop')
    },
    step: (_key, _source, run) => run(),
    worker: async () => {
      throw new Error('The index job does not use a worker')
    }
  }
  try {
    registerIndexJob()
    const definition = registered.mock.calls.find(([name]) => name === 'index.sync')?.[1]
    expect(definition).toBeDefined()
    await definition!.run({}, ctx)
    expect(enqueueIngest).toHaveBeenCalledOnce()
    expect(f.sql!.prepare('SELECT count(*) n FROM chunks').get()).toEqual({ n: 0 })
    expect(f.embedded).toEqual([])
  } finally {
    registered.mockRestore()
    enqueueIngest.mockRestore()
  }
})
