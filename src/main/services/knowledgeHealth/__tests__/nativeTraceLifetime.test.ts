import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RequestReadSession } from '../../ai/requestReadSession'
import type { SourceRef } from '@shared/ragCore'

const fixture = vi.hoisted(() => ({ directory: '' }))
vi.mock('electron', () => ({
  app: {
    getPath: () => fixture.directory,
    getAppPath: () => process.cwd(),
    getVersion: () => '0.14.22',
    getLocale: () => 'en-US',
    isPackaged: false,
    once() {},
    on() {}
  },
  ipcMain: { on() {}, handle() {} },
  BrowserWindow: { getAllWindows: () => [] }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))

const vaultId = 'native-trace-vault',
  root = { vaultId, entityType: 'source' as const, entityId: 'source' },
  query = 'NATIVE_TRACE_PRIVATE_QUERY',
  body = 'NATIVE_LIBRARY_CAPTURE_WITHOUT_A_SELECTED_MANIFEST'
let database: typeof import('../../../db'), connection: Database.Database
let initialIndex: ReturnType<typeof indexState>
const readers: RequestReadSession[] = [],
  outputs: (() => void)[] = []
beforeEach(async () => {
  vi.resetModules()
  fixture.directory = mkdtempSync(join(tmpdir(), 'jiwei-native-trace-lifetime-'))
  const vault = join(fixture.directory, 'vault')
  mkdirSync(vault)
  writeFileSync(
    join(fixture.directory, 'jiwei-config.json'),
    JSON.stringify({
      dataDir: vault,
      vaults: [{ id: vaultId, name: 'Native trace fixture', path: vault }]
    })
  )
  // Use the actual database owner and close hooks, not a mock close registry.
  database = await import('../../../db')
  await database.openDatabase()
  connection = database.getSqlite()
  // Real startup may retain an empty legacy-staged manifest. The trace may
  // neither add an index object nor repurpose that unrelated startup record.
  initialIndex = indexState()
  connection.exec(`
    INSERT INTO conversations(id,incognito,created_at,updated_at) VALUES('chat',0,1,1);
    INSERT INTO messages(id,conversation_id,role,content,status,created_at,updated_at)
      VALUES('question','chat','user','${query}','done',1,1);
    INSERT INTO messages(id,conversation_id,role,content,context,status,created_at,updated_at)
      VALUES('answer','chat','assistant','ORIGINAL_NATIVE_ANSWER','{"userMessageId":"question"}','streaming',2,2);
    INSERT INTO sources(id,title,kind,space,ai_excluded,accessed_at,created_at,updated_at)
      VALUES('source','Ordinary permanent native source','file','library',0,1,1,1);
  `)
  const { payloadHash } = await import('../../../db/derivedPayloads')
  connection
    .prepare(
      `INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at)
    VALUES('native-segment','source',0,'paragraph','{}',?,?,1,1)`
    )
    .run(body, payloadHash(body))
  outputs.push((await import('../../ai/chatStorage')).chatStorage(connection).beginOutput('answer', new AbortController()))
})
afterEach(() => {
  outputs.splice(0).forEach((stop) => stop())
  readers.splice(0).forEach((reader) => reader.release())
  vi.restoreAllMocks()
  database?.closeDatabase()
  rmSync(fixture.directory, { recursive: true, force: true })
})
type NativeOptions = {
  root?: SourceRef
  conversationId?: string
  messageId?: string
  emptyDomain?: boolean
  currentRoots?: SourceRef[] | null
}

function metadataScans(calls: readonly (readonly unknown[])[]): string[] {
  return calls.flatMap(([sql]) => {
    const match =
      typeof sql === 'string'
        ? /^SELECT[\s\S]*\bFROM (retrieval_projections|retrieval_chunk_revisions|source_content_inventory)\s*$/i.exec(sql)
        : null
    return match ? [match[1]] : []
  })
}

it('keeps empty trace maintenance out of representation metadata after ordinary progress writes', async () => {
  const { representationBundle } = await import('../../ai/__tests__/representationFixture'),
    { RepresentationStore } = await import('../../ai/representationStore'),
    { enforceTraceRetention } = await import('../retention')
  new RepresentationStore({ connection, vaultId }).writeRevision(representationBundle(connection, vaultId))
  connection
    .prepare("INSERT INTO jobs(id,kind,payload,status,run_after,created_at,updated_at) VALUES('ordinary','ordinary','{}','done',1,1,1)")
    .run()
  const queries = vi.spyOn(connection, 'prepare')
  for (const progress of [0.25, 0.5, 1]) {
    connection.prepare("UPDATE jobs SET progress=? WHERE id='ordinary'").run(progress)
    const before = connection.prepare('SELECT total_changes() n').get()
    expect(connection.transaction(() => enforceTraceRetention(connection, vaultId))()).toEqual({
      retained: 0,
      bytes: 0,
      overCapacity: false
    })
    expect(connection.prepare('SELECT total_changes() n').get()).toEqual(before)
  }
  expect(metadataScans(queries.mock.calls)).toEqual([])
})

it.each(['unattested', 'closed', 'wrong vault', 'canonical alias'] as const)(
  'rejects an empty trace namespace on a %s connection before reading traces',
  async (mutation) => {
    const { enforceTraceRetention } = await import('../retention'),
      { openKnowledgeConnection } = await import('../../../db/knowledgeConnection'),
      { readBootConfig, writeBootConfig } = await import('../../../lib/config'),
      config = readBootConfig()
    let target = connection
    if (mutation === 'unattested') target = new (await import('better-sqlite3')).default(connection.name, { readonly: true })
    else if (mutation === 'closed') {
      target = openKnowledgeConnection(connection.name, { readonly: true })
      target.close()
    } else if (mutation === 'canonical alias') {
      const alias = join(fixture.directory, 'vault-alias')
      symlinkSync(join(fixture.directory, 'vault'), alias, 'dir')
      writeBootConfig({ ...config, vaults: [...config.vaults!, { id: 'alias', name: 'Alias', path: alias }] })
    }
    const queries = vi.spyOn(target, 'prepare')
    try {
      expect(() => enforceTraceRetention(target, mutation === 'wrong vault' ? 'wrong-vault' : vaultId)).toThrow('UNTRUSTED_VAULT')
      expect(queries.mock.calls.some(([sql]) => sql.includes('FROM rag_runs'))).toBe(false)
    } finally {
      queries.mockRestore()
      writeBootConfig(config)
      if (target !== connection && target.open) target.close()
    }
  }
)

it('retains full metadata validation for a populated trace namespace after an ordinary write', async () => {
  const finish = await captureNative(),
    { enforceTraceRetention } = await import('../retention'),
    queries = vi.spyOn(connection, 'prepare')
  connection.prepare("UPDATE messages SET updated_at=updated_at+1 WHERE id='answer'").run()
  expect(connection.transaction(() => enforceTraceRetention(connection, vaultId))()).toMatchObject({ retained: 1 })
  expect(metadataScans(queries.mock.calls)).toEqual(['retrieval_projections', 'retrieval_chunk_revisions', 'source_content_inventory'])
  expect(payloadCount(finish.runId)).toBe(2)
})

async function captureNative(options: NativeOptions = {}) {
  const { createRequestReadSession } = await import('../../ai/requestReadSession'),
    { readEvidenceText } = await import('../../ai/evidenceReader'),
    { beginChatTrace } = await import('../traces'),
    { payloadHash } = await import('../../../db/derivedPayloads')
  const selected = options.root ?? root,
    roots = options.emptyDomain ? [] : [selected]
  const reader = createRequestReadSession(
    { connection, vaultId },
    {
      requestedHardScope: roots,
      currentSupplements: roots,
      conversationId: options.conversationId ?? 'chat',
      purpose: 'semantic_judgment',
      sink: { type: 'local' },
      queryEmbeddingSink: null,
      constraints: []
    }
  )
  readers.push(reader)
  if (!options.emptyDomain) {
    const view = readEvidenceText(reader, selected)
    expect(view.binding.kind).toBe('transient_snapshot')
    expect(view.units.map((unit) => unit.text).join('\n')).toContain(body)
  }
  expect(reader.durable).toBeNull()
  return beginChatTrace(reader, options.messageId ?? 'answer', payloadHash('native-trace-config'), () =>
    options.currentRoots === undefined ? roots : options.currentRoots
  ).finish('done')
}
const answerBytes = () => connection.prepare("SELECT content,citations,status,context FROM messages WHERE id='answer'").get()
const payloadCount = (runId: string) =>
  (
    connection
      .prepare(
        `SELECT count(*) n FROM derived_payloads
  WHERE scope_key IN (SELECT payload_scope_key FROM rag_runs WHERE id=?)`
      )
      .get(runId) as { n: number }
  ).n
const runs = () => (connection.prepare('SELECT count(*) n FROM rag_runs').get() as { n: number }).n
function indexState() {
  return Object.fromEntries(
    ['representation_revisions', 'index_manifests', 'active_index', 'index_pins'].map((table) => [
      table,
      connection.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()
    ])
  )
}
function assertNoInventedIndex() {
  expect(indexState()).toEqual(initialIndex)
}
async function closeOwner() {
  outputs.splice(0).forEach((stop) => stop())
  readers.splice(0).forEach((reader) => reader.release())
  database.closeDatabase()
}
async function readonlyVault() {
  const { openKnowledgeConnection } = await import('../../../db/knowledgeConnection'),
    { registerPayloadFunctions } = await import('../../../db/derivedPayloads')
  const readonly = openKnowledgeConnection(join(fixture.directory, 'vault', 'jiwei.db'), { readonly: true })
  registerPayloadFunctions(readonly)
  return readonly
}
async function nativeNote() {
  const { jsonToYState } = await import('../../../lib/yjson'),
    noteRoot = { vaultId, entityType: 'note' as const, entityId: 'native-note' }
  const state = jsonToYState({
    type: 'doc',
    content: [
      {
        type: 'cornellRow',
        attrs: { id: 'row' },
        content: [
          { type: 'cornellCue', content: [] },
          { type: 'cornellBody', content: [{ type: 'paragraph', attrs: { id: 'block' }, content: [{ type: 'text', text: body }] }] }
        ]
      }
    ]
  })
  connection
    .prepare(
      `INSERT INTO notes(id,title,doc_version,learned_at,created_at,edited_at,updated_at,updated_by)
    VALUES(?,'Native note',1,1,1,1,1,'test')`
    )
    .run(noteRoot.entityId)
  connection.prepare('INSERT INTO note_docs(note_id,state,updated_at) VALUES(?,?,1)').run(noteRoot.entityId, Buffer.from(state))
  return noteRoot
}
async function privateConversation(attachment = false) {
  const { chatStorage } = await import('../../ai/chatStorage'),
    storage = chatStorage(connection)
  storage.insertConversation({ id: 'private-chat', incognito: true, createdAt: 1, updatedAt: 1 })
  storage.insertMessage({
    id: 'private-question',
    conversationId: 'private-chat',
    role: 'user',
    content: query,
    status: 'done',
    createdAt: 1,
    updatedAt: 1
  })
  storage.insertMessage({
    id: 'private-answer',
    conversationId: 'private-chat',
    role: 'assistant',
    content: 'PRIVATE_ANSWER',
    context: JSON.stringify({ userMessageId: 'private-question' }),
    status: 'streaming',
    createdAt: 2,
    updatedAt: 2
  })
  outputs.push(storage.beginOutput('private-answer', new AbortController()))
  if (attachment) {
    connection.prepare("UPDATE sources SET space='attachment',ai_excluded=1 WHERE id='source'").run()
    connection.prepare("INSERT INTO conversation_attachments(conversation_id,source_id,created_at) VALUES('private-chat','source',1)").run()
  }
}

it('retains an ordinary native scope as a real NULL-manifest trace across closing and reopening its vault', async () => {
  const original = answerBytes()
  const finish = await captureNative()
  expect(finish.retentionState).toBe('available')
  const { readChatTrace } = await import('../traces'),
    { assertTraceExportable } = await import('../lifecycle')
  const first = readChatTrace(connection, vaultId, finish.runId)
  expect(first).toMatchObject({
    state: 'available',
    retention: 'persistent',
    query,
    retrievalCalls: 0,
    modelCalls: 0,
    payload: {
      retention: { manifestId: null, mode: 'persistent' },
      bindings: [{ kind: 'transient_snapshot', revisionId: null, manifestId: null }]
    }
  })
  expect(connection.prepare('SELECT manifest_id FROM rag_runs WHERE id=?').get(finish.runId)).toEqual({ manifest_id: null })
  expect(payloadCount(finish.runId)).toBe(2)
  expect(() => assertTraceExportable(connection, vaultId, finish.runId)).not.toThrow()
  expect(answerBytes()).toEqual(original)
  await assertNoInventedIndex()
  const readonly = await readonlyVault()
  try {
    const changes = readonly.prepare('SELECT total_changes() n').get()
    expect(readChatTrace(readonly, vaultId, finish.runId)).toEqual(first)
    expect(() => assertTraceExportable(readonly, vaultId, finish.runId)).not.toThrow()
    expect(readonly.prepare('SELECT total_changes() n').get()).toEqual(changes)
  } finally {
    readonly.close()
  }
  await closeOwner()
  await database.openDatabase()
  connection = database.getSqlite()
  expect(readChatTrace(connection, vaultId, finish.runId)).toEqual(first)
  expect(answerBytes()).toEqual(original)
  await assertNoInventedIndex()
})

it.each(['source-exclusion', 'source-deletion', 'note-exclusion', 'note-deletion'] as const)(
  'denies read/export before cleanup and erases native trace bytes on %s without revival',
  async (change) => {
    const selected = change.startsWith('note') ? await nativeNote() : root,
      original = answerBytes(),
      finish = await captureNative({ root: selected })
    expect(finish.retentionState).toBe('available')
    const { readChatTrace } = await import('../traces'),
      { assertTraceExportable } = await import('../lifecycle'),
      { emit } = await import('../../../events')
    const readonly = await readonlyVault(),
      table = selected.entityType === 'note' ? 'notes' : 'sources',
      column = change.endsWith('deletion') ? 'deleted_at' : 'ai_excluded',
      denied = column === 'deleted_at' ? 99 : 1
    try {
      expect(readChatTrace(readonly, vaultId, finish.runId).state).toBe('available')
      connection.prepare(`UPDATE ${table} SET ${column}=? WHERE id=?`).run(denied, selected.entityId)
      const reads = readonly.prepare('SELECT total_changes() n').get()
      expect(readChatTrace(readonly, vaultId, finish.runId).state).not.toBe('available')
      expect(() => assertTraceExportable(readonly, vaultId, finish.runId)).toThrow()
      expect(readonly.prepare('SELECT total_changes() n').get()).toEqual(reads)
      emit(selected.entityType === 'note' ? 'notes:changed' : 'sources:changed', undefined)
      expect(payloadCount(finish.runId)).toBe(0)
      expect(
        connection.prepare('SELECT query_payload_id,trace_payload_id,availability FROM rag_runs WHERE id=?').get(finish.runId)
      ).toEqual({ query_payload_id: null, trace_payload_id: null, availability: 'restricted' })
      connection.prepare(`UPDATE ${table} SET ${column}=? WHERE id=?`).run(column === 'deleted_at' ? null : 0, selected.entityId)
      emit(selected.entityType === 'note' ? 'notes:changed' : 'sources:changed', undefined)
      expect(readChatTrace(connection, vaultId, finish.runId).state).toBe('restricted')
      expect(() => assertTraceExportable(connection, vaultId, finish.runId)).toThrow()
      expect(payloadCount(finish.runId)).toBe(0)
      expect(answerBytes()).toEqual(original)
    } finally {
      readonly.close()
    }
  }
)

it.each(['conversation', 'message', 'project-with-empty-domain'] as const)(
  'retires native diagnostic text when its %s owner ends',
  async (ended) => {
    if (ended === 'project-with-empty-domain') {
      connection.exec(
        "INSERT INTO chat_projects(id,name,created_at,updated_at) VALUES('project','Native project',1,1); UPDATE conversations SET project_id='project' WHERE id='chat'"
      )
    }
    const finish = await captureNative({ emptyDomain: ended === 'project-with-empty-domain' })
    expect(finish.retentionState).toBe('available')
    const { readChatTrace } = await import('../traces'),
      { assertTraceExportable } = await import('../lifecycle'),
      { emit } = await import('../../../events')
    if (ended === 'conversation') connection.prepare("UPDATE conversations SET deleted_at=99 WHERE id='chat'").run()
    else if (ended === 'message') connection.prepare("DELETE FROM messages WHERE id='answer'").run()
    else connection.prepare("UPDATE chat_projects SET deleted_at=99 WHERE id='project'").run()
    expect(readChatTrace(connection, vaultId, finish.runId).state).not.toBe('available')
    expect(() => assertTraceExportable(connection, vaultId, finish.runId)).toThrow()
    emit(ended === 'project-with-empty-domain' ? 'chatProjects:changed' : 'chat:conversations-ended', undefined)
    expect(payloadCount(finish.runId)).toBe(0)
    expect(JSON.stringify(readChatTrace(connection, vaultId, finish.runId))).not.toContain(query)
    if (ended === 'conversation') connection.prepare("UPDATE conversations SET deleted_at=NULL WHERE id='chat'").run()
    if (ended === 'project-with-empty-domain') connection.prepare("UPDATE chat_projects SET deleted_at=NULL WHERE id='project'").run()
    expect(readChatTrace(connection, vaultId, finish.runId).state).not.toBe('available')
  }
)

it.each([false, true])('keeps real incognito native capture memory-only; temporary attachment=%s', async (attachment) => {
  await privateConversation(attachment)
  const finish = await captureNative({ conversationId: 'private-chat', messageId: 'private-answer' })
  expect(finish.retentionState).toBe('memory_only')
  const reader = readers.at(-1)!,
    expectedEmbedding = (await import('../../ai/embedding')).readQueryEmbeddingObservation(reader),
    { assertOwnedReadSession } = await import('../../ai/requestReadSession')
  readers.splice(0).forEach((reader) => reader.release())
  expect(() => assertOwnedReadSession(reader)).toThrow()
  const { readChatTrace, pinChatTrace } = await import('../traces'),
    { assertTraceExportable } = await import('../lifecycle')
  const replay = readChatTrace(connection, vaultId, finish.runId)
  expect(replay).toMatchObject({ state: 'available', retention: 'memory_only', query })
  if (replay.state !== 'available') throw new Error('TRACE_UNAVAILABLE')
  expect(replay.payload.queryEmbeddingObservation).toEqual(expectedEmbedding)
  expect(runs()).toBe(0)
  expect(payloadCount(finish.runId)).toBe(0)
  expect(connection.prepare("SELECT count(*) n FROM messages WHERE conversation_id='private-chat'").get()).toEqual({ n: 0 })
  expect(() => pinChatTrace(connection, vaultId, finish.runId, true)).toThrow('TRACE_UNAVAILABLE')
  expect(() => assertTraceExportable(connection, vaultId, finish.runId)).toThrow('TRACE_UNAVAILABLE')
  await closeOwner()
  await database.openDatabase()
  connection = database.getSqlite()
  expect(readChatTrace(connection, vaultId, finish.runId).state).toBe('not_collected')
})

it.each([false, true])('does not revive a sealed incognito trace after actual source revocation; event=%s', async (event) => {
  await privateConversation()
  const finish = await captureNative({ conversationId: 'private-chat', messageId: 'private-answer' }),
    { readChatTrace } = await import('../traces'),
    { emit } = await import('../../../events')
  readers.splice(0).forEach((reader) => reader.release())
  expect(readChatTrace(connection, vaultId, finish.runId).state).toBe('available')
  connection.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
  if (event) emit('sources:changed', undefined)
  const before = connection.prepare('SELECT total_changes() n').get(),
    denied = readChatTrace(connection, vaultId, finish.runId)
  expect(denied.state).not.toBe('available')
  expect(JSON.stringify(denied)).not.toContain(query)
  expect(connection.prepare('SELECT total_changes() n').get()).toEqual(before)
  connection.prepare("UPDATE sources SET ai_excluded=0 WHERE id='source'").run()
  emit('sources:changed', undefined)
  expect(readChatTrace(connection, vaultId, finish.runId).state).toBe('not_collected')
  expect(runs()).toBe(0)
  expect(payloadCount(finish.runId)).toBe(0)
})

it.each(['public-domain', 'empty-domain', 'removed-attachment', 'missing-history-source'] as const)(
  'does not persist a native query with private or unverifiable attachment history: %s',
  async (history) => {
    if (history === 'missing-history-source') {
      const { chatStorage } = await import('../../ai/chatStorage')
      chatStorage(connection).insertMessage({
        id: 'prior-answer',
        conversationId: 'chat',
        role: 'assistant',
        content: 'PRIVATE_HISTORY_ANSWER',
        context: JSON.stringify({ attachmentSourceIds: ['missing-private-source'] }),
        status: 'done',
        createdAt: 0,
        updatedAt: 0
      })
    } else {
      connection.exec(
        "INSERT INTO sources(id,title,kind,space,ai_excluded,accessed_at,created_at,updated_at) VALUES('private-source','Private history','file','attachment',1,1,1,1)"
      )
      connection
        .prepare('INSERT INTO conversation_attachments(conversation_id,source_id,removed_at,created_at) VALUES(?,?,?,1)')
        .run('chat', 'private-source', history === 'removed-attachment' ? 99 : null)
    }
    const finish = await captureNative({ emptyDomain: history === 'empty-domain' })
    expect(finish.retentionState).toBe('memory_only')
    const { readChatTrace } = await import('../traces'),
      { assertTraceExportable } = await import('../lifecycle')
    expect(readChatTrace(connection, vaultId, finish.runId)).toMatchObject({ state: 'available', retention: 'memory_only' })
    expect(runs()).toBe(0)
    expect(payloadCount(finish.runId)).toBe(0)
    expect(() => assertTraceExportable(connection, vaultId, finish.runId)).toThrow('TRACE_UNAVAILABLE')
  }
)

it('keeps an unknown current input closure in memory instead of using a known public native root as a persistence grant', async () => {
  const finish = await captureNative({ currentRoots: null })
  expect(finish.retentionState).toBe('memory_only')
  const { readChatTrace } = await import('../traces'),
    { assertTraceExportable } = await import('../lifecycle')
  expect(readChatTrace(connection, vaultId, finish.runId)).toMatchObject({
    state: 'available',
    retention: 'memory_only',
    payload: { reasonCodes: expect.arrayContaining(['EXTERNAL_DEPENDENCIES_UNVERIFIED']) }
  })
  expect(runs()).toBe(0)
  expect(() => assertTraceExportable(connection, vaultId, finish.runId)).toThrow('TRACE_UNAVAILABLE')
})

it('pins a permanent native trace without inventing an index and releases age protection when the user unpins it', async () => {
  const finish = await captureNative(),
    original = answerBytes()
  expect(finish.retentionState).toBe('available')
  const { readChatTrace, pinChatTrace } = await import('../traces'),
    { enforceTraceRetention, tracePinned } = await import('../retention'),
    { assertTraceExportable } = await import('../lifecycle')
  pinChatTrace(connection, vaultId, finish.runId, true)
  expect(tracePinned(connection, finish.runId)).toBe(true)
  await assertNoInventedIndex()
  const row = connection.prepare('SELECT created_at FROM rag_runs WHERE id=?').get(finish.runId) as { created_at: number }
  const clock = vi.spyOn(Date, 'now').mockReturnValue(row.created_at + 31 * 86400000)
  expect(enforceTraceRetention(connection, vaultId).retained).toBe(1)
  expect(readChatTrace(connection, vaultId, finish.runId).state).toBe('available')
  pinChatTrace(connection, vaultId, finish.runId, false)
  expect(tracePinned(connection, finish.runId)).toBe(false)
  enforceTraceRetention(connection, vaultId)
  expect(readChatTrace(connection, vaultId, finish.runId).state).toBe('expired')
  expect(payloadCount(finish.runId)).toBe(0)
  expect(() => assertTraceExportable(connection, vaultId, finish.runId)).toThrow('TRACE_EXPIRED')
  expect(() => pinChatTrace(connection, vaultId, finish.runId, true)).toThrow('TRACE_UNAVAILABLE')
  clock.mockRestore()
  expect(answerBytes()).toEqual(original)
})

it.each(['source-revocation', 'retention-disabled'] as const)(
  'lets %s override a native trace pin and never resurrects bytes',
  async (reason) => {
    const finish = await captureNative(),
      original = answerBytes()
    expect(finish.retentionState).toBe('available')
    const { readChatTrace, pinChatTrace } = await import('../traces'),
      { setTraceRetention, tracePinned } = await import('../retention'),
      { emit } = await import('../../../events')
    pinChatTrace(connection, vaultId, finish.runId, true)
    if (reason === 'source-revocation') {
      connection.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
      emit('sources:changed', undefined)
    } else setTraceRetention(connection, vaultId, { enabled: false })
    expect(readChatTrace(connection, vaultId, finish.runId).state).toBe(reason === 'source-revocation' ? 'restricted' : 'expired')
    expect(payloadCount(finish.runId)).toBe(0)
    expect(tracePinned(connection, finish.runId)).toBe(false)
    expect(() => pinChatTrace(connection, vaultId, finish.runId, true)).toThrow('TRACE_UNAVAILABLE')
    if (reason === 'source-revocation') {
      connection.prepare("UPDATE sources SET ai_excluded=0 WHERE id='source'").run()
      emit('sources:changed', undefined)
    } else setTraceRetention(connection, vaultId, { enabled: true })
    expect(readChatTrace(connection, vaultId, finish.runId).state).not.toBe('available')
    expect(payloadCount(finish.runId)).toBe(0)
    expect(answerBytes()).toEqual(original)
  }
)

it('reports native trace expiry from a readonly connection without writing, while the actual owner performs erasure', async () => {
  const finish = await captureNative()
  expect(finish.retentionState).toBe('available')
  const { readChatTrace } = await import('../traces'),
    { assertTraceExportable } = await import('../lifecycle'),
    { enforceTraceRetention } = await import('../retention')
  const readonly = await readonlyVault(),
    row = connection.prepare('SELECT created_at FROM rag_runs WHERE id=?').get(finish.runId) as { created_at: number }
  const clock = vi.spyOn(Date, 'now').mockReturnValue(row.created_at + 31 * 86400000)
  try {
    const before = readonly.prepare('SELECT total_changes() n').get()
    expect(readChatTrace(readonly, vaultId, finish.runId).state).toBe('expired')
    expect(() => assertTraceExportable(readonly, vaultId, finish.runId)).toThrow('TRACE_EXPIRED')
    expect(readonly.prepare('SELECT total_changes() n').get()).toEqual(before)
    expect(payloadCount(finish.runId)).toBe(2)
    enforceTraceRetention(connection, vaultId)
    expect(payloadCount(finish.runId)).toBe(0)
  } finally {
    clock.mockRestore()
    readonly.close()
  }
})
