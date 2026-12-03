import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const state = vi.hoisted(() => ({
  db: null as ReturnType<typeof drizzle> | null,
  sqlite: null as Database.Database | null,
  dir: '',
  ready: true,
  failure: '' as string,
  inputs: [] as string[],
  generation: 0
}))
vi.mock('../../../db', async (original) => ({ ...(await original<object>()), getDb: () => state.db, getSqlite: () => state.sqlite }))
vi.mock('electron', () => ({
  app: { getPath: () => state.dir, getAppPath: () => process.cwd(), isPackaged: false, getLocale: () => 'en', once() {}, on() {} },
  BrowserWindow: { getAllWindows: () => [] }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../ai/localEmbedding', async (original) => ({
  ...(await original<object>()),
  withEmbeddingSession: async (operation: (session: LocalEmbeddingSession) => Promise<unknown>) => {
    if (!state.ready) throw new Error('CONTROLLED_MODEL_UNAVAILABLE')
    return operation(transport)
  },
  withInstalledEmbeddingSession: async (
    operation: (session: LocalEmbeddingSession) => Promise<unknown>,
    owner: { assertCurrent(): void }
  ) => {
    owner.assertCurrent()
    if (!state.ready) throw new Error('CONTROLLED_MODEL_UNAVAILABLE')
    return operation(transport)
  }
}))
import { LOCAL_EMBEDDING } from '@shared/ai'
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { retrieve } from '../../ai/retrieve'
import { createRequestReadSession } from '../../ai/requestReadSession'
import { freezeEmbeddingSpace, localEmbeddingProfile } from '../../ai/embeddingProfile'
import type { LocalEmbeddingSession } from '../../ai/localEmbedding'
import { publishSelectedCorpus, type SelectedFixtureRoot } from '../../ai/__tests__/selectedRetrievalFixture'
const vaultId = 'similarity-fixture'
const transport: LocalEmbeddingSession = {
  artifactHash: 'a'.repeat(64),
  runtimeHash: 'b'.repeat(64),
  configurationIdentity: 'similarity-fixture',
  maxInputTokens: { state: 'known', value: 8192 },
  assertCurrent() {},
  count: async () => ({ state: 'known', value: 10 }),
  embed: async (texts) => {
    state.inputs.push(...texts)
    if (
      state.failure === 'query-error' ||
      (state.failure === 'document-error' && texts.some((text) => !text.startsWith(LOCAL_EMBEDDING.queryPrefix)))
    )
      throw new Error('CONTROLLED_TRANSPORT_FAILURE')
    return texts.map(() => [1, ...Array(767).fill(0)])
  }
}
const roots: SelectedFixtureRoot[] = []
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'jiwei-similarity-selected-'))
  state.sqlite = openKnowledgeConnection(join(state.dir, 'jiwei.db'))
  state.sqlite.loadExtension(getLoadablePath())
  registerPayloadFunctions(state.sqlite)
  state.db = drizzle(state.sqlite)
  migrate(state.db, { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(state.dir, 'jiwei-config.json'),
    JSON.stringify({ dataDir: state.dir, vaults: [{ id: vaultId, name: 'Fixture', path: state.dir }] })
  )
  state.sqlite.prepare("INSERT INTO settings(key,value) VALUES('ai',?)").run(JSON.stringify({ embedding: { mode: 'local' } }))
  state.ready = true
  state.failure = ''
  state.inputs = []
  state.generation = 0
  roots.length = 0
})
afterEach(() => {
  state.sqlite?.close()
  rmSync(state.dir, { recursive: true, force: true })
})
function note(id: string, text: string, options: { excluded?: boolean; status?: 'active' | 'outdated'; vectors?: number[][] } = {}) {
  state
    .sqlite!.prepare('INSERT INTO notes(id,title,ai_excluded,status,learned_at,edited_at,created_at,updated_at) VALUES(?,?,?,?,1,1,1,1)')
    .run(id, `Title ${id}`, options.excluded ? 1 : 0, options.status ?? 'active')
  state
    .sqlite!.prepare(
      "INSERT INTO blocks(id,note_id,kind,section,position,text,hash,created_at,updated_at) VALUES(?,?,'paragraph','body',0,?,?,1,1)"
    )
    .run(`block-${id}`, id, text, payloadHash(text))
  if (!options.excluded)
    roots.push({
      root: { vaultId, entityType: 'note', entityId: id },
      units: [
        { nativeId: `block-${id}`, text, vectors: options.vectors?.map((values) => [...values, ...Array(768 - values.length).fill(0)]) }
      ]
    })
}
function publish(vectors = true) {
  const space = vectors ? freezeEmbeddingSpace(state.sqlite!, localEmbeddingProfile(transport)) : undefined
  publishSelectedCorpus(state.sqlite!, vaultId, roots, { space, generation: ++state.generation })
}
async function search(query: string, limit = 8, prefer?: string, ids?: string[]) {
  const readSession = createRequestReadSession(
    { connection: state.sqlite!, vaultId },
    {
      conversationId: null,
      requestedHardScope: ids ? ids.map((entityId) => ({ vaultId, entityType: 'note', entityId })) : null,
      purpose: 'semantic_judgment',
      sink: { type: 'local' },
      queryEmbeddingSink: null,
      constraints: [],
      currentSupplements: []
    }
  )
  try {
    return await retrieve(query, { type: 'all' }, limit, {}, prefer, undefined, { readSession })
  } finally {
    readSession.release()
  }
}

describe('selected retrieval similarity metadata', () => {
  it('uses the minimum actual projection distance, bounds cosine similarity and never recomputes returned documents', async () => {
    note('vector', 'Semantic evidence', {
      vectors: [
        [0.6, 0.8],
        [0.8, 0.6]
      ]
    })
    publish()
    const result = await search('topic')
    expect(result.hits).toHaveLength(1)
    expect(result.hits[0]).toMatchObject({ via: 'semantic' })
    expect(result.hits[0].sim).toBeCloseTo(0.8)
    expect(state.inputs).toHaveLength(1)
    expect(state.inputs[0]).toContain('topic')
    roots[0].units[0].vectors = [[1, ...Array(767).fill(0)]]
    publish()
    expect((await search('topic')).hits[0].sim).toBe(1)
    roots[0].units[0].vectors = [[-1, ...Array(767).fill(0)]]
    publish()
    expect((await search('topic')).hits[0].sim).toBe(0)
    expect(state.inputs).toHaveLength(3)
  })
  it('does not invent similarity or send eligible keyword documents when no selected vector binding exists', async () => {
    note('a', 'topic keyword evidence')
    note('b', 'topic other evidence')
    note('excluded', 'topic confidential', { excluded: true })
    publish(false)
    const result = await search('topic', 1)
    expect(result.hits).toHaveLength(1)
    expect(result.hits[0]).toMatchObject({ via: 'keyword' })
    expect(result.hits[0].sim).toBeUndefined()
    expect(result.hits.some((hit) => hit.parentId === 'excluded')).toBe(false)
    expect(state.inputs).toEqual([])
    expect(result.method).toBe('lexical')
  })
  it('returns all requested keyword hits without a per-document embedding batch or synthesized scores', async () => {
    note('a', 'topic keyword evidence')
    note('b', 'topic other evidence')
    publish(false)
    const result = await search('topic', 2)
    expect(result.hits).toHaveLength(2)
    expect(result.hits.every((hit) => hit.sim === undefined && hit.via === 'keyword')).toBe(true)
    expect(state.inputs).toEqual([])
  })
  it.each(['not-ready', 'query-error', 'document-error'])(
    'preserves keyword RRF/weight/prefer order with %s and never calls document embedding',
    async (failure) => {
      note('a', 'topic evidence about apples', { status: 'outdated' })
      note('b', 'topic evidence about bananas')
      note('outside', 'Unrelated indexed material', { vectors: [[1, 0]] })
      publish()
      state.ready = false
      const baseline = await search('topic', 2, 'a', ['a', 'b'])
      state.ready = failure !== 'not-ready'
      state.failure = failure
      const result = await search('topic', 2, 'a', ['a', 'b'])
      expect(result.hits.map(({ ownerId, score, via }) => ({ ownerId, score, via }))).toEqual(
        baseline.hits.map(({ ownerId, score, via }) => ({ ownerId, score, via }))
      )
      expect(result.hits).toHaveLength(2)
      expect(result.hits.every((hit) => hit.sim === undefined)).toBe(true)
      expect(state.inputs.every((input) => input.startsWith(LOCAL_EMBEDDING.queryPrefix))).toBe(true)
    }
  )
})
