import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import type Database from 'better-sqlite3'
const env = vi.hoisted(() => ({ dir: '', sends: 0 }))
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
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on() {}, handle() {} },
  nativeTheme: {},
  dialog: {},
  net: {
    fetch() {
      env.sends++
      throw new Error('NO_PROVIDER_EXPECTED')
    }
  }
}))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
import { openDatabase, closeDatabase, getSqlite } from '../../../db'
import { chatStorage } from '../../ai/chatStorage'
import { createRequestReadSession } from '../../ai/requestReadSession'
import type { QueryInput } from '../../ai/queryPlan'
import { retrieve } from '../../ai/retrieve'
import { deleteConversation } from '../../ai/chat'
import { beginChatTrace, readChatTrace } from '../traces'
import { payloadHash } from '../../../db/derivedPayloads'
import {
  deriveKnowledgeGapTraceSignals,
  collectKnowledgeGapsIn,
  readKnowledgeGapsIn,
  previewGapGovernanceIn,
  confirmGapGovernanceIn,
  enforceKnowledgeGapLifetime,
  collectKnowledgeGaps,
  readKnowledgeGaps
} from '../gaps'
import { userId } from '../../device'
import { setTraceRetention } from '../retention'
import { installKnowledgeLifecycle } from '../lifecycle'
import { emit, onMainEvent } from '../../../events'
import { readTraceRetentionPolicy, setTraceRetentionPolicy } from '../retrievalService'
import * as publicGovernance from '../governanceService'
const vaultId = 'gap-signals-vault',
  root = { vaultId, entityType: 'source' as const, entityId: 'native' },
  question = '请提供 XYZ-778 的采购方式、响应时间和金额。'
let db: Database.Database
const opened = () => ({ connection: db, vaultId })
async function retainedTrace(
  text = question,
  conversationId = uuidv7(),
  withQueryPlan = true,
  context: Pick<QueryInput, 'previous' | 'ancestors'> = {}
) {
  const storage = chatStorage(db),
    userMessageId = uuidv7(),
    answerMessageId = uuidv7()
  if (!storage.conversation(conversationId)) storage.insertConversation({ id: conversationId, createdAt: 1, updatedAt: 1 })
  for (const previous of [...(context.ancestors ?? []), ...(context.previous ? [context.previous] : [])])
    storage.insertMessage({
      id: previous.ref,
      conversationId,
      role: 'user',
      content: previous.text,
      status: 'done',
      createdAt: 1,
      updatedAt: 1
    })
  storage.insertMessage({ id: userMessageId, conversationId, role: 'user', content: text, status: 'done', createdAt: 1, updatedAt: 1 })
  storage.insertMessage({
    id: answerMessageId,
    conversationId,
    role: 'assistant',
    content: '',
    context: JSON.stringify({ userMessageId }),
    status: 'streaming',
    createdAt: 2,
    updatedAt: 2
  })
  const stop = storage.beginOutput(answerMessageId, new AbortController()),
    session = createRequestReadSession(
      opened(),
      {
        conversationId,
        requestedHardScope: [root],
        currentSupplements: [root],
        purpose: 'semantic_judgment',
        sink: { type: 'local' },
        queryEmbeddingSink: null,
        constraints: []
      },
      withQueryPlan ? { query: { text, ref: userMessageId, ...context } } : {}
    ),
    trace = beginChatTrace(session, answerMessageId, payloadHash('controlled-native-retrieval'), () => [root])
  try {
    await retrieve(text, { type: 'items', notes: [], sources: ['native'] }, 8, {}, null, undefined, {
      readSession: session,
      traceSink: { emit: (event) => trace.retrieval(event) }
    })
    const receipt = trace.finish('done'),
      record = readChatTrace(db, vaultId, receipt.runId)
    expect(record.state).toBe('available')
    return { runId: receipt.runId, record, conversationId, userMessageId, answerMessageId }
  } finally {
    session.release()
    stop()
  }
}
beforeAll(async () => {
  env.dir = mkdtempSync(join(tmpdir(), 'jiwei-gap-signals-'))
  mkdirSync(join(env.dir, 'vault'))
  writeFileSync(
    join(env.dir, 'jiwei-config.json'),
    JSON.stringify({
      dataDir: join(env.dir, 'vault'),
      vaults: [{ id: vaultId, name: 'Engineering fixture', path: join(env.dir, 'vault') }]
    })
  )
  await openDatabase()
  db = getSqlite()
  db.prepare(
    "INSERT INTO sources(id,title,kind,space,ai_excluded,accessed_at,created_at,updated_at) VALUES('native','Ordinary native fixture','file','library',0,1,1,1)"
  ).run()
  db.prepare(
    "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES('segment','native',0,'paragraph','{}',?,?,1,1)"
  ).run('关于园艺的原件正文。', payloadHash('关于园艺的原件正文。'))
})
afterAll(() => {
  closeDatabase()
  rmSync(env.dir, { recursive: true, force: true })
})
it.each(['summary', 'detailed'] as const)(
  'derives gaps from an actual %s native retrieval and keeps field coverage unknown',
  async (detail) => {
    const storage = chatStorage(db),
      conversationId = uuidv7(),
      userMessageId = uuidv7(),
      answerMessageId = uuidv7()
    storage.insertConversation({ id: conversationId, createdAt: 1, updatedAt: 1 })
    storage.insertMessage({
      id: userMessageId,
      conversationId,
      role: 'user',
      content: question,
      status: 'done',
      createdAt: 1,
      updatedAt: 1
    })
    storage.insertMessage({
      id: answerMessageId,
      conversationId,
      role: 'assistant',
      content: '',
      context: JSON.stringify({ userMessageId }),
      status: 'streaming',
      createdAt: 2,
      updatedAt: 2
    })
    const stop = storage.beginOutput(answerMessageId, new AbortController()),
      session = createRequestReadSession(
        { connection: db, vaultId },
        {
          conversationId,
          requestedHardScope: [root],
          currentSupplements: [root],
          purpose: 'semantic_judgment',
          sink: { type: 'local' },
          queryEmbeddingSink: null,
          constraints: []
        },
        { query: { text: question, ref: userMessageId } }
      ),
      trace = beginChatTrace(session, answerMessageId, payloadHash('controlled-native-retrieval'), () => [root])
    try {
      const retrieved = await retrieve(question, { type: 'items', notes: [], sources: ['native'] }, 8, {}, null, undefined, {
        readSession: session,
        traceSink: { detail, emit: (event) => trace.retrieval(event) }
      })
      expect(retrieved.hits).toEqual([])
      const receipt = trace.finish('done'),
        record = readChatTrace(db, vaultId, receipt.runId)
      expect(record.state).toBe('available')
      const projected = deriveKnowledgeGapTraceSignals(record)
      expect(projected.state, JSON.stringify(projected)).toBe('observed')
      expect(projected.signals.some((signal) => signal.basis === 'retrieval_zero')).toBe(true)
      expect(projected.signals.every((signal) => signal.fieldCoverage.state === 'unknown' && signal.fieldCoverage.value === null)).toBe(
        true
      )
      expect(projected.signals.some((signal) => signal.requiredFields.includes('金额'))).toBe(true)
      if (record.state === 'available') {
        const missing = structuredClone(record)
        missing.payload.retrieval = missing.payload.retrieval
          .filter((event) => event.stage !== 'selection' && event.stage !== 'selection_summary')
          .map((event) => (event.stage === 'finish' ? { ...event, data: { ...event.data, returnedCount: null } } : event))
        expect(deriveKnowledgeGapTraceSignals(missing).state).toBe('no_candidate_observation')
        const partial = structuredClone(record)
        partial.payload.retrieval = partial.payload.retrieval
          .filter((event) => event.stage !== 'selection' && event.stage !== 'selection_summary')
          .map((event) =>
            event.stage === 'finish'
              ? { ...event, status: 'partial', data: { ...event.data, availability: 'partial', reasonCodes: ['QUERY_VECTOR_UNAVAILABLE'] } }
              : event
          )
        const partialSignal = deriveKnowledgeGapTraceSignals(partial).signals.find((signal) => signal.basis === 'retrieval_zero')
        expect(partialSignal?.retrievalAvailability).toBe('partial')
        expect(partialSignal?.retrievalReasonCodes).toEqual(['QUERY_VECTOR_UNAVAILABLE'])
        expect(deriveKnowledgeGapTraceSignals({ ...record, retention: 'memory_only' }).state).toBe('unavailable')
      }
      expect(env.sends).toBe(0)
    } finally {
      session.release()
      stop()
    }
  }
)

it('collects only on explicit request, persists no copied question or field, and reads without writes', async () => {
  const trace = await retainedTrace(),
    actor = userId()
  expect(readKnowledgeGapsIn(opened(), actor, { vaultId }).items.items).toEqual([])
  const before = (db.prepare('SELECT total_changes() n').get() as { n: number }).n
  await readKnowledgeGaps({ vaultId })
  expect((db.prepare('SELECT total_changes() n').get() as { n: number }).n).toBe(before)
  const collected = await collectKnowledgeGaps({ vaultId, runIds: [trace.runId] })
  expect(collected.ok).toBe(true)
  if (!collected.ok) throw new Error(collected.error.code)
  expect(collected.data.createdIds).toHaveLength(1)
  const id = collected.data.createdIds[0],
    candidate = readKnowledgeGapsIn(opened(), actor, { vaultId }).items.items.find((item) => item.id === id)!
  expect(candidate.question).toBe(question)
  expect(candidate.assertion).toBe('unverified_candidate')
  expect(candidate.observedRuns).toEqual({ state: 'known', value: 1 })
  expect(candidate.observations.some((observation) => observation.requiredFields.includes('金额'))).toBe(true)
  const stored = db.prepare('SELECT * FROM knowledge_gap_candidates WHERE id=?').get(id)
  const bindings = db.prepare('SELECT * FROM knowledge_gap_source_bindings WHERE gap_id=?').all(id)
  expect(JSON.stringify([stored, bindings])).not.toContain('XYZ-778')
  expect(JSON.stringify([stored, bindings])).not.toContain('金额')
  expect((stored as { topic_payload_id: string | null }).topic_payload_id).toBeNull()
  const repeated = collectKnowledgeGapsIn(opened(), actor, { vaultId, runIds: [trace.runId] })
  expect(repeated.createdIds).toEqual([])
  expect(repeated.existingIds).toEqual([id])
  expect(() => readKnowledgeGapsIn(opened(), 'foreign-actor', { vaultId })).toThrow('RESTRICTED')
  expect(await collectKnowledgeGaps({ vaultId, runIds: [trace.runId], actor: 'spoof' })).toMatchObject({
    ok: false,
    error: { code: 'INVALID_INPUT' }
  })
  expect(env.sends).toBe(0)
})

it('routes an actual native gap status through the generic public preview and stored-action confirmation without inventing a manifest', async () => {
  expect(publicGovernance.previewGovernance).toBeTypeOf('function')
  const trace = await retainedTrace('请查询 NATIVE-GAP-PUBLIC 的金额和日期。'),
    collected = await collectKnowledgeGaps({ vaultId, runIds: [trace.runId] })
  if (!collected.ok) throw new Error(collected.error.code)
  const gapId = collected.data.createdIds[0],
    action = {
      type: 'gap_status' as const,
      vaultId,
      gapId,
      status: 'resolved' as const,
      expectedVersion: 0,
      reason: 'HUMAN_MATERIAL_SUPPLIED'
    },
    preview = await publicGovernance.previewGovernance(action)
  expect(preview).toMatchObject({ ok: true, data: { baseManifestId: null, action } })
  if (!preview.ok) throw new Error(preview.error.code)
  const input = { previewToken: preview.data.previewToken, idempotencyKey: uuidv7() },
    result = await publicGovernance.confirmGovernance(input)
  expect(result).toMatchObject({ ok: true, data: { changedIds: [gapId] } })
  expect(await publicGovernance.confirmGovernance(input)).toEqual(result)
  expect(readKnowledgeGapsIn(opened(), userId(), { vaultId }).items.items.find((gap) => gap.id === gapId)).toMatchObject({
    status: 'resolved',
    version: 1
  })
  expect(env.sends).toBe(0)
})
it('previews separately, confirms a manual supplemented status with CAS and idempotency, and persists across reopen', async () => {
  const trace = await retainedTrace(),
    actor = userId(),
    collected = collectKnowledgeGapsIn(opened(), actor, { vaultId, runIds: [trace.runId] }),
    id = collected.createdIds[0]
  const action = {
    type: 'gap_status' as const,
    vaultId,
    gapId: id,
    status: 'resolved' as const,
    expectedVersion: 0,
    reason: '材料已补充，待后续问题自行核对'
  }
  const preview = previewGapGovernanceIn(opened(), actor, action),
    competing = previewGapGovernanceIn(opened(), actor, { ...action, status: 'deferred' })
  expect(preview.baseManifestId).toBeNull()
  expect(
    (db.prepare('SELECT review_status FROM knowledge_gap_candidates WHERE id=?').get(id) as { review_status: string }).review_status
  ).toBe('unreviewed')
  const input = { previewToken: preview.previewToken, idempotencyKey: uuidv7() },
    receipt = confirmGapGovernanceIn(opened(), actor, input)
  expect(receipt.sequence).toBeGreaterThan(0)
  expect(confirmGapGovernanceIn(opened(), actor, input)).toEqual(receipt)
  expect(() => confirmGapGovernanceIn(opened(), actor, { previewToken: competing.previewToken, idempotencyKey: uuidv7() })).toThrow(
    'STALE_PREVIEW'
  )
  expect(() => confirmGapGovernanceIn(opened(), 'foreign-actor', input)).toThrow('RESTRICTED')
  expect(() =>
    confirmGapGovernanceIn(opened(), actor, { previewToken: competing.previewToken, idempotencyKey: input.idempotencyKey })
  ).toThrow('INVALID_INPUT')
  const audit = db.prepare('SELECT * FROM safe_audit_payloads WHERE id=?').get(receipt.auditId)
  expect(JSON.stringify(audit)).not.toContain(action.reason)
  expect(
    JSON.stringify(db.prepare('SELECT * FROM knowledge_gap_status_confirmations WHERE preview_id=?').get(preview.previewToken))
  ).not.toContain(action.reason)
  closeDatabase()
  await openDatabase()
  db = getSqlite()
  const read = readKnowledgeGapsIn(opened(), actor, { vaultId, status: 'resolved' }).items.items.find((item) => item.id === id)
  expect(read).toMatchObject({ id, version: 1, status: 'resolved', availability: 'available', question })
  expect(confirmGapGovernanceIn(opened(), actor, input)).toEqual(receipt)
})

it('advances bounded actor/filter-bound pages and never collects on paging', async () => {
  const actor = userId()
  for (let i = 0; i < 3; i++) {
    const trace = await retainedTrace()
    collectKnowledgeGapsIn(opened(), actor, { vaultId, runIds: [trace.runId] })
  }
  const count = (db.prepare('SELECT count(*) n FROM knowledge_gap_candidates').get() as { n: number }).n
  const first = readKnowledgeGapsIn(opened(), actor, { vaultId, pageSize: 1 }),
    second = readKnowledgeGapsIn(opened(), actor, { vaultId, pageSize: 1, cursor: first.items.nextCursor! })
  expect(first.items.nextCursor).toBeTruthy()
  expect(second.items.items[0].id).not.toBe(first.items.items[0].id)
  expect(() => readKnowledgeGapsIn(opened(), actor, { vaultId, pageSize: 2, cursor: first.items.nextCursor! })).toThrow('STALE_INPUT')
  expect(() => readKnowledgeGapsIn(opened(), actor, { vaultId, status: 'resolved', pageSize: 1, cursor: first.items.nextCursor! })).toThrow(
    'STALE_INPUT'
  )
  expect((db.prepare('SELECT count(*) n FROM knowledge_gap_candidates').get() as { n: number }).n).toBe(count)
})

it('groups exact questions only inside the selected batch and actual context, while missing QueryPlan remains unknown', async () => {
  const actor = userId(),
    conversationId = uuidv7(),
    first = await retainedTrace(question, conversationId),
    second = await retainedTrace(question, conversationId),
    other = await retainedTrace()
  const result = collectKnowledgeGapsIn(opened(), actor, { vaultId, runIds: [first.runId, second.runId, other.runId] })
  expect(result.createdIds).toHaveLength(2)
  const candidates = readKnowledgeGapsIn(opened(), actor, { vaultId }).items.items.filter((item) => result.createdIds.includes(item.id))
  expect(candidates.map((item) => item.observedRuns.value).sort()).toEqual([1, 2])
  const later = await retainedTrace(question, conversationId),
    next = collectKnowledgeGapsIn(opened(), actor, { vaultId, runIds: [later.runId] })
  expect(next.createdIds).toHaveLength(1)
  expect(result.createdIds).not.toContain(next.createdIds[0])
  const missing = await retainedTrace(question, uuidv7(), false),
    unknown = collectKnowledgeGapsIn(opened(), actor, { vaultId, runIds: [missing.runId] })
  expect(unknown.createdIds).toEqual([])
  expect(unknown.traces).toEqual([
    {
      runId: missing.runId,
      state: 'unknown',
      signalCount: { state: 'unknown', value: null, reasonCode: 'GAP_QUERY_PLAN_UNAVAILABLE' },
      reasonCode: 'GAP_QUERY_PLAN_UNAVAILABLE'
    }
  ])
})

it('resolves an inherited facet from its actual retained ancestor and Unicode code-point span', async () => {
  const ancestorRef = uuidv7(),
    ancestorText = '🍃请提供 XYZ-778 的采购方式。',
    trace = await retainedTrace('那金额呢？', uuidv7(), true, {
      previous: { ref: uuidv7(), text: '那响应时间呢？' },
      ancestors: [{ ref: ancestorRef, text: ancestorText }]
    }),
    projection = deriveKnowledgeGapTraceSignals(trace.record)
  expect(projection.state, JSON.stringify(projection)).toBe('observed')
  if (trace.record.state !== 'available') throw new Error('TRACE_UNAVAILABLE')
  const facet = trace.record.payload.queryPlan?.facets.find((value) => value.sourceQueryRef === ancestorRef)
  expect(facet).toBeDefined()
  expect(projection.signals.find((signal) => signal.facetId === facet!.id)).toMatchObject({
    facetQuestion: ancestorText,
    sourceQuery: 'previous',
    fieldCoverage: { state: 'unknown', value: null }
  })
  const actor = userId(),
    collected = collectKnowledgeGapsIn(opened(), actor, { vaultId, runIds: [trace.runId] })
  expect(collected.createdIds).toHaveLength(1)
  const candidate = readKnowledgeGapsIn(opened(), actor, { vaultId }).items.items.find((value) => value.id === collected.createdIds[0])
  expect(candidate?.observations.find((value) => value.facetId === facet!.id)?.facetQuestion).toBe(ancestorText)
})

it.each([true, false])(
  'erases an aggregate and status reason on parent deletion (foreign keys %s), without revival on restoration',
  async (foreignKeys) => {
    const actor = userId(),
      conversationId = uuidv7(),
      trace = await retainedTrace(question, conversationId),
      other = await retainedTrace(question, conversationId),
      collection = collectKnowledgeGapsIn(opened(), actor, { vaultId, runIds: [trace.runId, other.runId] }),
      id = collection.createdIds[0]
    expect(collection.createdIds).toHaveLength(1)
    const preview = previewGapGovernanceIn(opened(), actor, {
      type: 'gap_status',
      vaultId,
      gapId: id,
      status: 'confirmed',
      expectedVersion: 0,
      reason: 'PRIVATE HUMAN GAP REASON'
    })
    const row = db.prepare('SELECT * FROM rag_runs WHERE id=?').get(trace.runId) as { query_payload_id: string; trace_payload_id: string }
    const restore = db.prepare('SELECT * FROM derived_payloads WHERE id IN (?,?)').all(row.query_payload_id, row.trace_payload_id) as {
      id: string
      scope_key: string
      content_hash: string
      bytes: Buffer
      created_at: number
    }[]
    db.pragma(`foreign_keys=${foreignKeys ? 'ON' : 'OFF'}`)
    try {
      db.prepare('DELETE FROM derived_payloads WHERE id=?').run(row.query_payload_id)
      expect(db.prepare('SELECT availability FROM knowledge_gap_candidates WHERE id=?').get(id)).toEqual({ availability: 'unavailable' })
      expect(
        db
          .prepare('SELECT bytes FROM derived_payloads WHERE scope_key=?')
          .get(JSON.stringify(['artifact', `change_preview:${preview.previewToken}`, 'knowledge-gap-status-preview-v1']))
      ).toBeUndefined()
      for (const payload of restore)
        db.prepare('INSERT OR IGNORE INTO derived_payloads(id,scope_key,content_hash,bytes,created_at) VALUES(?,?,?,?,?)').run(
          payload.id,
          payload.scope_key,
          payload.content_hash,
          payload.bytes,
          payload.created_at
        )
      expect(() => db.prepare("UPDATE knowledge_gap_candidates SET availability='available' WHERE id=?").run(id)).toThrow()
      const binding = db.prepare('SELECT id FROM knowledge_gap_source_bindings WHERE gap_id=? LIMIT 1').get(id) as { id: string }
      expect(() =>
        db
          .prepare("UPDATE knowledge_gap_source_bindings SET query_payload_id=?,trace_payload_id=?,availability='available' WHERE id=?")
          .run(row.query_payload_id, row.trace_payload_id, binding.id)
      ).toThrow()
    } finally {
      db.pragma('foreign_keys=ON')
    }
    const before = (db.prepare('SELECT total_changes() n').get() as { n: number }).n,
      candidate = readKnowledgeGapsIn(opened(), actor, { vaultId }).items.items.find((item) => item.id === id)
    expect(candidate).toMatchObject({
      availability: 'unavailable',
      question: null,
      observations: [],
      observedRuns: { state: 'unknown', value: null }
    })
    expect((db.prepare('SELECT total_changes() n').get() as { n: number }).n).toBe(before)
    expect(() => confirmGapGovernanceIn(opened(), actor, { previewToken: preview.previewToken, idempotencyKey: uuidv7() })).toThrow(
      'STALE_PREVIEW'
    )
  }
)

it('uses actual conversation deletion to retire the parent and pending manual status preview', async () => {
  const actor = userId(),
    trace = await retainedTrace(),
    id = collectKnowledgeGapsIn(opened(), actor, { vaultId, runIds: [trace.runId] }).createdIds[0],
    preview = previewGapGovernanceIn(opened(), actor, {
      type: 'gap_status',
      vaultId,
      gapId: id,
      status: 'deferred',
      expectedVersion: 0,
      reason: 'Review after conversation is removed'
    })
  await deleteConversation(trace.conversationId)
  expect(readChatTrace(db, vaultId, trace.runId).state).not.toBe('available')
  expect(readKnowledgeGapsIn(opened(), actor, { vaultId }).items.items.find((item) => item.id === id)).toMatchObject({
    availability: 'unavailable',
    question: null
  })
  expect(db.prepare('SELECT impact_payload_id,availability FROM change_previews WHERE id=?').get(preview.previewToken)).toEqual({
    impact_payload_id: null,
    availability: 'unavailable'
  })
  expect(() => confirmGapGovernanceIn(opened(), actor, { previewToken: preview.previewToken, idempotencyKey: uuidv7() })).toThrow(
    'STALE_PREVIEW'
  )
})

it('retires gap owners through the installed source-change subscriber before a later read', async () => {
  const actor = userId(),
    trace = await retainedTrace(),
    id = collectKnowledgeGapsIn(opened(), actor, { vaultId, runIds: [trace.runId] }).createdIds[0],
    stop = installKnowledgeLifecycle(db, vaultId)
  try {
    db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='native'").run()
    emit('sources:changed', { id: 'native' })
    expect(db.prepare('SELECT availability FROM knowledge_gap_candidates WHERE id=?').get(id)).toEqual({ availability: 'unavailable' })
    db.prepare("UPDATE sources SET ai_excluded=0 WHERE id='native'").run()
    emit('sources:changed', { id: 'native' })
    expect(db.prepare('SELECT availability FROM knowledge_gap_candidates WHERE id=?').get(id)).toEqual({ availability: 'unavailable' })
    expect(db.prepare("SELECT count(*) n FROM sources WHERE id='native' AND deleted_at IS NULL").get()).toEqual({ n: 1 })
  } finally {
    stop()
    db.prepare("UPDATE sources SET ai_excluded=0 WHERE id='native'").run()
  }
})
it('suppresses revoked parents on pure read and lets lifecycle maintenance retire them, then honors disabled retention', async () => {
  const actor = userId(),
    trace = await retainedTrace(),
    id = collectKnowledgeGapsIn(opened(), actor, { vaultId, runIds: [trace.runId] }).createdIds[0]
  db.prepare("UPDATE sources SET ai_excluded=1 WHERE id='native'").run()
  const before = (db.prepare('SELECT total_changes() n').get() as { n: number }).n
  expect(readKnowledgeGapsIn(opened(), actor, { vaultId }).items.items.find((item) => item.id === id)).toMatchObject({
    availability: 'unavailable',
    question: null,
    observations: []
  })
  expect((db.prepare('SELECT total_changes() n').get() as { n: number }).n).toBe(before)
  enforceKnowledgeGapLifetime(opened())
  expect(db.prepare('SELECT availability FROM knowledge_gap_candidates WHERE id=?').get(id)).toEqual({ availability: 'unavailable' })
  db.prepare("UPDATE sources SET ai_excluded=0 WHERE id='native'").run()
  const later = await retainedTrace(),
    laterId = collectKnowledgeGapsIn(opened(), actor, { vaultId, runIds: [later.runId] }).createdIds[0]
  setTraceRetention(db, vaultId, { enabled: false })
  expect(readKnowledgeGapsIn(opened(), actor, { vaultId }).items.items.find((item) => item.id === laterId)).toMatchObject({
    availability: 'unavailable',
    question: null
  })
  expect(env.sends).toBe(0)
})

it('projects actual retained gap observations through source filters without inventing a coverage score', async () => {
  setTraceRetention(db, vaultId, { enabled: true })
  const trace = await retainedTrace(),
    collected = collectKnowledgeGapsIn(opened(), userId(), { vaultId, runIds: [trace.runId] }),
    { governanceView } = await import('../governanceView'),
    before = db.prepare('SELECT total_changes() n').get(),
    found = new Map<string, unknown>()
  expect(collected.createdIds.length).toBeGreaterThan(0)
  let cursor: string | undefined
  do {
    const view = await governanceView({ scope: { type: 'current' }, filters: {}, kind: 'gaps', ...(cursor ? { cursor } : {}) })
    if (!view.ok) throw new Error(view.error.code)
    for (const item of view.data.items.items) if (collected.createdIds.includes(item.id)) found.set(item.id, item)
    cursor = view.data.items.nextCursor ?? undefined
  } while (cursor)
  for (const id of collected.createdIds)
    expect(found.get(id)).toMatchObject({
      id,
      type: 'gaps',
      version: 0,
      queryRefs: [trace.runId],
      coverage: { state: 'unknown', value: null, reasonCode: 'KNOWLEDGE_GAP_COVERAGE_NOT_MEASURED' }
    })
  expect(await governanceView({ scope: { type: 'current' }, filters: { search: 'NO_MATCHING_SOURCE' }, kind: 'gaps' })).toMatchObject({
    ok: true,
    data: { items: { items: [] } }
  })
  expect(db.prepare('SELECT total_changes() n').get()).toEqual(before)
})

it('atomically applies the public confirmed retention policy, rolls back failed cleanup, and never restores erased gap parents', async () => {
  setTraceRetention(db, vaultId, { enabled: true })
  const trace = await retainedTrace(),
    collected = await collectKnowledgeGaps({ vaultId, runIds: [trace.runId] }),
    before = await readTraceRetentionPolicy({ vaultId }),
    source = db.prepare('SELECT * FROM sources WHERE id=?').get(root.entityId)
  expect(collected.ok).toBe(true)
  if (!before.ok || !collected.ok) throw new Error('POLICY_FIXTURE_UNAVAILABLE')
  let invalidations = 0
  const stop = onMainEvent('knowledge:invalidated', () => {
      invalidations++
    }),
    input = {
      vaultId,
      policy: { ...before.data.policy, enabled: false },
      expectedPolicyHash: before.data.policyHash,
      confirmation: 'apply_retention_and_cleanup' as const
    }
  try {
    db.exec(
      "CREATE TEMP TRIGGER fail_trace_policy_cleanup BEFORE DELETE ON derived_payloads BEGIN SELECT RAISE(ABORT,'CONTROLLED_CLEANUP_FAILURE'); END"
    )
    expect(await setTraceRetentionPolicy(input)).toMatchObject({ ok: false, error: { code: 'INTERNAL' } })
    expect(await readTraceRetentionPolicy({ vaultId })).toEqual(before)
    expect(readChatTrace(db, vaultId, trace.runId).state).toBe('available')
    expect(invalidations).toBe(0)
    db.exec('DROP TRIGGER fail_trace_policy_cleanup')
    expect(await setTraceRetentionPolicy(input)).toMatchObject({ ok: true, data: { policy: { enabled: false }, retained: 0, bytes: 0 } })
    expect(invalidations).toBe(1)
    expect(db.prepare('SELECT query_payload_id,trace_payload_id FROM rag_runs WHERE id=?').get(trace.runId)).toEqual({
      query_payload_id: null,
      trace_payload_id: null
    })
    const disabled = await readTraceRetentionPolicy({ vaultId })
    if (!disabled.ok) throw new Error('POLICY_UNAVAILABLE')
    expect(
      await setTraceRetentionPolicy({ ...input, policy: before.data.policy, expectedPolicyHash: disabled.data.policyHash })
    ).toMatchObject({ ok: true })
    expect(readChatTrace(db, vaultId, trace.runId).state).not.toBe('available')
    const candidates = await readKnowledgeGaps({ vaultId })
    expect(candidates.ok).toBe(true)
    if (candidates.ok)
      for (const id of collected.data.createdIds)
        expect(candidates.data.items.items.find((item) => item.id === id)).toMatchObject({
          availability: 'unavailable',
          question: null,
          observations: []
        })
    expect(db.prepare('SELECT * FROM sources WHERE id=?').get(root.entityId)).toEqual(source)
    expect(db.pragma('foreign_key_check')).toEqual([])
    expect(env.sends).toBe(0)
  } finally {
    stop()
    db.exec('DROP TRIGGER IF EXISTS fail_trace_policy_cleanup')
    setTraceRetention(db, vaultId, before.data.policy)
  }
})
