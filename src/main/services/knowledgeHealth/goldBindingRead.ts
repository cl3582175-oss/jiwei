import type { SourceRef } from '@shared/ragCore'
import { canonicalGoldBindingReferences, type GoldSourceBinding, type GoldBindingReference } from '@shared/ragEvidenceGold'
import { payloadHash } from '../../db/derivedPayloads'
import { freeze } from '../ai/representationEncoding'
import { readOpenedNoteState } from '../noteStoredState'
import type { SourceOriginalReadRuntime } from './evaluationReadRuntime'
import { captureOriginalIn } from './sourceOriginalRead'

const rootKey = (root: SourceRef) => JSON.stringify([root.vaultId, root.entityType, root.entityId])
/** Verify original references without granting human provenance to drafts. */
export async function validateGoldEvidenceBindingsIn(
  opened: SourceOriginalReadRuntime,
  input: readonly GoldBindingReference[],
  signal?: AbortSignal
): Promise<{ readonly bindings: readonly GoldSourceBinding[]; assertCurrent(): void }> {
  opened.assertNamespace()
  const bindings = freeze(canonicalGoldBindingReferences(input))
  const access = opened.createAccess()
  const epoch = access.policyStamp().epoch
  const roots = [...new Map(bindings.map((binding) => [rootKey(binding.rootRef), binding.rootRef])).values()]
  const authorize = () => {
    signal?.throwIfAborted()
    opened.assertNamespace()
    if (access.policyStamp().epoch !== epoch) throw new Error('GOLD_PERMISSION_CHANGED')
    for (const rootRef of roots) {
      if (rootRef.vaultId !== opened.vaultId) throw new Error('GOLD_SOURCE_RESTRICTED')
      for (const purpose of ['semantic_judgment', 'persistence'] as const)
        if (access.authorize({ rootRef, purpose, sink: { type: 'local' }, conversationId: null }).decision !== 'allowed')
          throw new Error('GOLD_SOURCE_RESTRICTED')
    }
  }
  authorize()
  const originals = new Map<string, Awaited<ReturnType<typeof captureOriginalIn>>>()
  for (const root of roots) {
    if (root.entityType === 'source') {
      const source = opened.connection.prepare('SELECT asset_id FROM sources WHERE id=?').get(root.entityId) as
        { asset_id: string | null } | undefined
      // A hash of a URL is not an immutable capture of its page bytes.
      if (!source?.asset_id) throw new Error('GOLD_ORIGINAL_UNAVAILABLE')
    } else if (root.entityType !== 'note') throw new Error('GOLD_ORIGINAL_UNAVAILABLE')
    const original = await captureOriginalIn(opened, root, signal)
    authorize()
    originals.set(rootKey(root), original)
  }
  for (const binding of bindings)
    if (originals.get(rootKey(binding.rootRef))?.proof.snapshotHash !== binding.originalHash) throw new Error('GOLD_ORIGINAL_HASH_MISMATCH')
  const assertCurrent = () => {
    authorize()
    for (const root of roots) {
      const original = originals.get(rootKey(root))!
      original.assertCurrent()
      if (root.entityType === 'note' && payloadHash(readOpenedNoteState(opened.connection, root.entityId)) !== original.proof.snapshotHash)
        throw new Error('GOLD_ORIGINAL_HASH_MISMATCH')
    }
  }
  assertCurrent()
  return Object.freeze({ bindings, assertCurrent })
}
