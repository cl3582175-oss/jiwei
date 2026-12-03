/** Transport-only engineering fixture. The receiver acknowledges bytes with
 * 204; it neither runs a model nor generates an answer or an approval. */
import type { createMessageCitationLedger } from '../../src/main/services/ai/evidenceLedger'
import { createModelEvidenceCapture } from '../../src/main/services/ai/evidenceCapture'
import { createContextPlanner } from '../../src/main/services/ai/contextPlan'
import { controlledContextProfile } from '../../src/main/services/ai/__tests__/contextBudgetFixture'
import { payloadHash } from '../../src/main/db/derivedPayloads'

export const HISTORY_NAVIGATION_TEXT = '工程导航夹具（未生成模型回答）[1]'

export async function deliverHistoryNavigationWitness(
  ledger: ReturnType<typeof createMessageCitationLedger>,
  endpoint: string,
  guard: () => void
) {
  const url = new URL(endpoint)
  if (
    url.protocol !== 'http:' ||
    url.hostname !== '127.0.0.1' ||
    url.pathname !== '/history-receipt' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error('OWNED_LOCAL_RECEIVER_REQUIRED')
  if (ledger.view().entries.length !== 1 || ledger.view().entries[0].citationNo !== 1) throw new Error('SINGLE_NAVIGATION_RANGE_REQUIRED')
  const evidence = ledger.evidence(),
    messages = [{ role: 'user' as const, content: ledger.text(1) }],
    // Existing fixture capability only. This is not a real-model tokenizer or
    // capacity assertion, and is never passed to ingest/correction/reparse.
    record = createContextPlanner(controlledContextProfile('engineering-http-no-inference')).prepare({
      system: 'Engineering byte-receipt fixture. Do not generate an answer.',
      messages,
      evidence,
      built: { maxOutputTokens: 16 }
    }),
    capture = createModelEvidenceCapture({
      prepared: () => ({ record, evidence, citationScopeId: ledger.messageId }),
      guard,
      onAttempt: ledger.observe
    }),
    body = JSON.stringify({ messages }),
    response = await capture.wrap(globalThis.fetch, 'openai')(url.href, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      signal: AbortSignal.timeout(10_000)
    })
  if (response.status !== 204 || (await response.text()) !== '') throw new Error('EMPTY_BYTE_RECEIPT_REQUIRED')
  const attempts = capture.snapshot(),
    attempt = attempts[0]
  if (
    attempts.length !== 1 ||
    attempt.sendStatus !== 'accepted' ||
    attempt.httpStatus !== 204 ||
    attempt.captureState !== 'complete' ||
    attempt.matchState !== 'verified'
  )
    throw new Error('GENUINE_DELIVERY_RECEIPT_REQUIRED')
  const citations = ledger.citations(HISTORY_NAVIGATION_TEXT, () => true)
  if (citations.length !== 1) throw new Error('ISSUED_NAVIGATION_CITATION_REQUIRED')
  return {
    citations,
    receipt: {
      nonModelHttpDeliveries: 1,
      modelInferenceRequests: 0,
      modelCompletion: 'not_requested' as const,
      inputHash: payloadHash(body),
      citationNos: attempt.citationNos,
      contextCapability: 'existing-controlled-transport-fixture' as const,
      sendStatus: attempt.sendStatus,
      httpStatus: attempt.httpStatus,
      matchState: attempt.matchState
    }
  }
}
