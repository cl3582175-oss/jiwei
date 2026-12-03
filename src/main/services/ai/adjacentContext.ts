import type { SearchHit } from '@shared/types'
import { readQuery } from '../../db/readQuery'
import { ftsTerms } from '../../lib/fts'
import { exactNormalizedLexicalMatch, normalizeLexical } from '../../lib/lexical'
import { readEvidenceChunks, type EvidenceCandidateView, type EvidenceTextUnit } from './evidenceReader'
import { assertOwnedReadSession, type RequestReadSession } from './requestReadSession'
import type { KnowledgeHit } from './retrieve'
import { sameSelectedEvidence, selectedContextCost, selectedContextHit } from './selectedContext'

const MAX_ANCHORS = 3
const MAX_ANCHOR_CHARS = 600
const MAX_ADDITIONS = 4
const MAX_TOKENS = 900

function evidenceView(unit: EvidenceTextUnit) {
  const first = unit.nativeRefs[0]?.view
  return first && first !== 'auxiliary' && unit.nativeRefs.every((ref) => ref.view === first) ? first : null
}

function isParagraphSibling(anchor: EvidenceTextUnit, unit: EvidenceTextUnit): boolean {
  return unit.kind === 'paragraph' && unit.parentId === anchor.parentId && unit.heading === anchor.heading
}

/** A short title can identify an entry whose details are in its next paragraph.
 * Use the already authorized candidates that matched the same subquestion. */
export function followingPassages(
  hydrated: readonly { key: string; view: EvidenceCandidateView; unit: EvidenceTextUnit }[],
  exact: readonly { normalized: string; candidateKeys: readonly string[] }[],
  subqueries: readonly { query: string; keys: readonly string[] }[]
): ReadonlyMap<string, string> {
  const following = new Map<string, string>()
  if (!exact.length || !subqueries.length) return following
  const paragraphs = hydrated.flatMap(({ key, view, unit }) =>
    view.binding.kind === 'durable_manifest' && unit.kind === 'paragraph' && unit.text && !unit.nativeCellFields?.length
      ? [{ key, revisionId: view.binding.revisionId, unit, text: unit.text }]
      : []
  )
  const ordinalKey = (revisionId: string, ordinal: number) => JSON.stringify([revisionId, ordinal])
  const byKey = new Map(paragraphs.map((item) => [item.key, item]))
  const byPosition = new Map(paragraphs.map((item) => [ordinalKey(item.revisionId, item.unit.ordinal), item]))
  const runs = subqueries.map(({ query, keys }) => ({ keys: new Set(keys), terms: ftsTerms(query) }))

  for (const facet of exact) {
    for (const key of facet.candidateKeys) {
      const anchor = byKey.get(key)
      if (!anchor || anchor.text.length > MAX_ANCHOR_CHARS || normalizeLexical(anchor.text.split('\n', 1)[0]) !== facet.normalized) continue
      const view = evidenceView(anchor.unit)
      const next = byPosition.get(ordinalKey(anchor.revisionId, anchor.unit.ordinal + 1))
      if (
        !view ||
        !next ||
        !isParagraphSibling(anchor.unit, next.unit) ||
        evidenceView(next.unit) !== view ||
        next.unit.textView !== anchor.unit.textView ||
        next.text.length <= anchor.text.length
      )
        continue
      const titleText = normalizeLexical(anchor.text),
        bodyText = normalizeLexical(next.text)
      if (
        runs.some(
          ({ keys, terms }) =>
            keys.has(key) &&
            keys.has(next.key) &&
            terms.some((term) => !exactNormalizedLexicalMatch(titleText, term) && exactNormalizedLexicalMatch(bodyText, term))
        )
      )
        following.set(key, next.key)
    }
  }
  return following
}

function unitKey(revisionId: string, unitId: string): string {
  return revisionId + '/' + unitId
}

/** Additional, independently citeable passages for short ranked results. The
 * caller keeps ranked results and explicit reads ahead of these in its budget. */
export function expandSelectedContext(
  reader: RequestReadSession,
  rankedHits: readonly SearchHit[],
  includedHits: readonly SearchHit[],
  options: { tokenBudget: number; zh?: boolean }
): KnowledgeHit[] {
  assertOwnedReadSession(reader)
  const budget = Math.min(options.tokenBudget, MAX_TOKENS)
  const durable = reader.durable
  if (!durable || !Number.isFinite(budget) || budget <= 0) return []

  const ranked = rankedHits
    .filter((hit) => {
      const { evidence } = hit
      return (
        (hit.via === 'keyword' || hit.via === 'semantic' || hit.via === 'both') &&
        hit.text.length <= MAX_ANCHOR_CHARS &&
        evidence?.requestId === reader.requestId &&
        evidence.bindingKind === 'durable_manifest' &&
        evidence.unitKind === 'semantic_unit' &&
        !evidence.fieldSelection &&
        includedHits.some((included) => sameSelectedEvidence(hit, included))
      )
    })
    .slice(0, MAX_ANCHORS)
  if (!ranked.length) return []

  const revisions = new Set(ranked.map((hit) => hit.evidence!.versionId))
  const members = durable.scope.members.filter((member) => revisions.has(member.revisionId)),
    byChunk = new Map(members.map((member) => [member.chunkRevisionId, member])),
    byUnit = new Map(members.map((member) => [unitKey(member.revisionId, member.unitId), member]))
  const includedUnits = new Set<string>(),
    includedSpans = new Set<string>()
  for (const { evidence } of includedHits) {
    if (evidence?.requestId !== reader.requestId || evidence.bindingKind !== 'durable_manifest') continue
    includedUnits.add(unitKey(evidence.versionId, evidence.unitId))
    for (const ref of evidence.nativeRefs) includedSpans.add(unitKey(ref.revisionId, ref.unitId))
  }

  const position = readQuery(
    reader.connection,
    "SELECT ordinal,parent_chunk_id FROM retrieval_chunk_revisions WHERE id=? AND revision_id=? AND kind='paragraph'"
  )
  // Ordinal orders the actual stored units within a revision. Never skip an
  // intervening disabled or unavailable unit to manufacture adjacency.
  // A short anchor often introduces the following paragraph. Consider it
  // before the preceding one when the remaining context budget is tight.
  const adjacent = readQuery(
    reader.connection,
    `SELECT id FROM retrieval_chunk_revisions
     WHERE revision_id=? AND parent_chunk_id IS ? AND ordinal IN (?,?) AND kind='paragraph'
     ORDER BY ordinal DESC,id LIMIT 2`
  )
  const additions: KnowledgeHit[] = [],
    expandedRoots = new Set<string>()
  for (const anchor of ranked) {
    const selected = anchor.evidence!
    const revisionId = selected.versionId,
      member = byUnit.get(unitKey(revisionId, selected.unitId))
    if (!member || member.rootRef.entityType !== anchor.parentType || member.rootRef.entityId !== anchor.parentId) continue
    if (expandedRoots.has(revisionId)) continue
    const at = position.get(member.chunkRevisionId, revisionId) as { ordinal: number; parent_chunk_id: string | null } | undefined
    if (!at) continue
    const siblings = adjacent.all(revisionId, at.parent_chunk_id, at.ordinal - 1, at.ordinal + 1) as { id: string }[]
    const candidates = [at.parent_chunk_id, ...siblings.map((row) => row.id)].flatMap((id) => {
      const related = id ? byChunk.get(id) : undefined
      return related?.revisionId === revisionId && !includedUnits.has(unitKey(revisionId, related.unitId)) ? [related] : []
    })
    if (!candidates.length) continue
    expandedRoots.add(revisionId)

    const view = readEvidenceChunks(reader, member.rootRef, [
      member.chunkRevisionId,
      ...new Set(candidates.map(({ chunkRevisionId }) => chunkRevisionId))
    ])
    if (view.coverage.kind !== 'durable_manifest') continue
    const units = new Map(view.units.map((unit) => [unit.identity.id, unit]))
    const anchorUnit = units.get(selected.unitId),
      anchorView = anchorUnit && evidenceView(anchorUnit)
    if (
      !anchorUnit?.text ||
      !anchorView ||
      anchorUnit.projectionRole === 'navigation' ||
      !sameSelectedEvidence(anchor, selectedContextHit(reader, view, anchorUnit)) ||
      JSON.stringify(selected.nativeRefs) !== JSON.stringify(anchorUnit.nativeRefs)
    )
      continue

    const excludedNodes = new Set(view.coverage.inventory.explicitlyExcluded.spans.map((span) => span.unitId))
    let selectedNeighbors: { ordinal: number; hit: KnowledgeHit }[] = []
    for (const candidate of candidates) {
      const unit = units.get(candidate.unitId)
      // Adjacent paragraphs can share a context span while contributing new text.
      if (
        !unit?.text?.trim() ||
        unit.projectionRole === 'navigation' ||
        unit.nativeCellFields?.length ||
        evidenceView(unit) !== anchorView ||
        unit.nativeRefs.some((ref) => excludedNodes.has(ref.unitId)) ||
        unit.nativeRefs.every((ref) => includedSpans.has(unitKey(ref.revisionId, ref.unitId)))
      )
        continue
      const related =
        candidate.chunkRevisionId === at.parent_chunk_id
          ? ['section', 'paragraph'].includes(unit.kind ?? '') && anchorUnit.parentId === unit.identity.id
          : isParagraphSibling(anchorUnit, unit)
      if (!related) continue
      const hit = {
        ...selectedContextHit(reader, view, unit),
        score: 0,
        learnedAt: anchor.learnedAt,
        updatedAt: anchor.updatedAt,
        status: anchor.status
      }
      // Render the chapter first and its retained neighbors in source order.
      const ordinal = candidate.chunkRevisionId === at.parent_chunk_id ? -1 : unit.ordinal
      const planned = [...selectedNeighbors, { ordinal, hit }].sort((a, b) => a.ordinal - b.ordinal)
      if (selectedContextCost([...additions, ...planned.map((item) => item.hit)], options.zh) > budget) continue
      selectedNeighbors = planned
      includedUnits.add(unitKey(revisionId, unit.identity.id))
      for (const ref of unit.nativeRefs) includedSpans.add(unitKey(ref.revisionId, ref.unitId))
      if (additions.length + selectedNeighbors.length >= MAX_ADDITIONS) break
    }
    additions.push(...selectedNeighbors.map((item) => item.hit))
    if (additions.length >= MAX_ADDITIONS) break
  }
  assertOwnedReadSession(reader)
  return additions
}
