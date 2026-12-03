import { INPUT_LINEAGE_PROTOCOL } from '@shared/ragCore'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import * as Y from 'yjs'
const fixture = vi.hoisted(() => ({ dir: '', connection: null as Database.Database | null }))
vi.mock('electron', () => ({
  app: { getPath: () => fixture.dir, getAppPath: () => process.cwd(), getLocale: () => 'en', isPackaged: false, on() {}, once() {} },
  ipcMain: { on() {}, handle() {} },
  BrowserWindow: { getAllWindows: () => [] }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../../db', async (original) => ({
  ...(await original<object>()),
  getSqlite: () => fixture.connection,
  getDb: () => drizzle(fixture.connection!)
}))
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { registerPayloadFunctions, payloadHash } from '../../../db/derivedPayloads'
import { jsonToYState } from '../../../lib/yjson'
import { addAttachmentOrigins } from '../../../lib/attachmentOrigins'
import { readNoteInputProvenance } from '../evidenceDependencyRead'
import { publishSelectedCorpus } from './selectedRetrievalFixture'
import { createRequestReadSession, createNoteFromReadSession, type RequestReadSession } from '../requestReadSession'
import { readEvidenceText } from '../evidenceReader'
import { selectedContextHit } from '../selectedContext'
import { createCitationSnapshotter } from '../../knowledgeHealth/evidence'
import {
  captureEvidenceDependencies,
  graphEvidenceRoots,
  messageEvidenceDependencies,
  historyEvidenceDependenciesReadable,
  noteEvidenceDependencyGraphs,
  deriveEvidenceDependencies,
  mergeEvidenceDependencies,
  captureRootMetadataDependencies
} from '../evidenceDependencies'
import { protectProposalEvidence } from '../../attachmentDerived'
import { canUseNote, privateAttachmentsOf } from '../../notePrivacy'
import * as noteStoredState from '../../noteStoredState'
import { createKnowledgeAccess } from '../../knowledgeHealth/access'
import { replaceDoc, loadDoc, stateToJSON } from '../../docs'
import { chatStorage } from '../chatStorage'
import { closeProfileDb, profileDb } from '../../../db/profile'
import { saveMemory, userCard, searchMemories, skillPreferences, getMemory, listMemories } from '../../memory'
import { memoryEvidenceGraph } from '../../memoryEvidence'
import { saveAnswer } from '../../saveAnswer'
import { buildTools, registerEvidenceHits, includeMemoryEvidence, assertSessionMemoryCurrent, type AgentSession } from '../tools'
import { recordConcept, learnerNote, listConcepts } from '../../learner'

const vaultId = 'dependency-vault',
  source = { vaultId, entityType: 'source' as const, entityId: 'original' },
  text = 'ACTUAL_SELECTED_DEPENDENCY_SENTINEL'
let connection: Database.Database
const readers: RequestReadSession[] = []
beforeEach(() => {
  fixture.dir = mkdtempSync(join(tmpdir(), 'jiwei-dependency-'))
  mkdirSync(join(fixture.dir, 'vault'))
  connection = openKnowledgeConnection(join(fixture.dir, 'vault', 'jiwei.db'))
  fixture.connection = connection
  connection.loadExtension(getLoadablePath())
  registerPayloadFunctions(connection)
  connection.pragma('foreign_keys=ON')
  migrate(drizzle(connection), { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(fixture.dir, 'jiwei-config.json'),
    JSON.stringify({ dataDir: join(fixture.dir, 'vault'), vaults: [{ id: vaultId, path: join(fixture.dir, 'vault'), name: 'Fixture' }] })
  )
  connection.exec(
    "INSERT INTO conversations(id,incognito,created_at,updated_at) VALUES('owner',0,1,1),('other',0,1,1); INSERT INTO sources(id,title,kind,space,ai_excluded,accessed_at,created_at,updated_at) VALUES('original','Original','file','library',0,1,1,1)"
  )
  connection
    .prepare(
      "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES('original-segment','original',0,'paragraph','{}',?,?,1,1)"
    )
    .run(text, payloadHash(text))
  for (const id of ['middle', 'final']) {
    connection
      .prepare(
        "INSERT INTO notes(id,title,doc_version,learned_at,edited_at,created_at,updated_at) VALUES(?,'Local derived note',1,1,1,1,1)"
      )
      .run(id)
    connection.prepare('INSERT INTO note_docs(note_id,state,updated_at) VALUES(?,?,1)').run(
      id,
      Buffer.from(
        jsonToYState({
          type: 'doc',
          content: [
            {
              type: 'cornellRow',
              attrs: { id: id + '-row' },
              content: [
                { type: 'cornellCue', content: [] },
                {
                  type: 'cornellBody',
                  content: [{ type: 'paragraph', attrs: { id: id + '-block' }, content: [{ type: 'text', text: 'LOCAL_DERIVED_BODY' }] }]
                }
              ]
            }
          ]
        })
      )
    )
  }
  publishSelectedCorpus(connection, vaultId, [{ root: source, units: [{ nativeId: 'original-segment', text }] }])
})
afterEach(() => {
  readers.splice(0).forEach((reader) => reader.release())
  closeProfileDb()
  chatStorage(connection).close()
  connection.close()
  rmSync(fixture.dir, { recursive: true, force: true })
})
function captured(root = source as { vaultId: string; entityType: 'note' | 'source'; entityId: string }) {
  const reader = createRequestReadSession(
    { connection, vaultId },
    {
      requestedHardScope: [root],
      currentSupplements: [root],
      conversationId: 'owner',
      purpose: 'semantic_judgment',
      sink: { type: 'local' },
      queryEmbeddingSink: null,
      constraints: []
    }
  )
  readers.push(reader)
  const view = readEvidenceText(reader, root),
    snapshot = createCitationSnapshotter(reader)(selectedContextHit(reader, view, view.units[0]))
  return { reader, snapshot, graph: captureEvidenceDependencies(reader, uuidv7(), [snapshot]) }
}
function attach(noteId: string, graph: ReturnType<typeof captured>['graph']) {
  const id = uuidv7()
  connection
    .prepare(
      "INSERT INTO proposals(id,note_id,title,ops,op_status,status,created_at) VALUES(?,?,'Actual local proposal','{\"ops\":[]}','[]','pending',1)"
    )
    .run(id, noteId)
  protectProposalEvidence(id, graph)
  return id
}

it.each(['mail_list', 'mail_read', 'mcp__old_server__read', 'mcp_call', 'mcp_find_tools', 'legacy_custom_remote', 'malformed_steps'])(
  'T056 actual stored %s observations override an old complete flag without discarding its known source ancestors or writing history',
  (tool) => {
    const input = captured(),
      id = input.graph.artifactRef,
      context = JSON.stringify({ evidenceDependencies: input.graph }),
      steps =
        tool === 'malformed_steps'
          ? '{'
          : JSON.stringify([
              {
                id: 'actual-old-step',
                tool,
                status: 'done',
                ...(tool === 'legacy_custom_remote' ? { server: 'Stored external server' } : {})
              }
            ])
    connection
      .prepare(
        "INSERT INTO messages(id,conversation_id,role,content,context,steps,status,created_at,updated_at) VALUES(?,'owner','assistant','LOCAL_OLD_BODY',?,?,'done',1,1)"
      )
      .run(id, context, steps)
    const before = connection.prepare('SELECT total_changes() n').get(),
      graph = messageEvidenceDependencies(context, id, connection)
    expect(graph?.completeness).toBe('legacy_unknown')
    expect(graph?.dependencies).toEqual(input.graph.dependencies)
    expect(historyEvidenceDependenciesReadable(context, 'owner', connection)).toBe(false)
    expect(historyEvidenceDependenciesReadable(context, 'owner', connection, true)).toBe(true)
    expect(connection.prepare('SELECT content,context,steps FROM messages WHERE id=?').get(id)).toEqual({
      content: 'LOCAL_OLD_BODY',
      context,
      steps
    })
    expect(connection.prepare('SELECT total_changes() n').get()).toEqual(before)
    connection.prepare("UPDATE sources SET ai_excluded=1 WHERE id='original'").run()
    expect(historyEvidenceDependenciesReadable(context, 'owner', connection, true)).toBe(false)
  }
)

it.each([true, false])(
  'T056 a stored unversioned derived note cannot use an old complete flag or its artifact parent as proof (message retained=%s)',
  (retained) => {
    const { graph } = captured(),
      messageId = graph.artifactRef,
      proposalId = uuidv7(),
      legacy = JSON.parse(JSON.stringify(graph))
    delete legacy.inputProtocol
    const context = JSON.stringify({ evidenceDependencies: legacy })
    connection
      .prepare(
        "INSERT INTO messages(id,conversation_id,role,content,context,status,created_at,updated_at) VALUES(?,'owner','assistant','OLD_UNPROVEN_MODEL_OUTPUT',?,'done',1,1)"
      )
      .run(messageId, context)
    const copy = {
        ...legacy,
        artifactRef: proposalId,
        dependencies: [
          ...legacy.dependencies.map((dependency: (typeof graph.dependencies)[number]) => ({ ...dependency, artifactRef: proposalId })),
          {
            id: uuidv7(),
            artifactRef: proposalId,
            parent: { type: 'artifact', artifactRef: messageId },
            purpose: 'persistence',
            authorizationContext: null,
            policyEpoch: null,
            state: 'valid'
          }
        ]
      },
      ops = JSON.stringify({ ops: [], evidenceDependencies: copy })
    connection
      .prepare(
        "INSERT INTO proposals(id,note_id,title,ops,op_status,status,created_at) VALUES(?,'middle','Existing legacy copy',?,'[]','pending',1)"
      )
      .run(proposalId, ops)
    if (!retained) connection.prepare('DELETE FROM messages WHERE id=?').run(messageId)
    const before = connection.prepare('SELECT total_changes() n').get()
    expect(canUseNote('middle', 'owner', connection)).toBe(false)
    expect(noteEvidenceDependencyGraphs(connection, 'middle')[0].dependencies).toEqual(copy.dependencies)
    expect(historyEvidenceDependenciesReadable(context, 'owner', connection, true)).toBe(true)
    expect(connection.prepare('SELECT ops FROM proposals WHERE id=?').get(proposalId)).toEqual({ ops })
    expect(connection.prepare('SELECT total_changes() n').get()).toEqual(before)
  }
)

it.each(['source_read', 'mail_read_denied'])('T056 a genuine source-only or denied built-in observation remains reusable (%s)', (kind) => {
  const input = captured(),
    id = input.graph.artifactRef,
    context = JSON.stringify({ evidenceDependencies: input.graph }),
    steps = JSON.stringify([
      {
        id: 'ordinary-step',
        tool: kind === 'mail_read_denied' ? 'mail_read' : kind,
        status: kind === 'mail_read_denied' ? 'denied' : 'done'
      }
    ])
  connection
    .prepare(
      "INSERT INTO messages(id,conversation_id,role,content,context,steps,status,created_at,updated_at) VALUES(?,'owner','assistant','VALID_LOCAL_SOURCE_ANSWER',?,?,'done',1,1)"
    )
    .run(id, context, steps)
  expect(messageEvidenceDependencies(context, id, connection)).toEqual(input.graph)
  expect(historyEvidenceDependenciesReadable(context, 'owner', connection)).toBe(true)
})

it.each(
  (['same-owner', 'copy', 'merge', 'capture'] as const).flatMap((operation) =>
    [undefined, 'input-lineage-v1' as const, 'input-lineage-v2' as const, 'input-lineage-v3' as const].map((protocol) => ({
      operation,
      protocol
    }))
  )
)(
  'T056 $operation cannot upgrade a deserialized old complete closure (protocol=$protocol) even when every known root is allowed',
  ({ operation, protocol }) => {
    const { graph, reader } = captured(),
      { inputProtocol: _protocol, ...unversioned } = graph,
      legacy = { ...unversioned, ...(protocol ? { inputProtocol: protocol } : {}) },
      restored = JSON.parse(JSON.stringify(legacy)),
      next =
        operation === 'same-owner'
          ? deriveEvidenceDependencies(graph.artifactRef, restored)
          : operation === 'copy'
            ? deriveEvidenceDependencies(uuidv7(), restored)
            : operation === 'merge'
              ? mergeEvidenceDependencies(uuidv7(), [graph, restored])
              : captureEvidenceDependencies(reader, uuidv7(), [], [restored])
    expect(next.completeness).toBe('legacy_unknown')
    expect(next.dependencies.some((dependency) => JSON.stringify(dependency.parent) === JSON.stringify(graph.dependencies[0].parent))).toBe(
      true
    )
    const context = JSON.stringify({ evidenceDependencies: next })
    expect(historyEvidenceDependenciesReadable(context, 'owner', connection)).toBe(false)
    expect(historyEvidenceDependenciesReadable(context, 'owner', connection, true)).toBe(true)
    expect(() => graphEvidenceRoots(restored)).toThrow('EVIDENCE_DEPENDENCY_UNKNOWN')
    expect(restored).toEqual(legacy)
    expect(legacy.completeness).toBe('complete')
  }
)

it.each(
  (['input-lineage-v1', 'input-lineage-v2', 'input-lineage-v3'] as const).flatMap((protocol) =>
    [false, true].map((source) => ({ protocol, source }))
  )
)(
  'T056 a $protocol complete closure is readable only as unknown without rewriting its known roots (source=$source)',
  ({ protocol, source }) => {
    const input = captured(),
      graph = source ? input.graph : mergeEvidenceDependencies(uuidv7(), []),
      legacy = { ...graph, inputProtocol: protocol },
      context = JSON.stringify({ evidenceDependencies: legacy }),
      before = connection.prepare('SELECT total_changes() n').get(),
      projected = messageEvidenceDependencies(context)!
    expect(projected.completeness).toBe('legacy_unknown')
    expect(projected.dependencies).toEqual(legacy.dependencies)
    expect(projected.inputProtocol).toBe(protocol)
    expect(historyEvidenceDependenciesReadable(context, 'owner', connection)).toBe(false)
    expect(historyEvidenceDependenciesReadable(context, 'owner', connection, true)).toBe(true)
    expect(connection.prepare('SELECT total_changes() n').get()).toEqual(before)
    expect(JSON.parse(context).evidenceDependencies).toEqual(legacy)
  }
)

it('T056 current root metadata and its copies survive JSON restore without inventing stored message parents', () => {
  const primitive = captureRootMetadataDependencies(
      { connection, vaultId },
      uuidv7(),
      source,
      { title: 'Original', view: 'source_metadata' },
      'owner'
    ),
    copied = mergeEvidenceDependencies(uuidv7(), [JSON.parse(JSON.stringify(primitive))]),
    context = JSON.stringify({ evidenceDependencies: copied })
  expect(primitive).toMatchObject({ completeness: 'complete', inputProtocol: INPUT_LINEAGE_PROTOCOL })
  expect(copied.dependencies.some((dependency) => dependency.parent.type === 'artifact')).toBe(true)
  expect(connection.prepare('SELECT 1 FROM messages WHERE id=?').get(primitive.artifactRef)).toBeUndefined()
  expect(historyEvidenceDependenciesReadable(context, 'owner', connection)).toBe(true)
  connection.prepare("UPDATE sources SET ai_excluded=1 WHERE id='original'").run()
  expect(historyEvidenceDependenciesReadable(context, 'owner', connection)).toBe(false)
})

it.each([true, false])(
  'T056 an invalid stored graph cannot become a graph-free local save and lose its ancestors (root revoked=%s)',
  (revoked) => {
    const { graph } = captured(),
      id = graph.artifactRef,
      context = JSON.stringify({ evidenceDependencies: { ...graph, unsupportedField: 'CORRUPT_CLOSURE_SENTINEL' } })
    connection
      .prepare(
        "INSERT INTO messages(id,conversation_id,role,content,context,status,created_at,updated_at) VALUES(?,'owner','assistant','LOCAL_INVALID_GRAPH_REPLY',?,'done',1,1)"
      )
      .run(id, context)
    if (revoked) connection.prepare("UPDATE sources SET ai_excluded=1 WHERE id='original'").run()
    const before = connection.prepare('SELECT total_changes() n').get()
    expect(() =>
      saveAnswer({ conversationId: 'owner', messageId: id, answer: 'Ignored supplied text', cue: 'Copy', noteId: null, sourceId: null })
    ).toThrow('SAVE_ANSWER_INPUT_UNAVAILABLE')
    expect(historyEvidenceDependenciesReadable(context, 'owner', connection, true)).toBe(false)
    expect(connection.prepare('SELECT total_changes() n').get()).toEqual(before)
    expect(connection.prepare('SELECT context,content FROM messages WHERE id=?').get(id)).toEqual({
      context,
      content: 'LOCAL_INVALID_GRAPH_REPLY'
    })
  }
)

it('T056 legacy input projection uses the supplied real readonly SQLite owner and performs no migration or body rewrite', () => {
  const input = captured(),
    id = input.graph.artifactRef,
    context = JSON.stringify({ evidenceDependencies: input.graph }),
    steps = JSON.stringify([{ id: 'old-mail-read', tool: 'mail_read', status: 'done' }])
  connection
    .prepare(
      "INSERT INTO messages(id,conversation_id,role,content,context,steps,status,created_at,updated_at) VALUES(?,'owner','assistant','UNCHANGED_OLD_REPLY',?,?,'done',1,1)"
    )
    .run(id, context, steps)
  const readonly = openKnowledgeConnection(join(fixture.dir, 'vault', 'jiwei.db'), { readonly: true })
  try {
    const before = readonly.prepare('SELECT total_changes() n').get()
    expect(messageEvidenceDependencies(context, id, readonly)?.completeness).toBe('legacy_unknown')
    expect(historyEvidenceDependenciesReadable(context, 'owner', readonly)).toBe(false)
    expect(readonly.prepare('SELECT content,context,steps FROM messages WHERE id=?').get(id)).toEqual({
      content: 'UNCHANGED_OLD_REPLY',
      context,
      steps
    })
    expect(readonly.readonly).toBe(true)
    expect(readonly.prepare('SELECT total_changes() n').get()).toEqual(before)
  } finally {
    chatStorage(readonly).close()
    readonly.close()
  }
})

function proposalTools(input: ReturnType<typeof captured>) {
  const state: AgentSession = {
    readSession: input.reader,
    zh: false,
    model: 'controlled',
    tier: 'basic',
    scope: { type: 'all' },
    incognito: false,
    conversationId: 'owner',
    messageId: uuidv7(),
    hits: [],
    skills: [],
    web: {
      gate: { status: 'not-allowed', offerTools: false, preSearch: false, explicitAsk: false, timeSensitive: false, coverage: 'none' },
      searches: 0,
      reads: 0,
      allowedUrls: new Set(),
      userText: ''
    }
  }
  registerEvidenceHits(state, [input.snapshot.hit])
  return buildTools(state)
}

it.each(['note_add_rows', 'note_add_chart'] as const)(
  'T056 keeps actual %s proposal provenance while its original public reader continues with the selected snapshot',
  async (name) => {
    const input = captured(),
      bindings = input.reader.bindings,
      original = stateToJSON(loadDoc('middle')),
      tools = proposalTools(input),
      args =
        name === 'note_add_rows'
          ? { noteId: 'middle', title: 'Actual derived proposal', rows: [{ cue: 'Derived cue', body: 'PROPOSAL_DERIVED_SENTINEL' }] }
          : {
              noteId: 'middle',
              title: 'Actual chart proposal',
              chart: { type: 'bar', categories: ['PROPOSAL_DERIVED_SENTINEL'], series: [{ name: 'days', data: [13] }] }
            }
    await tools[name].execute!(args, { toolCallId: 'actual-proposal', messages: [], context: {} })
    const graphs = noteEvidenceDependencyGraphs(connection, 'middle')
    expect(graphs).toHaveLength(1)
    expect(graphs[0].completeness).toBe('complete')
    expect(graphEvidenceRoots(graphs[0])).toContainEqual(source)
    expect(stateToJSON(loadDoc('middle'))).toEqual(original)
    expect(input.reader.bindings).toBe(bindings)
    expect(() => input.reader.assertCurrent()).not.toThrow()
    expect(readEvidenceText(input.reader, source).units[0].text).toBe(text)
    expect(canUseNote('middle', null, connection)).toBe(true)
    const local = payloadHash(loadDoc('middle'))
    connection.prepare("UPDATE sources SET ai_excluded=1 WHERE id='original'").run()
    expect(canUseNote('middle', null, connection)).toBe(false)
    expect(payloadHash(loadDoc('middle'))).toBe(local)
  }
)

it('T056 rolls an existing-note tool proposal back if its real dependency graph cannot be saved', async () => {
  const tools = proposalTools(captured()),
    tables = ['notes', 'proposals', 'note_docs', 'note_updates'],
    before = tables.map((table) => connection.prepare(`SELECT * FROM ${table}`).all())
  connection.exec(
    `CREATE TEMP TRIGGER fail_tool_proposal_graph BEFORE UPDATE OF ops ON proposals WHEN NEW.ops LIKE '%"evidenceDependencies"%' BEGIN SELECT RAISE(ABORT,'CONTROLLED_PROPOSAL_GRAPH_WRITE_FAILURE'); END`
  )
  await expect(
    tools.note_add_rows.execute!(
      { noteId: 'middle', title: 'Must roll back', rows: [{ cue: 'Question', body: 'MUST_NOT_SURVIVE_FAILED_GRAPH' }] },
      { toolCallId: 'failing-proposal', messages: [], context: {} }
    )
  ).rejects.toThrow('CONTROLLED_PROPOSAL_GRAPH_WRITE_FAILURE')
  expect(tables.map((table) => connection.prepare(`SELECT * FROM ${table}`).all())).toEqual(before)
})

it('T056 keeps an already selected destination and source on their original revisions after a real proposal while active B is serving', async () => {
  const target = { vaultId, entityType: 'note' as const, entityId: 'middle' }
  replaceDoc('middle', stateToJSON(loadDoc('middle')))
  publishSelectedCorpus(connection, vaultId, [
    { root: source, units: [{ nativeId: 'original-segment', text: 'PROPOSAL_SELECTED_SOURCE_A' }] },
    { root: target, units: [{ nativeId: 'middle-block', text: 'PROPOSAL_SELECTED_TARGET_A' }] }
  ])
  const reader = createRequestReadSession(
    { connection, vaultId },
    {
      requestedHardScope: [source, target],
      currentSupplements: [],
      conversationId: 'owner',
      purpose: 'semantic_judgment',
      sink: { type: 'local' },
      queryEmbeddingSink: null,
      constraints: []
    }
  )
  readers.push(reader)
  const sourceView = readEvidenceText(reader, source),
    noteView = readEvidenceText(reader, target),
    snapshotter = createCitationSnapshotter(reader),
    snapshot = snapshotter(selectedContextHit(reader, sourceView, sourceView.units[0])),
    noteSnapshot = snapshotter(selectedContextHit(reader, noteView, noteView.units[0])),
    graph = captureEvidenceDependencies(reader, uuidv7(), [snapshot, noteSnapshot]),
    previous = reader.durable!.context,
    original = stateToJSON(loadDoc('middle')),
    { createProposalFromReadSession } = await import('../requestReadSession')
  publishSelectedCorpus(connection, vaultId, [
    { root: source, units: [{ nativeId: 'original-segment', text: 'PROPOSAL_CURRENT_SOURCE_B' }] },
    { root: target, units: [{ nativeId: 'middle-block', text: 'PROPOSAL_CURRENT_TARGET_B' }] }
  ])
  await createProposalFromReadSession(
    reader,
    {
      noteId: 'middle',
      title: 'Fixed original inputs',
      ops: [{ op: 'append_summary', nodes: [{ type: 'paragraph', content: [{ type: 'text', text: 'Actual new proposal' }] }] }]
    },
    graph
  )
  expect(reader.durable!.context.manifestId).toBe(previous.manifestId)
  expect(reader.durable!.context.requestId).toBe(previous.requestId)
  expect(reader.durable!.context.lexicalBinding).toEqual(previous.lexicalBinding)
  expect(readEvidenceText(reader, source).units[0].text).toBe('PROPOSAL_SELECTED_SOURCE_A')
  expect(readEvidenceText(reader, target).units[0].text).toBe('PROPOSAL_SELECTED_TARGET_A')
  expect(stateToJSON(loadDoc('middle'))).toEqual(original)
})

it('T056 keeps a private existing-note tool proposal local and closes its input owner before another model send', async () => {
  connection.exec(
    "INSERT INTO sources(id,title,kind,space,ai_excluded,accessed_at,created_at,updated_at) VALUES('private-proposal','Private proposal input','file','attachment',1,1,1,1); INSERT INTO conversation_attachments(conversation_id,source_id,created_at) VALUES('owner','private-proposal',1)"
  )
  connection
    .prepare(
      "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES('private-proposal-segment','private-proposal',0,'paragraph','{}',?,?,1,1)"
    )
    .run(text, payloadHash(text))
  const input = captured({ vaultId, entityType: 'source', entityId: 'private-proposal' }),
    tools = proposalTools(input)
  await tools.note_add_rows.execute!(
    { noteId: 'middle', title: 'Private derived proposal', rows: [{ cue: 'Private question', body: 'PRIVATE_PROPOSAL_OUTPUT' }] },
    { toolCallId: 'private-proposal', messages: [], context: {} }
  )
  expect(privateAttachmentsOf('middle', connection)).toEqual(['private-proposal'])
  expect(canUseNote('middle', 'owner', connection)).toBe(true)
  expect(canUseNote('middle', 'other', connection)).toBe(false)
  expect(input.reader.released).toBe(true)
  expect(() => input.reader.assertCurrent()).toThrow('READ_SESSION_RELEASED')
  expect(JSON.stringify(connection.prepare('SELECT ops FROM proposals WHERE note_id=?').all('middle'))).toContain('PRIVATE_PROPOSAL_OUTPUT')
})

it.each(['reader', 'graph'] as const)('T056 refuses a copied %s as existing-note proposal authority', async (copy) => {
  const { createProposalFromReadSession } = await import('../requestReadSession'),
    { reader, graph } = captured()
  await expect(
    createProposalFromReadSession(
      copy === 'reader' ? { ...reader } : reader,
      {
        noteId: 'middle',
        title: 'Copied authority',
        ops: [{ op: 'append_summary', nodes: [{ type: 'paragraph', content: [{ type: 'text', text: 'MUST_NOT_EXIST' }] }] }]
      },
      copy === 'graph' ? structuredClone(graph) : graph
    )
  ).rejects.toThrow(copy === 'reader' ? 'UNOWNED_READ_SESSION' : 'UNOWNED_EVIDENCE_DEPENDENCIES')
  expect(connection.prepare('SELECT * FROM proposals').all()).toEqual([])
})

it('T056 rejects unrelated reversible permission changes during actual proposal persistence', async () => {
  const tools = proposalTools(captured()),
    before = payloadHash(loadDoc('middle'))
  connection.exec(
    `CREATE TEMP TRIGGER toggle_proposal_input BEFORE UPDATE OF ops ON proposals WHEN NEW.ops LIKE '%"evidenceDependencies"%' BEGIN UPDATE sources SET ai_excluded=1 WHERE id='original'; UPDATE sources SET ai_excluded=0 WHERE id='original'; END`
  )
  await expect(
    tools.note_add_rows.execute!(
      { noteId: 'middle', title: 'No permission waiver', rows: [{ cue: 'Question', body: 'MUST_NOT_EXIST' }] },
      { toolCallId: 'changed-permission', messages: [], context: {} }
    )
  ).rejects.toThrow('PROPOSAL_EPOCH_MISMATCH')
  expect(connection.prepare('SELECT * FROM proposals').all()).toEqual([])
  expect(payloadHash(loadDoc('middle'))).toBe(before)
})

it('T056 emits no applied proposal or document effects when the real proposal transaction fails at commit', async () => {
  const tools = proposalTools(captured()),
    events = await import('../../../events'),
    emit = vi.spyOn(events, 'emit'),
    before = payloadHash(loadDoc('middle'))
  connection.exec(
    "CREATE TABLE failed_proposal_commit(parent_id TEXT REFERENCES notes(id) DEFERRABLE INITIALLY DEFERRED); CREATE TEMP TRIGGER fail_proposal_commit AFTER INSERT ON proposals BEGIN INSERT INTO failed_proposal_commit VALUES('missing-commit-owner'); END"
  )
  try {
    await expect(
      tools.note_add_rows.execute!(
        { noteId: 'middle', title: 'No false UI effect', rows: [{ cue: 'Question', body: 'MUST_NOT_EXIST' }] },
        { toolCallId: 'commit-failure', messages: [], context: {} }
      )
    ).rejects.toThrow()
    expect(connection.prepare('SELECT * FROM proposals').all()).toEqual([])
    expect(payloadHash(loadDoc('middle'))).toBe(before)
    expect(emit.mock.calls.filter(([event]) => ['proposals:changed', 'docs:updated', 'notes:changed'].includes(event))).toEqual([])
  } finally {
    emit.mockRestore()
  }
})

it('T056 keeps private proposal propagation local for dependent notes and closes an all-scope reader', async () => {
  attach('final', captured({ vaultId, entityType: 'note', entityId: 'middle' }).graph)
  connection.exec(
    "INSERT INTO sources(id,title,kind,space,ai_excluded,accessed_at,created_at,updated_at) VALUES('private-all-proposal','Private input','file','attachment',1,1,1,1); INSERT INTO conversation_attachments(conversation_id,source_id,created_at) VALUES('owner','private-all-proposal',1)"
  )
  connection
    .prepare(
      "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES('private-all-proposal-segment','private-all-proposal',0,'paragraph','{}',?,?,1,1)"
    )
    .run(text, payloadHash(text))
  const privateRoot = { vaultId, entityType: 'source' as const, entityId: 'private-all-proposal' },
    reader = createRequestReadSession(
      { connection, vaultId },
      {
        requestedHardScope: null,
        currentSupplements: [privateRoot],
        conversationId: 'owner',
        purpose: 'semantic_judgment',
        sink: { type: 'local' },
        queryEmbeddingSink: null,
        constraints: []
      }
    )
  readers.push(reader)
  const view = readEvidenceText(reader, privateRoot),
    snapshot = createCitationSnapshotter(reader)(selectedContextHit(reader, view, view.units[0])),
    tools = proposalTools({ reader, snapshot, graph: captureEvidenceDependencies(reader, uuidv7(), [snapshot]) })
  await tools.note_add_rows.execute!(
    { noteId: 'middle', title: 'Private closure', rows: [{ cue: 'Question', body: 'PRIVATE_ALL_PROPOSAL' }] },
    { toolCallId: 'private-all-proposal', messages: [], context: {} }
  )
  expect(privateAttachmentsOf('final', connection)).toEqual(['private-all-proposal'])
  expect(canUseNote('final', 'owner', connection)).toBe(true)
  expect(canUseNote('final', 'other', connection)).toBe(false)
  expect(reader.released).toBe(true)
})

it('records genuine selected snapshot versions and hashes without copying body text or accepting a cloned snapshot as proof', () => {
  const { reader, snapshot, graph } = captured()
  expect(graph).toMatchObject({
    completeness: 'complete',
    dependencies: [
      {
        parent: {
          type: 'snapshot',
          rootRef: source,
          evidenceRef: snapshot.ref,
          bindingKind: 'durable_manifest',
          versionId: snapshot.hit.evidence!.versionId,
          originalTextHash: payloadHash(text)
        }
      }
    ]
  })
  expect(JSON.stringify(graph)).not.toContain(text)
  expect(() => captureEvidenceDependencies(reader, uuidv7(), [structuredClone(snapshot)])).toThrow('UNOWNED_EVIDENCE_SNAPSHOT')
  expect(messageEvidenceDependencies(JSON.stringify({ evidenceDependencies: graph }), uuidv7())).toBeNull()
})

it('flattens inherited actual roots with a real parent artifact edge and new child-owned dependency identities', () => {
  const { reader, graph } = captured(),
    child = captureEvidenceDependencies(reader, uuidv7(), [], [graph])
  expect(graphEvidenceRoots(child)).toEqual([source])
  expect(child.dependencies[0].id).not.toBe(graph.dependencies[0].id)
  expect(child.dependencies[0].artifactRef).toBe(child.artifactRef)
  expect(child.dependencies[1].parent).toEqual({ type: 'artifact', artifactRef: graph.artifactRef })
  expect(captureEvidenceDependencies(reader, uuidv7(), [], [null]).completeness).toBe('legacy_unknown')
})

it('keeps a long conversation closure bounded by unique dependencies instead of multiplying repeated ancestor edges', () => {
  const { reader, graph } = captured(),
    history = [graph]
  for (let turn = 0; turn < 12; turn++) history.push(captureEvidenceDependencies(reader, uuidv7(), [], history))
  const final = history.at(-1)!
  expect(final.dependencies.filter((dependency) => dependency.parent.type === 'snapshot')).toHaveLength(1)
  expect(final.dependencies.filter((dependency) => dependency.parent.type === 'artifact')).toHaveLength(12)
  expect(new Set(final.dependencies.map((dependency) => dependency.id)).size).toBe(final.dependencies.length)
  expect(graphEvidenceRoots(final)).toEqual([source])
  connection.prepare("UPDATE sources SET ai_excluded=1 WHERE id='original'").run()
  attach('final', final)
  expect(canUseNote('final', null, connection)).toBe(false)
})

const createdDoc = {
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'DIRECT_CREATED_DERIVED_SENTINEL' }] }]
}

it('T056 reauthorizes AI memory cards, searches and skill preferences through their actual retained dependency graph without deleting local memories', () => {
  const { graph } = captured(),
    evidence = { conversationId: 'owner', vaultId, evidenceDependencies: graph },
    fact = saveMemory({ kind: 'fact', content: 'MEMORY_DERIVED_SENTINEL' }, 'ai', evidence),
    skill = saveMemory({ kind: 'skill', skill: 'memory-test', content: 'MEMORY_SKILL_SENTINEL' }, 'ai', evidence)
  expect(fact.evidence?.evidenceDependencies?.artifactRef).toBe(fact.id)
  expect(userCard(true, { conversationId: 'owner' })).toContain(fact.content)
  expect(searchMemories('MEMORY_DERIVED_SENTINEL', 1, { conversationId: 'owner' }).map((m) => m.id)).toEqual([fact.id])
  expect(skillPreferences('memory-test', { conversationId: 'owner' })).toEqual([skill.content])
  const local = getMemory(fact.id)
  connection.prepare("UPDATE sources SET ai_excluded=1 WHERE id='original'").run()
  expect(userCard(true, { conversationId: 'owner' }) ?? '').not.toContain(fact.content)
  expect(searchMemories('MEMORY_DERIVED_SENTINEL', 1, { conversationId: 'owner' })).toEqual([])
  expect(skillPreferences('memory-test', { conversationId: 'owner' })).toEqual([])
  expect(getMemory(fact.id)).toEqual(local)
  expect(listMemories()).toHaveLength(2)
})

it('T056 omits legacy and foreign-vault AI memories while preserving independent user-authored memory use', () => {
  saveMemory({ kind: 'fact', content: 'MEMORY_LEGACY_SENTINEL' }, 'ai')
  const { graph } = captured()
  saveMemory({ kind: 'fact', content: 'MEMORY_FOREIGN_SENTINEL' }, 'ai', { vaultId: 'foreign', evidenceDependencies: graph })
  const user = saveMemory({ kind: 'fact', content: 'MEMORY_USER_SENTINEL' }, 'user')
  expect(userCard(true)).toContain(user.content)
  expect(userCard(true)).not.toContain('MEMORY_LEGACY_SENTINEL')
  expect(userCard(true)).not.toContain('MEMORY_FOREIGN_SENTINEL')
  expect(searchMemories('MEMORY', 1).map((m) => m.id)).toEqual([user.id])
  expect(listMemories()).toHaveLength(3)
})

it('T056 merges dependency facts when an AI memory is updated or deduplicated instead of erasing its earlier provenance', () => {
  const first = saveMemory({ kind: 'episode', key: 'memory-lineage', content: 'Earlier derived episode' }, 'ai', {
      vaultId,
      evidenceDependencies: captured().graph
    }),
    next = saveMemory({ kind: 'episode', key: 'memory-lineage', content: 'Updated derived episode' }, 'ai', {
      vaultId,
      evidenceDependencies: captured({ vaultId, entityType: 'note', entityId: 'middle' }).graph
    })
  expect(next.id).toBe(first.id)
  expect(graphEvidenceRoots(next.evidence!.evidenceDependencies!).map((r) => r.entityId)).toEqual(['original', 'middle'])
  expect(userCard(true)).toContain(next.content)
  connection.prepare("UPDATE sources SET ai_excluded=1 WHERE id='original'").run()
  expect(userCard(true) ?? '').not.toContain(next.content)
  expect(getMemory(next.id)?.content).toBe(next.content)
})

it('T056 permits a same-content memory provenance update after recall while retaining the original input grant and rejecting a later revocation', () => {
  const memory = saveMemory({ kind: 'fact', content: 'Stable remembered fact' }, 'ai', { vaultId, evidenceDependencies: captured().graph }),
    session = { conversationId: 'owner' } as AgentSession
  includeMemoryEvidence(session, memoryEvidenceGraph(memory, 'owner')!, memory)
  saveMemory({ kind: 'fact', content: memory.content }, 'ai', {
    vaultId,
    evidenceDependencies: captured({ vaultId, entityType: 'note', entityId: 'middle' }).graph
  })
  expect(() => assertSessionMemoryCurrent(session)).not.toThrow()
  connection.prepare("UPDATE sources SET ai_excluded=1 WHERE id='original'").run()
  expect(() => assertSessionMemoryCurrent(session)).toThrow('MEMORY_INPUT_UNAVAILABLE')
})

it('T056 reauthorizes the complete concept-event closure before reusing its explanation note while retaining local mastery history', () => {
  recordConcept('条件概率', 'confused', { vaultId, evidenceDependencies: captured().graph, note: 'CONCEPT_DERIVED_NOTE_SENTINEL' })
  recordConcept('条件概率', 'asked', { vaultId, evidenceDependencies: captured({ vaultId, entityType: 'note', entityId: 'middle' }).graph })
  expect(learnerNote('请解释条件概率', true)).toContain('CONCEPT_DERIVED_NOTE_SENTINEL')
  const local = listConcepts(),
    events = storedConceptEvents()
  connection.prepare("UPDATE sources SET ai_excluded=1 WHERE id='original'").run()
  expect(learnerNote('请解释条件概率', true) ?? '').not.toContain('CONCEPT_DERIVED_NOTE_SENTINEL')
  expect(listConcepts()).toEqual(local)
  expect(storedConceptEvents()).toEqual(events)
})

it('T056 omits unknown legacy concept notes from model context without erasing the local concept', () => {
  recordConcept('条件概率', 'confused', { note: 'CONCEPT_LEGACY_NOTE_SENTINEL' })
  expect(learnerNote('请解释条件概率', true) ?? '').not.toContain('CONCEPT_LEGACY_NOTE_SENTINEL')
  expect(listConcepts()[0].note).toBe('CONCEPT_LEGACY_NOTE_SENTINEL')
})
function storedConceptEvents() {
  return profileDb().prepare('SELECT * FROM concept_events ORDER BY id').all()
}

it('T056 keeps source provenance in an actual owned direct note creation while the original reader continues with its fixed input', async () => {
  const { reader, graph } = captured(),
    bindings = reader.bindings,
    created = await createNoteFromReadSession(reader, {
      title: 'Direct derived note',
      doc: createdDoc,
      sourceIds: [],
      evidenceDependencies: graph
    })
  expect(reader.bindings).toBe(bindings)
  expect(() => reader.assertCurrent()).not.toThrow()
  expect(readEvidenceText(reader, source).units[0].text).toBe(text)
  expect(canUseNote(created.id, null, connection)).toBe(true)
  expect(JSON.stringify(stateToJSON(loadDoc(created.id)))).toContain('DIRECT_CREATED_DERIVED_SENTINEL')
  expect(
    noteEvidenceDependencyGraphs(connection, created.id)[0].dependencies.some(
      (dependency) => dependency.parent.type === 'snapshot' && dependency.parent.rootRef.entityId === source.entityId
    )
  ).toBe(true)
  const local = payloadHash(loadDoc(created.id))
  connection.prepare("UPDATE sources SET ai_excluded=1 WHERE id='original'").run()
  expect(canUseNote(created.id, null, connection)).toBe(false)
  expect(payloadHash(loadDoc(created.id))).toBe(local)
})

it('T056 refuses a cloned dependency graph as direct creation authority and rolls back all new note output', async () => {
  const { reader, graph } = captured(),
    before = connection.prepare('SELECT count(*) n FROM notes').get()
  await expect(
    createNoteFromReadSession(reader, {
      title: 'Forged provenance',
      doc: createdDoc,
      sourceIds: [],
      evidenceDependencies: structuredClone(graph)
    })
  ).rejects.toThrow('UNOWNED_EVIDENCE_DEPENDENCIES')
  expect(connection.prepare('SELECT count(*) n FROM notes').get()).toEqual(before)
})

it('T056 stores unknown provenance for an older direct creation caller instead of certifying it as a reusable source-free output', async () => {
  const { reader } = captured(),
    created = await createNoteFromReadSession(reader, { title: 'Unknown direct lineage', doc: createdDoc, sourceIds: [] })
  expect(noteEvidenceDependencyGraphs(connection, created.id)[0].completeness).toBe('legacy_unknown')
  expect(canUseNote(created.id, null, connection)).toBe(false)
  expect(JSON.stringify(stateToJSON(loadDoc(created.id)))).toContain('DIRECT_CREATED_DERIVED_SENTINEL')
  expect(() => reader.assertCurrent()).not.toThrow()
})

it('T056 rolls direct-note metadata and content back together if its provenance update cannot be persisted', async () => {
  const { reader, graph } = captured(),
    tables = ['notes', 'note_docs', 'note_updates', 'blocks', 'cards', 'note_revisions'],
    before = tables.map((table) => connection.prepare(`SELECT * FROM ${table}`).all())
  connection.exec(
    "CREATE TEMP TRIGGER fail_direct_graph BEFORE INSERT ON note_updates BEGIN SELECT RAISE(ABORT,'CONTROLLED_DIRECT_GRAPH_WRITE_FAILURE'); END"
  )
  await expect(
    createNoteFromReadSession(reader, { title: 'Atomic direct note', doc: createdDoc, sourceIds: [], evidenceDependencies: graph })
  ).rejects.toThrow('CONTROLLED_DIRECT_GRAPH_WRITE_FAILURE')
  expect(tables.map((table) => connection.prepare(`SELECT * FROM ${table}`).all())).toEqual(before)
  expect(reader.released).toBe(true)
})

it('T056 derives a private new note from the actual graph closure even without redundant attachment hints, preserving the original reader and cloud denial', async () => {
  connection.exec(
    "INSERT INTO sources(id,title,kind,space,ai_excluded,accessed_at,created_at,updated_at) VALUES('private-original','Actual private source','file','attachment',1,1,1,1); INSERT INTO conversation_attachments(conversation_id,source_id,created_at) VALUES('owner','private-original',1)"
  )
  connection
    .prepare(
      "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES('private-original-segment','private-original',0,'paragraph','{}',?,?,1,1)"
    )
    .run(text, payloadHash(text))
  const { reader, graph } = captured({ vaultId, entityType: 'source', entityId: 'private-original' }),
    created = await createNoteFromReadSession(reader, {
      title: 'Private direct note',
      doc: createdDoc,
      sourceIds: [],
      evidenceDependencies: graph
    })
  expect(created.attachmentOnly).toBe(true)
  expect(privateAttachmentsOf(created.id, connection)).toEqual(['private-original'])
  expect(canUseNote(created.id, 'owner', connection)).toBe(true)
  expect(canUseNote(created.id, 'other', connection)).toBe(false)
  expect(() => reader.assertCurrent()).not.toThrow()
  expect(
    createKnowledgeAccess(connection, vaultId).authorize({
      rootRef: { vaultId, entityType: 'note', entityId: created.id },
      conversationId: 'owner',
      purpose: 'cloud_embedding',
      sink: { type: 'cloud', providerId: 'provider', endpointIdentity: payloadHash('endpoint') }
    })
  ).toMatchObject({ decision: 'denied', reasonCode: 'PRIVATE_CLOUD_EMBEDDING_FORBIDDEN' })
})

it('retains provenance through full document replacement and resolved proposal state, then enforces live revocation on a readonly reopened file', () => {
  const { graph } = captured(),
    proposalId = attach('middle', graph)
  replaceDoc('middle', { type: 'doc', content: [] })
  connection.prepare("UPDATE proposals SET status='resolved' WHERE id=?").run(proposalId)
  expect(canUseNote('middle', null, connection)).toBe(true)
  const local = payloadHash(loadDoc('middle'))
  connection.prepare("UPDATE sources SET ai_excluded=1 WHERE id='original'").run()
  const readonly = openKnowledgeConnection(join(fixture.dir, 'vault', 'jiwei.db'), { readonly: true })
  try {
    const before = readonly.prepare('SELECT total_changes() n').get()
    expect(canUseNote('middle', null, readonly)).toBe(false)
    expect(readonly.prepare('SELECT total_changes() n').get()).toEqual(before)
    expect(payloadHash(loadDoc('middle'))).toBe(local)
  } finally {
    chatStorage(readonly).close()
    readonly.close()
  }
})

it('propagates actual private origin classification through a note dependency and rejects cloud embeddings without dropping scoped owner use', () => {
  attach('middle', captured().graph)
  attach('final', captured({ vaultId, entityType: 'note', entityId: 'middle' }).graph)
  connection.prepare("UPDATE sources SET space='attachment',ai_excluded=1 WHERE id='original'").run()
  connection.prepare("INSERT INTO conversation_attachments(conversation_id,source_id,created_at) VALUES('owner','original',1)").run()
  const readState = vi.spyOn(noteStoredState, 'readOpenedNoteState')
  try {
    expect(privateAttachmentsOf('final', connection)).toEqual(['original'])
    expect(readState.mock.calls.map(([, noteId]) => noteId)).toEqual(['final', 'middle'])
  } finally {
    readState.mockRestore()
  }
  expect(canUseNote('final', 'owner', connection)).toBe(true)
  expect(canUseNote('final', 'other', connection)).toBe(false)
  expect(
    createKnowledgeAccess(connection, vaultId).authorize({
      rootRef: { vaultId, entityType: 'note', entityId: 'final' },
      conversationId: 'owner',
      purpose: 'cloud_embedding',
      sink: { type: 'cloud', providerId: 'provider', endpointIdentity: payloadHash('endpoint') }
    })
  ).toMatchObject({ decision: 'denied', reasonCode: 'PRIVATE_CLOUD_EMBEDDING_FORBIDDEN', retention: { bodyStorage: 'forbidden' } })
  expect(
    createKnowledgeAccess(connection, vaultId).authorize({
      rootRef: { vaultId, entityType: 'note', entityId: 'final' },
      conversationId: 'owner',
      purpose: 'semantic_judgment',
      sink: { type: 'local' }
    })
  ).toMatchObject({ decision: 'allowed', retention: { bodyStorage: 'memory_only' } })
})

it('reuses only empty document provenance for identical live bytes and still sees new proposal and attachment evidence', () => {
  const input = captured(),
    id = uuidv7(),
    graph = deriveEvidenceDependencies(id, input.graph),
    original = jsonToYState({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: id }] }] })
  connection.prepare("UPDATE note_docs SET state=? WHERE note_id='middle'").run(Buffer.from(original))
  const decoded = vi.spyOn(Y.Doc.prototype, 'getArray')
  try {
    expect(readNoteInputProvenance(connection, 'middle')).toEqual({ origins: [], graphs: [] })
    expect(decoded.mock.calls.length).toBeGreaterThan(0)
    decoded.mockClear()
    expect(readNoteInputProvenance(connection, 'middle')).toEqual({ origins: [], graphs: [] })
    expect(decoded).not.toHaveBeenCalled()

    connection
      .prepare(
        "INSERT INTO proposals(id,note_id,title,ops,op_status,status,created_at) VALUES(?,'middle','Historical proposal',?,'[]','resolved',1)"
      )
      .run(id, JSON.stringify({ ops: [], evidenceDependencies: graph }))
    expect(noteStoredState.readOpenedNoteState(connection, 'middle')).toEqual(original)
    expect(readNoteInputProvenance(connection, 'middle')).toEqual({ origins: [], graphs: [graph] })
    expect(noteEvidenceDependencyGraphs(connection, 'middle')).toEqual([graph])
    expect(decoded).not.toHaveBeenCalled()

    const update = addAttachmentOrigins(original, [source.entityId])!
    connection.prepare('INSERT INTO note_updates(note_id,[update],created_at) VALUES(?,?,1)').run('middle', Buffer.from(update))
    expect(readNoteInputProvenance(connection, 'middle')).toEqual({ origins: [source.entityId], graphs: [graph] })
    connection.prepare("UPDATE sources SET space='attachment',ai_excluded=1 WHERE id=?").run(source.entityId)
    expect(privateAttachmentsOf('middle', connection)).toEqual([source.entityId])
    expect(canUseNote('middle', 'other', connection)).toBe(false)
  } finally {
    decoded.mockRestore()
  }
})

it('does not treat matching local source IDs or cached allowed metadata as authority for a graph from another vault', () => {
  const { graph } = captured(),
    foreign = structuredClone(graph),
    dependency = foreign.dependencies[0]
  if (dependency.parent.type !== 'snapshot' || !dependency.authorizationContext) throw new Error('EXPECTED_REAL_SNAPSHOT')
  dependency.parent.rootRef.vaultId = 'another-vault'
  dependency.authorizationContext.rootRef.vaultId = 'another-vault'
  attach('middle', foreign)
  expect(canUseNote('middle', 'owner', connection)).toBe(false)
})

it('terminates a real note dependency cycle and still enforces an excluded member without deleting local data', () => {
  attach('middle', captured({ vaultId, entityType: 'note', entityId: 'final' }).graph)
  attach('final', captured({ vaultId, entityType: 'note', entityId: 'middle' }).graph)
  expect(canUseNote('middle', null, connection)).toBe(true)
  const local = payloadHash(loadDoc('middle'))
  connection.prepare("UPDATE notes SET ai_excluded=1,user_ai_excluded=1 WHERE id='final'").run()
  expect(canUseNote('middle', null, connection)).toBe(false)
  expect(payloadHash(loadDoc('middle'))).toBe(local)
})

it('keeps an explicitly saved unknown legacy lineage local and rejects malformed graph metadata instead of upgrading it to complete', () => {
  const { graph } = captured(),
    id = attach('middle', { ...graph, completeness: 'legacy_unknown' })
  expect(canUseNote('middle', null, connection)).toBe(false)
  expect(loadDoc('middle').length).toBeGreaterThan(0)
  connection.prepare("UPDATE proposals SET ops=json_set(ops,'$.evidenceDependencies.hidden','UNSAFE_INLINE_BODY') WHERE id=?").run(id)
  expect(canUseNote('middle', null, connection)).toBe(false)
})
