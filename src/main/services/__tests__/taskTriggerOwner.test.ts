import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Trigger } from '@shared/tasks'
import type { EvidenceDependencyGraph } from '@shared/ragCore'

const fixture = vi.hoisted(() => ({
  directory: '',
  connection: null as Database.Database | null,
  db: null as ReturnType<typeof drizzle> | null,
  beforeRead: null as ((directory: string) => void) | null,
  beforeWeb: null as (() => void) | null,
  redirect: false,
  requests: [] as string[],
  events: [] as string[],
  protocolPhase: null as ((phase: string) => void) | null,
  protocolCalls: [] as string[]
}))
vi.mock('../../db', async (original) => ({
  ...(await original<object>()),
  getDb: () => fixture.db,
  getSqlite: () => fixture.connection,
  dataDir: () => join(fixture.directory, 'data'),
  assetsDir: () => join(fixture.directory, 'data/assets'),
  onDatabaseClosing: () => () => {}
}))
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return {
    ...actual,
    readdir: async (...args: Parameters<typeof actual.readdir>) => {
      const result = await actual.readdir(...args)
      fixture.beforeRead?.(String(args[0]))
      return result
    }
  }
})
vi.mock('electron', async () => {
  const { requestFromFetch } = await import('../../lib/__tests__/electronRequestFixture'),
    transport = (url: string, options: RequestInit) => {
      const local = new URL(url)
      local.hostname = '127.0.0.1'
      return fetch(local, options)
    }
  return {
    app: {
      getPath: () => fixture.directory,
      getAppPath: () => process.cwd(),
      getLocale: () => 'en',
      getVersion: () => 'fixture',
      isPackaged: false,
      on() {},
      once() {}
    },
    net: { fetch: transport, request: requestFromFetch(transport) },
    safeStorage: { decryptString: () => JSON.stringify('controlled-protocol-test-secret') },
    nativeTheme: {},
    BrowserWindow: { getAllWindows: () => [] },
    ipcMain: { on() {}, handle() {} }
  }
})
// A controlled protocol client exercises the actual non-fixture withReader
// branches and MIME body decoder. It is not real-provider IMAP acceptance.
vi.mock('imapflow', () => ({
  ImapFlow: class {
    mailbox = { uidValidity: 'protocol-1', uidNext: 3 }
    on() {}
    phase(name: string) {
      fixture.protocolCalls.push(name)
      fixture.protocolPhase?.(name)
    }
    async connect() {
      this.phase('connect')
    }
    async getMailboxLock() {
      this.phase('lock')
      return {
        release: () => {
          fixture.protocolCalls.push('release')
        }
      }
    }
    async search() {
      this.phase('search')
      return [2]
    }
    async fetchOne(uid: number, options: { bodyParts?: unknown }) {
      this.phase(options.bodyParts ? 'body' : 'envelope')
      return options.bodyParts
        ? { bodyParts: new Map([['text', Buffer.from('Actual controlled MIME body')]]) }
        : {
            uid,
            flags: new Set(),
            envelope: { subject: 'Actual controlled IMAP message', date: new Date(), from: [{ address: 'teacher@example.test' }] },
            bodyStructure: { type: 'text/plain', encoding: '8bit' }
          }
    }
    async logout() {
      this.phase('logout')
    }
    close() {
      fixture.protocolCalls.push('close')
    }
  }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../events', async (original) => ({
  ...(await original<object>()),
  emit: (name: string) => {
    fixture.events.push(name)
  }
}))

import { openKnowledgeConnection } from '../../db/knowledgeConnection'
import { registerPayloadFunctions } from '../../db/derivedPayloads'
import { closeProfileDb } from '../../db/profile'
import { newId } from '../../lib/ids'
import { checkTasks, initializeTrigger, triggerState, writeTriggerState } from '../tasks/scheduler'
import { checkMailTriggers } from '../mail/scheduler'
import { pollMail, readMail, listMail } from '../mail/imap'
import { mailTools } from '../mail/tools'
import { testAccount } from '../mail/accounts'
import { getSettings, setSettings } from '../settings'
import { stopJobsAndWait } from '../jobs'

let db: Database.Database, server: Server, url: string, folder: string, mailDirectory: string
const priorEnv = new Map<string, string | undefined>()
function openOwner(directory: string, vaultId: string) {
  mkdirSync(join(directory, 'data'), { recursive: true })
  writeFileSync(
    join(directory, 'jiwei-config.json'),
    JSON.stringify({
      dataDir: join(directory, 'data'),
      vaults: [{ id: vaultId, name: 'Owned task fixture', path: join(directory, 'data') }]
    })
  )
  const connection = openKnowledgeConnection(join(directory, 'data/jiwei.db')),
    orm = drizzle(connection)
  connection.loadExtension(getLoadablePath())
  registerPayloadFunctions(connection)
  migrate(orm, { migrationsFolder: 'resources/migrations' })
  return { directory, connection, db: orm }
}
function task(connection: Database.Database, trigger: Trigger, state: unknown = {}) {
  connection
    .prepare('INSERT INTO ai_tasks(id,name,instruction,trigger,tools,outputs,enabled,created_at,updated_at) VALUES(?,?,?,?,?,?,1,1,1)')
    .run('task', 'Actual trigger task', 'Use the current observed input.', JSON.stringify(trigger), '[]', '{"inbox":true}')
  connection.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run('task.trigger:task', JSON.stringify(state))
}
function account(connection: Database.Database, label = 'ORIGINAL_MAIL_ERROR') {
  connection
    .prepare(
      "INSERT INTO mail_accounts(id,name,preset,host,port,tls,username,secret_enc,enabled,last_error,created_at,updated_at) VALUES('account','Actual mail','custom','imap.example.test',993,1,'user@example.test',?,1,?,1,1)"
    )
    .run(Buffer.from('controlled-fixture-ciphertext'), label)
  connection.prepare("INSERT INTO mail_seen(account_id,mailbox,uid_validity,last_uid) VALUES('account','INBOX','fixture-1',1)").run()
}
function switchOwner(trigger: Trigger, withMail = false) {
  const prior = { directory: fixture.directory, connection: fixture.connection, db: fixture.db },
    next = openOwner(join(fixture.directory, 'second-owner'), 'task-poll-second')
  task(next.connection, trigger)
  if (withMail) account(next.connection, 'SECOND_OWNER_MAIL_ERROR')
  Object.assign(fixture, next)
  return {
    connection: next.connection,
    restore() {
      Object.assign(fixture, prior)
      next.connection.close()
    }
  }
}
const state = (connection = db) => connection.prepare("SELECT value FROM meta WHERE key='task.trigger:task'").get(),
  jobs = (connection = db) => connection.prepare("SELECT payload FROM jobs WHERE kind='ai.task'").all(),
  mailState = (connection = db) => ({
    account: connection.prepare("SELECT username,enabled,last_error FROM mail_accounts WHERE id='account'").get(),
    cursor: connection.prepare("SELECT * FROM mail_seen WHERE account_id='account'").all(),
    clock: connection.prepare("SELECT value FROM meta WHERE key='mail.poll:account'").get()
  })

beforeEach(async () => {
  const directory = mkdtempSync(join(tmpdir(), 'jiwei-task-trigger-owner-')),
    opened = openOwner(directory, 'task-poll-fixture')
  Object.assign(fixture, opened)
  db = opened.connection
  fixture.beforeRead = null
  fixture.beforeWeb = null
  fixture.redirect = false
  fixture.requests = []
  fixture.events = []
  fixture.protocolPhase = null
  fixture.protocolCalls = []
  folder = join(directory, 'observed-folder')
  mailDirectory = join(directory, 'mail-fixture')
  mkdirSync(folder)
  mkdirSync(mailDirectory)
  writeFileSync(join(folder, 'before.txt'), 'Before')
  writeFileSync(join(folder, 'new.txt'), 'New')
  for (const name of ['1-lesson.eml', '2-injection.eml']) copyFileSync(join('e2e/fixtures/mail', name), join(mailDirectory, name))
  for (const [name, value] of [
    ['JIWEI_TEST_MAIL', 'fixture'],
    ['JIWEI_TEST_MAIL_DIR', mailDirectory]
  ]) {
    priorEnv.set(name, process.env[name])
    process.env[name] = value
  }
  await stopJobsAndWait()
  server = createServer((request, response) => {
    fixture.requests.push(request.url!)
    fixture.beforeWeb?.()
    if (fixture.redirect && request.url === '/page') response.writeHead(302, { Location: url.replace('/page', '/redirected') }).end()
    else
      response
        .setHeader('content-type', 'text/html')
        .end(
          '<html><head><title>OLD_WEB_OBSERVATION_SENTINEL</title></head><body><article><p>Actual HTTP task observation text.</p></article></body></html>'
        )
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  url = `http://owner-${newId()}.example.test:${(server.address() as { port: number }).port}/page`
})
afterEach(async () => {
  await stopJobsAndWait()
  await new Promise<void>((done) => {
    server.close(() => done())
    server.closeAllConnections()
  })
  closeProfileDb()
  db.close()
  rmSync(fixture.directory, { recursive: true, force: true })
  for (const [name, value] of priorEnv) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  priorEnv.clear()
})

it.each(['vault', 'trigger', 'disabled', 'paused', 'delete'] as const)(
  'T056 a late %s change cannot queue or consume the previous web trigger observation',
  async (change) => {
    const trigger: Trigger = { type: 'web', url }
    task(db, trigger, { webHash: 'old-hash', lastCheck: 1 })
    const before = state()
    let other: ReturnType<typeof switchOwner> | undefined
    fixture.beforeWeb = () => {
      fixture.beforeWeb = null
      if (change === 'vault') other = switchOwner(trigger)
      else if (change === 'trigger')
        db.prepare("UPDATE ai_tasks SET trigger=? WHERE id='task'").run(JSON.stringify({ type: 'web', url: url + '?changed=1' }))
      else if (change === 'disabled') db.prepare("UPDATE ai_tasks SET enabled=0 WHERE id='task'").run()
      else if (change === 'delete') db.prepare("UPDATE ai_tasks SET deleted_at=1 WHERE id='task'").run()
      else setSettings({ tasks: { ...getSettings().tasks, paused: true } })
    }
    try {
      await checkTasks(7 * 3600000)
      expect(jobs()).toEqual([])
      expect(state()).toEqual(before)
      if (other) {
        expect(jobs(other.connection)).toEqual([])
        expect(state(other.connection)).toEqual({ value: '{}' })
      }
    } finally {
      other?.restore()
    }
  }
)

it('T056 an obsolete web trigger cannot follow a redirect after its trigger configuration changes', async () => {
  task(db, { type: 'web', url }, { webHash: 'old-hash', lastCheck: 1 })
  fixture.redirect = true
  fixture.beforeWeb = () => {
    fixture.beforeWeb = null
    db.prepare("UPDATE ai_tasks SET trigger=? WHERE id='task'").run(JSON.stringify({ type: 'web', url: url + '?new=1' }))
  }
  await checkTasks(7 * 3600000)
  expect(fixture.requests).toEqual(['/page'])
  expect(jobs()).toEqual([])
  expect(triggerState('task')).toEqual({ webHash: 'old-hash', lastCheck: 1 })
})

it.each(['vault', 'trigger', 'paused'] as const)(
  'T056 a late %s change retains the original folder batch and does not consume it in another task owner',
  async (change) => {
    const trigger: Trigger = { type: 'folder', path: folder }
    task(db, trigger, { files: ['before.txt'], lastCheck: 1 })
    const before = state()
    let other: ReturnType<typeof switchOwner> | undefined
    fixture.beforeRead = (directory) => {
      if (directory !== folder) return
      fixture.beforeRead = null
      if (change === 'vault') other = switchOwner(trigger)
      else if (change === 'trigger')
        db.prepare("UPDATE ai_tasks SET trigger=? WHERE id='task'").run(JSON.stringify({ type: 'folder', path: folder + '-changed' }))
      else setSettings({ tasks: { ...getSettings().tasks, paused: true } })
    }
    try {
      await checkTasks(600000)
      expect(jobs()).toEqual([])
      expect(state()).toEqual(before)
      if (other) {
        expect(jobs(other.connection)).toEqual([])
        expect(state(other.connection)).toEqual({ value: '{}' })
      }
    } finally {
      other?.restore()
    }
  }
)

it('T056 late folder initialization cannot write the previous baseline into a second vault with the same task id', async () => {
  const trigger: Trigger = { type: 'folder', path: folder }
  task(db, trigger)
  let other: ReturnType<typeof switchOwner> | undefined
  fixture.beforeRead = (directory) => {
    if (directory === folder) {
      fixture.beforeRead = null
      other = switchOwner(trigger)
    }
  }
  try {
    await expect(initializeTrigger('task', trigger)).rejects.toThrow()
    expect(state()).toEqual({ value: '{}' })
    expect(state(other!.connection)).toEqual({ value: '{}' })
  } finally {
    other?.restore()
  }
})

it.each(['vault', 'account'] as const)(
  'T056 %s changes during an actual EML read refuse old mail and keep account errors and poll cursors with their owner',
  async (change) => {
    const trigger: Trigger = { type: 'mail', accountId: 'account' }
    account(db)
    task(db, trigger)
    const before = mailState()
    let other: ReturnType<typeof switchOwner> | undefined
    fixture.beforeRead = (directory) => {
      if (directory !== mailDirectory) return
      fixture.beforeRead = null
      if (change === 'vault') other = switchOwner(trigger, true)
      else db.prepare("UPDATE mail_accounts SET username='changed@example.test' WHERE id='account'").run()
    }
    try {
      await checkMailTriggers(600000)
      expect(jobs()).toEqual([])
      expect(mailState().cursor).toEqual(before.cursor)
      expect(mailState().clock).toBeUndefined()
      expect((mailState().account as { last_error: string }).last_error).toBe('ORIGINAL_MAIL_ERROR')
      if (other) {
        expect(jobs(other.connection)).toEqual([])
        expect(mailState(other.connection)).toMatchObject({ account: { last_error: 'SECOND_OWNER_MAIL_ERROR' }, cursor: [{ last_uid: 1 }] })
        expect(mailState(other.connection).clock).toBeUndefined()
      }
    } finally {
      other?.restore()
    }
  }
)

it('T056 a same-id vault switch during direct mail reading cannot return text from the old account', async () => {
  account(db)
  let other: ReturnType<typeof switchOwner> | undefined
  fixture.beforeRead = (directory) => {
    if (directory === mailDirectory) {
      fixture.beforeRead = null
      other = switchOwner({ type: 'mail', accountId: 'account' }, true)
    }
  }
  try {
    await expect(readMail('account:fixture-1:2')).rejects.toThrow()
  } finally {
    other?.restore()
  }
})

it('T056 a multi-account real EML list rechecks earlier owners after reading the later account and leaves an independent account usable', async () => {
  account(db)
  db.prepare(
    "INSERT INTO mail_accounts(id,name,preset,host,port,tls,username,secret_enc,enabled,created_at,updated_at) VALUES('account-b','Independent mail','custom','imap.example.test',993,1,'independent@example.test',?,1,1,1)"
  ).run(Buffer.from('independent-controlled-ciphertext'))
  let reads = 0
  fixture.beforeRead = (directory) => {
    if (directory === mailDirectory && ++reads === 2) {
      fixture.beforeRead = null
      db.prepare("UPDATE mail_accounts SET enabled=0 WHERE id='account'").run()
    }
  }
  await expect(listMail({ limit: 30 })).rejects.toThrow()
  expect(reads).toBe(2)
  let owner: { assertCurrent(): void } | undefined
  const independent = await listMail({ accountId: 'account-b' }, undefined, (input) => {
    owner = input
  })
  expect(independent.length).toBeGreaterThan(0)
  expect(independent.every((mail) => mail.accountId === 'account-b')).toBe(true)
  db.prepare("UPDATE mail_accounts SET username='changed-without-affecting-b@example.test' WHERE id='account'").run()
  expect(() => owner!.assertCurrent()).not.toThrow()
})

it('T056 the account connection test cannot report success or change errors after an actual fixture read switches owners', async () => {
  account(db)
  let other: ReturnType<typeof switchOwner> | undefined
  fixture.beforeRead = (directory) => {
    if (directory === mailDirectory) {
      fixture.beforeRead = null
      other = switchOwner({ type: 'mail', accountId: 'account' }, true)
    }
  }
  try {
    expect(await testAccount('account')).toMatchObject({ ok: false })
    expect((mailState().account as { last_error: string }).last_error).toBe('ORIGINAL_MAIL_ERROR')
    expect((mailState(other!.connection).account as { last_error: string }).last_error).toBe('SECOND_OWNER_MAIL_ERROR')
  } finally {
    other?.restore()
  }
})

it.each(['connect', 'lock', 'search', 'body', 'logout'] as const)(
  'T056 a controlled IMAP %s boundary cannot return old mail or write errors after account configuration changes',
  async (phase) => {
    account(db)
    process.env.JIWEI_TEST_MAIL = 'protocol-client'
    fixture.protocolPhase = (current) => {
      if (current !== phase) return
      fixture.protocolPhase = null
      db.prepare("UPDATE mail_accounts SET username='changed-with-same-timestamp@example.test' WHERE id='account'").run()
    }
    await expect(pollMail('account', 'protocol-1', 1)).rejects.toThrow()
    expect((mailState().account as { last_error: string }).last_error).toBe('ORIGINAL_MAIL_ERROR')
    expect(fixture.protocolCalls).toContain('logout')
    if (phase === 'connect' || phase === 'lock') expect(fixture.protocolCalls).not.toContain('search')
    if (phase === 'search') expect(fixture.protocolCalls).not.toContain('envelope')
    if (phase === 'body' || phase === 'logout') expect(fixture.protocolCalls).toContain('body')
  }
)

it.each(['mail_read', 'mail_list'])(
  'T056 %s preserves an unknown live input owner even when the actual protocol body read rejects',
  async (name) => {
    account(db)
    process.env.JIWEI_TEST_MAIL = 'protocol-client'
    fixture.protocolPhase = (phase) => {
      if (phase === 'body') throw new Error('UNTRUSTED_PROTOCOL_ERROR_SENTINEL')
    }
    let captured: { graph: EvidenceDependencyGraph; assertCurrent(): void } | undefined
    const tools = mailTools(false, (input) => {
      captured = input
    }).tools
    await expect(
      Promise.resolve(
        tools[name].execute!(name === 'mail_read' ? { id: 'account:protocol-1:2' } : { accountId: 'account' }, {
          toolCallId: 'actual-error-input',
          messages: [],
          context: {}
        })
      )
    ).rejects.toThrow('UNTRUSTED_PROTOCOL_ERROR_SENTINEL')
    expect(fixture.protocolCalls).toContain('body')
    expect(captured?.graph.completeness).toBe('legacy_unknown')
    expect(() => captured!.assertCurrent()).not.toThrow()
    db.prepare("UPDATE mail_accounts SET enabled=0 WHERE id='account'").run()
    expect(() => captured!.assertCurrent()).toThrow('configuration or permissions changed')
  }
)

it('T056 the controlled IMAP reader still decodes the selected MIME body with unchanged account settings', async () => {
  account(db)
  process.env.JIWEI_TEST_MAIL = 'protocol-client'
  const result = await readMail('account:protocol-1:2')
  expect(result.text).toBe('Actual controlled MIME body')
  expect(result.subject).toBe('Actual controlled IMAP message')
  expect(fixture.protocolCalls).toEqual(['connect', 'lock', 'envelope', 'body', 'release', 'logout'])
})

it.each(['trigger', 'paused'] as const)(
  'T056 a %s change during a mailbox poll retains its unconsumed batch for a later valid poll',
  async (change) => {
    account(db)
    task(db, { type: 'mail', accountId: 'account' })
    fixture.beforeRead = (directory) => {
      if (directory !== mailDirectory) return
      fixture.beforeRead = null
      if (change === 'trigger')
        db.prepare("UPDATE ai_tasks SET trigger=? WHERE id='task'").run(
          JSON.stringify({ type: 'mail', accountId: 'account', subjectContains: 'lesson' })
        )
      else setSettings({ tasks: { ...getSettings().tasks, paused: true } })
    }
    await checkMailTriggers(600000)
    expect(jobs()).toEqual([])
    expect(mailState().cursor).toMatchObject([{ last_uid: 1 }])
    expect(mailState().clock).toBeUndefined()
    setSettings({ tasks: { ...getSettings().tasks, paused: false } })
    await checkMailTriggers(660000)
    expect(jobs()).toHaveLength(1)
    expect(mailState()).toMatchObject({ cursor: [{ last_uid: 2 }], clock: { value: '660000' } })
  }
)

it('T056 an ordinary mail read failure still records its error and retry interval in the same owner without consuming the batch', async () => {
  account(db)
  task(db, { type: 'mail', accountId: 'account' })
  fixture.beforeRead = (directory) => {
    if (directory === mailDirectory) {
      fixture.beforeRead = null
      throw new Error('PRIVATE_MAIL_READER_FAILURE')
    }
  }
  await checkMailTriggers(600000)
  expect(jobs()).toEqual([])
  const current = mailState()
  expect(current).toMatchObject({ cursor: [{ last_uid: 1 }], clock: { value: '600000' } })
  expect((current.account as { last_error: string }).last_error).toMatch(/Connection failed|连接失败/)
  expect(JSON.stringify(current)).not.toContain('PRIVATE_MAIL_READER_FAILURE')
})

it('T056 a task added during a mailbox poll retains the batch and the next valid poll fans out to both current tasks', async () => {
  account(db)
  task(db, { type: 'mail', accountId: 'account' })
  fixture.beforeRead = (directory) => {
    if (directory !== mailDirectory) return
    fixture.beforeRead = null
    db.prepare(
      "INSERT INTO ai_tasks(id,name,instruction,trigger,tools,outputs,enabled,created_at,updated_at) SELECT 'second-task','Second subscriber',instruction,trigger,tools,outputs,enabled,2,2 FROM ai_tasks WHERE id='task'"
    ).run()
  }
  await checkMailTriggers(600000)
  expect(jobs()).toEqual([])
  expect(mailState()).toMatchObject({ cursor: [{ last_uid: 1 }] })
  expect(mailState().clock).toBeUndefined()
  await checkMailTriggers(660000)
  const payloads = (jobs() as { payload: string }[]).map((job) => JSON.parse(job.payload))
  expect(payloads.map((payload) => payload.taskId).sort()).toEqual(['second-task', 'task'])
  for (const payload of payloads)
    expect(payload.triggerInfo).toEqual({ type: 'mail', accountId: 'account', mailIds: ['account:fixture-1:2'] })
  expect(mailState()).toMatchObject({ cursor: [{ last_uid: 2 }], clock: { value: '660000' } })
})

it('T056 valid web, folder and actual mailbox batches still queue once and advance only their own cursors', async () => {
  task(db, { type: 'web', url }, { webHash: 'old-hash', lastCheck: 1 })
  await checkTasks(7 * 3600000)
  expect(jobs()).toHaveLength(1)
  expect(JSON.stringify(jobs())).toContain('OLD_WEB_OBSERVATION_SENTINEL')
  db.prepare("DELETE FROM jobs WHERE kind='ai.task'").run()
  db.prepare("UPDATE ai_tasks SET trigger=? WHERE id='task'").run(JSON.stringify({ type: 'folder', path: folder }))
  writeTriggerState('task', { files: ['before.txt'], lastCheck: 1 })
  await checkTasks(600000)
  expect(jobs()).toHaveLength(1)
  expect(JSON.stringify(jobs())).toContain('new.txt')
  expect(triggerState('task').files).toEqual(['before.txt', 'new.txt'])
  db.prepare("DELETE FROM jobs WHERE kind='ai.task'").run()
  db.prepare("UPDATE ai_tasks SET trigger=? WHERE id='task'").run(JSON.stringify({ type: 'mail', accountId: 'account' }))
  account(db)
  await checkMailTriggers(600000)
  expect(jobs()).toHaveLength(1)
  expect(JSON.stringify(jobs())).toContain('account:fixture-1:2')
  expect(mailState()).toMatchObject({ cursor: [{ last_uid: 2 }], clock: { value: '600000' }, account: { last_error: null } })
  expect((await pollMail('account', 'fixture-1', 2)).mails).toEqual([])
})
