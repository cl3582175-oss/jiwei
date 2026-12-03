import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const f = vi.hoisted(() => ({
  dir: '',
  sql: null as Database.Database | null,
  db: null as ReturnType<typeof drizzle> | null,
  close: new Set<(connection: Database.Database) => void>(),
  entered: false,
  release: null as (() => void) | null,
  prompt: '',
  system: '',
  hook: null as (() => void) | null,
  fail: false,
  pause: false,
  signal: null as AbortSignal | null
}))
vi.mock('electron', () => ({
  app: { getPath: () => f.dir, getAppPath: () => process.cwd(), getLocale: () => 'en', isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../../events', () => ({ emit() {}, onMainEvent: () => () => {} }))
vi.mock('../../../db', async (original) => ({
  ...(await original<object>()),
  getDb: () => f.db,
  getSqlite: () => f.sql,
  onDatabaseClosing: (listener: (connection: Database.Database) => void) => {
    f.close.add(listener)
    return () => f.close.delete(listener)
  }
}))
// Controlled generation transport only; actual owner, store, access, retrieval,
// draft writes, cancellation and source policy all run against disposable SQLite.
vi.mock('../structured', () => ({
  quickModel: (_provider: string, model: string) => model,
  structured: async (opts: {
    system: string
    prompt: string
    guard: () => void
    signal: AbortSignal
    schema: { parse: (value: unknown) => unknown }
  }) => {
    opts.guard()
    f.signal = opts.signal
    f.prompt = opts.prompt
    f.system = opts.system
    f.entered = true
    f.hook?.()
    if (f.pause)
      await new Promise<void>((resolve) => {
        f.release = resolve
      })
    opts.guard()
    if (f.fail) throw new Error('CONTROLLED_GENERATION_FAILURE')
    return opts.schema.parse({
      restated: 'Fixture question',
      options: [
        { id: 'O1', title: 'A', summary: 'A' },
        { id: 'O2', title: 'B', summary: 'B' }
      ],
      criteria: [
        { name: 'cost', weight: 1 },
        { name: 'benefit', weight: 1 }
      ],
      scores: [],
      evidence: [],
      assumptions: [],
      premortem: [],
      secondOrder: [],
      counter: '',
      risks: [],
      recommendation: { option: 'O1', why: 'fixture' },
      confidence: 3,
      unknowns: []
    })
  }
}))
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { publishSelectedFixture } from './selectedRetrievalFixture'
import { ask, regenerate, cancelGeneration, runningGenerations } from '../../advisor'
import { chatStorage } from '../chatStorage'
import { createScopePlanner } from '../scopePlan'
let db: Database.Database
const vaultId = 'advisor-fixture',
  root = { vaultId, entityType: 'source' as const, entityId: 'source' }
let selected: ReturnType<typeof publishSelectedFixture>
beforeEach(() => {
  f.dir = mkdtempSync(join(tmpdir(), 'jiwei-advisor-selected-'))
  mkdirSync(join(f.dir, 'vault'))
  db = openKnowledgeConnection(join(f.dir, 'vault', 'jiwei.db'))
  f.sql = db
  f.db = drizzle(db)
  db.loadExtension(getLoadablePath())
  registerPayloadFunctions(db)
  migrate(f.db, { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(f.dir, 'jiwei-config.json'),
    JSON.stringify({ dataDir: join(f.dir, 'vault'), vaults: [{ id: vaultId, name: 'Fixture', path: join(f.dir, 'vault') }] })
  )
  db.prepare(
    "INSERT INTO providers(id,kind,name,base_url,models,created_at,updated_at) VALUES('fixture','ollama','fixture','http://127.0.0.1:1','[]',1,1)"
  ).run()
  db.prepare("INSERT INTO settings(key,value) VALUES('ai',?)").run(
    JSON.stringify({ chat: { providerId: 'fixture', model: 'fixture' }, embedding: { mode: 'local' } })
  )
  db.prepare(
    "INSERT INTO sources(id,title,kind,space,ai_excluded,accessed_at,created_at,updated_at) VALUES('source','Fixture','file','library',0,1,1,1)"
  ).run()
  db.prepare(
    "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,heading,hash,created_at,updated_at) VALUES('segment','source',0,'paragraph','{}','CURRENT-OLD','',?,1,1)"
  ).run(payloadHash('CURRENT-OLD'))
  selected = publishSelectedFixture(db, vaultId, root, 'segment', 'SELECTED-ADVISOR-001 original evidence')
  f.entered = false
  f.release = null
  f.prompt = ''
  f.hook = null
  f.fail = false
  f.pause = false
})
afterEach(() => {
  for (const target of runningGenerations()) cancelGeneration(target)
  f.release?.()
  for (const close of [...f.close]) close(db)
  if (db.open) db.close()
  rmSync(f.dir, { recursive: true, force: true })
})
it('uses a real draft decision before retrieval and sends selected A despite active/current B', async () => {
  f.hook = () => {
    expect(db.prepare('SELECT count(*) n FROM decisions WHERE deleted_at IS NULL').get()).toEqual({ n: 1 })
    expect(db.prepare('SELECT count(*) n FROM conversations').get()).toEqual({ n: 0 })
    db.prepare("UPDATE source_segments SET text='CURRENT-B' WHERE id='segment'").run()
    publishSelectedFixture(db, vaultId, root, 'segment', 'REPLACEMENT-B')
  }
  const decision = await ask({ question: 'SELECTED-ADVISOR-001?' })
  expect(f.prompt).toContain('SELECTED-ADVISOR-001 original evidence')
  expect(f.prompt).not.toContain('CURRENT-B')
  expect(f.prompt).not.toContain('REPLACEMENT-B')
  expect(decision.memo?.sources[0].text).toBe('SELECTED-ADVISOR-001 original evidence')
  expect(db.prepare("SELECT count(*) n FROM index_pins WHERE owner_type='reader'").get()).toEqual({ n: 0 })
})
it('deletes only its new draft on cancellation, while ordinary failure retains retryable draft', async () => {
  f.pause = true
  const pending = ask({ question: 'SELECTED-ADVISOR-001?' })
  const rejected = expect(pending).rejects.toThrow('ADVISOR_CANCELED')
  await vi.waitFor(() => expect(f.entered).toBe(true))
  cancelGeneration('ask')
  f.release?.()
  await rejected
  expect(db.prepare('SELECT count(*) n FROM decisions').get()).toEqual({ n: 0 })
  f.pause = false
  f.fail = true
  await expect(ask({ question: 'SELECTED-ADVISOR-001?' })).rejects.toThrow('CONTROLLED_GENERATION_FAILURE')
  expect(db.prepare('SELECT status,memo FROM decisions').get()).toEqual({ status: 'draft', memo: null })
})
it('keeps the existing decision when regenerate is canceled and cleans new draft before connection close', async () => {
  const original = await ask({ question: 'SELECTED-ADVISOR-001?' })
  f.pause = true
  f.entered = false
  const pending = regenerate(original.id),
    rejected = expect(pending).rejects.toThrow('ADVISOR_CANCELED')
  await vi.waitFor(() => expect(f.entered).toBe(true))
  cancelGeneration(original.id)
  f.release?.()
  await rejected
  expect(db.prepare('SELECT id FROM decisions').all()).toEqual([{ id: original.id }])
  f.entered = false
  const fresh = ask({ question: 'SELECTED-ADVISOR-001?' }),
    ended = expect(fresh).rejects.toThrow('ADVISOR_CANCELED')
  await vi.waitFor(() => expect(f.entered).toBe(true))
  for (const close of [...f.close]) close(db)
  expect(db.prepare('SELECT id FROM decisions').all()).toEqual([{ id: original.id }])
  f.release?.()
  await ended
})
it('rejects decision/source revocation after a model await without accepting output', async () => {
  f.pause = true
  const pending = ask({ question: 'SELECTED-ADVISOR-001?' }),
    rejected = expect(pending).rejects.toThrow()
  await vi.waitFor(() => expect(f.entered).toBe(true))
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
  f.release?.()
  await rejected
  expect(db.prepare('SELECT status,memo FROM decisions').get()).toEqual({ status: 'draft', memo: null })
})
it('scope defaults accept only live actual decisions/conversations and preserve decision hard empty', () => {
  db.prepare("INSERT INTO decisions(id,question,context,status,created_at,updated_at) VALUES('decision','Fixture','', 'draft',1,1)").run()
  const planner = createScopePlanner({ vaultId, connection: db }),
    input = {
      manifestId: selected.manifest.ref.id,
      conversationId: 'decision',
      requestedHardScope: null,
      purpose: 'semantic_judgment' as const,
      sink: { type: 'local' as const },
      queryEmbeddingSink: null,
      constraints: []
    }
  expect(planner.plan(input).roots.map((r) => r.rootRef)).toEqual([root])
  expect(planner.plan({ ...input, requestedHardScope: [] }).roots).toEqual([])
  const storage = chatStorage(db)
  storage.insertConversation({ id: 'ended', incognito: true, createdAt: 1, updatedAt: 1 })
  storage.invalidate('ended')
  expect(() => planner.plan({ ...input, conversationId: 'ended' })).toThrow('SCOPE_CONTEXT_UNAVAILABLE')
  db.prepare("UPDATE decisions SET deleted_at=2 WHERE id='decision'").run()
  expect(() => planner.plan(input)).toThrow('SCOPE_CONTEXT_UNAVAILABLE')
})

it('does not resurrect a removed actual decision from ordinary-error handling', async () => {
  f.pause = true
  const pending = ask({ question: 'SELECTED-ADVISOR-001?' }),
    rejected = expect(pending).rejects.toThrow()
  await vi.waitFor(() => expect(f.entered).toBe(true))
  db.prepare('DELETE FROM decisions').run()
  expect(f.signal?.aborted).toBe(false)
  f.release?.()
  await rejected
  expect(db.prepare('SELECT count(*) n FROM decisions').get()).toEqual({ n: 0 })
})
it('never writes its failed old request into a different current connection even without an abort event', async () => {
  f.pause = true
  const pending = ask({ question: 'SELECTED-ADVISOR-001?' }),
    rejected = expect(pending).rejects.toThrow()
  await vi.waitFor(() => expect(f.entered).toBe(true))
  mkdirSync(join(f.dir, 'second'))
  const second = openKnowledgeConnection(join(f.dir, 'second', 'jiwei.db'))
  second.loadExtension(getLoadablePath())
  registerPayloadFunctions(second)
  migrate(drizzle(second), { migrationsFolder: 'resources/migrations' })
  try {
    f.sql = second
    f.db = drizzle(second)
    writeFileSync(
      join(f.dir, 'jiwei-config.json'),
      JSON.stringify({ dataDir: join(f.dir, 'second'), vaults: [{ id: 'second', name: 'Second', path: join(f.dir, 'second') }] })
    )
    expect(f.signal?.aborted).toBe(false)
    f.release?.()
    await rejected
    expect(f.signal?.aborted).toBe(false)
    expect(second.prepare('SELECT count(*) n FROM decisions').get()).toEqual({ n: 0 })
    expect(db.prepare('SELECT status,memo FROM decisions').get()).toEqual({ status: 'draft', memo: null })
  } finally {
    f.sql = db
    f.db = drizzle(db)
    writeFileSync(
      join(f.dir, 'jiwei-config.json'),
      JSON.stringify({ dataDir: join(f.dir, 'vault'), vaults: [{ id: vaultId, name: 'Fixture', path: join(f.dir, 'vault') }] })
    )
    second.close()
  }
})

it('first-use no-attachment advisor generates normally in an actually empty vault', async () => {
  for (const close of [...f.close]) close(db)
  db.close()
  mkdirSync(join(f.dir, 'empty'))
  db = openKnowledgeConnection(join(f.dir, 'empty', 'jiwei.db'))
  f.sql = db
  f.db = drizzle(db)
  db.loadExtension(getLoadablePath())
  registerPayloadFunctions(db)
  migrate(f.db, { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(f.dir, 'jiwei-config.json'),
    JSON.stringify({ dataDir: join(f.dir, 'empty'), vaults: [{ id: 'empty', name: 'Empty', path: join(f.dir, 'empty') }] })
  )
  db.prepare(
    "INSERT INTO providers(id,kind,name,base_url,models,created_at,updated_at) VALUES('fixture','ollama','Fixture','http://127.0.0.1:1','[]',1,1)"
  ).run()
  db.prepare("INSERT INTO settings(key,value) VALUES('ai',?)").run(
    JSON.stringify({ chat: { providerId: 'fixture', model: 'fixture' }, embedding: { mode: 'local' } })
  )
  const result = await ask({ question: 'What should I choose?' })
  expect(result.memo?.sources).toEqual([])
  expect(result.memo?.options).toHaveLength(2)
  expect(db.prepare('SELECT count(*) n FROM sources').get()).toEqual({ n: 0 })
  expect(db.prepare('SELECT count(*) n FROM notes').get()).toEqual({ n: 0 })
  expect(db.prepare('SELECT count(*) n FROM index_manifests').get()).toEqual({ n: 0 })
})

it.each(['not_ready', 'partial'] as const)('actual advisor explains unread material for %s and retains draft owner', async (state) => {
  if (state === 'not_ready') db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
  db.prepare(
    "INSERT INTO sources(id,title,kind,space,ai_excluded,accessed_at,created_at,updated_at) VALUES('unindexed','UNREAD_TITLE','file','library',0,1,1,1)"
  ).run()
  const result = await ask({ question: 'FROZEN-DECISION-101' })
  expect(result.memo?.options).toHaveLength(2)
  expect(f.system).toContain(state === 'not_ready' ? 'have not been searched' : 'only the readable materials were searched')
  expect(f.system).not.toContain('UNREAD_TITLE')
  expect(db.prepare('SELECT id FROM decisions WHERE id=?').get(result.id)).toBeTruthy()
})

it('actual decision attachment input uses selected A and not current body B', async () => {
  db.prepare("UPDATE source_segments SET text='CURRENT_ATTACHMENT_B' WHERE id='segment'").run()
  const decision = await ask({ question: 'Explain this attachment', attachments: ['source'] })
  expect(f.prompt).toContain('SELECTED-ADVISOR-001 original evidence')
  expect(f.prompt).not.toContain('CURRENT_ATTACHMENT_B')
  expect(decision.memo?.sources.some((source) => source.text.includes('SELECTED-ADVISOR-001'))).toBe(true)
})

it('actual decision reads private-derived note only with every private source attachment and no persistent note index', async () => {
  const { createNote } = await import('../../notes')
  const { jsonToYState } = await import('../../../lib/yjson')
  const { protectNoteAttachments } = await import('../../attachmentDerived')
  const note = createNote({ title: 'Decision private note' })
  const state = jsonToYState({
    type: 'doc',
    content: [
      {
        type: 'cornellRow',
        attrs: { id: 'decision-row' },
        content: [
          { type: 'cornellCue', content: [] },
          {
            type: 'cornellBody',
            content: [
              {
                type: 'paragraph',
                attrs: { id: 'decision-note-block' },
                content: [{ type: 'text', text: 'DECISION_PRIVATE_NOTE_SENTINEL' }]
              }
            ]
          }
        ]
      }
    ]
  })
  db.prepare('UPDATE note_docs SET state=? WHERE note_id=?').run(Buffer.from(state), note.id)
  db.prepare(
    "INSERT INTO sources(id,title,kind,space,ai_excluded,accessed_at,created_at,updated_at) VALUES('private-origin','Private origin','file','attachment',1,1,1,1)"
  ).run()
  protectNoteAttachments(note.id, ['private-origin'])
  const result = await ask({ question: 'Choose from these materials', attachments: ['private-origin', 'note:' + note.id] })
  expect(f.prompt).toContain('DECISION_PRIVATE_NOTE_SENTINEL')
  expect(result.memo?.sources.some((source) => source.parentId === note.id && source.available)).toBe(true)
  expect(db.prepare("SELECT count(*) n FROM representation_revisions WHERE root_type='note' AND root_id=?").get(note.id)).toEqual({ n: 0 })
  f.prompt = ''
  await expect(ask({ question: 'Unrelated decision', attachments: ['note:' + note.id] })).rejects.toThrow('Note access revoked')
  expect(f.prompt).toBe('')
  db.prepare('UPDATE notes SET user_ai_excluded=1 WHERE id=?').run(note.id)
  await expect(regenerate(result.id)).rejects.toThrow('Note access revoked')
  expect(f.prompt).toBe('')
})
