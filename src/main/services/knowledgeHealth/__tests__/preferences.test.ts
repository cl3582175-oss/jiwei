import { afterAll, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const fixture = vi.hoisted(() => ({ dir: '' }))
vi.mock('electron', () => ({
  app: {
    getPath: () => fixture.dir,
    getAppPath: () => process.cwd(),
    getVersion: () => '0.14.22',
    getLocale: () => 'en-US',
    isPackaged: false,
    on() {},
    once() {}
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {} },
  dialog: {}
}))
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
import * as database from '../../../db'
import { closeDatabase, getSqlite, openDatabase } from '../../../db'
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { readRetrievalDataStamp, validateRepresentationMetadata } from '../../../db/representationMetadata'
import { registerPayloadFunctions } from '../../../db/derivedPayloads'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { publishSelectedFixture } from '../../ai/__tests__/selectedRetrievalFixture'
import { getLocationPrefs, saveLocationPrefs } from '../preferences'
import { defaultHealthLocationPrefs } from '@shared/knowledgeHealth'
import { HealthLocationPrefsSchema, HealthFiltersSchema } from '@shared/knowledgeHealthSchemas'
fixture.dir = mkdtempSync(join(tmpdir(), 'jiwei-health-preferences-'))
const vault = join(fixture.dir, 'vault')
const defaults = () => defaultHealthLocationPrefs()
beforeEach(async () => {
  closeDatabase()
  rmSync(vault, { recursive: true, force: true })
  mkdirSync(vault)
  writeFileSync(
    join(fixture.dir, 'jiwei-config.json'),
    JSON.stringify({ dataDir: vault, vaults: [{ id: 'registered', name: 'Fixture', path: vault }] })
  )
  await openDatabase()
  getSqlite().exec(
    "INSERT OR REPLACE INTO meta(key,value) VALUES('vault_id','device-identity'); INSERT INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES('s','private-title','document','library',1,1,1)"
  )
})
afterAll(() => {
  closeDatabase()
  rmSync(fixture.dir, { recursive: true, force: true })
})
it('persists safe metadata across a real database reopen and never stores search/body text', async () => {
  const prefs = {
    ...defaults(),
    tab: 'parsing' as const,
    mode: 'advanced' as const,
    filters: { search: 'sensitive question/original', format: ['pdf'] },
    restore: { type: 'source' as const, ref: { vaultId: 'registered', entityType: 'source' as const, entityId: 's' } }
  }
  expect(saveLocationPrefs({ vaultId: 'registered', prefs })).toMatchObject({
    ok: true,
    data: { prefs: { tab: 'parsing', filters: { format: ['pdf'] } }, notice: null }
  })
  const rows = getSqlite().prepare('SELECT * FROM ui_states').all()
  expect(JSON.stringify(rows)).not.toMatch(/sensitive|private-title|device-identity|search/)
  closeDatabase()
  await openDatabase()
  expect(getLocationPrefs({ vaultId: 'registered' })).toMatchObject({
    ok: true,
    data: { prefs: { tab: 'parsing', mode: 'advanced', restore: prefs.restore } }
  })
  expect(saveLocationPrefs({ vaultId: 'device-identity', prefs })).toMatchObject({ ok: false, error: { code: 'WRONG_VAULT' } })
})
it('keeps the validated retrieval snapshot across a health filter preference update', () => {
  const db = getSqlite()
  validateRepresentationMetadata(db)
  const stamp = readRetrievalDataStamp(db),
    statements = vi.spyOn(db, 'prepare')
  try {
    const prefs = { ...defaults(), filters: { status: ['ready' as const] } }
    expect(saveLocationPrefs({ vaultId: 'registered', prefs })).toMatchObject({
      ok: true,
      data: { prefs: { filters: prefs.filters } }
    })
    expect(readRetrievalDataStamp(db)).toBe(stamp)
    validateRepresentationMetadata(db)
    expect(statements.mock.calls.some(([sql]) => /FROM retrieval_projections$/.test(sql))).toBe(false)
  } finally {
    statements.mockRestore()
  }
})

it('invalidates the retrieval stamp if a health preference trigger changes a source', () => {
  const db = getSqlite()
  db.exec(`CREATE TRIGGER health_pref_changes_source AFTER INSERT ON ui_states BEGIN
    UPDATE sources SET title='Changed by trigger' WHERE id='s';
  END`)
  validateRepresentationMetadata(db)
  const stamp = readRetrievalDataStamp(db)
  expect(saveLocationPrefs({ vaultId: 'registered', prefs: defaults() }).ok).toBe(true)
  expect(db.prepare("SELECT title FROM sources WHERE id='s'").get()).toEqual({ title: 'Changed by trigger' })
  expect(readRetrievalDataStamp(db)).not.toBe(stamp)
})

it('revalidates source metadata without carrying private grants or treating AI exclusion as local exclusion', () => {
  const prefs = {
    ...defaults(),
    restore: { type: 'source' as const, ref: { vaultId: 'registered', entityType: 'source' as const, entityId: 's' } }
  }
  getSqlite().exec("UPDATE sources SET ai_excluded=1 WHERE id='s'")
  expect(saveLocationPrefs({ vaultId: 'registered', prefs })).toMatchObject({ ok: true, data: { prefs: { restore: prefs.restore } } })
  getSqlite().exec("UPDATE sources SET space='attachment' WHERE id='s'")
  expect(getLocationPrefs({ vaultId: 'registered' })).toMatchObject({
    ok: true,
    data: { prefs: { restore: { type: 'list' } }, notice: 'target_unavailable' }
  })
  expect(
    saveLocationPrefs({
      vaultId: 'registered',
      prefs: { ...prefs, restore: { type: 'source', ref: { ...prefs.restore.ref, vaultId: 'other' } } }
    })
  ).toMatchObject({ ok: true, data: { prefs: { restore: { type: 'list' } }, notice: 'wrong_vault' } })
})
it('restores locally visible note metadata despite AI exclusion and falls back for unsupported native targets', () => {
  getSqlite().exec(
    "INSERT INTO notes(id,title,ai_excluded,user_ai_excluded,learned_at,created_at,updated_at,edited_at) VALUES('n','private title',1,1,1,1,1,1)"
  )
  const ref = { vaultId: 'registered', entityType: 'note' as const, entityId: 'n' }
  expect(saveLocationPrefs({ vaultId: 'registered', prefs: { ...defaults(), restore: { type: 'source', ref } } })).toMatchObject({
    ok: true,
    data: { notice: null, prefs: { restore: { type: 'source', ref } } }
  })
  getSqlite().exec("UPDATE notes SET deleted_at=1 WHERE id='n'")
  expect(getLocationPrefs({ vaultId: 'registered' })).toMatchObject({
    ok: true,
    data: { notice: 'target_unavailable', prefs: { restore: { type: 'list' } } }
  })
  expect(
    saveLocationPrefs({
      vaultId: 'registered',
      prefs: { ...defaults(), restore: { type: 'source', ref: { ...ref, entityType: 'native' } } }
    })
  ).toMatchObject({ ok: true, data: { notice: 'target_unavailable', prefs: { restore: { type: 'list' } } } })
})
it('enforces percentages, strict safe identifiers, bounded JSON and safe corrupt/legacy fallback', () => {
  for (const columnLayout of [
    { source: 1, structure: 1, chunks: 1 },
    { source: 52, structure: 24, chunks: 24 },
    { source: 40, structure: 23, chunks: 37 }
  ])
    expect(HealthLocationPrefsSchema.safeParse({ ...defaults(), columnLayout }).success).toBe(false)
  expect(HealthFiltersSchema.safeParse({ search: 'live question' }).success).toBe(true)
  expect(HealthLocationPrefsSchema.safeParse({ ...defaults(), filters: { format: ['original text here'] } }).success).toBe(false)
  saveLocationPrefs({ vaultId: 'registered', prefs: defaults() })
  for (const state of ['{broken', JSON.stringify({ ...defaults(), original: 'secret' }), ' '.repeat(17000)]) {
    getSqlite().prepare('UPDATE ui_states SET state=?').run(state)
    expect(getLocationPrefs({ vaultId: 'registered' })).toEqual({ ok: true, data: { prefs: defaults(), notice: 'invalid_preferences' } })
  }
})
it('keeps each registered database independent and rejects requests targeting a different open owner', async () => {
  const prefs = { ...defaults(), tab: 'evaluation' as const }
  expect(saveLocationPrefs({ vaultId: 'registered', prefs }).ok).toBe(true)
  const second = join(fixture.dir, 'second')
  rmSync(second, { recursive: true, force: true })
  mkdirSync(second)
  const entries = [
    { id: 'registered', name: 'First', path: vault },
    { id: 'second', name: 'Second', path: second }
  ]
  writeFileSync(join(fixture.dir, 'jiwei-config.json'), JSON.stringify({ dataDir: second, vaults: entries }))
  const connection = openKnowledgeConnection(join(second, 'jiwei.db'))
  connection.loadExtension(getLoadablePath())
  registerPayloadFunctions(connection)
  migrate(drizzle(connection), { migrationsFolder: 'resources/migrations' })
  // The product relaunches to switch libraries; swap only the current-connection
  // accessor in this unit test, keeping real files, attestation and registration.
  const current = vi.spyOn(database, 'getSqlite').mockReturnValue(connection)
  try {
    expect(getLocationPrefs({ vaultId: 'second' })).toEqual({ ok: true, data: { prefs: defaults(), notice: null } })
    expect(saveLocationPrefs({ vaultId: 'registered', prefs })).toMatchObject({ ok: false, error: { code: 'WRONG_VAULT' } })
    expect(connection.prepare('SELECT COUNT(*) n FROM ui_states').get()).toEqual({ n: 0 })
  } finally {
    current.mockRestore()
    connection.close()
  }
  closeDatabase()
  writeFileSync(join(fixture.dir, 'jiwei-config.json'), JSON.stringify({ dataDir: vault, vaults: entries }))
  await openDatabase()
  expect(getLocationPrefs({ vaultId: 'registered' })).toMatchObject({ ok: true, data: { prefs: { tab: 'evaluation' } } })
})
it('restores only persistent live message metadata and live datasets, with safe fallback after deletion or privacy change', () => {
  getSqlite().exec(
    "INSERT INTO conversations(id,title,scope,created_at,updated_at) VALUES('c','question title','{}',1,1); INSERT INTO messages(id,conversation_id,role,content,created_at,updated_at) VALUES('m','c','assistant','original answer',1,1)"
  )
  const message = { type: 'message' as const, messageId: 'm' }
  expect(saveLocationPrefs({ vaultId: 'registered', prefs: { ...defaults(), restore: message } })).toMatchObject({
    ok: true,
    data: { prefs: { restore: message } }
  })
  getSqlite().exec("UPDATE conversations SET incognito=1 WHERE id='c'")
  expect(getLocationPrefs({ vaultId: 'registered' })).toMatchObject({
    ok: true,
    data: { prefs: { restore: { type: 'list' } }, notice: 'target_restricted' }
  })
  getSqlite().exec("UPDATE conversations SET incognito=0,deleted_at=1 WHERE id='c'")
  expect(getLocationPrefs({ vaultId: 'registered' })).toMatchObject({ ok: true, data: { notice: 'target_missing' } })
  const datasetId = '019a0000-0000-7000-8000-000000000001'
  getSqlite().prepare('INSERT INTO eval_datasets(id,name,created_at,updated_at) VALUES(?,?,1,1)').run(datasetId, 'private dataset title')
  expect(saveLocationPrefs({ vaultId: 'registered', prefs: { ...defaults(), restore: { type: 'dataset', datasetId } } })).toMatchObject({
    ok: true,
    data: { notice: null }
  })
  getSqlite().prepare('UPDATE eval_datasets SET deleted_at=1 WHERE id=?').run(datasetId)
  expect(getLocationPrefs({ vaultId: 'registered' })).toMatchObject({
    ok: true,
    data: { prefs: { restore: { type: 'list' } }, notice: 'target_missing' }
  })
  expect(JSON.stringify(getSqlite().prepare('SELECT state FROM ui_states').all())).not.toMatch(
    /question title|original answer|private dataset title/
  )
})
it('never turns an available run row into trace playback authority', () => {
  const runId = '019a0000-0000-7000-8000-000000000001'
  const prefs = { ...defaults(), restore: { type: 'run' as const, runId } }
  expect(saveLocationPrefs({ vaultId: 'registered', prefs })).toMatchObject({ ok: true, data: { notice: 'target_missing' } })
  // Existing engineering producer supplies a valid manifest, not a trace reader.
  getSqlite().exec(
    "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES('segment','s',0,'text','{}','fixture','hash',1,1)"
  )
  const selected = publishSelectedFixture(
    getSqlite(),
    'registered',
    { vaultId: 'registered', entityType: 'source', entityId: 's' },
    'segment',
    'fixture'
  )
  getSqlite()
    .prepare(
      "INSERT INTO rag_runs(id,original_query_hash,scope_hash,manifest_id,config_hash,intent,status,retention,availability,created_at,updated_at) VALUES(?,'hash','hash',?,'hash','unknown','ready','{}','available',1,1)"
    )
    .run(runId, selected.manifest.ref.id)
  expect(saveLocationPrefs({ vaultId: 'registered', prefs })).toMatchObject({
    ok: true,
    data: { prefs: { restore: { type: 'list' } }, notice: 'target_unavailable' }
  })
  getSqlite().prepare("UPDATE rag_runs SET availability='restricted' WHERE id=?").run(runId)
  expect(saveLocationPrefs({ vaultId: 'registered', prefs })).toMatchObject({ ok: true, data: { notice: 'target_restricted' } })
})
it('explicit reentry validates IDs without saving, strips legacy search, and rejects unknown body keys', () => {
  saveLocationPrefs({ vaultId: 'registered', prefs: defaults() })
  getSqlite()
    .prepare('UPDATE ui_states SET state=?')
    .run(JSON.stringify({ ...defaults(), filters: { search: 'legacy sensitive body', status: ['ready'] } }))
  expect(getLocationPrefs({ vaultId: 'registered' })).toMatchObject({ ok: true, data: { prefs: { filters: { status: ['ready'] } } } })
  expect(JSON.stringify(getLocationPrefs({ vaultId: 'registered' }))).not.toMatch(/legacy sensitive|search/)
  expect(getLocationPrefs({ vaultId: 'registered', restore: { type: 'message', messageId: 'missing' } })).toMatchObject({
    ok: true,
    data: { notice: 'target_missing' }
  })
  expect(saveLocationPrefs({ vaultId: 'registered', prefs: { ...defaults(), body: 'not permitted' } } as never)).toMatchObject({
    ok: false,
    error: { code: 'INVALID_INPUT' }
  })
})
it('reserved rows cannot be read/written or removed through actual answer state and conversation cleanup', async () => {
  const { healthLocationOwner, HEALTH_LOCATION_COMPONENT } = await import('../../uiStateNamespace')
  const { saveState, states } = await import('../../ui')
  const { deleteConversation } = await import('../../ai/chat')
  saveLocationPrefs({ vaultId: 'registered', prefs: { ...defaults(), mode: 'advanced' } })
  const reserved = healthLocationOwner('registered')
  getSqlite().exec(
    "INSERT INTO conversations(id,title,scope,created_at,updated_at) VALUES('answer-owner','title','{}',1,1); INSERT INTO messages(id,conversation_id,role,created_at,updated_at) VALUES('ordinary','answer-owner','assistant',1,1)"
  )
  getSqlite()
    .prepare("INSERT INTO messages(id,conversation_id,role,created_at,updated_at) VALUES(?,'answer-owner','assistant',1,1)")
    .run(reserved)
  saveState('ordinary', 'answer-component', { checked: true })
  expect(states('ordinary')).toEqual({ 'answer-component': { checked: true } })
  expect(() => states(reserved)).toThrow()
  expect(() => saveState(reserved, HEALTH_LOCATION_COMPONENT, { body: 'injection' })).toThrow()
  await deleteConversation('answer-owner')
  expect(getSqlite().prepare('SELECT message_id FROM ui_states').all()).toEqual([{ message_id: reserved }])
  expect(getLocationPrefs({ vaultId: 'registered' })).toMatchObject({ ok: true, data: { prefs: { mode: 'advanced' } } })
})
it('rejects live memory-only messages and private attachment history on read and save without retaining their IDs', async () => {
  const { chatStorage } = await import('../../ai/chatStorage')
  const storage = chatStorage(getSqlite())
  storage.insertConversation({ id: 'ephemeral', incognito: true, title: 'temporary question', createdAt: 1, updatedAt: 1 })
  storage.insertMessage({
    id: 'ephemeral-message',
    conversationId: 'ephemeral',
    role: 'assistant',
    content: 'temporary original',
    createdAt: 1,
    updatedAt: 1
  })
  const ephemeral = { ...defaults(), restore: { type: 'message' as const, messageId: 'ephemeral-message' } }
  expect(saveLocationPrefs({ vaultId: 'registered', prefs: ephemeral })).toMatchObject({
    ok: true,
    data: { prefs: { restore: { type: 'list' } }, notice: 'target_restricted' }
  })
  storage.insertConversation({ id: 'private-owner', createdAt: 1, updatedAt: 1 })
  storage.insertMessage({ id: 'private-message', conversationId: 'private-owner', role: 'assistant', createdAt: 1, updatedAt: 1 })
  const privatePrefs = { ...defaults(), restore: { type: 'message' as const, messageId: 'private-message' } }
  expect(saveLocationPrefs({ vaultId: 'registered', prefs: privatePrefs }).ok).toBe(true)
  getSqlite().exec(
    "UPDATE sources SET space='attachment' WHERE id='s'; INSERT INTO conversation_attachments(conversation_id,source_id,created_at) VALUES('private-owner','s',1)"
  )
  expect(getLocationPrefs({ vaultId: 'registered' })).toMatchObject({
    ok: true,
    data: { prefs: { restore: { type: 'list' } }, notice: 'target_restricted' }
  })
  expect(saveLocationPrefs({ vaultId: 'registered', prefs: privatePrefs })).toMatchObject({
    ok: true,
    data: { notice: 'target_restricted' }
  })
  expect(JSON.stringify(getSqlite().prepare('SELECT state FROM ui_states').all())).not.toMatch(
    /ephemeral-message|private-message|temporary/
  )
})
