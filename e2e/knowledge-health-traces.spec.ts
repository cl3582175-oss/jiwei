import { test } from '@playwright/test'
import { retainedTraceScenario } from './fixtures/retainedTraceScenario'

test.skip(process.env.JIWEI_INGEST_MODEL_TEST !== '1', 'Requires the explicitly authorized existing local model')
test('ordinary source ingestion and chat retain actual transport observations with read-only replay, restart and immediate revocation', async () => {
  test.setTimeout(240000)
  await retainedTraceScenario()
})
