import type Database from 'better-sqlite3'
import type { HealthInput } from '@shared/knowledgeHealthSchemas'
import { healthInputs } from '@shared/knowledgeHealthSchemas'
import type { PageResult, RagCandidate, RagRunSummary, RagRunView, SourceRef } from '@shared/knowledgeHealth'
import type { RetrievalTraceEvent } from '@shared/retrievalDiagnostics'
import { payloadHash, readDerivedPayload } from '../../db/derivedPayloads'
import { healthPageStart, nextHealthCursor } from './healthPages'
import { known, unknown, selectedHealthRowsIn, sourceRowIn, healthSourceMatches } from './readModels'
import {
  TraceRetentionSchema,
  traceExpired,
  tracePayloadScope,
  tracePinned,
  type RetainedTraceRow,
  type TraceRetention
} from './traceRetentionRead'

import type { KnowledgeAccess } from './accessPolicyTypes'
import type { ChatTraceRead } from './persistentTraceRead'

export interface TraceReadRuntime {
  createAccess(): KnowledgeAccess
  readActor(): string | null
  conversation(id: string): { id: string; incognito: boolean } | undefined
  message(id: string): { id: string; conversationId: string; context: string | null } | undefined
  privateHistory(id: string): boolean
  readTrace(runId: string): ChatTraceRead
  descriptor(row: RetainedTraceRow): TraceRetention
  retentionPolicy(): { enabled: boolean; maxAgeDays: number }
}

const keyOf = (root: SourceRef) => JSON.stringify([root.vaultId, root.entityType, root.entityId])
function unavailable(state: Exclude<RagRunView['state'], 'available'>): RagRunView {
  const reason = state === 'restricted' ? 'TRACE_RESTRICTED' : state === 'expired' ? 'TRACE_EXPIRED' : 'TRACE_NOT_COLLECTED'
  return {
    state,
    run: null,
    queryPlan: null,
    contextPlans: [],
    stages: [],
    candidates: { items: [], total: unknown(reason), nextCursor: null },
    attempts: [],
    lexicalBinding: null,
    vectorBinding: { state: 'not_collected', reasonCode: reason },
    captureState: state,
    reasonCodes: [reason],
    replayKind: 'incomplete_record',
    retrievalCalls: 0,
    modelCalls: 0
  }
}

/** All reads stay on the supplied attested connection. No cleanup, provider,
 * retrieval or background work is started by listing/opening diagnostics. */
export class TraceReadEngine {
  constructor(
    private readonly connection: Database.Database,
    private readonly vaultId: string,
    private readonly runtime: TraceReadRuntime
  ) {}

  private publicOwner(retention: TraceRetention): boolean {
    const access = this.runtime.createAccess()
    if (retention.schemaVersion === 'knowledge-trace-retention-v1' || retention.conversationId) {
      const conversation = this.runtime.conversation(retention.conversationId!)
      if (!conversation || conversation.incognito || this.runtime.privateHistory(conversation.id)) return false
    }
    return retention.roots.every((item) => {
      const visible = access.visibleMetadata(item.rootRef)
      return !!visible && !visible.private
    })
  }

  private summary(row: RetainedTraceRow, retention: TraceRetention): RagRunSummary {
    const policy = this.runtime.retentionPolicy()
    let state: RagRunSummary['retentionState'] =
      !policy.enabled || row.availability === 'expired' || (!tracePinned(this.connection, row.id) && traceExpired(retention, policy))
        ? 'expired'
        : row.availability === 'restricted'
          ? 'restricted'
          : row.availability === 'available' && row.query_payload_id && row.trace_payload_id
            ? 'available'
            : 'not_collected'
    let query: string | null = null
    if (state === 'available') {
      const bytes = readDerivedPayload(this.connection, row.query_payload_id!, tracePayloadScope(row.id, retention))
      if (bytes && payloadHash(bytes) === row.original_query_hash) query = bytes.toString()
      else state = 'not_collected'
    }
    return {
      id: row.id,
      vaultId: this.vaultId,
      messageId: retention.messageId,
      parentRunId: retention.schemaVersion === 'knowledge-work-retention-v1' ? retention.parentRunId : null,
      intent:
        retention.schemaVersion === 'knowledge-work-retention-v1'
          ? 'reexecute'
          : retention.schemaVersion === 'knowledge-evaluation-retention-v1'
            ? 'evaluation'
            : 'chat',
      query,
      status: row.status === 'failed' || row.status === 'canceled' ? row.status : 'partial',
      manifestId: row.manifest_id,
      configHash: row.config_hash,
      scopeHash: row.scope_hash,
      createdAt: row.created_at,
      retentionState: state
    }
  }

  list(raw: HealthInput<'listRuns'>): PageResult<RagRunSummary> {
    const input = healthInputs.listRuns.parse(raw)
    if (input.scope.type === 'all-accessible') throw new Error('UNSUPPORTED')
    if (input.scope.type === 'vault' && input.scope.vaultId !== this.vaultId) throw new Error('WRONG_VAULT')
    return this.connection.transaction(() => {
      const access = this.runtime.createAccess()
      const epoch = access.policyStamp().epoch,
        actor = this.runtime.readActor()
      if (input.messageId && input.conversationId) {
        const message = this.runtime.message(input.messageId)
        if (!message || message.conversationId !== input.conversationId) return { items: [], total: known(0, 'run'), nextCursor: null }
        let runId: string | null = null
        try {
          runId = JSON.parse(message.context ?? '{}').knowledgeTrace?.runId ?? null
        } catch {
          /* Legacy contexts do not create a captured record. */
        }
        const lookup = healthInputs.runDetail.safeParse({ vaultId: this.vaultId, runId, conversationId: input.conversationId })
        if (!lookup.success) return { items: [], total: known(0, 'run'), nextCursor: null }
        const detail = this.detail(lookup.data)
        const run = detail.run
        if (run && run.messageId !== input.messageId) return { items: [], total: known(0, 'run'), nextCursor: null }
        const { search, from, to, ...sourceFilters } = input.filters
        let matches =
          !!run &&
          (!search || !!run.query?.toLocaleLowerCase().includes(search.toLocaleLowerCase())) &&
          (from === undefined || run.createdAt >= from) &&
          (to === undefined || run.createdAt <= to)
        if (matches && Object.values(sourceFilters).some((value) => (Array.isArray(value) ? value.length > 0 : value === true))) {
          const recorded = this.runtime.readTrace(lookup.data.runId)
          const context = { connection: this.connection, vaultId: this.vaultId, access }
          matches =
            recorded.state === 'available' &&
            recorded.payload.retention.roots.some(({ rootRef }) =>
              healthSourceMatches(context, sourceRowIn(context, rootRef, input.conversationId), sourceFilters, input.conversationId)
            )
        }
        return { items: matches && run ? [run] : [], total: known(matches ? 1 : 0, 'run'), nextCursor: null }
      }
      const { search, from, to, ...sourceFilters } = input.filters
      const sourceFilter = Object.values(sourceFilters).some((value) => (Array.isArray(value) ? value.length > 0 : value === true))
      const selected = sourceFilter
        ? new Set(
            selectedHealthRowsIn({ connection: this.connection, vaultId: this.vaultId, access }, sourceFilters).map((row) => keyOf(row.ref))
          )
        : null
      const items: RagRunSummary[] = []
      for (const row of this.connection.prepare('SELECT * FROM rag_runs ORDER BY created_at DESC,id DESC').all() as RetainedTraceRow[]) {
        if (input.messageId && row.message_id !== input.messageId) continue
        if ((from !== undefined && row.created_at < from) || (to !== undefined && row.created_at > to)) continue
        try {
          const retention = this.runtime.descriptor(row)
          if (!this.publicOwner(retention)) continue
          if (selected && !retention.roots.some((root) => selected.has(keyOf(root.rootRef)))) continue
          const summary = this.summary(row, retention)
          if (search && !summary.query?.toLocaleLowerCase().includes(search.toLocaleLowerCase())) continue
          items.push(summary)
        } catch {
          // Unverifiable/unauthorized records cannot contribute even to totals.
        }
      }
      const digest = payloadHash(
        JSON.stringify({ kind: 'chat-runs', vaultId: this.vaultId, epoch, actor, input: { ...input, cursor: undefined }, items })
      )
      const page = healthPageStart(this.connection, digest, input.cursor)
      return {
        items: items.slice(page.offset, page.offset + input.pageSize),
        total: known(items.length, 'run'),
        nextCursor:
          page.offset + input.pageSize < items.length
            ? nextHealthCursor(this.connection, digest, { offset: page.offset + input.pageSize, expiresAt: page.expiresAt })
            : null
      }
    })()
  }

  detail(raw: HealthInput<'runDetail'>): RagRunView {
    const input = healthInputs.runDetail.parse(raw)
    if (input.vaultId !== this.vaultId) throw new Error('WRONG_VAULT')
    return this.connection.transaction((): RagRunView => {
      this.runtime.createAccess().policyStamp()
      const row = this.connection.prepare('SELECT * FROM rag_runs WHERE id=?').get(input.runId) as RetainedTraceRow | undefined
      if (row) {
        if (row.availability === 'restricted') return unavailable('restricted')
        let parsed: TraceRetention
        try {
          parsed = TraceRetentionSchema.parse(JSON.parse(row.retention))
        } catch {
          return unavailable('not_collected')
        }
        try {
          const retention = this.runtime.descriptor(row)
          if (
            (input.conversationId && input.conversationId !== parsed.conversationId) ||
            (!input.conversationId && !this.publicOwner(retention))
          )
            return unavailable('restricted')
        } catch {
          return unavailable('restricted')
        }
      }
      const trace = this.runtime.readTrace(input.runId)
      if (trace.state !== 'available') {
        const result = unavailable(trace.state)
        if (row && trace.state !== 'restricted') result.run = this.summary(row, this.runtime.descriptor(row))
        return result
      }
      const retention = trace.payload.retention
      if (
        (input.conversationId && input.conversationId !== retention.conversationId) ||
        (!input.conversationId && !this.publicOwner(retention))
      )
        return unavailable('restricted')
      const run: RagRunSummary = row
        ? this.summary(row, retention)
        : {
            id: input.runId,
            vaultId: this.vaultId,
            messageId: retention.messageId,
            parentRunId: retention.schemaVersion === 'knowledge-work-retention-v1' ? retention.parentRunId : null,
            intent:
              retention.schemaVersion === 'knowledge-work-retention-v1'
                ? 'reexecute'
                : retention.schemaVersion === 'knowledge-evaluation-retention-v1'
                  ? 'evaluation'
                  : 'chat',
            query: trace.query,
            status: 'partial',
            manifestId: retention.manifestId,
            scopeHash: trace.payload.scopeHash,
            configHash: trace.payload.configHash,
            createdAt: retention.createdAt,
            retentionState: 'available'
          }
      const candidates = this.candidates(trace.payload.retrieval, trace.payload.bindings, retention)
      const summaryOnly = trace.payload.retrieval.length > 0 && trace.payload.retrieval.every((event) => event.detail === 'summary')
      const digest = payloadHash(
        JSON.stringify({ kind: 'chat-candidates', actor: this.runtime.readActor(), input: { ...input, cursor: undefined }, candidates })
      )
      const page = healthPageStart(this.connection, digest, input.cursor)
      const stages = trace.payload.retrieval.filter((event) => {
        if (!input.stage) return true
        switch (input.stage) {
          case 'query':
            return event.stage === 'query' || event.stage === 'scope'
          case 'retrieval':
            return ['channel', 'read', 'supplement', 'execution', 'finish'].includes(event.stage)
          case 'fusion':
            return ['rrf', 'weight', 'dedup', 'selection', 'selection_summary'].includes(event.stage)
          case 'reranking':
            return event.stage === 'rerank'
          default:
            return false
        }
      })
      return {
        state: 'available',
        run,
        inputBasis: retention.manifestId
          ? 'index_manifest'
          : trace.payload.bindings.length && trace.payload.bindings.every((binding) => binding.kind === 'transient_snapshot')
            ? 'native_snapshot'
            : 'unknown',
        queryPlan: trace.payload.queryPlan,
        contextPlans: trace.payload.contexts,
        stages,
        candidates: {
          items: candidates.slice(page.offset, page.offset + 50),
          total: summaryOnly
            ? unknown('RETRIEVAL_DETAILS_NOT_COLLECTED')
            : trace.payload.retrieval.length
              ? known(candidates.length, 'candidate_observation')
              : unknown('RETRIEVAL_NOT_COLLECTED'),
          nextCursor:
            page.offset + 50 < candidates.length
              ? nextHealthCursor(this.connection, digest, { offset: page.offset + 50, expiresAt: page.expiresAt })
              : null
        },
        attempts: trace.payload.attempts,
        lexicalBinding: trace.payload.lexicalBinding ?? null,
        vectorBinding: trace.payload.vectorBinding ?? { state: 'not_collected', reasonCode: 'VECTOR_BINDING_NOT_COLLECTED' },
        captureState: trace.payload.captureState,
        reasonCodes: trace.payload.reasonCodes,
        replayKind: 'incomplete_record',
        retrievalCalls: 0,
        modelCalls: 0
      }
    })()
  }

  private candidates(
    events: RetrievalTraceEvent[],
    bindings: { rootRef: SourceRef; revisionId: string | null }[],
    retention: TraceRetention
  ): RagCandidate[] {
    const rows: RagCandidate[] = []
    const access = this.runtime.createAccess()
    for (const event of events) {
      if (event.stage !== 'channel') continue
      const related = events.filter((other) => other.runId === event.runId)
      const observed = [
        ...(event.data.candidates ?? []).map((candidate) => ({ ...candidate, omitted: null as string | null })),
        ...event.data.omitted
          .filter((item) => !event.data.candidates?.some((candidate) => candidate.key === item.key))
          .map((item) => ({ key: item.key, rank: null, score: null, omitted: item.reason }))
      ]
      for (const candidate of observed) {
        const chunk = candidate.key.startsWith('chunk:')
          ? (this.connection.prepare('SELECT revision_id FROM retrieval_chunk_revisions WHERE id=?').get(candidate.key.slice(6)) as
              { revision_id: string } | undefined)
          : undefined
        const bound = chunk ? bindings.find((item) => item.revisionId === chunk.revision_id) : undefined
        const rootRef = bound?.rootRef ?? null
        const visible = rootRef ? access.visibleMetadata(rootRef, retention.conversationId) : null
        const row: RagCandidate = {
          key: candidate.key,
          retrievalRunId: event.runId,
          eventSequence: event.sequence,
          queryIndex: event.data.queryIndex ?? null,
          partition: event.data.partition,
          revisionId: bound?.revisionId ?? null,
          projectionId: null,
          rootRef,
          title: visible?.title ?? null,
          channel: event.data.channel,
          channelDecision: candidate.omitted ? 'omitted' : 'retained',
          channelReasonCode: candidate.omitted,
          rawRank: candidate.rank,
          rawScore: candidate.score === null ? unknown('RAW_SCORE_NOT_COLLECTED') : known(candidate.score, 'channel_score'),
          fusedScore: unknown('FUSION_NOT_COLLECTED'),
          weightedScore: unknown('WEIGHT_NOT_COLLECTED'),
          rerankedScore: unknown('RERANK_NOT_COLLECTED'),
          fusedRank: null,
          finalRank: null,
          decision: 'unknown',
          reasonCode: null
        }
        for (const other of related) {
          if (other.stage === 'rrf') {
            const score = other.data.scores.find((item) => item.key === candidate.key)
            if (score) row.fusedScore = known(score.score, 'rrf_score')
          } else if (other.stage === 'weight') {
            const score = other.data.candidates.find((item) => item.key === candidate.key)
            if (score) row.weightedScore = known(score.weightedScore, 'weighted_score')
          } else if (other.stage === 'rerank') {
            const score = other.data.candidates?.find((item) => item.key === candidate.key)
            if (score) row.rerankedScore = known(score.score, 'reranker_score')
          } else if (other.stage === 'selection') {
            const selected = other.data.selected.find((item) => item.key === candidate.key)
            const omitted = other.data.omitted.find((item) => item.key === candidate.key)
            if (selected) {
              row.decision = 'selected'
              row.finalRank = selected.rank
              row.reasonCode = null
            } else if (omitted) {
              row.decision = 'omitted'
              row.finalRank = null
              row.reasonCode = omitted.reason
            }
          } else if (other.stage === 'dedup' && other.data.eliminatedKeys.includes(candidate.key)) {
            row.decision = 'omitted'
            row.finalRank = null
            row.reasonCode = 'duplicate'
          }
        }
        rows.push(row)
      }
    }
    return rows
  }
}
