import type { HealthInput } from '@shared/knowledgeHealthSchemas'
import type { PreviewRead, PreviewBinding } from './previewRead'
import type { PreviewAssetProof } from './previewAsset'
import type { HealthFilters, HealthIssue, HealthSourceRow, HealthSourceDetail, HealthErrorCode } from '@shared/knowledgeHealth'
import type { GovernanceReadInput, LineagePage, HistoryPage } from '@shared/knowledgeGovernance'
import type { GovernanceWindowRead } from './governanceGraphWindow'
import type { RegisteredDomainRequest, RegisteredDomainResult } from './registeredDomainProtocol'
export interface VaultReadRequest {
  configFile: string
  registryDigest: string
  vaultId: string
  filters: HealthFilters
  deadline?: number
  verifyStamp?: string
  preview?: {
    input: HealthInput<'loadRepresentation'>
    expected?: PreviewBinding
    asset?: PreviewAssetProof
    range?: { start: number; end: number }
    verifyOnly?: boolean
  }
  detail?: { entityType: 'source' | 'note' | 'native'; entityId: string }
  governance?: {
    kind: 'lineage' | 'history'
    input: GovernanceReadInput
    actor: string
    offset: number
    expectedDigest?: string
  }
  governanceGraph?: {
    input: HealthInput<'governanceView'>
    actor: string
    offset: number
    probeOnly?: boolean
    expectedSnapshot?: string
  }
  domain?: RegisteredDomainRequest
}
export interface VaultReadData {
  vaultId: string
  rows: HealthSourceRow[]
  issues: HealthIssue[]
  stamp: string
  detail?: HealthSourceDetail
  preview?: PreviewRead
  asset?: PreviewAssetProof
  bytes?: Uint8Array
  governance?: { kind: 'lineage' | 'history'; page: LineagePage | HistoryPage; nextOffset: number | null }
  governanceGraph?: GovernanceWindowRead
  domain?: RegisteredDomainResult
}
export type VaultReadReply = { ok: true; data: VaultReadData } | { ok: false; reasonCode: HealthErrorCode }
