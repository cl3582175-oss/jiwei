import { knowledgeConnectionIdentity, openKnowledgeConnection } from '../main/db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../main/db/derivedPayloads'
import {
  queryLexicalCandidates,
  readLexicalInputRelation,
  type LexicalCandidateQuery,
  type LexicalCandidateRow,
  type LexicalInputRelation
} from '../main/services/ai/lexicalQuery'

export interface LexicalSearchRequest {
  file: ReturnType<typeof knowledgeConnectionIdentity>
  requestId: string
  policyEpoch: number
  /** Unique to the Main connection and its observed committed data version. */
  snapshotId: string
  queries: [LexicalCandidateQuery, ...LexicalCandidateQuery[]]
}

const MAX_RETAINED_SCOPES = 4
const MAX_RETAINED_INPUT_BYTES = 16 * 1024 * 1024
const inputRelations = new Map<string, LexicalInputRelation>()

/** Main admits every scope and revalidates its pin and database after this
 * read. Cache the checked input relation, never a query's ranks or authority. */
export async function runLexicalSearch(request: LexicalSearchRequest, signal: AbortSignal): Promise<LexicalCandidateRow[][]> {
  signal.throwIfAborted()
  const db = openKnowledgeConnection(request.file.path, { readonly: true })
  try {
    const actual = knowledgeConnectionIdentity(db)
    if (actual.path !== request.file.path || actual.dev !== request.file.dev || actual.ino !== request.file.ino)
      throw new Error('LEXICAL_VAULT_CHANGED')
    registerPayloadFunctions(db)
    db.pragma('query_only=ON')
    const { manifestId } = request.queries[0]
    const used = new Map<string, LexicalInputRelation>()
    const rows = db.transaction(() => {
      if (
        !request.snapshotId ||
        request.queries.some((query) => query.manifestId !== manifestId) ||
        !db
          .prepare("SELECT 1 FROM index_pins WHERE manifest_id=? AND owner_type='reader' AND owner_id=?")
          .get(manifestId, request.requestId) ||
        !db.prepare('SELECT 1 FROM access_policy_revision WHERE singleton=1 AND epoch=?').get(request.policyEpoch)
      )
        throw new Error('LEXICAL_READER_CHANGED')
      return request.queries.map((query) => {
        const key = payloadHash(
          JSON.stringify([
            actual.path,
            String(actual.dev),
            String(actual.ino),
            request.snapshotId,
            request.policyEpoch,
            query.manifestId,
            query.serializationVersion
          ]) +
            '\n' +
            query.scopesJson
        )
        const inputs = used.get(key) ?? inputRelations.get(key) ?? readLexicalInputRelation(db, query)
        if (inputs && inputs.rows.byteLength <= MAX_RETAINED_INPUT_BYTES) used.set(key, inputs)
        return queryLexicalCandidates(db, query, inputs ?? undefined)
      })
    })()
    signal.throwIfAborted()
    knowledgeConnectionIdentity(db)
    for (const [key, relation] of used) {
      inputRelations.delete(key)
      inputRelations.set(key, relation)
      if (inputRelations.size > MAX_RETAINED_SCOPES) inputRelations.delete(inputRelations.keys().next().value!)
    }
    return rows
  } finally {
    db.close()
  }
}
