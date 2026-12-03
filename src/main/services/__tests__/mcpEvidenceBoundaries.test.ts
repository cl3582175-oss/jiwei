import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, request } from 'node:http'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { McpAccess } from '@shared/agent'

const fixture = vi.hoisted(() => ({
  directory: '',
  connection: null as Database.Database | null,
  db: null as ReturnType<typeof drizzle> | null,
  events: [] as string[]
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
  app: {
    getPath: () => fixture.directory,
    getAppPath: () => process.cwd(),
    getVersion: () => 'fixture',
    getLocale: () => 'en',
    isPackaged: false,
    on() {},
    once() {}
  },
  net: { fetch },
  nativeTheme: {},
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../events', async (original) => ({ ...(await original<object>()), emit: (name: string) => fixture.events.push(name) }))

import { openKnowledgeConnection } from '../../db/knowledgeConnection'
import { registerPayloadFunctions } from '../../db/derivedPayloads'
import { closeProfileDb } from '../../db/profile'
import { newId } from '../../lib/ids'
import { currentRepresentationVault } from '../ai/requestReader'
import { captureRootMetadataDependencies } from '../ai/evidenceDependencies'
import { createNote } from '../notes'
import * as notesModule from '../notes'
import { loadDoc, replaceDoc, stateToJSON } from '../docs'
import { createProposal } from '../proposals'
import { protectProposalEvidence } from '../attachmentDerived'
import { canUseNote } from '../notePrivacy'
import { canReadSource } from '../attachmentsAccess'
import { protectSourceEvidence, sourceEvidenceDependencyGraphs } from '../sourceEvidence'
import { addUrl, updateSource } from '../sources'
import { createServeServer } from '../mcp/serverTools'
import { reloadSkills } from '../ai/skills'
import * as skillsModule from '../ai/skills'
import { saveMemory } from '../memory'
import { stopJobsAndWait } from '../jobs'
import { getSettings, setSettings } from '../settings'
import { createClient, rotateToken, startServe, stopServe, serveStatus } from '../mcp/serve'

const vaultId = 'mcp-boundary-fixture',
  skillName = 'controlled-mcp',
  clients: Client[] = []
let db: Database.Database
const graph = () =>
  captureRootMetadataDependencies(
    currentRepresentationVault(),
    newId(),
    { vaultId, entityType: 'source', entityId: 'parent' },
    { view: 'actual-mcp-input-parent' }
  )
function note(title: string, derived = false) {
  const created = createNote({ title }),
    document = stateToJSON(loadDoc(created.id))
  document.content![0].content!.find((n) => n.type === 'cornellBody')!.content![0].content = [
    { type: 'text', text: title + ' actual local body' }
  ]
  replaceDoc(created.id, document)
  if (derived) {
    const proposal = createProposal({
      noteId: created.id,
      title: 'Actual derived metadata',
      model: 'fixture',
      ops: [{ op: 'append_summary', nodes: [{ type: 'paragraph', content: [{ type: 'text', text: 'Actual summary' }] }] }]
    })
    protectProposalEvidence(proposal.id, graph())
  }
  return created
}
async function connectClient(access: McpAccess = 'read') {
  const id = newId()
  db.prepare('INSERT INTO mcp_clients(id,name,token_hash,access,enabled,created_at) VALUES(?,?,?,?,1,1)').run(
    id,
    'Actual MCP boundary client',
    'controlled-token-hash',
    access
  )
  const server = createServeServer({ id, name: 'Actual MCP boundary client', access }),
    client = new Client({ name: 'MCP boundary test', version: '1' }),
    [left, right] = InMemoryTransport.createLinkedPair()
  await server.connect(left)
  await client.connect(right)
  clients.push(client)
  return { id, client }
}
beforeEach(async () => {
  const directory = mkdtempSync(join(tmpdir(), 'jiwei-mcp-boundary-'))
  mkdirSync(join(directory, 'data'))
  mkdirSync(join(directory, 'skills', skillName), { recursive: true })
  writeFileSync(
    join(directory, 'skills', skillName, 'SKILL.md'),
    '---\nname: controlled-mcp\ndescription: Actual controlled MCP workflow\n---\nMCP_SKILL_BODY_SENTINEL\n'
  )
  writeFileSync(
    join(directory, 'jiwei-config.json'),
    JSON.stringify({ dataDir: join(directory, 'data'), vaults: [{ id: vaultId, name: vaultId, path: join(directory, 'data') }] })
  )
  db = openKnowledgeConnection(join(directory, 'data/jiwei.db'))
  db.loadExtension(getLoadablePath())
  registerPayloadFunctions(db)
  const orm = drizzle(db)
  migrate(orm, { migrationsFolder: 'resources/migrations' })
  Object.assign(fixture, { directory, connection: db, db: orm, events: [] })
  reloadSkills()
  db.prepare(
    "INSERT INTO sources(id,title,kind,accessed_at,created_at,updated_at) VALUES('parent','Actual original parent','file',1,1,1)"
  ).run()
  await stopJobsAndWait()
})
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()))
  await stopServe()
  await stopJobsAndWait()
  closeProfileDb()
  db.close()
  reloadSkills()
  rmSync(fixture.directory, { recursive: true, force: true })
  vi.restoreAllMocks()
})

it('T056 MCP note listing filters transitive permissions before applying its requested limit', async () => {
  const publicNote = note('PUBLIC_MCP_NOTE_SENTINEL')
  for (let i = 0; i < 12; i++) note('PRIVATE_MCP_LIST_SENTINEL_' + i, true)
  const { client } = await connectClient()
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='parent'").run()
  const result = await client.callTool({ name: 'list_notes', arguments: { limit: 1 } }),
    wire = JSON.stringify(result)
  expect(result.isError).not.toBe(true)
  expect(wire).not.toContain('PRIVATE_MCP_LIST_SENTINEL')
  expect(wire).toContain(publicNote.title)
  expect(wire).toMatch(/admitted|omitted|incomplete/i)
})

it('T056 actual resource listings omit derived note and source titles after only their original ancestor is revoked', async () => {
  const publicNote = note('PUBLIC_MCP_RESOURCE_NOTE'),
    privateNote = note('PRIVATE_MCP_RESOURCE_NOTE', true),
    privateSource = addUrl('https://example.test/derived-resource', 'PRIVATE_MCP_RESOURCE_SOURCE', null, {
      onCreated: (id) => protectSourceEvidence(id, graph())
    }),
    { client } = await connectClient()
  expect(JSON.stringify(await client.listResources())).toContain(privateNote.title)
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='parent'").run()
  expect(db.prepare('SELECT ai_excluded FROM notes WHERE id=?').get(privateNote.id)).toEqual({ ai_excluded: 0 })
  expect(db.prepare('SELECT ai_excluded FROM sources WHERE id=?').get(privateSource.id)).toEqual({ ai_excluded: 0 })
  const result = await client.listResources(),
    wire = JSON.stringify(result)
  expect(wire).not.toContain(privateNote.title)
  expect(wire).not.toContain(privateSource.title)
  expect(wire).toContain(publicNote.title)
})

it('T056 note metadata revoked at the actual MCP awaited return boundary cannot escape in the prior result', async () => {
  note('LATE_PRIVATE_MCP_LIST_SENTINEL', true)
  const { client } = await connectClient(),
    original = notesModule.listNotes
  vi.spyOn(notesModule, 'listNotes').mockImplementationOnce((query) => {
    const result = original(query)
    queueMicrotask(() => db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='parent'").run())
    return result
  })
  const result = await client.callTool({ name: 'list_notes', arguments: {} })
  expect(result).toMatchObject({ isError: true })
  expect(JSON.stringify(result)).not.toContain('LATE_PRIVATE_MCP_LIST_SENTINEL')
})

it.each(['resources', 'prompt', 'prompts'] as const)('T056 a revoked established MCP client cannot reuse its %s callback', async (kind) => {
  note('REVOKED_CLIENT_METADATA_SENTINEL')
  const { id, client } = await connectClient()
  db.prepare('UPDATE mcp_clients SET enabled=0 WHERE id=?').run(id)
  await expect(
    kind === 'resources' ? client.listResources() : kind === 'prompt' ? client.getPrompt({ name: skillName }) : client.listPrompts()
  ).rejects.toThrow('MCP_CLIENT_UNAVAILABLE')
})

it('T056 an actual skill preference remains authorized on prompt reuse and is omitted after source revocation', async () => {
  saveMemory({ kind: 'skill', skill: skillName, content: 'PRIVATE_MCP_PREFERENCE_SENTINEL' }, 'ai', {
    vaultId,
    evidenceDependencies: graph()
  })
  const { client } = await connectClient()
  expect(JSON.stringify(await client.getPrompt({ name: skillName }))).toContain('PRIVATE_MCP_PREFERENCE_SENTINEL')
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='parent'").run()
  const wire = JSON.stringify(await client.getPrompt({ name: skillName }))
  expect(wire).toContain('MCP_SKILL_BODY_SENTINEL')
  expect(wire).not.toContain('PRIVATE_MCP_PREFERENCE_SENTINEL')
})

it('T056 editing an admitted skill preference after prompt preparation rejects the old returned text', async () => {
  const memory = saveMemory({ kind: 'skill', skill: skillName, content: 'OLD_MCP_PREFERENCE_MUST_NOT_RETURN' }, 'ai', {
      vaultId,
      evidenceDependencies: graph()
    }),
    { client } = await connectClient(),
    original = skillsModule.loadSkill
  vi.spyOn(skillsModule, 'loadSkill').mockImplementationOnce((...args) => {
    const result = original(...args)
    saveMemory({ id: memory.id, kind: 'skill', skill: skillName, content: 'Updated actual preference' }, 'ai', {
      vaultId,
      evidenceDependencies: graph()
    })
    return result
  })
  await expect(client.getPrompt({ name: skillName })).rejects.toThrow(/INPUT_CHANGED|INPUT_UNAVAILABLE/)
})

it('T056 unexpected prompt failures do not expose exception bodies through the actual MCP SDK', async () => {
  const { client } = await connectClient()
  vi.spyOn(skillsModule, 'loadSkill').mockImplementationOnce(() => {
    throw new Error('PRIVATE_MCP_PROMPT_ERROR_BODY')
  })
  const error = await client.getPrompt({ name: skillName }).then(
    () => null,
    (error: unknown) => error
  )
  expect(String(error)).toContain('MCP_INPUT_UNAVAILABLE')
  expect(String(error)).not.toContain('PRIVATE_MCP_PROMPT_ERROR_BODY')
})

it('T056 a skill disabled at the awaited prompt-catalog return cannot escape in the old catalog', async () => {
  const { client } = await connectClient(),
    original = skillsModule.listSkills
  vi.spyOn(skillsModule, 'listSkills').mockImplementationOnce(() => {
    const result = original()
    queueMicrotask(() => skillsModule.setSkillEnabled(skillName, false))
    return result
  })
  await expect(client.listPrompts()).rejects.toThrow('MCP_INPUT_UNAVAILABLE')
  expect(JSON.stringify(await client.listPrompts())).not.toContain('Actual controlled MCP workflow')
})

it('T056 unexpected prompt-catalog failures do not expose exception bodies through the actual MCP SDK', async () => {
  const { client } = await connectClient()
  vi.spyOn(skillsModule, 'listSkills').mockImplementationOnce(() => {
    throw new Error('PRIVATE_MCP_CATALOG_ERROR_BODY')
  })
  const error = await client.listPrompts().then(
    () => null,
    (error: unknown) => error
  )
  expect(String(error)).toContain('MCP_INPUT_UNAVAILABLE')
  expect(String(error)).not.toContain('PRIVATE_MCP_CATALOG_ERROR_BODY')
})

it('T056 actual HTTP authentication cannot survive token rotation while the request body is still arriving', async () => {
  note('ACTUAL_HTTP_MCP_AUTH_OWNER_SENTINEL')
  const reserve = createServer()
  await new Promise<void>((done) => reserve.listen(0, '127.0.0.1', done))
  const port = (reserve.address() as { port: number }).port
  await new Promise<void>((done) => reserve.close(() => done()))
  setSettings({ mcpServe: { ...getSettings().mcpServe, enabled: true, port } })
  await startServe()
  const secret = createClient('Actual HTTP owner', 'read'),
    payload = JSON.stringify({ jsonrpc: '2.0', id: 71, method: 'tools/call', params: { name: 'list_notes', arguments: {} } }),
    send = request(serveStatus().url, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + secret.token,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'Content-Length': Buffer.byteLength(payload)
      }
    }),
    response = new Promise<{ status: number; body: string }>((resolve, reject) => {
      send.once('error', reject)
      send.once('response', (incoming) => {
        let body = ''
        incoming.on('data', (part) => {
          body += part
        })
        incoming.once('end', () => resolve({ status: incoming.statusCode!, body }))
      })
    })
  send.write(payload.slice(0, 16))
  await vi.waitFor(() =>
    expect(
      (db.prepare('SELECT last_used_at FROM mcp_clients WHERE id=?').get(secret.client.id) as { last_used_at: number | null }).last_used_at
    ).not.toBeNull()
  )
  const replacement = rotateToken(secret.client.id)
  send.end(payload.slice(16))
  const stale = await response
  expect(stale.status).toBe(401)
  expect(stale.body).not.toContain('ACTUAL_HTTP_MCP_AUTH_OWNER_SENTINEL')
  const client = new Client({ name: 'Fresh HTTP owner', version: '1' })
  clients.push(client)
  await client.connect(
    new StreamableHTTPClientTransport(new URL(serveStatus().url), {
      requestInit: { headers: { Authorization: 'Bearer ' + replacement.token } }
    })
  )
  expect(JSON.stringify(await client.callTool({ name: 'list_notes', arguments: {} }))).toContain('ACTUAL_HTTP_MCP_AUTH_OWNER_SENTINEL')
})

it('T056 MCP proposed content keeps unknown external ancestry and remains a local pending proposal', async () => {
  const target = note('Actual MCP proposal target'),
    { client } = await connectClient('propose')
  const result = await client.callTool({
    name: 'propose_note_edit',
    arguments: { noteId: target.id, title: 'External proposal', rows: [{ cue: 'Question', body: 'MCP_EXTERNAL_DERIVED_CONTENT' }] }
  })
  expect(result.isError).not.toBe(true)
  const proposal = db.prepare('SELECT ops,status FROM proposals WHERE note_id=?').get(target.id) as { ops: string; status: string }
  expect(proposal.status).toBe('pending')
  expect(JSON.parse(proposal.ops).evidenceDependencies?.completeness).toBe('legacy_unknown')
  expect(canUseNote(target.id, null)).toBe(false)
  expect(JSON.stringify(stateToJSON(loadDoc(target.id)))).not.toContain('MCP_EXTERNAL_DERIVED_CONTENT')
  expect((await client.callTool({ name: 'read_note', arguments: { noteId: target.id } })).isError).toBe(true)
})

it('T056 an actual retained legacy MCP proposal without dependency metadata never certifies its destination as an original', async () => {
  const target = note('LEGACY_MCP_PROPOSAL_DESTINATION_SENTINEL')
  createProposal({
    noteId: target.id,
    title: 'Retained legacy proposal',
    model: 'MCP · Previous client',
    ops: [{ op: 'append_summary', nodes: [{ type: 'paragraph', content: [{ type: 'text', text: 'Legacy external material' }] }] }]
  })
  const { client } = await connectClient()
  expect(canUseNote(target.id, null)).toBe(false)
  expect(JSON.stringify(await client.listResources())).not.toContain(target.title)
  expect(db.prepare('SELECT id FROM proposals WHERE note_id=?').get(target.id)).toBeTruthy()
})

it('T056 a failed external proposal receipt rolls back the proposal and every successful local notification', async () => {
  const target = note('Atomic MCP proposal target'),
    { client } = await connectClient('propose'),
    before = Buffer.from(loadDoc(target.id))
  db.exec(
    "CREATE TEMP TRIGGER reject_mcp_proposal_receipt BEFORE UPDATE OF ops ON proposals WHEN NEW.ops LIKE '%evidenceDependencies%' BEGIN SELECT RAISE(ABORT,'PRIVATE_MCP_PROPOSAL_FAULT'); END"
  )
  fixture.events = []
  const result = await client.callTool({
    name: 'propose_note_edit',
    arguments: {
      noteId: target.id,
      title: 'Atomic external proposal',
      rows: [{ cue: 'Question', body: 'MCP_EXTERNAL_UNCOMMITTED_CONTENT' }]
    }
  })
  expect(result).toMatchObject({ isError: true })
  expect(JSON.stringify(result)).not.toContain('PRIVATE_MCP_PROPOSAL_FAULT')
  expect(db.prepare('SELECT id FROM proposals WHERE note_id=?').all(target.id)).toEqual([])
  expect(Buffer.from(loadDoc(target.id))).toEqual(before)
  expect(fixture.events).not.toContain('proposals:changed')
  expect(fixture.events).not.toContain('docs:updated')
})

it('T056 an external custom title cannot turn an MCP URL filing into an original independent library input', async () => {
  const { client } = await connectClient('add'),
    url = 'https://example.test/mcp-public-page'
  const result = await client.callTool({ name: 'add_source', arguments: { url, title: 'MCP_EXTERNAL_DERIVED_SOURCE_TITLE' } })
  expect(result.isError).not.toBe(true)
  const source = db.prepare('SELECT id,title FROM sources WHERE url=?').get(url) as { id: string; title: string },
    graphs = sourceEvidenceDependencyGraphs(db, source.id)
  expect(graphs).toHaveLength(1)
  expect(graphs[0].completeness).toBe('legacy_unknown')
  expect(canReadSource(source.id, null)).toBe(false)
  expect(db.prepare("SELECT id FROM jobs WHERE kind='source.fetch' AND json_extract(payload,'$.sourceId')=?").get(source.id)).toBeTruthy()
  updateSource(source.id, { title: 'User renamed the local filing' })
  expect(sourceEvidenceDependencyGraphs(db, source.id)[0].completeness).toBe('legacy_unknown')
  expect((db.prepare('SELECT title FROM sources WHERE id=?').get(source.id) as { title: string }).title).toBe(
    'User renamed the local filing'
  )
})

it('T056 a failed MCP source receipt leaves neither a source nor a fetch job or a success notification', async () => {
  const { client } = await connectClient('add')
  db.exec(
    "CREATE TEMP TRIGGER reject_mcp_source_receipt BEFORE INSERT ON meta WHEN NEW.key LIKE 'source-evidence:%' BEGIN SELECT RAISE(ABORT,'PRIVATE_MCP_SOURCE_FAULT'); END"
  )
  fixture.events = []
  const result = await client.callTool({
    name: 'add_source',
    arguments: { url: 'https://example.test/atomic-mcp-source', title: 'External source' }
  })
  expect(result).toMatchObject({ isError: true })
  expect(JSON.stringify(result)).not.toContain('PRIVATE_MCP_SOURCE_FAULT')
  expect(db.prepare("SELECT id FROM sources WHERE url='https://example.test/atomic-mcp-source'").all()).toEqual([])
  expect(db.prepare("SELECT id FROM jobs WHERE kind='source.fetch'").all()).toEqual([])
  expect(fixture.events).not.toContain('sources:changed')
  expect(fixture.events).not.toContain('jobs:changed')
})
