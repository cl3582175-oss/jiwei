import { chatStorage } from '../ai/chatStorage'
import { historyEvidenceDependenciesReadable } from '../ai/evidenceDependencies'
import { createKnowledgeAccess, readKnowledgeContextOwner } from './access'
import { readRetainedCitation } from './evidenceStore'
import { readRetainedCitationLedger } from './citationLedgerReadModel'
import { readAnswerFeedback } from './feedback'
import { readChatTrace } from './traces'
import { authorizeHistoricalWebLocally } from './webEvidenceAccess'
import { assertRegisteredKnowledgeConnection } from './vault'
import { createAnswerEvidenceReader } from './answerEvidenceRead'

export const readAnswerEvidence = createAnswerEvidenceReader({
  assertNamespace: (connection, vaultId) => {
    assertRegisteredKnowledgeConnection(connection, vaultId)
  },
  message: (connection, id) => chatStorage(connection).message(id),
  contextOwner: readKnowledgeContextOwner,
  historyDependenciesReadable: historyEvidenceDependenciesReadable,
  createAccess: createKnowledgeAccess,
  readCitation: readRetainedCitation,
  readLedger: readRetainedCitationLedger,
  readFeedback: readAnswerFeedback,
  readTrace: readChatTrace,
  authorizeHistoricalWeb: authorizeHistoricalWebLocally
})
