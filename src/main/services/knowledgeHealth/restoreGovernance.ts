import type Database from 'better-sqlite3'
import { isDeepStrictEqual } from 'node:util'
import { parsePayloadScopeKey, payloadScopeKey, type PayloadScope } from '../../db/derivedPayloads'
import { purgeDerivedScope } from '../../db/vectorIndexes'
import { createStagedRetentionPolicy } from './access'
import { captureDuplicateRetentionOwner } from './duplicates'
import type { RestorePolicy, RestoreRetentionProof } from './restorePolicy'

type OwnerRow = { id: string; actor: string; payload_scope_key: string; payload_id: string }

/** Restore cannot carry an older human review or pending facade request past
 * today's source permissions. Only exact live owners can retain derived bytes;
 * immutable event identities, original files and other scopes remain intact. */
export function reconcileRestoredDuplicateGovernance(staged: Database.Database, policy: RestorePolicy): RestoreRetentionProof[] {
  policy.assertCurrent()
  const live = policy.connection,
    opened = { connection: live, vaultId: policy.vaultId },
    retainRoot = createStagedRetentionPolicy(staged),
    sameOrigin =
      (staged.prepare("SELECT value FROM meta WHERE key='vault_id'").get() as { value: string } | undefined)?.value ===
      policy.contentOriginId,
    metadata = 'SELECT scope_key,content_hash,length(bytes) bytes FROM derived_payloads WHERE id=?',
    proofs: RestoreRetentionProof[] = []
  const retainedParent = (id: string): boolean => {
    const original = live.prepare(metadata).get(id),
      restored = staged.prepare(metadata).get(id)
    return (
      !!original &&
      !!restored &&
      isDeepStrictEqual(original, restored) &&
      !!staged.prepare('SELECT 1 FROM derived_payloads WHERE id=? AND rag_sha256(bytes)=content_hash').get(id)
    )
  }
  const reconcile = (kind: 'group' | 'preview', sql: string) => {
    let cursor = ''
    for (;;) {
      const rows = staged.prepare(sql).all(cursor) as OwnerRow[]
      if (!rows.length) break
      for (const row of rows) {
        const scope: PayloadScope = {
          ownerType: 'artifact',
          ownerId: kind === 'group' ? `similarity_group:${row.id}` : `change_preview:${row.id}`,
          lifecycle: kind === 'group' ? 'similarity-group-v1' : 'similarity-preview-v1'
        }
        if (row.payload_scope_key !== payloadScopeKey(scope)) throw new Error('RESTORE_GOVERNANCE_SCOPE_INVALID')
        try {
          if (!sameOrigin || !retainedParent(row.payload_id)) throw new Error('RESTORE_GOVERNANCE_OWNER_UNAVAILABLE')
          const captured = captureDuplicateRetentionOwner(opened, row.actor, { kind, id: row.id })
          if (
            !captured.parentIds.every(retainedParent) ||
            !captured.roots.every(({ ref, scopeKey }) => {
              const [rootType, rootId, lifecycle] = parsePayloadScopeKey(scopeKey)
              return (
                (rootType === 'source' || rootType === 'note') &&
                ref.vaultId === policy.vaultId &&
                ref.entityType === rootType &&
                ref.entityId === rootId &&
                retainRoot({ rootType, rootId, lifecycle }, null)
              )
            })
          )
            throw new Error('RESTORE_GOVERNANCE_PARENT_UNAVAILABLE')
          proofs.push({ assertCurrent: captured.assertCurrent, validUntil: captured.validUntil })
        } catch (error) {
          if (error instanceof Error && error.message === 'RESOURCE_LIMIT') throw error
          purgeDerivedScope(staged, scope)
        }
      }
      cursor = rows.at(-1)!.id
    }
  }
  staged.transaction(() => {
    reconcile(
      'group',
      `SELECT id,actor,payload_scope_key,definition_payload_id payload_id FROM similarity_group_bindings
       WHERE definition_payload_id IS NOT NULL AND id>? ORDER BY id LIMIT 16`
    )
    reconcile(
      'preview',
      `SELECT p.id,json_extract(CAST(d.bytes AS TEXT),'$.actor') actor,p.payload_scope_key,p.impact_payload_id payload_id
       FROM change_previews p JOIN derived_payloads d ON d.id=p.impact_payload_id
       WHERE p.action='similarity_review' AND p.id>? ORDER BY p.id LIMIT 16`
    )
  })()
  return proofs
}
