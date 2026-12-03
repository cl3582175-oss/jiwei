import type Database from 'better-sqlite3'
import { chatStorage } from '../ai/chatStorage'
import { hasPrivateAttachmentHistory } from '../attachmentsAccess'
import { readCurrentUserId } from '../device'
import { createKnowledgeAccess } from './access'
import { retainedTraceDescriptor, traceRetentionPolicy } from './retention'
import { readChatTrace } from './traces'
import { TraceReadEngine } from './traceReadEngine'

/** Main retains the original memory/live content and policy owners. */
export class ChatTraceReader extends TraceReadEngine {
  constructor(connection: Database.Database, vaultId: string) {
    super(connection, vaultId, {
      createAccess: () => createKnowledgeAccess(connection, vaultId),
      readActor: () => readCurrentUserId(),
      conversation: (id) => chatStorage(connection).conversation(id),
      message: (id) => chatStorage(connection).message(id),
      privateHistory: (id) => hasPrivateAttachmentHistory(id, connection),
      readTrace: (id) => readChatTrace(connection, vaultId, id),
      descriptor: (row) => retainedTraceDescriptor(connection, vaultId, row),
      retentionPolicy: () => traceRetentionPolicy(connection, vaultId)
    })
  }
}
