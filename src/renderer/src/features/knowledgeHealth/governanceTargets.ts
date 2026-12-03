import type { GovernanceTarget } from '@shared/knowledgeGovernance'

/** Labels carry existing identities, never synthesized source titles or spans. */
export function governanceTargetId(target: GovernanceTarget): string {
  switch (target.type) {
    case 'source':
      return target.ref.entityId
    case 'revision':
      return target.revisionId
    case 'unit':
      return target.span.unitId
    case 'draft':
      return target.draftId
    case 'constraint':
      return target.constraintId
    case 'manifest':
      return target.manifestId
    case 'publication':
      return target.publicationId
    case 'run':
      return target.runId
    case 'citation':
      return target.citationEntryId
  }
}
