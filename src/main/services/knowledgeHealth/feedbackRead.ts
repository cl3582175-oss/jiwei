import type Database from 'better-sqlite3'
import { z } from 'zod'
import { FEEDBACK_TYPES, type AnswerFeedback } from '@shared/knowledgeHealth'
import { healthInputs } from '@shared/knowledgeHealthSchemas'
import { DomainIdSchema, EvidenceRefSchema, LegacyIdSchema, Sha256Schema, type SourceRef } from '@shared/ragCore'
import { readDerivedPayload, type PayloadScope } from '../../db/derivedPayloads'
import type { ConversationRow, MessageRow } from '../ai/chatStorage'
import { graphEvidenceRoots } from '../ai/evidenceDependencyRead'
import type { createMessageEvidenceDependencyReader } from '../ai/messageEvidenceDependencyRead'
import type { KnowledgeAccess } from './accessPolicyTypes'

type DependencyReads = ReturnType<typeof createMessageEvidenceDependencyReader>
export interface FeedbackReadRuntime {
  message(connection: Database.Database, messageId: string): MessageRow | undefined
  conversation(connection: Database.Database, conversationId: string): Pick<ConversationRow, 'incognito'> | undefined
  contextOwner(connection: Database.Database, conversationId: string): unknown
  privateHistory(conversationId: string, connection: Database.Database): boolean
  createAccess(connection: Database.Database, vaultId: string): KnowledgeAccess
  messageDependencies: DependencyReads['messageEvidenceDependencies']
  historyDependenciesReadable: DependencyReads['historyEvidenceDependenciesReadable']
  /** Main alone can observe its nonpersistent in-process reports. An absent
   * port does not establish that an isolated reader's memory total is zero. */
  readMemory?(connection: Database.Database, vaultId: string, messageId: string): AnswerFeedback[]
}

export const refList = z.array(healthInputs.submitFeedback.shape.evidenceRefs.unwrap().element).max(50)
export const citationOwner = z.object({
  parentType: z.enum(['note', 'source']),
  parentId: LegacyIdSchema,
  binding: z.object({ state: z.literal('sent'), evidenceRef: EvidenceRefSchema })
})
const webCitationOwner = z.object({
  parentType: z.literal('web'),
  url: z.url().max(4096),
  binding: z.object({
    state: z.literal('sent'),
    evidenceRef: EvidenceRefSchema,
    originalTextHash: Sha256Schema,
    attempts: z.array(z.object({ attemptId: DomainIdSchema, contextPlanId: DomainIdSchema, step: z.number().int().nonnegative() })).min(1)
  })
})
export type FeedbackRow = {
  id: string
  message_id: string
  run_id: string | null
  type: string
  note_payload_id: string | null
  evidence_refs: string
  request_hash: string | null
  issue_id: string | null
  availability: string
  created_at: number
}
export const feedbackScope = (id: string): PayloadScope => ({
  ownerType: 'artifact',
  ownerId: `answer_feedback:${id}`,
  lifecycle: 'answer-feedback-v1'
})

/** Shared authorization and read projection. The supplied registered owners
 * retain all namespace, message, privacy and reference checks; no write, queue
 * or memory-registry owner is imported by this module. */
export function createFeedbackReadOwner(runtime: FeedbackReadRuntime) {
  function referenceAuthority(
    connection: Database.Database,
    vaultId: string,
    message: MessageRow,
    ids: readonly string[],
    access: KnowledgeAccess = runtime.createAccess(connection, vaultId)
  ) {
    if (!runtime.contextOwner(connection, message.conversationId)) throw new Error('RESTRICTED')
    const conversation = runtime.conversation(connection, message.conversationId)
    if (!conversation) throw new Error('RESTRICTED')
    const roots = new Map<string, SourceRef>()
    let persistent = !conversation.incognito && !runtime.privateHistory(message.conversationId, connection)
    const authorize = (root: SourceRef) => {
      if (root.vaultId !== vaultId) throw new Error('RESTRICTED')
      const request = { rootRef: root, conversationId: message.conversationId, sink: { type: 'local' as const } }
      if (access.authorize({ ...request, purpose: 'semantic_judgment' }).decision !== 'allowed') throw new Error('RESTRICTED')
      if (access.authorize({ ...request, purpose: 'persistence' }).decision !== 'allowed') persistent = false
      roots.set(JSON.stringify(root), root)
    }
    const storedRoot = (id: string) =>
      connection
        .prepare("SELECT vault_id,root_type,root_id FROM evidence_snapshots WHERE id=? AND root_type IN ('note','source')")
        .get(id) as { vault_id: string; root_type: 'note' | 'source'; root_id: string } | undefined
    for (const id of ids) {
      const row = storedRoot(id)
      if (row) {
        authorize({ vaultId: row.vault_id, entityType: row.root_type, entityId: row.root_id })
        continue
      }
      const bundle = connection
        .prepare(
          `SELECT r.root_type,r.root_id FROM evidence_bundles b
      JOIN representation_revisions r ON r.id=b.revision_id WHERE b.id=?`
        )
        .get(id) as { root_type: 'note' | 'source'; root_id: string } | undefined
      if (bundle) {
        const members = connection
          .prepare('SELECT evidence_id FROM evidence_bundle_members WHERE bundle_id=? ORDER BY ordinal')
          .all(id) as {
          evidence_id: string
        }[]
        if (!members.length) throw new Error('RESTRICTED')
        authorize({ vaultId, entityType: bundle.root_type, entityId: bundle.root_id })
        for (const member of members) {
          const root = storedRoot(member.evidence_id)
          if (!root) throw new Error('RESTRICTED')
          authorize({ vaultId: root.vault_id, entityType: root.root_type, entityId: root.root_id })
        }
        continue
      }
      // Incognito/native evidence may legitimately have no durable snapshot. The
      // actual main-owned message citation is the only fallback identity witness.
      let found = false
      try {
        const citations: unknown = JSON.parse(message.citations ?? '[]')
        if (!Array.isArray(citations)) throw new Error('RESTRICTED')
        for (const entry of citations) {
          const web = webCitationOwner.safeParse(entry)
          if (web.success) {
            const ref = web.data.binding.evidenceRef
            if (ref.type !== 'evidence' || ref.evidenceId !== id) continue
            const graph = runtime.messageDependencies(message.context, message.id, connection)
            if (
              !graph ||
              !runtime.historyDependenciesReadable(message.context, message.conversationId, connection) ||
              !graph.dependencies.some(
                (dependency) => dependency.parent.type === 'web_input' && dependency.parent.urls.includes(web.data.url)
              )
            )
              throw new Error('RESTRICTED')
            // A web reference is owned by this actual sent message, independently
            // of native-source snapshot retention. Preserve every known local
            // ancestor's persistence limits instead of treating a URL as a grant.
            for (const root of graphEvidenceRoots(graph)) {
              if (root.entityType !== 'note' && root.entityType !== 'source') throw new Error('RESTRICTED')
              authorize(root)
            }
            found = true
            continue
          }
          const parsed = citationOwner.safeParse(entry)
          if (!parsed.success) continue
          const ref = parsed.data.binding.evidenceRef
          if ((ref.type === 'evidence' ? ref.evidenceId : ref.bundleId) !== id) continue
          authorize({ vaultId, entityType: parsed.data.parentType, entityId: parsed.data.parentId })
          found = true
          persistent = false
        }
      } catch {
        throw new Error('RESTRICTED')
      }
      if (!found) throw new Error('RESTRICTED')
    }
    return { persistent, roots: [...roots.values()].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) }
  }

  function readAnswerFeedback(connection: Database.Database, vaultId: string, messageId: string): AnswerFeedback[] {
    const access = runtime.createAccess(connection, vaultId)
    access.policyStamp()
    const message = runtime.message(connection, messageId)
    if (!message || message.role !== 'assistant') return []
    return connection.transaction(() => {
      const rows = connection
        .prepare('SELECT * FROM answer_feedback WHERE message_id=? ORDER BY created_at,id')
        .all(messageId) as FeedbackRow[]
      const records: AnswerFeedback[] = rows.map((row) => {
        const type = z.enum(FEEDBACK_TYPES).safeParse(row.type),
          ids = refList.safeParse(JSON.parse(row.evidence_refs))
        let state: AnswerFeedback['state'] =
            row.availability === 'restricted' ? 'restricted' : row.availability === 'available' ? 'available' : 'unavailable',
          note: string | null = null
        if (!type.success || !ids.success || !row.request_hash) state = 'unavailable'
        if (state === 'available') {
          try {
            if (!referenceAuthority(connection, vaultId, message, ids.data!, access).persistent) throw new Error('RESTRICTED')
            if (row.note_payload_id) {
              const bytes = readDerivedPayload(connection, row.note_payload_id, feedbackScope(row.id))
              if (!bytes) state = 'unavailable'
              else
                note = z
                  .string()
                  .max(8000)
                  .parse(JSON.parse(bytes.toString('utf8')))
            }
          } catch {
            state = 'restricted'
            note = null
          }
        }
        return {
          feedbackId: row.id,
          issueId: row.issue_id,
          runRef: row.run_id,
          type: type.success ? type.data : 'other',
          note,
          evidenceRefs: state === 'available' && ids.success ? ids.data : [],
          createdAt: row.created_at,
          state,
          persistence: 'local'
        }
      })
      for (const record of runtime.readMemory?.(connection, vaultId, messageId) ?? []) {
        try {
          referenceAuthority(connection, vaultId, message, record.evidenceRefs, access)
          records.push(structuredClone(record))
        } catch {
          /* An expired local grant never authorizes returning a remembered note. */
        }
      }
      return records.sort((a, b) => a.createdAt - b.createdAt || a.feedbackId.localeCompare(b.feedbackId))
    })()
  }

  return { authorizeReferences: referenceAuthority, readAnswerFeedback }
}
