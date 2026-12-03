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
  worker: '',
  connection: null as Database.Database | null,
  live: new Set<import('node:child_process').ChildProcess>()
}))
vi.mock('fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  return { ...fs, realpathSync: vi.fn(fs.realpathSync), statSync: vi.fn(fs.statSync), openSync: vi.fn(fs.openSync) }
})
vi.mock('../../../db', async (original) => ({
  ...(await original<object>()),
  getSqlite: () => env.connection,
  getDb: () => drizzle(env.connection!)
}))
vi.mock('electron', async () => {
  const { fork } = await import('node:child_process')
  return {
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
    utilityProcess: {
      fork: () => {
        const child = fork(env.worker, [], {
          env: { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') },
          stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
          serialization: 'advanced'
        })
        env.live.add(child)
        child.once('exit', () => env.live.delete(child))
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
import { DuplicateGroupsService } from '../duplicates'
import { publishSelectedCorpus } from '../../ai/__tests__/selectedRetrievalFixture'
import { userId } from '../../device'
import * as api from '../governanceService'
import { governanceView } from '../governanceView'
import { chatStorage } from '../../ai/chatStorage'
import { createRequestReadSession } from '../../ai/requestReadSession'
import { retrieve } from '../../ai/retrieve'
import { beginChatTrace } from '../traces'
import { collectKnowledgeGapsIn, readKnowledgeGaps } from '../gaps'
import { utilityProcess } from 'electron'
import { VaultReadPool } from '../vaultReadPool'
import { readHealthRegistry, registryDigest } from '../vaultRegistryRead'

env.dir = mkdtempSync(join(tmpdir(), 'jiwei-foreign-duplicate-'))
const activeDir = join(env.dir, 'active'),
  foreignDir = join(env.dir, 'foreign'),
  actor = 'actual-duplicate-owner'
let active: Database.Database, foreign: Database.Database
beforeAll(async () => {
  const { build } = await import('esbuild')
  const built = await build({
    entryPoints: ['src/main/services/knowledgeHealth/vaultReadCore.ts'],
    outfile: join(env.dir, 'read-core.cjs'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@shared': join(process.cwd(), 'src/shared') },
    logLevel: 'silent',
    metafile: true
  })
  expect(
    Object.keys(built.metafile!.inputs).filter((file) =>
      /(?:\/db\/index\.ts$|\/ai\/requestReadSession\.ts$|\/knowledgeHealth\/evaluationExecution\.ts$|\/ai\/embedding\.ts$|\/services\/browser\/)/.test(
        file
      )
    )
  ).toEqual([])
  env.worker = join(env.dir, 'read-process.cjs')
  writeFileSync(
    env.worker,
    `const { readRegisteredVault }=require('./read-core.cjs'); const fs=require('node:fs'),path=require('node:path'); process.once('message', request=>{const result=readRegisteredVault(request); if(!request.verifyStamp&&fs.existsSync(path.join(__dirname,'hold-domain'))){fs.writeFileSync(path.join(__dirname,'sample-ready'),'ready');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,300)} process.once('message',ack=>{if(ack.close)process.exit(0)});process.send(result)})`
  )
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
        { id: 'foreign', name: 'Foreign', path: foreignDir }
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
  await vi.waitFor(() => expect(env.live.size).toBe(0))
  active.close()
  foreign.close()
  env.connection = null
  rmSync(join(env.dir, 'hold-domain'), { force: true })
  rmSync(join(env.dir, 'sample-ready'), { force: true })
  rmSync(activeDir, { recursive: true, force: true })
  rmSync(foreignDir, { recursive: true, force: true })
})
afterAll(() => rmSync(env.dir, { recursive: true, force: true }))
async function seed(owner = actor) {
  env.connection = foreign
  try {
    const roots = ['a', 'b'].map((entityId) => ({ vaultId: 'foreign', entityType: 'source' as const, entityId })),
      text = 'ACTUAL_FOREIGN_DUPLICATE_UNIT '.repeat(600)
    for (const ref of roots)
      foreign
        .prepare("INSERT INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES(?,?,'file','library',1,1,1)")
        .run(ref.entityId, ref.entityId)
    const corpus = publishSelectedCorpus(
        foreign,
        'foreign',
        roots.map((root, index) => ({
          root,
          units: [
            {
              nativeId: `unit-${index}`,
              text,
              location: { kind: 'page' as const, page: 1, precision: 'unit' as const, validationStatus: 'verified' as const }
            }
          ]
        }))
      ),
      selections = corpus.bundles.map((bundle, index) => ({
        ref: roots[index],
        revisionId: bundle.revision.id,
        chunkId: bundle.units[0].chunkId
      })),
      service = new DuplicateGroupsService({ connection: foreign, vaultId: 'foreign' }, owner),
      preview = await service.preview({ action: 'create_groups', members: selections })
    if (preview.state !== 'ready') throw new Error('Expected actual foreign duplicate preview')
    return {
      groupId: service.confirm({ previewToken: preview.previewToken, idempotencyKey: uuidv7() }).changes[0].groupId,
      selections,
      text
    }
  } finally {
    env.connection = active
  }
}
const hash = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')
async function seedGap(question: string) {
  const configPath = join(env.dir, 'jiwei-config.json'),
    originalConfig = readFileSync(configPath, 'utf8')
  writeFileSync(configPath, JSON.stringify({ ...JSON.parse(originalConfig), dataDir: foreignDir }))
  env.connection = foreign
  try {
    foreign
      .prepare(
        "INSERT OR IGNORE INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES('gap-native','Actual gap parent','file','library',1,1,1)"
      )
      .run()
    const storage = chatStorage(foreign),
      conversationId = uuidv7(),
      userMessageId = uuidv7(),
      answerMessageId = uuidv7(),
      root = { vaultId: 'foreign', entityType: 'source' as const, entityId: 'gap-native' }
    storage.insertConversation({ id: conversationId, createdAt: 1, updatedAt: 1 })
    storage.insertMessage({
      id: userMessageId,
      conversationId,
      role: 'user',
      content: question,
      status: 'done',
      createdAt: 1,
      updatedAt: 1
    })
    storage.insertMessage({
      id: answerMessageId,
      conversationId,
      role: 'assistant',
      content: '',
      context: JSON.stringify({ userMessageId }),
      status: 'streaming',
      createdAt: 2,
      updatedAt: 2
    })
    const stop = storage.beginOutput(answerMessageId, new AbortController()),
      session = createRequestReadSession(
        { connection: foreign, vaultId: 'foreign' },
        {
          conversationId,
          requestedHardScope: [root],
          currentSupplements: [root],
          purpose: 'semantic_judgment',
          sink: { type: 'local' },
          queryEmbeddingSink: null,
          constraints: []
        },
        { query: { text: question, ref: userMessageId } }
      ),
      trace = beginChatTrace(session, answerMessageId, payloadHash('actual-registered-gap-parent'), () => [root])
    try {
      await retrieve(question, { type: 'items', notes: [], sources: ['gap-native'] }, 8, {}, null, undefined, {
        readSession: session,
        traceSink: { emit: (event) => trace.retrieval(event) }
      })
      const runId = trace.finish('done').runId,
        collected = collectKnowledgeGapsIn({ connection: foreign, vaultId: 'foreign' }, actor, { vaultId: 'foreign', runIds: [runId] })
      expect(collected.createdIds).toHaveLength(1)
      return { id: collected.createdIds[0], runId, question }
    } finally {
      session.release()
      stop()
    }
  } finally {
    env.connection = active
    writeFileSync(configPath, originalConfig)
  }
}
it('reads actual registered gap questions and their retained trace parents without substituting current data or writing', async () => {
  const first = await seedGap('请提供 FOREIGN-GAP-A 的金额和日期。'),
    second = await seedGap('请提供 FOREIGN-GAP-B 的金额和日期。'),
    before = active.prepare('SELECT total_changes() n').get(),
    foreignBefore = foreign.prepare('SELECT total_changes() n').get(),
    bytes = hash(join(foreignDir, 'jiwei.db'))
  for (const inspect of [realpathSync, statSync, openSync]) vi.mocked(inspect).mockClear()
  const page = await readKnowledgeGaps({ vaultId: 'foreign', pageSize: 1 })
  expect(page, JSON.stringify(page)).toMatchObject({
    ok: true,
    data: {
      vaultId: 'foreign',
      modelCalls: 0,
      retrievalCalls: 0,
      items: {
        items: [{ id: first.id, availability: 'available', question: first.question, observedRuns: { state: 'known', value: 1 } }],
        nextCursor: expect.any(String),
        total: { state: 'known', value: 2 }
      }
    }
  })
  if (!page.ok || !page.data.items.nextCursor) throw new Error('Expected registered gap continuation')
  expect(await readKnowledgeGaps({ vaultId: 'foreign', pageSize: 1, cursor: page.data.items.nextCursor })).toMatchObject({
    ok: true,
    data: { items: { items: [{ id: second.id, question: second.question }], nextCursor: null } }
  })
  for (const inspect of [realpathSync, statSync, openSync])
    expect(vi.mocked(inspect).mock.calls.filter(([path]) => String(path).startsWith(foreignDir))).toEqual([])
  expect(await governanceView({ scope: { type: 'vault', vaultId: 'foreign' }, filters: {}, kind: 'gaps' })).toMatchObject({
    ok: true,
    data: {
      state: 'complete',
      items: {
        items: [
          expect.objectContaining({ type: 'gaps', id: first.id, topic: first.question, queryRefs: [first.runId] }),
          expect.objectContaining({ type: 'gaps', id: second.id })
        ]
      }
    }
  })
  expect(active.prepare('SELECT total_changes() n').get()).toEqual(before)
  expect(foreign.prepare('SELECT total_changes() n').get()).toEqual(foreignBefore)
  expect(hash(join(foreignDir, 'jiwei.db'))).toBe(bytes)
  expect(env.connection).toBe(active)
}, 30000)
it('hides a registered gap question after its real retained parent loses source authority', async () => {
  const prepared = await seedGap('请提供 FOREIGN-GAP-PRIVATE 的金额和日期。')
  foreign.prepare("UPDATE sources SET ai_excluded=1 WHERE id='gap-native'").run()
  const before = foreign.prepare('SELECT total_changes() n').get(),
    result = await readKnowledgeGaps({ vaultId: 'foreign' })
  expect(result).toMatchObject({
    ok: true,
    data: {
      items: {
        items: [
          {
            id: prepared.id,
            availability: 'unavailable',
            question: null,
            observations: [],
            observedRuns: { state: 'unknown', value: null }
          }
        ]
      }
    }
  })
  expect(JSON.stringify(result)).not.toContain('FOREIGN-GAP-PRIVATE')
  expect(foreign.prepare('SELECT total_changes() n').get()).toEqual(before)
}, 30000)
it('binds registered gap continuation to its actual selector and current parent state', async () => {
  await seedGap('请提供 FOREIGN-GAP-PAGE-A 的金额和日期。')
  await seedGap('请提供 FOREIGN-GAP-PAGE-B 的金额和日期。')
  const first = await readKnowledgeGaps({ vaultId: 'foreign', pageSize: 1 })
  if (!first.ok || !first.data.items.nextCursor) throw new Error('Expected registered gap continuation')
  const cursor = first.data.items.nextCursor
  expect(await readKnowledgeGaps({ vaultId: 'foreign', pageSize: 1, status: 'deferred', cursor })).toMatchObject({
    ok: false,
    error: { code: 'STALE_INPUT' }
  })
  foreign.prepare("UPDATE sources SET ai_excluded=1 WHERE id='gap-native'").run()
  const next = await readKnowledgeGaps({ vaultId: 'foreign', pageSize: 1, cursor })
  expect(next).toMatchObject({ ok: false, error: { code: 'STALE_INPUT' } })
  expect(JSON.stringify(next)).not.toContain('FOREIGN-GAP-PAGE')
}, 30000)
it('keeps another actual actor gap outside the registered actor collection', async () => {
  await seedGap('请提供 FOREIGN-GAP-OTHER-ACTOR 的金额和日期。')
  const reader = new VaultReadPool(() => {
      const child = utilityProcess.fork('fixture-reader')
      child.on('message', () => child.postMessage({ close: true }))
      return child
    }),
    configFile = join(env.dir, 'jiwei-config.json'),
    result = await reader.read({
      configFile,
      registryDigest: registryDigest(readHealthRegistry(configFile)),
      vaultId: 'foreign',
      filters: {},
      domain: { operation: 'readKnowledgeGaps', input: { vaultId: 'foreign' }, actor: 'different-actual-actor', offset: 0 }
    })
  expect(result).toMatchObject({ ok: true, data: { domain: { value: { items: { items: [], total: { state: 'known', value: 0 } } } } } })
  expect(JSON.stringify(result)).not.toContain('FOREIGN-GAP-OTHER-ACTOR')
}, 30000)
it('rejects registered gap data revoked between the actual sample and verification children', async () => {
  await seedGap('请提供 FOREIGN-GAP-RACE 的金额和日期。')
  writeFileSync(join(env.dir, 'hold-domain'), 'hold')
  const result = readKnowledgeGaps({ vaultId: 'foreign' })
  await vi.waitFor(() => expect(() => readFileSync(join(env.dir, 'sample-ready'))).not.toThrow())
  foreign.prepare("UPDATE sources SET ai_excluded=1 WHERE id='gap-native'").run()
  expect(await result).toMatchObject({ ok: false, error: { code: 'STALE_INPUT' } })
}, 30000)
it('reads actual foreign duplicate groups, unit text and members through the registered read owner without writes', async () => {
  const prepared = await seed(),
    before = active.prepare('SELECT total_changes() n').get(),
    foreignChanges = foreign.prepare('SELECT total_changes() n').get(),
    bytes = hash(join(foreignDir, 'jiwei.db'))
  for (const inspect of [realpathSync, statSync, openSync]) vi.mocked(inspect).mockClear()
  const groups = await api.readDuplicateGroups({ vaultId: 'foreign', refs: prepared.selections.map((value) => value.ref), pageSize: 1 })
  expect(groups, JSON.stringify(groups)).toMatchObject({
    ok: true,
    data: { vaultId: 'foreign', items: [{ groupId: prepared.groupId, state: 'available', memberCount: 2 }] }
  })
  const first = await api.readDuplicateGroupMembers({ vaultId: 'foreign', groupId: prepared.groupId, pageSize: 1 })
  expect(first).toMatchObject({
    ok: true,
    data: {
      state: 'available',
      members: [{ unit: { selection: { ref: { vaultId: 'foreign' } } } }],
      page: { nextCursor: expect.any(String), returned: 1 }
    }
  })
  if (!first.ok || !first.data.page.nextCursor) throw new Error('Expected registered member continuation')
  const next = await api.readDuplicateGroupMembers({
    vaultId: 'foreign',
    groupId: prepared.groupId,
    pageSize: 1,
    cursor: first.data.page.nextCursor
  })
  expect(next).toMatchObject({ ok: true, data: { members: [expect.any(Object)], page: { returned: 1, nextCursor: null } } })
  if (!next.ok) throw new Error(next.error.code)
  expect(first.data.members[0].memberId).not.toBe(next.data.members[0].memberId)
  expect(await api.readDuplicateUnitText({ vaultId: 'foreign', selection: prepared.selections[0] })).toMatchObject({
    ok: true,
    data: { text: prepared.text.slice(0, 16384), nextCursor: expect.any(String) }
  })
  for (const inspect of [realpathSync, statSync, openSync])
    expect(vi.mocked(inspect).mock.calls.filter(([path]) => String(path).startsWith(foreignDir))).toEqual([])
  expect(active.prepare('SELECT total_changes() n').get()).toEqual(before)
  expect(foreign.prepare('SELECT total_changes() n').get()).toEqual(foreignChanges)
  expect(hash(join(foreignDir, 'jiwei.db'))).toBe(bytes)
  expect(env.connection).toBe(active)
}, 30000)
it('rechecks current foreign source permission on a continued group and never discloses a revoked unit body', async () => {
  const prepared = await seed(),
    first = await api.readDuplicateGroupMembers({ vaultId: 'foreign', groupId: prepared.groupId, pageSize: 1 })
  if (!first.ok || !first.data.page.nextCursor) throw new Error('Expected actual member continuation')
  foreign.prepare("UPDATE sources SET ai_excluded=1 WHERE id='a'").run()
  const before = foreign.prepare('SELECT total_changes() n').get(),
    denied = await api.readDuplicateGroupMembers({
      vaultId: 'foreign',
      groupId: prepared.groupId,
      pageSize: 1,
      cursor: first.data.page.nextCursor
    })
  expect(denied).toMatchObject({ ok: false, error: { code: 'RESTRICTED' } })
  expect(await api.readDuplicateUnitText({ vaultId: 'foreign', selection: prepared.selections[0] })).toMatchObject({
    ok: false,
    error: { code: 'RESTRICTED' }
  })
  const groups = await api.readDuplicateGroups({ vaultId: 'foreign' })
  expect(groups).toMatchObject({ ok: true, data: { items: [{ groupId: prepared.groupId, state: 'unavailable', memberCount: null }] } })
  expect(JSON.stringify([denied, groups])).not.toContain('ACTUAL_FOREIGN_DUPLICATE_UNIT')
  expect(foreign.prepare('SELECT total_changes() n').get()).toEqual(before)
}, 30000)
it('keeps another actor group and review unavailable without denying authorized public source text', async () => {
  const prepared = await seed('different-actual-actor')
  expect(await api.readDuplicateGroups({ vaultId: 'foreign' })).toMatchObject({ ok: true, data: { items: [] } })
  expect(await api.readDuplicateGroupMembers({ vaultId: 'foreign', groupId: prepared.groupId })).toMatchObject({
    ok: false,
    error: { code: 'RESTRICTED' }
  })
  expect(await api.readDuplicateReviewHistory({ vaultId: 'foreign', groupId: prepared.groupId })).toMatchObject({
    ok: false,
    error: { code: 'RESTRICTED' }
  })
  expect(await api.readDuplicateUnitText({ vaultId: 'foreign', selection: prepared.selections[0] })).toMatchObject({
    ok: true,
    data: { text: prepared.text.slice(0, 16384) }
  })
}, 30000)
it('binds continuation to its actual operation, registry and source snapshot rather than treating the token as authority', async () => {
  const prepared = await seed(),
    first = await api.readDuplicateGroupMembers({ vaultId: 'foreign', groupId: prepared.groupId, pageSize: 1 })
  if (!first.ok || !first.data.page.nextCursor) throw new Error('Expected actual member continuation')
  expect(
    await api.readDuplicateReviewHistory({ vaultId: 'foreign', groupId: prepared.groupId, pageSize: 1, cursor: first.data.page.nextCursor })
  ).toMatchObject({ ok: false, error: { code: 'STALE_INPUT' } })
  const config = JSON.parse(readFileSync(join(env.dir, 'jiwei-config.json'), 'utf8'))
  config.vaults.push({ id: 'alias', name: 'Physical alias', path: foreignDir })
  writeFileSync(join(env.dir, 'jiwei-config.json'), JSON.stringify(config))
  expect(
    await api.readDuplicateGroupMembers({ vaultId: 'foreign', groupId: prepared.groupId, pageSize: 1, cursor: first.data.page.nextCursor })
  ).toMatchObject({ ok: false, error: { code: 'STALE_INPUT' } })
  expect(await api.readDuplicateGroups({ vaultId: 'foreign' })).toMatchObject({ ok: false, error: { code: 'VAULT_UNAVAILABLE' } })
}, 30000)
it('rejects foreign mutation entrypoints after genuine readonly discovery without changing either database', async () => {
  const prepared = await seed(),
    before = foreign.prepare('SELECT total_changes() n').get(),
    local = active.prepare('SELECT total_changes() n').get()
  expect(
    await api.previewDuplicateReview({ vaultId: 'foreign', action: { action: 'create_groups', members: prepared.selections } })
  ).toMatchObject({ ok: false, error: { code: 'WRONG_VAULT' } })
  expect(await api.confirmDuplicateReview({ vaultId: 'foreign', previewToken: uuidv7(), idempotencyKey: uuidv7() })).toMatchObject({
    ok: false,
    error: { code: 'WRONG_VAULT' }
  })
  expect(foreign.prepare('SELECT total_changes() n').get()).toEqual(before)
  expect(active.prepare('SELECT total_changes() n').get()).toEqual(local)
}, 30000)
it('exposes the same real foreign duplicate owner through foreign and all-accessible governance entrypoints', async () => {
  const prepared = await seed(),
    before = active.prepare('SELECT total_changes() n').get(),
    foreignBefore = foreign.prepare('SELECT total_changes() n').get()
  for (const scope of [{ type: 'vault' as const, vaultId: 'foreign' }, { type: 'all-accessible' as const }]) {
    const view = await governanceView({ scope, filters: {}, kind: 'duplicates' })
    expect(view).toMatchObject({
      ok: true,
      data: {
        items: {
          items: [
            {
              type: 'duplicates',
              id: prepared.groupId,
              refs: expect.arrayContaining([{ vaultId: 'foreign', entityType: 'source', entityId: 'a' }])
            }
          ],
          unavailableVaults: [],
          total: { state: 'unknown', value: null }
        }
      }
    })
  }
  expect(active.prepare('SELECT total_changes() n').get()).toEqual(before)
  expect(foreign.prepare('SELECT total_changes() n').get()).toEqual(foreignBefore)
}, 30000)
