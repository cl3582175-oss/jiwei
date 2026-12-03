import { beforeEach, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { tool } from 'ai'

const fixture = vi.hoisted(() => ({
  capacity: 32768,
  inputTokens: 12000,
  allowed: true,
  countFailure: false,
  countRevokes: false,
  finishes: [] as string[],
  outputs: [] as string[],
  requests: [] as { url: string; body: Record<string, unknown>; serialized: string }[],
  checkBudget: vi.fn(),
  usage: vi.fn()
}))
vi.mock('electron', () => ({
  net: {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input),
        serialized = init!.body as string,
        body = JSON.parse(serialized)
      fixture.requests.push({ url, body, serialized })
      if (url.includes(':countTokens')) {
        if (fixture.countRevokes) fixture.allowed = false
        return new Response(JSON.stringify(fixture.countFailure ? {} : { totalTokens: fixture.inputTokens }), {
          headers: { 'content-type': 'application/json' }
        })
      }
      const declarations = (body.tools as { functionDeclarations?: { name: string }[] }[] | undefined)?.flatMap(
        (tool) => tool.functionDeclarations ?? []
      )
      const text = fixture.outputs.shift(),
        parts =
          text !== undefined
            ? [{ text }]
            : declarations?.some((tool) => tool.name === 'submit')
              ? [{ functionCall: { name: 'submit', args: { ok: true }, id: 'controlled-submit' } }]
              : [{ text: 'NATIVE_REQUEST_COMPLETED' }]
      return new Response(
        'data: ' +
          JSON.stringify({
            candidates: [{ index: 0, content: { role: 'model', parts }, finishReason: fixture.finishes.shift() ?? 'STOP' }],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, totalTokenCount: 14 }
          }) +
          '\n\n',
        { headers: { 'content-type': 'text/event-stream' } }
      )
    }
  }
}))
vi.mock('../providers', () => ({
  getProviderRow: () => ({
    kind: 'google',
    name: 'Controlled native count',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    modelCaps: JSON.stringify({ 'gemini-2.5-flash': { context: fixture.capacity } }),
    models: '["gemini-2.5-flash"]',
    sendEffort: true
  }),
  decryptKey: () => 'controlled-native-key',
  learnOutputLimit: vi.fn()
}))
vi.mock('../../../db', () => {
  const opened = { open: true }
  return { getSqlite: () => opened }
})
vi.mock('../../settings', () => ({ getSettings: () => ({ language: 'zh-CN' }) }))
vi.mock('../../agent/usage', () => ({ checkBudget: fixture.checkBudget, recordUsage: fixture.usage }))
vi.mock('../../agent/context', () => ({ currentRun: () => null, withPurpose: (_purpose: string, run: () => unknown) => run() }))
vi.mock('electron-log/main', () => ({ default: { warn: vi.fn() } }))

import { createModelRequest } from '../request'
import { structured } from '../structured'
const sha = (text: string) => createHash('sha256').update(text).digest('hex'),
  guard = () => {
    if (!fixture.allowed) throw new Error('SOURCE_REVOKED')
  },
  options = () => ({
    providerId: 'controlled',
    model: 'gemini-2.5-flash',
    system: 'Trusted system',
    prompt: 'CONTROLLED_SELECTED_SOURCE',
    guard
  }),
  generations = () => fixture.requests.filter((request) => request.url.includes(':streamGenerateContent')),
  counts = () => fixture.requests.filter((request) => request.url.includes(':countTokens'))
beforeEach(() => {
  fixture.capacity = 32768
  fixture.inputTokens = 12000
  fixture.allowed = true
  fixture.countFailure = false
  fixture.countRevokes = false
  fixture.requests.length = fixture.finishes.length = fixture.outputs.length = 0
  fixture.checkBudget.mockReset()
  fixture.usage.mockReset()
})

it('native auxiliary generation counts the final SDK body and captures its own input total', async () => {
  const request = createModelRequest(options())
  await expect(request.generate('text')).resolves.toMatchObject({ text: 'NATIVE_REQUEST_COMPLETED' })
  expect(counts()).toHaveLength(1)
  expect(generations()).toHaveLength(1)
  const record = request.state.plans[0],
    attempt = request.state.transportAttempts[0]
  expect(record.plan).toMatchObject({ capabilitySource: 'provider_count', inputTotal: { state: 'exact', tokens: 12000 } })
  expect(record.providerInputCount?.serializedInputHash).toBe(sha(generations()[0].serialized))
  expect(attempt.inputTotal).toEqual(record.plan.inputTotal)
  expect(attempt.providerInputCount).toEqual(record.providerInputCount)
  expect(record.plan.tokenLedger.user.state).toBe('unknown')
  expect(fixture.checkBudget).toHaveBeenCalled()
})

it('native structured submission counts the actual native tool schema before generation', async () => {
  await expect(structured({ ...options(), schema: z.object({ ok: z.boolean() }) })).resolves.toEqual({ ok: true })
  expect(counts()).toHaveLength(1)
  expect(generations()).toHaveLength(1)
  const counted = counts()[0].body.generateContentRequest as Record<string, unknown>,
    sent = generations()[0].body
  expect(counted).toEqual({ model: 'models/gemini-2.5-flash', ...sent })
  expect(JSON.stringify(counted.tools)).toContain('submit')
  expect(JSON.stringify(counted.tools)).toContain('boolean')
})

it('native JSON fallback has a distinct count for its actual changed system and schema', async () => {
  fixture.outputs.push('No structured tool result', '{"ok":true}')
  await expect(structured({ ...options(), schema: z.object({ ok: z.boolean() }) })).resolves.toEqual({ ok: true })
  expect(counts()).toHaveLength(2)
  expect(generations()).toHaveLength(2)
  expect(sha(generations()[0].serialized)).not.toBe(sha(generations()[1].serialized))
  for (let i = 0; i < 2; i++)
    expect(counts()[i].body.generateContentRequest).toEqual({ model: 'models/gemini-2.5-flash', ...generations()[i].body })
  expect(JSON.stringify(generations()[1].body.systemInstruction)).toContain('JSON Schema')
})

it('local preview is still unknown and cannot make a count or generation request', () => {
  const request = createModelRequest(options())
  expect(() => request.preview()).toThrow('BUDGET_UNVERIFIABLE')
  expect(fixture.requests).toEqual([])
})

it('async planning counts the actual SDK tools and changed prompt without generating, capturing or recording usage', async () => {
  const request = createModelRequest(options())
  const plan = await request.plan({
    system: 'Changed planning system',
    prompt: 'Changed authorized selected text',
    tools: { submit: tool({ description: 'Submit the result', inputSchema: z.object({ ok: z.boolean() }) }) },
    toolChoice: { type: 'tool', toolName: 'submit' }
  })
  expect(plan.plan).toMatchObject({
    budgetState: 'verified',
    capabilitySource: 'provider_count',
    inputTotal: { state: 'exact', tokens: 12000 }
  })
  expect(counts()).toHaveLength(1)
  expect(generations()).toHaveLength(0)
  const { model: _model, ...wire } = counts()[0].body.generateContentRequest as Record<string, unknown>
  expect(JSON.stringify(wire)).toContain('Changed planning system')
  expect(JSON.stringify(wire)).toContain('Changed authorized selected text')
  expect(JSON.stringify(wire)).toContain('submit')
  expect(JSON.stringify(wire)).toContain('boolean')
  expect(plan.providerInputCount?.serializedInputHash).toBe(sha(JSON.stringify(wire)))
  expect(plan.plan.tokenLedger.user.state).toBe('unknown')
  expect(request.state.plans).toHaveLength(0)
  expect(request.state.transportAttempts).toHaveLength(0)
  expect(fixture.usage).not.toHaveBeenCalled()
})

it('a planning count never substitutes for the later generation count', async () => {
  const request = createModelRequest(options())
  const planned = await request.plan()
  fixture.inputTokens = 13000
  await expect(request.generate('text')).resolves.toMatchObject({ text: 'NATIVE_REQUEST_COMPLETED' })
  expect(counts()).toHaveLength(2)
  expect(generations()).toHaveLength(1)
  expect(request.state.plans).toHaveLength(1)
  expect(request.state.plans[0].plan.id).not.toBe(planned.plan.id)
  expect(request.state.plans[0].plan.inputTotal).toMatchObject({ state: 'exact', tokens: 13000 })
  expect(request.state.transportAttempts).toHaveLength(1)
})

it('an async plan cannot survive owner revocation during native counting', async () => {
  fixture.countRevokes = true
  const request = createModelRequest(options())
  await expect(request.plan()).rejects.toThrow('SOURCE_REVOKED')
  expect(counts()).toHaveLength(1)
  expect(generations()).toHaveLength(0)
  expect(request.state.plans).toHaveLength(0)
  expect(request.state.transportAttempts).toHaveLength(0)
  expect(fixture.usage).not.toHaveBeenCalled()
})

it('async planning also rechecks the cost gate after count and never opens a generation', async () => {
  fixture.checkBudget.mockImplementation(() => {
    if (counts().length) throw new Error('COST_LIMIT_REACHED')
  })
  const request = createModelRequest(options())
  await expect(request.plan()).rejects.toThrow('COST_LIMIT_REACHED')
  expect(counts()).toHaveLength(1)
  expect(generations()).toHaveLength(0)
  expect(request.state.plans).toHaveLength(0)
  expect(request.state.transportAttempts).toHaveLength(0)
  expect(fixture.usage).not.toHaveBeenCalled()
})

it('requires a synchronous live guard before native counting', async () => {
  for (const candidate of [undefined, (async () => {}) as () => void]) {
    await expect(createModelRequest({ ...options(), guard: candidate }).generate('text')).rejects.toThrow('BUDGET_UNVERIFIABLE')
  }
  expect(fixture.requests).toEqual([])
})

it('native count failure cannot start structured JSON fallback or a model generation', async () => {
  fixture.countFailure = true
  await expect(structured({ ...options(), schema: z.object({ ok: z.boolean() }) })).rejects.toThrow('BUDGET_UNVERIFIABLE')
  expect(counts()).toHaveLength(1)
  expect(generations()).toHaveLength(0)
})

it('source revocation while counting stops the later generation', async () => {
  fixture.countRevokes = true
  await expect(createModelRequest(options()).generate('text')).rejects.toThrow('SOURCE_REVOKED')
  expect(counts()).toHaveLength(1)
  expect(generations()).toHaveLength(0)
})

it('rechecks the cost gate after counting and before a later generation', async () => {
  fixture.checkBudget.mockImplementation(() => {
    if (counts().length) throw new Error('COST_LIMIT_REACHED')
  })
  await expect(createModelRequest(options()).generate('text')).rejects.toThrow('COST_LIMIT_REACHED')
  expect(counts()).toHaveLength(1)
  expect(generations()).toHaveLength(0)
})

it('a length retry recounts its larger output reservation', async () => {
  fixture.finishes.push('MAX_TOKENS', 'STOP')
  const request = createModelRequest(options())
  await expect(request.generate('text')).resolves.toMatchObject({ finishReason: 'stop' })
  expect(generations().map((request) => (request.body.generationConfig as { maxOutputTokens: number }).maxOutputTokens)).toEqual([
    8192, 16384
  ])
  expect(counts()).toHaveLength(2)
  expect(request.state.plans.map((record) => record.plan.attempt)).toEqual([0, 1])
})

it('does not pay to regenerate when the real count cannot increase a truncated output', async () => {
  fixture.capacity = 16384
  fixture.finishes.push('MAX_TOKENS')
  const request = createModelRequest(options())
  await expect(request.generate('text')).rejects.toMatchObject({ name: 'ModelOutputTruncated' })
  expect(generations()).toHaveLength(1)
  expect((generations()[0].body.generationConfig as { maxOutputTokens: number }).maxOutputTokens).toBe(4384)
  expect(request.state.transportAttempts).toHaveLength(1)
})

it('counts native preflight in the reviewed physical request cap and rejects generation before I/O when it is exhausted', async () => {
  const request = createModelRequest({ ...options(), maxPhysicalSends: 1 })
  await expect(request.generate('text')).rejects.toThrow('MODEL_CALL_BUDGET_EXCEEDED')
  expect(counts()).toHaveLength(1)
  expect(generations()).toHaveLength(0)
})
