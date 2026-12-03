import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { v7 as uuidv7 } from 'uuid'
const env = vi.hoisted(() => ({
  dir: '',
  sends: 0,
  connection: null as Database.Database | null,
  orm: null as ReturnType<typeof drizzle> | null,
  close: new Set<(db: Database.Database) => void>()
}))
vi.mock('electron', () => ({
  app: {
    getPath: () => env.dir,
    getAppPath: () => process.cwd(),
    getVersion: () => 'fixture',
    getLocale: () => 'en',
    isPackaged: false,
    on() {},
    once() {}
  },
  ipcMain: { on() {}, handle() {} },
  BrowserWindow: { getAllWindows: () => [] },
  net: {
    fetch() {
      env.sends++
      throw new Error('NO_SUPPLEMENT_NETWORK_AUTHORIZED')
    }
  }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../../db', async (original) => ({
  ...(await original<object>()),
  getSqlite: () => env.connection,
  getDb: () => env.orm!,
  assetsDir: () => join(env.dir, 'vault', 'assets'),
  onDatabaseClosing: (listener: (db: Database.Database) => void) => {
    env.close.add(listener)
    return () => env.close.delete(listener)
  }
}))
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { chatStorage } from '../../ai/chatStorage'
import { publishSelectedCorpus } from '../../ai/__tests__/selectedRetrievalFixture'
import { createRequestReadSession } from '../../ai/requestReadSession'
import { readEvidenceText } from '../../ai/evidenceReader'
import { selectedContextHit } from '../../ai/selectedContext'
import { createMessageCitationLedger } from '../../ai/evidenceLedger'
import { createContextPlanner } from '../../ai/contextPlan'
import { controlledContextProfile } from '../../ai/__tests__/contextBudgetFixture'
import { createModelEvidenceCapture } from '../../ai/evidenceCapture'
import { captureEvidenceDependencies } from '../../ai/evidenceDependencies'
import { createRetrievalTrace } from '../../ai/retrievalTrace'
import type { QueryInput } from '../../ai/queryPlan'
import { beginChatTrace, readChatTrace } from '../traces'
import { inspectReadingEvidence } from '../evidence'
import { CoverageDiagnosticsReader } from '../coverageDiagnostics'
import { readRetainedRegisteredEvidence, readRetainedCitation } from '../evidenceStore'
import { hasFormalAcceptedSend, hasFormalCitationSend } from '../evidenceTransportStore'
import { readRetainedCitationLedger } from '../citationLedgerReadModel'
import { previewReexecution, registerReexecutionJob } from '../workService'
import { startJobs, stopJobsAndWait } from '../../jobs'
import { readCoverageSupplement } from '../retrievalService'
import { previewWork, confirmWork, workStatus } from '../evaluationService'
import { CoverageMatrixSchema, CoverageSupplementInputSchema } from '@shared/knowledgeCoverage'
import type { CoverageCell } from '@shared/knowledgeCoverage'

const vaultId = 'coverage-diagnostics-vault',
  roots = ['a', 'b', 'c'].map((entityId) => ({ vaultId, entityType: 'source' as const, entityId })),
  query = 'AAA-1的响应时间和保修期限；BBB-2的响应时间；CCC-3的响应时间',
  original = 'AAA-1 响应时间：4h；AAA-1 保修期限：12月'
let db: Database.Database, answerId: string
beforeEach(() => {
  answerId = uuidv7()
  env.dir = mkdtempSync(join(tmpdir(), 'jiwei-coverage-diagnostics-'))
  mkdirSync(join(env.dir, 'vault'))
  writeFileSync(
    join(env.dir, 'jiwei-config.json'),
    JSON.stringify({ dataDir: join(env.dir, 'vault'), vaults: [{ id: vaultId, path: join(env.dir, 'vault') }] })
  )
  db = openKnowledgeConnection(join(env.dir, 'vault', 'jiwei.db'))
  env.connection = db
  env.orm = drizzle(db)
  db.loadExtension(getLoadablePath())
  db.pragma('foreign_keys=ON')
  registerPayloadFunctions(db)
  migrate(drizzle(db), { migrationsFolder: 'resources/migrations' })
  db.prepare("INSERT INTO conversations(id,incognito,created_at,updated_at) VALUES('chat',0,1,1)").run()
  db.prepare(
    "INSERT INTO messages(id,conversation_id,role,content,status,created_at,updated_at) VALUES('question','chat','user',?,'done',1,1)"
  ).run(query)
  db.prepare(
    "INSERT INTO messages(id,conversation_id,role,content,context,status,created_at,updated_at) VALUES(?,'chat','assistant','','{\"userMessageId\":\"question\"}','streaming',2,2)"
  ).run(answerId)
  for (const root of roots)
    db.prepare("INSERT INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES(?,?,'file','library',1,1,1)").run(
      root.entityId,
      root.entityId === 'a' ? 'Untrusted title BBB-2 响应时间：99h' : 'Actual selected source'
    )
  publishSelectedCorpus(
    db,
    vaultId,
    roots.map((root, index) => ({
      root,
      units: [
        {
          nativeId: 'paragraph-' + root.entityId,
          text: index === 0 ? original : index === 1 ? 'BBB-2 响应时间：8h' : 'CCC-3 未保存字段值',
          location: { kind: 'page', page: 1, precision: 'unit', validationStatus: 'verified' }
        }
      ]
    }))
  )
})
afterEach(async () => {
  await stopJobsAndWait()
  vi.restoreAllMocks()
  for (const close of [...env.close]) close(db)
  env.close.clear()
  if (db.open) db.close()
  env.connection = null
  env.orm = null
  rmSync(env.dir, { recursive: true, force: true })
})
const owner = (connection = db) => new CoverageDiagnosticsReader({ connection, vaultId })
async function capture(
  options: {
    rejected?: boolean
    additional?: boolean
    conflicting?: boolean
    noSecondSend?: boolean
    queryInput?: QueryInput
    native?: boolean
  } = {}
) {
  const actualQuery = options.queryInput ?? { text: query }
  chatStorage(db).updateMessage('question', { content: actualQuery.text })
  if (options.conflicting)
    publishSelectedCorpus(
      db,
      vaultId,
      roots.map((root, index) => ({
        root,
        units: [
          {
            nativeId: 'conflict-' + root.entityId,
            text: index === 0 ? original : index === 1 ? 'AAA-1 响应时间：9h' : 'CCC-3 未保存字段值',
            location: { kind: 'page', page: 1, precision: 'unit', validationStatus: 'verified' }
          }
        ]
      }))
    )
  const chosenRoots = options.native ? [{ vaultId, entityType: 'source' as const, entityId: 'native-source' }] : roots
  if (options.native) {
    db.prepare(
      "INSERT INTO sources(id,title,kind,space,accessed_at,created_at,updated_at) VALUES('native-source','Actual native input','file','library',1,1,1)"
    ).run()
    db.prepare(
      "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES('native-segment','native-source',0,'paragraph','{}',?,?,1,1)"
    ).run(original, payloadHash(original))
  }
  const reader = createRequestReadSession(
      { connection: db, vaultId },
      {
        requestedHardScope: chosenRoots,
        currentSupplements: options.native ? chosenRoots : [],
        conversationId: 'chat',
        purpose: 'semantic_judgment',
        sink: { type: 'local' },
        queryEmbeddingSink: null,
        constraints: []
      },
      { query: actualQuery }
    ),
    storage = chatStorage(db),
    stop = storage.beginOutput(answerId, new AbortController()),
    trace = beginChatTrace(reader, answerId, payloadHash('controlled-diagnostics-config'), () => chosenRoots),
    ledger = createMessageCitationLedger(answerId, reader)
  try {
    const view = readEvidenceText(reader, chosenRoots[0])
    ledger.register(selectedContextHit(reader, view, view.units[0]))
    if (options.conflicting || options.additional) {
      // A second genuine selected range with a conflicting literal value.
      const other = readEvidenceText(reader, roots[1])
      ledger.register(selectedContextHit(reader, other, other.units[0]))
    }
    // Controlled recorded-channel observations exercise the diagnostic contract;
    // they do not claim installed retrieval/model engines or production quality.
    const channel = createRetrievalTrace(reader.requestId, { emit: trace.retrieval })!
    const facets = reader.queryPlan!.facets
    for (const facet of facets) {
      if (facet.question.includes('CCC-3')) {
        channel.emit({
          stage: 'execution',
          status: 'not_executed',
          data: { stages: ['channel'], scope: 'queries', queryIndices: [], facetIds: [facet.id], reasonCodes: ['QUERY_BUDGET_EXHAUSTED'] }
        })
        continue
      }
      const hit = facet.question.includes('AAA-1')
      channel.emit(
        {
          stage: 'channel',
          status: 'completed',
          data: {
            channel: 'keyword',
            operation: 'lexical',
            partition: 'selected',
            queryHash: payloadHash(facet.question),
            candidateScopeHash: payloadHash('controlled-scope'),
            facetIds: [facet.id],
            budget: 5,
            candidateTotal: hit ? 1 : 0,
            candidates: hit ? [{ key: 'chunk:' + view.units[0].identity.id, rank: 1, score: null }] : [],
            omitted: [],
            truncated: false,
            timingBasis: 'shared_lexical_batch',
            reasonCodes: []
          }
        },
        12
      )
      channel.emit({
        stage: 'selection',
        status: 'completed',
        data: {
          strategyVersion: 'controlled-observation',
          budget: 5,
          selected: [],
          omitted: [],
          facets: [{ id: facet.id, candidateCount: hit ? 1 : 0, selectedCount: hit ? 1 : 0, state: hit ? 'covered' : 'unmatched' }]
        }
      })
    }
    const evidence = options.noSecondSend ? ledger.evidence().slice(0, 1) : ledger.evidence(),
      messages = [
        {
          role: 'user' as const,
          content: ledger.text(1) + ((options.conflicting || options.additional) && !options.noSecondSend ? '\n' + ledger.text(2) : '')
        }
      ],
      record = createContextPlanner(controlledContextProfile('explicit-engineering-fixture'), trace.context).prepare({
        system: 'Controlled evidence input',
        manifestId: reader.durable?.context.manifestId,
        messages,
        evidence,
        built: { maxOutputTokens: 1024 }
      }),
      capture = createModelEvidenceCapture({
        prepared: () => ({ record, evidence, citationScopeId: answerId }),
        guard: reader.assertCurrent,
        onAttempt: (attempt) => {
          ledger.observe(attempt)
          trace.model(attempt)
        }
      })
    await capture.wrap(async () => new Response('', { status: options.rejected ? 400 : 200 }), 'openai')('https://fixture.invalid/model', {
      method: 'POST',
      body: JSON.stringify({ messages })
    })
    const inspection = inspectReadingEvidence(reader, ledger.acceptedSnapshots(), null),
      dependencies = captureEvidenceDependencies(reader, answerId, ledger.acceptedSnapshots()),
      citations = ledger.retain(ledger.citations('Controlled answer.[1]', () => true))
    expect(dependencies.completeness).toBe('complete')
    storage.updateMessage(answerId, {
      content: 'Controlled answer.[1]',
      citations: JSON.stringify(citations),
      context: JSON.stringify({
        ...JSON.parse(storage.message(answerId)!.context!),
        evidenceDependencies: dependencies,
        evidenceCoverage: { inputBasis: 'accepted_transport', readingInspection: inspection }
      })
    })
    const receipt = trace.finish(
      'done',
      citations.map((citation) => citation.n)
    )
    expect(receipt.retentionState).toBe('available')
    storage.updateMessage(answerId, {
      context: JSON.stringify({ ...JSON.parse(storage.message(answerId)!.context!), knowledgeTrace: receipt })
    })
    storage.finishOutput(answerId, { status: 'done' })
    expect(readChatTrace(db, vaultId, trace.runId).state).toBe('available')
    return { vaultId, runId: trace.runId }
  } finally {
    ledger.close()
    stop()
    reader.release()
  }
}

async function executeSupplement(input: { vaultId: string; runId: string }, cell: CoverageCell, source: (typeof roots)[number]) {
  const supplement = await readCoverageSupplement({ ...input, cellKey: cell.key, sourceRefs: [source] })
  if (!supplement.ok || supplement.data.state !== 'ready') throw new Error('ACTUAL_SUPPLEMENT_REQUEST_REQUIRED')
  const preview = await previewWork(supplement.data.request)
  if (!preview.ok) throw new Error(preview.error.code)
  expect(preview.data.actualTargets).toEqual([source])
  env.sends = 0
  registerReexecutionJob()
  const receipt = await confirmWork({ previewToken: preview.data.previewToken, idempotencyKey: uuidv7() })
  if (!receipt.ok) throw new Error(receipt.error.code)
  startJobs()
  await vi.waitFor(
    () => {
      const job = db.prepare('SELECT status,error FROM jobs WHERE id=?').get(receipt.data.jobId) as { status: string; error: string | null }
      if (job.status === 'failed') throw new Error(job.error ?? 'ACTUAL_SUPPLEMENT_FAILED')
      expect(job.status).toBe('done')
    },
    { timeout: 10_000, interval: 10 }
  )
  const status = await workStatus({ vaultId, jobId: receipt.data.jobId })
  if (!status.ok || 'kind' in status.data || !status.data.runId) throw new Error('ACTUAL_SUPPLEMENT_RUN_REQUIRED')
  const trace = readChatTrace(db, vaultId, status.data.runId)
  if (trace.state !== 'available' || !trace.payload.queryPlan) throw new Error('ACTUAL_SUPPLEMENT_TRACE_REQUIRED')
  expect(trace.payload.requestedScope?.hardScope).toEqual([source])
  expect(trace.payload.bindings.every((binding) => binding.rootRef.entityId === source.entityId)).toBe(true)
  expect(trace.payload.attempts).toEqual([])
  expect(env.sends).toBe(0)
  const executed = new Set(
      trace.payload.retrieval.flatMap((event) => (event.stage === 'channel' && event.status === 'completed' ? event.data.facetIds : []))
    ),
    facets = trace.payload.queryPlan.facets.filter((facet) => executed.has(facet.id))
  console.info(
    'ACTUAL_SUPPLEMENT_EXECUTION ' +
      JSON.stringify({
        cell: { object: cell.objectLabel, field: cell.field, facetId: cell.facetId },
        jobId: receipt.data.jobId,
        runId: status.data.runId,
        roots: trace.payload.bindings.map((binding) => binding.rootRef),
        facets: facets.map((facet) => ({ question: facet.question, fields: facet.requiredFields, focus: facet.focus })),
        modelAttempts: trace.payload.attempts.length,
        providerSends: env.sends
      })
  )
  return { trace, plan: trace.payload.queryPlan, facets, runId: status.data.runId }
}

it('projects actual accepted object/field ranges and keeps bounded not-hit, not-searched and unread independent from whole-source absence', async () => {
  const input = await capture(),
    before = db.prepare('SELECT total_changes() n').get(),
    result = owner().read(input)
  expect(result.state).toBe('available')
  expect(result.cells.filter((cell) => cell.objectLabel === 'aaa-1' && cell.fieldState === 'literal_witness').length).toBeGreaterThan(0)
  const a = result.cells.find((cell) => cell.objectLabel === 'aaa-1' && cell.field === '响应时间')!,
    b = result.cells.find((cell) => cell.objectLabel === 'bbb-2')!,
    c = result.cells.find((cell) => cell.objectLabel === 'ccc-3')!
  expect(a).toMatchObject({
    reading: 'read',
    lookup: 'hit',
    fieldState: 'literal_witness',
    witnesses: [{ rootRef: roots[0], textRange: { start: 0, end: original.length } }]
  })
  expect(b).toMatchObject({ reading: 'unread', lookup: 'not_hit', fieldState: 'not_supplied', witnesses: [], sourceAbsence: 'unverified' })
  expect(c).toMatchObject({ reading: 'unread', lookup: 'not_searched', sourceAbsence: 'unverified' })
  expect(result.sourceCompleteness).toBe('unknown')
  expect(result.answerSupport).toBe('unverified')
  expect(JSON.stringify(result)).not.toContain(original)
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
})
it('does not treat a rejected transport, matching untrusted title, copied scope receipt or current source text as accepted field evidence', async () => {
  const input = await capture({ rejected: true }),
    result = owner().read(input)
  expect(result.cells.every((cell) => cell.witnesses.length === 0 && cell.fieldState !== 'literal_witness')).toBe(true)
  expect(result.cells.find((cell) => cell.objectLabel === 'bbb-2')!.fieldState).not.toBe('literal_witness')
})
it('drops field witnesses if the real answer inspection belongs to another scope instead of relabeling old metadata as current evidence', async () => {
  const input = await capture(),
    storage = chatStorage(db),
    metadata = JSON.parse(storage.message(answerId)!.context!)
  metadata.evidenceCoverage.readingInspection.scope.queryPlanId = uuidv7()
  storage.updateMessage(answerId, { context: JSON.stringify(metadata) })
  const result = owner().read(input)
  expect(result.cells.every((cell) => cell.witnesses.length === 0)).toBe(true)
  expect(result.sources.every((source) => source.reading === 'unknown')).toBe(true)
})
it('reads an actually accepted uncited range from its message ledger without certifying it as a final answer citation', async () => {
  const input = await capture({ additional: true }),
    ledger = readRetainedCitationLedger(db, answerId).ledger!,
    second = ledger.entries.find((entry) => entry.citationNo === 2)!,
    before = db.prepare('SELECT total_changes() n').get(),
    range = readRetainedRegisteredEvidence(db, answerId, 2),
    message = chatStorage(db).message(answerId)!
  expect(JSON.parse(message.citations!)).toHaveLength(1)
  expect(range).toMatchObject({ acceptance: 'accepted_transport_member', originalText: 'BBB-2 响应时间：8h', rootRef: roots[1] })
  expect(hasFormalAcceptedSend(db, answerId, 2, second.target, range.selected)).toBe(true)
  expect(hasFormalAcceptedSend(db, answerId, 2, second.target, { ...range.selected, unitId: uuidv7() })).toBe(false)
  expect(hasFormalCitationSend(db, answerId, 2, second.target)).toBe(false)
  expect(
    owner()
      .read(input)
      .cells.find((cell) => cell.objectLabel === 'bbb-2')
  ).toMatchObject({ fieldState: 'literal_witness', reading: 'read' })
  expect(() => readRetainedCitation(db, answerId, { ...JSON.parse(message.citations!)[0], n: 2 })).toThrow('EVIDENCE_NOT_IN_MESSAGE')
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
})
it.each(['graph_free', 'partial', 'invalid_ancestor', 'foreign_graph_owner'] as const)(
  'strictly rejects accepted range reads with %s dependencies instead of using the explicit-local-save exception',
  async (change) => {
    const input = await capture({ additional: true }),
      storage = chatStorage(db),
      metadata = JSON.parse(storage.message(answerId)!.context!)
    expect(readRetainedRegisteredEvidence(db, answerId, 2).acceptance).toBe('accepted_transport_member')
    if (change === 'graph_free') delete metadata.evidenceDependencies
    else if (change === 'partial') metadata.evidenceDependencies.completeness = 'partial'
    else if (change === 'invalid_ancestor') metadata.evidenceDependencies.dependencies[0].state = 'expired'
    else {
      metadata.evidenceDependencies.artifactRef = uuidv7()
      for (const dependency of metadata.evidenceDependencies.dependencies)
        dependency.artifactRef = metadata.evidenceDependencies.artifactRef
    }
    storage.updateMessage(answerId, { context: JSON.stringify(metadata) })
    expect(() => readRetainedRegisteredEvidence(db, answerId, 2)).toThrow('EVIDENCE_DEPENDENCIES_UNAVAILABLE')
    expect(owner().read(input)).toMatchObject({ state: 'not_collected', cells: [], total: { state: 'unknown', value: null } })
  }
)
it.each(['textRange', 'nativeRefs'] as const)(
  'rejects a copied accepted selection whose %s differs from actual recorded range/transport context',
  async (change) => {
    await capture({ additional: true })
    const range = readRetainedRegisteredEvidence(db, answerId, 2),
      selected = structuredClone(range.selected)
    if (change === 'textRange') selected.textRange = { start: selected.textRange!.start + 1, end: selected.textRange!.end + 1 }
    else selected.nativeRefs = selected.nativeRefs.map((span) => ({ ...span, location: { ...span.location, precision: 'unknown' } }))
    expect(hasFormalAcceptedSend(db, answerId, 2, range.evidenceRef, selected)).toBe(false)
  }
)
it('leaves historical accepted ranges without an actual inspection receipt unknown instead of repairing them from a current source', async () => {
  const input = await capture({ additional: true }),
    storage = chatStorage(db),
    metadata = JSON.parse(storage.message(answerId)!.context!)
  metadata.evidenceCoverage.readingInspection.checks = []
  metadata.evidenceCoverage.readingInspection.checkState = 'not_checked'
  storage.updateMessage(answerId, { context: JSON.stringify(metadata) })
  expect(() => readRetainedRegisteredEvidence(db, answerId, 2)).toThrow('EVIDENCE_NOT_ACCEPTED')
  expect(
    owner()
      .read(input)
      .cells.every((cell) => !cell.witnesses.length && cell.fieldState === 'unknown')
  ).toBe(true)
})
it('reads the exact retained uncited witness body through a fresh actual cell proof without adding pins, queries or writes', async () => {
  const input = await capture({ additional: true }),
    cell = owner()
      .read(input)
      .cells.find((cell) => cell.objectLabel === 'bbb-2')!,
    witness = cell.witnesses[0],
    before = db.prepare('SELECT total_changes() n').get(),
    result = owner().witness({ ...input, cellKey: cell.key, witness })
  expect(result).toMatchObject({
    state: 'available',
    text: 'BBB-2 响应时间：8h',
    witness,
    textBasis: 'retained_registered_range',
    sourceCompleteness: 'unknown'
  })
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
})
it('opens an actually retained native snapshot range with no SourceIR nativeRefs instead of manufacturing a durable source version', async () => {
  const input = await capture({ native: true }),
    cell = owner()
      .read(input)
      .cells.find((cell) => cell.fieldState === 'literal_witness')!,
    witness = cell.witnesses[0]
  expect(witness.nativeRefs).toEqual([])
  expect(db.prepare('SELECT id FROM representation_revisions WHERE id=?').get(witness.versionId)).toBeUndefined()
  expect(owner().witness({ ...input, cellKey: cell.key, witness })).toMatchObject({
    state: 'available',
    witness,
    text: original,
    sourceCompleteness: 'unknown'
  })
})
it('rejects forged witness cells, native ranges and hashes and never revives an old body after source revocation', async () => {
  const input = await capture(),
    cell = owner()
      .read(input)
      .cells.find((cell) => cell.fieldState === 'literal_witness')!,
    witness = cell.witnesses[0]
  for (const changed of [
    { ...witness, textRange: { start: witness.textRange.start + 1, end: witness.textRange.end + 1 } },
    { ...witness, evidenceRef: { ...witness.evidenceRef, contentHash: 'f'.repeat(64) } },
    {
      ...witness,
      nativeRefs: witness.nativeRefs.map((span) => ({ ...span, location: { ...span.location, precision: 'unknown' as const } }))
    }
  ])
    expect(owner().witness({ ...input, cellKey: cell.key, witness: changed })).toMatchObject({
      state: 'not_collected',
      text: null,
      witness: null
    })
  expect(owner().witness({ ...input, cellKey: 'f'.repeat(64), witness })).toMatchObject({ state: 'not_collected', text: null })
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='a'").run()
  expect(owner().witness({ ...input, cellKey: cell.key, witness })).toMatchObject({ state: 'restricted', text: null, witness: null })
})
it('keeps conflicting accepted uncited field values separate instead of choosing the final cited value', async () => {
  const input = await capture({ conflicting: true }),
    result = owner().read(input),
    cell = result.cells.find((cell) => cell.objectLabel === 'aaa-1' && cell.field === '响应时间')!
  expect(cell).toMatchObject({ fieldState: 'conflict', reading: 'read' })
  expect(cell.witnesses).toHaveLength(2)
  expect(new Set(cell.witnesses.map((witness) => witness.rootRef.entityId))).toEqual(new Set(['a', 'b']))
})
it('denies foreign-message and unsent registered ranges without creating a generic body-read permission', async () => {
  await capture({ additional: true, noSecondSend: true })
  expect(() => readRetainedRegisteredEvidence(db, answerId, 2)).toThrow('EVIDENCE_NOT_ACCEPTED')
  const metadata = chatStorage(db).message(answerId)!.context!
  db.prepare(
    "INSERT INTO messages(id,conversation_id,role,content,context,status,created_at,updated_at) VALUES('other-answer','chat','assistant','',?,'done',3,3)"
  ).run(metadata)
  expect(() => readRetainedRegisteredEvidence(db, 'other-answer', 1)).toThrow()
})
it.each(['retired', 'revoked', 'context_ended'] as const)(
  'denies a previously readable accepted uncited range when its real owner is %s',
  async (state) => {
    await capture({ additional: true })
    expect(readRetainedRegisteredEvidence(db, answerId, 2).acceptance).toBe('accepted_transport_member')
    if (state === 'retired')
      db.prepare("UPDATE citation_entries SET retired=1 WHERE scope_type='message' AND scope_id=? AND citation_no=2").run(answerId)
    else if (state === 'revoked') db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='b'").run()
    else db.prepare("UPDATE conversations SET deleted_at=3 WHERE id='chat'").run()
    expect(() => readRetainedRegisteredEvidence(db, answerId, 2)).toThrow()
  }
)
it('keeps expired traces and foreign conversation contexts unavailable without returning known zero counts', async () => {
  const input = await capture()
  expect(owner().read({ ...input, conversationId: 'foreign-conversation' })).toMatchObject({
    state: 'restricted',
    cells: [],
    sources: [],
    total: { state: 'unknown', value: null }
  })
  db.prepare("UPDATE rag_runs SET availability='expired' WHERE id=?").run(input.runId)
  expect(owner().read(input)).toMatchObject({ state: 'expired', cells: [], sources: [], total: { state: 'unknown', value: null } })
  expect(owner().resources(input)).toMatchObject({ state: 'expired', rows: [], total: { state: 'unknown', value: null } })
})
it('retains missing historical range bytes as unknown and never substitutes a later current body', async () => {
  const input = await capture()
  db.prepare('DELETE FROM derived_payloads WHERE id IN (SELECT body_payload_id FROM evidence_snapshots)').run()
  const result = owner().read(input)
  expect(result.cells.every((cell) => !cell.witnesses.length && cell.fieldState === 'unknown')).toBe(true)
  expect(result.cells.find((cell) => cell.objectLabel === 'aaa-1')!.reading).toBe('unknown')
})
it('exposes only measured independent duration and input-count observations, without summing shared batches or claiming provider usage or cost', async () => {
  const input = await capture(),
    before = db.prepare('SELECT total_changes() n').get(),
    result = owner().resources(input),
    channels = result.rows.filter((row) => row.stage === 'channel'),
    metadata = result.rows.find((row) => row.stage === 'selection')!
  expect(channels.length).toBeGreaterThan(1)
  expect(
    channels.every((row) => row.durationMs.state === 'known' && row.durationMs.value === 12 && row.timingBasis === 'shared_lexical_batch')
  ).toBe(true)
  expect(metadata.durationMs.state).toBe('unknown')
  expect(result.rows.find((row) => row.kind === 'context')!.tokenLedger.length).toBeGreaterThan(0)
  expect(result.rows.find((row) => row.kind === 'transport')!.durationMs.state).toBe('known')
  expect(
    result.rows.every((row) => row.startMs.state === 'unknown' && row.actualUsage.state === 'unknown' && row.cost.state === 'unknown')
  ).toBe(true)
  expect(result).toMatchObject({
    elapsedMs: { state: 'unknown', value: null },
    cpu: { state: 'unknown' },
    memoryBytes: { state: 'unknown' },
    cost: { state: 'unknown', value: null }
  })
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
})
it('binds source/field pagination and resource pagination to separate actual read states and supports a genuine readonly reopen without pins', async () => {
  const input = await capture(),
    first = owner().read({ ...input, pageSize: 1 }),
    next = owner().read({ ...input, pageSize: 1, cursor: first.nextCursor! })
  expect(next.cells[0].key).not.toBe(first.cells[0].key)
  expect(() => owner().resources({ ...input, pageSize: 1, cursor: first.nextCursor! })).toThrow()
  const readonly = openKnowledgeConnection(join(env.dir, 'vault', 'jiwei.db'), { readonly: true })
  try {
    const before = readonly.prepare('SELECT total_changes() n').get(),
      pins = readonly.prepare('SELECT count(*) n FROM index_pins').get()
    expect(
      owner(readonly)
        .read(input)
        .cells.some((cell) => cell.fieldState === 'literal_witness')
    ).toBe(true)
    expect(owner(readonly).resources(input).rows.length).toBeGreaterThan(0)
    expect(owner(readonly).supplement({ ...input, cellKey: first.cells[0].key, sourceRefs: [roots[0]] })).toMatchObject({
      state: 'blocked',
      request: null,
      reasonCodes: ['CURRENT_WRITABLE_OWNER_REQUIRED']
    })
    expect(readonly.prepare('SELECT total_changes() n').get()).toEqual(before)
    expect(readonly.prepare('SELECT count(*) n FROM index_pins').get()).toEqual(pins)
  } finally {
    chatStorage(readonly).close()
    readonly.close()
  }
})
it('returns an exact source-limited retrieval request that enters the existing preview owner without executing retrieval, a model or a job', async () => {
  const input = await capture(),
    cell = owner()
      .read(input)
      .cells.find((cell) => cell.objectLabel === 'bbb-2')!,
    before = db.prepare('SELECT total_changes() n').get(),
    jobs = db.prepare('SELECT count(*) n FROM jobs').get(),
    request = owner().supplement({ ...input, cellKey: cell.key, sourceRefs: [roots[1]] })
  expect(request).toMatchObject({
    state: 'ready',
    request: {
      includeAnswer: false,
      origin: { type: 'coverage', originRunId: input.runId, cellKey: cell.key },
      scope: { hardScope: [roots[1]] }
    }
  })
  if (request.state !== 'ready') throw new Error('Expected actual request')
  expect(request.request.origin).not.toHaveProperty('query')
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
  const preview = await previewReexecution({ connection: db, vaultId }, 'matrix-reviewer', request.request)
  expect(preview.actualTargets).toEqual([roots[1]])
  expect(preview.work).toEqual(request.request)
  expect(db.prepare('SELECT count(*) n FROM jobs').get()).toEqual(jobs)
  expect(preview.cost.state).toBe('unknown')
})
it.each([
  { object: 'bbb-2', sourceIndex: 1, question: query },
  { object: 'aaa-1', sourceIndex: 0, question: query },
  { object: 'bbb-2', sourceIndex: 1, question: '比较 AAA-1 和 BBB-2 的响应时间和保修期限' }
])(
  'executes a real supplementary work job only for the clicked $object and field in $question',
  async ({ object, sourceIndex, question }) => {
    const input = await capture({ queryInput: { text: question } }),
      originalTrace = readChatTrace(db, vaultId, input.runId),
      cell = owner()
        .read(input)
        .cells.find((value) => value.objectLabel === object && value.field === '响应时间')!
    expect(cell).toBeDefined()
    const { trace, plan, facets, runId } = await executeSupplement(input, cell, roots[sourceIndex])
    expect(facets).toHaveLength(1)
    expect(facets[0]).toMatchObject({ question: `${object}\n响应时间`, requiredFields: ['响应时间'], focus: object })
    const queries = trace.payload.retrieval.flatMap((event) =>
      event.stage === 'channel' && event.status === 'completed' && event.data.operation === 'lexical' ? [event.data.queryText] : []
    )
    expect(queries.length).toBeGreaterThan(0)
    expect(queries.every((query) => query === facets[0].question)).toBe(true)
    expect(plan.originalQuery).toBe(question)
    if (originalTrace.state !== 'available' || !originalTrace.payload.queryPlan) throw new Error('Original plan required')
    expect(plan.facets.slice(0, -1).map(({ question, requiredFields }) => ({ question, requiredFields }))).toEqual(
      originalTrace.payload.queryPlan.facets.map(({ question, requiredFields }) => ({ question, requiredFields }))
    )
    expect(plan.facets.every((facet) => facet.id !== cell.facetId)).toBe(true)
    const notExecuted = trace.payload.retrieval.flatMap((event) =>
      event.stage === 'execution' && event.status === 'not_executed' ? event.data.facetIds : []
    )
    expect(notExecuted).toEqual(expect.arrayContaining(plan.facets.slice(0, -1).map((facet) => facet.id)))
    expect(trace.payload.retrieval.some((event) => event.stage === 'finish' && (event.data.returnedCount ?? 0) > 0)).toBe(true)
    const matrix = owner().read({ vaultId, runId })
    expect(
      matrix.cells
        .filter((cell) => plan.facets.slice(0, -1).some((facet) => facet.id === cell.facetId))
        .every((cell) => cell.lookup === 'not_searched')
    ).toBe(true)
    expect(matrix.cells.find((cell) => cell.facetId === facets[0].id)).toMatchObject({ field: '响应时间', lookup: 'hit' })
    const resources = owner().resources({ vaultId, runId })
    expect(resources.state).toBe('available')
    expect(resources.rows.some((row) => row.stage === 'supplement' && row.durationMs.state === 'known')).toBe(true)
    expect(resources.rows.every((row) => row.cost.state === 'unknown' && row.actualUsage.state === 'unknown')).toBe(true)
    expect(resources.elapsedMs.state).toBe('unknown')
  },
  20_000
)
it.each([
  { question: query, object: 'aaa-1', field: '响应时间', subject: 'aaa-1' },
  { question: '机器人如何约束保修和维护周期？', object: '机器人如何约束保修和维护周期？', field: '保修', subject: '机器人' }
])(
  'supports a second real supplementary query from the newly recorded focused cell for $object',
  async ({ question, object, field, subject }) => {
    const input = await capture({ queryInput: { text: question } }),
      cell = owner()
        .read(input)
        .cells.find((cell) => cell.objectLabel === object && cell.field === field)!,
      first = await executeSupplement(input, cell, roots[0]),
      next = owner()
        .read({ vaultId, runId: first.runId })
        .cells.find((cell) => cell.facetId === first.facets[0].id)!
    const second = await executeSupplement({ vaultId, runId: first.runId }, next, roots[0])
    expect(second.runId).not.toBe(first.runId)
    expect(second.facets).toHaveLength(1)
    expect(second.facets[0]).toMatchObject({ question: first.facets[0].question, requiredFields: [field] })
    expect(second.facets[0].question).toContain(subject)
    expect(second.facets[0].question).toContain(field)
    expect(second.facets[0].question).not.toContain('维护周期')
    expect(second.plan.originalQuery).toBe(question)
  },
  20_000
)
it('preserves the actual inherited negative/time conditions for a follow-up supplement', async () => {
  const previous = { ref: uuidv7(), text: '截至2026年，AAA-1不得承担额外费用，其响应时间是多少？不要使用已废止版本。' },
    current = '它的保修期限呢？',
    input = await capture({ queryInput: { ref: uuidv7(), text: current, previous } }),
    cell = owner().read(input).cells[0],
    { plan, facets } = await executeSupplement(input, cell, roots[0])
  expect(plan.originalQuery).toBe(current)
  expect(plan.previousQuery).toMatchObject(previous)
  expect(plan.constraints).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ type: 'time', sourceQueryRef: previous.ref, value: expect.stringContaining('截至2026年') }),
      expect.objectContaining({ type: 'negated_fact', sourceQueryRef: previous.ref, value: expect.stringContaining('不得承担额外费用') }),
      expect.objectContaining({ type: 'time', sourceQueryRef: previous.ref, value: '不要使用已废止版本。' })
    ])
  )
  expect(facets).toHaveLength(1)
  expect(facets[0].requiredFields).toEqual([cell.field])
})
it('does not import an unrelated prior question into an independent bounded supplement', async () => {
  const input = await capture({
      queryInput: { ref: uuidv7(), text: 'BBB-2的响应时间', previous: { ref: uuidv7(), text: 'UNRELATED-PRIOR-SENTINEL 是什么？' } }
    }),
    cell = owner().read(input).cells[0],
    { plan } = await executeSupplement(input, cell, roots[1])
  expect(plan.originalQuery).toBe('BBB-2的响应时间')
  expect(plan.relation).toBe('independent')
  expect(JSON.stringify([plan.facets, plan.constraints, plan.queryVariants])).not.toContain('UNRELATED-PRIOR-SENTINEL')
})
it('recomputes the retained cell, source subset and context at the preview boundary instead of trusting a copied request', async () => {
  const input = await capture(),
    cell = owner()
      .read(input)
      .cells.find((value) => value.objectLabel === 'bbb-2')!,
    supplement = owner().supplement({ ...input, cellKey: cell.key, sourceRefs: [roots[1]] })
  if (supplement.state !== 'ready') throw new Error('Expected actual request')
  const request = supplement.request,
    opened = { connection: db, vaultId }
  await expect(
    previewReexecution(opened, 'matrix-reviewer', {
      ...request,
      origin: { type: 'coverage', originRunId: input.runId, cellKey: 'f'.repeat(64) }
    })
  ).rejects.toThrow('COVERAGE_CELL_NOT_IN_RECORDED_PLAN')
  await expect(
    previewReexecution(opened, 'matrix-reviewer', {
      ...request,
      scope: { ...request.scope, hardScope: null }
    })
  ).rejects.toThrow('SUPPLEMENT_SOURCE_SELECTION_REQUIRED')
  await expect(
    previewReexecution(opened, 'matrix-reviewer', {
      ...request,
      scope: { ...request.scope, hardScope: [{ ...roots[1], entityId: 'outside-record' }] }
    })
  ).rejects.toThrow('SUPPLEMENT_OUTSIDE_RECORDED_SCOPE')
  await expect(
    previewReexecution(opened, 'matrix-reviewer', {
      ...request,
      scope: { ...request.scope, conversationId: null }
    })
  ).rejects.toThrow('ORIGINAL_SCOPE_CONFLICT')
  expect(db.prepare('SELECT count(*) n FROM jobs').get()).toEqual({ n: 0 })
})
it.each(['expired', 'revoked'] as const)('blocks supplementary confirmation after the parent trace becomes %s', async (change) => {
  const input = await capture(),
    cell = owner()
      .read(input)
      .cells.find((value) => value.objectLabel === 'bbb-2')!,
    supplement = await readCoverageSupplement({ ...input, cellKey: cell.key, sourceRefs: [roots[1]] })
  if (!supplement.ok || supplement.data.state !== 'ready') throw new Error('Expected actual request')
  const preview = await previewWork(supplement.data.request)
  if (!preview.ok) throw new Error(preview.error.code)
  if (change === 'expired') db.prepare("UPDATE rag_runs SET availability='expired' WHERE id=?").run(input.runId)
  else db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='a'").run()
  const confirmed = await confirmWork({ previewToken: preview.data.previewToken, idempotencyKey: uuidv7() })
  expect(confirmed.ok).toBe(false)
  expect(db.prepare('SELECT count(*) n FROM jobs').get()).toEqual({ n: 0 })
  expect(env.sends).toBe(0)
})
it('fails an already queued supplementary job before retrieval when its retained parent expires', async () => {
  const input = await capture(),
    cell = owner()
      .read(input)
      .cells.find((value) => value.objectLabel === 'bbb-2')!,
    supplement = await readCoverageSupplement({ ...input, cellKey: cell.key, sourceRefs: [roots[1]] })
  if (!supplement.ok || supplement.data.state !== 'ready') throw new Error('Expected actual request')
  const preview = await previewWork(supplement.data.request)
  if (!preview.ok) throw new Error(preview.error.code)
  registerReexecutionJob()
  const receipt = await confirmWork({ previewToken: preview.data.previewToken, idempotencyKey: uuidv7() })
  if (!receipt.ok) throw new Error(receipt.error.code)
  const before = db.prepare('SELECT count(*) n FROM rag_runs').get()
  db.prepare("UPDATE rag_runs SET availability='expired' WHERE id=?").run(input.runId)
  startJobs()
  await vi.waitFor(
    () => {
      expect(db.prepare('SELECT status FROM jobs WHERE id=?').get(receipt.data.jobId)).toEqual({ status: 'failed' })
    },
    { timeout: 5000, interval: 10 }
  )
  expect(db.prepare('SELECT count(*) n FROM rag_runs').get()).toEqual(before)
  expect(env.sends).toBe(0)
})
it('rejects forged cells, out-of-record sources, foreign vaults and unauthorized/expired traces without showing old bodies or counts', async () => {
  const input = await capture(),
    cell = owner().read(input).cells[0]
  expect(owner().supplement({ ...input, cellKey: 'f'.repeat(64), sourceRefs: [roots[0]] })).toMatchObject({ state: 'blocked' })
  expect(owner().supplement({ ...input, cellKey: cell.key, sourceRefs: [{ ...roots[0], entityId: 'unknown' }] })).toMatchObject({
    state: 'blocked',
    reasonCodes: ['SUPPLEMENT_OUTSIDE_RECORDED_SCOPE']
  })
  expect(() => owner().read({ ...input, vaultId: 'other' })).toThrow('WRONG_VAULT')
  expect(
    CoverageSupplementInputSchema.safeParse({ ...input, cellKey: cell.key, sourceRefs: [{ ...roots[0], vaultId: 'other' }] }).success
  ).toBe(false)
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='a'").run()
  expect(owner().read(input)).toMatchObject({ state: 'restricted', cells: [], sources: [], total: { state: 'unknown', value: null } })
  expect(owner().resources(input)).toMatchObject({ state: 'restricted', rows: [], total: { state: 'unknown' } })
  expect(CoverageMatrixSchema.safeParse({ ...owner().read(input), total: { state: 'known', value: 0 } }).success).toBe(false)
})
