import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type Database from 'better-sqlite3'
import { v7 as uuidv7 } from 'uuid'
const fixture = vi.hoisted(() => ({ dir: '' }))
vi.mock('electron', () => ({
  app: {
    getPath: () => fixture.dir,
    getAppPath: () => process.cwd(),
    getVersion: () => '0.14.22',
    getLocale: () => 'en-US',
    on() {},
    once() {}
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {} },
  dialog: {}
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
import { closeDatabase, getSqlite, openDatabase } from '../../../db'
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { putDerivedPayload, payloadHash } from '../../../db/derivedPayloads'
import { createKnowledgeAccess } from '../access'
import { createRegisteredReadAccess } from '../registeredReadAccess'
import { readHealthRegistry, registryDigest } from '../vaultRegistryRead'
import { publishSelectedFixture } from '../../ai/__tests__/selectedRetrievalFixture'
import { protectSourceEvidence } from '../../sourceEvidence'
import { EvidenceDependencyGraphSchema, INPUT_LINEAGE_PROTOCOL, type SourceRef } from '@shared/ragCore'
import { sourceEvidenceKey, sourceEvidenceOwnerKey } from '../../sourceEvidenceRead'
import { chatStorage } from '../../ai/chatStorage'
import { createRegisteredChatRead } from '../registeredChatRead'
fixture.dir = mkdtempSync(join(tmpdir(), 'jiwei-registered-access-'))
const vault = join(fixture.dir, 'vault'),
  configFile = join(fixture.dir, 'jiwei-config.json'),
  root = (entityId: string, entityType: 'source' | 'note' = 'source'): SourceRef => ({ vaultId: 'vault', entityType, entityId })
let readonly: Database.Database
function access() {
  return createRegisteredReadAccess(readonly, configFile, 'vault', registryDigest(readHealthRegistry(configFile)))
}
function chatRead() {
  const reader = access()
  return createRegisteredChatRead(
    readonly,
    () => {
      reader.policyStamp()
    },
    (id) => {
      reader.policyStamp()
      if (id !== 'vault') throw new Error('WRONG_VAULT')
    }
  )
}
beforeEach(async () => {
  mkdirSync(vault)
  writeFileSync(configFile, JSON.stringify({ dataDir: vault, vaults: [{ id: 'vault', name: 'Test', path: vault }] }))
  await openDatabase()
  getSqlite().exec(`
    INSERT INTO sources(id,title,kind,space,ai_excluded,accessed_at,created_at,updated_at,deleted_at) VALUES
      ('public','Public','file','library',0,1,1,1,NULL),
      ('excluded','Excluded','file','library',1,1,1,1,NULL),
      ('private','Private','file','attachment',1,1,1,1,NULL),
      ('deleted','Deleted','file','library',0,1,1,1,1);
    INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at)
      VALUES('segment','public',0,'paragraph','{}','Actual retained bytes','hash',1,1);
    INSERT INTO notes(id,title,learned_at,edited_at,created_at,updated_at) VALUES('note','Public note',1,1,1,1);
  `)
  readonly = openKnowledgeConnection(join(vault, 'jiwei.db'), { readonly: true })
  readonly.pragma('query_only=ON')
  readonly.pragma('trusted_schema=OFF')
})
afterEach(() => {
  if (readonly?.open) readonly.close()
  closeDatabase()
  rmSync(vault, { recursive: true, force: true })
})
afterAll(() => rmSync(fixture.dir, { recursive: true, force: true }))

it('uses the same public source and note policy as Main without writing the registered file', () => {
  const main = createKnowledgeAccess(getSqlite(), 'vault'),
    reader = access(),
    bytes = readFileSync(join(vault, 'jiwei.db')),
    changes = getSqlite().prepare('SELECT total_changes() n').get()
  for (const ref of [root('public'), root('excluded'), root('private'), root('deleted'), root('note', 'note')]) {
    expect(reader.visibleMetadata(ref)).toEqual(main.visibleMetadata(ref))
    for (const purpose of ['metadata', 'semantic_judgment', 'local_preview', 'persistence'] as const) {
      const request = { rootRef: ref, purpose, sink: { type: 'local' as const } }
      expect(reader.authorize(request)).toEqual(main.authorize(request))
    }
  }
  expect(getSqlite().prepare('SELECT total_changes() n').get()).toEqual(changes)
  expect(readFileSync(join(vault, 'jiwei.db'))).toEqual(bytes)
})

it('reads an actual immutable revision only through its fresh public retention and denies revocation, registry drift and closure', () => {
  const selected = publishSelectedFixture(getSqlite(), 'vault', root('public'), 'segment', 'Actual retained bytes'),
    main = createKnowledgeAccess(getSqlite(), 'vault'),
    reader = access(),
    request = { rootRef: root('public'), purpose: 'semantic_judgment' as const, sink: { type: 'local' as const } },
    stamp = reader.policyStamp()
  expect(reader.storedReadScope(request, selected.bundle.revision.id)).toEqual(main.storedReadScope(request, selected.bundle.revision.id))
  expect(reader.storedReadScope(request, selected.bundle.revision.id)).not.toBeNull()
  expect(() => putDerivedPayload(readonly, selected.bundle.scope, Buffer.from('forbidden write'))).toThrow()
  getSqlite().exec("UPDATE sources SET ai_excluded=1 WHERE id='public'")
  expect(reader.storedReadScope(request, selected.bundle.revision.id)).toBeNull()
  expect(reader.authorize(request, stamp).reasonCode).toBe('PERMISSION_CHANGED')
  const registry = readFileSync(configFile)
  writeFileSync(configFile, JSON.stringify({ dataDir: vault, vaults: [] }))
  expect(() => reader.authorize(request)).toThrow('PERMISSION_CHANGED')
  writeFileSync(configFile, registry)
  readonly.close()
  expect(() => reader.policyStamp()).toThrow('READ_ONLY_SCOPE')
})

it('does not manufacture Main private context, native consent, queue or evaluation send owners', () => {
  getSqlite().exec(`
    INSERT INTO conversations(id,kind,created_at,updated_at) VALUES('owner','chat',1,1);
    INSERT INTO conversation_attachments(conversation_id,source_id,created_at) VALUES('owner','private',1);
  `)
  const main = createKnowledgeAccess(getSqlite(), 'vault'),
    reader = access(),
    request = { rootRef: root('private'), conversationId: 'owner', purpose: 'semantic_judgment' as const, sink: { type: 'local' as const } }
  expect(main.authorize(request).decision).toBe('allowed')
  expect(() => reader.authorize(request)).toThrow('READ_ONLY_SCOPE')
  expect(reader.authorize({ ...request, conversationId: null }).decision).toBe('denied')
  expect(() => reader.authorize({ ...request, purpose: 'local_embedding' })).toThrow('READ_ONLY_SCOPE')
  expect(() => reader.authorize({ ...request, purpose: 'export', sink: { type: 'export', target: 'local_file' } })).toThrow(
    'READ_ONLY_SCOPE'
  )
  expect(() => reader.authorizeQuery({ type: 'local' }, null)).toThrow('READ_ONLY_SCOPE')
  expect(() => reader.authorizeWorkGenerationQuery({ type: 'local' }, null, {} as never)).toThrow('READ_ONLY_SCOPE')
  expect(() => reader.authorizeEvaluationGenerationQuery({ type: 'local' }, null, {} as never)).toThrow('READ_ONLY_SCOPE')
  expect(() => createRegisteredReadAccess(getSqlite(), configFile, 'vault', registryDigest(readHealthRegistry(configFile)))).toThrow(
    'READ_ONLY_SCOPE'
  )
})

it('rechecks actual derived source ancestry, web privacy and stored namespace without trusting a retained grant', () => {
  const db = getSqlite(),
    main = createKnowledgeAccess(db, 'vault'),
    artifactRef = uuidv7(),
    authorizationContext = main.authorize({ rootRef: root('public'), purpose: 'metadata', sink: { type: 'local' } }),
    graph = EvidenceDependencyGraphSchema.parse({
      artifactRef,
      inputProtocol: INPUT_LINEAGE_PROTOCOL,
      completeness: 'complete',
      dependencies: [
        {
          id: uuidv7(),
          artifactRef,
          parent: { type: 'root_metadata', rootRef: root('public'), capturedMetadataHash: payloadHash('Public') },
          purpose: 'metadata',
          authorizationContext,
          policyEpoch: authorizationContext.policyEpoch,
          state: 'valid'
        }
      ]
    })
  db.exec("INSERT INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES('derived','Derived','file','library',1,1,1)")
  db.transaction(() => protectSourceEvidence('derived', graph, ['https://docs.example.org/article']))()
  const reader = access(),
    request = { rootRef: root('derived'), purpose: 'semantic_judgment' as const, sink: { type: 'local' as const } }
  expect(reader.authorize(request).decision).toBe('allowed')
  expect(reader.authorize(request)).toEqual(main.authorize(request))
  db.prepare("INSERT INTO settings(key,value) VALUES('browser',?)").run(JSON.stringify({ aiBlockedSites: ['docs.example.org'] }))
  expect(reader.authorize(request).decision).toBe('denied')
  db.exec("DELETE FROM settings WHERE key='browser'; UPDATE sources SET ai_excluded=1 WHERE id='public'")
  expect(reader.authorize(request).decision).toBe('denied')
  db.exec("UPDATE sources SET ai_excluded=0 WHERE id='public'")
  for (const key of [sourceEvidenceKey('derived'), sourceEvidenceOwnerKey('derived')]) {
    const row = db.prepare('SELECT value FROM meta WHERE key=?').get(key) as { value: string }
    db.prepare('UPDATE meta SET value=? WHERE key=?').run(JSON.stringify({ ...JSON.parse(row.value), vaultId: 'another-vault' }), key)
  }
  expect(reader.authorize(request).decision).toBe('denied')
})

it('observes the actual ordinary retained chat context and rechecks the same public persistence grant as Main', () => {
  const db = getSqlite(),
    storage = chatStorage(db)
  storage.insertConversation({ id: 'ordinary', kind: 'chat', createdAt: 1, updatedAt: 1 })
  storage.insertMessage({
    id: 'ordinary-message',
    conversationId: 'ordinary',
    role: 'assistant',
    content: 'PUBLIC_RETAINED',
    status: 'done',
    createdAt: 1,
    updatedAt: 1
  })
  const reader = access(),
    main = createKnowledgeAccess(db, 'vault'),
    chat = chatRead(),
    request = { rootRef: root('public'), conversationId: 'ordinary', purpose: 'persistence' as const, sink: { type: 'local' as const } }
  expect(reader.authorize(request)).toEqual(main.authorize(request))
  expect(reader.authorize(request).decision).toBe('allowed')
  expect(chat.message('ordinary-message')?.content).toBe('PUBLIC_RETAINED')
  // Structural privacy flags belong to their current policy owner; ordinary
  // content edits deliberately cannot overwrite them through updateConversation.
  db.prepare('UPDATE conversations SET meta=? WHERE id=?').run(JSON.stringify({ suppressAttachmentMemory: true }), 'ordinary')
  expect(chat.message('ordinary-message')).toBeUndefined()
  expect(() => reader.authorize(request)).toThrow('READ_ONLY_SCOPE')
})

it('keeps genuine Main memory-only conversations and legacy incognito rows outside the registered owner', () => {
  const db = getSqlite(),
    storage = chatStorage(db)
  storage.insertConversation({ id: 'memory', title: 'PRIVATE_MEMORY_TITLE', incognito: true, kind: 'chat', createdAt: 1, updatedAt: 1 })
  storage.insertMessage({
    id: 'memory-message',
    conversationId: 'memory',
    role: 'assistant',
    content: 'PRIVATE_MEMORY_BODY',
    status: 'done',
    createdAt: 1,
    updatedAt: 1
  })
  db.exec(
    "INSERT INTO conversations(id,incognito,created_at,updated_at) VALUES('legacy-private',1,1,1); INSERT INTO messages(id,conversation_id,role,content,status,created_at,updated_at) VALUES('legacy-private-message','legacy-private','assistant','LEGACY_PRIVATE_BODY','done',1,1)"
  )
  const chat = chatRead()
  expect(storage.message('memory-message')?.content).toBe('PRIVATE_MEMORY_BODY')
  expect(db.prepare("SELECT 1 FROM messages WHERE id='memory-message'").get()).toBeUndefined()
  for (const id of ['memory', 'legacy-private']) expect(chat.contextOwner(id)).toBeNull()
  for (const id of ['memory-message', 'legacy-private-message']) expect(chat.message(id)).toBeUndefined()
  expect(storage.message('memory-message')?.content).toBe('PRIVATE_MEMORY_BODY')
})

it('does not revive removed private attachment history or indirect private note origins as a public chat owner', () => {
  const db = getSqlite(),
    storage = chatStorage(db)
  for (const id of ['removed-private', 'derived-private']) storage.insertConversation({ id, kind: 'chat', createdAt: 1, updatedAt: 1 })
  db.exec("INSERT INTO conversation_attachments(conversation_id,source_id,created_at,removed_at) VALUES('removed-private','private',1,2)")
  db.prepare(
    "INSERT INTO proposals(id,note_id,title,ops,op_status,status,created_at) VALUES('private-origin','note','Private origin',?,'[]','pending',1)"
  ).run(JSON.stringify({ ops: [], attachmentSourceIds: ['private'] }))
  db.exec("UPDATE notes SET ai_excluded=1 WHERE id='note'")
  db.prepare('UPDATE conversations SET meta=? WHERE id=?').run(JSON.stringify({ attachmentNotes: ['note'] }), 'derived-private')
  const chat = chatRead()
  expect(chat.privateHistory('derived-private')).toBe(false)
  expect(chat.contextOwner('derived-private')).toBeNull()
  expect(chat.contextOwner('removed-private')).toBeNull()
  expect(() =>
    access().authorize({ rootRef: root('public'), conversationId: 'derived-private', purpose: 'persistence', sink: { type: 'local' } })
  ).toThrow('READ_ONLY_SCOPE')
})

it('observes public project context from current stored relations and denies it immediately when its project is tombstoned', () => {
  const db = getSqlite()
  db.exec(
    "INSERT INTO chat_projects(id,name,created_at,updated_at) VALUES('public-project','Public',1,1); INSERT INTO conversations(id,project_id,created_at,updated_at) VALUES('project-chat','public-project',1,1); INSERT INTO project_sources(project_id,item_type,item_id,origin,created_at) VALUES('public-project','source','public','library',1)"
  )
  const reader = access(),
    main = createKnowledgeAccess(db, 'vault'),
    request = { rootRef: root('public'), conversationId: 'project-chat', purpose: 'persistence' as const, sink: { type: 'local' as const } }
  expect(reader.authorize(request)).toEqual(main.authorize(request))
  db.exec("UPDATE chat_projects SET deleted_at=2 WHERE id='public-project'")
  expect(chatRead().contextOwner('project-chat')).toBeNull()
  expect(() => reader.authorize(request)).toThrow('READ_ONLY_SCOPE')
})
