import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { v7 as uuidv7 } from 'uuid'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { LlamaServer, type RuntimeOwner } from '../llamaServer'
const fixture = vi.hoisted(() => ({
  dir: '',
  mode: 'local' as 'local' | 'cloud',
  model: 'fixture',
  endpoint: 'https://fixture.invalid/v1',
  count: vi.fn(),
  send: vi.fn(),
  cloud: vi.fn(),
  lease: vi.fn(),
  defaultDb: vi.fn(),
  settingsReader: null as null | ((connection?: unknown) => unknown),
  providerReader: null as null | ((id: string, connection?: unknown) => unknown)
}))
vi.mock('electron', () => ({
  app: { getPath: () => fixture.dir, getLocale: () => 'zh-CN' },
  BrowserWindow: {},
  net: { fetch: fixture.cloud }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../../events', () => ({ emit() {} }))
vi.mock('../../../db', () => ({
  onDatabaseClosing: () => () => {},
  getDb: fixture.defaultDb,
  getSqlite: () => {
    throw new Error('UNEXPECTED_GLOBAL_SQLITE')
  }
}))
vi.mock('../../settings', () => ({
  getSettings: (connection?: unknown) =>
    fixture.settingsReader
      ? fixture.settingsReader(connection)
      : { ai: { embedding: { mode: fixture.mode, providerId: 'provider', model: fixture.model } } }
}))
vi.mock('../providers', () => ({
  getProviderRow: (id: string, connection?: unknown) =>
    fixture.providerReader ? fixture.providerReader(id, connection) : { id: 'provider', baseUrl: fixture.endpoint },
  decryptKey: () => 'synthetic-key'
}))
// Engineering transport/session double only. Real model capacity evidence is a separate controller probe.
vi.mock('../localEmbedding', () => ({
  withEmbeddingSession: fixture.lease,
  withInstalledEmbeddingSession: (operation: (session: unknown) => Promise<unknown>, owner: { assertCurrent(): void }) => {
    owner.assertCurrent()
    return fixture.lease(operation)
  }
}))
vi.mock('../llamaRuntime', () => ({ runtimeManager: {} }))
import { embed, embedWithProfile } from '../embedding'
import { observeConfiguredCloudSpace, withCloudEmbeddingSession } from '../cloudEmbedding'
import { openKnowledgeReadSnapshot } from '../../knowledgeHealth/vault'
import { readEmbeddingResponse } from '../embeddingResponse'
import {
  localEmbeddingProfile,
  remoteEmbeddingProfile,
  freezeEmbeddingSpace,
  assertEmbeddingSpace,
  createEmbeddingCache,
  invalidateEmbeddingSpace,
  REMOTE_PROBE_INTERVAL_MS
} from '../embeddingProfile'
import { assertInputCapacity, countEmbeddingInput, serializeEmbeddingInput } from '../tokenizer'
import { EmbeddingProfileSchema } from '@shared/ragCore'
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { createPhysicalIndex } from '../../../db/vectorIndexes'
import type { LocalEmbeddingSession } from '../localEmbedding'
let connection: Database.Database
const root = { vaultId: 'vault', entityType: 'source' as const, entityId: 'source' }
let session: LocalEmbeddingSession
function settings() {
  connection
    .prepare("INSERT INTO settings(key,value) VALUES('ai',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .run(JSON.stringify({ embedding: { mode: fixture.mode, providerId: 'provider', model: fixture.model } }))
}
const request = () => ({
  connection,
  vaultId: 'vault',
  conversationId: null,
  kind: 'doc' as const,
  inputs: [{ text: '合成资料😀尾部', title: '测试', root }]
})
beforeEach(() => {
  fixture.dir = mkdtempSync(join(tmpdir(), 'jiwei-profile-'))
  mkdirSync(join(fixture.dir, 'vault'))
  writeFileSync(
    join(fixture.dir, 'jiwei-config.json'),
    JSON.stringify({ vaults: [{ id: 'vault', name: 'Fixture', path: join(fixture.dir, 'vault') }] })
  )
  connection = openKnowledgeConnection(join(fixture.dir, 'vault', 'jiwei.db'))
  connection.loadExtension(getLoadablePath())
  connection.pragma('foreign_keys=ON')
  registerPayloadFunctions(connection)
  migrate(drizzle(connection), { migrationsFolder: 'resources/migrations' })
  connection
    .prepare(
      "INSERT INTO providers(id,kind,name,base_url,created_at,updated_at) VALUES('provider','custom','Fixture','https://fixture.invalid/v1',1,1)"
    )
    .run()
  connection
    .prepare("INSERT INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES('source','Fixture','file','library',1,1,1)")
    .run()
  fixture.settingsReader = null
  fixture.providerReader = null
  fixture.defaultDb.mockReset().mockReturnValue(drizzle(connection))
  fixture.mode = 'local'
  fixture.model = 'fixture'
  fixture.endpoint = 'https://fixture.invalid/v1'
  settings()
  fixture.count.mockReset().mockImplementation(async () => ({ state: 'known', value: 10 }))
  fixture.send.mockReset().mockImplementation(async (inputs: string[]) => inputs.map(() => [2, ...Array(767).fill(0)]))
  fixture.cloud.mockReset()
  session = {
    assertCurrent: () => {},
    artifactHash: 'a'.repeat(64),
    runtimeHash: 'b'.repeat(64),
    configurationIdentity: 'engineering-session',
    maxInputTokens: { state: 'known', value: 8192 },
    count: fixture.count,
    embed: fixture.send
  }
  fixture.lease.mockReset().mockImplementation(async (operation: (s: LocalEmbeddingSession) => Promise<unknown>) => operation(session))
})
afterEach(() => {
  connection.close()
  rmSync(fixture.dir, { recursive: true, force: true })
})

function controlledCloudWire() {
  fixture.mode = 'cloud'
  settings()
  fixture.providerReader = () => ({ id: 'provider', baseUrl: fixture.endpoint, enabled: true })
  let direction = [1, 0, 0]
  const content = (input: string) => Array.from({ length: Math.ceil(input.length / 7) + 1 }, (_, index) => index)
  fixture.cloud.mockImplementation(async (url: string, init: { body: string }) => {
    const body = JSON.parse(init.body) as { content?: string; input?: string[]; model?: string }
    if (new URL(url).pathname === '/tokenize') return Response.json({ tokens: content(body.content!) })
    expect(new URL(url).pathname).toBe('/v1/embeddings')
    return Response.json({
      model: 'served-test-model',
      data: [{ index: 0, embedding: direction }],
      usage: { prompt_tokens: content(body.input![0]).length }
    })
  })
  return {
    drift: () => {
      direction = [0, 1, 0]
    }
  }
}

describe('frozen embedding owner with actual disposable SQLite and live T007 authorization', () => {
  it('uses only a freshly proved observed remote epoch on each connection', async () => {
    controlledCloudWire()
    const space = (await observeConfiguredCloudSpace(connection, { assertCurrent() {} }))!
    expect(space.profile).toMatchObject({
      model: { requested: 'fixture', served: 'served-test-model', identity: { state: 'opaque' } },
      outputDimension: 3,
      maxInputTokens: { state: 'known' }
    })
    const result = await embedWithProfile(request())
    expect(result).toMatchObject({ state: 'available', space, inputs: [{ text: 'title: 测试\n合成资料😀尾部' }], vectors: [[1, 0, 0]] })
    const reopened = openKnowledgeConnection(join(fixture.dir, 'vault', 'jiwei.db'))
    try {
      expect(() => assertEmbeddingSpace(reopened, space)).toThrow('EMBEDDING_SPACE_UNVERIFIED')
      const observedAgain = await observeConfiguredCloudSpace(reopened, { assertCurrent() {} })
      expect(observedAgain).toEqual(space)
      expect(() => assertEmbeddingSpace(reopened, space)).not.toThrow()
    } finally {
      reopened.close()
    }
  })

  it('uses exact single-input usage from the official OpenAI embedding endpoint without a second send', async () => {
    fixture.mode = 'cloud'
    fixture.model = 'text-embedding-3-small'
    fixture.endpoint = 'https://api.openai.com/v1'
    settings()
    connection.prepare("UPDATE providers SET base_url=? WHERE id='provider'").run(fixture.endpoint)
    fixture.providerReader = () => ({ id: 'provider', baseUrl: fixture.endpoint, enabled: true })
    fixture.cloud.mockImplementation(async (url: string, init: { body: string }) => {
      if (url !== fixture.endpoint + '/embeddings') return new Response(null, { status: 404 })
      const { input, model } = JSON.parse(init.body)
      expect(input).toHaveLength(1)
      expect(model).toBe('text-embedding-3-small')
      return Response.json({
        model,
        data: [{ index: 0, embedding: [1, ...Array(1535).fill(0)] }],
        usage: { prompt_tokens: Math.ceil(input[0].length / 4) }
      })
    })
    const space = (await observeConfiguredCloudSpace(connection, { assertCurrent() {} }))!
    expect(space.profile).toMatchObject({
      tokenizer: { id: 'cl100k_base' },
      outputDimension: 1536,
      maxInputTokens: { state: 'known', value: 8192 }
    })
    fixture.cloud.mockClear()
    const result = await embedWithProfile(request())
    expect(result).toMatchObject({
      state: 'available',
      inputs: [{ tokens: { state: 'known' } }]
    })
    expect(fixture.cloud).toHaveBeenCalledTimes(1)
    expect(JSON.parse(fixture.cloud.mock.calls[0][1].body).input).toEqual(['title: 测试\n合成资料😀尾部'])
    fixture.cloud.mockClear()
    await expect(embedWithProfile({ ...request(), inputs: [{ text: '举'.repeat(3000), root }] })).rejects.toThrow(
      'EMBEDDING_INPUT_OVERSIZE'
    )
    expect(fixture.cloud).not.toHaveBeenCalled()
  })

  it('admits the official DashScope embedding model from its single-input usage response', async () => {
    fixture.mode = 'cloud'
    fixture.model = 'text-embedding-v4'
    fixture.endpoint = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
    settings()
    connection.prepare("UPDATE providers SET kind='qwen',base_url=? WHERE id='provider'").run(fixture.endpoint)
    fixture.providerReader = () => ({ id: 'provider', kind: 'qwen', baseUrl: fixture.endpoint, enabled: true })
    fixture.cloud.mockImplementation(async (url: string, init: { body: string }) => {
      if (url !== 'https://dashscope.aliyuncs.com/compatible-mode/v1/embeddings') return new Response(null, { status: 404 })
      const body = JSON.parse(init.body)
      expect(body).toMatchObject({ model: 'text-embedding-v4', encoding_format: 'float' })
      expect(body.input).toHaveLength(1)
      const tokens = Math.ceil(Buffer.byteLength(body.input[0]) / 4)
      return Response.json({
        object: 'list',
        model: 'text-embedding-v4',
        data: [{ object: 'embedding', index: 0, embedding: [1, ...Array(1023).fill(0)] }],
        usage: { prompt_tokens: tokens, total_tokens: tokens }
      })
    })
    const space = await observeConfiguredCloudSpace(connection, { assertCurrent() {} })
    expect(space?.profile).toMatchObject({
      model: { requested: 'text-embedding-v4', served: 'text-embedding-v4' },
      outputDimension: 1024,
      maxInputTokens: { state: 'known', value: 8192 }
    })
    fixture.cloud.mockClear()
    const result = await embedWithProfile(request())
    expect(result).toMatchObject({
      state: 'available',
      inputs: [{ text: 'title: 测试\n合成资料😀尾部', tokens: { state: 'known', value: 9 } }],
      vectors: [[1, ...Array(1023).fill(0)]]
    })
    expect(fixture.cloud).toHaveBeenCalledTimes(1)
    expect(fixture.cloud.mock.calls[0][0]).toBe('https://dashscope.aliyuncs.com/compatible-mode/v1/embeddings')
    fixture.cloud.mockClear()
    await expect(embedWithProfile({ ...request(), inputs: [{ text: '举'.repeat(3000), root }] })).rejects.toThrow(
      'EMBEDDING_INPUT_OVERSIZE'
    )
    expect(fixture.cloud).not.toHaveBeenCalled()
  })

  it('keeps an admitted lookup current through a successful cloud vector probe renewal', async () => {
    controlledCloudWire()
    const space = (await observeConfiguredCloudSpace(connection, { assertCurrent() {} }))!
    const lookup = openKnowledgeReadSnapshot(connection, root.vaultId)!
    const now = Date.now() + REMOTE_PROBE_INTERVAL_MS + 1
    const time = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      await expect(
        withCloudEmbeddingSession(connection, space, { assertCurrent: lookup.check }, (session) => session.embed(['synthetic query']))
      ).resolves.toHaveLength(1)
      expect(connection.prepare('SELECT last_probe_at FROM embedding_compatibility_epochs WHERE id=?').pluck().get(space.epochId)).toBe(now)
      expect(lookup.current()).toBe(true)
      expect(() => assertEmbeddingSpace(connection, space)).not.toThrow()
    } finally {
      time.mockRestore()
    }
  })

  it('withdraws the selected remote epoch on same-model same-dimension drift before a document send', async () => {
    const wire = controlledCloudWire()
    const space = (await observeConfiguredCloudSpace(connection, { assertCurrent() {} }))!
    const time = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + REMOTE_PROBE_INTERVAL_MS + 1)
    try {
      wire.drift()
      fixture.cloud.mockClear()
      await expect(embedWithProfile(request())).rejects.toThrow('CLOUD_EMBEDDING_SPACE_CHANGED')
      expect(() => assertEmbeddingSpace(connection, space)).toThrow('EMBEDDING_SPACE_UNVERIFIED')
      expect(connection.prepare('SELECT state FROM embedding_compatibility_epochs WHERE id=?').get(space.epochId)).toEqual({
        state: 'drifted'
      })
      expect(fixture.cloud.mock.calls.some(([, options]) => options.body.includes(request().inputs[0].text))).toBe(false)
    } finally {
      time.mockRestore()
    }
  })

  it('withdraws a rate-limited remote epoch until the same space is verified again', async () => {
    controlledCloudWire()
    const space = (await observeConfiguredCloudSpace(connection, { assertCurrent() {} }))!
    fixture.cloud.mockResolvedValueOnce(new Response(null, { status: 429 }))
    await expect(embedWithProfile(request())).rejects.toThrow('CLOUD_EMBEDDING_DISCONNECTED')
    expect(() => assertEmbeddingSpace(connection, space)).toThrow('EMBEDDING_SPACE_UNVERIFIED')
    expect(connection.prepare('SELECT state FROM embedding_compatibility_epochs WHERE id=?').get(space.epochId)).toEqual({
      state: 'unverified'
    })
    expect(await observeConfiguredCloudSpace(connection, { assertCurrent() {} })).toEqual(space)
    expect(() => assertEmbeddingSpace(connection, space)).not.toThrow()
  })

  it('preserves private-input suppression after cloud embedding is admitted', async () => {
    controlledCloudWire()
    expect(await observeConfiguredCloudSpace(connection, { assertCurrent() {} })).toBeTruthy()
    connection.prepare("INSERT INTO conversations(id,incognito,created_at,updated_at) VALUES('cloud-private',1,1,1)").run()
    connection.prepare("UPDATE sources SET space='attachment' WHERE id='source'").run()
    connection
      .prepare("INSERT INTO conversation_attachments(conversation_id,source_id,created_at) VALUES('cloud-private','source',1)")
      .run()
    fixture.cloud.mockClear()
    for (const kind of ['query', 'doc'] as const)
      await expect(embedWithProfile({ ...request(), kind, conversationId: 'cloud-private' })).rejects.toThrow(
        'PRIVATE_CLOUD_EMBEDDING_FORBIDDEN'
      )
    expect(fixture.cloud).not.toHaveBeenCalled()
  })
  it('hashes/counts/sends exact final text and reuses scoped cache while query/doc share one profile', async () => {
    const doc = await embedWithProfile(request())
    expect(doc.state).toBe('available')
    if (doc.state !== 'available') throw new Error('expected result')
    expect(fixture.count).toHaveBeenCalledWith('title: 测试 | text: 合成资料😀尾部')
    expect(fixture.send).toHaveBeenCalledWith(['title: 测试 | text: 合成资料😀尾部'])
    expect(doc.vectors[0]).toHaveLength(768)
    expect(doc.vectors[0][0]).toBe(1)
    const repeated = await embedWithProfile(request())
    expect(repeated.state).toBe('available')
    expect(fixture.send).toHaveBeenCalledTimes(1)
    const query = await embedWithProfile({ ...request(), kind: 'query', inputs: [{ text: '问题' }] })
    if (query.state !== 'available') throw new Error('expected result')
    expect(query.space.profile.id).toBe(doc.space.profile.id)
    expect(query.space.epochId).toBe(doc.space.epochId)
    expect(query.inputs[0].text).toBe('task: search result | query: 问题')
    expect(Object.isFrozen(doc.space.profile.tokenizer)).toBe(true)
    expect(connection.prepare('SELECT count(*) n FROM embedding_cache_entries').get()).toEqual({ n: 1 })
  })
  it('rejects unknown and oversized final inputs before any embedding or cache write, without prefix slicing', async () => {
    fixture.count.mockResolvedValue({ state: 'known', value: 8193 })
    await expect(embedWithProfile(request())).rejects.toThrow('EMBEDDING_INPUT_OVERSIZE')
    expect(fixture.count.mock.calls[0][0]).toContain('尾部')
    expect(fixture.send).not.toHaveBeenCalled()
    fixture.count.mockResolvedValue({ state: 'unknown', value: null, reasonCode: 'unmeasured' })
    await expect(embedWithProfile(request())).rejects.toThrow('EMBEDDING_TOKEN_COUNT_UNKNOWN')
    session = { ...session, maxInputTokens: { state: 'unknown', value: null, reasonCode: 'unmeasured' } }
    await expect(embedWithProfile(request())).rejects.toThrow('EMBEDDING_CAPACITY_UNKNOWN')
    expect(connection.prepare('SELECT count(*) n FROM embedding_cache_entries').get()).toEqual({ n: 0 })
  })
  it('does not authorize local tokenizer/startup for an excluded root', async () => {
    connection.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
    await expect(embedWithProfile(request())).rejects.toThrow()
    expect(fixture.lease).not.toHaveBeenCalled()
    expect(fixture.count).not.toHaveBeenCalled()
  })
  it('rechecks permission after awaits, leaves no partial cache, and rejects stale cache authority', async () => {
    fixture.send.mockImplementationOnce(async () => {
      connection.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
      return [[1, ...Array(767).fill(0)]]
    })
    await expect(embedWithProfile(request())).rejects.toThrow('PERMISSION_CHANGED')
    expect(connection.prepare('SELECT count(*) n FROM embedding_cache_entries').get()).toEqual({ n: 0 })
  })
  it('does not persist incognito vectors and suppresses private cloud query/doc requests independent of hits', async () => {
    connection.prepare("INSERT INTO conversations(id,incognito,created_at,updated_at) VALUES('chat',1,1,1)").run()
    connection.prepare("UPDATE sources SET space='attachment' WHERE id='source'").run()
    connection.prepare("INSERT INTO conversation_attachments(conversation_id,source_id,created_at) VALUES('chat','source',1)").run()
    await expect(embedWithProfile({ ...request(), conversationId: 'chat' })).rejects.toThrow('PERSISTENT_INDEX_FORBIDDEN')
    const result = await embedWithProfile({ ...request(), conversationId: 'chat', kind: 'query' })
    expect(result.state).toBe('available')
    expect(connection.prepare('SELECT count(*) n FROM embedding_cache_entries').get()).toEqual({ n: 0 })
    fixture.mode = 'cloud'
    settings()
    for (const kind of ['query', 'doc'] as const) {
      await expect(embedWithProfile({ ...request(), kind, conversationId: 'chat', inputs: [] })).rejects.toThrow(
        'PRIVATE_CLOUD_EMBEDDING_FORBIDDEN'
      )
    }
    expect(fixture.cloud).not.toHaveBeenCalled()
  })
  it('records unknown served identity honestly, never admitting remote opaque space or cache', async () => {
    fixture.mode = 'cloud'
    settings()
    expect(await embedWithProfile(request())).toEqual({ state: 'vector_unavailable', reasonCode: 'OPAQUE_NO_ADMITTED_POLICY' })
    const profile = remoteEmbeddingProfile('provider', fixture.endpoint, 'same-name')
    const space = freezeEmbeddingSpace(connection, profile)
    expect(space.profile.model).toMatchObject({ served: null, identity: { state: 'opaque' } })
    expect(() => assertEmbeddingSpace(connection, space)).toThrow('EMBEDDING_SPACE_UNVERIFIED')
    expect(() => createPhysicalIndex(connection, space.profile.id, space.epochId, 0)).toThrow('EMBEDDING_SPACE_UNVERIFIED')
    expect(fixture.cloud).not.toHaveBeenCalled()
    if (profile.model.mode !== 'remote') throw new Error('remote expected')
    expect(
      EmbeddingProfileSchema.safeParse({ ...profile, model: { ...profile.model, identity: { state: 'pinned', revision: 'r1' } } }).success
    ).toBe(false)
  })
  it('separates endpoint/template/tokenizer/dimension/configuration and retains old dimension on candidate failure', () => {
    const profile = localEmbeddingProfile(session)
    const space = freezeEmbeddingSpace(connection, profile)
    for (const patch of [
      { queryInstruction: 'changed ' },
      { titleTemplate: '{title}: ' },
      { tokenizer: { ...profile.tokenizer, version: 'changed' } },
      { adapterVersion: 'different-runtime-slots' },
      { outputDimension: 512 }
    ]) {
      expect(freezeEmbeddingSpace(connection, { ...profile, ...patch }).profile.id).not.toBe(space.profile.id)
    }
    const remote = freezeEmbeddingSpace(connection, remoteEmbeddingProfile('provider', fixture.endpoint, 'same'))
    const changed = freezeEmbeddingSpace(connection, remoteEmbeddingProfile('provider', 'https://other.invalid/v1', 'same'))
    expect(changed.profile.id).not.toBe(remote.profile.id)
    const legacy = freezeEmbeddingSpace(connection, { ...profile, outputDimension: 512 })
    const old = createPhysicalIndex(connection, legacy.profile.id, legacy.epochId, 0)
    const candidate = createPhysicalIndex(connection, space.profile.id, space.epochId, 1)
    expect(old.table_name).not.toBe(candidate.table_name)
    expect([old.dimension, candidate.dimension]).toEqual([512, 768])
    const retained = new Float32Array(512)
    retained[0] = 1
    connection.prepare(`INSERT INTO ${old.table_name}(rowid,embedding) VALUES(1,?)`).run(Buffer.from(retained.buffer))
    const other = new Float32Array(768)
    other[1] = 1
    connection.prepare(`INSERT INTO ${candidate.table_name}(rowid,embedding) VALUES(1,?)`).run(Buffer.from(other.buffer))
    // Real immutable manifest/pointer transitions with engineering-only empty membership.
    const manifest = (physical: typeof old): string => {
      const id = uuidv7()
      const lexicalBinding = { state: 'unavailable' }
      const vectorBinding = {
        state: 'available',
        profileId: physical.embedding_profile_id,
        compatibilityEpoch: physical.compatibility_epoch,
        physicalIndexId: physical.id,
        generation: physical.generation,
        schemaHash: physical.schema_hash,
        memberHash: payloadHash('[]')
      }
      const memberHash = payloadHash(JSON.stringify({ lexicalBinding, vectorBinding, roots: [], projections: [], lexical: [] }))
      connection
        .prepare(
          `INSERT INTO index_manifests(id,member_hash,embedding_profile_id,compatibility_epoch,lexical_binding,vector_binding,strategy_hash,purpose,state,created_at)
        VALUES(?,?,?,?,?,?,?,'ingest','building',1)`
        )
        .run(
          id,
          memberHash,
          physical.embedding_profile_id,
          physical.compatibility_epoch,
          JSON.stringify(lexicalBinding),
          JSON.stringify(vectorBinding),
          payloadHash('strategy')
        )
      return id
    }
    const active = manifest(old)
    for (const state of ['candidate_ready', 'active'])
      connection.prepare('UPDATE index_manifests SET state=? WHERE id=?').run(state, active)
    connection.prepare("INSERT INTO active_index(key,manifest_id,sequence) VALUES('retrieval',?,1)").run(active)
    const failed = manifest(candidate)
    connection.prepare("UPDATE index_manifests SET state='failed' WHERE id=?").run(failed)
    expect(() => connection.prepare("UPDATE active_index SET manifest_id=?,sequence=2 WHERE key='retrieval'").run(failed)).toThrow(
      'ACTIVE_MANIFEST_INVALID'
    )
    expect(connection.prepare("SELECT manifest_id FROM active_index WHERE key='retrieval'").get()).toEqual({ manifest_id: active })
    const replacement = manifest(candidate)
    for (const state of ['candidate_ready', 'active'])
      connection.prepare('UPDATE index_manifests SET state=? WHERE id=?').run(state, replacement)
    connection.prepare("UPDATE active_index SET manifest_id=?,sequence=2 WHERE key='retrieval'").run(replacement)
    connection.prepare("UPDATE index_manifests SET state='superseded' WHERE id=?").run(active)
    assertEmbeddingSpace(connection, legacy)
    connection.prepare("UPDATE index_manifests SET state='active' WHERE id=?").run(active)
    connection.prepare("UPDATE active_index SET manifest_id=?,sequence=3 WHERE key='retrieval'").run(active)
    invalidateEmbeddingSpace(connection, space)
    expect(() => createPhysicalIndex(connection, space.profile.id, space.epochId, 2)).toThrow('EMBEDDING_SPACE_UNVERIFIED')
    expect(() => assertEmbeddingSpace(connection, legacy)).not.toThrow()
    expect(
      connection.prepare(`SELECT rowid,distance FROM ${old.table_name} WHERE embedding MATCH ? AND k=1`).get(Buffer.from(retained.buffer))
    ).toEqual({ rowid: 1, distance: 0 })
  })
  it('cache requires live source authority and exact scope, context, profile and epoch', async () => {
    const result = await embedWithProfile(request())
    if (result.state !== 'available') throw new Error('expected result')
    const cache = createEmbeddingCache(connection, 'vault')
    expect(cache.read(result.space, result.inputs[0], root, null)).not.toBeNull()
    expect(cache.read(result.space, { ...result.inputs[0], representationContextHash: 'c'.repeat(64) }, root, null)).toBeNull()
    expect(cache.read(result.space, result.inputs[0], { ...root, entityId: 'hidden' }, null)).toBeNull()
    invalidateEmbeddingSpace(connection, result.space)
    expect(() => cache.read(result.space, result.inputs[0], root, null)).toThrow('EMBEDDING_SPACE_UNVERIFIED')
  })
  it('serializes templates once including replacement-like Unicode text and honors exact boundary', async () => {
    const profile = localEmbeddingProfile(session)
    const input = serializeEmbeddingInput(profile, 'doc', '正文$&😀', '$&标题')
    expect(input.text).toBe('title: $&标题 | text: 正文$&😀')
    const counted = await countEmbeddingInput(input, async () => ({ state: 'known', value: 8192 }))
    expect(() => assertInputCapacity(profile, counted)).not.toThrow()
    expect(() => serializeEmbeddingInput(profile, 'doc', 'text', '', 'unrepresented context')).toThrow('EMBEDDING_TEMPLATE_UNSUPPORTED')
  })
  it('freezes caller inputs before awaits and commits no partial cache when a later send fails', async () => {
    const invocation = request()
    invocation.inputs.push({ text: 'second', title: 'title', root })
    fixture.count.mockImplementationOnce(async () => {
      invocation.inputs[1].text = 'mutated-after-invocation'
      return { state: 'known', value: 10 }
    })
    fixture.send.mockResolvedValueOnce([[1, ...Array(767).fill(0)]]).mockRejectedValueOnce(new Error('本地向量模型出错：HTTP 500'))
    await expect(embedWithProfile(invocation)).rejects.toThrow('HTTP 500')
    expect(fixture.send.mock.calls[1][0]).toEqual(['title: title | text: second'])
    expect(connection.prepare('SELECT count(*) n FROM embedding_cache_entries').get()).toEqual({ n: 0 })
  })
  it.each(['missing', 'duplicate', 'dimension', 'zero'] as const)(
    'rejects a later strict %s response without cache or payload persistence',
    async (failure) => {
      const invocation = request()
      invocation.inputs.push({ text: 'second synthetic document', title: 'title', root })
      const valid = { index: 0, embedding: [1, ...Array(767).fill(0)] }
      const invalid =
        failure === 'missing'
          ? []
          : failure === 'duplicate'
            ? [valid, valid]
            : [{ index: 0, embedding: failure === 'dimension' ? [1] : Array(768).fill(0) }]
      // Engineering session sends through the actual response owner; SQLite/cache/permissions are real.
      let calls = 0
      fixture.send.mockImplementation((inputs: string[]) =>
        readEmbeddingResponse(
          async () => ({ ok: true, status: 200, json: async () => ({ data: ++calls === 1 ? [valid] : invalid }) }),
          inputs.length,
          768
        )
      )
      const beforePayloads = connection.prepare('SELECT count(*) n FROM derived_payloads').get()
      await expect(embedWithProfile(invocation)).rejects.toThrow()
      expect(fixture.send).toHaveBeenCalledTimes(2)
      expect(connection.prepare('SELECT count(*) n FROM embedding_cache_entries').get()).toEqual({ n: 0 })
      expect(connection.prepare('SELECT count(*) n FROM derived_payloads').get()).toEqual(beforePayloads)
    }
  )
  it('binds same-provider-ID provenance to the actual supplied vault and keeps default wrappers/language isolated', async () => {
    const settingsOwner = await vi.importActual<typeof import('../../settings')>('../../settings')
    const providerOwner = await vi.importActual<typeof import('../providers')>('../providers')
    const { tr } = await import('../../../lib/messages')
    connection.prepare("INSERT INTO settings(key,value) VALUES('language','\"en\"')").run()
    expect(settingsOwner.getSettings().ai.embedding.model).toBe('fixture')
    expect(providerOwner.getProviderRow('provider').baseUrl).toBe('https://fixture.invalid/v1')
    expect(tr('中文', 'English')).toBe('English')
    mkdirSync(join(fixture.dir, 'second'))
    const second = openKnowledgeConnection(join(fixture.dir, 'second', 'jiwei.db'))
    try {
      second.loadExtension(getLoadablePath())
      second.pragma('foreign_keys=ON')
      registerPayloadFunctions(second)
      migrate(drizzle(second), { migrationsFolder: 'resources/migrations' })
      second
        .prepare(
          "INSERT INTO providers(id,kind,name,base_url,created_at,updated_at) VALUES('provider','custom','Second','https://second.invalid/v1',1,1)"
        )
        .run()
      second
        .prepare("INSERT INTO settings(key,value) VALUES('ai',?)")
        .run(JSON.stringify({ embedding: { mode: 'cloud', providerId: 'provider', model: 'second-model' } }))
      second.prepare("INSERT INTO settings(key,value) VALUES('language','\"zh-CN\"')").run()
      writeFileSync(
        join(fixture.dir, 'jiwei-config.json'),
        JSON.stringify({
          vaults: [
            { id: 'vault', name: 'Fixture', path: join(fixture.dir, 'vault') },
            { id: 'second', name: 'Second', path: join(fixture.dir, 'second') }
          ]
        })
      )
      expect(settingsOwner.getSettings(second).ai.embedding.model).toBe('second-model')
      expect(providerOwner.getProviderRow('provider', second).baseUrl).toBe('https://second.invalid/v1')
      expect(tr('中文', 'English')).toBe('English')
      fixture.settingsReader = (conn) => settingsOwner.getSettings(conn as Database.Database)
      fixture.providerReader = (id, conn) => providerOwner.getProviderRow(id, conn as Database.Database)
      expect(
        await embedWithProfile({
          connection: second,
          vaultId: 'second',
          conversationId: null,
          kind: 'query',
          inputs: [{ text: 'synthetic' }]
        })
      ).toEqual({ state: 'vector_unavailable', reasonCode: 'OPAQUE_NO_ADMITTED_POLICY' })
      const saved = second.prepare('SELECT profile FROM embedding_profiles').get() as { profile: string }
      expect(JSON.parse(saved.profile).model).toMatchObject({
        requested: 'second-model',
        served: null,
        endpointIdentity: payloadHash('https://second.invalid/v1')
      })
      expect(connection.prepare('SELECT count(*) n FROM embedding_profiles').get()).toEqual({ n: 0 })
      expect(tr('中文', 'English')).toBe('English')
      expect(fixture.cloud).not.toHaveBeenCalled()
    } finally {
      second.close()
    }
  })
  it('legacy cloud freezes endpoint/model/credential for the entire multi-batch invocation', async () => {
    fixture.mode = 'cloud'
    fixture.cloud.mockImplementation(async (_url, init) => {
      fixture.endpoint = 'https://changed.invalid/v1'
      fixture.model = 'changed'
      const input = JSON.parse(init.body).input as string[]
      return Response.json({ data: input.map((_, index) => ({ index, embedding: [1, ...Array(511).fill(0)] })) })
    })
    const result = await embed(
      Array.from({ length: 33 }, (_, i) => `synthetic-${i}`),
      'doc'
    )
    expect(result).toHaveLength(33)
    expect(fixture.cloud).toHaveBeenCalledTimes(3)
    for (const [url, init] of fixture.cloud.mock.calls) {
      expect(url).toBe('https://fixture.invalid/v1/embeddings')
      expect(JSON.parse(init.body).model).toBe('fixture')
      expect(init.headers.Authorization).toBe('Bearer synthetic-key')
    }
    expect(connection.prepare('SELECT count(*) n FROM embedding_profiles').get()).toEqual({ n: 0 })
  })
})

it.each(['tokenize', 'embed'] as const)(
  'managed stop rejects deferred %s response before child close and leaves no cache',
  async (phase) => {
    // Real LlamaServer/child/HTTP lifecycle. Only model/tokenizer payloads are engineering doubles.
    const runtime = { binary: process.execPath, directory: fixture.dir, variant: 'cpu' as const, legacy: false }
    const owner: RuntimeOwner = {
      ensure: async () => runtime,
      retain() {},
      release: async () => {},
      markHealthy: async () => {},
      fallback: async () => null,
      prepareVulkan: async () => {},
      onInstalled: () => () => {}
    }
    const managed = new LlamaServer(
      {
        service: 'embedding',
        args: () => [resolve('src/main/services/ai/__tests__/fixtures/llama-server.mjs'), '--fixture-ignore-term'],
        healthTimeoutMs: 500,
        computeMode: 'cpu',
        recover: false,
        publishStatus: false
      },
      owner
    )
    let url = ''
    let entered!: () => void
    const entering = new Promise<void>((done) => {
      entered = done
    })
    fixture.lease.mockImplementation((operation: (s: LocalEmbeddingSession) => Promise<unknown>) =>
      managed.run(async (address, assertCurrent: () => void) => {
        url = address
        const deferred = async () => {
          entered()
          await fetch(`${address}/wait`)
        }
        return operation({
          ...session,
          assertCurrent,
          count: async () => {
            if (phase === 'tokenize') await deferred()
            return { state: 'known', value: 10 }
          },
          embed: async () => {
            if (phase === 'embed') await deferred()
            return [[1, ...Array(767).fill(0)]]
          }
        })
      })
    )
    const result = embedWithProfile(request())
    // Observe rejection without turning an unexpected success into a rejected helper promise.
    const outcome = result.then(
      (value) => ({ value, error: null }),
      (error: unknown) => ({ value: null, error })
    )
    try {
      await entering
      await vi.waitFor(async () => {
        expect(await (await fetch(`${url}/pending`)).json()).toEqual({ count: 1 })
      })
      const stopping = managed.stop()
      // Child deliberately remains live and serves the deferred response after stop has invalidated the epoch.
      await fetch(`${url}/release`)
      const observed = await outcome
      expect(observed.error).toBeInstanceOf(Error)
      expect((observed.error as Error).message).toBe('本地模型服务已停止')
      expect(observed.value).toBeNull()
      expect(connection.prepare('SELECT count(*) n FROM embedding_cache_entries').get()).toEqual({ n: 0 })
      await fetch(`${url}/fixture-exit`)
      await stopping
    } finally {
      await managed.dispose()
    }
  }
)
