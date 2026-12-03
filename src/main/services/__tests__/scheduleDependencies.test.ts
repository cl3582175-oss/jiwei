import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { controlledContextProfile } from '../ai/__tests__/contextBudgetFixture'

type Wire = { messages: { role: string; content: string }[] }
const fixture = vi.hoisted(() => ({
  directory: '',
  connection: null as Database.Database | null,
  db: null as ReturnType<typeof drizzle> | null,
  calls: [] as Wire[],
  beforeResult: null as (() => void) | null,
  transport: vi.fn()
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

import { openKnowledgeConnection } from '../../db/knowledgeConnection'
import { registerPayloadFunctions } from '../../db/derivedPayloads'
import { closeProfileDb } from '../../db/profile'
import { currentRepresentationVault } from '../ai/requestReader'
import { captureRootMetadataDependencies, historyEvidenceDependenciesReadable } from '../ai/evidenceDependencies'
import { newId } from '../../lib/ids'
import { getSettings, setSettings } from '../settings'
import { saveGoal } from '../progress'
import { schedulePreview, scheduleApply, checkPlan } from '../plan/schedule'
import { phaseSave, milestoneSave, phaseRemove } from '../plan/phases'
import { eventSave } from '../plan/calendar'
import { capturePhaseEvidence } from '../plan/phaseEvidence'
import { buildDoTools } from '../ai/doTools'
import { stopJobsAndWait } from '../jobs'
import { onMainEvent } from '../../events'
import { addDays, dayStart, localDay, type ScheduleInput } from '@shared/plan'
import { createNote } from '../notes'
import { replaceDoc } from '../docs'
import { createAction } from '../reflection'
import { captureEventEvidence, captureMilestoneEvidence } from '../plan/evidence'
import { protectProposalEvidence } from '../attachmentDerived'
import { createProposal } from '../proposals'
import { recordEvent } from '../activity'
import { goalPhases, goalMilestones } from '../../db/schema'
import { eq } from 'drizzle-orm'
import { sealPhaseEvidence } from '../plan/phaseEvidence'
import { sealMilestoneEvidence } from '../plan/evidence'

const vaultId = 'schedule-fixture',
  stops: (() => void)[] = []
let db: Database.Database, goalId: string, options: ScheduleInput
const parentGraph = (id = 'parent') =>
  captureRootMetadataDependencies(
    currentRepresentationVault(),
    newId(),
    { vaultId, entityType: 'source', entityId: id },
    { view: 'schedule-parent' }
  )
const anotherParent = () => {
  db.prepare(
    "INSERT INTO sources(id,title,kind,accessed_at,created_at,updated_at) VALUES('other-parent','Other original','file',1,1,1)"
  ).run()
  return parentGraph('other-parent')
}
const makeNote = (title = 'Public note', userAiExcluded = false) => {
  const note = createNote({ title, userAiExcluded })
  replaceDoc(note.id, {
    type: 'doc',
    content: [
      {
        type: 'cornellRow',
        content: [
          { type: 'cornellCue', content: [{ type: 'paragraph' }] },
          { type: 'cornellBody', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Stored learning material' }] }] }
        ]
      }
    ]
  })
  return note
}
const inheritNote = (noteId: string, graph: ReturnType<typeof parentGraph>) => {
  const proposal = createProposal({
    noteId,
    title: 'Derived input',
    model: 'fixture',
    ops: [
      { op: 'insert_row', afterRowId: null, cue: [], body: [{ type: 'paragraph', content: [{ type: 'text', text: 'Derived material' }] }] }
    ]
  })
  protectProposalEvidence(proposal.id, graph)
}
const addCard = (noteId: string, extra: { kind?: 'cornell' | 'mistake'; mistakeId?: string } = {}) => {
  const id = newId()
  db.prepare(
    'INSERT INTO cards(id,note_id,block_id,kind,mistake_id,due,state,stability,last_review,created_at,updated_at) VALUES(?,?,?,?,?,?,2,30,?,1,1)'
  ).run(id, noteId, id, extra.kind ?? 'cornell', extra.mistakeId ?? null, options.startAt + 3600000, Date.now())
  return id
}
const facts = () =>
  JSON.parse(
    /<external-data[^>]*>\s*([\s\S]*?)\s*<\/external-data>/.exec(fixture.calls.at(-1)!.messages.find((m) => m.role === 'user')!.content)![1]
  )
const evidence = (prefix: string, id: string) => {
  const row = db.prepare('SELECT value FROM meta WHERE key=?').get(prefix + id) as { value: string } | undefined
  return row ? JSON.parse(row.value) : null
}
const rows = (table: string) => db.prepare(`SELECT * FROM ${table} WHERE deleted_at IS NULL`).all() as { id: string; origin: string }[]
async function transport(_url: unknown, init?: RequestInit): Promise<Response> {
  const body = JSON.parse(String(init?.body)) as Wire
  fixture.calls.push(body)
  fixture.beforeResult?.()
  const day = localDay(options.startAt),
    output = {
      phases: [{ title: 'GENERATED_PHASE', start: day, end: localDay(options.targetAt), objective: 'Practice' }],
      milestones: [{ title: 'GENERATED_MILESTONE', date: day }],
      sessions: [{ title: 'GENERATED_SESSION', date: day, time: '18:00', minutes: 60, phase: 0 }],
      tradeoffs: 'A study plan'
    },
    chunk = {
      id: 'schedule-controlled',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'fixture',
      choices: [
        {
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: [
              { index: 0, id: 'schedule-submit', type: 'function', function: { name: 'submit', arguments: JSON.stringify(output) } }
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
beforeEach(() => {
  fixture.directory = mkdtempSync(join(tmpdir(), 'jiwei-schedule-deps-'))
  mkdirSync(join(fixture.directory, 'data'))
  writeFileSync(
    join(fixture.directory, 'jiwei-config.json'),
    JSON.stringify({
      dataDir: join(fixture.directory, 'data'),
      vaults: [{ id: vaultId, name: 'Schedule', path: join(fixture.directory, 'data') }]
    })
  )
  db = openKnowledgeConnection(join(fixture.directory, 'data/jiwei.db'))
  fixture.connection = db
  fixture.db = drizzle(db)
  db.loadExtension(getLoadablePath())
  registerPayloadFunctions(db)
  migrate(fixture.db, { migrationsFolder: 'resources/migrations' })
  db.prepare("INSERT INTO sources(id,title,kind,accessed_at,created_at,updated_at) VALUES('parent','Original','file',1,1,1)").run()
  db.prepare(
    `INSERT INTO providers(id,kind,name,base_url,models,model_caps,created_at,updated_at) VALUES('fixture','ollama','Fixture','http://127.0.0.1:1','["fixture"]','{"fixture":{"reportedContext":1000000}}',1,1)`
  ).run()
  const settings = getSettings()
  setSettings({ ai: { ...settings.ai, chat: { providerId: 'fixture', model: 'fixture' } } })
  goalId = saveGoal({ title: 'Arithmetic practice' }, parentGraph()).id
  options = {
    goalId,
    startAt: addDays(dayStart(), 1),
    targetAt: addDays(dayStart(), 8),
    weekdayMinutes: [120, 120, 120, 120, 120, 120, 120]
  }
  fixture.calls = []
  fixture.beforeResult = null
  fixture.transport.mockImplementation(transport)
})
afterEach(async () => {
  stops.splice(0).forEach((stop) => stop())
  vi.useRealTimers()
  await stopJobsAndWait()
  closeProfileDb()
  db.close()
  rmSync(fixture.directory, { recursive: true, force: true })
})

it('T056 full scheduling binds phases, milestones and events to the actual goal input and committed generation', async () => {
  const preview = await schedulePreview(options)
  expect(preview.sessions).toHaveLength(1)
  scheduleApply(preview.id)
  const phase = rows('goal_phases')[0]
  expect(capturePhaseEvidence(phase.id)).not.toBeNull()
  for (const [table, prefix] of [
    ['goal_phases', 'phase-evidence:'],
    ['goal_milestones', 'milestone-evidence:'],
    ['plan_events', 'event-evidence:']
  ]) {
    const saved = evidence(prefix, rows(table)[0].id)
    expect(saved).toBeTruthy()
    expect(JSON.stringify(saved.graph)).toContain('parent')
    expect(saved.steps).toEqual([
      expect.objectContaining({
        purpose: 'plan.schedule',
        promptHash: expect.stringMatching(/^[a-f0-9]{64}$/),
        resultHash: expect.stringMatching(/^[a-f0-9]{64}$/)
      })
    ])
  }
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='parent'").run()
  expect(capturePhaseEvidence(phase.id)).toBeNull()
  const tools = buildDoTools(false).tools,
    read = async (name: string, input: unknown) =>
      String(await tools[name].execute!(input as never, { toolCallId: name, messages: [], context: {} }))
  expect(await read('plan_list', { startAt: options.startAt, endAt: options.targetAt })).not.toContain('GENERATED_SESSION')
  expect(await read('goals_list', { includeMetadata: true })).not.toContain('GENERATED_PHASE')
  expect(rows('plan_events')).toHaveLength(1)
})
it.each(['missing', 'revoked'] as const)('T056 %s goal input is rejected before any model request', async (kind) => {
  if (kind === 'missing') db.prepare('DELETE FROM meta WHERE key=?').run('goal-evidence:' + goalId)
  else db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='parent'").run()
  await expect(schedulePreview(options)).rejects.toThrow(/input|source|unavailable/i)
  expect(fixture.calls).toEqual([])
})
it('T056 legacy phases, milestones and private aggregates are omitted with explicit incomplete coverage', async () => {
  const p = phaseSave({ goalId, title: 'LEGACY_PHASE_SENTINEL', startAt: options.startAt, endAt: options.targetAt })
  db.prepare('DELETE FROM meta WHERE key=?').run('phase-evidence:' + p.id)
  const m = milestoneSave({ goalId, title: 'LEGACY_MILESTONE_SENTINEL', at: options.startAt })
  db.prepare('DELETE FROM meta WHERE key=?').run('milestone-evidence:' + m.id)
  db.prepare(
    "INSERT INTO notes(id,title,kind,word_count,ai_excluded,user_ai_excluded,learned_at,edited_at,created_at,updated_at) VALUES('private','PRIVATE_NOTE_SENTINEL','cornell',10,1,1,1,1,1,1)"
  ).run()
  saveGoal({ id: goalId, title: 'Arithmetic practice', noteIds: ['private'] })
  const preview = await schedulePreview(options),
    wire = JSON.stringify(fixture.calls)
  expect(wire).not.toContain('LEGACY_PHASE_SENTINEL')
  expect(wire).not.toContain('LEGACY_MILESTONE_SENTINEL')
  expect(wire).not.toContain('PRIVATE_NOTE_SENTINEL')
  expect(preview).toHaveProperty('omittedInputs', true)
})
it('T056 late revocation retires the model result without publishing a preview or rows', async () => {
  fixture.beforeResult = () => {
    db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='parent'").run()
  }
  await expect(schedulePreview(options)).rejects.toThrow()
  expect(rows('plan_events')).toEqual([])
})
it.each(['graph', 'commit'] as const)(
  'T056 %s failure rolls back the entire confirmation, keeps the preview and sends no success event',
  async (kind) => {
    const preview = await schedulePreview(options),
      notifications: unknown[] = []
    stops.push(onMainEvent('plan:changed', () => notifications.push(true)))
    if (kind === 'graph')
      db.exec(
        "CREATE TEMP TRIGGER fail_schedule BEFORE INSERT ON meta WHEN NEW.key LIKE 'event-evidence:%' BEGIN SELECT RAISE(ABORT,'schedule graph failure'); END"
      )
    else
      db.exec(
        "CREATE TABLE failed_schedule(parent_id TEXT REFERENCES notes(id) DEFERRABLE INITIALLY DEFERRED); CREATE TEMP TRIGGER fail_schedule AFTER INSERT ON plan_events BEGIN INSERT INTO failed_schedule VALUES('missing'); END"
      )
    expect(() => scheduleApply(preview.id)).toThrow()
    expect(rows('goal_phases')).toEqual([])
    expect(rows('goal_milestones')).toEqual([])
    expect(rows('plan_events')).toEqual([])
    expect(notifications).toEqual([])
    db.exec('DROP TRIGGER fail_schedule')
    scheduleApply(preview.id)
    expect(rows('plan_events')).toHaveLength(1)
    expect(fixture.calls).toHaveLength(1)
  }
)
it('T056 editing a generated event or milestone preserves ancestors when origin becomes user', async () => {
  const preview = await schedulePreview(options)
  scheduleApply(preview.id)
  const event = rows('plan_events')[0],
    milestone = rows('goal_milestones')[0]
  eventSave({ id: event.id, title: 'Edited event', kind: 'study', startAt: preview.sessions[0].startAt, endAt: preview.sessions[0].endAt })
  milestoneSave({ id: milestone.id, goalId, title: 'Edited milestone', at: preview.milestones[0].at })
  for (const [prefix, id] of [
    ['event-evidence:', event.id],
    ['milestone-evidence:', milestone.id]
  ]) {
    const saved = evidence(prefix, id)
    expect(saved).toBeTruthy()
    expect(JSON.stringify(saved.graph)).toContain('parent')
    db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='parent'").run()
    expect(historyEvidenceDependenciesReadable(JSON.stringify({ evidenceDependencies: saved.graph }), '', db)).toBe(false)
  }
})

it.each(['note', 'action', 'phase', 'milestone'] as const)('T056 independent %s ancestry survives the entire generation', async (kind) => {
  const graph = anotherParent(),
    title = 'ADMITTED_INPUT_SENTINEL'
  if (kind === 'note') {
    const note = makeNote(title)
    inheritNote(note.id, graph)
    saveGoal({ id: goalId, title: 'Arithmetic practice', noteIds: [note.id] })
  } else if (kind === 'action') createAction(title, null, goalId, { inputOrigin: 'ai', evidenceDependencies: graph })
  else if (kind === 'phase') {
    const phase = phaseSave({ goalId, title, startAt: options.startAt, endAt: options.targetAt }),
      previous = fixture.db!.select().from(goalPhases).where(eq(goalPhases.id, phase.id)).get()!
    fixture.db!.transaction(() => sealPhaseEvidence(phase.id, previous, graph))
  } else {
    const milestone = milestoneSave({ goalId, title, at: options.startAt }),
      previous = fixture.db!.select().from(goalMilestones).where(eq(goalMilestones.id, milestone.id)).get()!
    fixture.db!.transaction(() => sealMilestoneEvidence(milestone.id, previous, { graph }))
  }
  const preview = await schedulePreview(options)
  expect(JSON.stringify(facts())).toContain(title)
  scheduleApply(preview.id)
  for (const [prefix, table] of [
    ['phase-evidence:', 'goal_phases'],
    ['milestone-evidence:', 'goal_milestones'],
    ['event-evidence:', 'plan_events']
  ])
    expect(JSON.stringify(evidence(prefix, rows(table).at(-1)!.id).graph)).toContain('other-parent')
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='other-parent'").run()
  expect(captureEventEvidence(rows('plan_events').at(-1)!.id)).toBeNull()
  expect(captureMilestoneEvidence(rows('goal_milestones').at(-1)!.id)).toBeNull()
})
it('T056 unknown mistake cards never enter mastery, review or progress via an allowed note', async () => {
  const note = makeNote('Allowed note')
  saveGoal({ id: goalId, title: 'Arithmetic practice', noteIds: [note.id] })
  addCard(note.id, { kind: 'mistake', mistakeId: 'unknown-mistake' })
  const preview = await schedulePreview(options),
    input = facts()
  expect(input.progress.cards).toBe(0)
  expect(input.notes[0].status).toBe('blank')
  expect(input.review.find((r: { date: string }) => r.date === localDay(options.startAt)).due).toBe(0)
  expect(preview.omittedInputs).toBe(true)
  expect(preview.localConstraintInputsUnavailable).toBe(true)
  scheduleApply(preview.id)
  expect(capturePhaseEvidence(rows('goal_phases')[0].id)).not.toBeNull()
  expect(captureEventEvidence(rows('plan_events')[0].id)).toBeNull()
})
it('T056 private review capacity still prevents overload without sending its note or card', async () => {
  const note = makeNote('PRIVATE_CAPACITY_SENTINEL', true)
  addCard(note.id)
  options.weekdayMinutes = [60, 60, 60, 60, 60, 60, 60]
  const preview = await schedulePreview(options)
  expect(preview.sessions).toEqual([])
  expect(preview.unplacedMinutes).toBe(60)
  expect(JSON.stringify(fixture.calls)).not.toContain(note.title)
  expect(preview.omittedInputs).toBe(true)
})
it('T056 unavailable busy input shifts sessions locally and taints only outputs that use that constraint', async () => {
  const graph = anotherParent(),
    at = options.startAt + 18 * 3600000
  eventSave({ title: 'PRIVATE_BUSY_SENTINEL', kind: 'event', startAt: at, endAt: at + 3600000 }, { inputOrigin: 'ai', graph })
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='other-parent'").run()
  const preview = await schedulePreview(options)
  expect(preview.sessions[0].startAt).toBe(at + 3600000)
  expect(JSON.stringify(fixture.calls)).not.toContain('PRIVATE_BUSY_SENTINEL')
  expect(facts().busy).toEqual([])
  expect(preview.localConstraintInputsUnavailable).toBe(true)
  scheduleApply(preview.id)
  const generated = db.prepare("SELECT id FROM plan_events WHERE title='GENERATED_SESSION'").get() as { id: string }
  expect(captureEventEvidence(generated.id)).toBeNull()
  expect(captureMilestoneEvidence(rows('goal_milestones')[0].id)).not.toBeNull()
  expect(capturePhaseEvidence(rows('goal_phases')[0].id)).not.toBeNull()
})
it.each(['revoked', 'edited', 'expired', 'connection'] as const)(
  'T056 %s input before confirmation writes no partial plan',
  async (kind) => {
    const preview = await schedulePreview(options)
    let alternate: Database.Database | undefined
    if (kind === 'revoked') db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='parent'").run()
    if (kind === 'edited') db.prepare("UPDATE goals SET title='Changed without timestamp' WHERE id=?").run(goalId)
    if (kind === 'expired') vi.spyOn(Date, 'now').mockReturnValue(preview.expiresAt + 1)
    if (kind === 'connection') {
      alternate = openKnowledgeConnection(join(fixture.directory, 'alternate.db'))
      fixture.connection = alternate
      fixture.db = drizzle(alternate)
    }
    try {
      expect(() => scheduleApply(preview.id)).toThrow()
    } finally {
      fixture.connection = db
      fixture.db = drizzle(db)
      alternate?.close()
      vi.restoreAllMocks()
    }
    expect(rows('plan_events')).toEqual([])
    expect(rows('goal_phases')).toEqual([])
    expect(rows('goal_milestones')).toEqual([])
  }
)
it('T056 removing a phase reseals actual relationship mutations without dropping event or milestone ancestry', async () => {
  const preview = await schedulePreview(options)
  scheduleApply(preview.id)
  const phase = rows('goal_phases')[0],
    event = rows('plan_events')[0],
    milestone = rows('goal_milestones')[0]
  phaseRemove(phase.id)
  expect(captureEventEvidence(event.id)).not.toBeNull()
  expect(captureMilestoneEvidence(milestone.id)).not.toBeNull()
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='parent'").run()
  expect(captureEventEvidence(event.id)).toBeNull()
  expect(captureMilestoneEvidence(milestone.id)).toBeNull()
})
it('T056 crossing midnight retires a preview before overdue review load moves to a new day', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(dayStart() + 23 * 3600000 + 50 * 60000)
  try {
    const preview = await schedulePreview(options)
    clock.mockReturnValue(addDays(dayStart(), 1) + 5 * 60000)
    expect(() => scheduleApply(preview.id)).toThrow(/context changed/i)
    expect(rows('plan_events')).toEqual([])
  } finally {
    clock.mockRestore()
  }
})
it('T056 a deadline elapsed within the preview lifetime still prevents phase-only confirmation', async () => {
  const at = Date.now(),
    clock = vi.spyOn(Date, 'now').mockReturnValue(at)
  try {
    const preview = await schedulePreview({ ...options, startAt: dayStart(at), targetAt: at + 60000 })
    clock.mockReturnValue(at + 60001)
    expect(preview.expiresAt).toBeGreaterThan(Date.now())
    expect(() => scheduleApply(preview.id)).toThrow(/context changed/i)
    expect(rows('goal_phases')).toEqual([])
  } finally {
    clock.mockRestore()
  }
})
it('T056 automatic completion keeps the actual activity inputs as well as existing schedule ancestors', () => {
  const graph = anotherParent(),
    note = makeNote('Actual study')
  inheritNote(note.id, graph)
  saveGoal({ id: goalId, title: 'Arithmetic practice', noteIds: [note.id] })
  const now = Date.now(),
    startAt = now - 3600000,
    endAt = now - 1800000,
    event = eventSave({ title: 'Actual study session', kind: 'study', goalId, startAt, endAt }, { inputOrigin: 'ai', graph: parentGraph() })
  recordEvent('read', { at: endAt, refType: 'note', refId: note.id, durationMs: 1800000 })
  checkPlan(now)
  expect(db.prepare('SELECT status FROM plan_events WHERE id=?').get(event.id)).toEqual({ status: 'done' })
  expect(captureEventEvidence(event.id)).not.toBeNull()
  expect(JSON.stringify(evidence('event-evidence:', event.id).graph)).toContain('other-parent')
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='other-parent'").run()
  expect(captureEventEvidence(event.id)).toBeNull()
})
