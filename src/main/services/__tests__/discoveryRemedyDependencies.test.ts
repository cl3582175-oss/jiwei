import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { controlledContextProfile } from '../ai/__tests__/contextBudgetFixture'

const fixture = vi.hoisted(() => ({
  directory: '',
  connection: null as Database.Database | null,
  db: null as ReturnType<typeof drizzle> | null,
  calls: [] as { messages: { role: string; content: string }[] }[],
  beforeReturn: null as null | (() => void),
  transport: vi.fn(),
  web: false,
  mode: 'remedy' as 'remedy' | 'path'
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
  net: { fetch: fixture.transport },
  nativeTheme: {},
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../ai/embedding', async (original) => ({ ...(await original<object>()), isReady: async () => false }))
vi.mock('../ai/model', async (original) => {
  const actual = await original<typeof import('../ai/model')>()
  return {
    buildModel: (options: Parameters<typeof actual.buildModel>[0]) => ({
      ...actual.buildModel(options),
      contextProfile: controlledContextProfile('fixture')
    })
  }
})
vi.mock('../retrieval/gateway', async (original) => ({
  ...(await original<object>()),
  hasWebBackend: () => fixture.web,
  searchWeb: async (_query: string, options: { guard?: () => void }) => {
    options.guard?.()
    return {
      results: [{ url: 'https://unselected.example.org/resource', title: 'Unselected web original', snippet: 'WEB_RESOURCE_SENTINEL' }]
    }
  }
}))
async function controlledFetch(_input: unknown, init?: RequestInit): Promise<Response> {
  const body = JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] }
  fixture.calls.push(body)
  fixture.beforeReturn?.()
  const prompt = body.messages.find((message) => message.role === 'user')!.content,
    data = JSON.parse(/<external-data[^>]*>\s*([\s\S]*?)\s*<\/external-data>/.exec(prompt)![1]) as {
      resources: { id: string; type: string }[]
    },
    output =
      fixture.mode === 'path'
        ? {
            steps: Array.from({ length: 4 }, (_, index) => ({
              title: 'PATH_STEP_SENTINEL ' + index,
              question: 'How do I practice REMEDY-017?',
              objective: 'Practice retrieval and mathematical reasoning',
              resourceIds: [data.resources.find((resource) => resource.type === 'note')!.id]
            }))
          }
        : {
            resources: [
              {
                id: data.resources.find((resource) => resource.type === 'note')!.id,
                reason: 'REMEDY_REASON_SENTINEL',
                gap: 'REMEDY_GAP_SENTINEL',
                minutes: 15
              }
            ]
          },
    chunk = {
      id: 'remedy',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'fixture',
      choices: [
        {
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: [
              { index: 0, id: 'remedy-submit', type: 'function', function: { name: 'submit', arguments: JSON.stringify(output) } }
            ]
          },
          finish_reason: null
        }
      ]
    },
    end = {
      ...chunk,
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 }
    }
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(end)}\n\ndata: [DONE]\n\n`, {
    headers: { 'content-type': 'text/event-stream' }
  })
}

import { openKnowledgeConnection } from '../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../db/derivedPayloads'
import { closeProfileDb } from '../../db/profile'
import { newId } from '../../lib/ids'
import { jsonToYState } from '../../lib/yjson'
import { addEvidenceDependencyGraphs } from '../../lib/evidenceDependencyState'
import { currentRepresentationVault } from '../ai/requestReader'
import { captureRootMetadataDependencies } from '../ai/evidenceDependencies'
import { publishSelectedCorpus } from '../ai/__tests__/selectedRetrievalFixture'
import { getSettings, setSettings } from '../settings'
import { create as createMistake, get as getMistake } from '../mistakes'
import { sealMistakeEvidence } from '../mistakeEvidence'
import { remedy, path, pathPhases } from '../discover/path'
import { saveGoal } from '../progress'
import { scheduleApply } from '../plan/schedule'
import { canUseNote } from '../notePrivacy'
import { capturePhaseEvidence } from '../plan/phaseEvidence'
import { replaceDoc } from '../docs'
import { act, restoreLater, dailyDeliveries } from '../discover/items'
import { capturePickEvidence } from '../discover/itemEvidence'
import { discoveryContext } from '../discover/context'
import { importContent } from '../sources'
import { captureInboxEvidence } from '../inboxEvidence'
import { canReadSource } from '../attachmentsAccess'
import { protectSourceEvidence } from '../sourceEvidence'
import { onMainEvent } from '../../events'
import { stopJobsAndWait } from '../jobs'
import { mistakes } from '../../db/schema'

let db: Database.Database, mistakeId: string, noteId: string
const stops: (() => void)[] = [],
  vaultId = 'remedy-fixture',
  text = 'REMEDY-017 retrieval practice and mathematical reasoning.'
function source(id: string) {
  db.prepare("INSERT INTO sources(id,title,kind,accessed_at,created_at,updated_at) VALUES(?,?,'file',1,1,1)").run(id, id)
}
function parentGraph(id: string) {
  return captureRootMetadataDependencies(
    currentRepresentationVault(),
    newId(),
    { vaultId, entityType: 'source', entityId: id },
    { view: 'actual-remedy-input' }
  )
}
function revoke(id: string) {
  db.prepare('UPDATE sources SET ai_excluded=1 WHERE id=?').run(id)
}
function storedItems() {
  return db.prepare('SELECT * FROM feed_items').all() as { id: string; inbox_id: string }[]
}
function outputSnapshot() {
  return ['feed_items', 'inbox_items', 'discover_feedback', 'sources'].map((name) => db.prepare(`SELECT * FROM ${name} ORDER BY id`).all())
}
beforeEach(() => {
  fixture.directory = mkdtempSync(join(tmpdir(), 'jiwei-remedy-deps-'))
  mkdirSync(join(fixture.directory, 'data'))
  db = openKnowledgeConnection(join(fixture.directory, 'data/jiwei.db'))
  fixture.connection = db
  fixture.db = drizzle(db)
  db.loadExtension(getLoadablePath())
  registerPayloadFunctions(db)
  migrate(fixture.db, { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(fixture.directory, 'jiwei-config.json'),
    JSON.stringify({
      dataDir: join(fixture.directory, 'data'),
      vaults: [{ id: vaultId, path: join(fixture.directory, 'data'), name: 'Remedy' }]
    })
  )
  db.prepare(
    "INSERT INTO providers(id,kind,name,base_url,models,model_caps,created_at,updated_at) VALUES('fixture','ollama','Fixture','http://127.0.0.1:1','[\"fixture\"]','{\"fixture\":{\"reportedContext\":1000000}}',1,1)"
  ).run()
  const settings = getSettings()
  setSettings({
    discover: { ...settings.discover, useSearch: false, dailyBudget: 1000 },
    ai: { ...settings.ai, chat: { providerId: 'fixture', model: 'fixture' } }
  })
  for (const id of ['mistake-parent', 'note-parent', 'unselected-resource']) source(id)
  noteId = newId()
  db.prepare(
    "INSERT INTO notes(id,title,plain_text,word_count,learned_at,edited_at,created_at,updated_at) VALUES(?,'Remedy note',?,10,1,1,1,1)"
  ).run(noteId, text)
  const state = addEvidenceDependencyGraphs(
    jsonToYState({ type: 'doc', content: [{ type: 'paragraph', attrs: { id: 'note-original' }, content: [{ type: 'text', text }] }] }),
    [parentGraph('note-parent')]
  )
  if (!state) throw new Error('Remedy fixture did not retain its real note dependency')
  db.prepare('INSERT INTO note_docs(note_id,state,updated_at) VALUES(?,?,1)').run(noteId, Buffer.from(state))
  db.prepare(
    "INSERT INTO blocks(id,note_id,kind,section,position,text,hash,created_at,updated_at) VALUES('note-original',?,'paragraph','body',0,?,?,1,1)"
  ).run(noteId, text, payloadHash(text))
  db.prepare(
    "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,heading,hash,created_at,updated_at) VALUES('other-original','unselected-resource',0,'paragraph','{}',?,'',?,1,1)"
  ).run(text + ' UNSELECTED_RESOURCE_SENTINEL', payloadHash(text + ' UNSELECTED_RESOURCE_SENTINEL'))
  for (const id of ['mistake-parent', 'note-parent'])
    db.prepare(
      "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,heading,hash,created_at,updated_at) VALUES(?,?,0,'paragraph','{}','Parent original','',?,1,1)"
    ).run(id + '-native', id, payloadHash('Parent original'))
  publishSelectedCorpus(db, vaultId, [
    { root: { vaultId, entityType: 'note', entityId: noteId }, units: [{ nativeId: 'note-original', text }] },
    {
      root: { vaultId, entityType: 'source', entityId: 'unselected-resource' },
      units: [{ nativeId: 'other-original', text: text + ' UNSELECTED_RESOURCE_SENTINEL' }]
    },
    ...['mistake-parent', 'note-parent'].map((id) => ({
      root: { vaultId, entityType: 'source' as const, entityId: id },
      units: [{ nativeId: id + '-native', text: 'Parent original' }]
    }))
  ])
  mistakeId = createMistake({ sourceKind: 'manual', text: 'REMEDY-017', requestId: newId() }, { graph: parentGraph('mistake-parent') })
    .items[0].id
  fixture.calls = []
  fixture.beforeReturn = null
  fixture.web = false
  fixture.mode = 'remedy'
  fixture.transport.mockImplementation(controlledFetch)
})
afterEach(async () => {
  stops.splice(0).forEach((stop) => stop())
  await stopJobsAndWait()
  closeProfileDb()
  db.close()
  rmSync(fixture.directory, { recursive: true, force: true })
})

it('T056 remedy copies all model inputs, including an unselected resource and the actual mistake ancestry, into its inbox output', async () => {
  await remedy(mistakeId)
  expect(fixture.calls).toHaveLength(1)
  expect(JSON.stringify(fixture.calls[0])).toContain('UNSELECTED_RESOURCE_SENTINEL')
  const item = storedItems()[0],
    input = captureInboxEvidence(item.inbox_id)
  expect(input).not.toBeNull()
  const graph = JSON.stringify(input!.graph)
  for (const id of ['mistake-parent', 'note-parent', 'unselected-resource']) expect(graph).toContain(id)
  revoke('unselected-resource')
  expect(captureInboxEvidence(item.inbox_id)).toBeNull()
  expect(db.prepare('SELECT text FROM inbox_items WHERE id=?').get(item.inbox_id)).toEqual({
    text: expect.stringContaining('REMEDY_REASON_SENTINEL')
  })
})

it('T056 copying a remedy note snippet as a new source retains all prior input constraints', async () => {
  await remedy(mistakeId)
  const item = storedItems()[0],
    saved = await act({ itemId: item.id, action: 'save' })
  expect(saved.sourceId).toBeTruthy()
  expect(canReadSource(saved.sourceId!, null, db)).toBe(true)
  revoke('mistake-parent')
  expect(canReadSource(saved.sourceId!, null, db)).toBe(false)
  expect(discoveryContext().facts.known.some((item) => item.id === saved.sourceId)).toBe(false)
})

it('T056 an unselected web resource is still an input dependency of remedy outputs', async () => {
  fixture.web = true
  const settings = getSettings()
  setSettings({ discover: { ...settings.discover, useSearch: true } })
  await remedy(mistakeId)
  const item = storedItems()[0]
  expect(JSON.stringify(capturePickEvidence(item.id)!.graph)).toContain('https://unselected.example.org/resource')
  const current = getSettings()
  setSettings({ browser: { ...current.browser, aiBlockedSites: ['unselected.example.org'] } })
  expect(captureInboxEvidence(item.inbox_id)).toBeNull()
})

it('T056 restoring a later remedy reuses the same provenance without returning daily quota', async () => {
  await remedy(mistakeId)
  const item = storedItems()[0],
    before = capturePickEvidence(item.id)!.graph
  await act({ itemId: item.id, action: 'later' })
  restoreLater(Date.now() + 4 * 86400000)
  expect(capturePickEvidence(item.id)!.graph).toEqual(before)
  expect(captureInboxEvidence(item.inbox_id)).not.toBeNull()
  expect(storedItems()).toHaveLength(1)
  expect(db.prepare('SELECT count(*) n FROM inbox_items').get()).toEqual({ n: 1 })
  expect(fixture.calls).toHaveLength(1)
  expect(dailyDeliveries()).toEqual([])
})

it('T056 recommendation feedback is omitted from later model context after an input ancestor is revoked', async () => {
  await remedy(mistakeId)
  const item = storedItems()[0]
  await act({ itemId: item.id, action: 'read' })
  expect(discoveryContext().facts.feedback).toHaveLength(1)
  revoke('mistake-parent')
  expect(discoveryContext().facts.feedback).toEqual([])
  expect(db.prepare('SELECT count(*) n FROM discover_feedback').get()).toEqual({ n: 1 })
})

it('T056 missing remedy receipts preserve a local source copy as unknown rather than authenticating its ancestry', async () => {
  await remedy(mistakeId)
  const item = storedItems()[0]
  db.prepare('DELETE FROM meta WHERE key=?').run('discover-item-evidence:' + item.id)
  expect(capturePickEvidence(item.id)).toBeNull()
  const copied = await act({ itemId: item.id, action: 'save' })
  expect(copied.sourceId).toBeTruthy()
  expect(canReadSource(copied.sourceId!, null, db)).toBe(false)
})

it('T056 reusing an older unbound note snippet cannot authenticate the cached source from its current note URL', async () => {
  await remedy(mistakeId)
  const item = storedItems()[0],
    row = db.prepare('SELECT url FROM feed_items WHERE id=?').get(item.id) as { url: string },
    legacy = await importContent('legacy.txt', 'text/plain', Buffer.from('LEGACY_SNIPPET_SENTINEL'), { title: 'Legacy copy', url: row.url })
  expect(canReadSource(legacy.id, null, db)).toBe(true)
  const result = await act({ itemId: item.id, action: 'save' })
  expect(result.sourceId).toBe(legacy.id)
  expect(canReadSource(legacy.id, null, db)).toBe(false)
})

it('T056 reusing a bound local copy retains its original receipt and additional site restrictions', async () => {
  await remedy(mistakeId)
  const item = storedItems()[0],
    row = db.prepare('SELECT url FROM feed_items WHERE id=?').get(item.id) as { url: string },
    copied = await importContent('bound.txt', 'text/plain', Buffer.from('BOUND_SNIPPET_SENTINEL'), { title: 'Bound copy', url: row.url })
  db.transaction(() => protectSourceEvidence(copied.id, parentGraph('note-parent'), ['https://earlier-input.example.org/page']))()
  const receipt = db
    .prepare('SELECT key,value FROM meta WHERE key IN (?,?) ORDER BY key')
    .all('source-evidence:' + copied.id, 'source-evidence-owner:' + copied.id)
  expect(canReadSource(copied.id, null, db)).toBe(true)
  expect((await act({ itemId: item.id, action: 'save' })).sourceId).toBe(copied.id)
  expect(
    db
      .prepare('SELECT key,value FROM meta WHERE key IN (?,?) ORDER BY key')
      .all('source-evidence:' + copied.id, 'source-evidence-owner:' + copied.id)
  ).toEqual(receipt)
  const settings = getSettings()
  setSettings({ browser: { ...settings.browser, aiBlockedSites: ['earlier-input.example.org'] } })
  expect(canReadSource(copied.id, null, db)).toBe(false)
})

it('T056 request authorization is checked before the first remedy model transport', async () => {
  const pending = remedy(mistakeId)
  revoke('mistake-parent')
  const before = outputSnapshot()
  await expect(pending).rejects.toThrow()
  expect(fixture.calls).toEqual([])
  expect(outputSnapshot()).toEqual(before)
})

it('T056 a late remedy result cannot reuse changed actual mistake fields even with the same timestamp', async () => {
  const before = outputSnapshot()
  fixture.beforeReturn = () =>
    db.transaction(() => {
      const prior = fixture.db!.select().from(mistakes).where(eq(mistakes.id, mistakeId)).get()!
      db.prepare("UPDATE mistakes SET cause_reason='CHANGED_CAUSE_SENTINEL' WHERE id=?").run(mistakeId)
      sealMistakeEvidence(mistakeId, {}, prior)
    })()
  await expect(remedy(mistakeId)).rejects.toThrow()
  expect(fixture.calls).toHaveLength(1)
  expect(outputSnapshot()).toEqual(before)
})

it.each(['graph', 'commit'] as const)(
  'T056 remedy %s failure rolls back candidates, inbox outputs and success notifications',
  async (failure) => {
    const before = outputSnapshot(),
      events: string[] = []
    for (const name of ['inbox:changed', 'discover:changed'] as const) stops.push(onMainEvent(name, () => events.push(name)))
    if (failure === 'graph')
      db.exec(
        "CREATE TEMP TRIGGER fail_remedy BEFORE INSERT ON meta WHEN NEW.key LIKE 'discover-item-evidence:%' BEGIN SELECT RAISE(ABORT,'remedy evidence failure'); END"
      )
    else
      db.exec(
        "CREATE TABLE failed_remedy(parent_id TEXT REFERENCES notes(id) DEFERRABLE INITIALLY DEFERRED); CREATE TEMP TRIGGER fail_remedy AFTER INSERT ON inbox_items BEGIN INSERT INTO failed_remedy VALUES('missing'); END"
      )
    await expect(remedy(mistakeId)).rejects.toThrow()
    expect(outputSnapshot()).toEqual(before)
    expect(events).toEqual([])
    db.exec('DROP TRIGGER fail_remedy')
    expect(await remedy(mistakeId)).toHaveLength(1)
    expect(getMistake(mistakeId)).not.toBeNull()
  }
)

it('T056 a path note, proposal and confirmed phases inherit unselected resources and the actual direction ancestry', async () => {
  fixture.mode = 'path'
  const goal = saveGoal({ title: 'REMEDY-017', description: 'Mathematical retrieval practice' }, parentGraph('mistake-parent')),
    result = await path(goal.id)
  expect(fixture.calls).toHaveLength(1)
  expect(JSON.stringify(fixture.calls[0])).toContain('UNSELECTED_RESOURCE_SENTINEL')
  expect(canUseNote(result.noteId, null, db)).toBe(true)
  const proposal = db.prepare('SELECT ops FROM proposals WHERE id=?').get(result.proposalId) as { ops: string },
    payload = JSON.parse(proposal.ops)
  for (const id of ['mistake-parent', 'note-parent', 'unselected-resource'])
    expect(JSON.stringify(payload.evidenceDependencies)).toContain(id)
  expect(payload.discoveryGeneration).toMatchObject({
    purpose: 'discover.path',
    systemHash: payloadHash(fixture.calls[0].messages.find((m) => m.role === 'system')!.content),
    promptHash: payloadHash(fixture.calls[0].messages.find((m) => m.role === 'user')!.content)
  })
  replaceDoc(result.noteId, {
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Approved path keeps its original lineage.' }] }]
  })
  const preview = pathPhases(result.id)
  scheduleApply(preview.id)
  const phases = db.prepare('SELECT id,title FROM goal_phases WHERE goal_id=?').all(goal.id) as { id: string; title: string }[]
  expect(phases).toHaveLength(4)
  for (const phase of phases) expect(capturePhaseEvidence(phase.id)).not.toBeNull()
  revoke('unselected-resource')
  expect(canUseNote(result.noteId, null, db)).toBe(false)
  for (const phase of phases) expect(capturePhaseEvidence(phase.id)).toBeNull()
  expect(JSON.stringify(discoveryContext().facts)).not.toContain('PATH_STEP_SENTINEL')
  expect(db.prepare('SELECT title FROM goal_phases WHERE goal_id=?').all(goal.id)).toHaveLength(4)
})

it('T056 a revoked direction is rejected before path query embedding or model transport', async () => {
  fixture.mode = 'path'
  const goal = saveGoal({ title: 'REMEDY-017' }, parentGraph('mistake-parent'))
  revoke('mistake-parent')
  await expect(path(goal.id)).rejects.toThrow()
  expect(fixture.calls).toEqual([])
})

it('T056 a late path result cannot commit after actual direction fields change', async () => {
  fixture.mode = 'path'
  const goal = saveGoal({ title: 'REMEDY-017' }, parentGraph('mistake-parent'))
  fixture.beforeReturn = () => saveGoal({ id: goal.id, title: 'REMEDY-017', description: 'Changed actual direction input' })
  await expect(path(goal.id)).rejects.toThrow()
  expect(fixture.calls).toHaveLength(1)
  expect(db.prepare('SELECT count(*) n FROM notes').get()).toEqual({ n: 1 })
  expect(db.prepare('SELECT count(*) n FROM proposals').get()).toEqual({ n: 0 })
})

it('T056 path proposal model metadata names the model that actually generated the result', async () => {
  fixture.mode = 'path'
  const goal = saveGoal({ title: 'REMEDY-017' }, parentGraph('mistake-parent'))
  const settings = getSettings()
  setSettings({ ai: { ...settings.ai, chat: { providerId: 'fixture', model: 'gpt-5.4' } } })
  const result = await path(goal.id),
    row = db.prepare('SELECT model,ops FROM proposals WHERE id=?').get(result.proposalId) as { model: string; ops: string }
  expect(JSON.parse(row.ops).discoveryGeneration.model).toBe('fixture')
  expect(row.model).toBe('fixture')
})

it('T056 a phase preview cannot be applied after an unselected path input is revoked', async () => {
  fixture.mode = 'path'
  const goal = saveGoal({ title: 'REMEDY-017' }, parentGraph('mistake-parent')),
    result = await path(goal.id),
    preview = pathPhases(result.id)
  revoke('unselected-resource')
  expect(() => scheduleApply(preview.id)).toThrow()
  expect(db.prepare('SELECT count(*) n FROM goal_phases').get()).toEqual({ n: 0 })
  expect(db.prepare('SELECT count(*) n FROM proposals WHERE id=?').get(result.proposalId)).toEqual({ n: 1 })
})

it.each(['graph', 'commit'] as const)('T056 path %s failure rolls back its note/proposal and success events', async (failure) => {
  fixture.mode = 'path'
  const goal = saveGoal({ title: 'REMEDY-017' }, parentGraph('mistake-parent')),
    events: unknown[] = []
  for (const name of ['notes:changed', 'proposals:changed', 'discover:changed'] as const)
    stops.push(
      onMainEvent(name, () => {
        events.push(true)
      })
    )
  if (failure === 'graph')
    db.exec(
      "CREATE TEMP TRIGGER fail_path BEFORE UPDATE ON proposals WHEN json_extract(NEW.ops,'$.evidenceDependencies') IS NOT NULL BEGIN SELECT RAISE(ABORT,'path evidence failure'); END"
    )
  else
    db.exec(
      "CREATE TABLE failed_path(parent_id TEXT REFERENCES notes(id) DEFERRABLE INITIALLY DEFERRED); CREATE TEMP TRIGGER fail_path AFTER INSERT ON proposals BEGIN INSERT INTO failed_path VALUES('missing'); END"
    )
  await expect(path(goal.id)).rejects.toThrow()
  expect(db.prepare('SELECT count(*) n FROM notes').get()).toEqual({ n: 1 })
  expect(db.prepare('SELECT count(*) n FROM proposals').get()).toEqual({ n: 0 })
  expect(events).toEqual([])
  db.exec('DROP TRIGGER fail_path')
  expect((await path(goal.id)).steps).toHaveLength(4)
})
