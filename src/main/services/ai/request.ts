import { asSchema, streamText, wrapLanguageModel, type LanguageModelUsage, type ModelMessage } from 'ai'
import { getSqlite } from '../../db'
import log from 'electron-log/main'
import { net } from 'electron'
import { currentRun, withPurpose } from '../agent/context'
import { checkBudget } from '../agent/usage'
import { getSettings } from '../settings'
import { notePrivacyEn, notePrivacyZh } from '../../../renderer/src/features/notes/notePrivacyMessages'
import { resolveCaps, type Effort, type ProviderKind } from '@shared/ai'
import { buildModel } from './model'
import { getProviderRow, learnOutputLimit } from './providers'
import {
  contextProfile,
  createContextPlanner,
  type BudgetEvidence,
  type ContextPlanInput,
  type ContextPlanRecord,
  type ContextModelProfile
} from './contextPlan'
import type { ModelEvidenceAttempt, PreparedModelEvidence } from './evidenceCapture'
import { ModelBudgetError } from './modelContext'
import { assertEvaluationJudgeRequest, consumeEvaluationJudgeSend, type EvaluationJudgeSlot } from '../knowledgeHealth/evaluationJudgeGrant'

export class ModelIdleTimeout extends Error {
  readonly temporary = true
  constructor(
    readonly ms: number,
    readonly hard = false
  ) {
    const zh = getSettings().language.startsWith('zh')
    super(
      hard
        ? zh
          ? `模型请求超过 ${ms / 1000} 秒的执行上限，已中断。`
          : `The model request exceeded its ${ms / 1000} second hard limit and was stopped.`
        : (zh ? notePrivacyZh : notePrivacyEn).aiIdleTimeout.replace('{sec}', String(ms / 1000))
    )
    this.name = 'ModelIdleTimeout'
  }
}

export class ModelOutputTruncated extends Error {
  readonly temporary = true
  constructor(
    readonly usage: LanguageModelUsage,
    retried = true
  ) {
    const pct = Math.min(100, Math.round(((usage.outputTokenDetails.reasoningTokens ?? 0) / Math.max(1, usage.outputTokens ?? 0)) * 100))
    const zh = getSettings().language.startsWith('zh')
    super(
      retried
        ? (zh ? notePrivacyZh : notePrivacyEn).aiOutputTruncated.replace('{pct}', String(pct))
        : zh
          ? '模型达到本次已授权的输出上限，已停止请求。'
          : 'The model reached this request’s authorized output limit and stopped.'
    )
    this.name = 'ModelOutputTruncated'
  }
}

export interface RequestDiagnostics {
  purpose?: string
  model?: string
  phase?: 'tool' | 'json' | 'text'
  /** 未知来源按敏感处理；只有调用方能确认公开时才允许输出正文预览。 */
  sensitive?: boolean
}
export interface ModelRequestOptions {
  providerId: string
  model: string
  system: string
  prompt: string
  effort?: Effort
  responseFormat?: 'json_object'
  images?: { data: Uint8Array; mediaType: string }[]
  onUsage?: (usage: LanguageModelUsage) => void
  signal?: AbortSignal
  guard?: () => void
  purpose?: string
  maxOutputTokens?: number
  sensitive?: boolean
  manifestId?: string | null
  evidence?: BudgetEvidence[]
  onContextPlan?: (record: ContextPlanRecord) => void
  onModelEvidence?: (attempt: ModelEvidenceAttempt) => void
  /** Main-owned reexecution configuration; a historical UUID cannot resolve a provider. */
  contextProfileBinding?: { modelProfileId: string; profile: ContextModelProfile }
  /** Main-owned cap for all physical requests, including native counts/retries. */
  maxPhysicalSends?: number
  /** Frozen work records local feedback without changing its reviewed configuration. */
  persistLearnedLimits?: boolean
  /** Main-only native-confirmed evaluation slot. Never accepted through IPC. */
  evaluationJudgeSlot?: EvaluationJudgeSlot
}
type RequestResult = {
  text: string
  toolCalls: Awaited<ReturnType<typeof streamText>['toolCalls']>
  finishReason: string
  usage: LanguageModelUsage
}
type RequestArgs = Parameters<typeof streamText>[0] & {
  idleMs?: number
  hardMs?: number
  diagnostics?: RequestDiagnostics
  beforeSend?: () => void
}

/** Internal stop after a real count. It never represents a model response. */
class ModelPlanReady extends Error {
  constructor(
    readonly owner: object,
    readonly record: ContextPlanRecord
  ) {
    super('MODEL_PLAN_READY')
  }
}

export function logModelFailure(label: string, diagnostics: RequestDiagnostics, result?: Partial<RequestResult>): void {
  const text = result?.text ?? ''
  log.warn(
    `[${label}] ${JSON.stringify({
      purpose: diagnostics.purpose ?? currentRun()?.purpose ?? 'model',
      model: diagnostics.model ?? 'unknown',
      phase: diagnostics.phase ?? 'text',
      finishReason: result?.finishReason ?? 'unknown',
      outputTokens: result?.usage?.outputTokens ?? 0,
      reasoningTokens: result?.usage?.outputTokenDetails.reasoningTokens ?? 0,
      textLength: text.length,
      ...(diagnostics.sensitive === false ? { preview: text.slice(0, 120) } : {})
    })}`
  )
}

/** 每个物理请求独立计时：首片 120 秒，之后空闲 60 秒，硬上限 15 分钟。 */
export async function generateWithIdle(args: RequestArgs): Promise<RequestResult> {
  const run = () => generate(args)
  return args.diagnostics?.purpose ? withPurpose(args.diagnostics.purpose, run) : run()
}

async function generate(args: RequestArgs): Promise<RequestResult> {
  const { idleMs = 60_000, hardMs = 900_000, diagnostics = {}, beforeSend, ...request } = args
  const controller = new AbortController()
  const signal = request.abortSignal ? AbortSignal.any([request.abortSignal, controller.signal]) : controller.signal
  let idle: ReturnType<typeof setTimeout> | undefined
  const arm = (ms: number): void => {
    clearTimeout(idle)
    idle = setTimeout(() => controller.abort(new ModelIdleTimeout(ms)), ms)
  }
  const hard = setTimeout(() => controller.abort(new ModelIdleTimeout(hardMs, true)), hardMs)
  arm(120_000)
  let rejectAbort: ((reason: unknown) => void) | undefined
  const aborted = new Promise<never>((_, reject) => {
    rejectAbort = reject
  })
  const onAbort = (): void => {
    rejectAbort!(signal.reason)
  }
  signal.addEventListener('abort', onAbort, { once: true })
  let text = '',
    finishReason = 'unknown',
    usage: LanguageModelUsage | undefined
  let providerText = '',
    providerFinish = 'unknown',
    providerUsage: LanguageModelUsage | undefined
  try {
    signal.throwIfAborted()
    // 在 SDK 强制工具校验之前观察真实流：它可能把 length+无工具转成校验错误，
    // 也可能缓冲工具参数；两者都不能遮住活跃输出与服务商用量。
    const model =
      typeof request.model === 'string'
        ? request.model
        : wrapLanguageModel({
            model: request.model as never,
            middleware: {
              wrapStream: async ({ doStream }) => {
                signal.throwIfAborted()
                beforeSend?.() // Also runs for SDK transport retries, before any I/O.
                const response = await doStream()
                return {
                  ...response,
                  stream: response.stream.pipeThrough(
                    new TransformStream({
                      transform(part, c) {
                        signal.throwIfAborted()
                        arm(idleMs)
                        if (part.type === 'text-delta') providerText += part.delta
                        if (part.type === 'finish') {
                          providerFinish = part.finishReason.unified
                          const u = part.usage
                          providerUsage = {
                            inputTokens: u.inputTokens.total,
                            inputTokenDetails: {
                              noCacheTokens: u.inputTokens.noCache,
                              cacheReadTokens: u.inputTokens.cacheRead,
                              cacheWriteTokens: u.inputTokens.cacheWrite
                            },
                            outputTokens: u.outputTokens.total,
                            outputTokenDetails: { textTokens: u.outputTokens.text, reasoningTokens: u.outputTokens.reasoning },
                            totalTokens: (u.inputTokens.total ?? 0) + (u.outputTokens.total ?? 0),
                            raw: u.raw
                          }
                        }
                        c.enqueue(part)
                      }
                    })
                  )
                }
              }
            }
          })
    const result = streamText({
      ...request,
      model,
      // 与 generateText 默认一致：429/5xx 在开始输出前由 SDK 重试，不能让其他 30 多个调用方失去重试。
      maxRetries: request.maxRetries ?? 2,
      includeRawChunks: true,
      abortSignal: signal,
      onError: request.onError ?? (() => {})
    })
    const consume = async (): Promise<RequestResult> => {
      let failure: unknown
      for await (const part of result.fullStream) {
        signal.throwIfAborted()
        // start/start-step 是 SDK 自己的事件，不能用它们提前耗掉首片宽限。
        if (!['start', 'start-step', 'finish', 'finish-step', 'abort', 'error'].includes(part.type)) arm(idleMs)
        if (part.type === 'text-delta') text += part.text
        if (part.type === 'error') failure = part.error
        if (part.type === 'finish-step') {
          finishReason = part.finishReason
          usage = part.usage
        }
        if (part.type === 'finish') {
          finishReason = part.finishReason
          usage = part.totalUsage
        }
      }
      signal.throwIfAborted()
      if (providerFinish === 'length' && providerUsage)
        return { text: providerText, toolCalls: [], finishReason: providerFinish, usage: providerUsage }
      if (failure) throw failure
      const [body, toolCalls, reason, tokens] = await Promise.all([result.text, result.toolCalls, result.finishReason, result.usage])
      return { text: body, toolCalls, finishReason: reason, usage: tokens }
    }
    return await Promise.race([consume(), aborted])
  } catch (error) {
    if (!(error instanceof ModelPlanReady))
      logModelFailure(
        'generateWithIdle',
        { model: typeof request.model === 'string' ? request.model : request.model.modelId, ...diagnostics },
        {
          text: providerText || text,
          finishReason: providerFinish !== 'unknown' ? providerFinish : finishReason,
          usage: providerUsage ?? usage
        }
      )
    throw error
  } finally {
    clearTimeout(idle)
    clearTimeout(hard)
    signal.removeEventListener('abort', onAbort)
  }
}

/** 参数名不兼容不能通过缩小额度或改用 JSON 解决。 */
export function isUnsupportedOutputParameter(error: unknown): boolean {
  const e = error as { statusCode?: number; status?: number; message?: string; data?: unknown; responseBody?: string }
  const status = e?.statusCode ?? e?.status
  if (status !== undefined && status !== 400) return false
  const outputField = (param: unknown): boolean =>
    typeof param === 'string' && /^(?:max_tokens|max_completion_tokens|max_output_tokens)$/.test(param)
  const details = (data: unknown): { code?: unknown; param?: unknown } | undefined => {
    if (!data || typeof data !== 'object') return undefined
    const obj = data as { error?: unknown; code?: unknown; param?: unknown }
    return obj.error && typeof obj.error === 'object' ? obj.error : obj
  }
  let structured = details(e?.data)
  if (structured?.code == null && structured?.param == null && e?.responseBody) {
    try {
      structured = details(JSON.parse(e.responseBody))
    } catch {
      /* 非 JSON 错误使用下方精确文本。 */
    }
  }
  if (structured?.param != null && !outputField(structured.param)) return false
  if (structured?.code != null || structured?.param != null) {
    return structured.code === 'unsupported_parameter' && outputField(structured.param)
  }
  return /\bUnsupported parameter:\s*['"](?:max_tokens|max_completion_tokens|max_output_tokens)['"]/i.test(e?.message ?? '')
}

/** 只把输出参数的 400 拒绝当作额度反馈，不把上下文超限误学成输出上限。 */
export function rejectedOutputLimit(error: unknown, requested: number): number | null {
  const e = error as { statusCode?: number; status?: number; message?: string; responseBody?: string }
  if ((e?.statusCode ?? e?.status) !== 400) return null
  if (isUnsupportedOutputParameter(error)) return null
  const message = `${e.message ?? ''} ${e.responseBody ?? ''}`
  // 只认明确指向输出额度的拒绝；“maximum” 单独出现太宽（工具数、消息数等也会这么写）。
  if (!/max_tokens|max_output|max_completion_tokens|output tokens?|maximum.{0,40}tokens?\b/i.test(message)) return null
  if (/context(?:[_ ]length|[_ ]window|.{0,12}(?:length|limit))|input tokens.*exceed/i.test(message)) return null
  const patterns = [
    /between\s+\d+\s+and\s+([\d,]+)/i,
    /(?:at most|up to|no (?:more|greater) than|cannot exceed|must not exceed|less than or equal to)\s*([\d,]+)/i,
    /maximum(?:\s+(?:allowed|supported))?(?:\s+output)?(?:\s+tokens?)?(?:\s+(?:limit|value))?(?:\s+(?:is|of))?\s*[:=]?\s*([\d,]+)/i,
    /(?:max_tokens|max_output_tokens|max_completion_tokens)\s*(?:limit)?\s*[:=]\s*([\d,]+)/i
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(message)
    const n = match ? Number(match[1].replaceAll(',', '')) : NaN
    if (Number.isSafeInteger(n) && n > 0 && n < requested) return n
  }
  return requested > 1 ? Math.max(1, Math.floor(requested / 2)) : null
}

/** 结构化与纯文本请求共用额度策略；一次流程的工具和 JSON 阶段共享学习结果。 */
export function createModelRequest(opts: ModelRequestOptions) {
  if (opts.maxPhysicalSends !== undefined && (!Number.isSafeInteger(opts.maxPhysicalSends) || opts.maxPhysicalSends < 1))
    throw new ModelBudgetError('BUDGET_UNVERIFIABLE')
  let physicalSends = 0
  const physicalTransport: typeof globalThis.fetch | undefined =
    opts.maxPhysicalSends === undefined
      ? undefined
      : async (input, init) => {
          assertCurrent()
          checkBudget()
          if (physicalSends >= opts.maxPhysicalSends!) throw new Error('MODEL_CALL_BUDGET_EXCEEDED')
          physicalSends++
          return (net.fetch as unknown as typeof globalThis.fetch)(input, init)
        }
  const evaluationSlot = opts.evaluationJudgeSlot,
    evaluationSignal = evaluationSlot
      ? AbortSignal.any([assertEvaluationJudgeRequest(evaluationSlot, opts), ...(opts.signal ? [opts.signal] : [])])
      : undefined
  let prepared: PreparedModelEvidence | null = null
  let retryOutputMinimum: { tokens: number; usage: LanguageModelUsage } | null = null
  const built = buildModel({
    providerId: opts.providerId,
    model: opts.model,
    effort: opts.effort ?? 'off',
    responseFormat: opts.responseFormat,
    ...(physicalTransport ? { fetch: physicalTransport } : {}),
    contextBudget: {
      prepared: () => prepared?.record ?? null,
      guard: () => assertCurrent(),
      complete: (draft, count) => {
        if (!prepared || prepared.record !== draft) throw new ModelBudgetError('BUDGET_UNVERIFIABLE')
        const record = planner.completeProviderCount(draft, count)
        // Counting the revised wire body is required to know whether a length
        // retry can actually grow. Do not pay to send the same capped output.
        if (retryOutputMinimum && record.budget.maxOutputTokens! <= retryOutputMinimum.tokens)
          throw new ModelOutputTruncated(retryOutputMinimum.usage)
        prepared = { ...prepared, record }
        return record
      }
    },
    capture: {
      prepared: () => prepared,
      guard: () => assertCurrent(),
      onAttempt: opts.onModelEvidence,
      ...(evaluationSlot || opts.maxPhysicalSends !== undefined
        ? {
            beforePhysicalSend: (send, body) => {
              if (opts.maxPhysicalSends !== undefined && physicalSends >= opts.maxPhysicalSends)
                throw new Error('MODEL_CALL_BUDGET_EXCEEDED')
              if (evaluationSlot) consumeEvaluationJudgeSend(evaluationSlot, send, body)
            }
          }
        : {})
    }
  })
  const row = getProviderRow(opts.providerId)
  const profile =
    built.contextProfile ??
    contextProfile({
      kind: row.kind as ProviderKind,
      baseUrl: row.baseUrl,
      model: opts.model,
      caps: resolveCaps(opts.model, JSON.parse(row.modelCaps), row.kind as ProviderKind)
    })
  if (opts.contextProfileBinding && JSON.stringify(opts.contextProfileBinding.profile) !== JSON.stringify(profile))
    throw new ModelBudgetError('BUDGET_UNVERIFIABLE')
  const planner = createContextPlanner(profile, opts.onContextPlan, opts.contextProfileBinding?.modelProfileId)
  const nativeCount = profile.providerInputCount !== undefined
  const databaseOwner = nativeCount ? getSqlite() : null
  const assertCurrent = () => {
    if (databaseOwner && (getSqlite() !== databaseOwner || !databaseOwner.open)) throw new Error('MODEL_REQUEST_LIFETIME_ENDED')
    if (evaluationSlot) assertEvaluationJudgeRequest(evaluationSlot, opts)
    const checked: unknown = opts.guard?.()
    if (nativeCount && (!opts.guard || (checked && typeof (checked as PromiseLike<unknown>).then === 'function'))) {
      if (checked) void Promise.resolve(checked).catch(() => {})
      throw new ModelBudgetError('BUDGET_UNVERIFIABLE')
    }
    ;(evaluationSignal ?? opts.signal)?.throwIfAborted()
  }
  const prepareBudget = (input: ContextPlanInput, recordPreflight = true) =>
    nativeCount ? planner.prepareForProviderCount(input) : planner.prepare(input, recordPreflight)
  const input = opts.images?.length
    ? {
        messages: [
          {
            role: 'user',
            content: [
              ...opts.images.map((i) => ({ type: 'image' as const, image: i.data, mediaType: i.mediaType })),
              { type: 'text', text: opts.prompt }
            ]
          }
        ] as ModelMessage[]
      }
    : { prompt: opts.prompt }
  const stored = JSON.parse(row.modelCaps) as Record<string, { learnedMaxOutput?: number }>
  const limit = stored[opts.model]?.learnedMaxOutput
  let learned = limit && Number.isSafeInteger(limit) && limit > 0 ? limit : Infinity
  let budget = Math.min(Math.max(opts.maxOutputTokens ?? 0, built.maxOutputTokens ?? 8192), learned)
  let lengthRetried = false
  let attempt = 0,
    step = 0
  const state: { last?: RequestResult; plans: readonly ContextPlanRecord[]; readonly transportAttempts: readonly ModelEvidenceAttempt[] } =
    {
      plans: planner.records,
      get transportAttempts() {
        return built.capture?.snapshot() ?? []
      }
    }
  const diagnostics = (phase: 'tool' | 'json' | 'text'): RequestDiagnostics => ({
    purpose: opts.purpose,
    model: opts.model,
    phase,
    sensitive: opts.sensitive ?? true
  })
  const previewInput = (overrides: { prompt?: string; system?: string; tools?: ContextPlanInput['tools'] } = {}): ContextPlanInput => ({
    system: overrides.system ?? opts.system,
    messages: [
      {
        role: 'user',
        content: opts.images?.length
          ? [
              ...opts.images.map((image) => ({ type: 'image' as const, image: image.data, mediaType: image.mediaType })),
              { type: 'text' as const, text: overrides.prompt ?? opts.prompt }
            ]
          : (overrides.prompt ?? opts.prompt)
      }
    ],
    tools: overrides.tools,
    evidence: opts.evidence,
    manifestId: opts.manifestId,
    built: { ...built, maxOutputTokens: budget }
  })
  return {
    state,
    diagnostics,
    /** Local planning only: no provider transport, usage or learned limits. */
    preview(overrides: { prompt?: string; system?: string; tools?: import('./contextPlan').ContextPlanInput['tools'] } = {}) {
      assertCurrent()
      return planner.prepare(previewInput(overrides), false)
    },
    /** Capability only: a pending native plan is not proof that any input fits. */
    get needsProviderCount(): boolean {
      assertCurrent()
      return prepareBudget(previewInput(), false).pendingProviderInputCount !== undefined
    },
    /** Authorized execution planning. Use the provider's SDK serializer and the
     * same native counter, then stop before generation. Counts cannot authorize
     * a future send: generate() always prepares and counts its own final body. */
    async plan(overrides: Pick<RequestArgs, 'system' | 'tools' | 'toolChoice'> & { prompt?: string } = {}): Promise<ContextPlanRecord> {
      assertCurrent()
      const tools = await Promise.all(
        Object.entries(overrides.tools ?? {}).map(async ([name, value]) => ({
          name,
          description: value.description,
          parameters: await asSchema(value.inputSchema).jsonSchema
        }))
      )
      assertCurrent()
      const context = previewInput({ ...overrides, system: String(overrides.system ?? opts.system), tools })
      if (!nativeCount) return planner.prepare(context, false)
      const planning = createContextPlanner(profile)
      const owner = {}
      let draft: ContextPlanRecord | null = null
      const countingModel = buildModel({
        providerId: opts.providerId,
        model: opts.model,
        effort: opts.effort ?? 'off',
        ...(physicalTransport ? { fetch: physicalTransport } : {}),
        contextBudget: {
          prepared: () => draft,
          guard: assertCurrent,
          complete: (pending, count) => {
            if (pending !== draft) throw new ModelBudgetError('BUDGET_UNVERIFIABLE')
            const record = planning.completeProviderCount(pending, count)
            assertCurrent()
            throw new ModelPlanReady(owner, record)
          }
        }
      })
      draft = planning.prepareForProviderCount({ ...context, built: { ...countingModel, maxOutputTokens: budget } })
      if (draft.pendingProviderInputCount !== profile.providerInputCount) throw new ModelBudgetError('BUDGET_UNVERIFIABLE')
      try {
        await generateWithIdle({
          model: countingModel.model,
          providerOptions: draft.budget.providerOptions as never,
          maxOutputTokens: draft.budget.maxOutputTokens,
          abortSignal: evaluationSignal ?? opts.signal,
          system: context.system,
          messages: [...context.messages],
          tools: overrides.tools,
          toolChoice: overrides.toolChoice,
          maxRetries: 0,
          diagnostics: diagnostics('text'),
          beforeSend: assertCurrent
        })
      } catch (error) {
        if (!(error instanceof ModelPlanReady) || error.owner !== owner) throw error
        assertCurrent()
        checkBudget()
        return error.record
      }
      throw new ModelBudgetError('BUDGET_UNVERIFIABLE')
    },
    async generate(
      phase: 'tool' | 'json' | 'text',
      overrides: Pick<RequestArgs, 'system' | 'tools' | 'toolChoice'> = {}
    ): Promise<RequestResult> {
      state.last = undefined
      retryOutputMinimum = null
      const requestStep = step++
      const tools = await Promise.all(
        Object.entries(overrides.tools ?? {}).map(async ([name, value]) => ({
          name,
          description: value.description,
          parameters: await asSchema(value.inputSchema).jsonSchema
        }))
      )
      const planInput = () => ({
        attempt,
        step: requestStep,
        manifestId: opts.manifestId,
        system: String(overrides.system ?? opts.system),
        messages: input.messages ?? [{ role: 'user' as const, content: opts.prompt }],
        tools,
        evidence: opts.evidence,
        built: { ...built, maxOutputTokens: budget }
      })
      let pendingLimit: number | null = null
      let rejections = 0
      while (true) {
        assertCurrent()
        const planned = prepareBudget(planInput(), false)
        try {
          const r = await generateWithIdle({
            ...(evaluationSlot ? { maxRetries: 0 } : {}),
            model: built.model,
            providerOptions: planned.budget.providerOptions as never,
            abortSignal: evaluationSignal ?? opts.signal,
            maxOutputTokens: planned.budget.maxOutputTokens,
            system: opts.system,
            ...input,
            ...overrides,
            diagnostics: diagnostics(phase),
            beforeSend: () => {
              assertCurrent()
              const record = prepareBudget({ ...planInput(), attempt: attempt++ })
              prepared = { record, evidence: opts.evidence ?? [] }
            }
          })
          assertCurrent()
          state.last = r
          opts.onUsage?.(r.usage)
          assertCurrent()
          if (pendingLimit !== null) {
            if (opts.persistLearnedLimits !== false) learnOutputLimit(opts.providerId, opts.model, pendingLimit)
            learned = pendingLimit
            pendingLimit = null
          }
          if (r.finishReason !== 'length') return r
          if (evaluationSlot) throw new ModelOutputTruncated(r.usage, false)
          if (lengthRetried) throw new ModelOutputTruncated(r.usage)
          lengthRetried = true
          budget = Math.min(budget * 2, 65536, learned)
          if (nativeCount) retryOutputMinimum = { tokens: prepared!.record.budget.maxOutputTokens!, usage: r.usage }
          else if (planner.prepare(planInput(), false).budget.maxOutputTokens! <= planned.budget.maxOutputTokens!)
            throw new ModelOutputTruncated(r.usage)
        } catch (error) {
          if ((evaluationSignal ?? opts.signal)?.aborted || evaluationSlot) throw error
          const limit = rejectedOutputLimit(error, budget)
          // 最多降三次：服务商错误文本不规范时，宁可报错也不连发十几次请求。
          if (limit === null || ++rejections > 3) throw error
          budget = limit
          pendingLimit = limit
        }
      }
    }
  }
}
