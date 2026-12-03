import { expect, it } from 'vitest'
import type { UsageCall } from '../../src/shared/agent'
import { captureRealQualityUsageBaseline, reconcileRealQualityUsage, reserveRealQualityUsage } from './realQualityUsage'

const target = { providerId: 'allowed-provider', model: 'selected-model' }
const call = (id: string, cost: number | null, changes: Partial<UsageCall> = {}): UsageCall => ({
  id,
  at: 1000,
  purpose: 'chat',
  caller: 'real public caller',
  providerId: target.providerId,
  providerName: 'Private provider name',
  model: target.model,
  inputTokens: 12,
  outputTokens: 8,
  cachedInputTokens: 2,
  reasoningTokens: 1,
  cost,
  saved: 0,
  durationMs: 25,
  conversationId: 'private-conversation-id',
  ...changes
})
const old = call('old', null, { providerId: 'historical-provider', model: 'historical-model' })

it('excludes the immutable historical baseline and retains only safe fingerprints', () => {
  const baseline = captureRealQualityUsageBaseline([old]),
    usage = reconcileRealQualityUsage([old, call('new', 0.125)], { baseline, target })
  expect(usage).toMatchObject({ cumulativeUsd: 0.125, cumulativeUsdExact: '0.125', newCallCount: 1 })
  expect(JSON.stringify({ baseline, usage })).not.toContain('private-conversation-id')
  expect(JSON.stringify({ baseline, usage })).not.toContain('Private provider name')
  expect(JSON.stringify({ baseline, usage })).not.toContain('real public caller')
})

it('does not reset accumulated run cost after serialization and restart', () => {
  const baseline = captureRealQualityUsageBaseline([old]),
    first = reconcileRealQualityUsage([call('one', 0.1), old], { baseline, target }),
    previous = JSON.parse(JSON.stringify(first)) as typeof first,
    resumed = reconcileRealQualityUsage([call('two', 0.2), old, call('one', 0.1)], { baseline, target, previous })
  expect(resumed).toMatchObject({ cumulativeUsd: 0.3, cumulativeUsdExact: '0.3', newCallCount: 2 })
  expect(reconcileRealQualityUsage([call('one', 0.1), call('two', 0.2), old], { baseline, target, previous: resumed })).toEqual(resumed)
})

it('rejects a missing or rewritten baseline including fields unrelated to cost', () => {
  const baseline = captureRealQualityUsageBaseline([old])
  expect(() => reconcileRealQualityUsage([], { baseline, target })).toThrow('REAL_QUALITY_USAGE_RECORD_MISSING')
  for (const changes of [{ cost: 0 }, { providerName: 'renamed' }, { reasoningTokens: 2 }, { conversationId: null }])
    expect(() => reconcileRealQualityUsage([call('old', null, { ...old, ...changes })], { baseline, target })).toThrow(
      'REAL_QUALITY_USAGE_RECORD_CHANGED'
    )
})

it('also protects every already observed run call after restart', () => {
  const baseline = captureRealQualityUsageBaseline([old]),
    previous = reconcileRealQualityUsage([old, call('one', 0.1)], { baseline, target })
  expect(() => reconcileRealQualityUsage([old], { baseline, target, previous })).toThrow('REAL_QUALITY_USAGE_RECORD_MISSING')
  expect(() => reconcileRealQualityUsage([old, call('one', 0.09)], { baseline, target, previous })).toThrow(
    'REAL_QUALITY_USAGE_RECORD_CHANGED'
  )
  expect(() =>
    reconcileRealQualityUsage([old, call('one', 0.1)], { baseline, target, previous: { ...previous, cumulativeUsd: 0 } })
  ).toThrow('REAL_QUALITY_USAGE_SNAPSHOT_CHANGED')
})

it.each([null, NaN, Infinity, -Infinity, -0.01])('rejects unknown or invalid new cost %s without treating it as zero', (cost) => {
  const baseline = captureRealQualityUsageBaseline([old])
  expect(() => reconcileRealQualityUsage([old, call('unknown', cost)], { baseline, target })).toThrow('REAL_QUALITY_USAGE_COST_')
})

it.each([{ providerId: 'other-provider' }, { providerId: null }, { model: 'other-model' }])(
  'rejects unauthorized new calls %o',
  (changes) => {
    const baseline = captureRealQualityUsageBaseline([old])
    expect(() => reconcileRealQualityUsage([old, call('new', 0, changes)], { baseline, target })).toThrow(
      'REAL_QUALITY_USAGE_TARGET_MISMATCH'
    )
  }
)

it('rejects duplicate call ids and changed baseline or target across restarts', () => {
  expect(() => captureRealQualityUsageBaseline([old, old])).toThrow('REAL_QUALITY_USAGE_DUPLICATE_ID')
  const baseline = captureRealQualityUsageBaseline([old]),
    previous = reconcileRealQualityUsage([old], { baseline, target }),
    replacement = captureRealQualityUsageBaseline([old, call('silently-baselined', 1)])
  expect(() => reconcileRealQualityUsage([old, call('silently-baselined', 1)], { baseline: replacement, target, previous })).toThrow(
    'REAL_QUALITY_USAGE_SNAPSHOT_BINDING_CHANGED'
  )
  expect(() => reconcileRealQualityUsage([old], { baseline, target: { ...target, model: 'replacement' }, previous })).toThrow(
    'REAL_QUALITY_USAGE_SNAPSHOT_BINDING_CHANGED'
  )
})

it('requires the explicit next action maximum to fit after actual cost and pending holds', () => {
  const usage = reconcileRealQualityUsage([call('spent', 0.1)], { baseline: captureRealQualityUsageBaseline([]), target }),
    pending = [{ actionId: 'unknown-owner-receipt', maxUsd: 0.1 }],
    admitted = reserveRealQualityUsage(usage, { maxTotalUsd: 0.3, pending, next: { actionId: 'next', maxUsd: 0.1 } })
  expect(admitted).toMatchObject({
    state: 'reserved',
    canStart: true,
    cumulativeUsd: 0.1,
    pendingReservedUsd: 0.2,
    remainingUsd: 0.2,
    availableUsd: 0
  })
  expect(admitted.pending).toEqual([...pending, { actionId: 'next', maxUsd: 0.1 }])
  expect(pending).toEqual([{ actionId: 'unknown-owner-receipt', maxUsd: 0.1 }])
  expect(() => reserveRealQualityUsage(usage, { maxTotalUsd: 0.299, pending, next: { actionId: 'next', maxUsd: 0.1 } })).toThrow(
    'REAL_QUALITY_USAGE_RESERVATION_EXCEEDS_REMAINING'
  )
})

it('keeps an unresolved forwarded action reserved without authorizing a resend', () => {
  const baseline = captureRealQualityUsageBaseline([]),
    usage = reconcileRealQualityUsage([call('spent', 0.2)], { baseline, target }),
    pending = [{ actionId: 'uncertain', maxUsd: 0.2 }],
    resumed = reserveRealQualityUsage(usage, {
      maxTotalUsd: 0.3,
      pending: JSON.parse(JSON.stringify(pending)),
      next: { actionId: 'uncertain', maxUsd: 0.2 }
    })
  expect(resumed).toMatchObject({ state: 'pending', canStart: false, cumulativeUsd: 0.2, pendingReservedUsd: 0.2, availableUsd: -0.1 })
  expect(resumed.pending).toEqual(pending)
  expect(() => reserveRealQualityUsage(usage, { maxTotalUsd: 0.3, pending, next: { actionId: 'uncertain', maxUsd: 0.1 } })).toThrow(
    'REAL_QUALITY_USAGE_PENDING_ACTION_CHANGED'
  )
  expect(() =>
    reconcileRealQualityUsage([call('spent', 0.2), call('unknown-terminal', null)], { baseline, target, previous: usage })
  ).toThrow('REAL_QUALITY_USAGE_COST_UNKNOWN')
  expect(pending).toEqual([{ actionId: 'uncertain', maxUsd: 0.2 }])
})

it.each([undefined, null, NaN, Infinity, -1])('rejects an absent or invalid next maximum %s', (maxUsd) => {
  const usage = reconcileRealQualityUsage([], { baseline: captureRealQualityUsageBaseline([]), target })
  expect(() =>
    reserveRealQualityUsage(usage, { maxTotalUsd: 1, pending: [], next: { actionId: 'next', maxUsd: maxUsd as number } })
  ).toThrow('REAL_QUALITY_USAGE_USD_INVALID')
})

it('rejects a missing action identity instead of admitting a string-coerced undefined id', () => {
  const usage = reconcileRealQualityUsage([], { baseline: captureRealQualityUsageBaseline([]), target })
  expect(() =>
    reserveRealQualityUsage(usage, { maxTotalUsd: 1, pending: [], next: { actionId: undefined as unknown as string, maxUsd: 0.1 } })
  ).toThrow('REAL_QUALITY_USAGE_ACTION_INVALID')
})

it('preserves public sub-micro-dollar values and checks their exact reservation boundary', () => {
  const usage = reconcileRealQualityUsage([call('one', 1e-7), call('two', 2e-7)], { baseline: captureRealQualityUsageBaseline([]), target })
  expect(usage).toMatchObject({ cumulativeUsd: 3e-7, cumulativeUsdExact: '0.0000003', newCallCount: 2 })
  expect(reserveRealQualityUsage(usage, { maxTotalUsd: 4e-7, pending: [], next: { actionId: 'next', maxUsd: 1e-7 } })).toMatchObject({
    canStart: true,
    remainingUsd: 1e-7,
    availableUsd: 0
  })
})
