import { app } from 'electron'
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { openKnowledgeConnection } from '../../src/main/db/knowledgeConnection'
import { readChatTrace } from '../../src/main/services/knowledgeHealth/traces'
import { currentCitationRetention, readRetainedCitation } from '../../src/main/services/knowledgeHealth/evidenceStore'
import type { Citation } from '../../src/shared/types'
import { readRetainedCitationLedger } from '../../src/main/services/knowledgeHealth/citationLedgerReadModel'
import { openEvidenceLifetime } from '../../src/main/services/knowledgeHealth/lifecycle'
import { payloadHash } from '../../src/main/db/derivedPayloads'
import type { AnswerReadingInspection } from '../../src/shared/knowledgeHealth'

/** An attested read-only connection observes actual application output. It
 * cannot seed a run, repair a trace, start a model or run retention cleanup. */
export function inspectChatTrace(directory: string, messageId: string) {
  if (realpathSync(directory) !== realpathSync(app.getPath('userData'))) throw new Error('TRACE_ISOLATED_OWNER_REQUIRED')
  const config = JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8'))
  if (realpathSync(config.dataDir) !== realpathSync(join(directory, 'data'))) throw new Error('TRACE_WRONG_DATABASE')
  const vault = config.vaults.find((item: { path: string }) => realpathSync(item.path) === realpathSync(config.dataDir))
  if (!vault) throw new Error('TRACE_REGISTERED_VAULT_REQUIRED')
  const connection = openKnowledgeConnection(join(config.dataDir, 'jiwei.db'), { readonly: true })
  try {
    const before = connection.prepare('SELECT total_changes() n').get() as { n: number }
    const row = connection
      .prepare('SELECT id,manifest_id FROM rag_runs WHERE message_id=? ORDER BY created_at DESC LIMIT 1')
      .get(messageId) as { id: string; manifest_id: string } | undefined
    const replay = row ? readChatTrace(connection, vault.id, row.id) : null
    const message = connection.prepare('SELECT citations,conversation_id,context FROM messages WHERE id=?').get(messageId) as
      { citations: string | null; conversation_id: string; context: string | null } | undefined
    const coverage = JSON.parse(message?.context ?? '{}').evidenceCoverage as
      { inputBasis?: unknown; reasonCode?: unknown; readingInspection?: AnswerReadingInspection } | undefined
    const inspection = coverage?.readingInspection ?? null
    const citations = currentCitationRetention(connection, messageId, JSON.parse(message?.citations ?? '[]') as Citation[])
    const retainedCitations = citations.map((citation) => {
      const state = citation.binding?.state === 'sent' ? citation.binding.snapshotState : 'legacy'
      return {
        n: citation.n,
        state,
        snapshot: state === 'available' ? readRetainedCitation(connection, messageId, citation) : null
      }
    })
    const citationLedger = readRetainedCitationLedger(connection, messageId)
    const ledgerBodies =
      citationLedger.ledger?.entries.map((entry) => {
        const lifetime = openEvidenceLifetime(connection, vault.id, entry.target, {
          conversationId: message!.conversation_id,
          purpose: 'semantic_judgment',
          sink: { type: 'local' }
        })
        try {
          const body = lifetime.read(),
            contentHash = payloadHash(body)
          if (contentHash !== entry.target.contentHash) throw new Error('CONTROLLED_LEDGER_HASH_MISMATCH')
          lifetime.assertCurrent()
          return { n: entry.citationNo, retired: entry.retired, contentHash, sentText: body.toString() }
        } finally {
          lifetime.release()
        }
      }) ?? []
    const after = connection.prepare('SELECT total_changes() n').get() as { n: number }
    if (!connection.readonly || before.n !== 0 || after.n !== 0) throw new Error('TRACE_READONLY_INSPECTION_REQUIRED')
    const active = connection.prepare("SELECT manifest_id FROM active_index WHERE key='retrieval'").get() as
      { manifest_id: string } | undefined
    return {
      vaultId: vault.id as string,
      runId: row?.id ?? null,
      manifestId: row?.manifest_id ?? null,
      activeManifestId: active?.manifest_id ?? null,
      replay,
      retainedCitations,
      citationLedger,
      ledgerBodies,
      readingCoverage: coverage
        ? {
            inputBasis: typeof coverage.inputBasis === 'string' ? coverage.inputBasis : null,
            reasonCode: typeof coverage.reasonCode === 'string' ? coverage.reasonCode : null,
            readingInspection: inspection
          }
        : null,
      formalContexts: row
        ? (connection.prepare('SELECT id FROM rag_context_plans WHERE run_id=? ORDER BY attempt,step').all(row.id) as { id: string }[])
        : [],
      formalAttempts: row
        ? (connection
            .prepare(
              `SELECT id,attempt,step,context_plan_id contextPlanId,protocol,send_status sendStatus,http_status httpStatus,
              capture_state captureState,evidence_digest evidenceDigest,ordered_evidence_refs orderedRefs
              FROM model_evidence_attempts WHERE run_id=? ORDER BY attempt,step`
            )
            .all(row.id) as {
            id: string
            attempt: number
            step: number
            contextPlanId: string
            protocol: string
            sendStatus: string
            httpStatus: number | null
            captureState: string
            evidenceDigest: string
            orderedRefs: string
          }[])
        : [],
      formalSendMembers: connection
        .prepare(
          `SELECT c.citation_no n,a.id attemptId,a.step,s.send_state sendState,s.content_hash contentHash
          FROM citation_send_members s JOIN citation_entries c ON c.id=s.citation_entry_id JOIN model_evidence_attempts a ON a.id=s.attempt_id
          WHERE c.scope_type='message' AND c.scope_id=? ORDER BY a.attempt,a.step,c.citation_no`
        )
        .all(messageId) as { n: number; attemptId: string; step: number; sendState: string; contentHash: string }[],
      formalAnswerLinks: connection
        .prepare(
          `SELECT c.citation_no n,l.attempt_id attemptId,l.revision_id revisionId,l.text_hash textHash,l.availability,
          l.location_payload_id IS NOT NULL retainedLocation FROM answer_evidence_links l JOIN citation_entries c ON c.id=l.citation_entry_id
          JOIN model_evidence_attempts a ON a.id=l.attempt_id WHERE l.message_id=? ORDER BY a.attempt,a.step,c.citation_no`
        )
        .all(messageId) as {
        n: number
        attemptId: string
        revisionId: string
        textHash: string
        availability: string
        retainedLocation: number
      }[],
      retainedSourcePayloads: (
        connection
          .prepare(
            `SELECT count(*) n FROM derived_payloads p WHERE EXISTS
          (SELECT 1 FROM citation_entries c LEFT JOIN evidence_snapshots e ON e.id=c.evidence_id
          LEFT JOIN evidence_bundles b ON b.id=c.bundle_id LEFT JOIN evidence_bundle_members m ON m.bundle_id=b.id
          LEFT JOIN evidence_snapshots member ON member.id=m.evidence_id
          WHERE c.scope_type='message' AND c.scope_id=? AND (e.body_payload_id=p.id OR e.auxiliary_payload_id=p.id
          OR b.body_payload_id=p.id OR b.auxiliary_payload_id=p.id OR member.body_payload_id=p.id OR member.auxiliary_payload_id=p.id))`
          )
          .get(messageId) as { n: number }
      ).n,
      citationPins: (
        connection.prepare("SELECT count(*) n FROM index_pins WHERE owner_type='history' AND owner_id=?").get('citation:' + messageId) as {
          n: number
        }
      ).n,
      connectionReadOnly: connection.readonly,
      changesBefore: before,
      changesAfter: after,
      retainedPayloads: row
        ? (
            connection
              .prepare(
                "SELECT count(*) n FROM derived_payloads WHERE json_extract(scope_key,'$[0]')='run' AND json_extract(scope_key,'$[1]')=?"
              )
              .get(row.id) as { n: number }
          ).n
        : null
    }
  } finally {
    connection.close()
  }
}
