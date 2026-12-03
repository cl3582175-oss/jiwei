import { a1Bounds, GoldAtomSchema, OriginalAnchorSchema, sameSource, type GoldAtom, type OriginalAnchor } from './ragCore'

export interface GoldSourceBinding {
  datasetSourceKey: string
  rootRef: GoldAtom['rootRef']
  originalHash: string
  nativeSpans: OriginalAnchor[]
}

/** A source key is a dataset-local physical-original identity, never a title,
 * candidate unit ID or permission grant. Required context shares that binding. */
export function canonicalGoldSourceBindings(atoms: readonly GoldAtom[]): GoldSourceBinding[] {
  return canonicalGoldBindingReferences(atoms.map((atom) => GoldAtomSchema.parse(atom)))
}

export type GoldBindingReference = Pick<
  GoldAtom,
  'id' | 'datasetSourceKey' | 'rootRef' | 'originalHash' | 'nativeSpans' | 'requiredContext'
>
/** Shared original-binding validation also serves explicitly unconfirmed draft
 * annotations. It makes no claim about facts or human provenance. */
export function canonicalGoldBindingReferences(atoms: readonly GoldBindingReference[]): GoldSourceBinding[] {
  const ids = new Set<string>(),
    bindings = new Map<string, GoldSourceBinding>()
  for (const input of atoms) {
    const atom = {
      id: GoldAtomSchema.shape.id.parse(input.id),
      datasetSourceKey: GoldAtomSchema.shape.datasetSourceKey.parse(input.datasetSourceKey),
      rootRef: GoldAtomSchema.shape.rootRef.parse(input.rootRef),
      originalHash: GoldAtomSchema.shape.originalHash.parse(input.originalHash),
      nativeSpans: GoldAtomSchema.shape.nativeSpans.parse(input.nativeSpans),
      requiredContext: GoldAtomSchema.shape.requiredContext.parse(input.requiredContext)
    }
    if (
      [...atom.nativeSpans, ...atom.requiredContext.flatMap((context) => context.spans)].some(
        (span) => !sameSource(span.rootRef, atom.rootRef) || span.originalHash !== atom.originalHash
      )
    )
      throw new Error('Gold must reference immutable original source')
    if (ids.has(atom.id)) throw new Error('Duplicate gold atom identity')
    ids.add(atom.id)
    const previous = bindings.get(atom.datasetSourceKey)
    if (previous && (!sameSource(previous.rootRef, atom.rootRef) || previous.originalHash !== atom.originalHash))
      throw new Error('Dataset source key has a conflicting original binding')
    const binding = previous ?? {
      datasetSourceKey: atom.datasetSourceKey,
      rootRef: atom.rootRef,
      originalHash: atom.originalHash,
      nativeSpans: []
    }
    binding.nativeSpans.push(...atom.nativeSpans, ...atom.requiredContext.flatMap((context) => context.spans))
    bindings.set(atom.datasetSourceKey, binding)
  }
  return [...bindings.values()]
    .sort((a, b) => (a.datasetSourceKey < b.datasetSourceKey ? -1 : a.datasetSourceKey > b.datasetSourceKey ? 1 : 0))
    .map((binding) => ({
      ...binding,
      nativeSpans: [...new Map(binding.nativeSpans.map((span) => [JSON.stringify(span), span])).entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([, span]) => span)
    }))
}

type Interval = readonly [number, number]
type Shape = { group: string; ranges: Interval[] }
type Location = OriginalAnchor['location']
type Rectangle = Extract<Location, { kind: 'image' }>['region']
type CoverageState = 'covered' | 'missing' | 'incomparable'
type ComparisonBudget = { remaining: number }
function spend(budget: ComparisonBudget, work: number): void {
  budget.remaining -= work
  if (budget.remaining < 0) throw new Error('GOLD_COMPARISON_RESOURCE_LIMIT')
}

const shape = (group: string, ...ranges: Interval[]): Shape => ({ group, ranges })
const whole: Interval = [-Infinity, Infinity]
const rectRanges = (rect: Rectangle): Interval[] => [
  [rect.x, rect.x + rect.width],
  [rect.y, rect.y + rect.height]
]

function shapes(location: Location, target?: Location): Shape[] | null {
  if (location.precision !== 'exact' && location.precision !== 'unit') return null
  let result: Shape[]
  switch (location.kind) {
    case 'text':
      result = [shape('text', [location.start, location.end])]
      break
    case 'field':
      result = [shape(`field:${JSON.stringify(location.fieldPath)}`, [location.start, location.end])]
      break
    case 'code':
      result = [
        shape('code:bytes', [location.byteStart, location.byteEnd]),
        shape('code:lines', [location.lineStart, location.lineEnd + 1])
      ]
      break
    case 'sheet': {
      const bounds = a1Bounds(location.region)
      if (!bounds) return null
      result = [
        shape(`sheet:${JSON.stringify(location.sheetId)}`, [bounds.columnStart, bounds.columnEnd + 1], [bounds.rowStart, bounds.rowEnd + 1])
      ]
      break
    }
    case 'native':
      result = [shape(`native:${JSON.stringify([location.recordId, location.blockId ?? null])}`, [0, 1])]
      break
    case 'message':
      result = [shape(`message:${JSON.stringify([location.messageId, location.threadId ?? null])}`, [0, 1])]
      break
    case 'page': {
      if (location.rects?.length === 0) return null
      const pages: Interval = [location.page, (location.pageEnd ?? location.page) + 1]
      if (location.rects) result = location.rects.map((rect) => shape(`page:${rect.coordinateSystem}`, pages, ...rectRanges(rect)))
      else {
        const systems =
          target?.kind === 'page' && target.rects ? [...new Set(target.rects.map((rect) => rect.coordinateSystem))] : ['normalized']
        result = systems.map((system) => shape(`page:${system}`, pages, target ? whole : [0, 1], target ? whole : [0, 1]))
      }
      break
    }
    case 'slide': {
      const group = `slide:${JSON.stringify([location.slide, location.shapeId ?? null])}`
      const system = location.bbox?.coordinateSystem ?? (target?.kind === 'slide' ? target.bbox?.coordinateSystem : null) ?? 'normalized'
      result = [
        shape(
          `${group}:${system}`,
          ...(location.bbox ? rectRanges(location.bbox) : target ? [whole, whole] : [[0, 1] as const, [0, 1] as const])
        )
      ]
      break
    }
    case 'image':
      result = [shape(`image:${location.region.coordinateSystem}`, ...rectRanges(location.region))]
      break
    case 'media': {
      const time: Interval = [location.startMs, location.endMs]
      if (location.region) result = [shape(`media:${location.region.coordinateSystem}`, time, ...rectRanges(location.region))]
      else if (target?.kind === 'media' && target.region) result = [shape(`media:${target.region.coordinateSystem}`, time, whole, whole)]
      else result = [shape('media:time', time)]
      break
    }
  }
  return result.every((item) =>
    item.ranges.every((range) => range === whole || (Number.isFinite(range[0]) && Number.isFinite(range[1]) && range[1] > range[0]))
  )
    ? result
    : null
}

/** Partition at real boundaries; no summed lengths, bounding-box fill or epsilon
 * can hide a hole. Clipping also makes full-native-unit wildcards finite. */
function unionCovers(target: Shape, inputs: Shape[], budget: ComparisonBudget): boolean {
  spend(budget, inputs.length * 2)
  const boxes = inputs
    .filter((input) => input.group === target.group && input.ranges.length === target.ranges.length)
    .map((input) =>
      input.ranges.map(([start, end], i) => [Math.max(start, target.ranges[i][0]), Math.min(end, target.ranges[i][1])] as const)
    )
    .filter((ranges) => ranges.every(([start, end]) => end > start))
  const contains = (ranges: readonly Interval[]) =>
    ranges.every(([start, end], i) => start <= target.ranges[i][0] && end >= target.ranges[i][1])
  if (boxes.some(contains)) return true
  const covered = (remaining: readonly (readonly Interval[])[], axis: number): boolean => {
    if (!remaining.length) return false
    if (axis === target.ranges.length) return true
    spend(budget, remaining.length)
    const [low, high] = target.ranges[axis]
    const cuts = [...new Set([low, high, ...remaining.flatMap((ranges) => ranges[axis])])].sort((a, b) => a - b)
    for (let i = 1; i < cuts.length; i++) {
      spend(budget, remaining.length)
      if (
        !covered(
          remaining.filter((ranges) => ranges[axis][0] <= cuts[i - 1] && ranges[axis][1] >= cuts[i]),
          axis + 1
        )
      )
        return false
    }
    return true
  }
  return covered(boxes, 0)
}

function frames(location: Location): string[] {
  if (location.kind === 'page') return location.rects?.map((rect) => rect.coordinateSystem) ?? []
  if (location.kind === 'image') return [location.region.coordinateSystem]
  if (location.kind === 'slide') return location.bbox ? [location.bbox.coordinateSystem] : []
  if (location.kind === 'media') return location.region ? [location.region.coordinateSystem] : []
  return []
}

function spanCoverage(expected: OriginalAnchor, evidence: OriginalAnchor[], budget: ComparisonBudget): CoverageState {
  spend(budget, evidence.length + 1)
  const targets = shapes(expected.location)
  if (!targets) return 'incomparable'
  const relevant = evidence.filter(
    (actual) => sameSource(actual.rootRef, expected.rootRef) && actual.originalHash === expected.originalHash
  )
  const mapped: Shape[] = []
  let incomparable = false
  for (const actual of relevant) {
    const actualShapes = shapes(actual.location, expected.location)
    const expectedFrames = frames(expected.location),
      actualFrames = frames(actual.location)
    if (
      !actualShapes ||
      actual.location.kind !== expected.location.kind ||
      (expectedFrames.length && actualFrames.length && !expectedFrames.some((frame) => actualFrames.includes(frame)))
    )
      incomparable = true
    else mapped.push(...actualShapes)
  }
  const uncovered = targets.filter((target) => !unionCovers(target, mapped, budget))
  if (!uncovered.length) return 'covered'
  // Knowing one coordinate frame does not establish a mapping for another.
  for (const target of uncovered) {
    const frame = target.group.split(':').at(-1)
    if ((frame === 'normalized' || frame === 'original') && mapped.length && !mapped.some((item) => item.group.endsWith(`:${frame}`)))
      incomparable = true
  }
  return incomparable ? 'incomparable' : 'missing'
}

export interface GoldEvidenceMatch {
  atomId: string
  state: CoverageState
  missingNativeSpans: number[]
  incomparableNativeSpans: number[]
  missingRequiredContext: number[]
  incomparableRequiredContext: number[]
  /** Coverage is evidence availability, not an entailment or answer verdict. */
  semanticJudgment: 'not_performed'
}

/** Pure original-coordinate comparison. Main must verify the actual evidence
 * producer, source bytes, dataset binding and live authorization before use.
 * All required context spans remain mandatory, including unit/header context.
 * Excessive comparison work throws GOLD_COMPARISON_RESOURCE_LIMIT; owners must
 * retain the case as blocked, never truncate spans or turn it into a score.
 * Field values, propositions and accepted expressions remain gold for the
 * independent semantic judge; coordinates alone never prove their truth. */
export function matchGoldEvidence(input: GoldAtom, supplied: readonly OriginalAnchor[]): GoldEvidenceMatch {
  const atom = GoldAtomSchema.parse(input),
    evidence = supplied.map((item) => OriginalAnchorSchema.parse(item))
  const budget = { remaining: 5_000_000 }
  const native = atom.nativeSpans.map((span) => spanCoverage(span, evidence, budget))
  const context = atom.requiredContext.map((item) => {
    const states = item.spans.map((span) => spanCoverage(span, evidence, budget))
    return states.includes('incomparable') ? 'incomparable' : states.includes('missing') ? 'missing' : 'covered'
  })
  const indexes = (states: CoverageState[], state: CoverageState) => states.flatMap((value, index) => (value === state ? [index] : []))
  const all = [...native, ...context]
  return {
    atomId: atom.id,
    state: all.includes('incomparable') ? 'incomparable' : all.includes('missing') ? 'missing' : 'covered',
    missingNativeSpans: indexes(native, 'missing'),
    incomparableNativeSpans: indexes(native, 'incomparable'),
    missingRequiredContext: indexes(context, 'missing'),
    incomparableRequiredContext: indexes(context, 'incomparable'),
    semanticJudgment: 'not_performed'
  }
}
