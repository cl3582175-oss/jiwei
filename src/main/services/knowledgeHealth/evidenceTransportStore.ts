import { hasFormalAcceptedSendIn } from './evidenceTransportRead'
import type Database from 'better-sqlite3'
import { v7 as uuidv7 } from 'uuid'
import { ModelEvidenceAttemptSchema } from '@shared/modelDiagnostics'
import { NativeEvidenceBindingSchema, WebEvidenceBindingSchema, type EvidenceRef } from '@shared/ragCore'
import type { SelectedSearchEvidence } from '@shared/types'
import { payloadHash, payloadScopeKey, readDerivedPayload } from '../../db/derivedPayloads'
import { assertReadSessionOrigin, type RequestReadSession } from '../ai/requestReadSession'
import { assertPreparedContextPlan, type ContextPlanRecord } from '../ai/contextPlan'
import { assertCapturedModelEvidence, type ModelEvidenceAttempt } from '../ai/evidenceCapture'
import { chatStorage } from '../ai/chatStorage'
import { createKnowledgeAccess } from './access'
import { retainedTraceDescriptor, type RetainedTraceRow } from './retention'
import { authorizedWebEvidenceScope } from './webEvidenceAccess'

/** This records actual collected attempts on their existing retained run. It
 * does not create a diagnostic run when retention is disabled, fabricate a
 * missing plan, or promote send membership to semantic answer support. */
export function retainRecordedTransport(
  reader: RequestReadSession,
  messageId: string,
  runId: string,
  records: readonly ContextPlanRecord[],
  attempts: readonly ModelEvidenceAttempt[],
  finalCitationNos: readonly number[] = []
) {
  assertReadSessionOrigin(reader)
  records.forEach(assertPreparedContextPlan)
  attempts.forEach(assertCapturedModelEvidence)
  const connection = reader.connection,
    storage = chatStorage(connection),
    message = storage.message(messageId),
    run = connection.prepare('SELECT * FROM rag_runs WHERE id=?').get(runId) as RetainedTraceRow | undefined
  if (
    !message ||
    message.role !== 'assistant' ||
    !storage.outputAlive(messageId) ||
    message.conversationId !== reader.conversationId ||
    storage.requireConversation(message.conversationId).incognito ||
    run?.conversation_id !== message.conversationId ||
    run.message_id !== messageId ||
    run.scope_hash !== reader.scopeHash
  )
    throw new Error('EVIDENCE_TRANSPORT_OWNER_MISMATCH')
  // Origin does not revive a closed reader. The retained run and source-scoped
  // payloads must obtain fresh persistence and lifetime authority.
  retainedTraceDescriptor(connection, reader.vaultId, run)
  if (run.manifest_id !== (reader.durable?.context.manifestId ?? null)) throw new Error('EVIDENCE_TRANSPORT_OWNER_MISMATCH')
  const plans = new Map(records.map((record) => [record.plan.id, record])),
    storedPlans = new Set<string>(),
    finalNumbers = new Set(finalCitationNos),
    access = createKnowledgeAccess(connection, reader.vaultId)
  if (!attempts.length) return { state: 'not_collected' as const, reasonCode: 'MODEL_ATTEMPTS_NOT_COLLECTED' }
  return connection.transaction(() => {
    let storedAttempts = 0,
      sendMembers = 0,
      answerLinks = 0
    for (const attempt of attempts) {
      ModelEvidenceAttemptSchema.parse(attempt)
      const record = attempt.contextPlanId ? plans.get(attempt.contextPlanId) : undefined
      // Missing observations stay missing; required SQL fields are never filled
      // with zero, an empty hash, or a reconstructed current plan.
      if (
        !record ||
        attempt.step === null ||
        attempt.plannedAttempt === null ||
        !attempt.evidenceDigest ||
        !attempt.budget ||
        attempt.evidence.some((member) => !member.evidenceRef)
      )
        continue
      if (
        attempt.citationScopeId !== messageId ||
        attempt.runId !== record.plan.runId ||
        attempt.manifestId !== run.manifest_id ||
        record.manifestId !== run.manifest_id ||
        attempt.modelProfileId !== record.plan.modelProfileId ||
        attempt.plannedAttempt !== record.plan.attempt ||
        attempt.step !== record.plan.step ||
        JSON.stringify(attempt.budget) !== JSON.stringify(record.plan.tokenLedger) ||
        JSON.stringify(attempt.inputTotal) !== JSON.stringify(record.plan.inputTotal) ||
        JSON.stringify(attempt.providerInputCount) !== JSON.stringify(record.providerInputCount) ||
        attempt.evidenceDigest !== payloadHash(JSON.stringify(attempt.evidence))
      )
        throw new Error('EVIDENCE_CONTEXT_BINDING_MISMATCH')
      const model = JSON.stringify({
        id: record.plan.modelProfileId,
        plannerRunId: record.plan.runId,
        model: record.model,
        contextCapacity: record.plan.contextCapacity,
        contextSource: record.contextSource,
        capabilitySource: record.plan.capabilitySource,
        ...(record.plan.inputTotal ? { inputTotal: record.plan.inputTotal } : {}),
        ...(record.providerInputCount ? { providerInputCount: record.providerInputCount } : {}),
        budgetState: record.plan.budgetState
      })
      if (!storedPlans.has(record.plan.id)) {
        connection
          .prepare(
            `INSERT INTO rag_context_plans(id,run_id,attempt,step,model_profile,token_ledger,evidence_selection,omission,facet_coverage,stop_reason,created_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,?)`
          )
          .run(
            record.plan.id,
            runId,
            record.plan.attempt,
            record.plan.step,
            model,
            JSON.stringify(record.plan.tokenLedger),
            JSON.stringify(record.plan.evidenceSelection),
            JSON.stringify(record.plan.evidenceSelection.filter((member) => !member.included)),
            JSON.stringify(record.plan.facetCoverage),
            record.plan.stopReason,
            Date.now()
          )
        storedPlans.add(record.plan.id)
      }
      connection
        .prepare(
          `INSERT INTO model_evidence_attempts(id,run_id,attempt,step,context_plan_id,protocol,model_profile,ordered_evidence_refs,evidence_digest,budget,truncation,send_status,http_status,capture_state,created_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
        )
        .run(
          attempt.id,
          runId,
          attempt.sequence,
          attempt.step,
          record.plan.id,
          attempt.protocol,
          model,
          JSON.stringify(attempt.evidence.map((member) => member.evidenceRef)),
          attempt.evidenceDigest,
          JSON.stringify(attempt.budget),
          JSON.stringify(attempt),
          attempt.sendStatus,
          attempt.httpStatus,
          attempt.captureState,
          Date.now()
        )
      storedAttempts++
      for (const member of attempt.evidence) {
        if (!member.evidenceRef || !member.citationNo) continue
        const ref = member.evidenceRef
        const row = connection
          .prepare(
            ref.type === 'evidence'
              ? `SELECT c.id entry_id,c.retired citation_retired,e.* FROM citation_entries c JOIN evidence_snapshots e ON e.id=c.evidence_id
            WHERE c.scope_type='message' AND c.scope_id=? AND c.citation_no=?
            AND c.content_hash=? AND e.id=? AND e.content_hash=c.content_hash AND e.availability='available'`
              : `SELECT c.id entry_id,c.retired citation_retired,b.*,e.vault_id,v.root_type,v.root_id FROM citation_entries c
            JOIN evidence_bundles b ON b.id=c.bundle_id JOIN representation_revisions v ON v.id=b.revision_id
            JOIN evidence_bundle_members m ON m.bundle_id=b.id AND m.ordinal=0 JOIN evidence_snapshots e ON e.id=m.evidence_id
            WHERE c.scope_type='message' AND c.scope_id=? AND c.citation_no=?
            AND c.content_hash=? AND b.id=? AND b.content_hash=c.content_hash AND b.availability='available'`
          )
          .get(messageId, member.citationNo, member.contentHash, ref.type === 'evidence' ? ref.evidenceId : ref.bundleId) as
          | {
              entry_id: string
              citation_retired: number
              vault_id: string
              root_type: 'note' | 'source' | 'web'
              root_id: string
              revision_id: string | null
              native_binding?: string | null
              web_binding?: string | null
              auxiliary_payload_id: string | null
              payload_scope_key: string | null
            }
          | undefined
        if (!row) continue // The attempt can contain genuine but unretained evidence.
        const nativeBinding =
            ref.type === 'evidence' && row.native_binding ? NativeEvidenceBindingSchema.parse(JSON.parse(row.native_binding)) : null,
          webBinding = ref.type === 'evidence' && row.web_binding ? WebEvidenceBindingSchema.parse(JSON.parse(row.web_binding)) : null
        if (
          row.vault_id !== reader.vaultId ||
          (row.root_type === 'web') !== !!webBinding ||
          (!webBinding && (nativeBinding?.snapshotId ?? row.revision_id) !== member.versionId) ||
          (nativeBinding && row.revision_id !== null) ||
          (webBinding && (row.revision_id !== null || row.native_binding !== null)) ||
          !row.auxiliary_payload_id
        )
          throw new Error('EVIDENCE_MEMBER_BINDING_MISMATCH')
        if (
          nativeBinding &&
          ![...reader.bindings, ...reader.annotationBindings].some(
            (binding) =>
              binding.kind === 'transient_snapshot' &&
              binding.rootRef.vaultId === row.vault_id &&
              binding.rootRef.entityType === row.root_type &&
              binding.rootRef.entityId === row.root_id &&
              binding.requestId === reader.requestId &&
              binding.requestId === nativeBinding.requestId &&
              binding.snapshotId === nativeBinding.snapshotId &&
              binding.textSnapshotHash === nativeBinding.textSnapshotHash &&
              binding.originalHash === nativeBinding.originalHash &&
              binding.nativeStateHash === nativeBinding.nativeStateHash &&
              binding.provenance === nativeBinding.provenance
          )
        )
          throw new Error('EVIDENCE_NATIVE_OWNER_MISMATCH')
        const request =
            row.root_type === 'web'
              ? null
              : {
                  rootRef: { vaultId: row.vault_id, entityType: row.root_type, entityId: row.root_id },
                  conversationId: message.conversationId,
                  purpose: 'persistence' as const,
                  sink: { type: 'local' as const }
                },
          scope =
            webBinding && ref.type === 'evidence'
              ? authorizedWebEvidenceScope(connection, reader.vaultId, messageId, ref.evidenceId, webBinding)
              : request && ref.type === 'evidence'
                ? access.storedEvidenceReadScope(request, ref.evidenceId)
                : request && row.revision_id
                  ? access.storedReadScope(request, row.revision_id)
                  : null
        if (!scope || payloadScopeKey(scope) !== row.payload_scope_key) throw new Error('EVIDENCE_RESTRICTED')
        const bytes = readDerivedPayload(connection, row.auxiliary_payload_id, scope)
        if (!bytes) throw new Error('EVIDENCE_UNAVAILABLE')
        try {
          const metadata = JSON.parse(bytes.toString())
          const matches =
            webBinding && ref.type === 'evidence'
              ? metadata.schemaVersion === 'retained-web-citation-v1' &&
                metadata.evidenceId === ref.evidenceId &&
                JSON.stringify(metadata.webBinding) === JSON.stringify(webBinding) &&
                member.versionId === `captured-text:${metadata.originalTextHash}` &&
                member.unitId === metadata.navigation?.ownerId
              : ref.type === 'evidence'
                ? metadata.schemaVersion === 'retained-citation-snapshot-v1' &&
                  metadata.evidenceId === ref.evidenceId &&
                  metadata.selected?.versionId === member.versionId &&
                  metadata.selected.unitId === member.unitId &&
                  JSON.stringify(metadata.nativeBinding ?? null) === JSON.stringify(nativeBinding) &&
                  (!nativeBinding ||
                    (metadata.selected.bindingKind === 'transient_snapshot' &&
                      metadata.selected.requestId === nativeBinding.requestId &&
                      metadata.selected.unitKind !== 'semantic_unit' &&
                      metadata.selected.nativeRefs?.length === 0))
                : metadata.schemaVersion === 'retained-citation-bundle-v1' &&
                  metadata.bundleId === ref.bundleId &&
                  metadata.revisionId === member.versionId &&
                  member.unitId === ref.bundleId
          if (
            !matches ||
            metadata.messageId !== messageId ||
            metadata.contentHash !== member.contentHash ||
            !/^[a-f0-9]{64}$/.test(metadata.originalTextHash)
          )
            throw new Error('EVIDENCE_MEMBER_BINDING_MISMATCH')
          connection
            .prepare(
              'INSERT INTO citation_send_members(id,citation_entry_id,attempt_id,step,send_state,content_hash,created_at) VALUES(?,?,?,?,?,?,?)'
            )
            .run(uuidv7(), row.entry_id, attempt.id, attempt.step, attempt.sendStatus, member.contentHash, Date.now())
          sendMembers++
          if (
            finalNumbers.has(member.citationNo) &&
            !row.citation_retired &&
            attempt.sendStatus === 'accepted' &&
            attempt.captureState === 'complete'
          ) {
            const chunks =
              ref.type === 'evidence' && metadata.selected?.unitKind === 'semantic_unit'
                ? (connection
                    .prepare('SELECT id FROM retrieval_chunk_revisions WHERE revision_id=? AND logical_unit_id=?')
                    .all(row.revision_id, member.unitId) as { id: string }[])
                : []
            if (
              ref.type === 'evidence' &&
              metadata.selected?.unitKind === 'semantic_unit' &&
              (chunks.length !== 1 || !reader.durable?.scope.members.some((item) => item.chunkRevisionId === chunks[0].id))
            )
              throw new Error('EVIDENCE_UNIT_BINDING_MISMATCH')
            connection
              .prepare(
                `INSERT INTO answer_evidence_links(id,payload_scope_key,message_id,citation_entry_id,run_id,attempt_id,revision_id,chunk_revision_id,location_payload_id,text_hash,coverage_state,availability,created_at)
                VALUES(?,?,?,?,?,?,?,?,?,?,'unknown','available',?)`
              )
              .run(
                uuidv7(),
                row.payload_scope_key,
                messageId,
                row.entry_id,
                runId,
                attempt.id,
                row.revision_id,
                chunks[0]?.id ?? null,
                row.auxiliary_payload_id,
                metadata.originalTextHash,
                Date.now()
              )
            answerLinks++
          }
        } finally {
          bytes.fill(0)
        }
      }
    }
    assertReadSessionOrigin(reader)
    return {
      state: storedAttempts === attempts.length ? ('retained' as const) : ('partial' as const),
      contexts: storedPlans.size,
      attempts: storedAttempts,
      sendMembers,
      answerLinks
    }
  })()
}

export { hasFormalCitationSend } from './evidenceTransportRead'

export function hasFormalAcceptedSend(
  connection: Database.Database,
  messageId: string,
  citationNo: number,
  ref: EvidenceRef,
  selected: SelectedSearchEvidence
) {
  return hasFormalAcceptedSendIn(connection, messageId, citationNo, ref, selected, (id) => chatStorage(connection).message(id)?.context)
}
