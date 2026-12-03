import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { v7 as uuidv7 } from 'uuid'
import { assertReviewPayloadOwnership } from './reviewPayloadOwnershipFixture'
const env = vi.hoisted(() => ({
  dir: '',
  connection: null as Database.Database | null,
  orm: null as ReturnType<typeof drizzle> | null,
  close: new Set<(db: Database.Database) => void>(),
  sends: [] as string[],
  output: ''
}))
vi.mock('electron', () => ({
  app: {
    getPath: () => env.dir,
    getAppPath: () => process.cwd(),
    getLocale: () => 'en',
    getVersion: () => '0.14.22',
    isPackaged: false,
    on() {},
    once() {}
  },
  ipcMain: { on() {}, handle() {} },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: {},
  safeStorage: { decryptString: (bytes: Buffer) => bytes.toString() },
  net: {
    fetch: async (_url: unknown, init?: RequestInit) => {
      env.sends.push(String(init?.body))
      const chunk = (delta: object, finish_reason: string | null) =>
        'data: ' +
        JSON.stringify({
          id: 'controlled-claim-completion',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'deepseek-flash',
          choices: [{ index: 0, delta, finish_reason }]
        }) +
        '\n\n'
      return new Response(chunk({ content: env.output }, null) + chunk({}, 'stop') + 'data: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' }
      })
    }
  }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../../db', async (original) => ({
  ...(await original<object>()),
  getSqlite: () => env.connection,
  getDb: () => env.orm,
  assetsDir: () => join(env.dir, 'vault', 'assets'),
  onDatabaseClosing: (listener: (db: Database.Database) => void) => {
    env.close.add(listener)
    return () => env.close.delete(listener)
  }
}))
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../../db/derivedPayloads'
import { emit } from '../../../events'
import { installKnowledgeLifecycle } from '../lifecycle'
import { enforceTraceRetention } from '../retention'
import { chatStorage } from '../../ai/chatStorage'
import { publishSelectedCorpus } from '../../ai/__tests__/selectedRetrievalFixture'
import { createRequestReadSession } from '../../ai/requestReadSession'
import { readEvidenceText } from '../../ai/evidenceReader'
import { selectedContextHit } from '../../ai/selectedContext'
import { createMessageCitationLedger } from '../../ai/evidenceLedger'
import { createContextPlanner } from '../../ai/contextPlan'
import { controlledContextProfile } from '../../ai/__tests__/contextBudgetFixture'
import { createModelEvidenceCapture } from '../../ai/evidenceCapture'
import { startJobs, stopJobsAndWait } from '../../jobs'
import { previewReexecution, confirmReexecution, registerReexecutionJob } from '../workService'
import { captureEvidenceDependencies } from '../../ai/evidenceDependencies'
import { createRetrievalTrace } from '../../ai/retrievalTrace'
import type { QueryInput } from '../../ai/queryPlan'
import { beginChatTrace, readChatTrace } from '../traces'
import { inspectReadingEvidence } from '../evidence'
import { saveManualDraftsIn, readManualDraftsIn } from '../manualDrafts'
import { initialClaimReviewDraft } from '@shared/knowledgeClaimDraft'

const vaultId = 'claim-review-vault',
  roots = ['a', 'b', 'c'].map((entityId) => ({ vaultId, entityType: 'source' as const, entityId })),
  query = 'AAA-1的响应时间和保修期限；BBB-2的响应时间；CCC-3的响应时间',
  original = 'AAA-1 响应时间：4h；AAA-1 保修期限：12月'
let db: Database.Database, answerId: string
beforeEach(async () => {
  await stopJobsAndWait()
  env.sends = []
  env.output = JSON.stringify({ verdict: 'supported', note: '机器依据受控输入给出的建议' })
  answerId = uuidv7()
  env.dir = mkdtempSync(join(tmpdir(), 'jiwei-claim-review-'))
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
async function capture(
  options: {
    rejected?: boolean
    additional?: boolean
    conflicting?: boolean
    noSecondSend?: boolean
    queryInput?: QueryInput
    native?: boolean
    longText?: string
  } = {}
) {
  const actualQuery = options.queryInput ?? { text: query }
  chatStorage(db).updateMessage('question', { content: actualQuery.text })
  if (options.conflicting || options.longText)
    publishSelectedCorpus(
      db,
      vaultId,
      roots.map((root, index) => ({
        root,
        units: [
          {
            nativeId: 'conflict-' + root.entityId,
            text: index === 0 ? (options.longText ?? original) : index === 1 ? 'AAA-1 响应时间：9h' : 'CCC-3 未保存字段值',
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
const context = (value = '4h') => ({
  entity: { state: 'known' as const, text: 'AAA-1', origin: 'human' as const },
  field: { state: 'known' as const, text: '响应时间', origin: 'human' as const },
  value: { state: 'known' as const, text: value, origin: 'human' as const },
  condition: { state: 'known' as const, text: '保修期内', origin: 'human' as const },
  version: { state: 'known' as const, text: '2026版', origin: 'human' as const },
  effectiveTime: { state: 'range' as const, from: '2026-01-01', to: '2026-12-31', origin: 'human' as const }
})
async function service() {
  const module = await import('../claims').catch(() => null)
  expect(module?.ClaimReviewService).toBeTypeOf('function')
  return new module!.ClaimReviewService({ connection: db, vaultId }, 'reviewer')
}
async function createInput() {
  await capture()
  return {
    action: 'create_claim' as const,
    messageId: answerId,
    answerHash: payloadHash('Controlled answer.[1]'),
    range: { start: 0, end: 'Controlled answer.'.length },
    context: context(),
    evidence: [{ citationNo: 1, quoteRange: { start: 0, end: original.length } }]
  }
}
const confirm = (previewToken: string, idempotencyKey = uuidv7()) => ({ previewToken, idempotencyKey })
it('keeps generic conflict adjudication independent from support verdicts and binds its own version plus actual semantic changes', async () => {
  const input = await createInput(),
    { ClaimReviewService, readConflictGovernanceIn } = await import('../claims'),
    { previewGovernance, confirmGovernance } = await import('../governanceService'),
    actor = (await import('../../device')).userId(),
    opened = { connection: db, vaultId },
    owner = new ClaimReviewService(opened, actor),
    left = owner.confirm(confirm(owner.preview(input).previewToken)),
    right = owner.confirm(confirm(owner.preview({ ...input, context: context('8h') }).previewToken)),
    group = owner.confirm(confirm(owner.preview({ action: 'compare_claims', claimIds: [left.subject.id, right.subject.id] }).previewToken))
  owner.confirm(
    confirm(
      owner.preview({
        action: 'human_conclusion',
        subject: group.subject,
        expectedVersion: 0,
        verdict: 'supported',
        note: 'A separate evidence-support annotation'
      }).previewToken
    )
  )
  const action = {
      type: 'conflict_review' as const,
      vaultId,
      groupId: group.subject.id,
      conclusion: 'confirmed' as const,
      expectedVersion: 0,
      reason: 'Human confirmed the recorded conflict'
    },
    preview = await previewGovernance(action)
  expect(preview).toMatchObject({ ok: true, data: { action } })
  expect(db.prepare('SELECT count(*) n FROM conflict_governance_events').get()).toEqual({ n: 0 })
  if (!preview.ok) throw new Error(preview.error.code)
  const confirmation = confirm(preview.data.previewToken),
    result = await confirmGovernance(confirmation)
  expect(result).toMatchObject({ ok: true, data: { changedIds: [group.subject.id], sequence: 1 } })
  expect(await confirmGovernance(confirmation)).toEqual(result)
  expect(owner.read({ messageId: answerId }).conflicts[0]).toMatchObject({ humanConclusions: [{ verdict: 'supported' }], version: 1 })
  expect(readConflictGovernanceIn(opened, actor, group.subject.id)).toMatchObject({
    version: 1,
    semanticVersion: 1,
    humanReview: { conclusion: 'confirmed', reason: action.reason }
  })
  const { governanceView } = await import('../governanceView'),
    beforeRead = db.prepare('SELECT total_changes() n').get(),
    conflictView = await governanceView({ scope: { type: 'current' }, filters: {}, kind: 'conflicts' })
  expect(conflictView).toMatchObject({
    ok: true,
    data: {
      items: { items: [{ id: group.subject.id, type: 'conflicts', version: 1, machineSuggestion: null, humanConclusion: 'confirmed' }] }
    }
  })
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(beforeRead)
  if (!result.ok) throw new Error(result.error.code)
  expect(db.prepare('SELECT id,version FROM conflict_governance_events WHERE preview_id=?').get(confirmation.previewToken)).toEqual({
    id: result.data.auditId,
    version: 1
  })
  for (const sql of [
    'UPDATE conflict_governance_events SET version=version+1',
    "UPDATE conflict_governance_events SET actor='other-actor'",
    "UPDATE conflict_governance_events SET payload_scope_key='[]'",
    'DELETE FROM conflict_governance_events',
    'INSERT OR REPLACE INTO conflict_governance_events SELECT * FROM conflict_governance_events'
  ])
    expect(() => db.prepare(sql).run()).toThrow()
  const stale = await previewGovernance({ ...action, expectedVersion: 1, conclusion: 'conditional' })
  if (!stale.ok) throw new Error(stale.error.code)
  owner.confirm(
    confirm(
      owner.preview({
        action: 'human_conclusion',
        subject: group.subject,
        expectedVersion: 1,
        verdict: 'contradicted',
        note: 'The semantic annotation changed after the governance preview'
      }).previewToken
    )
  )
  expect(await confirmGovernance(confirm(stale.data.previewToken))).toMatchObject({ ok: false, error: { code: 'STALE_PREVIEW' } })
  expect(await governanceView({ scope: { type: 'current' }, filters: {}, kind: 'conflicts' })).toMatchObject({
    ok: true,
    data: { synchronization: 'stale' }
  })
  const pending = await previewGovernance({ ...action, expectedVersion: 1, conclusion: 'deferred' })
  if (!pending.ok) throw new Error(pending.error.code)
  const stop = installKnowledgeLifecycle(db, vaultId)
  try {
    db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='a'").run()
    emit('sources:changed', { id: 'a' })
    expect(db.prepare('SELECT id,data_payload_id,availability FROM conflict_governance_events').get()).toEqual({
      id: result.data.auditId,
      data_payload_id: null,
      availability: 'unavailable'
    })
    expect(await confirmGovernance(confirm(pending.data.previewToken))).toMatchObject({ ok: false })
  } finally {
    stop()
  }
})
it('previews actual settled answer/range and accepted evidence before creating a bound immutable claim', async () => {
  const input = await createInput(),
    owner = await service(),
    preview = owner.preview(input)
  expect(db.prepare('SELECT count(*) n FROM claim_reviews').get()).toEqual({ n: 0 })
  expect(preview.content).toMatchObject({
    text: 'Controlled answer.',
    context: context(),
    evidence: [{ quote: original, basis: 'retained_accepted_range', semanticSupport: 'unverified' }]
  })
  const receipt = owner.confirm(confirm(preview.previewToken)),
    view = owner.read({ messageId: answerId })
  expect(receipt).toMatchObject({ subject: { kind: 'claim', id: preview.subject.id }, version: 0 })
  expect(view.claims).toHaveLength(1)
  expect(view.claims[0]).toMatchObject({ state: 'available', conclusion: 'pending', humanConclusions: [], modelSuggestions: [] })
  expect(JSON.stringify(db.prepare('SELECT * FROM semantic_review_bindings').get())).not.toContain(original)
})
it('protects a complete manual claim form under its actual retained answer and erases it when trace retention ends', async () => {
  await createInput()
  const owner = await service(),
    view = owner.read({ messageId: answerId }),
    value = initialClaimReviewDraft(view, null, 'previous-renderer')
  value.fields.condition = 'Unsubmitted human condition sentinel'
  value.selection = { range: { start: 0, end: 'Controlled answer.'.length }, text: 'Controlled answer.' }
  value.evidence = view.evidenceOptions.slice(0, 1)
  value.dirty = true
  const entry = { kind: 'claim' as const, value },
    opened = { connection: db, vaultId }
  await saveManualDraftsIn(opened, 'reviewer', { vaultId, entries: [entry] })
  const writes = db.prepare('SELECT total_changes() n').get()
  expect(await readManualDraftsIn(opened, 'reviewer', { vaultId })).toMatchObject({ entries: [entry] })
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(writes)
  await expect(
    saveManualDraftsIn(opened, 'reviewer', {
      vaultId,
      entries: [{ ...entry, value: { ...value, selection: { ...value.selection, text: 'forged old answer' } } }]
    })
  ).rejects.toThrow('CLAIM_EVIDENCE_CHANGED')
  const { setTraceRetention } = await import('../retention')
  setTraceRetention(db, vaultId, { enabled: false })
  expect(db.prepare("SELECT count(*) n FROM derived_payloads WHERE scope_key LIKE '%manual_form_draft:%'").get()).toEqual({ n: 0 })
  setTraceRetention(db, vaultId, { enabled: true })
  expect(await readManualDraftsIn(opened, 'reviewer', { vaultId })).toMatchObject({ entries: [], unavailableCount: 1 })
  expect(env.sends).toEqual([])
})
it('rejects changed answers, streaming output, forged ranges, model-authored context, and incomplete dependency graphs', async () => {
  const input = await createInput(),
    owner = await service()
  expect(() => owner.preview({ ...input, answerHash: payloadHash('fabricated') })).toThrow()
  expect(() => owner.preview({ ...input, range: { start: 0, end: 99999 } })).toThrow()
  expect(() => owner.preview({ ...input, context: { ...context(), value: { state: 'known', text: '999', origin: 'model' } } })).toThrow()
  db.prepare("UPDATE messages SET status='streaming' WHERE id=?").run(answerId)
  expect(() => owner.preview(input)).toThrow()
  db.prepare("UPDATE messages SET status='done',context='{}' WHERE id=?").run(answerId)
  expect(() => owner.preview(input)).toThrow()
})
it('rejects unaccepted citations and quote offsets outside the actual retained snapshot', async () => {
  const input = await createInput(),
    owner = await service()
  expect(() => owner.preview({ ...input, evidence: [{ citationNo: 2, quoteRange: { start: 0, end: 1 } }] })).toThrow()
  expect(() => owner.preview({ ...input, evidence: [{ citationNo: 1, quoteRange: { start: 0, end: original.length + 1 } }] })).toThrow()
})
it('appends independent human conclusions with compare-and-swap and idempotent confirmation, never overwrites the machine result', async () => {
  const input = await createInput(),
    owner = await service(),
    start = owner.confirm(confirm(owner.preview(input).previewToken)),
    action = {
      action: 'human_conclusion',
      subject: start.subject,
      expectedVersion: 0,
      verdict: 'supported',
      note: '人工核对原文与适用条件'
    },
    first = owner.preview(action),
    competing = owner.preview({ ...action, verdict: 'contradicted' }),
    key = uuidv7(),
    saved = owner.confirm(confirm(first.previewToken, key))
  expect(saved.version).toBe(1)
  expect(owner.confirm(confirm(first.previewToken, key))).toEqual(saved)
  expect(() => owner.confirm(confirm(competing.previewToken))).toThrow()
  expect(() => owner.confirm(confirm(first.previewToken))).toThrow()
  const second = owner.preview({ ...action, expectedVersion: 1, verdict: 'pending', note: '条件仍需人工补核' })
  expect(() => owner.confirm(confirm(second.previewToken, key))).toThrow()
  owner.confirm(confirm(second.previewToken))
  const claim = owner.read({ messageId: answerId }).claims[0]
  expect(claim.conclusion).toBe('pending')
  expect(claim.humanConclusions.map((e) => e.verdict)).toEqual(['pending'])
  expect(owner.history({ messageId: answerId, subject: start.subject }).events.map((row) => row.event?.verdict)).toEqual([
    'pending',
    'supported'
  ])
  expect(claim.modelSuggestions).toEqual([])
  expect(db.prepare('SELECT count(*) n FROM semantic_review_events').get()).toEqual({ n: 2 })
})
it('rejects expired or policy-stale previews before any claim is written', async () => {
  const input = await createInput(),
    owner = await service(),
    expired = owner.preview(input),
    now = Date.now()
  vi.spyOn(Date, 'now').mockReturnValue(now + 600001)
  expect(() => owner.confirm(confirm(expired.previewToken))).toThrow()
  vi.restoreAllMocks()
  const stale = owner.preview(input)
  db.prepare('UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1').run()
  expect(() => owner.confirm(confirm(stale.previewToken))).toThrow()
  expect(db.prepare('SELECT count(*) n FROM claim_reviews').get()).toEqual({ n: 0 })
})
it('stores condition/date comparisons as suggestions and keeps human conflict conclusions separate', async () => {
  const input = await createInput(),
    owner = await service(),
    left = owner.confirm(confirm(owner.preview(input).previewToken)),
    other = { ...input, context: { ...context('8h'), condition: { state: 'known', text: '保修期外', origin: 'human' } } },
    right = owner.confirm(confirm(owner.preview(other).previewToken)),
    preview = owner.preview({ action: 'compare_claims', claimIds: [left.subject.id, right.subject.id] })
  expect(preview.comparison).toMatchObject({ state: 'conditions_differ', automaticResolution: null, requiresHumanReview: true })
  const group = owner.confirm(confirm(preview.previewToken))
  owner.confirm(
    confirm(
      owner.preview({
        action: 'human_conclusion',
        subject: group.subject,
        expectedVersion: 0,
        verdict: 'pending',
        note: '适用条件不同，分别核查'
      }).previewToken
    )
  )
  const view = owner.read({ messageId: answerId })
  expect(view.conflicts).toHaveLength(1)
  expect(view.conflicts[0]).toMatchObject({
    state: 'available',
    comparison: { state: 'conditions_differ' },
    humanConclusions: [{ verdict: 'pending' }]
  })
})
it('retains only identity tombstones and purges claim, quotes, conditions, events and preview bodies after revocation', async () => {
  const input = await createInput(),
    owner = await service(),
    created = owner.confirm(confirm(owner.preview(input).previewToken))
  owner.confirm(
    confirm(
      owner.preview({
        action: 'human_conclusion',
        subject: created.subject,
        expectedVersion: 0,
        verdict: 'supported',
        note: '保密人工结论'
      }).previewToken
    )
  )
  const pending = owner.preview({
    action: 'human_conclusion',
    subject: created.subject,
    expectedVersion: 1,
    verdict: 'pending',
    note: '保密预览'
  })
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='a'").run()
  const denied = owner.read({ messageId: answerId })
  expect(denied).toMatchObject({ state: 'unavailable', answer: null, answerHash: null })
  const module = await import('../claims')
  module.enforceClaimReviewLifetime(db, vaultId)
  expect(() => owner.confirm(confirm(pending.previewToken))).toThrow()
  const persisted = JSON.stringify(
    db.prepare('SELECT CAST(bytes AS TEXT) body FROM derived_payloads WHERE scope_key LIKE ?').all('%claim_review:%')
  )
  expect(persisted).not.toContain(original)
  expect(persisted).not.toContain('保密')
  expect(db.prepare('SELECT binding_payload_id,availability FROM semantic_review_bindings').get()).toEqual({
    binding_payload_id: null,
    availability: 'unavailable'
  })
  expect(db.prepare('SELECT data_payload_id,availability FROM semantic_review_events').get()).toEqual({
    data_payload_id: null,
    availability: 'unavailable'
  })
  db.prepare("UPDATE sources SET ai_excluded=0 WHERE id='a'").run()
  const tombstone = owner.read({ messageId: answerId }).claims[0]
  expect(tombstone).toMatchObject({ state: 'unavailable', content: null, humanConclusions: [], modelSuggestions: [] })
  expect(JSON.stringify(tombstone)).not.toContain(input.answerHash)
})
it('rejects raw SQL review mutation, deletion, replacement and wrong-owner body attachment', async () => {
  const input = await createInput(),
    owner = await service(),
    created = owner.confirm(confirm(owner.preview(input).previewToken))
  owner.confirm(
    confirm(
      owner.preview({
        action: 'human_conclusion',
        subject: created.subject,
        expectedVersion: 0,
        verdict: 'supported',
        note: '留存的人工结论'
      }).previewToken
    )
  )
  const row = db.prepare('SELECT * FROM semantic_review_events').get() as { id: string }
  assertReviewPayloadOwnership(db, 'semantic_review_bindings', created.subject.id, 'binding_payload_id')
  assertReviewPayloadOwnership(db, 'semantic_review_events', row.id, 'data_payload_id')
  expect(() => db.prepare("UPDATE semantic_review_events SET kind='model_suggestion' WHERE id=?").run(row.id)).toThrow()
  expect(() => db.prepare('DELETE FROM semantic_review_events WHERE id=?').run(row.id)).toThrow()
  expect(() =>
    db.prepare('INSERT OR REPLACE INTO semantic_review_events SELECT * FROM semantic_review_events WHERE id=?').run(row.id)
  ).toThrow()
  expect(() =>
    db.prepare('UPDATE semantic_review_bindings SET binding_payload_id=(SELECT query_payload_id FROM rag_runs LIMIT 1)').run()
  ).toThrow()
})
it('projects an existing authorized claim comparison into graph metadata without copying its answer, quotes or human fields', async () => {
  const { userId } = await import('../../device'),
    actor = userId(),
    input = await createInput(),
    { ClaimReviewService } = await import('../claims'),
    owner = new ClaimReviewService({ connection: db, vaultId }, actor),
    first = owner.confirm(confirm(owner.preview(input).previewToken)),
    second = owner.confirm(confirm(owner.preview({ ...input, context: context('9h') }).previewToken)),
    group = owner.confirm(
      confirm(owner.preview({ action: 'compare_claims', claimIds: [first.subject.id, second.subject.id] }).previewToken)
    ),
    { readGraphQualityIn } = await import('../graphQuality'),
    view = await readGraphQualityIn({ connection: db, vaultId }, actor, { vaultId, focus: roots[0] })
  expect(view.detail?.conflicts).toMatchObject([
    { id: group.subject.id, messageId: answerId, version: 0, humanVerdict: null, semanticSupport: 'unverified' }
  ])
  expect(JSON.stringify(view)).not.toContain('Controlled answer.')
  expect(JSON.stringify(view)).not.toContain(original)
  expect(JSON.stringify(view)).not.toContain('保修期内')
})
it('requires an actual confirmed, bound model work output and never labels caller-supplied text as a model suggestion', async () => {
  const input = await createInput(),
    owner = await service(),
    created = owner.confirm(confirm(owner.preview(input).previewToken))
  expect(() => owner.preview({ action: 'model_suggestion', claimId: created.subject.id, expectedVersion: 0, jobId: uuidv7() })).toThrow()
  expect(() =>
    owner.preview({
      action: 'model_suggestion',
      claimId: created.subject.id,
      expectedVersion: 0,
      jobId: uuidv7(),
      verdict: 'supported',
      note: '伪造模型结果'
    })
  ).toThrow()
  expect(owner.read({ messageId: answerId }).claims[0].modelSuggestions).toEqual([])
})

it('pages claims and conflicts independently without dropping later rows, and binds opaque cursors to the actor, message and current view', async () => {
  const input = await createInput(),
    owner = await service(),
    claims = []
  for (let n = 0; n < 5; n++) claims.push(owner.confirm(confirm(owner.preview({ ...input, context: context(String(n)) }).previewToken)))
  for (let n = 1; n < 5; n++)
    owner.confirm(confirm(owner.preview({ action: 'compare_claims', claimIds: [claims[0].subject.id, claims[n].subject.id] }).previewToken))
  const first = owner.read({ messageId: answerId, pageSize: 2 })
  expect(first.claims).toHaveLength(2)
  expect(first.conflicts).toHaveLength(2)
  expect(first.pages.claims.nextCursor).toEqual(expect.any(String))
  const second = owner.read({
    messageId: answerId,
    pageSize: 2,
    claimsCursor: first.pages.claims.nextCursor,
    conflictsCursor: first.pages.conflicts.nextCursor
  })
  const third = owner.read({ messageId: answerId, pageSize: 2, claimsCursor: second.pages.claims.nextCursor })
  expect([...first.claims, ...second.claims, ...third.claims].map((row) => row.id)).toEqual(claims.map((row) => row.subject.id))
  expect([...first.conflicts, ...second.conflicts]).toHaveLength(4)
  expect(third.pages.claims.nextCursor).toBeNull()
  const module = await import('../claims'),
    peer = new module.ClaimReviewService({ connection: db, vaultId }, 'other-reviewer')
  expect(() => peer.read({ messageId: answerId, pageSize: 2, claimsCursor: first.pages.claims.nextCursor })).toThrow()
  expect(() => owner.read({ messageId: uuidv7(), pageSize: 2, claimsCursor: first.pages.claims.nextCursor })).toThrow()
  expect(() => owner.read({ messageId: answerId, pageSize: 1, claimsCursor: first.pages.claims.nextCursor })).toThrow()
  expect(() => owner.read({ messageId: answerId, claimsCursor: 'x'.repeat(2049) })).toThrow()
  owner.confirm(confirm(owner.preview({ ...input, context: context('new view') }).previewToken))
  expect(() => owner.read({ messageId: answerId, pageSize: 2, claimsCursor: first.pages.claims.nextCursor })).toThrow()
}, 20000)

it('pages append-only event history per exact subject, rejects cross-subject and drifted cursors, and revokes paging immediately', async () => {
  const input = await createInput(),
    owner = await service(),
    claim = owner.confirm(confirm(owner.preview(input).previewToken)),
    other = owner.confirm(confirm(owner.preview({ ...input, context: context('other') }).previewToken))
  for (let n = 0; n < 5; n++)
    owner.confirm(
      confirm(
        owner.preview({
          action: 'human_conclusion',
          subject: claim.subject,
          expectedVersion: n,
          verdict: 'pending',
          note: 'Human review ' + n
        }).previewToken
      )
    )
  const first = owner.history({ messageId: answerId, subject: claim.subject, pageSize: 2 }),
    second = owner.history({ messageId: answerId, subject: claim.subject, pageSize: 2, cursor: first.page.nextCursor }),
    third = owner.history({ messageId: answerId, subject: claim.subject, pageSize: 2, cursor: second.page.nextCursor })
  expect([...first.events, ...second.events, ...third.events].map((row) => row.version)).toEqual([5, 4, 3, 2, 1])
  expect(third.page.nextCursor).toBeNull()
  expect(() => owner.history({ messageId: answerId, subject: other.subject, pageSize: 2, cursor: first.page.nextCursor })).toThrow()
  owner.confirm(
    confirm(
      owner.preview({ action: 'human_conclusion', subject: claim.subject, expectedVersion: 5, verdict: 'pending', note: 'New revision' })
        .previewToken
    )
  )
  expect(() => owner.history({ messageId: answerId, subject: claim.subject, pageSize: 2, cursor: first.page.nextCursor })).toThrow()
  const current = owner.read({ messageId: answerId, pageSize: 1 }),
    currentHistory = owner.history({ messageId: answerId, subject: claim.subject, pageSize: 1 })
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='a'").run()
  expect(() => owner.read({ messageId: answerId, pageSize: 1, claimsCursor: current.pages.claims.nextCursor })).toThrow()
  expect(() =>
    owner.history({ messageId: answerId, subject: claim.subject, pageSize: 1, cursor: currentHistory.page.nextCursor })
  ).toThrow()
})

it('bounds serialized claim pages by bytes and provides a continuation instead of loading all matching bodies', async () => {
  const input = await createInput(),
    owner = await service(),
    long = { state: 'known' as const, origin: 'human' as const, text: '条件'.repeat(2500) },
    ids = []
  for (let n = 0; n < 8; n++)
    ids.push(
      owner.confirm(
        confirm(
          owner.preview({
            ...input,
            context: { entity: long, field: long, value: long, condition: long, version: long, effectiveTime: context().effectiveTime }
          }).previewToken
        )
      ).subject.id
    )
  const page = owner.read({ messageId: answerId, pageSize: 100 })
  expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(1024 * 1024)
  expect(page.claims.length).toBeLessThan(8)
  expect(page.pages.claims.nextCursor).not.toBeNull()
  const next = owner.read({ messageId: answerId, pageSize: 100, claimsCursor: page.pages.claims.nextCursor })
  expect([...page.claims, ...next.claims].map((row) => row.id)).toEqual(ids)
}, 20000)

it.each(['source_revoked', 'owner_ended'] as const)(
  'uses the installed lifecycle and real %s notification to erase claim/preview bytes while preserving original rows and audit identity',
  async (kind) => {
    const input = await createInput(),
      owner = await service(),
      created = owner.confirm(confirm(owner.preview(input).previewToken)),
      pending = owner.preview({
        action: 'human_conclusion',
        subject: created.subject,
        expectedVersion: 0,
        verdict: 'pending',
        note: 'PRIVATE_REVIEW_PREVIEW_BODY'
      }),
      originalSource = db.prepare("SELECT id,title,kind FROM sources WHERE id='a'").get(),
      stop = installKnowledgeLifecycle(db, vaultId)
    try {
      expect(owner.read({ messageId: answerId }).claims[0].state).toBe('available')
      if (kind === 'source_revoked') {
        db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='a'").run()
        emit('sources:changed', { id: 'a' })
      } else {
        db.prepare("UPDATE conversations SET deleted_at=99 WHERE id='chat'").run()
        emit('chat:conversations-ended')
      }
      expect(db.prepare('SELECT binding_payload_id,availability FROM semantic_review_bindings WHERE id=?').get(created.subject.id)).toEqual(
        { binding_payload_id: null, availability: 'unavailable' }
      )
      expect(db.prepare('SELECT impact_payload_id,availability FROM change_previews WHERE id=?').get(pending.previewToken)).toEqual({
        impact_payload_id: null,
        availability: 'unavailable'
      })
      expect(db.prepare("SELECT count(*) n FROM derived_payloads WHERE scope_key LIKE '%claim_review:%'").get()).toEqual({ n: 0 })
      expect(db.prepare("SELECT id,title,kind FROM sources WHERE id='a'").get()).toEqual(originalSource)
      expect(db.prepare('SELECT id FROM claim_reviews WHERE id=?').get(created.subject.id)).toEqual({ id: created.subject.id })
      expect(() => owner.confirm(confirm(pending.previewToken))).toThrow()
    } finally {
      stop()
    }
  }
)

it.each(['retention_off', 'context_ended', 'answer_changed'] as const)(
  'purges review derivatives when the original %s lifetime ends and never revives their tombstone',
  async (kind) => {
    const input = await createInput(),
      owner = await service(),
      created = owner.confirm(confirm(owner.preview(input).previewToken))
    owner.confirm(
      confirm(
        owner.preview({
          action: 'human_conclusion',
          subject: created.subject,
          expectedVersion: 0,
          verdict: 'not_found',
          note: '仅在检查过的范围内未找到，不能认定不存在'
        }).previewToken
      )
    )
    if (kind === 'retention_off')
      db.prepare("INSERT INTO settings(key,value) VALUES('knowledgeHealth.traceRetention.v1',?)").run(
        JSON.stringify({ enabled: false, maxAgeDays: 30, maxRecords: 5000, maxBytes: 268435456 })
      )
    else if (kind === 'context_ended') db.prepare("UPDATE conversations SET deleted_at=99 WHERE id='chat'").run()
    else db.prepare("UPDATE messages SET content='replacement answer' WHERE id=?").run(answerId)
    const module = await import('../claims')
    module.enforceClaimReviewLifetime(db, vaultId)
    const view = owner.read({ messageId: answerId })
    if (kind === 'answer_changed')
      expect(view.claims[0]).toMatchObject({ state: 'unavailable', content: null, humanConclusions: [], modelSuggestions: [] })
    else expect(view).toMatchObject({ state: 'unavailable', answer: null, answerHash: null, claims: [], conflicts: [] })
    expect(
      db.prepare('SELECT id,binding_payload_id,availability FROM semantic_review_bindings WHERE id=?').get(created.subject.id)
    ).toEqual({ id: created.subject.id, binding_payload_id: null, availability: 'unavailable' })
    expect(JSON.stringify(view.claims)).not.toContain(input.answerHash)
    expect(db.prepare("SELECT count(*) n FROM derived_payloads WHERE scope_key LIKE '%claim_review:%'").get()).toEqual({ n: 0 })
  }
)

it('imports only the retained output of the existing confirmed work queue with its actual claim query and source scope (controlled transport)', async () => {
  const input = await createInput(),
    owner = await service(),
    created = owner.confirm(confirm(owner.preview(input).previewToken))
  db.prepare(
    `INSERT INTO providers(id,kind,name,base_url,api_key_enc,models,model_caps,created_at,updated_at) VALUES('controlled','deepseek','Engineering fixture','https://api.deepseek.com',?,'["deepseek-flash"]','{}',1,1)`
  ).run(Buffer.from('controlled-test-key'))
  db.prepare("INSERT INTO settings(key,value) VALUES('ai',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(
    JSON.stringify({ chat: { providerId: 'controlled', model: 'deepseek-flash' } })
  )
  db.prepare("INSERT INTO settings(key,value) VALUES('budget',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(
    JSON.stringify({ perRun: 1, daily: 10, monthly: 100, currency: 'USD' })
  )
  const work = owner.modelWork({ claimId: created.subject.id })
  expect(work).toMatchObject({ state: 'ready' })
  expect(env.sends).toHaveLength(0)
  if (work.state !== 'ready') throw new Error(work.reasonCodes.join(','))
  registerReexecutionJob()
  const preview = await previewReexecution({ connection: db, vaultId }, 'reviewer', work.request),
    handle = await confirmReexecution({ connection: db, vaultId }, 'reviewer', confirm(preview.previewToken))
  const claimModule = await import('../claims'),
    fresh = new claimModule.ClaimReviewService({ connection: db, vaultId }, 'reviewer'),
    jobInput = { messageId: answerId, claimId: created.subject.id }
  expect(fresh.modelJobs(jobInput).jobs).toMatchObject([{ jobId: handle.jobId, status: 'queued', imported: false }])
  expect(env.sends).toHaveLength(0)
  expect(() =>
    owner.preview({ action: 'model_suggestion', claimId: created.subject.id, expectedVersion: 0, jobId: handle.jobId })
  ).toThrow()
  startJobs()
  await vi.waitFor(
    () => {
      const job = db.prepare('SELECT status,error FROM jobs WHERE id=?').get(handle.jobId) as { status: string; error: string | null }
      if (job.status === 'failed') throw new Error(job.error!)
      expect({ status: job.status, sends: env.sends.length }).toMatchObject({ status: 'done' })
    },
    { timeout: 12000, interval: 10 }
  )
  expect(env.sends).toHaveLength(1)
  enforceTraceRetention(db, vaultId)
  expect(db.prepare('SELECT impact_payload_id FROM change_previews WHERE id=?').get(preview.previewToken)).toEqual({
    impact_payload_id: null
  })
  expect(new claimModule.ClaimReviewService({ connection: db, vaultId }, 'reviewer').modelJobs(jobInput).jobs).toMatchObject([
    { jobId: handle.jobId, status: 'partial', imported: false }
  ])
  expect(env.sends).toHaveLength(1)
  const suggestion = owner.preview({ action: 'model_suggestion', claimId: created.subject.id, expectedVersion: 0, jobId: handle.jobId })
  expect(suggestion.conclusion).toMatchObject({
    kind: 'model_suggestion',
    verdict: 'supported',
    note: '机器依据受控输入给出的建议',
    jobId: handle.jobId,
    semanticSupport: 'unverified'
  })
  owner.confirm(confirm(suggestion.previewToken))
  const view = owner.read({ messageId: answerId }).claims[0]
  expect(view.conclusion).toBe('pending')
  expect(view.humanConclusions).toEqual([])
  expect(view.modelSuggestions).toHaveLength(1)
  expect(fresh.modelJobs(jobInput).jobs).toMatchObject([{ jobId: handle.jobId, imported: true }])
  expect(() => owner.preview({ action: 'model_suggestion', claimId: created.subject.id, expectedVersion: 1, jobId: handle.jobId })).toThrow(
    'MODEL_SUGGESTION_ALREADY_IMPORTED'
  )
  const unbound = await previewReexecution({ connection: db, vaultId }, 'reviewer', {
      ...work.request,
      origin: { type: 'query', query: 'unrelated question' }
    }),
    wrongJob = await confirmReexecution({ connection: db, vaultId }, 'reviewer', confirm(unbound.previewToken))
  await vi.waitFor(
    () => expect((db.prepare('SELECT status FROM jobs WHERE id=?').get(wrongJob.jobId) as { status: string }).status).toBe('done'),
    { timeout: 5000, interval: 10 }
  )
  expect(() =>
    owner.preview({ action: 'model_suggestion', claimId: created.subject.id, expectedVersion: 1, jobId: wrongJob.jobId })
  ).toThrow()
  expect(fresh.modelJobs(jobInput).jobs.map((job) => job.jobId)).toEqual([handle.jobId])
  expect(() => new claimModule.ClaimReviewService({ connection: db, vaultId }, 'other-reviewer').modelJobs(jobInput)).toThrow()
  expect(() => fresh.modelJobs({ ...jobInput, messageId: uuidv7() })).toThrow()
  const sends = env.sends.length
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='a'").run()
  expect(() => fresh.modelJobs(jobInput)).toThrow()
  expect(env.sends).toHaveLength(sends)
}, 20000)

it('continues through every accepted evidence fragment with exact offsets and refuses an oversized claim before persistence', async () => {
  const text = 'AAA-1 response value '.repeat(5000)
  await capture({ longText: text })
  const owner = await service(),
    pieces = []
  let cursor: string | undefined
  for (let n = 0; n < 100; n++) {
    const page = owner.read({ messageId: answerId, pageSize: 2, ...(cursor ? { evidenceCursor: cursor } : {}) })
    for (const item of page.evidenceOptions) {
      expect(item.quote).toBe(text.slice(item.quoteRange.start, item.quoteRange.end))
      pieces.push(item)
    }
    if (!page.pages.evidence.nextCursor) break
    cursor = page.pages.evidence.nextCursor
  }
  expect(pieces.map((item) => item.quote).join('')).toBe(text)
  expect(pieces.length).toBeGreaterThan(2)
  const attempt = {
    action: 'create_claim',
    messageId: answerId,
    answerHash: payloadHash('Controlled answer.[1]'),
    range: { start: 0, end: 17 },
    context: context(),
    evidence: [0, 1, 2].map((offset) => ({ citationNo: 1, quoteRange: { start: offset, end: offset + 64000 } }))
  }
  expect(() => owner.preview(attempt)).toThrow('RESOURCE_LIMIT')
  expect(db.prepare('SELECT count(*) n FROM claim_reviews').get()).toEqual({ n: 0 })
  const beforeRetirement = owner.read({ messageId: answerId, pageSize: 2 })
  db.prepare("UPDATE citation_entries SET retired=1 WHERE scope_type='message' AND scope_id=? AND citation_no=1").run(answerId)
  expect(() => owner.read({ messageId: answerId, pageSize: 2, evidenceCursor: beforeRetirement.pages.evidence.nextCursor })).toThrow(
    'STALE_INPUT'
  )
}, 20000)
it('windows long answers without splitting Unicode and keeps absolute selections and cursor ownership intact', async () => {
  await capture()
  const text = 'α😀'.repeat(15000),
    owner = await service()
  chatStorage(db).updateMessage(answerId, { content: text })
  const windows = []
  let cursor: string | undefined
  for (let n = 0; n < 10; n++) {
    const page = owner.read({ messageId: answerId, ...(cursor ? { answerCursor: cursor } : {}) })
    expect(page.answer).toBe(text.slice(page.answerRange!.start, page.answerRange!.end))
    expect(page.answer!.length).toBeLessThanOrEqual(16384)
    expect(page.answerHash).toBe(payloadHash(text))
    expect(page.answer).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/)
    windows.push(page.answerRange!)
    if (!page.pages.answer.nextCursor) break
    cursor = page.pages.answer.nextCursor
  }
  expect(windows[0].start).toBe(0)
  expect(windows.at(-1)!.end).toBe(text.length)
  for (let n = 1; n < windows.length; n++) expect(windows[n].start).toBeLessThan(windows[n - 1].end)
  expect(() => owner.read({ messageId: answerId, claimsCursor: cursor })).toThrow()
})

it('pages only confirmed matching model work with fresh actors and mutable-view cursors, including empty candidate pages, without sending anything', async () => {
  const input = await createInput(),
    owner = await service(),
    created = owner.confirm(confirm(owner.preview(input).previewToken))
  db.prepare(
    `INSERT INTO providers(id,kind,name,base_url,api_key_enc,models,model_caps,created_at,updated_at) VALUES('controlled','deepseek','Engineering fixture','https://api.deepseek.com',?,'["deepseek-flash"]','{}',1,1)`
  ).run(Buffer.from('controlled-test-key'))
  db.prepare("INSERT INTO settings(key,value) VALUES('ai',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(
    JSON.stringify({ chat: { providerId: 'controlled', model: 'deepseek-flash' } })
  )
  db.prepare("INSERT INTO settings(key,value) VALUES('budget',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(
    JSON.stringify({ perRun: 1, daily: 10, monthly: 100, currency: 'USD' })
  )
  const work = owner.modelWork({ claimId: created.subject.id })
  if (work.state !== 'ready') throw new Error(work.reasonCodes.join(','))
  registerReexecutionJob()
  const ids = []
  for (let n = 0; n < 3; n++) {
    const preview = await previewReexecution({ connection: db, vaultId }, 'reviewer', work.request)
    ids.push((await confirmReexecution({ connection: db, vaultId }, 'reviewer', confirm(preview.previewToken))).jobId)
  }
  const unrelated = await previewReexecution({ connection: db, vaultId }, 'reviewer', {
    ...work.request,
    origin: { type: 'query', query: 'unrelated' }
  })
  await confirmReexecution({ connection: db, vaultId }, 'reviewer', confirm(unrelated.previewToken))
  const unconfirmed = await previewReexecution({ connection: db, vaultId }, 'reviewer', work.request),
    unconfirmedId = uuidv7()
  db.prepare(
    "INSERT INTO jobs(id,kind,payload,status,run_after,created_at,updated_at) VALUES(?,'knowledge.reexecute',?,'queued',1,1,1)"
  ).run(unconfirmedId, JSON.stringify({ vaultId, actor: 'reviewer', previewId: unconfirmed.previewToken }))
  const selector = { messageId: answerId, claimId: created.subject.id, pageSize: 1 },
    first = owner.modelJobs(selector),
    found = []
  expect(first.jobs).toEqual([])
  let page = first
  for (let n = 0; n < 5; n++) {
    found.push(...page.jobs.map((job) => job.jobId))
    if (!page.page.nextCursor) break
    page = owner.modelJobs({ ...selector, cursor: page.page.nextCursor })
  }
  expect(found).toEqual([...ids].reverse())
  expect(found).not.toContain(unconfirmedId)
  const other = owner.confirm(confirm(owner.preview({ ...input, context: context('other claim') }).previewToken))
  expect(owner.modelJobs({ messageId: answerId, claimId: other.subject.id }).jobs).toEqual([])
  expect(() => owner.modelJobs({ ...selector, claimId: other.subject.id, cursor: first.page.nextCursor })).toThrow('STALE_INPUT')
  const next = await previewReexecution({ connection: db, vaultId }, 'reviewer', work.request)
  await confirmReexecution({ connection: db, vaultId }, 'reviewer', confirm(next.previewToken))
  expect(() => owner.modelJobs({ ...selector, cursor: first.page.nextCursor })).toThrow('STALE_INPUT')
  expect(env.sends).toHaveLength(0)
}, 20000)
