/** Isolated engineering records only: actual note/native revision identities,
 * recorded graph links and read-only observations, without model results. */
import { v7 as uuidv7 } from 'uuid'
import { openKnowledgeConnection } from '../../src/main/db/knowledgeConnection'
import { registerPayloadFunctions, payloadHash } from '../../src/main/db/derivedPayloads'
import { readOpenedNoteState } from '../../src/main/services/noteStoredState'
import { prepareDraftEvidence } from './knowledgeHealthDraftEvidence'

export function prepareGraphEvidence(dbPath: string, vaultId: string, centerId: string, otherIds: string[], excludedId: string) {
  const revision = prepareDraftEvidence(dbPath, vaultId, centerId),
    db = openKnowledgeConnection(dbPath)
  try {
    registerPayloadFunctions(db)
    db.transaction(() => {
      const insert = db.prepare(
        "INSERT INTO links(id,from_type,from_id,to_type,to_id,origin,relation,status,created_at,updated_at) VALUES(?,'note',?,'note',?,'manual',?,?,?,?)"
      )
      for (const [i, id] of [...otherIds, excludedId].entries())
        insert.run(uuidv7(), centerId, id, i === 0 ? 'contradicts' : 'related', i === 0 ? 'suggested' : 'confirmed', Date.now(), Date.now())
    })()
    return { revision, ...inspectGraphEvidence(dbPath, centerId) }
  } finally {
    db.close()
  }
}
export function inspectGraphEvidence(dbPath: string, centerId: string) {
  const db = openKnowledgeConnection(dbPath, { readonly: true })
  try {
    const before = db.prepare('SELECT total_changes() n').get()
    return {
      connectionReadOnly: db.readonly,
      changesBefore: before,
      originalHash: payloadHash(readOpenedNoteState(db, centerId)),
      linkHash: payloadHash(
        JSON.stringify(
          db
            .prepare(
              "SELECT id,from_type,from_id,to_type,to_id,origin,relation,status FROM links WHERE from_type='note' AND from_id=? ORDER BY id"
            )
            .all(centerId)
        )
      ),
      derivedBodyCount: (
        db
          .prepare(
            "SELECT count(*) n FROM derived_payloads WHERE json_extract(scope_key,'$[0]')='note' AND json_extract(scope_key,'$[1]')=?"
          )
          .get(centerId) as { n: number }
      ).n,
      modelAttempts: (db.prepare('SELECT count(*) n FROM model_evidence_attempts').get() as { n: number }).n,
      changesAfter: db.prepare('SELECT total_changes() n').get()
    }
  } finally {
    db.close()
  }
}

/** Produces real zero-hit retrieval observations under actual native note
 * authority. It does not insert query signals, candidate rows or model output. */
export async function prepareRetainedGapEvidence(vaultId: string, noteIds: string[]) {
  const { openDatabase, getSqlite, closeDatabase } = await import('../../src/main/db')
  const { chatStorage } = await import('../../src/main/services/ai/chatStorage')
  const { createRequestReadSession } = await import('../../src/main/services/ai/requestReadSession')
  const { retrieve } = await import('../../src/main/services/ai/retrieve')
  const { beginChatTrace, readChatTrace } = await import('../../src/main/services/knowledgeHealth/traces')
  const { deriveKnowledgeGapTraceSignals } = await import('../../src/main/services/knowledgeHealth/gaps')
  await openDatabase()
  try {
    const db = getSqlite(),
      storage = chatStorage(db),
      runs = []
    for (const [index, noteId] of noteIds.entries()) {
      const conversationId = uuidv7(),
        userMessageId = uuidv7(),
        messageId = uuidv7(),
        question = `请提供 Q8-UNMATCHED-${index}-778 的采购方式、响应时间和金额。`,
        now = Date.now(),
        root = { vaultId, entityType: 'note' as const, entityId: noteId }
      storage.insertConversation({ id: conversationId, title: 'Q8 controlled retained retrieval', createdAt: now, updatedAt: now })
      storage.insertMessage({
        id: userMessageId,
        conversationId,
        role: 'user',
        content: question,
        status: 'done',
        createdAt: now,
        updatedAt: now
      })
      storage.insertMessage({
        id: messageId,
        conversationId,
        role: 'assistant',
        content: '',
        context: JSON.stringify({ userMessageId }),
        status: 'streaming',
        createdAt: now + 1,
        updatedAt: now + 1
      })
      const stop = storage.beginOutput(messageId, new AbortController()),
        session = createRequestReadSession(
          { connection: db, vaultId },
          {
            conversationId,
            requestedHardScope: [root],
            currentSupplements: [root],
            purpose: 'semantic_judgment',
            sink: { type: 'local' },
            queryEmbeddingSink: null,
            constraints: []
          },
          { query: { text: question, ref: userMessageId } }
        ),
        trace = beginChatTrace(session, messageId, payloadHash('controlled-native-q8-retrieval-no-model'), () => [root])
      try {
        const retrieved = await retrieve(question, { type: 'items', notes: [noteId], sources: [] }, 8, {}, null, undefined, {
          readSession: session,
          traceSink: { emit: (event) => trace.retrieval(event) }
        })
        if (retrieved.hits.length !== 0) throw new Error('ENGINEERING_QUERY_DID_NOT_PRODUCE_AN_ACTUAL_EMPTY_RESULT')
        const receipt = trace.finish('stopped')
        storage.updateMessage(messageId, { status: 'stopped', context: JSON.stringify({ userMessageId, knowledgeTrace: receipt }) })
        const record = readChatTrace(db, vaultId, receipt.runId),
          observations = deriveKnowledgeGapTraceSignals(record)
        if (record.state !== 'available' || observations.state !== 'observed' || !observations.signals.length)
          throw new Error('ACTUAL_RETAINED_GAP_OBSERVATION_REQUIRED')
        runs.push({
          runId: receipt.runId,
          conversationId,
          userMessageId,
          messageId,
          root,
          question,
          signalCount: observations.signals.length
        })
      } finally {
        session.release()
        stop()
      }
    }
    return { runs, modelAttempts: (db.prepare('SELECT count(*) n FROM model_evidence_attempts').get() as { n: number }).n }
  } finally {
    closeDatabase()
  }
}
export function inspectGapEvidence(dbPath: string, runIds: string[]) {
  const db = openKnowledgeConnection(dbPath, { readonly: true })
  try {
    const before = db.prepare('SELECT total_changes() n').get(),
      selection = JSON.stringify(runIds)
    return {
      connectionReadOnly: db.readonly,
      changesBefore: before,
      runs: db
        .prepare(
          'SELECT id,status,availability,query_payload_id,trace_payload_id FROM rag_runs WHERE id IN(SELECT value FROM json_each(?)) ORDER BY id'
        )
        .all(selection),
      retainedRunPayloads: (
        db
          .prepare(
            "SELECT count(*) n FROM derived_payloads WHERE json_extract(scope_key,'$[0]')='run' AND json_extract(scope_key,'$[1]') IN(SELECT value FROM json_each(?))"
          )
          .get(selection) as { n: number }
      ).n,
      modelAttempts: (db.prepare('SELECT count(*) n FROM model_evidence_attempts').get() as { n: number }).n,
      changesAfter: db.prepare('SELECT total_changes() n').get()
    }
  } finally {
    db.close()
  }
}
