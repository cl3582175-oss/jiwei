import { createHash } from 'node:crypto'
import { setImmediate as yieldTurn } from 'node:timers/promises'
import type { SearchHit } from '@shared/types'
import { nativeAnnotationKey, nativeHash } from '../parsers/nativeDocument'

/** This policy chooses evidence identities, not facts or answer confidence. */
export const EVIDENCE_SELECTION_VERSION = 'facet-evidence-v3'

export interface EvidenceCandidate<T> {
  key: string
  score: number
  value: T
  facetIds?: readonly string[]
}
export interface EvidenceSelection<T> {
  strategyVersion: typeof EVIDENCE_SELECTION_VERSION
  selected: T[]
  selectedKeys: string[]
  omitted: { key: string; reason: 'result_budget' | 'invalid_score' }[]
  facets: { id: string; candidateCount: number; selectedCount: number; state: 'covered' | 'unmatched' | 'budget_exhausted' }[]
}

type EvidenceCopy = Pick<SearchHit, 'text' | 'heading' | 'evidence' | 'parentType' | 'parentId'>

function annotationCopyKey(hit: EvidenceCopy): string | undefined {
  const evidence = hit.evidence
  if (!evidence || evidence.fieldSelection || (evidence.textView && evidence.textView !== 'plain_text')) return
  let recordId: string
  if (evidence.bindingKind === 'transient_snapshot') {
    if (evidence.unitKind !== 'native_annotation') return
    recordId = nativeHash(Buffer.from(nativeAnnotationKey(evidence.unitId)))
  } else {
    const [ref] = evidence.nativeRefs
    if (
      !ref ||
      evidence.nativeRefs.length !== 1 ||
      ref.view !== 'auxiliary' ||
      ref.rootRef.entityType !== hit.parentType ||
      ref.rootRef.entityId !== hit.parentId ||
      ref.revisionId !== evidence.versionId ||
      ref.location.kind !== 'native' ||
      ref.location.validationStatus !== 'verified'
    )
      return
    recordId = ref.location.recordId
  }
  return JSON.stringify(['annotation', evidence.requestId, hit.parentType, hit.parentId, recordId, hit.text])
}

/** Fold exact body copies for allocation. A different heading, view or facet
 * obligation can make otherwise identical strings separate evidence. */
export function foldEvidenceCopies<T extends EvidenceCopy>(
  candidates: readonly EvidenceCandidate<T>[]
): { representatives: EvidenceCandidate<T>[]; eliminatedKeys: string[] } {
  const copies = new Map<string, EvidenceCandidate<T>>(),
    single: EvidenceCandidate<T>[] = [],
    eliminatedKeys: string[] = [],
    capturedAnnotations = new Set<string>()
  for (const { value, score } of candidates) {
    if (value.evidence?.bindingKind !== 'transient_snapshot' || value.evidence.unitKind !== 'native_annotation') continue
    const key = annotationCopyKey(value)
    if (key && value.text.trim() && Number.isFinite(score)) capturedAnnotations.add(key)
  }
  for (const candidate of candidates) {
    const { value } = candidate
    if (!value.text.trim() || !Number.isFinite(candidate.score)) {
      single.push(candidate)
      continue
    }
    const annotation = capturedAnnotations.size ? annotationCopyKey(value) : undefined
    const sameAnnotation = annotation !== undefined && capturedAnnotations.has(annotation)
    const signature = sameAnnotation
      ? annotation
      : JSON.stringify([
          value.text,
          value.heading,
          value.evidence?.textView,
          Boolean(value.evidence?.fieldSelection),
          [...new Set(candidate.facetIds ?? [])].sort()
        ])
    const earlier = copies.get(signature)
    if (!earlier) copies.set(signature, candidate)
    else {
      // The same annotation can be captured again before selection. Its
      // published copy carries the verified native reference.
      const replace =
        sameAnnotation && value.evidence?.bindingKind !== earlier.value.evidence?.bindingKind
          ? value.evidence?.bindingKind === 'durable_manifest'
          : candidate.score > earlier.score || (candidate.score === earlier.score && candidate.key.localeCompare(earlier.key) < 0)
      const kept = replace ? candidate : earlier
      eliminatedKeys.push(replace ? earlier.key : candidate.key)
      copies.set(
        signature,
        sameAnnotation ? { ...kept, facetIds: [...new Set([...(earlier.facetIds ?? []), ...(candidate.facetIds ?? [])])].sort() } : kept
      )
    }
  }
  return { representatives: [...copies.values(), ...single], eliminatedKeys }
}

/** One allocation, with no per-parent quota or approximate-text deletion.
 * A candidate can satisfy several exact facets. Capacity failures remain explicit.
 */
export function selectEvidence<T>(
  candidates: readonly EvidenceCandidate<T>[],
  limit: number,
  requiredFacets: readonly string[] = [],
  options: { facetTiers?: readonly (readonly string[])[]; followingPassages?: ReadonlyMap<string, string> } = {}
): EvidenceSelection<T> {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('INVALID_EVIDENCE_BUDGET')
  const keys = new Set<string>()
  for (const candidate of candidates) {
    if (!candidate.key || keys.has(candidate.key)) throw new Error('AMBIGUOUS_EVIDENCE_IDENTITY')
    keys.add(candidate.key)
  }
  const ranked = candidates
    .filter((candidate) => Number.isFinite(candidate.score))
    .sort((a, b) => b.score - a.score || a.key.localeCompare(b.key))
  const uncovered = new Set(requiredFacets),
    chosen: EvidenceCandidate<T>[] = [],
    chosenKeys = new Set<string>()
  const choose = (candidate: EvidenceCandidate<T>): void => {
    chosen.push(candidate)
    chosenKeys.add(candidate.key)
    for (const facet of candidate.facetIds ?? []) uncovered.delete(facet)
  }
  for (const tier of [...(options.facetTiers ?? []), requiredFacets]) {
    const tierIds = new Set(tier)
    while (uncovered.size && chosen.length < limit) {
      let best: EvidenceCandidate<T> | undefined,
        most = 0
      for (const candidate of ranked) {
        if (chosenKeys.has(candidate.key)) continue
        const covered = new Set(candidate.facetIds?.filter((facet) => uncovered.has(facet) && tierIds.has(facet))).size
        if (covered > most) {
          best = candidate
          most = covered
        }
      }
      if (!best) break
      choose(best)
    }
  }
  const following = options.followingPassages
  const byKey = following?.size ? new Map(ranked.map((candidate) => [candidate.key, candidate])) : undefined
  const chooseFollowing = (key: string) => {
    if (!byKey || chosen.length >= limit) return
    const related = following?.get(key)
    const passage = related === undefined ? undefined : byKey.get(related)
    if (passage && !chosenKeys.has(passage.key)) choose(passage)
  }
  // Exact facets and required subquestions keep first claim on the budget.
  if (byKey) for (const { key } of [...chosen]) chooseFollowing(key)
  for (const candidate of ranked) {
    if (chosen.length >= limit) break
    if (chosenKeys.has(candidate.key)) continue
    choose(candidate)
    chooseFollowing(candidate.key)
  }
  return {
    strategyVersion: EVIDENCE_SELECTION_VERSION,
    selected: chosen.map((candidate) => candidate.value),
    selectedKeys: chosen.map((candidate) => candidate.key),
    omitted: candidates
      .filter((candidate) => !chosenKeys.has(candidate.key))
      .map((candidate) => ({ key: candidate.key, reason: Number.isFinite(candidate.score) ? 'result_budget' : 'invalid_score' })),
    facets: [...new Set(requiredFacets)].map((id) => {
      const eligible = ranked.filter((candidate) => candidate.facetIds?.includes(id)),
        selectedCount = eligible.filter((candidate) => chosenKeys.has(candidate.key)).length
      return {
        id,
        candidateCount: eligible.length,
        selectedCount,
        state: selectedCount ? 'covered' : eligible.length ? 'budget_exhausted' : 'unmatched'
      }
    })
  }
}

export interface EvidenceGroup {
  id: string
  kind: 'single' | 'exact' | 'near'
  /** Near means textual resemblance, never verified equivalence or contradiction. */
  method: 'exact-bytes-v1' | 'character-trigrams-v1'
  members: {
    key: string
    parentType: SearchHit['parentType']
    parentId: string
    ownerId: string
    evidence: SearchHit['evidence']
    selected: boolean
  }[]
}
/** Text grouping has no ranking input. Real selected evidence and human
 * governance snapshots share these identities without inventing a score. */
export type GroupableEvidence = Pick<SearchHit, 'text' | 'parentType' | 'parentId' | 'ownerId' | 'evidence'>
export interface GroupingCandidate<T extends GroupableEvidence> {
  key: string
  value: T
}
export type EvidenceGrouping = {
  state: 'complete' | 'partial'
  reasonCode?: 'NEAR_GROUP_RESOURCE_LIMIT' | 'NEAR_GROUP_TIME_LIMIT'
  groups: EvidenceGroup[]
}
const hash = (text: string): string => createHash('sha256').update(text).digest('hex')

/** A bounded diagnostic grouping. It never deletes or rewrites evidence text.
 * Exact copies retain every source/version/member. Empty n-gram sets cannot
 * establish resemblance. Yielding keeps cancellation and live authority usable.
 */
export async function groupEvidence<T extends GroupableEvidence>(
  candidates: readonly GroupingCandidate<T>[],
  selectedKeys: readonly string[],
  owner: { assertCurrent(): void; signal?: AbortSignal; deadline?: number }
): Promise<EvidenceGrouping> {
  const assertCurrent = (): void => {
    owner.signal?.throwIfAborted()
    owner.assertCurrent()
  }
  assertCurrent()
  const outOfTime = () => owner.deadline !== undefined && performance.now() >= owner.deadline
  const parent = candidates.map((_, index) => index),
    bodies = candidates.map((candidate) => hash(candidate.value.text)),
    exact = new Map<string, number>(),
    grams = new Map<number, Set<string>>()
  const root = (index: number): number => {
    while (parent[index] !== index) {
      parent[index] = parent[parent[index]]
      index = parent[index]
    }
    return index
  }
  let work = candidates.reduce((sum, candidate) => sum + candidate.value.text.length, 0),
    partial = work > 1_000_000 || outOfTime()
  let timedOut = outOfTime()
  const points = partial
    ? []
    : candidates.map((candidate) => Array.from(candidate.value.text.normalize('NFC').replace(/\s+/gu, ' ').trim().toLowerCase()))
  if (!partial) {
    work = points.reduce((sum, chars) => sum + chars.length, 0)
    partial = work > 1_000_000
  }
  for (let i = 0; i < candidates.length; i++) {
    const previous = exact.get(bodies[i])
    if (previous === undefined) exact.set(bodies[i], i)
    else parent[i] = root(previous)
  }
  if (!partial) {
    outer: for (let i = 0; i < candidates.length; i++) {
      if (i % 16 === 0) {
        await yieldTurn()
        assertCurrent()
      }
      if (outOfTime()) {
        partial = timedOut = true
        break
      }
      if (points[i].length < 3) continue
      const left = new Set<string>()
      for (let at = 0; at + 2 < points[i].length; at++) left.add(points[i].slice(at, at + 3).join(''))
      grams.set(i, left)
      for (let j = 0; j < i; j++) {
        if (root(i) === root(j)) continue
        const right = grams.get(j)
        if (!left.size || !right?.size || Math.min(left.size, right.size) / Math.max(left.size, right.size) < 0.8) continue
        work += Math.min(left.size, right.size)
        if (work > 1_000_000) {
          partial = true
          break outer
        }
        const small = left.size < right.size ? left : right,
          large = small === left ? right : left
        let intersection = 0
        for (const token of small) if (large.has(token)) intersection++
        if (intersection / (left.size + right.size - intersection) >= 0.8) parent[root(i)] = root(j)
      }
    }
  }
  assertCurrent()
  const groups = new Map<number, number[]>(),
    selected = new Set(selectedKeys)
  for (let i = 0; i < candidates.length; i++) groups.set(root(i), [...(groups.get(root(i)) ?? []), i])
  return {
    state: partial ? 'partial' : 'complete',
    ...(partial ? { reasonCode: timedOut ? ('NEAR_GROUP_TIME_LIMIT' as const) : ('NEAR_GROUP_RESOURCE_LIMIT' as const) } : {}),
    groups: [...groups.values()].map((indexes) => {
      const same = new Set(indexes.map((index) => bodies[index])).size === 1
      return {
        id: hash(JSON.stringify(indexes.map((index) => candidates[index].key).sort())),
        kind: indexes.length === 1 ? 'single' : same ? 'exact' : 'near',
        method: same ? 'exact-bytes-v1' : 'character-trigrams-v1',
        members: indexes.map((index) => {
          const { key, value } = candidates[index]
          return {
            key,
            parentType: value.parentType,
            parentId: value.parentId,
            ownerId: value.ownerId,
            evidence: value.evidence,
            selected: selected.has(key)
          }
        })
      }
    })
  }
}
