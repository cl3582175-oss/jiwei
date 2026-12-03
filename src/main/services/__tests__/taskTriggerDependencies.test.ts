import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TaskInput, Trigger } from '@shared/tasks'
import { controlledContextProfile } from '../ai/__tests__/contextBudgetFixture'

const fixture = vi.hoisted(() => ({
  directory: '',
  connection: null as Database.Database | null,
  db: null as ReturnType<typeof drizzle> | null,
  beforeResult: null as (() => void) | null,
  beforeBuild: null as (() => void) | null,
  requests: [] as unknown[],
  events: [] as string[],
  phase: 0,
  contextLimit: 1000000,
  webText: 'ACTUAL_TRIGGER_WEB_TEXT',
  firstCall: null as { name: string; input: Record<string, unknown> } | null
}))
vi.mock('../../db', async (original) => ({
  ...(await original<object>()),
  getDb: () => fixture.db,
  getSqlite: () => fixture.connection,
  dataDir: () => join(fixture.directory, 'data'),
  assetsDir: () => join(fixture.directory, 'data/assets'),
  onDatabaseClosing: () => () => {}
}))
vi.mock('electron', async () => {
  const { requestFromFetch } = await import('../../lib/__tests__/electronRequestFixture')
  return {
    app: {
      getPath: () => fixture.directory,
      getAppPath: () => process.cwd(),
      getVersion: () => 'fixture',
      getLocale: () => 'en',
      isPackaged: false,
      on() {},
      once() {}
    },
    net: { fetch, request: requestFromFetch(fetch) },
    nativeTheme: {},
    BrowserWindow: { getAllWindows: () => [] },
    ipcMain: { on() {}, handle() {} },
    Notification: class {
      static isSupported() {
        return false
      }
    }
  }
})
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../events', async (original) => ({
  ...(await original<object>()),
  emit: (name: string) => {
    fixture.events.push(name)
  }
}))
vi.mock('../ai/embedding', async (original) => ({ ...(await original<object>()), isReady: async () => false }))
vi.mock('../ai/model', async (original) => {
  const actual = await original<typeof import('../ai/model')>()
  return {
    ...actual,
    buildModel: (options: Parameters<typeof actual.buildModel>[0]) => {
      const built = actual.buildModel(options)
      fixture.beforeBuild?.()
      return { ...built, contextProfile: controlledContextProfile('fixture', fixture.contextLimit) }
    }
  }
})

import { openKnowledgeConnection } from '../../db/knowledgeConnection'
import { registerPayloadFunctions, payloadHash } from '../../db/derivedPayloads'
import { publishSelectedFixture } from '../ai/__tests__/selectedRetrievalFixture'
import { closeProfileDb } from '../../db/profile'
import { newId } from '../../lib/ids'
import { getSettings, setSettings } from '../settings'
import { createNote } from '../notes'
import { eventSave } from '../plan/calendar'
import {
  captureRootMetadataDependencies,
  graphEvidenceRoots,
  noteEvidenceDependencyGraphs,
  messageEvidenceDependencies
} from '../ai/evidenceDependencies'
import { send, stopAll } from '../ai/chat'
import { chatStorage } from '../ai/chatStorage'
import { setMemorySettings } from '../memory'
import * as mailReader from '../mail/imap'
import { saveAnswer } from '../saveAnswer'
import { createDerivedAction } from '../reflection'
import { currentRepresentationVault } from '../ai/requestReader'
import { saveTask, queueTriggeredTask, taskRuns, removeTask } from '../tasks/service'
import { runTask } from '../tasks/runner'
import { captureTaskRunEvidence } from '../tasks/evidence'
import { checkTasks, writeTriggerState } from '../tasks/scheduler'
import { checkMailTriggers } from '../mail/scheduler'
import { captureInboxEvidence } from '../inboxEvidence'
import * as inbox from '../inbox'
import { captureActionEvidence } from '../actionEvidence'
import { startJobs, stopJobsAndWait } from '../jobs'
import { saveGoal } from '../progress'
import { sealMistakeEvidence } from '../mistakeEvidence'

let db: Database.Database, server: Server, endpoint: string
const vaultId = 'task-trigger-fixture',
  oldEnv = new Map<string, string | undefined>()
function openOwner(directory: string, id = vaultId) {
  mkdirSync(join(directory, 'data'), { recursive: true })
  writeFileSync(
    join(directory, 'jiwei-config.json'),
    JSON.stringify({ dataDir: join(directory, 'data'), vaults: [{ id, name: id, path: join(directory, 'data') }] })
  )
  const connection = openKnowledgeConnection(join(directory, 'data/jiwei.db')),
    orm = drizzle(connection)
  connection.loadExtension(getLoadablePath())
  registerPayloadFunctions(connection)
  migrate(orm, { migrationsFolder: 'resources/migrations' })
  connection
    .prepare("INSERT INTO sources(id,title,kind,accessed_at,created_at,updated_at) VALUES('parent','Actual original','file',1,1,1)")
    .run()
  connection
    .prepare(
      `INSERT INTO providers(id,kind,name,base_url,models,model_caps,created_at,updated_at) VALUES('fixture','ollama','Fixture',?,'["fixture"]','{"fixture":{"reportedContext":1000000}}',1,1)`
    )
    .run(endpoint)
  return { directory, connection, db: orm }
}
function parentGraph() {
  return captureRootMetadataDependencies(
    currentRepresentationVault(),
    newId(),
    { vaultId, entityType: 'source', entityId: 'parent' },
    { view: 'actual-trigger-parent' }
  )
}
async function task(trigger: Trigger = { type: 'calendar', minutesBefore: 0 }, tools: string[] = []) {
  const note = createNote({ title: 'Actual local output target' }),
    input: TaskInput = {
      name: 'Actual trigger task',
      instruction: 'Use the current trigger input and submit the selected local outputs.',
      trigger,
      tools,
      outputs: { inbox: true, actions: true, briefing: true, noteId: note.id }
    },
    created = await saveTask(input)
  return { task: created, note, input }
}
function calendarEvent() {
  return eventSave(
    { title: 'ACTUAL_PRIVATE_CALENDAR_SENTINEL', kind: 'event', startAt: Date.now() - 1000, endAt: Date.now() + 3600000, allDay: false },
    { inputOrigin: 'ai', graph: parentGraph() }
  )
}
function queued(id: string) {
  return fixture
    .connection!.prepare(
      "SELECT id,payload FROM jobs WHERE kind='ai.task' AND json_extract(payload,'$.taskId')=? ORDER BY created_at DESC,id DESC LIMIT 1"
    )
    .get(id) as { id: string; payload: string }
}
async function runQueued(id: string) {
  const job = queued(id),
    payload = JSON.parse(job.payload)
  await runTask(id, payload.triggerInfo, payload.delayed ?? false, {
    jobId: job.id,
    isCanceled: () => false,
    signal: new AbortController().signal
  } as import('../jobs').JobContext)
  return taskRuns(id)[0]
}
const info = (event: ReturnType<typeof calendarEvent>) => ({
  type: 'calendar',
  eventIds: [event.id],
  events: [{ title: event.title, startAt: event.startAt, kind: event.kind }]
})
function mailAccountFixture() {
  const directory = join(fixture.directory, 'mail-fixture')
  mkdirSync(directory)
  for (const name of ['1-lesson.eml', '2-injection.eml']) copyFileSync(join('e2e/fixtures/mail', name), join(directory, name))
  for (const [name, value] of [
    ['JIWEI_TEST_MAIL', 'fixture'],
    ['JIWEI_TEST_MAIL_DIR', directory]
  ]) {
    oldEnv.set(name, process.env[name])
    process.env[name] = value
  }
  db.prepare(
    "INSERT INTO mail_accounts(id,name,preset,host,port,tls,username,secret_enc,enabled,created_at,updated_at) VALUES('account','Actual fixture','custom','imap.example.test',993,1,'fixture@example.test',?,1,1,1)"
  ).run(Buffer.from('controlled-ciphertext'))
  db.prepare("INSERT INTO mail_seen(account_id,mailbox,uid_validity,last_uid) VALUES('account','INBOX','fixture-1',1)").run()
}

beforeEach(async () => {
  fixture.requests = []
  fixture.events = []
  fixture.beforeBuild = null
  fixture.beforeResult = null
  fixture.phase = 0
  fixture.contextLimit = 1000000
  fixture.webText = 'ACTUAL_TRIGGER_WEB_TEXT'
  fixture.firstCall = null
  server = createServer((request, response) => {
    if (request.url === '/page') {
      response
        .setHeader('content-type', 'text/html')
        .end(
          '<html><head><title>ACTUAL_TRIGGER_WEB_TITLE</title></head><body><article><p>' + fixture.webText + '</p></article></body></html>'
        )
      return
    }
    let raw = ''
    request.on('data', (part) => {
      raw += part
    })
    request.on('end', () => {
      const requestBody = JSON.parse(raw)
      fixture.requests.push(requestBody)
      fixture.beforeResult?.()
      fixture.phase++
      const first = fixture.firstCall ?? { name: 'task_output_action', input: { title: 'ACTUAL_TRIGGER_ACTION_RESULT' } },
        call =
          fixture.phase === 1
            ? { id: 'actual-action-call', type: 'function', function: { name: first.name, arguments: JSON.stringify(first.input) } }
            : null
      const completion = {
        id: 'task-trigger-result',
        object: 'chat.completion',
        created: 1,
        model: 'fixture',
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: call ? null : 'ACTUAL_TRIGGER_FINAL_RESULT',
              ...(call ? { tool_calls: [call] } : {})
            },
            finish_reason: call ? 'tool_calls' : 'stop'
          }
        ],
        usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 }
      }
      if (!requestBody.stream) response.setHeader('content-type', 'application/json').end(JSON.stringify(completion))
      else {
        response.setHeader('content-type', 'text/event-stream')
        const chunk = (data: object) =>
          response.write(
            'data: ' +
              JSON.stringify({ id: completion.id, object: 'chat.completion.chunk', created: 1, model: 'fixture', ...data }) +
              '\n\n'
          )
        chunk({
          choices: completion.choices.map(({ index, message }) => ({
            index,
            delta: {
              ...message,
              ...(message.tool_calls ? { tool_calls: message.tool_calls.map((call, index) => ({ ...call, index })) } : {})
            },
            finish_reason: null
          }))
        })
        chunk({ choices: completion.choices.map(({ index, finish_reason }) => ({ index, delta: {}, finish_reason })) })
        chunk({ choices: [], usage: completion.usage })
        response.end('data: [DONE]\n\n')
      }
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`
  const opened = openOwner(mkdtempSync(join(tmpdir(), 'jiwei-task-trigger-input-')))
  Object.assign(fixture, opened)
  db = opened.connection
  const text = 'Actual original source material for the trigger fixture'
  db.prepare(
    "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,heading,hash,created_at,updated_at) VALUES('segment','parent',0,'paragraph','{}',?,'',?,1,1)"
  ).run(text, payloadHash(text))
  publishSelectedFixture(db, vaultId, { vaultId, entityType: 'source', entityId: 'parent' }, 'segment', text)
  setSettings({ ai: { ...getSettings().ai, chat: { providerId: 'fixture', model: 'fixture' } } })
  await stopJobsAndWait()
})
afterEach(async () => {
  stopAll()
  await stopJobsAndWait()
  chatStorage(db).close()
  closeProfileDb()
  db.close()
  await new Promise<void>((done) => {
    server.close(() => done())
    server.closeAllConnections()
  })
  rmSync(fixture.directory, { recursive: true, force: true })
  for (const [name, value] of oldEnv) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  oldEnv.clear()
  vi.restoreAllMocks()
})

const mailChatInput = {
  conversationId: null,
  providerId: 'fixture',
  model: 'fixture',
  effort: 'off' as const,
  web: 'off' as const,
  scope: { type: 'all' as const },
  text: 'Read only my currently connected mailbox.',
  context: { targets: [] }
}
async function finishMailChat(turn: ReturnType<typeof send>) {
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

it.each(['mail_list', 'mail_read'])(
  'T056 actual chat %s retains opaque mail ancestry instead of certifying a source-free reusable answer',
  async (name) => {
    mailAccountFixture()
    setMemorySettings({ autoLearn: false, learnSkills: false })
    fixture.firstCall = { name, input: name === 'mail_list' ? { accountId: 'account' } : { id: 'account:fixture-1:1' } }
    const turn = send(mailChatInput),
      answer = await finishMailChat(turn)
    expect(answer.status, answer.error ?? answer.content).toBe('done')
    expect(JSON.stringify(fixture.requests)).toContain('Review probability')
    expect(messageEvidenceDependencies(answer.context)?.completeness).toBe('legacy_unknown')
    db.prepare("UPDATE mail_accounts SET enabled=0 WHERE id='account'").run()
    fixture.requests = []
    fixture.phase = 0
    fixture.firstCall = { name: 'actions_list', input: {} }
    const later = await finishMailChat(
      send({ ...mailChatInput, conversationId: turn.conversation.id, text: 'Continue only with currently available inputs.' })
    )
    expect(later.status, later.error ?? later.content).toBe('done')
    expect(JSON.stringify(fixture.requests)).not.toContain('Review probability')
    expect(JSON.stringify(fixture.requests)).not.toContain('ACTUAL_TRIGGER_FINAL_RESULT')
    expect((db.prepare('SELECT content FROM messages WHERE id=?').get(turn.assistantMessageId) as { content: string }).content).toBe(
      answer.content
    )
  }
)

it.each(['chat', 'task'])(
  'T056 actual %s cannot send a late mail body after its real reader returned and the account was disabled',
  async (kind) => {
    mailAccountFixture()
    setMemorySettings({ autoLearn: false, learnSkills: false })
    fixture.firstCall = { name: 'mail_read', input: { id: 'account:fixture-1:1' } }
    const original = mailReader.readMail
    vi.spyOn(mailReader, 'readMail').mockImplementationOnce(async (...args) => {
      const mail = await original(...args)
      db.prepare("UPDATE mail_accounts SET enabled=0 WHERE id='account'").run()
      return mail
    })
    if (kind === 'chat') {
      const answer = await finishMailChat(send(mailChatInput))
      expect(answer.status).not.toBe('done')
    } else {
      const actual = await task({ type: 'manual' }, ['mail_read'])
      queueTriggeredTask(actual.task.id, { type: 'manual' })
      expect((await runQueued(actual.task.id)).status).not.toBe('ok')
    }
    expect(fixture.requests).toHaveLength(1)
    expect(JSON.stringify(fixture.requests)).not.toContain('Review probability')
  }
)

it.each(['mail_list', 'mail_read'])(
  'T056 legacy complete %s output is omitted by the actual chat and stays unknown in explicit local copies',
  async (name) => {
    mailAccountFixture()
    setMemorySettings({ autoLearn: false, learnSkills: false })
    fixture.firstCall = { name, input: name === 'mail_list' ? { accountId: 'account' } : { id: 'account:fixture-1:1' } }
    const turn = send(mailChatInput),
      answer = await finishMailChat(turn)
    expect(answer.status, answer.error ?? answer.content).toBe('done')
    expect(JSON.stringify(fixture.requests)).toContain('Review probability')
    const metadata = JSON.parse(answer.context!),
      legacy = JSON.stringify({ ...metadata, evidenceDependencies: { ...metadata.evidenceDependencies, completeness: 'complete' } })
    db.prepare('UPDATE messages SET context=? WHERE id=?').run(legacy, turn.assistantMessageId)
    db.prepare("UPDATE mail_accounts SET enabled=0 WHERE id='account'").run()
    fixture.requests = []
    fixture.phase = 0
    fixture.firstCall = { name: 'actions_list', input: {} }
    const later = await finishMailChat(
      send({ ...mailChatInput, conversationId: turn.conversation.id, text: 'Continue only from currently authorized inputs.' })
    )
    expect(later.status, later.error ?? later.content).toBe('done')
    expect(JSON.stringify(fixture.requests)).not.toContain('ACTUAL_TRIGGER_FINAL_RESULT')
    expect(JSON.stringify(fixture.requests)).not.toContain('Review probability')
    const saved = saveAnswer({
        conversationId: turn.conversation.id,
        messageId: turn.assistantMessageId,
        noteId: null,
        cue: 'Keep this old answer locally',
        answer: 'FORGED_RENDERER_BODY'
      }),
      proposal = JSON.parse((db.prepare('SELECT ops FROM proposals WHERE id=?').get(saved.proposalId) as { ops: string }).ops)
    expect(JSON.stringify(proposal)).toContain(answer.content)
    expect(JSON.stringify(proposal)).not.toContain('FORGED_RENDERER_BODY')
    expect(proposal.evidenceDependencies.completeness).toBe('legacy_unknown')
    const action = createDerivedAction(turn.assistantMessageId, 'A local action copied from the old reply', null)
    expect(captureActionEvidence(action.id)).toBeNull()
    expect(db.prepare('SELECT content,context FROM messages WHERE id=?').get(turn.assistantMessageId)).toEqual({
      content: answer.content,
      context: legacy
    })
    db.prepare('DELETE FROM messages WHERE id=?').run(turn.assistantMessageId)
    expect(noteEvidenceDependencyGraphs(db, saved.noteId).every((graph) => graph.completeness === 'legacy_unknown')).toBe(true)
    expect(captureActionEvidence(action.id)).toBeNull()
    expect(db.prepare('SELECT content FROM messages WHERE id=?').get(turn.assistantMessageId)).toBeUndefined()
  }
)

it('T056 a legacy opaque tool record restored after actual history selection stops the SDK before any request', async () => {
  setMemorySettings({ autoLearn: false, learnSkills: false })
  fixture.firstCall = { name: 'actions_list', input: {} }
  const turn = send(mailChatInput),
    first = await finishMailChat(turn)
  expect(first.status, first.error ?? first.content).toBe('done')
  expect(messageEvidenceDependencies(first.context)?.completeness).toBe('complete')
  fixture.requests = []
  fixture.phase = 0
  fixture.beforeBuild = () => {
    fixture.beforeBuild = null
    db.prepare('UPDATE messages SET steps=? WHERE id=?').run(
      JSON.stringify([{ id: 'restored-old-mail-step', tool: 'mail_read', status: 'done' }]),
      turn.assistantMessageId
    )
  }
  const later = await finishMailChat(
    send({ ...mailChatInput, conversationId: turn.conversation.id, text: 'Continue from the earlier authorized answer.' })
  )
  expect(later.status).not.toBe('done')
  expect(fixture.requests).toEqual([])
  expect(db.prepare('SELECT content,context FROM messages WHERE id=?').get(turn.assistantMessageId)).toEqual({
    content: first.content,
    context: first.context
  })
})

it('T056 an authorized actual task mail read still produces its selected local outputs with unknown ancestry', async () => {
  mailAccountFixture()
  fixture.firstCall = { name: 'mail_read', input: { id: 'account:fixture-1:1' } }
  const actual = await task({ type: 'manual' }, ['mail_read'])
  queueTriggeredTask(actual.task.id, { type: 'manual' })
  const completed = await runQueued(actual.task.id)
  expect(completed.status, JSON.stringify(completed)).toBe('ok')
  expect(JSON.stringify(fixture.requests)).toContain('Review probability')
  expect(completed.resultRefs.map((ref) => ref.type)).toEqual(expect.arrayContaining(['inbox', 'briefing', 'proposal']))
  const receipt = JSON.parse(
    (db.prepare('SELECT value FROM meta WHERE key=?').get('task-run-evidence:' + completed.id) as { value: string }).value
  )
  expect(receipt.graph.completeness).toBe('legacy_unknown')
  expect(captureTaskRunEvidence(completed.id)).toBeNull()
})

it('T056 main reconstructs actual calendar trigger fields instead of sending forged renderer-like observation text', async () => {
  const actual = await task(),
    event = calendarEvent()
  queueTriggeredTask(actual.task.id, {
    ...info(event),
    events: [{ title: 'FORGED_TRIGGER_BODY_MUST_NOT_SEND', startAt: event.startAt, kind: event.kind }]
  })
  const run = await runQueued(actual.task.id)
  expect(run.status, JSON.stringify(run)).toBe('ok')
  expect(fixture.requests.length).toBeGreaterThan(0)
  expect(JSON.stringify(fixture.requests)).toContain(event.title)
  expect(JSON.stringify(fixture.requests)).not.toContain('FORGED_TRIGGER_BODY_MUST_NOT_SEND')
})

it('T056 a private calendar ancestor is omitted before queuing the actual SDK input while the local event remains', async () => {
  const actual = await task(),
    event = calendarEvent()
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='parent'").run()
  queueTriggeredTask(actual.task.id, info(event))
  expect((await runQueued(actual.task.id)).status).toBe('ok')
  expect(JSON.stringify(fixture.requests)).not.toContain(event.title)
  expect(JSON.stringify(fixture.requests)).toContain('omittedInputs')
  expect(db.prepare('SELECT title FROM plan_events WHERE id=?').get(event.id)).toEqual({ title: event.title })
})

it.each(['revoke', 'delete', 'event', 'configuration', 'payload'] as const)(
  'T056 queued trigger %s drift prevents the actual SDK from sending the old material',
  async (change) => {
    const actual = await task(),
      event = calendarEvent()
    queueTriggeredTask(actual.task.id, info(event))
    if (change === 'revoke') db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='parent'").run()
    else if (change === 'delete') db.prepare("UPDATE sources SET deleted_at=1 WHERE id='parent'").run()
    else if (change === 'event') eventSave({ ...event, title: 'Changed after the trigger was queued' })
    else if (change === 'configuration') await saveTask({ ...actual.input, id: actual.task.id, instruction: 'A different user request' })
    else {
      const row = queued(actual.task.id),
        payload = JSON.parse(row.payload)
      payload.triggerInfo.events[0].title = 'ALTERED_JOB_BODY'
      db.prepare('UPDATE jobs SET payload=? WHERE id=?').run(JSON.stringify(payload), row.id)
    }
    const run = await runQueued(actual.task.id)
    expect(fixture.requests).toHaveLength(0)
    expect(run.status).not.toBe('ok')
    expect(run.resultRefs).toEqual([])
  }
)

it('T056 in-flight trigger revocation rejects the late result before any selected output is written', async () => {
  const actual = await task(),
    event = calendarEvent()
  queueTriggeredTask(actual.task.id, info(event))
  fixture.beforeResult = () => {
    fixture.beforeResult = null
    db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='parent'").run()
  }
  const run = await runQueued(actual.task.id)
  expect(fixture.requests.length).toBeGreaterThan(0)
  expect(run.status).not.toBe('ok')
  expect(run.resultRefs).toEqual([])
})

it('T056 every actual calendar-trigger output retains all sent ancestry without requiring a knowledge read tool', async () => {
  const actual = await task(),
    event = calendarEvent()
  queueTriggeredTask(actual.task.id, info(event))
  const run = await runQueued(actual.task.id)
  expect(run.status, JSON.stringify(run)).toBe('ok')
  expect(run.resultRefs.map((ref) => ref.type).sort()).toEqual(['action', 'briefing', 'inbox', 'proposal'])
  const item = run.resultRefs.find((ref) => ref.type === 'inbox')!,
    action = run.resultRefs.find((ref) => ref.type === 'action')!,
    captures = [captureInboxEvidence(item.id), captureActionEvidence(action.id), captureTaskRunEvidence(run.id)]
  for (const input of captures) {
    expect(input).not.toBeNull()
    expect(graphEvidenceRoots(input!.graph)).toContainEqual({ vaultId, entityType: 'source', entityId: 'parent' })
  }
  expect(noteEvidenceDependencyGraphs(db, actual.note.id).flatMap(graphEvidenceRoots)).toContainEqual({
    vaultId,
    entityType: 'source',
    entityId: 'parent'
  })
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='parent'").run()
  expect(captureInboxEvidence(item.id)).toBeNull()
  expect(captureActionEvidence(action.id)).toBeNull()
  expect(captureTaskRunEvidence(run.id)).toBeNull()
  expect(inbox.get(item.id)?.text).toBe('ACTUAL_TRIGGER_FINAL_RESULT')
})

it('T056 an unbound legacy trigger cannot send opaque private text and still retains the selected local destinations', async () => {
  const actual = await task({ type: 'manual' })
  await runTask(actual.task.id, { type: 'calendar', title: 'LEGACY_TRIGGER_BODY_MUST_NOT_SEND' }, false, {
    isCanceled: () => false
  } as import('../jobs').JobContext)
  const run = taskRuns(actual.task.id)[0]
  expect(run.status, JSON.stringify(run)).toBe('ok')
  expect(JSON.stringify(fixture.requests)).not.toContain('LEGACY_TRIGGER_BODY_MUST_NOT_SEND')
  expect(JSON.stringify(fixture.requests)).toContain('omittedInputs')
  expect(run.resultRefs.map((ref) => ref.type).sort()).toEqual(['action', 'briefing', 'inbox', 'proposal'])
  expect(captureTaskRunEvidence(run.id)).toBeNull()
})

it('T056 a trigger receipt write fault rolls back the queued job and produces no successful job notification', async () => {
  const actual = await task(),
    event = calendarEvent(),
    before = db.prepare('SELECT * FROM jobs').all()
  db.exec(
    "CREATE TEMP TRIGGER reject_trigger_receipt BEFORE INSERT ON meta WHEN NEW.key LIKE 'task-trigger-evidence:%' BEGIN SELECT RAISE(ABORT,'TRIGGER_RECEIPT_FAULT'); END"
  )
  fixture.events = []
  expect(() => queueTriggeredTask(actual.task.id, info(event))).toThrow('TRIGGER_RECEIPT_FAULT')
  expect(db.prepare('SELECT * FROM jobs').all()).toEqual(before)
  expect(fixture.events).not.toContain('jobs:changed')
})

it.each(['calendar', 'web', 'folder', 'interval'] as const)(
  'T056 %s cursor and its queued observation commit atomically with notifications after commit',
  async (type) => {
    const now = Date.now(),
      folder = join(fixture.directory, 'atomic-folder')
    mkdirSync(folder)
    writeFileSync(join(folder, 'before.txt'), 'Before')
    const actual = await task(
      type === 'calendar'
        ? { type, minutesBefore: 0 }
        : type === 'web'
          ? { type, url: endpoint.replace('/v1', '/page') }
          : type === 'folder'
            ? { type, path: folder }
            : { type, minutes: 30 }
    )
    if (type === 'calendar') calendarEvent()
    if (type === 'web') writeTriggerState(actual.task.id, { webHash: 'old-hash', lastCheck: 1 })
    if (type === 'folder') writeFileSync(join(folder, 'new.txt'), 'New')
    if (type === 'interval') db.prepare('UPDATE ai_tasks SET next_run_at=? WHERE id=?').run(now - 1000, actual.task.id)
    const before = db.prepare('SELECT value FROM meta WHERE key=?').get('task.trigger:' + actual.task.id),
      next = db.prepare('SELECT next_run_at FROM ai_tasks WHERE id=?').get(actual.task.id)
    db.exec(
      "CREATE TEMP TRIGGER reject_trigger_cursor BEFORE INSERT ON meta WHEN NEW.key LIKE 'task.trigger:%' BEGIN SELECT RAISE(ABORT,'TRIGGER_CURSOR_FAULT'); END"
    )
    fixture.events = []
    await checkTasks(type === 'folder' ? now + 6 * 60000 : now)
    expect(db.prepare("SELECT * FROM jobs WHERE kind='ai.task'").all()).toEqual([])
    expect(db.prepare("SELECT * FROM meta WHERE key LIKE 'task-trigger-evidence:%'").all()).toEqual([])
    expect(db.prepare('SELECT value FROM meta WHERE key=?').get('task.trigger:' + actual.task.id)).toEqual(before)
    expect(db.prepare('SELECT next_run_at FROM ai_tasks WHERE id=?').get(actual.task.id)).toEqual(next)
    expect(fixture.events).not.toContain('jobs:changed')
    db.exec('DROP TRIGGER reject_trigger_cursor')
    await checkTasks(type === 'folder' ? now + 7 * 60000 : now + 1000)
    expect(queued(actual.task.id)?.id).toBeTruthy()
  }
)

it.each(['missing', 'value', 'proof', 'graph', 'claimed'] as const)(
  'T056 a %s queued receipt cannot send its material or write outputs',
  async (change) => {
    const actual = await task(),
      event = calendarEvent()
    queueTriggeredTask(actual.task.id, info(event))
    const key = 'task-trigger-evidence:' + queued(actual.task.id).id,
      record = JSON.parse((db.prepare('SELECT value FROM meta WHERE key=?').get(key) as { value: string }).value)
    if (change === 'missing') db.prepare('DELETE FROM meta WHERE key=?').run(key)
    else {
      if (change === 'value') record.value.events[0].title = 'ALTERED_RECEIPT_SENTINEL'
      if (change === 'proof') record.proof.ids = []
      if (change === 'graph') record.graph.dependencies = []
      if (change === 'claimed') record.claimedRunId = newId()
      db.prepare('UPDATE meta SET value=? WHERE key=?').run(JSON.stringify(record), key)
    }
    const run = await runQueued(actual.task.id)
    expect(fixture.requests).toEqual([])
    expect(run.status).not.toBe('ok')
    expect(run.resultRefs).toEqual([])
  }
)

it('T056 the same queued observation is consumed at most once and canceled unused observations are reclaimed', async () => {
  const actual = await task(),
    event = calendarEvent()
  queueTriggeredTask(actual.task.id, info(event))
  const first = await runQueued(actual.task.id),
    sent = fixture.requests.length,
    before = db.prepare('SELECT * FROM actions').all()
  expect(first.status).toBe('ok')
  await runQueued(actual.task.id)
  expect(fixture.requests).toHaveLength(sent)
  expect(db.prepare('SELECT * FROM actions').all()).toEqual(before)
  const unused = await task()
  // The worker is normally live when the user cancels; a stopped worker's
  // setStatus intentionally ignores shutdown-time writes.
  startJobs()
  queueTriggeredTask(unused.task.id, info(event))
  const key = 'task-trigger-evidence:' + queued(unused.task.id).id
  expect(db.prepare('SELECT value FROM meta WHERE key=?').get(key)).toBeTruthy()
  removeTask(unused.task.id)
  expect(db.prepare('SELECT value FROM meta WHERE key=?').get(key)).toBeUndefined()
  await stopJobsAndWait()
})

it('T056 a copied receipt with the same job and task identifiers in another real vault cannot be reused', async () => {
  const actual = await task(),
    event = calendarEvent()
  queueTriggeredTask(actual.task.id, info(event))
  const original = { directory: fixture.directory, connection: fixture.connection, db: fixture.db },
    directory = mkdtempSync(join(tmpdir(), 'jiwei-task-trigger-other-'))
  mkdirSync(join(directory, 'data'))
  writeFileSync(
    join(directory, 'jiwei-config.json'),
    JSON.stringify({ dataDir: join(directory, 'data'), vaults: [{ id: 'other-vault', name: 'Other', path: join(directory, 'data') }] })
  )
  await db.backup(join(directory, 'data/jiwei.db'))
  const connection = openKnowledgeConnection(join(directory, 'data/jiwei.db'))
  try {
    registerPayloadFunctions(connection)
    Object.assign(fixture, { directory, connection, db: drizzle(connection) })
    expect((await runQueued(actual.task.id)).status).not.toBe('ok')
    expect(fixture.requests).toEqual([])
  } finally {
    Object.assign(fixture, original)
    connection.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

it.each(['deadline', 'mistakes'] as const)('T056 %s trigger identifiers carry their actual derived input ancestry', async (type) => {
  const actual = await task(type === 'deadline' ? { type, days: 3 } : { type, count: 1 })
  let id: string
  if (type === 'deadline') id = saveGoal({ title: 'Actual deadline', targetAt: Date.now() + 86400000 }, parentGraph()).id
  else {
    id = newId()
    db.transaction(() => {
      db.prepare(
        "INSERT INTO mistakes(id,source_kind,question,answer_origin,created_at,updated_at) VALUES(?,'manual','Actual mistake','ai',1,1)"
      ).run(id)
      sealMistakeEvidence(id, { graph: parentGraph() })
    })()
  }
  queueTriggeredTask(actual.task.id, type === 'deadline' ? { type, goalIds: [id] } : { type, mistakeIds: [id] })
  const run = await runQueued(actual.task.id),
    input = captureTaskRunEvidence(run.id)
  expect(run.status, JSON.stringify(run)).toBe('ok')
  expect(input).not.toBeNull()
  expect(graphEvidenceRoots(input!.graph)).toContainEqual({ vaultId, entityType: 'source', entityId: 'parent' })
})

it('T056 an actually observed web trigger supplies its complete bounded text and retains its URL policy in every saved output', async () => {
  fixture.webText = 'ACTUAL_TRIGGER_WEB_TEXT ' + 'A complete observed paragraph. '.repeat(400) + 'WEB_OBSERVATION_TAIL_SENTINEL'
  const url = endpoint.replace('/v1', '/page'),
    actual = await task({ type: 'web', url })
  writeTriggerState(actual.task.id, { webHash: 'old-hash', lastCheck: 1 })
  await checkTasks(Date.now())
  const run = await runQueued(actual.task.id),
    input = captureTaskRunEvidence(run.id)
  expect(run.status, JSON.stringify(run)).toBe('ok')
  expect(JSON.stringify(fixture.requests)).toContain('ACTUAL_TRIGGER_WEB_TEXT')
  expect(JSON.stringify(fixture.requests)).toContain('WEB_OBSERVATION_TAIL_SENTINEL')
  expect(input).not.toBeNull()
  expect(input!.graph.dependencies.some((edge) => edge.parent.type === 'web_metadata' && edge.parent.url === url)).toBe(true)
  setSettings({ browser: { ...getSettings().browser, aiBlockedSites: ['127.0.0.1'] } })
  expect(captureTaskRunEvidence(run.id)).toBeNull()
})

it('T056 a complete trigger that cannot fit the configured model is refused before HTTP without shortening its stored observation', async () => {
  fixture.contextLimit = 4096
  fixture.webText = 'A complete observed paragraph. '.repeat(400) + 'OVER_BUDGET_WEB_TAIL'
  const actual = await task({ type: 'web', url: endpoint.replace('/v1', '/page') })
  writeTriggerState(actual.task.id, { webHash: 'old-hash', lastCheck: 1 })
  await checkTasks(Date.now())
  expect(JSON.parse(queued(actual.task.id).payload).triggerInfo.text).toContain('OVER_BUDGET_WEB_TAIL')
  const run = await runQueued(actual.task.id)
  expect(fixture.requests).toHaveLength(0)
  expect(run.status).toBe('budget')
  expect(run.resultRefs).toEqual([])
})

it('T056 a large actual source-read result is counted before the next task request without replaying the first tool call', async () => {
  // The initial system/tool schemas fit; the actual 30k source result does not.
  fixture.contextLimit = 24576
  fixture.firstCall = { name: 'source_read', input: { sourceId: 'parent', select: { kind: 'all' }, charLimit: 64000 } }
  const text = 'An actual complete stored source paragraph. '.repeat(700) + 'ACTUAL_LARGE_TOOL_TAIL'
  db.prepare("UPDATE source_segments SET text=?,hash=? WHERE id='segment'").run(text, payloadHash(text))
  publishSelectedFixture(db, vaultId, { vaultId, entityType: 'source', entityId: 'parent' }, 'segment', text)
  const actual = await task({ type: 'manual' }, ['source_read'])
  queueTriggeredTask(actual.task.id, { type: 'manual' })
  const run = await runQueued(actual.task.id)
  expect(fixture.requests).toHaveLength(1)
  expect(run.status).toBe('budget')
  expect(run.resultRefs).toEqual([])
})

it('T056 a folder observation whose selected new file disappears before execution cannot send its stale file list', async () => {
  const folder = join(fixture.directory, 'observed-folder')
  mkdirSync(folder)
  writeFileSync(join(folder, 'before.txt'), 'Before')
  const actual = await task({ type: 'folder', path: folder })
  writeFileSync(join(folder, 'PRIVATE_NEW_FILE_SENTINEL.txt'), 'A newly observed file')
  await checkTasks(Date.now() + 6 * 60000)
  unlinkSync(join(folder, 'PRIVATE_NEW_FILE_SENTINEL.txt'))
  const run = await runQueued(actual.task.id)
  expect(fixture.requests).toHaveLength(0)
  expect(run.status).not.toBe('ok')
})

it('T056 a mailbox disabled after its actual EML batch was queued cannot send old mail identifiers to the model', async () => {
  mailAccountFixture()
  const actual = await task({ type: 'mail', accountId: 'account' })
  await checkMailTriggers(Date.now())
  db.prepare("UPDATE mail_accounts SET enabled=0 WHERE id='account'").run()
  const run = await runQueued(actual.task.id)
  expect(fixture.requests).toHaveLength(0)
  expect(run.status).not.toBe('ok')
})

it.each(['folder', 'mail'] as const)(
  'T056 a fresh owned %s observation can produce all selected local outputs without certifying unknown authorship',
  async (type) => {
    const folder = join(fixture.directory, 'fresh-folder')
    mkdirSync(folder)
    writeFileSync(join(folder, 'before.txt'), 'Before')
    if (type === 'mail') mailAccountFixture()
    const actual = await task(type === 'folder' ? { type, path: folder } : { type, accountId: 'account' })
    writeFileSync(join(folder, 'ACTUAL_NEW_FILE_SENTINEL.txt'), 'Actual new file')
    await checkTasks(Date.now() + 6 * 60000)
    const run = await runQueued(actual.task.id)
    expect(run.status, JSON.stringify(run)).toBe('ok')
    expect(run.resultRefs.map((ref) => ref.type).sort()).toEqual(['action', 'briefing', 'inbox', 'proposal'])
    const record = JSON.parse(
      (db.prepare('SELECT value FROM meta WHERE key=?').get('task-trigger-evidence:' + queued(actual.task.id).id) as { value: string })
        .value
    )
    expect(record.graph.completeness).toBe('legacy_unknown')
    expect(record.claimedRunId).toBe(run.id)
    expect(captureTaskRunEvidence(run.id)).toBeNull()
    expect(JSON.stringify(fixture.requests)).toContain(type === 'folder' ? 'ACTUAL_NEW_FILE_SENTINEL.txt' : 'mailIds')
    expect(inbox.get(run.resultRefs.find((ref) => ref.type === 'inbox')!.id)?.text).toBe('ACTUAL_TRIGGER_FINAL_RESULT')
  }
)

it('T056 mail fanout receipt failure rolls back every task job and the source cursor before retrying the same actual EML batch', async () => {
  mailAccountFixture()
  const first = await task({ type: 'mail', accountId: 'account' }),
    second = await task({ type: 'mail', accountId: 'account' }),
    before = db.prepare('SELECT * FROM mail_seen').all()
  db.prepare('CREATE TEMP TABLE receipt_fault(task_id text)').run()
  db.prepare('INSERT INTO receipt_fault VALUES(?)').run(second.task.id)
  db.exec(
    "CREATE TEMP TRIGGER reject_second_mail_receipt BEFORE INSERT ON meta WHEN NEW.key LIKE 'task-trigger-evidence:%' AND json_extract(NEW.value,'$.taskId') IN (SELECT task_id FROM receipt_fault) BEGIN SELECT RAISE(ABORT,'MAIL_FANOUT_RECEIPT_FAULT'); END"
  )
  fixture.events = []
  const now = Date.now()
  await checkMailTriggers(now)
  expect(db.prepare("SELECT * FROM jobs WHERE kind='ai.task'").all()).toEqual([])
  expect(db.prepare("SELECT * FROM meta WHERE key LIKE 'task-trigger-evidence:%'").all()).toEqual([])
  expect(db.prepare('SELECT * FROM mail_seen').all()).toEqual(before)
  expect(fixture.events).not.toContain('jobs:changed')
  db.exec('DROP TRIGGER reject_second_mail_receipt')
  await checkMailTriggers(now + 6 * 60000)
  expect(queued(first.task.id).id).toBeTruthy()
  expect(queued(second.task.id).id).toBeTruthy()
  expect(db.prepare('SELECT last_uid FROM mail_seen').get()).toEqual({ last_uid: 2 })
})
