import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { channel } from 'node:diagnostics_channel'
import type { ClientRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChatScope } from '@shared/schemas'
import type { RecordingFilters } from '@shared/lens'
const f = vi.hoisted(() => ({
  sql: null as Database.Database | null,
  db: null as ReturnType<typeof drizzle> | null,
  dir: '',
  ready: false,
  mode: 'local',
  calls: 0,
  published: false,
  native: false,
  ownerSignal: undefined as AbortSignal | undefined,
  vectors: new Map<string, number[]>()
}))
vi.mock('../../../db', async (original) => ({ ...(await original<object>()), getDb: () => f.db, getSqlite: () => f.sql }))
vi.mock('electron', () => ({
  app: { getPath: () => f.dir, getAppPath: () => process.cwd(), isPackaged: false, getLocale: () => 'en', once() {}, on() {} },
  ipcMain: { on() {}, handle() {} },
  BrowserWindow: { getAllWindows: () => [] }
}))
vi.mock('../../../events', () => ({ emit: () => {}, onMainEvent: () => () => {} }))
vi.mock('electron-log/main', () => ({ default: { info() {}, warn() {}, error() {} } }))
vi.mock('../../jobs', async (original) => ({ ...(await original<object>()), enqueue: () => {}, registerJobKind: () => {} }))
vi.mock('../localEmbedding', async (original) => ({
  ...(await original<object>()),
  withEmbeddingSession: async (operation: (transport: LocalEmbeddingSession) => Promise<unknown>) => {
    if (!f.ready) throw new Error('CONTROLLED_MODEL_UNAVAILABLE')
    return operation(transport)
  },
  withInstalledEmbeddingSession: async (
    operation: (transport: LocalEmbeddingSession) => Promise<unknown>,
    owner: { signal?: AbortSignal; assertCurrent(): void }
  ) => {
    owner.assertCurrent()
    f.ownerSignal = owner.signal
    if (!f.ready) throw new Error('CONTROLLED_MODEL_UNAVAILABLE')
    return operation(transport)
  }
}))
import type { LocalEmbeddingSession } from '../localEmbedding'
import type { RerankerLease } from '../rerank'
import type { RetrievalTraceEvent, RetrievalTraceSink } from '../retrievalTrace'
import { retrieve as ownedRetrieve } from '../retrieve'
import { createRequestReadSession } from '../requestReadSession'
import type { QueryInput } from '../queryPlan'
import { v7 as uuidv7 } from 'uuid'
import { publishSelectedCorpus } from './selectedRetrievalFixture'
import { freezeEmbeddingSpace, localEmbeddingProfile } from '../embeddingProfile'
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { registerPayloadFunctions } from '../../../db/derivedPayloads'
import * as payloads from '../../../db/derivedPayloads'
import { replaceSegments, listSegments } from '../../segments'
import { prepareProjectTurn } from '../projectContext'
import { selectedCandidates, RETRIEVAL } from '../retrievalCandidates'
import { RepresentationStore } from '../representationStore'
import { fullSourceEvidence } from '../context'
import { stopInstalledReranker } from '../localReranker'
import { hasRealRerankerFixture, prepareRealRerankerFixture } from './fixtures/realReranker'
const vaultId = 'knowledge-fixture'
const transport: LocalEmbeddingSession = {
  artifactHash: 'a'.repeat(64),
  runtimeHash: 'b'.repeat(64),
  configurationIdentity: 'knowledge-fixture',
  maxInputTokens: { state: 'known', value: 8192 },
  assertCurrent() {},
  count: async () => ({ state: 'known', value: 10 }),
  embed: async (texts) => {
    f.calls++
    return texts.map(() => [1, ...Array(767).fill(0)])
  }
}
beforeEach(() => {
  f.ready = false
  f.mode = 'local'
  f.calls = 0
  f.published = false
  f.native = false
  f.ownerSignal = undefined
  f.vectors.clear()
  f.dir = mkdtempSync(join(tmpdir(), 'jiwei-knowledge-selected-'))
  f.sql = openKnowledgeConnection(join(f.dir, 'jiwei.db'))
  f.sql.loadExtension(getLoadablePath())
  registerPayloadFunctions(f.sql)
  f.db = drizzle(f.sql)
  migrate(f.db, { migrationsFolder: 'resources/migrations' })
  writeFileSync(
    join(f.dir, 'jiwei-config.json'),
    JSON.stringify({ dataDir: f.dir, vaults: [{ id: vaultId, name: 'Fixture', path: f.dir }] })
  )
  f.sql
    .prepare("INSERT INTO conversations(id,title,scope,incognito,created_at,updated_at) VALUES('chat','fixture',?,0,1,1)")
    .run(JSON.stringify({ type: 'all' }))
  f.sql
    .prepare(
      "INSERT INTO providers(id,kind,name,base_url,models,created_at,updated_at) VALUES('fixture','openai-compatible','fixture','https://fixture.invalid','[]',1,1)"
    )
    .run()
})
afterEach(() => {
  f.sql?.close()
  rmSync(f.dir, { recursive: true, force: true })
})
function source(id: string, opts: { title?: string; space?: string; excluded?: number; deleted?: number } = {}) {
  f.sql!.prepare(
    'INSERT INTO sources(id,title,kind,space,ai_excluded,deleted_at,accessed_at,created_at,updated_at) VALUES(?,?,?,?,?,?,1,1,1)'
  ).run(id, opts.title ?? `合成${id}`, 'document', opts.space ?? 'library', opts.excluded ?? 0, opts.deleted ?? null)
  if (opts.space === 'attachment')
    f.sql!.prepare("INSERT INTO conversation_attachments(conversation_id,source_id,created_at) VALUES('chat',?,1)").run(id)
}
function segments(id: string, texts: string[], heading = '') {
  replaceSegments(
    id,
    texts.map((text) => ({ text, heading, kind: 'paragraph', locator: {} }))
  )
  return listSegments(id)
}
function vector(ownerId: string, _parentId: string, x = 1, y = 0) {
  f.vectors.set(ownerId, [x, y, ...Array(766).fill(0)])
}
/** Explicit fixture production precedes the owned search; this is not a production fallback. */
async function retrieve(
  query: string,
  scope: ChatScope,
  limit = 8,
  filters: RecordingFilters = {},
  prefer?: string | null,
  conversationId: string | null = null,
  options: {
    signal?: AbortSignal
    vectorTimeoutMs?: number
    deadline?: number
    priorityIds?: { notes: string[]; sources: string[] }
    reranker?: RerankerLease
    originalQuery?: string
    queryInput?: QueryInput
    traceSink?: RetrievalTraceSink
    focusFirstFacet?: boolean
  } = {}
) {
  const db = f.sql!,
    roots = db
      .prepare("SELECT id,space FROM sources WHERE deleted_at IS NULL AND (ai_excluded=0 OR space='attachment') ORDER BY rowid")
      .all() as { id: string; space: string }[]
  const settings = JSON.stringify({
    embedding: f.mode === 'cloud' ? { mode: 'cloud', providerId: 'fixture', model: 'fixture' } : { mode: 'local' }
  })
  // Concurrent searches use one stable configuration. A redundant settings
  // write would deliberately invalidate the other request's live policy stamp.
  if (db.prepare("SELECT value FROM settings WHERE key='ai'").pluck().get() !== settings)
    db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('ai',?)").run(settings)
  if (!f.published && !f.native) {
    publishSelectedCorpus(
      db,
      vaultId,
      roots
        .map(({ id }) => ({
          root: { vaultId, entityType: 'source' as const, entityId: id },
          units: listSegments(id).map((unit) => ({
            nativeId: unit.id,
            text: unit.text,
            vectors: f.vectors.has(unit.id) ? [f.vectors.get(unit.id)!] : []
          }))
        }))
        .filter((root) => root.units.length),
      { conversationId: 'chat', ...(f.ready ? { space: freezeEmbeddingSpace(db, localEmbeddingProfile(transport)) } : {}) }
    )
    f.published = true
  }
  const requestedHardScope =
    scope.type === 'all'
      ? null
      : scope.type === 'none'
        ? []
        : [
            ...scope.notes.map((entityId) => ({ vaultId, entityType: 'note' as const, entityId })),
            ...scope.sources.map((entityId) => ({ vaultId, entityType: 'source' as const, entityId }))
          ]
  const reader = createRequestReadSession(
    { connection: db, vaultId },
    {
      requestedHardScope,
      conversationId,
      purpose: 'semantic_judgment',
      sink: { type: 'local' },
      queryEmbeddingSink: null,
      constraints: [],
      currentSupplements: f.native ? roots.map(({ id }) => ({ vaultId, entityType: 'source', entityId: id })) : []
    },
    { signal: options.signal, query: options.queryInput ?? { text: options.originalQuery ?? query } }
  )
  try {
    return await ownedRetrieve(query, scope, limit, filters, prefer, undefined, {
      readSession: reader,
      vectorTimeoutMs: options.vectorTimeoutMs,
      deadline: options.deadline,
      priorityIds: options.priorityIds,
      reranker: options.reranker,
      traceSink: options.traceSink,
      focusFacetIds: options.focusFirstFacet ? [reader.queryPlan!.facets[0].id] : undefined
    })
  } finally {
    reader.release()
  }
}

describe('生产检索的范围、隐私和独立候选预算', () => {
  it('T041 records actual channel ranks and budget omissions before the final hit array exists', async () => {
    source('trace-source')
    segments('trace-source', Array(3).fill('TRACE-041 参数为5，PRIVATE_TRACE_BODY_SENTINEL。'))
    const events: RetrievalTraceEvent[] = []
    const result = await retrieve('TRACE-041 参数', { type: 'all' }, 1, {}, 'trace-source', null, {
      traceSink: { emit: (event) => events.push(event) }
    })
    expect(result.hits).toHaveLength(1)
    const channel = events.find((event) => event.stage === 'channel' && event.data.channel === 'exact')
    expect(channel?.stage).toBe('channel')
    if (channel?.stage !== 'channel') throw new Error('Actual channel event missing')
    expect(channel.data.candidates?.map((candidate) => candidate.rank)).toEqual([1, 2, 3])
    const selection = events.find((event) => event.stage === 'selection')
    expect(selection?.stage).toBe('selection')
    if (selection?.stage !== 'selection') throw new Error('Actual selection event missing')
    expect(selection.data.selected).toHaveLength(1)
    expect(selection.data.omitted).toHaveLength(0)
    const observed = new Set(channel.data.candidates?.map((candidate) => candidate.key))
    const fusion = events.find((event) => event.stage === 'rrf')
    expect(fusion?.stage).toBe('rrf')
    if (fusion?.stage !== 'rrf') throw new Error('Actual RRF event missing')
    expect(fusion.data.aggregation).toBe('best_rank_by_signal')
    for (const key of observed)
      expect(
        fusion.data.votes.filter((vote) => vote.key === key && ['keyword', 'short'].includes(vote.channel)).length
      ).toBeLessThanOrEqual(1)
    for (const candidate of fusion.data.scores)
      expect(candidate.score).toBeCloseTo(
        fusion.data.votes.filter((vote) => vote.key === candidate.key).reduce((sum, vote) => sum + vote.contribution, 0),
        12
      )
    const weights = events.find((event) => event.stage === 'weight')
    if (weights?.stage !== 'weight') throw new Error('Actual weight event missing')
    expect(weights.data.candidates).toHaveLength(3)
    for (const candidate of weights.data.candidates) {
      expect(candidate.factors.preferred).toBe(1.15)
      expect(candidate.weightedScore).toBeCloseTo(candidate.baseScore * candidate.factor, 12)
    }
    const dedup = events.find((event) => event.stage === 'dedup')
    expect(dedup?.stage).toBe('dedup')
    if (dedup?.stage !== 'dedup') throw new Error('Actual grouping event missing')
    expect(dedup.data.groups.some((group) => group.kind === 'exact' && group.members.length === 3)).toBe(true)
    expect(dedup.data.eliminatedKeys).toHaveLength(2)
    expect(dedup.data.eliminatedKeys.every((key) => observed.has(key))).toBe(true)
    expect(JSON.stringify(events)).not.toContain('PRIVATE_TRACE_BODY_SENTINEL')
  })

  it('returns one exact copy and retains conflicting numbers and conditions even when the strings are similar', async () => {
    source('duplicate-numbers')
    const unchanged = '检验编号 DQ-023。设备执行前必须在标准工作模式完成安全回路核验。允许 14 kPa 开始作业。',
      changed = unchanged.replace('14 kPa', '19 kPa'),
      prohibiting = unchanged.replace('允许', '禁止')
    segments('duplicate-numbers', [unchanged, unchanged, changed, prohibiting])
    f.sql!.prepare("UPDATE sources SET accessed_at=?,updated_at=45 WHERE id='duplicate-numbers'").run(Date.now())
    const result = await retrieve('编号 DQ-023 的安全回路作业条件', { type: 'all' }, 8)
    expect(result.hits.filter(({ text }) => text === unchanged)).toHaveLength(1)
    expect(new Set(result.hits.map(({ text }) => text))).toEqual(new Set([unchanged, changed, prohibiting]))
    expect(result.hits.every(({ updatedAt }) => updatedAt === 45)).toBe(true)
    expect(result.evidenceGroups?.flatMap((group) => group.members)).toHaveLength(4)
  })

  it('ranks repeated exact identifiers by the question text around them', async () => {
    source('identifier-context')
    const context = 'XJ-019 的安全阀启动条件是排气管完全畅通。'
    segments('identifier-context', ['XJ-019 的封箱编号记录。', context, 'XJ-019 的采购台账。'])
    const result = await retrieve('XJ-019 安全阀启动条件', { type: 'all' }, 1)
    expect(result.hits[0].text).toBe(context)
  })

  it('T041 distinguishes an unexecuted KNN channel from a measured empty candidate list', async () => {
    source('trace-no-vector')
    segments('trace-no-vector', ['词法实际可读。'])
    const events: RetrievalTraceEvent[] = []
    await retrieve('实际可读', { type: 'all' }, 8, {}, null, null, { traceSink: { emit: (event) => events.push(event) } })
    expect(events).toContainEqual(
      expect.objectContaining({
        stage: 'channel',
        status: 'not_executed',
        data: expect.objectContaining({ channel: 'vector', candidates: null, candidateTotal: null })
      })
    )
    expect(events.some((event) => event.stage === 'channel' && event.status === 'completed')).toBe(true)
  })

  it('T041 keeps concurrent request identities and event sequences isolated', async () => {
    source('trace-left')
    source('trace-right')
    segments('trace-left', ['TRACELEFT evidence.'])
    segments('trace-right', ['TRACERIGHT evidence.'])
    const events: RetrievalTraceEvent[] = []
    const traceSink = { emit: (event: RetrievalTraceEvent) => events.push(event) }
    await Promise.all([
      retrieve('TRACELEFT', { type: 'items', notes: [], sources: ['trace-left'] }, 1, {}, null, null, { traceSink }),
      retrieve('TRACERIGHT', { type: 'items', notes: [], sources: ['trace-right'] }, 1, {}, null, null, { traceSink })
    ])
    const runIds = [...new Set(events.map((event) => event.runId))]
    expect(runIds).toHaveLength(2)
    for (const id of runIds) {
      const run = events.filter((event) => event.runId === id)
      expect(new Set(run.map((event) => event.requestId)).size).toBe(1)
      expect(run.map((event) => event.sequence)).toEqual(run.map((_, index) => index + 1))
      expect(run.at(-1)?.stage).toBe('finish')
    }
    expect(new Set(events.map((event) => event.requestId)).size).toBe(2)
  })

  it('T041 trace delivery cannot bypass a revocation during the query event', async () => {
    source('trace-revoked')
    segments('trace-revoked', ['TRACE_REVOKED_BODY is private evidence.'])
    const events: RetrievalTraceEvent[] = []
    await expect(
      retrieve('private evidence', { type: 'all' }, 1, {}, null, null, {
        traceSink: {
          emit: (event) => {
            events.push(event)
            if (event.stage === 'query') f.sql!.prepare("UPDATE sources SET ai_excluded=1 WHERE id='trace-revoked'").run()
          }
        }
      })
    ).rejects.toThrow()
    expect(JSON.stringify(events)).not.toContain('TRACE_REVOKED_BODY')
    expect(events.some((event) => event.stage === 'channel' && event.status === 'completed')).toBe(false)
  })

  it('T041 a failing diagnostic sink is reported without breaking ordinary retrieval', async () => {
    source('trace-sink')
    segments('trace-sink', ['TRACE_SINK readable evidence.'])
    const result = await retrieve('readable evidence', { type: 'all' }, 1, {}, null, null, {
      traceSink: {
        emit: () => {
          throw new Error('UNSAFE_DIAGNOSTIC_DETAIL')
        }
      }
    })
    expect(result.hits).toHaveLength(1)
    expect(result.trace).toMatchObject({ captureState: 'not_collected', reasonCode: 'TRACE_SINK_FAILED' })
  })

  it('T041 vector diagnostic callbacks cannot roll back a real permission revocation', async () => {
    f.ready = true
    source('trace-vector-revoked')
    const unit = segments('trace-vector-revoked', ['vector diagnostic permission evidence.'])[0]
    vector(unit.id, 'trace-vector-revoked')
    let revoked = 0
    const outcome = await retrieve('permission evidence', { type: 'all' }, 1, {}, null, null, {
      traceSink: {
        emit: (event) => {
          if (event.stage === 'channel' && event.data.channel === 'vector' && event.status === 'completed') {
            revoked++
            f.sql!.prepare("UPDATE sources SET ai_excluded=1 WHERE id='trace-vector-revoked'").run()
          }
        }
      }
    }).then(
      () => 'fulfilled',
      () => 'rejected'
    )
    expect(revoked).toBe(1)
    expect(f.sql!.prepare("SELECT ai_excluded FROM sources WHERE id='trace-vector-revoked'").pluck().get()).toBe(1)
    expect(outcome).toBe('rejected')
  })

  it('T041 captures real KNN order including candidates removed by the final result budget', async () => {
    f.ready = true
    source('trace-vector-order')
    const units = segments('trace-vector-order', ['first vector body', 'second vector body', 'third vector body'])
    vector(units[0].id, 'trace-vector-order', 1, 0)
    vector(units[1].id, 'trace-vector-order', 0.8, 0.6)
    vector(units[2].id, 'trace-vector-order', 0.6, 0.8)
    const events: RetrievalTraceEvent[] = []
    const result = await retrieve('unmatched-semantic-question', { type: 'all' }, 1, {}, null, null, {
      traceSink: { emit: (event) => events.push(event) }
    })
    expect(result.hits).toHaveLength(1)
    expect(result.hits[0].ownerId).toBe(units[0].id)
    const channel = events.find((event) => event.stage === 'channel' && event.data.operation === 'knn' && event.status === 'completed')
    expect(channel?.stage).toBe('channel')
    if (channel?.stage !== 'channel') throw new Error('Actual KNN event missing')
    expect(channel.data.candidates?.map((row) => row.rank)).toEqual([1, 2, 3])
    expect(channel.data.physicalCandidates?.map((row) => row.rank)).toEqual([1, 2, 3])
    expect(channel.data.physicalCandidates?.[1].score).toBeCloseTo(0.2, 5)
    expect(channel.data.physicalCandidates?.[2].score).toBeCloseTo(0.4, 5)
    expect(channel.data.candidateTotal).toBeNull()
    expect(result.trace?.captureState).toBe('emitted')
  })

  it('T041 records authorized scope, exact overflow and unknown full counts without copying bodies', async () => {
    source('trace-allowed')
    source('trace-outside')
    source('trace-hidden', { excluded: 1 })
    segments('trace-allowed', Array(35).fill('TRACE-042 private-inscope-body.'))
    segments('trace-outside', ['TRACE-042 outside-body.'])
    segments('trace-hidden', ['TRACE-042 hidden-body.'])
    const events: RetrievalTraceEvent[] = []
    await retrieve('TRACE-042', { type: 'items', notes: [], sources: ['trace-allowed'] }, 1, {}, null, null, {
      traceSink: { emit: (event) => events.push(event) }
    })
    const scope = events.find((event) => event.stage === 'scope')
    expect(scope?.stage).toBe('scope')
    if (scope?.stage !== 'scope') throw new Error('Actual scope event missing')
    expect(scope.data.roots?.map((item) => item.rootRef.entityId)).toEqual(['trace-allowed'])
    const exact = events.find((event) => event.stage === 'channel' && event.data.channel === 'exact' && event.data.partition === 'selected')
    expect(exact?.stage).toBe('channel')
    if (exact?.stage !== 'channel') throw new Error('Actual exact channel missing')
    expect(exact.data.candidates).toHaveLength(20)
    expect(exact.data.omitted).toHaveLength(1)
    expect(exact.data.omitted[0].reason).toBe('exact_facet_budget')
    expect(exact.data.truncated).toBe(true)
    expect(exact.data.candidateTotal).toBeNull()
    const serialized = JSON.stringify(events)
    for (const hidden of ['trace-outside', 'trace-hidden', 'private-inscope-body', 'outside-body', 'hidden-body'])
      expect(serialized).not.toContain(hidden)
  })

  it('T041 records focused supplemental work and explicit no-work paths from their actual branches', async () => {
    source('trace-focus')
    segments('trace-focus', ['AAA-1 功率：5 kW。', 'BBB-2 功率：8 kW。'])
    const events: RetrievalTraceEvent[] = []
    const result = await retrieve('AAA-1功率；BBB-2功率', { type: 'all' }, 8, {}, null, null, {
      focusFirstFacet: true,
      traceSink: { emit: (event) => events.push(event) }
    })
    const supplemental = events.filter((event) => event.stage === 'supplement')
    expect(supplemental.map((event) => event.data.phase)).toEqual(['started', 'finished'])
    expect(supplemental.at(-1)?.data.returnedCount).toBe(result.hits.length)
    const empty: RetrievalTraceEvent[] = []
    await retrieve('AAA-1功率', { type: 'none' }, 8, {}, null, null, { traceSink: { emit: (event) => empty.push(event) } })
    expect(empty).toContainEqual(expect.objectContaining({ stage: 'execution', status: 'not_executed' }))
    expect(empty.some((event) => event.stage === 'channel')).toBe(false)
  })

  it('T041 records source view reads before transient lexical matching without copying their text', async () => {
    f.native = true
    source('trace-captured')
    segments('trace-captured', ['节拍 TRANSIENT_TRACE_BODY_ONE。', '节拍 TRANSIENT_TRACE_BODY_TWO。'])
    const events: RetrievalTraceEvent[] = []
    const result = await retrieve('节拍', { type: 'all' }, 1, {}, null, null, { traceSink: { emit: (event) => events.push(event) } })
    expect(result.hits).toHaveLength(1)
    const view = events.find((event) => event.stage === 'read' && event.data.operation === 'source_view')
    expect(view?.stage).toBe('read')
    if (view?.stage !== 'read') throw new Error('Source view read event missing')
    expect(view.data.returnedUnitCount).toBe(2)
    expect(view.data.requestedKeys).toBeNull()
    expect(view.data.rootRef?.entityId).toBe('trace-captured')
    expect(JSON.stringify(events)).not.toContain('TRANSIENT_TRACE_BODY')
  })

  it('T041 a depleted deadline declares unexecuted queries without invalid or invented ranks', async () => {
    f.ready = true
    source('trace-deadline')
    const unit = segments('trace-deadline', ['TRACE_DEADLINE evidence.'])[0]
    vector(unit.id, 'trace-deadline')
    const events: RetrievalTraceEvent[] = []
    const result = await retrieve('TRACE_DEADLINE', { type: 'all' }, 1, {}, null, null, {
      deadline: performance.now(),
      traceSink: { emit: (event) => events.push(event) }
    })
    expect(result.trace?.captureState).toBe('emitted')
    expect(f.calls).toBe(0)
    const skipped = events.find((event) => event.stage === 'execution' && event.data.scope === 'queries')
    expect(skipped?.status).toBe('not_executed')
    if (skipped?.stage !== 'execution') throw new Error('Unexecuted query declaration missing')
    expect(skipped.data.queryIndices.length).toBeGreaterThan(0)
    expect(events.some((event) => event.stage === 'channel' && event.status === 'completed')).toBe(false)
  })

  it('T041 preserves distinct priority scope and the actual rank consumed by RRF', async () => {
    source('trace-priority')
    source('trace-other')
    segments('trace-priority', ['TRACEPROJECT priority evidence.'])
    segments('trace-other', ['TRACEPROJECT other evidence.'])
    const events: RetrievalTraceEvent[] = []
    await retrieve('TRACEPROJECT', { type: 'all' }, 1, {}, null, null, {
      priorityIds: { notes: [], sources: ['trace-priority'] },
      traceSink: { emit: (event) => events.push(event) }
    })
    const selected = events.find(
      (event) => event.stage === 'channel' && event.data.channel === 'keyword' && event.data.partition === 'selected'
    )
    const priority = events.find(
      (event) => event.stage === 'channel' && event.data.channel === 'keyword' && event.data.partition === 'priority'
    )
    const merged = events.find(
      (event) => event.stage === 'channel' && event.data.channel === 'keyword' && event.data.partition === 'merged'
    )
    if (selected?.stage !== 'channel' || priority?.stage !== 'channel' || merged?.stage !== 'channel')
      throw new Error('Priority channel facts missing')
    expect(priority.data.candidateScopeHash).not.toBe(selected.data.candidateScopeHash)
    expect(merged.data.candidateScopeHash).toBe(selected.data.candidateScopeHash)
    expect(merged.data.candidates?.[0].key).toBe(priority.data.candidates?.[0].key)
    expect(merged.data.operation).toBe('merge')
  })

  it('T041 links interleaved identifier channel ranks to each actual best-rank RRF vote', async () => {
    source('trace-interleaved')
    segments('trace-interleaved', ['AAA-1 参数一。', 'AAA-1 参数二。', 'AAA-1 参数三。', 'BBB-2 参数四。'])
    const events: RetrievalTraceEvent[] = []
    await retrieve('AAA-1；BBB-2', { type: 'all' }, 2, {}, null, null, { traceSink: { emit: (event) => events.push(event) } })
    const fusion = events.find((event) => event.stage === 'rrf')
    if (fusion?.stage !== 'rrf') throw new Error('RRF facts missing')
    const votes = fusion.data.votes.filter((vote) => vote.channel === 'exact')
    expect(votes).toHaveLength(4)
    for (const vote of votes) {
      const channel = events.find(
        (event) =>
          event.stage === 'channel' &&
          event.data.channel === 'exact' &&
          event.data.aggregation === 'round_robin_facets' &&
          event.data.queryIndex === vote.queryIndex
      )
      if (channel?.stage !== 'channel') throw new Error('Actual interleaved input missing')
      expect(channel.data.candidates?.find((row) => row.key === vote.key)?.rank).toBe(vote.rank)
      expect(vote.contribution).toBeCloseTo(vote.weight / (fusion.data.constant + vote.index), 12)
    }
  })

  it('T044 preserves an ancestor identifier through the actual exact channel', async () => {
    source('identified')
    const rows = segments('identified', [...Array(60).fill('XJ-0177 的功率是99 kW。'), 'XJ-017 的功率是12 kW。'])
    const queryInput = {
      text: '那功率呢？',
      previous: { ref: uuidv7(), text: '那尺寸呢？' },
      ancestors: [{ ref: uuidv7(), text: 'XJ-017 的参数是什么？' }]
    }
    const result = await retrieve(queryInput.text, { type: 'all' }, 1, {}, null, null, { queryInput })
    expect(result.hits[0].ownerId).toBe(rows.at(-1)!.id)
    expect(result.lexicalFacets?.find((facet) => facet.normalized === 'xj-017')).toMatchObject({
      state: 'searched',
      candidateCount: 1,
      returnedEvidenceCount: 1
    })
  })
  it('T044 does not report a vector search merely because query encoding succeeded', async () => {
    f.ready = true
    source('no-vector-member')
    segments('no-vector-member', ['词法可读但没有向量成员。'])
    const result = await retrieve('词法可读', { type: 'all' })
    expect(result.hits).toHaveLength(1)
    expect(result.method).toBe('lexical')
    expect(result.reasonCodes).toContain('SELECTED_VECTOR_MEMBERS_UNAVAILABLE')
    expect(result.queryFacets?.every((facet) => facet.vector !== 'searched')).toBe(true)
  })
  it.each(['比较《甲方案》和《乙方案》的尺寸。', '比较《乙方案》和《甲方案》的尺寸。'])(
    'T044 keeps independently searched objects reachable after mention reorder: %s',
    async (query) => {
      source('left', { title: '甲方案' })
      source('right', { title: '乙方案' })
      segments(
        'left',
        Array.from({ length: 50 }, (_, index) => `尺寸 尺寸 尺寸 甲方测量点 ${index} 的长度是100毫米。`)
      )
      segments('right', ['尺寸是200毫米。'])
      const result = await retrieve(query, { type: 'all' }, 2)
      expect(new Set(result.hits.map((hit) => hit.parentId))).toEqual(new Set(['left', 'right']))
    }
  )
  it('T044 searches tail terms beyond the old first40 lexical terms', async () => {
    source('tail')
    const unit = segments('tail', ['tailuniquefact confirms the requested result.'])[0]
    const filler = Array.from({ length: 110 }, (_, i) => 'topic' + String.fromCharCode(97 + Math.floor(i / 26), 97 + (i % 26))).join(' ')
    const result = await retrieve(filler + ' tailuniquefact', { type: 'all' })
    expect(result.hits.some((hit) => hit.ownerId === unit.id)).toBe(true)
    expect(result.queryFacets?.some((facet) => facet.lexical === 'searched')).toBe(true)
  })
  it('T044 generated tool rewrites supplement the immutable original within its excluded scope', async () => {
    source('keep', { title: '保留方案' })
    source('excluded', { title: '旧方案' })
    const target = segments('keep', ['tailuniquefact is the retained evidence.'])[0]
    segments('excluded', ['rewriteonlysecret tailuniquefact'])
    const result = await retrieve('rewriteonlysecret', { type: 'all' }, 8, {}, null, null, {
      originalQuery: 'tailuniquefact；排除《旧方案》。'
    })
    expect(result.hits.map((hit) => hit.ownerId)).toContain(target.id)
    expect(result.hits.some((hit) => hit.parentId === 'excluded')).toBe(false)
  })
  it('T044 reports bounded unhandled facets without dropping the preserved tail', async () => {
    source('tail')
    segments('tail', ['尾部唯一约束有真实匹配。'])
    const text =
      Array.from(
        { length: 1500 },
        (_, i) => 'topic' + String.fromCharCode(97 + Math.floor(i / 676), 97 + (Math.floor(i / 26) % 26), 97 + (i % 26))
      ).join(' ') + '；尾部唯一约束'
    const result = await retrieve(text, { type: 'all' }, 30)
    expect(result.hits.some((hit) => hit.parentId === 'tail')).toBe(true)
    expect(result.availability).toBe('partial')
    expect(result.reasonCodes).toContain('QUERY_FACET_UNHANDLED')
    expect(result.queryFacets?.some((facet) => facet.lexical === 'unhandled' || facet.lexical === 'partial')).toBe(true)
  })
  it('关键词在范围内取候选，范围外的更强匹配不能挤走目标', async () => {
    source('outside')
    source('target')
    segments('outside', Array(100).fill('合成稀有条件'))
    const target = segments('target', ['合成稀有条件，目标资料还带有长一些的独立说明。'])[0]
    const hits = (await retrieve('合成稀有条件', { type: 'items', notes: [], sources: ['target'] }, 8)).hits
    expect(hits.map((h) => h.ownerId)).toEqual([target.id])
  })
  it('向量在范围内精确计算，外部100个更相似片段不遮住目标', async () => {
    f.ready = true
    source('outside')
    source('target')
    for (const s of segments(
      'outside',
      Array.from({ length: 100 }, (_, i) => `完全无关的独立资料第${i}条。`)
    ))
      vector(s.id, 'outside')
    const target = segments('target', ['目标资料没有字面重合，但是语义上相关。'])[0]
    vector(target.id, 'target', 0.8, 0.6)
    const hits = (await retrieve('语义探针', { type: 'items', notes: [], sources: ['target'] }, 8)).hits
    expect(hits.map((h) => h.ownerId)).toEqual([target.id])
    expect(hits[0].sim).toBeCloseTo(0.8)
  })
  it('所有候选入口先排除隐私/删除/附件，allow仅开放附件而不覆盖库内开关', async () => {
    source('private', { excluded: 1 })
    source('deleted', { deleted: 1 })
    source('attachment', { space: 'attachment', excluded: 0 })
    source('public')
    segments('private', Array(50).fill('隔离合成条件PRIVATE-MARKER'))
    segments('deleted', ['隔离合成条件DELETED-MARKER'])
    segments('attachment', ['隔离合成条件ATTACHMENT-MARKER'])
    segments('public', ['隔离合成条件公开且可核查。'])
    const hits = (await retrieve('隔离合成条件', { type: 'all' }, 8)).hits
    expect(hits.map((h) => h.parentId)).toEqual(['public'])
    const allowed = (await retrieve('隔离合成条件', { type: 'all' }, 8, {}, null, 'chat')).hits
    expect(allowed.some((h) => h.parentId === 'attachment')).toBe(true)
    expect(allowed.some((h) => ['private', 'deleted'].includes(h.parentId))).toBe(false)
  })
  it('captured original两字词能匹配正文和路径，按命中词频排序', async () => {
    f.native = true
    source('many')
    source('one')
    source('heading')
    segments('many', ['节拍节拍节拍的合成验收条件。'])
    segments('one', ['节拍的另一项条件。'])
    segments('heading', ['只有标题包含这个关键词。'], '第一章节拍')
    const hits = (await retrieve('节拍', { type: 'all' }, 8)).hits
    expect(hits[0].parentId).toBe('many')
    expect(new Set(hits.map((h) => h.parentId))).toEqual(new Set(['many', 'one', 'heading']))
    expect(hits.find((h) => h.parentId === 'heading')?.heading).toBe('第一章节拍')
  })
  it('精确编号独立一路能优先于没有该编号的向量近似资料', async () => {
    f.ready = true
    source('exact')
    source('similar')
    const exact = segments('exact', ['设备ZK-9911的合成验收条件为证据完整。'])[0]
    for (const s of segments('similar', ['设备相近条件的合成说明，未包含目标编号。'])) vector(s.id, 'similar')
    expect((await retrieve('“ZK-9911”', { type: 'all' }, 8)).hits[0].ownerId).toBe(exact.id)
  })
  it('returns citeable text when a title route finds an empty Word section', async () => {
    source('ledger', { title: '设备交付台账' })
    const [section, row] = segments('ledger', ['', 'XJ-TAIL-250\n13台'])
    const root = { vaultId, entityType: 'source' as const, entityId: 'ledger' }
    publishSelectedCorpus(f.sql!, vaultId, [
      {
        root,
        units: [
          { nativeId: section.id, text: section.text, kind: 'section' },
          { nativeId: row.id, text: row.text, kind: 'paragraph' }
        ]
      }
    ])
    f.published = true

    const { hits } = await retrieve('设备交付台账 XJ-TAIL-250 的数量是多少？', { type: 'items', notes: [], sources: ['ledger'] })
    expect(hits.map(({ text }) => text)).toEqual([row.text])
  })
  it('云端向量不接收带私有附件的检索文本', async () => {
    f.ready = true
    f.mode = 'cloud'
    source('attachment', { space: 'attachment', excluded: 1 })
    segments('attachment', ['隔离合成条件ATTACHMENT-MARKER'])
    expect((await retrieve('隔离合成条件', { type: 'all' }, 8, {}, null, 'chat')).hits).toHaveLength(1)
    expect(f.calls).toBe(0)
  })
})

it.each(['candidates', 'whole source'] as const)('%s batches synchronous evidence without replanning the corpus per unit', (operation) => {
  source('batch')
  const parts = segments(
    'batch',
    Array.from({ length: 96 }, (_, i) => `BATCH_EVIDENCE_${i}`)
  )
  const root = { vaultId, entityType: 'source' as const, entityId: 'batch' }
  publishSelectedCorpus(f.sql!, vaultId, [{ root, units: parts.map((part) => ({ nativeId: part.id, text: part.text })) }])
  const reader = createRequestReadSession(
    { connection: f.sql!, vaultId },
    {
      requestedHardScope: [root],
      conversationId: null,
      purpose: 'semantic_judgment',
      sink: { type: 'local' },
      queryEmbeddingSink: null,
      constraints: [],
      currentSupplements: []
    }
  )
  const manifestReads = vi.spyOn(RepresentationStore.prototype, 'getManifest')
  try {
    const candidates = selectedCandidates(reader, { type: 'all' }, {}, {})
    const keys = reader.durable!.scope.members.map((member) => 'chunk:' + member.chunkRevisionId)
    manifestReads.mockClear()
    const read = () =>
      operation === 'candidates'
        ? candidates.hydrate(keys).map((entry) => entry.unit.text)
        : fullSourceEvidence(undefined, { type: 'items', notes: [], sources: ['batch'] }, [], reader, 128000).hits.map((hit) => hit.text)
    expect(new Set(read())).toEqual(new Set(parts.map((part) => part.text)))
    // A read must keep live proof at its synchronous boundaries, with work
    // bounded by the selected roots rather than the number of returned units.
    expect(manifestReads.mock.calls.length).toBeLessThanOrEqual(20)
    f.sql!.prepare('UPDATE sources SET ai_excluded=1 WHERE id=?').run('batch')
    expect(read).toThrow()
  } finally {
    manifestReads.mockRestore()
    reader.release()
  }
})

it('hydrates only the requested selected chunks without decoding unrelated bodies or projections', () => {
  source('bounded')
  const parts = segments(
    'bounded',
    Array.from({ length: 96 }, (_, i) => `BOUNDED_EVIDENCE_${i}`)
  )
  const root = { vaultId, entityType: 'source' as const, entityId: 'bounded' }
  const space = freezeEmbeddingSpace(f.sql!, localEmbeddingProfile(transport))
  publishSelectedCorpus(
    f.sql!,
    vaultId,
    [{ root, units: parts.map((part) => ({ nativeId: part.id, text: part.text, vectors: [[1, ...Array(767).fill(0)]] })) }],
    { space }
  )
  const reader = createRequestReadSession(
    { connection: f.sql!, vaultId },
    {
      requestedHardScope: [root],
      conversationId: null,
      purpose: 'semantic_judgment',
      sink: { type: 'local' },
      queryEmbeddingSink: null,
      constraints: [],
      currentSupplements: []
    }
  )
  const reads = vi.spyOn(payloads, 'readDerivedPayload')
  try {
    const candidates = selectedCandidates(reader, { type: 'all' }, {}, {})
    const members = reader.durable!.scope.members
    const selected = [members[0], members.at(-1)!]
    expect(reader.readRoot(root).kind).toBe('durable_manifest')
    reads.mockClear()
    const hits = candidates.hydrate(selected.map((member) => 'chunk:' + member.chunkRevisionId))
    expect(hits.map((hit) => hit.unit.identity.id)).toEqual(selected.map((member) => member.unitId))
    expect(hits.every((hit) => parts.some((part) => part.text === hit.unit.text))).toBe(true)
    // SourceIR plus two bodies, unit metadata and projection metadata. The
    // remaining 94 units are not needed to disclose these selected hits.
    expect(reads.mock.calls.length).toBeLessThanOrEqual(8)
    reads.mockClear()
    const expanded = [...selected, members[48]]
    expect(candidates.hydrate(expanded.map((member) => 'chunk:' + member.chunkRevisionId)).map((hit) => hit.unit.identity.id)).toEqual(
      expanded.map((member) => member.unitId)
    )
    expect(reads.mock.calls.length).toBeLessThanOrEqual(5)
    f.sql!.prepare('UPDATE sources SET ai_excluded=1 WHERE id=?').run('bounded')
    expect(() => candidates.hydrate(selected.map((member) => 'chunk:' + member.chunkRevisionId))).toThrow()
  } finally {
    reads.mockRestore()
    reader.release()
  }
})

it('propagates the real reader cancellation to the model owner and releases its selected pin', async () => {
  f.ready = true
  source('cancel-source')
  const part = segments('cancel-source', ['CANCEL-017 evidence remains permission-bound.'])[0]
  vector(part.id, 'cancel-source')
  let enter!: () => void, release!: () => void
  const entered = new Promise<void>((resolve) => {
      enter = resolve
    }),
    gate = new Promise<void>((resolve) => {
      release = resolve
    })
  const original = transport.embed
  const boundary = vi.spyOn(transport, 'embed').mockImplementation(async (inputs) => {
    enter()
    await gate
    return original(inputs)
  })
  const controller = new AbortController()
  const pending = retrieve('CANCEL-017', { type: 'items', notes: [], sources: ['cancel-source'] }, 8, {}, null, null, {
    signal: controller.signal
  }).then(
    (value) => ({ value, error: null }),
    (error: unknown) => ({ value: null, error })
  )
  try {
    await entered
    const ownerSignal = f.ownerSignal
    controller.abort()
    release()
    const result = await pending
    expect(ownerSignal).toBeInstanceOf(AbortSignal)
    expect(ownerSignal!.aborted).toBe(true)
    expect(result.error).toMatchObject({ name: 'AbortError' })
    expect(result.value).toBeNull()
    expect(f.sql!.prepare("SELECT count(*) n FROM index_pins WHERE owner_type='reader'").get()).toEqual({ n: 0 })
  } finally {
    release()
    await pending
    boundary.mockRestore()
  }
})

it('discards late vectors and reports genuine lexical fallback when the vector budget expires', async () => {
  f.ready = true
  source('timeout-source')
  const part = segments('timeout-source', ['TIMEOUT-017 lexical evidence.'])[0]
  vector(part.id, 'timeout-source')
  let enter!: () => void, release!: () => void
  const entered = new Promise<void>((resolve) => {
      enter = resolve
    }),
    gate = new Promise<void>((resolve) => {
      release = resolve
    })
  const original = transport.embed
  const boundary = vi.spyOn(transport, 'embed').mockImplementation(async (inputs) => {
    enter()
    await gate
    return original(inputs)
  })
  const pending = retrieve('TIMEOUT-017', { type: 'items', notes: [], sources: ['timeout-source'] }, 8, {}, null, null, {
    vectorTimeoutMs: 100
  })
  try {
    await Promise.race([entered, pending])
    await new Promise((resolve) => setTimeout(resolve, 150))
    release()
    const result = await pending
    expect(result).toMatchObject({
      method: 'lexical',
      availability: 'ready',
      reasonCodes: ['VECTOR_QUERY_TIMEOUT', 'RERANKER_NOT_CONFIGURED']
    })
    expect(result.hits[0]).toMatchObject({ parentId: 'timeout-source', via: 'keyword', text: 'TIMEOUT-017 lexical evidence.' })
    expect(result.hits[0]).not.toHaveProperty('sim')
  } finally {
    release()
    await pending
    boundary.mockRestore()
  }
})
it('uses the remaining overall budget for stalled vector I/O and preserves actual lexical evidence', async () => {
  f.ready = true
  source('overall-budget')
  const part = segments('overall-budget', ['DEADLINE-017 actual lexical evidence.'])[0]
  vector(part.id, 'overall-budget')
  let release!: () => void
  const gate = new Promise<number[][]>((resolve) => {
    release = () => resolve([[1, ...Array(767).fill(0)]])
  })
  const boundary = vi.spyOn(transport, 'embed').mockImplementation(async () => {
    const signal = f.ownerSignal!
    signal.throwIfAborted()
    return Promise.race([
      gate,
      new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    ])
  })
  const controller = new AbortController(),
    pending = retrieve('DEADLINE-017', { type: 'all' }, 8, {}, null, null, {
      signal: controller.signal,
      vectorTimeoutMs: 5000,
      deadline: performance.now() + 1400
    }).then(
      (value) => ({ value, error: null }),
      (error: unknown) => ({ value: null, error })
    )
  let observer: ReturnType<typeof setTimeout> | undefined
  try {
    const observed = await Promise.race([
      pending,
      new Promise<'still-waiting'>((resolve) => {
        observer = setTimeout(() => resolve('still-waiting'), 2000)
      })
    ])
    expect(observed).not.toBe('still-waiting')
    if (observed === 'still-waiting') return
    expect(observed.error).toBeNull()
    expect(observed.value).toMatchObject({ method: 'lexical' })
    expect(observed.value!.reasonCodes).toContain('VECTOR_QUERY_TIMEOUT')
    expect(observed.value!.hits[0]).toMatchObject({ parentId: 'overall-budget', text: 'DEADLINE-017 actual lexical evidence.' })
    expect(observed.value!.hits[0]).not.toHaveProperty('sim')
  } finally {
    clearTimeout(observer)
    controller.abort()
    release()
    await pending
    boundary.mockRestore()
  }
})
it('does not call unsearched facets or auxiliary windows searched after the overall deadline', async () => {
  source('budget-tail')
  segments('budget-tail', ['retainedfact is real evidence.'])
  const query = 'retainedfact；末尾未处理条件是什么？'
  let now = performance.now(),
    exhausted = false
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now),
    originalPrepare = f.sql!.prepare.bind(f.sql!),
    prepare = vi.spyOn(f.sql!, 'prepare').mockImplementation((sql) => {
      const statement = originalPrepare(sql)
      if (sql.includes('rag_lexical_fts MATCH')) {
        const all = statement.all.bind(statement)
        statement.all = (...args: unknown[]) => {
          const rows = all(...args)
          if (!exhausted) {
            now += 2000
            exhausted = true
          }
          return rows
        }
      }
      return statement
    })
  try {
    const result = await retrieve('auxiliary-unsearched', { type: 'all' }, 8, {}, null, null, {
      originalQuery: query,
      deadline: now + 1500
    })
    expect(exhausted).toBe(true)
    expect(result.hits.some((hit) => hit.text === 'retainedfact is real evidence.')).toBe(true)
    expect(result.availability).toBe('partial')
    expect(result.reasonCodes).toContain('RETRIEVAL_DEADLINE_EXHAUSTED')
    expect(result.reasonCodes).toContain('QUERY_VARIANT_UNHANDLED')
    expect(result.queryFacets?.some((facet) => facet.lexical === 'unhandled' || facet.lexical === 'partial')).toBe(true)
  } finally {
    prepare.mockRestore()
    clock.mockRestore()
  }
})
describe('证据选择与可核对的上下文', () => {
  it('精确副本保留每个所选证据身份，不能只用另见标题替代成员', async () => {
    source('a', { title: '合成资料甲' })
    source('b', { title: '合成资料乙' })
    const text = '合成检验要以可核对证据为依据，重复来源应合并显示。'
    segments('a', [text])
    segments('b', [text])
    const result = await retrieve('合成检验', { type: 'all' }, 8)
    expect(result.hits).toHaveLength(1)
    expect(result.hits[0].text).toBe(text)
    const members = result.evidenceGroups?.find((group) => group.kind === 'exact')?.members ?? []
    expect(new Set(members.map((member) => member.parentId))).toEqual(new Set(['a', 'b']))
    expect(new Set(members.map((member) => member.evidence?.unitId)).size).toBe(2)
    expect(members.find((member) => member.selected)?.evidence).toEqual(result.hits[0].evidence)
  })
  it.each([
    ['是', '否'],
    ['合成规则：已批准额度为1000元，生效日期2026-10-25。', '合成规则：已批准额度为1001元，生效日期2026-10-26。'],
    ['合成规则：该操作允许执行，需要保留全部核对证据。', '合成规则：该操作不允许执行，需要保留全部核对证据。']
  ])('不丢弃不同短文本、数值、日期与否定证据 %s', async (a, b) => {
    source('a', { title: '合成规则甲' })
    source('b', { title: '合成规则乙' })
    segments('a', [a])
    segments('b', [b])
    const hits = (await retrieve('合成规则甲 合成规则乙', { type: 'all' }, 8)).hits
    expect(new Set(hits.map((hit) => hit.text))).toEqual(new Set([a, b]))
    expect(new Set(hits.map((hit) => hit.evidence?.unitId)).size).toBe(2)
  })
  it('全局与显式范围只按实际总容量选择，不再叠加每份资料三条配额', async () => {
    source('a')
    source('b')
    const descriptions = [
      '青色金属的抗弯强度',
      '黄色陶瓷的热稳定性',
      '红色木料的切割位置',
      '蓝色玻璃的透光结果',
      '绿色塑料的耐水能力',
      '白色纸张的厚度判断'
    ]
    segments(
      'a',
      descriptions.map((x) => '合成检验：' + x + '。')
    )
    segments(
      'b',
      descriptions.slice(0, 4).map((x) => '合成检验：独立复核' + x + '与签字要求。')
    )
    const hits = (await retrieve('合成检验', { type: 'all' }, 8)).hits
    expect(hits).toHaveLength(8)
    expect(hits.filter((h) => h.parentId === 'a')).toHaveLength(6)
    expect(hits.filter((h) => h.parentId === 'b')).toHaveLength(2)
    expect((await retrieve('合成检验', { type: 'items', notes: [], sources: ['a'] }, 8)).hits).toHaveLength(6)
  })
  it('短段保留所选单元身份，不拼接未引用的当前相邻段', async () => {
    source('a')
    source('private', { excluded: 1 })
    const parts = segments('a', ['设备采用周期检验。', '相邻段补全了重要背景。'], '第一章')
    segments('private', ['PRIVATE-NEIGHBOR-MARKER'], '第一章')
    const hits = (await retrieve('设备采用周期', { type: 'items', notes: [], sources: ['a'] }, 8)).hits
    expect(hits[0].ownerId).toBe(parts[0].id)
    expect(hits[0].text).toBe('设备采用周期检验。')
    expect(hits[0].evidence?.nativeRefs).toHaveLength(1)
  })
})

it('authorized attachment Word body is readable and unrelated neighbors are never concatenated', async () => {
  source('attachment', { space: 'attachment' })
  replaceSegments('attachment', [
    {
      kind: 'table',
      locator: { value: 'block=1' },
      text: '| Name | Value |\n| --- | --- |\n| first | 1 |\n| second | 2 |\n| SYNTHETIC-WORD-BODY | 5 |'
    },
    { kind: 'paragraph', locator: {}, text: 'Synthetic neighbor probe' },
    { kind: 'table', locator: { dataStart: 200, totalRows: 201 }, text: 'Table\n| name |\n| --- |\n| ROW201-PRIVATE |' }
  ])
  const word = (await retrieve('SYNTHETIC-WORD-BODY', { type: 'all' }, 8, {}, null, 'chat')).hits
  expect(word[0]?.text).toContain('SYNTHETIC-WORD-BODY')
  const neighbor = (await retrieve('Synthetic neighbor probe', { type: 'all' }, 8, {}, null, 'chat')).hits
  expect(neighbor[0]?.text).not.toContain('ROW201-PRIVATE')
})
it('scope batches over500 preserve hits from both ends', async () => {
  const ids = Array.from({ length: 502 }, (_, i) => 'batch' + i)
  for (const id of ids) source(id)
  segments(ids[0], ['合成分批查询甲条件。'])
  segments(ids[501], ['合成分批查询乙条件。'])
  const hits = (await retrieve('合成分批查询', { type: 'items', notes: [], sources: ids }, 8)).hits
  expect(new Set(hits.map((h) => h.parentId))).toEqual(new Set([ids[0], ids[501]]))
})

it('over20000 scoped segments cannot be starved by closer excluded vectors', async () => {
  f.ready = true
  source('large')
  source('outside')
  f.sql!.exec(`WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<20000)
    INSERT INTO source_segments(id,source_id,ordinal,kind,text,hash,locator,created_at,updated_at)
    SELECT 'large-'||i,'large',i,'paragraph','Synthetic large scope item '||i,'h'||i,'{}',1,1 FROM n`)
  vector('large-0', 'large', 0.8, 0.6)
  for (const s of segments(
    'outside',
    Array.from({ length: 401 }, (_, i) => 'Different public semantic item ' + i)
  ))
    vector(s.id, 'outside')
  const result = await retrieve('完全无字面对应探针', { type: 'items', notes: [], sources: ['large'] }, 8)
  expect(result.hits.map((hit) => hit.ownerId)).toEqual(['large-0'])
  expect(result.hits[0].sim).toBeCloseTo(0.8)
}, 120000)

it('authorized full table retrieval reaches row201 without changing the separate preview limit', async () => {
  source('word', { space: 'attachment' })
  replaceSegments('word', [
    {
      kind: 'table',
      locator: { value: 'block=1' },
      text: '| Key |\n| --- |\n' + Array.from({ length: 100 }, (_, i) => '| A' + i + ' |').join('\n')
    },
    {
      kind: 'table',
      locator: { value: 'block=1' },
      text: '| Key |\n| --- |\n' + Array.from({ length: 100 }, (_, i) => '| B' + i + ' |').join('\n')
    },
    { kind: 'table', locator: { value: 'block=1' }, text: '| Key |\n| --- |\n| WORD-ROW201-PRIVATE |' }
  ])
  const hits = (await retrieve('WORD-ROW201-PRIVATE', { type: 'all' }, 8, {}, null, 'chat')).hits
  expect(hits[0].text).toContain('WORD-ROW201-PRIVATE')
})

it('legacy sync failure, clear and rebuild preserve actual selected immutable manifest, lexical and physical vectors', async () => {
  const { syncIndex, clearIndex } = await import('../indexer')
  const embedding = await import('../embedding')
  const { RepresentationStore } = await import('../representationStore')
  const { selectedCandidates } = await import('../retrievalCandidates')
  source('immutable')
  const native = segments('immutable', ['Legacy current body with enough indexed text.'])[0]
  const root = { vaultId, entityType: 'source' as const, entityId: 'immutable' }
  const space = freezeEmbeddingSpace(f.sql!, localEmbeddingProfile(transport))
  const published = publishSelectedCorpus(
    f.sql!,
    vaultId,
    [{ root, units: [{ nativeId: native.id, text: 'IMMUTABLE_SELECTED_A', vectors: [[1, ...Array(767).fill(0)]] }] }],
    { space }
  )
  const reader = createRequestReadSession(
    { connection: f.sql!, vaultId },
    {
      conversationId: 'chat',
      requestedHardScope: [root],
      currentSupplements: [],
      purpose: 'semantic_judgment',
      sink: { type: 'local' },
      queryEmbeddingSink: null,
      constraints: []
    }
  )
  const store = new RepresentationStore({ connection: f.sql!, vaultId }),
    active = store.active()
  const before = f.sql!.prepare(`SELECT embedding FROM ${published.catalog!.table_name} ORDER BY rowid`).all()
  const transportBoundary = vi.spyOn(embedding, 'embed').mockRejectedValueOnce(new Error('CONTROLLED_LEGACY_FAILURE'))
  try {
    await expect(
      syncIndex(
        () => {},
        () => false
      )
    ).rejects.toThrow('CONTROLLED_LEGACY_FAILURE')
    clearIndex()
    transportBoundary.mockImplementation(async (texts) => texts.map(() => [1, ...Array(511).fill(0)]))
    await syncIndex(
      () => {},
      () => false
    )
    clearIndex()
    expect(store.active()).toEqual(active)
    expect(f.sql!.prepare(`SELECT embedding FROM ${published.catalog!.table_name} ORDER BY rowid`).all()).toEqual(before)
    const candidates = selectedCandidates(reader, { type: 'all' }, {}, {})
    const lexical = candidates.lexical('IMMUTABLE_SELECTED_A')
    expect(candidates.hydrate([...lexical.keyword, ...lexical.exact]).some((item) => item.unit.text === 'IMMUTABLE_SELECTED_A')).toBe(true)
    expect(candidates.vectors([1, ...Array(767).fill(0)], space).keys).toHaveLength(1)
    expect(f.sql!.prepare('SELECT count(*) n FROM vec_chunks').get()).toEqual({ n: 0 })
  } finally {
    transportBoundary.mockRestore()
    reader.release()
  }
})

it('legacy index await cannot write or clean up a different current vault', async () => {
  const { syncIndex } = await import('../indexer')
  const embedding = await import('../embedding')
  source('switch')
  segments('switch', ['Index this actual source body before a vault switch.'])
  const original = f.sql!,
    originalDb = f.db!
  const second = openKnowledgeConnection(join(f.dir, 'second.db'))
  second.loadExtension(getLoadablePath())
  registerPayloadFunctions(second)
  const secondDb = drizzle(second)
  migrate(secondDb, { migrationsFolder: 'resources/migrations' })
  const before = second.prepare('SELECT count(*) n FROM chunks').get()
  const transportBoundary = vi.spyOn(embedding, 'embed').mockImplementation(async (texts) => {
    f.sql = second
    f.db = secondDb
    return texts.map(() => [1, ...Array(511).fill(0)])
  })
  try {
    await expect(
      syncIndex(
        () => {},
        () => false
      )
    ).rejects.toThrow('INDEX_VAULT_CHANGED')
    expect(second.prepare('SELECT count(*) n FROM chunks').get()).toEqual(before)
    expect(second.prepare('SELECT count(*) n FROM vec_chunks').get()).toEqual({ n: 0 })
    expect(original.prepare('SELECT count(*) n FROM chunks').get()).toEqual({ n: 0 })
  } finally {
    transportBoundary.mockRestore()
    f.sql = original
    f.db = originalDb
    second.close()
  }
})

it('legacy index rejects same-name provider endpoint changes before storing returned vectors', async () => {
  const { syncIndex } = await import('../indexer')
  const embedding = await import('../embedding')
  source('configuration')
  segments('configuration', ['A real source body for configuration identity checks.'])
  f.sql!.prepare("INSERT INTO settings(key,value) VALUES('ai',?)").run(
    JSON.stringify({ embedding: { mode: 'cloud', providerId: 'fixture', model: 'same-name' } })
  )
  const transportBoundary = vi.spyOn(embedding, 'embed').mockImplementation(async (texts) => {
    f.sql!.prepare("UPDATE providers SET base_url='https://changed.invalid' WHERE id='fixture'").run()
    return texts.map(() => [1, ...Array(511).fill(0)])
  })
  try {
    await expect(
      syncIndex(
        () => {},
        () => false
      )
    ).rejects.toThrow('Index content permission changed')
    expect(f.sql!.prepare('SELECT count(*) n FROM chunks').get()).toEqual({ n: 0 })
    expect(f.sql!.prepare('SELECT count(*) n FROM vec_chunks').get()).toEqual({ n: 0 })
  } finally {
    transportBoundary.mockRestore()
  }
})

function priorityReader(requestedHardScope: Parameters<typeof createRequestReadSession>[1]['requestedHardScope'] = null, native = false) {
  return createRequestReadSession(
    { connection: f.sql!, vaultId },
    {
      requestedHardScope,
      conversationId: 'chat',
      purpose: 'semantic_judgment',
      sink: { type: 'local' },
      queryEmbeddingSink: null,
      constraints: [],
      currentSupplements: native ? ['ordinary', 'project-target'].map((entityId) => ({ vaultId, entityType: 'source', entityId })) : []
    }
  )
}
it('reserves project retrieval before channel caps when real project full context is over budget', async () => {
  source('ordinary')
  source('project-target')
  const ordinary = segments(
    'ordinary',
    Array.from({ length: RETRIEVAL.KW_CANDIDATES + 5 }, (_, i) => `priorityprobe priorityprobe ${i}`)
  )
  const target = segments('project-target', ['priorityprobe ' + 'long unrelated context '.repeat(10000)])[0]
  f.sql!.prepare("INSERT INTO chat_projects(id,name,library_scope,created_at,updated_at) VALUES('project','Review','all',1,1)").run()
  f.sql!.prepare("UPDATE conversations SET project_id='project' WHERE id='chat'").run()
  f.sql!.prepare(
    "INSERT INTO project_sources(project_id,item_type,item_id,origin,created_at) VALUES('project','source','project-target','library',1)"
  ).run()
  publishSelectedCorpus(f.sql!, vaultId, [
    {
      root: { vaultId, entityType: 'source', entityId: 'ordinary' },
      units: ordinary.map((unit) => ({ nativeId: unit.id, text: unit.text }))
    },
    { root: { vaultId, entityType: 'source', entityId: 'project-target' }, units: [{ nativeId: target.id, text: target.text }] }
  ])
  const reader = priorityReader()
  try {
    const project = prepareProjectTurn('chat', false, 8192, reader)
    expect(project.full).toEqual([])
    const priorityIds = {
      notes: project.items.filter((item) => item.itemType === 'note').map((item) => item.itemId),
      sources: project.items.filter((item) => item.itemType === 'source').map((item) => item.itemId)
    }
    expect(priorityIds.sources).toContain('project-target')
    const result = await ownedRetrieve('priorityprobe', { type: 'all' }, 8, {}, null, undefined, {
      readSession: reader,
      priorityIds
    })
    expect(result.hits[0].parentId).toBe('project-target')
    expect(result.hits[0].projectSource).toBe(true)
    expect(result.hits[0].text).toBe(target.text)
    expect(result.hits.some((hit) => hit.parentId === 'ordinary')).toBe(true)
  } finally {
    reader.release()
  }
})

const projectPriority = { notes: [], sources: ['project-target'] }
function priorityCorpus(
  channel: 'keyword' | 'exact' | 'short' | 'title' | 'heading',
  native = false,
  vectorSpace?: ReturnType<typeof freezeEmbeddingSpace>
) {
  const query = { keyword: 'priorityprobe', exact: 'XJ-017', short: '预算', title: 'shared-route', heading: 'headingprobe' }[channel]
  source('ordinary', { title: channel === 'title' ? query : 'Ordinary' })
  source('project-target', { title: channel === 'title' ? query : 'Project' })
  const body = (priority: boolean) =>
    channel === 'title' || channel === 'heading' ? 'unrelated content' : `${priority ? query : query + ' ' + query} isolated`
  const ordinary = segments(
    'ordinary',
    Array.from({ length: RETRIEVAL.KW_CANDIDATES + 5 }, (_, i) => `${body(false)} ${i}`)
  )
  const target = segments('project-target', [body(true)])[0]
  const corpus = [
    {
      root: { vaultId, entityType: 'source' as const, entityId: 'ordinary' },
      units: ordinary.map((unit) => ({ nativeId: unit.id, text: unit.text }))
    },
    { root: { vaultId, entityType: 'source' as const, entityId: 'project-target' }, units: [{ nativeId: target.id, text: target.text }] }
  ].map((item) => ({
    ...item,
    units: item.units.map((unit) => ({
      ...unit,
      ...(channel === 'heading'
        ? {
            location: {
              kind: 'text' as const,
              start: 0,
              end: unit.text.length,
              chapterPath: [query],
              precision: 'exact' as const,
              validationStatus: 'verified' as const
            }
          }
        : {}),
      ...(vectorSpace ? { vectors: [[...(item.root.entityId === 'ordinary' ? [1, 0] : [0.8, 0.6]), ...Array(766).fill(0)]] } : {})
    }))
  }))
  if (!native) publishSelectedCorpus(f.sql!, vaultId, corpus, vectorSpace ? { space: vectorSpace } : {})
  return { query, target, corpus }
}
it.each(['keyword', 'exact', 'short', 'title', 'heading'] as const)(
  'reserves a selected durable project %s channel without consuming the ordinary budget',
  async (channel) => {
    const { query, target } = priorityCorpus(channel),
      reader = priorityReader()
    try {
      const ordinary = selectedCandidates(reader, { type: 'all' }, {}, {})
      const prioritized = selectedCandidates(reader, { type: 'all' }, {}, { priorityIds: projectPriority })
      const key = channel === 'heading' ? 'title' : channel
      const normalKeys = ordinary.lexical(query)[key],
        priorityKeys = prioritized.lexical(query)[key]
      if (key === 'title') {
        const returned = ordinary.hydrate(normalKeys)
        expect(returned.filter(({ view }) => view.rootRef.entityId === 'ordinary')).toHaveLength(RETRIEVAL.TITLE_ROUTE_PER_SOURCE)
        expect(returned.filter(({ view }) => view.rootRef.entityId === 'project-target')).toHaveLength(1)
        expect(priorityKeys).toHaveLength(normalKeys.length)
      } else {
        expect(ordinary.hydrate(normalKeys).some((entry) => entry.view.rootRef.entityId === 'project-target')).toBe(false)
        expect(normalKeys).toHaveLength(key === 'exact' ? RETRIEVAL.EXACT_CANDIDATES : RETRIEVAL.KW_CANDIDATES)
        expect(priorityKeys).toHaveLength(normalKeys.length + 1)
      }
      expect(prioritized.hydrate(priorityKeys).filter((entry) => entry.view.rootRef.entityId === 'project-target')).toHaveLength(1)
      const result = await ownedRetrieve(query, { type: 'all' }, 8, {}, null, undefined, {
        readSession: reader,
        priorityIds: projectPriority
      })
      expect(result.hits[0]).toMatchObject({ parentId: 'project-target', projectSource: true, text: target.text, origin: null })
    } finally {
      reader.release()
    }
  }
)
it.each(['keyword', 'exact', 'short', 'title'] as const)('reserves the same %s budget for actual native snapshots', async (channel) => {
  const { query, target } = priorityCorpus(channel, true),
    reader = priorityReader(null, true)
  try {
    const normal = selectedCandidates(reader, { type: 'all' }, {}, {}),
      prioritized = selectedCandidates(reader, { type: 'all' }, {}, { priorityIds: projectPriority })
    const before = normal.lexical(query)[channel],
      after = prioritized.lexical(query)[channel]
    if (channel === 'title') {
      expect(normal.hydrate(before).filter(({ view }) => view.rootRef.entityId === 'ordinary')).toHaveLength(
        RETRIEVAL.TITLE_ROUTE_PER_SOURCE
      )
      expect(after).toHaveLength(before.length)
    } else {
      expect(normal.hydrate(before).some((entry) => entry.view.rootRef.entityId === 'project-target')).toBe(false)
      expect(after).toHaveLength(before.length + 1)
    }
    const result = await ownedRetrieve(query, { type: 'all' }, 8, {}, null, undefined, {
      readSession: reader,
      priorityIds: projectPriority
    })
    expect(result.hits[0]).toMatchObject({ parentId: 'project-target', projectSource: true, text: target.text })
    expect(result.hits[0].evidence?.bindingKind).toBe('transient_snapshot')
  } finally {
    reader.release()
  }
})
it('intersects project priorities with hard empty, tool narrowing, exclusion, private access and selected membership', async () => {
  const space = freezeEmbeddingSpace(f.sql!, localEmbeddingProfile(transport))
  const { query, corpus } = priorityCorpus('keyword', false, space)
  source('private-denied', { space: 'attachment', excluded: 1 })
  const privateUnit = segments('private-denied', [query])[0]
  publishSelectedCorpus(
    f.sql!,
    vaultId,
    [
      ...corpus,
      {
        root: { vaultId, entityType: 'source', entityId: 'private-denied' },
        units: [{ nativeId: privateUnit.id, text: privateUnit.text, vectors: [[1, ...Array(767).fill(0)]] }]
      }
    ],
    { space, conversationId: 'chat', generation: 2 }
  )
  source('unselected')
  segments('unselected', [query])
  f.sql!.prepare("DELETE FROM conversation_attachments WHERE source_id='private-denied'").run()
  f.sql!.prepare("UPDATE sources SET ai_excluded=1 WHERE id='project-target'").run()
  const priorityIds = { notes: [], sources: ['project-target', 'unselected', 'private-denied'] }
  for (const hard of [null, [], [{ vaultId, entityType: 'source' as const, entityId: 'ordinary' }]]) {
    const reader = priorityReader(hard)
    try {
      const result = await ownedRetrieve(query, { type: 'all' }, 8, {}, null, undefined, { readSession: reader, priorityIds })
      expect(result.hits.every((hit) => hit.parentId === 'ordinary' && !hit.projectSource)).toBe(true)
      const domain = selectedCandidates(reader, { type: 'all' }, {}, { priorityIds })
      const vectors = domain.vectors([1, ...Array(767).fill(0)], space)
      expect(domain.hydrate(vectors.keys).every((entry) => entry.view.rootRef.entityId === 'ordinary')).toBe(true)
      if (hard?.length === 0) {
        expect(result.hits).toEqual([])
        expect(vectors.keys).toEqual([])
      } else {
        expect(result.hits.length).toBeGreaterThan(0)
        expect(vectors.keys).toHaveLength(RETRIEVAL.VEC_CANDIDATES)
      }
    } finally {
      reader.release()
    }
  }
  f.sql!.prepare("UPDATE sources SET ai_excluded=0 WHERE id='project-target'").run()
  const reader = priorityReader()
  try {
    const result = await ownedRetrieve(query, { type: 'all' }, 8, {}, null, undefined, {
      readSession: reader,
      priorityIds,
      sourceIds: ['ordinary']
    })
    expect(result.hits.length).toBeGreaterThan(0)
    expect(result.hits.every((hit) => hit.parentId === 'ordinary')).toBe(true)
    const domain = selectedCandidates(reader, { type: 'all' }, {}, { priorityIds, sourceIds: ['ordinary'] })
    const vectors = domain.vectors([1, ...Array(767).fill(0)], space)
    expect(vectors.keys).toHaveLength(RETRIEVAL.VEC_CANDIDATES)
    expect(domain.hydrate(vectors.keys).every((entry) => entry.view.rootRef.entityId === 'ordinary')).toBe(true)
  } finally {
    reader.release()
  }
})
it('reserves vector candidates before KNN k using the same selected profile and one query embedding', async () => {
  f.ready = true
  const space = freezeEmbeddingSpace(f.sql!, localEmbeddingProfile(transport))
  priorityCorpus('keyword', false, space)
  const reader = priorityReader()
  try {
    const normal = selectedCandidates(reader, { type: 'all' }, {}, {}),
      prioritized = selectedCandidates(reader, { type: 'all' }, {}, { priorityIds: projectPriority })
    const vector = [1, ...Array(767).fill(0)],
      before = normal.vectors(vector, space),
      after = prioritized.vectors(vector, space)
    expect(before.keys).toHaveLength(RETRIEVAL.VEC_CANDIDATES)
    expect(normal.hydrate(before.keys).some((entry) => entry.view.rootRef.entityId === 'project-target')).toBe(false)
    expect(after.keys).toHaveLength(RETRIEVAL.VEC_CANDIDATES + 1)
    const result = await ownedRetrieve('unmatched-vector-query', { type: 'all' }, 8, {}, null, undefined, {
      readSession: reader,
      priorityIds: projectPriority
    })
    expect(result.hits[0]).toMatchObject({ parentId: 'project-target', projectSource: true, via: 'semantic' })
    expect(result.hits[0].sim).toBeCloseTo(0.8)
    expect(f.calls).toBe(1)
  } finally {
    reader.release()
  }
})
it('keeps priority evidence on selected A after current text and active manifest change to B', async () => {
  const { query, target, corpus } = priorityCorpus('keyword'),
    reader = priorityReader()
  const version = reader.bindings.find((binding) => binding.rootRef.entityId === 'project-target')!
  try {
    f.sql!.prepare("UPDATE source_segments SET text='FORBIDDEN-CURRENT-B' WHERE source_id='project-target'").run()
    publishSelectedCorpus(
      f.sql!,
      vaultId,
      corpus.map((item) => ({ ...item, units: item.units.map((unit) => ({ ...unit, text: 'FORBIDDEN-ACTIVE-B' })) }))
    )
    const result = await ownedRetrieve(query, { type: 'all' }, 8, {}, null, undefined, {
      readSession: reader,
      priorityIds: projectPriority
    })
    expect(result.hits[0]).toMatchObject({ parentId: 'project-target', text: target.text })
    expect(version.kind).toBe('durable_manifest')
    if (version.kind === 'durable_manifest') expect(result.hits[0].evidence?.versionId).toBe(version.revisionId)
    expect(JSON.stringify(result.hits)).not.toContain('FORBIDDEN-')
  } finally {
    reader.release()
  }
})

describe('T047 evidence selection over the real selected domain', () => {
  it('retains four required identifiers from one source without a parent quota cutting the fourth', async () => {
    source('requirements')
    const units = segments('requirements', [
      'XJ-017 的审批条件：需要主管签字。',
      'XJ-018 的审批条件：需要财务复核。',
      'XJ-019 的审批条件：不需要主管签字。',
      'XJ-020 的审批条件：2026年11月生效。'
    ])
    const result = await retrieve('比较 XJ-017、XJ-018、XJ-019、XJ-020 的审批条件', { type: 'all' }, 8)
    expect(new Set(result.hits.map((hit) => hit.ownerId))).toEqual(new Set(units.map((unit) => unit.id)))
    expect(result.lexicalFacets?.every((facet) => facet.returnedEvidenceCount > 0)).toBe(true)
    expect(result.availability).toBe('ready')
  })

  it('keeps a stronger non-project exact match ahead of a weak project-only vector candidate', async () => {
    f.ready = true
    source('strong')
    source('project')
    const strong = segments('strong', ['XJ-017 的审批条件有完整原文依据。'])[0]
    const weak = segments('project', ['项目背景，与本次编号没有词法匹配。'])[0]
    vector(strong.id, 'strong', 1, 0)
    vector(weak.id, 'project', 0.2, Math.sqrt(0.96))
    const result = await retrieve('XJ-017', { type: 'all' }, 8, {}, null, null, {
      priorityIds: { notes: [], sources: ['project'] }
    })
    expect(result.hits[0].ownerId).toBe(strong.id)
    expect(result.hits.find((hit) => hit.ownerId === weak.id)).toMatchObject({ projectSource: true })
  })

  it('retains negative, numeric, unit and effective-date variants from the same source', async () => {
    source('policies')
    const texts = [
      '合成政策：申请需要审批。',
      '合成政策：申请不需要审批。',
      '合成政策：预算上限20万元。',
      '合成政策：预算上限20美元。',
      '合成政策：2025年生效。',
      '合成政策：2026年生效。'
    ]
    segments('policies', texts)
    const result = await retrieve('合成政策', { type: 'all' }, 8)
    expect(new Set(result.hits.map((hit) => hit.text))).toEqual(new Set(texts))
  })

  it('reports reranker absence without inventing a model score or losing readable lexical evidence', async () => {
    source('lexical')
    const unit = segments('lexical', ['合成校准材料：仍能读取的原文。'])[0]
    const result = await retrieve('合成校准材料', { type: 'all' }, 8)
    expect(result.hits[0].ownerId).toBe(unit.id)
    expect(result).toMatchObject({ reranker: { state: 'reranker_unavailable', reasonCode: 'RERANKER_NOT_CONFIGURED' } })
    expect(result.reasonCodes).toContain('RERANKER_NOT_CONFIGURED')
  })

  it('does not turn an unknown future modification date into an unbounded relevance prior', async () => {
    source('future')
    source('current')
    segments('future', ['XJ-017 的原文事实是风速要求。'])
    segments('current', ['XJ-017 的原文事实是振幅上限。'])
    f.sql!.prepare("UPDATE sources SET updated_at=? WHERE id='future'").run(8_000_000_000_000_000)
    const result = await retrieve('XJ-017', { type: 'all' }, 8)
    expect(result.hits).toHaveLength(2)
    expect(result.hits.every((hit) => Number.isFinite(hit.score) && hit.score < 1)).toBe(true)
  })

  it('covers both identifiers in two slots instead of spending both slots on one identifier', async () => {
    source('facets')
    segments('facets', ['XJ-017：第一条审批依据。', 'XJ-017：第二条审批依据。', 'XJ-017：第三条审批依据。', 'XJ-018：独立审批依据。'])
    const result = await retrieve('XJ-017、XJ-018 的审批依据', { type: 'all' }, 2)
    expect(result.lexicalFacets?.map((facet) => facet.returnedEvidenceCount)).toEqual([1, 1])
    expect(result.availability).toBe('ready')
  })

  it('retains the separate field evidence when an identifier dominates the combined vector query', async () => {
    f.ready = true
    source('register')
    source('operating-rules')
    const rows = segments('register', [
      'PUMP-441 的验收批次为 37。',
      ...Array.from({ length: 42 }, (_, index) => `PUMP-${500 + index} 的验收批次为 ${index + 50}。`)
    ])
    const restriction = segments('operating-rules', ['运行限制：密封失效时禁止启动。'])[0]
    for (const row of rows) vector(row.id, 'register')
    vector(restriction.id, 'operating-rules', 0, 1)
    const result = await retrieve(
      'PUMP-441 的验收批次和运行限制各写在哪里？',
      { type: 'items', notes: [], sources: ['register', 'operating-rules'] },
      2
    )

    expect(result.method).toBe('hybrid')
    expect(result.hits.map((hit) => hit.ownerId)).toEqual([rows[0].id, restriction.id])
    expect(f.calls).toBe(1)
  })

  it('groups exact copies without replacing their selected source identities by title-only aliases', async () => {
    source('copy-a')
    source('copy-b')
    segments('copy-a', ['合成副本：同一份必须保留成员的原文。'])
    segments('copy-b', ['合成副本：同一份必须保留成员的原文。'])
    const result = await retrieve('合成副本', { type: 'all' }, 8)
    expect(result.hits).toHaveLength(1)
    expect(result).toHaveProperty(
      'evidenceGroups',
      expect.arrayContaining([expect.objectContaining({ kind: 'exact', members: expect.any(Array) })])
    )
    const group = result.evidenceGroups?.find((entry) => entry.kind === 'exact')
    expect(new Set(group?.members.map((member) => member.parentId))).toEqual(new Set(['copy-a', 'copy-b']))
    expect(group?.members.every((member) => member.evidence?.nativeRefs.length)).toBe(true)
    expect(group?.members.filter((member) => member.selected).map((member) => member.parentId)).toEqual([result.hits[0].parentId])
    const one = await retrieve('合成副本', { type: 'all' }, 1)
    expect(one.evidenceGroups?.find((entry) => entry.kind === 'exact')?.members.filter((member) => member.selected)).toHaveLength(1)
    expect(one.evidenceGroups?.find((entry) => entry.kind === 'exact')?.members).toHaveLength(2)
  })

  it('groups near variants while preserving their original numbers, units, dates and negation', async () => {
    source('variants')
    const common =
      '合成政策：同一业务流程的适用范围、责任主体、申请材料和审核路径均有原文依据。以下条件的差异必须保留，不能因为上下文相近就把版本合并。'
    const texts = ['需要审批。', '不需要审批。', '预算20万元。', '预算20美元。', '2025年生效。', '2026年生效。'].map(
      (tail) => common + tail
    )
    segments('variants', texts)
    const result = await retrieve('合成政策', { type: 'all' }, 8)
    expect(new Set(result.hits.map((hit) => hit.text))).toEqual(new Set(texts))
    expect(result).toHaveProperty(
      'evidenceGroups',
      expect.arrayContaining([expect.objectContaining({ kind: 'near', members: expect.any(Array) })])
    )
    const members = result.evidenceGroups?.find((entry) => entry.kind === 'near')?.members
    expect(members).toHaveLength(6)
    expect(new Set(members?.map((member) => member.evidence?.unitId)).size).toBe(6)
  })

  // An engineering backend exercises orchestration and guards only. It is not
  // a registered production model, real calibration or Q0 quality evidence.
  const engineeringReranker = (): RerankerLease => ({
    profile: {
      id: 'engineering-reranker',
      version: 'fixture-v1',
      modelHash: 'a'.repeat(64),
      runtimeHash: 'b'.repeat(64),
      serializationVersion: 'local-rerank-input-v1',
      maxInputTokens: 128
    },
    calibration: {
      version: 'piecewise-rank-v1',
      revision: 'fixture-1',
      profileHash: '895355d2a6c10363905246f4811a896dbfd5a9fcdf283773859e0ab9d2d1761f',
      datasetHash: 'c'.repeat(64),
      points: [
        { rawScore: -1, rankScore: 0 },
        { rawScore: 1, rankScore: 2 }
      ]
    },
    assertCurrent() {},
    count: async (input) => ({ inputHash: input.inputHash, counts: input.documents.map((doc) => ({ key: doc.key, tokens: 12 })) }),
    score: async (input) => ({
      inputHash: input.inputHash,
      profileHash: input.profileHash,
      calibrationHash: input.calibrationHash,
      scores: input.documents.map((doc) => ({ key: doc.key, rawScore: doc.text.includes('候选乙') ? 0.8 : -0.8 }))
    })
  })
  const rankedCorpus = () => {
    source('ranking')
    return segments('ranking', ['合成重排材料，候选甲的原文。', '合成重排材料，候选乙的原文。'])
  }

  it('uses a version-bound calibrated backend before the single evidence selection', async () => {
    const units = rankedCorpus()
    const result = await retrieve('合成重排材料', { type: 'all' }, 8, {}, null, null, { reranker: engineeringReranker() })
    expect(result.hits.map((hit) => hit.ownerId)).toEqual([units[1].id, units[0].id])
    expect(result).toMatchObject({ reranker: { state: 'available', profileId: 'engineering-reranker' } })
  })

  it('keeps a title-routed passage behind retrieved evidence even when the model scores it higher', async () => {
    const query = '《设备查验用表》中流量开关的响应阈值是多少？'
    source('lookup', { title: '设备查验用表' })
    const [routed, matched] = segments('lookup', ['候选乙：前言和使用提醒。', '流量开关的响应阈值为十秒。'])
    const baseline = await retrieve(query, { type: 'all' }, 8)
    expect(baseline.hits.map(({ ownerId }) => ownerId)).toEqual([matched.id, routed.id])
    expect(baseline.hits[1].score).toBe(0)

    const result = await retrieve(query, { type: 'all' }, 8, {}, null, null, { reranker: engineeringReranker() })
    expect(result.reranker?.state).toBe('available')
    expect(result.hits.map(({ ownerId }) => ownerId)).toEqual([matched.id, routed.id])
    expect(result.hits[1].score).toBe(0)
  })

  it('uses the stronger retrieval match when two calibrated model scores are close', async () => {
    const query = '《设备查验用表》中流量开关的响应阈值是多少？'
    source('lookup', { title: '设备查验用表' })
    const [label, matched] = segments('lookup', ['候选乙：响应阈值。', '流量开关的响应阈值为十秒。'])
    const baseline = await retrieve(query, { type: 'all' }, 8)
    expect(baseline.hits.map(({ ownerId }) => ownerId)).toEqual([matched.id, label.id])
    expect(baseline.hits[0].score).toBeGreaterThan(baseline.hits[1].score)
    expect(baseline.hits[1].score).toBeGreaterThan(0)

    const lease = engineeringReranker()
    lease.score = async (input) => ({
      inputHash: input.inputHash,
      profileHash: input.profileHash,
      calibrationHash: input.calibrationHash,
      scores: input.documents.map((doc) => ({ key: doc.key, rawScore: doc.text.includes('候选乙') ? 0.401 : 0.4 }))
    })
    const result = await retrieve(query, { type: 'all' }, 8, {}, null, null, { reranker: lease })
    expect(result.reranker?.state).toBe('available')
    expect(result.hits.map(({ ownerId }) => ownerId)).toEqual([matched.id, label.id])
  })

  it('requires actual bindings from the same owned rerank session', async () => {
    rankedCorpus()
    await retrieve('合成重排材料', { type: 'all' })
    const open = () =>
      createRequestReadSession(
        { connection: f.sql!, vaultId },
        {
          requestedHardScope: null,
          conversationId: null,
          purpose: 'semantic_judgment',
          sink: { type: 'local' },
          queryEmbeddingSink: null,
          constraints: [],
          currentSupplements: []
        }
      )
    const reader = open(),
      other = open()
    try {
      expect(reader.bindings).toHaveLength(1)
      expect(reader.authorizeLocalReranking(reader.bindings)).toBe(true)
      expect(reader.authorizeLocalReranking(other.bindings)).toBe(false)
      expect(reader.authorizeLocalReranking([{ ...reader.bindings[0] }])).toBe(false)
      expect(reader.authorizeLocalReranking([])).toBe(false)
    } finally {
      other.release()
      reader.release()
    }
  })
  it.skipIf(!hasRealRerankerFixture)(
    'uses the warmed installed model through ordinary selected retrieval and recovers base ranking after stop',
    async () => {
      source('ranking')
      const units = segments('ranking', [
        'What is the capital of France? This chapter describes fish in water.',
        'Paris is the capital of France.'
      ])
      const query = 'What is the capital of France?'
      const baseline = await retrieve(query, { type: 'all' })
      expect(baseline.hits).toHaveLength(2)
      expect(baseline.reranker).toEqual({ state: 'reranker_unavailable', reasonCode: 'RERANKER_NOT_CONFIGURED' })
      await prepareRealRerankerFixture(f.dir)
      try {
        const ranked = await retrieve(query, { type: 'all' }, 8, {}, null, null, { deadline: performance.now() + 4000 })
        expect(ranked.reranker).toMatchObject({ state: 'available', profileId: 'bge-reranker-v2-m3-q8_0' })
        expect(ranked.hits.map(({ ownerId }) => ownerId)).toEqual([units[1].id, units[0].id])
        expect(ranked.hits.map(({ score }) => score)).not.toEqual(baseline.hits.map(({ score }) => score))
      } finally {
        await stopInstalledReranker()
      }
      const restored = await retrieve(query, { type: 'all' })
      expect(restored.reranker).toEqual(baseline.reranker)
      expect(restored.hits.map(({ ownerId, score, text }) => ({ ownerId, score, text }))).toEqual(
        baseline.hits.map(({ ownerId, score, text }) => ({ ownerId, score, text }))
      )
    },
    40_000
  )
  it.skipIf(!hasRealRerankerFixture).each(['/tokenize', '/reranking'])(
    'stops ordinary installed reranking when a source is revoked at the %s response boundary',
    async (endpoint) => {
      source('ranking-retained')
      source('ranking-revoked')
      segments('ranking-retained', ['Paris is the capital of France.'])
      segments('ranking-revoked', ['What is the capital of France? This note describes fish instead.'])
      const query = 'What is the capital of France?'
      const baseline = await retrieve(query, { type: 'all' })
      expect(new Set(baseline.hits.map(({ parentId }) => parentId))).toEqual(new Set(['ranking-retained', 'ranking-revoked']))
      await prepareRealRerankerFixture(f.dir)
      const responses = channel('http.client.response.finish')
      const seen: string[] = []
      let revoked = false
      const revoke = (message: unknown) => {
        const { request } = message as { request: ClientRequest }
        if (request.path !== '/tokenize' && request.path !== '/reranking') return
        seen.push(request.path)
        if (request.path === endpoint && !revoked) {
          f.sql!.prepare("UPDATE sources SET ai_excluded=1 WHERE id='ranking-revoked'").run()
          revoked = true
        }
      }
      responses.subscribe(revoke)
      try {
        await expect(retrieve(query, { type: 'all' })).rejects.toThrow('READ_SESSION_RELEASED')
        expect(revoked).toBe(true)
        expect(seen.at(-1)).toBe(endpoint)
        if (endpoint === '/tokenize') expect(seen).toEqual(['/tokenize'])
      } finally {
        responses.unsubscribe(revoke)
        await stopInstalledReranker()
      }
      expect((await retrieve(query, { type: 'all' })).hits.map(({ parentId }) => parentId)).toEqual(['ranking-retained'])
    },
    40_000
  )
  it('does not restart a full reranker budget after earlier retrieval work', async () => {
    rankedCorpus()
    const lease = engineeringReranker(),
      original = lease.count
    let now = 100
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
    lease.count = async (input, signal) => {
      now += 1600
      return original(input, signal)
    }
    try {
      const result = await retrieve('合成重排材料', { type: 'all' }, 8, {}, null, null, { reranker: lease, deadline: now + 2000 })
      expect(result.reranker).toEqual({ state: 'reranker_unavailable', reasonCode: 'RERANKER_TIMEOUT' })
      expect(result.hits).toHaveLength(2)
      expect(result.hits.every((hit) => hit.score < 1)).toBe(true)
    } finally {
      clock.mockRestore()
    }
  })

  it('retains original rankings when calibration belongs to another model profile', async () => {
    rankedCorpus()
    const lease = engineeringReranker()
    Object.assign(lease.calibration, { profileHash: '0'.repeat(64) })
    const result = await retrieve('合成重排材料', { type: 'all' }, 8, {}, null, null, { reranker: lease })
    expect(result).toMatchObject({ reranker: { state: 'reranker_unavailable', reasonCode: 'RERANKER_CALIBRATION_INVALID' } })
    expect(result.hits).toHaveLength(2)
    expect(result.hits.every((hit) => hit.score < 1)).toBe(true)
  })

  it('rejects a partial or duplicated reranker response without zero-filling missing members', async () => {
    rankedCorpus()
    const lease = engineeringReranker()
    lease.score = async (input) => ({
      inputHash: input.inputHash,
      profileHash: input.profileHash,
      calibrationHash: input.calibrationHash,
      scores: [
        { key: input.documents[0].key, rawScore: 0.8 },
        { key: input.documents[0].key, rawScore: 0.2 }
      ]
    })
    const result = await retrieve('合成重排材料', { type: 'all' }, 8, {}, null, null, { reranker: lease })
    expect(result).toMatchObject({ reranker: { state: 'reranker_unavailable', reasonCode: 'RERANKER_RESPONSE_INVALID' } })
    expect(result.hits).toHaveLength(2)
  })

  it('does not truncate an over-capacity reranker input to obtain a score', async () => {
    rankedCorpus()
    const lease = engineeringReranker()
    lease.count = async (input) => ({ inputHash: input.inputHash, counts: input.documents.map((doc) => ({ key: doc.key, tokens: 129 })) })
    const result = await retrieve('合成重排材料', { type: 'all' }, 8, {}, null, null, { reranker: lease })
    expect(result).toMatchObject({ reranker: { state: 'reranker_unavailable', reasonCode: 'RERANKER_INPUT_OVER_BUDGET' } })
    expect(result.hits).toHaveLength(2)
  })

  it('does not accept zero token counts as a verified budget for nonempty model inputs', async () => {
    rankedCorpus()
    const lease = engineeringReranker()
    lease.count = async (input) => ({ inputHash: input.inputHash, counts: input.documents.map((doc) => ({ key: doc.key, tokens: 0 })) })
    const result = await retrieve('合成重排材料', { type: 'all' }, 8, {}, null, null, { reranker: lease })
    expect(result.reranker).toEqual({ state: 'reranker_unavailable', reasonCode: 'RERANKER_BUDGET_UNVERIFIABLE' })
  })

  it('rejects calibration without the actual input serialization version even when its old profile hash matches', async () => {
    rankedCorpus()
    const lease = engineeringReranker()
    Reflect.deleteProperty(lease.profile, 'serializationVersion')
    Object.assign(lease.calibration, { profileHash: '976e421621ea6fd7c53cfa2b96e5078a17d9583dc68413936f7a0998fa702819' })
    const result = await retrieve('合成重排材料', { type: 'all' }, 8, {}, null, null, { reranker: lease })
    expect(result.reranker).toEqual({ state: 'reranker_unavailable', reasonCode: 'RERANKER_CALIBRATION_INVALID' })
  })

  it('discards a calibration change while counting before the model scoring call', async () => {
    rankedCorpus()
    const lease = engineeringReranker(),
      original = lease.count
    lease.count = async (input, signal) => {
      const counts = await original(input, signal)
      Object.assign(lease.calibration, { revision: 'changed' })
      return counts
    }
    const result = await retrieve('合成重排材料', { type: 'all' }, 8, {}, null, null, { reranker: lease })
    expect(result).toMatchObject({ reranker: { state: 'reranker_unavailable', reasonCode: 'RERANKER_PROFILE_CHANGED' } })
  })

  it('stops reranker work when a source is revoked while its input is being counted', async () => {
    rankedCorpus()
    const lease = engineeringReranker(),
      original = lease.count
    lease.count = async (input, signal) => {
      const counts = await original(input, signal)
      f.sql!.prepare("UPDATE sources SET ai_excluded=1 WHERE id='ranking'").run()
      return counts
    }
    await expect(retrieve('合成重排材料', { type: 'all' }, 8, {}, null, null, { reranker: lease })).rejects.toThrow()
  })
})
