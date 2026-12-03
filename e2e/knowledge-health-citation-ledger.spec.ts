import { test } from '@playwright/test'
import { retainedTraceScenario } from './fixtures/retainedTraceScenario'

test.skip(process.env.JIWEI_INGEST_MODEL_TEST !== '1', 'Requires the explicitly authorized existing local model')
test('selected source quotation and full source context keep different exact message identities across a real send and restart', async () => {
  test.setTimeout(240000)
  await retainedTraceScenario({ selectedSourceQuote: true })
})

test('selected source quotation context retires both rejected numbers before allocating the retry branch', async () => {
  test.setTimeout(240000)
  await retainedTraceScenario({ selectedSourceQuote: true, rejectContextOnce: true })
})

test('ordinary library source_read registers two actual tool ranges in the same message ledger and excludes a fabricated final reference', async () => {
  test.setTimeout(240000)
  await retainedTraceScenario({ readToolRanges: true })
})

test('source_outline offers a request-bound source_read start through actual SDK tool rounds and preserves exact citation membership', async () => {
  test.setTimeout(240000)
  await retainedTraceScenario({ readToolRanges: true, readOutlineFirst: true })
})

test('uncited two source_read ranges remain in the real message ledger without becoming final answer links', async () => {
  test.setTimeout(240000)
  await retainedTraceScenario({ readToolRanges: true, omitFinalCitations: true })
})

test('a stale source_read cursor reports its safe reason and recovers through a fresh outline without certifying the rejected range', async () => {
  test.setTimeout(240000)
  await retainedTraceScenario({ readToolRanges: true, readOutlineFirst: true, staleReadCursorOnce: true })
})

test('context-window retry retires the rejected branch and preserves one message numbering sequence across two source_read rounds', async () => {
  test.setTimeout(240000)
  await retainedTraceScenario({ readToolRanges: true, rejectContextOnce: true })
})

test('context-window budget stop retains rejected and locally prepared evidence without issuing a second model request', async () => {
  test.setTimeout(240000)
  await retainedTraceScenario({ rejectContextOnce: true, rejectedContextLimit: 65536, expectBudgetStop: true })
})

test('manual stop seals the real three-range ledger before aborting the pending HTTP request', async () => {
  test.setTimeout(240000)
  await retainedTraceScenario({ readToolRanges: true, stopBeforeCompletion: true })
})
