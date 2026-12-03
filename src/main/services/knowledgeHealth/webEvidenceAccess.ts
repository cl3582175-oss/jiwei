import type Database from 'better-sqlite3'
import { AuthorizationContextSchema, DomainIdSchema, WebEvidenceBindingSchema, type WebEvidenceBinding } from '@shared/ragCore'
import { payloadScopeKey, type PayloadScope } from '../../db/derivedPayloads'
import { purgeDerivedScope } from '../../db/vectorIndexes'
import { chatStorage } from '../ai/chatStorage'
import { graphEvidenceRoots, historyEvidenceDependenciesReadable, messageEvidenceDependencies } from '../ai/evidenceDependencies'
import { hasPrivateAttachmentHistory } from '../attachmentsAccess'
import { authorizedPayloadScope, createKnowledgeAccess, readKnowledgeContextOwner } from './access'

export function webEvidencePayloadScope(evidenceId: string, messageId: string): PayloadScope {
  DomainIdSchema.parse(evidenceId)
  return { ownerType: 'artifact', ownerId: `web_evidence:${evidenceId}`, lifecycle: JSON.stringify(['web-evidence-v1', messageId]) }
}

/** Reauthorize the actual stored message's complete current input closure.
 * This is a local retention decision only: a URL/DTO cannot authorize a fetch,
 * a model send, a SourceIR revision or a native-source AuthorizationContext. */
export function authorizedWebEvidenceScope(
  connection: Database.Database,
  vaultId: string,
  messageId: string,
  evidenceId: string,
  input: WebEvidenceBinding
): PayloadScope | null {
  const binding = WebEvidenceBindingSchema.parse(input),
    access = createKnowledgeAccess(connection, vaultId),
    storage = chatStorage(connection),
    message = storage.message(messageId)
  if (!message || message.role !== 'assistant') return null
  const conversation = storage.conversation(message.conversationId)
  if (!conversation || conversation.incognito || hasPrivateAttachmentHistory(message.conversationId, connection)) return null
  if (!readKnowledgeContextOwner(connection, message.conversationId)) return null
  const graph = messageEvidenceDependencies(message.context, message.id, connection)
  if (
    !graph ||
    !historyEvidenceDependenciesReadable(message.context, message.conversationId, connection) ||
    !graph.dependencies.some(
      ({ parent }) =>
        parent.type === 'web_input' &&
        parent.vaultId === vaultId &&
        parent.view === binding.view &&
        parent.capturedInputHash === binding.capturedInputHash
    )
  )
    return null
  for (const root of graphEvidenceRoots(graph)) {
    if (
      root.vaultId !== vaultId ||
      (root.entityType !== 'note' && root.entityType !== 'source') ||
      !authorizedPayloadScope(
        access.authorize({ rootRef: root, conversationId: message.conversationId, purpose: 'persistence', sink: { type: 'local' } })
      )
    )
      return null
  }
  return webEvidencePayloadScope(evidenceId, messageId)
}

/** A fresh local inspection receipt after complete history/retention checks.
 * Its memory-only body view does not expand the underlying retention grant. */
export function authorizeHistoricalWebLocally(
  connection: Database.Database,
  vaultId: string,
  messageId: string,
  evidenceId: string,
  binding: WebEvidenceBinding
) {
  const actual = WebEvidenceBindingSchema.parse(binding),
    scope = authorizedWebEvidenceScope(connection, vaultId, messageId, evidenceId, actual)
  if (
    !scope ||
    !connection
      .prepare(
        `SELECT 1 FROM evidence_snapshots e JOIN citation_entries c ON c.evidence_id=e.id
    WHERE e.id=? AND e.vault_id=? AND e.root_type='web' AND e.web_binding=? AND e.payload_scope_key=?
    AND e.availability='available' AND e.body_payload_id IS NOT NULL AND e.auxiliary_payload_id IS NOT NULL
    AND c.scope_type='message' AND c.scope_id=? AND c.retired=0 AND c.content_hash=e.content_hash`
      )
      .get(evidenceId, vaultId, JSON.stringify(actual), payloadScopeKey(scope), messageId)
  )
    return null
  const message = chatStorage(connection).message(messageId)!,
    { epoch } = createKnowledgeAccess(connection, vaultId).policyStamp()
  return AuthorizationContextSchema.parse({
    rootRef: {
      vaultId,
      entityType: 'web',
      entityId: evidenceId,
      snapshotHash: actual.capturedInputHash,
      authorizedEntryRef: actual.requestId,
      conversationId: message.conversationId
    },
    purpose: 'semantic_judgment',
    sink: { type: 'local' },
    conversationId: message.conversationId,
    projectId: chatStorage(connection).requireConversation(message.conversationId).projectId,
    retention: { class: 'conversation', bodyStorage: 'memory_only', expiresAt: null, grantRef: messageId, policyEpoch: epoch },
    policyEpoch: epoch,
    decision: 'allowed',
    reasonCode: 'RETAINED_WEB_LOCAL_DATA',
    sourceClass: 'public_web_input'
  })
}

/** Discard bytes at the existing lifecycle boundary, independently of cache or
 * diagnostic TTL. Immutable identities remain; reauthorization cannot reattach. */
export function enforceWebEvidenceLifetime(connection: Database.Database, vaultId: string): void {
  const rows = connection
    .prepare(
      `SELECT e.id,e.web_binding,e.payload_scope_key,c.scope_id FROM evidence_snapshots e
      LEFT JOIN citation_entries c ON c.evidence_id=e.id AND c.scope_type='message'
      WHERE e.web_binding IS NOT NULL AND (e.body_payload_id IS NOT NULL OR e.auxiliary_payload_id IS NOT NULL)`
    )
    .all() as { id: string; web_binding: string; payload_scope_key: string; scope_id: string | null }[]
  for (const row of rows) {
    let retained = false
    try {
      const scope = row.scope_id && authorizedWebEvidenceScope(connection, vaultId, row.scope_id, row.id, JSON.parse(row.web_binding))
      retained = !!scope && payloadScopeKey(scope) === row.payload_scope_key
    } catch {
      /* Unknown or ended owner cannot retain a web copy. */
    }
    if (!retained) {
      const key: unknown = JSON.parse(row.payload_scope_key)
      if (!Array.isArray(key) || key[0] !== 'artifact' || key[1] !== `web_evidence:${row.id}` || typeof key[2] !== 'string')
        throw new Error('WEB_EVIDENCE_SCOPE_INVALID')
      purgeDerivedScope(connection, { ownerType: 'artifact', ownerId: `web_evidence:${row.id}`, lifecycle: key[2] })
    }
  }
}
