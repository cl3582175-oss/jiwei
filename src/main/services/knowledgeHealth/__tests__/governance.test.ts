import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { publishSelectedFixture } from '../../ai/__tests__/selectedRetrievalFixture'
import { representationBundle } from '../../ai/__tests__/representationFixture'
import { RepresentationStore } from '../../ai/representationStore'
import { createRequestReadSession } from '../../ai/requestReadSession'
import { retrieve } from '../../ai/retrieve'
import { beginChatTrace, readChatTrace } from '../traces'
import { putDerivedPayload, payloadScopeKey } from '../../../db/derivedPayloads'
import { LineagePageSchema, HistoryPageSchema } from '@shared/knowledgeGovernance'
import { GovernanceReader } from '../governance'
import { RepresentationDrafts } from '../drafts'
import { RepresentationOverrides } from '../overrides'
import { listRuns } from '../retrievalService'
import { readCurrentUserId } from '../../device'
import * as derivedPayloadReads from '../../../db/derivedPayloads'
import { MAX_TRACE_RUN_BYTES } from '../tracePayloadRead'
import { tracePayloadScope } from '../traceRetentionRead'

const fixture = vi.hoisted(() => ({ directory: '', connection: null as Database.Database | null }))
vi.mock('../../../db', async (original) => ({
  ...(await original<object>()),
  getSqlite: () => fixture.connection,
  getDb: () => drizzle(fixture.connection!)
}))
vi.mock('electron', () => ({
  app: {
    getPath: () => fixture.directory,
    getAppPath: () => process.cwd(),
    getVersion: () => '0.14.22',
    getLocale: () => 'zh-CN',
    isPackaged: false,
    on() {},
    once() {}
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))

const vaultId = 'governance-read-vault',
  actor = 'current-human',
  ref = { vaultId, entityType: 'source' as const, entityId: 'source' },
  text = '秘密正文'
let db: Database.Database, selected: ReturnType<typeof publishSelectedFixture>
function open() {
  db = openKnowledgeConnection(join(fixture.directory, 'vault', 'jiwei.db'))
  fixture.connection = db
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
}
beforeEach(() => {
  fixture.directory = mkdtempSync(join(tmpdir(), 'jiwei-governance-read-'))
  mkdirSync(join(fixture.directory, 'vault'))
  writeFileSync(
    join(fixture.directory, 'jiwei-config.json'),
    JSON.stringify({
      dataDir: join(fixture.directory, 'vault'),
      vaults: [{ id: vaultId, name: 'Governance fixture', path: join(fixture.directory, 'vault') }]
    })
  )
  open()
  db.prepare(
    "INSERT INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES(?,'SECRET_TITLE','file','library',1,1,1)"
  ).run(ref.entityId)
  db.prepare(
    "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES('segment',?,0,'paragraph','{}',?,?,1,1)"
  ).run(ref.entityId, text, payloadHash(text))
  selected = publishSelectedFixture(db, vaultId, ref, 'segment', text)
})
afterEach(() => {
  if (db?.open) db.close()
  rmSync(fixture.directory, { recursive: true, force: true })
})
const reader = () => new GovernanceReader(db, vaultId, actor)
function reparse(origin: 'human' | 'machine' = 'machine', author = 'machine', parent = selected.bundle.revision) {
  const next = representationBundle(db, vaultId, { root: ref, nativeId: 'segment' }),
    native = next.sourceIR.nodes[0].nativeRefs[0]
  next.parentRevision = parent
  next.origin = origin
  next.author = author
  native.view = origin === 'human' ? 'corrected' : 'machine'
  next.scope = selected.bundle.scope
  next.sourceIR.nodes[0].text = text
  next.units[0].text = text
  next.units[0].contentHash = payloadHash(text)
  next.units[0].stableOwner = { type: 'segment', id: 'segment' }
  next.nativeMappings[0].type = 'segment'
  native.location = { kind: 'native', recordId: 'segment', precision: 'unit', revisionId: next.revision.id, validationStatus: 'verified' }
  new RepresentationStore({ connection: db, vaultId }).writeRevision(next)
  return next
}
async function capturedRun() {
  const conversationId = uuidv7(),
    questionId = uuidv7(),
    messageId = uuidv7()
  db.prepare('INSERT INTO conversations(id,created_at,updated_at) VALUES(?,1,1)').run(conversationId)
  db.prepare("INSERT INTO messages(id,conversation_id,role,content,status,created_at,updated_at) VALUES(?,?,'user',?,'done',1,1)").run(
    questionId,
    conversationId,
    'SECRET_QUERY'
  )
  db.prepare(
    "INSERT INTO messages(id,conversation_id,role,content,context,status,created_at,updated_at) VALUES(?,?,'assistant',?,?, 'done',2,2)"
  ).run(messageId, conversationId, 'SECRET_ANSWER', JSON.stringify({ userMessageId: questionId }))
  const session = createRequestReadSession(
      { connection: db, vaultId },
      {
        requestedHardScope: [ref],
        currentSupplements: [],
        conversationId,
        purpose: 'semantic_judgment',
        sink: { type: 'local' },
        queryEmbeddingSink: null,
        constraints: []
      },
      { query: { text } }
    ),
    trace = beginChatTrace(session, messageId, payloadHash('actual-query-configuration'), () => [ref])
  try {
    const result = await retrieve(text, { type: 'all' }, 8, {}, undefined, undefined, {
      readSession: session,
      traceSink: { emit: trace.retrieval }
    })
    expect(result.method).toBe('lexical')
    expect(result.hits.length).toBeGreaterThan(0)
    const finished = trace.finish('done')
    expect(finished.retentionState).toBe('available')
    return { conversationId, messageId, runId: finished.runId }
  } finally {
    session.release()
  }
}

it('continues the actual public listRuns page in the same vault and rejects revoked, reopened and cross-vault continuations', async () => {
  await capturedRun()
  await capturedRun()
  const input = { scope: { type: 'vault' as const, vaultId }, filters: {}, pageSize: 1 },
    first = await listRuns(input)
  expect(first.ok, first.ok ? 'Public run page available' : first.error.code).toBe(true)
  if (!first.ok || !first.data.nextCursor) throw new Error('Expected a genuine run continuation')
  const next = await listRuns({ ...input, cursor: first.data.nextCursor })
  expect(next.ok, next.ok ? 'Public run continuation available' : next.error.code).toBe(true)
  if (!next.ok) throw new Error(JSON.stringify(next))
  expect(next.data.items).toHaveLength(1)
  expect(next.data.items[0].id).not.toBe(first.data.items[0].id)
  expect(await listRuns({ ...input, scope: { type: 'vault', vaultId: 'other-vault' }, cursor: first.data.nextCursor })).toMatchObject({
    ok: false,
    error: { code: 'WRONG_VAULT' }
  })
  db.close()
  open()
  expect(await listRuns({ ...input, cursor: first.data.nextCursor })).toMatchObject({ ok: false, error: { code: 'STALE_INPUT' } })
  const fresh = await listRuns(input)
  if (!fresh.ok || !fresh.data.nextCursor) throw new Error('Expected retained public runs after reopen')
  db.exec("UPDATE sources SET ai_excluded=1 WHERE id='source'")
  expect(await listRuns({ ...input, cursor: fresh.data.nextCursor })).toMatchObject({ ok: false, error: { code: 'STALE_INPUT' } })
  expect(await listRuns(input)).toMatchObject({ ok: true, data: { items: [], total: { state: 'known', value: 0 } } })
})

it('binds an actual public run continuation to the current stored actor', async () => {
  db.prepare("INSERT INTO meta(key,value) VALUES('user_id','run-reader-a') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run()
  expect(readCurrentUserId()).toBe('run-reader-a')
  await capturedRun()
  await capturedRun()
  const input = { scope: { type: 'vault' as const, vaultId }, filters: {}, pageSize: 1 },
    first = await listRuns(input)
  if (!first.ok || !first.data.nextCursor) throw new Error('Expected a genuine actor-bound continuation')
  db.prepare("UPDATE meta SET value='run-reader-b' WHERE key='user_id'").run()
  expect(readCurrentUserId()).toBe('run-reader-b')
  expect(await listRuns({ ...input, cursor: first.data.nextCursor })).toMatchObject({ ok: false, error: { code: 'STALE_INPUT' } })
})

it('rejects an oversized retained trace before reading either protected query or trace body', async () => {
  const run = await capturedRun(),
    row = db.prepare('SELECT * FROM rag_runs WHERE id=?').get(run.runId) as Record<string, unknown> & {
      retention: string
      query_payload_id: string
    },
    original = readChatTrace(db, vaultId, run.runId)
  if (original.state !== 'available') throw new Error('Expected actual producer trace')
  // Insert a hostile oversized record without weakening immutable identities or
  // hash/owner triggers. Its ordinary context and retention come from the real
  // producer above; its body is deliberately outside the writer's byte limit.
  const id = uuidv7(),
    scope = tracePayloadScope(id, JSON.parse(row.retention)),
    query = putDerivedPayload(db, scope, Buffer.from(original.query)),
    bytes = Buffer.alloc(MAX_TRACE_RUN_BYTES + 1),
    oversized = putDerivedPayload(db, scope, bytes),
    candidate = {
      ...row,
      id,
      payload_scope_key: payloadScopeKey(scope),
      query_payload_id: query,
      trace_payload_id: oversized,
      trace_hash: payloadHash(bytes)
    },
    columns = Object.keys(candidate)
  db.prepare(`INSERT INTO rag_runs(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')})`).run(...Object.values(candidate))
  const reads = vi.spyOn(derivedPayloadReads, 'readDerivedPayload')
  try {
    expect(readChatTrace(db, vaultId, id).state).toBe('not_collected')
    expect(reads.mock.calls.filter(([, payloadId]) => payloadId === query || payloadId === oversized)).toHaveLength(0)
  } finally {
    reads.mockRestore()
  }
})

it('links real fixed-manifest and actual lexical candidate observations without returning the retained question or answer', async () => {
  const run = await capturedRun(),
    before = db.prepare('SELECT total_changes() n').get(),
    page = reader().lineage({ ref })
  expect(page.items).toContainEqual(
    expect.objectContaining({
      from: { type: 'manifest', vaultId, manifestId: selected.manifest.ref.id },
      to: { type: 'run', vaultId, runId: run.runId },
      relation: 'bound_to',
      reasonCode: 'FIXED_MANIFEST_NOT_SOURCE_USE_PROOF'
    })
  )
  expect(
    page.items.some(
      (entry) => entry.relation === 'retrieved_in' && entry.to.type === 'run' && entry.to.runId === run.runId && entry.from.type === 'unit'
    )
  ).toBe(true)
  expect(JSON.stringify(page)).not.toMatch(/SECRET_QUERY|SECRET_ANSWER|SECRET_TITLE|秘密正文/)
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
})

it('keeps an actual registration distinct from final citation use and hides its whole branch when the real conversation owner becomes private', async () => {
  const run = await capturedRun(),
    evidenceId = uuidv7(),
    citationId = uuidv7(),
    scope = selected.bundle.scope!,
    payload = putDerivedPayload(db, scope, Buffer.from(text)),
    hash = payloadHash(text)
  db.prepare(
    `INSERT INTO evidence_snapshots(id,payload_scope_key,vault_id,root_type,root_id,revision_id,view,spans,content_hash,trust,provenance,navigation_target,body_payload_id,availability,created_at)
    VALUES(?,?,?,?,?,?,'machine',?,?,'data','{}','{}',?,'available',1)`
  ).run(
    evidenceId,
    payloadScopeKey(scope),
    vaultId,
    ref.entityType,
    ref.entityId,
    selected.bundle.revision.id,
    JSON.stringify(selected.bundle.sourceIR.nodes[0].nativeRefs),
    hash,
    payload
  )
  db.prepare(
    "INSERT INTO citation_entries(id,scope_type,scope_id,citation_no,evidence_id,content_hash,retired,created_at) VALUES(?,'message',?,1,?,?,0,1)"
  ).run(citationId, run.messageId, evidenceId, hash)
  const page = reader().lineage({ ref })
  expect(page.items).toContainEqual(
    expect.objectContaining({
      to: { type: 'citation', vaultId, citationEntryId: citationId, scopeType: 'message', scopeId: run.messageId },
      relation: 'contains',
      reasonCode: 'REGISTRATION_NOT_ACTUAL_CITATION_PROOF'
    })
  )
  expect(page.items.some((entry) => entry.relation === 'cited_by')).toBe(false)
  db.prepare('UPDATE conversations SET incognito=1 WHERE id=?').run(run.conversationId)
  const hidden = reader().lineage({ ref })
  expect(hidden.coverage.reasonCodes).toContain('RELATED_RECORDS_NOT_DISCLOSED')
  expect(hidden.total.state).toBe('unknown')
  expect(JSON.stringify(hidden)).not.toMatch(
    new RegExp(`${citationId}|${evidenceId}|${run.runId}|${run.messageId}|SECRET_QUERY|SECRET_ANSWER`)
  )
})

it('does not disclose another actor private drafts or their number', () => {
  const before = reader().lineage({ ref }),
    otherDraftId = uuidv7()
  db.prepare(
    "INSERT INTO representation_drafts(id,payload_scope_key,base_revision_id,base_content_hash,edit_sequence,author,state,availability,created_at,updated_at) VALUES(?,?,?,?,1,'another-human','draft','available',1,1)"
  ).run(otherDraftId, payloadScopeKey(selected.bundle.scope!), selected.bundle.revision.id, payloadHash(text))
  expect(reader().lineage({ ref })).toEqual(before)
  expect(JSON.stringify(reader().history({ ref }))).not.toContain(otherDraftId)
})

it('projects an actual saved private constraint and rebase journal without treating a mapped decision as publication', () => {
  const drafts = new RepresentationDrafts(db, vaultId, actor),
    native = selected.bundle.sourceIR.nodes[0].nativeRefs[0],
    saved = drafts.save({
      ref,
      baseRevisionId: selected.bundle.revision.id,
      expectedEditSequence: 0,
      patches: [
        {
          type: 'aux_edit',
          operationId: uuidv7(),
          baseRevisionId: selected.bundle.revision.id,
          anchor: native,
          beforeHash: payloadHash(text),
          unitRef: native,
          field: 'label',
          value: 'SECRET_AUXILIARY_BODY',
          origin: 'human',
          reason: 'SECRET_USER_REASON'
        }
      ]
    }),
    target = reparse(),
    plan = new RepresentationOverrides(db, vaultId, actor).prepare({
      ref,
      candidateRevisionId: target.revision.id,
      sourceDraft: { draftId: saved.draftId, expectedEditSequence: saved.editSequence }
    }),
    decision = db.prepare('SELECT id FROM override_rebase_decisions WHERE original_constraint_id=?').get(saved.constraintIds[0]) as {
      id: string
    },
    before = db.prepare('SELECT total_changes() n').get(),
    page = reader().lineage({ ref }),
    history = reader().history({ ref })
  expect(plan.state).toBe('mapped')
  expect(page.items).toContainEqual(
    expect.objectContaining({
      from: { type: 'draft', ref, revisionId: selected.bundle.revision.id, draftId: saved.draftId },
      to: { type: 'constraint', ref, revisionId: selected.bundle.revision.id, constraintId: saved.constraintIds[0] },
      relation: 'contains'
    })
  )
  expect(page.items).toContainEqual(
    expect.objectContaining({
      from: { type: 'constraint', ref, revisionId: selected.bundle.revision.id, constraintId: saved.constraintIds[0] },
      to: { type: 'unit', span: native },
      relation: 'bound_to',
      reasonCode: 'SAVED_INTENT_NOT_PUBLICATION'
    })
  )
  expect(page.items).toContainEqual(
    expect.objectContaining({
      from: { type: 'revision', ref, revisionId: selected.bundle.revision.id },
      to: { type: 'revision', ref, revisionId: target.revision.id },
      relation: 'rebased_to',
      validation: 'suggested',
      reasonCode: 'REBASE_PLAN_IS_NOT_APPLIED_INTENT'
    })
  )
  expect(page.items).toContainEqual(
    expect.objectContaining({
      to: { type: 'revision', ref, revisionId: target.revision.id },
      relation: 'bound_to',
      validation: 'verified',
      reasonCode: 'RECORDED_MAPPING_NOT_PUBLICATION',
      provenance: [{ table: 'override_rebase_decisions', id: decision.id }]
    })
  )
  expect(history.items).toContainEqual(
    expect.objectContaining({
      action: 'rebase',
      auditId: decision.id,
      reason: 'RECORDED_MAPPING_NOT_PUBLICATION',
      provenance: [{ table: 'override_rebase_decisions', id: decision.id }]
    })
  )
  expect(JSON.stringify([page, history])).not.toMatch(/SECRET_AUXILIARY_BODY|SECRET_USER_REASON|秘密正文/)
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
  db.close()
  open()
  expect(reader().lineage({ ref })).toEqual(page)
  expect(reader().history({ ref })).toEqual(history)
})

it('shows a real unactivated ingest candidate manifest as a build without inventing a publication', () => {
  const store = new RepresentationStore({ connection: db, vaultId }),
    original = store.getManifest(selected.manifest.ref),
    candidate = store.createManifest({
      id: { vaultId, id: uuidv7() },
      baseManifest: original.ref,
      roots: [{ root: ref, revision: selected.bundle.revision }],
      projectionEntries: original.projectionEntries.map((id) => ({ vaultId, id })),
      lexicalEntries: original.lexicalEntries.map((id) => ({ vaultId, id })),
      lexicalBinding: original.lexicalBinding,
      vectorBinding: original.vectorBinding,
      embeddingProfileId: original.embeddingProfileId,
      compatibilityEpoch: original.compatibilityEpoch,
      strategyHash: payloadHash('selected-fixture'),
      purpose: 'ingest'
    }),
    active = store.active(),
    before = db.prepare('SELECT total_changes() n').get(),
    page = reader().lineage({ ref }),
    history = reader().history({ ref })
  expect(page.items).toContainEqual(
    expect.objectContaining({
      to: { type: 'manifest', vaultId, manifestId: candidate.ref.id },
      relation: 'contains'
    })
  )
  expect(history.items).toContainEqual(
    expect.objectContaining({
      target: { type: 'manifest', vaultId, manifestId: candidate.ref.id },
      action: 'build',
      auditId: null,
      reason: 'INGEST_MANIFEST_RECORDED'
    })
  )
  expect(
    page.items.some(
      (edge) => edge.from.type === 'manifest' && edge.from.manifestId === candidate.ref.id && edge.relation === 'published_as'
    )
  ).toBe(false)
  expect(store.active()).toEqual(active)
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
})

it('hides an unpublished human version and correction candidate without a proven current-actor owner', () => {
  const before = reader().lineage({ ref }),
    privateRevision = reparse('human', 'other-actor'),
    store = new RepresentationStore({ connection: db, vaultId }),
    original = store.getManifest(selected.manifest.ref),
    candidate = store.createManifest({
      id: { vaultId, id: uuidv7() },
      baseManifest: original.ref,
      roots: [{ root: ref, revision: selected.bundle.revision }],
      projectionEntries: [],
      lexicalEntries: original.lexicalEntries.map((id) => ({ vaultId, id })),
      lexicalBinding: original.lexicalBinding,
      vectorBinding: original.vectorBinding,
      embeddingProfileId: null,
      compatibilityEpoch: null,
      strategyHash: payloadHash('selected-fixture'),
      purpose: 'health_correction'
    }),
    page = reader().lineage({ ref })
  expect(page.items).toEqual(before.items)
  expect(page.coverage.reasonCodes).toContain('RELATED_RECORDS_NOT_DISCLOSED')
  expect(page.total.state).toBe('unknown')
  expect(JSON.stringify([page, reader().history({ ref })])).not.toMatch(new RegExp(`${privateRevision.revision.id}|${candidate.ref.id}`))
  expect(reader().lineage({ ref, revisionId: privateRevision.revision.id })).toMatchObject({
    subject: { visibility: 'restricted' },
    items: [],
    nextCursor: null,
    total: { state: 'unknown' }
  })
})

it('continues the readable child branch when its private parent relationship must be hidden', () => {
  const hidden = reparse('human', 'other-actor'),
    child = reparse('machine', 'machine', hidden.revision),
    page = reader().lineage({ ref, revisionId: child.revision.id })
  expect(page.items).toContainEqual(
    expect.objectContaining({
      from: { type: 'revision', ref, revisionId: child.revision.id },
      to: { type: 'unit', span: child.sourceIR.nodes[0].nativeRefs[0] },
      relation: 'contains'
    })
  )
  expect(JSON.stringify(page)).not.toContain(hidden.revision.id)
  expect(page.coverage.reasonCodes).toContain('RELATED_RECORDS_NOT_DISCLOSED')
})

it.each(['missing_unit', 'native_mismatch', 'invalid_range'] as const)(
  'does not promote a schema-valid legacy %s endpoint into an actual native relationship',
  (mode) => {
    const target = reparse(),
      native = selected.bundle.sourceIR.nodes[0].nativeRefs[0],
      goodId = uuidv7(),
      badId = uuidv7(),
      bad = structuredClone(native)
    if (mode === 'missing_unit') bad.unitId = uuidv7()
    if (mode === 'native_mismatch' && bad.location.kind === 'native') bad.location.recordId = 'absent-native-record'
    if (mode === 'invalid_range') bad.textRange = { start: 0, end: 2, rangeHash: payloadHash('incorrect-range') }
    const insert = db.prepare(
      "INSERT INTO knowledge_lineage(id,from_ref,to_ref,relation,revision_id,basis,validation,created_at) VALUES(?,?,?,'derived_from',?,'parser','verified',1)"
    )
    insert.run(goodId, JSON.stringify(native), JSON.stringify(target.sourceIR.nodes[0].nativeRefs[0]), target.revision.id)
    insert.run(badId, JSON.stringify(bad), JSON.stringify(target.sourceIR.nodes[0].nativeRefs[0]), target.revision.id)
    const before = db.prepare('SELECT total_changes() n').get(),
      page = reader().lineage({ ref })
    expect(page.items).toContainEqual(
      expect.objectContaining({
        id: `explicit:${goodId}`,
        from: { type: 'unit', span: native },
        provenance: [{ table: 'knowledge_lineage', id: goodId }]
      })
    )
    expect(JSON.stringify(page)).not.toContain(badId)
    expect(page.coverage.reasonCodes).toContain('LEGACY_LINEAGE_NOT_COLLECTED')
    expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
  }
)

it('keeps continuation bound to the exact reader, operation, snapshot and live connection', () => {
  for (let index = 0; index < 18; index++) reparse()
  const first = reader().lineage({ ref }),
    cursor = first.nextCursor!
  expect(first.items).toHaveLength(50)
  expect(cursor).toBeTypeOf('string')
  const second = reader().lineage({ ref, cursor }),
    firstIds = new Set(first.items.map((edge) => edge.id))
  expect(second.items.length).toBeGreaterThan(0)
  expect(second.items.every((edge) => !firstIds.has(edge.id))).toBe(true)
  expect(() => reader().history({ ref, cursor })).toThrow('STALE_INPUT')
  expect(() => new GovernanceReader(db, vaultId, 'other-actor').lineage({ ref, cursor })).toThrow('STALE_INPUT')
  db.close()
  open()
  expect(() => reader().lineage({ ref, cursor })).toThrow('STALE_INPUT')
  const fresh = reader().lineage({ ref })
  reparse()
  expect(() => reader().lineage({ ref, cursor: fresh.nextCursor! })).toThrow('STALE_INPUT')
})

it('reads the same facts on an attested readonly connection without cleanup or audit writes', () => {
  const before = reader().history({ ref })
  db.close()
  db = openKnowledgeConnection(join(fixture.directory, 'vault', 'jiwei.db'), { readonly: true })
  fixture.connection = db
  expect(db.readonly).toBe(true)
  expect(reader().history({ ref })).toEqual(before)
  expect(db.prepare('SELECT total_changes() n').get()).toEqual({ n: 0 })
})

it('uses actual revision, unit, manifest and ordinary publication records, with no body/title or synthetic audit', () => {
  const before = db.prepare('SELECT total_changes() n').get(),
    lineage = reader().lineage({ ref }),
    history = reader().history({ ref })
  expect(LineagePageSchema.parse(lineage)).toEqual(lineage)
  expect(HistoryPageSchema.parse(history)).toEqual(history)
  expect(lineage.items).toContainEqual(
    expect.objectContaining({
      from: { type: 'source', ref },
      to: { type: 'revision', ref, revisionId: selected.bundle.revision.id },
      relation: 'derived_from',
      provenance: [{ table: 'representation_revisions', id: selected.bundle.revision.id }]
    })
  )
  expect(lineage.items.some((entry) => entry.to.type === 'unit')).toBe(true)
  expect(lineage.items.some((entry) => entry.to.type === 'manifest' && entry.to.manifestId === selected.manifest.ref.id)).toBe(true)
  const publication = db.prepare('SELECT id FROM index_publications').get() as { id: string }
  expect(history.items).toContainEqual(
    expect.objectContaining({
      action: 'publication',
      auditId: publication.id,
      target: { type: 'publication', vaultId, publicationId: publication.id }
    })
  )
  expect(history.items.find((entry) => entry.target.type === 'revision')?.auditId).toBeNull()
  expect(lineage.coverage.state).toBe('partial')
  expect(history.coverage.reasonCodes).toContain('CONTROLLED_PUBLICATION_HISTORY_NOT_COLLECTED')
  expect(lineage.total.state).toBe('unknown')
  expect(JSON.stringify([lineage, history])).not.toMatch(/秘密正文|SECRET_TITLE|unchanged original/)
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
})

it('retains exact version and publication audit after actual job_steps cleanup and database reopen', () => {
  db.prepare(
    "INSERT INTO job_steps(job_id,step_key,source_id,output,created_at) VALUES('cleanable-job','stage',?,'SECRET_STAGE_BODY',1)"
  ).run(ref.entityId)
  const before = { lineage: reader().lineage({ ref }), history: reader().history({ ref }) }
  expect(db.prepare('SELECT count(*) n FROM job_steps').get()).toEqual({ n: 1 })
  db.prepare('DELETE FROM job_steps').run()
  db.close()
  open()
  expect(reader().lineage({ ref })).toEqual(before.lineage)
  expect(reader().history({ ref })).toEqual(before.history)
  expect(db.prepare('SELECT count(*) n FROM index_publications').get()).toEqual({ n: 1 })
})

it('shows real parent revision links and a missing explicitly selected revision without choosing the latest', () => {
  const next = representationBundle(db, vaultId, { root: ref, nativeId: 'segment' })
  next.parentRevision = selected.bundle.revision
  next.scope = selected.bundle.scope
  next.origin = 'human'
  next.author = actor
  next.reasonCode = 'HUMAN_CORRECTION'
  next.sourceIR.nodes[0].nativeRefs[0].view = 'corrected'
  next.sourceIR.nodes[0].nativeRefs[0].location = {
    kind: 'native',
    recordId: 'segment',
    precision: 'unit',
    revisionId: next.revision.id,
    validationStatus: 'verified'
  }
  next.nativeMappings[0].type = 'segment'
  next.units[0].stableOwner = { type: 'segment', id: 'segment' }
  new RepresentationStore({ connection: db, vaultId }).writeRevision(next)
  const lineage = reader().lineage({ ref, revisionId: next.revision.id })
  expect(lineage.items).toContainEqual(
    expect.objectContaining({
      from: { type: 'revision', ref, revisionId: selected.bundle.revision.id },
      to: { type: 'revision', ref, revisionId: next.revision.id },
      relation: 'corrected_from'
    })
  )
  const absent = uuidv7(),
    missing = reader().history({ ref, revisionId: absent })
  expect(missing).toMatchObject({
    subject: { target: { type: 'revision', ref, revisionId: absent }, visibility: 'broken' },
    items: [],
    total: { state: 'unknown', value: null }
  })
  expect(JSON.stringify(missing)).not.toContain(next.revision.id)
})

it('collapses a body-revoked root into one metadata-qualified subject tombstone without version/count leakage', () => {
  db.prepare('UPDATE sources SET ai_excluded=1 WHERE id=?').run(ref.entityId)
  const before = db.prepare('SELECT total_changes() n').get()
  for (const page of [reader().lineage({ ref }), reader().history({ ref })]) {
    expect(page).toMatchObject({
      subject: { target: { type: 'source', ref }, visibility: 'restricted' },
      coverage: { state: 'restricted' },
      items: [],
      nextCursor: null,
      total: { state: 'unknown', value: null }
    })
    expect(JSON.stringify(page)).not.toMatch(new RegExp(`${selected.bundle.revision.id}|${selected.manifest.ref.id}|SECRET_TITLE|秘密正文`))
  }
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
})

it.each(['private', 'deleted', 'missing'] as const)(
  'does not distinguish %s roots through metadata, count or related-record identities',
  (mode) => {
    if (mode === 'private') db.prepare("UPDATE sources SET space='attachment' WHERE id=?").run(ref.entityId)
    if (mode === 'deleted') db.prepare('UPDATE sources SET deleted_at=1 WHERE id=?').run(ref.entityId)
    const target = mode === 'missing' ? { ...ref, entityId: 'absent' } : ref
    expect(() => reader().lineage({ ref: target })).toThrow('RESTRICTED')
    expect(() => reader().history({ ref: target })).toThrow('RESTRICTED')
  }
)
