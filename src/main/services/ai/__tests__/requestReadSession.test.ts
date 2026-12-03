import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
const fixture = vi.hoisted(() => ({
  dir: '',
  sql: null as Database.Database | null,
  db: null as ReturnType<typeof drizzle> | null,
  embedding: null as LocalEmbeddingSession | null,
  sends: 0,
  counts: 0,
  beforeCount: null as null | (() => void),
  beforeSend: null as null | (() => void)
}))
vi.mock('../localEmbedding', async (original) => ({
  ...(await original<object>()),
  withEmbeddingSession: async (operation: (session: LocalEmbeddingSession) => Promise<unknown>) => {
    if (!fixture.embedding) throw new Error('NO_CONTROLLED_SESSION')
    return operation(fixture.embedding)
  },
  withInstalledEmbeddingSession: async (
    operation: (session: LocalEmbeddingSession) => Promise<unknown>,
    owner: { assertCurrent(): void }
  ) => {
    owner.assertCurrent()
    if (!fixture.embedding) throw new Error('NO_CONTROLLED_SESSION')
    return operation(fixture.embedding)
  }
}))
vi.mock('electron', () => ({
  app: {
    getPath: () => fixture.dir,
    getAppPath: () => process.cwd(),
    getLocale: () => 'en-US',
    isPackaged: false,
    getVersion: () => 'fixture',
    once() {},
    on() {}
  },
  ipcMain: { on() {}, handle() {} },
  BrowserWindow: { getAllWindows: () => [] }
}))
vi.mock('electron-log/main', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('../../../db', async (original) => ({
  ...(await original<object>()),
  getDb: () => fixture.db,
  getSqlite: () => fixture.sql,
  assetsDir: () => join(fixture.dir, 'vault', 'assets')
}))
import log from 'electron-log/main'
import type { LocalEmbeddingSession } from '../localEmbedding'
import { freezeEmbeddingSpace, localEmbeddingProfile, invalidateEmbeddingSpace } from '../embeddingProfile'
import { publishSelectedFixture, publishSelectedCorpus } from './selectedRetrievalFixture'

import { tool, type Tool } from 'ai'
import { z } from 'zod'
import { retrieve, requireRetrievalHits } from '../retrieve'
import { selectedCandidates } from '../retrievalCandidates'
import { buildTools, type AgentSession } from '../tools'
import { guardTools } from '../../agent/wrap'
import { listAudit } from '../../agent/audit'
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { validateRepresentationMetadata } from '../../../db/representationMetadata'
import * as readQueries from '../../../db/readQuery'
import * as bootConfig from '../../../lib/config'
import * as contextOwners from '../../knowledgeHealth/contextOwnerRead'
import { addAttachmentOrigins } from '../../../lib/attachmentOrigins'
import { jsonToYState } from '../../../lib/yjson'
import { RepresentationStore } from '../representationStore'
import { authorizedPayloadScope, createKnowledgeAccess, endpointIdentity } from '../../knowledgeHealth/access'
import {
  createRequestReadSession,
  assertOwnedReadSession,
  assertReadSessionStreamCurrent,
  type ReadSessionInput,
  type RequestReadSession
} from '../requestReadSession'
import { readEvidenceText, readAnnotationEvidence, readEvidenceRange, sliceEvidenceText, type EvidenceCursor } from '../evidenceReader'
import { noteImageData } from '../../noteImages'
import { storedAssetPath } from '../../assetPaths'
import { createScopePlanner } from '../scopePlan'
import { representationBundle } from './representationFixture'
import { fullSourceEvidence } from '../context'
import { createSourceIntegrityTracker } from '../../sourceIntegrity'
import { createCitationSnapshotter } from '../../knowledgeHealth/evidence'
import { expandSelectedContext } from '../adjacentContext'
import { selectedContextCost } from '../selectedContext'
let db: Database.Database
const vaultId = 'fixture-vault'
const root = (entityId: string, entityType: 'source' | 'note' = 'source') => ({ vaultId, entityType, entityId })
const sessions: RequestReadSession[] = []

it('T055 reads and retrieves frozen annotations beside a selected durable source without replacing selected text or expanding its scope', async () => {
  const ref = source('indexed-annotations'),
    outside = source('outside-annotations')
  publishSelectedCorpus(db, vaultId, [{ root: ref, units: [{ nativeId: 'indexed-annotations-0', text: 'FROZEN_SELECTED_ORIGINAL' }] }])
  for (const [id, target, body] of [
    ['selected-annotation', ref.entityId, 'ANNOTATION-712 captured comment'],
    ['outside-annotation', outside.entityId, 'ANNOTATION-712 forbidden outside comment']
  ])
    db.prepare(
      "INSERT INTO annotations(id,target_type,target_id,selector,motivation,body,created_at,updated_at) VALUES(?,'source',?,'{}','commenting',?,1,1)"
    ).run(id, target, body)
  const selected = session({ requestedHardScope: [ref], currentSupplements: [ref, outside] })
  expect(selected.bindings.map((binding) => binding.kind)).toEqual(['durable_manifest'])
  db.prepare("UPDATE annotations SET body='UPDATED_COMMENT_MUST_NOT_REPLACE_CAPTURED' WHERE id='selected-annotation'").run()
  const view = readAnnotationEvidence(selected, ref)
  expect(view.binding.kind).toBe('transient_snapshot')
  expect(view.units).toEqual([
    expect.objectContaining({
      identity: { kind: 'native_annotation', id: 'selected-annotation' },
      text: 'ANNOTATION-712 captured comment',
      nativeRefs: []
    })
  ])
  const actual = await retrieve('ANNOTATION-712', { type: 'all' }, 8, {}, null, undefined, { readSession: selected })
  expect(actual.hits).toHaveLength(1)
  expect(actual.hits[0]).toMatchObject({
    parentType: 'source',
    parentId: ref.entityId,
    ownerId: 'selected-annotation',
    text: 'ANNOTATION-712 captured comment',
    evidence: { bindingKind: 'transient_snapshot', unitKind: 'native_annotation' }
  })
  expect(readEvidenceText(selected, ref).units[0].text).toBe('FROZEN_SELECTED_ORIGINAL')
  expect(() => readAnnotationEvidence(selected, outside)).toThrow('ROOT_OUTSIDE_REQUEST_SCOPE')
  const next = session({ requestedHardScope: [ref] })
  expect(readAnnotationEvidence(next, ref).units[0].text).toBe('UPDATED_COMMENT_MUST_NOT_REPLACE_CAPTURED')
  expect(readAnnotationEvidence(selected, ref).units[0].text).toBe('ANNOTATION-712 captured comment')
})

it('T055 keeps selected original text usable when a separate annotation capture exceeds its resource budget, and revocation ends both views', () => {
  const ref = source('bounded-annotations')
  publishSelectedCorpus(db, vaultId, [
    { root: ref, units: [{ nativeId: 'bounded-annotations-0', text: 'SELECTED_BODY_SURVIVES_ANNOTATION_LIMIT' }] }
  ])
  db.prepare(
    "INSERT INTO annotations(id,target_type,target_id,selector,motivation,body,created_at,updated_at) VALUES('bounded-annotation','source',?,'{}','commenting',?,1,1)"
  ).run(ref.entityId, 'COMMENT_RESOURCE_SENTINEL'.repeat(100))
  const selected = session({ requestedHardScope: [ref] }, { maxSnapshotBytes: 100 })
  expect(readEvidenceText(selected, ref).units[0].text).toBe('SELECTED_BODY_SURVIVES_ANNOTATION_LIMIT')
  expect(() => readAnnotationEvidence(selected, ref)).toThrow('NATIVE_SNAPSHOT_RESOURCE_LIMIT')
  expect(selected.annotationBindings).toEqual([])
  expect(selected.retainedBytes).toBe(0)
  const complete = session({ requestedHardScope: [ref] })
  expect(complete.annotationBindings).toHaveLength(1)
  expect(complete.retainedBytes).toBeGreaterThan(0)
  db.prepare('UPDATE sources SET ai_excluded=1 WHERE id=?').run(ref.entityId)
  expect(() => readAnnotationEvidence(complete, ref)).toThrow()
  expect(complete.released).toBe(true)
  expect(complete.retainedBytes).toBe(0)
  expect(() => readEvidenceText(complete, ref)).toThrow('READ_SESSION_RELEASED')
})

it('T044 narrows before native body capture and preserves the exclusion for full reads and tools', async () => {
  const keep = source('keep'),
    outside = source('outside')
  db.prepare("UPDATE sources SET title='保留方案' WHERE id='keep'").run()
  db.prepare("UPDATE sources SET title='旧方案' WHERE id='outside'").run()
  const selected = session(
    { currentSupplements: [keep, outside] },
    { query: { text: '🧭' + '背景'.repeat(1200) + '；排除《旧方案》，请读取验收条件。' } }
  )
  expect(selected.bindings.map((binding) => binding.rootRef.entityId)).toEqual(['keep'])
  expect(selected.domainRoots.map((r) => r.entityId)).toEqual(['keep'])
  expect(selected.queryPlan?.constraints.some((c) => c.type === 'excluded_scope')).toBe(true)
  expect(() => selected.readRoot(outside)).toThrow('ROOT_OUTSIDE_REQUEST_SCOPE')
  const full = fullSourceEvidence(undefined, { type: 'items', notes: [], sources: ['keep', 'outside'] }, [], selected, 100000)
  expect(full.sourceIds).toEqual(['keep'])
  const state = {
    zh: false,
    model: 'fixture',
    tier: 'strong',
    scope: { type: 'all' },
    skills: [],
    hits: [],
    conversationId: 'chat',
    messageId: 'test-message',
    readSession: selected,
    web: { gate: { offerTools: false }, searches: 0, reads: 0, allowedUrls: new Set(), userText: '' }
  } as unknown as AgentSession
  const tools = buildTools(state)
  await expect(tools.source_read.execute!({ sourceId: 'outside' }, { toolCallId: 'read', messages: [], context: {} })).rejects.toThrow(
    'ROOT_OUTSIDE_REQUEST_SCOPE'
  )
  await expect(
    tools.knowledge_search.execute!({ query: '旧方案', sourceIds: ['outside'] }, { toolCallId: 'search', messages: [], context: {} })
  ).rejects.toThrow('ROOT_OUTSIDE_REQUEST_SCOPE')
})

it('T044 unresolved explicit title scope reads no substitute bodies', () => {
  const keep = source('keep')
  const selected = session({ currentSupplements: [keep] }, { query: { text: '只查《不存在的指定方案》的金额。' } })
  expect(selected.bindings).toEqual([])
  expect(selected.domainRoots).toEqual([])
  expect(selected.queryPlan?.reasonCodes).toContain('QUERY_SCOPE_UNRESOLVED')
})
it('T050 supplemental search retains the owner and reports nonexecuted facets honestly', async () => {
  const ref = source('supplement-target')
  db.prepare("UPDATE source_segments SET text='BBB-2 响应时间：4h' WHERE source_id=?").run(ref.entityId)
  const selected = session({ currentSupplements: [ref] }, { query: { text: 'AAA-1的响应时间；BBB-2的响应时间；CCC-3的响应时间' } })
  const facet = selected.queryPlan!.facets[1]
  const result = await retrieve(facet.question, { type: 'all' }, 8, {}, null, undefined, {
    readSession: selected,
    focusFacetIds: [facet.id]
  })
  expect(result.hits.some((hit) => hit.text.includes('BBB-2'))).toBe(true)
  expect(result.queryFacets!.map((item) => item.lexical)).toEqual(['unhandled', 'searched', 'unhandled'])
  expect(result.queryFacets!.map((item) => item.vector)).toEqual(['unhandled', 'unavailable', 'unhandled'])
  expect(result.lexicalFacets!.every((item) => item.normalized === 'bbb-2')).toBe(true)
  await expect(
    retrieve('untrusted', { type: 'all' }, 8, {}, null, undefined, { readSession: selected, focusFacetIds: [uuidv7()] })
  ).rejects.toThrow('SUPPLEMENT_FACET_OUTSIDE_QUERY_PLAN')
})
it('T050 executes a real focused-source search instead of reporting its skipped first window as complete', async () => {
  const ref = source('focused-source')
  db.prepare("UPDATE sources SET title='甲方案' WHERE id=?").run(ref.entityId)
  db.prepare("UPDATE source_segments SET text='尺寸：14cm' WHERE source_id=?").run(ref.entityId)
  const text = '《甲方案》的尺寸？',
    selected = session({ currentSupplements: [ref] }, { query: { text } })
  const result = await retrieve(text, { type: 'all' }, 8, {}, null, undefined, { readSession: selected })
  const facet = selected.queryPlan!.facets.find((facet) => facet.focus === '甲方案')!
  expect(result.queryFacets!.find((item) => item.id === facet.id)?.lexical).toBe('searched')
  expect(result.availability).toBe('ready')
  expect(result.hits.some((hit) => hit.text === '尺寸：14cm')).toBe(true)
})
it('T050 source integrity uses supplied ranges and rechecks permission even with a cached view', async () => {
  const ref = source('integrity-target', 2),
    unread = source('unread-target')
  db.prepare("UPDATE source_segments SET text='unrelated' WHERE source_id=?").run(unread.entityId)
  const selected = session({ currentSupplements: [ref, unread] })
  const tracker = createSourceIntegrityTracker(selected)
  const result = await retrieve('row-0-sentinel', { type: 'all' }, 1, {}, null, undefined, { readSession: selected })
  const states = tracker(result.hits)
  expect(states.find((state) => state.root.id === ref.entityId)).toMatchObject({
    readTextUnits: 1,
    availableTextUnits: 2,
    state: 'partial',
    knownContentComplete: false
  })
  expect(states.find((state) => state.root.id === unread.entityId)).toMatchObject({
    readTextUnits: 0,
    availableTextUnits: null,
    state: 'unread'
  })
  db.prepare('UPDATE sources SET ai_excluded=1 WHERE id=?').run(ref.entityId)
  expect(() => tracker(result.hits)).toThrow()
})
function input(patch: Partial<ReadSessionInput> = {}): ReadSessionInput {
  return {
    requestedHardScope: null,
    conversationId: 'chat',
    purpose: 'semantic_judgment',
    sink: { type: 'local' },
    queryEmbeddingSink: null,
    constraints: [],
    currentSupplements: [],
    ...patch
  }
}
function session(patch: Partial<ReadSessionInput> = {}, options: Parameters<typeof createRequestReadSession>[2] = {}) {
  const result = createRequestReadSession({ connection: db, vaultId }, input(patch), options)
  sessions.push(result)
  return result
}
function source(id: string, count = 1, space = 'library') {
  db.prepare("INSERT INTO sources(id,title,kind,space,ai_excluded,accessed_at,created_at,updated_at) VALUES(?,?,'file',?,0,1,1,1)").run(
    id,
    `title-${id}`,
    space
  )
  const insert = db.prepare(
    "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,heading,hash,created_at,updated_at) VALUES(?,?,?,'table',?,?,?, ?,1,1)"
  )
  for (let n = 0; n < count; n++)
    insert.run(`${id}-${n}`, id, n, JSON.stringify({ row: n }), `row-${n}-sentinel`, '', payloadHash(`row-${n}-sentinel`))
  if (space === 'attachment')
    db.prepare("INSERT INTO conversation_attachments(conversation_id,source_id,created_at) VALUES('chat',?,1)").run(id)
  return root(id)
}
function nativeNote(id = 'note', text = 'native-only-sentinel') {
  db.prepare("INSERT OR IGNORE INTO notes(id,title,learned_at,edited_at,created_at,updated_at) VALUES(?,'note',1,1,1,1)").run(id)
  const state = jsonToYState({
    type: 'doc',
    content: [
      {
        type: 'cornellRow',
        attrs: { id: `${id}-row` },
        content: [
          { type: 'cornellCue', content: [] },
          { type: 'cornellBody', content: [{ type: 'paragraph', attrs: { id: `${id}-block` }, content: [{ type: 'text', text }] }] }
        ]
      }
    ]
  })
  db.prepare('INSERT INTO note_docs(note_id,state,updated_at) VALUES(?,?,1) ON CONFLICT(note_id) DO UPDATE SET state=excluded.state').run(
    id,
    Buffer.from(state)
  )
  return root(id, 'note')
}
function publish(text: string, expiresAt: number | null = null, disabledText?: string) {
  const opened = { connection: db, vaultId },
    store = new RepresentationStore(opened),
    access = createKnowledgeAccess(db, vaultId)
  const bundle = representationBundle(db, vaultId)
  bundle.scope = authorizedPayloadScope(
    access.authorize({ rootRef: bundle.sourceIR.rootRef, conversationId: null, purpose: 'semantic_judgment', sink: { type: 'local' } })
  )!
  if (expiresAt !== null) bundle.scope.lifecycle = JSON.stringify(['source', bundle.scope.rootId, expiresAt])
  bundle.units[0].text = text
  bundle.units[0].contentHash = payloadHash(text)
  bundle.sourceIR.nodes[0].text = text
  const location = bundle.sourceIR.nodes[0].nativeRefs[0].location
  if (location.kind !== 'block') throw new Error('fixture')
  location.end = text.length
  Object.assign(bundle.sourceIR.sourceMaps[0], { canonicalEnd: text.length, utf8End: Buffer.byteLength(text), utf16End: text.length })
  if (disabledText) {
    const nodeId = uuidv7(),
      blockId = 'disabled-native-block',
      unitId = uuidv7()
    db.prepare(
      "INSERT OR IGNORE INTO blocks(id,note_id,kind,section,position,text,hash,created_at,updated_at) VALUES(?,'native-note','paragraph','body',1,?,?,1,1)"
    ).run(blockId, disabledText, payloadHash(disabledText))
    const span = structuredClone(bundle.sourceIR.nodes[0].nativeRefs[0])
    span.unitId = nodeId
    if (span.location.kind !== 'block') throw new Error('fixture')
    span.location.blockId = blockId
    span.location.end = disabledText.length
    const node = { ...structuredClone(bundle.sourceIR.nodes[0]), id: nodeId, order: 1, text: disabledText, nativeRefs: [span] }
    bundle.sourceIR.nodes.push(node)
    const unit = { ...structuredClone(bundle.units[0].unit), unitId, enabled: false, nativeRefs: [span], orderedSpans: [span] }
    bundle.units.push({
      unit,
      chunkId: uuidv7(),
      text: disabledText,
      contentHash: payloadHash(disabledText),
      stableOwner: { type: 'block', id: blockId }
    })
    bundle.nativeMappings.push({ nodeId, type: 'block', id: blockId })
    bundle.sourceIR.contentInventory.represented.spans.push(span)
  }
  store.writeRevision(bundle)
  const lexicalId = uuidv7(),
    entry = uuidv7(),
    hash = payloadHash('fixture')
  db.prepare(
    "INSERT INTO lexical_index_catalog(id,generation,schema_hash,serialization_version,state,created_at) VALUES(?,1,?,'chunk-body-v1','building',1)"
  ).run(lexicalId, hash)
  store.writeLexicalEntry({
    id: { vaultId, id: entry },
    lexicalIndex: { vaultId, id: lexicalId },
    chunkRevision: { vaultId, id: bundle.units[0].chunkId },
    scope: bundle.scope
  })
  const manifest = store.createManifest({
    id: { vaultId, id: uuidv7() },
    baseManifest: store.active()?.manifest ?? null,
    roots: [{ root: bundle.sourceIR.rootRef, revision: bundle.revision }],
    projectionEntries: [],
    lexicalEntries: [{ vaultId, id: entry }],
    lexicalBinding: {
      lexicalIndexId: lexicalId,
      generation: 1,
      schemaHash: hash,
      serializationVersion: 'chunk-body-v1',
      memberHash: payloadHash(JSON.stringify([entry]))
    },
    vectorBinding: { state: 'vector_unavailable', reasonCode: 'NO_MODEL' },
    embeddingProfileId: null,
    compatibilityEpoch: null,
    strategyHash: hash,
    purpose: 'ingest'
  })
  store.activate(
    {
      publication: { vaultId, id: uuidv7() },
      manifest: manifest.ref,
      expectedActive: store.active(),
      proof: {
        memberHash: manifest.memberHash,
        strategyHash: hash,
        policyEpoch: access.policyStamp().epoch,
        permissionHash: hash,
        sourceEpochs: [{ revisionId: bundle.revision.id, epoch: 1 }]
      },
      actor: 'fixture',
      reasonCode: 'FIXTURE',
      gateRun: null,
      preview: null,
      rollbackOf: null
    },
    { validate: () => true }
  )
  return bundle
}
beforeEach(() => {
  fixture.dir = mkdtempSync(join(tmpdir(), 'jiwei-session-'))
  mkdirSync(join(fixture.dir, 'vault'))
  db = openKnowledgeConnection(join(fixture.dir, 'vault', 'jiwei.db'))
  fixture.sql = db
  fixture.db = drizzle(db)
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(fixture.dir, 'jiwei-config.json'),
    JSON.stringify({ dataDir: join(fixture.dir, 'vault'), vaults: [{ id: vaultId, name: 'Fixture', path: join(fixture.dir, 'vault') }] })
  )
  db.prepare("INSERT INTO conversations(id,incognito,created_at,updated_at) VALUES('chat',1,1,1)").run()
})
afterEach(() => {
  sessions.splice(0).forEach((s) => s.release())
  vi.useRealTimers()
  db.close()
  rmSync(fixture.dir, { recursive: true, force: true })
})
describe('one owned request with frozen durable and native inputs', () => {
  it('captures the table tail once, without derived writes or body serialization', () => {
    const ref = source('attachment', 251, 'attachment'),
      selected = session({ currentSupplements: [ref] })
    const read = selected.readRoot(ref)
    expect(read.kind).toBe('transient_snapshot')
    if (read.kind !== 'transient_snapshot' || read.snapshot.kind !== 'source') throw new Error('fixture')
    expect(read.snapshot.segments[250].text).toBe('row-250-sentinel')
    expect(read.snapshot.originalHash).toBeNull()
    expect(read.snapshot.provenance).toBe('captured_current_legacy')
    db.prepare("UPDATE source_segments SET text='new-current-text' WHERE source_id='attachment'").run()
    expect(JSON.stringify(selected.readRoot(ref))).toContain('row-250-sentinel')
    expect(JSON.stringify(selected)).not.toContain('sentinel')
    for (const table of [
      'representation_revisions',
      'derived_payloads',
      'retrieval_chunk_revisions',
      'lexical_index_entries',
      'index_pins',
      'embedding_cache_entries',
      'index_revision_entries'
    ]) {
      expect(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({ n: 0 })
    }
    expect(selected.retainedBytes).toBeGreaterThan(0)
    selected.release()
    expect(selected.retainedBytes).toBe(0)
    expect(() => selected.readRoot(ref)).toThrow('READ_SESSION_RELEASED')
    expect(() => assertOwnedReadSession({ ...selected })).toThrow('UNOWNED_READ_SESSION')
  })
  it('decodes actual native Yjs and remains frozen after native state changes', () => {
    const ref = nativeNote(),
      selected = session({ currentSupplements: [ref] })
    nativeNote('note', 'changed-native')
    const read = selected.readRoot(ref)
    expect(JSON.stringify(read)).toContain('native-only-sentinel')
    expect(JSON.stringify(read)).not.toContain('changed-native')
    if (read.kind !== 'transient_snapshot' || read.snapshot.kind !== 'note') throw new Error('fixture')
    expect(read.snapshot.blocks.find((b) => b.section === 'body')?.id).toBe('note-block')
    expect(read.snapshot.nativeStateHash).toBe(read.snapshot.originalHash)
    expect(read.snapshot.textSnapshotHash).not.toBe(read.snapshot.nativeStateHash)
  })
  it('keeps explicit empty and A scope closed to B and never captures the library automatically', () => {
    const a = source('A'),
      b = source('B')
    expect(session().bindings).toEqual([])
    expect(session({ requestedHardScope: [], currentSupplements: [a, b] }).bindings).toEqual([])
    const selected = session({ requestedHardScope: [a], currentSupplements: [a, b] })
    expect(selected.bindings.map((b) => b.rootRef)).toEqual([a])
    expect(() => selected.readRoot(b)).toThrow('ROOT_OUTSIDE_REQUEST_SCOPE')
    expect(selected.durableStatus).toBe('unavailable')
  })
  it('resolves a broad domain by typed root identity and exposes revoked or unavailable roots accurately', () => {
    const corpus = Array.from({ length: 96 }, (_, index) => {
        const ref = source(`indexed-root-${index}`)
        return { root: ref, units: [{ nativeId: `${ref.entityId}-0`, text: 'row-0-sentinel' }] }
      }),
      first = corpus[0].root,
      note = nativeNote(first.entityId, 'An independently owned note'),
      unbuilt = source('unbuilt-root')
    publishSelectedCorpus(db, vaultId, corpus)
    const options = { conversationId: null, currentSupplements: [first, note] },
      stringify = vi.spyOn(JSON, 'stringify')
    let selected!: RequestReadSession
    try {
      selected = session(options)
      const rootKeys = stringify.mock.calls.filter(([value]) => Array.isArray(value) && value.length === 3 && value[0] === vaultId)
      expect(rootKeys.length).toBeLessThan(corpus.length * 30)
    } finally {
      stringify.mockRestore()
    }
    expect(selected.durable?.scope.members).toHaveLength(corpus.length)
    expect(selected.bindings.filter((binding) => binding.kind === 'transient_snapshot').map((binding) => binding.rootRef)).toEqual([note])
    expect(selected.unavailable).toEqual([{ rootRef: unbuilt, reasonCode: 'SELECTED_REPRESENTATION_UNAVAILABLE' }])
    db.prepare('UPDATE sources SET ai_excluded=1 WHERE id=?').run(first.entityId)
    expect(() => selected.assertCurrent()).toThrow('READ_SESSION_POLICY_CHANGED')
    const fresh = session(options)
    expect(fresh.domainRoots).toContainEqual(note)
    expect(fresh.domainRoots).not.toContainEqual(first)
    expect(fresh.durable?.scope.members).toHaveLength(corpus.length - 1)
    const second = corpus[1].root,
      revision = fresh.durable!.scope.roots.find((binding) => binding.rootRef.entityId === second.entityId)!.revisionId
    db.prepare("UPDATE representation_revisions SET availability='unavailable' WHERE id=?").run(revision)
    expect(() => fresh.assertCurrent()).toThrow()
    const afterStorageChange = session({ ...options, currentSupplements: [note, second] })
    expect(afterStorageChange.bindings.map((binding) => binding.rootRef)).not.toContainEqual(second)
    expect(afterStorageChange.unavailable).toContainEqual({ rootRef: second, reasonCode: 'SELECTED_REPRESENTATION_UNAVAILABLE' })
  })
  it('composes incognito public durable A with temporary B and survives active replacement', () => {
    const a = publish('frozen-revision-A'),
      b = source('temporary', 251, 'attachment')
    const selected = session({ currentSupplements: [a.sourceIR.rootRef, b] })
    expect(selected.bindings.map((b) => b.kind)).toEqual(['durable_manifest', 'transient_snapshot'])
    publish('frozen-revision-B')
    expect(JSON.stringify(selected.readRoot(a.sourceIR.rootRef))).toContain('frozen-revision-A')
    expect(JSON.stringify(selected.readRoot(b))).toContain('row-250-sentinel')
    expect(selected.authorize(b, 'semantic_judgment', { type: 'local' }).retention.bodyStorage).toBe('memory_only')
    selected.release()
    expect(db.prepare("SELECT count(*) AS n FROM index_pins WHERE owner_type='reader'").get()).toEqual({ n: 0 })
  })
  it('never replaces an unavailable selected durable body with native current data', () => {
    const a = publish('frozen-A')
    nativeNote('native-note', 'forbidden-fallback')
    const selected = session({ currentSupplements: [a.sourceIR.rootRef] })
    db.prepare("UPDATE representation_revisions SET availability='unavailable' WHERE id=?").run(a.revision.id)
    expect(() => selected.readRoot(a.sourceIR.rootRef)).toThrow()
    expect(selected.released).toBe(true)
    expect(selected.retainedBytes).toBe(0)
  })
  it('releases native input synchronously when the actual source owner revokes AI access', async () => {
    const { updateSource, getSource } = await import('../../sources')
    const ref = source('immediate-revocation')
    const selected = session({ currentSupplements: [ref] })
    expect(selected.retainedBytes).toBeGreaterThan(0)
    updateSource(ref.entityId, { aiExcluded: true })
    expect(selected.released).toBe(true)
    expect(selected.retainedBytes).toBe(0)
    expect(getSource(ref.entityId)?.title).toBe('title-immediate-revocation')
  })
  it('lets real note revocation outrank the selected manifest pin immediately', async () => {
    const { updateNote } = await import('../../notes')
    const bundle = publish('selected-private-text')
    const selected = session()
    expect(db.prepare("SELECT count(*) n FROM index_pins WHERE owner_type='reader'").get()).toEqual({ n: 1 })
    updateNote(bundle.sourceIR.rootRef.entityId, { aiExcluded: true })
    expect(selected.released).toBe(true)
    expect(db.prepare("SELECT count(*) n FROM index_pins WHERE owner_type='reader'").get()).toEqual({ n: 0 })
    expect(db.prepare('SELECT id FROM representation_revisions WHERE id=?').get(bundle.revision.id)).toBeDefined()
    expect(() => selected.readRoot(bundle.sourceIR.rootRef)).toThrow()
  })
  it('clears snapshots on abort, policy revocation and vault switch', async () => {
    vi.useFakeTimers()
    const ref = source('A'),
      abort = new AbortController(),
      one = session({ currentSupplements: [ref] }, { signal: abort.signal })
    abort.abort()
    expect(one.retainedBytes).toBe(0)
    const two = session({ currentSupplements: [ref] })
    db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='A'").run()
    await vi.advanceTimersByTimeAsync(250)
    expect(two.released).toBe(true)
    expect(two.retainedBytes).toBe(0)
    db.prepare("UPDATE sources SET ai_excluded=0 WHERE id='A'").run()
    const three = session({ currentSupplements: [ref] })
    writeFileSync(join(fixture.dir, 'jiwei-config.json'), JSON.stringify({ dataDir: fixture.dir }))
    await vi.advanceTimersByTimeAsync(250)
    expect(three.released).toBe(true)
    expect(three.retainedBytes).toBe(0)
  })
  it('expires the selected stored input and clears accompanying transient text without a policy write', async () => {
    vi.useFakeTimers()
    publish('frozen-A', Date.now() + 1000)
    const ref = source('temporary', 1, 'attachment'),
      selected = session({ currentSupplements: [ref] })
    const before = createKnowledgeAccess(db, vaultId).policyStamp().epoch
    for (let i = 0; i < 3; i++) selected.assertCurrent()
    await vi.advanceTimersByTimeAsync(1000)
    expect(createKnowledgeAccess(db, vaultId).policyStamp().epoch).toBe(before)
    expect(selected.released).toBe(true)
    expect(selected.retainedBytes).toBe(0)
  })
  it('reuses the admitted stream proof and still calls the live input guard on every fragment', () => {
    publish('frozen-A')
    const reads = vi.spyOn(readQueries, 'readQuery'),
      checkedRevision = () =>
        reads.mock.calls.some(([, sql]) => sql.startsWith('SELECT root_type,root_id,payload_scope_key,availability FROM')),
      inputGuard = vi.fn()
    try {
      const selected = session({}, { inputGuard })
      expect(checkedRevision()).toBe(true)
      reads.mockClear()
      inputGuard.mockClear()
      for (let i = 0; i < 10; i++) assertReadSessionStreamCurrent(selected)
      expect(checkedRevision()).toBe(false)
      expect(inputGuard).toHaveBeenCalledTimes(10)
      selected.assertCurrent()
      expect(checkedRevision()).toBe(true)
      expect(() => assertReadSessionStreamCurrent({ ...selected })).toThrow('UNOWNED_READ_SESSION')
      inputGuard.mockImplementationOnce(() => {
        throw new Error('INPUT_CHANGED')
      })
      expect(() => assertReadSessionStreamCurrent(selected)).toThrow('INPUT_CHANGED')
      expect(selected.released).toBe(true)
    } finally {
      reads.mockRestore()
    }
  })
  it('reuses unchanged lookup authority on idle ticks and stops on a real same-epoch pin removal', async () => {
    vi.useFakeTimers()
    db.pragma('journal_mode=WAL')
    publish('lookup-lifetime-body')
    const selected = session({ conversationId: null }, { reuseStableCorpus: true }),
      reads = vi.spyOn(readQueries, 'readQuery'),
      writer = openKnowledgeConnection(db.name)
    try {
      expect(selected.bindings).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(500)
      expect(reads.mock.calls.some(([, sql]) => sql.startsWith('SELECT root_type,root_id,payload_scope_key,availability FROM'))).toBe(false)
      expect(selected.released).toBe(false)
      const access = createKnowledgeAccess(db, vaultId)
      const policy = access.policyStamp()
      expect(writer.prepare("DELETE FROM index_pins WHERE owner_type='reader'").run().changes).toBe(1)
      expect(access.policyStamp()).toEqual(policy)
      await vi.advanceTimersByTimeAsync(250)
      expect(selected.released).toBe(true)
    } finally {
      writer.close()
      reads.mockRestore()
    }
  })
  it('admits a registered lookup corpus without re-reading its vault registry per root', () => {
    const roots = Array.from({ length: 24 }, (_, i) => source(`admitted-${i}`))
    publishSelectedCorpus(
      db,
      vaultId,
      roots.map((root) => ({ root, units: [{ nativeId: root.entityId + '-0', text: root.entityId }] }))
    )
    const registryReads = vi.spyOn(bootConfig, 'readBootConfig')
    try {
      const selected = session({ conversationId: null }, { reuseStableCorpus: true, query: { text: 'admitted' } })
      expect(selected.bindings).toHaveLength(roots.length)
      expect(selected.durable?.scope.members).toHaveLength(roots.length)
      expect(registryReads.mock.calls.length).toBeLessThan(30)
    } finally {
      registryReads.mockRestore()
    }
  })
  it('reuses admitted lookup payload scopes through candidate selection and unrelated reader pins', () => {
    const ref = source('lookup-payload-authority')
    publishSelectedCorpus(db, vaultId, [{ root: ref, units: [{ nativeId: ref.entityId + '-0', text: 'XJ-017 searchable body' }] }])
    const selected = session({ conversationId: null }, { reuseStableCorpus: true }),
      overlap = session({ conversationId: null }, { reuseStableCorpus: true }),
      expected = 'chunk:' + selected.durable!.scope.members[0].chunkRevisionId
    overlap.release()
    const reads = vi.spyOn(readQueries, 'readQuery')
    try {
      const candidates = selectedCandidates(selected, { type: 'all' }, {}, {})
      expect(candidates.lexical('XJ-017').exact).toEqual([expected])
      expect(reads.mock.calls.filter(([, sql]) => sql.startsWith('SELECT root_type,root_id,payload_scope_key,availability FROM'))).toEqual(
        []
      )
      const store = new RepresentationStore({ connection: db, vaultId })
      store.releasePin({ vaultId, id: selected.durable!.context.manifestId }, 'reader', selected.requestId)
      expect(() => candidates.lexical('XJ-017')).toThrow('READER_PIN_RELEASED')
    } finally {
      reads.mockRestore()
    }
  })
  it('authorizes reranking candidates without rereading the committed lookup scope and checks changes again', () => {
    const candidate = source('reranking-candidate'),
      otherSource = source('reranking-outside-candidates')
    publishSelectedCorpus(
      db,
      vaultId,
      [candidate, otherSource].map((root) => ({ root, units: [{ nativeId: root.entityId + '-0', text: root.entityId }] }))
    )
    const selected = session({ conversationId: null }, { reuseStableCorpus: true }),
      bindings = selected.bindings.filter((binding) => binding.rootRef.entityId === candidate.entityId),
      reads = vi.spyOn(readQueries, 'readQuery'),
      scopeReads = () =>
        reads.mock.calls.filter(([, sql]) => sql.startsWith('SELECT root_type,root_id,payload_scope_key,availability FROM')).length
    try {
      expect(selected.bindings).toHaveLength(2)
      expect(bindings).toHaveLength(1)
      expect(selected.authorizeLocalReranking([{ ...bindings[0] }])).toBe(false)
      expect(selected.authorizeLocalReranking(bindings)).toBe(true)
      expect(scopeReads()).toBe(0)
      reads.mockClear()
      expect(selected.authorizeLocalReranking(bindings)).toBe(true)
      expect(scopeReads()).toBe(0)

      const access = createKnowledgeAccess(db, vaultId),
        epoch = access.policyStamp().epoch
      db.prepare("INSERT INTO main.meta(key,value) VALUES('rerank-test-write','1')").run()
      expect(access.policyStamp().epoch).toBe(epoch)
      reads.mockClear()
      expect(selected.authorizeLocalReranking(bindings)).toBe(true)
      expect(scopeReads()).toBeGreaterThan(0)
      db.prepare("DELETE FROM index_pins WHERE owner_type='reader' AND owner_id=?").run(selected.requestId)
      expect(() => selected.authorizeLocalReranking(bindings)).toThrow('READER_PIN_RELEASED')
      expect(selected.released).toBe(true)
    } finally {
      reads.mockRestore()
    }
  })
  it('reuses the committed lookup admission after its own reader pin is written', () => {
    const ref = source('lookup-admission-membership')
    publishSelectedCorpus(db, vaultId, [{ root: ref, units: [{ nativeId: ref.entityId + '-0', text: 'Committed body' }] }])
    const reads = vi.spyOn(readQueries, 'readQuery')
    try {
      const selected = session({ conversationId: null }, { reuseStableCorpus: true })
      const lexicalMembership = () =>
        reads.mock.calls.filter(
          ([, sql]) => sql.startsWith('SELECT e.chunk_revision_id,e.id FROM') && sql.includes('manifest_lexical_members')
        ).length
      expect(selected.bindings.map(({ rootRef }) => rootRef)).toEqual([ref])
      expect(lexicalMembership()).toBe(1)
      const chunk = selected.durable!.scope.members[0].chunkRevisionId
      expect(selected.readChunks(ref, [chunk]).revision.units[0].text).toBe('Committed body')
      expect(lexicalMembership()).toBe(1)
      db.prepare("UPDATE sources SET title='Renamed after admission' WHERE id=?").run(ref.entityId)
      expect(selected.readChunks(ref, [chunk]).metadata.title).toBe('Renamed after admission')
      expect(lexicalMembership()).toBeGreaterThan(1)
    } finally {
      reads.mockRestore()
    }
  })
  it('reuses committed membership across lookups while isolating each reader pin and rechecking revocation', () => {
    db.pragma('journal_mode=WAL')
    const first = source('lookup-plan-first'),
      second = source('lookup-plan-second')
    publishSelectedCorpus(
      db,
      vaultId,
      [first, second].map((root) => ({ root, units: [{ nativeId: root.entityId + '-0', text: root.entityId }] }))
    )
    const reads = vi.spyOn(readQueries, 'readQuery'),
      prepared = vi.spyOn(db, 'prepare'),
      writer = openKnowledgeConnection(db.name)
    const metadataLists = () =>
      prepared.mock.calls.filter(([sql]) => sql.startsWith("SELECT 'note' AS entityType,id AS entityId,title,")).length
    const plans = () =>
      reads.mock.calls.filter(
        ([, sql]) => sql.startsWith('SELECT e.chunk_revision_id,e.id FROM') && sql.includes('manifest_lexical_members')
      ).length
    const storedScopes = () =>
      reads.mock.calls.filter(([, sql]) => sql.startsWith('SELECT root_type,root_id,payload_scope_key,availability FROM')).length
    try {
      const whole = session({ conversationId: null }, { reuseStableCorpus: true }),
        narrowed = session({ conversationId: null, requestedHardScope: [second] }, { reuseStableCorpus: true }),
        next = session({ conversationId: null }, { reuseStableCorpus: true })
      expect(whole.bindings.map(({ rootRef }) => rootRef)).toEqual([first, second])
      expect(narrowed.bindings.map(({ rootRef }) => rootRef)).toEqual([second])
      expect(next.bindings).toEqual(whole.bindings)
      expect(plans()).toBe(2)
      expect(storedScopes()).toBe(3)
      expect(metadataLists()).toBe(1)
      expect(next.requestId).not.toBe(whole.requestId)
      expect(next.durable!.context.effectiveScopeRef).not.toBe(whole.durable!.context.effectiveScopeRef)
      expect(next.durable!.context.scopeHash).toBe(whole.durable!.context.scopeHash)
      whole.release()
      expect(() => next.durable!.assertPinCurrent()).not.toThrow()
      expect(writer.prepare('UPDATE sources SET ai_excluded=1 WHERE id=?').run(first.entityId).changes).toBe(1)
      const current = session({ conversationId: null }, { reuseStableCorpus: true })
      expect(current.bindings.map(({ rootRef }) => rootRef)).toEqual([second])
      expect(plans()).toBe(3)
      expect(storedScopes()).toBe(4)
      expect(metadataLists()).toBe(2)
      expect(() => next.assertCurrent()).toThrow('READ_SESSION_POLICY_CHANGED')
    } finally {
      writer.close()
      prepared.mockRestore()
      reads.mockRestore()
    }
  })
  it('keeps context-free lookup admission independent of conversation-owner lookup', () => {
    const ref = source('public-context-free')
    publishSelectedCorpus(db, vaultId, [{ root: ref, units: [{ nativeId: ref.entityId + '-0', text: 'Public body' }] }])
    const owners = vi.spyOn(contextOwners, 'readKnowledgeContextOwnerIn')
    try {
      const selected = session({ conversationId: null }, { reuseStableCorpus: true })
      expect(selected.bindings.map((binding) => binding.rootRef)).toEqual([ref])
      expect(owners).not.toHaveBeenCalled()
    } finally {
      owners.mockRestore()
    }
  })
  it('authorizes a durable binding once during the request lifetime check', () => {
    const ref = source('durable-lifetime')
    publishSelectedCorpus(db, vaultId, [{ root: ref, units: [{ nativeId: ref.entityId + '-0', text: 'A searchable body' }] }])
    const inputGuard = vi.fn(),
      selected = session({ requestedHardScope: [ref] }, { inputGuard }),
      reads = vi.spyOn(readQueries, 'readQuery')
    try {
      inputGuard.mockImplementation(() => {
        const rootReads = reads.mock.calls.filter(([, sql]) => sql === 'SELECT title,ai_excluded,deleted_at,space FROM sources WHERE id=?')
        expect(rootReads).toHaveLength(1)
      })
      selected.assertCurrent()
      expect(selected.bindings.map(({ rootRef }) => rootRef)).toEqual([ref])
      db.prepare('UPDATE sources SET ai_excluded=1 WHERE id=?').run(ref.entityId)
      expect(() => selected.assertCurrent()).toThrow('READ_SESSION_POLICY_CHANGED')
    } finally {
      reads.mockRestore()
    }
  })
  it('retains the inline metadata proof across an actual lookup reader pin and release', () => {
    const ref = source('pin-only-lookup')
    publishSelectedCorpus(db, vaultId, [{ root: ref, units: [{ nativeId: ref.entityId + '-0', text: 'A searchable body' }] }])
    validateRepresentationMetadata(db)
    const prepared = vi.spyOn(db, 'prepare')
    const scans = () => prepared.mock.calls.filter(([sql]) => /^SELECT ordered_source_spans,encoding_spans,context_refs FROM /.test(sql))
    try {
      for (let ordinal = 0; ordinal < 2; ordinal++) {
        const selected = session({ conversationId: null }, { reuseStableCorpus: true })
        const chunk = selected.durable!.scope.members[0].chunkRevisionId
        expect(selected.readChunks(ref, [chunk]).revision.units[0].text).toBe('A searchable body')
        selected.release()
        validateRepresentationMetadata(db)
      }
      expect(scans()).toHaveLength(0)
      db.prepare("UPDATE sources SET title='Live title' WHERE id=?").run(ref.entityId)
      validateRepresentationMetadata(db)
      expect(scans()).toHaveLength(1)
    } finally {
      prepared.mockRestore()
    }
  })
  it('loads explicit lookup metadata by source identity before resolving titles', () => {
    const keep = source('narrow-admission'),
      other = source('same-title-outside-admission')
    db.prepare("UPDATE sources SET title='安全整改方案' WHERE id IN (?,?)").run(keep.entityId, other.entityId)
    const prepared = vi.spyOn(db, 'prepare')
    try {
      const selected = session(
        { conversationId: null, requestedHardScope: [keep] },
        { reuseStableCorpus: true, query: { text: '只查《安全整改方案》的内容。' } }
      )
      expect(selected.domainRoots).toEqual([keep])
      expect(selected.queryPlan?.entities[0]).toMatchObject({ resolution: 'resolved', candidates: [keep] })
      expect(selected.unavailable).toEqual([{ rootRef: keep, reasonCode: 'RETRIEVAL_NOT_READY' }])
      expect(prepared.mock.calls.some(([sql]) => sql.startsWith("SELECT 'note' AS entityType,id AS entityId"))).toBe(false)
    } finally {
      prepared.mockRestore()
    }
  })
  it('rejects a WAL title change during lookup admission when no reader pin is needed', () => {
    db.pragma('journal_mode=WAL')
    const ref = source('concurrent-admission')
    const writer = openKnowledgeConnection(db.name)
    const prepare = db.prepare.bind(db)
    let committed = 0
    const observed = vi.spyOn(db, 'prepare').mockImplementation((sql) => {
      const statement = prepare(sql)
      if (sql.startsWith("SELECT 'note' AS entityType,id AS entityId")) {
        const all = statement.all.bind(statement)
        vi.spyOn(statement, 'all').mockImplementation((...args) => {
          const rows = all(...args)
          if (!committed) committed = writer.prepare("UPDATE sources SET title='新方案' WHERE id=?").run(ref.entityId).changes
          return rows
        })
      }
      return statement
    })
    try {
      expect(() =>
        session({ conversationId: null }, { reuseStableCorpus: true, query: { text: '只查《title-concurrent-admission》。' } })
      ).toThrow('KNOWLEDGE_READ_CHANGED')
      expect(committed).toBe(1)
      expect(db.prepare("SELECT count(*) AS n FROM index_pins WHERE owner_type='reader'").get()).toEqual({ n: 0 })
    } finally {
      observed.mockRestore()
      writer.close()
    }
  })
  it.each(['local', 'external'] as const)('stops streaming after a %s deletion of the actual reader pin at the same epoch', (writer) => {
    publish('frozen-A')
    const selected = session()
    assertReadSessionStreamCurrent(selected)
    const access = createKnowledgeAccess(db, vaultId)
    const before = access.policyStamp()
    const connection = writer === 'local' ? db : openKnowledgeConnection(db.name)
    try {
      expect(connection.prepare("DELETE FROM index_pins WHERE owner_type='reader'").run().changes).toBe(1)
      expect(access.policyStamp()).toEqual(before)
      expect(() => assertReadSessionStreamCurrent(selected)).toThrow('READER_PIN_RELEASED')
      expect(selected.released).toBe(true)
    } finally {
      if (connection !== db) connection.close()
    }
  })
  it('stops streaming when a live note permission changes at the same epoch', () => {
    const bundle = publish('frozen-A')
    const selected = session()
    assertReadSessionStreamCurrent(selected)
    const access = createKnowledgeAccess(db, vaultId)
    const before = access.policyStamp()
    db.prepare('UPDATE notes SET user_ai_excluded=1 WHERE id=?').run(bundle.sourceIR.rootRef.entityId)
    expect(access.policyStamp()).toEqual(before)
    expect(() => assertReadSessionStreamCurrent(selected)).toThrow('AI_EXCLUDED')
    expect(selected.released).toBe(true)
  })
  it('checks a stored input expiry before another fragment even before the next lifetime timer', () => {
    vi.useFakeTimers()
    const expiresAt = Date.now() + 1000
    publish('frozen-A', expiresAt)
    const ref = source('temporary', 1, 'attachment'),
      selected = session({ currentSupplements: [ref] })
    assertReadSessionStreamCurrent(selected)
    vi.setSystemTime(expiresAt)
    expect(() => assertReadSessionStreamCurrent(selected)).toThrow('STORED_INPUT_UNAUTHORIZED')
    expect(selected.released).toBe(true)
    expect(selected.retainedBytes).toBe(0)
  })
  it('does not retain a successful stream proof from a transaction that rolls back', () => {
    const bundle = publish('frozen-A'),
      selected = session(),
      change = db.prepare('UPDATE representation_revisions SET availability=? WHERE id=?')
    change.run('unavailable', bundle.revision.id)
    expect(
      db.transaction(() => {
        change.run('available', bundle.revision.id)
        assertReadSessionStreamCurrent(selected)
        throw new Error('ROLLBACK_FIXTURE')
      })
    ).toThrow('ROLLBACK_FIXTURE')
    expect(() => assertReadSessionStreamCurrent(selected)).toThrow('STORED_INPUT_UNAUTHORIZED')
    expect(selected.released).toBe(true)
  })
  it('reports bounded capture honestly without truncation or a retained partial body', () => {
    const ref = source('large', 251),
      selected = session({ currentSupplements: [ref] }, { maxSnapshotBytes: 1000 })
    expect(selected.bindings).toEqual([])
    expect(selected.unavailable).toEqual([{ rootRef: ref, reasonCode: 'NATIVE_SNAPSHOT_RESOURCE_LIMIT' }])
    expect(selected.retainedBytes).toBe(0)
    expect(() => selected.readRoot(ref)).toThrow('NATIVE_SNAPSHOT_RESOURCE_LIMIT')
  })
  it('rejects injected authority even without an active durable manifest', () => {
    expect(() => session({ ...input(), allowIds: ['A'] } as ReadSessionInput)).toThrow()
    expect(() => session({ sink: { type: 'cloud', providerId: 'x', endpointIdentity: 'not-a-hash' } })).toThrow()
  })
  it('audits wrapped reader operations without any text/title/query/error excerpts', async () => {
    const ref = source('private', 1, 'attachment')
    const secret = 'PRIVATE-READER-SENTINEL'
    db.prepare('UPDATE source_segments SET text=?').run(secret)
    const selected = session({ currentSupplements: [ref] })
    const wrapped = guardTools(
      {
        read: tool({ inputSchema: z.object({ query: z.string() }), execute: async () => JSON.stringify(selected.readRoot(ref)) }),
        fail: tool({
          inputSchema: z.object({}),
          execute: async (): Promise<string> => {
            throw new Error(secret)
          }
        }),
        invalid: tool({ inputSchema: z.object({}), execute: async () => secret })
      },
      {
        read: { level: 'read', describe: () => ({ title: secret }) },
        fail: { level: 'read' },
        invalid: { level: 'read', check: () => secret }
      },
      { caller: 'assistant', zh: false, conversationId: 'chat', readSession: selected, label: () => secret }
    )
    const execute = (name: string, args = {}) =>
      (wrapped[name].execute as NonNullable<Tool['execute']>)(args, { toolCallId: name, messages: [], context: {} })
    expect(await execute('read', { query: secret })).toContain(secret)
    await expect(execute('fail')).rejects.toThrow('TOOL_EXECUTION_FAILED')
    await expect(execute('invalid')).rejects.toThrow('INVALID_TOOL_INPUT')
    const audits = listAudit()
    expect(audits).toHaveLength(3)
    expect(JSON.stringify(audits)).not.toContain(secret)
    expect(JSON.stringify(db.prepare('SELECT * FROM agent_audit').all())).not.toContain(secret)
    expect(new Set(audits.map((entry) => entry.tool)).size).toBe(3)
    expect(audits.every((entry) => /^tool:[a-f0-9]{64}$/.test(entry.tool) && entry.payloadState === 'safe')).toBe(true)
    expect(JSON.stringify(vi.mocked(log.warn).mock.calls)).not.toContain(secret)
    expect(audits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: 'ok', detail: null }),
        expect.objectContaining({ status: 'error', detail: 'TOOL_EXECUTION_FAILED' }),
        expect.objectContaining({ status: 'error', detail: 'INVALID_TOOL_INPUT' })
      ])
    )
    expect(() => guardTools({}, {}, { caller: 'assistant', zh: false, readSession: { ...selected } })).toThrow('UNOWNED_READ_SESSION')
  })
  it('counts synchronous tool work against its original deadline even before timers can run', async () => {
    const ref = source('sync-budget'),
      selected = session({ currentSupplements: [ref] })
    let now = 100
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
    try {
      const wrapped = guardTools(
        {
          slow: tool({
            inputSchema: z.object({}),
            execute: async () => {
              now += 60_001
              return 'late-private-body'
            }
          })
        },
        {},
        { caller: 'assistant', zh: false, readSession: selected }
      )
      await expect(
        (wrapped.slow.execute as NonNullable<Tool['execute']>)({}, { toolCallId: 'slow', messages: [], context: {} })
      ).rejects.toThrow('TOOL_EXECUTION_FAILED')
      expect(db.prepare('SELECT status,detail FROM agent_audit').all()).toEqual([{ status: 'error', detail: 'TOOL_EXECUTION_FAILED' }])
      expect(() => selected.assertCurrent()).not.toThrow()
      expect(JSON.stringify(db.prepare('SELECT * FROM agent_audit').all())).not.toContain('late-private-body')
    } finally {
      clock.mockRestore()
    }
  })
  it('cancels only an expired tool operation, suppresses its late result and keeps the reader usable', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const ref = source('tool-timeout'),
      selected = session({ currentSupplements: [ref] })
    let signal: AbortSignal | undefined, release!: () => void
    const gate = new Promise<string>((resolve) => {
        release = () => resolve('late-private-body')
      }),
      completed: string[] = []
    const wrapped = guardTools(
      {
        slow: tool({
          inputSchema: z.object({}),
          execute: async (_, options) => {
            signal = options.abortSignal
            return gate
          }
        }),
        read: tool({ inputSchema: z.object({}), execute: async () => JSON.stringify(selected.readRoot(ref)) })
      },
      {},
      { caller: 'assistant', zh: false, readSession: selected, onCompleted: (name) => completed.push(name) }
    )
    const pending = (wrapped.slow.execute as NonNullable<Tool['execute']>)({}, { toolCallId: 'slow', messages: [], context: {} }).then(
      (value: unknown) => ({ value, error: null }),
      (error: unknown) => ({ value: null, error })
    )
    try {
      await vi.advanceTimersByTimeAsync(60_000)
      const result = await pending
      expect(result.error).toMatchObject({ message: 'TOOL_EXECUTION_FAILED' })
      expect(signal?.aborted).toBe(true)
      release()
      await Promise.resolve()
      expect(completed).toEqual([])
      expect(() => selected.assertCurrent()).not.toThrow()
      expect(await (wrapped.read.execute as NonNullable<Tool['execute']>)({}, { toolCallId: 'read', messages: [], context: {} })).toContain(
        'row-0-sentinel'
      )
      expect(completed).toEqual(['read'])
    } finally {
      release()
      await pending
    }
  })
  it.each(['context', 'sdk'] as const)('honors %s cancellation while a tool is still awaiting I/O', async (origin) => {
    const ref = source('tool-cancel'),
      selected = session({ currentSupplements: [ref] }),
      controller = new AbortController()
    let release!: () => void
    const gate = new Promise<string>((resolve) => {
      release = () => resolve('late-private-body')
    })
    const wrapped = guardTools(
      { read: tool({ inputSchema: z.object({}), execute: async () => gate }) },
      {},
      { caller: 'assistant', zh: false, readSession: selected, ...(origin === 'context' ? { signal: controller.signal } : {}) }
    )
    let settled = false
    const pending = (wrapped.read.execute as NonNullable<Tool['execute']>)(
      {},
      { toolCallId: 'read', messages: [], context: {}, ...(origin === 'sdk' ? { abortSignal: controller.signal } : {}) }
    ).then(
      () => {
        settled = true
      },
      (error: unknown) => {
        settled = true
        return error
      }
    )
    try {
      await Promise.resolve()
      controller.abort()
      await new Promise((resolve) => setImmediate(resolve))
      expect(settled).toBe(true)
      expect(await pending).toMatchObject({ message: 'TOOL_EXECUTION_FAILED' })
      expect(() => selected.assertCurrent()).not.toThrow()
    } finally {
      release()
      await pending
    }
  })
  it('captures an owning private-derived native note with zero durable/input-cache writes', () => {
    source('origin', 1, 'attachment')
    const ref = nativeNote('derived', 'private-native-sentinel')
    const state = (db.prepare('SELECT state FROM note_docs WHERE note_id=?').get('derived') as { state: Buffer }).state
    const update = addAttachmentOrigins(state, ['origin'])!
    db.prepare('INSERT INTO note_updates(note_id,"update",created_at) VALUES(?,?,1)').run('derived', Buffer.from(update))
    db.prepare("UPDATE notes SET ai_excluded=1 WHERE id='derived'").run()
    const selected = session({ currentSupplements: [ref] })
    expect(JSON.stringify(selected.readRoot(ref))).toContain('private-native-sentinel')
    expect(selected.authorize(ref, 'local_embedding', { type: 'local' }).decision).toBe('denied')
    const cloud = { type: 'cloud' as const, providerId: 'provider', endpointIdentity: endpointIdentity('https://fixture.invalid/v1') }
    expect(selected.authorizeQuery(cloud).reasonCode).toBe('PRIVATE_CLOUD_EMBEDDING_FORBIDDEN')
    for (const table of ['derived_payloads', 'representation_revisions', 'embedding_cache_entries', 'index_pins'])
      expect(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({ n: 0 })
    db.prepare("UPDATE notes SET user_ai_excluded=1 WHERE id='derived'").run()
    expect(() => selected.readRoot(ref)).toThrow('AI_EXCLUDED')
    expect(selected.retainedBytes).toBe(0)
  })
  it('rechecks the actual reader after an awaited tool and never returns a revoked body', async () => {
    const ref = source('private', 1, 'attachment'),
      selected = session({ currentSupplements: [ref] })
    let resume!: () => void
    const barrier = new Promise<void>((resolve) => {
      resume = resolve
    })
    const wrapped = guardTools(
      {
        read: tool({
          inputSchema: z.object({}),
          execute: async () => {
            const frozen = selected.readRoot(ref)
            await barrier
            return JSON.stringify(frozen)
          }
        })
      },
      {},
      { caller: 'assistant', zh: false, readSession: selected }
    )
    const result = (wrapped.read.execute as NonNullable<Tool['execute']>)({}, { toolCallId: 'read', messages: [], context: {} })
    db.prepare("UPDATE conversation_attachments SET removed_at=1 WHERE source_id='private'").run()
    resume()
    await expect(result).rejects.toThrow('TOOL_EXECUTION_FAILED')
    expect(selected.released).toBe(true)
    expect(selected.retainedBytes).toBe(0)
    expect(db.prepare('SELECT status,detail FROM agent_audit').all()).toEqual([{ status: 'error', detail: 'TOOL_EXECUTION_FAILED' }])
  })
  it('chooses a deliberate transient note before reads when its old public durable membership becomes private', () => {
    const bundle = publish('old-public-index-sentinel')
    source('origin', 1, 'attachment')
    const ref = nativeNote('native-note', 'new-private-native-sentinel')
    const state = (db.prepare('SELECT state FROM note_docs WHERE note_id=?').get('native-note') as { state: Buffer }).state
    db.prepare('INSERT INTO note_updates(note_id,"update",created_at) VALUES(?,?,1)').run(
      'native-note',
      Buffer.from(addAttachmentOrigins(state, ['origin'])!)
    )
    db.prepare("UPDATE notes SET ai_excluded=1 WHERE id='native-note'").run()
    const access = createKnowledgeAccess(db, vaultId)
    expect(access.authorize({ rootRef: ref, conversationId: 'chat', purpose: 'semantic_judgment', sink: { type: 'local' } }).decision).toBe(
      'allowed'
    )
    expect(
      access.storedReadScope(
        { rootRef: ref, conversationId: 'chat', purpose: 'semantic_judgment', sink: { type: 'local' } },
        bundle.revision.id
      )
    ).toBeNull()
    const planner = createScopePlanner({ vaultId, connection: db })
    const readInput = {
      requestedHardScope: null,
      conversationId: 'chat',
      purpose: 'semantic_judgment' as const,
      sink: { type: 'local' as const },
      queryEmbeddingSink: null,
      constraints: []
    }
    const plan = planner.plan({ ...readInput, manifestId: new RepresentationStore({ vaultId, connection: db }).active()!.manifest.id })
    expect(plan.roots).toEqual([])
    for (const channel of ['chunk', 'lexical', 'vector'] as const)
      expect(JSON.parse(db.transaction(() => planner.eligibility(plan, channel))().parameters[0])).toEqual([])
    const selected = session({ currentSupplements: [ref] })
    expect(selected.bindings.map((b) => b.kind)).toEqual(['transient_snapshot'])
    expect(JSON.stringify(selected.readRoot(ref))).toContain('new-private-native-sentinel')
    expect(JSON.stringify(selected.readRoot(ref))).not.toContain('old-public-index-sentinel')
    expect(selected.durable).toBeNull()
    expect(db.prepare("SELECT count(*) AS n FROM index_pins WHERE owner_type='reader'").get()).toEqual({ n: 0 })
  })
  it('reads a long single table through explicit continuation with no preview cap or omitted tail', () => {
    const ref = source('table', 1, 'attachment')
    const text = Array.from({ length: 251 }, (_, row) => `|${row}|🙂row-${row}-tail|`).join('\n')
    db.prepare('UPDATE source_segments SET text=? WHERE source_id=?').run(text, 'table')
    const selected = session({ currentSupplements: [ref] })
    let cursor: EvidenceCursor | null = { unit: 0, char: 0 },
      joined = '',
      reads = 0
    while (cursor) {
      const part = readEvidenceRange(selected, ref, cursor, 1, 101)
      expect(JSON.stringify(part.view)).not.toContain('row-250-tail')
      expect(part.parts.every((p) => !('text' in p.unit))).toBe(true)
      for (const p of part.parts) {
        expect(Buffer.from(p.text ?? '').toString('utf8')).toBe(p.text)
        joined += p.text
      }
      cursor = part.next
      reads++
      if (reads === 1) db.prepare("UPDATE source_segments SET text='new-current-sentinel' WHERE source_id='table'").run()
      if (reads > 100) throw new Error('continuation did not progress')
    }
    expect(joined).toBe(text)
    expect(joined).toContain('row-250-tail')
    expect(reads).toBeGreaterThan(1)
    expect(readEvidenceText(selected, ref).units[0].identity.kind).toBe('native_segment')
  })
  it('adapts fixed durable SourceIR units and carries their real version and coverage', () => {
    const a = publish('selected-A-content'),
      selected = session()
    publish('replacement-B-content')
    const view = readEvidenceText(selected, a.sourceIR.rootRef)
    expect(view.binding.kind).toBe('durable_manifest')
    expect(view.units[0].identity).toEqual({ kind: 'semantic_unit', id: a.units[0].unit.unitId })
    expect(view.units[0].nativeId).toBe('native-block')
    expect(view.units[0].text).toBe('selected-A-content')
    expect(view.units[0].nativeRefs[0].revisionId).toBe(a.revision.id)
    expect(view.coverage.kind).toBe('durable_manifest')
  })
  it('uses the actual source_read/note_read tools and wrapped audit with frozen native inputs', async () => {
    const sourceRef = source('tool-source', 251, 'attachment'),
      noteRef = nativeNote('tool-note', 'tool-native-note-sentinel')
    const selected = session({ currentSupplements: [sourceRef, noteRef] })
    const state: AgentSession = {
      zh: false,
      model: '',
      tier: 'basic',
      scope: { type: 'all' },
      incognito: true,
      conversationId: 'chat',
      messageId: 'fixture',
      hits: [],
      skills: [],
      readSession: selected,
      attachmentSourceIds: ['tool-source'],
      web: {
        gate: { status: 'not-allowed', offerTools: false, preSearch: false, timeSensitive: false, explicitAsk: false, coverage: 'none' },
        searches: 0,
        reads: 0,
        allowedUrls: new Set(),
        userText: ''
      }
    }
    const wrapped = guardTools(buildTools(state), {}, { caller: 'assistant', zh: false, conversationId: 'chat', readSession: selected })
    const execute = async (name: string, args: unknown) => {
      const parsed = (wrapped[name].inputSchema as { parse: (value: unknown) => unknown }).parse(args)
      return (wrapped[name].execute as NonNullable<Tool['execute']>)(parsed, { toolCallId: name, messages: [], context: {} })
    }
    db.prepare("UPDATE source_segments SET text='new-current-secret' WHERE source_id='tool-source'").run()
    nativeNote('tool-note', 'new-current-note-secret')
    const tail = await execute('source_read', { sourceId: 'tool-source', from: 250, count: 1 })
    expect(tail).toContain('row-250-sentinel')
    expect(tail).not.toContain('new-current-secret')
    const note = await execute('note_read', { noteId: 'tool-note' })
    expect(note).toContain('tool-native-note-sentinel')
    expect(note).toContain('tool-note-block')
    expect(note).not.toContain('new-current-note-secret')
    const found = await execute('note_find', { query: 'tool-native-note-sentinel', includeExcerpt: true })
    expect(found).toContain('tool-native-note-sentinel')
    expect(found).not.toContain('new-current-note-secret')
    expect(await execute('note_find', { query: 'new-current-note-secret' })).toContain('None.')
    const imported = await execute('knowledge_search', { importedRange: { startAt: 0, endAt: 2 }, query: 'row-250-sentinel' })
    expect(imported).toContain('tool-source')
    expect(await execute('knowledge_search', { importedRange: { startAt: 0, endAt: 2 }, query: 'new-current-secret' })).not.toContain(
      'tool-source'
    )
    expect(JSON.stringify(db.prepare('SELECT * FROM agent_audit').all())).not.toContain('sentinel')
  })
  it('reads captured native image bytes by their actual hash and rechecks the owner across I/O', async () => {
    const ref = nativeNote('image-note'),
      bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6x0AAAAASUVORK5CYII=', 'base64'),
      assetId = payloadHash(bytes),
      path = storedAssetPath(join(fixture.dir, 'vault', 'assets'), assetId, 'png')
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, bytes)
    db.prepare("INSERT INTO assets(id,ext,mime,size,created_at) VALUES(?,'png','image/png',?,1)").run(assetId, bytes.length)
    db.prepare('UPDATE note_docs SET state=? WHERE note_id=?').run(
      Buffer.from(
        jsonToYState({
          type: 'doc',
          content: [
            {
              type: 'cornellRow',
              attrs: { id: 'image-row' },
              content: [
                { type: 'cornellCue', content: [] },
                { type: 'cornellBody', content: [{ type: 'image', attrs: { id: 'image', src: `jiwei://asset/${assetId}.png` } }] }
              ]
            }
          ]
        })
      ),
      'image-note'
    )
    const selected = session({ currentSupplements: [ref] })
    nativeNote('image-note', 'changed-current-image-reference')
    expect(await noteImageData(selected, 'image-note', 'image')).toEqual({ data: bytes.toString('base64'), mediaType: 'image/png' })
    writeFileSync(path, Buffer.from('tampered'))
    await expect(noteImageData(selected, 'image-note', 'image')).rejects.toThrow('NOTE_IMAGE_HASH_MISMATCH')
    writeFileSync(path, bytes)
    const pending = noteImageData(selected, 'image-note', 'image')
    db.prepare("UPDATE notes SET ai_excluded=1,user_ai_excluded=1 WHERE id='image-note'").run()
    await expect(pending).rejects.toThrow()
    expect(sliceEvidenceText('A😀B', 0, 2)).toEqual({ text: 'A', end: 1, next: 1 })
    expect(sliceEvidenceText('A😀B', 1, 1)).toEqual({ text: '😀', end: 3, next: 3 })
    expect(() => sliceEvidenceText('A😀B', 2, 1)).toThrow('INVALID_READ_RANGE')
  })
  it('does not report a successful write as failed when that write changes source policy', async () => {
    const ref = source('A'),
      selected = session({ currentSupplements: [ref] })
    const wrapped = guardTools(
      {
        edit: tool({
          inputSchema: z.object({}),
          execute: async () => {
            db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='A'").run()
            return 'saved'
          }
        })
      },
      { edit: { level: 'write', proposal: true } },
      { caller: 'assistant', zh: false, readSession: selected }
    )
    expect(await (wrapped.edit.execute as NonNullable<Tool['execute']>)({}, { toolCallId: 'edit', messages: [], context: {} })).toBe(
      'saved'
    )
    expect(db.prepare('SELECT status,detail FROM agent_audit').all()).toEqual([{ status: 'ok', detail: null }])
    expect(() => selected.assertCurrent()).toThrow('READ_SESSION_POLICY_CHANGED')
  })
  it('never exposes disabled durable text through full-source view/range despite its presence in the selected SourceIR', () => {
    const bundle = publish('allowed-sentinel', null, 'disabled-private-sentinel'),
      selected = session()
    expect(selected.readRoot(bundle.sourceIR.rootRef).kind).toBe('durable_manifest')
    const view = readEvidenceText(selected, bundle.sourceIR.rootRef)
    expect(view.units).toHaveLength(1)
    expect(view.units[0].text).toBe('allowed-sentinel')
    expect(JSON.stringify(view)).not.toContain('disabled-private-sentinel')
    expect(JSON.stringify(readEvidenceRange(selected, bundle.sourceIR.rootRef, { unit: 0, char: 0 }, 20, 12000))).not.toContain(
      'disabled-private-sentinel'
    )
  })
  it.each(['disabled', 'foreign', 'duplicate', 'empty'] as const)(
    'selected chunk reads reject %s selection instead of expanding scope',
    (kind) => {
      const bundle = publish('allowed-sentinel', null, 'disabled-private-sentinel')
      const selected = session(),
        root = bundle.sourceIR.rootRef
      const allowed = bundle.units[0].chunkId
      const read = selected.readChunks(root, [allowed])
      expect(read.revision.units.map((item) => item.text)).toEqual(['allowed-sentinel'])
      expect(read.revision.totalUnitCount).toBe(2)
      expect('artifactBytes' in read.revision).toBe(false)
      const invalid =
        kind === 'disabled'
          ? [bundle.units[1].chunkId]
          : kind === 'foreign'
            ? ['outside-selected-revision']
            : kind === 'duplicate'
              ? [allowed, allowed]
              : []
      expect(() => selected.readChunks(root, invalid)).toThrow(
        kind === 'disabled' || kind === 'foreign' ? 'CHUNK_OUTSIDE_EFFECTIVE_SCOPE' : 'INVALID_CHUNK_SELECTION'
      )
      expect(selected.released).toBe(true)
    }
  )
  it('rechecks the actual root policy once when reading durable eligibility in a SQLite snapshot', () => {
    const ref = source('eligible-once'),
      prepare = db.prepare.bind(db),
      statements: { mockRestore(): void }[] = []
    let checks = 0
    const observe = vi.spyOn(db, 'prepare').mockImplementation((sql) => {
      const statement = prepare(sql)
      if (sql === 'SELECT title,ai_excluded,deleted_at,space FROM sources WHERE id=?') {
        const get = statement.get.bind(statement)
        statements.push(
          vi.spyOn(statement, 'get').mockImplementation((...parameters) => {
            if (parameters[0] === ref.entityId) checks++
            return get(...parameters)
          })
        )
      }
      return statement
    })
    try {
      publishSelectedCorpus(db, vaultId, [{ root: ref, units: [{ nativeId: 'eligible-once-0', text: 'selected body' }] }])
      const reader = session({ conversationId: null }).durable!
      reader.assertCurrent()
      checks = 0
      const eligible = db.transaction(() => {
        const relation = reader.eligibility('chunk')
        return db
          .prepare(relation.sql)
          .pluck()
          .all(...relation.parameters)
      })()
      expect(eligible).toEqual(reader.scope.members.map((member) => member.chunkRevisionId))
      expect(eligible).toHaveLength(1)
      expect(checks).toBe(1)
      db.prepare("DELETE FROM index_pins WHERE owner_type='reader' AND owner_id=?").run(reader.context.requestId)
      expect(db.transaction(() => reader.eligibility('chunk'))).toThrow('READER_PIN_RELEASED')
    } finally {
      for (const statement of statements) statement.mockRestore()
      observe.mockRestore()
    }
  })
  it('validates one pinned snapshot for selected candidate hydration across multiple roots', () => {
    const first = source('hydration-first'),
      second = source('hydration-second')
    publishSelectedCorpus(db, vaultId, [
      { root: first, units: [{ nativeId: 'hydration-first-0', text: 'first selected body' }] },
      { root: second, units: [{ nativeId: 'hydration-second-0', text: 'second selected body' }] }
    ])
    const selected = session({ conversationId: null }, { reuseStableCorpus: true }),
      candidates = selectedCandidates(selected, { type: 'all' }, {}, {}),
      keys = selected.durable!.scope.members.map((member) => 'chunk:' + member.chunkRevisionId),
      prepared = vi.spyOn(db, 'prepare'),
      manifestChecks = vi.spyOn(RepresentationStore.prototype, 'getManifest')
    try {
      const bodies = candidates.hydrate(keys).map(({ view, unit }) => [view.rootRef.entityId, unit.text])
      expect(bodies).toEqual([
        ['hydration-first', 'first selected body'],
        ['hydration-second', 'second selected body']
      ])
      expect(prepared.mock.calls.filter(([sql]) => sql.startsWith('SELECT 1 FROM index_pins WHERE id=? AND manifest_id=?'))).toHaveLength(1)
      expect(manifestChecks).toHaveBeenCalledTimes(1)
    } finally {
      prepared.mockRestore()
      manifestChecks.mockRestore()
    }
  })
  it('discards the complete candidate hydration batch after a committed WAL revocation during its second root', () => {
    db.pragma('journal_mode=WAL')
    const first = source('hydration-first'),
      second = source('hydration-second')
    publishSelectedCorpus(db, vaultId, [
      { root: first, units: [{ nativeId: 'hydration-first-0', text: 'first selected body' }] },
      { root: second, units: [{ nativeId: 'hydration-second-0', text: 'second selected body' }] }
    ])
    const selected = session({ conversationId: null }, { reuseStableCorpus: true }),
      candidates = selectedCandidates(selected, { type: 'all' }, {}, {}),
      keys = selected.durable!.scope.members.map((member) => 'chunk:' + member.chunkRevisionId),
      writer = openKnowledgeConnection(db.name),
      prepare = db.prepare.bind(db)
    let readCount = 0
    let committed = 0
    const observe = vi.spyOn(db, 'prepare').mockImplementation((sql) => {
      if (sql.includes('FROM parser_artifacts WHERE revision_id=?') && ++readCount === 2)
        committed = writer.prepare('UPDATE sources SET ai_excluded=1 WHERE id=?').run(second.entityId).changes
      return prepare(sql)
    })
    try {
      expect(() => candidates.hydrate(keys)).toThrow('KNOWLEDGE_READ_CHANGED')
      expect(committed).toBe(1)
      expect(selected.released).toBe(true)
      expect(db.prepare("SELECT count(*) AS n FROM index_pins WHERE owner_type='reader'").get()).toEqual({ n: 0 })
    } finally {
      observe.mockRestore()
      writer.close()
    }
  })
  it('offers the note reader for actual default-none note supplements but never for explicit empty scope', async () => {
    const ref = nativeNote('attached-note', 'note-only-tail')
    db.prepare(`UPDATE conversations SET scope='{"type":"none"}',meta=? WHERE id='chat'`).run(
      JSON.stringify({ attachmentNotes: ['attached-note'] })
    )
    const make = (readSession: RequestReadSession): AgentSession => ({
      zh: false,
      model: '',
      tier: 'basic',
      scope: { type: 'none' },
      incognito: true,
      conversationId: 'chat',
      messageId: 'fixture',
      hits: [],
      skills: [],
      readSession,
      web: {
        gate: { status: 'not-allowed', offerTools: false, preSearch: false, timeSensitive: false, explicitAsk: false, coverage: 'none' },
        searches: 0,
        reads: 0,
        allowedUrls: new Set(),
        userText: ''
      }
    })
    const defaults = session({ currentSupplements: [ref] }),
      tools = buildTools(make(defaults))
    expect(tools.note_read).toBeDefined()
    expect(
      await (tools.note_read.execute as NonNullable<Tool['execute']>)(
        { noteId: 'attached-note' },
        { toolCallId: 'note', messages: [], context: {} }
      )
    ).toContain('note-only-tail')
    const empty = session({ requestedHardScope: [], currentSupplements: [ref] })
    expect(buildTools(make(empty)).note_read).toBeUndefined()
  })
})

describe('actual retrieve consumes the owned selected request', () => {
  it('adds separately citeable adjacent paragraphs and a chapter from the selected revision without filling ranking slots', async () => {
    const ref = source('adjacent', 5),
      other = source('unselected', 1),
      query = 'COOLANT-497',
      units = [
        { nativeId: 'adjacent-0', kind: 'section' as const, text: 'Thermal acceptance chapter' },
        { nativeId: 'adjacent-1', kind: 'paragraph' as const, parentNativeId: 'adjacent-0', text: 'Testing applies at ambient pressure.' },
        { nativeId: 'adjacent-2', kind: 'paragraph' as const, parentNativeId: 'adjacent-0', text: `${query} uses a 48-hour cycle.` },
        {
          nativeId: 'adjacent-3',
          kind: 'paragraph' as const,
          parentNativeId: 'adjacent-0',
          text: 'A blocked line requires a manual check.'
        },
        { nativeId: 'adjacent-4', kind: 'paragraph' as const, text: 'Unrelated neighboring chapter' }
      ]
    const { bundles } = publishSelectedCorpus(db, vaultId, [
      { root: ref, units },
      { root: other, units: [{ nativeId: 'unselected-0', text: `${query} wrong root` }] }
    ])
    const selected = session({ conversationId: null, requestedHardScope: [ref] }, { query: { text: query } })
    const published = await retrieve(query, { type: 'all' }, 1, {}, null, undefined, { readSession: selected })
    expect(published.hits.map(({ text }) => text)).toEqual([units[2].text])
    publishSelectedCorpus(db, vaultId, [{ root: ref, units: units.map((unit, index) => ({ ...unit, text: `CURRENT-${index}` })) }])
    const additions = expandSelectedContext(selected, published.hits, published.hits, { tokenBudget: 800 })
    expect(additions.map(({ text }) => text)).toEqual([units[0].text, units[1].text, units[3].text])
    expect(additions.every((hit) => hit.score === 0 && hit.via === 'context')).toBe(true)
    expect(published.hits.map(({ text }) => text)).toEqual([units[2].text])
    expect(selectedContextCost(additions)).toBeLessThanOrEqual(800)
    const [chapter, before, after] = additions
    const oneNeighborBudget = Math.max(selectedContextCost([chapter, before]), selectedContextCost([chapter, after]))
    expect(selectedContextCost(additions)).toBeGreaterThan(oneNeighborBudget)
    expect(
      expandSelectedContext(selected, published.hits, published.hits, { tokenBudget: oneNeighborBudget }).map(({ text }) => text)
    ).toEqual([units[0].text, units[3].text])
    expect(expandSelectedContext(selected, published.hits, [...published.hits, ...additions], { tokenBudget: 800 })).toEqual([])
    expect(expandSelectedContext(selected, published.hits, published.hits, { tokenBudget: 1 })).toEqual([])

    const captured = createCitationSnapshotter(selected).many(additions)
    expect(captured).toHaveLength(3)
    for (const [index, snapshot] of captured.entries()) {
      const hit = additions[index],
        immutable = bundles[0].units[[0, 1, 3][index]]
      expect(snapshot).toMatchObject({
        originalTextHash: immutable.contentHash,
        envelope: {
          identity: { rootRef: ref, revisionId: bundles[0].revision.id, spans: immutable.unit.orderedSpans },
          selection: { unit: { kind: 'semantic_unit', id: immutable.unit.unitId }, textRange: { start: 0, end: hit.text.length } }
        }
      })
    }
    expect(createSourceIntegrityTracker(selected)([...published.hits, ...additions])[0]).toMatchObject({
      readTextUnits: 4,
      availableTextUnits: 5,
      knownContentComplete: false
    })
    db.prepare('UPDATE sources SET ai_excluded=1 WHERE id=?').run(ref.entityId)
    expect(() => expandSelectedContext(selected, published.hits, published.hits, { tokenBudget: 800 })).toThrow()
  })

  it('supplies new paragraph text when the ranked hit and neighbor share a contextual span', async () => {
    const ref = source('adjacent-shared-context', 3),
      query = 'FLOW-CALIBRATION-577',
      paragraph = 'Inspection takes 25 minutes and the rinse takes 15 minutes.',
      requires = [{ nativeId: 'adjacent-shared-context-0', type: 'requires_context' as const, includeTargetSpan: true }]
    const { bundles } = publishSelectedCorpus(db, vaultId, [
      {
        root: ref,
        units: [
          { nativeId: 'adjacent-shared-context-0', kind: 'section', text: 'Plant operating procedures' },
          { nativeId: 'adjacent-shared-context-1', kind: 'paragraph', parentNativeId: 'adjacent-shared-context-0', text: query, requires },
          {
            nativeId: 'adjacent-shared-context-2',
            kind: 'paragraph',
            parentNativeId: 'adjacent-shared-context-0',
            text: paragraph,
            requires
          }
        ]
      }
    ])
    const selected = session({ conversationId: null, requestedHardScope: [ref] }, { query: { text: query } }),
      { hits } = await retrieve(query, { type: 'all' }, 1, {}, null, undefined, { readSession: selected })
    expect(hits.map(({ text }) => text)).toEqual([query])
    expect(hits[0].evidence?.nativeRefs).toEqual(bundles[0].units[1].unit.orderedSpans)

    const additions = expandSelectedContext(selected, hits, hits, { tokenBudget: 800 })
    expect(additions.map(({ text }) => text)).toEqual([paragraph])
    expect(additions[0]).toMatchObject({ via: 'context', evidence: { nativeRefs: bundles[0].units[2].unit.orderedSpans } })
    expect(expandSelectedContext(selected, hits, [...hits, ...additions], { tokenBudget: 800 })).toEqual([])
    expect(expandSelectedContext(selected, hits, hits, { tokenBudget: 1 })).toEqual([])
  })

  it('does not widen adjacency across a disabled chunk, navigation parent or chapter boundary', async () => {
    const ref = source('adjacent-fenced', 6),
      query = 'ORDINAL-FENCE-805'
    publishSelectedCorpus(db, vaultId, [
      {
        root: ref,
        units: [
          { nativeId: 'adjacent-fenced-0', kind: 'section', projectionRole: 'navigation', text: 'NAVIGATION-PARENT' },
          { nativeId: 'adjacent-fenced-1', kind: 'paragraph', parentNativeId: 'adjacent-fenced-0', text: 'EARLIER-NONADJACENT' },
          {
            nativeId: 'adjacent-fenced-2',
            kind: 'paragraph',
            parentNativeId: 'adjacent-fenced-0',
            text: 'DISABLED-PARAGRAPH',
            enabled: false
          },
          { nativeId: 'adjacent-fenced-3', kind: 'paragraph', parentNativeId: 'adjacent-fenced-0', text: query },
          { nativeId: 'adjacent-fenced-4', kind: 'paragraph', parentNativeId: 'adjacent-fenced-5', text: 'NEXT-OTHER-CHAPTER' },
          { nativeId: 'adjacent-fenced-5', kind: 'section', text: 'OTHER-CHAPTER' }
        ]
      }
    ])
    const selected = session({ conversationId: null, requestedHardScope: [ref] }, { query: { text: query } }),
      result = await retrieve(query, { type: 'all' }, 1, {}, null, undefined, { readSession: selected })
    expect(result.hits.map(({ text }) => text)).toEqual([query])
    expect(expandSelectedContext(selected, result.hits, result.hits, { tokenBudget: 800 })).toEqual([])
  })

  it('uses physical lexical membership and frozen hydration through current edits and active publication', async () => {
    const a = publish('SELECTED-017 冻结正文可靠线索'),
      selected = session()
    const before = (await retrieve('SELECTED-017', { type: 'all' }, 8, {}, null, undefined, { readSession: selected })).hits
    expect(before).toHaveLength(1)
    expect(before[0]).toMatchObject({
      text: 'SELECTED-017 冻结正文可靠线索',
      ownerId: 'native-block',
      via: 'keyword',
      evidence: { bindingKind: 'durable_manifest', versionId: a.revision.id }
    })
    expect(before[0].sim).toBeUndefined()
    db.prepare("UPDATE blocks SET text='MUTABLE-NEW' WHERE id='native-block'").run()
    publish('REPLACEMENT-099 新版正文')
    expect((await retrieve('SELECTED-017', { type: 'all' }, 8, {}, null, undefined, { readSession: selected })).hits[0].text).toBe(
      before[0].text
    )
    expect((await retrieve('MUTABLE-NEW', { type: 'all' }, 8, {}, null, undefined, { readSession: selected })).hits).toEqual([])
    expect((await retrieve('SELECTED-017', { type: 'all' }, 8, {}, null, undefined, { readSession: session() })).hits).toEqual([])
  })
  it('does not expand explicit empty/A with title routing, priority or allow IDs', async () => {
    publish('唯一编号 ABC-432')
    const outside = source('outside', 1, 'attachment')
    const selected = session({ requestedHardScope: [root('native-note', 'note')], currentSupplements: [outside] })
    const hits = (
      await retrieve(
        'ABC-432',
        { type: 'all' },
        8,
        {},
        null,
        { sourceIds: ['outside'] },
        { readSession: selected, priorityIds: { notes: [], sources: ['outside'] } }
      )
    ).hits
    expect(hits.map((h) => h.parentId)).toEqual(['native-note'])
    expect(
      (
        await retrieve('ABC-432', { type: 'all' }, 8, {}, null, undefined, {
          readSession: session({ requestedHardScope: [] }),
          priorityIds: { notes: ['native-note'], sources: [] }
        })
      ).hits
    ).toEqual([])
    expect((await retrieve('ABC-432', { type: 'all' }, 8, {}, null, undefined, { readSession: selected, sourceIds: [] })).hits).toEqual([])
  })
  it('uses real default-none project/attachment members rather than the lossy display scope', async () => {
    db.prepare("INSERT INTO chat_projects(id,name,library_scope,created_at,updated_at) VALUES('project','fixture','none',1,1)").run()
    db.prepare("UPDATE conversations SET project_id='project',incognito=0,scope=? WHERE id='chat'").run(JSON.stringify({ type: 'none' }))
    const ref = source('project-attachment', 1, 'attachment')
    db.prepare("UPDATE source_segments SET text='DEFAULT-ATTACHMENT-221' WHERE source_id='project-attachment'").run()
    const selected = session({ currentSupplements: [ref] })
    expect(selected.bindings.map((b) => b.rootRef)).toEqual([ref])
    for (const display of [{ type: 'none' }, { type: 'items', notes: [], sources: [] }] as import('@shared/schemas').ChatScope[]) {
      const hits = (await retrieve('DEFAULT-ATTACHMENT-221', structuredClone(display), 8, {}, null, undefined, { readSession: selected }))
        .hits
      expect(hits.map((h) => h.parentId)).toEqual(['project-attachment'])
    }
    const empty = session({ requestedHardScope: [], currentSupplements: [ref] })
    expect(
      (
        await retrieve('DEFAULT-ATTACHMENT-221', { type: 'all' }, 8, {}, null, undefined, {
          readSession: empty,
          priorityIds: { notes: [], sources: ['project-attachment'] }
        })
      ).hits
    ).toEqual([])
  })
  it('keeps native table tails and exact identifier boundaries without persistent membership', async () => {
    const sourceRef = source('attachment', 251, 'attachment')
    db.prepare("UPDATE source_segments SET text='XJ-0177' WHERE source_id='attachment'").run()
    db.prepare("UPDATE source_segments SET text='XJ-017 tail-250' WHERE id='attachment-250'").run()
    const selected = session({ currentSupplements: [sourceRef] })
    const domain = selectedCandidates(selected, { type: 'all' }, {}, {})
    const exact = domain.lexical('XJ-017').exact
    expect(exact).toHaveLength(1)
    expect(domain.hydrate(exact)[0].unit.text).toBe('XJ-017 tail-250')
    db.prepare("UPDATE source_segments SET text='changed' WHERE source_id='attachment'").run()
    const hits = (await retrieve('tail-250', { type: 'all' }, 8, {}, null, undefined, { readSession: selected })).hits
    expect(hits[0]).toMatchObject({ text: 'XJ-017 tail-250', ownerId: 'attachment-250', evidence: { bindingKind: 'transient_snapshot' } })
    expect(db.prepare('SELECT count(*) n FROM index_revision_entries').get()).toEqual({ n: 0 })
  })
  it('distinguishes empty, executed no match, missing members and lexical-only results without exposing missing roots', async () => {
    const empty = await retrieve('query', { type: 'all' }, 8, {}, null, undefined, { readSession: session() })
    expect(empty).toEqual({ hits: [], availability: 'empty_domain', method: 'none', reasonCodes: [] })
    publish('VISIBLE-012')
    const noMatch = await retrieve('unmatched', { type: 'all' }, 8, {}, null, undefined, { readSession: session() })
    expect(noMatch).toEqual({
      hits: [],
      availability: 'ready',
      method: 'lexical',
      reasonCodes: ['NO_MODEL', 'RERANKER_NOT_CONFIGURED'],
      evidenceGroups: [],
      grouping: { state: 'complete' },
      reranker: { state: 'reranker_unavailable', reasonCode: 'RERANKER_NOT_CONFIGURED' },
      queryFacets: [
        {
          id: expect.stringMatching(/^[0-9a-f-]{36}$/),
          lexical: 'searched',
          vector: 'unavailable',
          candidateCount: 0,
          returnedEvidenceCount: 0
        }
      ]
    })
    source('UNREAD-TITLE-SENTINEL')
    const partial = await retrieve('VISIBLE-012', { type: 'all' }, 8, {}, null, undefined, { readSession: session() })
    expect(partial).toMatchObject({
      availability: 'partial',
      method: 'lexical',
      reasonCodes: ['SELECTED_MEMBERS_UNAVAILABLE', 'NO_MODEL', 'RERANKER_NOT_CONFIGURED']
    })
    expect(partial.hits).toHaveLength(1)
    expect(JSON.stringify(partial)).not.toContain('UNREAD-TITLE-SENTINEL')
    // A partially ready library still returns its readable hits; the caller adds
    // retrievalFeedback so unread material is never presented as absent.
    expect(requireRetrievalHits(partial)).toHaveLength(1)
    const narrowed = await retrieve('VISIBLE-012', { type: 'all' }, 8, {}, null, undefined, { readSession: session(), notesOnly: true })
    expect(narrowed.availability).toBe('ready')
  })
  it('reports not-ready and unknown constraint provenance, and never revives released evidence', async () => {
    expect((await retrieve('query', { type: 'all' }, 8, {}, null, undefined, { readSession: session() })).hits).toEqual([])
    source('unindexed')
    const unread = await retrieve('query', { type: 'all' }, 8, {}, null, undefined, { readSession: session() })
    expect(unread).toMatchObject({ hits: [], availability: 'not_ready', method: 'none' })
    expect(() => requireRetrievalHits(unread)).toThrow('RETRIEVAL_NOT_READY')
    publish('SELECTED-017')
    const selected = session()
    await expect(
      retrieve('query', { type: 'all' }, 8, { personId: 'speaker' }, null, undefined, { readSession: selected })
    ).rejects.toThrow('PROVENANCE_UNKNOWN')
    selected.release()
    await expect(retrieve('SELECTED-017', { type: 'all' }, 8, {}, null, undefined, { readSession: selected })).rejects.toThrow('RELEASED')
  })
})

function controlledEmbedding(dimension = 768) {
  fixture.sends = 0
  fixture.counts = 0
  fixture.beforeSend = null
  fixture.beforeCount = null
  const transport: LocalEmbeddingSession = {
    artifactHash: 'a'.repeat(64),
    runtimeHash: 'b'.repeat(64),
    configurationIdentity: 'engineering-selected-query',
    maxInputTokens: { state: 'known', value: 8192 },
    assertCurrent() {},
    count: async () => {
      fixture.counts++
      fixture.beforeCount?.()
      return { state: 'known', value: 10 }
    },
    embed: async (texts) => {
      fixture.beforeSend?.()
      fixture.sends++
      return texts.map(() => [1, ...Array(767).fill(0)])
    }
  }
  fixture.embedding = transport
  return freezeEmbeddingSpace(db, { ...localEmbeddingProfile(transport), outputDimension: dimension })
}
describe('selected physical index, profile and query ownership', () => {
  it.each(['count', 'send'] as const)('main-owned additional inputs stop query embedding when revoked during %s', async (timing) => {
    const space = controlledEmbedding(),
      ref = source('additional-input')
    publishSelectedFixture(db, vaultId, ref, 'additional-input-0', 'CAPTURE-INPUT-017 frozen evidence', {
      space,
      generation: 1,
      values: [1, ...Array(767).fill(0)]
    })
    let authorized = true
    const selected = session(
      { requestedHardScope: [ref] },
      {
        inputGuard: () => {
          if (!authorized) throw new Error('FROZEN_INPUT_REVOKED')
        }
      }
    )
    if (timing === 'count')
      fixture.beforeCount = () => {
        authorized = false
      }
    else
      fixture.beforeSend = () => {
        authorized = false
      }
    await expect(retrieve('CAPTURE-INPUT-017', { type: 'all' }, 8, {}, null, undefined, { readSession: selected })).rejects.toThrow()
    expect(fixture.counts).toBeGreaterThan(0)
    expect(fixture.sends).toBe(timing === 'count' ? 0 : 1)
    expect(selected.released).toBe(true)
    expect(db.prepare("SELECT count(*) n FROM index_pins WHERE owner_type='reader'").get()).toEqual({ n: 0 })
  })
  it.each([false, true])(
    'actual guarded knowledge_search retains keywords within its total deadline (attachment route=%s)',
    async (attachments) => {
      const space = controlledEmbedding(),
        ref = source('tool-deadline-source')
      publishSelectedFixture(db, vaultId, ref, 'tool-deadline-source-0', 'TOOL-DEADLINE-017 permitted evidence', {
        space,
        generation: 1,
        values: [1, ...Array(767).fill(0)]
      })
      const selected = session({ requestedHardScope: [ref] }, { query: { text: 'TOOL-DEADLINE-017' } }),
        state = {
          zh: false,
          model: 'fixture',
          tier: 'strong',
          scope: { type: 'all' },
          incognito: true,
          conversationId: 'chat',
          messageId: 'fixture',
          hits: [],
          skills: [],
          readSession: selected,
          web: {
            gate: {
              status: 'not-allowed',
              offerTools: false,
              preSearch: false,
              timeSensitive: false,
              explicitAsk: false,
              coverage: 'none'
            },
            searches: 0,
            reads: 0,
            allowedUrls: new Set(),
            userText: ''
          },
          ...(attachments
            ? {
                retrieveAttachments: (query, filters, limit, opts) =>
                  retrieve(query, { type: 'all' }, limit, filters, null, undefined, { ...opts, readSession: selected })
              }
            : {})
        } as AgentSession
      let now = 100
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
      fixture.beforeCount = () => {
        now += 59_500
      }
      try {
        const wrapped = guardTools(buildTools(state), {}, { caller: 'assistant', zh: false, readSession: selected })
        const result = await (wrapped.knowledge_search.execute as NonNullable<Tool['execute']>)(
          { query: 'TOOL-DEADLINE-017' },
          { toolCallId: 'search', messages: [], context: {} }
        )
        expect(result).toContain('time budget')
        expect(result).toContain('TOOL-DEADLINE-017 permitted evidence')
        expect(state.hits[0]).toMatchObject({ parentId: ref.entityId, via: 'keyword' })
        expect(state.hits[0]).not.toHaveProperty('sim')
        expect(db.prepare("SELECT status,detail FROM agent_audit WHERE tool='knowledge_search'").all()).toEqual([
          { status: 'ok', detail: null }
        ])
        expect(() => selected.assertCurrent()).not.toThrow()
      } finally {
        fixture.beforeCount = null
        clock.mockRestore()
      }
    }
  )
  it('uses exact rowid membership before KNN among 20k excluded physical rows and pins physical generation A', () => {
    const space = controlledEmbedding(2),
      ref = source('vector-source'),
      a = publishSelectedFixture(db, vaultId, ref, 'vector-source-0', 'vector-source-A', { space, values: [0, 1], generation: 1 })
    db.transaction(() => {
      const insert = db.prepare(`INSERT INTO ${a.catalog!.table_name}(rowid,embedding) VALUES(?,?)`)
      for (let i = 2; i <= 20052; i++) insert.run(BigInt(i), Buffer.from(new Float32Array([1, 0]).buffer))
    })()
    const selected = session({ requestedHardScope: [ref] }),
      domain = selectedCandidates(selected, { type: 'all' }, {}, {})
    const first = domain.vectors([1, 0], space)
    expect(first.keys).toEqual(['chunk:' + a.bundle.units[0].chunkId])
    expect(first.dist.get(first.keys[0])).toBeCloseTo(1)
    publishSelectedFixture(db, vaultId, ref, 'vector-source-0', 'vector-source-B', { space, values: [1, 0], generation: 2 })
    expect(domain.vectors([1, 0], space).dist.get(first.keys[0])).toBeCloseTo(1)
    expect(domain.hydrate(first.keys)[0].unit.text).toBe('vector-source-A')
    invalidateEmbeddingSpace(db, space)
    expect(() => domain.vectors([1, 0], space)).toThrow('UNVERIFIED')
    expect(domain.lexical('“vector-source-A”').exact).toEqual(first.keys)
  })
  it('pre-filters over20000 eligible vectors and actual closer private-derived-note projections before KNN', () => {
    const started = performance.now()
    const space = controlledEmbedding(2),
      large = db.transaction(() => source('large-eligible', 20001))(),
      privateNote = nativeNote('formerly-public-note', 'formerly-public-body')
    db.prepare(
      "INSERT INTO blocks(id,note_id,kind,section,position,text,hash,created_at,updated_at) VALUES('formerly-public-note-block','formerly-public-note','paragraph','body',0,'formerly-public-body',?,1,1)"
    ).run(payloadHash('formerly-public-body'))
    const corpus = publishSelectedCorpus(
      db,
      vaultId,
      [
        {
          root: large,
          units: Array.from({ length: 20001 }, (_, i) => ({
            nativeId: `large-eligible-${i}`,
            text: `actual eligible row ${i}`,
            vectors: [i === 20000 ? [0.8, 0.6] : [0, 1]]
          }))
        },
        {
          root: privateNote,
          units: [
            { nativeId: 'formerly-public-note-block', text: 'formerly-public-body', vectors: Array.from({ length: 401 }, () => [1, 0]) }
          ]
        }
      ],
      { space }
    )
    const built = performance.now()
    source('private-origin', 1, 'attachment')
    const state = (db.prepare("SELECT state FROM note_docs WHERE note_id='formerly-public-note'").get() as { state: Buffer }).state
    db.prepare('INSERT INTO note_updates(note_id,"update",created_at) VALUES(?,?,1)').run(
      'formerly-public-note',
      Buffer.from(addAttachmentOrigins(state, ['private-origin'])!)
    )
    db.prepare("UPDATE notes SET ai_excluded=1 WHERE id='formerly-public-note'").run()
    const selected = session({ requestedHardScope: [large, privateNote] }),
      domain = selectedCandidates(selected, { type: 'all' }, {}, {})
    expect(selected.durable!.scope.members).toHaveLength(20001)
    expect(selected.durable!.scope.members.reduce((total, member) => total + member.vectorEntries.length, 0)).toBe(20001)
    expect(db.prepare(`SELECT count(*) n FROM ${corpus.catalog!.table_name}`).get()).toEqual({ n: 20402 })
    expect(selected.durable!.scope.roots.map((member) => member.rootRef)).toEqual([large])
    const planned = performance.now()
    const result = domain.vectors([1, 0], space),
      queried = performance.now(),
      hits = domain.hydrate(result.keys)
    if (process.env.JIWEI_TEST_RETRIEVAL_TIMINGS)
      writeFileSync(
        process.env.JIWEI_TEST_RETRIEVAL_TIMINGS,
        JSON.stringify(
          {
            fixtureMs: Math.round(built - started),
            planMs: Math.round(planned - built),
            queryMs: Math.round(queried - planned),
            hydrateMs: Math.round(performance.now() - queried)
          },
          null,
          2
        )
      )
    expect(hits[0].unit.nativeId).toBe('large-eligible-20000')
    expect(result.dist.get(result.keys[0])).toBeCloseTo(0.2)
    expect(hits.every((hit) => hit.view.rootRef.entityId === large.entityId)).toBe(true)
    expect(hits.some((hit) => hit.unit.text === 'formerly-public-body')).toBe(false)
  }, 120000)
  it('actual retrieve embeds only into the selected compatible space and degrades model changes to lexical', async () => {
    const space = controlledEmbedding(),
      ref = source('vector-source')
    publishSelectedFixture(db, vaultId, ref, 'vector-source-0', 'SELECTED-099 frozen body', {
      space,
      values: [1, ...Array(767).fill(0)],
      generation: 1
    })
    const selected = session({ requestedHardScope: [ref] })
    const hits = (await retrieve('SELECTED-099', { type: 'all' }, 8, {}, null, undefined, { readSession: selected })).hits
    expect(hits[0]).toMatchObject({ sim: 1, via: 'both', text: 'SELECTED-099 frozen body' })
    expect(fixture.sends).toBe(1)
    fixture.embedding = { ...fixture.embedding!, artifactHash: 'c'.repeat(64) }
    const degraded = (await retrieve('SELECTED-099', { type: 'all' }, 8, {}, null, undefined, { readSession: selected })).hits
    expect(degraded[0].via).toBe('keyword')
    expect(degraded[0].sim).toBeUndefined()
    expect(fixture.sends).toBe(1)
  })
  it('serves the selected local vectors until a requested cloud model is published and stops them in keyword mode', async () => {
    const space = controlledEmbedding(),
      ref = source('switching-vector-source')
    publishSelectedFixture(db, vaultId, ref, 'switching-vector-source-0', 'SWITCH-099 retained body', {
      space,
      values: [1, ...Array(767).fill(0)],
      generation: 1
    })
    db.prepare(
      "INSERT INTO providers(id,kind,name,base_url,models,created_at,updated_at) VALUES('cloud','openai','fixture','https://fixture.invalid/v1','[]',1,1)"
    ).run()
    db.prepare("INSERT INTO settings(key,value) VALUES('ai',?)").run(
      JSON.stringify({ embedding: { mode: 'cloud', providerId: 'cloud', model: 'next-model' } })
    )
    const search = () =>
      retrieve('SWITCH-099', { type: 'all' }, 8, {}, null, undefined, { readSession: session({ requestedHardScope: [ref] }) })
    expect((await search()).hits[0]).toMatchObject({ sim: 1, via: 'both', text: 'SWITCH-099 retained body' })
    expect(fixture.sends).toBe(1)

    db.prepare("UPDATE settings SET value=? WHERE key='ai'").run(
      JSON.stringify({ embedding: { mode: 'off', providerId: 'cloud', model: 'next-model' } })
    )
    expect((await search()).hits[0]).toMatchObject({ via: 'keyword', text: 'SWITCH-099 retained body' })
    expect(fixture.sends).toBe(1)
  })
  it('holds the selected physical generation and body across an actual query transport await', async () => {
    const space = controlledEmbedding(),
      ref = source('await-source')
    const first = publishSelectedFixture(db, vaultId, ref, 'await-source-0', 'AWAIT-001 original', {
      space,
      values: [1, ...Array(767).fill(0)],
      generation: 1
    })
    const selected = session({ requestedHardScope: [ref] })
    let changed = false
    fixture.beforeSend = () => {
      changed = true
      publishSelectedFixture(db, vaultId, ref, 'await-source-0', 'AWAIT-002 replacement', {
        space,
        values: [0, 1, ...Array(766).fill(0)],
        generation: 2
      })
    }
    const hits = (await retrieve('AWAIT-001', { type: 'all' }, 8, {}, null, undefined, { readSession: selected })).hits
    expect(changed).toBe(true)
    expect(hits[0]).toMatchObject({ text: 'AWAIT-001 original', sim: 1, evidence: { versionId: first.bundle.revision.id } })
    fixture.beforeSend = () => {
      db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='await-source'").run()
    }
    await expect(retrieve('AWAIT-001', { type: 'all' }, 8, {}, null, undefined, { readSession: selected })).rejects.toThrow()
    expect(selected.released).toBe(true)
    expect(db.prepare("SELECT count(*) n FROM index_pins WHERE owner_type='reader'").get()).toEqual({ n: 0 })
  })
  it('private mixed input suppresses cloud query before count/send even with zero lexical hits', async () => {
    const space = controlledEmbedding(),
      ref = source('vector-source'),
      privateRef = source('temporary', 1, 'attachment')
    publishSelectedFixture(db, vaultId, ref, 'vector-source-0', 'SELECTED-099 frozen body', {
      space,
      values: [1, ...Array(767).fill(0)],
      generation: 1
    })
    db.prepare(
      "INSERT INTO providers(id,kind,name,base_url,models,created_at,updated_at) VALUES('cloud','openai','fixture','https://fixture.invalid/v1','[]',1,1)"
    ).run()
    db.prepare("INSERT INTO settings(key,value) VALUES('ai',?)").run(
      JSON.stringify({ embedding: { mode: 'cloud', providerId: 'cloud', model: 'fixture' } })
    )
    const selected = session({ currentSupplements: [privateRef] })
    expect((await retrieve('unmatched-private-fact', { type: 'all' }, 8, {}, null, undefined, { readSession: selected })).hits).toEqual([])
    expect(fixture.sends).toBe(0)
    expect(fixture.counts).toBe(0)
    expect(db.prepare('SELECT count(*) n FROM embedding_cache_entries').get()).toEqual({ n: 0 })
  })
})

describe('actual non-conversation retrieval owners', () => {
  it('work material collection reads selected bodies and rejects an owner edit during query counting before transport or writes', async () => {
    const { gatherMaterials, updateWork } = await import('../../works')
    const space = controlledEmbedding(),
      ref = source('work-source')
    publishSelectedFixture(db, vaultId, ref, 'work-source-0', 'WORK-EVIDENCE complete selected body', {
      space,
      values: [1, ...Array(767).fill(0)],
      generation: 1
    })
    db.prepare(
      "INSERT INTO works(id,type,title,topic,created_at,updated_at) VALUES('work','article','WORK-EVIDENCE','selected topic',1,1)"
    ).run()
    db.prepare("UPDATE conversations SET incognito=0 WHERE id='chat'").run()
    source('UNREADY-WORK-SOURCE')
    const work = await gatherMaterials('work')
    expect(work.materials[0].excerpt).toBe('WORK-EVIDENCE complete selected body')
    expect(work).toMatchObject({ searchNotice: expect.any(String) })
    expect(JSON.stringify(work)).not.toContain('UNREADY-WORK-SOURCE')
    const before = db.prepare("SELECT * FROM work_sources WHERE work_id='work'").all()
    fixture.sends = 0
    fixture.beforeCount = () => updateWork({ id: 'work', topic: 'changed input' })
    await expect(gatherMaterials('work')).rejects.toThrow()
    expect(fixture.sends).toBe(0)
    expect(db.prepare("SELECT * FROM work_sources WHERE work_id='work'").all()).toEqual(before)
    expect(db.prepare("SELECT count(*) n FROM index_pins WHERE owner_type='reader'").get()).toEqual({ n: 0 })
  })
  it.each(['goal', 'mistake'] as const)('discovery %s owner changes stop query transport and proposal/feed writes', async (kind) => {
    const { path, remedy } = await import('../../discover/path')
    const { saveGoal } = await import('../../progress')
    const { update } = await import('../../mistakes')
    const space = controlledEmbedding(),
      ref = source('discovery-source')
    publishSelectedFixture(db, vaultId, ref, 'discovery-source-0', 'DISCOVERY-SELECTED-BODY', {
      space,
      values: [1, ...Array(767).fill(0)],
      generation: 1
    })
    const goal = saveGoal({ title: 'DISCOVERY-SELECTED-BODY' })
    await (await import('../../jobs')).stopJobsAndWait()
    const mistake = (await import('../../mistakeEntries')).createManual({ sourceKind: 'manual', text: 'DISCOVERY-SELECTED-BODY' }).items[0]
    const beforeProposals = db.prepare('SELECT count(*) n FROM proposals').get(),
      beforeFeeds = db.prepare('SELECT count(*) n FROM feed_items').get()
    fixture.beforeCount = () => {
      if (kind === 'goal') saveGoal({ id: goal.id, title: 'changed goal' })
      else update(mistake.id, { question: 'changed mistake' })
    }
    await expect(kind === 'goal' ? path(goal.id) : remedy(mistake.id)).rejects.toThrow()
    expect(fixture.counts).toBeGreaterThan(0)
    expect(fixture.sends).toBe(0)
    expect(db.prepare('SELECT count(*) n FROM proposals').get()).toEqual(beforeProposals)
    expect(db.prepare('SELECT count(*) n FROM feed_items').get()).toEqual(beforeFeeds)
    expect(db.prepare("SELECT count(*) n FROM index_pins WHERE owner_type='reader'").get()).toEqual({ n: 0 })
  })
  it('real MCP tool stops a disabled client during counting, before query transport or result delivery', async () => {
    const { createServeServer } = await import('../../mcp/serverTools')
    const { updateClient } = await import('../../mcp/serve')
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js')
    const space = controlledEmbedding(),
      ref = source('mcp-source')
    publishSelectedFixture(db, vaultId, ref, 'mcp-source-0', 'MCP-SELECTED-BODY', {
      space,
      values: [1, ...Array(767).fill(0)],
      generation: 1
    })
    db.prepare("INSERT INTO mcp_clients(id,name,token_hash,access,enabled,created_at) VALUES('client','fixture','hash','read',1,1)").run()
    const server = createServeServer({ id: 'client', name: 'fixture', access: 'read' }),
      client = new Client({ name: 'fixture', version: '1' }),
      [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair()
    try {
      await server.connect(serverTransport)
      await client.connect(clientTransport)
      const result = await client.callTool({ name: 'search_knowledge', arguments: { query: 'MCP-SELECTED-BODY' } })
      expect(result.isError).not.toBe(true)
      expect(JSON.stringify(result.content)).toContain('MCP-SELECTED-BODY')
      fixture.sends = 0
      fixture.beforeCount = () => {
        updateClient('client', { enabled: false })
      }
      const denied = await client.callTool({ name: 'search_knowledge', arguments: { query: 'MCP-SELECTED-BODY' } })
      expect(denied.isError).toBe(true)
      expect(JSON.stringify(denied.content)).not.toContain('MCP-SELECTED-BODY')
      expect(fixture.sends).toBe(0)
      expect(db.prepare("SELECT count(*) n FROM index_pins WHERE owner_type='reader'").get()).toEqual({ n: 0 })
    } finally {
      await client.close()
      await server.close()
    }
  })
})

it('actual MCP note/source tools and resources read selected A, paginate native tails, and reject changed selection/null-owner private input', async () => {
  const { createServeServer } = await import('../../mcp/serverTools')
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js')
  const sourceRoot = source('mcp-read-source'),
    noteRoot = nativeNote('mcp-read-note', 'CURRENT_NOTE_B')
  const { derive } = await import('../../docs')
  derive(noteRoot.entityId)
  publishSelectedCorpus(db, vaultId, [
    { root: sourceRoot, units: [{ nativeId: 'mcp-read-source-0', text: 'SELECTED_MCP_SOURCE_A' }] },
    { root: noteRoot, units: [{ nativeId: 'mcp-read-note-block', text: 'SELECTED_MCP_NOTE_A' }] }
  ])
  db.prepare("UPDATE source_segments SET text='CURRENT_SOURCE_B' WHERE source_id='mcp-read-source'").run()
  source('mcp-native-tail')
  const long = 'prefix '.repeat(10000) + 'MCP_TAIL_ROW250'
  db.prepare("UPDATE source_segments SET text=? WHERE source_id='mcp-native-tail'").run(long)
  const privateRoot = source('mcp-private', 1, 'attachment')
  const privateNote = nativeNote('mcp-private-note', 'PRIVATE_MCP_DENIED')
  const state = (db.prepare('SELECT state FROM note_docs WHERE note_id=?').get(privateNote.entityId) as { state: Buffer }).state
  const update = addAttachmentOrigins(state, [privateRoot.entityId])!
  db.prepare('INSERT INTO note_updates(note_id,"update",created_at) VALUES(?,?,1)').run(privateNote.entityId, Buffer.from(update))
  db.prepare('UPDATE notes SET ai_excluded=1 WHERE id=?').run(privateNote.entityId)
  db.prepare("INSERT INTO mcp_clients(id,name,token_hash,access,enabled,created_at) VALUES('mcp-reader','fixture','hash','read',1,1)").run()
  const server = createServeServer({ id: 'mcp-reader', name: 'fixture', access: 'read' }),
    client = new Client({ name: 'fixture', version: '1' })
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair()
  const body = (result: unknown) => JSON.stringify(result)
  const parsed = (result: unknown) =>
    JSON.parse(z.object({ content: z.array(z.object({ type: z.literal('text'), text: z.string() })).min(1) }).parse(result).content[0].text)
  try {
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    const first = await client.callTool({ name: 'read_source', arguments: { sourceId: sourceRoot.entityId } })
    expect(body(first)).toContain('SELECTED_MCP_SOURCE_A')
    expect(body(first)).not.toContain('CURRENT_SOURCE_B')
    const note = await client.callTool({ name: 'read_note', arguments: { noteId: noteRoot.entityId } })
    expect(body(note)).toContain('SELECTED_MCP_NOTE_A')
    expect(body(note)).not.toContain('CURRENT_NOTE_B')
    expect(body(await client.readResource({ uri: 'jiwei://source/' + sourceRoot.entityId }))).toContain('SELECTED_MCP_SOURCE_A')
    expect(body(await client.readResource({ uri: 'jiwei://note/' + noteRoot.entityId }))).toContain('SELECTED_MCP_NOTE_A')
    const tail = parsed(await client.callTool({ name: 'read_source', arguments: { sourceId: 'mcp-native-tail', count: 1 } }))
    expect(tail.next.char).toBe(60000)
    const next = await client.callTool({ name: 'read_source', arguments: { sourceId: 'mcp-native-tail', ...tail.next } })
    expect(next.isError).not.toBe(true)
    expect(body(next)).toContain('MCP_TAIL_ROW250')
    db.prepare("UPDATE source_segments SET text='CHANGED_NATIVE' WHERE source_id='mcp-native-tail'").run()
    const stale = await client.callTool({ name: 'read_source', arguments: { sourceId: 'mcp-native-tail', ...tail.next } })
    expect(stale.isError).toBe(true)
    expect(body(stale)).toContain('READ_SELECTION_CHANGED')
    expect(body(stale)).not.toContain('CHANGED_NATIVE')
    publishSelectedFixture(db, vaultId, sourceRoot, 'mcp-read-source-0', 'NEW_ACTIVE_MCP_SOURCE_B')
    const changed = await client.callTool({
      name: 'read_source',
      arguments: { sourceId: sourceRoot.entityId, selection: parsed(first).selection }
    })
    expect(changed.isError).toBe(true)
    expect(body(changed)).toContain('READ_SELECTION_CHANGED')
    const denied = await client.callTool({ name: 'read_note', arguments: { noteId: privateNote.entityId } })
    expect(denied.isError).toBe(true)
    expect(body(denied)).not.toContain('PRIVATE_MCP_DENIED')
    await expect(client.readResource({ uri: 'jiwei://note/' + privateNote.entityId })).rejects.toThrow()
    expect(db.prepare("SELECT count(*) n FROM index_pins WHERE owner_type='reader'").get()).toEqual({ n: 0 })
  } finally {
    await client.close()
    await server.close()
  }
})

it.each(['tool', 'resource'] as const)('actual MCP %s rejects client revocation at the awaited return boundary', async (kind) => {
  const { createServeServer } = await import('../../mcp/serverTools')
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js')
  const readerModule = await import('../evidenceReader')
  source('mcp-revoke-source')
  db.prepare("UPDATE source_segments SET text='MCP_REVOKED_SENTINEL' WHERE source_id='mcp-revoke-source'").run()
  db.prepare("INSERT INTO mcp_clients(id,name,token_hash,access,enabled,created_at) VALUES('mcp-revoke','fixture','hash','read',1,1)").run()
  const server = createServeServer({ id: 'mcp-revoke', name: 'fixture', access: 'read' }),
    client = new Client({ name: 'fixture', version: '1' })
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair()
  const actual = readerModule.readEvidenceRange
  const transition = vi.spyOn(readerModule, 'readEvidenceRange').mockImplementationOnce((...args) => {
    const result = actual(...args)
    queueMicrotask(() => db.prepare("UPDATE mcp_clients SET enabled=0 WHERE id='mcp-revoke'").run())
    return result
  })
  try {
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    if (kind === 'tool') {
      const result = await client.callTool({ name: 'read_source', arguments: { sourceId: 'mcp-revoke-source' } })
      expect(result.isError).toBe(true)
      expect(JSON.stringify(result)).not.toContain('MCP_REVOKED_SENTINEL')
    } else await expect(client.readResource({ uri: 'jiwei://source/mcp-revoke-source' })).rejects.toThrow('MCP_CLIENT_UNAVAILABLE')
    expect(transition).toHaveBeenCalledOnce()
    expect(db.prepare("SELECT count(*) n FROM index_pins WHERE owner_type='reader'").get()).toEqual({ n: 0 })
  } finally {
    transition.mockRestore()
    await client.close()
    await server.close()
  }
})

it('durable heading and short routes use only declared selected chapter paths before scope limits and never current headings', async () => {
  const a = source('heading-a'),
    b = source('heading-excluded')
  const path = {
    kind: 'text' as const,
    start: 0,
    end: 11,
    chapterPath: ['Selected Chapter XJ-017', '因果'],
    precision: 'unit' as const,
    validationStatus: 'verified' as const
  }
  publishSelectedCorpus(db, vaultId, [
    { root: a, units: [{ nativeId: 'heading-a-0', text: 'Body no keyword', location: path }] },
    { root: b, units: [{ nativeId: 'heading-excluded-0', text: 'Forbidden matching body', location: path }] }
  ])
  const selected = session({ requestedHardScope: [a] })
  db.prepare("UPDATE source_segments SET heading='CURRENT_HEADING_B',text='Current B' WHERE source_id='heading-a'").run()
  publishSelectedCorpus(
    db,
    vaultId,
    [{ root: a, units: [{ nativeId: 'heading-a-0', text: 'Replacement B', location: { ...path, chapterPath: ['ACTIVE_HEADING_B'] } }] }],
    { generation: 2 }
  )
  const candidates = selectedCandidates(selected, { type: 'all' }, {}, {})
  const exact = candidates.lexical('XJ-017')
  expect(exact.exact).toHaveLength(1)
  expect(exact.title).toHaveLength(1)
  const short = candidates.lexical('因果')
  expect(short.short).toHaveLength(1)
  const hydrated = candidates.hydrate(short.short)
  expect(hydrated[0].view.rootRef).toEqual(a)
  expect(hydrated[0].unit.heading).toBe('Selected Chapter XJ-017 › 因果')
  expect(hydrated[0].unit.text).toBe('Body no keyword')
  expect(candidates.lexical('CURRENT_HEADING_B').title).toEqual([])
  expect(candidates.lexical('ACTIVE_HEADING_B').title).toEqual([])
  const result = await retrieve('因果', { type: 'all' }, 8, {}, null, undefined, { readSession: selected })
  expect(result.hits[0].parentId).toBe(a.entityId)
  expect(result.hits[0].heading).toBe('Selected Chapter XJ-017 › 因果')
})

it('durable section body without declared path stays unheaded and disabled or unauthorized paths cannot route', () => {
  const a = source('path-domain'),
    hidden = source('path-private')
  const path = {
    kind: 'text' as const,
    start: 0,
    end: 8,
    chapterPath: ['DECLARED_DISABLED_PATH'],
    precision: 'unit' as const,
    validationStatus: 'verified' as const
  }
  publishSelectedCorpus(db, vaultId, [
    {
      root: a,
      units: [
        { nativeId: 'path-domain-0', text: 'SECTION_BODY_NOT_A_HEADING', kind: 'section', nodeKind: 'section' },
        { nativeId: 'path-domain-0', text: 'Disabled body', location: path, enabled: false }
      ]
    },
    {
      root: hidden,
      units: [{ nativeId: 'path-private-0', text: 'Private body', location: { ...path, chapterPath: ['DECLARED_PRIVATE_PATH'] } }]
    }
  ])
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='path-private'").run()
  const selected = session()
  const candidates = selectedCandidates(selected, { type: 'all' }, {}, {})
  expect(candidates.lexical('DECLARED_DISABLED_PATH').title).toEqual([])
  expect(candidates.lexical('DECLARED_PRIVATE_PATH').title).toEqual([])
  expect(candidates.lexical('SECTION_BODY_NOT_A_HEADING').title).toEqual([])
  const view = readEvidenceText(selected, a)
  expect(view.units).toHaveLength(1)
  expect(view.units[0].heading).toBe('')
  expect(view.excludedUnitCount).toBe(1)
})

import { createNoteFromReadSession } from '../requestReadSession'
import * as mainEvents from '../../../events'
const createdInput = {
  title: 'Owned creation',
  doc: {
    type: 'doc',
    content: [
      {
        type: 'cornellRow',
        content: [
          { type: 'cornellCue', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Question' }] }] },
          { type: 'cornellBody', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'New output only' }] }] }
        ]
      }
    ]
  },
  sourceIds: [] as string[]
}

describe('actual note creation reauthorizes only its original owned inputs', async () => {
  it('keeps durable A and private native snapshots in incognito after active/current B, preserving actual pin and privacy', async () => {
    const a = publish('OWNED-SELECTED-A'),
      privateRoot = source('private-create-input', 2, 'attachment')
    const selected = session({ currentSupplements: [a.sourceIR.rootRef, privateRoot] })
    const binding = selected.bindings,
      domain = selected.domainRoots,
      context = selected.durable!.context
    const pin = db.prepare("SELECT * FROM index_pins WHERE owner_type='reader'").all()
    publish('NEW-ACTIVE-B')
    db.prepare("UPDATE source_segments SET text='NEW-CURRENT-B' WHERE source_id='private-create-input'").run()
    const note = await createNoteFromReadSession(selected, { ...createdInput, sourceIds: [privateRoot.entityId] })
    expect(note.attachmentOnly).toBe(true)
    expect(db.prepare('SELECT ai_excluded FROM notes WHERE id=?').get(note.id)).toEqual({ ai_excluded: 1 })
    expect(note.excerpt).toContain('New output only')
    expect(selected.bindings).toBe(binding)
    expect(selected.domainRoots).toBe(domain)
    expect(selected.durable!.context).toMatchObject({ requestId: context.requestId, manifestId: context.manifestId })
    expect(selected.durable!.context.policyEpoch).toBeGreaterThan(context.policyEpoch)
    expect(selected.durable!.context.scopeHash).toBe(selected.durable!.scope.effectiveScope.scopeHash)
    expect(db.prepare("SELECT * FROM index_pins WHERE owner_type='reader'").all()).toEqual(pin)
    expect(JSON.stringify(selected.readRoot(a.sourceIR.rootRef))).toContain('OWNED-SELECTED-A')
    const privateRead = JSON.stringify(selected.readRoot(privateRoot))
    expect(privateRead).toContain('row-1-sentinel')
    expect(privateRead).not.toContain('NEW-CURRENT-B')
    expect(() => selected.readRoot(root(note.id, 'note'))).toThrow()
    expect(() => selected.authorize(root(note.id, 'note'), 'generation', { type: 'local' })).toThrow('ROOT_OUTSIDE_REQUEST_SCOPE')
    expect(selected.authorize(privateRoot, 'semantic_judgment', { type: 'local' }).retention.bodyStorage).toBe('memory_only')
    db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='private-create-input'").run()
    expect(() => selected.assertCurrent()).toThrow('READ_SESSION_POLICY_CHANGED')
    expect(selected.retainedBytes).toBe(0)
    expect(db.prepare('SELECT id FROM notes WHERE id=?').get(note.id)).toBeTruthy()
  })
  it('keeps selected vector/profile/generation and lexical membership after a real creation', async () => {
    const r = source('vector-input'),
      space = controlledEmbedding()
    publishSelectedFixture(db, vaultId, r, 'vector-input-0', 'VECTOR-INPUT-A', { space, values: [1, ...Array(767).fill(0)], generation: 1 })
    const selected = session({ requestedHardScope: [r] }),
      before = selected.durable!.context
    await createNoteFromReadSession(selected, createdInput)
    expect(selected.durable!.context.vectorBinding).toEqual(before.vectorBinding)
    expect(selected.durable!.context.lexicalBinding).toEqual(before.lexicalBinding)
    const result = await retrieve('VECTOR-INPUT-A', { type: 'all' }, 8, {}, 'chat', undefined, { readSession: selected })
    expect(result.hits.some((hit) => hit.text === 'VECTOR-INPUT-A')).toBe(true)
  })
  it.each(['revoke', 'toggle', 'scope', 'member', 'write_error', 'delete_output', 'connection'] as const)(
    'rolls back the full create/document/derived writes and notifications after %s during its transaction',
    async (failure) => {
      const r = source('old-input')
      publishSelectedFixture(db, vaultId, r, 'old-input-0', 'ORIGINAL-A')
      const selected = session({ requestedHardScope: [r] })
      const tables = ['notes', 'note_docs', 'note_updates', 'blocks', 'cards', 'note_revisions', 'activity']
      const before = tables.map((table) => db.prepare(`SELECT * FROM ${table}`).all())
      const policy = db.prepare('SELECT * FROM access_policy_revision').all()
      const effects = vi.spyOn(mainEvents, 'emit')
      const sql = {
        revoke: "UPDATE sources SET ai_excluded=1 WHERE id='old-input';",
        toggle: "UPDATE sources SET ai_excluded=1 WHERE id='old-input'; UPDATE sources SET ai_excluded=0 WHERE id='old-input';",
        scope: "UPDATE conversations SET scope='{}' WHERE id='chat';",
        member: "UPDATE retrieval_chunk_revisions SET availability='unavailable';",
        write_error: "SELECT RAISE(ABORT,'fixture_document_failure');",
        delete_output: 'DELETE FROM notes WHERE id=NEW.id;',
        connection: 'SELECT fixture_switch_connection();'
      }[failure]
      if (failure === 'connection')
        db.function('fixture_switch_connection', () => {
          fixture.sql = null
          return 0
        })
      db.exec(
        `CREATE TEMP TRIGGER creation_failure AFTER ${failure === 'write_error' ? 'UPDATE ON note_docs' : 'INSERT ON notes'} BEGIN ${sql} END`
      )
      try {
        await expect(createNoteFromReadSession(selected, createdInput)).rejects.toThrow()
        expect(tables.map((table) => db.prepare(`SELECT * FROM ${table}`).all())).toEqual(before)
        expect(db.prepare('SELECT * FROM access_policy_revision').all()).toEqual(policy)
        expect(db.prepare("SELECT ai_excluded FROM sources WHERE id='old-input'").get()).toEqual({ ai_excluded: 0 })
        expect(selected.released).toBe(true)
        expect(db.prepare("SELECT count(*) n FROM index_pins WHERE owner_type='reader'").get()).toEqual({ n: 0 })
        expect(effects.mock.calls.filter(([name]) => ['notes:changed', 'docs:updated', 'review:changed'].includes(name))).toEqual([])
      } finally {
        fixture.sql = db
        effects.mockRestore()
      }
    }
  )
  it('rolls back a changed verified constraint even when eligible members and the policy counter otherwise stay the same', async () => {
    const r = source('constraint-input')
    publishSelectedFixture(db, vaultId, r, 'constraint-input-0', 'CONSTRAINED-A')
    db.prepare(
      "INSERT INTO recordings(id,source_id,scene,status,tracks,started_at,created_at,updated_at) VALUES('record-own','constraint-input','meeting','done','[]',1,1,1)"
    ).run()
    const selected = session({ requestedHardScope: [r], constraints: [{ field: 'recording_scene', values: ['meeting', 'thought'] }] })
    db.exec(
      "CREATE TEMP TRIGGER change_constraint AFTER INSERT ON notes BEGIN UPDATE recordings SET scene='thought' WHERE id='record-own'; END"
    )
    await expect(createNoteFromReadSession(selected, createdInput)).rejects.toThrow('NOTE_CREATION_SCOPE_CHANGED')
    expect(db.prepare('SELECT count(*) n FROM notes').get()).toEqual({ n: 0 })
    expect(db.prepare("SELECT scene FROM recordings WHERE id='record-own'").get()).toEqual({ scene: 'meeting' })
    expect(db.prepare("SELECT count(*) n FROM index_pins WHERE owner_type='reader'").get()).toEqual({ n: 0 })
  })
  it('rolls back selected vector payload replacement without adopting a different physical generation', async () => {
    const r = source('vector-input'),
      space = controlledEmbedding()
    publishSelectedFixture(db, vaultId, r, 'vector-input-0', 'VECTOR-INPUT-A', { space, values: [1, ...Array(767).fill(0)], generation: 1 })
    const selected = session({ requestedHardScope: [r] }),
      binding = selected.durable!.context.vectorBinding
    if (binding.state !== 'available') throw new Error('fixture')
    const catalog = db.prepare('SELECT table_name FROM vector_index_catalog WHERE id=?').get(binding.physicalIndexId) as {
      table_name: string
    }
    const before = db.prepare(`SELECT embedding FROM ${catalog.table_name} WHERE rowid=1`).get()
    const changedVector = Buffer.from(new Float32Array([0, 1, ...Array(766).fill(0)]).buffer).toString('hex')
    db.exec(
      `CREATE TEMP TRIGGER change_vector AFTER INSERT ON notes BEGIN UPDATE ${catalog.table_name} SET embedding=X'${changedVector}' WHERE rowid=1; END`
    )
    await expect(createNoteFromReadSession(selected, createdInput)).rejects.toThrow('NOTE_CREATION_EVIDENCE_CHANGED')
    expect(db.prepare('SELECT count(*) n FROM notes').get()).toEqual({ n: 0 })
    expect(db.prepare(`SELECT embedding FROM ${catalog.table_name} WHERE rowid=1`).get()).toEqual(before)
  })
  it.each(['before', 'during', 'after'] as const)('keeps real second-vault data untouched on a %s connection switch', async (when) => {
    const r = source('original-vault-input')
    publishSelectedFixture(db, vaultId, r, 'original-vault-input-0', 'FIRST-VAULT-INPUT')
    const selected = session({ requestedHardScope: [r] })
    const otherDir = join(fixture.dir, 'other-vault')
    mkdirSync(otherDir)
    const other = openKnowledgeConnection(join(otherDir, 'jiwei.db'))
    other.loadExtension(getLoadablePath())
    other.pragma('foreign_keys=ON')
    registerPayloadFunctions(other)
    const otherDb = drizzle(other)
    migrate(otherDb, { migrationsFolder: 'resources/migrations' })
    const configure = (dataDir: string) =>
      writeFileSync(
        join(fixture.dir, 'jiwei-config.json'),
        JSON.stringify({
          dataDir,
          vaults: [
            { id: vaultId, name: 'Fixture', path: join(fixture.dir, 'vault') },
            { id: 'other-vault', name: 'Other', path: otherDir }
          ]
        })
      )
    configure(join(fixture.dir, 'vault'))
    const switchVault = () => {
      fixture.sql = other
      fixture.db = otherDb
      configure(otherDir)
    }
    try {
      if (when === 'before') switchVault()
      if (when === 'during') {
        db.function('fixture_real_vault_switch', () => {
          switchVault()
          return 0
        })
        db.exec('CREATE TEMP TRIGGER real_vault_switch AFTER UPDATE ON note_docs BEGIN SELECT fixture_real_vault_switch(); END')
      }
      if (when === 'after') {
        await createNoteFromReadSession(selected, createdInput)
        switchVault()
        expect(() => selected.assertCurrent()).toThrow('REQUEST_VAULT_CHANGED')
      } else await expect(createNoteFromReadSession(selected, createdInput)).rejects.toThrow('REQUEST_VAULT_CHANGED')
      expect(db.prepare('SELECT count(*) n FROM notes').get()).toEqual({ n: when === 'after' ? 1 : 0 })
      for (const table of ['notes', 'note_docs', 'blocks', 'cards', 'activity', 'index_pins'])
        expect(other.prepare(`SELECT count(*) n FROM ${table}`).get()).toEqual({ n: 0 })
      expect(selected.released).toBe(true)
      expect(db.prepare("SELECT count(*) n FROM index_pins WHERE owner_type='reader'").get()).toEqual({ n: 0 })
    } finally {
      fixture.sql = db
      fixture.db = drizzle(db)
      configure(join(fixture.dir, 'vault'))
      other.close()
    }
  })
  it.each(['before', 'during', 'after'] as const)(
    'rejects original source deletion %s note creation without deleting a committed output',
    async (when) => {
      const r = source('deleted-input')
      publishSelectedFixture(db, vaultId, r, 'deleted-input-0', 'SOURCE-BEFORE-DELETION')
      const selected = session({ requestedHardScope: [r] })
      const remove = () => {
        db.prepare("UPDATE sources SET deleted_at=2 WHERE id='deleted-input'").run()
      }
      if (when === 'before') remove()
      if (when === 'during')
        db.exec(
          "CREATE TEMP TRIGGER deleted_input AFTER INSERT ON notes BEGIN UPDATE sources SET deleted_at=2 WHERE id='deleted-input'; END"
        )
      if (when === 'after') {
        await createNoteFromReadSession(selected, createdInput)
        remove()
        expect(() => selected.assertCurrent()).toThrow('READ_SESSION_POLICY_CHANGED')
      } else
        await expect(createNoteFromReadSession(selected, createdInput)).rejects.toThrow(
          when === 'before' ? 'READ_SESSION_POLICY_CHANGED' : 'NOTE_CREATION_EPOCH_MISMATCH'
        )
      expect(db.prepare('SELECT count(*) n FROM notes').get()).toEqual({ n: when === 'after' ? 1 : 0 })
      expect(db.prepare("SELECT deleted_at FROM sources WHERE id='deleted-input'").get()).toEqual({
        deleted_at: when === 'during' ? null : 2
      })
      expect(db.prepare("SELECT count(*) n FROM index_pins WHERE owner_type='reader'").get()).toEqual({ n: 0 })
    }
  )
  it('preserves the original denial and retries its original pin cleanup after a rollback of a failed cleanup', async () => {
    const r = source('cleanup-input')
    publishSelectedFixture(db, vaultId, r, 'cleanup-input-0', 'CLEANUP-A')
    const selected = session({ requestedHardScope: [r] })
    let failures = 1
    db.function('fixture_pin_failure', () => Number(failures-- > 0))
    db.exec(
      "CREATE TEMP TRIGGER fail_pin_delete BEFORE DELETE ON index_pins WHEN OLD.owner_type='reader' AND fixture_pin_failure()=1 BEGIN SELECT RAISE(ABORT,'injected cleanup failure'); END"
    )
    db.prepare("UPDATE sources SET deleted_at=2 WHERE id='cleanup-input'").run()
    await expect(createNoteFromReadSession(selected, createdInput)).rejects.toThrow('READ_SESSION_POLICY_CHANGED')
    expect(selected.released).toBe(true)
    expect(db.prepare('SELECT count(*) n FROM notes').get()).toEqual({ n: 0 })
    expect(db.prepare("SELECT count(*) n FROM index_pins WHERE owner_type='reader'").get()).toEqual({ n: 0 })
  })
  it('rejects external changes before creation and refuses a copied session', async () => {
    const r = source('old-input'),
      selected = session({ currentSupplements: [r] })
    await expect(createNoteFromReadSession({ ...selected }, createdInput)).rejects.toThrow('UNOWNED_READ_SESSION')
    db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='old-input'").run()
    await expect(createNoteFromReadSession(selected, createdInput)).rejects.toThrow('READ_SESSION_POLICY_CHANGED')
    expect(db.prepare('SELECT count(*) n FROM notes').get()).toEqual({ n: 0 })
  })
})

it('T056 selects a private-derived source as an explicit transient input before reading its old public index', async () => {
  const ref = source('filed-derived-source'),
    parent = source('filed-private-parent', 1, 'attachment'),
    opened = { connection: db, vaultId },
    { protectSourceEvidence } = await import('../../sourceEvidence'),
    { captureRootMetadataDependencies } = await import('../evidenceDependencies')
  publishSelectedCorpus(db, vaultId, [{ root: ref, units: [{ nativeId: ref.entityId + '-0', text: 'OLD_PUBLIC_FILED_SOURCE_INDEX' }] }])
  const graph = captureRootMetadataDependencies(opened, uuidv7(), parent, { view: 'actual_filed_private_input' }, 'chat')
  db.transaction(() => protectSourceEvidence(ref.entityId, graph))()
  db.prepare('UPDATE source_segments SET text=? WHERE source_id=?').run('CURRENT_PRIVATE_FILED_SOURCE_TEXT', ref.entityId)
  const access = createKnowledgeAccess(db, vaultId)
  expect(access.authorize({ rootRef: ref, conversationId: 'chat', purpose: 'semantic_judgment', sink: { type: 'local' } })).toMatchObject({
    decision: 'allowed',
    sourceClass: 'ephemeral'
  })
  const planner = createScopePlanner(opened),
    readInput = {
      requestedHardScope: [ref],
      conversationId: 'chat',
      purpose: 'semantic_judgment' as const,
      sink: { type: 'local' as const },
      queryEmbeddingSink: null,
      constraints: []
    },
    plan = planner.plan({ ...readInput, manifestId: new RepresentationStore(opened).active()!.manifest.id })
  expect(plan.roots).toEqual([])
  const selected = session({ requestedHardScope: [ref], currentSupplements: [ref] })
  expect(selected.bindings.map((binding) => binding.kind)).toEqual(['transient_snapshot'])
  expect(JSON.stringify(selected.readRoot(ref))).toContain('CURRENT_PRIVATE_FILED_SOURCE_TEXT')
  expect(JSON.stringify(selected.readRoot(ref))).not.toContain('OLD_PUBLIC_FILED_SOURCE_INDEX')
  expect(selected.durable).toBeNull()
  expect(db.prepare("SELECT count(*) n FROM index_pins WHERE owner_type='reader'").get()).toEqual({ n: 0 })
  db.prepare('UPDATE conversation_attachments SET removed_at=1 WHERE source_id=?').run(parent.entityId)
  expect(() => selected.assertCurrent()).toThrow()
})
