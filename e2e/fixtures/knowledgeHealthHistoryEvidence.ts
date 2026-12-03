/** Generated fixture only. Actual storage/read/retention owners persist an
 * explicitly stopped navigation message; no chat generation or gate approval. */
import { app } from 'electron'
import { readFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import Database from 'better-sqlite3'
import { openKnowledgeConnection } from '../../src/main/db/knowledgeConnection'
import { payloadHash, registerPayloadFunctions } from '../../src/main/db/derivedPayloads'
import { chatStorage } from '../../src/main/services/ai/chatStorage'
import { createRequestReadSession } from '../../src/main/services/ai/requestReadSession'
import { readEvidenceText } from '../../src/main/services/ai/evidenceReader'
import { selectedContextHit } from '../../src/main/services/ai/selectedContext'
import { createMessageCitationLedger } from '../../src/main/services/ai/evidenceLedger'
import { readRetainedCitation } from '../../src/main/services/knowledgeHealth/evidenceStore'
import { HISTORY_NAVIGATION_TEXT, deliverHistoryNavigationWitness } from './historyNavigationTransport'
export { assertSemanticEmbeddingResources, queueCandidate, inspectCandidate } from './ragSemanticEvidence'

function location(directory: string) {
  if (resolve(app.getPath('userData')) !== resolve(directory)) throw new Error('HISTORY_ISOLATED_APP_REQUIRED')
  const config = JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8')) as {
      dataDir: string
      vaults: { id: string; path: string }[]
    },
    vault = config.vaults.find((entry) => entry.path === config.dataDir)
  if (!vault || !resolve(config.dataDir).startsWith(resolve(directory) + sep)) throw new Error('HISTORY_ISOLATED_VAULT_REQUIRED')
  return { dbPath: join(config.dataDir, 'jiwei.db'), vaultId: vault.id }
}

export async function createHistoryNavigationMessage(directory: string, sourceId: string, originalText: string, endpoint: string) {
  const opened = location(directory),
    connection = openKnowledgeConnection(opened.dbPath)
  registerPayloadFunctions(connection)
  const storage = chatStorage(connection),
    conversationId = uuidv7(),
    questionId = uuidv7(),
    messageId = uuidv7(),
    now = Date.now(),
    root = { vaultId: opened.vaultId, entityType: 'source' as const, entityId: sourceId }
  let reader: ReturnType<typeof createRequestReadSession> | undefined,
    ledger: ReturnType<typeof createMessageCitationLedger> | undefined,
    endOutput: (() => void) | undefined
  try {
    storage.insertConversation({
      id: conversationId,
      title: 'T040 工程历史引用导航（无模型回答）',
      scope: JSON.stringify({ type: 'items', notes: [], sources: [sourceId] }),
      createdAt: now,
      updatedAt: now
    })
    storage.insertMessage({
      id: questionId,
      conversationId,
      role: 'user',
      content: '工程导航夹具：只核验已有原件引用，不请求模型生成。',
      status: 'done',
      createdAt: now,
      updatedAt: now
    })
    storage.insertMessage({
      id: messageId,
      conversationId,
      role: 'assistant',
      content: '',
      status: 'streaming',
      providerId: null,
      model: null,
      usage: null,
      context: JSON.stringify({
        userMessageId: questionId,
        engineeringFixture: {
          kind: 'history-navigation',
          modelCompletion: 'not_requested',
          transportRecipient: 'owned-localhost-byte-receiver'
        }
      }),
      createdAt: now + 1,
      updatedAt: now + 1
    })
    endOutput = storage.beginOutput(messageId, new AbortController())
    reader = createRequestReadSession(
      { connection, vaultId: opened.vaultId },
      {
        requestedHardScope: [root],
        currentSupplements: [],
        conversationId,
        purpose: 'semantic_judgment',
        sink: { type: 'local' },
        queryEmbeddingSink: null,
        constraints: []
      }
    )
    const view = readEvidenceText(reader, root),
      unit = view.units.find((unit) => unit.text === originalText)
    if (!unit) throw new Error('ORDINARY_SERVING_ORIGINAL_RANGE_REQUIRED')
    ledger = createMessageCitationLedger(messageId, reader)
    const hit = ledger.register(selectedContextHit(reader, view, unit))
    if (hit.n !== 1) throw new Error('SINGLE_NAVIGATION_RANGE_REQUIRED')
    const delivered = await deliverHistoryNavigationWitness(ledger, endpoint, () => reader!.assertCurrent()),
      citations = ledger.retain(delivered.citations)
    if (citations.length !== 1 || citations[0].binding?.state !== 'sent' || citations[0].binding.snapshotState !== 'available')
      throw new Error('ACTUAL_RETAINED_CITATION_REQUIRED')
    const context = JSON.parse(storage.message(messageId)!.context ?? '{}')
    storage.updateMessage(messageId, { context: JSON.stringify({ ...context, evidenceDependencies: ledger.dependencies() }) })
    storage.finishOutput(messageId, {
      content: HISTORY_NAVIGATION_TEXT,
      citations: JSON.stringify(citations),
      status: 'stopped',
      providerId: null,
      model: null,
      usage: null,
      error: null,
      updatedAt: Date.now()
    })
    const snapshot = readRetainedCitation(connection, messageId, citations[0])
    if (snapshot.sendCertification !== 'message_receipt_only' || snapshot.originalText !== originalText)
      throw new Error('HISTORY_FIXTURE_CERTIFICATION_MISMATCH')
    return { conversationId, messageId, ref: root, originalTextHash: snapshot.originalTextHash, receipt: delivered.receipt }
  } catch (error) {
    if (storage.outputAlive(messageId))
      storage.finishOutput(messageId, {
        content: '工程导航夹具未完成；未生成模型回答。',
        citations: '[]',
        status: 'stopped',
        providerId: null,
        model: null,
        usage: null,
        error: 'ENGINEERING_NAVIGATION_INCOMPLETE',
        updatedAt: Date.now()
      })
    throw error
  } finally {
    ledger?.close()
    reader?.release()
    endOutput?.()
    storage.close()
    connection.close()
  }
}

export function inspectHistoryNavigationMessage(directory: string, messageId: string) {
  const opened = location(directory),
    connection = openKnowledgeConnection(opened.dbPath, { readonly: true }),
    storage = chatStorage(connection)
  try {
    const message = storage.message(messageId)
    if (!message) throw new Error('HISTORY_MESSAGE_REQUIRED')
    const citations = JSON.parse(message.citations ?? '[]') as import('../../src/shared/types').Citation[]
    return {
      messageHash: payloadHash(
        JSON.stringify({ content: message.content, citations: message.citations, context: message.context, status: message.status })
      ),
      status: message.status,
      providerId: message.providerId,
      model: message.model,
      usage: message.usage,
      snapshots: citations.map((citation) => {
        const snapshot = readRetainedCitation(connection, messageId, citation)
        return {
          n: citation.n,
          originalTextHash: snapshot.originalTextHash,
          contentHash: snapshot.contentHash,
          selected: snapshot.selected,
          sendCertification: snapshot.sendCertification
        }
      }),
      active: connection.prepare('SELECT key,manifest_id,sequence FROM active_index ORDER BY key').all(),
      publications: (connection.prepare('SELECT count(*) count FROM index_publications').get() as { count: number }).count,
      providers: (connection.prepare('SELECT count(*) count FROM providers').get() as { count: number }).count,
      formalSendMembers: (
        connection
          .prepare(
            "SELECT count(*) count FROM citation_send_members m JOIN citation_entries c ON c.id=m.citation_entry_id WHERE c.scope_type='message' AND c.scope_id=?"
          )
          .get(messageId) as { count: number }
      ).count
    }
  } finally {
    storage.close()
    connection.close()
  }
}

/** Observe only; the actual product settings owner performs any Main recheck. */
export function inspectHistoryPolicyEpoch(directory: string) {
  const opened = location(directory),
    connection = openKnowledgeConnection(opened.dbPath, { readonly: true })
  try {
    const before = (connection.prepare('SELECT total_changes() n').get() as { n: number }).n,
      epoch = (connection.prepare('SELECT epoch FROM access_policy_revision WHERE singleton=1').get() as { epoch: number }).epoch,
      after = (connection.prepare('SELECT total_changes() n').get() as { n: number }).n
    return { readonly: connection.readonly, epoch, changesBefore: before, changesAfter: after }
  } finally {
    connection.close()
  }
}

/** Body-free test evidence; never opens the profile migration/learning owner. */
export function inspectHistoryLearningFootprint(directory: string) {
  if (resolve(directory) !== resolve(app.getPath('userData'))) throw new Error('HISTORY_ISOLATED_APP_REQUIRED')
  const connection = new Database(join(app.getPath('userData'), 'profile', 'memory.db'), { readonly: true, fileMustExist: true })
  try {
    return connection.transaction(() => {
      const changes = () => (connection.prepare('SELECT total_changes() n').get() as { n: number }).n,
        changesBefore = changes(),
        counts = Object.fromEntries(
          ['memories', 'concepts', 'concept_events', 'skill_feedback', 'extract_state'].map((table) => [
            table,
            (connection.prepare('SELECT count(*) n FROM ' + table).get() as { n: number }).n
          ])
        ),
        switches = Object.fromEntries(
          (
            connection.prepare("SELECT key,value FROM meta WHERE key IN ('autoLearn','learnSkills')").all() as {
              key: string
              value: string
            }[]
          ).map((row) => [row.key, row.value])
        )
      return { readonly: connection.readonly, counts, switches, changesBefore, changesAfter: changes() }
    })()
  } finally {
    connection.close()
  }
}
