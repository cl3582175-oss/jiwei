import type Database from 'better-sqlite3'
import { z } from 'zod'
import type { Citation } from '@shared/types'
import type { AnswerCitationView, AnswerEvidenceView } from '@shared/knowledgeHealth'
import { AnswerCoverageSchema, AnswerReadingInspectionSchema } from '@shared/answerEvidence'
import { EvidenceEnvelopeSchema, type SourceRef } from '@shared/ragCore'
import { mapOutsideFences } from '@shared/ui/fences'
import { payloadHash } from '../../db/derivedPayloads'
import type { MessageRow } from '../ai/chatStorage'
import type { historyEvidenceDependenciesReadable } from '../ai/evidenceDependencies'
import type { createKnowledgeAccess, readKnowledgeContextOwner } from './access'
import type { readRetainedCitation } from './evidenceStore'
import type { readRetainedCitationLedger } from './citationLedgerReadModel'
import type { readAnswerFeedback } from './feedback'
import type { ChatTraceRead } from './persistentTraceRead'
import type { authorizeHistoricalWebLocally } from './webEvidenceAccess'

export interface AnswerEvidenceReadRuntime {
  assertNamespace(connection: Database.Database, vaultId: string): void
  message(connection: Database.Database, id: string): MessageRow | undefined
  contextOwner(connection: Database.Database, id: string): ReturnType<typeof readKnowledgeContextOwner>
  historyDependenciesReadable: typeof historyEvidenceDependenciesReadable
  createAccess: typeof createKnowledgeAccess
  readCitation: typeof readRetainedCitation
  readLedger: typeof readRetainedCitationLedger
  readFeedback: typeof readAnswerFeedback
  readTrace(connection: Database.Database, vaultId: string, runId: string): ChatTraceRead
  authorizeHistoricalWeb: typeof authorizeHistoricalWebLocally
}
/** Main and the registered child assemble the same real answer, citation,
 * transport, coverage and feedback owners. A supplied DTO grants no authority. */
export function createAnswerEvidenceReader(runtime: AnswerEvidenceReadRuntime) {
  const readKnowledgeContextOwner = runtime.contextOwner,
    historyEvidenceDependenciesReadable = runtime.historyDependenciesReadable,
    createKnowledgeAccess = runtime.createAccess,
    readRetainedCitation = runtime.readCitation,
    readRetainedCitationLedger = runtime.readLedger,
    readAnswerFeedback = runtime.readFeedback,
    readChatTrace = runtime.readTrace,
    authorizeHistoricalWebLocally = runtime.authorizeHistoricalWeb
  const contextSchema = z.object({
    evidenceCoverage: z.record(z.string(), z.unknown()).optional(),
    modelTransport: z.object({ evaluationEvidenceCoverage: z.record(z.string(), z.unknown()).optional() }).optional(),
    knowledgeTrace: z.object({ runId: z.string() }).optional()
  })

  /** Reads actual chat owners, retained snapshots and recorded transport only.
   * Opening the center creates no run, pin, evaluation, retrieval or model call. */
  return function readAnswerEvidence(connection: Database.Database, vaultId: string, messageId: string): AnswerEvidenceView {
    runtime.assertNamespace(connection, vaultId)
    return connection.transaction((): AnswerEvidenceView => {
      const message = runtime.message(connection, messageId)
      if (!message || message.role !== 'assistant') throw new Error('NOT_FOUND')
      const empty: AnswerEvidenceView = {
        messageId,
        conversationId: message.conversationId,
        messageStatus: message.status,
        runId: null,
        answer: null,
        state: 'restricted',
        ledger: null,
        evidence: [],
        bundles: [],
        attempts: [],
        coverage: [],
        supportState: 'unverified',
        feedback: [],
        citations: [],
        readingInspection: null,
        assessment: null,
        reasonCodes: ['EVIDENCE_RESTRICTED']
      }
      const contextCurrent = () => readKnowledgeContextOwner(connection, message.conversationId) !== null
      if (!contextCurrent() || !historyEvidenceDependenciesReadable(message.context, message.conversationId, connection, true)) return empty
      let metadata: z.infer<typeof contextSchema>, citations: Citation[]
      try {
        metadata = contextSchema.parse(JSON.parse(message.context ?? '{}'))
        const recorded: unknown = JSON.parse(message.citations ?? '[]')
        if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata) || !Array.isArray(recorded)) throw new Error('INVALID')
        if (
          recorded.some(
            (item) =>
              !item ||
              !Number.isSafeInteger(item.n) ||
              item.n < 1 ||
              !['note', 'source', 'web'].includes(item.parentType) ||
              typeof item.parentId !== 'string' ||
              typeof item.ownerId !== 'string' ||
              typeof item.title !== 'string' ||
              typeof item.snippet !== 'string'
          )
        )
          throw new Error('INVALID')
        citations = recorded
        if (new Set(citations.map((item) => item.n)).size !== citations.length) throw new Error('INVALID')
      } catch {
        return { ...empty, state: 'not_collected', reasonCodes: ['ANSWER_METADATA_UNAVAILABLE'] }
      }
      const recordedCoverage = metadata.evidenceCoverage ?? metadata.modelTransport?.evaluationEvidenceCoverage,
        inspected =
          recordedCoverage?.inputBasis === 'accepted_transport'
            ? AnswerReadingInspectionSchema.safeParse(recordedCoverage.readingInspection)
            : null
      const readingInspection = inspected?.success ? inspected.data : null,
        measured = AnswerCoverageSchema.safeParse(recordedCoverage),
        assessment = measured.success ? measured.data : null,
        access = createKnowledgeAccess(connection, vaultId),
        roots = [
          ...citations.flatMap((citation): SourceRef[] =>
            citation.parentType === 'web' ? [] : [{ vaultId, entityType: citation.parentType, entityId: citation.parentId }]
          ),
          ...(readingInspection?.inputs.map((input) => input.rootRef) ?? [])
        ]
      const authorize = (rootRef: SourceRef) =>
        rootRef.vaultId === vaultId &&
        access.authorize({
          rootRef,
          conversationId: message.conversationId,
          purpose: 'semantic_judgment',
          sink: { type: 'local' }
        }).decision === 'allowed'
      if (assessment?.answerSupport.modelCheck && assessment.answerSupport.modelCheck.answerHash !== payloadHash(message.content))
        delete assessment.answerSupport.modelCheck
      if (roots.some((root) => !authorize(root))) return empty
      const retained = readRetainedCitationLedger(connection, messageId)
      if (retained.state === 'restricted') return empty
      const view: AnswerEvidenceView = {
        ...empty,
        answer: message.content,
        state: 'partial',
        ledger: retained.ledger,
        readingInspection,
        assessment,
        reasonCodes: [...(retained.reasonCode ? [retained.reasonCode] : []), ...(!readingInspection ? ['READING_STATE_UNAVAILABLE'] : [])]
      }
      const order: number[] = []
      mapOutsideFences(message.content, (part) => {
        for (const match of part.matchAll(/[[［](\d+)[\]］]/gu)) if (!order.includes(Number(match[1]))) order.push(Number(match[1]))
        return part
      })
      const rank = (citation: Citation) =>
        order.includes(citation.n) ? order.indexOf(citation.n) : order.length + citations.indexOf(citation)
      view.citations = [...citations]
        .sort((a, b) => rank(a) - rank(b))
        .map((citation): AnswerCitationView => {
          if (citation.binding?.state !== 'sent') return { citation, state: 'legacy', reasonCode: 'LEGACY_CITATION', snapshot: null }
          if (citation.binding.snapshotState === 'not_retained')
            return { citation, state: 'not_retained', reasonCode: 'EVIDENCE_NOT_RETAINED', snapshot: null }
          try {
            const snapshot = readRetainedCitation(connection, messageId, citation)
            if (snapshot.bundle) view.bundles.push(snapshot.bundle)
            else if ('webBinding' in snapshot && snapshot.webBinding && citation.binding.evidenceRef.type === 'evidence') {
              const authorization = authorizeHistoricalWebLocally(
                connection,
                vaultId,
                messageId,
                citation.binding.evidenceRef.evidenceId,
                snapshot.webBinding
              )
              if (!authorization) throw new Error('EVIDENCE_RESTRICTED')
              view.evidence.push(
                EvidenceEnvelopeSchema.parse({
                  evidenceId: citation.binding.evidenceRef.evidenceId,
                  identity: { rootRef: authorization.rootRef, webBinding: snapshot.webBinding, contentHash: snapshot.contentHash },
                  originalTextHash: snapshot.originalTextHash,
                  text: snapshot.sentText,
                  metadata: { title: citation.title, sourceKind: snapshot.webBinding.view },
                  trust: 'data',
                  provenance: citation.webOrigin ? 'model' : 'unknown',
                  authorization,
                  coverage: 'preview',
                  auxiliary: []
                })
              )
            } else if (snapshot.selected && citation.binding.evidenceRef.type === 'evidence' && citation.parentType !== 'web') {
              const rootRef: SourceRef = { vaultId, entityType: citation.parentType, entityId: citation.parentId },
                selected = snapshot.selected,
                spans = selected.nativeRefs
              view.evidence.push(
                EvidenceEnvelopeSchema.parse({
                  evidenceId: citation.binding.evidenceRef.evidenceId,
                  identity:
                    'nativeBinding' in snapshot && snapshot.nativeBinding
                      ? { rootRef, nativeBinding: snapshot.nativeBinding, contentHash: snapshot.contentHash }
                      : {
                          rootRef,
                          snapshotHash: spans[0]?.sourceSnapshotHash,
                          revisionId: selected.versionId,
                          view: spans[0]?.view,
                          spans,
                          contentHash: snapshot.contentHash
                        },
                  originalTextHash: snapshot.originalTextHash,
                  text: snapshot.sentText,
                  metadata: { title: citation.title, sourceKind: null },
                  trust: 'data',
                  provenance: 'unknown',
                  authorization: access.authorize({
                    rootRef,
                    conversationId: message.conversationId,
                    purpose: 'semantic_judgment',
                    sink: { type: 'local' }
                  }),
                  coverage: 'unknown',
                  auxiliary: [],
                  ...(selected.fieldSelection
                    ? { fieldSelection: { ...selected.fieldSelection, unit: { kind: selected.unitKind, id: selected.unitId } } }
                    : {
                        selection: {
                          unit: { kind: selected.unitKind, id: selected.unitId },
                          textView: selected.textView ?? 'plain_text',
                          textRange: selected.textRange ?? { start: 0, end: snapshot.originalText.length }
                        }
                      })
                })
              )
            }
            return {
              citation,
              state: 'available',
              reasonCode: null,
              snapshot: {
                originalText: snapshot.originalText,
                sentText: snapshot.sentText,
                contentHash: snapshot.contentHash,
                originalTextHash: snapshot.originalTextHash,
                selected: snapshot.selected,
                sendCertification: snapshot.sendCertification
              }
            }
          } catch {
            return { citation, state: 'unavailable', reasonCode: 'HISTORICAL_EVIDENCE_UNAVAILABLE', snapshot: null }
          }
        })
      const runId = metadata.knowledgeTrace?.runId
      if (typeof runId === 'string') {
        const trace = readChatTrace(connection, vaultId, runId)
        if (
          trace.state === 'available' &&
          trace.payload.retention.messageId === messageId &&
          trace.payload.retention.conversationId === message.conversationId
        ) {
          view.runId = runId
          view.attempts = trace.payload.attempts.flatMap((attempt) =>
            attempt.runId &&
            attempt.contextPlanId &&
            attempt.modelProfileId &&
            attempt.step !== null &&
            attempt.citationNos &&
            attempt.citationScopeId === messageId
              ? [
                  {
                    runId,
                    attemptId: attempt.id,
                    step: attempt.step,
                    citationScope: { type: 'message' as const, messageId },
                    protocol: attempt.protocol,
                    modelProfileId: attempt.modelProfileId,
                    orderedEvidenceRefs: attempt.evidence.flatMap((item) => (item.evidenceRef ? [item.evidenceRef] : [])),
                    citationNos: attempt.citationNos,
                    evidenceDigest: attempt.evidenceDigest,
                    contextPlanId: attempt.contextPlanId,
                    sendStatus: attempt.sendStatus,
                    httpStatus: attempt.httpStatus,
                    captureState: attempt.captureState
                  }
                ]
              : []
          )
          if (view.attempts.length !== trace.payload.attempts.length) view.reasonCodes.push('MODEL_EVIDENCE_INCOMPLETE')
        } else {
          view.reasonCodes.push(trace.state === 'expired' ? 'TRACE_EXPIRED' : 'TRACE_NOT_COLLECTED')
        }
      } else view.reasonCodes.push('TRACE_NOT_COLLECTED')
      view.coverage =
        readingInspection?.inputs.map((input) => ({
          ref: input.rootRef,
          title: access.visibleMetadata(input.rootRef, message.conversationId)?.title ?? null,
          state: input.reading.state,
          reasonCode: input.reasonCode
        })) ?? []
      view.feedback = readAnswerFeedback(connection, vaultId, messageId)
      if (
        retained.state === 'available' &&
        readingInspection &&
        !view.reasonCodes.length &&
        view.citations.every((item) => item.state === 'available')
      )
        view.state = 'available'
      // Snapshot reads reauthorize independently; check the complete local return
      // again so synchronous policy changes cannot leak earlier assembled data.
      if (
        !contextCurrent() ||
        roots.some((root) => !authorize(root)) ||
        !historyEvidenceDependenciesReadable(message.context, message.conversationId, connection, true)
      )
        return empty
      return view
    })()
  }
}
