import type { SourceRef } from '@shared/ragCore'
import type { OpenedRepresentationVault } from '../ai/representationStore'
import { assertKnowledgeConnection } from '../../db/knowledgeConnection'
import { createKnowledgeAccess } from './access'
import type { SourceOriginalReadRuntime } from './evaluationReadRuntime'
import {
  verifyAssetIn,
  captureOriginalIn,
  readOriginalAssetPathIn,
  originalRetentionBindingIn,
  assertOriginalRetentionBindingIn,
  captureOriginalAssetBytesIn,
  type OriginalProof,
  type OriginalRetentionBinding
} from './sourceOriginalRead'
export { StaleInputError } from './staleInputError'
export type { OriginalProof, OriginalRetentionBinding } from './sourceOriginalRead'

export function sourceOriginalReadRuntime(opened: OpenedRepresentationVault): SourceOriginalReadRuntime {
  return {
    ...opened,
    assertNamespace: () => assertKnowledgeConnection(opened.connection),
    createAccess: () => createKnowledgeAccess(opened.connection, opened.vaultId)
  }
}
export const verifyAsset = (opened: OpenedRepresentationVault, assetId: string, signal?: AbortSignal) =>
  verifyAssetIn(sourceOriginalReadRuntime(opened), assetId, signal)
export const captureOriginal = (opened: OpenedRepresentationVault, root: SourceRef, signal?: AbortSignal) =>
  captureOriginalIn(sourceOriginalReadRuntime(opened), root, signal)
export const readOriginalAssetPath = (opened: OpenedRepresentationVault, proof: OriginalProof) =>
  readOriginalAssetPathIn(sourceOriginalReadRuntime(opened), proof)
export const originalRetentionBinding = (opened: OpenedRepresentationVault, proof: OriginalProof) =>
  originalRetentionBindingIn(sourceOriginalReadRuntime(opened), proof)
export const assertOriginalRetentionBinding = (opened: OpenedRepresentationVault, binding: OriginalRetentionBinding): void =>
  assertOriginalRetentionBindingIn(sourceOriginalReadRuntime(opened), binding)
export const captureOriginalAssetBytes = (
  opened: OpenedRepresentationVault,
  proof: OriginalProof,
  signal?: AbortSignal,
  maxBytes?: number
) => captureOriginalAssetBytesIn(sourceOriginalReadRuntime(opened), proof, signal, maxBytes)
