import type Database from 'better-sqlite3'
import { v7 as uuidv7 } from 'uuid'
import { type AnswerFeedback, type FeedbackResult } from '@shared/knowledgeHealth'
import { healthInputs, type HealthInput } from '@shared/knowledgeHealthSchemas'
import { SourceRefSchema } from '@shared/ragCore'
import { onDatabaseClosing } from '../../db'
import { payloadHash, payloadScopeKey, putDerivedPayload } from '../../db/derivedPayloads'
import { purgeDerivedScope } from '../../db/vectorIndexes'
import { onMainEvent } from '../../events'
import { hasPrivateAttachmentHistory } from '../attachmentsAccess'
import { chatStorage, type MessageRow } from '../ai/chatStorage'
import { createKnowledgeAccess, readKnowledgeContextOwner } from './access'
import { assertRegisteredKnowledgeConnection } from './vault'
import { graphEvidenceRoots, historyEvidenceDependenciesReadable, messageEvidenceDependencies } from '../ai/evidenceDependencies'
import { captureOriginal, originalRetentionBinding } from './sourceInput'
import { createFeedbackReadOwner, refList, citationOwner, feedbackScope, type FeedbackRow } from './feedbackRead'

type MemoryFeedback = { messageId: string; requestHash: string; record: AnswerFeedback }
const memory = new WeakMap<Database.Database, Map<string, MemoryFeedback>>()
const receipt = (record: AnswerFeedback): FeedbackResult => ({
  feedbackId: record.feedbackId,
  issueId: record.issueId,
  runRef: record.runRef
})

function answerOwner(connection: Database.Database, messageId: string, settled = true): MessageRow {
  const message = chatStorage(connection).message(messageId)
  if (!message || message.role !== 'assistant') throw new Error('NOT_FOUND')
  if (settled && message.status === 'streaming') throw new Error('STALE_INPUT')
  return message
}

/** IDs alone grant nothing. Inspect only source identity; never load or copy a
 * source/answer body when registering a user-authored diagnostic. A correction
 * may point to an authorized omitted range from another recorded answer. */
const feedbackReadOwner = createFeedbackReadOwner({
  message: (connection, id) => chatStorage(connection).message(id),
  conversation: (connection, id) => chatStorage(connection).requireConversation(id),
  contextOwner: readKnowledgeContextOwner,
  privateHistory: hasPrivateAttachmentHistory,
  createAccess: createKnowledgeAccess,
  messageDependencies: messageEvidenceDependencies,
  historyDependenciesReadable: historyEvidenceDependenciesReadable,
  readMemory: (connection, _vaultId, messageId) =>
    [...(memory.get(connection)?.values() ?? [])].filter((entry) => entry.messageId === messageId).map((entry) => entry.record)
})
const referenceAuthority = feedbackReadOwner.authorizeReferences

export { answerOwner as feedbackMessageOwner, referenceAuthority as authorizeFeedbackReferences }

/** A manual note keeps the real answer and reference authorization, without
 * registering feedback or converting a memory-only grant into persistence. */
export async function captureManualFeedbackOwner(
  connection: Database.Database,
  vaultId: string,
  messageId: string,
  refs: readonly string[]
) {
  const ids = [...new Set(refList.parse(refs))].sort(),
    message = answerOwner(connection, messageId),
    initial = referenceAuthority(connection, vaultId, message, ids)
  if (!initial.persistent) throw new Error('RESTRICTED')
  const graph = messageEvidenceDependencies(message.context, message.id, connection),
    roots = [
      ...new Map(
        [
          ...initial.roots,
          ...(graph ? graphEvidenceRoots(graph).map((root) => SourceRefSchema.parse(root)) : []),
          ...JSON.parse(message.citations ?? '[]').flatMap((value: unknown) => {
            const citation = citationOwner.safeParse(value)
            return citation.success ? [{ vaultId, entityType: citation.data.parentType, entityId: citation.data.parentId }] : []
          })
        ].map((root) => [JSON.stringify(root), root])
      ).values()
    ]
  if (roots.length > 1000) throw new Error('RESOURCE_LIMIT')
  const opened = { connection, vaultId },
    originals = [] as Awaited<ReturnType<typeof captureOriginal>>[]
  for (const root of roots) originals.push(await captureOriginal(opened, root))
  const bindings = originals.map((original) => originalRetentionBinding(opened, original.proof)),
    fingerprint = payloadHash(
      JSON.stringify({
        id: message.id,
        conversationId: message.conversationId,
        content: message.content,
        context: message.context,
        citations: message.citations,
        role: message.role,
        status: message.status
      })
    ),
    grants = roots.map((rootRef) => {
      const grant = createKnowledgeAccess(connection, vaultId).authorize({
        rootRef,
        purpose: 'persistence',
        sink: { type: 'local' },
        conversationId: message.conversationId
      })
      if (grant.decision !== 'allowed' || grant.retention.bodyStorage !== 'persistent') throw new Error('RESTRICTED')
      return { rootRef, grant: grant.retention }
    }),
    assertCurrent = () => {
      const current = answerOwner(connection, messageId),
        authority = referenceAuthority(connection, vaultId, current, ids)
      if (
        !authority.persistent ||
        payloadHash(
          JSON.stringify({
            id: current.id,
            conversationId: current.conversationId,
            content: current.content,
            context: current.context,
            citations: current.citations,
            role: current.role,
            status: current.status
          })
        ) !== fingerprint
      )
        throw new Error('STALE_INPUT')
      for (const original of originals) original.assertCurrent()
      const access = createKnowledgeAccess(connection, vaultId)
      for (const rootRef of roots)
        if (
          access.authorize({ rootRef, purpose: 'persistence', sink: { type: 'local' }, conversationId: message.conversationId })
            .decision !== 'allowed'
        )
          throw new Error('RESTRICTED')
    }
  assertCurrent()
  return {
    identity: { messageId, conversationId: message.conversationId, fingerprint, refs: ids, grants, bindings },
    roots,
    bindings,
    parentIds: [] as string[],
    assertCurrent
  }
}

export function captureManualFeedbackRecord(connection: Database.Database, vaultId: string, messageId: string, feedbackId: string) {
  const read = () => {
      const record = readAnswerFeedback(connection, vaultId, messageId).find((item) => item.feedbackId === feedbackId)
      if (!record || record.state !== 'available' || record.persistence !== 'local') throw new Error('RESTRICTED')
      return record
    },
    record = read(),
    fingerprint = payloadHash(JSON.stringify(record)),
    row = connection.prepare('SELECT note_payload_id FROM answer_feedback WHERE id=? AND message_id=?').get(feedbackId, messageId) as
      { note_payload_id: string | null } | undefined
  if (!row) throw new Error('RESTRICTED')
  const assertCurrent = () => {
    if (payloadHash(JSON.stringify(read())) !== fingerprint) throw new Error('STALE_INPUT')
  }
  assertCurrent()
  return { identity: { feedbackId, messageId, fingerprint }, parentIds: row.note_payload_id ? [row.note_payload_id] : [], assertCurrent }
}

function memoryRegistry(connection: Database.Database, vaultId: string): Map<string, MemoryFeedback> {
  const existing = memory.get(connection)
  if (existing) return existing
  const entries = new Map<string, MemoryFeedback>(),
    stops: (() => void)[] = []
  memory.set(connection, entries)
  const refresh = () => {
    for (const [id, entry] of entries) {
      try {
        referenceAuthority(connection, vaultId, answerOwner(connection, entry.messageId, false), entry.record.evidenceRefs)
      } catch {
        entries.delete(id)
      }
    }
  }
  for (const event of [
    'sources:changed',
    'notes:changed',
    'attachments:changed',
    'chatProjects:changed',
    'chat:conversations-ended',
    'settings:changed',
    'knowledge:invalidated'
  ] as const)
    stops.push(onMainEvent(event, refresh))
  stops.push(
    onDatabaseClosing((closing) => {
      if (closing !== connection) return
      entries.clear()
      memory.delete(connection)
      stops.splice(0).forEach((stop) => stop())
    })
  )
  return entries
}

export function recordAnswerFeedback(connection: Database.Database, vaultId: string, raw: HealthInput<'submitFeedback'>) {
  const input = healthInputs.submitFeedback.parse(raw),
    access = createKnowledgeAccess(connection, vaultId)
  if (input.vaultId !== vaultId) throw new Error('WRONG_VAULT')
  return connection
    .transaction(() => {
      const message = answerOwner(connection, input.messageId),
        ids = [...new Set(input.evidenceRefs ?? [])].sort(),
        note = input.note || null,
        authority = referenceAuthority(connection, vaultId, message, ids, access),
        requestHash = payloadHash(JSON.stringify({ messageId: message.id, type: input.type, note, evidenceRefs: ids }))
      const oldMemory = [...(memory.get(connection)?.values() ?? [])].find(
        (entry) => entry.messageId === message.id && entry.requestHash === requestHash
      )
      if (oldMemory) return { value: receipt(oldMemory.record), changed: false }
      const old = connection.prepare('SELECT * FROM answer_feedback WHERE message_id=? AND request_hash=?').get(message.id, requestHash) as
        FeedbackRow | undefined
      if (old) return { value: { feedbackId: old.id, issueId: old.issue_id, runRef: old.run_id }, changed: false }
      const now = Date.now(),
        feedbackId = uuidv7(),
        issueId = uuidv7(),
        run = connection
          .prepare('SELECT id FROM rag_runs WHERE message_id=? AND conversation_id=? ORDER BY created_at DESC,id DESC LIMIT 1')
          .get(message.id, message.conversationId) as { id: string } | undefined,
        value = { feedbackId, issueId, runRef: run?.id ?? null }
      if (!authority.persistent) {
        const registry = memoryRegistry(connection, vaultId),
          size = [...registry.values()].reduce((n, entry) => n + Buffer.byteLength(JSON.stringify(entry)), 0)
        if (registry.size >= 1024 || size + Buffer.byteLength(JSON.stringify({ note, ids })) > 8 * 1024 * 1024)
          throw new Error('RESOURCE_LIMIT')
        registry.set(feedbackId, {
          messageId: message.id,
          requestHash,
          record: { ...value, type: input.type, note, evidenceRefs: ids, createdAt: now, state: 'available', persistence: 'memory_only' }
        })
        return { value, changed: true }
      }
      const scope = feedbackScope(feedbackId),
        checkId = uuidv7(),
        noteId = note === null ? null : putDerivedPayload(connection, scope, Buffer.from(JSON.stringify(note)), now)
      // Message-rooted human reports never pretend a source parser/check failed.
      // No body is attached to this issue or copied into diagnostic run storage.
      connection
        .prepare(
          `INSERT INTO health_checks(id,root_type,root_id,detector_version,checked_at,result_state,created_at)
        VALUES(?,'message',?,'answer-feedback-v1',?,'human_reported',?)`
        )
        .run(checkId, message.id, now, now)
      connection
        .prepare(
          `INSERT INTO health_issues(id,check_id,root_type,root_id,category,severity,detector_origin,review_status,resolution,
        availability,created_at,updated_at,reason_code,identity_key) VALUES(?,?,'message',?,'answer_feedback','warning','human','unreviewed','open','available',?,?,?,?)`
        )
        .run(issueId, checkId, message.id, now, now, `ANSWER_FEEDBACK_${input.type.toUpperCase()}`, `answer-feedback:${feedbackId}`)
      connection
        .prepare(
          `INSERT INTO answer_feedback(id,payload_scope_key,message_id,run_id,type,note_payload_id,evidence_refs,request_hash,issue_id,availability,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,'available',?)`
        )
        .run(
          feedbackId,
          payloadScopeKey(scope),
          message.id,
          value.runRef,
          input.type,
          noteId,
          JSON.stringify(ids),
          requestHash,
          issueId,
          now
        )
      // A synchronous trigger or nested owner mutation cannot publish feedback
      // under a grant that changed while these writes were being prepared.
      if (!referenceAuthority(connection, vaultId, answerOwner(connection, message.id), ids, access).persistent)
        throw new Error('PERMISSION_CHANGED')
      return { value, changed: true }
    })
    .immediate()
}

/** Read projection for the evidence tab. Reauthorizes on the supplied connection
 * and performs no cleanup/write; a readonly connection sees the same receipts. */
export function readAnswerFeedback(connection: Database.Database, vaultId: string, messageId: string): AnswerFeedback[] {
  return feedbackReadOwner.readAnswerFeedback(connection, vaultId, messageId)
}

/** Existing lifecycle maintenance owns durable erasure. Leave immutable IDs and
 * the human report intact; no feedback ever repairs knowledge or settings. */
export function enforceFeedbackLifetime(connection: Database.Database, vaultId: string): void {
  assertRegisteredKnowledgeConnection(connection, vaultId)
  const rows = connection
    .prepare("SELECT * FROM answer_feedback WHERE request_hash IS NOT NULL AND availability='available'")
    .all() as FeedbackRow[]
  if (rows.length === 0) return
  const access = createKnowledgeAccess(connection, vaultId)
  for (const row of rows) {
    try {
      const message = answerOwner(connection, row.message_id, false),
        ids = refList.parse(JSON.parse(row.evidence_refs))
      if (!referenceAuthority(connection, vaultId, message, ids, access).persistent) throw new Error('RESTRICTED')
    } catch (error) {
      if (!(error instanceof Error) || !['NOT_FOUND', 'RESTRICTED'].includes(error.message)) throw error
      purgeDerivedScope(connection, feedbackScope(row.id))
      connection.prepare("UPDATE answer_feedback SET availability='restricted' WHERE id=?").run(row.id)
    }
  }
}
