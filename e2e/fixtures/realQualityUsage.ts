import { createHash } from 'node:crypto'
import type { UsageCall } from '../../src/shared/agent'

type Fingerprint = Readonly<{ id: string; sha256: string }>
type Target = Readonly<{ providerId: string; model: string }>
export type RealQualityUsageBaseline = Readonly<{
  schemaVersion: 'real-quality-usage-baseline-v1'
  sha256: string
  calls: readonly Fingerprint[]
}>
export type RealQualityUsageSnapshot = Readonly<{
  schemaVersion: 'real-quality-usage-v1'
  baselineSha256: string
  target: Target
  calls: readonly Fingerprint[]
  /** Actual new UsageCall costs only; historical calls and reservations are excluded. */
  cumulativeUsd: number
  cumulativeUsdExact: string
  newCallCount: number
}>
export type RealQualityUsageReservation = Readonly<{ actionId: string; maxUsd: number }>
export type RealQualityUsageAdmission = Readonly<{
  state: 'reserved' | 'pending'
  canStart: boolean
  pending: readonly RealQualityUsageReservation[]
  cumulativeUsd: number
  pendingReservedUsd: number
  remainingUsd: number
  availableUsd: number
}>

function fail(code: string): never {
  throw new Error('REAL_QUALITY_USAGE_' + code)
}
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.length > 0
const validUsd = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0

// Compare the public decimal values exactly, without a floating-point epsilon
// that could authorize an amount above the limit. No price is inferred here.
type Decimal = { units: bigint; scale: number }
function decimal(value: number | string): Decimal {
  const [mantissa, exponent = '0'] = String(value).toLowerCase().split('e'),
    [whole, fraction = ''] = mantissa.split('.'),
    scale = fraction.length - Number(exponent),
    units = BigInt(whole + fraction)
  return scale < 0 ? { units: units * 10n ** BigInt(-scale), scale: 0 } : { units, scale }
}
function add(left: Decimal, right: Decimal, sign = 1n): Decimal {
  const scale = Math.max(left.scale, right.scale)
  return {
    units: left.units * 10n ** BigInt(scale - left.scale) + sign * right.units * 10n ** BigInt(scale - right.scale),
    scale
  }
}
function text(value: Decimal) {
  const digits = (value.units < 0n ? -value.units : value.units).toString().padStart(value.scale + 1, '0'),
    unsigned = value.scale ? (digits.slice(0, -value.scale) + '.' + digits.slice(-value.scale)).replace(/\.?0+$/, '') : digits
  return (value.units < 0n ? '-' : '') + (unsigned || '0')
}
function number(value: Decimal) {
  const result = Number(text(value))
  if (!Number.isFinite(result)) fail('USD_INVALID')
  return result
}
function money(value: number) {
  if (!validUsd(value)) fail('USD_INVALID')
  return decimal(value)
}
const sum = (values: readonly number[]) => values.reduce((total, value) => add(total, money(value)), decimal(0))

function indexCalls(calls: readonly UsageCall[]) {
  const result = new Map<string, { fingerprint: Fingerprint; call: UsageCall }>()
  for (const call of calls) {
    if (!call || !nonempty(call.id)) fail('RECORD_INVALID')
    if (result.has(call.id)) fail('DUPLICATE_ID')
    if (call.cost !== null && !validUsd(call.cost)) fail('COST_INVALID')
    const fields = Object.entries(call).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    if (
      fields.some(
        ([, value]) =>
          value !== null &&
          typeof value !== 'string' &&
          typeof value !== 'boolean' &&
          !(typeof value === 'number' && Number.isFinite(value))
      )
    )
      fail('RECORD_INVALID')
    result.set(call.id, { fingerprint: Object.freeze({ id: call.id, sha256: digest(fields) }), call })
  }
  return result
}
function fingerprints(rows: ReturnType<typeof indexCalls>) {
  return Object.freeze(
    [...rows.values()].map((row) => row.fingerprint).sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
  )
}
function fingerprintIndex(calls: readonly Fingerprint[]) {
  const result = new Map<string, Fingerprint>()
  for (const call of calls) {
    if (!nonempty(call.id) || !/^[a-f0-9]{64}$/.test(call.sha256)) fail('SNAPSHOT_CHANGED')
    if (result.has(call.id)) fail('DUPLICATE_ID')
    result.set(call.id, call)
  }
  return result
}
function assertRetained(previous: ReadonlyMap<string, Fingerprint>, current: ReturnType<typeof indexCalls>) {
  for (const [id, fingerprint] of previous) {
    const row = current.get(id)
    if (!row) fail('RECORD_MISSING')
    if (row.fingerprint.sha256 !== fingerprint.sha256) fail('RECORD_CHANGED')
  }
}
function actual(
  rows: ReturnType<typeof indexCalls>,
  baseline: ReadonlyMap<string, Fingerprint>,
  selected: ReadonlyMap<string, Fingerprint>
) {
  const costs: number[] = []
  for (const id of [...selected.keys()].sort()) {
    if (baseline.has(id)) continue
    const cost = rows.get(id)!.call.cost
    if (cost === null) fail('COST_UNKNOWN')
    costs.push(cost)
  }
  const usd = sum(costs)
  return { cumulativeUsd: number(usd), cumulativeUsdExact: text(usd), newCallCount: costs.length }
}
function assertSnapshot(snapshot: RealQualityUsageSnapshot) {
  if (
    snapshot.schemaVersion !== 'real-quality-usage-v1' ||
    !nonempty(snapshot.target.providerId) ||
    !nonempty(snapshot.target.model) ||
    !validUsd(snapshot.cumulativeUsd) ||
    !Number.isSafeInteger(snapshot.newCallCount) ||
    snapshot.newCallCount < 0 ||
    typeof snapshot.cumulativeUsdExact !== 'string' ||
    snapshot.cumulativeUsdExact.length > 1024 ||
    !/^(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/.test(snapshot.cumulativeUsdExact) ||
    Number(snapshot.cumulativeUsdExact) !== snapshot.cumulativeUsd
  )
    fail('SNAPSHOT_CHANGED')
}

/** Freeze the complete first public calls result before any paid action. The
 * caller persists this safe fingerprint baseline in its bound checkpoint. */
export function captureRealQualityUsageBaseline(calls: readonly UsageCall[]): RealQualityUsageBaseline {
  const captured = fingerprints(indexCalls(calls))
  return Object.freeze({ schemaVersion: 'real-quality-usage-baseline-v1', sha256: digest(captured), calls: captured })
}

/** Requires all pages, not a time/provider-filtered subset. Both the original
 * baseline and every previously observed new call must remain unchanged. */
export function reconcileRealQualityUsage(
  calls: readonly UsageCall[],
  input: { baseline: RealQualityUsageBaseline; target: Target; previous?: RealQualityUsageSnapshot }
): RealQualityUsageSnapshot {
  const { baseline, target, previous } = input,
    old = fingerprintIndex(baseline.calls),
    current = indexCalls(calls)
  if (baseline.schemaVersion !== 'real-quality-usage-baseline-v1' || digest(baseline.calls) !== baseline.sha256) fail('BASELINE_CHANGED')
  if (!nonempty(target.providerId) || !nonempty(target.model)) fail('TARGET_MISMATCH')
  assertRetained(old, current)
  if (previous) {
    assertSnapshot(previous)
    if (
      previous.baselineSha256 !== baseline.sha256 ||
      previous.target.providerId !== target.providerId ||
      previous.target.model !== target.model
    )
      fail('SNAPSHOT_BINDING_CHANGED')
    const seen = fingerprintIndex(previous.calls)
    if ([...old].some(([id, item]) => seen.get(id)?.sha256 !== item.sha256)) fail('SNAPSHOT_CHANGED')
    assertRetained(seen, current)
    const measured = actual(current, old, seen)
    if (
      measured.cumulativeUsd !== previous.cumulativeUsd ||
      measured.cumulativeUsdExact !== previous.cumulativeUsdExact ||
      measured.newCallCount !== previous.newCallCount
    )
      fail('SNAPSHOT_CHANGED')
  }
  for (const [id, row] of current)
    if (!old.has(id) && (row.call.providerId !== target.providerId || row.call.model !== target.model)) fail('TARGET_MISMATCH')
  const captured = fingerprints(current)
  return Object.freeze({
    schemaVersion: 'real-quality-usage-v1',
    baselineSha256: baseline.sha256,
    target: Object.freeze({ ...target }),
    calls: captured,
    ...actual(current, old, fingerprintIndex(captured))
  })
}

/** Data admission only: persist the returned hold before the external action.
 * Only a confirmed owner receipt may settle a hold. Calls do not establish that
 * ownership, and a pending action never receives permission to execute again. */
export function reserveRealQualityUsage(
  usage: RealQualityUsageSnapshot,
  input: { maxTotalUsd: number; pending: readonly RealQualityUsageReservation[]; next: RealQualityUsageReservation }
): RealQualityUsageAdmission {
  assertSnapshot(usage)
  const limit = money(input.maxTotalUsd),
    next = { ...input.next },
    holds = input.pending.map((hold) => ({ ...hold })),
    ids = new Set<string>()
  for (const hold of [...holds, next]) {
    if (!nonempty(hold.actionId) || !/^[a-zA-Z0-9:_-]{1,160}$/.test(hold.actionId)) fail('ACTION_INVALID')
    money(hold.maxUsd)
  }
  for (const hold of holds) {
    if (ids.has(hold.actionId)) fail('DUPLICATE_PENDING_ACTION')
    ids.add(hold.actionId)
  }
  const existing = holds.find((hold) => hold.actionId === next.actionId),
    remaining = add(limit, decimal(usage.cumulativeUsdExact), -1n)
  if (existing && existing.maxUsd !== next.maxUsd) fail('PENDING_ACTION_CHANGED')
  if (!existing) {
    if (add(remaining, sum([...holds, next].map((hold) => hold.maxUsd)), -1n).units < 0n) fail('RESERVATION_EXCEEDS_REMAINING')
    holds.push(next)
  }
  const reserved = sum(holds.map((hold) => hold.maxUsd))
  return Object.freeze({
    state: existing ? 'pending' : 'reserved',
    canStart: !existing,
    pending: Object.freeze(holds.map((hold) => Object.freeze(hold))),
    cumulativeUsd: usage.cumulativeUsd,
    pendingReservedUsd: number(reserved),
    remainingUsd: number(remaining),
    availableUsd: number(add(remaining, reserved, -1n))
  })
}
