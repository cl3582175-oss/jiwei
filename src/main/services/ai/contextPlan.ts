import { createHash } from 'node:crypto'
import { v7 as uuidv7 } from 'uuid'
import type { ModelMessage } from 'ai'
import type { ContextSource, ModelCaps, ProviderKind } from '@shared/ai'
import { resolveModelPolicy, validContext } from '@shared/ai'
import {
  ContextPlanSchema,
  DomainIdSchema,
  type ContextPlan,
  type SourceSpanRef,
  type TokenMeasurement,
  type EvidenceRef
} from '@shared/ragCore'
import { textTokenUpperBound } from '../../lib/sourceContext'
import { contextGenerationBudget, ModelBudgetError } from './modelContext'
import type { BuiltModel } from './model'
import { freeze } from './representationEncoding'
import { calibration, CONTEXT_CALIBRATION_HASH } from './contextCalibration'
import type { SearchHit } from '@shared/types'
import { assertProviderInputCount, supportsAnthropicInputCount, type ProviderInputCount } from './providerInputCount'

export type TokenLedger = ContextPlan['tokenLedger']
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export { CONTEXT_CALIBRATION_HASH }
const unknown = (reasonCode: string): TokenMeasurement => ({ state: 'unknown', reasonCode })
const exact = (tokens: number, version = 'reservation-v1'): TokenMeasurement => ({
  state: 'exact',
  tokens,
  tokenizerId: 'request-budget',
  version
})
const estimated = (upperBound: number): TokenMeasurement => ({
  state: 'estimated',
  upperBound,
  method: calibration.method,
  calibrationHash: CONTEXT_CALIBRATION_HASH
})
export const tokenValue = (value: TokenMeasurement): number | null =>
  value.state === 'exact' ? value.tokens : value.state === 'estimated' ? value.upperBound : null
export function tokenTotal(ledger: TokenLedger, inputTotal?: TokenMeasurement): number | null {
  const values = (inputTotal ? [inputTotal, ledger.output, ledger.reasoning] : Object.values(ledger)).map(tokenValue)
  return values.some((v) => v === null) ? null : values.reduce<number>((sum, v) => sum + v!, 0)
}

export interface ContextModelProfile {
  model: string
  context: number | null
  contextSource: ContextSource
  calibrationHash: string | null
  imageTokens: number | null
  /** The completion limit includes reasoning; it must not be reserved twice. */
  reasoning: 'included-in-output' | 'unknown'
  /** Native count support is separate from capacity and from a calibration. */
  providerInputCount?: ProviderInputCount['protocol']
  inputCeiling?: number
}
// Official exact identities verified 2026-11-02 at
// https://developers.openai.com/api/docs/models/{model}
// These ceilings only clamp the existing budget. They do not expand it or
// authorize the same model name at a proxy; token counts still come from I/O.
const responseCapacities: Record<string, { context: number; input: number }> = {
  'gpt-6.1-terra': { context: 1_050_000, input: 922_000 },
  'gpt-6-astra': { context: 1_050_000, input: 922_000 },
  'gpt-6.1-sol': { context: 1_050_000, input: 922_000 },
  'gpt-6-sol': { context: 1_050_000, input: 922_000 },
  'gpt-6-luna': { context: 1_050_000, input: 922_000 },
  'gpt-5-pro': { context: 400_000, input: 400_000 },
  'gpt-5-pro-2025-10-06': { context: 400_000, input: 400_000 }
}
/** A family name at an arbitrary proxy does not establish its tokenizer or image
 * protocol. Other providers need their own counter/calibration, not this fallback.
 * Built-in capacity alone is never upgraded to a provider guarantee. */
export function contextProfile(input: { kind: ProviderKind; baseUrl: string; model: string; caps: ModelCaps }): ContextModelProfile {
  let official = false,
    googleCount = false,
    anthropicCount = false
  try {
    const url = new URL(input.baseUrl)
    official =
      url.origin === 'https://api.deepseek.com' &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      /^\/(?:v1\/?)?$/.test(url.pathname) &&
      ['deepseek', 'custom', 'openai'].includes(input.kind) &&
      input.model === calibration.model
    googleCount =
      input.kind === 'google' &&
      url.origin === 'https://generativelanguage.googleapis.com' &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      /^\/v1beta\/?$/.test(url.pathname) &&
      /^gemini-2\.5-(?:flash|pro|flash-lite)(?:-\d{3})?$/.test(input.model)
    anthropicCount =
      input.kind === 'anthropic' &&
      url.origin === 'https://api.anthropic.com' &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      /^\/v1\/?$/.test(url.pathname) &&
      supportsAnthropicInputCount(input.model)
  } catch {
    /* Invalid endpoint cannot establish a calibrated identity. */
  }
  const configured = ['manual', 'provider', 'error'].includes(input.caps.contextSource) && validContext(input.caps.context)
  const responses =
    resolveModelPolicy({ kind: input.kind, baseUrl: input.baseUrl, sendEffort: true }, input.model).api === 'openai-responses'
  const verified = responses ? responseCapacities[input.model] : undefined
  return freeze({
    model: input.model,
    context: official
      ? Math.min(input.caps.context, calibration.officialContextCeiling)
      : verified
        ? Math.min(input.caps.context, verified.context)
        : configured
          ? input.caps.context
          : null,
    contextSource: input.caps.contextSource,
    calibrationHash: official ? CONTEXT_CALIBRATION_HASH : null,
    imageTokens: official ? calibration.imageTokens : null,
    reasoning: official || googleCount || anthropicCount || responses ? 'included-in-output' : 'unknown',
    ...(responses ? { providerInputCount: 'openai' as const } : {}),
    ...(verified ? { inputCeiling: verified.input } : {}),
    ...(googleCount ? { providerInputCount: 'google' as const } : anthropicCount ? { providerInputCount: 'anthropic' as const } : {})
  })
}

/** Budget identities are local prepared-input identities, not citation authority
 * or fabricated durable revisions for native snapshots. No body is retained. */
export interface BudgetEvidence {
  key: string
  text: string
  versionId: string
  unitId: string
  sourceSpans: readonly SourceSpanRef[]
  transformation?: 'verbatim' | 'compression' | 'pagination' | 'aggregation' | 'native_fields'
  textRange?: { start: number; end: number }
  root?: { type: string; id: string }
  /** Main-owned immutable message ledger binding, including its exact wire witness. */
  citation?: { messageId: string; n: number; evidenceRef: EvidenceRef; witness: string }
}
export function hitBudgetEvidence(hits: readonly SearchHit[]): BudgetEvidence[] {
  return hits.map((hit) => ({
    key: hash([hit.parentType, hit.parentId, hit.ownerId, hit.evidence ?? null, hash(hit.text)]),
    text: hit.text,
    versionId: hit.evidence?.versionId ?? `captured-text:${hash(hit.text)}`,
    unitId: hit.evidence?.unitId ?? hit.ownerId,
    sourceSpans: hit.evidence?.nativeRefs ?? [],
    ...(hit.evidence?.fieldSelection ? { transformation: 'native_fields' as const } : {}),
    ...(hit.evidence?.textRange ? { textRange: hit.evidence.textRange } : {}),
    root: { type: hit.parentType, id: hit.parentId }
  }))
}
export interface ContextPlanRecord {
  unit: 'tokens'
  model: string
  contextSource: ContextSource
  reasoning: ContextModelProfile['reasoning']
  manifestId: string | null
  inputHash: string
  providerRequestHash?: string
  plan: ContextPlan
  evidence: (Omit<BudgetEvidence, 'text' | 'sourceSpans' | 'citation'> & {
    citation?: Omit<NonNullable<BudgetEvidence['citation']>, 'witness'> & { witnessHash: string }
    contentHash: string
    included: boolean
  })[]
  budget: Pick<BuiltModel, 'maxOutputTokens' | 'providerOptions'>
  /** Internal pending plan is never a verified fit or send receipt. */
  pendingProviderInputCount?: ProviderInputCount['protocol']
  providerInputCount?: { protocol: ProviderInputCount['protocol']; serializedInputHash: string }
}
const preparedRecords = new WeakSet<ContextPlanRecord>()
export function assertPreparedContextPlan(record: ContextPlanRecord): void {
  if (!preparedRecords.has(record)) throw new Error('UNOWNED_CONTEXT_PLAN')
}
export interface ContextPlanInput {
  attempt?: number
  step?: number
  context?: number
  contextSource?: ContextSource
  manifestId?: string | null
  system: string
  messages: readonly ModelMessage[]
  tools?: readonly { name: string; description?: unknown; parameters: unknown }[]
  memory?: readonly string[]
  evidence?: readonly BudgetEvidence[]
  facets?: ContextPlan['facetCoverage']
  built: Pick<BuiltModel, 'maxOutputTokens' | 'providerOptions'>
}
/** Replace exactly the turn text the application prepared, on either side of
 * the SDK's string-to-text-part conversion. History, tool frames and files
 * retain their original content and provider options. */
export function replaceBudgetedUserText<M extends { role: string; content: unknown }>(messages: M[], previous: string, next: string): M[] {
  let matches = 0
  const revised = messages.map((message) => {
    if (message.role !== 'user') return message
    if (message.content === previous) {
      matches++
      return { ...message, content: next }
    }
    if (!Array.isArray(message.content)) return message
    const before = matches
    const content = message.content.map((value: unknown) => {
      if (
        !value ||
        typeof value !== 'object' ||
        !('type' in value) ||
        value.type !== 'text' ||
        !('text' in value) ||
        value.text !== previous
      )
        return value
      matches++
      return { ...value, text: next }
    })
    return matches === before ? message : { ...message, content }
  })
  if (matches !== 1) throw new ModelBudgetError('BUDGET_UNVERIFIABLE')
  return revised
}

type TextPart = { category: 'system' | 'user' | 'history' | 'tools'; text: string }

/** Count the request that will actually be sent, including newly appended tool
 * results. Binary data is never measured as text or saved in a plan. */
function inputParts(input: ContextPlanInput) {
  const parts: TextPart[] = [{ category: 'system', text: input.system }]
  let images = 0,
    imageUnknown = false,
    partCount = 0,
    toolArguments = 0
  const currentUser = input.messages.findLastIndex(
    (message) => message.role === 'user' && (typeof message.content === 'string' || message.content.some((part) => part.type === 'text'))
  )
  const imageHashes: string[] = []
  const image = (value: unknown, mediaType?: string) => {
    images++
    imageHashes.push(
      createHash('sha256')
        .update(value instanceof Uint8Array ? value : value instanceof ArrayBuffer ? new Uint8Array(value) : String(value))
        .digest('hex')
    )
    if (mediaType && !/^image\/(?:png|jpeg|gif|webp)$/.test(mediaType)) imageUnknown = true
    if (typeof value === 'string' && value.startsWith('data:') && !/^data:image\/(?:png|jpeg|gif|webp);base64,/.test(value))
      imageUnknown = true
    if (!(typeof value === 'string' || value instanceof URL || value instanceof Uint8Array || value instanceof ArrayBuffer))
      imageUnknown = true
  }
  input.messages.forEach((message, index) => {
    const category =
      message.role === 'tool'
        ? 'tools'
        : message.role === 'system'
          ? 'system'
          : message.role === 'user' && index === currentUser
            ? 'user'
            : 'history'
    if (typeof message.content === 'string') {
      parts.push({ category, text: message.content })
      partCount++
      return
    }
    for (const part of message.content) {
      partCount++
      if (part.type === 'image') {
        image(part.image, part.mediaType)
        if (message.role !== 'user') imageUnknown = true
        continue
      }
      if (part.type === 'file') {
        if (part.mediaType.startsWith('image/')) image(part.data, part.mediaType)
        else imageUnknown = true
        if (message.role !== 'user') imageUnknown = true
        continue
      }
      if (part.type === 'tool-result' && part.output.type === 'content') {
        for (const value of part.output.value) {
          if (value.type === 'text') parts.push({ category, text: value.text })
          else imageUnknown = true // Chat converts image tool results before this boundary.
        }
        parts.push({ category, text: JSON.stringify({ toolName: part.toolName, toolCallId: part.toolCallId }) })
        continue
      }
      if (part.type === 'tool-call' && part.input && typeof part.input === 'object') toolArguments += Object.keys(part.input).length
      parts.push({ category, text: part.type === 'text' || part.type === 'reasoning' ? part.text : JSON.stringify(part) })
    }
  })
  return { parts, images, imageHashes, imageUnknown, partCount, toolArguments }
}

export function createContextPlanner(
  profile: ContextModelProfile,
  onPlan?: (record: ContextPlanRecord) => void,
  selectedProfileId = uuidv7()
) {
  const runId = uuidv7(),
    modelProfileId = DomainIdSchema.parse(selectedProfileId),
    records: ContextPlanRecord[] = [],
    evidenceIds = new Map<string, string>(),
    pendingCounts = new WeakSet<ContextPlanRecord>()
  const prepare = (input: ContextPlanInput, { recordPreflight = true, deferCount = false, probe = false } = {}): ContextPlanRecord => {
    const parsed = inputParts(input),
      { parts } = parsed
    // Bind the exact unmodified text, schemas and binary identities, without
    // storing prompts/images or using base64 length as a token count.
    const inputHash = hash({ parts, tools: input.tools ?? [], images: parsed.imageHashes, imageUnknown: parsed.imageUnknown })
    const counts = { system: 0, history: 0, memory: 0, tools: 0, user: 0, evidence: 0 }
    // Tool outputs may be protocol JSON strings. Escaping is a lossless
    // serialization, not omission of the selected multiline source value.
    const forms = (text: string) => [...new Set([text, JSON.stringify(text).slice(1, -1)])]
    const allocate = (text: string, category: 'memory' | 'evidence'): boolean => {
      if (!text) return false
      const serialized = forms(text).find((value) => parts.some((part) => part.text.includes(value)))
      if (!serialized) return false
      const target = parts.find((p) => p.text.includes(serialized))
      if (!target) return false
      target.text = target.text.replace(serialized, '')
      counts[category] += textTokenUpperBound(serialized)
      return true
    }
    for (const memory of input.memory ?? []) allocate(memory, 'memory')
    const originalTexts = parts.map((p) => p.text)
    const represented = new Set<string>()
    const selected = (input.evidence ?? []).map((evidence) => {
      // Equal bodies can belong to different immutable sources or ranges.
      // A bound citation counts only when its own complete witness is present.
      const witness = evidence.citation?.witness ?? evidence.text
      const included = !!evidence.text && forms(witness).some((value) => originalTexts.some((text) => text.includes(value)))
      if (included && !represented.has(evidence.text)) {
        allocate(evidence.text, 'evidence')
        represented.add(evidence.text)
      }
      let evidenceId = evidenceIds.get(evidence.key)
      if (!evidenceId) {
        evidenceId = uuidv7()
        evidenceIds.set(evidence.key, evidenceId)
      }
      return { evidence, evidenceId, included, contentHash: hash(evidence.text) }
    })
    for (const part of parts) counts[part.category] += textTokenUpperBound(part.text)
    counts.tools += textTokenUpperBound(JSON.stringify(input.tools ?? [])) * calibration.schemaExpansion
    const protocol =
      calibration.protocolBase +
      input.messages.length * calibration.perMessage +
      parsed.partCount * calibration.perPart +
      (input.tools?.length ?? 0) * calibration.perTool +
      parsed.toolArguments * calibration.perToolArgument +
      textTokenUpperBound(JSON.stringify(input.built.providerOptions ?? {}))
    const calibrated = profile.calibrationHash === CONTEXT_CALIBRATION_HASH
    const ledger = Object.fromEntries(
      Object.entries(counts).map(([k, n]) => [k, calibrated ? estimated(n) : unknown('TOKEN_COUNTER_UNAVAILABLE')])
    ) as TokenLedger
    if (input.tools?.some((tool) => tool.description !== undefined && typeof tool.description !== 'string'))
      ledger.tools = unknown('DYNAMIC_TOOL_SCHEMA_UNMEASURED')
    ledger.images =
      parsed.imageUnknown || (parsed.images && profile.imageTokens === null)
        ? unknown('IMAGE_TOKEN_RULE_UNKNOWN')
        : parsed.images
          ? estimated(parsed.images * profile.imageTokens!)
          : exact(0)
    ledger.protocol = calibrated ? estimated(protocol) : unknown('PROTOCOL_TOKEN_RULE_UNKNOWN')
    const output = input.built.maxOutputTokens ?? 8192
    ledger.output = Number.isSafeInteger(output) && output > 0 ? exact(output) : unknown('OUTPUT_RESERVATION_UNKNOWN')
    ledger.reasoning = profile.reasoning === 'included-in-output' ? exact(0, 'included-in-output') : unknown('REASONING_BUDGET_UNKNOWN')
    const capacity = input.context ?? profile.context
    const contextSource = input.contextSource ?? profile.contextSource
    const capacityKnown = capacity !== null && validContext(capacity) && profile.context !== null
    const pendingCount =
      deferCount &&
      !!profile.providerInputCount &&
      capacityKnown &&
      tokenValue(ledger.output) !== null &&
      profile.reasoning === 'included-in-output' &&
      (profile.providerInputCount !== 'anthropic' ||
        !input.built.providerOptions?.anthropic?.thinking ||
        (input.built.providerOptions.anthropic.thinking as { type?: string }).type === 'disabled')
    let budget: ContextPlanRecord['budget'] = {},
      budgetState: ContextPlan['budgetState'] = 'unverifiable'
    if (capacityKnown && tokenTotal(ledger) !== null) {
      try {
        const inputTokens = tokenTotal(ledger)! - tokenValue(ledger.output)!
        budget = contextGenerationBudget(Math.min(capacity, profile.context!), inputTokens, input.built, 0)
        ledger.output = exact(budget.maxOutputTokens!)
        budgetState = 'verified'
      } catch (error) {
        if (!(error instanceof ModelBudgetError)) throw error
        budgetState = error.code === 'BUDGET_CANNOT_FIT' ? 'cannot_fit' : 'unverifiable'
      }
    }
    const stopReason = budgetState === 'verified' ? null : budgetState === 'cannot_fit' ? 'BUDGET_CANNOT_FIT' : 'BUDGET_UNVERIFIABLE'
    const record: ContextPlanRecord = freeze({
      unit: 'tokens',
      model: profile.model,
      contextSource,
      reasoning: profile.reasoning,
      manifestId: input.manifestId ?? null,
      inputHash,
      plan: ContextPlanSchema.parse({
        id: uuidv7(),
        runId,
        attempt: input.attempt ?? 0,
        step: input.step ?? 0,
        modelProfileId,
        contextCapacity: capacityKnown
          ? { state: 'known', value: Math.min(capacity!, profile.context!), unit: 'tokens' }
          : { state: 'unknown', value: null, unit: 'tokens', reasonCode: 'CONTEXT_CAPACITY_UNKNOWN' },
        capabilitySource: calibrated ? 'calibrated_bound' : 'unknown',
        tokenLedger: ledger,
        evidenceSelection: selected.map(({ evidence, evidenceId, included, contentHash }) => ({
          evidenceRef: evidence.citation?.evidenceRef ?? { type: 'evidence', evidenceId, contentHash },
          sourceSpans: [...evidence.sourceSpans],
          transformation: evidence.transformation ?? 'verbatim',
          included,
          ...(!included ? { reasonCode: 'NOT_IN_THIS_REQUEST' } : {})
        })),
        facetCoverage: input.facets ?? [],
        stopReason,
        budgetState
      }),
      evidence: selected.map(({ evidence: { text: _text, sourceSpans: _spans, citation, ...metadata }, included, contentHash }) => ({
        ...metadata,
        ...(citation
          ? {
              citation: {
                messageId: citation.messageId,
                n: citation.n,
                evidenceRef: citation.evidenceRef,
                witnessHash: hash(citation.witness)
              }
            }
          : {}),
        included,
        contentHash
      })),
      budget: pendingCount
        ? {
            maxOutputTokens: tokenValue(ledger.output)!,
            ...(input.built.providerOptions ? { providerOptions: structuredClone(input.built.providerOptions) } : {})
          }
        : budget,
      ...(pendingCount ? { pendingProviderInputCount: profile.providerInputCount! } : {})
    })
    preparedRecords.add(record)
    if (pendingCount) {
      pendingCounts.add(record)
      return record
    }
    if (!probe && (recordPreflight || budgetState !== 'verified')) {
      records.push(record)
      onPlan?.(record)
    }
    if (budgetState !== 'verified') throw new ModelBudgetError(stopReason as 'BUDGET_CANNOT_FIT' | 'BUDGET_UNVERIFIABLE')
    return record
  }
  const prepareForProviderCount = (input: ContextPlanInput) => prepare(input, { recordPreflight: false, deferCount: true })
  function countedPlan(
    draft: ContextPlanRecord,
    count: Pick<ProviderInputCount, 'protocol' | 'tokens' | 'requestHash'>,
    receipt?: ProviderInputCount
  ): ContextPlanRecord {
    const capacity = draft.plan.contextCapacity
    if (capacity.state !== 'known' || count.protocol !== draft.pendingProviderInputCount || count.protocol !== profile.providerInputCount)
      throw new ModelBudgetError('BUDGET_UNVERIFIABLE')
    let budget: ContextPlanRecord['budget'] = {},
      cannotFit = false
    try {
      if (profile.inputCeiling && count.tokens > profile.inputCeiling) throw new ModelBudgetError('BUDGET_CANNOT_FIT')
      budget = contextGenerationBudget(capacity.value, count.tokens, draft.budget, 0)
    } catch (error) {
      if (!(error instanceof ModelBudgetError) || error.code !== 'BUDGET_CANNOT_FIT') throw error
      cannotFit = true
    }
    if (!cannotFit && receipt && JSON.stringify(budget) !== JSON.stringify(receipt.budget))
      throw new ModelBudgetError('BUDGET_UNVERIFIABLE')
    const ledger = { ...draft.plan.tokenLedger }
    for (const key of Object.keys(ledger) as (keyof TokenLedger)[])
      if (key !== 'output' && key !== 'reasoning') ledger[key] = unknown('PROVIDER_COMPONENT_COUNT_UNAVAILABLE')
    if (!cannotFit) ledger.output = exact(budget.maxOutputTokens!)
    const { pendingProviderInputCount: _pending, ...metadata } = draft
    const tokenizer = {
      openai: ['openai-responses-input-tokens', `v1:${profile.model}`],
      google: ['google:countTokens', 'v1beta'],
      anthropic: ['anthropic:count_tokens', 'v1']
    }[count.protocol]
    const record: ContextPlanRecord = freeze({
      ...metadata,
      ...(count.requestHash ? { providerRequestHash: count.requestHash } : {}),
      plan: ContextPlanSchema.parse({
        ...draft.plan,
        capabilitySource: 'provider_count',
        inputTotal: { state: 'exact', tokens: count.tokens, tokenizerId: tokenizer[0], version: tokenizer[1] },
        tokenLedger: ledger,
        budgetState: cannotFit ? 'cannot_fit' : 'verified',
        stopReason: cannotFit ? 'BUDGET_CANNOT_FIT' : null
      }),
      budget,
      ...(!cannotFit && receipt
        ? { providerInputCount: { protocol: receipt.protocol, serializedInputHash: receipt.serializedInputHash } }
        : {})
    })
    pendingCounts.delete(draft)
    if (receipt) {
      if (!cannotFit) preparedRecords.add(record)
      records.push(record)
      onPlan?.(record)
    }
    if (cannotFit) throw new ModelBudgetError('BUDGET_CANNOT_FIT')
    return record
  }
  return {
    records: records as readonly ContextPlanRecord[],
    prepare(input: ContextPlanInput, recordPreflight = true, count?: { tokens: number; requestHash: string }): ContextPlanRecord {
      // A caller-supplied observed total supports arithmetic only. Live trace
      // and transport admission require the request-owned native receipt.
      if (
        profile.providerInputCount === 'openai' &&
        count &&
        Number.isSafeInteger(count.tokens) &&
        count.tokens >= 0 &&
        /^[a-f0-9]{64}$/.test(count.requestHash)
      )
        return countedPlan(prepareForProviderCount(input), { protocol: 'openai', ...count })
      return prepare(input, { recordPreflight })
    },
    preview: prepareForProviderCount,
    /** A local assembly probe has no trace or transport side effects. */
    probe(input: ContextPlanInput): ContextPlanRecord {
      return prepare(input, { probe: true })
    },
    /** Chat can select evidence while awaiting a native count. Synchronous fit
     * callers still use prepare(), which never promotes this pending state. */
    prepareForProviderCount,
    completeProviderCount(draft: ContextPlanRecord, count: ProviderInputCount): ContextPlanRecord {
      if (!pendingCounts.has(draft)) throw new Error('UNOWNED_PENDING_CONTEXT_PLAN')
      assertProviderInputCount(count, draft)
      if (count.model !== profile.model) throw new ModelBudgetError('BUDGET_UNVERIFIABLE')
      return countedPlan(draft, count, count)
    }
  }
}
