import { expect, it } from 'vitest'
import { v7 as uuidv7 } from 'uuid'
import {
  GovernanceTargetSchema,
  GovernanceReadInputSchema,
  LineageEntrySchema,
  HistoryEntrySchema,
  LineagePageSchema
} from './knowledgeGovernance'

const ref = { vaultId: 'governance-contract', entityType: 'source' as const, entityId: 'source' }
const revision = { type: 'revision' as const, ref, revisionId: uuidv7() }
const manifest = { type: 'manifest' as const, vaultId: ref.vaultId, manifestId: uuidv7() }
it('represents actual version/index/run/citation identities without inventing source spans or accepting body fields', () => {
  expect(GovernanceTargetSchema.parse(manifest)).toEqual(manifest)
  expect(GovernanceTargetSchema.safeParse({ ...manifest, span: {} }).success).toBe(false)
  expect(GovernanceTargetSchema.safeParse({ type: 'run', vaultId: ref.vaultId, runId: uuidv7(), title: 'BODY_SENTINEL' }).success).toBe(
    false
  )
  expect(GovernanceReadInputSchema.safeParse({ ref, includeHidden: true }).success).toBe(false)
})
it('requires real row provenance and refuses an edge crossing vaults', () => {
  const entry = {
    id: 'manifest-membership',
    from: revision,
    to: manifest,
    relation: 'contains',
    basis: 'system',
    validation: 'verified',
    visibility: 'available',
    reasonCode: null,
    provenance: [{ table: 'index_manifest_entries', id: uuidv7() }]
  }
  expect(LineageEntrySchema.parse(entry)).toEqual(entry)
  expect(LineageEntrySchema.safeParse({ ...entry, provenance: [] }).success).toBe(false)
  expect(LineageEntrySchema.safeParse({ ...entry, to: { ...manifest, vaultId: 'other-vault' } }).success).toBe(false)
})
it('preserves a missing audit as null and excludes free-form reasons from the metadata contract', () => {
  const entry = {
    id: 'revision-history',
    ref,
    revisionId: revision.revisionId,
    target: revision,
    action: 'parse',
    at: 1,
    auditId: null,
    author: 'machine',
    reason: 'SOURCE_INGEST',
    visibility: 'available',
    reasonCode: null,
    provenance: [{ table: 'representation_revisions', id: revision.revisionId }]
  }
  expect(HistoryEntrySchema.parse(entry).auditId).toBeNull()
  expect(HistoryEntrySchema.safeParse({ ...entry, reason: 'Retained secret source sentence.' }).success).toBe(false)
})
it('a restricted page is a single subject tombstone with no identity rows, continuation or measured count', () => {
  const page = {
    subject: { target: { type: 'source', ref }, visibility: 'restricted', reasonCode: 'GOVERNANCE_BODY_RESTRICTED' },
    coverage: { state: 'restricted', reasonCodes: ['GOVERNANCE_BODY_RESTRICTED'] },
    items: [],
    nextCursor: null,
    total: { state: 'unknown', value: null, reasonCode: 'GOVERNANCE_BODY_RESTRICTED' }
  }
  expect(LineagePageSchema.parse(page)).toEqual(page)
  expect(LineagePageSchema.safeParse({ ...page, total: { state: 'known', value: 4 } }).success).toBe(false)
  expect(LineagePageSchema.safeParse({ ...page, nextCursor: uuidv7() }).success).toBe(false)
})
