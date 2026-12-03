import type { Page } from '@playwright/test'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { AnswerEvidenceView, HealthResult, RagRunView, RepresentationView, SourceRef } from '../../src/shared/knowledgeHealth'
import type { GovernanceDetail } from '../../src/shared/knowledgeGovernance'
import type { EvidenceRef, SourceSpanRef } from '../../src/shared/ragCore'
import type { ChatMessage } from '../../src/shared/types'
import { terminalAnswer, type PendingAnswer } from './ragChat'

type AvailableGovernanceDetail = Extract<GovernanceDetail, { state: 'available' }>
export type RealQualityManifestDetail = Extract<AvailableGovernanceDetail['detail'], { type: 'manifest' }>
export type RealQualityEdition = {
  root: SourceRef
  manifestId: string
  revisionId: string
  active: { manifestId: string; sequence: number } | null
  detail: RealQualityManifestDetail
  pages: GovernanceDetail[]
  physicalIndexIndependentlyVerified: false
}
export type RealQualityBoundFocusEvidence = {
  attemptId: string
  contextPlanId: string
  plannerRunId: string
  evidenceRef: EvidenceRef
  spans: SourceSpanRef[]
}
export type RealQualityOriginalObservation = Pick<
  RepresentationView,
  'ref' | 'revisionId' | 'identity' | 'view' | 'state' | 'reasonCode' | 'coverage'
> & {
  originalFile: { mime: string; size: number } | null
  previewReleased: true
}
export type RealQualityChatProof = {
  identity: PendingAnswer
  manifestId: string
  revisionId: string
  originalHash: string
  message: ChatMessage
  answerHash: string
  answerEvidence: AnswerEvidenceView
  run: RagRunView
  runPages: RagRunView[]
  coverage: AnswerEvidenceView['coverage']
  focusCoverage: AnswerEvidenceView['coverage']
  unread: AnswerEvidenceView['coverage']
  supportState: AnswerEvidenceView['supportState']
  attempts: { answer: AnswerEvidenceView['attempts']; run: RagRunView['attempts'] }
  lexicalBinding: RagRunView['lexicalBinding']
  vectorBinding: RagRunView['vectorBinding']
  originalRepresentation: RealQualityOriginalObservation
  boundFocusEvidence: RealQualityBoundFocusEvidence[]
  physicalIndexIndependentlyVerified: false
}

export class RealQualityEvidenceError extends Error {
  constructor(
    readonly reasonCode: string,
    readonly observation?: unknown
  ) {
    super(reasonCode)
    this.name = 'RealQualityEvidenceError'
  }
}
const actual = <T>(result: HealthResult<T>): T => {
  if (!result.ok) throw new RealQualityEvidenceError(result.error.code, result.error)
  return result.data
}
const sameRoot = (left: Pick<SourceSpanRef['rootRef'], 'vaultId' | 'entityType' | 'entityId'>, right: SourceRef) =>
  left.vaultId === right.vaultId && left.entityType === right.entityType && left.entityId === right.entityId

/** Public membership metadata only. A historical manifest's current active
 * pointer may name another edition; this is not a physical index inspection. */
export async function readRealQualityEdition(page: Page, input: { root: SourceRef; manifestId: string }): Promise<RealQualityEdition> {
  const pages: GovernanceDetail[] = [],
    revisions: string[] = [],
    cursors = new Set<string>()
  let cursor: string | undefined, detail: RealQualityManifestDetail | undefined
  do {
    const value = actual(
      await page.evaluate((request) => window.jiwei.knowledgeHealth.governanceDetail(request), {
        ref: input.root,
        target: { type: 'manifest' as const, vaultId: input.root.vaultId, manifestId: input.manifestId },
        ...(cursor ? { cursor } : {}),
        pageSize: 50
      })
    )
    pages.push(value)
    if (
      value.state !== 'available' ||
      value.subject.target.type !== 'manifest' ||
      value.subject.target.vaultId !== input.root.vaultId ||
      value.subject.target.manifestId !== input.manifestId ||
      value.detail.type !== 'manifest'
    )
      throw new RealQualityEvidenceError('EDITION_METADATA_UNAVAILABLE', value)
    if (detail && !isDeepStrictEqual(detail, value.detail)) throw new RealQualityEvidenceError('EDITION_CHANGED_DURING_READ', pages)
    detail ??= value.detail
    for (const item of value.items)
      if (item.type === 'member' && sameRoot(item.target.ref, input.root)) revisions.push(item.target.revisionId)
    if (!value.nextCursor) break
    if (cursors.has(value.nextCursor)) throw new RealQualityEvidenceError('EDITION_CURSOR_REPEATED', pages)
    cursors.add(value.nextCursor)
    cursor = value.nextCursor
    if (cursors.size >= 1000) throw new RealQualityEvidenceError('EDITION_PAGE_LIMIT', pages)
  } while (cursor)
  if (!detail || revisions.length !== 1) throw new RealQualityEvidenceError('UNIQUE_SOURCE_REVISION_REQUIRED', { revisions, pages })
  return {
    root: input.root,
    manifestId: input.manifestId,
    revisionId: revisions[0],
    active: detail.active ? { manifestId: detail.active.target.manifestId, sequence: detail.active.sequence } : null,
    detail,
    pages,
    physicalIndexIndependentlyVerified: false
  }
}

async function readRunPages(page: Page, root: SourceRef, identity: PendingAnswer, runId: string): Promise<RagRunView[]> {
  const pages: RagRunView[] = [],
    cursors = new Set<string>()
  let cursor: string | undefined
  do {
    const value = actual(
      await page.evaluate((request) => window.jiwei.knowledgeHealth.runDetail(request), {
        vaultId: root.vaultId,
        runId,
        conversationId: identity.conversationId,
        ...(cursor ? { cursor } : {})
      })
    )
    if (
      pages.length &&
      (!isDeepStrictEqual(value.run, pages[0].run) ||
        !isDeepStrictEqual(value.contextPlans, pages[0].contextPlans) ||
        !isDeepStrictEqual(value.attempts, pages[0].attempts) ||
        !isDeepStrictEqual(value.lexicalBinding, pages[0].lexicalBinding) ||
        !isDeepStrictEqual(value.vectorBinding, pages[0].vectorBinding))
    )
      throw new RealQualityEvidenceError('CHAT_TRACE_CHANGED_DURING_READ', { pages, value })
    pages.push(value)
    if (!value.candidates.nextCursor) return pages
    if (cursors.has(value.candidates.nextCursor)) throw new RealQualityEvidenceError('CHAT_TRACE_CURSOR_REPEATED', pages)
    cursors.add(value.candidates.nextCursor)
    cursor = value.candidates.nextCursor
  } while (cursors.size < 1000)
  throw new RealQualityEvidenceError('CHAT_TRACE_PAGE_LIMIT', pages)
}

/** Reads the original pending message and retained public records. This helper
 * never sends, stops, retries or scores a model answer. */
export async function readRealQualityChatProof(
  page: Page,
  input: {
    root: SourceRef
    identity: PendingAnswer
    manifestId: string
    revisionId: string
    originalHash: string
    requireBoundEvidence?: boolean
  }
): Promise<RealQualityChatProof> {
  if (!/^[a-f0-9]{64}$/.test(input.originalHash)) throw new RealQualityEvidenceError('ORIGINAL_SHA256_REQUIRED')
  const message = await terminalAnswer(page, input.identity)
  if (message.id !== input.identity.messageId || message.conversationId !== input.identity.conversationId || message.role !== 'assistant')
    throw new RealQualityEvidenceError('EXACT_ASSISTANT_MESSAGE_REQUIRED', message)
  const answerEvidence = actual(
    await page.evaluate((request) => window.jiwei.knowledgeHealth.answerEvidence(request), {
      vaultId: input.root.vaultId,
      messageId: input.identity.messageId
    })
  )
  if (
    answerEvidence.messageId !== message.id ||
    answerEvidence.conversationId !== message.conversationId ||
    answerEvidence.messageStatus !== message.status ||
    answerEvidence.answer !== message.content ||
    !answerEvidence.runId
  )
    throw new RealQualityEvidenceError('ANSWER_EVIDENCE_IDENTITY_MISMATCH', { message, answerEvidence })
  if (answerEvidence.ledger && (answerEvidence.ledger.scope.type !== 'message' || answerEvidence.ledger.scope.messageId !== message.id))
    throw new RealQualityEvidenceError('ANSWER_LEDGER_OWNER_MISMATCH', answerEvidence.ledger)
  const runPages = await readRunPages(page, input.root, input.identity, answerEvidence.runId),
    run = runPages[0]
  if (
    run.state !== 'available' ||
    !run.run ||
    run.run.id !== answerEvidence.runId ||
    run.run.vaultId !== input.root.vaultId ||
    run.run.messageId !== message.id ||
    run.run.intent !== 'chat' ||
    run.run.manifestId !== input.manifestId
  )
    throw new RealQualityEvidenceError('ORDINARY_CHAT_MANIFEST_MISMATCH', run)
  for (const attempt of answerEvidence.attempts)
    if (attempt.runId !== run.run.id || attempt.citationScope.type !== 'message' || attempt.citationScope.messageId !== message.id)
      throw new RealQualityEvidenceError('ANSWER_TRANSPORT_OWNER_MISMATCH', attempt)
  for (const attempt of run.attempts)
    if (attempt.manifestId !== null && attempt.manifestId !== input.manifestId)
      throw new RealQualityEvidenceError('MODEL_ATTEMPT_MANIFEST_MISMATCH', attempt)
  const boundFocusEvidence: RealQualityBoundFocusEvidence[] = []
  for (const context of run.contextPlans) {
    for (const evidence of context.evidence) {
      const spans = evidence.sourceSpans.filter((span) => sameRoot(span.rootRef, input.root))
      if (!evidence.included || !spans.length) continue
      if (
        context.manifestId !== input.manifestId ||
        spans.some(
          (span) =>
            span.revisionId !== input.revisionId ||
            span.sourceSnapshotHash !== input.originalHash ||
            span.location.revisionId !== input.revisionId
        )
      )
        throw new RealQualityEvidenceError('INCLUDED_FOCUS_EDITION_MISMATCH', { context, evidence })
      if (!evidence.evidenceRef || evidence.evidenceRef.contentHash !== evidence.contentHash) continue
      for (const attempt of run.attempts) {
        if (
          attempt.contextPlanId !== context.planId ||
          attempt.runId !== context.plannerRunId ||
          attempt.manifestId !== input.manifestId ||
          attempt.citationScopeId !== message.id ||
          attempt.sendStatus !== 'accepted' ||
          attempt.matchState !== 'verified' ||
          attempt.httpStatus === null ||
          attempt.httpStatus < 200 ||
          attempt.httpStatus >= 300
        )
          continue
        const member = attempt.evidence.find(
          (member) =>
            member.evidenceRef &&
            isDeepStrictEqual(member.evidenceRef, evidence.evidenceRef) &&
            member.contentHash === evidence.contentHash &&
            member.versionId === input.revisionId &&
            member.occurrences > 0
        )
        const transport = answerEvidence.attempts.find(
          (transport) =>
            transport.attemptId === attempt.id &&
            transport.contextPlanId === context.planId &&
            transport.sendStatus === 'accepted' &&
            transport.httpStatus !== null &&
            transport.httpStatus >= 200 &&
            transport.httpStatus < 300 &&
            transport.evidenceDigest === attempt.evidenceDigest &&
            transport.orderedEvidenceRefs.some((ref) => isDeepStrictEqual(ref, evidence.evidenceRef))
        )
        if (member && transport)
          boundFocusEvidence.push({
            attemptId: attempt.id,
            contextPlanId: context.planId,
            plannerRunId: context.plannerRunId,
            evidenceRef: evidence.evidenceRef,
            spans
          })
      }
    }
  }
  const original = actual(
    await page.evaluate((request) => window.jiwei.knowledgeHealth.loadRepresentation(request), {
      ref: input.root,
      revisionId: input.revisionId,
      view: 'original' as const,
      conversationId: input.identity.conversationId
    })
  )
  let originalRepresentation: RealQualityOriginalObservation
  try {
    if (
      !sameRoot(original.ref, input.root) ||
      original.revisionId !== input.revisionId ||
      original.view !== 'original' ||
      original.identity.kind === 'unavailable' ||
      original.identity.snapshotHash !== input.originalHash ||
      (original.sourceIR && original.sourceIR.snapshotHash !== input.originalHash) ||
      original.reading?.original.state !== 'available' ||
      !original.previewId
    )
      throw new RealQualityEvidenceError('ORIGINAL_REPRESENTATION_MISMATCH', original)
    originalRepresentation = {
      ref: original.ref,
      revisionId: original.revisionId,
      identity: original.identity,
      view: original.view,
      state: original.state,
      reasonCode: original.reasonCode,
      coverage: original.coverage,
      originalFile: { mime: original.reading.original.mime, size: original.reading.original.size },
      previewReleased: true
    }
  } finally {
    if (original.previewId)
      actual(await page.evaluate((previewId) => window.jiwei.knowledgeHealth.releaseSourcePreview({ previewId }), original.previewId))
  }
  const proof: RealQualityChatProof = {
    identity: input.identity,
    manifestId: input.manifestId,
    revisionId: input.revisionId,
    originalHash: input.originalHash,
    message,
    answerHash: createHash('sha256').update(message.content, 'utf8').digest('hex'),
    answerEvidence,
    run,
    runPages,
    coverage: answerEvidence.coverage,
    focusCoverage: answerEvidence.coverage.filter((entry) => sameRoot(entry.ref, input.root)),
    unread: answerEvidence.coverage.filter((entry) => entry.state === 'unread'),
    supportState: answerEvidence.supportState,
    attempts: { answer: answerEvidence.attempts, run: run.attempts },
    lexicalBinding: run.lexicalBinding,
    vectorBinding: run.vectorBinding,
    originalRepresentation,
    boundFocusEvidence,
    physicalIndexIndependentlyVerified: false
  }
  if (input.requireBoundEvidence && !boundFocusEvidence.length) throw new RealQualityEvidenceError('BOUND_FOCUS_EVIDENCE_REQUIRED', proof)
  return proof
}
