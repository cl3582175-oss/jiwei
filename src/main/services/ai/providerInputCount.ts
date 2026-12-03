import { createHash } from 'node:crypto'
import { assertPreparedContextPlan, type ContextPlanRecord } from './contextPlan'
import { contextGenerationBudget, ModelBudgetError } from './modelContext'
import { freeze } from './representationEncoding'
import { countResponsesPayload } from './providerContext'

/** A provider's total is not an attribution to system/history/images/etc. The
 * receipt is live and request-owned; serializing it does not confer authority. */
export interface ProviderInputCount {
  protocol: 'google' | 'anthropic' | 'openai'
  model: string
  tokens: number
  serializedInputHash: string
  /** Hash of the exact Responses input_tokens request, excluding generation controls. */
  requestHash?: string
  budget: ContextPlanRecord['budget']
}
const owners = new WeakMap<ProviderInputCount, ContextPlanRecord>()
export function assertProviderInputCount(count: ProviderInputCount, prepared: ContextPlanRecord): void {
  const owner = owners.get(count)
  if (!owner) throw new Error('UNOWNED_PROVIDER_INPUT_COUNT')
  if (owner !== prepared) throw new Error('PROVIDER_INPUT_COUNT_OWNER_MISMATCH')
}
const unavailable = () => new ModelBudgetError('BUDGET_UNVERIFIABLE')
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
/** This first native-count admission is limited to the existing ordinary-chat
 * target whose default/disabled thinking semantics are known. A model family
 * name, proxy or future adaptive-thinking model is not a counting capability. */
export function supportsAnthropicInputCount(model: string): boolean {
  return /^claude-sonnet-4-5(?:-20250929)?$/.test(model)
}

/** Count the SDK's final native JSON, not a second serializer of ModelMessage.
 * Google accepts the entire GenerateContentRequest, including system, schemas,
 * tools, media and generation config. No prompt, key or response is retained.
 * Unknown capacity and output semantics are rejected before even counting.
 * https://aistudio.google.com/api-reference/tokens/count-tokens */
export async function countGoogleInput(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  options: { prepared: ContextPlanRecord; guard(): void; transport: typeof globalThis.fetch }
): Promise<{ input: RequestInfo | URL; init: RequestInit; count: ProviderInputCount }> {
  const { prepared } = options
  const capacity = prepared.plan.contextCapacity,
    output = prepared.plan.tokenLedger.output,
    reasoning = prepared.plan.tokenLedger.reasoning
  if (
    prepared.pendingProviderInputCount !== 'google' ||
    capacity.state !== 'known' ||
    output.state !== 'exact' ||
    output.tokens < 1 ||
    reasoning.state !== 'exact' ||
    reasoning.tokens !== 0 ||
    typeof options.guard !== 'function'
  )
    throw unavailable()
  let target: URL, body: Record<string, unknown>
  try {
    target = new URL(input instanceof Request ? input.url : input.toString())
    if (
      target.origin !== 'https://generativelanguage.googleapis.com' ||
      target.username ||
      target.password ||
      target.hash ||
      !['', '?alt=sse'].includes(target.search) ||
      (target.pathname !== `/v1beta/models/${prepared.model}:streamGenerateContent` &&
        target.pathname !== `/v1beta/models/${prepared.model}:generateContent`) ||
      init?.method?.toUpperCase() !== 'POST' ||
      typeof init.body !== 'string' ||
      Buffer.byteLength(init.body) > 16 * 1024 * 1024
    )
      throw unavailable()
    const parsed: unknown = JSON.parse(init.body)
    if (!object(parsed) || !Array.isArray(parsed.contents) || !object(parsed.generationConfig)) throw unavailable()
    body = parsed
    if (
      parsed.model !== undefined ||
      parsed.generationConfig.maxOutputTokens !== output.tokens ||
      (parsed.generationConfig.candidateCount !== undefined && parsed.generationConfig.candidateCount !== 1)
    )
      throw unavailable()
  } catch {
    throw unavailable()
  }
  const signal = init.signal ?? (input instanceof Request ? input.signal : undefined)
  const headers = new Headers(init.headers)
  const generationInit: RequestInit = { ...init, method: 'POST', signal }
  const guard = () => {
    signal?.throwIfAborted()
    const result: unknown = options.guard()
    if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
      void Promise.resolve(result).catch(() => {})
      throw unavailable()
    }
  }
  const countTarget = `${target.origin}/v1beta/models/${prepared.model}:countTokens`
  let serialized = init.body
  // A reduced output/thinking budget changes the final serialized request. Count
  // that exact request again; never reuse a count from the superseded body.
  for (let attempt = 0; attempt < 3; attempt++) {
    guard()
    let response: Response, result: unknown
    try {
      response = await options.transport(countTarget, {
        method: 'POST',
        headers: new Headers(headers),
        body: JSON.stringify({ generateContentRequest: { model: `models/${prepared.model}`, ...body } }),
        signal,
        redirect: 'error'
      })
      if (!response.ok) {
        await response.body?.cancel()
        throw unavailable()
      }
      result = await response.json()
    } catch {
      guard()
      throw unavailable()
    }
    guard()
    if (!object(result) || !Number.isSafeInteger(result.totalTokens) || (result.totalTokens as number) < 0) throw unavailable()
    const tokens = result.totalTokens as number,
      budget = contextGenerationBudget(capacity.value, tokens, prepared.budget, 0),
      config = body.generationConfig as Record<string, unknown>,
      revised: Record<string, unknown> = { ...config, maxOutputTokens: budget.maxOutputTokens }
    const thinking = budget.providerOptions?.google?.thinkingConfig
    if (object(thinking)) revised.thinkingConfig = { ...(object(config.thinkingConfig) ? config.thinkingConfig : {}), ...thinking }
    const nextBody = { ...body, generationConfig: revised },
      next = JSON.stringify(nextBody)
    if (next !== serialized) {
      serialized = next
      body = nextBody
      continue
    }
    const count = freeze({ protocol: 'google' as const, model: prepared.model, tokens, serializedInputHash: hash(serialized), budget })
    owners.set(count, prepared)
    return { input: target.toString(), init: { ...generationInit, headers: new Headers(headers), body: serialized }, count }
  }
  throw unavailable()
}

/** Official Messages count fields preserve the complete native input, including
 * nested media, schemas, cache controls and tool results. Generation-only
 * controls are checked explicitly; unknown fields are never silently dropped.
 * https://platform.claude.com/docs/en/api/messages/count_tokens */
export async function countAnthropicInput(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  options: { prepared: ContextPlanRecord; guard(): void; transport: typeof globalThis.fetch }
): Promise<{ input: RequestInfo | URL; init: RequestInit; count: ProviderInputCount }> {
  const { prepared } = options,
    capacity = prepared.plan.contextCapacity,
    output = prepared.plan.tokenLedger.output,
    reasoning = prepared.plan.tokenLedger.reasoning
  assertPreparedContextPlan(prepared)
  if (
    prepared.pendingProviderInputCount !== 'anthropic' ||
    !supportsAnthropicInputCount(prepared.model) ||
    capacity.state !== 'known' ||
    output.state !== 'exact' ||
    output.tokens < 1 ||
    reasoning.state !== 'exact' ||
    reasoning.tokens !== 0 ||
    typeof options.guard !== 'function'
  )
    throw unavailable()
  const countFields = new Set([
      'model',
      'messages',
      'system',
      'tools',
      'tool_choice',
      'thinking',
      'cache_control',
      'output_config',
      'speed'
    ]),
    controls = new Set(['max_tokens', 'stream', 'temperature', 'top_p', 'top_k', 'stop_sequences', 'metadata', 'service_tier'])
  let target: URL, body: Record<string, unknown>
  try {
    target = new URL(input instanceof Request ? input.url : input.toString())
    if (
      target.origin !== 'https://api.anthropic.com' ||
      target.username ||
      target.password ||
      target.search ||
      target.hash ||
      target.pathname !== '/v1/messages' ||
      init?.method?.toUpperCase() !== 'POST' ||
      typeof init.body !== 'string' ||
      Buffer.byteLength(init.body) > 16 * 1024 * 1024
    )
      throw unavailable()
    const parsed: unknown = JSON.parse(init.body)
    if (!object(parsed) || !Array.isArray(parsed.messages) || !parsed.messages.length || parsed.model !== prepared.model)
      throw unavailable()
    body = parsed
    if (Object.keys(body).some((key) => !countFields.has(key) && !controls.has(key)) || body.max_tokens !== output.tokens)
      throw unavailable()
    if (body.stream !== undefined && typeof body.stream !== 'boolean') throw unavailable()
    for (const key of ['temperature', 'top_p'])
      if (body[key] !== undefined && (typeof body[key] !== 'number' || !Number.isFinite(body[key]) || body[key] < 0 || body[key] > 1))
        throw unavailable()
    if (body.top_k !== undefined && (!Number.isSafeInteger(body.top_k) || (body.top_k as number) < 1)) throw unavailable()
    if (
      body.stop_sequences !== undefined &&
      (!Array.isArray(body.stop_sequences) || body.stop_sequences.some((value) => typeof value !== 'string'))
    )
      throw unavailable()
    if (
      body.metadata !== undefined &&
      (!object(body.metadata) ||
        Object.keys(body.metadata).some((key) => key !== 'user_id') ||
        (body.metadata.user_id !== undefined && (typeof body.metadata.user_id !== 'string' || body.metadata.user_id.length > 256)))
    )
      throw unavailable()
    if (body.service_tier !== undefined && !['auto', 'standard_only'].includes(body.service_tier as string)) throw unavailable()
    if (
      body.thinking !== undefined &&
      (!object(body.thinking) || body.thinking.type !== 'disabled' || Object.keys(body.thinking).some((key) => key !== 'type'))
    )
      throw unavailable()
    if (body.speed !== undefined && body.speed !== 'standard') throw unavailable()
    if (
      body.output_config !== undefined &&
      (!object(body.output_config) ||
        Object.keys(body.output_config).some((key) => key !== 'format') ||
        (body.output_config.format !== undefined &&
          (!object(body.output_config.format) ||
            body.output_config.format.type !== 'json_schema' ||
            !object(body.output_config.format.schema) ||
            Object.keys(body.output_config.format).some((key) => !['type', 'schema'].includes(key)))))
    )
      throw unavailable()
  } catch {
    throw unavailable()
  }
  const signal = init.signal ?? (input instanceof Request ? input.signal : undefined),
    headers = new Headers(init.headers),
    guard = () => {
      signal?.throwIfAborted()
      const checked: unknown = options.guard()
      if (checked && typeof (checked as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(checked).catch(() => {})
        throw unavailable()
      }
    }
  let serialized = init.body
  for (let attempt = 0; attempt < 3; attempt++) {
    guard()
    let response: Response, result: unknown
    try {
      response = await options.transport(`${target.origin}/v1/messages/count_tokens`, {
        method: 'POST',
        headers: new Headers(headers),
        signal,
        redirect: 'error',
        body: JSON.stringify(Object.fromEntries(Object.entries(body).filter(([key]) => countFields.has(key))))
      })
      if (!response.ok) {
        await response.body?.cancel()
        throw unavailable()
      }
      result = await response.json()
    } catch {
      guard()
      throw unavailable()
    }
    guard()
    if (!object(result) || !Number.isSafeInteger(result.input_tokens) || (result.input_tokens as number) < 0) throw unavailable()
    const tokens = result.input_tokens as number,
      budget = contextGenerationBudget(capacity.value, tokens, prepared.budget, 0)
    if (body.max_tokens !== budget.maxOutputTokens) {
      body = { ...body, max_tokens: budget.maxOutputTokens }
      serialized = JSON.stringify(body)
      continue
    }
    const count = freeze({ protocol: 'anthropic' as const, model: prepared.model, tokens, serializedInputHash: hash(serialized), budget })
    owners.set(count, prepared)
    return {
      input: target.toString(),
      init: { ...init, method: 'POST', headers: new Headers(headers), signal, redirect: 'error', body: serialized },
      count
    }
  }
  throw unavailable()
}

/** OpenAI excludes generation-only controls from input_tokens. The count remains
 * valid when fitting max_output_tokens; bind the final generation bytes separately. */
export async function countOpenAIInput(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  options: { prepared: ContextPlanRecord; guard(): void; transport: typeof globalThis.fetch }
): Promise<{ input: RequestInfo | URL; init: RequestInit; count: ProviderInputCount }> {
  const { prepared } = options
  assertPreparedContextPlan(prepared)
  const capacity = prepared.plan.contextCapacity,
    output = prepared.plan.tokenLedger.output,
    reasoning = prepared.plan.tokenLedger.reasoning
  if (
    prepared.pendingProviderInputCount !== 'openai' ||
    capacity.state !== 'known' ||
    output.state !== 'exact' ||
    output.tokens < 1 ||
    reasoning.state !== 'exact' ||
    reasoning.tokens !== 0 ||
    typeof options.guard !== 'function'
  )
    throw unavailable()
  const result = await countResponsesPayload(input, init, prepared.model, output.tokens, options.guard, options.transport)
  let budget: ContextPlanRecord['budget'] = {}
  try {
    budget = contextGenerationBudget(capacity.value, result.tokens, prepared.budget, 0)
  } catch (error) {
    // The planner records the exact oversized count and rejects generation.
    if (!(error instanceof ModelBudgetError) || error.code !== 'BUDGET_CANNOT_FIT') throw error
  }
  const serialized = budget.maxOutputTokens
    ? JSON.stringify({ ...result.body, max_output_tokens: budget.maxOutputTokens })
    : String(result.init.body)
  const count = freeze({
    protocol: 'openai' as const,
    model: prepared.model,
    tokens: result.tokens,
    requestHash: result.requestHash,
    serializedInputHash: hash(serialized),
    budget
  })
  owners.set(count, prepared)
  return { input: result.url, init: { ...result.init, body: serialized }, count }
}
