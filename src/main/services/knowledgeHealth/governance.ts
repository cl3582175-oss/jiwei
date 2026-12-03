import type Database from 'better-sqlite3'
import { assertRegisteredKnowledgeConnection } from './vault'
import { createKnowledgeAccess, readKnowledgeContextOwner } from './access'
import { ChatTraceReader } from './traceReadModel'
import { chatStorage } from '../ai/chatStorage'
import { hasPrivateAttachmentHistory } from '../attachmentsAccess'
import { readRetainedCitation } from './evidenceStore'
import { healthPageStart, nextHealthCursor } from './healthPages'
import { GovernanceReadEngine } from './governanceReadEngine'

/** Main keeps the actual live chat, citation and trace owners. The read engine
 * is shared with registered readonly owners without importing these effects. */
export class GovernanceReader extends GovernanceReadEngine {
  constructor(connection: Database.Database, vaultId: string, actor: string) {
    super(connection, vaultId, actor, {
      assertNamespace: (...args) => assertRegisteredKnowledgeConnection(...args),
      createAccess: (...args) => createKnowledgeAccess(...args),
      readTrace: (db, id, input) => new ChatTraceReader(db, id).detail(input),
      readMessage: (db, id) => chatStorage(db).message(id),
      conversationIncognito: (db, id) => chatStorage(db).conversation(id)?.incognito,
      contextOwner: (...args) => readKnowledgeContextOwner(...args),
      privateHistory: (...args) => hasPrivateAttachmentHistory(...args),
      readRetainedCitation: (...args) => readRetainedCitation(...args),
      pageStart: (...args) => healthPageStart(...args),
      nextPage: (...args) => nextHealthCursor(...args)
    })
  }
}
