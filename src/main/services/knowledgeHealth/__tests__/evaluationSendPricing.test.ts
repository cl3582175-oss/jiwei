import { afterEach, expect, it, vi } from 'vitest'
import { resolveCaps, type ModelPrice } from '@shared/ai'
import { contextProfile, createContextPlanner, type ContextPlanRecord } from '../../ai/contextPlan'
import { evaluationSendCostUpperBoundUsd } from '../evaluationSendPricing'

const profile = contextProfile({
    kind: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-flash',
    caps: resolveCaps('deepseek-flash', { 'deepseek-flash': { context: 1048576 } }, 'deepseek')
  }),
  record = createContextPlanner(profile).prepare({
    system: 's'.repeat(90000),
    messages: [{ role: 'user', content: 'u'.repeat(1000) }],
    built: { maxOutputTokens: 4802 }
  }),
  input = {
    record,
    binding: { profile },
    wireOutputTokens: 4802,
    tokens: 100000,
    price: { currency: 'USD', input: 0.3, cachedInput: 0.006, output: 1.2 } as ModelPrice,
    money: { rates: {} }
  }
afterEach(() => vi.useRealTimers())

it('reserves a verified large input within its USD cap without pricing all input at the output rate', () => {
  // The real calibrated ledger contains 100,000 inclusive reserved tokens.
  // The former $0.12 max-rate reservation rejected the unchanged $0.04 cap.
  const usd = evaluationSendCostUpperBoundUsd(input)
  expect(usd).toBeCloseTo(0.0357624, 12)
  expect(usd).toBeLessThanOrEqual(0.04)
})

it.each([
  [2, 5, 1, 0.5],
  [5, 2, 1, 0.5],
  [2, undefined, 0.5, 0.2],
  [1, 1, 0, 0.1],
  [0, 0, 3, 0.014406],
  [0, 0, 0, 0],
  [1, 6, 0.25, 0.6]
] as const)('bounds every cache mixture when input=%s cached=%s output=%s', (uncached, cached, output, expected) => {
  const usd = evaluationSendCostUpperBoundUsd({
    ...input,
    price: { currency: 'USD', input: uncached, cachedInput: cached, output }
  })
  expect(usd).toBeCloseTo(expected, 12)
})

it('dominates actual usage across deterministic varied prices, cache mixtures and output usage', () => {
  let state = 872341
  const next = (limit: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state % limit
  }
  for (let n = 0; n < 250; n++) {
    const price = { currency: 'USD', input: next(2000) / 100, cachedInput: next(2000) / 100, output: next(2000) / 100 },
      usd = evaluationSendCostUpperBoundUsd({ ...input, price })!,
      actualInput = next(95199),
      cached = next(actualInput + 1),
      output = next(4803),
      actualUsd = ((actualInput - cached) * price.input + cached * price.cachedInput + output * price.output) / 1000000
    // Actual input cannot exceed 95,198: inclusive reservation minus output.
    expect(usd + 1e-12).toBeGreaterThanOrEqual(actualUsd)
    expect(usd).toBeLessThanOrEqual((Math.max(price.input, price.cachedInput, price.output) * 100000) / 1000000)
  }
})

it('does not assume cache hits or time-of-day discounts', () => {
  vi.useFakeTimers()
  const discounted = { ...input, price: { ...input.price, offPeak: 'deepseek' as const } }
  vi.setSystemTime(new Date('2026-11-16T02:00:00Z'))
  expect(evaluationSendCostUpperBoundUsd(discounted)).toBeCloseTo(0.0357624, 12)
  vi.setSystemTime(new Date('2026-11-15T12:00:00Z'))
  expect(evaluationSendCostUpperBoundUsd(discounted)).toBeCloseTo(0.0357624, 12)
})

it('converts a known currency without a display fallback', () => {
  expect(
    evaluationSendCostUpperBoundUsd({ ...input, price: { ...input.price, currency: 'CNY' }, money: { rates: { CNY: 10 } } })
  ).toBeCloseTo(0.00357624, 12)
  expect(evaluationSendCostUpperBoundUsd({ ...input, price: { ...input.price, currency: 'ZZZ' } })).toBeNull()
  expect(evaluationSendCostUpperBoundUsd({ ...input, price: null })).toBeNull()
})

it('uses an exact aggregate input count without treating unknown component counts as zero', () => {
  const counted: ContextPlanRecord = {
    ...record,
    plan: {
      ...record.plan,
      capabilitySource: 'provider_count',
      inputTotal: { state: 'exact', tokens: 95198, tokenizerId: 'fixture-count', version: 'fixture' },
      tokenLedger: { ...record.plan.tokenLedger, system: { state: 'unknown', reasonCode: 'COMPONENT_UNAVAILABLE' } }
    }
  }
  expect(evaluationSendCostUpperBoundUsd({ ...input, record: counted })).toBeCloseTo(0.0343218, 12)
})

it.each(['input', 'cachedInput', 'output'] as const)('rejects invalid %s prices instead of offsetting them', (field) => {
  for (const value of [-1, NaN, Infinity])
    expect(evaluationSendCostUpperBoundUsd({ ...input, price: { ...input.price, [field]: value } })).toBeNull()
})

it('keeps the former conservative quote when reasoning or output contracts are unverified', () => {
  const quote = (value: Partial<Parameters<typeof evaluationSendCostUpperBoundUsd>[0]>) =>
      expect(evaluationSendCostUpperBoundUsd({ ...input, ...value })).toBeCloseTo(0.12, 12),
    changeLedger = (ledger: Partial<ContextPlanRecord['plan']['tokenLedger']>): ContextPlanRecord => ({
      ...record,
      plan: { ...record.plan, tokenLedger: { ...record.plan.tokenLedger, ...ledger } }
    })
  quote({ wireOutputTokens: 4801 })
  quote({ wireOutputTokens: '4802' })
  quote({ binding: { profile: { ...profile, reasoning: 'unknown' } } })
  quote({ record: { ...record, reasoning: 'unknown' } })
  quote({ record: changeLedger({ output: { state: 'unknown', reasonCode: 'OUTPUT_UNVERIFIED' } }) })
  quote({ record: { ...record, budget: { maxOutputTokens: 4801 } } })
  quote({ record: changeLedger({ reasoning: { state: 'unknown', reasonCode: 'REASONING_UNVERIFIED' } }) })
  quote({ record: changeLedger({ reasoning: { state: 'exact', tokens: 1, tokenizerId: 'fixture', version: 'fixture' } }) })
  quote({ record: { ...record, plan: { ...record.plan, budgetState: 'unverifiable' } } })
  quote({ record: changeLedger({ system: { state: 'unknown', reasonCode: 'INPUT_UNVERIFIED' } }) })
  quote({
    record: {
      ...record,
      plan: { ...record.plan, inputTotal: { state: 'unknown', reasonCode: 'INPUT_UNVERIFIED' } }
    }
  })
  quote({
    record: {
      ...record,
      plan: { ...record.plan, inputTotal: { state: 'exact', tokens: 95000, tokenizerId: 'fixture', version: 'fixture' } }
    }
  })
})
