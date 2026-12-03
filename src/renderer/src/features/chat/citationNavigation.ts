import type { Citation } from '@shared/types'
import type { SourceRef } from '@shared/knowledgeHealth'
import type { SourceLocation } from '@shared/ragCore'
import { locatorFields } from '@shared/context'
import { useApp } from '@/store/app'
import { useWebSnapshot } from '@/features/retrieval/store'

type LocalEvidence = Pick<Citation, 'parentId' | 'ownerId' | 'locator' | 'selector' | 'evidence'> & {
  parentType: 'note' | 'source'
}

export function citedOriginalTarget(
  citation: Pick<Citation, 'parentType' | 'parentId' | 'evidence'>
): { ref: SourceRef; location: SourceLocation } | null {
  if (citation.parentType === 'web' || citation.evidence?.unitKind === 'native_annotation') return null
  for (const { rootRef, location } of citation.evidence?.nativeRefs ?? []) {
    if (
      rootRef.entityType === citation.parentType &&
      rootRef.entityId === citation.parentId &&
      location.validationStatus === 'verified' &&
      (location.precision === 'exact' || location.precision === 'unit')
    )
      return { ref: rootRef, location }
  }
  return null
}

export function openLocalEvidence(target: LocalEvidence, quote: string, conversationId?: string): void {
  const s = useApp.getState()
  const note = target.parentType === 'note'
  // A comment's anchor cannot attest a position in the original text.
  s.setHighlight(
    target.evidence?.unitKind === 'native_annotation'
      ? null
      : {
          type: note ? 'block' : 'segment',
          id: target.ownerId,
          ...(!note
            ? { sourceId: target.parentId, selector: target.selector ?? { ...locatorFields(target.locator), quote } }
            : {}),
          locator: target.locator,
          conversationId
        }
  )
  if (note) s.openNote(target.parentId)
  else s.openSource(target.parentId, conversationId)
}

/** Open the existing local source target, retained web snapshot or original URL.
 * Browser navigation keeps the Settings draft transition owned by useApp. */
export function openCitation(c: Citation, conversationId?: string): void {
  if (c.parentType === 'web') {
    if (c.snippetOnly || !c.parentId || c.parentId.startsWith('tmp-')) {
      if (c.url) useApp.getState().openBrowser(c.url)
    } else useWebSnapshot.getState().open(c.parentId, c.locator, c.url, c.webOrigin)
    return
  }
  openLocalEvidence({ ...c, parentType: c.parentType }, c.snippet, conversationId)
}
