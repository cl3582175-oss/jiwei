import type Database from 'better-sqlite3'
import type { RootPayloadScope } from '../../db/derivedPayloads'

/** A read proof is a main-owned object, never a serialized scope or caller ID.
 * Keep its registry independent of policy traversal and representation readers. */
export interface PreviewRevisionAuthority {
  readonly revisionId: string
}
type Proof = {
  connection: Database.Database
  vaultId: string
  scope: RootPayloadScope
  check(): void
}
const authorities = new WeakMap<PreviewRevisionAuthority, Proof>()

/** @internal Only the preview policy owner issues proofs after authorization.
 * Every consumer invokes that owner's captured live guard again. */
export function issuePreviewRevisionAuthority(revisionId: string, proof: Proof): PreviewRevisionAuthority {
  proof.check()
  const authority = Object.freeze({ revisionId })
  authorities.set(authority, proof)
  return authority
}

export function previewRevisionScope(
  authority: PreviewRevisionAuthority,
  connection: Database.Database,
  vaultId: string,
  revisionId: string
): RootPayloadScope {
  const proof = authorities.get(authority)
  if (!proof || proof.connection !== connection || proof.vaultId !== vaultId || authority.revisionId !== revisionId)
    throw new Error('RESTRICTED')
  proof.check()
  return proof.scope
}
