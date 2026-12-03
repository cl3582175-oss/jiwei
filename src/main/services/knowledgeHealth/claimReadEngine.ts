import type Database from 'better-sqlite3'
import { isDeepStrictEqual } from 'node:util'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import {
  ClaimReviewReadInputSchema,
  ClaimReviewHistoryInputSchema,
  ClaimReviewHistoryPageSchema,
  ClaimModelJobsReadInputSchema,
  ClaimModelJobsPageSchema,
  CLAIM_REVIEW_LIMITS as LIMITS,
  ClaimReviewEventViewSchema,
  ClaimReviewViewSchema,
  ClaimReviewItemSchema,
  ClaimVerdictSchema,
  type ClaimReviewAction,
  type ClaimReviewPreview,
  type ClaimReviewView,
  type ClaimReviewItem,
  type ClaimConflictItem,
  type ClaimSubject,
  type ClaimReviewEventView,
  type ClaimReviewHistoryPage,
  type ClaimReviewPage,
  type ClaimReviewHistoryEvent,
  type ClaimModelJobsPage
} from '@shared/knowledgeClaims'
import {
  DomainIdSchema,
  ReasonSchema,
  EvidenceDependencyGraphSchema,
  sameSource,
  type EvidenceDependencyGraph,
  type SourceRef
} from '@shared/ragCore'
import { ReexecutionRequestSchema } from '@shared/knowledgeHealthSchemas'
import { payloadHash, payloadScopeKey, readDerivedPayload, type PayloadScope } from '../../db/derivedPayloads'
import { graphEvidenceRoots, mergeEvidenceDependencies } from '../ai/evidenceDependencyRead'
import { compareClaimContexts } from './conflicts'
import type { OpenedRepresentationVault } from '../ai/representationStore'
import type { KnowledgeAccess, KnowledgeContextOwner } from './accessPolicyTypes'
import type { MessageRow } from '../ai/chatStorage'
import type { ChatTraceRead } from './persistentTraceRead'
import type { messageEvidenceDependencies, historyEvidenceDependenciesReadable } from '../ai/evidenceDependencies'
import type { readRetainedRegisteredEvidence } from './evidenceStore'
import type { readRetainedCitationLedger } from './citationLedgerReadModel'
import type { readReexecutionJob } from './workService'

const hash = (value: unknown) => payloadHash(JSON.stringify(value))
export type ClaimReadChannel = 'claims' | 'conflicts' | 'evidence' | 'answer' | 'history' | 'model-jobs'
type Window = { offset: number; expiresAt: number }
export interface ClaimReadRuntime {
  assertNamespace(connection: Database.Database, vaultId: string): void
  createAccess(connection: Database.Database, vaultId: string): KnowledgeAccess
  policy(opened: OpenedRepresentationVault): { epoch: number; connectionId: string }
  readMessage(connection: Database.Database, id: string): MessageRow | undefined
  contextOwner(connection: Database.Database, id: string): KnowledgeContextOwner | null
  messageDependencies: typeof messageEvidenceDependencies
  historyDependenciesReadable: typeof historyEvidenceDependenciesReadable
  readTrace(connection: Database.Database, vaultId: string, runId: string): ChatTraceRead
  readRegisteredEvidence: typeof readRetainedRegisteredEvidence
  readLedger: typeof readRetainedCitationLedger
  readReexecutionJob?: typeof readReexecutionJob
  pageStart(connection: Database.Database, digest: string, token?: string, channel?: ClaimReadChannel): Window
  nextPage(connection: Database.Database, digest: string, window: Window, channel?: ClaimReadChannel): string
}
export const scopeFor = (subject: ClaimSubject): PayloadScope => ({
  ownerType: 'artifact',
  ownerId: subject.kind === 'claim' ? `claim_review:${subject.id}` : `conflict_group:${subject.id}`,
  lifecycle: subject.kind === 'claim' ? 'claim-review-v1' : 'conflict-review-v1'
})
export type Content = NonNullable<ClaimReviewItem['content']>
export type AnswerBinding = {
  messageId: string
  conversationId: string
  runId: string
  answerHash: string
  dependencies: EvidenceDependencyGraph
}
export type Binding = {
  schemaVersion: 'semantic-review-binding-v1'
  subject: ClaimSubject
  actor: string
  messageId: string | null
  answer: AnswerBinding | null
  content: Content | null
  claimIds: string[]
  parentHashes: string[]
  dependencies: EvidenceDependencyGraph
  comparison: ClaimReviewPreview['comparison']
}
export type BindingRow = {
  id: string
  claim_id: string | null
  conflict_group_id: string | null
  message_id: string | null
  actor: string
  payload_scope_key: string
  binding_payload_id: string | null
  availability: string
}
export type EventRow = {
  id: string
  binding_id: string
  version: number
  kind: ClaimReviewEventView['kind']
  actor: string
  job_id: string | null
  run_id: string | null
  data_payload_id: string | null
  payload_scope_key: string
  availability: string
  created_at: number
}
// A derived graph issues fresh dependency row IDs each time. Compare its full
// provenance facts, while the original message graph remains byte-exact.
export function graphFacts(graph: EvidenceDependencyGraph) {
  return {
    ...graph,
    dependencies: graph.dependencies.map(({ id: _id, ...fact }) => fact).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
  }
}
export const bindingHash = (binding: Binding) => hash({ ...binding, dependencies: graphFacts(binding.dependencies) })
export function graphRoots(graph: EvidenceDependencyGraph): SourceRef[] {
  const roots = graphEvidenceRoots(graph)
  if (roots.some((root) => !['note', 'source'].includes(root.entityType))) throw new Error('CLAIM_DEPENDENCIES_UNAVAILABLE')
  return roots.filter((root, index) => roots.findIndex((other) => sameSource(root, other)) === index) as SourceRef[]
}
export class ReadLimit extends Error {
  constructor() {
    super('RESOURCE_LIMIT')
  }
}
export type AnswerRead = { text: string; trace: Extract<ChatTraceRead, { state: 'available' }>; binding: AnswerBinding }
export type ReadBudget = {
  bytes: number
  ranges: number
  answers: Map<string, AnswerRead>
  bindings: Map<string, Binding>
  snapshots: Map<string, ReturnType<typeof readRetainedRegisteredEvidence>>
  models: Map<string, { verdict: ClaimReviewEventView['verdict']; note: string; jobId: string; runId: string }>
  statuses: Map<string, ReturnType<typeof readReexecutionJob>>
}
export const readBudget = (): ReadBudget => ({
  bytes: 0,
  ranges: 0,
  answers: new Map(),
  bindings: new Map(),
  snapshots: new Map(),
  models: new Map(),
  statuses: new Map()
})
function charge(budget: ReadBudget, bytes: number) {
  if (!Number.isSafeInteger(bytes) || bytes < 0 || budget.bytes + bytes > LIMITS.requestReadBytes) throw new ReadLimit()
  budget.bytes += bytes
}
export function boundedPayload(db: Database.Database, id: string, scope: PayloadScope, budget: ReadBudget) {
  const metadata = db
    .prepare('SELECT length(bytes) size FROM derived_payloads WHERE id=? AND scope_key=?')
    .get(id, payloadScopeKey(scope)) as { size: number } | undefined
  if (!metadata) throw new Error('CLAIM_REVIEW_UNAVAILABLE')
  if (metadata.size > LIMITS.bindingBytes) throw new ReadLimit()
  charge(budget, metadata.size)
  const bytes = readDerivedPayload(db, id, scope)
  if (!bytes) throw new Error('CLAIM_REVIEW_UNAVAILABLE')
  return bytes
}
function chargeTrace(db: Database.Database, runId: string, budget: ReadBudget, reads = 1) {
  const row = db
    .prepare(
      `SELECT length(t.bytes)+length(q.bytes) size FROM rag_runs r JOIN derived_payloads t ON t.id=r.trace_payload_id JOIN derived_payloads q ON q.id=r.query_payload_id WHERE r.id=?`
    )
    .get(runId) as { size: number } | undefined
  if (!row) throw new Error('CLAIM_TRACE_UNAVAILABLE')
  if (row.size > 4 * 1024 * 1024) throw new ReadLimit()
  charge(budget, row.size * reads)
}
export const subjectFor = (row: BindingRow): ClaimSubject => ({ kind: row.claim_id ? 'claim' : 'conflict', id: row.id })
export function rangeText(text: string, range: { start: number; end: number }, max: number): string {
  if (range.end > text.length || range.start >= range.end || range.end - range.start > max) throw new Error('CLAIM_RANGE_UNAVAILABLE')
  // Do not let a selection split an astral character and manufacture a body.
  for (const offset of [range.start, range.end])
    if (offset > 0 && offset < text.length && /[\uD800-\uDBFF]/.test(text[offset - 1]) && /[\uDC00-\uDFFF]/.test(text[offset]))
      throw new Error('CLAIM_RANGE_UNAVAILABLE')
  const body = text.slice(range.start, range.end)
  if (!body.trim()) throw new Error('CLAIM_RANGE_UNAVAILABLE')
  return body
}
export const conflictEventSchema = z.strictObject({
  schemaVersion: z.literal('conflict-governance-event-v1'),
  id: DomainIdSchema,
  groupId: DomainIdSchema,
  version: z.number().int().positive().safe(),
  semanticVersion: z.number().int().nonnegative().safe(),
  actor: z.string().min(1).max(128),
  conclusion: z.enum(['confirmed', 'conditional', 'dismissed', 'deferred']),
  reason: ReasonSchema,
  createdAt: z.number().int().nonnegative().safe()
})
export type ConflictGovernanceEventRow = {
  id: string
  group_id: string
  version: number
  semantic_version: number
  actor: string
  preview_id: string
  idempotency_key: string
  request_hash: string
  payload_scope_key: string
  data_payload_id: string | null
  availability: string
  created_at: number
}
/** Same read algorithm for Main and an attested read-only child. The ports
 * carry real owners; no stored descriptor, caller flag or copied graph grants access. */
export function createClaimReadOwner(runtime: ClaimReadRuntime) {
  const namespace = (opened: OpenedRepresentationVault) => runtime.assertNamespace(opened.connection, opened.vaultId)
  const createKnowledgeAccess = runtime.createAccess,
    readKnowledgeContextOwner = runtime.contextOwner,
    readChatTrace = runtime.readTrace,
    readRetainedRegisteredEvidence = runtime.readRegisteredEvidence,
    readRetainedCitationLedger = runtime.readLedger,
    messageEvidenceDependencies = runtime.messageDependencies,
    historyEvidenceDependenciesReadable = runtime.historyDependenciesReadable,
    policySnapshot = runtime.policy,
    healthPageStart = runtime.pageStart,
    nextHealthCursor = runtime.nextPage
  const readReexecutionJob = (...args: Parameters<NonNullable<ClaimReadRuntime['readReexecutionJob']>>) => {
    if (!runtime.readReexecutionJob) throw new Error('CLAIM_MODEL_JOB_OWNER_UNAVAILABLE')
    return runtime.readReexecutionJob(...args)
  }
  function snapshot(opened: OpenedRepresentationVault, messageId: string, citationNo: number, budget: ReadBudget) {
    const key = JSON.stringify([messageId, citationNo]),
      cached = budget.snapshots.get(key)
    if (cached) return cached
    if (++budget.ranges > LIMITS.snapshotRanges) throw new ReadLimit()
    const actual = readRetainedRegisteredEvidence(opened.connection, messageId, citationNo),
      bytes = Buffer.byteLength(actual.originalText)
    if (bytes > LIMITS.snapshotBytes || actual.originalText.length > LIMITS.evidenceTextUnits) throw new ReadLimit()
    charge(budget, bytes)
    budget.snapshots.set(key, actual)
    return actual
  }
  function answer(opened: OpenedRepresentationVault, messageId: string, budget = readBudget()): AnswerRead {
    namespace(opened)
    const cached = budget.answers.get(messageId)
    if (cached) return cached
    const db = opened.connection,
      message = runtime.readMessage(db, messageId),
      owner = message && readKnowledgeContextOwner(db, message.conversationId)
    if (
      !message ||
      message.role !== 'assistant' ||
      message.status !== 'done' ||
      !owner ||
      owner.incognito ||
      message.content.length > 1000000
    )
      throw new Error('CLAIM_ANSWER_UNAVAILABLE')
    const dependencies = messageEvidenceDependencies(message.context, messageId, db)
    if (!dependencies || !historyEvidenceDependenciesReadable(message.context, message.conversationId, db))
      throw new Error('CLAIM_DEPENDENCIES_UNAVAILABLE')
    const roots = graphRoots(dependencies)
    if (roots.length > 200) throw new Error('CLAIM_DEPENDENCIES_UNAVAILABLE')
    const receipt = JSON.parse(message.context ?? '{}').knowledgeTrace
    if (!receipt?.runId) throw new Error('CLAIM_TRACE_UNAVAILABLE')
    chargeTrace(db, receipt.runId, budget)
    const trace = readChatTrace(db, opened.vaultId, receipt.runId)
    if (
      !trace ||
      trace.state !== 'available' ||
      trace.retention !== 'persistent' ||
      trace.payload.retention.schemaVersion !== 'knowledge-trace-retention-v1' ||
      trace.payload.retention.messageId !== messageId ||
      trace.payload.retention.conversationId !== message.conversationId
    )
      throw new Error('CLAIM_TRACE_UNAVAILABLE')
    const access = createKnowledgeAccess(db, opened.vaultId)
    for (const rootRef of roots)
      if (
        access.authorize({
          rootRef: rootRef as SourceRef,
          conversationId: message.conversationId,
          purpose: 'persistence',
          sink: { type: 'local' }
        }).decision !== 'allowed'
      )
        throw new Error('CLAIM_RESTRICTED')
    const result = {
      text: message.content,
      trace,
      binding: {
        messageId,
        conversationId: message.conversationId,
        runId: trace.payload.runId,
        answerHash: payloadHash(message.content),
        dependencies
      } satisfies AnswerBinding
    }
    charge(budget, Buffer.byteLength(message.content) + Buffer.byteLength(JSON.stringify(dependencies)))
    budget.answers.set(messageId, result)
    return result
  }
  function evidence(
    opened: OpenedRepresentationVault,
    messageId: string,
    selections: Extract<ClaimReviewAction, { action: 'create_claim' }>['evidence'],
    budget = readBudget()
  ) {
    const seen = new Set<string>()
    return selections.map((selection) => {
      const key = hash(selection)
      if (seen.has(key)) throw new Error('DUPLICATE_CLAIM_EVIDENCE')
      seen.add(key)
      const actual = snapshot(opened, messageId, selection.citationNo, budget)
      return {
        citationNo: selection.citationNo,
        rootRef: actual.rootRef,
        evidenceId: actual.evidenceRef.evidenceId,
        quote: rangeText(actual.originalText, selection.quoteRange, 64000),
        quoteRange: selection.quoteRange,
        basis: 'retained_accepted_range' as const,
        semanticSupport: 'unverified' as const
      }
    })
  }
  function version(db: Database.Database, id: string) {
    return (db.prepare('SELECT coalesce(max(version),0) n FROM semantic_review_events WHERE binding_id=?').get(id) as { n: number }).n
  }
  function readBinding(opened: OpenedRepresentationVault, actor: string, subject: ClaimSubject, budget = readBudget()): Binding {
    const cached = budget.bindings.get(subject.id)
    if (cached) {
      if (!isDeepStrictEqual(cached.subject, subject) || cached.actor !== actor) throw new Error('CLAIM_REVIEW_UNAVAILABLE')
      return cached
    }
    const db = opened.connection,
      row = db.prepare('SELECT * FROM semantic_review_bindings WHERE id=? AND actor=?').get(subject.id, actor) as BindingRow | undefined
    if (!row || !isDeepStrictEqual(subjectFor(row), subject) || row.availability !== 'available' || !row.binding_payload_id)
      throw new Error('CLAIM_REVIEW_UNAVAILABLE')
    const scope = scopeFor(subject)
    if (row.payload_scope_key !== payloadScopeKey(scope)) throw new Error('CLAIM_REVIEW_UNAVAILABLE')
    const bytes = boundedPayload(db, row.binding_payload_id, scope, budget)
    const binding = JSON.parse(bytes.toString()) as Binding
    if (
      binding.schemaVersion !== 'semantic-review-binding-v1' ||
      !isDeepStrictEqual(binding.subject, subject) ||
      binding.actor !== actor ||
      binding.messageId !== row.message_id
    )
      throw new Error('CLAIM_REVIEW_UNAVAILABLE')
    EvidenceDependencyGraphSchema.parse(binding.dependencies)
    graphEvidenceRoots(binding.dependencies)
    if (subject.kind === 'claim') {
      if (!binding.answer || !binding.content || binding.answer.messageId !== row.message_id) throw new Error('CLAIM_REVIEW_UNAVAILABLE')
      const current = answer(opened, binding.answer.messageId, budget)
      if (!isDeepStrictEqual(current.binding, binding.answer)) throw new Error('CLAIM_ANSWER_CHANGED')
      const content = ClaimReviewItemSchema.shape.content.unwrap().parse(binding.content)
      if (
        rangeText(current.text, content.range, 8000) !== content.text ||
        !isDeepStrictEqual(evidence(opened, binding.answer.messageId, content.evidence, budget), content.evidence) ||
        !isDeepStrictEqual(
          graphFacts(mergeEvidenceDependencies(subject.id, [current.binding.dependencies])),
          graphFacts(binding.dependencies)
        )
      )
        throw new Error('CLAIM_EVIDENCE_CHANGED')
      const stored = db.prepare('SELECT * FROM claim_reviews WHERE id=?').get(subject.id) as
        { availability: string; claim_payload_id: string | null; condition_payload_id: string | null } | undefined
      if (!stored || stored.availability !== 'available' || !stored.claim_payload_id || !stored.condition_payload_id)
        throw new Error('CLAIM_REVIEW_UNAVAILABLE')
      const claim = boundedPayload(db, stored.claim_payload_id, scope, budget),
        context = boundedPayload(db, stored.condition_payload_id, scope, budget)
      if (!claim || !context || claim.toString() !== content.text || hash(JSON.parse(context.toString())) !== hash(content.context))
        throw new Error('CLAIM_REVIEW_UNAVAILABLE')
    } else {
      if (binding.claimIds.length !== 2 || new Set(binding.claimIds).size !== 2) throw new Error('CONFLICT_REVIEW_UNAVAILABLE')
      const parents = binding.claimIds.map((id) => readBinding(opened, actor, { kind: 'claim', id }, budget))
      if (
        !isDeepStrictEqual(parents.map(hash), binding.parentHashes) ||
        !isDeepStrictEqual(
          graphFacts(
            mergeEvidenceDependencies(
              subject.id,
              parents.map((p) => p.dependencies)
            )
          ),
          graphFacts(binding.dependencies)
        ) ||
        !isDeepStrictEqual(compareClaimContexts(parents[0].content!.context, parents[1].content!.context), binding.comparison)
      )
        throw new Error('CONFLICT_REVIEW_UNAVAILABLE')
    }
    budget.bindings.set(subject.id, binding)
    return binding
  }

  /** This exact query is generated from a currently readable claim. The caller
   * cannot relabel another completed job, supplied text or citation labels. */
  function reviewQuery(binding: Binding) {
    return JSON.stringify({
      task: 'Review the exact recorded claim against selected source evidence and the recorded conditions. Return only JSON with verdict (supported, contradicted, not_found, pending) and note. Model judgment is a suggestion; uninspected or missing evidence is not proof of absence. Do not choose a newer version or average values automatically.',
      claimId: binding.subject.id,
      claim: binding.content!.text,
      context: binding.content!.context
    })
  }
  function modelSuggestion(opened: OpenedRepresentationVault, actor: string, binding: Binding, jobId: string, budget = readBudget()) {
    const cacheKey = JSON.stringify([binding.subject.id, jobId]),
      cached = budget.models.get(cacheKey)
    if (cached) return cached
    const target = opened.connection
      .prepare("SELECT CASE WHEN json_valid(result) THEN json_extract(result,'$.runId') END run_id FROM jobs WHERE id=?")
      .get(jobId) as { run_id: string | null } | undefined
    if (!target?.run_id) throw new Error('CLAIM_MODEL_RESULT_UNAVAILABLE')
    chargeTrace(opened.connection, target.run_id, budget, 2)
    const status = readReexecutionJob(opened, actor, { jobId })
    budget.statuses.set(jobId, status)
    if (status.status !== 'partial' || !status.runId) throw new Error('CLAIM_MODEL_RESULT_UNAVAILABLE')
    const trace = readChatTrace(opened.connection, opened.vaultId, status.runId),
      roots = graphRoots(binding.dependencies)
    if (
      trace.state !== 'available' ||
      trace.retention !== 'persistent' ||
      trace.query !== reviewQuery(binding) ||
      trace.payload.retention.schemaVersion !== 'knowledge-work-retention-v1' ||
      trace.payload.retention.conversationId !== binding.answer!.conversationId ||
      trace.payload.requestedScope?.conversationId !== binding.answer!.conversationId ||
      !trace.payload.requestedScope.hardScope ||
      trace.payload.requestedScope.hardScope.length !== roots.length ||
      !roots.every((root) => trace.payload.requestedScope!.hardScope!.some((ref) => sameSource(root, ref))) ||
      !trace.payload.answer ||
      Buffer.byteLength(trace.payload.answer) > 64000 ||
      !trace.payload.attempts.some((attempt) => attempt.sendStatus === 'accepted')
    )
      throw new Error('CLAIM_MODEL_RESULT_UNAVAILABLE')
    const resultRow = opened.connection.prepare('SELECT result FROM jobs WHERE id=?').get(jobId) as { result: string },
      result = JSON.parse(resultRow.result)
    if (result.model?.state !== 'generated' || result.model.answerHash !== payloadHash(trace.payload.answer))
      throw new Error('CLAIM_MODEL_RESULT_UNAVAILABLE')
    const parsed = z.strictObject({ verdict: ClaimVerdictSchema, note: z.string().trim().min(1).max(64000) }).safeParse(
      (() => {
        try {
          return JSON.parse(trace.payload.answer!)
        } catch {
          return null
        }
      })()
    )
    const suggestion = {
      verdict: parsed.success ? parsed.data.verdict : ('pending' as const),
      note: parsed.success ? parsed.data.note : trace.payload.answer,
      jobId,
      runId: status.runId
    }
    budget.models.set(cacheKey, suggestion)
    return suggestion
  }
  function readEvent(
    opened: OpenedRepresentationVault,
    actor: string,
    binding: Binding,
    row: EventRow,
    budget = readBudget()
  ): ClaimReviewEventView {
    if (row.availability !== 'available' || !row.data_payload_id || row.payload_scope_key !== payloadScopeKey(scopeFor(binding.subject)))
      throw new Error('CLAIM_EVENT_UNAVAILABLE')
    const bytes = boundedPayload(opened.connection, row.data_payload_id, scopeFor(binding.subject), budget),
      event = ClaimReviewEventViewSchema.parse(JSON.parse(bytes.toString()))
    if (
      event.id !== row.id ||
      event.version !== row.version ||
      event.actor !== row.actor ||
      event.kind !== row.kind ||
      event.createdAt !== row.created_at ||
      event.jobId !== row.job_id ||
      event.runId !== row.run_id
    )
      throw new Error('CLAIM_EVENT_UNAVAILABLE')
    if (event.kind === 'model_suggestion') {
      const actual = modelSuggestion(opened, actor, binding, event.jobId!, budget)
      if (!isDeepStrictEqual(actual, { verdict: event.verdict, note: event.note, jobId: event.jobId, runId: event.runId }))
        throw new Error('CLAIM_MODEL_RESULT_UNAVAILABLE')
    }
    return event
  }
  function latest(
    opened: OpenedRepresentationVault,
    actor: string,
    binding: Binding,
    kind: EventRow['kind'],
    budget: ReadBudget
  ): ClaimReviewEventView[] {
    const row = opened.connection
      .prepare('SELECT * FROM semantic_review_events WHERE binding_id=? AND kind=? ORDER BY version DESC LIMIT 1')
      .get(binding.subject.id, kind) as EventRow | undefined
    if (!row) return []
    try {
      return [readEvent(opened, actor, binding, row, budget)]
    } catch (error) {
      if (error instanceof ReadLimit) throw error
      return []
    }
  }
  const members = `(b.message_id=? OR (b.conflict_group_id IS NOT NULL AND EXISTS(
 SELECT 1 FROM conflict_groups g JOIN json_each(g.claim_refs) c JOIN semantic_review_bindings m ON m.id=c.value
 WHERE g.id=b.conflict_group_id AND m.message_id=? AND m.actor=?)))`
  function viewStamp(opened: OpenedRepresentationVault, actor: string, current: AnswerRead) {
    const messageId = current.binding.messageId,
      metadata = opened.connection
        .prepare(
          `SELECT count(*) n,coalesce(sum(b.binding_payload_id IS NOT NULL),0) payloads,
    coalesce(sum(b.availability='available'),0) available,max(b.id) max_id,
    coalesce(sum((SELECT count(*) FROM semantic_review_events e WHERE e.binding_id=b.id)),0) events,
    coalesce(sum((SELECT count(*) FROM semantic_review_events e WHERE e.binding_id=b.id AND e.data_payload_id IS NOT NULL)),0) event_payloads,
    coalesce(sum((SELECT count(*) FROM semantic_review_events e WHERE e.binding_id=b.id AND e.availability='available')),0) available_events
    FROM semantic_review_bindings b WHERE b.actor=? AND ${members}`
        )
        .get(actor, messageId, messageId, actor)
    return hash([opened.vaultId, actor, current.binding, policySnapshot(opened), metadata])
  }
  function pageInfo(
    cursor: string | undefined,
    pageSize: number,
    returned = 0,
    nextCursor: string | null = null,
    byteLimited = false
  ): ClaimReviewPage {
    return { cursor: cursor ?? null, pageSize, returned, nextCursor, byteLimited }
  }
  function endOfWindow(text: string, start: number, units: number) {
    let end = Math.min(text.length, start + units)
    if (end < text.length && end > start && /[\uD800-\uDBFF]/.test(text[end - 1])) end--
    return end
  }
  function fits<T>(rows: T[], item: T, limit: number) {
    return Buffer.byteLength(JSON.stringify([...rows, item])) <= limit
  }
  function finishPage(
    opened: OpenedRepresentationVault,
    digest: string,
    window: ReturnType<typeof healthPageStart>,
    token: string | undefined,
    pageSize: number,
    consumed: number,
    more: boolean,
    byteLimited: boolean,
    channel?: ClaimReadChannel
  ): ClaimReviewPage {
    return pageInfo(
      token,
      pageSize,
      consumed,
      more ? nextHealthCursor(opened.connection, digest, { ...window, offset: window.offset + consumed }, channel) : null,
      byteLimited
    )
  }
  type ModelJobRow = {
    confirmation_id: string
    job_id: string
    status: string
    updated_at: number
    preview_id: string
    request_hash: string
    frozen_payload_id: string | null
    trace_availability: string | null
    trace_payload_id: string | null
    query_payload_id: string | null
  }
  const modelCandidates = `SELECT c.id confirmation_id,c.job_id,j.status,j.updated_at,c.preview_id,c.request_hash,p.impact_payload_id frozen_payload_id,
  r.availability trace_availability,r.trace_payload_id,r.query_payload_id
  FROM knowledge_work_confirmations c JOIN jobs j ON j.id=c.job_id
  LEFT JOIN change_previews p ON p.id=c.preview_id
  LEFT JOIN rag_runs r ON r.id=CASE WHEN json_valid(j.result) THEN json_extract(j.result,'$.runId') END
  WHERE c.actor=? AND j.kind='knowledge.reexecute' AND
  ((j.status='done' AND r.original_query_hash=?) OR
   (j.status<>'done' AND p.action='reexecute' AND p.availability='available' AND p.impact_payload_id IS NOT NULL))`
  function pendingModelMatches(opened: OpenedRepresentationVault, actor: string, binding: Binding, row: ModelJobRow, budget: ReadBudget) {
    const record = opened.connection
      .prepare('SELECT p.*,length(d.bytes) bytes FROM change_previews p JOIN derived_payloads d ON d.id=p.impact_payload_id WHERE p.id=?')
      .get(row.preview_id) as
      | {
          action: string
          availability: string
          content_hash: string
          permission_hash: string
          config_hash: string
          impact_payload_id: string | null
          payload_scope_key: string | null
          bytes: number
        }
      | undefined
    if (
      !record ||
      record.action !== 'reexecute' ||
      record.availability !== 'available' ||
      record.content_hash !== row.request_hash ||
      !record.impact_payload_id
    )
      return false
    const scope: PayloadScope = { ownerType: 'artifact', ownerId: `change_preview:${row.preview_id}`, lifecycle: 'work-preview-v1' }
    if (record.payload_scope_key !== payloadScopeKey(scope)) return false
    if (record.bytes > 4 * 1024 * 1024) throw new ReadLimit()
    charge(budget, record.bytes)
    const bytes = readDerivedPayload(opened.connection, record.impact_payload_id, scope)
    if (!bytes || payloadHash(bytes) !== row.request_hash) return false
    const frozen = JSON.parse(bytes.toString()),
      request = ReexecutionRequestSchema.parse(frozen.request),
      presented = ReexecutionRequestSchema.parse(frozen.preview?.work),
      roots = graphRoots(binding.dependencies)
    return (
      frozen.version === 'knowledge-reexecution-v1' &&
      frozen.actor === actor &&
      frozen.vaultId === opened.vaultId &&
      frozen.query === reviewQuery(binding) &&
      frozen.queryInput?.text === frozen.query &&
      request.origin.type === 'query' &&
      request.origin.query === frozen.query &&
      request.includeAnswer &&
      !!frozen.model &&
      typeof frozen.model === 'object' &&
      request.configuration.modelProfileId === null &&
      frozen.model.id === presented.configuration.modelProfileId &&
      isDeepStrictEqual({ ...presented, configuration: { ...presented.configuration, modelProfileId: null } }, request) &&
      isDeepStrictEqual(frozen.model.target, request.configuration.modelTarget) &&
      frozen.preview?.previewToken === row.preview_id &&
      frozen.preview.permissionHash === record.permission_hash &&
      frozen.preview.configurationHash === record.config_hash &&
      request.scope.conversationId === binding.answer!.conversationId &&
      request.scope.vaultId === opened.vaultId &&
      request.scope.hardScope !== null &&
      request.scope.hardScope.length === roots.length &&
      roots.every((root) => request.scope.hardScope!.some((ref) => sameSource(ref, root)))
    )
  }

  function read(opened: OpenedRepresentationVault, actor: string, raw: unknown): ClaimReviewView {
    const input = ClaimReviewReadInputSchema.parse(raw),
      { messageId, pageSize } = input,
      db = opened.connection
    namespace(opened)
    return db.transaction(() => {
      let current: AnswerRead | null = null
      try {
        current = answer(opened, messageId)
      } catch (error) {
        if (error instanceof ReadLimit) throw error
      }
      const empty = {
        claims: pageInfo(input.claimsCursor, pageSize),
        conflicts: pageInfo(input.conflictsCursor, pageSize),
        evidence: pageInfo(input.evidenceCursor, pageSize),
        answer: pageInfo(input.answerCursor, pageSize)
      }
      if (!current) {
        if (input.claimsCursor || input.conflictsCursor || input.evidenceCursor || input.answerCursor) throw new Error('STALE_INPUT')
        return ClaimReviewViewSchema.parse({
          messageId,
          state: 'unavailable',
          answer: null,
          answerHash: null,
          answerRange: null,
          evidenceOptions: [],
          claims: [],
          conflicts: [],
          pages: empty,
          partial: false,
          reasonCodes: ['CLAIM_ANSWER_UNAVAILABLE']
        })
      }
      const currentLedger = readRetainedCitationLedger(db, messageId),
        stamp = hash([viewStamp(opened, actor, current), currentLedger]),
        claims: ClaimReviewItem[] = [],
        conflicts: ClaimConflictItem[] = [],
        claimDigest = hash([stamp, 'claims', pageSize]),
        conflictDigest = hash([stamp, 'conflicts', pageSize]),
        claimWindow = healthPageStart(db, claimDigest, input.claimsCursor, 'claims'),
        conflictWindow = healthPageStart(db, conflictDigest, input.conflictsCursor, 'conflicts'),
        claimRows = db
          .prepare('SELECT * FROM semantic_review_bindings WHERE message_id=? AND actor=? ORDER BY created_at,id LIMIT ? OFFSET ?')
          .all(messageId, actor, pageSize + 1, claimWindow.offset) as BindingRow[],
        groupRows = db
          .prepare(
            `SELECT b.* FROM semantic_review_bindings b WHERE b.actor=? AND b.conflict_group_id IS NOT NULL AND ${members} ORDER BY b.created_at,b.id LIMIT ? OFFSET ?`
          )
          .all(actor, messageId, messageId, actor, pageSize + 1, conflictWindow.offset) as BindingRow[]
      const claimBudget = readBudget(),
        groupBudget = readBudget()
      let claimLimited = false,
        groupLimited = false
      for (const row of claimRows.slice(0, pageSize)) {
        const base = { id: row.id, version: version(db, row.id) }
        let item: ClaimReviewItem
        try {
          const binding = readBinding(opened, actor, subjectFor(row), claimBudget),
            human = latest(opened, actor, binding, 'human_conclusion', claimBudget)
          item = {
            ...base,
            state: 'available',
            content: binding.content,
            humanConclusions: human,
            modelSuggestions: latest(opened, actor, binding, 'model_suggestion', claimBudget),
            conclusion: human[0]?.verdict ?? 'pending',
            reasonCodes: ['MODEL_JUDGMENT_IS_SUGGESTION', 'OPEN_PAGED_HISTORY_FOR_ALL_EVENTS']
          }
        } catch (error) {
          if (error instanceof ReadLimit) {
            if (!claims.length) throw error
            claimLimited = true
            break
          }
          item = {
            ...base,
            state: 'unavailable',
            content: null,
            humanConclusions: [],
            modelSuggestions: [],
            conclusion: 'pending',
            reasonCodes: ['CLAIM_REVIEW_UNAVAILABLE']
          }
        }
        if (!fits(claims, item, LIMITS.claimPageBytes)) {
          if (!claims.length) throw new ReadLimit()
          claimLimited = true
          break
        }
        claims.push(item)
      }
      for (const row of groupRows.slice(0, pageSize)) {
        const base = { id: row.id, version: version(db, row.id) }
        let item: ClaimConflictItem
        try {
          const binding = readBinding(opened, actor, subjectFor(row), groupBudget)
          item = {
            ...base,
            state: 'available',
            claimIds: binding.claimIds,
            comparison: binding.comparison,
            humanConclusions: latest(opened, actor, binding, 'human_conclusion', groupBudget),
            reasonCodes: ['ANNOTATIONS_NOT_FACTUAL_SUPPORT', 'OPEN_PAGED_HISTORY_FOR_ALL_EVENTS']
          }
        } catch (error) {
          if (error instanceof ReadLimit) {
            if (!conflicts.length) throw error
            groupLimited = true
            break
          }
          item = {
            ...base,
            state: 'unavailable',
            claimIds: [],
            comparison: null,
            humanConclusions: [],
            reasonCodes: ['CONFLICT_REVIEW_UNAVAILABLE']
          }
        }
        if (!fits(conflicts, item, LIMITS.conflictPageBytes)) {
          if (!conflicts.length) throw new ReadLimit()
          groupLimited = true
          break
        }
        conflicts.push(item)
      }
      const answerDigest = hash([stamp, 'answer', pageSize]),
        answerWindow = healthPageStart(db, answerDigest, input.answerCursor, 'answer'),
        start = answerWindow.offset,
        end = endOfWindow(current.text, start, LIMITS.answerWindowUnits)
      if (
        start > current.text.length ||
        (start > 0 && /[\uDC00-\uDFFF]/.test(current.text[start]) && /[\uD800-\uDBFF]/.test(current.text[start - 1]))
      )
        throw new Error('STALE_INPUT')
      let nextStart = Math.max(start + 1, end - LIMITS.answerWindowOverlap)
      if (
        nextStart < current.text.length &&
        /[\uDC00-\uDFFF]/.test(current.text[nextStart]) &&
        /[\uD800-\uDBFF]/.test(current.text[nextStart - 1])
      )
        nextStart--
      const evidenceDigest = hash([stamp, 'evidence', pageSize]),
        evidenceWindow = healthPageStart(db, evidenceDigest, input.evidenceCursor, 'evidence'),
        ledger = currentLedger,
        entries = ledger.state === 'available' ? (ledger.ledger?.entries ?? []) : [],
        options: Content['evidence'] = [],
        evidenceBudget = readBudget(),
        stride = LIMITS.evidenceTextUnits + 1
      let entryIndex = Math.floor(evidenceWindow.offset / stride),
        textOffset = evidenceWindow.offset % stride,
        evidenceLimited = false
      if (entryIndex > entries.length) throw new Error('STALE_INPUT')
      while (entryIndex < entries.length && options.length < pageSize) {
        const entry = entries[entryIndex]
        try {
          const actual = snapshot(opened, messageId, entry.citationNo, evidenceBudget)
          if (textOffset >= actual.originalText.length) {
            entryIndex++
            textOffset = 0
            continue
          }
          const textEnd = endOfWindow(actual.originalText, textOffset, LIMITS.evidenceWindowUnits),
            nextOffset = textEnd
          if (!actual.originalText.slice(textOffset, textEnd).trim()) {
            textOffset = nextOffset
            continue
          }
          const option = evidence(
            opened,
            messageId,
            [{ citationNo: entry.citationNo, quoteRange: { start: textOffset, end: textEnd } }],
            evidenceBudget
          )[0]
          if (!fits(options, option, LIMITS.evidencePageBytes)) {
            if (!options.length) throw new ReadLimit()
            evidenceLimited = true
            break
          }
          options.push(option)
          textOffset = nextOffset
          if (textOffset === actual.originalText.length) {
            entryIndex++
            textOffset = 0
          }
        } catch (error) {
          if (error instanceof ReadLimit) {
            if (!options.length) throw error
            evidenceLimited = true
            break
          }
          entryIndex++
          textOffset = 0
        }
      }
      const pages = {
          claims: finishPage(
            opened,
            claimDigest,
            claimWindow,
            input.claimsCursor,
            pageSize,
            claims.length,
            claimRows.length > claims.length,
            claimLimited,
            'claims'
          ),
          conflicts: finishPage(
            opened,
            conflictDigest,
            conflictWindow,
            input.conflictsCursor,
            pageSize,
            conflicts.length,
            groupRows.length > conflicts.length,
            groupLimited,
            'conflicts'
          ),
          evidence: pageInfo(
            input.evidenceCursor,
            pageSize,
            options.length,
            entryIndex < entries.length
              ? nextHealthCursor(db, evidenceDigest, { ...evidenceWindow, offset: entryIndex * stride + textOffset }, 'evidence')
              : null,
            evidenceLimited
          ),
          answer: pageInfo(
            input.answerCursor,
            pageSize,
            end - start,
            end < current.text.length ? nextHealthCursor(db, answerDigest, { ...answerWindow, offset: nextStart }, 'answer') : null,
            false
          )
        },
        result = ClaimReviewViewSchema.parse({
          messageId,
          state: 'available',
          answer: current.text.slice(start, end),
          answerHash: current.binding.answerHash,
          answerRange: { start, end, total: current.text.length },
          evidenceOptions: options,
          claims,
          conflicts,
          pages,
          partial: Object.values(pages).some((page) => page.nextCursor !== null),
          reasonCodes: []
        })
      if (Buffer.byteLength(JSON.stringify(result)) > LIMITS.responseBytes) throw new ReadLimit()
      return result
    })()
  }
  function history(opened: OpenedRepresentationVault, actor: string, raw: unknown): ClaimReviewHistoryPage {
    const input = ClaimReviewHistoryInputSchema.parse(raw),
      db = opened.connection
    namespace(opened)
    return db.transaction(() => {
      const budget = readBudget(),
        current = answer(opened, input.messageId, budget),
        binding = readBinding(opened, actor, input.subject, budget)
      const matches =
        binding.messageId === input.messageId ||
        (binding.subject.kind === 'conflict' &&
          binding.claimIds.some((id) => readBinding(opened, actor, { kind: 'claim', id }, budget).messageId === input.messageId))
      if (!matches) throw new Error('RESTRICTED')
      const metadata = db
          .prepare(
            "SELECT count(*) n,coalesce(sum(data_payload_id IS NOT NULL),0) payloads,coalesce(sum(availability='available'),0) available,max(version) version FROM semantic_review_events WHERE binding_id=?"
          )
          .get(input.subject.id),
        digest = hash([
          opened.vaultId,
          actor,
          current.binding,
          policySnapshot(opened),
          bindingHash(binding),
          metadata,
          input.pageSize,
          'history'
        ]),
        window = healthPageStart(db, digest, input.cursor, 'history'),
        rows = db
          .prepare('SELECT * FROM semantic_review_events WHERE binding_id=? ORDER BY version DESC LIMIT ? OFFSET ?')
          .all(input.subject.id, input.pageSize + 1, window.offset) as EventRow[],
        records: ClaimReviewHistoryEvent[] = []
      let limited = false
      for (const row of rows.slice(0, input.pageSize)) {
        const base = { id: row.id, version: row.version, kind: row.kind, actor: row.actor, createdAt: row.created_at }
        let record: ClaimReviewHistoryEvent
        try {
          record = { ...base, state: 'available', event: readEvent(opened, actor, binding, row, budget), reasonCodes: [] }
        } catch (error) {
          if (error instanceof ReadLimit) {
            if (!records.length) throw error
            limited = true
            break
          }
          record = { ...base, state: 'unavailable', event: null, reasonCodes: ['CLAIM_EVENT_UNAVAILABLE'] }
        }
        if (!fits(records, record, LIMITS.historyPageBytes)) {
          if (!records.length) throw new ReadLimit()
          limited = true
          break
        }
        records.push(record)
      }
      return ClaimReviewHistoryPageSchema.parse({
        messageId: input.messageId,
        subject: input.subject,
        state: 'available',
        currentVersion: version(db, input.subject.id),
        events: records,
        page: finishPage(
          opened,
          digest,
          window,
          input.cursor,
          input.pageSize,
          records.length,
          rows.length > records.length,
          limited,
          'history'
        ),
        reasonCodes: []
      })
    })()
  }
  /** Discover existing confirmed work only. The mutable receipt/status index is
   * hashed as a metadata stream; only this page's candidate bodies are read. */
  function modelJobs(opened: OpenedRepresentationVault, actor: string, raw: unknown): ClaimModelJobsPage {
    const input = ClaimModelJobsReadInputSchema.parse(raw),
      db = opened.connection
    namespace(opened)
    return db.transaction(() => {
      const budget = readBudget(),
        current = answer(opened, input.messageId, budget),
        binding = readBinding(opened, actor, { kind: 'claim', id: input.claimId }, budget)
      if (binding.messageId !== input.messageId) throw new Error('RESTRICTED')
      if (!runtime.readReexecutionJob) {
        if (input.cursor) throw new Error('STALE_INPUT')
        return ClaimModelJobsPageSchema.parse({
          messageId: input.messageId,
          claimId: input.claimId,
          state: 'unavailable',
          currentVersion: version(db, input.claimId),
          jobs: [],
          page: pageInfo(input.cursor, input.pageSize),
          reasonCodes: ['CLAIM_MODEL_JOB_OWNER_UNAVAILABLE'],
          reasonCode: 'CLAIM_MODEL_JOB_OWNER_UNAVAILABLE',
          total: { state: 'unknown', value: null, reasonCode: 'CLAIM_MODEL_JOB_OWNER_UNAVAILABLE' }
        })
      }
      const queryHash = payloadHash(reviewQuery(binding)),
        metadataHash = createHash('sha256')
      for (const row of db
        .prepare(
          `WITH candidates AS (${modelCandidates}) SELECT confirmation_id,job_id,status,updated_at,frozen_payload_id,trace_availability,trace_payload_id,query_payload_id FROM candidates ORDER BY confirmation_id`
        )
        .iterate(actor, queryHash))
        metadataHash.update(JSON.stringify(row))
      const digest = hash([
          opened.vaultId,
          actor,
          current.binding,
          bindingHash(binding),
          version(db, input.claimId),
          policySnapshot(opened),
          metadataHash.digest('hex'),
          input.pageSize,
          'model-jobs'
        ]),
        window = healthPageStart(db, digest, input.cursor, 'model-jobs'),
        rows = db
          .prepare(
            `WITH candidates AS (${modelCandidates}) SELECT * FROM candidates ORDER BY CASE status WHEN 'done' THEN 0 ELSE 1 END,confirmation_id DESC LIMIT ? OFFSET ?`
          )
          .all(actor, queryHash, input.pageSize + 1, window.offset) as ModelJobRow[],
        jobs: Extract<ClaimModelJobsPage, { state: 'available' }>['jobs'] = []
      let consumed = 0,
        limited = false
      for (const row of rows.slice(0, input.pageSize)) {
        try {
          let status: ReturnType<typeof readReexecutionJob>
          if (row.status === 'done') {
            modelSuggestion(opened, actor, binding, row.job_id, budget)
            status = budget.statuses.get(row.job_id)!
          } else {
            if (!pendingModelMatches(opened, actor, binding, row, budget)) {
              consumed++
              continue
            }
            status = readReexecutionJob(opened, actor, { jobId: row.job_id })
          }
          jobs.push({
            ...status,
            claimId: input.claimId,
            imported: !!db
              .prepare("SELECT 1 FROM semantic_review_events WHERE binding_id=? AND kind='model_suggestion' AND job_id=?")
              .get(input.claimId, row.job_id)
          })
        } catch (error) {
          if (error instanceof ReadLimit) {
            if (!consumed) throw error
            limited = true
            break
          }
        }
        consumed++
      }
      const page = pageInfo(
        input.cursor,
        input.pageSize,
        jobs.length,
        rows.length > consumed ? nextHealthCursor(db, digest, { ...window, offset: window.offset + consumed }, 'model-jobs') : null,
        limited
      )
      return ClaimModelJobsPageSchema.parse({
        messageId: input.messageId,
        claimId: input.claimId,
        state: 'available',
        currentVersion: version(db, input.claimId),
        jobs,
        page,
        reasonCodes: ['EXISTING_CONFIRMED_WORK_ONLY']
      })
    })()
  }
  function conflictAuthority(opened: OpenedRepresentationVault, actor: string, groupId: string) {
    namespace(opened)
    const binding = readBinding(opened, actor, { kind: 'conflict', id: groupId }),
      semanticVersion = version(opened.connection, groupId),
      governanceVersion = (
        opened.connection.prepare('SELECT coalesce(max(version),0) n FROM conflict_governance_events WHERE group_id=?').get(groupId) as {
          n: number
        }
      ).n
    return { binding, semanticVersion, governanceVersion, signature: bindingHash(binding), refs: graphRoots(binding.dependencies) }
  }
  function conflictEvent(opened: OpenedRepresentationVault, actor: string, row: ConflictGovernanceEventRow) {
    const current = conflictAuthority(opened, actor, row.group_id),
      scope = scopeFor(current.binding.subject)
    if (row.actor !== actor || row.availability !== 'available' || !row.data_payload_id || row.payload_scope_key !== payloadScopeKey(scope))
      throw new Error('CONFLICT_REVIEW_UNAVAILABLE')
    const bytes = boundedPayload(opened.connection, row.data_payload_id, scope, readBudget()),
      event = conflictEventSchema.parse(JSON.parse(bytes.toString()))
    if (
      event.id !== row.id ||
      event.groupId !== row.group_id ||
      event.version !== row.version ||
      event.semanticVersion !== row.semantic_version ||
      event.actor !== actor ||
      event.createdAt !== row.created_at
    )
      throw new Error('CONFLICT_REVIEW_UNAVAILABLE')
    return event
  }

  /** This version belongs to conflict adjudication, independently from support
   * verdicts. A preview additionally binds the current complete semantic version. */
  function conflictGovernance(opened: OpenedRepresentationVault, actor: string, groupId: string) {
    return opened.connection.transaction(() => {
      const current = conflictAuthority(opened, actor, groupId),
        row = opened.connection
          .prepare('SELECT * FROM conflict_governance_events WHERE group_id=? AND actor=? ORDER BY version DESC LIMIT 1')
          .get(groupId, actor) as ConflictGovernanceEventRow | undefined
      return {
        groupId,
        version: current.governanceVersion,
        semanticVersion: current.semanticVersion,
        refs: current.refs,
        comparison: current.binding.comparison,
        humanReview: row ? conflictEvent(opened, actor, row) : null
      }
    })()
  }

  return {
    answer,
    evidence,
    readBinding,
    readEvent,
    modelSuggestion,
    reviewQuery,
    version,
    conflictAuthority,
    conflictEvent,
    read,
    history,
    modelJobs,
    conflictGovernance
  }
}
export type ClaimReadOwner = ReturnType<typeof createClaimReadOwner>

export class ClaimReadEngine {
  private readonly reads: ClaimReadOwner
  constructor(
    private readonly opened: OpenedRepresentationVault,
    private readonly actor: string,
    runtime: ClaimReadRuntime
  ) {
    runtime.assertNamespace(opened.connection, opened.vaultId)
    z.string().trim().min(1).max(128).parse(actor)
    this.reads = createClaimReadOwner(runtime)
  }
  read(raw: unknown) {
    return this.reads.read(this.opened, this.actor, raw)
  }
  history(raw: unknown) {
    return this.reads.history(this.opened, this.actor, raw)
  }
  modelJobs(raw: unknown) {
    return this.reads.modelJobs(this.opened, this.actor, raw)
  }
  conflictGovernance(groupId: string) {
    return this.reads.conflictGovernance(this.opened, this.actor, groupId)
  }
}
