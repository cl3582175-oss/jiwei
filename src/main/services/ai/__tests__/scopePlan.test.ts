import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { v7 as uuidv7 } from 'uuid'
const fixture = vi.hoisted(() => ({ dir: '' }))
vi.mock('electron', () => ({ app: { getPath: () => fixture.dir }, BrowserWindow: {}, ipcMain: { on() {}, handle() {} } }))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../../db/derivedPayloads'
import * as bootConfig from '../../../lib/config'
import { RepresentationStore } from '../representationStore'
import { createScopePlanner, type ScopePlanRequest } from '../scopePlan'
import { createDurableRequestReader, withDurableRequestReader } from '../requestReader'
import { createPhysicalIndex } from '../../../db/vectorIndexes'
import { authorizedPayloadScope, createKnowledgeAccess, endpointIdentity } from '../../knowledgeHealth/access'
import { representationBundle } from './representationFixture'
import { sourceEvidenceDependencyGraphs } from '../../sourceEvidence'
import * as workerHost from '../../jobs'
import {
  runLookupManifest,
  runLookupMembers,
  type LookupManifestRequest,
  type LookupMembersRequest
} from '../../../../worker/evidenceChunks'
let db: Database.Database
let planner: ReturnType<typeof createScopePlanner>
let manifestId: string
const vaultId = 'fixture-vault'
const root = (entityId: string) => ({ vaultId, entityType: 'source' as const, entityId })
const hash = payloadHash('fixture')
const cloud = { type: 'cloud' as const, providerId: 'provider', endpointIdentity: endpointIdentity('https://fixture.invalid/v1') }
let chunks: Record<string, string[]>
function request(patch: Partial<ScopePlanRequest> = {}): ScopePlanRequest {
  return {
    manifestId,
    requestedHardScope: null,
    conversationId: 'chat',
    purpose: 'semantic_judgment',
    sink: { type: 'local' },
    queryEmbeddingSink: null,
    constraints: [],
    ...patch
  }
}
beforeEach(() => {
  fixture.dir = mkdtempSync(join(tmpdir(), 'jiwei-scope-'))
  mkdirSync(join(fixture.dir, 'vault'))
  db = openKnowledgeConnection(join(fixture.dir, 'vault', 'jiwei.db'))
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(fixture.dir, 'jiwei-config.json'),
    JSON.stringify({ dataDir: join(fixture.dir, 'vault'), vaults: [{ id: vaultId, name: 'Fixture', path: join(fixture.dir, 'vault') }] })
  )
  db.prepare("INSERT INTO chat_projects(id,name,library_scope,created_at,updated_at) VALUES('project','Fixture','none',1,1)").run()
  db.prepare(`INSERT INTO conversations(id,project_id,scope,created_at,updated_at) VALUES('chat','project','{"type":"none"}',1,1)`).run()
  db.prepare(
    "INSERT INTO providers(id,kind,name,base_url,created_at,updated_at) VALUES('provider','custom','Fixture','https://fixture.invalid/v1',1,1)"
  ).run()
  db.prepare("INSERT INTO settings(key,value) VALUES('ai',?)").run(
    JSON.stringify({
      chat: { providerId: 'provider', model: 'chat' },
      embedding: { mode: 'cloud', providerId: 'provider', model: 'embed' }
    })
  )
  const lexicalId = uuidv7()
  db.prepare(
    "INSERT INTO lexical_index_catalog(id,generation,schema_hash,serialization_version,state,created_at) VALUES(?,1,?,'v1','building',1)"
  ).run(lexicalId, hash)
  const lexical: string[] = []
  chunks = {}
  const roots = ['A', 'B', 'C', 'private', 'excluded'].map((id) => {
    db.prepare("INSERT INTO sources(id,title,kind,space,ai_excluded,accessed_at,created_at,updated_at) VALUES(?,?,'file',?,?,1,1,1)").run(
      id,
      `secret-title-${id}`,
      id === 'private' ? 'attachment' : 'library',
      id === 'excluded' ? 1 : 0
    )
    if (['A', 'B', 'private'].includes(id))
      db.prepare("INSERT INTO project_sources(project_id,item_type,item_id,origin,created_at) VALUES('project','source',?,'upload',1)").run(
        id
      )
    const revision = uuidv7()
    db.prepare(
      "INSERT INTO representation_revisions(id,root_type,root_id,origin,source_epoch,content_hash,author,reason,created_at,updated_at,availability) VALUES(?,'source',?,'machine',1,?,'machine','FIXTURE',1,1,'available')"
    ).run(revision, id, hash)
    chunks[id] = [true, false].map((enabled, index) => {
      const chunk = uuidv7(),
        unit = uuidv7(),
        entry = uuidv7()
      db.prepare(
        `INSERT INTO retrieval_chunk_revisions(id,revision_id,logical_unit_id,stable_owner_type,stable_owner_id,kind,ordinal,ordered_span_refs,relations,manual_constraint_refs,enabled,content_hash,availability,created_at)
        VALUES(?,?,?,'semantic_unit',?,'paragraph',?,'[]','[]','[]',?,?,'available',1)`
      ).run(chunk, revision, unit, unit, index, enabled ? 1 : 0, hash)
      db.prepare(
        "INSERT INTO lexical_index_entries(id,lexical_index_id,chunk_revision_id,serialization_version,actual_input_hash,state,created_at) VALUES(?,?,?,'v1',?,'ready',1)"
      ).run(entry, lexicalId, chunk, hash)
      lexical.push(entry)
      return chunk
    })
    return { root: root(id), revision: { vaultId, id: revision } }
  })
  manifestId = uuidv7()
  new RepresentationStore({ vaultId, connection: db }).createManifest({
    id: { vaultId, id: manifestId },
    baseManifest: null,
    roots,
    projectionEntries: [],
    lexicalEntries: lexical.map((id) => ({ vaultId, id })),
    lexicalBinding: {
      lexicalIndexId: lexicalId,
      generation: 1,
      schemaHash: hash,
      serializationVersion: 'v1',
      memberHash: payloadHash(JSON.stringify([...lexical].sort()))
    },
    vectorBinding: { state: 'vector_unavailable', reasonCode: 'NO_MODEL' },
    embeddingProfileId: null,
    compatibilityEpoch: null,
    strategyHash: hash,
    purpose: 'ingest'
  })
  planner = createScopePlanner({ vaultId, connection: db })
})
afterEach(() => {
  db.close()
  rmSync(fixture.dir, { recursive: true, force: true })
})
const ids = (plan: ReturnType<typeof planner.plan>) => plan.effectiveScope.authorizedRefs.map((r) => r.entityId).sort()
describe('effective scope over attested SQLite, live policy and sealed selected membership', () => {
  it('attests the registered connection at the two read boundaries for a multi-root plan', () => {
    const readConfig = vi.spyOn(bootConfig, 'readBootConfig'),
      input = request({ conversationId: null, requestedHardScope: [root('A'), root('B'), root('C')] })
    try {
      const selection = planner.plan(input)
      expect(ids(selection)).toEqual(['A', 'B', 'C'])
      expect(readConfig).toHaveBeenCalledTimes(2)
      readConfig.mockClear()
      expect(db.transaction(() => planner.plan(input))().effectiveScope.scopeHash).toBe(selection.effectiveScope.scopeHash)
      expect(readConfig).toHaveBeenCalledTimes(7)
    } finally {
      readConfig.mockRestore()
    }
  })

  it('reads chunks and channel membership once across the already authorized revisions', () => {
    const prepare = db.prepare.bind(db),
      statements: string[] = [],
      capture = vi.spyOn(db, 'prepare').mockImplementation((sql) => {
        const statement = prepare(sql)
        const channel =
          sql.startsWith('SELECT id,logical_unit_id') && sql.includes('FROM retrieval_chunk_revisions')
            ? 'chunks'
            : sql.startsWith('SELECT e.chunk_revision_id,e.id,e.projection_id')
              ? 'vector'
              : sql.startsWith('SELECT e.chunk_revision_id,e.id FROM') && sql.includes('manifest_lexical_members')
                ? 'lexical'
                : null
        if (channel) {
          const all = statement.all.bind(statement)
          statement.all = (...bindings: unknown[]) => {
            const rows = all(...bindings)
            statements.push(channel)
            return rows
          }
        }
        return statement
      })
    try {
      const selection = planner.plan(request({ conversationId: null, requestedHardScope: ['A', 'B', 'C'].map(root) }))
      expect(selection.members.map((member) => member.chunkRevisionId).sort()).toEqual([chunks.A[0], chunks.B[0], chunks.C[0]].sort())
      expect(statements.sort()).toEqual(['chunks', 'lexical', 'vector'])
    } finally {
      capture.mockRestore()
    }
  })

  it('checks the same scope across prepared reads and discards it after a commit between batches', async () => {
    db.pragma('journal_mode=WAL')
    const writer = openKnowledgeConnection(db.name)
    const lookup = request({ conversationId: null, requestedHardScope: [root('A'), root('B'), root('C')] })
    try {
      const commit = setImmediate().then(() => {
        expect(db.inTransaction).toBe(false)
        expect(writer.prepare("UPDATE sources SET title='Current title' WHERE id='A'").run().changes).toBe(1)
      })
      await Promise.all([commit, expect(planner.prepareLookup(lookup)).rejects.toThrow('KNOWLEDGE_READ_CHANGED')])
      const prepared = await planner.prepareLookup(lookup),
        synchronous = planner.plan(lookup)
      expect(prepared?.effectiveScope.scopeHash).toBe(synchronous.effectiveScope.scopeHash)
      expect(prepared?.members).toEqual(synchronous.members)
      expect(prepared?.members).toHaveLength(3)
      expect(db.inTransaction).toBe(false)
    } finally {
      writer.close()
    }
  })

  it('loads the sealed manifest and authorized topology outside Main during lookup admission', async () => {
    const lookup = request({ conversationId: null, requestedHardScope: [root('A'), root('B'), root('excluded')] }),
      synchronous = planner.plan(lookup),
      oldType = Object.getOwnPropertyDescriptor(process, 'type')
    db.pragma('journal_mode=WAL')
    const writer = openKnowledgeConnection(db.name)
    let commitBeforeReply = false
    Object.defineProperty(process, 'type', { configurable: true, value: 'browser' })
    const statements = vi.spyOn(db, 'prepare')
    const dispatch = vi.spyOn(workerHost, 'runInWorker').mockImplementation(async <T>(task: string, input: unknown) => {
      const actualSignal = new AbortController().signal
      if (task === 'lookupManifest') return (await runLookupManifest(input as LookupManifestRequest, actualSignal)) as T
      if (task === 'lookupMembers') {
        const result = await runLookupMembers(input as LookupMembersRequest, actualSignal)
        if (commitBeforeReply)
          writer.prepare("UPDATE lexical_index_entries SET state='unavailable' WHERE chunk_revision_id=?").run(chunks.A[0])
        return result as T
      }
      throw new Error('UNEXPECTED_LOOKUP_TASK')
    })
    try {
      const prepared = await planner.prepareLookup(lookup)
      expect(prepared?.effectiveScope.scopeHash).toBe(synchronous.effectiveScope.scopeHash)
      expect(prepared?.members).toEqual(synchronous.members)
      expect(prepared?.roots.map(({ rootRef }) => rootRef.entityId).sort()).toEqual(['A', 'B'])
      expect(dispatch.mock.calls.map(([task]) => task)).toEqual(['lookupManifest', 'lookupMembers'])
      const next = await planner.prepareLookup(lookup)
      expect(next?.effectiveScope.scopeHash).toBe(prepared?.effectiveScope.scopeHash)
      expect(next?.effectiveScope.id).not.toBe(prepared?.effectiveScope.id)
      expect(dispatch).toHaveBeenCalledTimes(2)
      expect(new RepresentationStore({ connection: db, vaultId }).getManifest({ vaultId, id: manifestId }).ref.id).toBe(manifestId)
      expect(
        statements.mock.calls.some(
          ([sql]) =>
            sql.includes('json_group_array(index_entry_id)') ||
            sql.startsWith('SELECT id,logical_unit_id,revision_id FROM retrieval_chunk_revisions')
        )
      ).toBe(false)
      expect(db.inTransaction).toBe(false)

      writer.prepare("UPDATE sources SET title='Current title' WHERE id='A'").run()
      commitBeforeReply = true
      await expect(planner.prepareLookup(lookup)).rejects.toThrow('KNOWLEDGE_READ_CHANGED')
      commitBeforeReply = false
      const current = await planner.prepareLookup(lookup)
      expect(current?.members.find(({ chunkRevisionId }) => chunkRevisionId === chunks.A[0])?.lexicalEntryIds).toEqual([])
      expect(current?.members).toHaveLength(2)
    } finally {
      statements.mockRestore()
      dispatch.mockRestore()
      writer.close()
      if (oldType) Object.defineProperty(process, 'type', oldType)
      else Reflect.deleteProperty(process, 'type')
    }
  })

  it.each(['policy', 'membership', 'registry'] as const)('discards a scope when %s changes during its read transaction', (change) => {
    db.pragma('journal_mode=WAL')
    const other = openKnowledgeConnection(db.name)
    registerPayloadFunctions(other)
    const selectA = request({ requestedHardScope: [root('A')] }),
      prepare = db.prepare.bind(db),
      before = prepare('SELECT epoch FROM access_policy_revision WHERE singleton=1').pluck().get() as number
    let changed = false
    const capture = vi.spyOn(db, 'prepare').mockImplementation((sql) => {
      const statement = prepare(sql)
      if (sql.startsWith('SELECT e.chunk_revision_id,e.id FROM') && sql.includes('manifest_lexical_members')) {
        const all = statement.all.bind(statement)
        statement.all = (...bindings: unknown[]) => {
          const rows = all(...bindings)
          if (!changed) {
            changed = true
            if (change === 'policy') other.exec("UPDATE sources SET ai_excluded=1 WHERE id='A'")
            else if (change === 'registry') writeFileSync(join(fixture.dir, 'jiwei-config.json'), JSON.stringify({ vaults: [] }))
            else
              other.exec(`UPDATE lexical_index_entries SET state='unavailable' WHERE chunk_revision_id IN (
                SELECT c.id FROM retrieval_chunk_revisions c JOIN representation_revisions r ON r.id=c.revision_id WHERE r.root_id='A'
              )`)
          }
          return rows
        }
      }
      return statement
    })
    try {
      expect(() => planner.plan(selectA)).toThrow(change === 'registry' ? 'UNTRUSTED_VAULT' : 'KNOWLEDGE_READ_CHANGED')
      expect(changed).toBe(true)
      expect(db.inTransaction).toBe(false)
      expect(db.pragma('query_only', { simple: true })).toBe(0)
      if (change === 'policy') expect(ids(planner.plan(selectA))).toEqual([])
      if (change === 'membership') {
        expect(prepare('SELECT epoch FROM access_policy_revision WHERE singleton=1').pluck().get()).toBe(before)
        expect(planner.plan(selectA).members.flatMap((member) => member.lexicalEntryIds)).toEqual([])
      }
    } finally {
      capture.mockRestore()
      other.close()
    }
  })

  it('bounds native statement creation while rechecking a scope after streaming output writes', () => {
    const update = db.prepare("UPDATE conversations SET title=? WHERE id='chat'")
    const capture = vi.spyOn(db, 'prepare')
    try {
      const scope = planner.plan(request({ requestedHardScope: [root('A')] }))
      for (let i = 0; i < 20; i++) {
        update.run(`stream output ${i}`)
        planner.assertCurrent(scope)
      }
      expect(
        capture.mock.calls.filter(([sql]) => sql.startsWith('SELECT id,logical_unit_id') && sql.includes('FROM retrieval_chunk_revisions'))
      ).toHaveLength(1)
      db.prepare("UPDATE lexical_index_entries SET state='unavailable' WHERE id=?").run(scope.members[0].lexicalEntryIds[0])
      expect(() => planner.assertCurrent(scope)).toThrow('SCOPE_PLAN_STALE')
    } finally {
      capture.mockRestore()
    }
  })
  it('reuses native provenance statements while reading fresh owner records', () => {
    const capture = vi.spyOn(db, 'prepare')
    try {
      for (let i = 0; i < 30; i++) expect(sourceEvidenceDependencyGraphs(db, 'A')).toEqual([])
      expect(capture.mock.calls.filter(([sql]) => sql.includes('FROM inbox_items i,'))).toHaveLength(1)
      db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run('source-evidence-owner:A', '{}')
      expect(sourceEvidenceDependencyGraphs(db, 'A')).toHaveLength(1)
    } finally {
      capture.mockRestore()
    }
  })
  it('does not rebuild unchanged member proofs for every read guard, then reproves after a database write', () => {
    const scope = planner.plan(request())
    planner.assertCurrent(scope)
    const capture = vi.spyOn(JSON, 'stringify')
    const memberWork = () =>
      capture.mock.calls.filter(
        ([value]) =>
          value && typeof value === 'object' && 'chunkRevisionId' in value && 'lexicalEntryIds' in value && 'vectorEntries' in value
      ).length
    try {
      for (let i = 0; i < 12; i++) planner.assertCurrent(scope)
      expect(memberWork()).toBe(0)
      db.prepare("UPDATE conversations SET title='unrelated title change' WHERE id='chat'").run()
      capture.mockClear()
      planner.assertCurrent(scope)
      expect(memberWork()).toBe(scope.members.length)
      capture.mockClear()
      for (let i = 0; i < 12; i++) planner.assertCurrent(scope)
      expect(memberWork()).toBe(0)
    } finally {
      capture.mockRestore()
    }
  })
  it('rejects externally changed selected membership after repeated successful read guards', () => {
    const scope = planner.plan(request({ requestedHardScope: [root('A')] }))
    for (let i = 0; i < 3; i++) planner.assertCurrent(scope)
    const other = openKnowledgeConnection(join(fixture.dir, 'vault', 'jiwei.db'))
    try {
      registerPayloadFunctions(other)
      other.prepare("UPDATE lexical_index_entries SET state='unavailable' WHERE id=?").run(scope.members[0].lexicalEntryIds[0])
    } finally {
      other.close()
    }
    expect(() => planner.assertCurrent(scope)).toThrow('SCOPE_PLAN_STALE')
  })
  it('never carries a verified uncommitted scope proof across transaction rollback', () => {
    let scope!: ReturnType<typeof planner.plan>
    expect(() =>
      db.transaction(() => {
        db.prepare("UPDATE conversations SET scope=? WHERE id='chat'").run(JSON.stringify({ type: 'all' }))
        scope = planner.plan(request())
        planner.assertCurrent(scope)
        expect(ids(scope)).toContain('C')
        throw new Error('ROLL_BACK_SCOPE_FIXTURE')
      })()
    ).toThrow('ROLL_BACK_SCOPE_FIXTURE')
    expect(() => planner.assertCurrent(scope)).toThrow('SCOPE_PLAN_STALE')
  })
  it('detects a changed temporary schema even without row writes or a main-schema change', () => {
    const scope = planner.plan(request({ requestedHardScope: [root('A')] }))
    planner.assertCurrent(scope)
    const before = db.prepare('SELECT total_changes() n').get()
    db.exec('CREATE TEMP VIEW representation_revisions AS SELECT * FROM main.representation_revisions WHERE 0')
    expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
    expect(() => planner.assertCurrent(scope)).toThrow()
  })
  it('serializes each current member once while ordering a complete scope proof', () => {
    const capture = vi.spyOn(JSON, 'stringify')
    let plan: ReturnType<typeof planner.plan>, serialized: number
    try {
      plan = planner.plan(request())
      serialized = capture.mock.calls.filter(
        ([value]) =>
          value && typeof value === 'object' && 'chunkRevisionId' in value && 'lexicalEntryIds' in value && 'vectorEntries' in value
      ).length
    } finally {
      capture.mockRestore()
    }
    expect(plan.members.length).toBeGreaterThan(1)
    expect(serialized).toBe(plan.members.length)
  })

  it('narrows member scans by the selected revision before visiting manifest entries', () => {
    const revision = db.prepare("SELECT id FROM representation_revisions WHERE root_id='A'").get() as { id: string }
    const selected = new RepresentationStore({ connection: db, vaultId }).getManifest({ vaultId, id: manifestId })
    const capture = vi.spyOn(db, 'prepare')
    let sql: string[]
    try {
      planner.plan(request({ requestedHardScope: [root('A')] }))
      sql = capture.mock.calls.map(([value]) => value)
    } finally {
      capture.mockRestore()
    }
    const chunksSql = sql.find(
      (statement) => statement.startsWith('SELECT id,logical_unit_id') && statement.includes('FROM retrieval_chunk_revisions')
    )!
    const chunkPlan = db.prepare('EXPLAIN QUERY PLAN ' + chunksSql).all(JSON.stringify([revision.id])) as { detail: string }[]
    expect(chunkPlan[0].detail).toMatch(/^SEARCH retrieval_chunk_revisions .*retrieval_chunk_revisions_i1 \(revision_id=\?\)/)
    const memberSql = sql.filter(
      (value) => value.startsWith('SELECT e.chunk_revision_id,e.id') && /manifest_(lexical|projection)_members/.test(value)
    )
    expect(memberSql).toHaveLength(2)
    for (const statement of memberSql) {
      // Lexical entries can be reused across catalogs. Both channels start at
      // the exact chosen chunks and restrict them to the manifest.
      const chunkIds = JSON.stringify([chunks.A[0]])
      const parameters = statement.includes('manifest_lexical_members')
        ? [chunkIds, selected.lexicalBinding.serializationVersion, manifestId]
        : [chunkIds, manifestId]
      const steps = db.prepare('EXPLAIN QUERY PLAN ' + statement).all(...parameters) as { detail: string }[]
      expect(steps[0].detail).toMatch(/^SCAN selected_chunk VIRTUAL TABLE/)
      if (statement.includes('manifest_lexical_members')) expect(steps[1].detail).toContain('lexical_index_entries_chunk_revision_id_fk')
    }
  })

  it('distinguishes null defaults from explicit empty and project A/B from tool A', () => {
    expect(ids(planner.plan(request()))).toEqual(['A', 'B', 'private'])
    expect(ids(planner.plan(request({ requestedHardScope: [] })))).toEqual([])
    const a = planner.plan(request({ requestedHardScope: [root('A')] }))
    expect(ids(a)).toEqual(['A'])
    expect(a.members.map((m) => m.chunkRevisionId)).toEqual([chunks.A[0]])
    expect(JSON.stringify(a)).not.toContain('secret-title')
    expect(JSON.stringify(a)).not.toContain('excluded')
  })
  it('uses persisted conversation scope before project default and never supplements an explicit set', () => {
    db.prepare(`UPDATE conversations SET scope='{"type":"items","notes":[],"sources":["C"]}' WHERE id='chat'`).run()
    expect(ids(planner.plan(request()))).toEqual(['A', 'B', 'C', 'private'])
    expect(ids(planner.plan(request({ requestedHardScope: [root('C')] })))).toEqual(['C'])
    expect(ids(planner.plan(request({ conversationId: null })))).toEqual(['A', 'B', 'C'])
  })
  it('keeps live direct source and explicit note attachments under no-library defaults, bounded by hard scope', () => {
    db.prepare("INSERT INTO conversation_attachments(conversation_id,source_id,created_at) VALUES('chat','C',1)").run()
    db.prepare("INSERT INTO notes(id,title,learned_at,edited_at,created_at,updated_at) VALUES('note-attachment','Fixture',1,1,1,1)").run()
    db.prepare("UPDATE conversations SET meta=? WHERE id='chat'").run(JSON.stringify({ attachmentNotes: ['note-attachment'] }))
    const revisionId = uuidv7(),
      chunk = uuidv7(),
      unit = uuidv7()
    db.prepare(
      "INSERT INTO representation_revisions(id,root_type,root_id,origin,source_epoch,content_hash,author,reason,created_at,updated_at,availability) VALUES(?,'note','note-attachment','machine',1,?,'machine','FIXTURE',1,1,'available')"
    ).run(revisionId, hash)
    db.prepare(
      "INSERT INTO retrieval_chunk_revisions(id,revision_id,logical_unit_id,stable_owner_type,stable_owner_id,kind,ordinal,ordered_span_refs,relations,manual_constraint_refs,enabled,content_hash,availability,created_at) VALUES(?,?,?,'semantic_unit',?,'paragraph',0,'[]','[]','[]',1,?,'available',1)"
    ).run(chunk, revisionId, unit, unit, hash)
    const store = new RepresentationStore({ vaultId, connection: db }),
      base = store.getManifest({ vaultId, id: manifestId })
    const selected = store.createManifest({
      id: { vaultId, id: uuidv7() },
      baseManifest: base.ref,
      roots: [
        ...base.roots.map((r) => ({ root: root(r.rootId), revision: { vaultId, id: r.revisionId } })),
        { root: { vaultId, entityType: 'note' as const, entityId: 'note-attachment' }, revision: { vaultId, id: revisionId } }
      ],
      lexicalEntries: base.lexicalEntries.map((id) => ({ vaultId, id })),
      projectionEntries: [],
      lexicalBinding: base.lexicalBinding,
      vectorBinding: base.vectorBinding,
      embeddingProfileId: null,
      compatibilityEpoch: null,
      strategyHash: hash,
      purpose: 'ingest'
    })
    const original = planner.plan(request({ manifestId: selected.ref.id }))
    expect(ids(original)).toEqual(['A', 'B', 'C', 'note-attachment', 'private'])
    expect(ids(planner.plan(request({ manifestId: selected.ref.id, requestedHardScope: [] })))).toEqual([])
    expect(ids(planner.plan(request({ manifestId: selected.ref.id, requestedHardScope: [root('A')] })))).toEqual(['A'])
    db.prepare("UPDATE conversation_attachments SET removed_at=2 WHERE source_id='C'").run()
    db.prepare("UPDATE conversations SET meta='{}' WHERE id='chat'").run()
    expect(() => planner.assertCurrent(original)).toThrow('SCOPE_PLAN_STALE')
    expect(ids(planner.plan(request({ manifestId: selected.ref.id })))).toEqual(['A', 'B', 'private'])
  })
  it('rejects same bare ID from foreign vault, injected authority and absent manifest', () => {
    expect(() => planner.plan(request({ requestedHardScope: [{ ...root('A'), vaultId: 'foreign' }] }))).toThrow('CROSS_VAULT')
    expect(() => planner.plan({ ...request(), allowIds: ['A'] } as ScopePlanRequest)).toThrow()
    expect(() => planner.plan(request({ manifestId: uuidv7() }))).toThrow('MANIFEST_MISSING')
    expect(ids(planner.plan(request({ requestedHardScope: [root('not-in-manifest')] })))).toEqual([])
  })
  it('applies exact enabled member eligibility before SQL ranking/limit', () => {
    const scope = planner.plan(request({ requestedHardScope: [root('A')] }))
    db.transaction(() => {
      const eligible = planner.eligibility(scope, 'lexical')
      const rows = db
        .prepare(
          `SELECT c.id FROM lexical_index_entries e JOIN retrieval_chunk_revisions c ON c.id=e.chunk_revision_id
        WHERE e.id IN (${eligible.sql}) ORDER BY c.enabled ASC,c.id DESC LIMIT 1`
        )
        .all(...eligible.parameters)
      expect(rows).toEqual([{ id: chunks.A[0] }])
    })()
    expect(scope.members).toHaveLength(1)
    expect(scope.members[0].lexicalEntryIds).toHaveLength(1)
  })
  it('restricts actual sqlite-vec KNN rowids before k=1, including disabled and foreign-root competitors', () => {
    const profileId = uuidv7(),
      epoch = uuidv7()
    const profile = JSON.stringify({
      id: profileId,
      model: { mode: 'local', artifactHash: hash, modelId: 'fixture' },
      adapter: 'fixture',
      adapterVersion: 'v1',
      normalizationVersion: 'v1',
      serializationVersion: 'v1',
      queryInstruction: '',
      documentInstruction: '',
      titleTemplate: '',
      contextTemplate: '',
      tokenizer: { id: 'fixture', version: 'v1', artifactHash: null, specialTokenRules: 'fixture' },
      maxInputTokens: { state: 'known', value: 512 },
      outputDimension: 2,
      distanceMetric: 'cosine',
      normalize: true,
      mrl: { enabled: false }
    })
    db.prepare(
      "INSERT INTO embedding_profiles(id,profile,profile_hash,output_dimension,distance_metric,created_at) VALUES(?,?,?,2,'cosine',1)"
    ).run(profileId, profile, payloadHash(profile))
    db.prepare(
      "INSERT INTO embedding_compatibility_epochs(id,profile_id,policy_version,epoch,served_identity,state,reason_code,created_at) VALUES(?,?,'fixture',1,'{}','verified','FIXTURE',1)"
    ).run(epoch, profileId)
    const catalog = createPhysicalIndex(db, profileId, epoch, 1)
    const entries: string[] = []
    for (const [index, chunk] of [chunks.A[0], chunks.A[1], chunks.B[0]].entries()) {
      const projection = uuidv7(),
        entry = uuidv7()
      const revision = db.prepare('SELECT revision_id FROM retrieval_chunk_revisions WHERE id=?').get(chunk) as { revision_id: string }
      db.prepare(
        `INSERT INTO retrieval_projections(id,chunk_revision_id,revision_id,ordered_source_spans,encoding_spans,context_refs,embedding_profile_id,serialization_version,actual_input_hash,representation_context_hash,token_measurement,coverage,index_state,created_at,availability)
        VALUES(?,?,?,'[]','[]','[]',?,'v1',?,?,'{}','{}','indexed',1,'available')`
      ).run(projection, chunk, revision.revision_id, profileId, hash, hash)
      db.prepare(`INSERT INTO ${catalog.table_name}(rowid,embedding) VALUES(?,?)`).run(
        BigInt(index + 1),
        Buffer.from(new Float32Array(index === 0 ? [0, 1] : [1, 0]).buffer)
      )
      db.prepare(
        "INSERT INTO index_revision_entries(id,projection_id,chunk_revision_id,embedding_profile_id,compatibility_epoch,physical_index_id,actual_input_hash,vec_rowid,state,created_at) VALUES(?,?,?,?,?,?,?,?,'ready',1)"
      ).run(entry, projection, chunk, profileId, epoch, catalog.id, hash, index + 1)
      entries.push(entry)
    }
    const store = new RepresentationStore({ vaultId, connection: db }),
      base = store.getManifest({ vaultId, id: manifestId })
    const selected = store.createManifest({
      id: { vaultId, id: uuidv7() },
      baseManifest: base.ref,
      roots: base.roots.map((r) => ({ root: root(r.rootId), revision: { vaultId, id: r.revisionId } })),
      projectionEntries: entries.map((id) => ({ vaultId, id })),
      lexicalEntries: base.lexicalEntries.map((id) => ({ vaultId, id })),
      lexicalBinding: base.lexicalBinding,
      vectorBinding: {
        state: 'available',
        profileId,
        compatibilityEpoch: epoch,
        physicalIndexId: catalog.id,
        generation: catalog.generation,
        schemaHash: catalog.schema_hash,
        memberHash: payloadHash(JSON.stringify([...entries].sort()))
      },
      embeddingProfileId: profileId,
      compatibilityEpoch: epoch,
      strategyHash: hash,
      purpose: 'ingest'
    })
    const capture = vi.spyOn(db, 'prepare')
    let memberQuery: string | undefined
    const plan = (() => {
      try {
        const value = planner.plan(request({ manifestId: selected.ref.id, requestedHardScope: [root('A')] }))
        memberQuery = capture.mock.calls
          .map(([sql]) => sql)
          .find((sql) => sql.startsWith('SELECT e.chunk_revision_id,e.id,e.projection_id'))
        return value
      } finally {
        capture.mockRestore()
      }
    })()
    const parameters = memberQuery!.includes('e.physical_index_id=?')
      ? [JSON.stringify([chunks.A[0]]), catalog.id, selected.ref.id]
      : [JSON.stringify([chunks.A[0]]), selected.ref.id]
    const steps = db.prepare('EXPLAIN QUERY PLAN ' + memberQuery!).all(...parameters) as { detail: string }[]
    expect(steps[1].detail).toContain('retrieval_projections_i0')
    expect(steps[2].detail).toContain('index_revision_entries_u0')
    db.transaction(() => {
      const eligible = planner.eligibility(plan, 'vector')
      const rows = db
        .prepare(`SELECT rowid FROM ${catalog.table_name} WHERE embedding MATCH ? AND k=1 AND rowid IN (${eligible.sql})`)
        .all(Buffer.from(new Float32Array([1, 0]).buffer), ...eligible.parameters)
      expect(rows).toEqual([{ rowid: 1 }])
    })()
    expect(plan.members[0].vectorEntries.map((e) => e.rowid)).toEqual([1])
  })
  it('fails stale plans on revocation, deletion, project removal and context deletion', () => {
    const first = planner.plan(request())
    db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='A'").run()
    expect(() => planner.assertCurrent(first)).toThrow('SCOPE_PLAN_STALE')
    expect(ids(planner.plan(request()))).toEqual(['B', 'private'])
    db.prepare("UPDATE sources SET deleted_at=2 WHERE id='B'").run()
    expect(ids(planner.plan(request()))).toEqual(['private'])
    db.prepare("DELETE FROM project_sources WHERE item_id='private'").run()
    expect(ids(planner.plan(request()))).toEqual([])
    db.prepare("UPDATE conversations SET deleted_at=2 WHERE id='chat'").run()
    expect(() => planner.plan(request())).toThrow('SCOPE_CONTEXT_UNAVAILABLE')
  })
  it('retains lexical/private evidence when query-wide cloud embedding is suppressed even with zero candidates', () => {
    const plan = planner.plan(request({ queryEmbeddingSink: cloud }))
    expect(ids(plan)).toContain('private')
    expect(plan.members.flatMap((m) => m.lexicalEntryIds).length).toBeGreaterThan(0)
    expect(plan.queryEmbedding?.allowed).toBe(false)
    expect(plan.queryEmbedding?.reasonCode).toBe('PRIVATE_CLOUD_EMBEDDING_FORBIDDEN')
    expect(planner.plan(request({ queryEmbeddingSink: cloud, requestedHardScope: [] })).queryEmbedding?.allowed).toBe(false)
    expect(ids(planner.plan(request({ purpose: 'cloud_embedding', sink: cloud })))).toEqual([])
    const generation = planner.plan(request({ purpose: 'generation', sink: cloud }))
    expect(generation.roots.find((r) => r.rootRef.entityId === 'private')?.authorization.retention.class).toBe('project')
  })
  it('reads declared source/revision facts and blocks unknown fact applicability without access-time substitution', () => {
    expect(ids(planner.plan(request({ constraints: [{ field: 'source_kind', values: ['file'] }] })))).toEqual(['A', 'B', 'private'])
    expect(ids(planner.plan(request({ constraints: [{ field: 'revision_origin', values: ['human'] }] })))).toEqual([])
    const unknown = planner.plan(request({ constraints: [{ field: 'unsupported', name: 'effective_at', value: '1' }] }))
    expect(unknown.status).toBe('blocked')
    expect(unknown.members).toEqual([])
    expect(unknown.unknownConstraints).toHaveLength(1)
  })
  it('uses assigned recording tags and live series, never guesses, and invalidates on metadata-only changes', () => {
    db.prepare("INSERT INTO series(id,name,scene,created_at,updated_at) VALUES('series-a','Fixture','meeting',1,1)").run()
    db.prepare(
      "INSERT INTO recordings(id,source_id,scene,scene_guess,series_id,status,tracks,started_at,created_at,updated_at) VALUES('record-a','A','meeting','lecture','series-a','done','[]',1,1,1)"
    ).run()
    const scoped = { requestedHardScope: [root('A')] }
    const scene = planner.plan(request({ ...scoped, constraints: [{ field: 'recording_scene', values: ['meeting', 'thought'] }] }))
    expect(ids(scene)).toEqual(['A'])
    expect(ids(planner.plan(request({ ...scoped, constraints: [{ field: 'recording_scene', values: ['lecture'] }] })))).toEqual([])
    const series = planner.plan(request({ ...scoped, constraints: [{ field: 'recording_series', values: ['series-a'] }] }))
    expect(ids(series)).toEqual(['A'])
    const epoch = scene.policy.epoch
    db.prepare("UPDATE recordings SET scene='thought' WHERE id='record-a'").run()
    const changed = planner.plan(request({ ...scoped, constraints: [{ field: 'recording_scene', values: ['meeting', 'thought'] }] }))
    expect(changed.policy.epoch).toBe(epoch)
    expect(ids(changed)).toEqual(['A'])
    expect(() => planner.assertCurrent(scene)).toThrow('SCOPE_PLAN_STALE')
    db.prepare("UPDATE series SET deleted_at=2 WHERE id='series-a'").run()
    expect(() => planner.assertCurrent(series)).toThrow('SCOPE_PLAN_STALE')
    const missing = planner.plan(request({ ...scoped, constraints: [{ field: 'recording_series', values: ['series-a'] }] }))
    expect(missing.status).toBe('blocked')
    expect(missing.constraintIssues[0].reasonCode).toBe('SERIES_TARGET_UNAVAILABLE')
    db.prepare("UPDATE recordings SET scene='unspecified',scene_guess='meeting' WHERE id='record-a'").run()
    const guessed = planner.plan(request({ ...scoped, constraints: [{ field: 'recording_scene', values: ['meeting'] }] }))
    expect(guessed.status).toBe('ready')
    expect(ids(guessed)).toEqual([])
    expect(guessed.constraintIssues).toEqual([])
    expect(ids(planner.plan(request({ ...scoped, constraints: [{ field: 'recording_scene', values: ['unspecified'] }] })))).toEqual(['A'])
  })
  it('reports ambiguous/deleted recording associations, retains supported matches honestly, and hides unauthorized diagnostics', () => {
    const add = db.prepare(
      "INSERT INTO recordings(id,source_id,scene,status,tracks,started_at,created_at,updated_at) VALUES(?,?,'meeting','done','[]',1,1,1)"
    )
    add.run('a1', 'A')
    add.run('a2', 'A')
    add.run('b1', 'B')
    const constraint = { field: 'recording_scene' as const, values: ['meeting'] }
    const partial = planner.plan(request({ constraints: [constraint] }))
    expect(partial.status).toBe('partial')
    expect(ids(partial)).toEqual(['B'])
    expect(partial.constraintIssues.find((i) => i.rootRef.entityId === 'A')?.reasonCode).toBe('RECORDING_ASSOCIATION_AMBIGUOUS')
    db.prepare("UPDATE recordings SET deleted_at=2 WHERE id='a2'").run()
    expect(ids(planner.plan(request({ requestedHardScope: [root('A')], constraints: [constraint] })))).toEqual(['A'])
    db.prepare("UPDATE recordings SET deleted_at=2 WHERE id='a1'").run()
    const absent = planner.plan(request({ requestedHardScope: [root('A')], constraints: [constraint] }))
    expect(absent.status).toBe('ready')
    expect(ids(absent)).toEqual([])
    expect(absent.constraintIssues).toEqual([])
    const hidden = planner.plan(request({ requestedHardScope: [root('excluded')], constraints: [constraint] }))
    expect(hidden.constraintIssues).toEqual([])
    for (const field of ['person', 'fact_applicability', 'entity', 'factual_scene'] as const) {
      const blocked = planner.plan(request({ constraints: [{ field, value: 'fixture' }] }))
      expect(blocked.status).toBe('blocked')
      expect(blocked.unknownConstraints).toEqual([{ field, value: 'fixture' }])
    }
  })
  it('reacquires identical semantic scope after planner recreation without transferring live ownership', () => {
    const input = request({ requestedHardScope: [root('A')], queryEmbeddingSink: cloud })
    const before = planner.plan(input)
    const resumedPlanner = createScopePlanner({ vaultId, connection: db })
    const resumed = resumedPlanner.plan(input)
    expect(resumed.policy.connectionId).not.toBe(before.policy.connectionId)
    expect(resumed.effectiveScope.scopeHash).toBe(before.effectiveScope.scopeHash)
    expect(() => resumedPlanner.assertCurrent(before)).toThrow('UNOWNED_SCOPE_PLAN')
    expect(() => resumedPlanner.assertCurrent(resumed)).not.toThrow()
  })
  it('keeps the selected scope usable after activation supersedes its manifest, but still rejects revocation', () => {
    const store = new RepresentationStore({ vaultId, connection: db })
    const selected = planner.plan(request({ requestedHardScope: [root('A')] }))
    const reader = store.acquireReader(
      { vaultId, id: manifestId },
      {
        requestId: uuidv7(),
        effectiveScopeRef: selected.effectiveScope.id,
        scopeHash: selected.effectiveScope.scopeHash,
        conversationId: 'chat',
        projectId: 'project',
        purpose: 'semantic_judgment',
        sink: { type: 'local' },
        retentionClass: 'source',
        policyEpoch: selected.policy.epoch
      }
    )
    // These are the exact sealed state transitions made by activate; content and policy stay unchanged.
    db.prepare("UPDATE index_manifests SET state='active' WHERE id=?").run(manifestId)
    db.prepare("UPDATE index_manifests SET state='superseded' WHERE id=?").run(manifestId)
    expect(() => planner.assertCurrent(selected)).not.toThrow()
    const eligible = db.transaction(() => planner.eligibility(selected, 'chunk'))()
    expect(JSON.parse(eligible.parameters[0])).toEqual([chunks.A[0]])
    expect(reader.context.manifestId).toBe(manifestId)
    db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='A'").run()
    expect(() => planner.assertCurrent(selected)).toThrow('SCOPE_PLAN_STALE')
    store.releasePin({ vaultId, id: manifestId }, 'reader', reader.context.requestId)
    expect(db.prepare("SELECT 1 FROM index_pins WHERE owner_type='reader'").get()).toBeUndefined()
  })
  it('reads frozen A through an owned pin while current originals and active B change, then enforces live erasure', () => {
    const store = new RepresentationStore({ vaultId, connection: db })
    const access = createKnowledgeAccess(db, vaultId)
    const prepare = (text: string) => {
      const bundle = representationBundle(db, vaultId)
      bundle.scope = authorizedPayloadScope(
        access.authorize({ rootRef: bundle.sourceIR.rootRef, conversationId: null, purpose: 'semantic_judgment', sink: { type: 'local' } })
      )!
      bundle.units[0].text = text
      bundle.units[0].contentHash = payloadHash(text)
      bundle.sourceIR.nodes[0].text = text
      const location = bundle.sourceIR.nodes[0].nativeRefs[0].location
      if (location.kind !== 'block') throw new Error('fixture')
      location.end = text.length
      Object.assign(bundle.sourceIR.sourceMaps[0], { canonicalEnd: text.length, utf8End: Buffer.byteLength(text), utf16End: text.length })
      store.writeRevision(bundle)
      const lexicalId = uuidv7(),
        entry = uuidv7()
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
      return { bundle, manifest }
    }
    const a = prepare('A frozen evidence'),
      rootRef = a.bundle.sourceIR.rootRef
    const input = {
      requestedHardScope: [rootRef],
      conversationId: null,
      purpose: 'semantic_judgment' as const,
      sink: { type: 'local' as const },
      queryEmbeddingSink: null,
      constraints: []
    }
    const reader = createDurableRequestReader({ vaultId, connection: db }, input)
    const body = () => reader.readRoot(rootRef).revision.units[0].text
    expect(body()).toBe('A frozen evidence')
    db.prepare("UPDATE blocks SET text='CURRENT-MUTATED-SENTINEL' WHERE id='native-block'").run()
    db.prepare("UPDATE notes SET title='Live title' WHERE id='native-note'").run()
    expect(body()).toBe('A frozen evidence')
    expect(reader.readRoot(rootRef).metadata.title).toBe('Live title')
    const b = prepare('B newer evidence')
    expect(body()).toBe('A frozen evidence')
    expect(reader.context.manifestId).toBe(a.manifest.ref.id)
    const next = createDurableRequestReader({ vaultId, connection: db }, input)
    expect(next.context.manifestId).toBe(b.manifest.ref.id)
    expect(next.readRoot(rootRef).revision.units[0].text).toBe('B newer evidence')
    expect(() => reader.readRoot({ ...rootRef, vaultId: 'other-vault' })).toThrow('CROSS_VAULT_REFERENCE')
    db.prepare("INSERT INTO conversations(id,incognito,created_at,updated_at) VALUES('ephemeral-reader',1,1,1)").run()
    const privateReader = createDurableRequestReader({ vaultId, connection: db }, { ...input, conversationId: 'ephemeral-reader' })
    expect(privateReader.context.retentionClass).toBe('ephemeral')
    expect(privateReader.readRoot(rootRef).revision.units[0].text).toBe('B newer evidence')
    const outputGrant = access.authorize({
      rootRef,
      conversationId: 'ephemeral-reader',
      purpose: 'semantic_judgment',
      sink: { type: 'local' }
    })
    expect(outputGrant.retention.bodyStorage).toBe('memory_only')
    expect(authorizedPayloadScope(outputGrant)).toBeNull()
    privateReader.release()
    db.prepare("UPDATE notes SET ai_excluded=1 WHERE id='native-note'").run()
    expect(body).toThrow('SCOPE_PLAN_STALE')
    expect(db.transaction(() => reader.eligibility('chunk'))).toThrow('SCOPE_PLAN_STALE')
    reader.release()
    next.release()
    expect(db.prepare("SELECT 1 FROM index_pins WHERE owner_type='reader'").get()).toBeUndefined()
  })
  it('owns a real request pin, selects active once, and releases on asynchronous failure', async () => {
    const store = new RepresentationStore({ vaultId, connection: db })
    const activate = (id: string) => {
      const manifest = store.getManifest({ vaultId, id })
      return store.activate(
        {
          publication: { vaultId, id: uuidv7() },
          manifest: manifest.ref,
          expectedActive: store.active(),
          proof: {
            memberHash: manifest.memberHash,
            strategyHash: hash,
            policyEpoch: 0,
            permissionHash: hash,
            sourceEpochs: manifest.roots.map((r) => ({ revisionId: r.revisionId, epoch: 1 }))
          },
          actor: 'fixture',
          reasonCode: 'FIXTURE',
          gateRun: null,
          preview: null,
          rollbackOf: null
        },
        { validate: () => true }
      )
    }
    const { manifestId: ignored, ...input } = request({ requestedHardScope: [root('A')] })
    void ignored
    expect(() => createDurableRequestReader({ vaultId, connection: db }, input)).toThrow('RETRIEVAL_NOT_READY')
    activate(manifestId)
    const first = createDurableRequestReader({ vaultId, connection: db }, input)
    expect(db.prepare("SELECT 1 FROM index_pins WHERE owner_type='reader' AND owner_id=?").get(first.context.requestId)).toBeDefined()
    const old = store.getManifest({ vaultId, id: manifestId })
    const next = store.createManifest({
      id: { vaultId, id: uuidv7() },
      baseManifest: old.ref,
      roots: old.roots.map((r) => ({
        root: { vaultId, entityType: r.rootType as 'source', entityId: r.rootId },
        revision: { vaultId, id: r.revisionId }
      })),
      projectionEntries: [],
      lexicalEntries: old.lexicalEntries.map((id) => ({ vaultId, id })),
      lexicalBinding: old.lexicalBinding,
      vectorBinding: old.vectorBinding,
      embeddingProfileId: null,
      compatibilityEpoch: null,
      strategyHash: hash,
      purpose: 'ingest'
    })
    activate(next.ref.id)
    expect(() => first.assertCurrent()).not.toThrow()
    expect(first.context.manifestId).toBe(manifestId)
    await expect(
      withDurableRequestReader({ vaultId, connection: db }, input, async (reader) => {
        expect(reader.context.manifestId).toBe(next.ref.id)
        await Promise.resolve()
        throw new Error('CANCELED_FIXTURE')
      })
    ).rejects.toThrow('CANCELED_FIXTURE')
    expect(db.prepare("SELECT owner_id FROM index_pins WHERE owner_type='reader'").all()).toEqual([{ owner_id: first.context.requestId }])
    first.release()
    first.release()
    expect(() => first.assertCurrent()).toThrow('READER_PIN_RELEASED')
    expect(db.prepare("SELECT 1 FROM index_pins WHERE owner_type='reader'").get()).toBeUndefined()
  })
  it('binds stable canonical identities, intention, constraints, purpose, retention and live member availability', () => {
    const a = planner.plan(request({ requestedHardScope: [root('A'), root('B')] }))
    const b = planner.plan(request({ requestedHardScope: [root('B'), root('A'), root('A')] }))
    expect(a.effectiveScope.scopeHash).toBe(b.effectiveScope.scopeHash)
    expect(Object.isFrozen(a.members[0].lexicalEntryIds)).toBe(true)
    expect(() => planner.assertCurrent({ ...a })).toThrow('UNOWNED_SCOPE_PLAN')
    expect(planner.plan(request({ purpose: 'reranking', requestedHardScope: [root('A'), root('B')] })).effectiveScope.scopeHash).not.toBe(
      a.effectiveScope.scopeHash
    )
    expect(
      planner.plan(request({ constraints: [{ field: 'root_type', values: ['source'] }], requestedHardScope: [root('A'), root('B')] }))
        .effectiveScope.scopeHash
    ).not.toBe(a.effectiveScope.scopeHash)
    db.prepare("UPDATE lexical_index_entries SET state='unavailable' WHERE id=?").run(a.members[0].lexicalEntryIds[0])
    expect(() => planner.assertCurrent(a)).toThrow('SCOPE_PLAN_STALE')
  })
})
