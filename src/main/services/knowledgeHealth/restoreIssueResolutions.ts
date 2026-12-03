import type Database from 'better-sqlite3'
import { isDeepStrictEqual } from 'node:util'
import type { RestorePolicy } from './restorePolicy'
import { createStagedRetentionPolicy } from './access'
import { parsePayloadScopeKey, payloadScopeKey } from '../../db/derivedPayloads'
import { purgeDerivedScope } from '../../db/vectorIndexes'
import { issueResolutionScope, type IssueResolutionPreviewRow } from './issueResolutionRecord'
import {
  captureIssueResolutionRetention,
  issueResolutionBasisRows,
  issueResolutionNamespaceStamp,
  purgeOrphanIssueResolutionScopes
} from './issueResolutionRetention'

type RetentionProof = { assertCurrent(): void; validUntil: number }
/** The live owner's existence alone cannot retain an older staged basis.
 * Exact protected parents and immutable proof identities must also agree. */
export function reconcileRestoredIssueResolutions(staged: Database.Database, policy: RestorePolicy): RetentionProof[] {
  policy.assertCurrent()
  const live = policy.connection,
    liveNamespace = issueResolutionNamespaceStamp(live),
    retainRoot = createStagedRetentionPolicy(staged),
    proofs: RetentionProof[] = [],
    sameOrigin =
      (staged.prepare("SELECT value FROM meta WHERE key='vault_id'").get() as { value: string } | undefined)?.value ===
      policy.contentOriginId,
    retainedParent = (id: string) => {
      const sql = 'SELECT scope_key,content_hash,length(bytes) bytes FROM derived_payloads WHERE id=?',
        a = live.prepare(sql).get(id),
        b = staged.prepare(sql).get(id)
      return (
        !!a &&
        !!b &&
        isDeepStrictEqual(a, b) &&
        !!staged.prepare('SELECT 1 FROM derived_payloads WHERE id=? AND rag_sha256(bytes)=content_hash').get(id)
      )
    }
  staged.transaction(() => {
    purgeOrphanIssueResolutionScopes(staged)
    const rows = staged
      .prepare('SELECT * FROM health_issue_resolution_previews WHERE data_payload_id IS NOT NULL ORDER BY id')
      .all() as IssueResolutionPreviewRow[]
    for (const row of rows) {
      const scope = issueResolutionScope(row.id)
      if (row.payload_scope_key !== payloadScopeKey(scope)) throw new Error('RESTORE_ISSUE_RESOLUTION_SCOPE_INVALID')
      try {
        if (!sameOrigin || !isDeepStrictEqual(live.prepare('SELECT * FROM health_issue_resolution_previews WHERE id=?').get(row.id), row))
          throw new Error('RESTORE_ISSUE_RESOLUTION_BASIS_CHANGED')
        const current = live.prepare('SELECT * FROM health_issue_resolution_previews WHERE id=?').get(row.id) as IssueResolutionPreviewRow,
          captured = captureIssueResolutionRetention({ connection: live, vaultId: policy.vaultId }, current),
          record = captured.record
        const assertCurrent = () => {
          policy.assertCurrent()
          captured.assertCurrent()
          if (
            !captured.parentIds.every(retainedParent) ||
            !isDeepStrictEqual(issueResolutionBasisRows(live, current, record), issueResolutionBasisRows(staged, row, record)) ||
            !captured.roots.every(({ ref, scopeKey }) => {
              const [rootType, rootId, lifecycle] = parsePayloadScopeKey(scopeKey)
              return (
                (rootType === 'note' || rootType === 'source') &&
                ref.vaultId === policy.vaultId &&
                ref.entityType === rootType &&
                ref.entityId === rootId &&
                retainRoot({ rootType, rootId, lifecycle })
              )
            })
          )
            throw new Error('RESTORE_ISSUE_RESOLUTION_PARENT_CHANGED')
        }
        assertCurrent()
        proofs.push({ assertCurrent, validUntil: captured.validUntil })
      } catch (error) {
        if (error instanceof Error && error.message === 'RESOURCE_LIMIT') throw error
        purgeDerivedScope(staged, scope)
      }
    }
  })()
  policy.assertCurrent()
  const stagedNamespace = issueResolutionNamespaceStamp(staged)
  return [
    {
      validUntil: proofs.length ? Math.min(...proofs.map((proof) => proof.validUntil)) : Infinity,
      assertCurrent() {
        policy.assertCurrent()
        if (issueResolutionNamespaceStamp(live) !== liveNamespace || issueResolutionNamespaceStamp(staged) !== stagedNamespace)
          throw new Error('STALE_INPUT')
        proofs.forEach((proof) => proof.assertCurrent())
      }
    }
  ]
}
