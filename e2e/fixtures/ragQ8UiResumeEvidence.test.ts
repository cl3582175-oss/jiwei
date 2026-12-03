import { expect, it, vi } from 'vitest'
import * as crypto from 'node:crypto'
import { runInNewContext } from 'node:vm'
import { Q8_RESUME_NETWORK_FENCE_BOOTSTRAP, readQ8UiResumeEvidence, type Q8ResumeNetworkFence } from './q8UiResumeEvidence'
import { inspectQ8ForeignTailBoundary } from './knowledgeHealthForeignTailEvidence'

async function fence() {
  const handlers = new Map<string, (request: Request) => Promise<Response>>(),
    ipcHandlers = new Map<string, (...args: unknown[]) => unknown>(),
    ipcMain = { handle: (channel: string, handler: (...args: unknown[]) => unknown) => ipcHandlers.set(channel, handler) },
    append = vi.fn(),
    context: {
      app: { whenReady(): Promise<void> }
      require(name: string): unknown
      URL: typeof URL
      Response: typeof Response
      __q8ResumeNetworkAuditFile: string
      __q8ResumeNetworkFence?: Q8ResumeNetworkFence
    } = {
      app: { whenReady: () => Promise.resolve() },
      require: (name) => {
        if (name === 'electron')
          return {
            ipcMain,
            session: {
              defaultSession: {
                protocol: { handle: (scheme: string, handler: (request: Request) => Promise<Response>) => handlers.set(scheme, handler) }
              }
            }
          }
        if (name === 'node:fs') return { appendFileSync: append }
        if (name === 'node:crypto') return crypto
        throw new Error('UNEXPECTED_BOOTSTRAP_DEPENDENCY')
      },
      URL,
      Response,
      __q8ResumeNetworkAuditFile: '/owned-test-only-audit.jsonl'
    }
  runInNewContext(Q8_RESUME_NETWORK_FENCE_BOOTSTRAP, context)
  await Promise.resolve()
  return { handlers, ipcHandlers, ipcMain, append, state: context.__q8ResumeNetworkFence! }
}

it('refuses only the optional briefing at the actual IPC registration boundary before its owner can create model work', async () => {
  const { ipcHandlers, ipcMain, append, state } = await fence(),
    briefing = vi.fn(async () => ({ text: 'MUST_NOT_RETURN_FAKE_BRIEFING' })),
    originalRead = vi.fn(async (value: unknown) => value),
    originalConfirm = vi.fn(async (value: unknown) => value),
    todaySummary = vi.fn(async () => ({ localSummary: true }))
  ipcMain.handle('today:briefing', briefing)
  ipcMain.handle('today:summary', todaySummary)
  ipcMain.handle('knowledgeHealth:readIssueResolution', originalRead)
  ipcMain.handle('knowledgeHealth:confirmIssueResolution', originalConfirm)
  await expect(ipcHandlers.get('today:briefing')!({ sender: { id: 17 } }, false)).rejects.toThrow('Q8_UI_ONLY_OPTIONAL_BRIEFING_DISABLED')
  expect(briefing).not.toHaveBeenCalled()
  expect(ipcHandlers.get('today:summary')).toBe(todaySummary)
  expect(ipcHandlers.get('knowledgeHealth:readIssueResolution')).toBe(originalRead)
  expect(ipcHandlers.get('knowledgeHealth:confirmIssueResolution')).toBe(originalConfirm)
  await expect(ipcHandlers.get('knowledgeHealth:readIssueResolution')!('actual-read')).resolves.toBe('actual-read')
  await expect(ipcHandlers.get('knowledgeHealth:confirmIssueResolution')!('actual-confirm')).resolves.toBe('actual-confirm')
  expect(state).toMatchObject({ generations: 0, judges: 0, outboundSends: 0, optionalCapabilityInvocationsRejected: 1 })
  expect(append).toHaveBeenCalledTimes(1)
  expect(JSON.parse(append.mock.calls[0][1])).toEqual({
    kind: 'optional-capability',
    capability: 'today:briefing',
    reasonCode: 'Q8_UI_ONLY_OPTIONAL_BRIEFING_DISABLED',
    senderId: 17
  })
  expect(inspectQ8ForeignTailBoundary(append.mock.calls.map(([, value]) => JSON.parse(value)))).toMatchObject({
    passed: true,
    attempts: { generations: 0, judges: 0, unclassified: 0 }
  })
})

it('the exact pre-Main bootstrap blocks official, loopback and unknown-proxy model requests and records attempts', async () => {
  const { handlers, append, state } = await fence()
  expect([...handlers.keys()]).toEqual(['http', 'https'])
  for (const [url, body] of [
    ['https://api.anthropic.com/v1/messages', { model: 'selected', messages: [] }],
    ['http://127.0.0.1:1234/v1/chat/completions', { messages: [{ role: 'system', content: 'knowledge-answer-judge-v1' }] }],
    ['https://unknown-proxy.invalid/custom', { model: 'unknown' }]
  ] as const) {
    const response = await handlers.get(new URL(url).protocol.slice(0, -1))!(
      new Request(url, { method: 'POST', body: JSON.stringify(body) })
    )
    expect(response.status).toBe(403)
    expect(await response.text()).toBe('Q8_RESUME_NETWORK_AND_MODEL_SEND_DENIED')
  }
  expect(state).toMatchObject({ generations: 2, judges: 1, outboundSends: 0 })
  expect(state.blockedRequests).toEqual([
    {
      method: 'POST',
      origin: 'https://api.anthropic.com',
      urlHash: 'dd9dd182b406f181aa1efb245fd4182c6588c3430bcab8d7db04199ab682acbc',
      apiPathLabel: 'messages',
      purpose: 'generations',
      kind: 'generations'
    },
    {
      method: 'POST',
      origin: 'http://127.0.0.1:1234',
      urlHash: 'c1e52d5afabc3bd3504b3c2943359096746ca9fbe3634a4254a5dce47b437561',
      apiPathLabel: 'chat-completions',
      purpose: 'judges',
      kind: 'judges'
    },
    {
      method: 'POST',
      origin: 'https://unknown-proxy.invalid',
      urlHash: 'f7435b05ccbac12eeebca0871b3cbcc5743f1356012433df6bed1cfa20f36a6d',
      apiPathLabel: 'unknown',
      purpose: 'generations',
      kind: 'generations'
    }
  ])
  expect(append).toHaveBeenCalledTimes(3)
  expect(append.mock.calls.every(([file]) => file === '/owned-test-only-audit.jsonl')).toBe(true)
  expect(append.mock.calls.map(([, value]) => JSON.parse(value))).toEqual(state.blockedRequests)
  expect(inspectQ8ForeignTailBoundary(append.mock.calls.map(([, value]) => JSON.parse(value)))).toMatchObject({
    passed: false,
    attempts: { generations: 2, judges: 1, unclassified: 0 }
  })
})

it('rejects count transports before a generation and never retains request bodies, keys or URL queries', async () => {
  const { handlers, append, state } = await fence()
  await handlers.get('https')!(
    new Request('https://api.anthropic.com/v1/messages/count_tokens?key=private', {
      method: 'POST',
      headers: { authorization: 'private-key' },
      body: '{"model":"selected","system":"private-original"}'
    })
  )
  expect(state).toMatchObject({ generations: 1, judges: 0, outboundSends: 0 })
  expect(state.blockedRequests).toEqual([
    {
      method: 'POST',
      origin: 'https://api.anthropic.com',
      urlHash: '4e4e6abe4922f13dbbcfb200b056c5cab0b6e3e8508aba5e9a632628055df54e',
      apiPathLabel: 'count-tokens',
      purpose: 'generations',
      kind: 'generations'
    }
  ])
  expect(JSON.stringify(state)).not.toMatch(/private|authorization/)
  expect(JSON.stringify(append.mock.calls)).not.toMatch(/private|authorization/)
  expect(JSON.stringify(state)).not.toContain('/v1/messages/count_tokens')
  expect(JSON.stringify(append.mock.calls)).not.toContain('/v1/messages/count_tokens')
})

it('keeps the external-network fence active for non-model HTTP requests', async () => {
  const { handlers, append, state } = await fence(),
    response = await handlers.get('https')!(new Request('https://unrelated.invalid/update?token=secret'))
  expect(response.status).toBe(403)
  expect(state).toMatchObject({ generations: 0, judges: 0, outboundSends: 0 })
  expect(state.blockedRequests).toEqual([
    {
      method: 'GET',
      origin: 'https://unrelated.invalid',
      urlHash: '6fcd25e14a28e56bdd99608848ca13c33bea469b415f92e35b781f6862041bde',
      apiPathLabel: 'unknown',
      purpose: 'unknown',
      kind: 'other'
    }
  ])
  expect(JSON.stringify(state)).not.toMatch(/secret|\/update|token=/)
  expect(JSON.stringify(append.mock.calls)).not.toMatch(/secret|\/update|token=/)
})

it('fails fresh foreign-tail acceptance on an actual unknown transport attempt even when classified model counters remain zero', async () => {
  const { handlers, append, state } = await fence(),
    response = await handlers.get('https')!(
      new Request('https://unknown-proxy.invalid/custom-inference', {
        method: 'POST',
        body: JSON.stringify({ input: 'retained question' })
      })
    )
  expect(response.status).toBe(403)
  expect(state).toMatchObject({ generations: 0, judges: 0, outboundSends: 0 })
  expect(inspectQ8ForeignTailBoundary(append.mock.calls.map(([, value]) => JSON.parse(value)))).toMatchObject({
    passed: false,
    attempts: { generations: 0, judges: 0, unclassified: 1 }
  })
})

it.each([
  { kind: 'optional-capability', capability: 'today:briefing', reasonCode: 'UNEXPECTED_REASON', senderId: 17 },
  { kind: 'optional-capability', capability: 'other:capability', reasonCode: 'Q8_UI_ONLY_OPTIONAL_BRIEFING_DISABLED', senderId: 17 },
  { kind: 'unknown-boundary-kind' }
])('fails fresh foreign-tail acceptance for an unapproved boundary row %#', (row) => {
  expect(inspectQ8ForeignTailBoundary([row])).toMatchObject({
    passed: false,
    attempts: { generations: 0, judges: 0, unclassified: 1 }
  })
})

it.runIf(!!process.env.JIWEI_Q8_RESUME_PARSE_INPUT)(
  'validates the explicitly supplied historical Q8 artifact without opening Main or a database',
  () => {
    const baseline = readQ8UiResumeEvidence(process.env.JIWEI_Q8_RESUME_PARSE_INPUT!)
    expect(baseline.historicalSends).toEqual({ generations: 30, judges: 8 })
    expect(baseline.eight.evaluation.results).toHaveLength(8)
    expect(baseline.mainSha256).toMatch(/^[a-f0-9]{64}$/)
  }
)
