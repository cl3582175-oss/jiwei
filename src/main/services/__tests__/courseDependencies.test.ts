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
  calls: [] as { system: string; prompt: string; result: unknown }[],
  beforeBuild: null as null | (() => void),
  beforeCourseSource: null as null | (() => void),
  beforeReturn: null as null | (() => void),
  tab: { id: 'tab', scope: 'scope', media: 'actual-video', sourceId: 'course', incognito: false, video: { currentTime: 130 } }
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
// Browser identity is the only UI fixture. Materials, Yjs, ACL, receipts, model
// serialization, billing and proposal persistence use their production owners.
vi.mock('../browser/manager', () => ({ getTab: () => fixture.tab, isSensitive: () => false }))
vi.mock('../browser/course', () => ({
  courseSource: async () => {
    fixture.beforeCourseSource?.()
    return 'course'
  }
}))
vi.mock('../ai/model', async (original) => {
  const actual = await original<typeof import('../ai/model')>()
  return {
    buildModel: (options: Parameters<typeof actual.buildModel>[0]) => {
      fixture.beforeBuild?.()
      return {
        ...actual.buildModel({
          ...options,
          fetch: async (_input, init) => {
            const messages = JSON.parse(String(init?.body)).messages as { role: string; content: string }[],
              system = messages.find((message) => message.role === 'system')!.content,
              prompt = messages.find((message) => message.role === 'user')!.content,
              quiz = /retrieval practice question|提取练习题/.test(system),
              feedback = /compare the response|对比课程练习/.test(system),
              map = system.includes('从课程材料提取要点'),
              result = quiz
                ? { question: 'COURSE_QUIZ_QUESTION', answer: 'COURSE_QUIZ_REFERENCE', t: 100 }
                : feedback
                  ? { feedback: 'COURSE_FEEDBACK_SENTINEL' }
                  : {
                      rows: [
                        {
                          cue: 'COURSE_CUE',
                          body: map ? 'COURSE_MAP_' + fixture.calls.length : 'COURSE_OUTPUT_SENTINEL',
                          t: prompt.startsWith('[transcript t=100') ? 100 : 0,
                          emphasis: false
                        }
                      ],
                      summary: 'COURSE_SUMMARY'
                    },
              chunk = {
                id: 'course-' + fixture.calls.length,
                object: 'chat.completion.chunk',
                created: 1,
                model: 'fixture',
                choices: [
                  {
                    index: 0,
                    delta: {
                      role: 'assistant',
                      tool_calls: [
                        { index: 0, id: 'submit-course', type: 'function', function: { name: 'submit', arguments: JSON.stringify(result) } }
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
            fixture.calls.push({ system, prompt, result })
            fixture.beforeReturn?.()
            return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(end)}\n\ndata: [DONE]\n\n`, {
              headers: { 'content-type': 'text/event-stream' }
            })
          }
        }),
        contextProfile: controlledContextProfile('fixture')
      }
    }
  }
})
vi.mock('../ai/embedding', async (original) => ({ ...(await original<object>()), isReady: async () => false }))

import { openKnowledgeConnection } from '../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../db/derivedPayloads'
import { closeProfileDb } from '../../db/profile'
import { onMainEvent } from '../../events'
import { getSettings, setSettings } from '../settings'
import { newId } from '../../lib/ids'
import { organizeCourse, makeCourseQuiz, checkCourseAnswer, reviewCourseQuiz } from '../browser/courseLearning'
import { captureRootMetadataDependencies, noteEvidenceDependencyGraphs } from '../ai/evidenceDependencies'
import { currentRepresentationVault } from '../ai/requestReader'
import { protectSourceEvidence } from '../sourceEvidence'
import { protectProposalEvidence } from '../attachmentDerived'
import { createProposal } from '../proposals'
import { createNote } from '../notes'
import { canUseNote } from '../notePrivacy'
import { loadDoc, replaceDoc, stateToJSON } from '../docs'
import { replaceSegments, listSegments } from '../segments'
import { stopJobsAndWait } from '../jobs'

let db: Database.Database
const url = 'https://course.example.test/lecture',
  learnerText = 'LEARNER_EXACT * A &amp; <B> SENTINEL',
  stops: (() => void)[] = []

function source(id: string): void {
  db.prepare("INSERT INTO sources(id,title,kind,url,accessed_at,created_at,updated_at) VALUES(?,?,'web',?,1,1,1)").run(
    id,
    id,
    id === 'course' ? url : null
  )
}
function ancestor(id: string) {
  return captureRootMetadataDependencies(
    currentRepresentationVault(),
    newId(),
    { vaultId: 'course-fixture', entityType: 'source', entityId: id },
    { view: 'actual_inherited_course_input' }
  )
}
function setParent(parent = 'upstream'): void {
  db.transaction(() => protectSourceEvidence('course', ancestor(parent)))()
}
function course(long = false, derived = true): void {
  source('course')
  source('upstream')
  replaceSegments('course', [
    { kind: 'transcript', locator: { value: 't=0,30' }, text: 'COURSE_FIRST_INPUT_SENTINEL' + (long ? '甲'.repeat(5930) : '') },
    { kind: 'transcript', locator: { value: 't=100,130' }, text: 'COURSE_SECOND_INPUT_SENTINEL. A separate timestamp has evidence.' }
  ])
  if (derived) setParent()
}
function quickNote(derived = true): string {
  const note = createNote({ title: 'Learner note' })
  replaceDoc(note.id, {
    type: 'doc',
    content: [
      {
        type: 'cornellRow',
        attrs: { id: newId() },
        content: [
          { type: 'cornellCue', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Learner cue' }] }] },
          {
            type: 'cornellBody',
            content: [
              {
                type: 'paragraph',
                content: [
                  { type: 'text', text: '▶ 0', marks: [{ type: 'link', attrs: { href: 'jiwei://source/course?t=0' } }] },
                  { type: 'text', text: learnerText }
                ]
              }
            ]
          }
        ]
      }
    ]
  })
  if (derived) {
    source('learner-parent')
    const proposal = createProposal({
      noteId: note.id,
      title: 'Actual earlier derivation',
      ops: [{ op: 'append_summary', nodes: [{ type: 'paragraph' }] }]
    })
    db.transaction(() => protectProposalEvidence(proposal.id, ancestor('learner-parent')))()
  }
  return note.id
}
function revoke(id = 'upstream'): void {
  db.prepare('UPDATE sources SET ai_excluded=1 WHERE id=?').run(id)
}
function block(sites: string[] = ['course.example.test']): void {
  setSettings({ browser: { ...getSettings().browser, aiBlockedSites: sites } })
}
function snapshot() {
  return ['notes', 'note_docs', 'note_updates', 'proposals', 'activity'].map((table) => db.prepare(`SELECT * FROM ${table}`).all())
}
function receipt(proposalId: string) {
  return JSON.parse((db.prepare('SELECT ops FROM proposals WHERE id=?').get(proposalId) as { ops: string }).ops)
}

beforeEach(() => {
  fixture.directory = mkdtempSync(join(tmpdir(), 'jiwei-course-dependencies-'))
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
      vaults: [{ id: 'course-fixture', name: 'Course', path: join(fixture.directory, 'data') }]
    })
  )
  db.prepare(
    "INSERT INTO providers(id,kind,name,base_url,models,model_caps,created_at,updated_at) VALUES('fixture','ollama','Fixture','http://127.0.0.1:1','[\"fixture\"]','{\"fixture\":{\"reportedContext\":1000000}}',1,1)"
  ).run()
  setSettings({ ai: { ...getSettings().ai, chat: { providerId: 'fixture', model: 'fixture' } } })
  fixture.calls = []
  fixture.beforeBuild = null
  fixture.beforeCourseSource = null
  fixture.beforeReturn = null
  fixture.tab = { id: 'tab', scope: 'scope', media: 'actual-video', sourceId: 'course', incognito: false, video: { currentTime: 130 } }
})
afterEach(async () => {
  for (const stop of stops.splice(0)) stop()
  await stopJobsAndWait()
  closeProfileDb()
  db.close()
  rmSync(fixture.directory, { recursive: true, force: true })
})

it.each(['source ancestor', 'learner ancestor', 'website'])(
  'T056 course organization rejects a revoked %s before any SDK call',
  async (kind) => {
    course()
    const noteId = kind === 'learner ancestor' ? quickNote() : null
    if (kind === 'source ancestor') revoke()
    if (kind === 'learner ancestor') revoke('learner-parent')
    if (kind === 'website') block()
    const before = snapshot()
    await expect(organizeCourse('course', noteId)).rejects.toThrow()
    expect(fixture.calls).toEqual([])
    expect(snapshot()).toEqual(before)
  }
)

it('T056 course organization guards the real SDK boundary after a provider is built', async () => {
  course()
  fixture.beforeBuild = () => revoke()
  await expect(organizeCourse('course', null)).rejects.toThrow()
  expect(fixture.calls).toEqual([])
})

it('T056 long course stops before the next map when an ancestor is revoked during its first response', async () => {
  course(true)
  const before = snapshot()
  fixture.beforeReturn = () => revoke()
  await expect(organizeCourse('course', null)).rejects.toThrow()
  expect(fixture.calls).toHaveLength(1)
  expect(snapshot()).toEqual(before)
  expect(db.prepare('SELECT sum(input_tokens) n FROM ai_usage').get()).toEqual({ n: 10 })
})

it('T056 course map/reduce persists every actual step and both input ancestries while preserving automatic append and verbatim notes', async () => {
  course(true)
  const noteId = quickNote(),
    local = stateToJSON(loadDoc(noteId))
  fixture.beforeReturn = () => {
    if (fixture.calls.length === 1)
      replaceSegments('course', [
        ...listSegments('course'),
        { kind: 'transcript', locator: { value: 't=150,160' }, text: 'UNSENT_APPENDED_COURSE_SENTINEL' }
      ])
  }
  const result = await organizeCourse('course', noteId),
    saved = receipt(result.proposalId),
    steps = saved.courseGeneration.steps as {
      id: string
      kind: string
      parents: string[]
      systemHash: string
      promptHash: string
      resultHash: string
    }[]
  expect(steps.map((step) => step.kind)).toEqual(['map', 'map', 'organize'])
  expect(steps.at(-1)!.parents).toEqual(steps.slice(0, -1).map((step) => step.id))
  for (const [i, step] of steps.entries()) {
    expect(step.systemHash).toBe(payloadHash(fixture.calls[i].system))
    expect(step.promptHash).toBe(payloadHash(fixture.calls[i].prompt))
    expect(step.resultHash).toBe(payloadHash(JSON.stringify(fixture.calls[i].result)))
  }
  expect(fixture.calls).toHaveLength(3)
  expect(fixture.calls[2].prompt).toContain(learnerText)
  expect(fixture.calls.map((call) => call.prompt).join('\n')).not.toContain('UNSENT_APPENDED_COURSE_SENTINEL')
  expect(JSON.stringify(saved.ops)).toContain(learnerText)
  expect(stateToJSON(loadDoc(noteId))).toEqual(local)
  expect(canUseNote(noteId, null, db)).toBe(true)
  const graph = saved.evidenceDependencies,
    roots = graph.dependencies.flatMap(
      (edge: { parent: { type: string; rootRef?: { entityId: string } } }) => edge.parent.rootRef?.entityId ?? []
    )
  expect(roots).toEqual(expect.arrayContaining(['upstream', 'learner-parent', 'course', noteId]))
  source('new-parent')
  setParent('new-parent')
  revoke()
  expect(canUseNote(noteId, null, db)).toBe(false)
  expect(noteEvidenceDependencyGraphs(db, noteId)).toContainEqual(graph)
})

it.each(['before quiz', 'quiz result', 'cached quiz', 'feedback result'])(
  'T056 course quiz denies its source ancestor at %s',
  async (phase) => {
    course()
    if (phase === 'before quiz') {
      revoke()
      await expect(makeCourseQuiz('tab')).rejects.toThrow()
      expect(fixture.calls).toEqual([])
      return
    }
    if (phase === 'quiz result') {
      fixture.beforeReturn = () => revoke()
      await expect(makeCourseQuiz('tab')).rejects.toThrow()
      return
    }
    const quiz = await makeCourseQuiz('tab'),
      before = snapshot()
    if (phase === 'cached quiz') {
      revoke()
      await expect(checkCourseAnswer(quiz.id, 'Actual learner answer')).rejects.toThrow()
      expect(() => reviewCourseQuiz(quiz.id, null)).toThrow()
      expect(fixture.calls).toHaveLength(1)
    } else {
      fixture.beforeReturn = () => revoke()
      await expect(checkCourseAnswer(quiz.id, 'Actual learner answer')).rejects.toThrow()
      expect(fixture.calls).toHaveLength(2)
    }
    expect(snapshot()).toEqual(before)
  }
)

it('T056 course quiz review carries its original URL and ancestors into a real note proposal', async () => {
  course()
  const quiz = await makeCourseQuiz('tab')
  expect(await checkCourseAnswer(quiz.id, 'Actual learner answer')).toBe('COURSE_FEEDBACK_SENTINEL')
  const saved = reviewCourseQuiz(quiz.id, null),
    graph = receipt(saved.proposalId).evidenceDependencies,
    local = payloadHash(loadDoc(saved.noteId))
  expect(
    graph.dependencies.some(
      (edge: { parent: { type: string; url?: string } }) => edge.parent.type === 'web_metadata' && edge.parent.url === url
    )
  ).toBe(true)
  expect(receipt(saved.proposalId).courseGeneration.steps[0].kind).toBe('quiz')
  block()
  expect(canUseNote(saved.noteId, null, db)).toBe(false)
  expect(payloadHash(loadDoc(saved.noteId))).toBe(local)
})

it('T056 course quiz review retains the consumed website restriction after its original source URL is edited', async () => {
  course(false, false)
  const quiz = await makeCourseQuiz('tab'),
    saved = reviewCourseQuiz(quiz.id, null),
    local = payloadHash(loadDoc(saved.noteId))
  db.prepare("UPDATE sources SET url='https://independent.example.test/new-course' WHERE id='course'").run()
  expect(canUseNote(saved.noteId, null, db)).toBe(true)
  block()
  expect(canUseNote(saved.noteId, null, db)).toBe(false)
  expect(payloadHash(loadDoc(saved.noteId))).toBe(local)
})

it.each(['source saving', 'cached quiz'])(
  'T056 course %s cannot continue in another registered vault containing the same IDs',
  async (phase) => {
    course(false, false)
    const quiz = phase === 'cached quiz' ? await makeCourseQuiz('tab') : null,
      calls = fixture.calls.length,
      otherDirectory = join(fixture.directory, 'other-vault'),
      config = join(fixture.directory, 'jiwei-config.json'),
      originalDirectory = join(fixture.directory, 'data')
    mkdirSync(otherDirectory)
    db.prepare('VACUUM INTO ?').run(join(otherDirectory, 'jiwei.db'))
    const other = openKnowledgeConnection(join(otherDirectory, 'jiwei.db'))
    other.loadExtension(getLoadablePath())
    registerPayloadFunctions(other)
    const switchVault = () => {
      writeFileSync(
        config,
        JSON.stringify({
          dataDir: otherDirectory,
          vaults: [
            { id: 'course-fixture', name: 'Original', path: originalDirectory },
            { id: 'other-course-fixture', name: 'Other', path: otherDirectory }
          ]
        })
      )
      fixture.connection = other
      fixture.db = drizzle(other)
    }
    try {
      if (quiz) {
        switchVault()
        await expect(checkCourseAnswer(quiz.id, 'Answer in another vault')).rejects.toThrow('COURSE_INPUT_UNAVAILABLE')
        expect(() => reviewCourseQuiz(quiz.id, null)).toThrow('COURSE_INPUT_UNAVAILABLE')
      } else {
        fixture.beforeCourseSource = switchVault
        await expect(makeCourseQuiz('tab')).rejects.toThrow(/changed|变化/)
      }
      expect(fixture.calls).toHaveLength(calls)
      expect(other.prepare('SELECT count(*) n FROM proposals').get()).toEqual({ n: 0 })
    } finally {
      fixture.connection = db
      fixture.db = drizzle(db)
      writeFileSync(
        config,
        JSON.stringify({ dataDir: originalDirectory, vaults: [{ id: 'course-fixture', name: 'Original', path: originalDirectory }] })
      )
      other.close()
    }
  }
)

it.each(['organize-graph', 'organize-receipt', 'organize-commit', 'review-graph', 'review-commit'])(
  'T056 course %s fault rolls all output and notifications back, retains usage and permits retry',
  async (failure) => {
    course()
    const quiz = failure.startsWith('review') ? await makeCourseQuiz('tab') : null,
      before = snapshot(),
      events: { name: string; transaction: boolean }[] = []
    for (const name of ['notes:changed', 'docs:updated', 'proposals:changed'] as const)
      stops.push(onMainEvent(name, () => events.push({ name, transaction: db.inTransaction })))
    if (failure.endsWith('graph'))
      db.exec(
        "CREATE TEMP TRIGGER fail_course BEFORE UPDATE ON proposals WHEN json_type(NEW.ops,'$.evidenceDependencies') IS NOT NULL BEGIN SELECT RAISE(ABORT,'course graph failure'); END"
      )
    else if (failure.endsWith('receipt'))
      db.exec(
        "CREATE TEMP TRIGGER fail_course BEFORE UPDATE ON proposals WHEN json_type(NEW.ops,'$.courseGeneration') IS NOT NULL BEGIN SELECT RAISE(ABORT,'course receipt failure'); END"
      )
    else
      db.exec(
        "CREATE TABLE failed_course(parent_id TEXT REFERENCES notes(id) DEFERRABLE INITIALLY DEFERRED); CREATE TEMP TRIGGER fail_course AFTER INSERT ON note_updates BEGIN INSERT INTO failed_course VALUES('missing'); END"
      )
    if (quiz) expect(() => reviewCourseQuiz(quiz.id, null)).toThrow()
    else await expect(organizeCourse('course', null)).rejects.toThrow()
    expect(db.inTransaction).toBe(false)
    expect(snapshot()).toEqual(before)
    expect(events).toEqual([])
    expect(db.prepare('SELECT sum(input_tokens) n FROM ai_usage').get()).toEqual({ n: 10 })
    db.exec('DROP TRIGGER fail_course')
    const result = quiz ? reviewCourseQuiz(quiz.id, null) : await organizeCourse('course', null)
    expect(canUseNote(result.noteId, null, db)).toBe(true)
    expect(events.length).toBeGreaterThan(0)
    expect(events.every((event) => !event.transaction)).toBe(true)
  }
)
