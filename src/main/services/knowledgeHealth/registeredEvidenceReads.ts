import type Database from 'better-sqlite3'
import { z } from 'zod'
import { healthInputs } from '@shared/knowledgeHealthSchemas'
import { ClaimReadEngine, type ClaimReadChannel, type ClaimReadRuntime } from './claimReadEngine'
import { createRegisteredChatRead } from './registeredChatRead'
import { createRegisteredPersistentTraceReader } from './registeredTraceReaders'
import { createRegisteredCitationReadOwner } from './registeredTraceReaders'
import { createRetainedCitationLedgerReader } from './citationLedgerRead'
import { createMessageEvidenceDependencyReader } from '../ai/messageEvidenceDependencyRead'
import { assertDependencyWebInputsIn } from '../ai/evidenceWebPolicy'
import { readStoredSettings } from '../settingsRead'
import { assertReadableUrlIn, isExcludedSourceUrlIn } from '../retrieval/pagePolicyRead'
import { readRegisteredSnapshot, type RegisteredReadVault } from './registeredReadSnapshot'
import { payloadHash } from '../../db/derivedPayloads'
import type { RegisteredDomainRequest, RegisteredDomainResult } from './registeredDomainProtocol'
import { createAnswerEvidenceReader } from './answerEvidenceRead'
import { createFeedbackReadOwner } from './feedbackRead'

export type RegisteredClaimPaging = {
  offsets?: Partial<Record<ClaimReadChannel, number>>
  next(channel: ClaimReadChannel, offset: number): void
}

export function createRegisteredClaimReadOwner(vault: RegisteredReadVault, paging?: RegisteredClaimPaging) {
  const { connection, vaultId, access, assert } = vault
  const namespace = (db: Database.Database, id = vaultId) => {
      assert()
      if (db !== connection || id !== vaultId) throw new Error('WRONG_VAULT')
    },
    chat = createRegisteredChatRead(connection, assert, (id) => namespace(connection, id)),
    traces = createRegisteredPersistentTraceReader(connection, vaultId, access, chat, assert),
    blockedSites = () => readStoredSettings(connection).browser?.aiBlockedSites ?? [],
    readableRoot = (entityType: 'source' | 'note', id: string, conversationId: string, db: Database.Database) => {
      namespace(db)
      return (
        access.authorize({
          rootRef: { vaultId, entityType, entityId: id },
          conversationId,
          purpose: 'semantic_judgment',
          sink: { type: 'local' }
        }).decision === 'allowed'
      )
    },
    dependencies = createMessageEvidenceDependencyReader({
      message: (db, id) => {
        namespace(db)
        return chat.message(id)
      },
      assertDependencyVault: (db, root) => namespace(db, root.vaultId),
      assertDependencyWebInputs: (db, graph) => {
        namespace(db)
        assertDependencyWebInputsIn(db, graph, {
          assertNamespace: (id) => namespace(db, id),
          blockedSites,
          assertReadableUrl: (url) =>
            assertReadableUrlIn(url, {
              allowLocalFixture: false,
              blockedSites,
              isExcludedSourceUrl: (value) =>
                isExcludedSourceUrlIn(
                  value,
                  () => db.prepare('SELECT url FROM sources WHERE ai_excluded=1').all() as { url: string | null }[]
                )
            })
        })
      },
      canReadSource: (id, context, db) => readableRoot('source', id, context, db),
      canUseNote: (id, context, db) => readableRoot('note', id, context, db)
    }),
    ledger = createRetainedCitationLedgerReader({
      message: (db, id) => {
        namespace(db)
        return chat.messageMetadata(id)
      },
      createKnowledgeAccess: (db, id) => {
        namespace(db, id)
        return access
      },
      authorizedWebEvidenceScope: () => {
        throw new Error('EVIDENCE_RESTRICTED')
      }
    }),
    citation = createRegisteredCitationReadOwner(connection, vaultId, access, chat, assert, {
      ...dependencies,
      readRetainedCitationLedger: ledger
    }),
    runtime: ClaimReadRuntime = {
      assertNamespace: namespace,
      createAccess: (db, id) => {
        namespace(db, id)
        return access
      },
      policy: () => {
        assert()
        return { epoch: access.policyStamp().epoch, connectionId: 'registered-readonly-v1' }
      },
      readMessage: (db, id) => {
        namespace(db)
        return chat.message(id)
      },
      contextOwner: (db, id) => {
        namespace(db)
        return chat.contextOwner(id)
      },
      messageDependencies: dependencies.messageEvidenceDependencies,
      historyDependenciesReadable: dependencies.historyEvidenceDependenciesReadable,
      readTrace: (db, id, runId) => {
        namespace(db, id)
        return traces.readTrace(runId)
      },
      readRegisteredEvidence: citation.readRetainedRegisteredEvidence,
      readLedger: ledger,
      pageStart: (db, _digest, _token, channel) => {
        namespace(db)
        return { offset: (channel && paging?.offsets?.[channel]) ?? 0, expiresAt: Date.now() + 300000 }
      },
      nextPage: (db, _digest, window, channel) => {
        namespace(db)
        if (!channel) throw new Error('INVALID_INPUT')
        paging?.next(channel, window.offset)
        return 'registered-next-page'
      }
    }
  return { runtime, chat, citation }
}

export function createRegisteredClaimEngine(vault: RegisteredReadVault, actor: string, paging?: RegisteredClaimPaging) {
  const { connection, vaultId } = vault
  return new ClaimReadEngine({ connection, vaultId }, actor, createRegisteredClaimReadOwner(vault, paging).runtime)
}

export function readRegisteredClaim(
  vault: RegisteredReadVault,
  request: RegisteredDomainRequest
): { domain: RegisteredDomainResult; stamp: string } {
  const { connection, vaultId, access, assert } = vault
  if (!['readClaimReview', 'readClaimReviewHistory', 'readClaimModelJobs'].includes(request.operation)) throw new Error('INVALID_INPUT')
  if (
    !Number.isSafeInteger(request.offset) ||
    request.offset < 0 ||
    typeof request.actor !== 'string' ||
    !request.actor ||
    request.actor.length > 128 ||
    Object.values(request.offsets ?? {}).some((offset) => !Number.isSafeInteger(offset) || offset < 0)
  )
    throw new Error('INVALID_INPUT')
  const input = healthInputs[request.operation].parse(request.input)
  if (input.vaultId !== vaultId) throw new Error('WRONG_VAULT')
  if (
    Object.entries(input).some(
      ([field, value]) => ['cursor', 'claimsCursor', 'conflictsCursor', 'evidenceCursor', 'answerCursor'].includes(field) && value
    )
  )
    throw new Error('INVALID_INPUT')
  const nextOffsets: Partial<Record<ClaimReadChannel, number | null>> = {},
    engine = createRegisteredClaimEngine(vault, request.actor, {
      offsets: request.offsets,
      next: (channel, offset) => {
        nextOffsets[channel] = offset
      }
    }),
    captured = readRegisteredSnapshot(connection, assert, () => {
      const { vaultId: _vault, ...selector } = input
      try {
        switch (request.operation) {
          case 'readClaimReview':
            return engine.read(selector)
          case 'readClaimReviewHistory':
            return engine.history(selector)
          case 'readClaimModelJobs':
            return engine.modelJobs(selector)
          default:
            throw new Error('INVALID_INPUT')
        }
      } catch (cause) {
        if (cause instanceof z.ZodError || cause instanceof SyntaxError) throw new Error('INVALID_INPUT', { cause })
        const code = cause instanceof Error ? cause.message : ''
        if (/^(?:CLAIM|CONFLICT)_[A-Z_]+_CHANGED$/.test(code)) throw new Error('STALE_INPUT', { cause })
        if (/^(?:CLAIM|CONFLICT)_[A-Z_]*(?:UNAVAILABLE|RESTRICTED)$/.test(code)) throw new Error('RESTRICTED', { cause })
        throw cause
      }
    }),
    snapshot = payloadHash(JSON.stringify([captured.changeStamp, access.policyStamp().epoch, request.operation, request.actor, input]))
  if (request.expectedSnapshot && request.expectedSnapshot !== snapshot) throw new Error('STALE_INPUT')
  const domain: RegisteredDomainResult = { operation: request.operation, value: captured.value, snapshot, nextOffset: null, nextOffsets }
  if (Buffer.byteLength(JSON.stringify(domain)) > 1024 * 1024 - 4096) throw new Error('RESOURCE_LIMIT')
  return { domain, stamp: payloadHash(JSON.stringify(domain)) }
}

export function readRegisteredAnswerEvidence(
  vault: RegisteredReadVault,
  request: RegisteredDomainRequest
): { domain: RegisteredDomainResult; stamp: string } {
  const { connection, vaultId, access, assert } = vault
  if (
    request.operation !== 'answerEvidence' ||
    request.offset !== 0 ||
    typeof request.actor !== 'string' ||
    !request.actor ||
    request.actor.length > 128
  )
    throw new Error('INVALID_INPUT')
  const input = healthInputs.answerEvidence.parse(request.input)
  if (input.vaultId !== vaultId) throw new Error('WRONG_VAULT')
  const owner = createRegisteredClaimReadOwner(vault),
    runtime = owner.runtime,
    feedback = createFeedbackReadOwner({
      message: runtime.readMessage,
      conversation: (db, id) => {
        runtime.assertNamespace(db, vaultId)
        return owner.chat.conversation(id)
      },
      contextOwner: runtime.contextOwner,
      privateHistory: (id, db) => {
        runtime.assertNamespace(db, vaultId)
        return owner.chat.privateHistory(id)
      },
      createAccess: runtime.createAccess,
      messageDependencies: runtime.messageDependencies,
      historyDependenciesReadable: runtime.historyDependenciesReadable
    }),
    read = createAnswerEvidenceReader({
      assertNamespace: runtime.assertNamespace,
      message: runtime.readMessage,
      contextOwner: runtime.contextOwner,
      historyDependenciesReadable: runtime.historyDependenciesReadable,
      createAccess: runtime.createAccess,
      readCitation: owner.citation.readRetainedCitation,
      readLedger: runtime.readLedger,
      readFeedback: feedback.readAnswerFeedback,
      readTrace: runtime.readTrace,
      authorizeHistoricalWeb: () => {
        throw new Error('EVIDENCE_RESTRICTED')
      }
    }),
    captured = readRegisteredSnapshot(connection, assert, () => read(connection, vaultId, input.messageId)),
    value =
      captured.value.answer === null || captured.value.state === 'restricted'
        ? captured.value
        : {
            ...captured.value,
            state: 'partial' as const,
            reasonCodes: [...new Set([...captured.value.reasonCodes, 'READ_ONLY_MEMORY_FEEDBACK_UNAVAILABLE'])]
          },
    snapshot = payloadHash(JSON.stringify([captured.changeStamp, access.policyStamp().epoch, request.operation, request.actor, input])),
    domain: RegisteredDomainResult = { operation: request.operation, value, snapshot, nextOffset: null }
  if (request.expectedSnapshot && request.expectedSnapshot !== snapshot) throw new Error('STALE_INPUT')
  if (Buffer.byteLength(JSON.stringify(domain)) > 1024 * 1024 - 4096) throw new Error('RESOURCE_LIMIT')
  return { domain, stamp: payloadHash(JSON.stringify(domain)) }
}
