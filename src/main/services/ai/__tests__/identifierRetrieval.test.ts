import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { v7 as uuidv7 } from 'uuid'

const fixture = vi.hoisted(() => ({
  directory: '',
  connection: null as Database.Database | null,
  db: null as ReturnType<typeof drizzle> | null,
  fork: null as (() => unknown) | null
}))
vi.mock('electron', () => ({
  app: { getPath: () => fixture.directory, getAppPath: () => process.cwd(), isPackaged: false, getLocale: () => 'en', on() {}, once() {} },
  BrowserWindow: { getAllWindows: () => [] },
  utilityProcess: {
    fork: () => {
      if (!fixture.fork) throw new Error('UNEXPECTED_TEST_WORKER')
      return fixture.fork()
    }
  }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../../db', async (original) => ({
  ...(await original<object>()),
  getSqlite: () => fixture.connection,
  getDb: () => fixture.db
}))
vi.mock('../../../events', () => ({ emit() {}, onMainEvent: () => () => {} }))
vi.mock('../../jobs', async (original) => ({ ...(await original<object>()), enqueue() {}, registerJobKind() {} }))

import { exactTerms } from '../../../lib/fts'
import { exactNormalizedLexicalMatch } from '../../../lib/lexical'
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import * as readQueries from '../../../db/readQuery'
import { readRetrievalDataStamp, validateRepresentationMetadata } from '../../../db/representationMetadata'
import { payloadHash, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { SourceIRSchema } from '@shared/ragCore'
import { createRequestReadSession, type RequestReadSession } from '../requestReadSession'
import { chatStorage } from '../chatStorage'
import { searchKnowledge } from '../knowledgeSearch'
import { selectedCandidates, RETRIEVAL } from '../retrievalCandidates'
import { retrieve, retrievalFeedback } from '../retrieve'
import { publishSelectedCorpus } from './selectedRetrievalFixture'
import { RepresentationStore } from '../representationStore'
import * as knowledgeAccess from '../../knowledgeHealth/access'
import * as workerHost from '../../jobs'
import { configureInstalledTextProjection } from '../../parsers/textProjection'
import { runLexicalSearch, type LexicalSearchRequest } from '../../../../worker/lexical'
import {
  runEvidenceChunks,
  runRepresentationMetadataCheck,
  runLookupManifest,
  runLookupMembers,
  type EvidenceChunkRequest,
  type RepresentationMetadataRequest,
  type LookupManifestRequest,
  type LookupMembersRequest
} from '../../../../worker/evidenceChunks'

const vaultId = 'identifier-fixture'
const root = { vaultId, entityType: 'source' as const, entityId: 'identifiers' }
const readers: RequestReadSession[] = []

beforeEach(() => {
  fixture.directory = mkdtempSync(join(tmpdir(), 'jiwei-identifier-'))
  fixture.connection = openKnowledgeConnection(join(fixture.directory, 'jiwei.db'))
  fixture.connection.loadExtension(getLoadablePath())
  registerPayloadFunctions(fixture.connection)
  fixture.db = drizzle(fixture.connection)
  migrate(fixture.db, { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(fixture.directory, 'jiwei-config.json'),
    JSON.stringify({ dataDir: fixture.directory, vaults: [{ id: vaultId, name: 'Fixture', path: fixture.directory }] })
  )
  fixture.connection
    .prepare("INSERT INTO conversations(id,title,scope,incognito,created_at,updated_at) VALUES('chat','Fixture',?,0,1,1)")
    .run(JSON.stringify({ type: 'all' }))
})

afterEach(() => {
  for (const reader of readers.splice(0)) reader.release()
  fixture.connection?.close()
  rmSync(fixture.directory, { recursive: true, force: true })
})

function publish(texts: string[]) {
  const connection = fixture.connection!
  connection
    .prepare(
      "INSERT INTO sources(id,title,kind,space,ai_excluded,accessed_at,created_at,updated_at) VALUES(?,'Fixture','file','library',0,1,1,1)"
    )
    .run(root.entityId)
  const insert = connection.prepare(
    "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES(?,?,?,'paragraph','{}',?,?,1,1)"
  )
  const units = texts.map((text, ordinal) => {
    const nativeId = `identifier-${ordinal}`
    insert.run(nativeId, root.entityId, ordinal, text, payloadHash(text))
    return { nativeId, text }
  })
  return publishSelectedCorpus(connection, vaultId, [{ root, units }])
}

function openReader(query?: NonNullable<Parameters<typeof createRequestReadSession>[2]>['query']) {
  const reader = createRequestReadSession(
    { connection: fixture.connection!, vaultId },
    {
      requestedHardScope: [root],
      conversationId: 'chat',
      purpose: 'semantic_judgment',
      sink: { type: 'local' },
      queryEmbeddingSink: null,
      constraints: [],
      currentSupplements: []
    },
    { query }
  )
  readers.push(reader)
  return reader
}

function lexicalResult(query: string) {
  const reader = openReader()
  const candidates = selectedCandidates(reader, { type: 'items', notes: [], sources: [root.entityId] }, {}, {})
  const result = candidates.lexical(query)
  return { ...result, texts: candidates.hydrate(result.exact).map((item) => item.unit.text) }
}
const exactEvidence = (query: string) => lexicalResult(query).texts

function dispatchWorkerReads(dispatch: (task: string, payload: unknown) => Promise<unknown>) {
  const child = Object.assign(new EventEmitter(), {
    postMessage(message: { id: string; task?: string; payload: unknown }) {
      if (!message.task) return
      void dispatch(message.task, message.payload).then(
        (result) => child.emit('message', { id: message.id, ok: true, result }),
        (error: Error) => child.emit('message', { id: message.id, ok: false, error: error.message })
      )
    }
  })
  fixture.fork = () => child
  return () => {
    child.emit('exit', 0)
    fixture.fork = null
  }
}

it('plans durable membership once for admission and revalidates before exposing the session', () => {
  publish(['XJ-017 retained evidence.'])
  const connection = fixture.connection!,
    prepare = connection.prepare.bind(connection),
    planMembership = vi.fn(),
    manifests = vi.spyOn(RepresentationStore.prototype, 'getManifest'),
    spy = vi.spyOn(connection, 'prepare').mockImplementation((sql) => {
      const statement = prepare(sql)
      if (sql.startsWith('SELECT e.chunk_revision_id,e.id FROM') && sql.includes('manifest_lexical_members')) {
        const all = statement.all.bind(statement)
        statement.all = (...bindings: unknown[]) => {
          const rows = all(...bindings)
          planMembership()
          return rows
        }
      }
      return statement
    })
  try {
    const reader = openReader()
    expect(reader.durable?.scope.members).toHaveLength(1)
    expect(planMembership).toHaveBeenCalledTimes(2)
    // Load for the scope, the new reader pin, and the independent recheck.
    expect(manifests).toHaveBeenCalledTimes(3)
  } finally {
    spy.mockRestore()
    manifests.mockRestore()
  }
})

it('reuses verified metadata across title routing and facets, while enforcing live revocation', () => {
  publish(['XJ-017 retained evidence.', 'XJ-018 second evidence.'])
  const reader = openReader(),
    connection = fixture.connection!
  validateRepresentationMetadata(connection)
  const capture = vi.spyOn(connection, 'prepare')
  const fullMetadataScans = () =>
    capture.mock.calls.filter(([sql]) => sql === 'SELECT ordered_span_refs,relations FROM retrieval_chunk_revisions').length
  try {
    const candidates = selectedCandidates(reader, { type: 'all' }, {}, {})
    const first = candidates.lexical('XJ-017'),
      second = candidates.lexical('XJ-018')
    const titled = candidates.lexical('Fixture XJ-017')
    expect(first.exact).toHaveLength(1)
    expect(second.exact).toHaveLength(1)
    expect(titled.title).toHaveLength(2)
    expect(fullMetadataScans()).toBe(0)
    expect(candidates.hydrate(first.exact).map((row) => row.unit.text)).toEqual(['XJ-017 retained evidence.'])
    connection.prepare('UPDATE sources SET ai_excluded=1 WHERE id=?').run(root.entityId)
    expect(() => candidates.lexical('XJ-017')).toThrow()
    connection.prepare('UPDATE sources SET ai_excluded=0 WHERE id=?').run(root.entityId)
    const next = openReader()
    expect(fullMetadataScans()).toBeGreaterThan(0)
    capture.mockClear()
    const fresh = selectedCandidates(next, { type: 'all' }, {}, {})
    expect(fresh.lexical('XJ-018').exact).toHaveLength(1)
    expect(fullMetadataScans()).toBe(0)
  } finally {
    capture.mockRestore()
  }
})

it('keeps title routing and candidate membership current through the lexical read snapshot', () => {
  publish(['XJ-017 retained evidence.', 'XJ-018 second evidence.'])
  const connection = fixture.connection!
  connection.pragma('journal_mode=WAL')
  connection.prepare('UPDATE sources SET title=? WHERE id=?').run('Calibration catalogue', root.entityId)
  const candidates = selectedCandidates(openReader(), { type: 'all' }, {}, {}),
    writer = openKnowledgeConnection(connection.name),
    prepare = connection.prepare.bind(connection),
    epoch = connection.prepare('SELECT epoch FROM access_policy_revision WHERE singleton=1').get()
  let updateDuringSelection = false
  const observe = vi.spyOn(connection, 'prepare').mockImplementation((sql) => {
    const statement = prepare(sql)
    if (sql.startsWith('WITH owned AS MATERIALIZED')) {
      const all = statement.all.bind(statement)
      statement.all = (...parameters: unknown[]) => {
        const candidates = all(...parameters)
        if (updateDuringSelection) writer.prepare('UPDATE sources SET title=? WHERE id=?').run('New catalogue title', root.entityId)
        return candidates
      }
    }
    return statement
  })
  try {
    expect(candidates.lexical('Calibration catalogue').title).toHaveLength(2)
    updateDuringSelection = true
    expect(() => candidates.lexical('Calibration catalogue')).toThrow('KNOWLEDGE_READ_CHANGED')
    expect(connection.prepare('SELECT epoch FROM access_policy_revision WHERE singleton=1').get()).toEqual(epoch)
    expect(connection.pragma('query_only', { simple: true })).toBe(0)
    updateDuringSelection = false
    const current = selectedCandidates(openReader(), { type: 'all' }, {}, {})
    expect(current.lexical('Calibration catalogue').title).toEqual([])
    expect(current.lexical('New catalogue title').title).toHaveLength(2)
  } finally {
    observe.mockRestore()
    writer.close()
  }
})

it('ranks admitted lexical entries using indexed membership and index-only payload checks', () => {
  const { bundles } = publish(['XJ-017 retained evidence.', 'AB-123 second evidence.'])
  const connection = fixture.connection!,
    candidates = selectedCandidates(openReader(), { type: 'all' }, {}, {}),
    prepare = connection.prepare.bind(connection)
  let plan: string[] = []
  const observe = vi.spyOn(connection, 'prepare').mockImplementation((sql) => {
    const statement = prepare(sql)
    if (sql.startsWith('WITH owned AS MATERIALIZED')) {
      const all = statement.all.bind(statement)
      statement.all = (...parameters: unknown[]) => {
        plan = (prepare('EXPLAIN QUERY PLAN ' + sql).all(...parameters) as { detail: string }[]).map(({ detail }) => detail)
        return all(...parameters)
      }
    }
    return statement
  })
  try {
    expect(candidates.lexical('XJ-017').exact).toEqual(['chunk:' + bundles[0].units[0].chunkId])
    expect(plan).toContainEqual(expect.stringContaining('manifest_lexical_members_u0 (manifest_id=? AND lexical_entry_id=?)'))
    expect(plan).toContainEqual(expect.stringMatching(/^SEARCH p USING COVERING INDEX .*\(id=\? AND scope_key=\? AND content_hash=\?\)/))
    expect(plan).toContainEqual(expect.stringMatching(/^SEARCH a USING COVERING INDEX .*\(id=\? AND scope_key=\?\)/))
  } finally {
    observe.mockRestore()
  }
})

it('routes titles from the admitted lookup catalog and rereads them after a same-policy write', () => {
  publish(['XJ-017 retained evidence.', 'AB-123 second evidence.'])
  const connection = fixture.connection!,
    input = {
      requestedHardScope: null,
      conversationId: null,
      purpose: 'semantic_judgment' as const,
      sink: { type: 'local' as const },
      queryEmbeddingSink: null,
      constraints: [],
      currentSupplements: []
    }
  const reader = createRequestReadSession({ connection, vaultId }, input, { query: { text: 'Fixture' }, reuseStableCorpus: true })
  readers.push(reader)
  const createAccess = knowledgeAccess.createKnowledgeAccess,
    titleReads = vi.fn(),
    observe = vi.spyOn(knowledgeAccess, 'createKnowledgeAccess').mockImplementation((...args) => {
      const access = createAccess(...args)
      return {
        ...access,
        visibleMetadata: (...readArgs) => {
          titleReads()
          return access.visibleMetadata(...readArgs)
        }
      }
    })
  try {
    const candidates = selectedCandidates(reader, { type: 'all' }, {}, {}),
      original = candidates.lexical('Fixture')
    expect(original.title).toHaveLength(2)
    expect(candidates.lexical('Fixture XJ-017').title).toEqual(original.title)
    expect(titleReads).not.toHaveBeenCalled()

    const policy = connection.prepare('SELECT epoch FROM access_policy_revision').pluck().get()
    connection.prepare('UPDATE sources SET title=? WHERE id=?').run('Renamed title', root.entityId)
    expect(connection.prepare('SELECT epoch FROM access_policy_revision').pluck().get()).toBe(policy)
    expect(candidates.lexical('Fixture').title).toEqual([])
    expect(candidates.lexical('Renamed title').title).toEqual(original.title)
    expect(titleReads).toHaveBeenCalledOnce()

    const fresh = createRequestReadSession({ connection, vaultId }, input, { query: { text: 'Renamed title' }, reuseStableCorpus: true })
    readers.push(fresh)
    const renamed = selectedCandidates(fresh, { type: 'all' }, {}, {})
    expect(renamed.lexical('Fixture').title).toHaveLength(0)
    expect(renamed.lexical('Renamed title').title).toEqual(original.title)
    expect(titleReads).toHaveBeenCalledOnce()
  } finally {
    observe.mockRestore()
  }
})

it('ranks the same authorized partitions on a read-only worker connection and rejects a stale reply', async () => {
  publish(['XJ-017 齿轮 retained evidence.', 'AB-123 齿轮 second evidence.'])
  const connection = fixture.connection!
  connection.pragma('journal_mode=WAL')
  const reader = openReader(),
    candidates = selectedCandidates(reader, { type: 'all' }, {}, { priorityIds: { notes: [], sources: [root.entityId] } }),
    writer = openKnowledgeConnection(connection.name),
    query = 'Fixture XJ-017 齿轮'
  let afterRead = () => {
    const overlap = openReader()
    overlap.release()
  }
  const dispatch = vi.spyOn(workerHost, 'runInWorker').mockImplementation(async <T>(task: string, payload: unknown) => {
    expect(task).toBe('lexicalSearch')
    const request = payload as LexicalSearchRequest
    expect(request.queries).toHaveLength(2)
    const rows = await runLexicalSearch(request, new AbortController().signal)
    afterRead()
    return rows as T
  })
  try {
    const baseline = candidates.lexical(query)
    expect(baseline.exact).toHaveLength(1)
    expect(baseline.short).toHaveLength(2)
    expect(baseline.title).toHaveLength(2)
    expect(await candidates.lexicalInWorker(query, {})).toEqual(baseline)
    expect(dispatch).toHaveBeenCalledTimes(1)
    const epoch = writer.prepare('SELECT epoch FROM access_policy_revision').pluck().get()
    afterRead = () => {
      writer.prepare("UPDATE sources SET title='Renamed catalogue' WHERE id=?").run(root.entityId)
    }
    await expect(candidates.lexicalInWorker(query, {}, undefined, performance.now() + 5_000)).rejects.toThrow('KNOWLEDGE_READ_CHANGED')
    expect(writer.prepare('SELECT epoch FROM access_policy_revision').pluck().get()).toBe(epoch)
    const current = selectedCandidates(openReader(), { type: 'all' }, {}, { priorityIds: { notes: [], sources: [root.entityId] } })
    const controller = new AbortController()
    afterRead = () => controller.abort(new Error('LEXICAL_CALLER_ABORTED'))
    await expect(current.lexicalInWorker(query, {}, controller.signal)).rejects.toThrow('LEXICAL_CALLER_ABORTED')
    afterRead = () => {
      writer.prepare("DELETE FROM index_pins WHERE owner_type='reader' AND owner_id=?").run(reader.requestId)
    }
    await expect(candidates.lexicalInWorker(query, {})).rejects.toThrow('READER_PIN_RELEASED')
  } finally {
    dispatch.mockRestore()
    writer.close()
  }
})

it('keeps a worker retrieval current while the live assistant saves its streaming progress', async () => {
  const text = 'XJ-017 retained evidence.'
  publish([text])
  const db = fixture.connection!,
    storage = chatStorage(db),
    messageId = 'streaming-assistant',
    signal = new AbortController().signal
  storage.insertMessage({ id: messageId, conversationId: 'chat', role: 'assistant', status: 'streaming', createdAt: 1, updatedAt: 1 })
  const close = storage.beginOutput(messageId, new AbortController()),
    candidates = selectedCandidates(openReader(), { type: 'all' }, {}, {})
  let tick = 1
  const stopWorker = dispatchWorkerReads(async (task, payload) => {
    const rows =
      task === 'lexicalSearch'
        ? await runLexicalSearch(payload as LexicalSearchRequest, signal)
        : await runEvidenceChunks(payload as EvidenceChunkRequest, signal)
    storage.flushOutputProgress(messageId, { content: `Part ${++tick}`, reasoning: null, steps: '[]', updatedAt: tick })
    return rows
  })
  try {
    const keys = (await candidates.lexicalInWorker('XJ-017', {})).exact
    expect(keys).toHaveLength(1)
    await expect(candidates.hydrateInWorker(keys)).resolves.toMatchObject([{ unit: { text } }])
    expect(db.prepare('SELECT content,status FROM messages WHERE id=?').get(messageId)).toEqual({ content: 'Part 3', status: 'streaming' })
    db.exec(`CREATE TEMP TRIGGER streaming_progress_changes_source AFTER UPDATE OF content ON messages
      BEGIN UPDATE sources SET title='Changed by trigger' WHERE id='identifiers'; END`)
    await expect(candidates.lexicalInWorker('XJ-017', {})).rejects.toThrow('KNOWLEDGE_READ_CHANGED')
  } finally {
    stopWorker()
    close()
  }
})

it('reads lexical candidates from a fresh snapshot after one local write during a worker reply', async () => {
  publish(['XJ-017 retained evidence.'])
  const db = fixture.connection!,
    reader = openReader(),
    candidates = selectedCandidates(reader, { type: 'all' }, {}, {}),
    snapshots: string[] = []
  db.exec('CREATE TEMP TABLE background_progress (completed INTEGER)')
  let alwaysWrite = false
  const stopWorker = dispatchWorkerReads(async (task, payload) => {
    expect(task).toBe('lexicalSearch')
    const request = payload as LexicalSearchRequest,
      rows = await runLexicalSearch(request, new AbortController().signal)
    snapshots.push(request.snapshotId)
    expect(request.requestId).toBe(reader.requestId)
    if (snapshots.length === 1 || alwaysWrite) db.prepare('INSERT INTO background_progress VALUES(?)').run(snapshots.length)
    return rows
  })
  try {
    const baseline = candidates.lexical('XJ-017'),
      deadline = performance.now() + 5_000
    await expect(candidates.lexicalInWorker('XJ-017', {}, undefined, deadline)).resolves.toEqual(baseline)
    expect(snapshots).toHaveLength(2)
    expect(new Set(snapshots).size).toBe(2)
    alwaysWrite = true
    await expect(candidates.lexicalInWorker('XJ-017', {}, undefined, deadline)).rejects.toThrow('KNOWLEDGE_READ_CHANGED')
    expect(snapshots).toHaveLength(4)
  } finally {
    stopWorker()
  }
})

it('rehydrates the pinned evidence after one local write during its worker reply', async () => {
  const text = 'XJ-017 retained evidence.'
  publish([text])
  const db = fixture.connection!
  db.exec('CREATE TEMP TABLE background_progress (completed INTEGER)')
  const reader = openReader(),
    candidates = selectedCandidates(reader, { type: 'all' }, {}, {}),
    keys = candidates.lexical('XJ-017').exact
  let reads = 0,
    keepWriting = false
  const stopWorker = dispatchWorkerReads(async (task, payload) => {
    expect(task).toBe('evidenceChunks')
    const request = payload as EvidenceChunkRequest
    expect(request.context.requestId).toBe(reader.requestId)
    const rows = await runEvidenceChunks(request, new AbortController().signal)
    if (++reads === 1 || keepWriting) db.prepare('INSERT INTO background_progress VALUES(?)').run(reads)
    return rows
  })
  try {
    await expect(candidates.hydrateInWorker(keys, undefined, performance.now() + 5_000)).resolves.toMatchObject([{ unit: { text } }])
    expect(reads).toBe(2)
    expect(reader.released).toBe(false)
    keepWriting = true
    const next = selectedCandidates(reader, { type: 'all' }, {}, {})
    await expect(next.hydrateInWorker(keys, undefined, performance.now() + 5_000)).rejects.toThrow('KNOWLEDGE_READ_CHANGED')
    expect(reads).toBe(4)
    expect(reader.released).toBe(true)
  } finally {
    stopWorker()
  }
})

it('reuses verified source structure for the same lookup while requiring a live reader pin', async () => {
  const text = 'XJ-017 retained evidence. ' + 'study paragraph '.repeat(8000)
  const { manifest } = publish([text])
  const db = fixture.connection!,
    store = new RepresentationStore({ connection: db, vaultId })
  let latest: EvidenceChunkRequest | undefined
  const stopWorker = dispatchWorkerReads(async (task, payload) => {
    const signal = new AbortController().signal
    if (task === 'lookupManifest') return runLookupManifest(payload as LookupManifestRequest, signal)
    expect(task).toBe('evidenceChunks')
    latest = payload as EvidenceChunkRequest
    expect(latest.lookupManifestReceipt).toBeDefined()
    return runEvidenceChunks(latest, signal)
  })
  const parses = vi.spyOn(SourceIRSchema, 'parse')
  try {
    const reader = openReader(),
      candidates = selectedCandidates(reader, { type: 'all' }, {}, {})
    await store.prepareLookupManifest(manifest.ref)
    const keys = candidates.lexical('XJ-017').exact
    expect(keys).toHaveLength(1)
    parses.mockClear()
    const first = await candidates.hydrateInWorker(keys)
    expect(first[0]?.unit.text).toBe(text)
    expect(parses).toHaveBeenCalledTimes(1)
    const repeat = openReader(),
      repeated = selectedCandidates(repeat, { type: 'all' }, {}, {})
    expect((await repeated.hydrateInWorker(keys)).map((item) => item.unit)).toEqual(first.map((item) => item.unit))
    expect(parses).toHaveBeenCalledTimes(1)
    reader.release()
    repeat.release()
    await expect(runEvidenceChunks(latest!, new AbortController().signal)).rejects.toThrow('READER_PIN_RELEASED')
    expect(parses).toHaveBeenCalledTimes(1)
  } finally {
    parses.mockRestore()
    stopWorker()
  }
})

it.each([false, true])('reads the selected body outside Main and denies a revoked reply (revoke=%s)', async (revoke) => {
  publish(['XJ-017 retained evidence.', 'AB-123 other evidence.'])
  const db = fixture.connection!,
    prepare = db.prepare.bind(db),
    oldType = Object.getOwnPropertyDescriptor(process, 'type')
  db.pragma('journal_mode=WAL')
  const writer = openKnowledgeConnection(db.name)
  Object.defineProperty(process, 'type', { configurable: true, value: 'browser' })
  const observe = vi.spyOn(db, 'prepare')
  let decoded = 0
  const stopWorker = dispatchWorkerReads(async (task, payload) => {
    const signal = new AbortController().signal
    if (task === 'lexicalSearch') return runLexicalSearch(payload as LexicalSearchRequest, signal)
    if (task === 'representationMetadata') return runRepresentationMetadataCheck(payload as RepresentationMetadataRequest, signal)
    if (task === 'lookupManifest') return runLookupManifest(payload as LookupManifestRequest, signal)
    if (task === 'lookupMembers') return runLookupMembers(payload as LookupMembersRequest, signal)
    expect(task).toBe('evidenceChunks')
    const result = await runEvidenceChunks(payload as EvidenceChunkRequest, signal)
    expect(result.flatMap(({ units }) => units).some(({ text }) => text === 'XJ-017 retained evidence.')).toBe(true)
    decoded++
    if (revoke) writer.prepare('UPDATE sources SET ai_excluded=1 WHERE id=?').run(root.entityId)
    return result
  })
  try {
    const selected = openReader()
    const result = retrieve('XJ-017', { type: 'all' }, 1, {}, null, undefined, { readSession: selected })
    if (revoke) {
      await expect(result).rejects.toThrow('READ_SESSION_POLICY_CHANGED')
      expect(selected.released).toBe(true)
    } else expect((await result).hits[0]).toMatchObject({ parentId: root.entityId, text: 'XJ-017 retained evidence.' })
    expect(observe.mock.calls.filter(([sql]) => sql.includes('FROM parser_artifacts WHERE revision_id=?'))).toEqual([])
    expect(prepare("SELECT count(*) AS n FROM index_pins WHERE owner_type='reader'").get()).toEqual({ n: revoke ? 0 : 1 })
    expect(decoded).toBe(1)
    if (!revoke) {
      selected.release()
      writer.prepare("UPDATE sources SET title='Committed current title' WHERE id=?").run(root.entityId)
      observe.mockClear()
      const retry = await searchKnowledge('XJ-017', { type: 'all' }, 1, undefined)
      expect(retry.hits[0]).toMatchObject({ title: 'Committed current title', text: 'XJ-017 retained evidence.' })
      expect(
        observe.mock.calls.filter(([sql]) => sql.startsWith('SELECT ordered_span_refs,relations FROM retrieval_chunk_revisions'))
      ).toEqual([])
      expect(prepare("SELECT count(*) AS n FROM index_pins WHERE owner_type='reader'").get()).toEqual({ n: 0 })
    }
  } finally {
    stopWorker()
    observe.mockRestore()
    writer.close()
    if (oldType) Object.defineProperty(process, 'type', oldType)
    else Reflect.deleteProperty(process, 'type')
  }
})

it('reuses clean lexical input checks across readers and rechecks same-epoch FTS changes', async () => {
  const { bundles } = publish(['XJ-017 retained evidence.', 'AB-123 second evidence.'])
  const connection = fixture.connection!
  connection.pragma('journal_mode=WAL')
  const writer = openKnowledgeConnection(connection.name),
    reads = vi.spyOn(readQueries, 'readQuery'),
    dispatch = vi.spyOn(workerHost, 'runInWorker').mockImplementation(async <T>(task: string, payload: unknown) => {
      expect(task).toBe('lexicalSearch')
      return (await runLexicalSearch(payload as LexicalSearchRequest, new AbortController().signal)) as T
    })
  const scope = { type: 'all' } as const
  const checks = () => reads.mock.calls.filter(([db, sql]) => db.readonly && sql.includes('LEXICAL_FTS_UNAVAILABLE')).length
  const [{ chunkId: first }, { chunkId: second }] = bundles[0].units
  try {
    const initial = openReader()
    const candidates = selectedCandidates(initial, scope, {}, {})
    expect((await candidates.lexicalInWorker('XJ-017', {})).exact).toEqual(['chunk:' + first])
    expect(checks()).toBe(1)
    expect(reads.mock.calls.some(([db, sql]) => db.readonly && sql.includes('titles_ranked AS'))).toBe(false)
    reads.mockClear()
    const keywords = candidates.lexical('retained evidence')
    expect(keywords.keyword).toEqual(['chunk:' + first, 'chunk:' + second])
    expect(await candidates.lexicalInWorker('retained evidence', {})).toEqual(keywords)
    const rankQueries = reads.mock.calls.filter(([db, sql]) => db.readonly && sql.includes('rag_lexical_fts MATCH'))
    expect(rankQueries).toHaveLength(1)
    expect(rankQueries[0][1]).not.toContain('AS MATERIALIZED')
    expect(checks()).toBe(0)
    initial.release()
    const repeat = openReader()
    expect((await selectedCandidates(repeat, scope, {}, {}).lexicalInWorker('AB-123', {})).exact).toEqual(['chunk:' + second])
    expect(checks()).toBe(0)
    const narrowed = await selectedCandidates(repeat, scope, {}, { queryRoots: [] }).lexicalInWorker('evidence', {})
    expect(narrowed.exact).toEqual([])
    expect(narrowed.keyword).toEqual([])
    expect(checks()).toBe(1)
    repeat.release()

    const epoch = writer.prepare('SELECT epoch FROM access_policy_revision').pluck().get()
    const rowid = writer.prepare('SELECT fts_rowid FROM lexical_index_entries WHERE chunk_revision_id=?').pluck().get(second)
    expect(writer.prepare('DELETE FROM rag_lexical_fts WHERE rowid=?').run(rowid).changes).toBe(1)
    expect(writer.prepare('SELECT epoch FROM access_policy_revision').pluck().get()).toBe(epoch)
    const current = await selectedCandidates(openReader(), scope, {}, {}).lexicalInWorker('AB-123', {})
    expect(current.exact).toEqual([])
    expect(current.reasonCodes).toContain('LEXICAL_FTS_UNAVAILABLE')
    const remaining = await selectedCandidates(openReader(), scope, {}, {}).lexicalInWorker('evidence', {})
    expect(remaining.keyword).toEqual(['chunk:' + first])
    expect(remaining.reasonCodes).toContain('LEXICAL_FTS_UNAVAILABLE')
    expect(checks()).toBe(2)
  } finally {
    dispatch.mockRestore()
    reads.mockRestore()
    writer.close()
  }
})

it('uses current integer search-field addresses when an admitted lexical snapshot changes', async () => {
  const { bundles } = publish(['XJ-017 retained evidence.', 'AB-123 second evidence.']),
    [{ chunkId: first }, { chunkId: second }] = bundles[0].units,
    connection = fixture.connection!
  connection.pragma('journal_mode=WAL')
  const writer = openKnowledgeConnection(connection.name),
    read = readQueries.readQuery,
    fieldLookups: string[] = [],
    plans = vi.spyOn(readQueries, 'readQuery').mockImplementation((db, sql) => {
      const statement = read(db, sql)
      if (!db.readonly || !sql.includes('exact_ranked AS')) return statement
      return {
        ...statement,
        all(...parameters) {
          const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...parameters) as { detail: string }[]
          fieldLookups.push(...plan.map(({ detail }) => detail).filter((detail) => detail.startsWith('SEARCH s USING')))
          return statement.all(...parameters)
        }
      }
    }),
    dispatch = vi.spyOn(workerHost, 'runInWorker').mockImplementation(async <T>(task: string, payload: unknown) => {
      expect(task).toBe('lexicalSearch')
      return (await runLexicalSearch(payload as LexicalSearchRequest, new AbortController().signal)) as T
    })
  try {
    const scope = { type: 'all' } as const
    const initial = openReader(),
      candidates = selectedCandidates(initial, scope, {}, {})
    expect((await candidates.lexicalInWorker('XJ-017', {})).exact).toEqual(['chunk:' + first])
    initial.release()

    // Rewrite the physical row addresses without changing membership or FTS rowids.
    writer.transaction(() => {
      writer.exec('CREATE TEMP TABLE previous_search_fields AS SELECT rowid + 100 AS moved_rowid,* FROM lexical_search_fields')
      writer.exec('DELETE FROM lexical_search_fields')
      writer.exec(`INSERT INTO lexical_search_fields(rowid,lexical_entry_id,actual_input_hash,search_text,exact_fields,headings,reason_code)
        SELECT moved_rowid,lexical_entry_id,actual_input_hash,search_text,exact_fields,headings,reason_code FROM previous_search_fields`)
      writer.exec('DROP TABLE previous_search_fields')
    })()

    const current = selectedCandidates(openReader(), scope, {}, {})
    expect((await current.lexicalInWorker('AB-123', {})).exact).toEqual(['chunk:' + second])
    expect(await current.lexicalInWorker('XJ-017 AB-123', {})).toEqual(current.lexical('XJ-017 AB-123'))
    expect(fieldLookups.length).toBeGreaterThan(0)
    expect(fieldLookups.every((detail) => detail.includes('INTEGER PRIMARY KEY'))).toBe(true)
  } finally {
    plans.mockRestore()
    dispatch.mockRestore()
    writer.close()
  }
})

it.each([false, true])('readmits a prepared lookup after a local write during worker work (idle check=%s)', async (idleCheck) => {
  publish(['XJ-017 retained evidence.'])
  const db = fixture.connection!,
    oldType = Object.getOwnPropertyDescriptor(process, 'type'),
    owners = new Set<string>()
  db.pragma('journal_mode=WAL')
  Object.defineProperty(process, 'type', { configurable: true, value: 'browser' })
  const countPins = () => db.prepare("SELECT count(*) FROM index_pins WHERE owner_type='reader'").pluck().get()
  let wrote = false
  let retiredWhileWaiting = false
  const stopWorker = dispatchWorkerReads(async (task, payload) => {
    const signal = new AbortController().signal
    if (task === 'representationMetadata') return runRepresentationMetadataCheck(payload as RepresentationMetadataRequest, signal)
    if (task === 'lookupManifest') return runLookupManifest(payload as LookupManifestRequest, signal)
    if (task === 'lookupMembers') return runLookupMembers(payload as LookupMembersRequest, signal)
    if (task === 'evidenceChunks') return runEvidenceChunks(payload as EvidenceChunkRequest, signal)
    expect(task).toBe('lexicalSearch')
    const request = payload as LexicalSearchRequest,
      rows = await runLexicalSearch(request, signal)
    expect(countPins()).toBe(1)
    owners.add(request.requestId)
    if (!wrote) {
      wrote = true
      const policy = db.prepare('SELECT epoch FROM access_policy_revision').pluck().get()
      db.prepare("INSERT INTO meta(key,value) VALUES('test.backgroundMaintenance','done')").run()
      expect(db.prepare('SELECT epoch FROM access_policy_revision').pluck().get()).toBe(policy)
      if (idleCheck) {
        await new Promise<void>((resolve) => setTimeout(resolve, 300))
        retiredWhileWaiting = countPins() === 0
      }
    }
    return rows
  })
  try {
    const result = await searchKnowledge('XJ-017', { type: 'all' }, 1, undefined)
    expect(result.hits[0]).toMatchObject({ parentId: root.entityId, text: 'XJ-017 retained evidence.' })
    expect(owners.size).toBe(2)
    if (idleCheck) expect(retiredWhileWaiting).toBe(true)
    expect(countPins()).toBe(0)
  } finally {
    stopWorker()
    if (oldType) Object.defineProperty(process, 'type', oldType)
    else Reflect.deleteProperty(process, 'type')
  }
})

it.each([false, true])(
  'preserves serving retrieval during recipe installation when the corpus is unchanged (trigger=%s)',
  async (trigger) => {
    publish(['XJ-017 retained evidence.'])
    const db = fixture.connection!
    db.pragma('journal_mode=WAL')
    if (trigger)
      db.exec(`CREATE TRIGGER parser_changes_current_source AFTER INSERT ON parser_profiles BEGIN
      UPDATE sources SET title='New title' WHERE id='identifiers';
    END`)
    const stamp = readRetrievalDataStamp(db)
    const reader = openReader()
    const result = await configureInstalledTextProjection({ connection: db, vaultId })
    expect(db.prepare("SELECT recipe_id FROM processing_recipe_selection WHERE selector='text-projection-v1'").get()).toEqual({
      recipe_id: result.recipeId
    })
    if (trigger) {
      expect(readRetrievalDataStamp(db)).not.toBe(stamp)
      expect(db.prepare('SELECT title FROM sources WHERE id=?').pluck().get(root.entityId)).toBe('New title')
    } else {
      expect(readRetrievalDataStamp(db)).toBe(stamp)
      reader.assertCurrent()
      const search = await searchKnowledge('XJ-017', { type: 'all' }, 1, undefined)
      expect(search.hits[0]).toMatchObject({ parentId: root.entityId, text: 'XJ-017 retained evidence.' })
    }
  }
)

it('validates the current library after two local commits during initial lookup admission', async () => {
  publish(['XJ-017 retained evidence.'])
  const db = fixture.connection!,
    oldType = Object.getOwnPropertyDescriptor(process, 'type'),
    countPins = () => db.prepare("SELECT count(*) FROM index_pins WHERE owner_type='reader'").pluck().get()
  db.pragma('journal_mode=WAL')
  db.prepare("INSERT INTO meta(key,value) VALUES('test.startup','pending')").run()
  Object.defineProperty(process, 'type', { configurable: true, value: 'browser' })
  let commits = 0
  const stopWorker = dispatchWorkerReads(async (task, payload) => {
    const signal = new AbortController().signal
    if (task === 'representationMetadata') {
      const digest = await runRepresentationMetadataCheck(payload as RepresentationMetadataRequest, signal)
      if (commits < 2) {
        expect(countPins()).toBe(0)
        db.prepare('UPDATE sources SET title=? WHERE id=?').run(`Published title ${++commits}`, root.entityId)
      }
      return digest
    }
    if (task === 'lookupManifest') return runLookupManifest(payload as LookupManifestRequest, signal)
    if (task === 'lookupMembers') return runLookupMembers(payload as LookupMembersRequest, signal)
    if (task === 'evidenceChunks') return runEvidenceChunks(payload as EvidenceChunkRequest, signal)
    expect(task).toBe('lexicalSearch')
    return runLexicalSearch(payload as LexicalSearchRequest, signal)
  })
  try {
    const result = await searchKnowledge('XJ-017', { type: 'all' }, 1, undefined)
    expect(commits).toBe(2)
    expect(result.hits[0]).toMatchObject({
      parentId: root.entityId,
      title: 'Published title 2',
      text: 'XJ-017 retained evidence.'
    })
    expect(countPins()).toBe(0)
  } finally {
    stopWorker()
    if (oldType) Object.defineProperty(process, 'type', oldType)
    else Reflect.deleteProperty(process, 'type')
  }
})

it.each([false, true])('restarts current knowledge search only once after a WAL change (second change=%s)', async (secondChange) => {
  publish(['XJ-017 retained evidence.'])
  const connection = fixture.connection!,
    prepare = connection.prepare.bind(connection)
  connection.pragma('journal_mode=WAL')
  const writer = openKnowledgeConnection(connection.name),
    owners = new Set<string>()
  const observe = vi.spyOn(connection, 'prepare').mockImplementation((sql) => {
    const statement = prepare(sql)
    if (sql.startsWith('WITH owned AS MATERIALIZED') && sql.includes('exact_ranked')) {
      const all = statement.all.bind(statement)
      statement.all = (...parameters: unknown[]) => {
        const rows = all(...parameters)
        const pins = prepare("SELECT owner_id FROM index_pins WHERE owner_type='reader'").pluck().all() as string[]
        expect(pins).toHaveLength(1)
        if (!owners.has(pins[0])) {
          owners.add(pins[0])
          if (owners.size === 1 || secondChange)
            writer.prepare('UPDATE sources SET title=? WHERE id=?').run('Revised fixture ' + owners.size, root.entityId)
        }
        return rows
      }
    }
    return statement
  })
  try {
    const result = searchKnowledge('XJ-017', { type: 'all' }, undefined, undefined)
    if (secondChange) await expect(result).rejects.toThrow('KNOWLEDGE_READ_CHANGED')
    else
      expect((await result).hits[0]).toMatchObject({
        parentId: root.entityId,
        title: 'Revised fixture 1',
        text: 'XJ-017 retained evidence.'
      })
    expect(owners.size).toBe(2)
    expect(prepare("SELECT COUNT(*) FROM index_pins WHERE owner_type='reader'").pluck().get()).toBe(0)
  } finally {
    observe.mockRestore()
    writer.close()
  }
})

// An explicitly corrupt engineering publication exercises the reader's real
// version/input checks. Production publications always use the guarded writer.
function publishInvalidLexical(version: string, inputHash?: string) {
  const { bundles, manifest } = publish(['XJ-017: original evidence.'])
  const db = fixture.connection!,
    store = new RepresentationStore({ connection: db, vaultId }),
    catalog = uuidv7(),
    entry = uuidv7(),
    ref = (id: string) => ({ vaultId, id }),
    rowid = 1000,
    schemaHash = payloadHash('corruption-fixture')
  db.prepare(
    "INSERT INTO lexical_index_catalog(id,generation,schema_hash,serialization_version,state,created_at) VALUES(?,2,?,?,'building',1)"
  ).run(catalog, schemaHash, version)
  db.prepare("INSERT INTO rag_lexical_fts(rowid,text,identifiers,fields) VALUES(?,'XJ-017: original evidence.','','')").run(rowid)
  db.prepare(
    "INSERT INTO lexical_index_entries(id,lexical_index_id,chunk_revision_id,serialization_version,actual_input_hash,fts_rowid,state,created_at) VALUES(?,?,?,?,?,?,'ready',1)"
  ).run(entry, catalog, bundles[0].units[0].chunkId, version, inputHash ?? bundles[0].units[0].contentHash, rowid)
  const next = store.createManifest({
    id: ref(uuidv7()),
    baseManifest: manifest.ref,
    roots: [{ root, revision: bundles[0].revision }],
    projectionEntries: [],
    lexicalEntries: [ref(entry)],
    lexicalBinding: {
      lexicalIndexId: catalog,
      generation: 2,
      schemaHash,
      serializationVersion: version,
      memberHash: payloadHash(JSON.stringify([entry]))
    },
    vectorBinding: { state: 'vector_unavailable', reasonCode: 'NO_MODEL' },
    embeddingProfileId: null,
    compatibilityEpoch: null,
    strategyHash: schemaHash,
    purpose: 'ingest'
  })
  store.activate(
    {
      publication: ref(uuidv7()),
      manifest: next.ref,
      expectedActive: store.active(),
      proof: {
        memberHash: next.memberHash,
        strategyHash: schemaHash,
        policyEpoch: knowledgeAccess.createKnowledgeAccess(db, vaultId).policyStamp().epoch,
        permissionHash: schemaHash,
        sourceEpochs: [{ revisionId: bundles[0].revision.id, epoch: 1 }]
      },
      actor: 'corruption-fixture',
      reasonCode: 'FIXTURE',
      gateRun: null,
      preview: null,
      rollbackOf: null
    },
    { validate: () => true }
  )
}

describe('business identifiers over real selected FTS and immutable evidence', () => {
  it('searches all lexical channels without rebuilding the published input', () => {
    publish(['XJ-017：齿轮 齿轮。', 'XJ-0177：齿轮。'])
    const query = 'XJ-017 齿轮 Fixture',
      before = lexicalResult(query)
    expect(before.texts).toEqual(['XJ-017：齿轮 齿轮。'])
    expect(before.keyword).toHaveLength(2)
    expect(before.short).toHaveLength(2)
    expect(before.title).toHaveLength(2)
    fixture.connection!.function('rag_lexical_input', (_version, _body, _bodyHash, _aux, _auxHash, _inputHash, _unit, _revision) => {
      throw new Error('LEXICAL_INPUT_REBUILT_DURING_QUERY')
    })
    expect(lexicalResult(query)).toEqual(before)
  })

  it.each([false, true])('keeps the current followup evidence ahead of repeated history/title matches (bound=%s)', async (bound) => {
    const answer = '纸样打包用的蓝夹归装订台保管，夹背沾着石墨，混放会弄脏白色封套。'
    publish([...Array.from({ length: 60 }, (_, i) => `纸样打包工序从清点花纹纸开始。纸样打包工序的值班人负责贴封条。${i}`), answer])
    const current = '那纸样打包用的蓝夹为什么收在装订台？',
      previous = '《Fixture》的纸样打包工序包括哪些步骤？',
      combined = `${current}\n${previous}`,
      reader = openReader(bound ? { text: current, previous: { ref: uuidv7(), text: previous } } : undefined)
    const result = await retrieve(combined, { type: 'all' }, 8, {}, null, undefined, { readSession: reader })
    expect(result.hits.map((hit) => hit.text)).toContain(answer)
  })

  it('does not inflate evidence scores when the same question is repeated in another query facet', async () => {
    publish(['XJ-017 price is 12 yuan.', 'Other equipment has a different price.'])
    const search = (query: string) => retrieve(query, { type: 'all' }, 8, {}, null, undefined, { readSession: openReader() }),
      once = await search('XJ-017 price'),
      repeated = await search('XJ-017 price\nXJ-017 price')
    expect(repeated.hits.map((hit) => [hit.text, hit.score])).toEqual(once.hits.map((hit) => [hit.text, hit.score]))
  })

  it('ranks the matching instruction ahead of an incidental short word while retaining short-only search', async () => {
    const log = '早班出现回读偏差。',
      instruction = '高岭检验台遭遇回流倒灌时应立即断电。',
      question = '高岭检验台 出现哪种异常应立即断电？'
    const { bundles } = publish([log, instruction]),
      [logChunk, instructionChunk] = bundles[0].units,
      channels = lexicalResult(question)
    expect(channels.keyword).toEqual([`chunk:${instructionChunk.chunkId}`])
    expect(channels.short).toEqual([`chunk:${logChunk.chunkId}`])

    const isolated = await searchKnowledge('出现', { type: 'all' }, 8, {})
    expect(isolated.hits[0]?.text).toBe(log)
    const mixed = await searchKnowledge(question, { type: 'all' }, 8, {})
    expect(mixed.hits[0]?.text).toBe(instruction)
    expect(mixed.hits.map((hit) => hit.text)).toContain(log)
  })

  it('reserves content candidates from a named source before unrelated lexical matches exhaust the channel', async () => {
    const text =
      '// Display colors are independent of the stock of paper labels.\n' +
      '// Workbench indicator notes\n'.repeat(1000) +
      "export function ribbonTone(inkNotches: number) { if (inkNotches < 37) return 'amber'; return 'indigo'; }"
    publish([text])
    const connection = fixture.connection!,
      noise = { ...root, entityId: 'noise' }
    connection
      .prepare(
        "INSERT INTO sources(id,title,kind,space,ai_excluded,accessed_at,created_at,updated_at) VALUES(?,'Other source','file','library',0,1,1,1)"
      )
      .run(noise.entityId)
    const units = Array.from({ length: 60 }, (_, i) => {
      const body = `刻度低于37格该点亮什么颜色，柜里的纸签还能照常领取吗？交接便条${i}。`,
        nativeId = `noise-${i}`
      connection
        .prepare(
          "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES(?,?,?,'paragraph','{}',?,?,1,1)"
        )
        .run(nativeId, noise.entityId, i, body, payloadHash(body))
      return { nativeId, text: body }
    })
    publishSelectedCorpus(connection, vaultId, [
      { root, units: [{ nativeId: 'identifier-0', text }] },
      { root: noise, units }
    ])
    const query = 'Fixture.ts 内的 ribbonTone 在 inkNotches 低于37格时该点亮什么颜色？柜里的纸签还能照常领取吗？',
      reader = createRequestReadSession(
        { connection, vaultId },
        {
          requestedHardScope: null,
          conversationId: 'chat',
          purpose: 'semantic_judgment',
          sink: { type: 'local' },
          queryEmbeddingSink: null,
          constraints: [],
          currentSupplements: []
        },
        { query: { text: query } }
      )
    readers.push(reader)
    const result = await retrieve(query, { type: 'all' }, 8, {}, null, undefined, { readSession: reader })
    expect(result.hits.some((hit) => hit.parentId === root.entityId && hit.text.includes("return 'amber'"))).toBe(true)
    const hard = createRequestReadSession(
      { connection, vaultId },
      {
        requestedHardScope: [noise],
        conversationId: 'chat',
        purpose: 'semantic_judgment',
        sink: { type: 'local' },
        queryEmbeddingSink: null,
        constraints: [],
        currentSupplements: []
      },
      { query: { text: query } }
    )
    readers.push(hard)
    const excluded = await retrieve(query, { type: 'all' }, 8, {}, null, undefined, { readSession: hard })
    expect(excluded.hits.some((hit) => hit.parentId === root.entityId)).toBe(false)
    connection.prepare('UPDATE sources SET ai_excluded=1 WHERE id=?').run(root.entityId)
    await expect(retrieve(query, { type: 'all' }, 8, {}, null, undefined, { readSession: reader })).rejects.toThrow()
  })

  it('verifies the complete identifier boundary before accepting XJ-017', () => {
    publish(['XJ-017: exact record.', 'XJ-0177: near record.', 'AXJ-017: prefixed record.', 'XJ-017-A: extended record.'])
    expect(exactEvidence('XJ-017')).toEqual(['XJ-017: exact record.'])
  })

  it.each([
    ['ＸＪ－０１７: original fullwidth record.', 'xj-017'],
    ['xj-017: original ASCII record.', 'ＸＪ－０１７'],
    ['xj-017: original lowercase record.', 'XJ-017']
  ])('normalizes identifier spelling while returning unchanged evidence: %s', (text, query) => {
    publish([text, 'XJ-0177: near record.'])
    expect(exactEvidence(query)).toEqual([text])
  })

  it.each(['XJ-017 AB-204', 'AB-204 XJ-017'])('reserves candidates for every requested ID regardless of query order: %s', (query) => {
    publish([...Array.from({ length: 24 }, (_, n) => `XJ-017: independent record ${n}.`), 'AB-204: later independent record.'])
    const texts = exactEvidence(query)
    expect(texts.some((text) => text?.startsWith('XJ-017:'))).toBe(true)
    expect(texts.some((text) => text?.startsWith('AB-204:'))).toBe(true)
  })

  it('does not silently drop the sixth explicit identifier', () => {
    expect(exactTerms('XJ-017 AB-204 CD-305 EF-406 GH-507 JK-608')).toEqual(['XJ-017', 'AB-204', 'CD-305', 'EF-406', 'GH-507', 'JK-608'])
  })

  it('reports each resource-limited facet explicitly and preserves its original spelling', async () => {
    const identifiers = Array.from({ length: 40 }, (_, n) => `AB-${String(n).padStart(3, '0')}`)
    publish(identifiers.map((id) => `${id}: independent record.`))
    const result = await retrieve('ＡＢ－０００ ' + identifiers.slice(1).join(' '), { type: 'all' }, 30, {}, null, undefined, {
      readSession: openReader()
    })
    expect(result.lexicalFacets).toHaveLength(40)
    expect(result.lexicalFacets![0]).toMatchObject({ original: 'ＡＢ－０００', normalized: 'ab-000', state: 'searched' })
    expect(result.lexicalFacets!.filter((f) => f.state === 'unhandled')).toHaveLength(40 - RETRIEVAL.MAX_EXACT_FACETS)
    expect(result.reasonCodes).toContain('EXACT_FACET_UNHANDLED')
    expect(result.availability).toBe('partial')
    expect(retrievalFeedback(result, true)).toContain('编号')
  })

  it('does not hide the later ID when final selection cannot return all requested facets', async () => {
    publish(['XJ-017: one record.', 'AB-204: another record.'])
    const result = await retrieve('XJ-017 AB-204', { type: 'all' }, 1, {}, null, undefined, { readSession: openReader() })
    expect(result.lexicalFacets).toHaveLength(2)
    expect(
      result.lexicalFacets!.filter((f) => f.candidateCount !== null && f.candidateCount > 0 && f.returnedEvidenceCount === 0)
    ).toHaveLength(1)
    expect(result.reasonCodes).toContain('EXACT_FACET_NOT_RETURNED')
  })

  it('reports candidate truncation for the crowded ID without consuming another ID budget', () => {
    publish([...Array.from({ length: 24 }, (_, n) => `XJ-017: record ${n}.`), 'AB-204: other ID.'])
    const result = lexicalResult('XJ-017 AB-204')
    expect(result.facets).toEqual([
      expect.objectContaining({ normalized: 'xj-017', candidateCount: 20, truncated: true, state: 'searched' }),
      expect.objectContaining({ normalized: 'ab-204', candidateCount: 1, truncated: false, state: 'searched' })
    ])
  })

  it('bounds verification of a crowded exact facet after matching enough keyword candidates', () => {
    const { bundles } = publish([
      ...Array.from({ length: 60 }, () => 'XJ-017: calibration pressure.'),
      'AB-204: calibration pressure.',
      'AXJ-017: calibration pressure.'
    ])
    const verify = vi.fn((field: string, term: string) => Number(exactNormalizedLexicalMatch(field, term)))
    fixture.connection!.function('rag_exact_normalized_match', { deterministic: true }, verify)

    const result = lexicalResult('XJ-017 AB-204 calibration pressure')
    const chunks = bundles[0].units.map(({ chunkId }) => 'chunk:' + chunkId)
    expect(result.facets[0]).toMatchObject({ candidateKeys: chunks.slice(0, 20), candidateCount: 20, truncated: true })
    expect(result.facets[1]).toMatchObject({ candidateKeys: [chunks[60]], candidateCount: 1, truncated: false })
    expect(verify.mock.calls.filter(([, term]) => term === 'xj-017').length).toBeLessThanOrEqual(RETRIEVAL.KW_CANDIDATES)
  })

  it('preserves exact overflow beyond the keyword list in a legacy body index', () => {
    const { bundles } = publish([...Array.from({ length: 20 }, () => 'XJ-017: calibration pressure.'), 'ＸＪ－０１７：留存记录。'])
    const result = lexicalResult('XJ-017 calibration pressure')
    const chunks = bundles[0].units.map(({ chunkId }) => 'chunk:' + chunkId)
    expect(result.keyword).not.toContain(chunks[20])
    expect(result.facets[0]).toMatchObject({ candidateKeys: chunks.slice(0, 20), candidateCount: 20, truncated: true })
  })

  it('keeps same-number evidence with different effectiveness and dates separate', () => {
    const versions = ['XJ-017，草稿，2025-01-01，尚未生效。', 'XJ-017，正式版，2026-01-01起生效。']
    const { bundles } = publish(versions),
      { exact, texts } = lexicalResult('XJ-017')
    expect(exact).toHaveLength(2)
    expect(new Map(exact.map((key, index) => [key, texts[index]]))).toEqual(
      new Map(bundles[0].units.map((unit, index) => ['chunk:' + unit.chunkId, versions[index]]))
    )
  })

  it('ranks same-identifier matches by FTS relevance before their stored position', () => {
    const first = 'XJ-017: calibration pressure details.',
      second = 'XJ-017: calibration pressure calibration pressure calibration pressure.'
    const { bundles } = publish([first, second, 'Unrelated literature.'])
    const { keyword, exact, texts } = lexicalResult('XJ-017 calibration pressure')
    const ranked = bundles[0].units
      .slice(0, 2)
      .reverse()
      .map((unit) => 'chunk:' + unit.chunkId)
    expect(keyword).toEqual(ranked)
    expect(exact).toEqual(ranked)
    expect(texts).toEqual([second, first])
  })

  it.each([
    ['chunk-fields-v999', undefined, 'LEXICAL_SERIALIZATION_UNSUPPORTED'],
    ['chunk-body-v1', payloadHash('incorrect input'), 'LEXICAL_INPUT_HASH_MISMATCH']
  ])('does not report ready/absence for invalid lexical input: %s', async (version, inputHash, reason) => {
    publishInvalidLexical(version!, inputHash)
    const result = await retrieve('XJ-017', { type: 'all' }, 8, {}, null, undefined, { readSession: openReader() })
    expect(result.hits).toEqual([])
    expect(result.availability).toBe('partial')
    expect(result.reasonCodes).toContain(reason)
    expect(result.lexicalFacets![0].state).toBe('partial')
  })

  it('does not promote an unverified or restricted field path to a searchable field fact', () => {
    const db = fixture.connection!
    db.prepare(
      "INSERT INTO sources(id,title,kind,space,ai_excluded,accessed_at,created_at,updated_at) VALUES(?,'Fixture','file','library',0,1,1,1)"
    ).run(root.entityId)
    publishSelectedCorpus(
      db,
      vaultId,
      [
        {
          root,
          units: ['unverified', 'restricted', 'invalid'].map((status) => ({
            nativeId: status,
            text: '12 kW',
            kind: 'field' as const,
            nodeKind: 'field' as const,
            location: {
              kind: 'field' as const,
              fieldPath: ['XJ-017'],
              start: 0,
              end: 5,
              precision: 'exact' as const,
              validationStatus: status as 'unverified' | 'restricted' | 'invalid'
            }
          }))
        }
      ],
      { lexicalSerialization: 'chunk-fields-v2' }
    )
    expect(exactEvidence('XJ-017')).toEqual([])
    expect(lexicalResult('XJ-017').keyword).toEqual([])
  })

  it('indexes actual field paths in v2 and binds equal body text to its different field inputs', () => {
    const connection = fixture.connection!
    connection
      .prepare(
        "INSERT INTO sources(id,title,kind,space,ai_excluded,accessed_at,created_at,updated_at) VALUES(?,'Fixture','file','library',0,1,1,1)"
      )
      .run(root.entityId)
    publishSelectedCorpus(
      connection,
      vaultId,
      [
        {
          root,
          units: ['XJ-017', 'XJ-0177'].map((id) => ({
            nativeId: id,
            text: '12 kW',
            kind: 'field' as const,
            nodeKind: 'field' as const,
            location: {
              kind: 'field' as const,
              fieldPath: ['inventory', id, 'power'],
              start: 0,
              end: 5,
              precision: 'exact' as const,
              validationStatus: 'verified' as const
            }
          }))
        }
      ],
      { lexicalSerialization: 'chunk-fields-v2' }
    )
    expect(exactEvidence('XJ-017')).toEqual(['12 kW'])
    expect(exactEvidence('"inventory XJ-017"')).toEqual([])
    const inputs = connection.prepare('SELECT actual_input_hash FROM lexical_index_entries ORDER BY id').all() as {
      actual_input_hash: string
    }[]
    expect(new Set(inputs.map((entry) => entry.actual_input_hash)).size).toBe(2)
    expect(connection.prepare('SELECT rowid FROM rag_lexical_fts WHERE rag_lexical_fts MATCH \'fields : "inventory"\'').all()).toHaveLength(
      2
    )
    const reader = openReader(),
      candidates = selectedCandidates(reader, { type: 'all' }, {}, {})
    expect(candidates.lexical('inventory').keyword).toHaveLength(2)
    connection.prepare('UPDATE sources SET ai_excluded=1 WHERE id=?').run(root.entityId)
    expect(() => candidates.lexical('inventory')).toThrow()
    expect(exactEvidence('XJ-017')).toEqual([])
  })
})
