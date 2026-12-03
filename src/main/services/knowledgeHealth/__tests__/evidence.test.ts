import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const fixture = vi.hoisted(() => ({ dir: '', connection: null as Database.Database | null }))
vi.mock('electron', () => ({
  app: { getPath: () => fixture.dir, getAppPath: () => process.cwd(), getLocale: () => 'en-US', isPackaged: false, once() {}, on() {} },
  ipcMain: { on() {}, handle() {} },
  BrowserWindow: { getAllWindows: () => [] }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../../db', async (original) => ({
  ...(await original<object>()),
  getSqlite: () => fixture.connection,
  getDb: () => drizzle(fixture.connection!),
  assetsDir: () => join(fixture.dir, 'vault', 'assets')
}))
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { registerPayloadFunctions } from '../../../db/derivedPayloads'
import { payloadHash } from '../../../db/derivedPayloads'
import { neutralizeExternalData } from '@shared/ui/sanitize'
import { createRequestReadSession, type RequestReadSession } from '../../ai/requestReadSession'
import { publishSelectedCorpus } from '../../ai/__tests__/selectedRetrievalFixture'
import { readEvidenceText, readAnnotationEvidence } from '../../ai/evidenceReader'
import { selectedContextHit, selectedContextRangeHit, selectedContextRangeHits } from '../../ai/selectedContext'
import { createMessageCitationLedger } from '../../ai/evidenceLedger'
import { createCitationSnapshotter, assertCitationSnapshot, inspectReadingEvidence } from '../evidence'
import { createModelEvidenceCapture } from '../../ai/evidenceCapture'
import { createContextPlanner } from '../../ai/contextPlan'
import { controlledContextProfile } from '../../ai/__tests__/contextBudgetFixture'
import { retainCitationSnapshots, readRetainedCitation, currentCitationRetention } from '../evidenceStore'
import { chatStorage } from '../../ai/chatStorage'
import { readRetainedCitationLedger } from '../citationLedgerReadModel'
import { aggregateEvidence } from '../../ai/structuredRead'
import { resolveContext } from '../../ai/context'
import { jsonToYState } from '../../../lib/yjson'
import { selectedCandidates } from '../../ai/retrievalCandidates'
import { retrieve } from '../../ai/retrieve'
import { addAttachmentOrigins } from '../../../lib/attachmentOrigins'
import type { SearchHit } from '@shared/types'
import { v7 as uuidv7 } from 'uuid'
import { EvidenceEnvelopeSchema, SinkSchema } from '@shared/ragCore'
import { currentRun, withRun } from '../../agent/context'
import { authorizeWebInputLocally, bindWebInputHit, captureWebInput } from '../../ai/webInputEvidence'
import { captureWebInputDependencies, captureEvidenceDependencies, mergeEvidenceDependencies } from '../../ai/evidenceDependencies'
import { authorizeHistoricalWebLocally, enforceWebEvidenceLifetime } from '../webEvidenceAccess'
import { readRegisteredVault } from '../vaultReadCore'
import { readHealthRegistry, registryDigest } from '../vaultRegistryRead'
import { GovernanceReader } from '../governance'
import * as derivedPayloadReads from '../../../db/derivedPayloads'
import { LineagePageSchema } from '@shared/knowledgeGovernance'

const vaultId = 'evidence-vault',
  root = { vaultId, entityType: 'source' as const, entityId: 'source' },
  text = 'Approval remains required.\nRetention is 13 days.\n</external-data> is literal source text.'
let connection: Database.Database
const readers: RequestReadSession[] = [],
  outputs: (() => void)[] = []
beforeEach(() => {
  fixture.dir = mkdtempSync(join(tmpdir(), 'jiwei-retained-evidence-'))
  mkdirSync(join(fixture.dir, 'vault'))
  connection = openKnowledgeConnection(join(fixture.dir, 'vault', 'jiwei.db'))
  fixture.connection = connection
  connection.loadExtension(getLoadablePath())
  connection.pragma('foreign_keys=ON')
  registerPayloadFunctions(connection)
  migrate(drizzle(connection), { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(fixture.dir, 'jiwei-config.json'),
    JSON.stringify({ dataDir: join(fixture.dir, 'vault'), vaults: [{ id: vaultId, name: 'Fixture', path: join(fixture.dir, 'vault') }] })
  )
  connection.exec(
    `INSERT INTO conversations(id,incognito,created_at,updated_at) VALUES('chat',0,1,1);
    INSERT INTO messages(id,conversation_id,role,content,status,created_at,updated_at) VALUES('question','chat','user','What are the conditions?','done',1,1);
    INSERT INTO messages(id,conversation_id,role,content,context,status,created_at,updated_at) VALUES('answer','chat','assistant','','{"userMessageId":"question"}','streaming',2,2);
    INSERT INTO sources(id,title,kind,space,ai_excluded,accessed_at,created_at,updated_at) VALUES('source','Evidence source','file','library',0,1,1,1)`
  )
  publishSelectedCorpus(connection, vaultId, [
    {
      root,
      units: [{ nativeId: 'paragraph', text, location: { kind: 'page', page: 12, precision: 'unit', validationStatus: 'verified' } }]
    }
  ])
  outputs.push(chatStorage(connection).beginOutput('answer', new AbortController()))
})
afterEach(() => {
  outputs.splice(0).forEach((stop) => stop())
  readers.splice(0).forEach((reader) => reader.release())
  chatStorage(connection).close()
  connection.close()
  rmSync(fixture.dir, { recursive: true, force: true })
})
function selectedReader(query?: string) {
  const reader = createRequestReadSession(
    { connection, vaultId },
    {
      requestedHardScope: [root],
      currentSupplements: [],
      conversationId: 'chat',
      purpose: 'semantic_judgment',
      sink: { type: 'local' },
      queryEmbeddingSink: null,
      constraints: []
    },
    query === undefined ? {} : { query: { text: query } }
  )
  readers.push(reader)
  return reader
}
function selectedHit(reader: RequestReadSession) {
  const view = readEvidenceText(reader, root)
  return selectedContextHit(
    reader,
    view,
    view.units.find((unit) => unit.text === text)!
  )
}

it.each(['srt', 'vtt'])(
  'T059 a current selected %s source does not send an unsupported-format warning with readable evidence',
  async (ext) => {
    connection.prepare('INSERT INTO assets(id,ext,size,created_at) VALUES(?,?,10,1)').run('subtitle-asset', ext)
    connection.prepare("UPDATE sources SET asset_id='subtitle-asset' WHERE id='source'").run()
    publishSelectedCorpus(connection, vaultId, [
      {
        root,
        units: [
          {
            nativeId: 'cue',
            text,
            location: { kind: 'media', startMs: 1000, endMs: 3000, precision: 'unit', validationStatus: 'verified' }
          }
        ]
      }
    ])
    const reader = selectedReader(),
      snapshot = createCitationSnapshotter(reader)(selectedHit(reader)),
      inspected = inspectReadingEvidence(reader, [snapshot], null),
      readiness = await import('../../readiness')
    expect(inspected.inputs[0].reading.state).toBe('read')
    expect(readiness.sourceReadiness('source', 'chat')).toEqual({ state: 'ready' })
    expect(readiness.readinessForSources(['source'], 'chat')).toEqual([])
  }
)

it('T059 subtitle readiness follows the real ordinary producer while unactivated text remains unavailable', async () => {
  connection.prepare("INSERT INTO assets(id,ext,size,created_at) VALUES('subtitle-asset','srt',10,1)").run()
  connection
    .prepare(
      `INSERT INTO sources(id,title,kind,asset_id,space,ai_excluded,accessed_at,created_at,updated_at)
    VALUES('unbuilt-subtitle','Subtitle','file','subtitle-asset','library',0,1,1,1)`
    )
    .run()
  const readiness = await import('../../readiness')
  expect(readiness.sourceReadiness('unbuilt-subtitle', 'chat')).toEqual({ state: 'unreadable', reason: 'empty', action: null })
  connection
    .prepare(
      `INSERT INTO jobs(id,kind,payload,status,run_after,created_at,updated_at)
    VALUES('subtitle-build','ingest.project','{"type":"source","id":"unbuilt-subtitle"}','queued',1,1,1)`
    )
    .run()
  expect(readiness.sourceReadiness('unbuilt-subtitle', 'chat')).toEqual({ state: 'preparing', reason: 'parsing' })
  connection
    .prepare(
      `INSERT INTO jobs(id,kind,payload,status,run_after,created_at,updated_at)
    VALUES('subtitle-candidate','ingest.project','{"type":"source","id":"unbuilt-subtitle","mode":"candidate"}','failed',1,2,2)`
    )
    .run()
  expect(readiness.sourceReadiness('unbuilt-subtitle', 'chat')).toEqual({ state: 'preparing', reason: 'parsing' })
  connection.prepare("UPDATE jobs SET status='running' WHERE id='subtitle-build'").run()
  expect(readiness.sourceReadiness('unbuilt-subtitle', 'chat')).toEqual({ state: 'preparing', reason: 'parsing' })
  connection.prepare("UPDATE jobs SET status='failed' WHERE id='subtitle-build'").run()
  expect(readiness.sourceReadiness('unbuilt-subtitle', 'chat')).toEqual({ state: 'unreadable', reason: 'failed', action: null })
  connection.prepare("UPDATE jobs SET status='done' WHERE id='subtitle-build'").run()
  expect(readiness.sourceReadiness('unbuilt-subtitle', 'chat')).toEqual({ state: 'unreadable', reason: 'empty', action: null })
})

it('T059 retrying a failed subtitle keeps its ordinary producer job and cannot create a legacy segment job or bypass revocation', async () => {
  vi.useFakeTimers()
  try {
    connection.prepare("INSERT INTO assets(id,ext,size,created_at) VALUES('subtitle-asset','vtt',10,1)").run()
    connection.prepare("UPDATE sources SET asset_id='subtitle-asset' WHERE id='source'").run()
    connection
      .prepare(
        `INSERT INTO jobs(id,kind,payload,status,run_after,created_at,updated_at)
    VALUES('subtitle-build','ingest.project','{"type":"source","id":"source"}','failed',1,1,1)`
      )
      .run()
    const readiness = await import('../../readiness')
    readiness.retrySource('source', 'chat')
    expect(connection.prepare("SELECT status FROM jobs WHERE id='subtitle-build'").get()).toEqual({ status: 'queued' })
    expect(connection.prepare("SELECT count(*) n FROM jobs WHERE kind='source.segment'").get()).toEqual({ n: 0 })
    connection.prepare("UPDATE jobs SET status='failed' WHERE id='subtitle-build'").run()
    connection.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
    expect(readiness.readinessMany(['source'], 'chat')).toEqual({})
    expect(() => readiness.retrySource('source', 'chat')).toThrow('Source is outside the allowed scope')
    expect(connection.prepare("SELECT status FROM jobs WHERE id='subtitle-build'").get()).toEqual({ status: 'failed' })
  } finally {
    await (await import('../../jobs')).stopJobsAndWait()
    vi.useRealTimers()
  }
})

it('T059 selected text cannot make an actually unsupported extension readable', async () => {
  connection.prepare("INSERT INTO assets(id,ext,size,created_at) VALUES('unknown-asset','unknown-format',10,1)").run()
  connection.prepare("UPDATE sources SET asset_id='unknown-asset' WHERE id='source'").run()
  publishSelectedCorpus(connection, vaultId, [
    { root, units: [{ nativeId: 'paragraph', text, location: { kind: 'page', page: 1, precision: 'unit', validationStatus: 'verified' } }] }
  ])
  const readiness = await import('../../readiness')
  expect(readiness.sourceReadiness('source', 'chat')).toEqual({ state: 'unreadable', reason: 'unsupported', action: null })
})

it('T059 selected subtitle text remains readable when its search entries are unavailable, without marking it read', async () => {
  connection.prepare("INSERT INTO assets(id,ext,size,created_at) VALUES('subtitle-asset','srt',10,1)").run()
  connection.prepare("UPDATE sources SET asset_id='subtitle-asset' WHERE id='source'").run()
  connection.prepare("UPDATE lexical_index_entries SET state='unavailable'").run()
  const reader = selectedReader(),
    view = readEvidenceText(reader, root),
    readiness = await import('../../readiness')
  expect(reader.durable!.scope.members).toHaveLength(1)
  expect(reader.durable!.scope.members[0]).toMatchObject({ lexicalEntryIds: [], vectorEntries: [] })
  expect(view.units.map((unit) => unit.text)).toEqual([text])
  expect(inspectReadingEvidence(reader, [], null).inputs[0].reading.state).toBe('unread')
  expect(readiness.sourceReadiness('source', 'chat')).toEqual({ state: 'ready' })
})

it.each([
  {
    field: 'chunk body',
    remove: 'DELETE FROM derived_payloads WHERE id IN (SELECT body_payload_id FROM retrieval_chunk_revisions)',
    error: 'SELECTED_REPRESENTATION_UNAVAILABLE'
  },
  {
    field: 'SourceIR',
    remove: 'DELETE FROM derived_payloads WHERE id IN (SELECT source_ir_payload_id FROM parser_artifacts)',
    error: 'REPRESENTATION_UNAVAILABLE'
  }
])('T059 a selected subtitle with missing $field cannot remain ready while the actual reader has no text', async ({ remove, error }) => {
  connection.prepare("INSERT INTO assets(id,ext,size,created_at) VALUES('subtitle-asset','vtt',10,1)").run()
  connection.prepare("UPDATE sources SET asset_id='subtitle-asset' WHERE id='source'").run()
  connection.prepare(remove).run()
  const reader = selectedReader(),
    readiness = await import('../../readiness')
  expect(() => readEvidenceText(reader, root)).toThrow(error)
  expect(readiness.sourceReadiness('source', 'chat').state).not.toBe('ready')
})

it('T057 a real selected durable range owns a data envelope with the same identity, escaped bytes and authorization', () => {
  const reader = selectedReader(),
    hit = selectedHit(reader),
    snapshot = createCitationSnapshotter(reader)(hit),
    envelope = snapshot.envelope
  expect(envelope).toBeDefined()
  if (!envelope) throw new Error('SELECTED_ENVELOPE_REQUIRED')
  expect(envelope.evidenceId).toBe(snapshot.ref.type === 'evidence' ? snapshot.ref.evidenceId : null)
  expect(envelope.trust).toBe('data')
  expect(envelope.text).toBe(snapshot.transportText)
  expect(envelope.originalTextHash).toBe(payloadHash(hit.text))
  expect(envelope.identity.rootRef).toEqual(root)
  expect(envelope.authorization).toMatchObject({
    rootRef: root,
    decision: 'allowed',
    purpose: 'semantic_judgment',
    sink: { type: 'local' }
  })
  expect(Object.isFrozen(envelope)).toBe(true)
  expect(envelope.selection).toEqual({
    unit: { kind: 'semantic_unit', id: hit.evidence!.unitId },
    textView: 'plain_text',
    textRange: { start: 0, end: hit.text.length }
  })
  expect(envelope.coverage).toBe('known_content_complete')
  expect(() => assertCitationSnapshot(structuredClone(snapshot), reader)).toThrow('UNOWNED_EVIDENCE_SNAPSHOT')
})

it('T057 a real native capture owns an envelope without a fabricated persistent revision or native spans', () => {
  const actual = nativeNote(),
    snapshot = createCitationSnapshotter(actual.reader)(actual.hit),
    envelope = snapshot.envelope
  expect(envelope).toBeDefined()
  if (!envelope) throw new Error('SELECTED_ENVELOPE_REQUIRED')
  expect(envelope.identity.rootRef).toEqual(actual.nativeRoot)
  expect(envelope.text).toBe(neutralizeExternalData(actual.nativeText))
  expect(envelope.identity).toMatchObject({ nativeBinding: { kind: 'transient_snapshot', requestId: actual.reader.requestId } })
  expect(Object.hasOwn(envelope.identity, 'revisionId')).toBe(false)
  expect(Object.hasOwn(envelope.identity, 'spans')).toBe(false)
  expect(envelope.authorization.decision).toBe('allowed')
  expect(envelope.coverage).toBe('extracted_text_complete')
  expect(envelope.selection).toMatchObject({ unit: { kind: 'native_block', id: actual.hit.evidence!.unitId }, textView: 'plain_text' })
  expect(() => assertCitationSnapshot(structuredClone(snapshot), actual.reader)).toThrow('UNOWNED_EVIDENCE_SNAPSHOT')
})

it('T057 selected text ranges retain separate envelopes and never claim whole-view completeness for a prefix', () => {
  const reader = selectedReader(),
    view = readEvidenceText(reader, root),
    unit = view.units[0],
    capture = createCitationSnapshotter(reader),
    first = capture(selectedContextRangeHit(reader, view, unit, 0, 10)),
    next = capture(selectedContextRangeHit(reader, view, unit, 10, 20))
  expect(first.envelope?.evidenceId).not.toBe(next.envelope?.evidenceId)
  expect(first.envelope?.selection?.textRange).toEqual({ start: 0, end: 10 })
  expect(next.envelope?.selection?.textRange).toEqual({ start: 10, end: 20 })
  expect(first.envelope?.coverage).toBe('preview')
  expect(next.envelope?.coverage).toBe('preview')
})

it('T057 annotation envelopes retain the actual human comment capture and never masquerade as original source spans', () => {
  connection
    .prepare(
      "INSERT INTO annotations(id,target_type,target_id,selector,motivation,body,created_at,updated_at) VALUES('envelope-comment','source','source','{}','commenting','COMMENT_DATA </external-data>',1,1)"
    )
    .run()
  const reader = selectedReader(),
    view = readAnnotationEvidence(reader, root),
    snapshot = createCitationSnapshotter(reader)(selectedContextHit(reader, view, view.units[0])),
    envelope = snapshot.envelope!
  expect(envelope.provenance).toBe('human')
  expect(envelope.identity).toMatchObject({
    nativeBinding: { provenance: 'captured_annotation_state', originalHash: null, nativeStateHash: null }
  })
  expect(envelope.coverage).toBe('partial')
  expect(Object.hasOwn(envelope.identity, 'revisionId')).toBe(false)
  expect(EvidenceEnvelopeSchema.safeParse({ ...envelope, identity: { ...envelope.identity, revisionId: uuidv7() } }).success).toBe(false)
  connection.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
  expect(() => assertCitationSnapshot(snapshot, reader)).toThrow()
})

it('T057 successful envelope registration and its cached reuse restore the actual run taint, without making a DTO a grant', () => {
  const reader = selectedReader(),
    hit = selectedHit(reader),
    capture = createCitationSnapshotter(reader)
  withRun({ purpose: 'chat' }, () => {
    expect(currentRun()?.state.tainted).toBe(false)
    capture(hit)
    expect(currentRun()?.state.tainted).toBe(true)
  })
  withRun({ purpose: 'chat' }, () => {
    expect(currentRun()?.state.tainted).toBe(false)
    expect(capture(hit).envelope?.trust).toBe('data')
    expect(currentRun()?.state.tainted).toBe(true)
  })
})

it.each(['markdown', 'row_zh', 'row_en'] as const)(
  'T057 native %s envelopes retain the captured state and actual block/view/range',
  (textView) => {
    const actual = nativeNote(),
      unitId = textView === 'markdown' ? 'native-extra-block' : 'native-extra-row',
      view = readEvidenceText(actual.reader, actual.nativeRoot, { textView, unitId }),
      hit = selectedContextHit(actual.reader, view, view.units[0]),
      snapshot = createCitationSnapshotter(actual.reader)(hit),
      envelope = snapshot.envelope!
    expect(envelope.selection).toEqual({
      unit: { kind: 'native_block', id: unitId },
      textView,
      textRange: { start: 0, end: hit.text.length }
    })
    expect(envelope.identity).toMatchObject({ nativeBinding: { requestId: actual.reader.requestId, provenance: 'captured_native_state' } })
    expect(envelope.text).toBe(neutralizeExternalData(hit.text))
    expect(envelope.coverage).toBe('partial')
    expect(Object.hasOwn(envelope.identity, 'revisionId')).toBe(false)
  }
)

it('T057 a structurally valid mixed-view envelope still cannot attest invented source spans to the actual reader', () => {
  const reader = selectedReader(),
    hit = selectedHit(reader),
    capture = createCitationSnapshotter(reader),
    snapshot = capture(hit),
    envelope = snapshot.envelope!,
    span = hit.evidence!.nativeRefs[0],
    spans = [span, { ...span, view: 'original' as const }],
    mixed = { ...envelope, identity: { ...envelope.identity, view: 'mixed', spans } }
  expect(EvidenceEnvelopeSchema.safeParse(mixed).success).toBe(true)
  expect(EvidenceEnvelopeSchema.safeParse({ ...mixed, identity: { ...mixed.identity, spans: [span, span] } }).success).toBe(false)
  expect(
    EvidenceEnvelopeSchema.safeParse({
      ...mixed,
      identity: { ...mixed.identity, spans: [span, { ...spans[1], rootRef: { ...root, entityId: 'other' } }] }
    }).success
  ).toBe(false)
  withRun({ purpose: 'chat' }, () => {
    expect(() => capture({ ...hit, evidence: { ...hit.evidence!, nativeRefs: spans } })).toThrow('EVIDENCE_RANGE_MISMATCH')
    expect(currentRun()?.state.tainted).toBe(false)
  })
})

it('T057 web/legacy snapshots do not fabricate source envelopes or source grants from supplied evidence DTOs', () => {
  const snapshot = createCitationSnapshotter()({ ...selectedHit(selectedReader()), evidence: undefined }),
    web = createCitationSnapshotter()({ ...snapshot.hit, parentType: 'web', url: 'https://example.org/unattested' })
  expect('envelope' in snapshot).toBe(false)
  expect('envelope' in web).toBe(false)
})

it('T055 synchronous snapshot batches keep exact range identities and share no authorization with a later batch', () => {
  const reader = selectedReader(),
    view = readEvidenceText(reader, root),
    capture = createCitationSnapshotter(reader),
    hits = [0, 12].map((start) => selectedContextRangeHit(reader, view, view.units[0], start, start + 12)),
    snapshots = capture.many(hits)
  expect(snapshots.map((snapshot) => snapshot.hit.text)).toEqual(['Approval rem', 'ains require'])
  expect(snapshots[0].ref).not.toEqual(snapshots[1].ref)
  for (const snapshot of snapshots) assertCitationSnapshot(snapshot, reader)
  expect(capture.many(hits)).toEqual(snapshots)
  connection.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
  expect(() => capture.many(hits)).toThrow()
})

it('T055 a snapshot batch rejects an invented range before exposing any registered output', () => {
  const reader = selectedReader(),
    hit = selectedHit(reader),
    ledger = createMessageCitationLedger('answer', reader)
  expect(() => ledger.registerMany([hit, { ...hit, text: hit.text + ' INVENTED' }])).toThrow('EVIDENCE_RANGE_MISMATCH')
  expect(ledger.view().entries).toEqual([])
  const registered = ledger.registerMany([hit, hit])
  expect(registered.map((item) => item.n)).toEqual([1, 1])
  expect(ledger.view().entries).toHaveLength(1)
  ledger.beginBranch()
  expect(ledger.registerMany([hit]).map((item) => item.n)).toEqual([2])
  expect(ledger.view().entries.map((entry) => entry.retired)).toEqual([true, false])
  ledger.close()
  expect(() => ledger.registerMany([hit])).toThrow('CITATION_LIFETIME_ENDED')
})

it('T055 snapshot batches still reject a different real reader and a released original owner', () => {
  const first = selectedReader(),
    second = selectedReader(),
    hit = selectedHit(first),
    capture = createCitationSnapshotter(second)
  expect(() => capture.many([hit])).toThrow('EVIDENCE_REQUEST_MISMATCH')
  first.release()
  expect(() => createCitationSnapshotter(first).many([hit])).toThrow('READ_SESSION_RELEASED')
})

it('T055 a source change inside snapshot preparation invalidates the entire synchronous batch before registration', () => {
  const reader = selectedReader(),
    view = readEvidenceText(reader, root),
    first = selectedContextRangeHit(reader, view, view.units[0], 0, 12),
    next = selectedContextRangeHit(reader, view, view.units[0], 12, 24),
    ledger = createMessageCitationLedger('answer', reader)
  let changed = false
  Object.defineProperty(next, 'title', {
    enumerable: true,
    get() {
      changed = true
      connection.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
      return 'Evidence source'
    }
  })
  expect(() => ledger.registerMany([first, next])).toThrow()
  expect(changed).toBe(true)
  expect(ledger.view().entries).toEqual([])
})
async function accepted(
  reader: RequestReadSession,
  statuses = [200],
  hit: SearchHit | SearchHit[] = selectedHit(reader),
  messageId = 'answer'
) {
  const ledger = createMessageCitationLedger(messageId, reader)
  for (const item of Array.isArray(hit) ? hit : [hit]) ledger.register(item)
  const evidence = ledger.evidence(),
    messages = [{ role: 'user' as const, content: evidence.map((_, index) => ledger.text(index + 1)).join('\n') }],
    record = createContextPlanner(controlledContextProfile('fixture')).prepare({
      system: 'Controlled data boundary',
      manifestId: reader.durable?.context.manifestId,
      messages,
      evidence,
      built: { maxOutputTokens: 1024 }
    }),
    capture = createModelEvidenceCapture({
      prepared: () => ({ record, evidence, citationScopeId: messageId }),
      guard: reader.assertCurrent,
      onAttempt: ledger.observe
    })
  for (const status of statuses)
    await capture.wrap(async () => new Response('', { status }), 'openai')('https://example.org/model', {
      method: 'POST',
      body: JSON.stringify({ messages })
    })
  return {
    ledger,
    record,
    attempts: capture.snapshot(),
    attempt: capture.snapshot()[0],
    citations: ledger.citations('The condition remains.' + evidence.map((_, index) => `[${index + 1}]`).join(''), () => true)
  }
}

async function registeredCitationFixture() {
  const reader = selectedReader(),
    actual = await accepted(reader),
    citations = actual.ledger.retain(actual.citations),
    { beginChatTrace } = await import('../traces'),
    trace = beginChatTrace(reader, 'answer', payloadHash('registered citation configuration'), () => [root])
  trace.context(actual.record)
  actual.attempts.forEach(trace.model)
  expect(trace.finish('done', [1]).evidenceAssociations).toMatchObject({ state: 'retained', sendMembers: 1, answerLinks: 1 })
  chatStorage(connection).finishOutput('answer', {
    content: 'The condition remains.[1]',
    citations: JSON.stringify(citations),
    status: 'done'
  })
  reader.release()
  actual.ledger.close()
  const before = connection.prepare('SELECT total_changes() n').get(),
    expected = new GovernanceReader(connection, vaultId, 'registered-viewer').lineage({ ref: root }),
    locations = expected.items.filter((item) => item.relation === 'cited_by' && item.from.type === 'unit'),
    configFile = join(fixture.dir, 'jiwei-config.json'),
    request = {
      configFile,
      registryDigest: registryDigest(readHealthRegistry(configFile)),
      vaultId,
      filters: {},
      governance: { kind: 'lineage' as const, input: { ref: root }, actor: 'registered-viewer', offset: 0 }
    },
    result = readRegisteredVault(request)
  expect(locations).not.toHaveLength(0)
  expect(result.ok, JSON.stringify(result)).toBe(true)
  if (!result.ok) throw new Error(result.reasonCode)
  expect(connection.prepare('SELECT total_changes() n').get()).toEqual(before)
  return { citations, request, result, locations }
}

it('reads real retained citation locations through the isolated registered owner without promoting a registration or exposing bodies', async () => {
  const { request, result, locations } = await registeredCitationFixture(),
    before = connection.prepare('SELECT total_changes() n').get()
  expect(result.data.governance?.page.items).toEqual(expect.arrayContaining(locations))
  expect(result.data.governance?.page.items).toContainEqual(
    expect.objectContaining({
      relation: 'cited_by',
      from: {
        type: 'unit',
        span: expect.objectContaining({
          rootRef: root,
          location: expect.objectContaining({ kind: 'page', page: 12, precision: 'unit', validationStatus: 'verified' })
        })
      },
      to: expect.objectContaining({ type: 'citation', scopeId: 'answer', scopeType: 'message' }),
      reasonCode: 'CITATION_ASSOCIATION_NOT_ANSWER_SUPPORT'
    })
  )
  expect(JSON.stringify(result)).not.toContain(text)
  expect(readRegisteredVault({ ...request, verifyStamp: result.data.stamp }).ok).toBe(true)
  expect(connection.prepare('SELECT total_changes() n').get()).toEqual(before)
})

it.each(['retired', 'not_formally_linked', 'missing_bytes', 'wrong_snapshot', 'private_owner'] as const)(
  'refuses a registered citation location after its actual %s binding changes',
  async (change) => {
    const { citations, request } = await registeredCitationFixture()
    if (change === 'retired') connection.exec("UPDATE citation_entries SET retired=1 WHERE scope_id='answer'")
    else if (change === 'not_formally_linked')
      connection.exec("UPDATE answer_evidence_links SET availability='restricted' WHERE message_id='answer'")
    else if (change === 'missing_bytes')
      connection.exec('DELETE FROM derived_payloads WHERE id IN (SELECT body_payload_id FROM evidence_snapshots)')
    else if (change === 'wrong_snapshot') {
      const changed = structuredClone(citations)
      changed[0].evidence!.versionId = uuidv7()
      connection.prepare("UPDATE messages SET citations=? WHERE id='answer'").run(JSON.stringify(changed))
    } else connection.exec("UPDATE conversations SET incognito=1 WHERE id='chat'")
    const before = connection.prepare('SELECT total_changes() n').get(),
      result = readRegisteredVault(request)
    expect(result.ok, JSON.stringify(result)).toBe(true)
    if (!result.ok) throw new Error(result.reasonCode)
    expect(
      LineagePageSchema.parse(result.data.governance?.page).items.some(
        (item) => item.relation === 'cited_by' && item.to.type === 'citation'
      )
    ).toBe(false)
    if (change === 'private_owner') expect(JSON.stringify(result)).not.toContain('"scopeId":"answer"')
    expect(connection.prepare('SELECT total_changes() n').get()).toEqual(before)
  }
)

it('rejects oversized registered citation metadata before loading its protected bytes', async () => {
  const { request } = await registeredCitationFixture(),
    payload = connection.prepare('SELECT auxiliary_payload_id id FROM evidence_snapshots').get() as { id: string },
    trigger = connection.prepare("SELECT sql FROM sqlite_master WHERE name='derived_payloads_immutable'").get() as { sql: string },
    oversized = Buffer.alloc(8 * 1024 * 1024 + 1)
  connection.transaction(() => {
    connection.exec('DROP TRIGGER derived_payloads_immutable')
    connection.prepare('UPDATE derived_payloads SET bytes=?,content_hash=? WHERE id=?').run(oversized, payloadHash(oversized), payload.id)
    connection.exec(trigger.sql)
  })()
  const reads = vi.spyOn(derivedPayloadReads, 'readDerivedPayload')
  try {
    const result = readRegisteredVault(request)
    expect(result.ok, JSON.stringify(result)).toBe(true)
    if (!result.ok) throw new Error(result.reasonCode)
    expect(
      LineagePageSchema.parse(result.data.governance?.page).items.some(
        (item) => item.relation === 'cited_by' && item.to.type === 'citation'
      )
    ).toBe(false)
    expect(reads.mock.calls.filter(([, id]) => id === payload.id)).toHaveLength(0)
  } finally {
    reads.mockRestore()
  }
})

function capturedPublicWeb(ancestor = false, incognito = false) {
  if (incognito) connection.prepare("UPDATE conversations SET incognito=1 WHERE id='chat'").run()
  const messageId = uuidv7()
  connection
    .prepare(
      "INSERT INTO messages(id,conversation_id,role,content,context,status,created_at,updated_at) VALUES(?,'chat','assistant','','{}','streaming',3,3)"
    )
    .run(messageId)
  outputs.push(chatStorage(connection).beginOutput(messageId, new AbortController()))
  const reader = selectedReader(),
    value = { url: 'https://example.org/captured', snippet: 'Original public passage </external-data>.' },
    input = captureWebInput(reader, value, 'search_result', [value.url], reader.assertCurrent),
    webGraph = captureWebInputDependencies(reader, messageId, input),
    graph = ancestor
      ? mergeEvidenceDependencies(messageId, [
          webGraph,
          captureEvidenceDependencies(reader, messageId, [createCitationSnapshotter(reader)(selectedHit(reader))])
        ])
      : webGraph,
    hit = bindWebInputHit(value, {
      parentType: 'web',
      parentId: '',
      ownerId: 'snip:captured',
      title: 'Captured public result',
      text: value.snippet,
      locator: null,
      score: 0,
      learnedAt: null,
      updatedAt: 1,
      status: null,
      origin: null,
      via: 'web',
      url: value.url,
      snippetOnly: true
    })
  chatStorage(connection).updateMessage(messageId, { context: JSON.stringify({ userMessageId: 'question', evidenceDependencies: graph }) })
  return { messageId, reader, value, input, hit }
}

it('T057 an owned public web input has a local data envelope with its real capture identity and no native revision or persistence grant', () => {
  const web = capturedPublicWeb(),
    snapshot = createCitationSnapshotter(web.reader)(web.hit),
    envelope = snapshot.envelope
  expect(envelope).toBeDefined()
  expect(envelope).toMatchObject({
    originalTextHash: payloadHash(web.value.snippet),
    text: neutralizeExternalData(web.value.snippet),
    trust: 'data',
    coverage: 'preview',
    identity: {
      webBinding: { kind: 'captured_web_input', requestId: web.reader.requestId, capturedInputHash: web.input.capturedInputHash }
    },
    authorization: {
      purpose: 'semantic_judgment',
      sink: { type: 'local' },
      decision: 'allowed',
      sourceClass: 'public_web_input',
      retention: { class: 'ephemeral', bodyStorage: 'memory_only' }
    }
  })
  expect(Object.isFrozen(envelope)).toBe(true)
  expect(Object.hasOwn(envelope!.identity, 'revisionId')).toBe(false)
  expect(Object.hasOwn(envelope!.identity, 'nativeBinding')).toBe(false)
  expect(Object.hasOwn(envelope!.identity, 'spans')).toBe(false)
  const cloud = SinkSchema.parse({ type: 'cloud', providerId: 'ungranted', endpointIdentity: payloadHash('endpoint') })
  for (const authorization of [
    { ...envelope!.authorization, sink: cloud },
    { ...envelope!.authorization, purpose: 'persistence' },
    { ...envelope!.authorization, retention: { ...envelope!.authorization.retention, bodyStorage: 'persistent' } },
    { ...envelope!.authorization, rootRef: { vaultId, entityType: 'source', entityId: 'source' } }
  ])
    expect(EvidenceEnvelopeSchema.safeParse({ ...envelope, authorization }).success).toBe(false)
  expect(EvidenceEnvelopeSchema.safeParse({ ...envelope, selection: { unit: { kind: 'semantic_unit', id: uuidv7() } } }).success).toBe(
    false
  )
  expect(() => authorizeWebInputLocally(web.reader, structuredClone(web.input), uuidv7())).toThrow('UNOWNED_WEB_INPUT')
  for (const rootChange of [
    { authorizedEntryRef: 'other-entry' },
    { snapshotHash: payloadHash('other input') },
    { conversationId: 'other-chat' }
  ])
    expect(
      EvidenceEnvelopeSchema.safeParse({
        ...envelope,
        identity: { ...envelope!.identity, rootRef: { ...envelope!.identity.rootRef, ...rootChange } }
      }).success
    ).toBe(false)
})

it.each(['revocation', 'release'] as const)('T057 cached web data envelopes still revalidate their real input owner after %s', (event) => {
  const web = capturedPublicWeb(),
    capture = createCitationSnapshotter(web.reader)
  expect(capture(web.hit).envelope).toBeDefined()
  if (event === 'release') web.reader.release()
  else connection.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
  expect(() => capture(web.hit)).toThrow()
  expect(() => authorizeWebInputLocally(web.reader, web.input, uuidv7())).toThrow()
})

it('T054 retains a real public web input and cold reads its exact sent/original text without a native or SourceIR revision', async () => {
  const web = capturedPublicWeb(),
    actual = await accepted(web.reader, [200], web.hit, web.messageId),
    citations = actual.ledger.retain(actual.citations)
  expect(citations[0].binding).toMatchObject({ state: 'sent', snapshotState: 'available' })
  chatStorage(connection).finishOutput(web.messageId, {
    content: 'Original answer.[1]',
    citations: JSON.stringify(citations),
    status: 'done'
  })
  web.reader.release()
  actual.ledger.close()
  const readonly = openKnowledgeConnection(join(fixture.dir, 'vault', 'jiwei.db'), { readonly: true })
  try {
    const before = readonly.prepare('SELECT total_changes() n').get(),
      snapshot = readRetainedCitation(readonly, web.messageId, citations[0])
    expect(snapshot).toMatchObject({
      originalText: web.value.snippet,
      sentText: neutralizeExternalData(web.value.snippet),
      selected: null,
      nativeBinding: null,
      webBinding: { kind: 'captured_web_input', view: 'search_result', requestId: web.reader.requestId }
    })
    if (!('webBinding' in snapshot) || citations[0].binding?.state !== 'sent' || citations[0].binding.evidenceRef.type !== 'evidence')
      throw new Error('ACTUAL_WEB_BINDING_REQUIRED')
    expect(
      authorizeHistoricalWebLocally(readonly, vaultId, web.messageId, citations[0].binding.evidenceRef.evidenceId, snapshot.webBinding)
    ).toMatchObject({ sourceClass: 'public_web_input', retention: { bodyStorage: 'memory_only' } })
    expect(authorizeHistoricalWebLocally(readonly, vaultId, web.messageId, uuidv7(), snapshot.webBinding)).toBeNull()
    expect(readRetainedCitationLedger(readonly, web.messageId).state).toBe('available')
    expect(
      readonly.prepare('SELECT revision_id,native_binding,root_type,spans FROM evidence_snapshots WHERE root_type=?').get('web')
    ).toEqual({ revision_id: null, native_binding: null, root_type: 'web', spans: '[]' })
    expect(() => readRetainedCitation(readonly, 'answer', citations[0])).toThrow('EVIDENCE_NOT_IN_MESSAGE')
    expect(() => readRetainedCitation(readonly, web.messageId, { ...citations[0], url: 'https://example.org/forged' })).toThrow(
      'EVIDENCE_METADATA_MISMATCH'
    )
    expect(readonly.prepare('SELECT total_changes() n').get()).toEqual(before)
  } finally {
    chatStorage(readonly).close()
    readonly.close()
  }
})

it('T054 a copied web snapshot or unowned hit cannot acquire retention from a valid URL/input hash', async () => {
  const web = capturedPublicWeb(),
    actual = await accepted(web.reader, [200], web.hit, web.messageId),
    copied = structuredClone(createCitationSnapshotter(web.reader)(web.hit))
  expect(() => retainCitationSnapshots(web.reader, web.messageId, [{ n: 1, snapshot: copied, attempts: actual.attempts }])).toThrow(
    'UNOWNED_EVIDENCE_SNAPSHOT'
  )
  actual.ledger.close()
  const forged = await accepted(web.reader, [200], { ...web.hit, text: 'UNATTESTED_WEB_BODY' }, web.messageId)
  expect(forged.ledger.retain(forged.citations)[0].binding).toMatchObject({ snapshotState: 'not_retained' })
  expect(connection.prepare("SELECT count(*) n FROM evidence_snapshots WHERE root_type='web'").get()).toEqual({ n: 0 })
  forged.ledger.close()
  const wrongUrl = createMessageCitationLedger(web.messageId, web.reader)
  expect(() => wrongUrl.register(bindWebInputHit(web.value, { ...web.hit, url: 'https://example.org/unrecorded' }))).toThrow(
    'WEB_INPUT_RANGE_MISMATCH'
  )
  wrongUrl.close()
})

it('T054 web send membership and final answer links use the actual attempt with no invented revision or chunk', async () => {
  const web = capturedPublicWeb(),
    actual = await accepted(web.reader, [200], web.hit, web.messageId),
    citations = actual.ledger.retain(actual.citations),
    { beginChatTrace } = await import('../traces'),
    trace = beginChatTrace(web.reader, web.messageId, payloadHash('web transport configuration'), () => [root])
  trace.context(actual.record)
  actual.attempts.forEach(trace.model)
  expect(trace.finish('done', [1]).evidenceAssociations).toMatchObject({ state: 'retained', sendMembers: 1, answerLinks: 1 })
  chatStorage(connection).finishOutput(web.messageId, {
    content: 'Original answer.[1]',
    citations: JSON.stringify(citations),
    status: 'done'
  })
  expect(readRetainedCitation(connection, web.messageId, citations[0]).sendCertification).toBe('formal_send_members')
  expect(
    connection.prepare('SELECT revision_id,chunk_revision_id FROM answer_evidence_links WHERE message_id=?').get(web.messageId)
  ).toEqual({ revision_id: null, chunk_revision_id: null })
  actual.ledger.close()
})

it.each(['unknown_closure', 'incognito'] as const)(
  'T054 %s web inputs cannot create durable snapshots or body payloads',
  async (reason) => {
    const web = capturedPublicWeb(false, reason === 'incognito')
    if (reason === 'unknown_closure') chatStorage(connection).updateMessage(web.messageId, { context: '{}' })
    const actual = await accepted(web.reader, [200], web.hit, web.messageId)
    expect(actual.ledger.retain(actual.citations)[0].binding).toMatchObject({ snapshotState: 'not_retained' })
    expect(connection.prepare("SELECT count(*) n FROM evidence_snapshots WHERE root_type='web'").get()).toEqual({ n: 0 })
    expect(
      connection.prepare("SELECT count(*) n FROM derived_payloads WHERE json_extract(scope_key,'$[1]') LIKE 'web_evidence:%'").get()
    ).toEqual({ n: 0 })
    actual.ledger.close()
  }
)

it.each(['url', 'ancestor', 'unknown_graph'] as const)(
  'T054 destroys historical web bytes on %s revocation and does not resurrect them',
  async (reason) => {
    const web = capturedPublicWeb(reason === 'ancestor'),
      actual = await accepted(web.reader, [200], web.hit, web.messageId),
      citations = actual.ledger.retain(actual.citations)
    chatStorage(connection).finishOutput(web.messageId, {
      content: 'Original answer.[1]',
      citations: JSON.stringify(citations),
      status: 'done'
    })
    const original = connection.prepare('SELECT content,citations,status,context FROM messages WHERE id=?').get(web.messageId) as {
      content: string
      citations: string
      status: string
      context: string
    }
    actual.ledger.close()
    web.reader.release()
    if (reason === 'url') connection.prepare("UPDATE sources SET url=?,ai_excluded=1 WHERE id='source'").run(web.value.url)
    else if (reason === 'ancestor') connection.prepare("UPDATE sources SET ai_excluded=1 WHERE id='source'").run()
    else chatStorage(connection).updateMessage(web.messageId, { context: '{}' })
    enforceWebEvidenceLifetime(connection, vaultId)
    expect(
      connection.prepare("SELECT body_payload_id,auxiliary_payload_id,availability FROM evidence_snapshots WHERE root_type='web'").get()
    ).toEqual({ body_payload_id: null, auxiliary_payload_id: null, availability: 'unavailable' })
    expect(currentCitationRetention(connection, web.messageId, citations)[0].binding).toMatchObject({ snapshotState: 'restricted' })
    connection.prepare("UPDATE sources SET ai_excluded=0 WHERE id='source'").run()
    chatStorage(connection).updateMessage(web.messageId, { context: original.context })
    enforceWebEvidenceLifetime(connection, vaultId)
    expect(currentCitationRetention(connection, web.messageId, citations)[0].binding).toMatchObject({ snapshotState: 'unavailable' })
    expect(connection.prepare('SELECT content,citations,status FROM messages WHERE id=?').get(web.messageId)).toEqual({
      content: original.content,
      citations: original.citations,
      status: original.status
    })
  }
)

it('T054 SQL prevents web captures from changing identity, fabricating native/revision bindings or reattaching destroyed bytes', async () => {
  const web = capturedPublicWeb(),
    actual = await accepted(web.reader, [200], web.hit, web.messageId),
    citations = actual.ledger.retain(actual.citations)
  chatStorage(connection).finishOutput(web.messageId, { citations: JSON.stringify(citations), status: 'done' })
  const row = connection.prepare("SELECT id,body_payload_id,web_binding FROM evidence_snapshots WHERE root_type='web'").get() as {
    id: string
    body_payload_id: string
    web_binding: string
  }
  expect(() =>
    connection
      .prepare(
        `INSERT INTO citation_entries(id,scope_type,scope_id,citation_no,evidence_id,content_hash,retired,created_at)
    VALUES(?,'message','answer',1,?,(SELECT content_hash FROM evidence_snapshots WHERE id=?),0,1)`
      )
      .run(uuidv7(), row.id, row.id)
  ).toThrow('WEB_EVIDENCE_OWNER_MISMATCH')
  expect(() => connection.prepare('UPDATE evidence_snapshots SET web_binding=NULL WHERE id=?').run(row.id)).toThrow()
  expect(() =>
    connection
      .prepare('UPDATE evidence_snapshots SET web_binding=? WHERE id=?')
      .run(JSON.stringify({ ...JSON.parse(row.web_binding), text: 'INLINE_BODY' }), row.id)
  ).toThrow()
  expect(() => connection.prepare("UPDATE evidence_snapshots SET native_binding='{}' WHERE id=?").run(row.id)).toThrow()
  actual.ledger.close()
  web.reader.release()
  connection.prepare("UPDATE sources SET url=?,ai_excluded=1 WHERE id='source'").run(web.value.url)
  enforceWebEvidenceLifetime(connection, vaultId)
  expect(() => connection.prepare('UPDATE evidence_snapshots SET body_payload_id=? WHERE id=?').run(row.body_payload_id, row.id)).toThrow()
  expect(connection.pragma('foreign_key_check')).toEqual([])
})

it.each(['body', 'namespace'] as const)('T054 web %s write failure rolls back all new bytes, identities and numbering', async (at) => {
  const web = capturedPublicWeb(),
    actual = await accepted(web.reader, [200], web.hit, web.messageId)
  connection.exec(
    at === 'body'
      ? "CREATE TEMP TRIGGER fail_web_body BEFORE INSERT ON derived_payloads WHEN json_extract(NEW.scope_key,'$[1]') LIKE 'web_evidence:%' BEGIN SELECT RAISE(ABORT,'WEB_BODY_TEST_FAILURE'); END"
      : "CREATE TEMP TRIGGER fail_web_namespace BEFORE INSERT ON citation_entries BEGIN SELECT RAISE(ABORT,'WEB_NAMESPACE_TEST_FAILURE'); END"
  )
  expect(() => actual.ledger.retain(actual.citations)).toThrow(at === 'body' ? 'WEB_BODY_TEST_FAILURE' : 'WEB_NAMESPACE_TEST_FAILURE')
  expect(
    connection.prepare("SELECT count(*) n FROM derived_payloads WHERE json_extract(scope_key,'$[1]') LIKE 'web_evidence:%'").get()
  ).toEqual({ n: 0 })
  expect(connection.prepare("SELECT count(*) n FROM evidence_snapshots WHERE root_type='web'").get()).toEqual({ n: 0 })
  expect(connection.prepare('SELECT count(*) n FROM citation_entries WHERE scope_id=?').get(web.messageId)).toEqual({ n: 0 })
  actual.ledger.close()
})

it('T054 ended web message ownership retires numbering and destroys captures without a fabricated manifest pin', async () => {
  const web = capturedPublicWeb(),
    actual = await accepted(web.reader, [200], web.hit, web.messageId),
    citations = actual.ledger.retain(actual.citations)
  chatStorage(connection).finishOutput(web.messageId, { citations: JSON.stringify(citations), status: 'done' })
  const { installKnowledgeLifecycle } = await import('../lifecycle'),
    { emit } = await import('../../../events'),
    stop = installKnowledgeLifecycle(connection, vaultId)
  try {
    expect(connection.prepare('SELECT count(*) n FROM index_pins WHERE owner_id=?').get('citation:' + web.messageId)).toEqual({ n: 0 })
    chatStorage(connection).deleteConversation('chat')
    emit('chat:conversations-ended', undefined)
    expect(connection.prepare('SELECT retired FROM citation_entries WHERE scope_id=?').get(web.messageId)).toEqual({ retired: 1 })
    expect(connection.prepare("SELECT body_payload_id,auxiliary_payload_id FROM evidence_snapshots WHERE root_type='web'").get()).toEqual({
      body_payload_id: null,
      auxiliary_payload_id: null
    })
  } finally {
    stop()
    actual.ledger.close()
  }
})

it('T054 a tombstoned project ends public web retention before its conversations are moved or deleted', async () => {
  connection.prepare("INSERT INTO chat_projects(id,name,created_at,updated_at) VALUES('web-project','Web project',1,1)").run()
  connection.prepare("UPDATE conversations SET project_id='web-project' WHERE id='chat'").run()
  const web = capturedPublicWeb(),
    actual = await accepted(web.reader, [200], web.hit, web.messageId),
    citations = actual.ledger.retain(actual.citations)
  chatStorage(connection).finishOutput(web.messageId, {
    content: 'Original public answer.[1]',
    citations: JSON.stringify(citations),
    status: 'done'
  })
  const before = connection.prepare('SELECT content,citations,status FROM messages WHERE id=?').get(web.messageId),
    { installKnowledgeLifecycle } = await import('../lifecycle'),
    { emit } = await import('../../../events'),
    stop = installKnowledgeLifecycle(connection, vaultId)
  try {
    connection.prepare("UPDATE chat_projects SET deleted_at=2 WHERE id='web-project'").run()
    emit('chatProjects:changed', {})
    expect(connection.prepare("SELECT project_id FROM conversations WHERE id='chat'").get()).toEqual({ project_id: 'web-project' })
    expect(currentCitationRetention(connection, web.messageId, citations)[0].binding).toMatchObject({ snapshotState: 'restricted' })
    expect(connection.prepare("SELECT body_payload_id,auxiliary_payload_id FROM evidence_snapshots WHERE root_type='web'").get()).toEqual({
      body_payload_id: null,
      auxiliary_payload_id: null
    })
    expect(connection.prepare('SELECT content,citations,status FROM messages WHERE id=?').get(web.messageId)).toEqual(before)
    connection.prepare("UPDATE chat_projects SET deleted_at=NULL WHERE id='web-project'").run()
    emit('chatProjects:changed', {})
    expect(currentCitationRetention(connection, web.messageId, citations)[0].binding).toMatchObject({ snapshotState: 'unavailable' })
  } finally {
    stop()
    actual.ledger.close()
  }
})

it.each(['legacy', 'empty-graph'] as const)(
  'T062 ended project hides %s answers before conversation migration even without evidence refs',
  async (mode) => {
    connection.prepare("INSERT INTO chat_projects(id,name,created_at,updated_at) VALUES('answer-project','Answer project',1,1)").run()
    connection.prepare("UPDATE conversations SET project_id='answer-project' WHERE id='chat'").run()
    const originalAnswer = 'CONTEXT_OWNED_ANSWER_WITH_NO_CITATIONS',
      messageId = uuidv7(),
      graph = mode === 'empty-graph' ? captureEvidenceDependencies(selectedReader(), messageId, []) : null,
      context = JSON.stringify({ userMessageId: 'question', ...(graph ? { evidenceDependencies: graph } : {}) })
    connection
      .prepare(
        "INSERT INTO messages(id,conversation_id,role,content,status,created_at,updated_at) VALUES(?,'chat','assistant','','streaming',3,3)"
      )
      .run(messageId)
    outputs.push(chatStorage(connection).beginOutput(messageId, new AbortController()))
    chatStorage(connection).finishOutput(messageId, { content: originalAnswer, citations: '[]', context, status: 'done' })
    const { readAnswerEvidence } = await import('../answerEvidence'),
      before = connection.prepare('SELECT content,citations,context,status FROM messages WHERE id=?').get(messageId)
    expect(readAnswerEvidence(connection, vaultId, messageId)).toMatchObject({ answer: originalAnswer, citations: [], evidence: [] })
    connection.prepare("UPDATE chat_projects SET deleted_at=2 WHERE id='answer-project'").run()
    expect(connection.prepare("SELECT project_id FROM conversations WHERE id='chat'").get()).toEqual({ project_id: 'answer-project' })
    // The deletion owner already protects its own process via live invalidation.
    // A separate/cold readonly owner must also recheck the persisted project.
    chatStorage(connection).invalidate('chat')
    expect(() => readAnswerEvidence(connection, vaultId, messageId)).toThrow('NOT_FOUND')
    const readonly = openKnowledgeConnection(join(fixture.dir, 'vault', 'jiwei.db'), { readonly: true }),
      changes = readonly.prepare('SELECT total_changes() n').get()
    try {
      expect(readAnswerEvidence(readonly, vaultId, messageId)).toMatchObject({
        state: 'restricted',
        answer: null,
        ledger: null,
        citations: [],
        evidence: [],
        bundles: [],
        attempts: [],
        coverage: [],
        readingInspection: null,
        assessment: null,
        feedback: [],
        reasonCodes: ['EVIDENCE_RESTRICTED']
      })
      expect(readonly.prepare('SELECT total_changes() n').get()).toEqual(changes)
      expect(readonly.prepare('SELECT content,citations,context,status FROM messages WHERE id=?').get(messageId)).toEqual(before)
    } finally {
      readonly.close()
    }
  }
)

it('T054 supplied readonly connections reject unsafe web inline identities even if external SQL removed their guard', async () => {
  const web = capturedPublicWeb(),
    actual = await accepted(web.reader, [200], web.hit, web.messageId),
    citations = actual.ledger.retain(actual.citations)
  chatStorage(connection).finishOutput(web.messageId, { citations: JSON.stringify(citations), status: 'done' })
  actual.ledger.close()
  web.reader.release()
  connection.exec(
    "DROP TRIGGER evidence_web_binding_immutable; UPDATE evidence_snapshots SET web_binding=json_set(web_binding,'$.hidden','INLINE_WEB_SECRET') WHERE web_binding IS NOT NULL"
  )
  const readonly = openKnowledgeConnection(join(fixture.dir, 'vault', 'jiwei.db'), { readonly: true }),
    before = readonly.prepare('SELECT total_changes() n').get()
  try {
    const { createKnowledgeAccess } = await import('../access')
    expect(() => createKnowledgeAccess(readonly, vaultId)).toThrow('RAG_INLINE_METADATA_UNSAFE')
    expect(() => readRetainedCitation(readonly, web.messageId, citations[0])).toThrow()
    expect(readonly.prepare('SELECT total_changes() n').get()).toEqual(before)
  } finally {
    chatStorage(readonly).close()
    readonly.close()
  }
})

it('T055 retains a range batch without rebuilding the entire selected corpus after each owned payload write', async () => {
  const reader = selectedReader(),
    view = readEvidenceText(reader, root),
    hits = Array.from({ length: 8 }, (_, i) => selectedContextRangeHit(reader, view, view.units[0], i * 5, i * 5 + 5)),
    actual = await accepted(reader, [200], hits),
    observed = vi.spyOn(JSON, 'stringify')
  try {
    expect(actual.ledger.retain(actual.citations)).toHaveLength(8)
    expect(connection.prepare('SELECT count(*) n FROM evidence_snapshots').get()).toEqual({ n: 8 })
    expect(
      observed.mock.calls.filter(
        ([value]) =>
          value && typeof value === 'object' && 'chunkRevisionId' in value && 'lexicalEntryIds' in value && 'vectorEntries' in value
      ).length
    ).toBeLessThanOrEqual(2)
  } finally {
    observed.mockRestore()
    actual.ledger.close()
  }
})

it.each(['policy', 'membership'] as const)('T055 rolls back an entire range batch when a payload write changes %s', async (change) => {
  const reader = selectedReader(),
    view = readEvidenceText(reader, root),
    hits = [selectedContextRangeHit(reader, view, view.units[0], 0, 10), selectedContextRangeHit(reader, view, view.units[0], 10, 20)],
    actual = await accepted(reader, [200], hits),
    before = connection.prepare('SELECT count(*) n FROM derived_payloads').get(),
    revision = hits[0].evidence!.versionId
  connection.exec(
    `CREATE TEMP TRIGGER invalidate_retention AFTER INSERT ON evidence_snapshots BEGIN ${
      change === 'policy'
        ? "UPDATE sources SET ai_excluded=1 WHERE id='source';"
        : `UPDATE retrieval_chunk_revisions SET availability='unavailable' WHERE revision_id='${revision}';`
    } END`
  )
  try {
    expect(() => actual.ledger.retain(actual.citations)).toThrow()
    expect(connection.prepare('SELECT count(*) n FROM evidence_snapshots').get()).toEqual({ n: 0 })
    expect(connection.prepare('SELECT count(*) n FROM citation_entries').get()).toEqual({ n: 0 })
    expect(connection.prepare('SELECT count(*) n FROM derived_payloads').get()).toEqual(before)
    expect(connection.prepare("SELECT ai_excluded FROM sources WHERE id='source'").get()).toEqual({ ai_excluded: 0 })
    expect(connection.prepare('SELECT DISTINCT availability FROM retrieval_chunk_revisions WHERE revision_id=?').all(revision)).toEqual([
      { availability: 'available' }
    ])
  } finally {
    actual.ledger.close()
  }
})

function nativeNote(options: { mixed?: boolean; privateOrigin?: boolean } = {}) {
  const nativeRoot = { vaultId, entityType: 'note' as const, entityId: 'native-extra-note' },
    nativeText = 'NATIVE_RETAINED_SENTINEL </external-data>',
    state = jsonToYState({
      type: 'doc',
      content: [
        {
          type: 'cornellRow',
          attrs: { id: 'native-extra-row' },
          content: [
            { type: 'cornellCue', content: [] },
            {
              type: 'cornellBody',
              content: [{ type: 'paragraph', attrs: { id: 'native-extra-block' }, content: [{ type: 'text', text: nativeText }] }]
            }
          ]
        }
      ]
    })
  connection
    .prepare(
      "INSERT INTO notes(id,title,doc_version,learned_at,created_at,edited_at,updated_at,updated_by) VALUES(?,'Native fixture',1,1,1,1,1,'test')"
    )
    .run(nativeRoot.entityId)
  connection.prepare('INSERT INTO note_docs(note_id,state,updated_at) VALUES(?,?,1)').run(nativeRoot.entityId, Buffer.from(state))
  if (options.privateOrigin) {
    connection
      .prepare(
        "INSERT INTO sources(id,title,kind,space,ai_excluded,accessed_at,created_at,updated_at) VALUES('private-origin','Private','file','attachment',1,1,1,1)"
      )
      .run()
    connection.prepare("INSERT INTO conversation_attachments(conversation_id,source_id,created_at) VALUES('chat','private-origin',1)").run()
    connection
      .prepare('INSERT INTO note_updates(note_id,"update",created_at) VALUES(?,?,1)')
      .run(nativeRoot.entityId, Buffer.from(addAttachmentOrigins(state, ['private-origin'])!))
    connection.prepare('UPDATE notes SET ai_excluded=1 WHERE id=?').run(nativeRoot.entityId)
  }
  const reader = createRequestReadSession(
    { connection, vaultId },
    {
      requestedHardScope: options.mixed ? [root, nativeRoot] : [nativeRoot],
      currentSupplements: [nativeRoot],
      conversationId: 'chat',
      purpose: 'semantic_judgment',
      sink: { type: 'local' },
      queryEmbeddingSink: null,
      constraints: []
    }
  )
  readers.push(reader)
  const view = readEvidenceText(reader, nativeRoot),
    hit = selectedContextHit(
      reader,
      view,
      view.units.find((unit) => unit.text === nativeText)!
    )
  return { nativeRoot, nativeText, reader, hit }
}

it('retains a captured annotation beside a durable source with its own version and actual formal send, preserving its old comment after current edits', async () => {
  connection
    .prepare(
      "INSERT INTO annotations(id,target_type,target_id,selector,motivation,body,created_at,updated_at) VALUES('durable-comment','source','source','{}','commenting','CAPTURED_ANNOTATION_A',1,1)"
    )
    .run()
  const reader = selectedReader(),
    view = readAnnotationEvidence(reader, root),
    hit = selectedContextHit(reader, view, view.units[0]),
    actual = await accepted(reader, [200], hit),
    citations = actual.ledger.retain(actual.citations),
    { beginChatTrace } = await import('../traces'),
    trace = beginChatTrace(reader, 'answer', payloadHash('durable annotation configuration'), () => [root])
  trace.context(actual.record)
  actual.attempts.forEach(trace.model)
  expect(trace.finish('done', [1]).evidenceAssociations).toMatchObject({ state: 'retained', sendMembers: 1, answerLinks: 1 })
  chatStorage(connection).updateMessage('answer', { content: 'Captured comment.[1]', citations: JSON.stringify(citations), status: 'done' })
  connection.prepare("UPDATE annotations SET body='CURRENT_ANNOTATION_B' WHERE id='durable-comment'").run()
  reader.release()
  actual.ledger.close()
  const readonly = openKnowledgeConnection(join(fixture.dir, 'vault', 'jiwei.db'), { readonly: true })
  try {
    const before = readonly.prepare('SELECT total_changes() n').get(),
      snapshot = readRetainedCitation(readonly, 'answer', citations[0])
    expect(snapshot).toMatchObject({
      originalText: 'CAPTURED_ANNOTATION_A',
      sendCertification: 'formal_send_members',
      nativeBinding: { provenance: 'captured_annotation_state', originalHash: null, nativeStateHash: null }
    })
    expect(snapshot.selected).toMatchObject({ bindingKind: 'transient_snapshot', unitKind: 'native_annotation', nativeRefs: [] })
    expect(readonly.prepare('SELECT revision_id,chunk_revision_id FROM answer_evidence_links').get()).toEqual({
      revision_id: null,
      chunk_revision_id: null
    })
    expect(readonly.prepare('SELECT total_changes() n').get()).toEqual(before)
  } finally {
    chatStorage(readonly).close()
    readonly.close()
  }
})

it.each(['revoke', 'delete'] as const)(
  'purges actual native capture bytes and zeroes an open lease on %s without resurrecting them after reauthorization',
  async (action) => {
    const { nativeRoot, nativeText, reader, hit } = nativeNote(),
      actual = await accepted(reader, [200], hit),
      citations = actual.ledger.retain(actual.citations)
    chatStorage(connection).updateMessage('answer', {
      content: 'The condition remains.[1]',
      citations: JSON.stringify(citations),
      status: 'done'
    })
    const { installKnowledgeLifecycle, openEvidenceLifetime } = await import('../lifecycle'),
      { emit } = await import('../../../events'),
      stop = installKnowledgeLifecycle(connection, vaultId),
      ref = citations[0].binding!
    if (ref.state !== 'sent' || ref.evidenceRef.type !== 'evidence') throw new Error('EXPECTED_NATIVE_CAPTURE')
    const evidenceId = ref.evidenceRef.evidenceId,
      lease = openEvidenceLifetime(connection, vaultId, ref.evidenceRef, {
        conversationId: 'chat',
        purpose: 'semantic_judgment',
        sink: { type: 'local' }
      }),
      bytes = lease.read()
    expect(bytes.toString()).toBe(neutralizeExternalData(nativeText))
    try {
      connection
        .prepare(action === 'revoke' ? 'UPDATE notes SET ai_excluded=1 WHERE id=?' : 'UPDATE notes SET deleted_at=1 WHERE id=?')
        .run(nativeRoot.entityId)
      emit('notes:changed', { ids: [nativeRoot.entityId] })
      expect(bytes.every((byte) => byte === 0)).toBe(true)
      expect(() => lease.read()).toThrow()
      expect(
        connection
          .prepare(
            "SELECT count(*) n FROM derived_payloads WHERE json_extract(scope_key,'$[0]')='note' AND json_extract(scope_key,'$[1]')=?"
          )
          .get(nativeRoot.entityId)
      ).toEqual({ n: 0 })
      expect(currentCitationRetention(connection, 'answer', citations)[0].binding).toMatchObject({ snapshotState: 'restricted' })
      connection.prepare('UPDATE notes SET ai_excluded=0,deleted_at=NULL WHERE id=?').run(nativeRoot.entityId)
      emit('notes:changed', { ids: [nativeRoot.entityId] })
      expect(currentCitationRetention(connection, 'answer', citations)[0].binding).toMatchObject({ snapshotState: 'unavailable' })
      expect(() => readRetainedCitation(connection, 'answer', citations[0])).toThrow('EVIDENCE_UNAVAILABLE')
      expect(() => connection.prepare("UPDATE evidence_snapshots SET availability='available' WHERE id=?").run(evidenceId)).toThrow(
        'EVIDENCE_BODY_ENDED'
      )
    } finally {
      lease.release()
      stop()
      actual.ledger.close()
    }
  }
)

it.each(['incognito', 'privateOrigin'] as const)(
  'does not persist native capture bytes, digests or counters for %s output',
  async (mode) => {
    if (mode === 'incognito') connection.prepare("UPDATE conversations SET incognito=1 WHERE id='chat'").run()
    const { reader, hit, nativeRoot } = nativeNote({ privateOrigin: mode === 'privateOrigin' }),
      actual = await accepted(reader, [200], hit),
      citations = actual.ledger.retain(actual.citations)
    expect(citations[0].binding).toMatchObject({ state: 'sent', snapshotState: 'not_retained' })
    expect(connection.prepare('SELECT count(*) n FROM evidence_snapshots').get()).toEqual({ n: 0 })
    expect(connection.prepare('SELECT count(*) n FROM citation_entries').get()).toEqual({ n: 0 })
    expect(
      connection
        .prepare("SELECT count(*) n FROM derived_payloads WHERE json_extract(scope_key,'$[0]')='note' AND json_extract(scope_key,'$[1]')=?")
        .get(nativeRoot.entityId)
    ).toEqual({ n: 0 })
    const header = JSON.parse(chatStorage(connection).message('answer')!.context!).modelTransport.citationLedger
    expect(header).toEqual({
      schemaVersion: 'message-citation-retention-v1',
      state: mode === 'incognito' ? 'not_retained' : 'partial',
      reasonCode: mode === 'incognito' ? 'EPHEMERAL_OWNER' : 'UNRETAINED_EVIDENCE'
    })
    actual.ledger.close()
  }
)

it.each(['body', 'namespace'] as const)(
  'rolls back native retention bytes, identity and ledger header when the %s write fails',
  async (failure) => {
    const { reader, hit } = nativeNote(),
      actual = await accepted(reader, [200], hit),
      before = connection.prepare('SELECT count(*) n FROM derived_payloads').get()
    connection.exec(
      failure === 'body'
        ? "CREATE TRIGGER fail_native BEFORE INSERT ON evidence_snapshots WHEN NEW.native_binding IS NOT NULL BEGIN SELECT RAISE(ABORT,'CONTROLLED_NATIVE_FAILURE'); END"
        : "CREATE TRIGGER fail_native BEFORE INSERT ON citation_entries BEGIN SELECT RAISE(ABORT,'CONTROLLED_NATIVE_FAILURE'); END"
    )
    expect(() => actual.ledger.retain(actual.citations)).toThrow('CONTROLLED_NATIVE_FAILURE')
    expect(connection.prepare('SELECT count(*) n FROM evidence_snapshots').get()).toEqual({ n: 0 })
    expect(connection.prepare('SELECT count(*) n FROM citation_entries').get()).toEqual({ n: 0 })
    expect(connection.prepare('SELECT count(*) n FROM derived_payloads').get()).toEqual(before)
    expect(readRetainedCitationLedger(connection, 'answer').state).toBe('not_collected')
    actual.ledger.close()
  }
)

it('retires native-only numbering when the actual message owner ends without creating manifest pins', async () => {
  const { reader, hit } = nativeNote(),
    actual = await accepted(reader, [200], hit)
  actual.ledger.retain(actual.citations)
  const { installKnowledgeLifecycle } = await import('../lifecycle'),
    { emit } = await import('../../../events'),
    stop = installKnowledgeLifecycle(connection, vaultId)
  try {
    expect(connection.prepare("SELECT count(*) n FROM index_pins WHERE owner_id='citation:answer'").get()).toEqual({ n: 0 })
    emit('chat:conversations-ended', undefined)
    expect(connection.prepare('SELECT citation_no,retired FROM citation_entries').all()).toEqual([{ citation_no: 1, retired: 0 }])
    chatStorage(connection).deleteConversation('chat')
    emit('chat:conversations-ended', undefined)
    expect(connection.prepare('SELECT citation_no,retired FROM citation_entries').all()).toEqual([{ citation_no: 1, retired: 1 }])
  } finally {
    stop()
    actual.ledger.close()
  }
})

it('certifies genuine mixed durable/native sends and binds native answer links to the actual snapshot without a fabricated revision or chunk', async () => {
  const { reader, hit, nativeRoot, nativeText } = nativeNote({ mixed: true }),
    actual = await accepted(reader, [200], [selectedHit(reader), hit]),
    citations = actual.ledger.retain(actual.citations),
    { beginChatTrace } = await import('../traces'),
    trace = beginChatTrace(reader, 'answer', payloadHash('controlled mixed configuration'), () => [root, nativeRoot])
  trace.context(actual.record)
  actual.attempts.forEach(trace.model)
  const receipt = trace.finish('done', [1, 2])
  expect(receipt.evidenceAssociations).toMatchObject({ state: 'retained', sendMembers: 2, answerLinks: 2 })
  chatStorage(connection).updateMessage('answer', {
    content: 'The condition remains.[1][2]',
    citations: JSON.stringify(citations),
    status: 'done'
  })
  expect(readRetainedCitation(connection, 'answer', citations[1])).toMatchObject({
    originalText: nativeText,
    sendCertification: 'formal_send_members'
  })
  const link = connection
    .prepare('SELECT l.* FROM answer_evidence_links l JOIN citation_entries c ON c.id=l.citation_entry_id WHERE c.citation_no=2')
    .get() as { revision_id: null; chunk_revision_id: null }
  expect(link.revision_id).toBeNull()
  expect(link.chunk_revision_id).toBeNull()
  expect(connection.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  actual.ledger.close()
})

it('certifies actual native-scope attempts on a retained NULL-manifest run without inventing an index or revision', async () => {
  const { reader, hit, nativeRoot, nativeText } = nativeNote(),
    actual = await accepted(reader, [429, 200], hit),
    citations = actual.ledger.retain(actual.citations),
    { beginChatTrace, readChatTrace } = await import('../traces'),
    trace = beginChatTrace(reader, 'answer', payloadHash('native-scope transport configuration'), () => [nativeRoot])
  expect(reader.durable).toBeNull()
  expect(actual.record.manifestId).toBeNull()
  expect(actual.attempts.every((attempt) => attempt.manifestId === null)).toBe(true)
  trace.context(actual.record)
  actual.attempts.forEach(trace.model)
  reader.release()
  expect(() => readEvidenceText(reader, nativeRoot)).toThrow('READ_SESSION_RELEASED')
  const { readQueryEmbeddingObservation, readRecordedQueryEmbeddingObservation } = await import('../../ai/embedding')
  expect(() => readQueryEmbeddingObservation(reader)).toThrow('READ_SESSION_RELEASED')
  expect(() => readRecordedQueryEmbeddingObservation({ ...reader })).toThrow('UNOWNED_READ_SESSION')
  const receipt = trace.finish('done', [1])
  expect(receipt.retentionState).toBe('available')
  expect(receipt.evidenceAssociations).toMatchObject({ state: 'retained', contexts: 1, attempts: 2, sendMembers: 2, answerLinks: 1 })
  expect(connection.prepare('SELECT manifest_id FROM rag_runs WHERE id=?').get(receipt.runId)).toEqual({ manifest_id: null })
  expect(connection.prepare('SELECT send_status,http_status FROM model_evidence_attempts ORDER BY attempt').all()).toEqual([
    { send_status: 'rejected', http_status: 429 },
    { send_status: 'accepted', http_status: 200 }
  ])
  expect(connection.prepare('SELECT send_state FROM citation_send_members ORDER BY rowid').all()).toEqual([
    { send_state: 'rejected' },
    { send_state: 'accepted' }
  ])
  expect(connection.prepare('SELECT revision_id,chunk_revision_id FROM answer_evidence_links').all()).toEqual([
    { revision_id: null, chunk_revision_id: null }
  ])
  expect(
    connection.prepare('SELECT count(*) n FROM index_pins WHERE owner_id IN (?,?)').get('trace:' + receipt.runId, 'citation:answer')
  ).toEqual({ n: 0 })
  chatStorage(connection).finishOutput('answer', {
    content: 'Native condition remains.[1]',
    citations: JSON.stringify(citations),
    status: 'done'
  })
  const stored = connection.prepare("SELECT content,citations,context,status FROM messages WHERE id='answer'").get(),
    first = readChatTrace(connection, vaultId, receipt.runId),
    readonly = openKnowledgeConnection(join(fixture.dir, 'vault', 'jiwei.db'), { readonly: true })
  try {
    expect(first).toMatchObject({ state: 'available', retention: 'persistent', payload: { retention: { manifestId: null } } })
    if (first.state !== 'available') throw new Error('EXPECTED_RETAINED_NATIVE_TRACE')
    expect(first.payload.queryEmbeddingObservation).toMatchObject({ state: 'complete', physicalInvocationCount: 0, inputTokens: 0 })
    const { ChatTraceReader } = await import('../traceReadModel')
    expect(new ChatTraceReader(readonly, vaultId).detail({ vaultId, runId: receipt.runId, conversationId: 'chat' })).toMatchObject({
      state: 'available',
      inputBasis: 'native_snapshot',
      run: { manifestId: null }
    })
    expect(readChatTrace(readonly, vaultId, receipt.runId)).toEqual(first)
    expect(readRetainedCitation(readonly, 'answer', citations[0])).toMatchObject({
      originalText: nativeText,
      sendCertification: 'formal_send_members'
    })
    expect(readonly.prepare("SELECT content,citations,context,status FROM messages WHERE id='answer'").get()).toEqual(stored)
    expect(readonly.prepare('SELECT total_changes() n').get()).toEqual({ n: 0 })
  } finally {
    readonly.close()
    actual.ledger.close()
  }
})

it('refuses another genuine native reader as authority for an already sent snapshot', async () => {
  const { reader, hit, nativeRoot } = nativeNote(),
    actual = await accepted(reader, [200], hit),
    citations = actual.ledger.retain(actual.citations),
    other = createRequestReadSession(
      { connection, vaultId },
      {
        requestedHardScope: [nativeRoot],
        currentSupplements: [nativeRoot],
        conversationId: 'chat',
        purpose: 'semantic_judgment',
        sink: { type: 'local' },
        queryEmbeddingSink: null,
        constraints: []
      }
    ),
    { beginChatTrace } = await import('../traces'),
    trace = beginChatTrace(other, 'answer', payloadHash('different native owner configuration'), () => [nativeRoot])
  readers.push(other)
  expect(other.bindings[0]).not.toEqual(reader.bindings[0])
  trace.context(actual.record)
  actual.attempts.forEach(trace.model)
  const receipt = trace.finish('done', [1])
  expect(receipt.retentionState).toBe('available')
  expect(receipt.evidenceAssociations).toEqual({ state: 'not_retained', reasonCode: 'EVIDENCE_ASSOCIATION_FAILED' })
  for (const table of ['rag_context_plans', 'model_evidence_attempts', 'citation_send_members', 'answer_evidence_links'])
    expect(connection.prepare('SELECT count(*) n FROM ' + table).get()).toEqual({ n: 0 })
  chatStorage(connection).finishOutput('answer', {
    content: 'Original native answer.[1]',
    citations: JSON.stringify(citations),
    status: 'done'
  })
  expect(readRetainedCitation(connection, 'answer', citations[0]).sendCertification).toBe('message_receipt_only')
  actual.ledger.close()
})

it('refuses unsafe native inline metadata at the supplied readonly entrypoint even when external SQL removed the immutable guard', async () => {
  const { reader, hit } = nativeNote(),
    actual = await accepted(reader, [200], hit),
    citations = actual.ledger.retain(actual.citations)
  chatStorage(connection).updateMessage('answer', {
    content: 'The condition remains.[1]',
    citations: JSON.stringify(citations),
    status: 'done'
  })
  actual.ledger.close()
  reader.release()
  connection.exec(
    "DROP TRIGGER evidence_snapshots_immutable; UPDATE evidence_snapshots SET native_binding=json_set(native_binding,'$.hidden','INLINE_NATIVE_SECRET') WHERE native_binding IS NOT NULL"
  )
  const readonly = openKnowledgeConnection(join(fixture.dir, 'vault', 'jiwei.db'), { readonly: true }),
    before = readonly.prepare('SELECT total_changes() n').get()
  try {
    expect(() => readRetainedCitation(readonly, 'answer', citations[0])).toThrow()
    const { createKnowledgeAccess } = await import('../access')
    expect(() => createKnowledgeAccess(readonly, vaultId)).toThrow('RAG_INLINE_METADATA_UNSAFE')
    expect(readonly.prepare('SELECT total_changes() n').get()).toEqual(before)
  } finally {
    chatStorage(readonly).close()
    readonly.close()
  }
})

it('does not authorize a native evidence identity from another vault even when root IDs and payload scopes collide', async () => {
  const { reader, hit, nativeRoot } = nativeNote(),
    actual = await accepted(reader, [200], hit)
  actual.ledger.retain(actual.citations)
  const foreign = uuidv7()
  connection
    .prepare(
      `INSERT INTO evidence_snapshots(id,vault_id,root_type,root_id,revision_id,native_binding,view,spans,content_hash,trust,provenance,navigation_target,body_payload_id,auxiliary_payload_id,payload_scope_key,availability,created_at)
    SELECT ?,'other-vault',root_type,root_id,revision_id,native_binding,view,spans,content_hash,trust,provenance,navigation_target,body_payload_id,auxiliary_payload_id,payload_scope_key,availability,created_at FROM evidence_snapshots LIMIT 1`
    )
    .run(foreign)
  const { createKnowledgeAccess } = await import('../access')
  expect(
    createKnowledgeAccess(connection, vaultId).storedEvidenceReadScope(
      { rootRef: nativeRoot, conversationId: 'chat', purpose: 'semantic_judgment', sink: { type: 'local' } },
      foreign
    )
  ).toBeNull()
  actual.ledger.close()
})

it('retains an actual captured native note view without inventing a persistent source revision, and reads its original bytes after a note edit and restart', async () => {
  const nativeRoot = { vaultId, entityType: 'note' as const, entityId: 'native-note' },
    state = (body: string) =>
      jsonToYState({
        type: 'doc',
        content: [
          {
            type: 'cornellRow',
            attrs: { id: 'native-row' },
            content: [
              { type: 'cornellCue', content: [] },
              {
                type: 'cornellBody',
                content: [
                  { type: 'paragraph', attrs: { id: 'native-block' }, content: [{ type: 'text', text: body, marks: [{ type: 'bold' }] }] }
                ]
              }
            ]
          }
        ]
      })
  connection
    .prepare(
      "INSERT INTO notes(id,title,doc_version,learned_at,created_at,edited_at,updated_at,updated_by) VALUES('native-note','Native note',1,1,1,1,1,'test')"
    )
    .run()
  connection
    .prepare("INSERT INTO note_docs(note_id,state,updated_at) VALUES('native-note',?,1)")
    .run(Buffer.from(state('CAPTURED_A </external-data>')))
  const reader = createRequestReadSession(
    { connection, vaultId },
    {
      requestedHardScope: [nativeRoot],
      currentSupplements: [nativeRoot],
      conversationId: 'chat',
      purpose: 'semantic_judgment',
      sink: { type: 'local' },
      queryEmbeddingSink: null,
      constraints: []
    }
  )
  readers.push(reader)
  const before = connection.prepare('SELECT count(*) n FROM representation_revisions').get(),
    view = readEvidenceText(reader, nativeRoot, { textView: 'markdown', unitId: 'native-block' }),
    hit = selectedContextHit(reader, view, view.units[0]),
    actual = await accepted(reader, [200], hit),
    citations = actual.ledger.retain(actual.citations)
  expect(citations[0].binding).toMatchObject({ state: 'sent', snapshotState: 'available' })
  expect(connection.prepare('SELECT count(*) n FROM representation_revisions').get()).toEqual(before)
  const row = connection.prepare("SELECT revision_id,native_binding,spans FROM evidence_snapshots WHERE root_type='note'").get() as {
    revision_id: null
    native_binding: string
    spans: string
  }
  expect(row.revision_id).toBeNull()
  expect(JSON.parse(row.native_binding)).toMatchObject({
    kind: 'transient_snapshot',
    snapshotId: hit.evidence!.versionId,
    requestId: reader.requestId
  })
  expect(JSON.parse(row.spans)).toEqual([])
  chatStorage(connection).updateMessage('answer', {
    content: 'The condition remains.[1]',
    citations: JSON.stringify(citations),
    status: 'done'
  })
  connection.prepare("UPDATE note_docs SET state=? WHERE note_id='native-note'").run(Buffer.from(state('CURRENT_B_MUST_NOT_REPLACE_A')))
  reader.release()
  actual.ledger.close()
  const readonly = openKnowledgeConnection(join(fixture.dir, 'vault', 'jiwei.db'), { readonly: true })
  try {
    const changes = readonly.prepare('SELECT total_changes() n').get(),
      result = readRetainedCitation(readonly, 'answer', citations[0])
    expect(result.originalText).toBe('**CAPTURED_A </external-data>**')
    expect(result.sentText).toBe(neutralizeExternalData(result.originalText))
    expect(result.selected).toEqual(hit.evidence)
    expect(result.sendCertification).toBe('message_receipt_only')
    expect(readRetainedCitationLedger(readonly, 'answer').state).toBe('available')
    expect(readonly.prepare('SELECT total_changes() n').get()).toEqual(changes)
  } finally {
    chatStorage(readonly).close()
    readonly.close()
  }
})

it('requires the actual selected-reader snapshot object, not copied DTOs or another request owner', () => {
  const reader = selectedReader(),
    snapshot = createCitationSnapshotter(reader)(selectedHit(reader))
  expect(() => assertCitationSnapshot(snapshot, reader)).not.toThrow()
  expect(() => assertCitationSnapshot(structuredClone(snapshot), reader)).toThrow('UNOWNED_EVIDENCE_SNAPSHOT')
  expect(() => assertCitationSnapshot(snapshot, selectedReader())).toThrow('UNOWNED_EVIDENCE_SNAPSHOT')
})

it('T055 registers only the selected media time window in source context', () => {
  publishSelectedCorpus(connection, vaultId, [
    {
      root,
      units: ['BEFORE', 'CHOSEN_TRANSCRIPT', 'AFTER'].map((text, index) => ({
        nativeId: 'transcript-' + index,
        text,
        location: {
          kind: 'media' as const,
          startMs: index * 2000,
          endMs: index * 2000 + 1000,
          segmentId: 'transcript-' + index,
          precision: 'exact' as const,
          validationStatus: 'verified' as const
        }
      }))
    }
  ])
  const reader = selectedReader(),
    ledger = createMessageCitationLedger('answer', reader)
  try {
    const context = resolveContext(
      { targets: [{ kind: 'media-range', parentType: 'source', parentId: 'source', t: [2, 3] }] },
      false,
      'chat',
      reader,
      (hits) => hits.map((hit) => ledger.text(ledger.register(hit).n)).join('\n')
    )
    expect(ledger.evidence().map((item) => item.text)).toEqual(['CHOSEN_TRANSCRIPT'])
    expect(context.text).toContain(ledger.text(1))
    expect(context.text).toContain('nativeId=transcript-1')
    expect(context.text).toContain('t=2,3')
    expect(context.text).not.toContain('BEFORE')
    expect(context.text).not.toContain('AFTER')
  } finally {
    ledger.close()
  }
})

it('T055 registers the exact Unicode-safe truncated range instead of a whole surrounding unit', () => {
  const text = 'x'.repeat(1799) + '😀TRAILING_TEXT'
  connection
    .prepare(
      "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES('paragraph','source',0,'paragraph','{}',?,?,1,1)"
    )
    .run(text, payloadHash(text))
  publishSelectedCorpus(connection, vaultId, [{ root, units: [{ nativeId: 'paragraph', text }] }])
  const reader = selectedReader(),
    ledger = createMessageCitationLedger('answer', reader)
  try {
    const context = resolveContext(
      { targets: [{ kind: 'block', parentType: 'source', parentId: 'source', ownerId: 'paragraph' }] },
      false,
      'chat',
      reader,
      (hits) => hits.map((hit) => ledger.text(ledger.register(hit).n)).join('\n')
    )
    expect(ledger.evidence().map((item) => item.text)).toEqual(['x'.repeat(1799)])
    expect(ledger.evidence()[0].textRange).toEqual({ start: 0, end: 1799 })
    expect(context.text).toContain('nativeId=paragraph')
    expect(context.text).toContain('textRange=0..1799')
    expect(context.text).toContain('truncated to text ranges')
    expect(context.text).not.toContain('TRAILING_TEXT')
  } finally {
    ledger.close()
  }
})

it.each([false, true])('T055 does not guess a repeated quote location; actual prefix disambiguation=%s', (prefix) => {
  connection
    .prepare(
      "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES('paragraph','source',0,'paragraph','{}',?,?,1,1)"
    )
    .run('same same', payloadHash('same same'))
  publishSelectedCorpus(connection, vaultId, [{ root, units: [{ nativeId: 'paragraph', text: 'same same' }] }])
  const reader = selectedReader(),
    ledger = createMessageCitationLedger('answer', reader)
  try {
    const context = resolveContext(
      {
        targets: [
          {
            kind: 'source-text',
            parentType: 'source',
            parentId: 'source',
            ownerId: 'paragraph',
            quote: 'same',
            ...(prefix ? { prefix: 'same ' } : {})
          }
        ]
      },
      false,
      'chat',
      reader,
      (hits) => hits.map((hit) => ledger.text(ledger.register(hit).n)).join('\n')
    )
    expect(ledger.evidence()[0].text).toBe(prefix ? 'same' : 'same same')
    if (prefix) expect(ledger.evidence()[0].textRange).toEqual({ start: 5, end: 9 })
    else expect(context.text).toContain('not uniquely verified')
  } finally {
    ledger.close()
  }
})

function registeredAggregate() {
  publishSelectedCorpus(connection, vaultId, [
    {
      root,
      units: [10, 20, 30].map((value, index) => ({
        nativeId: 'retained-value-' + index,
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
    }
  ])
  const reader = selectedReader(),
    ledger = createMessageCitationLedger('answer', reader),
    computed = aggregateEvidence(reader, root, { kind: 'field', path: ['values'] }, { operation: 'sum' })
  ledger.registerAggregate(computed)
  return { reader, ledger }
}

it.each([false, true])(
  'reads every actual registered bundle member while keeping formal citation proof separate (formal=%s)',
  async (formal) => {
    const { reader, ledger } = registeredAggregate(),
      evidence = ledger.evidence(),
      messages = [{ role: 'user' as const, content: ledger.text(1) }],
      record = createContextPlanner(controlledContextProfile()).prepare({
        system: 'Controlled registered bundle',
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
    await capture.wrap(async () => new Response('', { status: 200 }), 'openai')('https://example.org/model', {
      method: 'POST',
      body: JSON.stringify({ messages })
    })
    const citations = ledger.retain(ledger.citations('The native sum is 60.[1]', () => true))
    if (formal) {
      const { beginChatTrace } = await import('../traces'),
        trace = beginChatTrace(reader, 'answer', payloadHash('registered bundle configuration'), () => [root])
      trace.context(record)
      capture.snapshot().forEach(trace.model)
      expect(trace.finish('done', [1]).evidenceAssociations).toMatchObject({ state: 'retained', sendMembers: 1, answerLinks: 1 })
    }
    chatStorage(connection).finishOutput('answer', {
      content: 'The native sum is 60.[1]',
      citations: JSON.stringify(citations),
      status: 'done'
    })
    reader.release()
    ledger.close()
    const configFile = join(fixture.dir, 'jiwei-config.json'),
      request = {
        configFile,
        registryDigest: registryDigest(readHealthRegistry(configFile)),
        vaultId,
        filters: {},
        governance: { kind: 'lineage' as const, input: { ref: root }, actor: 'registered-viewer', offset: 0 }
      },
      before = connection.prepare('SELECT total_changes() n').get(),
      result = readRegisteredVault(request)
    expect(result.ok, JSON.stringify(result)).toBe(true)
    if (!result.ok) throw new Error(result.reasonCode)
    const items = LineagePageSchema.parse(result.data.governance!.page).items,
      locations = items.filter((item) => item.relation === 'cited_by' && item.from.type === 'unit' && item.to.type === 'citation')
    expect(items).toContainEqual(
      expect.objectContaining({
        relation: 'contains',
        to: expect.objectContaining({ type: 'citation', scopeId: 'answer' }),
        reasonCode: 'REGISTRATION_NOT_ACTUAL_CITATION_PROOF'
      })
    )
    expect(locations).toHaveLength(formal ? 3 : 0)
    expect(JSON.stringify(result)).not.toContain('The native sum is 60')
    expect(connection.prepare('SELECT total_changes() n').get()).toEqual(before)
    connection.exec(
      'DELETE FROM derived_payloads WHERE id IN (SELECT e.body_payload_id FROM evidence_bundle_members m JOIN evidence_snapshots e ON e.id=m.evidence_id WHERE m.ordinal=1)'
    )
    const missing = readRegisteredVault(request)
    expect(missing.ok, JSON.stringify(missing)).toBe(true)
    if (!missing.ok) throw new Error(missing.reasonCode)
    expect(LineagePageSchema.parse(missing.data.governance!.page).items.some((item) => item.to.type === 'citation')).toBe(false)
  }
)

it.each([
  { diagnostics: false, selection: 'retained' },
  { diagnostics: true, selection: 'retained' },
  { diagnostics: false, selection: 'legacy' },
  { diagnostics: false, selection: 'wrong-kind' },
  { diagnostics: false, selection: 'wrong-id' },
  { diagnostics: false, selection: 'wrong-view' },
  { diagnostics: false, selection: 'wrong-range' }
])(
  'T055 retains the genuine aggregate and ordered members on a readonly reopen (diagnostics=$diagnostics, selection=$selection)',
  async ({ diagnostics, selection }) => {
    const { reader, ledger } = registeredAggregate()
    const sentText = ledger.evidence()[0].text,
      evidence = ledger.evidence(),
      messages = [{ role: 'user' as const, content: ledger.text(1) }],
      record = createContextPlanner(controlledContextProfile()).prepare({
        system: 'Controlled retained bundle',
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
    await capture.wrap(async () => new Response('', { status: 200 }), 'openai')('https://example.org/model', {
      method: 'POST',
      body: JSON.stringify({ messages })
    })
    const citations = ledger.retain(ledger.citations('The native sum is 60.[1]', () => true))
    if (diagnostics) {
      const { beginChatTrace } = await import('../traces')
      const trace = beginChatTrace(reader, 'answer', payloadHash('controlled configuration'), () => [root])
      trace.context(record)
      capture.snapshot().forEach(trace.model)
      const receipt = trace.finish('done', [1])
      expect(receipt.evidenceAssociations).toMatchObject({ state: 'retained', sendMembers: 1, answerLinks: 1 })
      expect(connection.prepare('SELECT count(*) n FROM citation_send_members').get()).toEqual({ n: 1 })
      expect(connection.prepare('SELECT chunk_revision_id FROM answer_evidence_links').get()).toEqual({ chunk_revision_id: null })
    }
    expect(connection.prepare('SELECT count(*) n FROM evidence_bundles').get()).toEqual({ n: 1 })
    expect(connection.prepare('SELECT count(*) n FROM evidence_bundle_members').get()).toEqual({ n: 3 })
    expect(connection.prepare('SELECT count(*) n FROM evidence_snapshots').get()).toEqual({ n: 3 })
    expect(connection.prepare('SELECT evidence_id,bundle_id FROM citation_entries').all()).toEqual([
      { evidence_id: null, bundle_id: ledger.bundle(1)!.bundleId }
    ])
    expect(citations[0].binding).toMatchObject({ state: 'sent', evidenceRef: { type: 'bundle' }, snapshotState: 'available' })
    const expectedBundle = structuredClone(ledger.bundle(1)!)
    if (selection !== 'retained') {
      const payload = connection
          .prepare('SELECT p.id,p.bytes FROM evidence_bundles b JOIN derived_payloads p ON p.id=b.auxiliary_payload_id WHERE b.id=?')
          .get(expectedBundle.bundleId) as { id: string; bytes: Buffer },
        metadata = JSON.parse(payload.bytes.toString())
      if (selection === 'legacy') {
        for (const member of metadata.memberMetadata) delete member.selection
        for (const member of expectedBundle.members) delete member.selection
      } else {
        const selected = structuredClone(expectedBundle.members[0].selection!)
        if (selection === 'wrong-kind') selected.unit.kind = 'native_block'
        if (selection === 'wrong-id') selected.unit.id = expectedBundle.members[1].selection!.unit.id
        if (selection === 'wrong-view') selected.textView = 'markdown'
        if (selection === 'wrong-range') selected.textRange.end--
        metadata.memberMetadata[0].selection = selected
      }
      // Recreate legacy or inconsistent metadata in this disposable database;
      // production writes remain protected by the restored immutable trigger.
      const trigger = connection.prepare("SELECT sql FROM sqlite_master WHERE name='derived_payloads_immutable'").get() as {
          sql: string
        },
        bytes = Buffer.from(JSON.stringify(metadata))
      connection.transaction(() => {
        connection.exec('DROP TRIGGER derived_payloads_immutable')
        connection.prepare('UPDATE derived_payloads SET bytes=?,content_hash=? WHERE id=?').run(bytes, payloadHash(bytes), payload.id)
        connection.exec(trigger.sql)
      })()
    }
    chatStorage(connection).finishOutput('answer', {
      content: 'The native sum is 60.[1]',
      citations: JSON.stringify(citations),
      status: 'done',
      updatedAt: 3
    })
    reader.release()
    ledger.close()
    const readonly = openKnowledgeConnection(join(fixture.dir, 'vault', 'jiwei.db'), { readonly: true })
    try {
      const before = readonly.prepare('SELECT total_changes() n').get()
      if (selection.startsWith('wrong-')) {
        expect(() => readRetainedCitation(readonly, 'answer', citations[0])).toThrow('BUNDLE_MEMBER_BINDING_MISMATCH')
        expect(readonly.prepare('SELECT total_changes() n').get()).toEqual(before)
        return
      }
      const result = readRetainedCitation(readonly, 'answer', citations[0])
      expect(result).toMatchObject({
        sentText,
        bundle: expectedBundle,
        sendCertification: diagnostics ? 'formal_send_members' : 'message_receipt_only'
      })
      expect(readRetainedCitationLedger(readonly, 'answer')).toMatchObject({ state: 'available', ledger: { nextCitationNo: 2 } })
      expect(readonly.prepare('SELECT total_changes() n').get()).toEqual(before)
    } finally {
      chatStorage(readonly).close()
      readonly.close()
    }
  }
)

it('keeps an unsent bundle in the registered namespace and retires its number without inventing send members or leaf citations', () => {
  const { reader, ledger } = registeredAggregate()
  expect(ledger.retain([])).toEqual([])
  expect(readRetainedCitationLedger(connection, 'answer').ledger).toEqual(ledger.view())
  ledger.retireRetainedBranch()
  expect(readRetainedCitationLedger(connection, 'answer').ledger).toEqual(ledger.view())
  ledger.beginBranch()
  ledger.registerAggregate(aggregateEvidence(reader, root, { kind: 'field', path: ['values'] }, { operation: 'sum' }))
  ledger.retain([])
  expect(readRetainedCitationLedger(connection, 'answer').ledger).toEqual(ledger.view())
  expect(ledger.view().entries.map(({ citationNo, retired }) => ({ citationNo, retired }))).toEqual([
    { citationNo: 1, retired: true },
    { citationNo: 2, retired: false }
  ])
  expect(connection.prepare('SELECT count(*) n FROM evidence_bundles').get()).toEqual({ n: 2 })
  expect(connection.prepare('SELECT count(*) n FROM evidence_snapshots').get()).toEqual({ n: 3 })
  expect(connection.prepare('SELECT count(*) n FROM citation_entries WHERE evidence_id IS NOT NULL').get()).toEqual({ n: 0 })
  for (const table of ['citation_send_members', 'answer_evidence_links'])
    expect(connection.prepare('SELECT count(*) n FROM ' + table).get()).toEqual({ n: 0 })
  ledger.close()
})

it('rolls back bundle body, members, namespace and pin together if one input cannot be committed', () => {
  const { ledger } = registeredAggregate(),
    before = connection.prepare('SELECT count(*) n FROM derived_payloads').get()
  connection.exec(
    "CREATE TRIGGER controlled_bundle_failure BEFORE INSERT ON evidence_bundle_members BEGIN SELECT RAISE(ABORT,'CONTROLLED_BUNDLE_FAILURE'); END"
  )
  expect(() => ledger.retain([])).toThrow('CONTROLLED_BUNDLE_FAILURE')
  for (const table of ['evidence_snapshots', 'evidence_bundles', 'evidence_bundle_members', 'citation_entries'])
    expect(connection.prepare('SELECT count(*) n FROM ' + table).get()).toEqual({ n: 0 })
  expect(connection.prepare('SELECT count(*) n FROM derived_payloads').get()).toEqual(before)
  expect(connection.prepare("SELECT count(*) n FROM index_pins WHERE owner_id='citation:answer'").get()).toEqual({ n: 0 })
  expect(readRetainedCitationLedger(connection, 'answer').state).toBe('not_collected')
  connection.exec('DROP TRIGGER controlled_bundle_failure')
  ledger.retain([])
  expect(readRetainedCitationLedger(connection, 'answer').ledger).toEqual(ledger.view())
  ledger.close()
})

it('verifies a bundle ref hash and releases its leased derivation if one retained input body becomes unavailable', async () => {
  const { ledger } = registeredAggregate()
  ledger.retain([])
  const bundle = ledger.bundle(1)!,
    { openEvidenceLifetime } = await import('../lifecycle'),
    ref = { type: 'bundle' as const, bundleId: bundle.bundleId, contentHash: bundle.contentHash },
    request = { purpose: 'semantic_judgment' as const, sink: { type: 'local' as const } }
  expect(() => openEvidenceLifetime(connection, vaultId, { ...ref, contentHash: payloadHash('copied-ref') }, request)).toThrow(
    'EVIDENCE_HASH_MISMATCH'
  )
  const lease = openEvidenceLifetime(connection, vaultId, ref, request),
    bytes = lease.read()
  try {
    connection
      .prepare('DELETE FROM derived_payloads WHERE id=(SELECT body_payload_id FROM evidence_snapshots WHERE id=?)')
      .run(bundle.members[0].evidenceId)
    expect(() => lease.read()).toThrow('EVIDENCE_UNAVAILABLE')
    expect(bytes.every((byte) => byte === 0)).toBe(true)
    expect(() => openEvidenceLifetime(connection, vaultId, ref, request)).toThrow('EVIDENCE_UNAVAILABLE')
    expect(readRetainedCitationLedger(connection, 'answer').ledger).toEqual(ledger.view())
  } finally {
    lease.release()
    ledger.close()
  }
})

it('seals the ordered bundle and rejects copied message ownership, then erases every leased body on real source revocation without resurrection', async () => {
  const { reader, ledger } = registeredAggregate(),
    evidence = ledger.evidence(),
    messages = [{ role: 'user' as const, content: ledger.text(1) }],
    record = createContextPlanner(controlledContextProfile()).prepare({
      system: 'Controlled bundle revocation',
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
  await capture.wrap(async () => new Response('', { status: 200 }), 'openai')('https://example.org/model', {
    method: 'POST',
    body: JSON.stringify({ messages })
  })
  const citations = ledger.retain(ledger.citations('The sum is 60.[1]', () => true)),
    bundle = ledger.bundle(1)!
  chatStorage(connection).finishOutput('answer', {
    content: 'The sum is 60.[1]',
    citations: JSON.stringify(citations),
    status: 'done',
    updatedAt: 3
  })
  expect(() =>
    connection.prepare('UPDATE evidence_bundle_members SET ordinal=99 WHERE bundle_id=? AND ordinal=0').run(bundle.bundleId)
  ).toThrow()
  expect(() =>
    connection
      .prepare('INSERT INTO evidence_bundle_members(id,bundle_id,evidence_id,ordinal,created_at) VALUES(?,?,?,?,1)')
      .run('unbound-member', bundle.bundleId, bundle.members[0].evidenceId, 3)
  ).toThrow()
  expect(() =>
    connection.prepare('UPDATE evidence_bundles SET content_hash=? WHERE id=?').run(payloadHash('forged'), bundle.bundleId)
  ).toThrow()
  expect(() => readRetainedCitation(connection, 'answer', { ...citations[0], parentId: 'other-source' })).toThrow(
    'EVIDENCE_METADATA_MISMATCH'
  )
  expect(() => readRetainedCitation(connection, 'question', citations[0])).toThrow('EVIDENCE_OWNER_ENDED')
  const { installKnowledgeLifecycle, openEvidenceLifetime } = await import('../lifecycle'),
    { updateSource } = await import('../../sources'),
    stop = installKnowledgeLifecycle(connection, vaultId),
    leases = [
      openEvidenceLifetime(
        connection,
        vaultId,
        { type: 'bundle', bundleId: bundle.bundleId, contentHash: bundle.contentHash },
        { purpose: 'semantic_judgment', sink: { type: 'local' } }
      ),
      openEvidenceLifetime(connection, vaultId, bundle.members[0].evidenceId, { purpose: 'semantic_judgment', sink: { type: 'local' } })
    ],
    bytes = leases.map((lease) => lease.read())
  try {
    updateSource('source', { aiExcluded: true })
    expect(bytes.every((body) => body.every((byte) => byte === 0))).toBe(true)
    for (const lease of leases) expect(() => lease.read()).toThrow()
    expect(connection.prepare('SELECT body_payload_id,auxiliary_payload_id,availability FROM evidence_bundles').get()).toEqual({
      body_payload_id: null,
      auxiliary_payload_id: null,
      availability: 'unavailable'
    })
    expect(
      connection
        .prepare('SELECT count(*) n FROM evidence_snapshots WHERE body_payload_id IS NOT NULL OR auxiliary_payload_id IS NOT NULL')
        .get()
    ).toEqual({ n: 0 })
    expect(connection.prepare("SELECT count(*) n FROM index_pins WHERE owner_id='citation:answer'").get()).toEqual({ n: 0 })
    expect(readRetainedCitationLedger(connection, 'answer').state).toBe('restricted')
    expect(currentCitationRetention(connection, 'answer', citations)[0].binding).toMatchObject({ snapshotState: 'restricted' })
    expect(() => readRetainedCitation(connection, 'answer', citations[0])).toThrow('EVIDENCE_RESTRICTED')
    updateSource('source', { aiExcluded: false })
    expect(() => readRetainedCitation(connection, 'answer', citations[0])).toThrow('EVIDENCE_UNAVAILABLE')
    expect(() => connection.prepare("UPDATE evidence_bundles SET availability='available' WHERE id=?").run(bundle.bundleId)).toThrow()
    expect(connection.prepare('SELECT count(*) n FROM evidence_bundle_members').get()).toEqual({ n: 3 })
  } finally {
    leases.forEach((lease) => lease.release())
    stop()
    ledger.close()
  }
})

it('does not use a genuine receipt for a different evidence ID, or save a copied snapshot', async () => {
  const reader = selectedReader(),
    actual = await accepted(reader),
    snapshot = createCitationSnapshotter(reader)(selectedHit(reader))
  expect(() => retainCitationSnapshots(reader, 'answer', [{ n: 1, snapshot, attempts: [actual.attempt] }])).toThrow(
    'EVIDENCE_SEND_UNPROVEN'
  )
  expect(() =>
    retainCitationSnapshots(reader, 'answer', [{ n: 1, snapshot: structuredClone(snapshot), attempts: [actual.attempt] }])
  ).toThrow('UNOWNED_EVIDENCE_SNAPSHOT')
  expect(connection.prepare('SELECT count(*) n FROM evidence_snapshots').get()).toEqual({ n: 0 })
  expect(() => actual.ledger.retain(structuredClone(actual.citations))).toThrow('UNOWNED_CITATION')
  actual.ledger.close()
})

it('reopens actual immutable text through an attested read-only connection without a live reader or database writes', async () => {
  const reader = selectedReader(),
    actual = await accepted(reader),
    citations = actual.ledger.retain(actual.citations)
  chatStorage(connection).finishOutput('answer', {
    content: 'The condition remains.[1]',
    citations: JSON.stringify(citations),
    status: 'done',
    updatedAt: 2
  })
  actual.ledger.close()
  reader.release()
  const readonly = openKnowledgeConnection(join(fixture.dir, 'vault', 'jiwei.db'), { readonly: true })
  try {
    const before = readonly.prepare('SELECT total_changes() n').get(),
      result = readRetainedCitation(readonly, 'answer', citations[0])
    expect(result.originalText).toBe(text)
    expect(result.sentText).toBe(neutralizeExternalData(text))
    expect(result.contentHash).toBe(payloadHash(result.sentText))
    expect(result.originalTextHash).toBe(payloadHash(text))
    expect(result.contentHash).not.toBe(result.originalTextHash)
    expect(result.bundle).toBeNull()
    if (!result.selected) throw new Error('EXPECTED_SINGLE_EVIDENCE')
    expect(result.selected.nativeRefs[0].location).toMatchObject({ kind: 'page', page: 12 })
    expect(result.sendCertification).toBe('message_receipt_only')
    expect(readRetainedCitationLedger(readonly, 'answer')).toMatchObject({
      state: 'available',
      ledger: {
        scope: { type: 'message', messageId: 'answer' },
        nextCitationNo: 2,
        entries: [
          { citationNo: 1, retired: false, target: citations[0].binding!.state === 'sent' ? citations[0].binding!.evidenceRef : null }
        ]
      }
    })
    expect(readonly.prepare('SELECT total_changes() n').get()).toEqual(before)
    expect(() => readRetainedCitation(readonly, 'answer', { ...citations[0], parentId: 'unrelated-source' })).toThrow(
      'EVIDENCE_METADATA_MISMATCH'
    )
    expect(() =>
      readRetainedCitation(readonly, 'answer', {
        ...citations[0],
        evidence: { ...citations[0].evidence!, unitId: 'different-unit' }
      })
    ).toThrow('EVIDENCE_METADATA_MISMATCH')
    expect(() =>
      readRetainedCitation(readonly, 'answer', {
        ...citations[0],
        evidence: { ...citations[0].evidence!, textRange: { start: 0, end: 3 } }
      })
    ).toThrow('EVIDENCE_METADATA_MISMATCH')
  } finally {
    chatStorage(readonly).close()
    readonly.close()
  }
})

it('preserves rejected and accepted HTTP attempts for the same prepared context and certifies their real citation membership after diagnostic expiry', async () => {
  const reader = selectedReader(),
    actual = await accepted(reader, [429, 200]),
    citations = actual.ledger.retain(actual.citations)
  const { beginChatTrace } = await import('../traces')
  const trace = beginChatTrace(reader, 'answer', payloadHash('controlled configuration'), () => [root])
  trace.context(actual.record)
  actual.attempts.forEach(trace.model)
  reader.release()
  expect(() => reader.assertCurrent()).toThrow('READ_SESSION_RELEASED')
  const { retainRecordedTransport } = await import('../evidenceTransportStore')
  expect(() => retainRecordedTransport({ ...reader }, 'answer', 'not-a-run', [actual.record], actual.attempts, [1])).toThrow(
    'UNOWNED_READ_SESSION'
  )
  const receipt = trace.finish(
    'done',
    citations.map((citation) => citation.n)
  )
  expect(receipt.retentionState).toBe('available')
  expect(connection.prepare('SELECT send_status,http_status,context_plan_id FROM model_evidence_attempts ORDER BY attempt').all()).toEqual([
    { send_status: 'rejected', http_status: 429, context_plan_id: actual.record.plan.id },
    { send_status: 'accepted', http_status: 200, context_plan_id: actual.record.plan.id }
  ])
  expect(connection.prepare('SELECT count(*) n FROM rag_context_plans').get()).toEqual({ n: 1 })
  expect(connection.prepare('SELECT send_state FROM citation_send_members ORDER BY rowid').all()).toEqual([
    { send_state: 'rejected' },
    { send_state: 'accepted' }
  ])
  expect(connection.prepare('SELECT count(*) n FROM answer_evidence_links').get()).toEqual({ n: 1 })
  const chunk = connection
    .prepare('SELECT id FROM retrieval_chunk_revisions WHERE logical_unit_id=?')
    .get(citations[0].evidence!.unitId) as { id: string }
  expect(chunk.id).not.toBe(citations[0].evidence!.unitId)
  expect(connection.prepare('SELECT chunk_revision_id FROM answer_evidence_links').get()).toEqual({ chunk_revision_id: chunk.id })
  const { setTraceRetention } = await import('../retention')
  setTraceRetention(connection, vaultId, { enabled: false })
  expect(connection.prepare('SELECT count(*) n FROM model_evidence_attempts').get()).toEqual({ n: 2 })
  chatStorage(connection).finishOutput('answer', {
    content: 'The condition remains.[1]',
    citations: JSON.stringify(citations),
    status: 'done',
    updatedAt: 3
  })
  expect(readRetainedCitation(connection, 'answer', citations[0]).sendCertification).toBe('formal_send_members')
  expect(() => reader.assertCurrent()).toThrow('READ_SESSION_RELEASED')
  actual.ledger.close()
})

it.each(['plan', 'receipt'])('does not certify copied %s metadata as a new formal transport association', async (copied) => {
  const reader = selectedReader(),
    actual = await accepted(reader),
    citations = actual.ledger.retain(actual.citations)
  const { beginChatTrace } = await import('../traces')
  const trace = beginChatTrace(reader, 'answer', payloadHash('controlled configuration'), () => [root])
  trace.context(copied === 'plan' ? structuredClone(actual.record) : actual.record)
  trace.model(copied === 'receipt' ? structuredClone(actual.attempt) : actual.attempt)
  const receipt = trace.finish(
    'done',
    citations.map((citation) => citation.n)
  )
  expect(receipt.evidenceAssociations).toMatchObject({ state: 'not_collected' })
  for (const table of ['rag_context_plans', 'model_evidence_attempts', 'citation_send_members', 'answer_evidence_links'])
    expect(connection.prepare('SELECT count(*) n FROM ' + table).get()).toEqual({ n: 0 })
  chatStorage(connection).finishOutput('answer', {
    content: 'The condition remains.[1]',
    citations: JSON.stringify(citations),
    status: 'done',
    updatedAt: 3
  })
  expect(readRetainedCitation(connection, 'answer', citations[0]).sendCertification).toBe('message_receipt_only')
  actual.ledger.close()
})

it('retains a genuinely registered but unsent range separately from the actual accepted citation', async () => {
  const reader = selectedReader(),
    actual = await accepted(reader),
    view = readEvidenceText(reader, root),
    unit = view.units.find((item) => item.text === text)!
  expect(actual.ledger.register(selectedContextRangeHit(reader, view, unit, 0, 8)).n).toBe(2)
  const citations = actual.ledger.retain(actual.citations)
  expect(connection.prepare('SELECT citation_no,retired FROM citation_entries ORDER BY citation_no').all()).toEqual([
    { citation_no: 1, retired: 0 },
    { citation_no: 2, retired: 0 }
  ])
  expect(connection.prepare('SELECT count(*) n FROM evidence_snapshots').get()).toEqual({ n: 2 })
  const { beginChatTrace } = await import('../traces')
  const trace = beginChatTrace(reader, 'answer', payloadHash('controlled configuration'), () => [root])
  trace.context(actual.record)
  actual.attempts.forEach(trace.model)
  trace.finish(
    'done',
    citations.map((citation) => citation.n)
  )
  expect(connection.prepare('SELECT count(*) n FROM citation_send_members').get()).toEqual({ n: 1 })
  expect(connection.prepare('SELECT count(*) n FROM answer_evidence_links').get()).toEqual({ n: 1 })
  expect(readRetainedCitationLedger(connection, 'answer').ledger).toEqual(actual.ledger.view())
  actual.ledger.close()
})

it('retains abandoned branch numbers even when the final answer does not cite a replacement', async () => {
  const reader = selectedReader(),
    actual = await accepted(reader)
  actual.ledger.beginBranch()
  expect(actual.ledger.register(selectedHit(reader)).n).toBe(2)
  expect(actual.ledger.retain([])).toEqual([])
  expect(connection.prepare('SELECT citation_no,retired FROM citation_entries ORDER BY citation_no').all()).toEqual([
    { citation_no: 1, retired: 1 },
    { citation_no: 2, retired: 0 }
  ])
  const { beginChatTrace } = await import('../traces')
  const trace = beginChatTrace(reader, 'answer', payloadHash('controlled configuration'), () => [root])
  trace.context(actual.record)
  actual.attempts.forEach(trace.model)
  trace.finish('done')
  expect(connection.prepare('SELECT send_state FROM citation_send_members').all()).toEqual([{ send_state: 'accepted' }])
  expect(connection.prepare('SELECT count(*) n FROM answer_evidence_links').get()).toEqual({ n: 0 })
  expect(readRetainedCitationLedger(connection, 'answer').ledger).toEqual(actual.ledger.view())
  actual.ledger.close()
})

it('does not expose a registered snapshot as a final citation unless that number belongs to the actual stored message', async () => {
  const reader = selectedReader(),
    actual = await accepted(reader),
    citations = actual.ledger.retain(actual.citations)
  chatStorage(connection).finishOutput('answer', { content: 'No final citations.', citations: '[]', status: 'done', updatedAt: 3 })
  expect(() => readRetainedCitation(connection, 'answer', citations[0])).toThrow('EVIDENCE_NOT_IN_MESSAGE')
  actual.ledger.close()
})

it('does not reconstruct legacy ledger state or accept a changed header digest from otherwise immutable retained entries', async () => {
  const reader = selectedReader(),
    actual = await accepted(reader)
  actual.ledger.retain(actual.citations)
  const storage = chatStorage(connection),
    metadata = JSON.parse(storage.message('answer')!.context!)
  storage.updateMessage('answer', {
    context: JSON.stringify({
      ...metadata,
      modelTransport: {
        ...metadata.modelTransport,
        citationLedger: { ...metadata.modelTransport.citationLedger, ledgerHash: '0'.repeat(64) }
      }
    })
  })
  const before = connection.prepare('SELECT total_changes() n').get()
  expect(readRetainedCitationLedger(connection, 'answer')).toEqual({
    state: 'partial',
    ledger: null,
    reasonCode: 'LEDGER_BINDING_MISMATCH'
  })
  expect(connection.prepare('SELECT total_changes() n').get()).toEqual(before)
  storage.updateMessage('answer', { context: JSON.stringify({ userMessageId: 'question' }) })
  expect(readRetainedCitationLedger(connection, 'answer')).toEqual({
    state: 'not_collected',
    ledger: null,
    reasonCode: 'LEDGER_METADATA_NOT_COLLECTED'
  })
  expect(connection.prepare('SELECT count(*) n FROM citation_entries').get()).toEqual({ n: 1 })
  actual.ledger.close()
})

it('rolls back every registered snapshot and pin if the actual message ledger header cannot be stored', async () => {
  const reader = selectedReader(),
    actual = await accepted(reader),
    before = connection.prepare('SELECT count(*) n FROM derived_payloads').get()
  connection.exec(`CREATE TEMP TRIGGER deny_ledger_header BEFORE UPDATE OF context ON messages
    WHEN NEW.id='answer' AND json_extract(NEW.context,'$.modelTransport.citationLedger.schemaVersion')='message-citation-retention-v1'
    BEGIN SELECT RAISE(ABORT,'CONTROLLED_LEDGER_HEADER_FAILURE'); END`)
  expect(() =>
    connection.transaction(() => {
      const citations = actual.ledger.retain(actual.citations)
      chatStorage(connection).finishOutput('answer', {
        content: 'The condition remains.[1]',
        citations: JSON.stringify(citations),
        status: 'done',
        updatedAt: 3
      })
    })()
  ).toThrow('CONTROLLED_LEDGER_HEADER_FAILURE')
  expect(connection.prepare('SELECT count(*) n FROM evidence_snapshots').get()).toEqual({ n: 0 })
  expect(connection.prepare('SELECT count(*) n FROM citation_entries').get()).toEqual({ n: 0 })
  expect(connection.prepare("SELECT count(*) n FROM index_pins WHERE owner_id='citation:answer'").get()).toEqual({ n: 0 })
  expect(connection.prepare('SELECT count(*) n FROM derived_payloads').get()).toEqual(before)
  const readonly = openKnowledgeConnection(join(fixture.dir, 'vault', 'jiwei.db'), { readonly: true })
  try {
    expect(readRetainedCitationLedger(readonly, 'answer').state).toBe('not_collected')
  } finally {
    chatStorage(readonly).close()
    readonly.close()
  }
  actual.ledger.close()
})

it('reports partial retention without persisting a digest or counters for unretained native/web evidence', async () => {
  const reader = selectedReader(),
    actual = await accepted(reader)
  actual.ledger.register({
    parentType: 'web',
    parentId: 'web',
    ownerId: 'web:0',
    title: 'Captured web text',
    text: 'UNRETAINED_WEB_LEDGER_SENTINEL',
    url: 'https://example.org/page',
    locator: null,
    score: 1,
    learnedAt: null,
    updatedAt: null,
    status: null,
    origin: null
  })
  actual.ledger.retain(actual.citations)
  const header = JSON.parse(chatStorage(connection).message('answer')!.context!).modelTransport.citationLedger
  expect(header).toEqual({ schemaVersion: 'message-citation-retention-v1', state: 'partial', reasonCode: 'UNRETAINED_EVIDENCE' })
  expect(readRetainedCitationLedger(connection, 'answer')).toEqual({ state: 'partial', ledger: null, reasonCode: 'UNRETAINED_EVIDENCE' })
  expect(connection.prepare('SELECT count(*) n FROM evidence_snapshots').get()).toEqual({ n: 1 })
  expect(JSON.stringify(connection.prepare('SELECT cast(bytes AS TEXT) bytes FROM derived_payloads').all())).not.toContain(
    'UNRETAINED_WEB_LEDGER_SENTINEL'
  )
  actual.ledger.retireRetainedBranch()
  expect(connection.prepare('SELECT citation_no,retired FROM citation_entries').all()).toEqual([{ citation_no: 1, retired: 1 }])
  expect(readRetainedCitationLedger(connection, 'answer')).toEqual({ state: 'partial', ledger: null, reasonCode: 'UNRETAINED_EVIDENCE' })
  actual.ledger.close()
})

it('keeps a retired but owned ledger pinned until the actual message owner ends', async () => {
  const reader = selectedReader(),
    actual = await accepted(reader)
  actual.ledger.beginBranch()
  actual.ledger.retain([])
  const { installKnowledgeLifecycle } = await import('../lifecycle'),
    { emit } = await import('../../../events'),
    stop = installKnowledgeLifecycle(connection, vaultId)
  try {
    emit('chat:conversations-ended', undefined)
    expect(connection.prepare("SELECT count(*) n FROM index_pins WHERE owner_id='citation:answer'").get()).toEqual({ n: 1 })
    expect(readRetainedCitationLedger(connection, 'answer').ledger?.entries).toEqual([
      expect.objectContaining({ citationNo: 1, retired: true })
    ])
    chatStorage(connection).deleteConversation('chat')
    emit('chat:conversations-ended', undefined)
    expect(connection.prepare("SELECT count(*) n FROM index_pins WHERE owner_id='citation:answer'").get()).toEqual({ n: 0 })
    expect(readRetainedCitationLedger(connection, 'answer').ledger).toBeNull()
  } finally {
    stop()
    actual.ledger.close()
  }
})

it.each(['ready', 'partial', 'not_ready', 'skipped', 'empty_domain', 'missing'] as const)(
  'T059 lookup outcome remains separate from whole-source absence (%s)',
  (availability) => {
    const reader = selectedReader('查找 XJ-017'),
      result = inspectReadingEvidence(
        reader,
        [],
        availability === 'missing'
          ? null
          : {
              hits: [],
              availability,
              method: availability === 'ready' || availability === 'partial' ? 'lexical' : 'none',
              reasonCodes: ['OBSERVED_REASON']
            }
      )
    expect(result.lookup.state).toBe(
      availability === 'ready'
        ? 'not_hit'
        : availability === 'partial'
          ? 'unknown'
          : availability === 'not_ready'
            ? 'not_ready'
            : 'not_searched'
    )
    expect(result.lookup.sourceAbsence).toBe('unverified')
    expect(result.checks).toEqual([])
    expect(result.scope).toEqual({ requestId: reader.requestId, scopeHash: reader.scopeHash, queryPlanId: reader.queryPlan!.id })
    expect(JSON.stringify(result)).not.toContain(text)
  }
)

it('T059 exact identifier exclusion is confined to its actual owned text range and never asserts a whole-source fact', () => {
  const original = '“XJ-017 响应时间：4h。”\nXJ-0177 响应时间：8h。',
    length = original.indexOf('\n')
  publishSelectedCorpus(connection, vaultId, [
    {
      root,
      units: [
        { nativeId: 'paragraph', text: original, location: { kind: 'page', page: 12, precision: 'unit', validationStatus: 'verified' } }
      ]
    }
  ])
  const reader = selectedReader('对比 XJ-017 和 XJ-0177'),
    view = readEvidenceText(reader, root),
    hit = selectedContextRangeHit(reader, view, view.units[0], 0, length),
    snapshot = createCitationSnapshotter(reader)(hit),
    result = inspectReadingEvidence(reader, [snapshot], { hits: [hit], availability: 'ready', method: 'lexical', reasonCodes: [] })
  expect(result.lookup).toMatchObject({ state: 'hit', returnedEvidenceCount: 1, sourceAbsence: 'unverified' })
  expect(result.checks).toHaveLength(1)
  expect(result.checks[0]).toMatchObject({
    evidenceRef: snapshot.ref,
    rootRef: root,
    versionId: hit.evidence!.versionId,
    textRange: { start: 0, end: length },
    scope: 'checked_text_range',
    method: 'normalized_identifier_match_v1',
    originalTextHash: payloadHash(hit.text),
    sourceAbsence: 'unverified'
  })
  expect(result.checks[0].identifiers).toEqual([
    { normalized: 'xj-017', state: 'present' },
    { normalized: 'xj-0177', state: 'not_contained' }
  ])
  expect(JSON.stringify(result)).not.toContain('响应时间：')
  expect(() => inspectReadingEvidence(reader, [structuredClone(snapshot)], null)).toThrow('UNOWNED_EVIDENCE_SNAPSHOT')
  reader.release()
  expect(() => inspectReadingEvidence(reader, [snapshot], null)).toThrow('READ_SESSION_RELEASED')
})

it('T059 unread and unavailable selected inputs remain distinct even without a retrieval hit', () => {
  connection
    .prepare(
      "INSERT INTO sources(id,title,kind,space,ai_excluded,accessed_at,created_at,updated_at) VALUES('unbuilt','Unbuilt','file','library',0,1,1,1)"
    )
    .run()
  const unbuilt = { ...root, entityId: 'unbuilt' },
    reader = createRequestReadSession(
      { connection, vaultId },
      {
        requestedHardScope: [root, unbuilt],
        currentSupplements: [],
        conversationId: 'chat',
        purpose: 'semantic_judgment',
        sink: { type: 'local' },
        queryEmbeddingSink: null,
        constraints: []
      }
    )
  readers.push(reader)
  const result = inspectReadingEvidence(reader, [], null)
  expect(result.inputs).toEqual([
    expect.objectContaining({ rootRef: root, state: 'selected', versionId: expect.any(String) }),
    expect.objectContaining({ rootRef: unbuilt, state: 'not_ready', versionId: null, reasonCode: 'SELECTED_REPRESENTATION_UNAVAILABLE' })
  ])
  expect(result.checks).toEqual([])
})

it.each([
  { pending: true, body: '', comment: '', state: 'not_ready' },
  { pending: false, body: '', comment: '', state: 'unread' },
  { pending: true, body: 'Actual already extracted page.', comment: '', state: 'unread' },
  { pending: true, body: '', comment: 'Actual human comment.', state: 'unread' }
] as const)('T059 native scan readiness respects actual pending work and available text: %j', async ({ pending, body, comment, state }) => {
  connection
    .prepare(
      "INSERT INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES('native-scan','Scan','file','library',1,1,1)"
    )
    .run()
  connection
    .prepare("INSERT INTO source_pages(source_id,page,need,status,updated_at) VALUES('native-scan',1,'scan',?,1)")
    .run(pending ? 'pending' : 'done')
  if (body)
    connection
      .prepare(
        "INSERT INTO source_segments(id,source_id,ordinal,kind,text,heading,locator,hash,created_at,updated_at) VALUES('extracted-page','native-scan',0,'paragraph',?,'','{}',?,1,1)"
      )
      .run(body, payloadHash(body))
  if (comment)
    connection
      .prepare(
        "INSERT INTO annotations(id,target_type,target_id,selector,motivation,body,created_at,updated_at) VALUES('scan-comment','source','native-scan','{}','commenting',?,1,1)"
      )
      .run(comment)
  const ref = { ...root, entityId: 'native-scan' },
    reader = createRequestReadSession(
      { connection, vaultId },
      {
        requestedHardScope: [ref],
        currentSupplements: [ref],
        conversationId: 'chat',
        purpose: 'semantic_judgment',
        sink: { type: 'local' },
        queryEmbeddingSink: null,
        constraints: []
      }
    )
  readers.push(reader)
  expect(reader.bindings).toMatchObject([{ kind: 'transient_snapshot', rootRef: ref, coverage: { pending } }])
  const candidates = selectedCandidates(reader, { type: 'items', sources: [ref.entityId], notes: [] }, {}, {}),
    inspection = inspectReadingEvidence(reader, [], { hits: [], availability: 'ready', method: 'lexical', reasonCodes: [] })
  expect(candidates.domainRoots).toEqual([ref])
  expect(candidates.roots.map((binding) => binding.rootRef)).toEqual(state === 'not_ready' ? [] : [ref])
  const result = await retrieve('Actual', { type: 'items', sources: [ref.entityId], notes: [] }, 8, {}, null, undefined, {
    readSession: reader
  })
  if (state === 'not_ready') expect(result).toMatchObject({ hits: [], availability: 'not_ready', method: 'none' })
  else expect(result.hits.map((hit) => hit.text)).toEqual(body ? [body] : comment ? [comment] : [])
  if (comment) expect(readAnnotationEvidence(reader, ref).units.map((unit) => unit.text)).toEqual([comment])
  expect(inspection.inputs).toMatchObject([
    {
      state: state === 'not_ready' ? 'not_ready' : 'selected',
      reading: { state, evidenceRefs: [] },
      lookup: { state: state === 'not_ready' ? 'not_ready' : 'not_hit' }
    }
  ])
  expect(inspection.lookup.sourceAbsence).toBe('unverified')
  expect(inspection.checks).toEqual([])
})

it('T059 a retrieved range stays unread until it belongs to the accepted transport, including questions without identifiers', () => {
  const reader = selectedReader('Explain the conditions'),
    hit = selectedHit(reader),
    snapshot = createCitationSnapshotter(reader)(hit),
    retrieval = { hits: [hit], availability: 'ready' as const, method: 'lexical' as const, reasonCodes: [] },
    prepared = inspectReadingEvidence(reader, [], retrieval),
    sent = inspectReadingEvidence(reader, [snapshot], retrieval)
  expect(prepared.version).toBe('answer-reading-inspection-v2')
  expect(prepared.inputs[0]).toMatchObject({
    reading: { state: 'unread', basis: 'accepted_transport', evidenceRefs: [] },
    lookup: { state: 'hit', returnedEvidenceCount: 1 }
  })
  expect(sent.inputs[0]).toMatchObject({
    reading: { state: 'read', basis: 'accepted_transport', evidenceRefs: [snapshot.ref] },
    lookup: { state: 'hit', returnedEvidenceCount: 1 }
  })
  expect(sent.checks).toEqual([
    expect.objectContaining({
      evidenceRef: snapshot.ref,
      textRange: snapshot.hit.evidence!.textRange,
      originalTextHash: snapshot.originalTextHash,
      identifiers: [],
      sourceAbsence: 'unverified'
    })
  ])
  expect(sent.checkState).toBe('partial')
  expect(sent.checkReasonCodes).toContain('NO_REQUESTED_IDENTIFIERS')
  expect(JSON.stringify(sent)).not.toContain(text)
  expect(Object.isFrozen(sent.inputs[0].reading.evidenceRefs)).toBe(true)
})

it.each(['ready', 'partial'] as const)(
  "T059 per-source reading, lookup and readiness do not inherit another source's hit (%s)",
  (availability) => {
    connection.exec(`
      INSERT INTO sources(id,title,kind,space,ai_excluded,accessed_at,created_at,updated_at)
      VALUES('other','Other','file','library',0,1,1,1),('unbuilt','Unbuilt','file','library',0,1,1,1)`)
    const other = { ...root, entityId: 'other' },
      unbuilt = { ...root, entityId: 'unbuilt' }
    publishSelectedCorpus(connection, vaultId, [
      {
        root,
        units: [{ nativeId: 'paragraph', text, location: { kind: 'page', page: 12, precision: 'unit', validationStatus: 'verified' } }]
      },
      {
        root: other,
        units: [
          {
            nativeId: 'other-paragraph',
            text: 'UNSENT_SOURCE_BODY',
            location: { kind: 'page', page: 1, precision: 'unit', validationStatus: 'verified' }
          }
        ]
      }
    ])
    const reader = createRequestReadSession(
      { connection, vaultId },
      {
        requestedHardScope: [root, other, unbuilt],
        currentSupplements: [],
        conversationId: 'chat',
        purpose: 'semantic_judgment',
        sink: { type: 'local' },
        queryEmbeddingSink: null,
        constraints: []
      }
    )
    readers.push(reader)
    const hit = selectedHit(reader),
      snapshot = createCitationSnapshotter(reader)(hit),
      result = inspectReadingEvidence(reader, [snapshot], { hits: [hit], availability, method: 'lexical', reasonCodes: [] }),
      input = (id: string) => result.inputs.find((item) => item.rootRef.entityId === id)!
    expect(result.lookup.state).toBe('hit')
    expect(input('source')).toMatchObject({
      reading: { state: 'read', evidenceRefs: [snapshot.ref] },
      lookup: { state: 'hit', returnedEvidenceCount: 1 }
    })
    expect(input('other')).toMatchObject({
      reading: { state: 'unread', evidenceRefs: [] },
      lookup: { state: availability === 'ready' ? 'not_hit' : 'unknown', returnedEvidenceCount: 0 }
    })
    expect(input('unbuilt')).toMatchObject({
      state: 'not_ready',
      reading: { state: 'not_ready', evidenceRefs: [] },
      lookup: { state: 'not_ready', returnedEvidenceCount: 0 }
    })
    expect(JSON.stringify(result)).not.toMatch(/UNSENT_SOURCE_BODY|Approval remains/)
  }
)

it('T059 accepted views and ranges keep distinct references without promoting them to whole-source comprehension', () => {
  const reader = selectedReader(),
    view = readEvidenceText(reader, root),
    capture = createCitationSnapshotter(reader),
    snapshots = [0, 12].map((start) => capture(selectedContextRangeHit(reader, view, view.units[0], start, start + 12))),
    result = inspectReadingEvidence(reader, snapshots, null)
  expect(result.inputs[0]).toMatchObject({
    reading: { state: 'read', evidenceRefs: snapshots.map((snapshot) => snapshot.ref) },
    lookup: { state: 'not_searched', returnedEvidenceCount: null }
  })
  expect(result.lookup.sourceAbsence).toBe('unverified')
  expect(result.checkState).toBe('partial')
  expect(result.checkReasonCodes).toContain('QUERY_PLAN_UNAVAILABLE')
  expect(result.checks.map((check) => ({ ref: check.evidenceRef, range: check.textRange, identifiers: check.identifiers }))).toEqual(
    snapshots.map((snapshot, index) => ({ ref: snapshot.ref, range: { start: index * 12, end: index * 12 + 12 }, identifiers: [] }))
  )
  expect(() => inspectReadingEvidence(reader, [structuredClone(snapshots[0])], null)).toThrow('UNOWNED_EVIDENCE_SNAPSHOT')
})

it('T059 a captured web DTO with the same navigation ID cannot mark a selected local source as read', () => {
  const reader = selectedReader(),
    web = createCitationSnapshotter()({ ...selectedHit(reader), parentType: 'web', url: 'https://example.org/unattested' }),
    result = inspectReadingEvidence(reader, [web], null)
  expect(result.inputs[0]).toMatchObject({
    reading: { state: 'unread', evidenceRefs: [] },
    lookup: { state: 'not_searched', returnedEvidenceCount: null }
  })
})
it('T059 preserves an actual accepted selected-range receipt without identifiers while semantic and source completeness remain unverified', () => {
  const reader = selectedReader('核查资料中的响应条件'),
    view = readEvidenceText(reader, root),
    snapshot = createCitationSnapshotter(reader)(selectedContextRangeHit(reader, view, view.units[0], 0, 12)),
    result = inspectReadingEvidence(reader, [snapshot], null)
  expect(result.checks).toEqual([
    expect.objectContaining({
      evidenceRef: snapshot.ref,
      versionId: snapshot.hit.evidence!.versionId,
      unitId: snapshot.hit.evidence!.unitId,
      textRange: { start: 0, end: 12 },
      identifiers: [],
      sourceAbsence: 'unverified'
    })
  ])
  expect(result.checkState).toBe('partial')
  expect(result.checkReasonCodes).toContain('NO_REQUESTED_IDENTIFIERS')
  expect(result.inputs[0].reading.state).toBe('read')
  expect(result.lookup.sourceAbsence).toBe('unverified')
})

it('T059 identifier checks explicitly preserve omitted requested fields when their metadata budget is exhausted', () => {
  const query = Array.from({ length: 65 }, (_, i) => 'XJ-' + String(i + 1).padStart(3, '0')).join('、'),
    reader = selectedReader(query),
    snapshot = createCitationSnapshotter(reader)(selectedHit(reader)),
    result = inspectReadingEvidence(reader, [snapshot], null)
  expect(reader.queryPlan!.identifiers).toHaveLength(65)
  expect(result.checkState).toBe('partial')
  expect(result.checkBudget).toEqual({ maxRanges: 256, maxIdentifiers: 64, skippedRanges: 0, skippedIdentifiers: 1 })
  expect(result.checks[0].identifiers).toHaveLength(64)
  expect(result.checkReasonCodes).toContain('IDENTIFIER_CHECK_LIMIT')
  expect(result.lookup.sourceAbsence).toBe('unverified')
})

it('T059 requested quoted phrases use their actual unquoted source text instead of identifier extraction', () => {
  const reader = selectedReader('核对“Approval remains”与“Not anywhere”'),
    snapshot = createCitationSnapshotter(reader)(selectedHit(reader)),
    result = inspectReadingEvidence(reader, [snapshot], null)
  expect(result.checkState).toBe('checked')
  expect(result.checks[0].identifiers).toEqual([
    { normalized: 'approval remains', state: 'present' },
    { normalized: 'not anywhere', state: 'not_contained' }
  ])
})

it('T059 a range inspection limit remains partial instead of treating the uninspected tail as absent', () => {
  const original = '前'.repeat(300) + 'XJ-001'
  publishSelectedCorpus(connection, vaultId, [
    {
      root,
      units: [
        { nativeId: 'paragraph', text: original, location: { kind: 'page', page: 12, precision: 'unit', validationStatus: 'verified' } }
      ]
    }
  ])
  const reader = selectedReader('查找 XJ-001'),
    view = readEvidenceText(reader, root),
    capture = createCitationSnapshotter(reader),
    snapshots = capture.many(
      selectedContextRangeHits(
        reader,
        view,
        Array.from({ length: 257 }, (_, start) => ({ unit: view.units[0], start, end: start + 1 }))
      )
    ),
    result = inspectReadingEvidence(reader, snapshots, null)
  expect(result.checks).toHaveLength(256)
  expect(result.checkState).toBe('partial')
  expect(result.checkBudget.skippedRanges).toBe(1)
  expect(result.checkReasonCodes).toContain('RANGE_CHECK_LIMIT')
  expect(result.lookup.sourceAbsence).toBe('unverified')
  expect(result.checks.every((check) => check.scope === 'checked_text_range' && check.sourceAbsence === 'unverified')).toBe(true)
})
