import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, type Server, type ServerResponse } from 'node:http'
import { McpServer, type RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { z } from 'zod'
import { controlledContextProfile } from '../ai/__tests__/contextBudgetFixture'

const fixture = vi.hoisted(() => ({
  directory: '',
  connection: null as Database.Database | null,
  db: null as ReturnType<typeof drizzle> | null,
  calls: [] as unknown[],
  gate: null as Promise<void> | null,
  errors: false,
  wireCalls: [] as string[],
  wireUrls: [] as string[],
  refreshes: 0,
  challenge: null as (() => void) | null,
  redirect: null as (() => void) | null,
  modelRequests: [] as unknown[],
  modelTool: '',
  modelStep: 0,
  reply: 'MCP_OPAQUE_AI_REPLY_SENTINEL'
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
  nativeTheme: { themeSource: 'system' },
  net: { fetch },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString()
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} },
  shell: { openExternal() {} },
  Notification: class {
    static isSupported() {
      return false
    }
  }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../ai/embedding', async (original) => ({ ...(await original<object>()), isReady: async () => false }))
vi.mock('../ai/model', async (original) => {
  const actual = await original<typeof import('../ai/model')>()
  return {
    ...actual,
    buildModel: (options: Parameters<typeof actual.buildModel>[0]) => ({
      ...actual.buildModel(options),
      contextProfile: controlledContextProfile('fixture')
    })
  }
})

import { openKnowledgeConnection } from '../../db/knowledgeConnection'
import { registerPayloadFunctions } from '../../db/derivedPayloads'
import { newId } from '../../lib/ids'
import { exposedName } from '../../lib/mcpText'
import { saveServer, assistantMcpTools, setToolPolicy, listServers, closeAllMcp } from '../mcp/client'
import { JiweiOAuthProvider } from '../mcp/oauth'
import * as mcpModule from '../mcp/client'
import { send, stopAll, listMessages } from '../ai/chat'
import { chatStorage } from '../ai/chatStorage'
import { messageEvidenceDependencies } from '../ai/evidenceDependencies'
import { closeProfileDb } from '../../db/profile'
import { setMemorySettings } from '../memory'
import { getSettings, setSettings } from '../settings'
import { saveTask, queueTriggeredTask, taskRuns } from '../tasks/service'
import { runTask } from '../tasks/runner'
import { stopJobsAndWait } from '../jobs'

let db: Database.Database,
  http: Server | undefined,
  remote: McpServer | undefined,
  controlledTools: RegisteredTool[] = [],
  streamResponse: ServerResponse | undefined
const description = 'ACTUAL_EXTERNAL_MCP_DESCRIPTION_SENTINEL',
  result = 'ACTUAL_EXTERNAL_MCP_RESULT_SENTINEL',
  options = { toolCallId: 'actual-mcp-call', messages: [], context: {} }

function writeModelResponse(response: ServerResponse, call: { name: string; input: unknown } | null, streaming: boolean): void {
  const metadata = { id: 'actual-client-owner-model', created: 1, model: 'fixture' },
    message = {
      role: 'assistant',
      content: call ? null : fixture.reply,
      ...(call
        ? {
            tool_calls: [
              {
                id: 'actual-client-owner-tool-' + fixture.modelRequests.length,
                type: 'function',
                function: { name: call.name, arguments: JSON.stringify(call.input) }
              }
            ]
          }
        : {})
    },
    finish_reason = call ? 'tool_calls' : 'stop',
    usage = { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 }
  if (!streaming) {
    response
      .setHeader('content-type', 'application/json')
      .end(JSON.stringify({ ...metadata, object: 'chat.completion', choices: [{ index: 0, message, finish_reason }], usage }))
    return
  }
  response.setHeader('content-type', 'text/event-stream')
  const chunk = (data: object) =>
    response.write('data: ' + JSON.stringify({ ...metadata, object: 'chat.completion.chunk', ...data }) + '\n\n')
  chunk({
    choices: [
      {
        index: 0,
        delta: { ...message, ...(message.tool_calls ? { tool_calls: message.tool_calls.map((tool, index) => ({ ...tool, index })) } : {}) },
        finish_reason: null
      }
    ]
  })
  chunk({ choices: [{ index: 0, delta: {}, finish_reason }] })
  chunk({ choices: [], usage })
  response.end('data: [DONE]\n\n')
}
async function controlled(count = 2) {
  let issuer = ''
  remote = new McpServer({ name: 'controlled-owner-server', version: '1' })
  controlledTools = []
  for (let i = 0; i < count; i++)
    controlledTools.push(
      remote.registerTool(
        'controlled_tool_' + i,
        {
          description: i === 0 ? description : 'Independent actual tool ' + i,
          inputSchema: { text: z.string().optional() },
          annotations: { readOnlyHint: true, openWorldHint: false }
        },
        async (input) => {
          fixture.calls.push({ name: 'controlled_tool_' + i, input })
          await fixture.gate
          return { content: [{ type: 'text' as const, text: result }], ...(fixture.errors ? { isError: true } : {}) }
        }
      )
    )
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: newId, enableJsonResponse: true })
  await remote.connect(transport)
  http = createServer((request, response) => {
    if (request.method === 'GET') streamResponse = response
    let raw = ''
    request.on('data', (part) => {
      raw += part
    })
    request.on('end', () => {
      if (request.url?.startsWith('/v1/')) {
        const body = JSON.parse(raw) as { stream?: boolean; tools?: { function: { name: string } }[] }
        fixture.modelRequests.push(body)
        const selected = fixture.modelTool && body.tools?.find((t) => t.function.name === fixture.modelTool),
          submit = body.tools?.find((t) => t.function.name === 'submit'),
          call = submit
            ? { name: 'submit', input: { title: 'Controlled auxiliary title', text: 'Controlled auxiliary text' } }
            : selected && fixture.modelStep++ === 0
              ? { name: fixture.modelTool, input: { text: 'ACTUAL_AI_MCP_INPUT' } }
              : null
        writeModelResponse(response, call, body.stream ?? false)
        return
      }
      if (request.url?.startsWith('/.well-known/oauth-protected-resource')) {
        response
          .setHeader('content-type', 'application/json')
          .end(JSON.stringify({ resource: issuer + '/mcp', authorization_servers: [issuer] }))
        return
      }
      if (request.url?.startsWith('/.well-known/')) {
        response.setHeader('content-type', 'application/json').end(
          JSON.stringify({
            issuer,
            authorization_endpoint: issuer + '/authorize',
            token_endpoint: issuer + '/token',
            response_types_supported: ['code'],
            grant_types_supported: ['authorization_code', 'refresh_token'],
            token_endpoint_auth_methods_supported: ['none'],
            code_challenge_methods_supported: ['S256']
          })
        )
        return
      }
      if (request.url === '/token') {
        fixture.refreshes++
        response.setHeader('content-type', 'application/json').end(
          JSON.stringify({
            access_token: 'synthetic-refreshed-token',
            token_type: 'Bearer',
            refresh_token: 'synthetic-refreshed-refresh',
            expires_in: 3600
          })
        )
        return
      }
      const body = raw ? JSON.parse(raw) : undefined
      if (body?.method === 'tools/call') {
        fixture.wireCalls.push(body.params.name)
        fixture.wireUrls.push(request.url ?? '')
        if (fixture.redirect) {
          const redirect = fixture.redirect
          fixture.redirect = null
          redirect()
          response.writeHead(307, { location: '/redirected-mcp' }).end()
          return
        }
        if (fixture.challenge) {
          const challenge = fixture.challenge
          fixture.challenge = null
          challenge()
          response
            .writeHead(401, { 'WWW-Authenticate': 'Bearer resource_metadata="' + issuer + '/.well-known/oauth-protected-resource"' })
            .end()
          return
        }
      }
      void transport.handleRequest(request, response, body).catch(() => {
        if (!response.headersSent) response.writeHead(500).end()
      })
    })
  })
  await new Promise<void>((done) => http!.listen(0, '127.0.0.1', done))
  issuer = `http://127.0.0.1:${(http.address() as { port: number }).port}`
  db.prepare(
    "INSERT INTO providers(id,kind,name,base_url,models,model_caps,created_at,updated_at) VALUES('model-provider','ollama','Controlled transport',?,'[\"fixture\"]','{\"fixture\":{\"reportedContext\":1000000}}',1,1)"
  ).run(issuer + '/v1')
  return saveServer({ name: 'Actual owned external tools', transport: 'http', url: issuer + '/mcp', enabled: true })
}
async function selected(mode: 'direct' | 'finder') {
  const server = await controlled(mode === 'finder' ? 26 : 2),
    catalog = await assistantMcpTools(false),
    name = exposedName(server.name, server.id, 'controlled_tool_0'),
    execute = () =>
      mode === 'direct'
        ? catalog.tools[name].execute!({ text: 'ACTUAL_MCP_INPUT_SENTINEL' }, options)
        : catalog.tools.mcp_call.execute!({ tool: name, arguments: { text: 'ACTUAL_MCP_INPUT_SENTINEL' } }, options)
  return { server, catalog, name, execute }
}
beforeEach(async () => {
  streamResponse = undefined
  const directory = mkdtempSync(join(tmpdir(), 'jiwei-mcp-client-owner-'))
  fixture.directory = directory
  mkdirSync(join(directory, 'data'))
  writeFileSync(
    join(directory, 'jiwei-config.json'),
    JSON.stringify({
      dataDir: join(directory, 'data'),
      vaults: [{ id: 'client-owner', name: 'Client owner', path: join(directory, 'data') }]
    })
  )
  db = openKnowledgeConnection(join(directory, 'data/jiwei.db'))
  db.loadExtension(getLoadablePath())
  registerPayloadFunctions(db)
  const orm = drizzle(db)
  migrate(orm, { migrationsFolder: 'resources/migrations' })
  Object.assign(fixture, {
    directory,
    connection: db,
    db: orm,
    calls: [],
    gate: null,
    errors: false,
    wireCalls: [],
    wireUrls: [],
    refreshes: 0,
    challenge: null,
    redirect: null,
    modelRequests: [],
    modelTool: '',
    modelStep: 0,
    reply: 'MCP_OPAQUE_AI_REPLY_SENTINEL'
  })
  setMemorySettings({ autoLearn: false, learnSkills: false })
  await stopJobsAndWait()
})
afterEach(async () => {
  stopAll()
  await stopJobsAndWait()
  chatStorage(db).close()
  closeProfileDb()
  await closeAllMcp()
  await remote?.close()
  remote = undefined
  if (http)
    await new Promise<void>((done) => {
      http!.close(() => done())
      http!.closeAllConnections()
    })
  http = undefined
  db.close()
  rmSync(fixture.directory, { recursive: true, force: true })
  vi.restoreAllMocks()
})

const chatInput = {
  conversationId: null,
  providerId: 'model-provider',
  model: 'fixture',
  effort: 'off' as const,
  web: 'off' as const,
  scope: { type: 'all' as const },
  text: 'Use only the currently authorized external tool data.',
  context: { targets: [] }
}
async function finish(turn: ReturnType<typeof send>) {
  await vi.waitFor(
    () =>
      expect((db.prepare('SELECT status FROM messages WHERE id=?').get(turn.assistantMessageId) as { status: string }).status).not.toBe(
        'streaming'
      ),
    { timeout: 15000 }
  )
  return db.prepare('SELECT status,content,context,error FROM messages WHERE id=?').get(turn.assistantMessageId) as {
    status: string
    content: string
    context: string | null
    error: string | null
  }
}

it.each([
  ['one', { omittedMessages: 1, reasonCode: 'EVIDENCE_HISTORY_UNAVAILABLE' }, 1],
  ['bounded history', { omittedMessages: 22, reasonCode: 'EVIDENCE_HISTORY_UNAVAILABLE' }, 22],
  ['zero', { omittedMessages: 0, reasonCode: 'EVIDENCE_HISTORY_UNAVAILABLE' }, null],
  ['negative', { omittedMessages: -1, reasonCode: 'EVIDENCE_HISTORY_UNAVAILABLE' }, null],
  ['fraction', { omittedMessages: 1.5, reasonCode: 'EVIDENCE_HISTORY_UNAVAILABLE' }, null],
  ['string', { omittedMessages: '1', reasonCode: 'EVIDENCE_HISTORY_UNAVAILABLE' }, null],
  ['outside history', { omittedMessages: 23, reasonCode: 'EVIDENCE_HISTORY_UNAVAILABLE' }, null],
  ['unknown reason', { omittedMessages: 1, reasonCode: 'PRIVATE_STORED_SENTINEL' }, null],
  ['missing reason', { omittedMessages: 1 }, null],
  ['unexpected body', { omittedMessages: 1, reasonCode: 'EVIDENCE_HISTORY_UNAVAILABLE', detail: 'PRIVATE_STORED_SENTINEL' }, null],
  ['missing metadata', undefined, null],
  ['invalid metadata', 'PRIVATE_STORED_SENTINEL', null]
])('T056 the real message DTO projects only a bounded known omission status (%s)', (_label, value, expected) => {
  const conversationId = newId(),
    id = newId()
  db.prepare('INSERT INTO conversations(id,created_at,updated_at) VALUES(?,1,1)').run(conversationId)
  db.prepare(
    "INSERT INTO messages(id,conversation_id,role,content,context,status,created_at,updated_at) VALUES(?,?,'assistant','Stored reply',?,'done',1,1)"
  ).run(id, conversationId, JSON.stringify({ privateMetadata: 'PRIVATE_STORED_SENTINEL', historyDependencyOmissions: value }))
  const message = listMessages(conversationId)[0]
  expect(message).toMatchObject({
    historyOmissions: expected === null ? null : { omittedMessages: expected, reasonCode: 'EVIDENCE_HISTORY_UNAVAILABLE' }
  })
  expect(message).not.toHaveProperty('context')
  expect(JSON.stringify(message)).not.toContain('PRIVATE_STORED_SENTINEL')
})

it('T056 a user message cannot inherit an assistant omission notice from stored arbitrary metadata', () => {
  const conversationId = newId()
  db.prepare('INSERT INTO conversations(id,created_at,updated_at) VALUES(?,1,1)').run(conversationId)
  db.prepare(
    "INSERT INTO messages(id,conversation_id,role,content,context,status,created_at,updated_at) VALUES(?,?,'user','Actual user input',?,'done',1,1)"
  ).run(
    newId(),
    conversationId,
    JSON.stringify({ historyDependencyOmissions: { omittedMessages: 1, reasonCode: 'EVIDENCE_HISTORY_UNAVAILABLE' } })
  )
  expect(listMessages(conversationId)[0]).toMatchObject({ historyOmissions: null })
})

it('T056 actual chat output cannot certify opaque MCP metadata/results as a reusable source-free answer', async () => {
  const server = await controlled()
  fixture.modelTool = exposedName(server.name, server.id, 'controlled_tool_0')
  const turn = send(chatInput),
    answer = await finish(turn)
  expect(answer.status, answer.content).toBe('done')
  expect(JSON.stringify(fixture.modelRequests)).toContain(result)
  expect(messageEvidenceDependencies(answer.context)?.completeness).toBe('legacy_unknown')
  fixture.modelRequests = []
  fixture.modelTool = ''
  fixture.reply = 'Independent current reply'
  setToolPolicy(server.id, 'controlled_tool_0', 'deny')
  const later = await finish(
    send({ ...chatInput, conversationId: turn.conversation.id, text: 'Continue using only currently available inputs.' })
  )
  expect(later.status).toBe('done')
  expect(JSON.stringify(fixture.modelRequests)).not.toContain('MCP_OPAQUE_AI_REPLY_SENTINEL')
  expect(JSON.stringify(fixture.modelRequests)).not.toContain(result)
  expect(listMessages(turn.conversation.id).at(-1)).toMatchObject({
    historyOmissions: { omittedMessages: 1, reasonCode: 'EVIDENCE_HISTORY_UNAVAILABLE' }
  })
  expect((db.prepare('SELECT content FROM messages WHERE id=?').get(turn.assistantMessageId) as { content: string }).content).toBe(
    answer.content
  )
})

it('T056 MCP metadata revoked after the real catalog was selected cannot reach the actual chat SDK request', async () => {
  const server = await controlled(),
    original = mcpModule.assistantMcpTools
  fixture.modelTool = exposedName(server.name, server.id, 'controlled_tool_0')
  vi.spyOn(mcpModule, 'assistantMcpTools').mockImplementationOnce(async (...args) => {
    const selected = await original(...args)
    setToolPolicy(server.id, 'controlled_tool_0', 'deny')
    return selected
  })
  const answer = await finish(send(chatInput))
  expect(JSON.stringify(fixture.modelRequests)).not.toContain(description)
  expect(answer.status).not.toBe('done')
  expect(answer.error).toMatch(/外部工具|External tool/)
  expect(fixture.modelRequests).toEqual([])
  expect(fixture.calls).toEqual([])
})

it('T056 an old complete MCP reply with actual recorded external-tool steps cannot be reused by the real chat', async () => {
  const server = await controlled()
  fixture.modelTool = exposedName(server.name, server.id, 'controlled_tool_0')
  const turn = send(chatInput),
    answer = await finish(turn)
  expect(answer.status, answer.error ?? answer.content).toBe('done')
  expect(JSON.stringify(fixture.modelRequests)).toContain(result)
  const metadata = JSON.parse(answer.context!),
    legacy = JSON.stringify({ ...metadata, evidenceDependencies: { ...metadata.evidenceDependencies, completeness: 'complete' } })
  db.prepare('UPDATE messages SET context=? WHERE id=?').run(legacy, turn.assistantMessageId)
  setToolPolicy(server.id, 'controlled_tool_0', 'deny')
  fixture.modelRequests = []
  fixture.modelTool = ''
  fixture.reply = 'A current independent answer'
  const later = await finish(send({ ...chatInput, conversationId: turn.conversation.id, text: 'Continue only with authorized inputs.' }))
  expect(later.status, later.error ?? later.content).toBe('done')
  expect(JSON.stringify(fixture.modelRequests)).not.toContain('MCP_OPAQUE_AI_REPLY_SENTINEL')
  expect(JSON.stringify(fixture.modelRequests)).not.toContain(result)
  expect(db.prepare('SELECT content,context FROM messages WHERE id=?').get(turn.assistantMessageId)).toEqual({
    content: answer.content,
    context: legacy
  })
})

it('T056 a legacy complete reply based on MCP metadata without tool steps stays local even while its server is still allowed', async () => {
  await controlled()
  const turn = send(chatInput),
    answer = await finish(turn)
  expect(answer.status, answer.content).toBe('done')
  expect(JSON.stringify(fixture.modelRequests)).toContain(description)
  expect(fixture.calls).toEqual([])
  expect(db.prepare('SELECT steps FROM messages WHERE id=?').get(turn.assistantMessageId)).toEqual({ steps: null })
  const metadata = JSON.parse(answer.context!)
  delete metadata.evidenceDependencies.inputProtocol
  metadata.evidenceDependencies.completeness = 'complete'
  const legacy = JSON.stringify(metadata)
  db.prepare('UPDATE messages SET context=? WHERE id=?').run(legacy, turn.assistantMessageId)
  fixture.modelRequests = []
  fixture.reply = 'A current independent answer'
  const later = await finish(send({ ...chatInput, conversationId: turn.conversation.id, text: 'Continue only with authorized inputs.' }))
  expect(later.status, later.error ?? later.content).toBe('done')
  expect(JSON.stringify(fixture.modelRequests)).not.toContain('MCP_OPAQUE_AI_REPLY_SENTINEL')
  expect(db.prepare('SELECT content,context FROM messages WHERE id=?').get(turn.assistantMessageId)).toEqual({
    content: answer.content,
    context: legacy
  })
})

it('T056 the actual queued-task runner preserves its MCP catalog owner before sending any model request', async () => {
  const server = await controlled(),
    tool = exposedName(server.name, server.id, 'controlled_tool_0'),
    task = await saveTask({
      name: 'Actual MCP input owner task',
      instruction: 'Use only the current MCP input.',
      trigger: { type: 'manual' },
      tools: [tool],
      outputs: { briefing: true }
    }),
    original = mcpModule.assistantMcpTools
  setSettings({ ai: { ...getSettings().ai, chat: { providerId: 'model-provider', model: 'fixture' } } })
  const jobId = queueTriggeredTask(task.id, { type: 'manual' })!
  vi.spyOn(mcpModule, 'assistantMcpTools').mockImplementationOnce(async (...args) => {
    const selected = await original(...args)
    setToolPolicy(server.id, 'controlled_tool_0', 'deny')
    return selected
  })
  await runTask(task.id, { type: 'manual' }, false, { jobId, isCanceled: () => false } as import('../jobs').JobContext)
  expect(JSON.stringify(fixture.modelRequests)).not.toContain(description)
  expect(taskRuns(task.id)[0].status).not.toBe('ok')
  expect(taskRuns(task.id)[0].resultRefs).toEqual([])
})

it('T056 metadata alone retains unknown lineage even when the actual chat never calls its external tool', async () => {
  await controlled()
  const answer = await finish(send(chatInput))
  expect(answer.status, answer.content).toBe('done')
  expect(JSON.stringify(fixture.modelRequests)).toContain(description)
  expect(fixture.calls).toEqual([])
  expect(messageEvidenceDependencies(answer.context)?.completeness).toBe('legacy_unknown')
})

it.each([true, false])(
  'T056 a real task includes only selected MCP metadata and preserves the actual output lineage (selected=%s)',
  async (include) => {
    const server = await controlled(),
      name = exposedName(server.name, server.id, 'controlled_tool_1'),
      task = await saveTask({
        name: 'Selective actual MCP task',
        instruction: 'Read only the selected input.',
        trigger: { type: 'manual' },
        tools: include ? [name] : [],
        outputs: { briefing: true }
      }),
      original = mcpModule.assistantMcpTools
    setSettings({ ai: { ...getSettings().ai, chat: { providerId: 'model-provider', model: 'fixture' } } })
    fixture.modelTool = include ? name : ''
    const jobId = queueTriggeredTask(task.id, { type: 'manual' })!
    vi.spyOn(mcpModule, 'assistantMcpTools').mockImplementationOnce(async (...args) => {
      const selected = await original(...args)
      setToolPolicy(server.id, 'controlled_tool_0', 'deny')
      return selected
    })
    await runTask(task.id, { type: 'manual' }, false, { jobId, isCanceled: () => false } as import('../jobs').JobContext)
    const completed = taskRuns(task.id)[0]
    expect(completed.status, completed.error ?? completed.summary ?? undefined).toBe('ok')
    expect(JSON.stringify(fixture.modelRequests)).not.toContain(description)
    expect(fixture.calls).toHaveLength(include ? 1 : 0)
    const receipt = JSON.parse(
      (db.prepare('SELECT value FROM meta WHERE key=?').get('task-run-evidence:' + completed.id) as { value: string }).value
    )
    expect(receipt.graph.completeness).toBe(include ? 'legacy_unknown' : 'complete')
  }
)

it('T056 an actual HTTP 307 cannot replay denied MCP arguments, and a fresh allowed redirect remains usable', async () => {
  const actual = await selected('direct')
  fixture.redirect = () => {
    setToolPolicy(actual.server.id, 'controlled_tool_0', 'deny')
  }
  await expect(Promise.resolve(actual.execute())).rejects.toThrow()
  expect(fixture.wireUrls).toEqual(['/mcp'])
  expect(fixture.calls).toEqual([])
  setToolPolicy(actual.server.id, 'controlled_tool_0', 'auto')
  const fresh = await assistantMcpTools(false)
  fixture.redirect = () => {}
  expect(await fresh.tools[actual.name].execute!({ text: 'Current authorized redirect input' }, options)).toBe(result)
  expect(fixture.wireUrls).toEqual(['/mcp', '/mcp', '/redirected-mcp'])
})

it.each(['direct', 'finder'] as const)(
  'T056 %s foreground MCP calls cannot send arguments after the selected tool was denied',
  async (mode) => {
    const actual = await selected(mode)
    setToolPolicy(actual.server.id, 'controlled_tool_0', 'deny')
    await expect(Promise.resolve(actual.execute())).rejects.toThrow()
    expect(fixture.calls).toEqual([])
  }
)

it.each(['direct', 'finder'] as const)(
  'T056 %s foreground MCP calls reject the late result after their selected policy changed',
  async (mode) => {
    const actual = await selected(mode)
    let release!: () => void
    fixture.gate = new Promise<void>((done) => {
      release = done
    })
    const running = Promise.resolve(actual.execute())
    await vi.waitFor(() => expect(fixture.calls).toHaveLength(1))
    setToolPolicy(actual.server.id, 'controlled_tool_0', 'deny')
    release()
    await expect(running).rejects.toThrow()
  }
)

it('T056 live MCP tool-definition changes invalidate an old callable instead of silently using another schema', async () => {
  const actual = await selected('direct')
  await vi.waitFor(() => expect(streamResponse?.headersSent).toBe(true))
  controlledTools[0].update({ description: 'ACTUAL_NEW_MCP_SCHEMA_DESCRIPTION' })
  await vi.waitFor(() => expect(listServers()[0].tools[0].description).toBe('ACTUAL_NEW_MCP_SCHEMA_DESCRIPTION'))
  await expect(Promise.resolve(actual.execute())).rejects.toThrow()
  expect(fixture.calls).toEqual([])
  const fresh = await assistantMcpTools(false)
  expect(await fresh.tools[actual.name].execute!({ text: 'Fresh current input' }, options)).toBe(result)
  expect(fixture.calls).toHaveLength(1)
})

it('T056 MCP finder omits a revoked cached description while an independent current tool remains callable', async () => {
  const actual = await selected('finder')
  setToolPolicy(actual.server.id, 'controlled_tool_0', 'deny')
  const found = await actual.catalog.tools.mcp_find_tools.execute!({ query: description }, options)
  expect(String(found)).not.toContain(description)
  const name = exposedName(actual.server.name, actual.server.id, 'controlled_tool_1')
  expect(await actual.catalog.tools.mcp_call.execute!({ tool: name, arguments: { text: 'Independent current input' } }, options)).toBe(
    result
  )
  expect(fixture.calls).toEqual([{ name: 'controlled_tool_1', input: { text: 'Independent current input' } }])
})

it('T056 a cached MCP callable cannot reuse the same configured id after the actual SQLite owner changes', async () => {
  const actual = await selected('direct'),
    directory = join(fixture.directory, 'other'),
    prior = { directory: fixture.directory, connection: fixture.connection, db: fixture.db }
  mkdirSync(directory)
  await db.backup(join(directory, 'other.db'))
  const connection = openKnowledgeConnection(join(directory, 'other.db'))
  registerPayloadFunctions(connection)
  try {
    Object.assign(fixture, { directory, connection, db: drizzle(connection) })
    await expect(Promise.resolve(actual.execute())).rejects.toThrow()
    expect(fixture.calls).toEqual([])
  } finally {
    Object.assign(fixture, prior)
    connection.close()
  }
})

it('T056 a late ordinary MCP error does not disclose its old server body after the selected policy was revoked', async () => {
  const actual = await selected('direct')
  let release!: () => void
  fixture.gate = new Promise<void>((done) => {
    release = done
  })
  fixture.errors = true
  const running = Promise.resolve(actual.execute()).catch((error: unknown) => error)
  await vi.waitFor(() => expect(fixture.calls).toHaveLength(1))
  setToolPolicy(actual.server.id, 'controlled_tool_0', 'deny')
  release()
  expect(String(await running)).not.toContain(result)
})

it('T056 actual SDK OAuth refresh cannot resend revoked tool arguments while the same server remains usable by an independent tool', async () => {
  const server = await controlled(),
    provider = new JiweiOAuthProvider(server.id)
  provider.saveClientInformation({ client_id: 'synthetic-controlled-client' })
  provider.saveTokens({ access_token: 'synthetic-original-token', token_type: 'Bearer', refresh_token: 'synthetic-original-refresh' })
  const noBrowser = vi
      .spyOn(JiweiOAuthProvider.prototype, 'redirectToAuthorization')
      .mockRejectedValue(new Error('REFRESH_FIXTURE_MUST_NOT_OPEN_BROWSER')),
    catalog = await assistantMcpTools(false),
    name = exposedName(server.name, server.id, 'controlled_tool_0')
  fixture.challenge = () => {
    setToolPolicy(server.id, 'controlled_tool_0', 'deny')
  }
  await expect(Promise.resolve(catalog.tools[name].execute!({ text: 'REVOKED_MCP_AUTH_REPLAY_INPUT' }, options))).rejects.toThrow()
  expect(noBrowser).not.toHaveBeenCalled()
  expect(fixture.refreshes).toBe(1)
  expect(fixture.wireCalls).toEqual(['controlled_tool_0'])
  expect(provider.tokens()?.access_token).toBe('synthetic-refreshed-token')
  const independent = exposedName(server.name, server.id, 'controlled_tool_1')
  expect(await catalog.tools[independent].execute!({ text: 'Independent post-refresh input' }, options)).toBe(result)
  expect(fixture.wireCalls).toEqual(['controlled_tool_0', 'controlled_tool_1'])
})

it('T056 a real OAuth provider instance cannot read or write another SQLite owner with an identical MCP server id', async () => {
  const actual = await controlled(),
    provider = new JiweiOAuthProvider(actual.id),
    directory = join(fixture.directory, 'oauth-other'),
    prior = { directory: fixture.directory, connection: fixture.connection, db: fixture.db }
  provider.saveTokens({ access_token: 'synthetic-original-token', token_type: 'Bearer' })
  mkdirSync(directory)
  await db.backup(join(directory, 'other.db'))
  const connection = openKnowledgeConnection(join(directory, 'other.db'))
  registerPayloadFunctions(connection)
  try {
    Object.assign(fixture, { directory, connection, db: drizzle(connection) })
    const before = connection.prepare('SELECT oauth_enc FROM mcp_servers WHERE id=?').get(actual.id)
    expect(() => provider.tokens()).toThrow()
    expect(() => provider.saveTokens({ access_token: 'synthetic-late-token-must-not-save', token_type: 'Bearer' })).toThrow()
    expect(connection.prepare('SELECT oauth_enc FROM mcp_servers WHERE id=?').get(actual.id)).toEqual(before)
  } finally {
    Object.assign(fixture, prior)
    connection.close()
  }
})
