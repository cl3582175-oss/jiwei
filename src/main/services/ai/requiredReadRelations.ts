import type { SemanticUnit } from '@shared/ragCore'

/** Shared by projection and draft graph validation, without changing the frozen
 * native parser schema bundle. Confirmation remains a separate edge property. */
export function isRequiredReadRelation(type: SemanticUnit['relations'][number]['type']): boolean {
  return ['requires_header', 'requires_context', 'defines', 'exception', 'continues'].includes(type)
}
