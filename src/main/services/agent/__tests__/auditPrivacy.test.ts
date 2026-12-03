import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getEventListeners } from 'node:events'
import type { ToolSet } from 'ai'

const fixture = vi.hoisted(() => ({
  dir: '',
  connection: null as Database.Database | null,
  db: null as ReturnType<typeof drizzle> | null,
  beforePublish: null as (() => void) | null
}))
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args),
        sync = handle.sync.bind(handle)
      handle.sync = async () => {
        await sync()
        const action = fixture.beforePublish
        fixture.beforePublish = null
        action?.()
      }
      return handle
    }
  }
})
vi.mock('../../../db', async (original) => ({
  ...(await original<object>()),
  getDb: () => fixture.db,
  getSqlite: () => fixture.connection,
  dataDir: () => join(fixture.dir, 'data'),
  assetsDir: () => join(fixture.dir, 'data/assets')
}))
vi.mock('electron', () => ({
  app: { getPath: () => fixture.dir, getAppPath: () => process.cwd(), getLocale: () => 'en', isPackaged: false, on() {}, once() {} },
  ipcMain: { on() {}, handle() {} },
  BrowserWindow: { getAllWindows: () => [] }
}))
vi.mock('electron-log/main', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
import log from 'electron-log/main'
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { registerPayloadFunctions } from '../../../db/derivedPayloads'
import { newId } from '../../../lib/ids'
import { audit, listAudit, auditCallers, prepareAuditExport, clearAudit, pruneAudit } from '../audit'
import { guardTools } from '../wrap'
import { decide, denyAll, pendingApprovals } from '../approval'
import { SafeAuditEventSchema } from '@shared/ragCore'

let db: Database.Database
const secret = 'PRIVATE_AUDIT_BODY_SENTINEL'
beforeEach(() => {
  fixture.dir = mkdtempSync(join(tmpdir(), 'jiwei-audit-privacy-'))
  mkdirSync(join(fixture.dir, 'data'))
  db = openKnowledgeConnection(join(fixture.dir, 'data/jiwei.db'))
  fixture.connection = db
  fixture.beforePublish = null
  fixture.db = drizzle(db)
  db.loadExtension(getLoadablePath())
  registerPayloadFunctions(db)
  migrate(fixture.db, { migrationsFolder: 'resources/migrations' })
  writeFileSync(join(fixture.dir, 'jiwei-config.json'), JSON.stringify({ dataDir: join(fixture.dir, 'data') }))
  vi.mocked(log.warn).mockClear()
})
afterEach(async () => {
  denyAll()
  await Promise.resolve()
  if (fixture.connection !== db && fixture.connection?.open) fixture.connection.close()
  db.close()
  rmSync(fixture.dir, { recursive: true, force: true })
})

it('T057 the actual audit writer never copies an arbitrary summary, exception or caller label into durable rows', () => {
  audit({ caller: 'mcp:' + secret, tool: 'source_read', level: 'read', summary: secret, detail: secret, status: 'error' })
  expect(JSON.stringify(db.prepare('SELECT * FROM agent_audit').all())).not.toContain(secret)
  const entries = listAudit()
  expect(entries).toHaveLength(1)
  expect(entries[0]).toMatchObject({ tool: 'source_read', status: 'error', payloadState: 'safe' })
})

it('T057 a normal tool without a reader keeps its real result but never audits result prefixes or described titles', async () => {
  const wrapped = guardTools(
    { source_read: { execute: async () => secret } } as unknown as ToolSet,
    { source_read: { level: 'read', describe: () => ({ title: secret, detail: secret }) } },
    { caller: 'assistant', zh: false, label: () => secret }
  )
  expect(await wrapped.source_read.execute!({}, { toolCallId: 'actual-read', messages: [], context: {} })).toBe(secret)
  expect(JSON.stringify(db.prepare('SELECT * FROM agent_audit').all())).not.toContain(secret)
  expect(listAudit()).toHaveLength(1)
})

it.each(['execute', 'describe', 'dynamic', 'check'] as const)(
  'T057 a no-reader tool %s failure cannot escape through audit, logger or its public error cause',
  async (stage) => {
    const fail = () => {
        throw new Error(secret, { cause: new Error(secret + '_CAUSE') })
      },
      wrapped = guardTools(
        { source_read: { execute: stage === 'execute' ? fail : async () => 'Actual result' } } as unknown as ToolSet,
        {
          source_read: {
            level: stage === 'describe' ? 'external' : 'read',
            ...(stage === 'describe' ? { describe: fail } : {}),
            ...(stage === 'dynamic' ? { dynamic: fail } : {}),
            ...(stage === 'check' ? { check: () => secret } : {})
          }
        },
        { caller: 'assistant', zh: false }
      )
    await expect(wrapped.source_read.execute!({}, { toolCallId: stage, messages: [], context: {} })).rejects.toThrow(
      /TOOL_EXECUTION_FAILED|INVALID_TOOL_INPUT/
    )
    expect(JSON.stringify(db.prepare('SELECT * FROM agent_audit').all())).not.toContain(secret)
    expect(JSON.stringify(vi.mocked(log.warn).mock.calls)).not.toContain(secret)
    expect(listAudit()).toHaveLength(1)
  }
)

it.each(['STALE_READ_CURSOR', 'STALE_READ_CURSOR:' + secret])(
  'T048 preserves only an exact safe cursor failure without leaking its exception cause: %s',
  async (message) => {
    const wrapped = guardTools(
      {
        source_read: {
          execute: async () => {
            throw new Error(message, { cause: new Error(secret) })
          }
        }
      } as unknown as ToolSet,
      { source_read: { level: 'read' } },
      { caller: 'assistant', zh: false }
    )
    const expected = message === 'STALE_READ_CURSOR' ? message : 'TOOL_EXECUTION_FAILED'
    let failure: unknown
    try {
      await wrapped.source_read.execute!({}, { toolCallId: 'cursor-error', messages: [], context: {} })
    } catch (error) {
      failure = error
    }
    expect(failure).toBeInstanceOf(Error)
    if (!(failure instanceof Error)) throw new Error('ACTUAL_CURSOR_FAILURE_REQUIRED')
    expect(failure.message).toBe(expected)
    expect(failure.cause).toBeUndefined()
    expect(db.prepare('SELECT tool,status,detail FROM agent_audit').all()).toEqual([
      { tool: 'source_read', status: 'error', detail: expected }
    ])
    expect(listAudit()[0].detail).toBe(expected)
    expect(JSON.stringify(db.prepare('SELECT * FROM agent_audit').all())).not.toContain(secret)
    expect(JSON.stringify(vi.mocked(log.warn).mock.calls)).not.toContain(secret)
  }
)

it('T057 retained legacy text stays byte-for-byte local while public audit reads and caller filters exclude its body', () => {
  const id = newId()
  db.prepare("INSERT INTO agent_audit(id,at,caller,tool,level,summary,status,detail,duration_ms) VALUES(?,1,?,?,'read',?,'ok',?,0)").run(
    id,
    'mcp:' + secret,
    'source_read',
    secret,
    secret
  )
  const before = db.prepare('SELECT * FROM agent_audit').all(),
    changes = db.prepare('SELECT total_changes() n').get(),
    entries = listAudit(),
    callers = auditCallers()
  expect(JSON.stringify(entries)).not.toContain(secret)
  expect(JSON.stringify(callers)).not.toContain(secret)
  expect(entries[0]).toMatchObject({ id, tool: 'source_read', status: 'ok', payloadState: 'legacy', detail: null })
  expect(listAudit({ caller: callers[0] })).toEqual(entries)
  expect(db.prepare('SELECT * FROM agent_audit').all()).toEqual(before)
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(changes)
})

it('T057 current metadata carries its real row owner and preserves unknown timing without inventing a duration', () => {
  audit({ caller: 'assistant', tool: 'source_read', level: 'read', summary: secret, status: 'ok' })
  const entry = listAudit()[0],
    event = SafeAuditEventSchema.parse(entry.safeEvent),
    raw = db.prepare('SELECT * FROM agent_audit').all(),
    changes = db.prepare('SELECT total_changes() n').get()
  expect(entry).toMatchObject({ payloadState: 'safe', summary: 'source_read', durationMs: null, detail: null })
  expect(event).toMatchObject({
    schemaVersion: 1,
    action: 'source_read',
    safeRefs: [entry.id],
    count: 1,
    status: 'complete',
    durationMs: null
  })
  expect(listAudit()).toEqual([entry])
  expect(db.prepare('SELECT * FROM agent_audit').all()).toEqual(raw)
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(changes)
})

it.each(['caller', 'tool', 'detail', 'duration_ms'] as const)('T057 a changed %s cannot borrow the original safe envelope', (field) => {
  audit({
    caller: 'assistant',
    tool: 'source_read',
    level: 'read',
    summary: secret,
    status: 'error',
    detail: 'INVALID_READ_RANGE',
    durationMs: 4
  })
  const id = listAudit()[0].id
  db.prepare(`UPDATE agent_audit SET ${field}=? WHERE id=?`).run(field === 'duration_ms' ? 33 : secret, id)
  const raw = db.prepare('SELECT * FROM agent_audit').all()
  expect(listAudit()[0]).toMatchObject({ payloadState: 'legacy', safeEvent: null, detail: null, durationMs: null })
  expect(JSON.stringify(listAudit())).not.toContain(secret)
  expect(db.prepare('SELECT * FROM agent_audit').all()).toEqual(raw)
})

it('T057 an arbitrary lowercase tool identifier and caller label are opaque identities rather than a syntax-based body exception', () => {
  const identifier = 'private_lowercase_source_credential'
  audit({ caller: 'mcp:' + identifier, tool: identifier, level: 'read', summary: identifier, detail: identifier, status: 'ok' })
  expect(JSON.stringify(db.prepare('SELECT * FROM agent_audit').all())).not.toContain(identifier)
  expect(listAudit()[0].tool).toMatch(/^tool:[a-f0-9]{64}$/)
  expect(listAudit()[0].caller).toMatch(/^mcp:opaque:[a-f0-9]{64}$/)
})

it('T057 existing main-owned MCP operation labels remain useful without admitting a source-bearing suffix', () => {
  for (const tool of ['get_due_reviews', 'get_mastery', 'add_source']) {
    audit({ caller: 'external', tool, level: 'read', summary: secret, status: 'ok' })
    audit({ caller: 'external', tool: tool + ':' + secret, level: 'read', summary: secret, status: 'ok' })
  }
  const entries = listAudit()
  expect(entries.filter((e) => e.tool.startsWith('tool:'))).toHaveLength(3)
  for (const tool of ['get_due_reviews', 'get_mastery', 'add_source'])
    expect(entries.find((e) => e.tool === tool)).toMatchObject({ summary: tool, payloadState: 'safe' })
  expect(JSON.stringify(db.prepare('SELECT * FROM agent_audit').all())).not.toContain(secret)
})

it('T057 private per-vault identities survive an actual SQLite reopen without exposing their key through public reads or export', async () => {
  const entry = { caller: 'mcp:' + secret, tool: secret, level: 'read' as const, summary: secret, status: 'ok' as const }
  audit(entry)
  const first = listAudit()[0],
    key = (db.prepare("SELECT value FROM meta WHERE key='agent.audit.identity.v1'").get() as { value: string }).value
  expect(/^[a-f0-9]{64}$/.test(key)).toBe(true)
  db.close()
  db = openKnowledgeConnection(join(fixture.dir, 'data/jiwei.db'))
  fixture.connection = db
  fixture.db = drizzle(db)
  audit(entry)
  const entries = listAudit(),
    file = join(fixture.dir, 'identities.json')
  expect(entries).toHaveLength(2)
  expect(entries.every((e) => e.caller === first.caller && e.tool === first.tool && e.payloadState === 'safe')).toBe(true)
  expect(listAudit({ caller: first.caller })).toEqual(entries)
  expect(listAudit({ caller: entry.caller })).toEqual(entries)
  await prepareAuditExport().write(file)
  expect(JSON.stringify([entries, auditCallers(), readFileSync(file, 'utf8')]).includes(key)).toBe(false)
})

it('T057 independent actual vaults cannot dictionary-match the same source-derived caller or tool identity', () => {
  const entry = { caller: 'mcp:' + secret, tool: secret, level: 'read' as const, summary: secret, status: 'ok' as const }
  audit(entry)
  const first = listAudit()[0],
    other = openKnowledgeConnection(join(fixture.dir, 'independent.db'))
  try {
    other.loadExtension(getLoadablePath())
    registerPayloadFunctions(other)
    migrate(drizzle(other), { migrationsFolder: 'resources/migrations' })
    fixture.connection = other
    fixture.db = drizzle(other)
    audit(entry)
    const second = listAudit()[0]
    expect(second.caller).toMatch(/^mcp:opaque:[a-f0-9]{64}$/)
    expect(second.tool).toMatch(/^tool:[a-f0-9]{64}$/)
    expect(second.caller).not.toBe(first.caller)
    expect(second.tool).not.toBe(first.tool)
  } finally {
    fixture.connection = db
    fixture.db = drizzle(db)
    other.close()
  }
})

it('T057 a rejected actual audit insert rolls back first-use identity metadata in the same transaction', () => {
  db.exec("CREATE TRIGGER reject_audit_for_test BEFORE INSERT ON agent_audit BEGIN SELECT RAISE(ABORT, 'TEST_AUDIT_REJECTED'); END")
  expect(() => audit({ caller: 'assistant', tool: 'note_read', level: 'read', summary: secret, status: 'ok' })).toThrow()
  expect(db.prepare("SELECT count(*) n FROM meta WHERE key='agent.audit.identity.v1'").get()).toEqual({ n: 0 })
  expect(db.prepare('SELECT count(*) n FROM agent_audit').get()).toEqual({ n: 0 })
  db.exec('DROP TRIGGER reject_audit_for_test')
  audit({ caller: 'assistant', tool: 'note_read', level: 'read', summary: secret, status: 'ok' })
  expect(listAudit()[0]).toMatchObject({ payloadState: 'safe', tool: 'note_read', status: 'ok' })
})

it('T057 source text that resembles an encoded audit identity cannot bypass the raw input boundary', () => {
  const privateHex = 'a'.repeat(64),
    identifier = 'tool:' + privateHex,
    caller = 'mcp:opaque:' + privateHex
  audit({ caller, tool: identifier, level: 'read', summary: secret, status: 'ok' })
  const current = listAudit()[0]
  expect(current.tool).not.toBe(identifier)
  expect(current.caller).not.toBe(caller)
  expect(JSON.stringify(db.prepare('SELECT * FROM agent_audit').all())).not.toContain(privateHex)
  db.prepare("INSERT INTO agent_audit(id,at,caller,tool,level,summary,status,duration_ms) VALUES(?,1,?,?,'read',?,'ok',0)").run(
    newId(),
    caller,
    identifier,
    secret
  )
  expect(JSON.stringify(listAudit())).not.toContain(privateHex)
  expect(JSON.stringify(auditCallers())).not.toContain(privateHex)
})

it.each([true, false])(
  'T057 actual confirmation retains its live description and respects the decision without copying it to audit (allow=%s)',
  async (allow) => {
    let calls = 0
    const wrapped = guardTools(
        {
          action_create: {
            execute: async () => {
              calls++
              return secret
            }
          }
        } as unknown as ToolSet,
        { action_create: { level: 'write', confirm: true, describe: () => ({ title: secret, detail: secret }) } },
        { caller: 'assistant', zh: false }
      ),
      result = wrapped.action_create.execute!({}, { toolCallId: 'approval', messages: [], context: {} })
    await vi.waitFor(() => expect(pendingApprovals()).toHaveLength(1))
    expect(pendingApprovals()[0].title).toBe(secret)
    expect(calls).toBe(0)
    expect(decide(pendingApprovals()[0].id, allow)).toBe(true)
    const output = await result
    expect(calls).toBe(allow ? 1 : 0)
    if (allow) expect(output).toBe(secret)
    else expect(output).not.toContain(secret)
    expect(JSON.stringify(db.prepare('SELECT * FROM agent_audit').all())).not.toContain(secret)
    expect(listAudit()[0].status).toBe(allow ? 'ok' : 'denied')
  }
)

it.each(['run', 'invocation'] as const)(
  'T057 cancelling the actual %s signal closes confirmation without a late effect or retained private description',
  async (cancel) => {
    const run = new AbortController(),
      invocation = new AbortController(),
      states: string[] = []
    let calls = 0
    const wrapped = guardTools(
        {
          action_create: {
            execute: async () => {
              calls++
              return 'ACTUAL_TOOL_COMPLETED'
            }
          }
        } as unknown as ToolSet,
        { action_create: { level: 'write', confirm: true, describe: () => ({ title: secret, detail: secret }) } },
        {
          caller: 'assistant',
          zh: false,
          signal: run.signal,
          onApproval: (_id, approval) => {
            states.push(approval.state)
          }
        }
      ),
      result = wrapped.action_create.execute!(
        {},
        { toolCallId: 'cancel-confirmation', messages: [], context: {}, abortSignal: invocation.signal }
      )
    await vi.waitFor(() => expect(pendingApprovals()).toHaveLength(1))
    const id = pendingApprovals()[0].id
    expect(pendingApprovals()[0].title).toBe(secret)
    if (cancel === 'run') run.abort(new Error(secret))
    else invocation.abort(new Error(secret))
    await vi.waitFor(() => expect(pendingApprovals()).toHaveLength(0), { timeout: 500 })
    expect(await result).toContain('declined')
    expect(calls).toBe(0)
    expect(decide(id, true)).toBe(false)
    expect(states).toEqual(['pending', 'denied'])
    expect(listAudit()[0]).toMatchObject({ status: 'denied', detail: 'APPROVAL_DENIED', payloadState: 'safe' })
    expect(JSON.stringify(db.prepare('SELECT * FROM agent_audit').all())).not.toContain(secret)
    expect(JSON.stringify(vi.mocked(log.warn).mock.calls)).not.toContain(secret)
    expect(getEventListeners(run.signal, 'abort')).toHaveLength(0)
    expect(getEventListeners(invocation.signal, 'abort')).toHaveLength(0)
    if (cancel === 'invocation') {
      expect(run.signal.aborted).toBe(false)
      const next = wrapped.action_create.execute!(
        {},
        { toolCallId: 'next-confirmation', messages: [], context: {}, abortSignal: new AbortController().signal }
      )
      await vi.waitFor(() => expect(pendingApprovals()).toHaveLength(1))
      expect(decide(pendingApprovals()[0].id, true)).toBe(true)
      expect(await next).toBe('ACTUAL_TOOL_COMPLETED')
      expect(calls).toBe(1)
      expect(
        listAudit()
          .map((entry) => entry.status)
          .sort()
      ).toEqual(['denied', 'ok'])
      expect(getEventListeners(run.signal, 'abort')).toHaveLength(0)
    }
  }
)

it('T057 a no-reader operation cannot return a late body or audit into another actual SQLite owner', async () => {
  let release!: () => void
  const gate = new Promise<void>((done) => {
      release = done
    }),
    wrapped = guardTools(
      {
        source_read: {
          execute: async () => {
            await gate
            return secret
          }
        }
      } as unknown as ToolSet,
      { source_read: { level: 'read' } },
      { caller: 'assistant', zh: false }
    ),
    result = wrapped.source_read.execute!({}, { toolCallId: 'owner', messages: [], context: {} }),
    other = openKnowledgeConnection(join(fixture.dir, 'other.db'))
  other.loadExtension(getLoadablePath())
  registerPayloadFunctions(other)
  migrate(drizzle(other), { migrationsFolder: 'resources/migrations' })
  fixture.connection = other
  fixture.db = drizzle(other)
  release()
  await expect(result).rejects.toThrow('TOOL_EXECUTION_FAILED')
  expect(db.prepare('SELECT count(*) n FROM agent_audit').get()).toEqual({ n: 0 })
  expect(other.prepare('SELECT count(*) n FROM agent_audit').get()).toEqual({ n: 0 })
})

it('T057 filtered legacy callers are projected before the actual page limit', () => {
  audit({ caller: 'job', tool: 'source_read', level: 'read', summary: secret, status: 'ok' })
  for (let i = 0; i < 205; i++) audit({ caller: 'mcp:' + secret, tool: 'source_read', level: 'read', summary: secret, status: 'ok' })
  expect(listAudit({ caller: 'job', limit: 1 })).toHaveLength(1)
  expect(listAudit({ caller: 'job', limit: 1 })[0].caller).toBe('job')
})

it('T057 safe and legacy metadata export through the real filesystem without rewriting retained legacy bytes', async () => {
  const legacyId = newId()
  db.prepare(
    "INSERT INTO agent_audit(id,at,caller,tool,level,summary,status,detail,duration_ms) VALUES(?,1,'app','source_read','read',?,'ok',?,0)"
  ).run(legacyId, secret, secret)
  audit({ caller: 'assistant', tool: 'note_read', level: 'read', summary: secret, status: 'ok', durationMs: 0 })
  const raw = db.prepare('SELECT * FROM agent_audit').all(),
    file = join(fixture.dir, 'review.json')
  expect(await prepareAuditExport().write(file)).toBe(file)
  const exported = readFileSync(file, 'utf8')
  expect(exported).not.toContain(secret)
  expect(JSON.parse(exported)).toEqual(listAudit({ limit: 100000 }))
  expect(db.prepare('SELECT * FROM agent_audit').all()).toEqual(raw)
  expect(readdirSync(fixture.dir).filter((name) => name.endsWith('.tmp'))).toEqual([])
})

it.each(['row', 'clear', 'vault'] as const)(
  'T057 a %s change during actual export sync leaves the old destination intact and removes its owned temporary file',
  async (change) => {
    audit({ caller: 'assistant', tool: 'source_read', level: 'read', summary: secret, status: 'ok' })
    const prepared = prepareAuditExport(),
      file = join(fixture.dir, 'existing.json')
    writeFileSync(file, 'KEEP_EXISTING_FILE')
    fixture.beforePublish = () => {
      if (change === 'row') db.prepare('UPDATE agent_audit SET detail=?').run(secret)
      else if (change === 'clear') clearAudit()
      else {
        fixture.connection = openKnowledgeConnection(join(fixture.dir, 'different.db'))
        fixture.db = drizzle(fixture.connection)
      }
    }
    await expect(prepared.write(file)).rejects.toThrow(change === 'vault' ? 'AUDIT_EXPORT_OWNER_CHANGED' : 'AUDIT_EXPORT_CHANGED')
    expect(readFileSync(file, 'utf8')).toBe('KEEP_EXISTING_FILE')
    expect(readdirSync(fixture.dir).filter((name) => name.endsWith('.tmp'))).toEqual([])
  }
)

it('T057 an export prepared before a dialog cannot silently switch to a later database', async () => {
  audit({ caller: 'assistant', tool: 'source_read', level: 'read', summary: secret, status: 'ok' })
  const prepared = prepareAuditExport(),
    file = join(fixture.dir, 'wrong-vault.json')
  fixture.connection = openKnowledgeConnection(join(fixture.dir, 'different.db'))
  fixture.db = drizzle(fixture.connection)
  await expect(prepared.write(file)).rejects.toThrow('AUDIT_EXPORT_OWNER_CHANGED')
  expect(readdirSync(fixture.dir)).not.toContain('wrong-vault.json')
})

it('T057 explicit clearing and existing retention remove the same owned operation envelope without a second retained payload copy', () => {
  audit({ caller: 'assistant', tool: 'source_read', level: 'read', summary: secret, status: 'ok' })
  db.prepare('UPDATE agent_audit SET at=1').run()
  pruneAudit()
  expect(db.prepare('SELECT * FROM agent_audit').all()).toEqual([])
  audit({ caller: 'assistant', tool: 'source_read', level: 'read', summary: secret, status: 'ok' })
  clearAudit()
  expect(listAudit()).toEqual([])
  expect(db.prepare('SELECT count(*) n FROM safe_audit_payloads WHERE agent_audit_id IS NOT NULL').get()).toEqual({ n: 0 })
})
