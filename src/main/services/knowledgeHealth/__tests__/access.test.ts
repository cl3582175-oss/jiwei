import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const fixture = vi.hoisted(() => ({ dir: '' }))
vi.mock('electron', () => ({ app: { getPath: () => fixture.dir }, BrowserWindow: {} }))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
import { authorizedPayloadScope, createKnowledgeAccess, endpointIdentity, type AccessRequest } from '../access'
import { v7 as uuidv7 } from 'uuid'
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { registerPayloadFunctions } from '../../../db/derivedPayloads'
import { jsonToYState } from '../../../lib/yjson'
import { addAttachmentOrigins } from '../../../lib/attachmentOrigins'
import { canReadSource } from '../../attachmentsAccess'
let connection: Database.Database
let access: ReturnType<typeof createKnowledgeAccess>
const cloud = { type: 'cloud' as const, providerId: 'provider', endpointIdentity: endpointIdentity('https://fixture.invalid/v1') }
const root = (id = 'source', entityType: 'source' | 'note' = 'source') => ({ vaultId: 'vault', entityType, entityId: id })
const request = (patch: Partial<AccessRequest> = {}): AccessRequest => ({
  rootRef: root(),
  purpose: 'generation',
  sink: cloud,
  conversationId: null,
  ...patch
})
function config(vaults = [{ id: 'vault', name: 'Fixture', path: join(fixture.dir, 'vault') }]) {
  writeFileSync(join(fixture.dir, 'jiwei-config.json'), JSON.stringify({ dataDir: join(fixture.dir, 'vault'), vaults }))
}
function source(id = 'source', space = 'library', excluded = 0) {
  connection
    .prepare("INSERT INTO sources(id,title,kind,space,ai_excluded,accessed_at,created_at,updated_at) VALUES(?,?,'file',?,?,1,1,1)")
    .run(id, `secret-title-${id}`, space, excluded)
}
function conversation(id = 'chat', project: string | null = null, incognito = 0) {
  connection
    .prepare('INSERT INTO conversations(id,project_id,incognito,created_at,updated_at) VALUES(?,?,?,1,1)')
    .run(id, project, incognito)
}
function attachment(id = 'source', owner = 'chat') {
  connection.prepare('INSERT INTO conversation_attachments(conversation_id,source_id,created_at) VALUES(?,?,1)').run(owner, id)
}
function project(id = 'project') {
  connection.prepare('INSERT INTO chat_projects(id,name,created_at,updated_at) VALUES(?,?,1,1)').run(id, id)
}
function projectSource(id = 'source', pid = 'project') {
  connection
    .prepare("INSERT INTO project_sources(project_id,item_type,item_id,origin,created_at) VALUES(?,'source',?,'upload',1)")
    .run(pid, id)
}
function embedding(mode: 'local' | 'cloud') {
  connection.prepare("INSERT INTO settings(key,value) VALUES('ai',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(
    JSON.stringify({
      chat: { providerId: 'provider', model: 'chat-model' },
      embedding: { mode, providerId: 'provider', model: 'embed-model' }
    })
  )
}
beforeEach(() => {
  fixture.dir = mkdtempSync(join(tmpdir(), 'jiwei-access-'))
  mkdirSync(join(fixture.dir, 'vault'))
  connection = openKnowledgeConnection(join(fixture.dir, 'vault', 'jiwei.db'))
  connection.loadExtension(getLoadablePath())
  connection.pragma('foreign_keys=ON')
  registerPayloadFunctions(connection)
  migrate(drizzle(connection), { migrationsFolder: 'resources/migrations' })
  config()
  connection
    .prepare(
      "INSERT INTO providers(id,kind,name,base_url,created_at,updated_at) VALUES('provider','custom','Fixture','https://fixture.invalid/v1',1,1)"
    )
    .run()
  embedding('local')
  access = createKnowledgeAccess(connection, 'vault')
})
afterEach(() => {
  connection.close()
  rmSync(fixture.dir, { recursive: true, force: true })
})
describe('trusted per-vault live access projection', () => {
  it('separates visible excluded metadata from AI evidence; hidden roots cannot affect count or titles', () => {
    source()
    source('excluded', 'library', 1)
    source('hidden', 'attachment', 1)
    const metadata = access.listMetadata()
    expect(metadata.count).toBe(2)
    expect(JSON.stringify(metadata)).not.toContain('hidden')
    expect(access.visibleMetadata(root('excluded'))?.aiExcluded).toBe(true)
    expect(access.authorize(request({ rootRef: root('excluded'), purpose: 'metadata', sink: { type: 'local' } })).decision).toBe('denied')
    expect(access.authorize(request()).decision).toBe('allowed')
    expect(() => access.authorize({ ...request({ rootRef: root('hidden') }), allowIds: ['hidden'] } as AccessRequest)).toThrow()
    expect(access.authorize(request({ rootRef: root('hidden') })).decision).toBe('denied')
  })
  it('rechecks notes exclusion/deletion and does not confuse profile/native identities with notes', () => {
    connection.prepare("INSERT INTO notes(id,title,learned_at,edited_at,created_at,updated_at) VALUES('note','note-title',1,1,1,1)").run()
    const input = request({ rootRef: root('note', 'note') })
    expect(access.authorize(input).decision).toBe('allowed')
    conversation()
    expect(access.authorize({ ...input, conversationId: 'chat' }).retention.grantRef).toBe('note')
    connection.prepare("UPDATE notes SET ai_excluded=1 WHERE id='note'").run()
    expect(access.authorize(input).reasonCode).toBe('AI_EXCLUDED')
    connection.prepare("UPDATE notes SET deleted_at=1 WHERE id='note'").run()
    expect(access.visibleMetadata(root('note', 'note'))).toBeNull()
    expect(access.authorize(input).decision).toBe('denied')
    expect(access.authorize(request({ rootRef: { ...root(), entityType: 'native' } })).decision).toBe('denied')
  })
  it('requires live own relationships, preserves generation and prevents archive then re-exclude bypass', () => {
    source('source', 'attachment', 1)
    conversation()
    conversation('other')
    attachment()
    const input = request({ conversationId: 'chat' })
    expect(canReadSource('source', 'chat', connection)).toBe(true)
    expect(access.authorize(input).decision).toBe('allowed')
    expect(access.authorize(request({ conversationId: 'other' })).decision).toBe('denied')
    connection.prepare('UPDATE conversation_attachments SET removed_at=1').run()
    expect(access.authorize(input).decision).toBe('denied')
    expect(access.authorize(request({ purpose: 'local_embedding', sink: { type: 'local' } })).decision).toBe('denied')
    connection.prepare('UPDATE conversation_attachments SET removed_at=NULL').run()
    connection.prepare("UPDATE sources SET space='library',ai_excluded=0").run()
    expect(access.authorize(input).decision).toBe('allowed')
    connection.prepare('UPDATE sources SET ai_excluded=1').run()
    expect(access.authorize(input).reasonCode).toBe('AI_EXCLUDED')
    connection.prepare('UPDATE sources SET deleted_at=1').run()
    expect(access.authorize(input).decision).toBe('denied')
  })
  it('derives project from the live conversation and revokes on project deletion/removal', () => {
    source('source', 'attachment', 1)
    project()
    project('other')
    projectSource()
    conversation('chat', 'project')
    conversation('other', 'other')
    const allowed = access.authorize(request({ conversationId: 'chat' }))
    expect(allowed.decision).toBe('allowed')
    expect(allowed.projectId).toBe('project')
    expect(allowed.retention.class).toBe('project')
    expect(access.authorize(request({ conversationId: 'other' })).decision).toBe('denied')
    connection.prepare('DELETE FROM project_sources').run()
    expect(access.authorize(request({ conversationId: 'chat' })).decision).toBe('denied')
    projectSource()
    connection.prepare('UPDATE chat_projects SET deleted_at=1').run()
    expect(access.authorize(request({ conversationId: 'chat' })).decision).toBe('denied')
  })
  it('preserves decision ownership without granting unrelated decisions', () => {
    source('source', 'attachment', 1)
    connection
      .prepare("INSERT INTO decisions(id,question,created_at,updated_at) VALUES('decision','fixture',1,1),('other','fixture',1,1)")
      .run()
    attachment('source', 'decision')
    expect(access.authorize(request({ conversationId: 'decision' })).decision).toBe('allowed')
    expect(access.authorize(request({ conversationId: 'other' })).decision).toBe('denied')
    connection.prepare("UPDATE decisions SET deleted_at=1 WHERE id='decision'").run()
    expect(access.authorize(request({ conversationId: 'decision' })).decision).toBe('denied')
  })
  it('does not turn reader provenance into a permanent grant', () => {
    source('source', 'attachment', 1)
    conversation()
    project()
    projectSource()
    attachment()
    connection
      .prepare("UPDATE conversations SET meta=? WHERE id='chat'")
      .run(JSON.stringify({ readerSource: { sourceId: 'source', projectId: 'project' } }))
    expect(access.authorize(request({ conversationId: 'chat' })).decision).toBe('allowed')
    connection.prepare('DELETE FROM project_sources').run()
    expect(access.authorize(request({ conversationId: 'chat' })).decision).toBe('denied')
    connection.prepare("UPDATE conversations SET meta='broken'").run()
    expect(access.authorize(request({ conversationId: 'chat' })).decision).toBe('denied')
  })
  it('retains private-local index eligibility only for live nonincognito associations and configured local sink', () => {
    source('source', 'attachment', 1)
    conversation()
    attachment()
    const input = request({ purpose: 'local_embedding', sink: { type: 'local' } })
    expect(access.authorize(input).decision).toBe('allowed')
    embedding('cloud')
    expect(access.authorize(input).decision).toBe('denied')
    expect(access.authorize(request({ purpose: 'cloud_embedding', conversationId: 'chat' })).reasonCode).toBe(
      'PRIVATE_CLOUD_EMBEDDING_FORBIDDEN'
    )
    embedding('local')
    conversation('private', null, 1)
    attachment('source', 'private')
    expect(access.authorize(input).decision).toBe('denied')
    const generation = access.authorize(request({ conversationId: 'private' }))
    expect(generation.decision).toBe('allowed')
    expect(generation.retention.bodyStorage).toBe('memory_only')
    expect(access.authorize(request({ purpose: 'persistence', sink: { type: 'local' }, conversationId: 'private' })).reasonCode).toBe(
      'PERSISTENCE_FORBIDDEN'
    )
    connection.prepare("UPDATE conversation_attachments SET removed_at=1 WHERE conversation_id='private'").run()
    expect(access.authorize(input).decision).toBe('allowed')
    attachment('source', 'incognito-draft:fixture')
    expect(access.authorize(input).decision).toBe('denied')
  })
  it('suppresses cloud queries independent of results, removed private history and narrowed source scopes', () => {
    source('private', 'attachment', 1)
    source()
    conversation()
    attachment('private')
    embedding('cloud')
    expect(access.authorizeQuery(cloud, 'chat').reasonCode).toBe('PRIVATE_CLOUD_EMBEDDING_FORBIDDEN')
    expect(access.authorize(request({ purpose: 'query_embedding', conversationId: 'chat' })).decision).toBe('denied')
    connection.prepare('UPDATE conversation_attachments SET removed_at=1').run()
    expect(access.authorizeQuery(cloud, 'chat').allowed).toBe(false)
    connection.prepare("UPDATE sources SET space='library',ai_excluded=0 WHERE id='private'").run()
    expect(access.authorizeQuery(cloud, 'chat').allowed).toBe(true)
    connection.prepare("UPDATE conversations SET meta='malformed'").run()
    expect(access.authorizeQuery(cloud, 'chat').allowed).toBe(false)
  })
  it('honors purpose and exact endpoint configuration without credential reads or permissive cloud fallback', () => {
    source()
    for (const purpose of ['semantic_judgment', 'reranking', 'evaluation_judge'] as const) {
      expect(access.authorize(request({ purpose })).reasonCode).toBe('PURPOSE_NOT_AUTHORIZED')
      expect(access.authorize(request({ purpose, sink: { type: 'local' } })).decision).toBe('allowed')
    }
    expect(access.authorize(request({ sink: { ...cloud, endpointIdentity: 'a'.repeat(64) } })).decision).toBe('denied')
    expect(access.authorize(request({ purpose: 'cloud_embedding' })).decision).toBe('denied')
    embedding('cloud')
    expect(access.authorize(request({ purpose: 'cloud_embedding' })).decision).toBe('allowed')
    connection.prepare("UPDATE providers SET base_url='https://changed.invalid'").run()
    expect(access.authorize(request()).decision).toBe('denied')
    expect(() => endpointIdentity('https://user:password@fixture.invalid')).toThrow('UNSAFE_PROVIDER_ENDPOINT')
    expect(() => access.authorize(request({ purpose: 'local_embedding' }))).toThrow()
  })
  it('has a durable atomic epoch across connections, invalidates live changes and rejects stale incarnation stamps', () => {
    source()
    const stamp = access.policyStamp()
    connection.prepare('UPDATE sources SET ai_excluded=1').run()
    expect(access.policyStamp().epoch).toBe(stamp.epoch + 1)
    expect(access.authorize(request(), stamp).reasonCode).toBe('PERMISSION_CHANGED')
    const current = access.policyStamp()
    const reopened = openKnowledgeConnection(connection.name, { readonly: true })
    try {
      const reader = createKnowledgeAccess(reopened, 'vault')
      expect(reader.policyStamp().epoch).toBe(current.epoch)
      expect(reader.authorize(request(), current).reasonCode).toBe('PERMISSION_CHANGED')
    } finally {
      reopened.close()
    }
    expect(() => connection.prepare('DELETE FROM access_policy_revision').run()).toThrow('POLICY_EPOCH_DELETE')
    expect(() => connection.prepare('UPDATE access_policy_revision SET epoch=0').run()).toThrow('POLICY_EPOCH_NON_MONOTONIC')
    const before = access.policyStamp().epoch
    expect(() =>
      connection.transaction(() => {
        connection.prepare('UPDATE sources SET ai_excluded=0').run()
        throw new Error('rollback')
      })()
    ).toThrow()
    expect(access.policyStamp().epoch).toBe(before)
  })
  it('rejects unknown/unregistered/foreign and personal DBs and live registry revocation', () => {
    source()
    expect(access.authorize(request({ rootRef: { ...root(), vaultId: 'foreign' } })).decision).toBe('denied')
    expect(() => createKnowledgeAccess(connection, 'unknown')).toThrow('UNTRUSTED_VAULT')
    const personal = new Database(join(fixture.dir, 'memory.db'))
    try {
      expect(() => createKnowledgeAccess(personal, 'vault')).toThrow('UNTRUSTED_VAULT')
    } finally {
      personal.close()
    }
    config([])
    expect(() => access.listMetadata()).toThrow('UNTRUSTED_VAULT')
    expect(() => access.authorize(request())).toThrow('UNTRUSTED_VAULT')
  })
  it('does not lose private query suppression when project attachments move out of the current scope', () => {
    source('source', 'attachment', 1)
    conversation()
    embedding('cloud')
    connection
      .prepare("INSERT INTO messages(id,conversation_id,role,context,created_at,updated_at) VALUES('message','chat','assistant',?,1,1)")
      .run(JSON.stringify({ projectPrivateSourceIds: ['source'] }))
    expect(access.authorizeQuery(cloud, 'chat').allowed).toBe(false)
    connection.prepare("UPDATE sources SET space='library',ai_excluded=0").run()
    expect(access.authorizeQuery(cloud, 'chat').allowed).toBe(true)
    connection.prepare('DELETE FROM sources').run()
    expect(access.authorizeQuery(cloud, 'chat').allowed).toBe(false)
  })
  it('keeps local project/orphan eligibility but not stale reader provenance', () => {
    source('source', 'attachment', 1)
    project()
    projectSource()
    const input = request({ purpose: 'local_embedding', sink: { type: 'local' } })
    expect(access.authorize(input).retention.class).toBe('project')
    connection.prepare('DELETE FROM project_sources').run()
    expect(access.authorize(input).decision).toBe('denied')
    attachment('source', 'orphan:fixture')
    expect(access.authorize(input).decision).toBe('allowed')
    connection.prepare('DELETE FROM conversation_attachments').run()
    conversation()
    attachment()
    connection
      .prepare('UPDATE conversations SET meta=?')
      .run(JSON.stringify({ readerSource: { sourceId: 'source', projectId: 'project' } }))
    expect(access.authorize(input).decision).toBe('denied')
  })
  it('invalidates each live authority family and resists replacement and overflow', () => {
    source()
    conversation()
    project()
    projectSource()
    attachment()
    connection.prepare("INSERT INTO decisions(id,question,created_at,updated_at) VALUES('decision','fixture',1,1)").run()
    connection.prepare("INSERT INTO messages(id,conversation_id,role,created_at,updated_at) VALUES('message','chat','assistant',1,1)").run()
    const unchanged = access.policyStamp().epoch
    connection.prepare("INSERT INTO settings(key,value) VALUES('theme','\"dark\"')").run()
    connection.prepare("UPDATE messages SET content='ordinary chat text'").run()
    expect(access.policyStamp().epoch).toBe(unchanged)
    const changes = [
      'UPDATE sources SET ai_excluded=1',
      "UPDATE conversations SET meta='{}'",
      'UPDATE conversations SET scope=\'{"type":"none"}\'',
      'UPDATE conversations SET incognito=1',
      "UPDATE chat_projects SET library_scope='none'",
      'UPDATE decisions SET deleted_at=1',
      'UPDATE conversation_attachments SET removed_at=1',
      'DELETE FROM project_sources',
      "UPDATE messages SET context='{}'",
      "UPDATE settings SET value='{}' WHERE key='ai'",
      'UPDATE providers SET enabled=0'
    ]
    for (const change of changes) {
      const before = access.policyStamp().epoch
      connection.prepare(change).run()
      expect(access.policyStamp().epoch, change).toBe(before + 1)
    }
    expect(() => connection.prepare('INSERT OR REPLACE INTO access_policy_revision VALUES(1,0)').run()).toThrow('POLICY_EPOCH_REPLACE')
    const guard = connection.prepare("SELECT sql FROM sqlite_master WHERE name='access_policy_monotonic'").get() as { sql: string }
    // Only fixture setup bypasses monotonic advancement to reach the real overflow boundary.
    connection.exec('DROP TRIGGER access_policy_monotonic')
    connection.prepare('UPDATE access_policy_revision SET epoch=?').run(Number.MAX_SAFE_INTEGER)
    connection.exec(guard.sql)
    expect(() => connection.prepare('UPDATE sources SET ai_excluded=0').run()).toThrow()
    expect(connection.prepare('SELECT ai_excluded FROM sources').get()).toEqual({ ai_excluded: 1 })
    expect(access.policyStamp().epoch).toBe(Number.MAX_SAFE_INTEGER)
  })
  it('T043 diagnostic receipts do not change authority while attachment provenance and unknown context fields still do', () => {
    conversation()
    connection
      .prepare(
        "INSERT INTO messages(id,conversation_id,role,context,created_at,updated_at) VALUES('diagnostic','chat','assistant','{}',1,1)"
      )
      .run()
    const update = connection.prepare("UPDATE messages SET context=? WHERE id='diagnostic'")
    const initial = access.policyStamp().epoch
    update.run(JSON.stringify({ modelTransport: { observedAttempts: 1 }, knowledgeTrace: { runId: 'metadata-only' } }))
    expect(access.policyStamp().epoch).toBe(initial)
    update.run(
      JSON.stringify({
        modelTransport: { observedAttempts: 2 },
        knowledgeTrace: { runId: 'metadata-only' },
        attachmentSourceIds: ['source']
      })
    )
    expect(access.policyStamp().epoch).toBe(initial + 1)
    update.run(
      JSON.stringify({
        modelTransport: { observedAttempts: 3 },
        knowledgeTrace: { runId: 'changed-receipt' },
        attachmentSourceIds: ['source']
      })
    )
    expect(access.policyStamp().epoch).toBe(initial + 1)
    update.run(JSON.stringify({ attachmentSourceIds: ['other'], unknownPermissionInput: true }))
    expect(access.policyStamp().epoch).toBe(initial + 2)
    update.run('invalid context remains conservative')
    expect(access.policyStamp().epoch).toBe(initial + 3)
  })
  it('rejects A replaced by B after opening but before creating its access factory', () => {
    source()
    const path = connection.name
    renameSync(path, path + '.old')
    const replacement = new Database(path)
    replacement.exec("CREATE TABLE marker(value TEXT); INSERT INTO marker VALUES('B')")
    replacement.close()
    expect(connection.prepare('SELECT title FROM sources').get()).toEqual({ title: 'secret-title-source' })
    expect(() => createKnowledgeAccess(connection, 'vault')).toThrow('UNTRUSTED_VAULT')
  })

  it('rejects unattested and closed connections and replacement after factory creation', () => {
    source()
    const unattested = new Database(connection.name)
    try {
      expect(() => createKnowledgeAccess(unattested, 'vault')).toThrow('UNTRUSTED_VAULT')
    } finally {
      unattested.close()
    }
    const readonly = openKnowledgeConnection(connection.name, { readonly: true })
    const reader = createKnowledgeAccess(readonly, 'vault')
    expect(reader.visibleMetadata(root())?.title).toBe('secret-title-source')
    readonly.close()
    expect(() => reader.listMetadata()).toThrow('UNTRUSTED_VAULT')
    expect(() => createKnowledgeAccess(readonly, 'vault')).toThrow('UNTRUSTED_VAULT')
    renameSync(connection.name, connection.name + '.old')
    const replacement = new Database(connection.name)
    replacement.close()
    expect(() => access.listMetadata()).toThrow('UNTRUSTED_VAULT')
  })
})

describe('selected stored input ownership is separate from new output retention', () => {
  function retained(retention: 'source' | 'conversation' | 'project', grantRef: string, expiresAt: number | null = null) {
    const id = uuidv7(),
      lifecycle = JSON.stringify([retention, grantRef, expiresAt])
    connection
      .prepare(
        "INSERT INTO representation_revisions(id,root_type,root_id,payload_scope_key,origin,source_epoch,content_hash,author,reason,availability,created_at,updated_at) VALUES(?,'source','source',?,'machine',1,?,'machine','FIXTURE','available',1,1)"
      )
      .run(id, JSON.stringify(['source', 'source', lifecycle]), 'a'.repeat(64))
    return { id, scope: { rootType: 'source' as const, rootId: 'source', lifecycle } }
  }
  it('reads a still-public stored source in incognito while refusing new persistent output', () => {
    source()
    conversation('chat', null, 1)
    const stored = retained('source', 'source'),
      input = request({ conversationId: 'chat' })
    expect(access.storedReadScope(input, stored.id)).toEqual(stored.scope)
    expect(authorizedPayloadScope(access.authorize(input))).toBeNull()
    expect(access.storedReadScope({ ...input, rootRef: root('different') }, stored.id)).toBeNull()
    connection.prepare('UPDATE sources SET ai_excluded=1').run()
    expect(access.storedReadScope(input, stored.id)).toBeNull()
  })
  it('does not transfer a retained conversation lifetime to another conversation with a new grant', () => {
    source('source', 'attachment', 1)
    conversation()
    conversation('other')
    attachment()
    attachment('source', 'other')
    const stored = retained('conversation', 'chat')
    expect(access.authorize(request({ conversationId: 'other' })).decision).toBe('allowed')
    expect(access.storedReadScope(request({ conversationId: 'other' }), stored.id)).toBeNull()
    expect(access.storedReadScope(request({ conversationId: 'chat' }), stored.id)).toEqual(stored.scope)
    connection.prepare("UPDATE conversations SET incognito=1 WHERE id='chat'").run()
    expect(access.storedReadScope(request({ conversationId: 'chat' }), stored.id)).toBeNull()
  })
  it('honors project membership and the actual dedicated file-reader relation, and rejects expiry/removal', () => {
    source('source', 'attachment', 1)
    project()
    projectSource()
    conversation('chat', 'project')
    conversation('reader')
    attachment('source', 'reader')
    connection
      .prepare("UPDATE conversations SET meta=? WHERE id='reader'")
      .run(JSON.stringify({ readerSource: { projectId: 'project', sourceId: 'source' } }))
    const stored = retained('project', 'project')
    expect(access.storedReadScope(request({ conversationId: 'chat' }), stored.id)).toEqual(stored.scope)
    expect(access.storedReadScope(request({ conversationId: 'reader' }), stored.id)).toEqual(stored.scope)
    const expired = retained('project', 'project', Date.now() - 1)
    expect(access.storedReadScope(request({ conversationId: 'chat' }), expired.id)).toBeNull()
    connection.prepare('DELETE FROM project_sources').run()
    expect(access.storedReadScope(request({ conversationId: 'reader' }), stored.id)).toBeNull()
    expect(access.storedReadScope(request({ conversationId: 'chat' }), stored.id)).toBeNull()
  })
  it('composes private note origins for scoped use without granting durable input/index storage', () => {
    conversation()
    conversation('other')
    source('private-a', 'attachment', 1)
    source('private-b', 'attachment', 1)
    attachment('private-a')
    attachment('private-b')
    connection
      .prepare(
        "INSERT INTO notes(id,title,ai_excluded,learned_at,edited_at,created_at,updated_at) VALUES('derived-note','hidden-title',1,1,1,1,1)"
      )
      .run()
    const state = jsonToYState({ type: 'doc', content: [] })
    connection.prepare('INSERT INTO note_docs(note_id,state,updated_at) VALUES(?,?,1)').run('derived-note', Buffer.from(state))
    const update = addAttachmentOrigins(state, ['private-a'])!
    connection.prepare('INSERT INTO note_updates(note_id,"update",created_at) VALUES(?,?,1)').run('derived-note', Buffer.from(update))
    connection
      .prepare(
        "INSERT INTO proposals(id,note_id,title,ops,op_status,status,created_at) VALUES('private-proposal','derived-note','title',?,'[]','pending',1)"
      )
      .run(JSON.stringify({ ops: [], attachmentSourceIds: ['private-b'] }))
    const local = request({
      rootRef: root('derived-note', 'note'),
      conversationId: 'chat',
      purpose: 'semantic_judgment',
      sink: { type: 'local' }
    })
    const grant = access.authorize(local)
    expect(grant.decision).toBe('allowed')
    expect(grant.retention.bodyStorage).toBe('memory_only')
    expect(authorizedPayloadScope(grant)).toBeNull()
    expect(access.visibleMetadata(local.rootRef)).toBeNull()
    expect(access.visibleMetadata(local.rootRef, 'chat')?.private).toBe(true)
    expect(access.authorize({ ...local, purpose: 'generation', sink: cloud }).decision).toBe('allowed')
    expect(access.authorize({ ...local, purpose: 'persistence' }).decision).toBe('denied')
    expect(access.authorize({ ...local, purpose: 'local_embedding' }).reasonCode).toBe('PERSISTENT_INDEX_FORBIDDEN')
    expect(access.authorize({ ...local, purpose: 'cloud_embedding', sink: cloud }).reasonCode).toBe('PRIVATE_CLOUD_EMBEDDING_FORBIDDEN')
    expect(access.authorize({ ...local, purpose: 'query_embedding', sink: cloud }).reasonCode).toBe('PRIVATE_CLOUD_EMBEDDING_FORBIDDEN')
    expect(access.authorize({ ...local, conversationId: 'other' }).decision).toBe('denied')
    connection.prepare("UPDATE conversation_attachments SET removed_at=1 WHERE source_id='private-b'").run()
    expect(access.authorize(local).decision).toBe('denied')
    connection.prepare("UPDATE conversation_attachments SET removed_at=NULL WHERE source_id='private-b'").run()
    connection.prepare("UPDATE notes SET user_ai_excluded=1 WHERE id='derived-note'").run()
    expect(access.authorize(local).reasonCode).toBe('AI_EXCLUDED')
    connection.prepare("UPDATE notes SET user_ai_excluded=0 WHERE id='derived-note'").run()
    connection.prepare("DELETE FROM sources WHERE id='private-b'").run()
    expect(access.authorize(local).decision).toBe('denied')
    connection.prepare("INSERT INTO released_attachments(source_id,released_at) VALUES('private-b',1)").run()
    expect(access.authorize(local).decision).toBe('allowed')
  })
  it('suppresses cloud query from actual private-note input with no bare attachment relation in this context', () => {
    conversation()
    conversation('note-only')
    source('private-source', 'attachment', 1)
    attachment('private-source')
    connection
      .prepare(
        "INSERT INTO notes(id,title,ai_excluded,learned_at,edited_at,created_at,updated_at) VALUES('derived-note','hidden-title',1,1,1,1,1)"
      )
      .run()
    const state = jsonToYState({ type: 'doc', content: [] }),
      update = addAttachmentOrigins(state, ['private-source'])!
    connection.prepare('INSERT INTO note_docs(note_id,state,updated_at) VALUES(?,?,1)').run('derived-note', Buffer.from(state))
    connection.prepare('INSERT INTO note_updates(note_id,"update",created_at) VALUES(?,?,1)').run('derived-note', Buffer.from(update))
    connection.prepare("UPDATE conversations SET meta=? WHERE id='note-only'").run(JSON.stringify({ attachmentNotes: ['derived-note'] }))
    embedding('cloud')
    expect(access.authorizeQuery(cloud, 'note-only').reasonCode).toBe('PRIVATE_CLOUD_EMBEDDING_FORBIDDEN')
    connection.prepare("UPDATE conversations SET meta='{}' WHERE id='note-only'").run()
    expect(access.authorizeQuery(cloud, 'note-only').allowed).toBe(true)
  })
})

it('local preview is an explicit local-only body purpose and does not inherit metadata visibility', () => {
  source('preview-public')
  source('preview-excluded', 'library', 1)
  source('preview-private', 'attachment')
  const preview = (id: string) => ({ rootRef: root(id), purpose: 'local_preview' as const, sink: { type: 'local' as const } })
  expect(access.authorize(preview('preview-public'))).toMatchObject({ decision: 'allowed', sourceClass: 'knowledge' })
  expect(() => access.authorize({ ...preview('preview-public'), sink: cloud })).toThrow()
  expect(access.visibleMetadata(root('preview-excluded'))).not.toBeNull()
  expect(access.authorize(preview('preview-excluded'))).toMatchObject({ decision: 'allowed' })
  expect(access.authorize({ ...preview('preview-excluded'), purpose: 'generation' })).toMatchObject({
    decision: 'denied',
    reasonCode: 'AI_EXCLUDED'
  })
  expect(access.authorize(preview('preview-private'))).toMatchObject({ decision: 'denied' })
})
