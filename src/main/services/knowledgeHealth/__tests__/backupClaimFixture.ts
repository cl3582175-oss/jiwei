import type Database from 'better-sqlite3'
import { v7 as uuidv7 } from 'uuid'
import { expect } from 'vitest'
import { payloadHash } from '../../../db/derivedPayloads'
import { chatStorage } from '../../ai/chatStorage'
import { createRequestReadSession } from '../../ai/requestReadSession'
import { readEvidenceText } from '../../ai/evidenceReader'
import { selectedContextHit } from '../../ai/selectedContext'
import { createMessageCitationLedger } from '../../ai/evidenceLedger'
import { createContextPlanner } from '../../ai/contextPlan'
import { controlledContextProfile } from '../../ai/__tests__/contextBudgetFixture'
import { publishSelectedCorpus } from '../../ai/__tests__/selectedRetrievalFixture'
import { createModelEvidenceCapture } from '../../ai/evidenceCapture'
import { captureEvidenceDependencies } from '../../ai/evidenceDependencies'
import { beginChatTrace, readChatTrace } from '../traces'
import { inspectReadingEvidence } from '../evidence'
import { ClaimReviewService } from '../claims'
import { userId } from '../../device'

/** Existing accepted-transport engineering fixture, through the real selected
 * ledger, immutable trace and claim producer. No provider/model/quality claim. */
export async function createBackupClaim(db: Database.Database) {
  const vaultId = 'vault',
    root = { vaultId, entityType: 'source' as const, entityId: 'source' },
    opened = { connection: db, vaultId },
    conversationId = uuidv7(),
    questionId = uuidv7(),
    answerId = uuidv7(),
    nativeText = 'Response time is 4 hours.',
    answerText = 'Recorded response time.[1]',
    storage = chatStorage(db)
  db.prepare(
    "INSERT INTO source_segments(id,source_id,ordinal,kind,locator,text,hash,created_at,updated_at) VALUES('claim-segment','source',0,'paragraph','{}',?,?,1,1)"
  ).run(nativeText, payloadHash(nativeText))
  publishSelectedCorpus(db, vaultId, [
    {
      root,
      units: [
        {
          nativeId: 'claim-segment',
          text: nativeText,
          location: { kind: 'page', page: 1, precision: 'unit', validationStatus: 'verified' }
        }
      ]
    }
  ])
  storage.insertConversation({ id: conversationId, createdAt: 1, updatedAt: 1 })
  storage.insertMessage({
    id: questionId,
    conversationId,
    role: 'user',
    content: 'What is the response time?',
    status: 'done',
    createdAt: 1,
    updatedAt: 1
  })
  storage.insertMessage({
    id: answerId,
    conversationId,
    role: 'assistant',
    content: '',
    context: JSON.stringify({ userMessageId: questionId }),
    status: 'streaming',
    createdAt: 2,
    updatedAt: 2
  })
  const reader = createRequestReadSession(
      opened,
      {
        requestedHardScope: [root],
        currentSupplements: [],
        conversationId,
        purpose: 'semantic_judgment',
        sink: { type: 'local' },
        queryEmbeddingSink: null,
        constraints: []
      },
      { query: { text: 'What is the response time?', ref: questionId } }
    ),
    stop = storage.beginOutput(answerId, new AbortController()),
    trace = beginChatTrace(reader, answerId, payloadHash('restore-accepted-transport-fixture'), () => [root]),
    ledger = createMessageCitationLedger(answerId, reader)
  try {
    const view = readEvidenceText(reader, root)
    ledger.register(selectedContextHit(reader, view, view.units[0]))
    const evidence = ledger.evidence(),
      messages = [{ role: 'user' as const, content: ledger.text(1) }],
      record = createContextPlanner(controlledContextProfile('restore-accepted-transport-fixture'), trace.context).prepare({
        system: 'Controlled lifecycle verification',
        manifestId: reader.durable?.context.manifestId,
        messages,
        evidence,
        built: { maxOutputTokens: 1024 }
      }),
      capture = createModelEvidenceCapture({
        prepared: () => ({ record, evidence, citationScopeId: answerId }),
        guard: reader.assertCurrent,
        onAttempt: (attempt) => {
          ledger.observe(attempt)
          trace.model(attempt)
        }
      })
    await capture.wrap(async () => new Response('', { status: 200 }), 'openai')('https://fixture.invalid/no-provider', {
      method: 'POST',
      body: JSON.stringify({ messages })
    })
    const snapshots = ledger.acceptedSnapshots(),
      dependencies = captureEvidenceDependencies(reader, answerId, snapshots),
      inspection = inspectReadingEvidence(reader, snapshots, null),
      citations = ledger.retain(ledger.citations(answerText, () => true))
    expect(dependencies.completeness).toBe('complete')
    storage.updateMessage(answerId, {
      content: answerText,
      citations: JSON.stringify(citations),
      context: JSON.stringify({
        ...JSON.parse(storage.message(answerId)!.context!),
        evidenceDependencies: dependencies,
        evidenceCoverage: { inputBasis: 'accepted_transport', readingInspection: inspection }
      })
    })
    const receipt = trace.finish(
      'done',
      citations.map((citation) => citation.n)
    )
    storage.updateMessage(answerId, {
      context: JSON.stringify({ ...JSON.parse(storage.message(answerId)!.context!), knowledgeTrace: receipt })
    })
    storage.finishOutput(answerId, { status: 'done' })
    expect(readChatTrace(db, vaultId, receipt.runId).state).toBe('available')
  } finally {
    ledger.close()
    stop()
    reader.release()
  }
  const actor = userId(),
    owner = new ClaimReviewService(opened, actor),
    unknown = { state: 'unknown' as const, reasonCode: 'NOT_ANNOTATED' },
    preview = owner.preview({
      action: 'create_claim',
      messageId: answerId,
      answerHash: payloadHash(answerText),
      range: { start: 0, end: 'Recorded response time.'.length },
      context: { entity: unknown, field: unknown, value: unknown, condition: unknown, version: unknown, effectiveTime: unknown },
      evidence: [{ citationNo: 1, quoteRange: { start: 0, end: nativeText.length } }]
    })
  owner.confirm({ previewToken: preview.previewToken, idempotencyKey: uuidv7() })
  expect(owner.read({ messageId: answerId }).claims).toMatchObject([{ state: 'available' }])
  return { answerId, subjectId: preview.subject.id, actor }
}
