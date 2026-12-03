import type Database from 'better-sqlite3'
import { chatStorage } from '../ai/chatStorage'
import { createKnowledgeAccess } from './access'
import { authorizedWebEvidenceScope } from './webEvidenceAccess'
import { createRetainedCitationLedgerReader } from './citationLedgerRead'

const readLedger = createRetainedCitationLedgerReader({
  message: (connection, id) => chatStorage(connection).message(id),
  createKnowledgeAccess,
  authorizedWebEvidenceScope
})

/** Main's existing owners use the same immutable ledger and current-access
 * checks as an attested read-only consumer. No alternate ledger is rebuilt. */
export function readRetainedCitationLedger(connection: Database.Database, messageId: string) {
  return readLedger(connection, messageId)
}
