import type Database from 'better-sqlite3'
import { z } from 'zod'
import {
  ReadKnowledgeGapsInputSchema,
  KnowledgeGapStatusSchema,
  type KnowledgeGapObservation,
  type KnowledgeGapCandidate,
  type KnowledgeGapsView
} from '@shared/knowledgeGaps'
import type { QueryPlan } from '@shared/ragCore'
import { payloadHash, payloadScopeKey, type PayloadScope } from '../../db/derivedPayloads'
import type { OpenedRepresentationVault } from '../ai/representationStore'
import type { ChatTraceRead } from './persistentTraceRead'
import { healthPageStart, nextHealthCursor } from './healthPages'

export interface KnowledgeGapReadRuntime {
  assertNamespace(): void
  policy(): { epoch: number; connectionId: string }
  readTrace(runId: string): ChatTraceRead
  pageStart?: typeof healthPageStart
  nextPage?: typeof nextHealthCursor
}
export type GapReadVault = OpenedRepresentationVault & { readonly readRuntime: KnowledgeGapReadRuntime }

export const MAX_TRACE_SIGNALS = 200
export const unknown = (reasonCode: string) => ({ state: 'unknown' as const, value: null, reasonCode })
export const measured = (value: number | null, reasonCode: string) =>
  value === null ? unknown(reasonCode) : { state: 'known' as const, value }
type AvailableTrace = Extract<ChatTraceRead, { state: 'available' }>
export type KnowledgeGapTraceSignals =
  | { state: 'observed' | 'no_candidate_observation'; signals: KnowledgeGapObservation[]; aggregationKey: string; reasonCode: null }
  | { state: 'unavailable' | 'unknown'; signals: []; reasonCode: string }

function facetLiteral(trace: AvailableTrace, facet: QueryPlan['facets'][number]): string {
  const plan = trace.payload.queryPlan
  let origin: string | undefined
  if (facet.sourceQuery === 'current') origin = trace.query
  else if (plan?.previousQuery?.ref === facet.sourceQueryRef && plan.previousQuery.hash === payloadHash(plan.previousQuery.text))
    origin = plan.previousQuery.text
  else {
    const ancestor = trace.payload.queryInput?.ancestors?.find((turn) => turn.ref === facet.sourceQueryRef),
      inherited = plan?.inheritedQueries.find((turn) => turn.ref === facet.sourceQueryRef)
    if (ancestor && inherited?.hash === payloadHash(ancestor.text)) origin = ancestor.text
  }
  if (origin === undefined) throw new Error('GAP_FACET_PARENT_UNAVAILABLE')
  // QueryPlan spans use Unicode code points. A retrieval rewrite is not a
  // quotation of the retained user's turn.
  const points = [...origin]
  if (facet.sourceSpan.end > points.length) throw new Error('GAP_FACET_PARENT_INVALID')
  return points.slice(facet.sourceSpan.start, facet.sourceSpan.end).join('')
}

const MAX_READ_BYTES = 32 * 1024 * 1024
export const MAX_RESPONSE_BYTES = 1024 * 1024
export const COVERAGE = '{"fieldCoverage":"unknown","basis":"retained-query-observation-v1"}'
export const gapScope = (id: string): PayloadScope => ({
  ownerType: 'artifact',
  ownerId: `knowledge_gap_candidate:${id}`,
  lifecycle: 'knowledge-gap-v1'
})
export type Budget = { bytes: number }
export class GapReadLimit extends Error {
  constructor() {
    super('RESOURCE_LIMIT')
  }
}
export class GapProjectionUnknown extends Error {}
export type Parent = {
  row: { id: string; query_payload_id: string; trace_payload_id: string; payload_scope_key: string }
  record: AvailableTrace
  projected: Extract<KnowledgeGapTraceSignals, { aggregationKey: string }>
}
export type GapRow = {
  id: string
  actor: string | null
  version: number
  review_status: z.infer<typeof KnowledgeGapStatusSchema>
  availability: string
  created_at: number
  authorized_query_refs: string
  evidence_coverage: string
  payload_scope_key: string | null
}
type BindingRow = {
  id: string
  gap_id: string
  actor: string
  trace_id: string
  query_plan_id: string
  retrieval_run_id: string
  event_sequence: number
  facet_ref: string
  basis: KnowledgeGapObservation['basis']
  payload_scope_key: string
  query_payload_id: string | null
  trace_payload_id: string | null
  candidate_count: number | null
  selected_count: number | null
  returned_count: number | null
  retrieval_availability: KnowledgeGapObservation['retrievalAvailability']
  retrieval_reason_codes: string
  availability: string
}
export function readGapParent(opened: GapReadVault, actor: string, runId: string, budget: Budget): Parent | null {
  opened.readRuntime.assertNamespace()
  const row = opened.connection
    .prepare("SELECT id,query_payload_id,trace_payload_id,payload_scope_key FROM rag_runs WHERE id=? AND availability='available'")
    .get(runId) as Parent['row'] | undefined
  if (!row?.query_payload_id || !row.trace_payload_id) return null
  const size = opened.connection
    .prepare('SELECT sum(length(bytes)) n,count(*) c FROM derived_payloads WHERE id IN (?,?)')
    .get(row.query_payload_id, row.trace_payload_id) as { n: number | null; c: number }
  if (size.c !== (row.query_payload_id === row.trace_payload_id ? 1 : 2) || size.n === null) return null
  if (size.n > 8 * 1024 * 1024 || budget.bytes + size.n > MAX_READ_BYTES) throw new GapReadLimit()
  budget.bytes += size.n
  const record = opened.readRuntime.readTrace(runId)
  if (record.state !== 'available' || record.retention !== 'persistent') return null
  if ('actor' in record.payload.retention && record.payload.retention.actor !== actor) return null
  const projected = deriveKnowledgeGapTraceSignals(record)
  if (projected.state === 'unknown') throw new GapProjectionUnknown(projected.reasonCode)
  return 'aggregationKey' in projected ? { row, record, projected } : null
}
const refKey = (o: KnowledgeGapObservation) =>
  JSON.stringify([o.runId, o.queryPlanId, o.retrievalRunId, o.eventSequence, o.facetId ?? '', o.basis])
const storedKey = (b: BindingRow) =>
  JSON.stringify([b.trace_id, b.query_plan_id, b.retrieval_run_id, b.event_sequence, b.facet_ref, b.basis])
function matches(binding: BindingRow, actual: KnowledgeGapObservation): boolean {
  return (
    binding.candidate_count === actual.candidateCount.value &&
    binding.selected_count === actual.selectedCount.value &&
    binding.returned_count === actual.returnedCount.value &&
    binding.retrieval_availability === actual.retrievalAvailability &&
    binding.retrieval_reason_codes === JSON.stringify(actual.retrievalReasonCodes)
  )
}
export function liveGapCandidate(opened: GapReadVault, actor: string, row: GapRow, budget: Budget) {
  if (row.actor !== actor) throw new Error('RESTRICTED')
  if (row.availability !== 'available' || row.evidence_coverage !== COVERAGE || row.payload_scope_key !== payloadScopeKey(gapScope(row.id)))
    throw new Error('NO_PAYLOAD')
  const refs = z.array(z.string().uuid()).min(1).max(50).parse(JSON.parse(row.authorized_query_refs)),
    bindings = opened.connection
      .prepare(
        'SELECT * FROM knowledge_gap_source_bindings WHERE gap_id=? ORDER BY trace_id,retrieval_run_id,event_sequence,facet_ref,basis LIMIT 201'
      )
      .all(row.id) as BindingRow[]
  if (
    !bindings.length ||
    bindings.length > MAX_TRACE_SIGNALS ||
    new Set(refs).size !== refs.length ||
    new Set(bindings.map((b) => b.trace_id)).size !== refs.length ||
    bindings.some((b) => !refs.includes(b.trace_id))
  )
    throw new Error('NO_PAYLOAD')
  const observations: KnowledgeGapObservation[] = [],
    parents: Parent[] = []
  for (const runId of refs) {
    const source = readGapParent(opened, actor, runId, budget)
    if (!source) throw new Error('NO_PAYLOAD')
    parents.push(source)
    const signals = new Map(source.projected.signals.map((signal) => [refKey(signal), signal]))
    for (const binding of bindings.filter((b) => b.trace_id === runId)) {
      const actual = signals.get(storedKey(binding))
      if (
        binding.actor !== actor ||
        binding.availability !== 'available' ||
        binding.query_payload_id !== source.row.query_payload_id ||
        binding.trace_payload_id !== source.row.trace_payload_id ||
        binding.payload_scope_key !== source.row.payload_scope_key ||
        !actual ||
        !matches(binding, actual)
      )
        throw new Error('NO_PAYLOAD')
      observations.push(actual)
    }
  }
  if (parents.some((p) => p.projected.aggregationKey !== parents[0].projected.aggregationKey)) throw new Error('NO_PAYLOAD')
  return { row, bindings, parents, observations, question: parents[0].record.query }
}

export function gapRow(db: Database.Database, id: string, actor: string): GapRow {
  const row = db.prepare('SELECT * FROM knowledge_gap_candidates WHERE id=?').get(id) as GapRow | undefined
  if (!row) throw new Error('NOT_FOUND')
  if (row.actor !== actor) throw new Error('RESTRICTED')
  return row
}
export class KnowledgeGapReadEngine {
  constructor(
    private readonly opened: GapReadVault,
    private readonly actor: string
  ) {
    opened.readRuntime.assertNamespace()
    if (!actor || actor.length > 128) throw new Error('RESTRICTED')
  }
  read(raw: unknown): KnowledgeGapsView {
    const opened = this.opened,
      actor = this.actor
    const input = ReadKnowledgeGapsInputSchema.parse(raw)
    opened.readRuntime.assertNamespace()
    if (input.vaultId !== opened.vaultId) throw new Error('WRONG_VAULT')
    const db = opened.connection
    return db.transaction((): KnowledgeGapsView => {
      const args = input.status ? [actor, input.status] : [actor],
        where = `actor=?${input.status ? ' AND review_status=?' : ''}`,
        latest = db.prepare('SELECT id FROM knowledge_gap_candidates WHERE actor=? ORDER BY created_at DESC,id DESC LIMIT 1').get(actor),
        sequence = db.prepare('SELECT max(sequence) n FROM knowledge_gap_status_confirmations WHERE actor=?').get(actor),
        digest = payloadHash(
          JSON.stringify([
            opened.vaultId,
            actor,
            input.status ?? null,
            input.pageSize,
            opened.readRuntime.policy(),
            latest ?? null,
            sequence
          ])
        ),
        window = (opened.readRuntime.pageStart ?? healthPageStart)(db, digest, input.cursor),
        rows = db
          .prepare(`SELECT * FROM knowledge_gap_candidates WHERE ${where} ORDER BY created_at,id LIMIT ? OFFSET ?`)
          .all(...args, input.pageSize + 1, window.offset) as GapRow[],
        items: KnowledgeGapCandidate[] = [],
        budget: Budget = { bytes: 0 }
      let bytes = 0
      for (const row of rows.slice(0, input.pageSize)) {
        let candidate: KnowledgeGapCandidate
        const base = {
          id: row.id,
          version: row.version,
          createdAt: row.created_at,
          status: KnowledgeGapStatusSchema.parse(row.review_status),
          assertion: 'unverified_candidate' as const
        }
        try {
          const live = liveGapCandidate(opened, actor, row, budget)
          candidate = {
            ...base,
            availability: 'available',
            question: live.question,
            observations: live.observations,
            observedRuns: measured(live.parents.length, 'UNUSED'),
            reasonCode: null
          }
        } catch (error) {
          if (error instanceof GapReadLimit) {
            if (items.length) break
            throw error
          }
          candidate = {
            ...base,
            availability: 'unavailable',
            question: null,
            observations: [],
            observedRuns: unknown('GAP_PARENT_UNAVAILABLE'),
            reasonCode: 'GAP_PARENT_UNAVAILABLE'
          }
        }
        const nextBytes = Buffer.byteLength(JSON.stringify(candidate))
        if (bytes + nextBytes > MAX_RESPONSE_BYTES - 4096) {
          if (items.length) break
          throw new GapReadLimit()
        }
        bytes += nextBytes
        items.push(candidate)
      }
      const hasMore = rows.length > items.length,
        count = db.prepare(`SELECT count(*) n FROM knowledge_gap_candidates WHERE ${where}`).get(...args) as { n: number }
      return {
        vaultId: opened.vaultId,
        aggregation: 'explicit_batch_exact_question_and_context',
        source: 'authorized_retained_traces_only',
        items: {
          items,
          nextCursor: hasMore
            ? (opened.readRuntime.nextPage ?? nextHealthCursor)(db, digest, {
                offset: window.offset + items.length,
                expiresAt: window.expiresAt
              })
            : null,
          total: measured(count.n, 'UNUSED')
        },
        modelCalls: 0,
        retrievalCalls: 0
      }
    })()
  }

  /** Main read projection for the generic source-filtered governance page. The
   * original live parent owner supplies every question, observation and root. */
  governance(id: string) {
    const opened = this.opened,
      actor = this.actor
    opened.readRuntime.assertNamespace()
    return opened.connection.transaction(() => {
      const row = gapRow(opened.connection, id, actor),
        live = liveGapCandidate(opened, actor, row, { bytes: 0 })
      return {
        id: row.id,
        version: row.version,
        status: KnowledgeGapStatusSchema.parse(row.review_status),
        question: live.question,
        observations: live.observations,
        refs: live.parents.flatMap((parent) => parent.record.payload.retention.roots.map((root) => root.rootRef))
      }
    })()
  }
}

/** Pure projection of already authorized retained facts, never an authority
 * grant or proof that the user lacks knowledge. Callers must reread parents. */
export function deriveKnowledgeGapTraceSignals(record: ChatTraceRead): KnowledgeGapTraceSignals {
  if (record.state !== 'available' || record.retention !== 'persistent')
    return { state: 'unavailable', signals: [], reasonCode: 'GAP_PERSISTENT_TRACE_UNAVAILABLE' }
  const payload = record.payload,
    plan = payload.queryPlan
  if (
    !plan ||
    plan.runId !== payload.requestId ||
    plan.effectiveScopeHash !== payload.scopeHash ||
    plan.originalQuery !== record.query ||
    plan.originalQueryHash !== payloadHash(record.query) ||
    payload.queryHash !== plan.originalQueryHash
  )
    return { state: 'unknown', signals: [], reasonCode: 'GAP_QUERY_PLAN_UNAVAILABLE' }
  if (
    plan.facets.length > 64 ||
    plan.facets.some((facet) => facet.requiredFields.length > 64 || facet.requiredFields.some((field) => field.length > 1000)) ||
    new Set(plan.facets.flatMap((facet) => facet.requiredFields)).size > 64
  )
    return { state: 'unknown', signals: [], reasonCode: 'GAP_OBSERVATION_LIMIT' }
  const signals: KnowledgeGapObservation[] = [],
    seen = new Set<string>(),
    facets = new Map(plan.facets.map((facet) => [facet.id, facet])),
    queries = payload.retrieval.filter((event) => event.stage === 'query'),
    invocations = new Map(queries.map((event) => [event.runId, event] as const)),
    finishEvents = payload.retrieval.filter((event) => event.stage === 'finish'),
    finishes = new Map(finishEvents.map((event) => [event.runId, event] as const))
  try {
    if (queries.length !== invocations.size || finishEvents.length !== finishes.size) throw new Error('GAP_RETRIEVAL_BINDING_INVALID')
    if (finishEvents.some((event) => event.data.reasonCodes.length > 64)) throw new Error('GAP_OBSERVATION_LIMIT')
    for (const event of payload.retrieval) {
      const eventKey = `${event.runId}:${event.sequence}`
      if (event.requestId !== payload.requestId || seen.has(eventKey)) throw new Error('GAP_RETRIEVAL_BINDING_INVALID')
      seen.add(eventKey)
      if (
        event.stage === 'query' &&
        (event.data.planId !== plan.id || event.data.originalQuery !== record.query || event.data.scopeHash !== payload.scopeHash)
      )
        throw new Error('GAP_RETRIEVAL_BINDING_INVALID')
      const selection = event.stage === 'selection' || event.stage === 'selection_summary'
      if (selection || event.stage === 'finish') {
        const query = invocations.get(event.runId)
        if (!query || query.sequence >= event.sequence) throw new Error('GAP_RETRIEVAL_BINDING_INVALID')
      }
      const finish = finishes.get(event.runId),
        common = {
          runId: payload.runId,
          queryPlanId: plan.id,
          retrievalRunId: event.runId,
          eventSequence: event.sequence,
          fieldCoverage: unknown('REQUESTED_FIELDS_NOT_MEASURED'),
          returnedCount: measured(finish?.data.returnedCount ?? null, 'RETRIEVAL_RETURN_COUNT_UNKNOWN'),
          retrievalAvailability: finish?.data.availability ?? null,
          retrievalReasonCodes: finish?.data.reasonCodes ?? []
        }
      if (selection && ['completed', 'partial'].includes(event.status)) {
        for (const selected of event.data.facets) {
          if (selected.state === 'covered') continue
          const facet = facets.get(selected.id)
          // Selection also contains lexical scheduling labels. Only an opaque
          // actual QueryPlan facet can be stored as a gap's parent reference.
          if (!facet) continue
          signals.push({
            ...common,
            facetId: facet.id,
            basis: selected.state === 'unmatched' ? 'facet_unmatched' : 'facet_budget_exhausted',
            facetQuestion: facetLiteral(record, facet),
            sourceQuery: facet.sourceQuery,
            requiredFields: [...facet.requiredFields],
            candidateCount: measured(selected.candidateCount, 'FACET_CANDIDATE_COUNT_UNKNOWN'),
            selectedCount: measured(selected.selectedCount, 'FACET_SELECTED_COUNT_UNKNOWN')
          })
        }
      } else if (event.stage === 'finish' && ['completed', 'partial'].includes(event.status) && event.data.returnedCount === 0) {
        signals.push({
          ...common,
          facetId: null,
          basis: 'retrieval_zero',
          facetQuestion: null,
          sourceQuery: null,
          requiredFields: [...new Set(plan.facets.flatMap((facet) => facet.requiredFields))],
          candidateCount: unknown('RETRIEVAL_CANDIDATE_COUNT_UNKNOWN'),
          selectedCount: unknown('RETRIEVAL_SELECTED_COUNT_UNKNOWN')
        })
      }
      if (signals.length > MAX_TRACE_SIGNALS) throw new Error('GAP_OBSERVATION_LIMIT')
    }
    return {
      state: signals.length ? 'observed' : 'no_candidate_observation',
      signals,
      // Used within this explicit collection batch only. Neither this text nor
      // a question/context hash is persisted in gap storage.
      aggregationKey: JSON.stringify({
        query: record.query,
        previous: plan.previousQuery,
        inherited: plan.inheritedQueries,
        constraints: plan.constraints.map(({ sourceQueryRef: _ref, ...constraint }) => constraint),
        conversationId: payload.retention.conversationId,
        // scopeHash also incorporates a changing authorization epoch. Exact
        // scope grouping uses the actual scope, context and source versions;
        // each observation retains and validates its own full scopeHash.
        scope:
          payload.requestedScope && payload.scopeContextHash
            ? { requestedScope: payload.requestedScope, scopeContextHash: payload.scopeContextHash }
            : { scopeHash: payload.scopeHash },
        bindings: payload.bindings
      }),
      reasonCode: null
    }
  } catch (error) {
    return { state: 'unknown', signals: [], reasonCode: error instanceof Error ? error.message : 'GAP_OBSERVATION_UNAVAILABLE' }
  }
}
