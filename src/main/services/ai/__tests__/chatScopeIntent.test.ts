import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChatScope } from '@shared/schemas'
const fixture = vi.hoisted(() => ({ dir: '' }))
vi.mock('electron', () => ({ app: { getPath: () => fixture.dir }, BrowserWindow: { getAllWindows: () => [] } }))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { registerPayloadFunctions } from '../../../db/derivedPayloads'
import { resolveChatScopeIntent, storeChatScopeIntent, intentHardScope } from '../chatScopeIntent'
import { createRequestReadSession } from '../requestReadSession'
let db: Database.Database
const vaultId = 'vault'
beforeEach(() => {
  fixture.dir = mkdtempSync(join(tmpdir(), 'jiwei-intent-'))
  mkdirSync(join(fixture.dir, 'vault'))
  db = openKnowledgeConnection(join(fixture.dir, 'vault', 'jiwei.db'))
  db.loadExtension(getLoadablePath())
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(fixture.dir, 'jiwei-config.json'),
    JSON.stringify({ dataDir: join(fixture.dir, 'vault'), vaults: [{ id: vaultId, name: 'Fixture', path: join(fixture.dir, 'vault') }] })
  )
  db.prepare("INSERT INTO chat_projects(id,name,library_scope,created_at,updated_at) VALUES('p','Fixture','none',1,1)").run()
  db.prepare(
    'INSERT INTO conversations(id,project_id,scope,meta,created_at,updated_at) VALUES(\'chat\',\'p\',\'{"type":"all"}\',\'{"attachmentNotes":[],"keep":"owner-metadata"}\',1,1)'
  ).run()
  for (const id of ['A', 'B', 'C'])
    db.prepare("INSERT INTO sources(id,title,kind,accessed_at,created_at,updated_at) VALUES(?,?,'file',1,1,1)").run(id, id)
  for (const id of ['A', 'B'])
    db.prepare("INSERT INTO project_sources(project_id,item_type,item_id,origin,created_at) VALUES('p','source',?,'library',1)").run(id)
})
afterEach(() => {
  db.close()
  rmSync(fixture.dir, { recursive: true, force: true })
})
const resolve = (requestedScope?: ChatScope) => resolveChatScopeIntent(db, { conversationId: 'chat', projectId: 'p', requestedScope })
function capture(selection: ReturnType<typeof resolve>) {
  storeChatScopeIntent(db, 'chat', selection)
  const reader = createRequestReadSession(
    { vaultId, connection: db },
    {
      conversationId: 'chat',
      requestedHardScope: intentHardScope(selection.intent, vaultId),
      currentSupplements: ['A', 'B', 'C'].map((entityId) => ({ vaultId, entityType: 'source', entityId })),
      constraints: [],
      purpose: 'semantic_judgment',
      sink: { type: 'local' },
      queryEmbeddingSink: null
    }
  )
  try {
    return reader.bindings.map((b) => b.rootRef.entityId).sort()
  } finally {
    reader.release()
  }
}
it('keeps explicit A and empty closed while default none uses actual project supplements', () => {
  const defaults = resolve()
  expect(defaults.intent).toEqual({ version: 1, mode: 'default', origin: 'legacy' })
  expect(capture(defaults)).toEqual(['A', 'B'])
  expect(capture(resolve({ type: 'items', notes: [], sources: ['A'] }))).toEqual(['A'])
  expect(resolve().resolvedFrom).toBe('retained')
  expect(capture(resolve())).toEqual(['A'])
  expect(capture(resolve({ type: 'none' }))).toEqual([])
  expect(capture(resolve())).toEqual([])
  expect(JSON.parse((db.prepare("SELECT meta FROM conversations WHERE id='chat'").get() as { meta: string }).meta).keep).toBe(
    'owner-metadata'
  )
})
it('explicit all clears an old hard choice and overrides project default none', () => {
  capture(resolve({ type: 'items', notes: [], sources: ['A'] }))
  const all = resolve({ type: 'all' })
  expect(all.intent.mode).toBe('explicit')
  expect(intentHardScope(all.intent, vaultId)).toBeNull()
  expect(capture(all)).toEqual(['A', 'B', 'C'])
  expect(capture(resolve())).toEqual(['A', 'B', 'C'])
})
it('resolves retained defaults from the actual current project while preserving explicit choices', () => {
  capture(resolve())
  db.prepare("UPDATE chat_projects SET library_scope='all' WHERE id='p'").run()
  expect(capture(resolve())).toEqual(['A', 'B', 'C'])
  capture(resolve({ type: 'items', notes: [], sources: ['A'] }))
  db.prepare("UPDATE chat_projects SET library_scope='none' WHERE id='p'").run()
  expect(capture(resolve())).toEqual(['A'])
})
it('treats legacy non-all as hard and invalid future intent never silently widens', () => {
  db.prepare("UPDATE conversations SET scope=?,meta=? WHERE id='chat'").run(
    JSON.stringify({ type: 'items', notes: [], sources: ['A'] }),
    JSON.stringify({ retrievalScopeIntent: { version: 99, mode: 'default' } })
  )
  expect(resolve().resolvedFrom).toBe('legacy')
  expect(capture(resolve())).toEqual(['A'])
  db.prepare('UPDATE conversations SET scope=\'{"type":"all"}\',meta=\'{"retrievalScopeIntent":{"version":99}}\' WHERE id=\'chat\'').run()
  expect(() => resolve()).toThrow('RETRIEVAL_SCOPE_INTENT_INVALID')
  expect(capture(resolve({ type: 'none' }))).toEqual([])
  db.prepare('UPDATE conversations SET scope=\'{"type":"none"}\',meta=NULL WHERE id=\'chat\'').run()
  expect(capture(resolve())).toEqual([])
})
