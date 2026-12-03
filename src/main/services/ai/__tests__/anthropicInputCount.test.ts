import { createHash } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { generateText, tool, type ModelMessage } from 'ai'
import { createAnthropic } from '@ai-sdk/anthropic'
import { z } from 'zod'
import { resolveCaps } from '@shared/ai'
import { contextProfile, createContextPlanner } from '../contextPlan'
import { assertProviderInputCount, countAnthropicInput } from '../providerInputCount'
import { createModelEvidenceCapture } from '../evidenceCapture'

const model = 'claude-sonnet-4-5',
  endpoint = 'https://api.anthropic.com/v1',
  url = `${endpoint}/messages`,
  hash = (text: string) => createHash('sha256').update(text).digest('hex'),
  tokensResponse = (tokens: unknown) =>
    new Response(JSON.stringify({ input_tokens: tokens }), { headers: { 'content-type': 'application/json' } })
function setup(capacity = 32768) {
  const profile = contextProfile({
      kind: 'anthropic',
      baseUrl: endpoint,
      model,
      caps: resolveCaps(model, { [model]: { context: capacity } }, 'anthropic')
    }),
    planner = createContextPlanner(profile),
    draft = planner.prepareForProviderCount({
      system: 'Trusted system',
      messages: [{ role: 'user', content: 'Selected evidence' }],
      built: { maxOutputTokens: 8192 }
    }),
    body = {
      model,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Selected evidence' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } }
          ]
        }
      ],
      system: [{ type: 'text', text: 'Trusted system', cache_control: { type: 'ephemeral' } }],
      tools: [
        { name: 'read', description: 'Read selected source', input_schema: { type: 'object', properties: { source: { type: 'string' } } } }
      ],
      tool_choice: { type: 'auto', disable_parallel_tool_use: true },
      thinking: { type: 'disabled' },
      cache_control: { type: 'ephemeral' },
      output_config: { format: { type: 'json_schema', schema: { type: 'object', properties: { ok: { type: 'boolean' } } } } },
      speed: 'standard',
      max_tokens: 8192,
      stream: true,
      temperature: 0.2,
      top_p: 0.9,
      top_k: 20,
      stop_sequences: ['STOP'],
      metadata: { user_id: 'controlled-user' },
      service_tier: 'standard_only'
    },
    init = {
      method: 'POST',
      headers: { 'x-api-key': 'controlled-count-key', 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify(body)
    }
  return { planner, draft, body, init }
}
const nativeInput = (body: Record<string, unknown>) =>
  Object.fromEntries(
    ['model', 'messages', 'system', 'tools', 'tool_choice', 'thinking', 'cache_control', 'output_config', 'speed']
      .filter((key) => Object.hasOwn(body, key))
      .map((key) => [key, body[key]])
  )

it('counts installed Anthropic SDK messages, images and tool results before its unchanged serialized generation', async () => {
  const { planner, draft } = setup(),
    countedInputs: Record<string, unknown>[] = [],
    generations: string[] = []
  let record = draft
  const capture = createModelEvidenceCapture({ prepared: () => ({ record, evidence: [] }), guard() {} }),
    provider = createAnthropic({
      baseURL: endpoint,
      apiKey: 'controlled-count-key',
      fetch: async (input, init) => {
        const serialized = init!.body as string
        const counted = await countAnthropicInput(input, init, {
          prepared: draft,
          guard() {},
          transport: async (target, request) => {
            expect(String(target)).toBe(`${endpoint}/messages/count_tokens`)
            countedInputs.push(JSON.parse(request!.body as string))
            expect(new Headers(request!.headers).get('anthropic-version')).toBe(new Headers(init!.headers).get('anthropic-version'))
            return tokensResponse(321)
          }
        })
        record = planner.completeProviderCount(draft, counted.count)
        expect(counted.init.body).toBe(serialized)
        return capture.wrap(async (_target, request) => {
          generations.push(request!.body as string)
          return new Response(
            JSON.stringify({
              id: 'sdk-counted',
              type: 'message',
              role: 'assistant',
              model,
              content: [{ type: 'text', text: 'SDK_COUNTED' }],
              stop_reason: 'end_turn',
              stop_sequence: null,
              usage: { input_tokens: 321, output_tokens: 3 }
            }),
            { headers: { 'content-type': 'application/json' } }
          )
        }, 'anthropic')(counted.input, counted.init)
      }
    }),
    messages: ModelMessage[] = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Selected text' },
          { type: 'file', data: new Uint8Array([1]), mediaType: 'image/png' }
        ]
      },
      { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'read-1', toolName: 'read', input: { source: 'selected' } }] },
      {
        role: 'tool',
        content: [
          { type: 'tool-result', toolCallId: 'read-1', toolName: 'read', output: { type: 'json', value: { text: 'ACTUAL_TOOL_EVIDENCE' } } }
        ]
      }
    ]
  const result = await generateText({
    model: provider(model),
    system: 'Actual system',
    messages,
    tools: { read: tool({ description: 'Read', inputSchema: z.object({ source: z.string() }) }) },
    maxOutputTokens: 8192,
    maxRetries: 0
  })
  expect(result.text).toBe('SDK_COUNTED')
  expect(countedInputs).toEqual([nativeInput(JSON.parse(generations[0]))])
  expect(JSON.stringify(countedInputs[0])).toContain('ACTUAL_TOOL_EVIDENCE')
  expect(JSON.stringify(countedInputs[0])).toContain('image/png')
  expect(record.plan).toMatchObject({
    budgetState: 'verified',
    capabilitySource: 'provider_count',
    inputTotal: { state: 'exact', tokens: 321, tokenizerId: 'anthropic:count_tokens', version: 'v1' }
  })
  expect(record.providerInputCount).toEqual({ protocol: 'anthropic', serializedInputHash: hash(generations[0]) })
  expect(record.plan.tokenLedger.user.state).toBe('unknown')
  expect(capture.snapshot()[0]).toMatchObject({
    protocol: 'anthropic',
    sendStatus: 'accepted',
    providerInputCount: record.providerInputCount
  })
})

it('preserves every supported count field and explicitly separates checked generation controls', async () => {
  const { planner, draft, body, init } = setup(),
    transport = vi.fn(async () => tokensResponse(321)),
    counted = await countAnthropicInput(url, init, { prepared: draft, guard() {}, transport })
  const [target, request] = transport.mock.calls[0] as unknown as [string, RequestInit]
  expect(target).toBe(`${endpoint}/messages/count_tokens`)
  expect(JSON.parse(request.body as string)).toEqual({
    model,
    messages: body.messages,
    system: body.system,
    tools: body.tools,
    tool_choice: body.tool_choice,
    thinking: body.thinking,
    cache_control: body.cache_control,
    output_config: body.output_config,
    speed: 'standard'
  })
  expect(request.redirect).toBe('error')
  expect(new Headers(request.headers).get('x-api-key')).toBe('controlled-count-key')
  expect(counted.init.body).toBe(init.body)
  expect(counted.init.redirect).toBe('error')
  const record = planner.completeProviderCount(draft, counted.count)
  expect(record.providerInputCount?.serializedInputHash).toBe(hash(init.body))
  expect(record.plan.tokenLedger.images.state).toBe('unknown')
  expect(record.plan.tokenLedger.tools.state).toBe('unknown')
  expect(JSON.stringify(record)).not.toMatch(/controlled-count-key|Selected evidence|controlled-user/)
})

it.each([
  { unmapped_native_input: 'must not be dropped' },
  { mcp_servers: [] },
  { container: 'unmeasured' },
  { context_management: {} },
  { thinking: { type: 'enabled', budget_tokens: 1024 } },
  { thinking: { type: 'adaptive' } },
  { thinking: { type: 'disabled', budget_tokens: 0 } },
  { output_config: { effort: 'high' } },
  { output_config: { task_budget: { type: 'tokens', total: 100 } } },
  { speed: 'fast' },
  { model: 'claude-unknown' },
  { max_tokens: 1024 },
  { max_tokens: 0 },
  { stream: 'true' },
  { temperature: 2 },
  { top_p: -1 },
  { top_k: 0 },
  { stop_sequences: [1] },
  { metadata: { private_context: 'unknown' } },
  { metadata: { user_id: 1 } },
  { service_tier: 'unmeasured' }
])('refuses unsupported input or unverified generation control before disclosure: %j', async (patch) => {
  const { draft, body, init } = setup(),
    transport = vi.fn(async () => tokensResponse(20))
  await expect(
    countAnthropicInput(url, { ...init, body: JSON.stringify({ ...body, ...patch }) }, { prepared: draft, guard() {}, transport })
  ).rejects.toThrow('BUDGET_UNVERIFIABLE')
  expect(transport).not.toHaveBeenCalled()
})

it.each([
  url.replace('https:', 'http:'),
  url.replace('anthropic.com', 'anthropic.com.invalid'),
  url + '?beta=true',
  url + '#fragment',
  url + '/count_tokens',
  url.replace('https://', 'https://user@')
])('refuses a noncanonical native generation URL: %s', async (target) => {
  const { draft, init } = setup(),
    transport = vi.fn(async () => tokensResponse(20))
  await expect(countAnthropicInput(target, init, { prepared: draft, guard() {}, transport })).rejects.toThrow('BUDGET_UNVERIFIABLE')
  expect(transport).not.toHaveBeenCalled()
})

it.each([null, undefined, -1, 1.5, '321', Number.MAX_SAFE_INTEGER + 1])(
  'refuses invalid or missing native input totals: %s',
  async (tokens) => {
    const { draft, init } = setup()
    await expect(
      countAnthropicInput(url, init, { prepared: draft, guard() {}, transport: async () => tokensResponse(tokens) })
    ).rejects.toThrow('BUDGET_UNVERIFIABLE')
  }
)
it.each(['http', 'json', 'null', 'throw'] as const)('keeps a failed count closed: %s', async (failure) => {
  const { draft, init } = setup()
  await expect(
    countAnthropicInput(url, init, {
      prepared: draft,
      guard() {},
      transport: async () => {
        if (failure === 'throw') throw new Error('CONTROLLED_COUNT_FAILURE')
        return new Response(failure === 'json' ? '{' : 'null', { status: failure === 'http' ? 500 : 200 })
      }
    })
  ).rejects.toThrow('BUDGET_UNVERIFIABLE')
})

it('recounts after changing only the output reservation and binds the final full generation hash', async () => {
  const { planner, draft, init, body } = setup(12288),
    transport = vi.fn(async () => tokensResponse(8000))
  const counted = await countAnthropicInput(url, init, { prepared: draft, guard() {}, transport })
  expect(transport).toHaveBeenCalledTimes(2)
  expect(JSON.parse(counted.init.body as string)).toEqual({ ...body, max_tokens: 4288 })
  expect((transport.mock.calls as unknown as [string, RequestInit][]).map(([, request]) => JSON.parse(request.body as string))).toEqual([
    nativeInput(body),
    nativeInput(body)
  ])
  expect(planner.completeProviderCount(draft, counted.count).providerInputCount?.serializedInputHash).toBe(
    hash(counted.init.body as string)
  )
})

it('refuses copied receipts and another pending owner, and rejects any post-count native body change', async () => {
  const { planner, draft, init } = setup(),
    other = setup()
  const counted = await countAnthropicInput(url, init, { prepared: draft, guard() {}, transport: async () => tokensResponse(20) })
  expect(() => assertProviderInputCount({ ...counted.count }, draft)).toThrow('UNOWNED_PROVIDER_INPUT_COUNT')
  expect(() => other.planner.completeProviderCount(other.draft, counted.count)).toThrow('PROVIDER_INPUT_COUNT_OWNER_MISMATCH')
  const record = planner.completeProviderCount(draft, counted.count),
    transport = vi.fn(async () => new Response('not sent'))
  const capture = createModelEvidenceCapture({ prepared: () => ({ record, evidence: [] }), guard() {} })
  await expect(capture.wrap(transport, 'anthropic')(url, { ...counted.init, body: counted.init.body + '\n' })).rejects.toThrow(
    'BUDGET_UNVERIFIABLE'
  )
  expect(transport).not.toHaveBeenCalled()
})

it('rechecks the same synchronous guard and cancellation before and after native counting', async () => {
  const { draft, init } = setup(),
    transport = vi.fn(async () => tokensResponse(20))
  await expect(
    countAnthropicInput(url, init, {
      prepared: draft,
      guard() {
        throw new Error('SOURCE_REVOKED')
      },
      transport
    })
  ).rejects.toThrow('SOURCE_REVOKED')
  expect(transport).not.toHaveBeenCalled()
  const revoked = vi
    .fn()
    .mockImplementationOnce(() => {})
    .mockImplementation(() => {
      throw new Error('SOURCE_REVOKED')
    })
  await expect(countAnthropicInput(url, init, { prepared: draft, guard: revoked, transport })).rejects.toThrow('SOURCE_REVOKED')
  expect(transport).toHaveBeenCalledTimes(1)
  const ctrl = new AbortController()
  await expect(
    countAnthropicInput(
      url,
      { ...init, signal: ctrl.signal },
      {
        prepared: draft,
        guard() {},
        transport: async () => {
          ctrl.abort(new Error('COUNT_CANCELED'))
          return tokensResponse(20)
        }
      }
    )
  ).rejects.toThrow('COUNT_CANCELED')
  const asyncGuard = vi.fn(() => Promise.resolve()) as unknown as () => void
  transport.mockClear()
  await expect(countAnthropicInput(url, init, { prepared: draft, guard: asyncGuard, transport })).rejects.toThrow('BUDGET_UNVERIFIABLE')
  expect(transport).not.toHaveBeenCalled()
})

it.each(['unknown-capacity', 'proxy', 'unknown-model', 'thinking-on'] as const)(
  'does not admit an unverified Anthropic profile: %s',
  (reason) => {
    const chosen = reason === 'unknown-model' ? 'claude-future-unknown' : model,
      profile = contextProfile({
        kind: 'anthropic',
        baseUrl: reason === 'proxy' ? 'https://proxy.invalid/v1' : endpoint,
        model: chosen,
        caps: resolveCaps(chosen, reason === 'unknown-capacity' ? {} : { [chosen]: { context: 32768 } }, 'anthropic')
      }),
      planner = createContextPlanner(profile)
    expect(() =>
      planner.prepareForProviderCount({
        system: 'System',
        messages: [{ role: 'user', content: 'Not sent' }],
        built: {
          maxOutputTokens: 8192,
          ...(reason === 'thinking-on' ? { providerOptions: { anthropic: { thinking: { type: 'enabled', budgetTokens: 2048 } } } } : {})
        }
      })
    ).toThrow('BUDGET_UNVERIFIABLE')
  }
)

it('rejects a copied pending draft before transport and never turns a full context into one output token', async () => {
  const { draft, init } = setup(),
    transport = vi.fn(async () => tokensResponse(20))
  await expect(countAnthropicInput(url, init, { prepared: { ...draft }, guard() {}, transport })).rejects.toThrow('UNOWNED_CONTEXT_PLAN')
  expect(transport).not.toHaveBeenCalled()
  const full = setup(8192)
  await expect(
    countAnthropicInput(url, full.init, { prepared: full.draft, guard() {}, transport: async () => tokensResponse(8000) })
  ).rejects.toThrow('BUDGET_CANNOT_FIT')
})
