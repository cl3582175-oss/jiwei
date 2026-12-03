import { beforeEach, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { tool } from 'ai'

const f = vi.hoisted(() => ({
  model: 'claude-sonnet-4-5',
  capacity: 32768 as number | null,
  endpoint: 'https://api.anthropic.com/v1',
  allowed: true,
  tokens: 12000,
  countFailure: false,
  revoke: false,
  cancel: null as AbortController | null,
  responses: [] as string[],
  requests: [] as { url: string; serialized: string; body: Record<string, unknown> }[],
  checkBudget: vi.fn(),
  usage: vi.fn()
}))
vi.mock('electron', () => ({
  net: {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input),
        serialized = init!.body as string,
        body = JSON.parse(serialized)
      f.requests.push({ url, serialized, body })
      if (url.endsWith('/messages/count_tokens')) {
        if (f.revoke) f.allowed = false
        f.cancel?.abort(new Error('COUNT_CANCELED'))
        return new Response(JSON.stringify(f.countFailure ? {} : { input_tokens: f.tokens }), {
          headers: { 'content-type': 'application/json' }
        })
      }
      const text = f.responses.shift(),
        submit = text === undefined && (body.tools as { name: string }[] | undefined)?.some((entry) => entry.name === 'submit'),
        events = [
          {
            type: 'message_start',
            message: {
              id: 'counted-auxiliary',
              type: 'message',
              role: 'assistant',
              model: f.model,
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: f.tokens, output_tokens: 0 }
            }
          },
          {
            type: 'content_block_start',
            index: 0,
            content_block: submit ? { type: 'tool_use', id: 'submit-1', name: 'submit', input: {} } : { type: 'text', text: '' }
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: submit
              ? { type: 'input_json_delta', partial_json: '{"ok":true}' }
              : { type: 'text_delta', text: text ?? 'ANTHROPIC_NATIVE_COMPLETED' }
          },
          { type: 'content_block_stop', index: 0 },
          {
            type: 'message_delta',
            delta: { stop_reason: submit ? 'tool_use' : 'end_turn', stop_sequence: null },
            usage: { output_tokens: 4 }
          },
          { type: 'message_stop' }
        ]
      return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
        headers: { 'content-type': 'text/event-stream' }
      })
    }
  }
}))
vi.mock('../providers', () => ({
  getProviderRow: () => ({
    kind: 'anthropic',
    name: 'Controlled Anthropic count',
    baseUrl: f.endpoint,
    modelCaps: JSON.stringify(f.capacity === null ? {} : { [f.model]: { context: f.capacity } }),
    models: JSON.stringify([f.model]),
    sendEffort: true
  }),
  decryptKey: () => 'controlled-anthropic-key',
  learnOutputLimit: vi.fn()
}))
vi.mock('../../../db', () => {
  const opened = { open: true }
  return { getSqlite: () => opened }
})
vi.mock('../../settings', () => ({ getSettings: () => ({ language: 'en' }) }))
vi.mock('../../agent/usage', () => ({ checkBudget: f.checkBudget, recordUsage: f.usage }))
vi.mock('../../agent/context', () => ({ currentRun: () => null, withPurpose: (_purpose: string, run: () => unknown) => run() }))
vi.mock('electron-log/main', () => ({ default: { warn: vi.fn() } }))

import { createModelRequest } from '../request'
import { structured } from '../structured'
const sha = (text: string) => createHash('sha256').update(text).digest('hex'),
  guard = () => {
    if (!f.allowed) throw new Error('SOURCE_REVOKED')
  },
  options = () => ({
    providerId: 'controlled',
    model: f.model,
    system: 'Trusted system',
    prompt: 'SELECTED_ANTHROPIC_EVIDENCE',
    effort: 'off' as const,
    guard
  }),
  counts = () => f.requests.filter((request) => request.url.endsWith('/messages/count_tokens')),
  generations = () => f.requests.filter((request) => request.url.endsWith('/messages')),
  countInput = (body: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(body).filter(([key]) =>
        ['model', 'messages', 'system', 'tools', 'tool_choice', 'thinking', 'cache_control', 'output_config', 'speed'].includes(key)
      )
    )
beforeEach(() => {
  f.model = 'claude-sonnet-4-5'
  f.capacity = 32768
  f.endpoint = 'https://api.anthropic.com/v1'
  f.allowed = true
  f.tokens = 12000
  f.countFailure = false
  f.revoke = false
  f.cancel = null
  f.responses.length = f.requests.length = 0
  f.checkBudget.mockReset()
  f.usage.mockReset()
})

it('the public auxiliary owner counts Anthropic SDK native input and captures the final generation receipt', async () => {
  const request = createModelRequest(options())
  await expect(request.generate('text')).resolves.toMatchObject({ text: 'ANTHROPIC_NATIVE_COMPLETED' })
  expect(counts()).toHaveLength(1)
  expect(generations()).toHaveLength(1)
  expect(counts()[0].body).toEqual(countInput(generations()[0].body))
  const record = request.state.plans[0],
    attempt = request.state.transportAttempts[0]
  expect(record.providerInputCount).toEqual({ protocol: 'anthropic', serializedInputHash: sha(generations()[0].serialized) })
  expect(record.plan).toMatchObject({ capabilitySource: 'provider_count', inputTotal: { state: 'exact', tokens: 12000 } })
  expect(attempt.providerInputCount).toEqual(record.providerInputCount)
  expect(attempt.inputTotal).toEqual(record.plan.inputTotal)
  expect(record.plan.tokenLedger.tools.state).toBe('unknown')
  expect(f.checkBudget).toHaveBeenCalled()
  expect(f.usage).toHaveBeenCalledTimes(1)
})

it('structured submit and its JSON fallback each count their actual Anthropic schema and changed prompt', async () => {
  await expect(structured({ ...options(), schema: z.object({ ok: z.boolean() }) })).resolves.toEqual({ ok: true })
  expect(counts()[0].body).toEqual(countInput(generations()[0].body))
  expect(JSON.stringify(counts()[0].body.tools)).toContain('submit')
  f.requests.length = 0
  f.responses.push('No structured result', '{"ok":true}')
  await expect(structured({ ...options(), schema: z.object({ ok: z.boolean() }) })).resolves.toEqual({ ok: true })
  expect(counts()).toHaveLength(2)
  expect(generations()).toHaveLength(2)
  for (let index = 0; index < 2; index++) expect(counts()[index].body).toEqual(countInput(generations()[index].body))
  expect(generations()[0].serialized).not.toBe(generations()[1].serialized)
  expect(JSON.stringify(counts()[1].body.system)).toContain('JSON Schema')
})

it('an asynchronous Anthropic plan is not a generation receipt or permission for a later changed input', async () => {
  const request = createModelRequest(options()),
    planned = await request.plan({
      tools: { submit: tool({ inputSchema: z.object({ ok: z.boolean() }) }) },
      toolChoice: { type: 'tool', toolName: 'submit' }
    })
  expect(counts()).toHaveLength(1)
  expect(generations()).toHaveLength(0)
  expect(JSON.stringify(counts()[0].body.tools)).toContain('submit')
  expect(request.state.plans).toHaveLength(0)
  expect(request.state.transportAttempts).toHaveLength(0)
  expect(f.usage).not.toHaveBeenCalled()
  f.tokens = 13000
  await expect(request.generate('text')).resolves.toMatchObject({ text: 'ANTHROPIC_NATIVE_COMPLETED' })
  expect(counts()).toHaveLength(2)
  expect(generations()).toHaveLength(1)
  expect(request.state.plans[0].plan.id).not.toBe(planned.plan.id)
  expect(request.state.plans[0].plan.inputTotal).toMatchObject({ state: 'exact', tokens: 13000 })
})

it('recounts a shrunk reservation and binds the generation to that final output budget', async () => {
  f.capacity = 16384
  const request = createModelRequest(options())
  await expect(request.generate('text')).resolves.toMatchObject({ text: 'ANTHROPIC_NATIVE_COMPLETED' })
  expect(counts()).toHaveLength(2)
  expect(generations()).toHaveLength(1)
  expect(generations()[0].body.max_tokens).toBe(4384)
  expect(counts().map((entry) => entry.body)).toEqual([countInput(generations()[0].body), countInput(generations()[0].body)])
  expect(request.state.plans[0].providerInputCount?.serializedInputHash).toBe(sha(generations()[0].serialized))
})

it('keeps preview local and rejects an absent or asynchronous native-count guard', async () => {
  expect(() => createModelRequest(options()).preview()).toThrow('BUDGET_UNVERIFIABLE')
  for (const candidate of [undefined, (async () => {}) as () => void])
    await expect(createModelRequest({ ...options(), guard: candidate }).generate('text')).rejects.toThrow('BUDGET_UNVERIFIABLE')
  expect(f.requests).toEqual([])
})

it('counts against the existing physical-send cap and cannot start a second unapproved send', async () => {
  await expect(createModelRequest({ ...options(), maxPhysicalSends: 1 }).generate('text')).rejects.toThrow('MODEL_CALL_BUDGET_EXCEEDED')
  expect(counts()).toHaveLength(1)
  expect(generations()).toHaveLength(0)
  expect(f.usage).not.toHaveBeenCalled()
})

it.each(['unknown-capacity', 'proxy', 'unknown-model', 'thinking-on'] as const)(
  'unknown Anthropic admission stays at zero count and generation: %s',
  async (reason) => {
    if (reason === 'unknown-capacity') f.capacity = null
    if (reason === 'proxy') f.endpoint = 'https://proxy.invalid/v1'
    if (reason === 'unknown-model') f.model = 'claude-future-unknown'
    await expect(
      createModelRequest({ ...options(), ...(reason === 'thinking-on' ? { effort: 'high' as const } : {}) }).generate('text')
    ).rejects.toThrow('BUDGET_UNVERIFIABLE')
    expect(f.requests).toEqual([])
  }
)

it.each(['failed-count', 'revoked', 'canceled', 'cost'] as const)('a native count cannot become a generation after %s', async (failure) => {
  const ctrl = new AbortController()
  if (failure === 'failed-count') f.countFailure = true
  if (failure === 'revoked') f.revoke = true
  if (failure === 'canceled') f.cancel = ctrl
  if (failure === 'cost')
    f.checkBudget.mockImplementation(() => {
      if (counts().length) throw new Error('COST_LIMIT_REACHED')
    })
  await expect(createModelRequest({ ...options(), signal: ctrl.signal }).generate('text')).rejects.toThrow(
    failure === 'failed-count'
      ? 'BUDGET_UNVERIFIABLE'
      : failure === 'revoked'
        ? 'SOURCE_REVOKED'
        : failure === 'canceled'
          ? 'COUNT_CANCELED'
          : 'COST_LIMIT_REACHED'
  )
  expect(counts()).toHaveLength(1)
  expect(generations()).toHaveLength(0)
  expect(f.usage).not.toHaveBeenCalled()
})
