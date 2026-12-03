import type { SourceLocation, SourceSpanRef } from '../../src/shared/ragCore'
import type { AnswerCitationView } from '../../src/shared/knowledgeHealth'
import { normalizeGold } from '../../src/shared/ragMetrics'
import { mapOutsideFences } from '../../src/shared/ui/fences'

type Anchor =
  | { kind: 'page'; page: number }
  | { kind: 'sheet'; row: number }
  | { kind: 'media'; milliseconds: number }
  | { kind: 'block'; block: string }

export type BaselineAtom = { source: string; fragments: string[]; anchor?: Anchor }
export type BaselineSource = { id: string; type: 'source' | 'note'; originalHash?: string }
export type BaselineCitation = {
  citation: Pick<AnswerCitationView['citation'], 'n' | 'parentId' | 'parentType'>
  snapshot:
    | (Pick<NonNullable<AnswerCitationView['snapshot']>, 'sentText' | 'sendCertification'> & {
        selected: { nativeRefs: readonly Pick<SourceSpanRef, 'rootRef' | 'sourceSnapshotHash' | 'location'>[] } | null | undefined
      })
    | null
}

export function matchesBaselineAnchor(location: SourceLocation, anchor: Anchor): boolean {
  if (location.validationStatus !== 'verified') return false
  switch (anchor.kind) {
    case 'page':
      return location.kind === 'page' && location.page === anchor.page
    case 'sheet':
      return location.kind === 'sheet' && location.rowStart === anchor.row && location.rowEnd === anchor.row
    case 'media':
      return location.kind === 'media' && location.startMs === anchor.milliseconds
    case 'block':
      return 'blockId' in location && location.blockId === anchor.block
  }
}

const normalize = (text: string) => normalizeGold(text).normalize('NFKC').toLowerCase()

function sentGoldFragments(text: string, fragments: readonly string[]): boolean {
  const canonical = normalize(text)
  const compact = canonical.replace(/[\s|]/gu, '')
  const numericTokens = new Set(canonical.match(/[+-]?\d+(?:[.,]\d+)?/gu) ?? [])
  return fragments.every((fragment) => {
    const value = normalize(fragment).replace(/[\s|]/gu, '')
    if (/^[+-]?\d+(?:[.,]\d+)?$/u.test(value)) return numericTokens.has(value)
    return value.length > 0 && compact.includes(value)
  })
}

/** Measures emitted citation links against frozen evidence atoms. Claim
 * agreement and answer completeness require a separate judgment. */
export function scoreBaselineCitations(
  answer: string,
  citations: readonly BaselineCitation[],
  atoms: readonly BaselineAtom[],
  sources: Readonly<Record<string, BaselineSource>>
) {
  const emitted = new Set<number>()
  mapOutsideFences(answer, (part) => {
    for (const marker of part.matchAll(/[[［](\d+)[\]］]/gu)) emitted.add(Number(marker[1]))
    return part
  })
  const covered = new Set<number>()
  const markers = [...emitted].map((number) => {
    const entries = citations.filter(({ citation }) => citation.n === number)
    const entry = entries.length === 1 ? entries[0] : null
    const snapshot = entry?.snapshot
    if (!entry || snapshot?.sendCertification !== 'formal_send_members' || !snapshot.selected)
      return { number, state: 'unverified' as const, matchedAtoms: [] }
    const { parentId, parentType } = entry.citation
    const { nativeRefs } = snapshot.selected
    const matchedAtoms = atoms.flatMap((atom, index) => {
      const source = sources[atom.source]
      if (!source || source.id !== parentId || source.type !== parentType) return []
      const matchingSpan = nativeRefs.some(
        (ref) =>
          ref.rootRef.entityId === parentId &&
          ref.rootRef.entityType === parentType &&
          (!source.originalHash || ref.sourceSnapshotHash === source.originalHash) &&
          (!atom.anchor || matchesBaselineAnchor(ref.location, atom.anchor))
      )
      if (!matchingSpan || !sentGoldFragments(snapshot.sentText, atom.fragments)) return []
      covered.add(index)
      return [index]
    })
    return { number, state: matchedAtoms.length ? ('gold' as const) : ('incorrect' as const), matchedAtoms }
  })
  return { expectedAtoms: atoms.length, coveredAtoms: covered.size, markers }
}
