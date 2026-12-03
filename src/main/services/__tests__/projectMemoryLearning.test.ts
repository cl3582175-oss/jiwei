import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { blocks, chatProjects, conversations, messages, notes } from '../../db/schema'
import { v7 as uuidv7 } from 'uuid'
import type { Memory, Proposal } from '@shared/types'
import { openKnowledgeConnection } from '../../db/knowledgeConnection'
import { registerPayloadFunctions } from '../../db/derivedPayloads'
import { jsonToYState } from '../../lib/yjson'
import { createRequestReadSession } from '../ai/requestReadSession'
import { readEvidenceText } from '../ai/evidenceReader'
import { selectedContextHit } from '../ai/selectedContext'
import { createCitationSnapshotter } from '../knowledgeHealth/evidence'
import {
  captureEvidenceDependencies,
  graphEvidenceRoots,
  deriveEvidenceDependencies,
  mergeEvidenceDependencies
} from '../ai/evidenceDependencies'

type ExtractOutput = {
  memories: { op: 'add' | 'update' | 'invalidate'; ref?: string; kind?: 'fact'; content?: string; quote?: string }[]
  reinforced?: string[]
  concepts: { name: string; signal: 'asked' | 'confused' | 'understood'; note?: string }[]
  episode: string | null
}
const fixture = vi.hoisted(() => ({
  directory: '',
  sql: null as Database.Database | null,
  db: null as BetterSQLite3Database | null,
  events: [] as { event: string; payload: unknown }[],
  requests: [] as { prompt: string }[],
  output: { memories: [], concepts: [], episode: null } as ExtractOutput | { preferences: { content: string }[] },
  duringRequest: null as (() => void) | null
}))
vi.mock('electron', () => ({
  app: { getPath: () => fixture.directory, getAppPath: () => process.cwd(), isPackaged: false },
  dialog: {},
  shell: {},
  BrowserWindow: { getAllWindows: () => [] }
}))
vi.mock('electron-log/main', () => ({ default: { info: () => {}, warn: () => {} } }))
vi.mock('../../db', () => ({ onDatabaseClosing: () => () => {}, getDb: () => fixture.db, getSqlite: () => fixture.sql }))
vi.mock('../../events', async (original) => {
  const actual = await original<typeof import('../../events')>()
  return {
    ...actual,
    emit: (event: string, payload: unknown) => {
      fixture.events.push({ event, payload })
      actual.emit(event as keyof import('@shared/types').JiweiEvents, payload as never)
    }
  }
})
vi.mock('../settings', () => ({
  getSettings: () => ({ language: 'zh-CN', ai: { chat: { providerId: 'controlled', model: 'test-model' } } }),
  setSettings: () => {}
}))
vi.mock('../docs', () => ({ listBlocks: (noteId: string) => fixture.db!.select().from(blocks).where(eq(blocks.noteId, noteId)).all() }))
vi.mock('../plugins/registry', () => ({ pluginRegistryRevision: () => 0, enabledPlugins: () => [] }))
vi.mock('../ai/providers', () => ({ getProviderRow: () => ({ modelCaps: '{}', models: '["test-model"]' }) }))
// Keep the extractor, structured schema validation, memory/learner services, Drizzle and SQLite real.
// Only the outbound model request is replaced; no provider or user data can be reached.
vi.mock('../ai/request', () => ({
  createModelRequest: (request: { prompt: string }) => {
    fixture.requests.push(request)
    return {
      generate: async () => {
        fixture.duringRequest?.()
        return { toolCalls: [{ toolName: 'submit', input: fixture.output }], text: JSON.stringify(fixture.output) }
      },
      diagnostics: () => ({}),
      state: {}
    }
  },
  logModelFailure: () => {},
  ModelOutputTruncated: class extends Error {}
}))

import { closeProfileDb, profileDb } from '../../db/profile'
import { induceSkillPreferences, learnFromConversation, recordProposalDecision, reviewFeedback } from '../memoryLearn'
import {
  deleteProjectMemories,
  getMemory,
  listMemories,
  promoteProjectMemories,
  saveMemory,
  setUserProfile,
  skillPreferences,
  userCard
} from '../memory'
import { learnerNote, listConcepts, recordConcept } from '../learner'
import { conversationProject, memoryProjectId } from '../ai/memoryScope'

const PROJECT_A = '11111111-1111-4111-8111-111111111111'
const PROJECT_B = '22222222-2222-4222-8222-222222222222'
const DEFAULT_PROJECT = '33333333-3333-4333-8333-333333333333'

function conversation(id: string, projectId: string | null): void {
  fixture
    .db!.insert(conversations)
    .values({ id, projectId, title: `Title ${id}`, createdAt: 1, updatedAt: 1 })
    .run()
  fixture
    .db!.insert(messages)
    .values({ id: `${id}-user`, conversationId: id, role: 'user', content: 'Study project material', createdAt: 1, updatedAt: 1 })
    .run()
  fixture
    .db!.insert(messages)
    .values({ id: `${id}-reply`, conversationId: id, role: 'assistant', content: 'A reply', createdAt: 2, updatedAt: 2 })
    .run()
}

// Explicit source-free producer fixtures. They are provenance metadata, not a
// claim of model inference or source-byte capture.
function knownEvidence(): Memory['evidence'] {
  return {
    vaultId: 'memory-fixture',
    evidenceDependencies: mergeEvidenceDependencies(uuidv7(), [])
  }
}
function actualAssistantNoteInput(conversationId: string) {
  const connection = fixture.sql!,
    root = { vaultId: 'memory-fixture', entityType: 'note' as const, entityId: 'note' },
    messageId = uuidv7(),
    text = 'MEMORY_ACTUAL_NOTE_SOURCE_SENTINEL'
  connection.prepare('INSERT INTO note_docs(note_id,state,updated_at) VALUES(?,?,1)').run(
    'note',
    Buffer.from(
      jsonToYState({
        type: 'doc',
        content: [
          {
            type: 'cornellRow',
            attrs: { id: 'memory-native-row' },
            content: [
              { type: 'cornellCue', content: [] },
              {
                type: 'cornellBody',
                content: [{ type: 'paragraph', attrs: { id: 'memory-native-paragraph' }, content: [{ type: 'text', text }] }]
              }
            ]
          }
        ]
      })
    )
  )
  const reader = createRequestReadSession(
    { connection, vaultId: root.vaultId },
    {
      requestedHardScope: [root],
      currentSupplements: [root],
      conversationId,
      purpose: 'semantic_judgment',
      sink: { type: 'local' },
      queryEmbeddingSink: null,
      constraints: []
    }
  )
  try {
    const view = readEvidenceText(reader, root),
      snapshot = createCitationSnapshotter(reader)(selectedContextHit(reader, view, view.units[0])),
      graph = captureEvidenceDependencies(reader, messageId, [snapshot])
    connection
      .prepare('UPDATE messages SET id=?,content=?,context=? WHERE id=?')
      .run(messageId, text, JSON.stringify({ evidenceDependencies: graph }), conversationId + '-reply')
    return { messageId, text, graph, root }
  } finally {
    reader.release()
  }
}
function proposal(projectId: string | null, text: string, noteId = 'note'): Proposal {
  const result: Proposal = {
    id: uuidv7(),
    noteId,
    title: 'Test',
    skill: 'test-skill',
    auto: false,
    createdAt: 1,
    ops: [{ op: 'insert_after', blockId: 'block', nodes: [{ type: 'paragraph', content: [{ type: 'text', text }] }] }],
    embeds: {},
    opStatus: ['rejected'],
    status: 'resolved',
    sources: null,
    model: null,
    memoryProjectId: projectId
  }
  fixture
    .sql!.prepare(
      `INSERT INTO proposals(id,note_id,title,ops,op_status,status,created_at)
    VALUES(?,?,?,?,?,'resolved',1) ON CONFLICT(id) DO UPDATE SET note_id=excluded.note_id,ops=excluded.ops`
    )
    .run(
      result.id,
      result.noteId,
      result.title,
      JSON.stringify({ ops: result.ops, evidenceDependencies: { ...knownEvidence()!.evidenceDependencies!, artifactRef: result.id } }),
      '[]'
    )
  return result
}

beforeEach(() => {
  fixture.directory = mkdtempSync(join(tmpdir(), 'jiwei-project-learning-'))
  mkdirSync(join(fixture.directory, 'vault'))
  fixture.sql = openKnowledgeConnection(join(fixture.directory, 'vault', 'jiwei.db'))
  fixture.sql.loadExtension(getLoadablePath())
  registerPayloadFunctions(fixture.sql)
  fixture.db = drizzle(fixture.sql)
  migrate(fixture.db, { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(fixture.directory, 'jiwei-config.json'),
    JSON.stringify({
      dataDir: join(fixture.directory, 'vault'),
      vaults: [{ id: 'memory-fixture', name: 'Controlled fixture', path: join(fixture.directory, 'vault') }]
    })
  )
  fixture.db.insert(notes).values({ id: 'note', title: 'Public note', learnedAt: 1, editedAt: 1, createdAt: 1, updatedAt: 1 }).run()
  for (const [id, memory] of [
    [PROJECT_A, 'project'],
    [PROJECT_B, 'project'],
    [DEFAULT_PROJECT, 'default']
  ] as const) {
    fixture.db.insert(chatProjects).values({ id, name: id, memory, createdAt: 1, updatedAt: 1 }).run()
  }
  fixture.events = []
  fixture.requests = []
  fixture.output = { memories: [], concepts: [], episode: null }
  fixture.duringRequest = null
})
afterEach(() => {
  closeProfileDb()
  fixture.sql?.close()
  rmSync(fixture.directory, { recursive: true, force: true })
})

describe('project-scoped learning', () => {
  it.each(['retained', 'before', 'during'] as const)(
    'screenshot-derived user text keeps its dependency in automatic memory when revoked %s extraction',
    async (timing) => {
      conversation('capture-user', null)
      const input = actualAssistantNoteInput('capture-user'),
        userId = uuidv7(),
        graph = deriveEvidenceDependencies(userId, input.graph),
        text = 'SCREENSHOT_DERIVED_USER_SENTINEL'
      fixture
        .sql!.prepare('UPDATE messages SET id=?,content=?,context=? WHERE id=?')
        .run(userId, text, JSON.stringify({ browserCaptureId: uuidv7(), targets: [], evidenceDependencies: graph }), 'capture-user-user')
      // An interrupted/empty assistant cannot stand in for the actual user input.
      fixture.sql!.prepare("UPDATE messages SET content='',status='error' WHERE id=?").run(input.messageId)
      const revoke = () => fixture.db!.update(notes).set({ aiExcluded: true, userAiExcluded: true }).where(eq(notes.id, 'note')).run()
      fixture.output = {
        memories: [{ op: 'add', kind: 'fact', content: 'SCREENSHOT_LEARNED_MEMORY_SENTINEL' }],
        concepts: [],
        episode: null
      }
      if (timing === 'before') {
        revoke()
        expect(await learnFromConversation('capture-user')).toEqual({ added: 0, concepts: 0, episode: false })
        expect(fixture.requests).toEqual([])
      } else if (timing === 'during') {
        fixture.duringRequest = revoke
        await expect(learnFromConversation('capture-user')).rejects.toThrow('MEMORY_INPUT_UNAVAILABLE')
        expect(listMemories()).toEqual([])
      } else {
        expect(await learnFromConversation('capture-user')).toEqual({ added: 1, concepts: 0, episode: false })
        expect(fixture.requests[0].prompt).toContain(text)
        const learned = listMemories().find((memory) => memory.content === 'SCREENSHOT_LEARNED_MEMORY_SENTINEL')!
        expect(graphEvidenceRoots(learned.evidence!.evidenceDependencies!)).toContainEqual(input.root)
        revoke()
        expect(userCard(true) ?? '').not.toContain(learned.content)
        expect(getMemory(learned.id)?.content).toBe(learned.content)
      }
    }
  )
  it('keeps legacy feedback local without certifying it or sending its unknown output to skill induction', async () => {
    for (let i = 0; i < 3; i++) {
      const output = proposal(null, 'UNKNOWN_FEEDBACK_SENTINEL')
      fixture.sql!.prepare("UPDATE proposals SET ops=json_remove(ops,'$.evidenceDependencies') WHERE id=?").run(output.id)
      recordProposalDecision(output, 0, 'rejected')
    }
    expect(await induceSkillPreferences()).toEqual([])
    expect(fixture.requests).toEqual([])
    expect(profileDb().prepare('SELECT before FROM skill_feedback').all()).toEqual(Array(3).fill({ before: 'UNKNOWN_FEEDBACK_SENTINEL' }))
  })
  it('retains the actual admitted reply dependency in automatic memories and omits revoked replies, candidates and prior episodes from later extraction', async () => {
    conversation('lineage', null)
    const input = actualAssistantNoteInput('lineage')
    fixture.output = {
      memories: [{ op: 'add', kind: 'fact', content: 'LEARNED_NOTE_MEMORY_SENTINEL' }],
      concepts: [],
      episode: 'LEARNED_NOTE_EPISODE_SENTINEL'
    }
    expect(await learnFromConversation('lineage')).toEqual({ added: 1, concepts: 0, episode: true })
    expect(fixture.requests[0].prompt).toContain(input.text)
    const learned = listMemories().find((memory) => memory.kind === 'fact')!
    expect(graphEvidenceRoots(learned.evidence!.evidenceDependencies!)).toContainEqual(input.root)
    expect(userCard(true)).toContain(learned.content)
    fixture.db!.update(notes).set({ aiExcluded: true, userAiExcluded: true }).where(eq(notes.id, 'note')).run()
    fixture
      .db!.insert(messages)
      .values({
        id: uuidv7(),
        conversationId: 'lineage',
        role: 'user',
        content: 'An independent later message',
        createdAt: 3,
        updatedAt: 3
      })
      .run()
    fixture.requests = []
    fixture.output = { memories: [], concepts: [], episode: null }
    await learnFromConversation('lineage')
    expect(fixture.requests).toHaveLength(1)
    expect(fixture.requests[0].prompt).not.toContain(input.text)
    expect(fixture.requests[0].prompt).not.toContain('LEARNED_NOTE_')
    expect(userCard(true) ?? '').not.toContain('LEARNED_NOTE_')
    expect(getMemory(learned.id)?.content).toBe(learned.content)
    expect(fixture.sql!.prepare('SELECT content FROM messages WHERE id=?').get(input.messageId)).toEqual({ content: input.text })
  })

  it('rejects automatic memory results if actual note provenance is revoked during the model await', async () => {
    conversation('revoked-pending', null)
    actualAssistantNoteInput('revoked-pending')
    fixture.output = {
      memories: [{ op: 'add', kind: 'fact', content: 'MUST_NOT_SAVE_STALE_MEMORY' }],
      concepts: [],
      episode: 'MUST_NOT_SAVE_STALE_EPISODE'
    }
    fixture.duringRequest = () =>
      fixture.db!.update(notes).set({ aiExcluded: true, userAiExcluded: true }).where(eq(notes.id, 'note')).run()
    await expect(learnFromConversation('revoked-pending')).rejects.toThrow('MEMORY_INPUT_UNAVAILABLE')
    expect(listMemories()).toEqual([])
    expect(profileDb().prepare('SELECT * FROM extract_state').all()).toEqual([])
  })

  it('omits unknown legacy assistant text and unverified pointed quotes before the automatic model request', async () => {
    conversation('legacy-lineage', null)
    fixture.db!.update(messages).set({ content: 'LEGACY_ASSISTANT_MEMORY_SENTINEL' }).where(eq(messages.id, 'legacy-lineage-reply')).run()
    fixture
      .db!.update(messages)
      .set({ context: JSON.stringify({ targets: [{ quote: 'UNVERIFIED_POINTED_MEMORY_SENTINEL' }] }) })
      .where(eq(messages.id, 'legacy-lineage-user'))
      .run()
    await learnFromConversation('legacy-lineage')
    expect(fixture.requests).toHaveLength(1)
    expect(fixture.requests[0].prompt).not.toContain('LEGACY_ASSISTANT_MEMORY_SENTINEL')
    expect(fixture.requests[0].prompt).not.toContain('UNVERIFIED_POINTED_MEMORY_SENTINEL')
  })

  it.each(['mail_read', 'mcp_call'])(
    'omits an old complete %s reply from automatic learning while retaining its local text',
    async (tool) => {
      conversation('old-opaque-input', null)
      const input = actualAssistantNoteInput('old-opaque-input')
      fixture
        .db!.update(messages)
        .set({ steps: JSON.stringify([{ id: 'actual-recorded-external-input', tool, status: 'done' }]) })
        .where(eq(messages.id, input.messageId))
        .run()
      await learnFromConversation('old-opaque-input')
      expect(fixture.requests).toHaveLength(1)
      expect(fixture.requests[0].prompt).not.toContain(input.text)
      expect(fixture.db!.select().from(messages).where(eq(messages.id, input.messageId)).get()?.content).toBe(input.text)
      expect(listMemories()).toEqual([])
    }
  )

  it('keeps an old unversioned complete reply out of automatic learning without depending on recorded tool steps', async () => {
    conversation('old-unversioned-input', null)
    const input = actualAssistantNoteInput('old-unversioned-input')
    fixture
      .sql!.prepare("UPDATE messages SET context=json_remove(context,'$.evidenceDependencies.inputProtocol') WHERE id=?")
      .run(input.messageId)
    const stored = fixture.sql!.prepare('SELECT content,context,steps FROM messages WHERE id=?').get(input.messageId)
    await learnFromConversation('old-unversioned-input')
    expect(fixture.requests).toHaveLength(1)
    expect(fixture.requests[0].prompt).not.toContain(input.text)
    expect(fixture.sql!.prepare('SELECT content,context,steps FROM messages WHERE id=?').get(input.messageId)).toEqual(stored)
    expect(listMemories()).toEqual([])
  })

  it('resolves only live project membership and leaves ordinary and default-memory conversations global', () => {
    conversation('a', PROJECT_A)
    conversation('ordinary', null)
    conversation('default', DEFAULT_PROJECT)
    expect(memoryProjectId('a')).toBe(PROJECT_A)
    expect(conversationProject('a')?.name).toBe(PROJECT_A)
    expect(memoryProjectId('ordinary')).toBeNull()
    expect(memoryProjectId('default')).toBeNull()
    expect(conversationProject('default')?.id).toBe(DEFAULT_PROJECT)
    expect(conversationProject('missing')).toBeNull()
    fixture.db!.update(chatProjects).set({ deletedAt: 10 }).where(eq(chatProjects.id, PROJECT_A)).run()
    expect(conversationProject('a')).toBeNull()
    expect(memoryProjectId('a')).toBeNull()
  })

  it('does not extract dangling project conversations or soft-deleted conversations', async () => {
    conversation('a', PROJECT_A)
    conversation('deleted', null)
    fixture.db!.update(chatProjects).set({ deletedAt: 10 }).where(eq(chatProjects.id, PROJECT_A)).run()
    fixture.db!.update(conversations).set({ deletedAt: 10 }).where(eq(conversations.id, 'deleted')).run()
    expect(await learnFromConversation('a')).toEqual({ added: 0, concepts: 0, episode: false })
    expect(await learnFromConversation('deleted')).toEqual({ added: 0, concepts: 0, episode: false })
    expect(fixture.requests).toEqual([])
  })

  it('uses only project candidates and episodes, persists learned content locally, and redacts global concept evidence', async () => {
    conversation('a', PROJECT_A)
    setUserProfile({ avoid: 'PROFILE-AVOID' })
    saveMemory({ kind: 'fact', content: 'GLOBAL-CANDIDATE' }, 'ai', knownEvidence())
    saveMemory({ kind: 'fact', content: 'PROJECT-A-CANDIDATE', projectId: PROJECT_A }, 'ai', knownEvidence())
    saveMemory({ kind: 'fact', content: 'PROJECT-B-CANDIDATE', projectId: PROJECT_B }, 'ai', knownEvidence())
    saveMemory({ kind: 'episode', key: 'conv:a', content: 'GLOBAL-EPISODE' }, 'ai', knownEvidence())
    saveMemory({ kind: 'episode', key: 'conv:a', content: 'PROJECT-A-EPISODE', projectId: PROJECT_A }, 'ai', knownEvidence())
    fixture.output = {
      memories: [{ op: 'add', kind: 'fact', content: 'PROJECT-A-LEARNED', quote: 'PROJECT-A-QUOTE' }],
      concepts: [{ name: '条件概率', signal: 'confused', note: 'PROJECT-A-CONCEPT-SECRET' }],
      episode: 'PROJECT-A-NEW-EPISODE'
    }
    fixture.events = []
    expect(await learnFromConversation('a')).toEqual({ added: 1, concepts: 1, episode: true })
    const prompt = fixture.requests[0].prompt
    expect(prompt).toContain('PROFILE-AVOID')
    expect(prompt).toContain('PROJECT-A-CANDIDATE')
    expect(prompt).toContain('PROJECT-A-EPISODE')
    expect(prompt).not.toContain('GLOBAL-')
    expect(prompt).not.toContain('PROJECT-B-')
    expect(listMemories({ projectId: PROJECT_A }).map((row) => row.content)).toEqual(
      expect.arrayContaining(['PROJECT-A-LEARNED', 'PROJECT-A-NEW-EPISODE'])
    )
    expect(userCard(true)).not.toContain('PROJECT-A-')
    expect(listConcepts()[0]).toMatchObject({ name: '条件概率', confused: 1, note: null })
    expect(learnerNote('条件概率', true)).not.toContain('PROJECT-A-CONCEPT-SECRET')
    expect(JSON.stringify(profileDb().prepare('SELECT evidence FROM concept_events').all())).not.toContain('PROJECT-A-CONCEPT-SECRET')
    expect(JSON.stringify(fixture.events)).not.toContain('PROJECT-A-')
    recordConcept('条件概率', 'confused', { conversationId: 'a', note: 'Duplicate private note' })
    expect(listConcepts()[0].confused).toBe(1)
  })

  it('keeps default-memory projects on the ordinary global learning path', async () => {
    conversation('default', DEFAULT_PROJECT)
    saveMemory({ kind: 'fact', content: 'GLOBAL-CANDIDATE' }, 'ai', knownEvidence())
    saveMemory({ kind: 'fact', content: 'PROJECT-A-CANDIDATE', projectId: PROJECT_A }, 'ai', knownEvidence())
    fixture.output = { memories: [{ op: 'add', kind: 'fact', content: 'GLOBAL-LEARNED' }], concepts: [], episode: 'GLOBAL-LEARNED-EPISODE' }
    expect(await learnFromConversation('default')).toEqual({ added: 1, concepts: 0, episode: true })
    expect(fixture.requests[0].prompt).toContain('GLOBAL-CANDIDATE')
    expect(fixture.requests[0].prompt).not.toContain('PROJECT-A-CANDIDATE')
    expect(listMemories().map((row) => row.content)).toEqual(expect.arrayContaining(['GLOBAL-LEARNED', 'GLOBAL-LEARNED-EPISODE']))
  })

  it('applies updates, invalidations, and reinforcement only to references in the current project', async () => {
    conversation('a', PROJECT_A)
    const global = saveMemory({ kind: 'fact', content: 'GLOBAL-UNCHANGED' }, 'ai', knownEvidence())
    const b = saveMemory({ kind: 'fact', content: 'PROJECT-B-UNCHANGED', projectId: PROJECT_B }, 'ai', knownEvidence())
    const a = saveMemory({ kind: 'fact', content: 'PROJECT-A-OLD', projectId: PROJECT_A, pinned: false }, 'ai', knownEvidence())
    const archived = saveMemory({ kind: 'fact', content: 'PROJECT-A-INVALIDATE', projectId: PROJECT_A }, 'ai', knownEvidence())
    profileDb().prepare('UPDATE memories SET use_count = 10 WHERE id = ?').run(a.id)
    fixture.output = {
      memories: [
        { op: 'update', ref: 'm1', content: 'PROJECT-A-UPDATED' },
        { op: 'invalidate', ref: 'm2' },
        { op: 'update', ref: 'm99', content: 'INVENTED' }
      ],
      reinforced: ['m1', 'm99'],
      concepts: [],
      episode: null
    }
    await learnFromConversation('a')
    expect(getMemory(a.id)).toMatchObject({ content: 'PROJECT-A-UPDATED', projectId: PROJECT_A, useCount: 11 })
    expect(getMemory(archived.id)?.status).toBe('archived')
    expect(getMemory(global.id)?.content).toBe('GLOBAL-UNCHANGED')
    expect(getMemory(b.id)?.content).toBe('PROJECT-B-UNCHANGED')
  })

  it.each(['project deleted', 'conversation deleted', 'conversation moved', 'mode changed'])(
    'discards extraction when %s while the model result is pending',
    async (change) => {
      conversation('a', PROJECT_A)
      fixture.output = { memories: [{ op: 'add', kind: 'fact', content: 'STALE-SECRET' }], concepts: [], episode: 'STALE-EPISODE' }
      fixture.duringRequest = () => {
        if (change === 'project deleted')
          fixture.db!.update(chatProjects).set({ deletedAt: 10 }).where(eq(chatProjects.id, PROJECT_A)).run()
        if (change === 'conversation deleted')
          fixture.db!.update(conversations).set({ deletedAt: 10 }).where(eq(conversations.id, 'a')).run()
        if (change === 'conversation moved')
          fixture.db!.update(conversations).set({ projectId: PROJECT_B }).where(eq(conversations.id, 'a')).run()
        if (change === 'mode changed')
          fixture.db!.update(chatProjects).set({ memory: 'default' }).where(eq(chatProjects.id, PROJECT_A)).run()
      }
      expect(await learnFromConversation('a')).toEqual({ added: 0, concepts: 0, episode: false })
      expect(profileDb().prepare('SELECT content FROM memories').all()).toEqual([])
      expect(profileDb().prepare('SELECT * FROM extract_state').all()).toEqual([])
    }
  )

  it('uses project evidence only for mastery counters while preserving a prior global concept note', () => {
    conversation('global', null)
    conversation('a', PROJECT_A)
    recordConcept('条件概率', 'asked', { conversationId: 'global', note: 'GLOBAL-CONCEPT-NOTE' })
    recordConcept('条件概率', 'confused', { conversationId: 'a', note: 'PRIVATE-CONCEPT-NOTE' })
    expect(listConcepts()[0]).toMatchObject({ asked: 1, confused: 1, note: 'GLOBAL-CONCEPT-NOTE' })
    expect(JSON.stringify(profileDb().prepare('SELECT evidence FROM concept_events').all())).not.toContain('PRIVATE-CONCEPT-NOTE')
  })

  it('keeps rejected proposal samples and induced skill preferences within their originating scope', async () => {
    for (let index = 0; index < 3; index++) recordProposalDecision(proposal(PROJECT_A, 'PROJECT-A-SAMPLE'), 0, 'rejected')
    fixture.output = { preferences: [{ content: 'PROJECT-A-SKILL-LEARNED' }] }
    const learned = await induceSkillPreferences()
    expect(learned).toHaveLength(1)
    expect(learned[0].projectId).toBe(PROJECT_A)
    expect(skillPreferences('test-skill')).toEqual([])
    expect(skillPreferences('test-skill', { projectId: PROJECT_A })).toEqual(['PROJECT-A-SKILL-LEARNED'])
    expect(profileDb().prepare('SELECT DISTINCT project_id FROM skill_feedback').all()).toEqual([{ project_id: PROJECT_A }])
    expect(JSON.stringify(fixture.events)).not.toContain('PROJECT-A-SKILL-LEARNED')
  })

  it('does not pool skill samples across scopes or include other scopes in the induction prompt', async () => {
    saveMemory({ kind: 'skill', skill: 'test-skill', content: 'GLOBAL-SKILL-EXISTING' }, 'ai', knownEvidence())
    saveMemory({ kind: 'skill', skill: 'test-skill', content: 'A-SKILL-EXISTING', projectId: PROJECT_A }, 'ai', knownEvidence())
    saveMemory({ kind: 'skill', skill: 'test-skill', content: 'B-SKILL-EXISTING', projectId: PROJECT_B }, 'ai', knownEvidence())
    for (let index = 0; index < 2; index++) {
      recordProposalDecision(proposal(null, 'GLOBAL-SAMPLE'), 0, 'rejected')
      recordProposalDecision(proposal(PROJECT_A, 'A-PRIVATE-SAMPLE'), 0, 'rejected')
      recordProposalDecision(proposal(PROJECT_B, 'B-PRIVATE-SAMPLE'), 0, 'rejected')
    }
    expect(await induceSkillPreferences()).toEqual([])
    expect(fixture.requests).toEqual([])
    recordProposalDecision(proposal(PROJECT_A, 'A-PRIVATE-SAMPLE'), 0, 'rejected')
    fixture.output = { preferences: [{ content: 'A-SKILL-LEARNED' }] }
    expect(await induceSkillPreferences()).toHaveLength(1)
    expect(fixture.requests[0].prompt).toContain('A-PRIVATE-SAMPLE')
    expect(fixture.requests[0].prompt).toContain('A-SKILL-EXISTING')
    expect(fixture.requests[0].prompt).not.toContain('B-')
    expect(fixture.requests[0].prompt).not.toContain('GLOBAL-')
    expect((profileDb().prepare('SELECT COUNT(*) AS n FROM skill_feedback WHERE consumed_at IS NULL').get() as { n: number }).n).toBe(4)
  })

  it.each(['deleted', 'promoted'])('discards an induced preference if its project is %s during the request', async (change) => {
    for (let index = 0; index < 3; index++) recordProposalDecision(proposal(PROJECT_A, 'PRIVATE-SAMPLE'), 0, 'rejected')
    fixture.output = { preferences: [{ content: 'STALE-SKILL-PREFERENCE' }] }
    fixture.duringRequest = () => {
      if (change === 'deleted') {
        deleteProjectMemories(PROJECT_A)
        fixture.db!.update(chatProjects).set({ deletedAt: 10 }).where(eq(chatProjects.id, PROJECT_A)).run()
      } else {
        promoteProjectMemories(PROJECT_A)
        fixture.db!.update(chatProjects).set({ memory: 'default' }).where(eq(chatProjects.id, PROJECT_A)).run()
      }
    }
    expect(await induceSkillPreferences()).toEqual([])
    expect(profileDb().prepare('SELECT content FROM memories').all()).toEqual([])
  })

  it('does not record proposal feedback from a currently private derived note', () => {
    fixture.db!.update(notes).set({ aiExcluded: true }).where(eq(notes.id, 'note')).run()
    recordProposalDecision(proposal(null, 'PROJECT-PRIVATE-OUTPUT'), 0, 'rejected')
    expect(profileDb().prepare('SELECT * FROM skill_feedback').all()).toEqual([])
  })

  it('discards pending feedback before reading a later private rewrite of the accepted block', () => {
    recordProposalDecision(proposal(null, 'PUBLIC-OUTPUT'), 0, 'accepted', ['block'])
    fixture
      .db!.insert(blocks)
      .values({
        id: 'block',
        noteId: 'note',
        kind: 'paragraph',
        section: 'body',
        rowId: null,
        position: 0,
        text: 'PROJECT-PRIVATE-REWRITE',
        hash: 'controlled',
        createdAt: 1,
        updatedAt: 2
      })
      .run()
    fixture.db!.update(notes).set({ aiExcluded: true }).where(eq(notes.id, 'note')).run()

    expect(reviewFeedback(Date.now(), true)).toBe(0)
    const sample = profileDb().prepare('SELECT kind,before,after,consumed_at FROM skill_feedback').get()
    expect(sample).toMatchObject({ kind: 'lost', before: '', after: null, consumed_at: expect.any(Number) })
    expect(JSON.stringify(sample)).not.toContain('PROJECT-PRIVATE')
  })

  it.each([null, PROJECT_A])('discards already edited feedback after its note becomes private in memory scope %s', async (projectId) => {
    for (let index = 0; index < 3; index++) recordProposalDecision(proposal(projectId, 'PUBLIC-OUTPUT'), 0, 'rejected')
    profileDb().prepare("UPDATE skill_feedback SET kind='edited',after='PROJECT-PRIVATE-REWRITE'").run()
    fixture.db!.update(notes).set({ aiExcluded: true }).where(eq(notes.id, 'note')).run()
    fixture.output = { preferences: [{ content: 'MUST-NOT-BE-LEARNED' }] }

    expect(await induceSkillPreferences()).toEqual([])
    expect(fixture.requests).toEqual([])
    expect(profileDb().prepare('SELECT COUNT(*) AS n FROM skill_feedback WHERE consumed_at IS NULL').get()).toEqual({ n: 0 })
    expect(JSON.stringify(profileDb().prepare('SELECT before,after FROM skill_feedback').all())).not.toContain('PROJECT-PRIVATE')
    expect(profileDb().prepare('SELECT content FROM memories').all()).toEqual([])
  })

  it('induces from remaining public samples without sending samples of a private note', async () => {
    fixture.db!.insert(notes).values({ id: 'public', title: 'Public control', learnedAt: 1, editedAt: 1, createdAt: 1, updatedAt: 1 }).run()
    for (let index = 0; index < 3; index++) {
      recordProposalDecision(proposal(null, 'PROJECT-PRIVATE-SAMPLE'), 0, 'rejected')
      recordProposalDecision(proposal(null, 'PUBLIC-SAMPLE', 'public'), 0, 'rejected')
    }
    fixture.db!.update(notes).set({ aiExcluded: true }).where(eq(notes.id, 'note')).run()
    fixture.output = { preferences: [{ content: 'PUBLIC-LEARNED-PREFERENCE' }] }

    expect(await induceSkillPreferences()).toHaveLength(1)
    expect(fixture.requests).toHaveLength(1)
    expect(fixture.requests[0].prompt).toContain('PUBLIC-SAMPLE')
    expect(fixture.requests[0].prompt).not.toContain('PROJECT-PRIVATE')
    expect(skillPreferences('test-skill')).toEqual(['PUBLIC-LEARNED-PREFERENCE'])
  })

  it('discards the induced result if its source note becomes private while the request is pending', async () => {
    for (let index = 0; index < 3; index++) recordProposalDecision(proposal(null, 'PUBLIC-SAMPLE'), 0, 'rejected')
    fixture.output = { preferences: [{ content: 'STALE-PRIVATE-PREFERENCE' }] }
    fixture.duringRequest = () => fixture.db!.update(notes).set({ aiExcluded: true }).where(eq(notes.id, 'note')).run()

    expect(await induceSkillPreferences()).toEqual([])
    expect(profileDb().prepare('SELECT content FROM memories').all()).toEqual([])
    expect(profileDb().prepare('SELECT COUNT(*) AS n FROM skill_feedback WHERE consumed_at IS NULL').get()).toEqual({ n: 0 })
  })
})
