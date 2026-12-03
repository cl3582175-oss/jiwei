import { createHash } from 'node:crypto'
import type { ContextPlanInput, ContextPlanRecord, createContextPlanner } from './contextPlan'
import { ModelBudgetError } from './modelContext'

export interface ContextPlanBinding {
  planner: ReturnType<typeof createContextPlanner>
  input: () => ContextPlanInput
  guard: () => void
  onPlan?: (record: ContextPlanRecord) => void
}

/** Count only the documented Responses input fields from the final SDK payload.
 * https://developers.openai.com/api/docs/guides/token-counting */
export async function countResponsesPayload(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  model: string,
  maxOutputTokens: number,
  guard: () => void,
  transport: typeof globalThis.fetch
) {
  const url = input instanceof Request ? input.url : String(input)
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
  const assertCurrent = () => {
    signal?.throwIfAborted()
    const checked: unknown = guard()
    if (checked && typeof (checked as PromiseLike<unknown>).then === 'function') {
      void Promise.resolve(checked).catch(() => {})
      throw new ModelBudgetError('BUDGET_UNVERIFIABLE')
    }
  }
  if (
    url !== 'https://api.openai.com/v1/responses' ||
    init?.method?.toUpperCase() !== 'POST' ||
    typeof init.body !== 'string' ||
    Buffer.byteLength(init.body) > 16 * 1024 * 1024
  )
    throw new ModelBudgetError('BUDGET_UNVERIFIABLE')
  let body: Record<string, unknown>
  try {
    body = JSON.parse(init.body)
    if (
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      body.model !== model ||
      !body.input ||
      (body.max_output_tokens !== undefined && body.max_output_tokens !== maxOutputTokens)
    )
      throw new Error('Invalid Responses input')
  } catch {
    throw new ModelBudgetError('BUDGET_UNVERIFIABLE')
  }
  const fields = [
    'model',
    'input',
    'instructions',
    'tools',
    'tool_choice',
    'parallel_tool_calls',
    'reasoning',
    'text',
    'personality',
    'truncation'
  ]
  if (body.previous_response_id || body.conversation || body.prompt || body.context_management || body.truncation === 'auto')
    throw new ModelBudgetError('BUDGET_UNVERIFIABLE')
  const controls = [
    'temperature',
    'top_p',
    'max_output_tokens',
    'max_tool_calls',
    'metadata',
    'store',
    'user',
    'service_tier',
    'include',
    'prompt_cache_key',
    'prompt_cache_options',
    'prompt_cache_retention',
    'safety_identifier',
    'top_logprobs',
    'stream',
    'stream_options'
  ]
  if (Object.keys(body).some((key) => !fields.includes(key) && !controls.includes(key))) throw new ModelBudgetError('BUDGET_UNVERIFIABLE')
  const serialized = JSON.stringify(Object.fromEntries(fields.filter((key) => body[key] !== undefined).map((key) => [key, body[key]])))
  const requestHash = createHash('sha256').update(serialized).digest('hex')
  const countSignal = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(30_000)])
  const headers = new Headers(init.headers)
  assertCurrent()
  try {
    const response = await transport('https://api.openai.com/v1/responses/input_tokens', {
      method: 'POST',
      headers: new Headers(headers),
      signal: countSignal,
      redirect: 'error',
      body: serialized
    })
    assertCurrent()
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error('Count unavailable')
    }
    const result = (await response.json()) as { object?: unknown; input_tokens?: unknown }
    assertCurrent()
    if (result.object !== 'response.input_tokens' || !Number.isSafeInteger(result.input_tokens) || Number(result.input_tokens) < 0)
      throw new Error('Count unavailable')
    return {
      url,
      init: { ...init, method: 'POST', headers, signal, redirect: 'error' as const },
      body,
      tokens: Number(result.input_tokens),
      requestHash
    }
  } catch {
    assertCurrent()
    throw new ModelBudgetError('BUDGET_UNVERIFIABLE')
  }
}
