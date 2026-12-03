import { afterEach, expect, it, vi } from 'vitest'
import { proveRealQualityPrice, type RealQualityPriceProofInput } from './realQualityPriceProof'

const input = (): RealQualityPriceProofInput => ({
  provider: { id: 'saved-provider', kind: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', modelCaps: {} },
  target: { providerId: 'saved-provider', model: 'deepseek-flash', effort: 'off' },
  money: { rates: {} },
  limits: { generationCalls: 2, judgeCalls: 1, maxUsd: 4 }
})
afterEach(() => vi.useRealTimers())

it('reserves all physical generation and judge caps at the standard peak price, including retries and crashed sends', () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-11-16T02:00:00Z'))
  const proof = proveRealQualityPrice(input())
  expect(proof).toMatchObject({
    context: 1000000,
    perPhysicalSendUsd: 1.2,
    totalReservedUsd: 3.6,
    price: { source: 'official', native: { currency: 'USD', input: 0.3, cachedInput: 0.006, output: 1.2 } },
    caps: { contextSource: 'builtin' }
  })
  vi.setSystemTime(new Date('2026-11-15T22:00:00Z'))
  expect(proveRealQualityPrice(input())).toEqual(proof)
  expect(proof.hash).toMatch(/^[a-f0-9]{64}$/)
  expect(proof.calibrationHash).toMatch(/^[a-f0-9]{64}$/)
})

it('uses the selected custom price, its actual caps, and the largest possible cache/input/output rate', () => {
  const value = input()
  value.provider.modelCaps['deepseek-flash'] = {
    context: 2000,
    price: { currency: 'USD', input: 5, cachedInput: 100, output: 2, offPeak: 'deepseek' }
  }
  expect(proveRealQualityPrice(value)).toMatchObject({
    context: 2000,
    caps: { contextSource: 'manual' },
    price: { source: 'custom', usdPerMillion: { input: 5, cachedInput: 100, output: 2 } },
    perPhysicalSendUsd: 0.2,
    totalReservedUsd: 0.6
  })
  delete value.provider.modelCaps['deepseek-flash'].price!.cachedInput
  expect(proveRealQualityPrice(value)).toMatchObject({ perPhysicalSendUsd: 0.01, totalReservedUsd: 0.03 })
})

it('rounds a fractional micro-USD reservation upward before multiplying the complete call cap', () => {
  const value = input()
  value.provider.modelCaps['deepseek-flash'] = { context: 1024 }
  expect(proveRealQualityPrice(value)).toMatchObject({ perPhysicalSendUsd: 0.001229, totalReservedUsd: 0.003687 })
  value.limits.maxUsd = 0.0036869
  expect(() => proveRealQualityPrice(value)).toThrow('BUDGET_EXCEEDED')
  value.limits.maxUsd = 0.003687
  expect(proveRealQualityPrice(value).totalReservedUsd).toBe(0.003687)
})

it('converts only an explicit, finite non-USD rate and does not promote a reference FX fallback', () => {
  const value = input()
  value.provider.modelCaps['deepseek-flash'] = { context: 2000, price: { currency: 'CNY', input: 8, output: 16 } }
  expect(() => proveRealQualityPrice(value)).toThrow('FX_UNKNOWN')
  value.money.rates.CNY = 2
  expect(proveRealQualityPrice(value)).toMatchObject({
    price: { conversion: { currency: 'CNY', unitsPerUsd: 2, source: 'configured' }, usdPerMillion: { input: 4, output: 8 } },
    perPhysicalSendUsd: 0.016,
    totalReservedUsd: 0.048
  })
})

it('distinguishes an explicitly known zero price from missing price fields', () => {
  const value = input()
  value.provider.modelCaps['deepseek-flash'] = { price: { currency: 'USD', input: 0, cachedInput: 0, output: 0 } }
  value.limits.maxUsd = 0
  expect(proveRealQualityPrice(value)).toMatchObject({ perPhysicalSendUsd: 0, totalReservedUsd: 0 })
  Reflect.deleteProperty(value.provider.modelCaps['deepseek-flash'].price!, 'input')
  expect(() => proveRealQualityPrice(value)).toThrow(/T074_PRICE_PROOF_/)
})

it('makes a detached deeply frozen snapshot with deterministic restart/order-independent identity', () => {
  const value = input(),
    proof = proveRealQualityPrice(value),
    reordered = {
      limits: { maxUsd: 4, judgeCalls: 1, generationCalls: 2 },
      money: { rates: {} },
      target: value.target,
      provider: value.provider
    }
  expect(proveRealQualityPrice(JSON.parse(JSON.stringify(value)))).toEqual(proof)
  expect(proveRealQualityPrice(reordered).hash).toBe(proof.hash)
  expect(Object.isFrozen(proof)).toBe(true)
  expect(Object.isFrozen(proof.price.native)).toBe(true)
  expect(Object.isFrozen(proof.caps.auto)).toBe(true)
  value.provider.modelCaps['deepseek-flash'] = { context: 2000 }
  value.limits.generationCalls = 1
  expect(proof.context).toBe(1000000)
  expect(proof.limits.generationCalls).toBe(2)
  expect(proveRealQualityPrice(value).hash).not.toBe(proof.hash)
})

it('pins the selected custom price and FX instead of only the resulting total', () => {
  const value = input()
  value.provider.modelCaps['deepseek-flash'] = { context: 2000, price: { currency: 'CNY', input: 8, output: 16 } }
  value.money.rates.CNY = 2
  const original = proveRealQualityPrice(value)
  value.provider.modelCaps['deepseek-flash'].price!.input = 16
  value.provider.modelCaps['deepseek-flash'].price!.output = 32
  value.money.rates.CNY = 4
  const changed = proveRealQualityPrice(value)
  expect(changed.totalReservedUsd).toBe(original.totalReservedUsd)
  expect(changed.hash).not.toBe(original.hash)
})

it('does not freeze caller settings or retain caller-owned custom price objects', () => {
  const value = input()
  value.provider.modelCaps['deepseek-flash'] = { price: { currency: 'USD', input: 0.2, output: 0.4 } }
  const proof = proveRealQualityPrice(value)
  expect(Object.isFrozen(value.provider.modelCaps['deepseek-flash'].price)).toBe(false)
  expect(Object.isFrozen(proof.capsOverride.price)).toBe(true)
  value.provider.modelCaps['deepseek-flash'].price!.output = 0.8
  expect(proof.price.native.output).toBe(0.4)
  expect(proof.capsOverride.price!.output).toBe(0.4)
})

it('accepts only the safe provider projection and omits unrelated model metadata from the snapshot', () => {
  const value = input()
  value.provider.modelCaps['unrelated'] = { private: 'SECRET_OTHER_MODEL' } as RealQualityPriceProofInput['provider']['modelCaps'][string]
  const proof = proveRealQualityPrice(value)
  expect(JSON.stringify(proof)).not.toContain('SECRET_OTHER_MODEL')
  const unsafe = { ...value, provider: { ...value.provider, keyHint: 'SECRET_KEY_SUFFIX' } }
  expect(() => proveRealQualityPrice(unsafe)).toThrow('INPUT_INVALID')
  try {
    proveRealQualityPrice(unsafe)
  } catch (error) {
    expect(String(error)).not.toContain('SECRET_KEY_SUFFIX')
  }
})

it.each([
  'http://api.deepseek.com/v1',
  'https://api.deepseek.com.evil.invalid/v1',
  'https://api.deepseek.com:8443/v1',
  'https://secret:credential@api.deepseek.com/v1',
  'https://api.deepseek.com/v2',
  'https://api.deepseek.com/v1?key=SECRET',
  'https://api.deepseek.com/v1#secret',
  'https://api.deepseek.com/v1?',
  'https://api.deepseek.com/v1#',
  'https://127.0.0.1/v1',
  'not a URL'
])('refuses an unproved official endpoint: %s', (baseUrl) => {
  const value = input()
  value.provider.baseUrl = baseUrl
  expect(() => proveRealQualityPrice(value)).toThrow(/T074_PRICE_PROOF_/)
})

it('canonicalizes an equivalent official endpoint without changing its budget proof', () => {
  const value = input(),
    original = proveRealQualityPrice(value)
  value.provider.baseUrl = 'https://API.DEEPSEEK.COM:443/v1/'
  expect(proveRealQualityPrice(value)).toEqual(original)
})

const invalid: [string, (value: RealQualityPriceProofInput) => void][] = [
  [
    'wrong saved provider',
    (v) => {
      v.target.providerId = 'other'
    }
  ],
  [
    'wrong provider kind',
    (v) => {
      v.provider.kind = 'openai'
    }
  ],
  [
    'unsupported effort',
    (v) => {
      v.target.effort = 'medium'
    }
  ],
  [
    'negative generation count',
    (v) => {
      v.limits.generationCalls = -1
    }
  ],
  [
    'fractional judge count',
    (v) => {
      v.limits.judgeCalls = 0.5
    }
  ],
  [
    'unknown call count',
    (v) => {
      v.limits.judgeCalls = NaN
    }
  ],
  [
    'unsafe combined count',
    (v) => {
      v.limits.generationCalls = Number.MAX_SAFE_INTEGER
    }
  ],
  [
    'no calls',
    (v) => {
      v.limits.generationCalls = 0
      v.limits.judgeCalls = 0
    }
  ],
  [
    'negative USD limit',
    (v) => {
      v.limits.maxUsd = -1
    }
  ],
  [
    'unknown USD limit',
    (v) => {
      v.limits.maxUsd = NaN
    }
  ],
  [
    'infinite USD limit',
    (v) => {
      v.limits.maxUsd = Infinity
    }
  ],
  [
    'output price negative',
    (v) => {
      v.provider.modelCaps['deepseek-flash'] = { price: { currency: 'USD', input: 1, output: -1 } }
    }
  ],
  [
    'input price NaN',
    (v) => {
      v.provider.modelCaps['deepseek-flash'] = { price: { currency: 'USD', input: NaN, output: 1 } }
    }
  ],
  [
    'cache price infinite',
    (v) => {
      v.provider.modelCaps['deepseek-flash'] = { price: { currency: 'USD', input: 1, output: 1, cachedInput: Infinity } }
    }
  ],
  [
    'cache price negative',
    (v) => {
      v.provider.modelCaps['deepseek-flash'] = { price: { currency: 'USD', input: 1, output: 1, cachedInput: -1 } }
    }
  ],
  [
    'invalid currency',
    (v) => {
      v.provider.modelCaps['deepseek-flash'] = { price: { currency: 'usd', input: 1, output: 1 } }
    }
  ],
  [
    'invalid context override',
    (v) => {
      v.provider.modelCaps['deepseek-flash'] = { context: 0 }
    }
  ],
  [
    'unknown reported context',
    (v) => {
      v.provider.modelCaps['deepseek-flash'] = { reportedContext: NaN }
    }
  ],
  [
    'invalid learned context',
    (v) => {
      v.provider.modelCaps['deepseek-flash'] = { learnedContext: Infinity }
    }
  ],
  [
    'zero FX',
    (v) => {
      v.money.rates.CNY = 0
    }
  ],
  [
    'unknown FX',
    (v) => {
      v.money.rates.CNY = NaN
    }
  ],
  [
    'USD no longer identity',
    (v) => {
      v.money.rates.USD = 2
    }
  ],
  [
    'overflowed quote',
    (v) => {
      v.provider.modelCaps['deepseek-flash'] = { price: { currency: 'USD', input: 1, output: Number.MAX_VALUE } }
    }
  ],
  [
    'underflowed conversion',
    (v) => {
      v.provider.modelCaps['deepseek-flash'] = { price: { currency: 'CNY', input: Number.MIN_VALUE, output: Number.MIN_VALUE } }
      v.money.rates.CNY = 10000000
    }
  ]
]
it.each(invalid)('fails closed on %s', (_name, mutate) => {
  const value = input()
  mutate(value)
  expect(() => proveRealQualityPrice(value)).toThrow(/T074_PRICE_PROOF_/)
})

it('refuses unknown prices, reference prices, and an otherwise priced unsupported model', () => {
  const value = input()
  value.target.model = 'unknown-model'
  expect(() => proveRealQualityPrice(value)).toThrow('PRICE_UNKNOWN')
  value.target.model = 'glm-5.3'
  expect(() => proveRealQualityPrice(value)).toThrow('REFERENCE_PRICE')
  value.target.model = 'deepseek-v4-pro'
  expect(() => proveRealQualityPrice(value)).toThrow('MODEL_UNSUPPORTED')
})

it('blocks the first charge when the complete round reservation exceeds maxUsd', () => {
  const value = input()
  value.limits.maxUsd = 3.599999
  expect(() => proveRealQualityPrice(value)).toThrow('BUDGET_EXCEEDED')
  value.limits.maxUsd = 3.6
  expect(proveRealQualityPrice(value).totalReservedUsd).toBe(3.6)
})

it('does not gain credit when multiplying a just-below-boundary USD limit rounds up', () => {
  const value = input()
  value.provider.modelCaps['deepseek-flash'] = { context: 2000, price: { currency: 'USD', input: 0, output: 0.0005 } }
  value.limits = { generationCalls: 4, judgeCalls: 1, maxUsd: 0.0000049999999999999996 }
  expect(() => proveRealQualityPrice(value)).toThrow('BUDGET_EXCEEDED')
  value.limits.maxUsd = 0.000005
  expect(proveRealQualityPrice(value).totalReservedUsd).toBe(0.000005)
})

it('accepts an explicitly zero purpose cap without resetting or inventing another allowance', () => {
  const value = input()
  value.limits.generationCalls = 0
  expect(proveRealQualityPrice(value).totalReservedUsd).toBe(1.2)
})
