import type Database from 'better-sqlite3'
import { z } from 'zod'
import { SourceRefSchema, RetentionGrantSchema, Sha256Schema } from '@shared/ragCore'
import { TraceRetentionPolicySchema } from '@shared/knowledgeTraceRetention'
import { payloadScopeKey } from '../../db/derivedPayloads'
import type { KnowledgeAccess, KnowledgeContextOwner } from './accessPolicyTypes'

const count = z.number().int().nonnegative().safe()
const id = z.string().min(1).max(128)
const traceRetentionFields = {
  vaultId: id,
  lifecycle: id,
  mode: z.enum(['persistent', 'memory_only']),
  manifestId: id.nullable(),
  createdAt: count,
  expiresAt: count,
  roots: z.array(z.strictObject({ rootRef: SourceRefSchema, grant: RetentionGrantSchema })).max(20000)
}
export const TraceRetentionSchema = z.discriminatedUnion('schemaVersion', [
  z.strictObject({ ...traceRetentionFields, schemaVersion: z.literal('knowledge-trace-retention-v1'), conversationId: id, messageId: id }),
  z.strictObject({
    ...traceRetentionFields,
    schemaVersion: z.literal('knowledge-work-retention-v1'),
    conversationId: id.nullable(),
    messageId: z.null(),
    jobId: id,
    actor: id,
    parentRunId: id.nullable()
  }),
  z.strictObject({
    ...traceRetentionFields,
    schemaVersion: z.literal('knowledge-evaluation-retention-v1'),
    conversationId: z.null(),
    messageId: z.null(),
    jobId: id,
    actor: id,
    evalPlanId: id,
    evalRunId: id,
    matrixCellId: id,
    executionAttemptId: id,
    controlHash: z.string().regex(/^[a-f0-9]{64}$/),
    queryHash: z.string().regex(/^[a-f0-9]{64}$/)
  })
])
export type TraceRetention = z.infer<typeof TraceRetentionSchema>
export const DEFAULT_TRACE_RETENTION = Object.freeze({ enabled: true, maxAgeDays: 30, maxRecords: 5000, maxBytes: 256 * 1024 * 1024 })
export const EvaluationScoringRetentionSchema = z.strictObject({
  schemaVersion: z.literal('evaluation-scoring-retention-v1'),
  vaultId: id,
  actor: id,
  jobId: id,
  planId: id,
  planHash: Sha256Schema,
  ownerRunId: id,
  executionRunId: id,
  matrixCellId: id,
  executionAttemptId: id,
  scoringAttemptId: id,
  messageId: id.nullable(),
  answerHash: Sha256Schema.nullable(),
  datasetVersionId: id,
  datasetHash: Sha256Schema,
  caseId: id,
  caseMetadataHash: Sha256Schema,
  sourceBindingsHash: Sha256Schema,
  traceRefs: z.array(id).min(1),
  createdAt: count,
  expiresAt: count,
  roots: z.array(z.strictObject({ rootRef: SourceRefSchema, grant: RetentionGrantSchema })).max(20000),
  originals: z
    .array(
      z.strictObject({
        root: SourceRefSchema,
        sourceEpoch: count,
        snapshotHash: Sha256Schema,
        inputHash: Sha256Schema,
        assetIdentity: z.string().nullable()
      })
    )
    .max(20000)
})
export const TRACE_RETENTION_SETTINGS_KEY = 'knowledgeHealth.traceRetention.v1'
export function traceExpired(retention: TraceRetention, policy: { maxAgeDays: number }, now = Date.now()): boolean {
  return now >= Math.min(retention.expiresAt, retention.createdAt + policy.maxAgeDays * 86400000)
}
export function readRetentionPolicy(connection: Database.Database) {
  const row = connection.prepare('SELECT value FROM settings WHERE key=?').get(TRACE_RETENTION_SETTINGS_KEY) as
    { value: string } | undefined
  if (!row) return DEFAULT_TRACE_RETENTION
  try {
    return TraceRetentionPolicySchema.parse(JSON.parse(row.value))
  } catch {
    // Unreadable consent is not permission to keep collecting.
    return { ...DEFAULT_TRACE_RETENTION, enabled: false }
  }
}
export const tracePayloadScope = (runId: string, retention: Pick<TraceRetention, 'lifecycle'>) => ({
  ownerType: 'run' as const,
  ownerId: runId,
  lifecycle: retention.lifecycle
})
export interface TraceRetentionReadRuntime {
  access: KnowledgeAccess
  contextOwner(id: string): KnowledgeContextOwner | null
  conversation(id: string): { id: string; incognito: boolean } | undefined
  message(id: string): { role: string; conversationId: string } | undefined
  privateHistory(id: string): boolean
  assertEvaluationTraceOwner(retention: Extract<TraceRetention, { schemaVersion: 'knowledge-evaluation-retention-v1' }>): void
}

export function persistentChatOwnerIn(
  connection: Database.Database,
  conversationId: string,
  messageId: string,
  runtime: Pick<TraceRetentionReadRuntime, 'contextOwner' | 'privateHistory'>
): boolean {
  const owner = runtime.contextOwner(conversationId)
  return (
    !!owner &&
    !owner.incognito &&
    !runtime.privateHistory(conversationId) &&
    !!connection
      .prepare(
        `SELECT 1 FROM messages m JOIN conversations c ON c.id=m.conversation_id
      WHERE m.id=? AND m.role='assistant' AND c.id=? AND c.incognito=0 AND c.deleted_at IS NULL`
      )
      .get(messageId, conversationId)
  )
}

export function assertWorkTraceOwner(
  connection: Database.Database,
  vaultId: string,
  retention: Extract<TraceRetention, { schemaVersion: 'knowledge-work-retention-v1' }>
): void {
  const row = connection
    .prepare(
      `SELECT j.payload,c.actor,c.preview_id FROM jobs j JOIN knowledge_work_confirmations c ON c.job_id=j.id
    JOIN change_previews p ON p.id=c.preview_id WHERE j.id=? AND j.kind='knowledge.reexecute' AND p.action='reexecute'
    AND p.content_hash=c.request_hash AND p.consumed_at IS NOT NULL`
    )
    .get(retention.jobId) as { payload: string; actor: string; preview_id: string } | undefined
  if (!row || row.actor !== retention.actor) throw new Error('TRACE_OWNER_ENDED')
  let payload: { actor?: string; vaultId?: string; previewId?: string }
  try {
    payload = JSON.parse(row.payload)
  } catch {
    throw new Error('TRACE_OWNER_ENDED')
  }
  if (payload.actor !== retention.actor || payload.vaultId !== vaultId || payload.previewId !== row.preview_id)
    throw new Error('TRACE_OWNER_ENDED')
}

export function assertTraceReadAuthorityIn(
  connection: Database.Database,
  vaultId: string,
  retention: TraceRetention,
  runtime: TraceRetentionReadRuntime,
  memory = false,
  ancestors = new Set<string>()
): void {
  const access = runtime.access
  access.policyStamp()
  if (retention.vaultId !== vaultId || (!memory && retention.mode !== 'persistent')) throw new Error('TRACE_RESTRICTED')
  if (retention.schemaVersion === 'knowledge-evaluation-retention-v1') {
    runtime.assertEvaluationTraceOwner(retention)
  } else if (retention.schemaVersion === 'knowledge-work-retention-v1') {
    assertWorkTraceOwner(connection, vaultId, retention)
    if (retention.conversationId) {
      const conversation = runtime.conversation(retention.conversationId)
      if (
        !conversation ||
        !runtime.contextOwner(retention.conversationId) ||
        (!memory && (conversation.incognito || runtime.privateHistory(conversation.id)))
      )
        throw new Error('TRACE_OWNER_ENDED')
    }
    if (retention.parentRunId) {
      if (ancestors.has(retention.parentRunId) || ancestors.size >= 64) throw new Error('TRACE_BINDING_INVALID')
      ancestors.add(retention.parentRunId)
      const parent = connection.prepare('SELECT * FROM rag_runs WHERE id=?').get(retention.parentRunId) as RetainedTraceRow | undefined
      if (!parent || parent.availability !== 'available' || !parent.query_payload_id || !parent.trace_payload_id)
        throw new Error('TRACE_OWNER_ENDED')
      const descriptor = boundTraceDescriptor(parent)
      if (!tracePinned(connection, parent.id) && traceExpired(descriptor, readRetentionPolicy(connection)))
        throw new Error('TRACE_OWNER_ENDED')
      assertTraceReadAuthorityIn(connection, vaultId, descriptor, runtime, false, ancestors)
    }
  } else {
    const conversation = runtime.conversation(retention.conversationId),
      message = runtime.message(retention.messageId)
    if (
      !conversation ||
      !runtime.contextOwner(retention.conversationId) ||
      !message ||
      message.role !== 'assistant' ||
      message.conversationId !== retention.conversationId ||
      (!memory && !persistentChatOwnerIn(connection, retention.conversationId, retention.messageId, runtime))
    )
      throw new Error('TRACE_OWNER_ENDED')
  }
  for (const item of retention.roots) {
    const current = access.authorize({
      rootRef: item.rootRef,
      conversationId: retention.conversationId,
      purpose: memory ? 'semantic_judgment' : 'persistence',
      sink: { type: 'local' }
    })
    if (
      current.decision !== 'allowed' ||
      current.retention.class !== item.grant.class ||
      current.retention.grantRef !== item.grant.grantRef ||
      current.retention.bodyStorage !== item.grant.bodyStorage ||
      current.retention.expiresAt !== item.grant.expiresAt
    )
      throw new Error('TRACE_ROOT_RESTRICTED')
  }
}

export interface RetainedTraceRow {
  id: string
  conversation_id: string | null
  message_id: string | null
  parent_run_id: string | null
  intent: string
  manifest_id: string | null
  retention: string
  payload_scope_key: string | null
  availability: string
  created_at: number
  query_payload_id: string | null
  original_query_hash: string
  trace_payload_id: string | null
  trace_hash: string | null
  status: string
  config_hash: string
  scope_hash: string
  pinned: number
}
export function boundTraceDescriptor(row: RetainedTraceRow): TraceRetention {
  const retention = TraceRetentionSchema.parse(JSON.parse(row.retention))
  if (
    retention.conversationId !== row.conversation_id ||
    retention.messageId !== row.message_id ||
    retention.manifestId !== row.manifest_id ||
    (retention.schemaVersion === 'knowledge-work-retention-v1' &&
      (retention.parentRunId !== row.parent_run_id || row.intent !== 'reexecute')) ||
    (retention.schemaVersion === 'knowledge-evaluation-retention-v1' &&
      (row.intent !== 'evaluation' ||
        row.parent_run_id !== null ||
        row.config_hash !== retention.controlHash ||
        row.original_query_hash !== retention.queryHash)) ||
    payloadScopeKey(tracePayloadScope(row.id, retention)) !== row.payload_scope_key
  )
    throw new Error('TRACE_BINDING_INVALID')
  return retention
}
export function tracePinned(connection: Database.Database, runId: string): boolean {
  return !!connection
    .prepare(
      `SELECT 1 FROM rag_runs r WHERE r.id=? AND (r.pinned=1 OR EXISTS
      (SELECT 1 FROM index_pins p WHERE p.manifest_id=r.manifest_id
      AND p.owner_type='history' AND p.owner_id=?))`
    )
    .get(runId, 'trace-user:' + runId)
}
export function retainedTraceDescriptorIn(
  connection: Database.Database,
  vaultId: string,
  row: RetainedTraceRow,
  runtime: TraceRetentionReadRuntime
): TraceRetention {
  const retention = boundTraceDescriptor(row)
  assertTraceReadAuthorityIn(connection, vaultId, retention, runtime)
  return retention
}
