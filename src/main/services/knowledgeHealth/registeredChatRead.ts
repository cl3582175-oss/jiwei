import type Database from 'better-sqlite3'
import {
  readStoredConversation,
  readStoredMessageContexts,
  readStoredPublicMessage,
  readStoredPublicMessageMetadata
} from '../ai/chatStoredRead'
import { contextFieldIds } from '../ai/chatMetadata'
import { hasPrivateAttachmentHistoryIn, suppressesAttachmentMemory } from '../attachmentHistoryRead'
import { readConversationProjectSourceRows, readConversationNoteIds } from '../projectSourceRead'
import { readKnowledgeContextOwnerIn } from './contextOwnerRead'
import { privateQueryContextIn } from './queryContextPrivacy'
import { privateAttachmentsOf } from '../notePrivacyRead'
import type { SourceEvidenceNamespaceCheck } from '../sourceEvidenceRead'
import { hasEvaluationChatOwner } from './evaluationChatOwnershipRead'

/** Observation of ordinary retained disk owners only. Main's memory-only,
 * incognito and private source grants cannot be reconstructed in this process. */
export function createRegisteredChatRead(connection: Database.Database, assert: () => void, assertNamespace: SourceEvidenceNamespaceCheck) {
  const contextIds = (id: string, field: 'attachmentSourceIds' | 'projectPrivateSourceIds' | 'attachmentNotes') => {
    assert()
    return contextFieldIds(readStoredMessageContexts(connection, id), field)
  }
  const privateHistory = (id: string) => {
    assert()
    return hasPrivateAttachmentHistoryIn(connection, id, {
      inheritedRestriction: () => suppressesAttachmentMemory(readStoredConversation(connection, id)?.meta ?? null),
      projectSources: () => readConversationProjectSourceRows(connection, id),
      messageContextIds: (field) => contextIds(id, field)
    })
  }
  const contextOwner = (id: string | null) => {
    assert()
    if (id && hasEvaluationChatOwner(connection, id)) return null
    const owner = readKnowledgeContextOwnerIn(connection, id, (context) => readStoredConversation(connection, context))
    if (
      !owner ||
      owner.incognito ||
      (id &&
        privateQueryContextIn(connection, id, {
          hasPrivateAttachmentHistory: (context) => privateHistory(context),
          conversationNoteIds: (context) => readConversationNoteIds(connection, context, readStoredConversation(connection, context)),
          messageContextIds: (context, field) => contextIds(context, field),
          privateAttachmentsOf: (noteId) => privateAttachmentsOf(noteId, connection, assertNamespace)
        }))
    )
      return null
    return owner
  }
  const conversation = (id: string) => {
    assert()
    if (!contextOwner(id)) return undefined
    return readStoredConversation(connection, id)
  }
  const readableMessage = (id: string) => {
    assert()
    const owner = connection.prepare('SELECT conversation_id FROM messages WHERE id=?').get(id) as { conversation_id: string } | undefined
    return !!owner && !!conversation(owner.conversation_id)
  }
  return Object.freeze({
    contextOwner,
    conversation,
    privateHistory,
    contextIds,
    noteIds: (id: string) => {
      assert()
      return readConversationNoteIds(connection, id, conversation(id))
    },
    projectSources: (id: string) => {
      assert()
      return conversation(id) ? readConversationProjectSourceRows(connection, id) : []
    },
    message: (id: string) => {
      assert()
      if (!readableMessage(id)) return undefined
      return readStoredPublicMessage(connection, id, (contextId) => !!conversation(contextId))
    },
    messageMetadata: (id: string) => {
      assert()
      if (!readableMessage(id)) return undefined
      return readStoredPublicMessageMetadata(connection, id, (contextId) => !!conversation(contextId))
    }
  })
}
