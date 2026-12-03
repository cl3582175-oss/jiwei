import { getSqlite } from '../../db'
import { net } from 'electron'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { createOpenAI } from '@ai-sdk/openai'
import { createAnthropic } from '@ai-sdk/anthropic'
import { createGoogleGenerativeAI } from '@ai-sdk/google'
import { wrapLanguageModel, type streamText, type LanguageModel, type LanguageModelMiddleware } from 'ai'
import { checkBudget, recordUsage } from '../agent/usage'
import { currentRun } from '../agent/context'
import {
  PROVIDER_PRESETS,
  resolveCaps,
  normalizeEffort,
  resolveModelPolicy,
  type Effort,
  type LegacyEffort,
  type ProviderKind
} from '@shared/ai'
import { assertPreparedContextPlan, contextProfile, type ContextModelProfile, type ContextPlanRecord } from './contextPlan'
import { countAnthropicInput, countGoogleInput, countOpenAIInput, type ProviderInputCount } from './providerInputCount'
import { ModelBudgetError } from './modelContext'
import type { ContextPlanBinding } from './providerContext'
import { decryptKey, getProviderRow } from './providers'
import { createModelEvidenceCapture, type ModelEvidenceCapture, type ModelEvidenceCaptureOptions } from './evidenceCapture'

// 由服务商配置构建 AI SDK 模型，并把统一的“思考强度”映射为各家参数。

export interface ModelRequest {
  providerId: string
  model: string
  effort: Effort
  responseFormat?: 'json_object'
  /** 后台来源处理可在每次 SDK 尝试前复核授权。 */
  fetch?: typeof globalThis.fetch
  capture?: ModelEvidenceCaptureOptions
  /** The chat owner supplies and finalizes a pending plan around native counts.
   * No count request is sent without the same live authorization/cost guard. */
  contextBudget?: {
    prepared(): ContextPlanRecord | null
    complete(draft: ContextPlanRecord, count: ProviderInputCount): ContextPlanRecord
    onCountCannotFit?(draft: ContextPlanRecord): void
    guard(): void
  }
}

export interface BuiltModel {
  model: LanguageModel
  contextProfile?: ContextModelProfile
  capture?: ModelEvidenceCapture
  effectiveEffort: Effort | null
  /** 传给 streamText 的服务商专用参数 */
  providerOptions?: Parameters<typeof streamText>[0]['providerOptions']
  /** 思考模式下最大输出需要放宽 */
  maxOutputTokens?: number
  /** A request-scoped transport bound to the selected input and its live guard. */
  withContextPlan?: (binding: ContextPlanBinding) => LanguageModel
}

/** The exact endpoint and model determine the level that will appear on the wire. */
export function resolveTargetPolicy(
  provider: Pick<ReturnType<typeof getProviderRow>, 'kind' | 'baseUrl' | 'sendEffort'>,
  target: Pick<ModelRequest, 'model' | 'effort'>
) {
  const policy = resolveModelPolicy(
    { kind: provider.kind as ProviderKind, baseUrl: provider.baseUrl, sendEffort: provider.sendEffort },
    target.model
  )
  return { policy, effectiveEffort: normalizeEffort(policy, target.effort) }
}

/** Compatible adapters retain their original output/thinking budget mapping. */
function clampEffort(kind: ProviderKind, effort: Effort): LegacyEffort {
  const preset = PROVIDER_PRESETS[kind]
  return normalizeEffort({ api: preset.style, efforts: preset.efforts, effortStatus: 'enabled' }, effort) as LegacyEffort
}

const ANTHROPIC_BUDGET: Record<LegacyEffort, number> = { off: 0, low: 2048, medium: 8192, high: 24576, max: 63999 }
const GEMINI_BUDGET: Record<LegacyEffort, number> = { off: 0, low: 1024, medium: 8192, high: 24576, max: -1 }
const QWEN_BUDGET: Record<LegacyEffort, number> = { off: 0, low: 1024, medium: 4096, high: 16384, max: 38912 }
const OPENAI_EFFORT: Record<LegacyEffort, string> = { off: 'minimal', low: 'low', medium: 'medium', high: 'high', max: 'high' }

export function supportsDeepSeekJsonOutput(
  provider: Pick<ReturnType<typeof getProviderRow>, 'kind' | 'baseUrl' | 'sendEffort'>,
  target: Pick<ModelRequest, 'model' | 'effort'>
): boolean {
  return (
    provider.kind === 'deepseek' &&
    provider.sendEffort &&
    ['https://api.deepseek.com', 'https://api.deepseek.com/v1'].includes(provider.baseUrl.replace(/\/+$/u, '')) &&
    target.model === 'deepseek-flash' &&
    target.effort === 'off'
  )
}

/** OpenAI 兼容接口的请求体扩展（按服务商注入思考参数） */
function compatibleBody(kind: ProviderKind, effort: LegacyEffort, sendEffort: boolean): Record<string, unknown> {
  if (!sendEffort) return {}
  switch (kind) {
    case 'deepseek':
      // 官方：thinking.type 开关 + reasoning_effort（low / high / max）
      return effort === 'off' ? { thinking: { type: 'disabled' } } : { thinking: { type: 'enabled' }, reasoning_effort: effort }
    case 'qwen':
      return effort === 'off' ? { enable_thinking: false } : { enable_thinking: true, thinking_budget: QWEN_BUDGET[effort] }
    case 'openai':
      return { reasoning_effort: OPENAI_EFFORT[effort] }
    case 'zhipu':
      return { thinking: { type: effort === 'off' ? 'disabled' : 'enabled' } }
    default:
      return effort === 'off' ? {} : { reasoning_effort: effort === 'max' ? 'high' : effort }
  }
}

type ProviderUsage = {
  inputTokens: { total?: number; cacheRead?: number }
  outputTokens: { total?: number; reasoning?: number }
}
const toUsage = (u: ProviderUsage) => ({
  inputTokens: u.inputTokens.total ?? 0,
  outputTokens: u.outputTokens.total ?? 0,
  reasoningTokens: u.outputTokens.reasoning ?? 0,
  cachedInputTokens: u.inputTokens.cacheRead ?? 0
})

/**
 * 记账与费用上限（v0.7）：每次请求前检查上限，结束后按服务商返回的 token 数记一条。
 * 流式请求的回调可能不在原来的异步上下文里，所以在发起时取出当前运行。
 */
function meter(providerId: string, model: string): LanguageModelMiddleware {
  return {
    wrapGenerate: async ({ doGenerate }) => {
      checkBudget()
      const run = currentRun(),
        connection = getSqlite()
      const t0 = Date.now()
      const result = await doGenerate()
      recordUsage(providerId, model, toUsage(result.usage), run, Date.now() - t0, connection)
      return result
    },
    wrapStream: async ({ doStream }) => {
      checkBudget()
      const run = currentRun(),
        connection = getSqlite()
      const t0 = Date.now()
      const result = await doStream()
      const stream = result.stream.pipeThrough(
        new TransformStream({
          transform(part, controller) {
            if (part.type === 'finish') recordUsage(providerId, model, toUsage(part.usage), run, Date.now() - t0, connection)
            controller.enqueue(part)
          }
        })
      )
      return { ...result, stream }
    }
  }
}

type RequestTransport = Pick<ModelRequest, 'fetch' | 'capture' | 'contextBudget'>

function countedFetch(
  owner: NonNullable<ModelRequest['contextBudget']>,
  transport: typeof globalThis.fetch,
  generation: typeof globalThis.fetch
): typeof globalThis.fetch {
  return async (input, init) => {
    const draft = owner.prepared()
    if (!draft || draft.providerInputCount) throw new ModelBudgetError('BUDGET_UNVERIFIABLE')
    assertPreparedContextPlan(draft)
    if (!draft.pendingProviderInputCount) {
      if (draft.plan.budgetState !== 'verified' || draft.plan.capabilitySource === 'provider_count')
        throw new ModelBudgetError('BUDGET_UNVERIFIABLE')
      return generation(input, init)
    }
    const guard = () => {
      const checked: unknown = owner.guard()
      if (checked && typeof (checked as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(checked).catch(() => {})
        throw new ModelBudgetError('BUDGET_UNVERIFIABLE')
      }
      checkBudget()
    }
    const count = { google: countGoogleInput, anthropic: countAnthropicInput, openai: countOpenAIInput }[draft.pendingProviderInputCount]
    try {
      const counted = await count(input, init, { prepared: draft, guard, transport })
      guard()
      if (owner.prepared() !== draft) throw new ModelBudgetError('BUDGET_UNVERIFIABLE')
      const record = owner.complete(draft, counted.count)
      guard()
      if (
        owner.prepared() !== record ||
        record.plan.budgetState !== 'verified' ||
        record.providerInputCount?.serializedInputHash !== counted.count.serializedInputHash
      )
        throw new ModelBudgetError('BUDGET_UNVERIFIABLE')
      return generation(counted.input, counted.init)
    } catch (error) {
      if (error instanceof ModelBudgetError && error.code === 'BUDGET_CANNOT_FIT' && owner.prepared() === draft)
        owner.onCountCannotFit?.(draft)
      throw error
    }
  }
}

/** Validate the target before inserting a chat turn. Later construction uses the
 * same endpoint, key, policy and capabilities with that turn's transport guards. */
export function prepareModel(req: ModelRequest) {
  const row = getProviderRow(req.providerId)
  const kind = row.kind as ProviderKind
  const preset = PROVIDER_PRESETS[kind]
  if (req.responseFormat && !supportsDeepSeekJsonOutput(row, req)) throw new Error('MODEL_RESPONSE_FORMAT_UNSUPPORTED')
  const apiKey = decryptKey(row) ?? undefined
  if (!row.baseUrl) throw new Error(`「${row.name}」还没有填写接口地址`)
  if (preset.needsKey && !apiKey) throw new Error(`「${row.name}」还没有设置 API Key`)
  const { policy, effectiveEffort } = resolveTargetPolicy(row, req)
  const profile = contextProfile({
    kind,
    baseUrl: row.baseUrl,
    model: req.model,
    caps: resolveCaps(req.model, JSON.parse(row.modelCaps), kind)
  })
  return {
    effectiveEffort,
    build(options: RequestTransport = {}): BuiltModel {
      const captureOptions = options.capture ?? req.capture
      const capture = captureOptions ? createModelEvidenceCapture(captureOptions) : undefined
      const transport = options.fetch ?? req.fetch ?? (net.fetch as unknown as typeof globalThis.fetch)
      const generation =
        capture?.wrap(transport, preset.style === 'anthropic' ? 'anthropic' : preset.style === 'google' ? 'google' : 'openai') ?? transport
      const owner = options.contextBudget ?? req.contextBudget
      const fetch = owner ? countedFetch(owner, transport, generation) : generation
      const wrap = (model: LanguageModel) => wrapLanguageModel({ model: model as never, middleware: meter(req.providerId, req.model) })
      const common = { effectiveEffort, capture, contextProfile: profile }
      if (policy.api === 'openai-chat' || policy.api === 'openai-responses') {
        const provider = createOpenAI({ baseURL: row.baseUrl, apiKey, fetch })
        const reasoningEffort = effectiveEffort === 'off' ? 'none' : effectiveEffort === 'openai-max' ? 'max' : effectiveEffort
        const reasoning = reasoningEffort ? { reasoningEffort } : {}
        return {
          ...common,
          model: wrap(policy.api === 'openai-responses' ? provider.responses(req.model) : provider.chat(req.model)),
          ...(profile.providerInputCount === 'openai' && !owner && !capture
            ? {
                withContextPlan: (binding: ContextPlanBinding) => {
                  const bound: typeof globalThis.fetch = (input, init) => {
                    let prepared = binding.planner.prepareForProviderCount(binding.input())
                    return countedFetch(
                      {
                        prepared: () => prepared,
                        guard: binding.guard,
                        complete: (draft, count) => {
                          prepared = binding.planner.completeProviderCount(draft, count)
                          binding.onPlan?.(prepared)
                          return prepared
                        }
                      },
                      transport,
                      generation
                    )(input, init)
                  }
                  return wrap(createOpenAI({ baseURL: row.baseUrl, apiKey, fetch: bound }).responses(req.model))
                }
              }
            : {}),
          providerOptions:
            policy.api === 'openai-responses'
              ? { openai: { store: false, reasoningSummary: null, ...reasoning } }
              : reasoningEffort
                ? { openai: reasoning }
                : undefined,
          maxOutputTokens:
            effectiveEffort === 'openai-max'
              ? 65536
              : !effectiveEffort || effectiveEffort === 'off' || effectiveEffort === 'minimal'
                ? 8192
                : 32768
        }
      }
      const effort = clampEffort(kind, req.effort)
      if (preset.style === 'anthropic') {
        const provider = createAnthropic({ baseURL: row.baseUrl, apiKey, fetch })
        return {
          ...common,
          model: wrap(provider(req.model)),
          providerOptions:
            effort === 'off' ? undefined : { anthropic: { thinking: { type: 'enabled', budgetTokens: ANTHROPIC_BUDGET[effort] } } },
          maxOutputTokens: effort === 'off' ? 8192 : ANTHROPIC_BUDGET[effort] + 8192
        }
      }
      if (preset.style === 'google') {
        const provider = createGoogleGenerativeAI({ baseURL: row.baseUrl, apiKey, fetch })
        return {
          ...common,
          model: wrap(provider(req.model)),
          providerOptions: { google: { thinkingConfig: { thinkingBudget: GEMINI_BUDGET[effort], includeThoughts: effort !== 'off' } } }
        }
      }
      const provider = createOpenAICompatible({
        name: 'jiwei',
        baseURL: row.baseUrl,
        apiKey,
        fetch,
        includeUsage: true,
        transformRequestBody: (body) => ({ ...body, ...compatibleBody(kind, effort, row.sendEffort) })
      })
      return {
        ...common,
        model: wrap(provider(req.model)),
        ...(req.responseFormat ? { providerOptions: { jiwei: { response_format: { type: req.responseFormat } } } } : {}),
        maxOutputTokens: effort === 'max' ? 65536 : effort === 'off' ? 8192 : 32768
      }
    }
  }
}
export function buildModel(req: ModelRequest): BuiltModel {
  return prepareModel(req).build()
}
