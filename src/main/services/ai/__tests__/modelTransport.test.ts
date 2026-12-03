import { createHash } from 'node:crypto'
import Database from 'better-sqlite3'
import { afterAll, beforeEach, expect, it, vi } from 'vitest'
import { generateText, streamText, stepCountIs, tool, type ModelMessage } from 'ai'
import { z } from 'zod'
import type { Effort, ProviderKind } from '@shared/ai'
const f = vi.hoisted(() => ({
  row: { kind: 'openai' as ProviderKind, name: 'Synthetic', baseUrl: 'http://127.0.0.1/v1', sendEffort: false, modelCaps: '{}' },
  budget: vi.fn(),
  usage: vi.fn(),
  fallback: vi.fn<typeof globalThis.fetch>(async () => {
    throw new Error('Unexpected unguarded transport')
  })
}))
vi.mock('electron', () => ({ net: { fetch: f.fallback } }))
vi.mock('../providers', () => ({
  getProviderRow: () => f.row,
  decryptKey: () => 'synthetic-test-key'
}))
vi.mock('../../agent/usage', () => ({ checkBudget: f.budget, recordUsage: f.usage }))
vi.mock('../../agent/context', () => ({ currentRun: () => null }))
const opened = new Database(':memory:')
const other = new Database(':memory:')
let currentConnection = opened
vi.mock('../../../db', () => ({ getSqlite: () => currentConnection }))
afterAll(() => {
  opened.close()
  other.close()
})
import { buildModel } from '../model'
import { createContextPlanner } from '../contextPlan'
import type { ModelPhysicalSend, PreparedModelEvidence } from '../evidenceCapture'
import { renderEvidenceWitness } from '../evidenceWitness'
import { ModelEvidenceAttemptSchema } from '@shared/modelDiagnostics'
beforeEach(() => {
  vi.clearAllMocks()
  f.budget.mockReset()
  f.fallback.mockImplementation(async () => {
    throw new Error('Unexpected unguarded transport')
  })
  currentConnection = opened
  f.row = { kind: 'openai', name: 'Synthetic', baseUrl: 'http://127.0.0.1/v1', sendEffort: false, modelCaps: '{}' }
})
it('passes a per-request guarded transport into the provider SDK', async () => {
  const transport = vi.fn(
    async () =>
      new Response(
        JSON.stringify({
          id: 'test',
          object: 'chat.completion',
          created: 1,
          model: 'vision',
          choices: [{ index: 0, message: { role: 'assistant', content: 'Transport result' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
        }),
        { headers: { 'content-type': 'application/json' } }
      )
  )
  const model = buildModel({ providerId: 'test', model: 'vision', effort: 'off', fetch: transport })
  const result = await generateText({ model: model.model, maxRetries: 0, prompt: 'Transport test' })
  expect(result.text).toBe('Transport result')
  expect(transport).toHaveBeenCalledTimes(1)
  expect(f.fallback).not.toHaveBeenCalled()
})

const responseUsage = {
  input_tokens: 10,
  output_tokens: 3,
  total_tokens: 13,
  input_tokens_details: { cached_tokens: 2 },
  output_tokens_details: { reasoning_tokens: 1 }
}
const message = {
  type: 'message',
  id: 'msg_test',
  role: 'assistant',
  content: [{ type: 'output_text', text: 'Transport result', annotations: [] }]
}
function response(output: unknown[] = [message]) {
  return { id: 'resp_test', object: 'response', created_at: 1, model: 'gpt-6.1-terra', status: 'completed', output, usage: responseUsage }
}
function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
}
function chatResponse() {
  return {
    id: 'chat_test',
    object: 'chat.completion',
    created: 1,
    model: 'test',
    choices: [{ index: 0, message: { role: 'assistant', content: 'Transport result' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 }
  }
}
function controlledTransport() {
  const requests: { url: string; body: Record<string, unknown> }[] = []
  const fetch: typeof globalThis.fetch = async (input, init) => {
    init?.signal?.throwIfAborted()
    const url = String(input)
    requests.push({ url, body: JSON.parse(String(init?.body)) })
    return jsonResponse(url.endsWith('/responses') ? response() : chatResponse())
  }
  return { requests, fetch }
}
const official = () => {
  f.row = { ...f.row, baseUrl: 'https://api.openai.com/v1', sendEffort: true }
}

it.each([
  ['gpt-6.1-terra', 'off', 'none', 8192],
  ['gpt-6.1-terra', 'low', 'low', 32768],
  ['gpt-6.1-terra', 'medium', 'medium', 32768],
  ['gpt-6.1-terra', 'high', 'high', 32768],
  ['gpt-6.1-terra', 'xhigh', 'xhigh', 32768],
  ['gpt-6.1-terra', 'openai-max', 'max', 65536],
  ['gpt-6.1-terra', 'max', 'high', 32768],
  ['gpt-6-astra', 'off', 'low', 32768],
  ['gpt-6.1-sol', 'minimal', 'low', 32768],
  ['gpt-6-sol', 'off', 'none', 8192],
  ['gpt-6-luna', 'xhigh', 'xhigh', 32768],
  ['gpt-5-pro', 'off', 'high', 32768]
])('uses native Responses for %s/%s without storage or an implicit summary', async (model, effort, wire, budget) => {
  official()
  const t = controlledTransport()
  const built = buildModel({ providerId: 'test', model: String(model), effort: effort as Effort, fetch: t.fetch })
  expect(t.requests).toHaveLength(0)
  const r = await generateText({
    model: built.model,
    providerOptions: built.providerOptions,
    maxOutputTokens: built.maxOutputTokens,
    maxRetries: 0,
    prompt: 'Public test'
  })
  expect(r.text).toBe('Transport result')
  expect(t.requests).toHaveLength(1)
  expect(t.requests[0].url).toBe('https://api.openai.com/v1/responses')
  expect(t.requests[0].body).toMatchObject({ max_output_tokens: budget, store: false, reasoning: { effort: wire } })
  expect(t.requests[0].body).not.toHaveProperty('max_tokens')
  expect(t.requests[0].body).not.toHaveProperty('max_completion_tokens')
  expect(t.requests[0].body.reasoning).not.toHaveProperty('summary')
  expect(f.usage).toHaveBeenCalledWith(
    'test',
    model,
    { inputTokens: 10, outputTokens: 3, cachedInputTokens: 2, reasoningTokens: 1 },
    null,
    expect.any(Number),
    opened
  )
})

it.each([
  ['gpt-5.6-terra', 'openai-max', 'max'],
  ['gpt-5.6-sol', 'off', 'none'],
  ['gpt-5.6-luna', 'xhigh', 'xhigh'],
  ['gpt-5.5', 'xhigh', 'xhigh'],
  ['gpt-5.4', 'off', 'none'],
  ['gpt-5.2', 'medium', 'medium'],
  ['gpt-5.1', 'off', 'none'],
  ['gpt-5', 'off', 'minimal'],
  ['gpt-5-2025-08-07', 'minimal', 'minimal'],
  ['gpt-4o', 'high', null],
  ['unknown-model', 'high', null]
])('lets the native Chat SDK serialize %s/%s', async (model, effort, wire) => {
  official()
  const t = controlledTransport()
  const built = buildModel({ providerId: 'test', model: String(model), effort: effort as Effort, fetch: t.fetch })
  await generateText({
    model: built.model,
    providerOptions: built.providerOptions,
    maxOutputTokens: built.maxOutputTokens,
    maxRetries: 0,
    prompt: 'Public test'
  })
  expect(t.requests[0].url).toBe('https://api.openai.com/v1/chat/completions')
  const body = t.requests[0].body
  expect(body).toHaveProperty(String(model).startsWith('gpt-5') ? 'max_completion_tokens' : 'max_tokens')
  expect(body).not.toHaveProperty(String(model).startsWith('gpt-5') ? 'max_tokens' : 'max_completion_tokens')
  if (wire) expect(body.reasoning_effort).toBe(wire)
  else expect(body).not.toHaveProperty('reasoning_effort')
})

it('disables explicit effort without injecting a default summary', async () => {
  official()
  f.row.sendEffort = false
  const t = controlledTransport()
  const built = buildModel({ providerId: 'test', model: 'gpt-6.1-terra', effort: 'openai-max', fetch: t.fetch })
  expect(built.effectiveEffort).toBeNull()
  await generateText({ model: built.model, providerOptions: built.providerOptions, maxRetries: 0, prompt: 'Public test' })
  expect(t.requests[0].body.store).toBe(false)
  expect(t.requests[0].body.reasoning ?? {}).not.toHaveProperty('effort')
  expect(t.requests[0].body.reasoning ?? {}).not.toHaveProperty('summary')
})

it.each(['openai', 'custom', 'deepseek', 'qwen'] as const)('keeps %s proxies on their existing compatible protocol', async (kind) => {
  f.row = { ...f.row, kind, baseUrl: 'https://proxy.example/v1', sendEffort: true }
  const t = controlledTransport()
  const built = buildModel({ providerId: 'test', model: 'gpt-6.1-terra', effort: 'high', fetch: t.fetch })
  await generateText({
    model: built.model,
    providerOptions: built.providerOptions,
    maxOutputTokens: built.maxOutputTokens,
    maxRetries: 0,
    prompt: 'Public test'
  })
  expect(t.requests[0].url).toBe('https://proxy.example/v1/chat/completions')
  expect(t.requests[0].body.max_tokens).toBe(32768)
  expect(t.requests[0].body).not.toHaveProperty('store')
  if (kind === 'qwen') expect(t.requests[0].body).toMatchObject({ enable_thinking: true, thinking_budget: 16384 })
  else expect(t.requests[0].body.reasoning_effort).toBe('high')
})

it('recognizes custom official configuration without rewriting the configured URL', async () => {
  official()
  f.row.kind = 'custom'
  f.row.baseUrl += '/'
  const t = controlledTransport()
  const built = buildModel({ providerId: 'test', model: 'gpt-6.1-terra', effort: 'high', fetch: t.fetch })
  await generateText({ model: built.model, providerOptions: built.providerOptions, maxRetries: 0, prompt: 'Public test' })
  expect(t.requests[0].url).toBe('https://api.openai.com/v1/responses')
})

function sse(events: unknown[]) {
  return new Response(events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join(''), {
    headers: { 'content-type': 'text/event-stream' }
  })
}
function textEvents() {
  return [
    { type: 'response.created', response: response() },
    { type: 'response.output_item.added', output_index: 0, item: message },
    { type: 'response.output_text.delta', item_id: 'msg_test', output_index: 0, content_index: 0, delta: 'Transport result' },
    { type: 'response.output_item.done', output_index: 0, item: message },
    { type: 'response.completed', response: response() }
  ]
}
it('consumes native Responses SSE and meters the provider usage', async () => {
  official()
  let body: Record<string, unknown> = {}
  const fetch: typeof globalThis.fetch = async (_input, init) => {
    body = JSON.parse(String(init?.body))
    return sse(textEvents())
  }
  const built = buildModel({ providerId: 'test', model: 'gpt-6.1-terra', effort: 'off', fetch })
  const r = streamText({
    model: built.model,
    providerOptions: built.providerOptions,
    maxOutputTokens: built.maxOutputTokens,
    maxRetries: 0,
    prompt: 'Public test'
  })
  expect(await r.text).toBe('Transport result')
  expect(body).toMatchObject({ stream: true, max_output_tokens: 8192, store: false, reasoning: { effort: 'none' } })
  expect(f.budget).toHaveBeenCalledTimes(1)
  expect(f.usage).toHaveBeenCalledTimes(1)
})

it('retains full tool and encrypted reasoning data on the second stateless Responses turn', async () => {
  official()
  const requests: Record<string, unknown>[] = []
  const reasoning = { type: 'reasoning', id: 'rs_test', encrypted_content: 'synthetic-encrypted-context', summary: [] }
  const call = {
    type: 'function_call',
    id: 'fc_test',
    call_id: 'call_test',
    name: 'lookup',
    arguments: '{"topic":"public"}',
    status: 'completed'
  }
  const fetch: typeof globalThis.fetch = async (_input, init) => {
    requests.push(JSON.parse(String(init?.body)))
    return requests.length === 1
      ? sse([
          { type: 'response.created', response: response([]) },
          { type: 'response.output_item.added', output_index: 0, item: reasoning },
          { type: 'response.output_item.done', output_index: 0, item: reasoning },
          { type: 'response.output_item.added', output_index: 1, item: { ...call, arguments: '' } },
          { type: 'response.function_call_arguments.delta', item_id: 'fc_test', output_index: 1, delta: call.arguments },
          { type: 'response.output_item.done', output_index: 1, item: call },
          { type: 'response.completed', response: response([reasoning, call]) }
        ])
      : sse(textEvents())
  }
  const built = buildModel({ providerId: 'test', model: 'gpt-6.1-terra', effort: 'high', fetch })
  const guard = vi.fn()
  const r = streamText({
    model: built.model,
    providerOptions: built.providerOptions,
    maxRetries: 0,
    prompt: 'Public test',
    stopWhen: stepCountIs(2),
    prepareStep: () => {
      guard()
      return {}
    },
    tools: { lookup: tool({ inputSchema: z.object({ topic: z.string() }), execute: async () => 'public-result' }) }
  })
  expect(await r.text).toBe('Transport result')
  expect(requests).toHaveLength(2)
  expect(requests[1].input).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ type: 'reasoning', encrypted_content: 'synthetic-encrypted-context' }),
      expect.objectContaining({ type: 'function_call', call_id: 'call_test', arguments: '{"topic":"public"}' }),
      expect.objectContaining({ type: 'function_call_output', call_id: 'call_test', output: 'public-result' })
    ])
  )
  expect((requests[1].input as { type: string }[]).some((i) => i.type === 'item_reference')).toBe(false)
  expect(guard).toHaveBeenCalledTimes(2)
  expect(f.budget).toHaveBeenCalledTimes(2)
  expect(f.usage).toHaveBeenCalledTimes(2)
})

it('checks the budget at execution rather than construction and blocks transport when exhausted', async () => {
  official()
  const t = controlledTransport()
  const built = buildModel({ providerId: 'test', model: 'gpt-6.1-terra', effort: 'high', fetch: t.fetch })
  expect(f.budget).not.toHaveBeenCalled()
  f.budget.mockImplementationOnce(() => {
    throw new Error('Controlled budget exhausted')
  })
  await expect(
    generateText({ model: built.model, providerOptions: built.providerOptions, prompt: 'Public test', maxRetries: 0 })
  ).rejects.toThrow('Controlled budget exhausted')
  expect(t.requests).toHaveLength(0)
  expect(f.usage).not.toHaveBeenCalled()
})

it('does not send an already aborted native request', async () => {
  official()
  const t = controlledTransport()
  const built = buildModel({ providerId: 'test', model: 'gpt-6.1-terra', effort: 'high', fetch: t.fetch })
  const controller = new AbortController()
  controller.abort(new Error('Controlled cancellation'))
  await expect(
    generateText({
      model: built.model,
      providerOptions: built.providerOptions,
      prompt: 'Public test',
      abortSignal: controller.signal,
      maxRetries: 0
    })
  ).rejects.toThrow('Controlled cancellation')
  expect(t.requests).toHaveLength(0)
  expect(f.usage).not.toHaveBeenCalled()
})

it('integration counts the exact Responses payload before generation and budgets inclusive output', async () => {
  official()
  f.row.modelCaps = JSON.stringify({ 'gpt-6.1-terra': { context: 8192 } })
  const calls: { url: string; body: Record<string, unknown> }[] = []
  const fetch: typeof globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) })
    return jsonResponse(String(url).endsWith('/input_tokens') ? { object: 'response.input_tokens', input_tokens: 7000 } : response())
  }
  const built = buildModel({ providerId: 'test', model: 'gpt-6.1-terra', effort: 'high', fetch })
  const planner = createContextPlanner(built.contextProfile!)
  const input = {
    system: 'Public system',
    messages: [
      {
        role: 'user' as const,
        content: [
          { type: 'text' as const, text: 'Public counted input' },
          { type: 'image' as const, image: new Uint8Array([1, 2, 3]), mediaType: 'image/png' }
        ]
      }
    ],
    tools: [{ name: 'lookup', description: 'Read only', parameters: { type: 'object', properties: { key: { type: 'string' } } } }],
    built
  }
  const model = built.withContextPlan?.({ planner, input: () => input, guard: () => {} }) ?? built.model
  const result = await generateText({
    model,
    system: input.system,
    messages: input.messages,
    tools: { lookup: tool({ description: 'Read only', inputSchema: z.object({ key: z.string() }) }) },
    providerOptions: built.providerOptions,
    maxOutputTokens: built.maxOutputTokens,
    maxRetries: 0
  })
  expect(result.text).toBe('Transport result')
  expect(calls.map((c) => c.url)).toEqual(['https://api.openai.com/v1/responses/input_tokens', 'https://api.openai.com/v1/responses'])
  const counted = calls[0].body,
    sent = calls[1].body
  expect(counted.input).toEqual(sent.input)
  expect(JSON.stringify(counted.input)).toContain('data:image/png;base64,AQID')
  expect(counted.tools).toEqual(sent.tools)
  expect(counted.reasoning).toEqual(sent.reasoning)
  expect(counted).not.toHaveProperty('stream')
  expect(sent.max_output_tokens).toBe(1192)
  expect(planner.records).toHaveLength(1)
  expect(planner.records[0].plan).toMatchObject({
    capabilitySource: 'provider_count',
    budgetState: 'verified',
    inputTotal: { state: 'exact', tokens: 7000 },
    tokenLedger: {
      system: { state: 'unknown' },
      images: { state: 'unknown' },
      reasoning: { state: 'exact', tokens: 0 },
      output: { state: 'exact', tokens: 1192 }
    }
  })
  expect(JSON.stringify(planner.records)).not.toContain('Public counted input')
})

it.each(['revoked', 'invalid-count', 'over-capacity', 'budget-exhausted'] as const)(
  'integration refuses generation after Responses count: %s',
  async (failure) => {
    official()
    f.row.modelCaps = JSON.stringify({ 'gpt-6.1-terra': { context: 8192 } })
    let revoked = false
    const urls: string[] = []
    const fetch: typeof globalThis.fetch = async (url) => {
      urls.push(String(url))
      if (!String(url).endsWith('/input_tokens')) return jsonResponse(response())
      if (failure === 'revoked') revoked = true
      if (failure === 'budget-exhausted')
        f.budget.mockImplementation(() => {
          throw new Error('BUDGET_EXCEEDED')
        })
      return jsonResponse({
        object: 'response.input_tokens',
        input_tokens: failure === 'invalid-count' ? null : failure === 'over-capacity' ? 9000 : 20
      })
    }
    const built = buildModel({ providerId: 'test', model: 'gpt-6.1-terra', effort: 'high', fetch })
    const planner = createContextPlanner(built.contextProfile!)
    const input = { system: 'Public', messages: [{ role: 'user' as const, content: 'Count first' }], built }
    const model =
      built.withContextPlan?.({
        planner,
        input: () => input,
        guard: () => {
          if (revoked) throw new Error('SCOPE_REVOKED')
        }
      }) ?? built.model
    await expect(
      generateText({
        model,
        system: input.system,
        messages: input.messages,
        providerOptions: built.providerOptions,
        maxOutputTokens: built.maxOutputTokens,
        maxRetries: 0
      })
    ).rejects.toThrow(
      failure === 'revoked'
        ? 'SCOPE_REVOKED'
        : failure === 'over-capacity'
          ? 'BUDGET_CANNOT_FIT'
          : failure === 'budget-exhausted'
            ? 'BUDGET_EXCEEDED'
            : 'BUDGET_UNVERIFIABLE'
    )
    expect(urls).toEqual(['https://api.openai.com/v1/responses/input_tokens'])
  }
)

it('integration repeats the exact count on an SDK transport retry and stops a newly oversized attempt', async () => {
  official()
  f.row.modelCaps = JSON.stringify({ 'gpt-6.1-terra': { context: 8192 } })
  const urls: string[] = []
  let count = 0,
    attempt = 0
  const fetch: typeof globalThis.fetch = async (url) => {
    urls.push(String(url))
    if (String(url).endsWith('/input_tokens'))
      return jsonResponse({ object: 'response.input_tokens', input_tokens: ++count === 1 ? 20 : 9000 })
    return new Response(JSON.stringify({ error: { message: 'temporary unavailable', type: 'server_error' } }), {
      status: 503,
      headers: { 'content-type': 'application/json' }
    })
  }
  const built = buildModel({ providerId: 'test', model: 'gpt-6.1-terra', effort: 'high', fetch })
  const planner = createContextPlanner(built.contextProfile!)
  const input = { system: 'Public', messages: [{ role: 'user' as const, content: 'Retry counted input' }], built }
  const model = built.withContextPlan!({ planner, input: () => ({ ...input, attempt: attempt++ }), guard: () => {} })
  await expect(
    generateText({
      model,
      system: input.system,
      messages: input.messages,
      providerOptions: built.providerOptions,
      maxOutputTokens: built.maxOutputTokens,
      maxRetries: 1
    })
  ).rejects.toThrow('BUDGET_CANNOT_FIT')
  expect(urls).toEqual([
    'https://api.openai.com/v1/responses/input_tokens',
    'https://api.openai.com/v1/responses',
    'https://api.openai.com/v1/responses/input_tokens'
  ])
  expect(planner.records.map((r) => [r.plan.attempt, r.plan.budgetState])).toEqual([
    [0, 'verified'],
    [1, 'cannot_fit']
  ])
})

it('integration synchronous previews refuse uncounted fit without external I/O', async () => {
  official()
  const { createModelRequest } = await import('../request')
  const request = createModelRequest({ providerId: 'test', model: 'gpt-6.1-terra', system: 'Public', prompt: 'Public', guard: () => {} })
  expect(() => request.preview()).toThrow('BUDGET_UNVERIFIABLE')
  expect(f.fallback).not.toHaveBeenCalled()
})

it('integration requires a live source guard before a structured provider count', async () => {
  official()
  const { createModelRequest } = await import('../request')
  f.fallback.mockImplementation(async () => {
    throw new Error('No external I/O authorized')
  })
  const request = createModelRequest({ providerId: 'test', model: 'gpt-6.1-terra', system: 'Public', prompt: 'Public' })
  await expect(request.generate('text')).rejects.toThrow('BUDGET_UNVERIFIABLE')
  expect(f.fallback).not.toHaveBeenCalled()
})

it('integration binds structured counts to the original database owner across the count await', async () => {
  official()
  const { createModelRequest } = await import('../request')
  const urls: string[] = []
  f.fallback.mockImplementation(async (url: unknown) => {
    urls.push(String(url))
    currentConnection = other
    return jsonResponse({ object: 'response.input_tokens', input_tokens: 20 })
  })
  const request = createModelRequest({ providerId: 'test', model: 'gpt-6.1-terra', system: 'Public', prompt: 'Public', guard: () => {} })
  await expect(request.generate('text')).rejects.toThrow('MODEL_REQUEST_LIFETIME_ENDED')
  expect(urls).toEqual(['https://api.openai.com/v1/responses/input_tokens'])
})

it('binds only the final Responses generation and its numbered tool evidence to the live plan', async () => {
  official()
  const evidenceId = '00000000-0000-7000-8000-000000000001',
    scope = 'wire-message',
    text = 'Selected native tool excerpt'
  const hash = (value: string) => createHash('sha256').update(value).digest('hex')
  const evidenceRef = { type: 'evidence' as const, evidenceId, contentHash: hash(text) }
  const witness = renderEvidenceWitness(evidenceId, 1, evidenceRef.contentHash, text)
  const evidence = [
    {
      key: evidenceId,
      text,
      versionId: 'selected-v1',
      unitId: 'unit-1',
      sourceSpans: [],
      citation: { messageId: scope, n: 1, evidenceRef, witness }
    }
  ]
  const messages: ModelMessage[] = [
    { role: 'user', content: 'Read the selected excerpt' },
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'read-1', toolName: 'lookup', input: {} }] },
    {
      role: 'tool',
      content: [{ type: 'tool-result', toolCallId: 'read-1', toolName: 'lookup', output: { type: 'json', value: { excerpt: witness } } }]
    }
  ]
  let prepared: PreparedModelEvidence | null = null
  const calls: { url: string; body: string }[] = [],
    sends: ModelPhysicalSend[] = []
  const built = buildModel({
    providerId: 'test',
    model: 'gpt-6.1-terra',
    effort: 'off',
    fetch: async (url, init) => {
      calls.push({ url: String(url), body: String(init?.body) })
      return jsonResponse(String(url).endsWith('/input_tokens') ? { object: 'response.input_tokens', input_tokens: 7000 } : response())
    },
    contextBudget: {
      prepared: () => prepared?.record ?? null,
      guard: () => {},
      complete(draft, count) {
        const record = planner.completeProviderCount(draft, count)
        prepared = { record, evidence, citationScopeId: scope }
        return record
      }
    },
    capture: {
      prepared: () => prepared,
      guard: () => {},
      beforePhysicalSend: (send) => {
        sends.push(send)
      }
    }
  })
  const planner = createContextPlanner(built.contextProfile!)
  prepared = {
    record: planner.prepareForProviderCount({ system: 'Public system', messages, evidence, built }),
    evidence,
    citationScopeId: scope
  }
  await generateText({
    model: built.model,
    system: 'Public system',
    messages,
    providerOptions: built.providerOptions,
    maxOutputTokens: built.maxOutputTokens,
    maxRetries: 0
  })
  expect(calls.map((item) => item.url)).toEqual(['https://api.openai.com/v1/responses/input_tokens', 'https://api.openai.com/v1/responses'])
  expect(sends).toHaveLength(1)
  expect(sends[0].bodyHash).toBe(hash(calls[1].body))
  expect(sends[0].record.providerRequestHash).toBe(hash(calls[0].body))
  expect(built.capture!.snapshot()).toHaveLength(1)
  const attempt = built.capture!.snapshot()[0]
  expect(attempt).toMatchObject({
    captureState: 'complete',
    matchState: 'verified',
    citationScopeId: scope,
    citationNos: [1],
    sendStatus: 'accepted',
    providerInputCount: { protocol: 'openai', serializedInputHash: sends[0].bodyHash },
    inputTotal: { state: 'exact', tokens: 7000 },
    evidence: [{ evidenceRef, occurrences: 1 }]
  })
  expect(ModelEvidenceAttemptSchema.safeParse(attempt).success).toBe(true)
})
