import { createHash } from 'node:crypto'
import { z } from 'zod'
import {
  PROVIDER_PRESETS,
  resolveCaps,
  resolvePrice,
  type ModelCaps,
  type ModelCapsOverride,
  type ModelPrice,
  type ProviderKind
} from '../../src/shared/ai'
import { toUsd } from '../../src/shared/money'
import { ModelTargetSchema, type ModelTarget } from '../../src/shared/ragCore'
import { calibration, CONTEXT_CALIBRATION_HASH } from '../../src/main/services/ai/contextCalibration'

export type RealQualityPriceProofInput = {
  provider: { id: string; kind: ProviderKind; baseUrl: string; modelCaps: Record<string, ModelCapsOverride> }
  target: ModelTarget
  money: { rates: Record<string, number> }
  limits: { generationCalls: number; judgeCalls: number; maxUsd: number }
}

type DeepReadonly<T> = T extends object ? { readonly [K in keyof T]: DeepReadonly<T[K]> } : T
export type RealQualityPriceProof = DeepReadonly<{
  schemaVersion: 'real-quality-price-proof-v1'
  provider: { id: string; kind: 'deepseek'; baseUrl: string }
  target: ModelTarget
  limits: RealQualityPriceProofInput['limits']
  price: {
    source: 'official' | 'custom'
    native: ModelPrice
    usdPerMillion: { input: number; cachedInput: number; output: number }
    conversion: { currency: string; unitsPerUsd: number; source: 'usd_identity' | 'configured' }
  }
  caps: ModelCaps
  capsOverride: ModelCapsOverride
  context: number
  calibrationHash: string
  reservationUnit: 'USD_micro_ceiling_per_physical_send'
  perPhysicalSendUsd: number
  totalReservedUsd: number
  hash: string
}>

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  currency = z.string().regex(/^[A-Z]{3}$/),
  context = z.number().int().min(1024).max(100000000),
  amount = z.number().finite().nonnegative(),
  priceSchema = z.strictObject({
    currency,
    input: amount,
    cachedInput: amount.optional(),
    output: amount,
    offPeak: z.literal('deepseek').optional()
  }),
  capsSchema = z.strictObject({
    vision: z.boolean().optional(),
    tools: z.boolean().optional(),
    tier: z.enum(['basic', 'strong']).optional(),
    context: context.optional(),
    reportedContext: context.optional(),
    learnedContext: context.optional(),
    learnedMaxOutput: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    price: priceSchema.optional()
  }),
  inputSchema = z.strictObject({
    provider: z.strictObject({
      id: z.string().min(1).max(128),
      kind: z.literal('deepseek'),
      baseUrl: z.string().min(1).max(2048),
      modelCaps: z.record(z.string(), z.unknown())
    }),
    target: ModelTargetSchema,
    money: z.strictObject({ rates: z.record(currency, z.number().finite().positive().max(10000000)) }),
    limits: z.strictObject({ generationCalls: count, judgeCalls: count, maxUsd: amount })
  })
function fail(code: string): never {
  throw new Error('T074_PRICE_PROOF_' + code)
}
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    const serialized = JSON.stringify(value)
    if (serialized === undefined) fail('INPUT_INVALID')
    return serialized
  }
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  return (
    '{' +
    Object.keys(value)
      .sort()
      .map((key) => JSON.stringify(key) + ':' + canonical((value as Record<string, unknown>)[key]))
      .join(',') +
    '}'
  )
}
function freeze<T>(value: T): DeepReadonly<T> {
  if (value !== null && typeof value === 'object') {
    for (const nested of Object.values(value)) freeze(nested)
    Object.freeze(value)
  }
  return value as DeepReadonly<T>
}

/** Pure prepayment bound for the named, pinned Main chat/evaluation paths.
 * Main's calibrated planner bounds complete input+output (reasoning included).
 * The same full-round physical caps must remain enforced by the network guard.
 * This quotes the configured/official application price, not a provider invoice.
 * No observed usage, cache discount, off-peak time or failed-send refund enters it. */
export function proveRealQualityPrice(input: RealQualityPriceProofInput): RealQualityPriceProof {
  const parsed = inputSchema.safeParse(input)
  if (!parsed.success) fail('INPUT_INVALID')
  const { provider, target, money, limits } = parsed.data,
    calls = limits.generationCalls + limits.judgeCalls,
    budgetMicros = Math.floor(limits.maxUsd * 1000000)
  if (!Number.isSafeInteger(calls) || calls < 1 || !Number.isFinite(budgetMicros)) fail('INPUT_INVALID')
  if (provider.id !== target.providerId) fail('PROVIDER_MISMATCH')
  let endpoint: URL
  try {
    endpoint = new URL(provider.baseUrl)
  } catch {
    fail('OFFICIAL_ENDPOINT_REQUIRED')
  }
  if (
    endpoint.origin !== 'https://api.deepseek.com' ||
    endpoint.username ||
    endpoint.password ||
    endpoint.href.includes('?') ||
    endpoint.href.includes('#') ||
    !/^\/(?:v1\/?)?$/.test(endpoint.pathname)
  )
    fail('OFFICIAL_ENDPOINT_REQUIRED')
  const selected = capsSchema.safeParse(Object.hasOwn(provider.modelCaps, target.model) ? provider.modelCaps[target.model] : {})
  if (!selected.success) fail('INPUT_INVALID')
  const resolved = resolvePrice(target.model, selected.data.price)
  if (!resolved) fail('PRICE_UNKNOWN')
  if (resolved.source === 'reference') fail('REFERENCE_PRICE_REJECTED')
  if (target.model !== calibration.model || !PROVIDER_PRESETS.deepseek.efforts.includes(target.effort)) fail('MODEL_UNSUPPORTED')
  const checkedPrice = priceSchema.safeParse(resolved.price)
  if (!checkedPrice.success) fail('PRICE_INVALID')
  const native = checkedPrice.data,
    caps = resolveCaps(target.model, { [target.model]: selected.data }, provider.kind),
    usd = native.currency === 'USD',
    unitsPerUsd = usd ? 1 : money.rates[native.currency]
  // A USD override must not make a dollar worth half a dollar. Non-USD
  // application reference FX is not promoted to an attested conversion.
  if (Object.hasOwn(money.rates, 'USD') && money.rates.USD !== 1) fail('INPUT_INVALID')
  if (!usd && !Object.hasOwn(money.rates, native.currency)) fail('FX_UNKNOWN')
  if (!Number.isFinite(unitsPerUsd) || unitsPerUsd <= 0) fail('FX_UNKNOWN')
  const convert = (price: number) => {
      const converted = toUsd(price, native.currency, money)
      if (converted === null || !Number.isFinite(converted) || converted < 0 || (price > 0 && converted === 0)) fail('NONFINITE_QUOTE')
      return converted
    },
    usdPerMillion = {
      input: convert(native.input),
      cachedInput: convert(native.cachedInput ?? native.input),
      output: convert(native.output)
    },
    // C*price-per-million is the amount in micro-USD. Round up per send,
    // then multiply exact safe integers so fractional cents cannot add credit.
    perSendMicros = Math.ceil(caps.context * Math.max(...Object.values(usdPerMillion))),
    totalMicros = perSendMicros * calls
  if (!Number.isSafeInteger(perSendMicros) || perSendMicros < 0 || !Number.isSafeInteger(totalMicros)) fail('NONFINITE_QUOTE')
  if (totalMicros > budgetMicros || totalMicros / 1000000 > limits.maxUsd) fail('BUDGET_EXCEEDED')
  const snapshot = JSON.parse(
    JSON.stringify({
      schemaVersion: 'real-quality-price-proof-v1',
      provider: { id: provider.id, kind: provider.kind, baseUrl: endpoint.href.replace(/\/+$/, '') },
      target,
      limits,
      price: {
        source: resolved.source,
        native,
        usdPerMillion,
        conversion: { currency: native.currency, unitsPerUsd, source: usd ? 'usd_identity' : 'configured' }
      },
      caps,
      capsOverride: selected.data,
      context: caps.context,
      calibrationHash: CONTEXT_CALIBRATION_HASH,
      reservationUnit: 'USD_micro_ceiling_per_physical_send',
      perPhysicalSendUsd: perSendMicros / 1000000,
      totalReservedUsd: totalMicros / 1000000
    })
  ) as Omit<RealQualityPriceProof, 'hash'>
  return freeze({ ...snapshot, hash: createHash('sha256').update(canonical(snapshot)).digest('hex') })
}
