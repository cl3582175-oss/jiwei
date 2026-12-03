import { expect, test } from '@playwright/test'
import { EVIDENCE_PROVIDERS } from './fixtures/ragTransport'
import { retainedTraceScenario, type TraceScenarioPage } from './fixtures/retainedTraceScenario'
import { navTo } from './fixtures/nav'

test.skip(process.env.JIWEI_INGEST_MODEL_TEST !== '1', 'Requires the authorized existing local embedding model, without downloads')
for (const provider of EVIDENCE_PROVIDERS) {
  const knownBudget = provider.protocol === 'openai'
  test(`${provider.protocol} ${knownBudget ? 'serializes actual initial and two tool ranges with rejected numbers' : 'rejects an uncalibrated budget before any model HTTP request'} across restart and revocation`, async () => {
    test.setTimeout(240000)
    await retainedTraceScenario({
      protocol: provider.protocol,
      readToolRanges: true,
      rejectContextOnce: true,
      rejectedContextLimit: 128000,
      injectUntrustedText: true,
      expectUnknownBudget: !knownBudget
    })
  })
}
test('google counts the final native request through two tool ranges and a rejected context retry across restart and revocation', async () => {
  test.setTimeout(240000)
  const inspectCount = async ({ page, conversationId }: TraceScenarioPage) => {
    await navTo(page, /积微助手/)
    await page.locator(`[data-conversation-id="${conversationId}"] [data-sidebar-row]`).click()
    await page.getByTestId('chat-retrieval-diagnostics').click()
    const modelEvidence = page.getByTestId('retrieval-model-evidence')
    await expect(modelEvidence.getByRole('row').filter({ hasText: '完整输入总量（服务商计数）' }).first()).toContainText('12000')
    await expect(modelEvidence.getByRole('row').filter({ hasText: '用户问题' }).first()).toContainText('未知')
  }
  await retainedTraceScenario({
    protocol: 'google',
    nativeProviderCount: true,
    readToolRanges: true,
    rejectContextOnce: true,
    rejectedContextLimit: 16384,
    injectUntrustedText: true,
    beforeRestart: inspectCount,
    afterRestart: inspectCount,
    afterRevocation: async ({ page }) => {
      await expect(page.getByTestId('retrieval-run-detail')).toHaveCount(0)
    }
  })
})
test('anthropic counts the final native request through two tool ranges and a rejected context retry across restart and revocation', async () => {
  test.setTimeout(240000)
  await retainedTraceScenario({
    protocol: 'anthropic',
    nativeProviderCount: true,
    readToolRanges: true,
    rejectContextOnce: true,
    rejectedContextLimit: 16384,
    injectUntrustedText: true,
    strictLoopbackTransport: true
  })
})
for (const protocol of ['openai', 'google', 'anthropic'] as const) {
  test(`${protocol} preserves same-owner prefix evidence when a second tool expands to the whole captured unit across retry, restart and revocation`, async () => {
    test.setTimeout(240000)
    await retainedTraceScenario({
      protocol,
      nativeProviderCount: protocol !== 'openai',
      readToolRanges: true,
      expandToolRange: true,
      rejectContextOnce: true,
      rejectedContextLimit: protocol === 'openai' ? 128000 : 16384,
      injectUntrustedText: true,
      strictLoopbackTransport: true
    })
  })
}
for (const failure of ['http', 'missing-total'] as const) {
  test(`google rejects a ${failure} provider count before generation across restart and revocation`, async () => {
    test.setTimeout(240000)
    await retainedTraceScenario({ protocol: 'google', nativeProviderCount: true, nativeCountFailure: failure, expectUnknownBudget: true })
  })
  test(`anthropic rejects a ${failure} provider count before generation across restart and revocation`, async () => {
    test.setTimeout(240000)
    await retainedTraceScenario({
      protocol: 'anthropic',
      nativeProviderCount: true,
      nativeCountFailure: failure,
      expectUnknownBudget: true,
      strictLoopbackTransport: true
    })
  })
}
