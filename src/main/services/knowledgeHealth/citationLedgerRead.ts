import type Database from 'better-sqlite3'
import { CitationLedgerSchema, type CitationLedger } from '@shared/ragCore'
import { CitationLedgerRetentionSchema, type CitationLedgerRetention } from '@shared/modelDiagnostics'
import { payloadHash } from '../../db/derivedPayloads'
import type { MessageRow } from '../ai/chatStorage'
import type { KnowledgeAccess } from './accessPolicyTypes'
import type { authorizedWebEvidenceScope } from './webEvidenceAccess'

export interface CitationLedgerReadRuntime {
  message(connection: Database.Database, id: string): Pick<MessageRow, 'role' | 'context' | 'conversationId'> | undefined
  createKnowledgeAccess(connection: Database.Database, vaultId: string): KnowledgeAccess
  authorizedWebEvidenceScope: typeof authorizedWebEvidenceScope
}

/** Every row keeps its actual vault and current local semantic scope. Neither
 * an immutable header hash nor a supplied descriptor grants access by itself. */
export function createRetainedCitationLedgerReader(runtime: CitationLedgerReadRuntime) {
  const { createKnowledgeAccess, authorizedWebEvidenceScope } = runtime
  /** A canonical number/ref/retirement read, not a body or semantic certification.
   * Missing legacy metadata is not reconstructed from max(citation_no). */
  return function readRetainedCitationLedger(connection: Database.Database, messageId: string) {
    const message = runtime.message(connection, messageId)
    if (!message || message.role !== 'assistant')
      return { state: 'not_collected' as const, ledger: null, reasonCode: 'EVIDENCE_OWNER_ENDED' }
    let header: CitationLedgerRetention
    try {
      header = CitationLedgerRetentionSchema.parse(JSON.parse(message.context ?? '{}').modelTransport?.citationLedger)
    } catch {
      return { state: 'not_collected' as const, ledger: null, reasonCode: 'LEDGER_METADATA_NOT_COLLECTED' }
    }
    if (header.state !== 'complete') return { state: header.state, ledger: null, reasonCode: header.reasonCode }
    const rows = connection
      .prepare(
        `SELECT c.citation_no,c.evidence_id,c.bundle_id,c.content_hash,c.retired,
        coalesce(e.vault_id,first.vault_id) vault_id,coalesce(e.root_type,v.root_type) root_type,coalesce(e.root_id,v.root_id) root_id,e.web_binding
      FROM citation_entries c LEFT JOIN evidence_snapshots e ON e.id=c.evidence_id
      LEFT JOIN evidence_bundles b ON b.id=c.bundle_id LEFT JOIN representation_revisions v ON v.id=b.revision_id
      LEFT JOIN evidence_bundle_members m ON m.bundle_id=b.id AND m.ordinal=0 LEFT JOIN evidence_snapshots first ON first.id=m.evidence_id
      WHERE c.scope_type='message' AND c.scope_id=? ORDER BY c.citation_no`
      )
      .all(messageId) as {
      citation_no: number
      evidence_id: string | null
      bundle_id: string | null
      content_hash: string
      retired: number
      vault_id: string | null
      root_type: 'note' | 'source' | 'web' | null
      root_id: string | null
      web_binding: string | null
    }[]
    if (
      rows.length !== header.registeredEntries ||
      rows.some((row) => !(row.evidence_id || row.bundle_id) || !row.vault_id || !row.root_type || !row.root_id)
    )
      return { state: 'partial' as const, ledger: null, reasonCode: 'LEDGER_INCOMPLETE' }
    const ledger: CitationLedger = {
      scope: { type: 'message', messageId },
      nextCitationNo: header.nextCitationNo,
      entries: rows.map((row) => ({
        citationNo: row.citation_no,
        target: row.bundle_id
          ? { type: 'bundle', bundleId: row.bundle_id, contentHash: row.content_hash }
          : { type: 'evidence', evidenceId: row.evidence_id!, contentHash: row.content_hash },
        retired: !!row.retired
      }))
    }
    if (!CitationLedgerSchema.safeParse(ledger).success || payloadHash(JSON.stringify(ledger)) !== header.ledgerHash)
      return { state: 'partial' as const, ledger: null, reasonCode: 'LEDGER_BINDING_MISMATCH' }
    // Safe-open validation belongs to this synchronous read, not each number.
    // Keep independent vault owners and authorize every row against current data;
    // no grant or factory survives this call or an asynchronous boundary.
    const accessByVault = new Map<string, ReturnType<typeof createKnowledgeAccess>>()
    for (const row of rows) {
      if (row.root_type === 'web') {
        try {
          if (
            !row.evidence_id ||
            !row.web_binding ||
            !authorizedWebEvidenceScope(connection, row.vault_id!, messageId, row.evidence_id, JSON.parse(row.web_binding))
          )
            return { state: 'restricted' as const, ledger: null, reasonCode: 'EVIDENCE_RESTRICTED' }
        } catch {
          return { state: 'restricted' as const, ledger: null, reasonCode: 'EVIDENCE_RESTRICTED' }
        }
        continue
      }
      let access = accessByVault.get(row.vault_id!)
      if (!access) {
        access = createKnowledgeAccess(connection, row.vault_id!)
        accessByVault.set(row.vault_id!, access)
      }
      const grant = access.authorize({
        rootRef: { vaultId: row.vault_id!, entityType: row.root_type!, entityId: row.root_id! },
        conversationId: message.conversationId,
        purpose: 'semantic_judgment',
        sink: { type: 'local' }
      })
      if (grant.decision !== 'allowed') return { state: 'restricted' as const, ledger: null, reasonCode: 'EVIDENCE_RESTRICTED' }
    }
    return { state: 'available' as const, ledger, reasonCode: null }
  }
}
