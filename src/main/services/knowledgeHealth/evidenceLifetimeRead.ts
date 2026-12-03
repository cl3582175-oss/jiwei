import type Database from 'better-sqlite3'
import type { EvidenceRef } from '@shared/ragCore'
import type { KnowledgeAccess } from './accessPolicyTypes'
import { payloadScopeKey, readDerivedPayload } from '../../db/derivedPayloads'

export interface EvidenceLifetimeReadRuntime {
  access: KnowledgeAccess
  observe(connection: Database.Database, assertCurrent: () => void, invalidate: () => void): () => void
}

/** The same byte lease for Main and isolated synchronous snapshots. An
 * observation subscription is supplied only by the owner that owns events. */
export function openEvidenceLifetimeIn(
  connection: Database.Database,
  vaultId: string,
  evidence: string | EvidenceRef,
  request: Omit<import('./access').AccessRequest, 'rootRef'>,
  runtime: EvidenceLifetimeReadRuntime
) {
  const access = runtime.access,
    bundle = typeof evidence !== 'string' && evidence.type === 'bundle',
    evidenceId = typeof evidence === 'string' ? evidence : evidence.type === 'evidence' ? evidence.evidenceId : evidence.bundleId,
    table = bundle ? 'evidence_bundles' : 'evidence_snapshots'
  const row = connection
    .prepare(
      bundle
        ? `SELECT e.vault_id,v.root_type,v.root_id,b.revision_id,b.body_payload_id,b.payload_scope_key,b.availability,b.content_hash FROM evidence_bundles b
        JOIN representation_revisions v ON v.id=b.revision_id JOIN evidence_bundle_members m ON m.bundle_id=b.id AND m.ordinal=0
        JOIN evidence_snapshots e ON e.id=m.evidence_id WHERE b.id=?`
        : 'SELECT vault_id,root_type,root_id,revision_id,body_payload_id,payload_scope_key,availability,content_hash FROM evidence_snapshots WHERE id=?'
    )
    .get(evidenceId) as
    | {
        vault_id: string
        root_type: 'source' | 'note'
        root_id: string
        revision_id: string
        body_payload_id: string | null
        payload_scope_key: string | null
        availability: string
        content_hash: string
      }
    | undefined
  if (!row || row.vault_id !== vaultId || row.availability !== 'available' || !row.body_payload_id) throw new Error('EVIDENCE_UNAVAILABLE')
  if (typeof evidence !== 'string' && evidence.contentHash !== row.content_hash) throw new Error('EVIDENCE_HASH_MISMATCH')
  const input = { ...structuredClone(request), rootRef: { vaultId, entityType: row.root_type, entityId: row.root_id } }
  const scope = bundle ? access.storedReadScope(input, row.revision_id) : access.storedEvidenceReadScope(input, evidenceId)
  if (!scope || payloadScopeKey(scope) !== row.payload_scope_key) throw new Error('EVIDENCE_RESTRICTED')
  let released = false
  let bytes: Buffer | null = null
  let stop = () => {}
  const release = (): void => {
    if (released) return
    released = true
    bytes?.fill(0)
    bytes = null
    stop()
  }
  const validate = (): void => {
    if (released) throw new Error('EVIDENCE_RELEASED')
    const currentScope = bundle ? access.storedReadScope(input, row.revision_id) : access.storedEvidenceReadScope(input, evidenceId)
    const current = connection.prepare(`SELECT body_payload_id,availability FROM ${table} WHERE id=?`).get(evidenceId) as
      { body_payload_id: string | null; availability: string } | undefined
    if (
      !currentScope ||
      payloadScopeKey(currentScope) !== row.payload_scope_key ||
      current?.availability !== 'available' ||
      current.body_payload_id !== row.body_payload_id
    )
      throw new Error('EVIDENCE_RESTRICTED')
    if (
      bundle &&
      connection
        .prepare(
          `SELECT 1 FROM evidence_bundle_members m JOIN evidence_snapshots e ON e.id=m.evidence_id
      WHERE m.bundle_id=? AND (e.availability!='available' OR e.body_payload_id IS NULL OR e.auxiliary_payload_id IS NULL
      OR e.revision_id!=? OR e.payload_scope_key IS NOT ?) LIMIT 1`
        )
        .get(evidenceId, row.revision_id, row.payload_scope_key)
    )
      throw new Error('EVIDENCE_UNAVAILABLE')
  }
  const assertCurrent = (): void => {
    try {
      validate()
    } catch (error) {
      release()
      throw error
    }
  }
  try {
    assertCurrent()
    bytes = readDerivedPayload(connection, row.body_payload_id, scope)
    if (!bytes) throw new Error('EVIDENCE_UNAVAILABLE')
    stop = runtime.observe(connection, assertCurrent, release)
    return {
      assertCurrent,
      release,
      read: (): Buffer => {
        try {
          assertCurrent()
          return bytes!
        } catch (error) {
          release()
          throw error
        }
      }
    }
  } catch (error) {
    release()
    throw error
  }
}
