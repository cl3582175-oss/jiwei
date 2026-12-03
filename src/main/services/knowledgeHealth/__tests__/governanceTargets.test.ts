import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { v7 as uuidv7 } from 'uuid'
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { registerPayloadFunctions, payloadHash } from '../../../db/derivedPayloads'
import { publishSelectedCorpus } from '../../ai/__tests__/selectedRetrievalFixture'
import { createRequestReadSession } from '../../ai/requestReadSession'
import { createMessageCitationLedger } from '../../ai/evidenceLedger'
import { createModelEvidenceCapture } from '../../ai/evidenceCapture'
import { createContextPlanner } from '../../ai/contextPlan'
import { controlledContextProfile } from '../../ai/__tests__/contextBudgetFixture'
import { aggregateEvidence } from '../../ai/structuredRead'
import { chatStorage } from '../../ai/chatStorage'
import { RepresentationStore } from '../../ai/representationStore'
import { GovernanceReader } from '../governance'
import { GovernanceTargetReader } from '../governanceTargets'
import { beginChatTrace } from '../traces'
import { GovernanceDetailSchema } from '@shared/knowledgeGovernance'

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
    getLocale: () => 'en',
    isPackaged: false,
    on() {},
    once() {}
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
const vaultId = 'governance-target-vault',
  actor = 'current-human',
  ref = { vaultId, entityType: 'source' as const, entityId: 'source' }
let db: Database.Database, selected: ReturnType<typeof publishSelectedCorpus>
const stops: (() => void)[] = []
const values = (items = [10, 20, 30]) =>
  items.map((value, index) => ({
    nativeId: `value-${index}`,
    text: String(value),
    nodeKind: 'field' as const,
    kind: 'record' as const,
    field: { path: ['values', index], value },
    location: {
      kind: 'field' as const,
      fieldPath: ['values', index],
      start: 0,
      end: String(value).length,
      precision: 'exact' as const,
      validationStatus: 'verified' as const
    }
  }))
beforeEach(() => {
  fixture.directory = mkdtempSync(join(tmpdir(), 'jiwei-governance-target-'))
  mkdirSync(join(fixture.directory, 'vault'))
  writeFileSync(
    join(fixture.directory, 'jiwei-config.json'),
    JSON.stringify({ dataDir: join(fixture.directory, 'vault'), vaults: [{ id: vaultId, path: join(fixture.directory, 'vault') }] })
  )
  db = openKnowledgeConnection(join(fixture.directory, 'vault', 'jiwei.db'))
  fixture.connection = db
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
  db.prepare(
    "INSERT INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES('source','SECRET_TITLE','file','library',1,1,1)"
  ).run()
  selected = publishSelectedCorpus(db, vaultId, [{ root: ref, units: values() }])
})
afterEach(() => {
  vi.useRealTimers()
  stops.splice(0).forEach((stop) => stop())
  chatStorage(db).close()
  if (db.open) db.close()
  fixture.connection = null
  rmSync(fixture.directory, { recursive: true, force: true })
})
const owner = (connection = db) => new GovernanceTargetReader({ connection, vaultId }, actor)
const manifestInput = (manifestId = selected.manifest.ref.id) => ({ ref, target: { type: 'manifest' as const, vaultId, manifestId } })

// Genuine owned local snapshots, retained bundle and accepted transport fixture.
// This proves lineage/retention mechanics, never provider or answer quality.
async function retainedBundle(formal = true) {
  db.exec(`INSERT INTO conversations(id,created_at,updated_at) VALUES('chat',1,1);
    INSERT INTO messages(id,conversation_id,role,content,status,created_at,updated_at) VALUES('question','chat','user','Sum?','done',1,1);
    INSERT INTO messages(id,conversation_id,role,content,context,status,created_at,updated_at) VALUES('answer','chat','assistant','','{"userMessageId":"question"}','streaming',2,2)`)
  stops.push(chatStorage(db).beginOutput('answer', new AbortController()))
  const reader = createRequestReadSession(
      { connection: db, vaultId },
      {
        requestedHardScope: [ref],
        currentSupplements: [],
        conversationId: 'chat',
        purpose: 'semantic_judgment',
        sink: { type: 'local' },
        queryEmbeddingSink: null,
        constraints: []
      }
    ),
    ledger = createMessageCitationLedger('answer', reader)
  try {
    ledger.registerAggregate(aggregateEvidence(reader, ref, { kind: 'field', path: ['values'] }, { operation: 'sum' }))
    const evidence = ledger.evidence(),
      messages = [{ role: 'user' as const, content: ledger.text(1) }],
      record = createContextPlanner(controlledContextProfile()).prepare({
        system: 'Controlled bundle lineage',
        messages,
        evidence,
        manifestId: reader.durable!.context.manifestId,
        built: { maxOutputTokens: 1024 }
      }),
      capture = createModelEvidenceCapture({
        prepared: () => ({ record, evidence, citationScopeId: 'answer' }),
        guard: reader.assertCurrent,
        onAttempt: ledger.observe
      })
    await capture.wrap(async () => new Response('', { status: 200 }), 'openai')('https://example.org/controlled-transport', {
      method: 'POST',
      body: JSON.stringify({ messages })
    })
    const citations = ledger.retain(ledger.citations('The native sum is 60.[1]', () => true))
    let runId: string | null = null
    if (formal) {
      const trace = beginChatTrace(reader, 'answer', payloadHash('controlled-config'), () => [ref])
      trace.context(record)
      capture.snapshot().forEach(trace.model)
      const result = trace.finish('done', [1])
      runId = result.runId
      expect(result.evidenceAssociations).toMatchObject({ state: 'retained', sendMembers: 1, answerLinks: 1 })
    }
    chatStorage(db).finishOutput('answer', {
      content: 'The native sum is 60.[1]',
      citations: JSON.stringify(citations),
      status: 'done',
      updatedAt: 3
    })
    const entry = db.prepare("SELECT id FROM citation_entries WHERE scope_type='message' AND scope_id='answer'").get() as { id: string }
    return {
      target: { type: 'citation' as const, vaultId, citationEntryId: entry.id, scopeType: 'message' as const, scopeId: 'answer' },
      runId
    }
  } finally {
    ledger.close()
    reader.release()
  }
}

it('includes the real retained bundle registration, formal native locations and answer-run link without returning bodies', async () => {
  const citation = await retainedBundle(),
    before = db.prepare('SELECT total_changes() n').get(),
    page = new GovernanceReader(db, vaultId, actor).lineage({ ref })
  expect(page.items).toContainEqual(
    expect.objectContaining({ relation: 'contains', to: citation.target, reasonCode: 'REGISTRATION_NOT_ACTUAL_CITATION_PROOF' })
  )
  expect(
    page.items.filter((item) => item.relation === 'cited_by' && item.from.type === 'unit' && item.to.type === 'citation')
  ).toHaveLength(3)
  expect(page.items).toContainEqual(
    expect.objectContaining({ relation: 'cited_by', from: { type: 'run', vaultId, runId: citation.runId }, to: citation.target })
  )
  expect(JSON.stringify(page)).not.toMatch(/SECRET_TITLE|The native sum is/)
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
})
it('reads the exact superseded manifest while identifying the separate current pointer and never substitutes its members', () => {
  const original = selected.manifest,
    current = publishSelectedCorpus(db, vaultId, [{ root: ref, units: values([40, 50, 60]) }]).manifest,
    before = db.prepare('SELECT total_changes() n').get(),
    detail = owner().detail(manifestInput(original.ref.id))
  expect(detail).toMatchObject({
    state: 'available',
    detail: {
      type: 'manifest',
      state: 'superseded',
      memberHash: original.memberHash,
      active: { target: { type: 'manifest', vaultId, manifestId: current.ref.id } }
    },
    items: [{ type: 'member', target: { type: 'revision', ref, revisionId: original.roots[0].revisionId } }]
  })
  expect(JSON.stringify(detail)).not.toMatch(/SECRET_TITLE|The native sum/)
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
})
it('reads actual publication identities and leaves an unretained historical sequence unknown', () => {
  const prior = db.prepare('SELECT id FROM index_publications').get() as { id: string }
  publishSelectedCorpus(db, vaultId, [{ root: ref, units: values([40, 50, 60]) }])
  const detail = owner().detail({ ref, target: { type: 'publication', vaultId, publicationId: prior.id } })
  expect(detail).toMatchObject({
    state: 'available',
    detail: {
      type: 'publication',
      action: 'publish',
      from: null,
      to: { type: 'manifest', vaultId, manifestId: selected.manifest.ref.id },
      sequence: { state: 'unknown', value: null },
      gate: null
    }
  })
  expect(detail.items).toEqual([])
})
it('pages exact manifest members and invalidates a continuation when the serving pointer changes', () => {
  db.prepare(
    "INSERT INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES('another','OTHER_SECRET','file','library',1,1,1)"
  ).run()
  const other = { ...ref, entityId: 'another' },
    corpus = publishSelectedCorpus(db, vaultId, [
      { root: ref, units: values() },
      { root: other, units: values() }
    ]),
    input = { ...manifestInput(corpus.manifest.ref.id), pageSize: 1 },
    first = owner().detail(input)
  expect(first).toMatchObject({ state: 'available', total: { state: 'known', value: 2 } })
  expect(first.items).toHaveLength(1)
  const next = owner().detail({ ...input, cursor: first.nextCursor! })
  expect(next.items).toHaveLength(1)
  expect(next.items).not.toEqual(first.items)
  expect(next.nextCursor).toBeNull()
  publishSelectedCorpus(db, vaultId, [{ root: ref, units: values([40, 50, 60]) }])
  expect(() => owner().detail({ ...input, cursor: first.nextCursor! })).toThrow()
})
it('preserves a missing exact target as a broken subject instead of returning the current manifest', () => {
  const target = { type: 'manifest' as const, vaultId, manifestId: uuidv7() },
    detail = owner().detail({ ref, target })
  expect(detail).toMatchObject({ state: 'broken', subject: { target }, detail: null, items: [], total: { state: 'unknown', value: null } })
  expect(JSON.stringify(detail)).not.toContain(selected.manifest.ref.id)
})
it('returns independently retained bundle locations after diagnostics expire and on a readonly reopen', async () => {
  const citation = await retainedBundle()
  const retention = JSON.parse(
    (db.prepare('SELECT retention FROM rag_runs WHERE id=?').get(citation.runId) as { retention: string }).retention
  )
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(retention.expiresAt + 1)
  const readonly = openKnowledgeConnection(join(fixture.directory, 'vault', 'jiwei.db'), { readonly: true })
  try {
    const before = readonly.prepare('SELECT total_changes() n').get(),
      detail = owner(readonly).detail({ ref, target: citation.target, pageSize: 2 })
    expect(owner(readonly).detail(manifestInput()).state).toBe('available')
    expect(GovernanceDetailSchema.parse(detail)).toMatchObject({
      state: 'available',
      detail: { type: 'citation', scopeId: 'answer', sendCertification: 'formal_send_members', evidenceRef: { type: 'bundle' } },
      total: { state: 'unknown', value: null }
    })
    expect(detail.items).toHaveLength(2)
    expect(detail.items.every((item) => item.type === 'location' && item.target?.type === 'unit')).toBe(true)
    expect(detail.nextCursor).toBeTypeOf('string')
    const next = owner(readonly).detail({ ref, target: citation.target, pageSize: 2, cursor: detail.nextCursor! })
    expect(next.items).toHaveLength(1)
    expect(next.nextCursor).toBeNull()
    expect(readonly.prepare('SELECT total_changes() n').get()).toEqual(before)
  } finally {
    chatStorage(readonly).close()
    readonly.close()
  }
})
it('keeps message-receipt-only bundle registration distinct from formal final citation use', async () => {
  const citation = await retainedBundle(false),
    detail = owner().detail({ ref, target: citation.target }),
    page = new GovernanceReader(db, vaultId, actor).lineage({ ref })
  expect(detail).toMatchObject({ state: 'available', detail: { sendCertification: 'message_receipt_only' } })
  expect(page.items).toContainEqual(expect.objectContaining({ relation: 'contains', to: citation.target }))
  expect(page.items.some((item) => item.relation === 'cited_by')).toBe(false)
})
it('does not substitute a current source version when one sealed historical bundle member becomes unavailable', async () => {
  const citation = await retainedBundle(),
    member = db.prepare('SELECT evidence_id FROM evidence_bundle_members ORDER BY ordinal LIMIT 1').get() as { evidence_id: string }
  db.prepare('UPDATE evidence_snapshots SET body_payload_id=NULL WHERE id=?').run(member.evidence_id)
  expect(owner().detail({ ref, target: citation.target })).toMatchObject({
    state: 'broken',
    detail: null,
    items: [],
    total: { state: 'unknown', value: null }
  })
  expect(new GovernanceReader(db, vaultId, actor).lineage({ ref }).items.some((item) => item.to.type === 'citation')).toBe(false)
})
it('does not expose citation detail when its real message owner becomes private', async () => {
  const citation = await retainedBundle()
  db.prepare("UPDATE conversations SET incognito=1 WHERE id='chat'").run()
  const result = owner().detail({ ref, target: citation.target })
  expect(result).toMatchObject({ state: 'restricted', detail: null, items: [], total: { state: 'unknown', value: null } })
  expect(JSON.stringify(result)).not.toContain(selected.manifest.roots[0].revisionId)
})
it('requires the actual source and scope binding and rejects cross-vault output pointers', async () => {
  const citation = await retainedBundle()
  db.prepare(
    "INSERT INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES('unrelated','UNRELATED_SECRET','file','library',1,1,1)"
  ).run()
  expect(owner().detail({ ref: { ...ref, entityId: 'unrelated' }, target: citation.target })).toMatchObject({
    state: 'restricted',
    detail: null,
    items: []
  })
  expect(owner().detail({ ref, target: { ...citation.target, scopeId: 'different-message' } })).toMatchObject({
    state: 'broken',
    detail: null,
    items: []
  })
  const detail = owner().detail(manifestInput())
  if (detail.state !== 'available' || detail.detail.type !== 'manifest') throw new Error('Expected exact manifest fixture')
  const invalid = {
    ...detail,
    detail: {
      ...detail.detail,
      active: { target: { type: 'manifest', vaultId: 'other', manifestId: selected.manifest.ref.id }, sequence: 1 }
    }
  }
  expect(GovernanceDetailSchema.safeParse(invalid).success).toBe(false)
})
it('returns one restricted tombstone without member IDs, counts or locator bytes after revocation', async () => {
  const citation = await retainedBundle(),
    input = manifestInput()
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
  for (const target of [input.target, citation.target]) {
    const detail = owner().detail({ ref, target })
    expect(detail).toMatchObject({
      state: 'restricted',
      detail: null,
      items: [],
      nextCursor: null,
      total: { state: 'unknown', value: null },
      provenance: []
    })
    expect(JSON.stringify(detail)).not.toContain(selected.manifest.roots[0].revisionId)
    expect(JSON.stringify(detail)).not.toContain('fieldPath')
  }
})
it('does not create an artifact owner, scope route or evidence target from a source grant and a caller ID', () => {
  const result = owner().detail({
    ref,
    target: { type: 'citation', vaultId, citationEntryId: uuidv7(), scopeType: 'artifact', scopeId: 'unproven-artifact' }
  })
  expect(result).toMatchObject({
    state: 'not_collected',
    detail: null,
    items: [],
    total: { state: 'unknown', value: null },
    subject: { reasonCode: 'ARTIFACT_CITATION_OWNER_NOT_COLLECTED' }
  })
})
it('rejects other-vault targets before reading either namespace and does not open another vault', () => {
  expect(() => owner().detail({ ...manifestInput(), ref: { ...ref, vaultId: 'other' } })).toThrow('WRONG_VAULT')
  expect(() => owner().detail({ ref, target: { type: 'manifest', vaultId: 'other', manifestId: selected.manifest.ref.id } })).toThrow(
    'WRONG_VAULT'
  )
})
it('does not disclose an unproven unpublished correction manifest and does not infer its owner from source access', () => {
  const value = selected.manifest,
    candidate = new RepresentationStore({ connection: db, vaultId }).createManifest({
      id: { vaultId, id: uuidv7() },
      baseManifest: value.ref,
      roots: value.roots.map((root) => ({ root: ref, revision: { vaultId, id: root.revisionId } })),
      projectionEntries: [],
      lexicalEntries: value.lexicalEntries.map((id) => ({ vaultId, id })),
      lexicalBinding: value.lexicalBinding,
      vectorBinding: value.vectorBinding,
      embeddingProfileId: null,
      compatibilityEpoch: null,
      strategyHash: payloadHash('private'),
      purpose: 'health_correction'
    })
  expect(owner().detail(manifestInput(candidate.ref.id))).toMatchObject({
    state: 'restricted',
    items: [],
    detail: null,
    total: { state: 'unknown', value: null }
  })
})
