import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { controlledContextProfile } from '../ai/__tests__/contextBudgetFixture'

const fixture = vi.hoisted(() => ({
  directory: '',
  db: null as ReturnType<typeof drizzle> | null,
  connection: null as Database.Database | null,
  calls: [] as string[],
  beforeReturn: null as null | (() => void)
}))
vi.mock('../../db', async (original) => ({
  ...(await original<object>()),
  getDb: () => fixture.db,
  getSqlite: () => fixture.connection,
  dataDir: () => join(fixture.directory, 'data'),
  assetsDir: () => join(fixture.directory, 'data/assets'),
  onDatabaseClosing: () => () => {}
}))
vi.mock('electron', () => ({
  app: { getPath: () => fixture.directory, getAppPath: () => process.cwd(), getLocale: () => 'en', isPackaged: false, on() {}, once() {} },
  nativeTheme: {},
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../browser/manager', () => ({ browserState: () => ({ tabs: [] }), getTab: () => undefined }))
vi.mock('../ai/model', async (original) => {
  const actual = await original<typeof import('../ai/model')>()
  return {
    buildModel: (options: Parameters<typeof actual.buildModel>[0]) => ({
      ...actual.buildModel({
        ...options,
        fetch: async (_input, init) => {
          fixture.calls.push(JSON.stringify(JSON.parse(String(init?.body)).messages))
          fixture.beforeReturn?.()
          const chunk = {
              id: 'recap-' + fixture.calls.length,
              object: 'chat.completion.chunk',
              created: 1,
              model: 'fixture',
              choices: [
                {
                  index: 0,
                  delta: {
                    role: 'assistant',
                    tool_calls: [
                      { index: 0, id: 'submit-recap', type: 'function', function: { name: 'submit', arguments: JSON.stringify(output) } }
                    ]
                  },
                  finish_reason: null
                }
              ]
            },
            end = {
              ...chunk,
              choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
              usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 }
            }
          return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(end)}\n\ndata: [DONE]\n\n`, {
            headers: { 'content-type': 'text/event-stream' }
          })
        }
      }),
      contextProfile: controlledContextProfile('fixture')
    })
  }
})
vi.mock('../ai/embedding', async (original) => ({ ...(await original<object>()), isReady: async () => false }))

import { openKnowledgeConnection } from '../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../db/derivedPayloads'
import { closeProfileDb } from '../../db/profile'
import { onMainEvent } from '../../events'
import { getSettings, setSettings } from '../settings'
import { newId } from '../../lib/ids'
import { createAnnotation } from '../annotations'
import { recapToNote } from '../browser/pages'
import { captureRootMetadataDependencies, noteEvidenceDependencyGraphs } from '../ai/evidenceDependencies'
import { currentRepresentationVault } from '../ai/requestReader'
import { protectSourceEvidence } from '../sourceEvidence'
import { canUseNote } from '../notePrivacy'
import { loadDoc, replaceDoc } from '../docs'
import { stopJobsAndWait } from '../jobs'
import { chatStorage } from '../ai/chatStorage'

let db: Database.Database
const originalUrl = 'https://recap.example.test/article',
  output = { rows: [{ cue: 'Actual recap question', body: 'RECAP_GENERATED_SENTINEL', quote: 'Original quote' }] },
  stops: (() => void)[] = []

function source(id: string, url: string | null = originalUrl): void {
  db.prepare("INSERT INTO sources(id,title,kind,url,accessed_at,created_at,updated_at) VALUES(?,?,'web',?,1,1,1)").run(id, id, url)
}
function material(): void {
  source('web')
  createAnnotation({
    targetType: 'source',
    targetId: 'web',
    selector: { quote: 'Original quote' },
    motivation: 'commenting',
    body: 'RECAP_ACTUAL_ANNOTATION_SENTINEL'
  })
}
function setParent(parent: string): void {
  const graph = captureRootMetadataDependencies(
    currentRepresentationVault(),
    newId(),
    { vaultId: 'recap-fixture', entityType: 'source', entityId: parent },
    { view: 'actual_derived_web_input' }
  )
  db.transaction(() => protectSourceEvidence('web', graph))()
}
function blocked(sites: string[] = ['recap.example.test']): void {
  setSettings({ browser: { ...getSettings().browser, aiBlockedSites: sites } })
}
function snapshot() {
  return ['notes', 'note_docs', 'note_updates', 'proposals', 'blocks', 'activity'].map((table) =>
    db.prepare(`SELECT * FROM ${table}`).all()
  )
}
function apply(result: { noteId: string; proposalId: string }): void {
  const ops = JSON.parse((db.prepare('SELECT ops FROM proposals WHERE id=?').get(result.proposalId) as { ops: string }).ops).ops
  replaceDoc(result.noteId, {
    type: 'doc',
    content: [
      {
        type: 'cornellRow',
        content: [
          { type: 'cornellCue', content: ops[0].cue },
          { type: 'cornellBody', content: ops[0].body }
        ]
      }
    ]
  })
}

beforeEach(() => {
  fixture.directory = mkdtempSync(join(tmpdir(), 'jiwei-recap-dependencies-'))
  mkdirSync(join(fixture.directory, 'data'))
  db = openKnowledgeConnection(join(fixture.directory, 'data/jiwei.db'))
  db.loadExtension(getLoadablePath())
  registerPayloadFunctions(db)
  fixture.connection = db
  fixture.db = drizzle(db)
  migrate(fixture.db, { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(fixture.directory, 'jiwei-config.json'),
    JSON.stringify({
      dataDir: join(fixture.directory, 'data'),
      vaults: [{ id: 'recap-fixture', name: 'Recap', path: join(fixture.directory, 'data') }]
    })
  )
  db.prepare(
    "INSERT INTO providers(id,kind,name,base_url,models,model_caps,created_at,updated_at) VALUES('fixture','ollama','Fixture','http://127.0.0.1:1','[\"fixture\"]','{\"fixture\":{\"reportedContext\":1000000}}',1,1)"
  ).run()
  setSettings({ ai: { ...getSettings().ai, chat: { providerId: 'fixture', model: 'fixture' } } })
  fixture.calls = []
  fixture.beforeReturn = null
})
afterEach(async () => {
  for (const stop of stops.splice(0)) stop()
  await stopJobsAndWait()
  closeProfileDb()
  chatStorage(db).close()
  db.close()
  rmSync(fixture.directory, { recursive: true, force: true })
})

it.each(['before', 'during'])('T056 recap rechecks old complete opaque Q&A provenance %s its actual SDK call', async (when) => {
  material()
  const storage = chatStorage(db),
    conversationId = newId(),
    messageId = newId(),
    text = 'OLD_OPAQUE_RECAP_REPLY_SENTINEL',
    graph = captureRootMetadataDependencies(
      currentRepresentationVault(),
      messageId,
      { vaultId: 'recap-fixture', entityType: 'source', entityId: 'web' },
      { view: 'stored-old-recap-reference' }
    )
  storage.insertConversation({
    id: conversationId,
    kind: 'inline',
    title: 'Actual old inline owner',
    anchorParentId: 'web',
    createdAt: 1,
    updatedAt: 1
  })
  storage.insertMessage({
    id: newId(),
    conversationId,
    role: 'user',
    content: 'Earlier source question',
    status: 'done',
    createdAt: 1,
    updatedAt: 1
  })
  storage.insertMessage({
    id: messageId,
    conversationId,
    role: 'assistant',
    content: text,
    status: 'done',
    context: JSON.stringify({ evidenceDependencies: graph }),
    steps: JSON.stringify([{ id: 'initial-source-read', tool: 'source_read', status: 'done' }]),
    createdAt: 2,
    updatedAt: 2
  })
  const restore = () =>
    storage.updateMessage(messageId, { steps: JSON.stringify([{ id: 'restored-old-mail', tool: 'mail_read', status: 'done' }]) })
  if (when === 'before') {
    restore()
    const result = await recapToNote('web', null)
    expect(fixture.calls).toHaveLength(1)
    expect(fixture.calls[0]).not.toContain(text)
    expect(fixture.calls[0]).toContain('RECAP_ACTUAL_ANNOTATION_SENTINEL')
    expect(db.prepare('SELECT id FROM proposals WHERE id=?').get(result.proposalId)).toBeTruthy()
  } else {
    const before = snapshot()
    fixture.beforeReturn = restore
    await expect(recapToNote('web', null)).rejects.toThrow('RECAP_INPUT_UNAVAILABLE')
    expect(fixture.calls).toHaveLength(1)
    expect(fixture.calls[0]).toContain(text)
    expect(snapshot()).toEqual(before)
  }
  expect(storage.message(messageId)?.content).toBe(text)
})

it('T056 recap blocks an original website before any SDK request or output creation', async () => {
  material()
  blocked()
  const before = snapshot()
  await expect(recapToNote('web', null)).rejects.toThrow()
  expect(fixture.calls).toEqual([])
  expect(snapshot()).toEqual(before)
})

it('T056 recap discards a model result when its actual website is blocked during generation', async () => {
  material()
  const before = snapshot()
  fixture.beforeReturn = () => blocked()
  await expect(recapToNote('web', null)).rejects.toThrow()
  expect(fixture.calls).toHaveLength(1)
  expect(snapshot()).toEqual(before)
  expect(db.prepare('SELECT sum(input_tokens) n FROM ai_usage').get()).toEqual({ n: 10 })
})

it('T056 recap retains the consumed URL after the source URL changes and preserves the local note on revocation', async () => {
  material()
  const result = await recapToNote('web', null)
  apply(result)
  const local = payloadHash(loadDoc(result.noteId)),
    graphs = noteEvidenceDependencyGraphs(db, result.noteId)
  expect(canUseNote(result.noteId, null, db)).toBe(true)
  db.prepare("UPDATE sources SET url='https://independent.example.test/replacement' WHERE id='web'").run()
  blocked()
  expect(canUseNote(result.noteId, null, db)).toBe(false)
  expect(
    graphs.flatMap((graph) => graph.dependencies).some((edge) => edge.parent.type === 'web_metadata' && edge.parent.url === originalUrl)
  ).toBe(true)
  expect(payloadHash(loadDoc(result.noteId))).toBe(local)
  expect(noteEvidenceDependencyGraphs(db, result.noteId)).toEqual(graphs)
  blocked([])
  expect(canUseNote(result.noteId, null, db)).toBe(true)
})

it('T056 recap freezes inherited ancestors even after the direct source is rebound to another allowed original', async () => {
  material()
  source('parent-a', null)
  source('parent-b', null)
  setParent('parent-a')
  const result = await recapToNote('web', null)
  apply(result)
  const local = payloadHash(loadDoc(result.noteId))
  setParent('parent-b')
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='parent-a'").run()
  expect(canUseNote(result.noteId, null, db)).toBe(false)
  expect(payloadHash(loadDoc(result.noteId))).toBe(local)
})

it('T056 recap rejects a changed inherited source graph while awaiting the SDK result', async () => {
  material()
  source('parent-a', null)
  source('parent-b', null)
  setParent('parent-a')
  const before = snapshot()
  fixture.beforeReturn = () => setParent('parent-b')
  await expect(recapToNote('web', null)).rejects.toThrow('RECAP_INPUT_UNAVAILABLE')
  expect(snapshot()).toEqual(before)
})

it.each(['graph', 'commit'])(
  'T056 recap %s failure rolls note, proposal and graph back without success events and permits retry',
  async (failure) => {
    material()
    const before = snapshot(),
      events: { name: string; inTransaction: boolean }[] = []
    for (const name of ['notes:changed', 'docs:updated', 'proposals:changed'] as const)
      stops.push(onMainEvent(name, () => events.push({ name, inTransaction: db.inTransaction })))
    if (failure === 'graph')
      db.exec(
        "CREATE TEMP TRIGGER fail_recap BEFORE UPDATE ON proposals WHEN json_type(NEW.ops,'$.evidenceDependencies') IS NOT NULL BEGIN SELECT RAISE(ABORT,'recap graph failure'); END"
      )
    else
      db.exec(
        "CREATE TABLE failed_recap(parent_id TEXT REFERENCES notes(id) DEFERRABLE INITIALLY DEFERRED); CREATE TEMP TRIGGER fail_recap AFTER INSERT ON note_updates BEGIN INSERT INTO failed_recap VALUES('missing'); END"
      )
    await expect(recapToNote('web', null)).rejects.toThrow(failure === 'graph' ? /recap graph failure/ : /FOREIGN KEY/)
    expect(db.inTransaction).toBe(false)
    expect(snapshot()).toEqual(before)
    expect(events).toEqual([])
    expect(db.prepare('SELECT sum(input_tokens) n FROM ai_usage').get()).toEqual({ n: 10 })
    db.exec('DROP TRIGGER fail_recap')
    const result = await recapToNote('web', null)
    expect(canUseNote(result.noteId, null, db)).toBe(true)
    expect(events.length).toBeGreaterThan(0)
    expect(events.every((event) => !event.inTransaction)).toBe(true)
  }
)
