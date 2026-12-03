import { createHash } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { generateText } from 'ai'
import { createGoogleGenerativeAI } from '@ai-sdk/google'
import { resolveCaps } from '@shared/ai'
import { contextProfile, createContextPlanner } from '../contextPlan'
import { assertProviderInputCount, countGoogleInput } from '../providerInputCount'
import { createModelEvidenceCapture } from '../evidenceCapture'

const model = 'gemini-2.5-flash',
  endpoint = 'https://generativelanguage.googleapis.com/v1beta',
  url = `${endpoint}/models/${model}:streamGenerateContent?alt=sse`,
  hash = (text: string) => createHash('sha256').update(text).digest('hex')
function setup(capacity = 32768) {
  const profile = contextProfile({
    kind: 'google',
    baseUrl: endpoint,
    model,
    caps: resolveCaps(model, { [model]: { context: capacity } }, 'google')
  })
  const planner = createContextPlanner(profile)
  const input = {
    system: 'Trusted system',
    messages: [{ role: 'user' as const, content: 'Selected evidence' }],
    built: { maxOutputTokens: 8192 }
  }
  const draft = planner.prepareForProviderCount(input)
  const body = JSON.stringify({
    systemInstruction: { parts: [{ text: input.system }] },
    contents: [{ role: 'user', parts: [{ text: 'Selected evidence' }, { inlineData: { mimeType: 'image/png', data: 'AA==' } }] }],
    tools: [{ functionDeclarations: [{ name: 'read', parameters: { type: 'object', properties: { source: { type: 'string' } } } }] }],
    toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
    generationConfig: { maxOutputTokens: 8192, thinkingConfig: { thinkingBudget: 0, includeThoughts: false } }
  })
  const init = { method: 'POST', headers: { 'x-goog-api-key': 'controlled-key', 'content-type': 'application/json' }, body }
  return { planner, draft, body, init }
}
const response = (tokens: unknown) =>
  new Response(JSON.stringify({ totalTokens: tokens }), { headers: { 'content-type': 'application/json' } })

it('counts the actual installed Google SDK serialization without replacing its model or serializer', async () => {
  const { planner, draft } = setup(),
    shapes: unknown[] = []
  const provider = createGoogleGenerativeAI({
    apiKey: 'controlled-key',
    baseURL: endpoint,
    fetch: async (input, init) => {
      const body = JSON.parse(init!.body as string)
      shapes.push({ url: String(input), method: init?.method, bodyKeys: Object.keys(body), config: body.generationConfig })
      const counted = await countGoogleInput(input, init, { prepared: draft, guard: () => {}, transport: async () => response(321) })
      planner.completeProviderCount(draft, counted.count)
      return new Response(
        JSON.stringify({
          candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'SDK_COUNTED' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, totalTokenCount: 14 }
        }),
        { headers: { 'content-type': 'application/json' } }
      )
    }
  })
  let failure: unknown
  try {
    const result = await generateText({ model: provider(model), maxOutputTokens: 8192, maxRetries: 0, prompt: 'Selected evidence' })
    expect(result.text).toBe('SDK_COUNTED')
  } catch (error) {
    failure = error
  }
  expect(failure, JSON.stringify(shapes)).toBeUndefined()
  expect(planner.records).toHaveLength(1)
})

it('counts the complete native serialized request and keeps unattributed categories unknown', async () => {
  const { planner, draft, body, init } = setup(),
    guard = vi.fn(),
    transport = vi.fn(async () => response(321))
  const counted = await countGoogleInput(url, init, { prepared: draft, guard, transport })
  expect(transport).toHaveBeenCalledTimes(1)
  const [target, request] = transport.mock.calls[0] as unknown as [string, RequestInit]
  expect(target).toBe(`${endpoint}/models/${model}:countTokens`)
  expect(JSON.parse(request.body as string)).toEqual({ generateContentRequest: { model: `models/${model}`, ...JSON.parse(body) } })
  expect(new Headers(request.headers).get('x-goog-api-key')).toBe('controlled-key')
  expect(request.redirect).toBe('error')
  expect(counted.init.body).toBe(body)
  expect(counted.count.serializedInputHash).toBe(hash(body))
  expect(guard).toHaveBeenCalledTimes(2)
  const record = planner.completeProviderCount(draft, counted.count)
  expect(record.plan).toMatchObject({
    budgetState: 'verified',
    capabilitySource: 'provider_count',
    inputTotal: { state: 'exact', tokens: 321 }
  })
  expect(record.plan.tokenLedger.user.state).toBe('unknown')
  expect(record.plan.tokenLedger.images.state).toBe('unknown')
  expect(record.providerInputCount).toEqual({ protocol: 'google', serializedInputHash: hash(body) })
  expect(JSON.stringify(record)).not.toContain('Selected evidence')
  expect(JSON.stringify(record)).not.toContain('controlled-key')
  expect(() => planner.completeProviderCount(draft, counted.count)).toThrow('UNOWNED_PENDING_CONTEXT_PLAN')
})

it('synchronous preparation stays closed until a real provider count exists', () => {
  const { planner, draft } = setup()
  expect(draft.plan.budgetState).toBe('unverifiable')
  expect(planner.records).toEqual([])
  expect(() => planner.prepare({ system: 'System', messages: [{ role: 'user', content: 'hello' }], built: {} })).toThrow(
    'BUDGET_UNVERIFIABLE'
  )
})
it('copies only the output reservation from a real built model, never its SDK functions', () => {
  const { planner } = setup()
  const built = {
    maxOutputTokens: 8192,
    model: { doGenerate: async () => ({}) },
    providerOptions: { google: { thinkingConfig: { thinkingBudget: 0 } } }
  }
  const draft = planner.prepareForProviderCount({ system: 'System', messages: [{ role: 'user', content: 'hello' }], built })
  expect(draft.budget).toEqual({ maxOutputTokens: 8192, providerOptions: built.providerOptions })
  expect(draft.budget).not.toHaveProperty('model')
  expect(Object.isFrozen(built.providerOptions)).toBe(false)
})

it('recounts the final serialized output budget after shrinking it without truncating evidence', async () => {
  const { planner, draft, init } = setup(12288),
    transport = vi.fn(async () => response(8000))
  const counted = await countGoogleInput(url, init, { prepared: draft, guard: () => {}, transport })
  expect(transport).toHaveBeenCalledTimes(2)
  const finalBody = JSON.parse(counted.init.body as string)
  expect(finalBody.generationConfig.maxOutputTokens).toBe(4288)
  expect(finalBody.contents).toEqual(JSON.parse(init.body).contents)
  expect(finalBody.tools).toEqual(JSON.parse(init.body).tools)
  expect(JSON.parse((transport.mock.calls[1] as unknown as [string, RequestInit])[1].body as string).generateContentRequest).toEqual({
    model: `models/${model}`,
    ...finalBody
  })
  const record = planner.completeProviderCount(draft, counted.count)
  expect(record.plan.tokenLedger.output).toMatchObject({ state: 'exact', tokens: 4288 })
  expect(record.providerInputCount?.serializedInputHash).toBe(hash(counted.init.body as string))
})

it.each([null, undefined, -1, 1.5, '321', Number.MAX_SAFE_INTEGER + 1])(
  'rejects invalid provider totals without inventing zero: %s',
  async (tokens) => {
    const { draft, init } = setup()
    await expect(
      countGoogleInput(url, init, { prepared: draft, guard: () => {}, transport: vi.fn(async () => response(tokens)) })
    ).rejects.toThrow('BUDGET_UNVERIFIABLE')
  }
)

it('rejects unknown capacity, endpoints and mismatched models before disclosure', async () => {
  const { draft, init } = setup(),
    transport = vi.fn(async () => response(20))
  for (const target of [
    url.replace('https:', 'http:'),
    url.replace('googleapis.com', 'googleapis.com.invalid'),
    url.replace(model, 'other-model'),
    url + '&key=not-allowed'
  ])
    await expect(countGoogleInput(target, init, { prepared: draft, guard: () => {}, transport })).rejects.toThrow('BUDGET_UNVERIFIABLE')
  await expect(
    countGoogleInput(url, init, {
      prepared: {
        ...draft,
        plan: { ...draft.plan, contextCapacity: { state: 'unknown', value: null, unit: 'tokens', reasonCode: 'UNKNOWN' } }
      },
      guard: () => {},
      transport
    })
  ).rejects.toThrow('BUDGET_UNVERIFIABLE')
  expect(transport).not.toHaveBeenCalled()
})

it('does not turn copied counts or a different live plan into count authority', async () => {
  const { planner, draft, init } = setup(),
    other = setup()
  const counted = await countGoogleInput(url, init, { prepared: draft, guard: () => {}, transport: async () => response(20) })
  expect(() => assertProviderInputCount({ ...counted.count }, draft)).toThrow('UNOWNED_PROVIDER_INPUT_COUNT')
  expect(() => assertProviderInputCount(counted.count, other.draft)).toThrow('PROVIDER_INPUT_COUNT_OWNER_MISMATCH')
  expect(() => other.planner.completeProviderCount(other.draft, counted.count)).toThrow('PROVIDER_INPUT_COUNT_OWNER_MISMATCH')
  expect(() => planner.completeProviderCount({ ...draft }, counted.count)).toThrow('UNOWNED_PENDING_CONTEXT_PLAN')
})
it('rejects a post-count serialized body change at the actual send boundary', async () => {
  const { planner, draft, init } = setup()
  const counted = await countGoogleInput(url, init, { prepared: draft, guard: () => {}, transport: async () => response(20) })
  const record = planner.completeProviderCount(draft, counted.count),
    transport = vi.fn(async () => new Response('ok'))
  const capture = createModelEvidenceCapture({ prepared: () => ({ record, evidence: [] }), guard: () => {} })
  await expect(capture.wrap(transport, 'google')(url, { ...counted.init, body: counted.init.body + '\n' })).rejects.toThrow(
    'BUDGET_UNVERIFIABLE'
  )
  expect(transport).not.toHaveBeenCalled()
  expect(capture.snapshot()[0].sendStatus).toBe('rejected')
})

it('rechecks revocation and cancellation around the count request', async () => {
  const { draft, init } = setup(),
    ctrl = new AbortController(),
    transport = vi.fn(async () => response(20))
  await expect(
    countGoogleInput(url, init, {
      prepared: draft,
      guard: () => {
        throw new Error('SOURCE_REVOKED')
      },
      transport
    })
  ).rejects.toThrow('SOURCE_REVOKED')
  expect(transport).not.toHaveBeenCalled()
  const revoking = vi
    .fn()
    .mockImplementationOnce(() => {})
    .mockImplementation(() => {
      throw new Error('SOURCE_REVOKED')
    })
  await expect(countGoogleInput(url, init, { prepared: draft, guard: revoking, transport })).rejects.toThrow('SOURCE_REVOKED')
  expect(transport).toHaveBeenCalledTimes(1)
  await expect(
    countGoogleInput(
      url,
      { ...init, signal: ctrl.signal },
      {
        prepared: draft,
        guard: () => {},
        transport: async () => {
          ctrl.abort(new Error('USER_STOPPED'))
          return response(20)
        }
      }
    )
  ).rejects.toThrow('USER_STOPPED')
})

it('does not accept an asynchronous or absent live guard', async () => {
  const { draft, init } = setup(),
    transport = vi.fn(async () => response(20))
  await expect(countGoogleInput(url, init, { prepared: draft, guard: (async () => {}) as () => void, transport })).rejects.toThrow(
    'BUDGET_UNVERIFIABLE'
  )
  expect(transport).not.toHaveBeenCalled()
})

it('fails closed on count HTTP failure, sensitive network errors and a full context', async () => {
  const { draft, init } = setup(8192)
  for (const transport of [
    async () => new Response('PRIVATE_RESPONSE_BODY', { status: 403 }),
    async () => {
      throw new Error('PRIVATE_NETWORK_BODY')
    }
  ])
    await expect(countGoogleInput(url, init, { prepared: draft, guard: () => {}, transport })).rejects.toThrow(/^BUDGET_UNVERIFIABLE$/)
  await expect(countGoogleInput(url, init, { prepared: draft, guard: () => {}, transport: async () => response(8000) })).rejects.toThrow(
    'BUDGET_CANNOT_FIT'
  )
})
