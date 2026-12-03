import { isDeepStrictEqual } from 'node:util'
import type { HealthInput } from '@shared/knowledgeHealthSchemas'
import type { IssueResolutionView, IssueResolutionProof } from '@shared/knowledgeIssueResolution'
import type { SourceRef } from '@shared/ragCore'
import { getSqlite } from '../../db'
import { payloadHash } from '../../db/derivedPayloads'
import type { OpenedRepresentationVault } from '../ai/representationStore'
import { chatStorage } from '../ai/chatStorage'
import { userId } from '../device'
import { createKnowledgeAccess } from './access'
import { assertRegisteredKnowledgeConnection } from './vault'
import { captureManualFeedbackRecord, captureManualFeedbackOwner, readAnswerFeedback } from './feedback'
import { readChatTrace, type ChatTraceRead } from './traces'
import { readFrozenDataset } from './datasets'
import { readEvaluation } from './evaluation'
import { assertEvaluationJobOwner } from './evaluationExecution'
import { readExpectedMatrix } from './evalMatrix'
import { validateGoldEvidenceOriginals } from './goldEvidence'
import { QualityGates, gateProofMatches as issueResolutionGateProofMatches } from './gates'
import { readIssueResolutionQuestion as question, captureIssueResolutionQuestion as captureQuestionOwner } from './issueResolutionQuestion'
import { captureIssueResolutionPublication } from './issueResolutionPublication'

const hash = (value: unknown) => payloadHash(JSON.stringify(value))
const roots = (value: readonly SourceRef[] | null) => (value === null ? null : value.map((ref) => JSON.stringify(ref)).sort())
type Input = HealthInput<'readIssueResolution'>
type AvailableTrace = Extract<ChatTraceRead, { state: 'available' }>
export { issueResolutionGateProofMatches }
export function assertIssueResolutionOwner(opened: OpenedRepresentationVault, actor: string, vaultId: string) {
  if (getSqlite() !== opened.connection || opened.vaultId !== vaultId || opened.connection.readonly) throw new Error('WRONG_VAULT')
  assertRegisteredKnowledgeConnection(opened.connection, vaultId)
  if (userId() !== actor) throw new Error('PERMISSION_CHANGED')
}
function ordinary(trace: ChatTraceRead): trace is AvailableTrace {
  return (
    trace.state === 'available' &&
    trace.retention === 'persistent' &&
    trace.payload.schemaVersion === 'knowledge-chat-trace-v1' &&
    trace.payload.retention.schemaVersion === 'knowledge-trace-retention-v1'
  )
}
function sameScope(left: AvailableTrace, right: AvailableTrace) {
  if (!left.payload.requestedScope || !right.payload.requestedScope) return false
  const { conversationId: _leftContext, ...a } = left.payload.requestedScope
  const { conversationId: _rightContext, ...b } = right.payload.requestedScope
  return (
    isDeepStrictEqual(a, b) &&
    (a.hardScope !== null || (!!left.payload.scopeContextHash && left.payload.scopeContextHash === right.payload.scopeContextHash))
  )
}
export type PreparedIssueResolution = {
  view: IssueResolutionView
  proofHash: string | null
  issueIdentity: string
  assertCurrent(): void
}

/** No request can supply an original question, gold, score or pass flag. Every
 * identity below resolves through its actual current domain owner. */
export async function prepareIssueResolutionProof(
  opened: OpenedRepresentationVault,
  actor: string,
  input: Input
): Promise<PreparedIssueResolution> {
  assertIssueResolutionOwner(opened, actor, input.vaultId)
  const db = opened.connection,
    access = createKnowledgeAccess(db, opened.vaultId),
    epoch = access.policyStamp().epoch
  const assert = () => {
    assertIssueResolutionOwner(opened, actor, input.vaultId)
    if (access.policyStamp().epoch !== epoch) throw new Error('PERMISSION_CHANGED')
  }
  let feedbackCapture: ReturnType<typeof captureManualFeedbackRecord>
  try {
    feedbackCapture = captureManualFeedbackRecord(db, opened.vaultId, input.messageId, input.feedbackId)
  } catch {
    throw new Error('RESTRICTED')
  }
  const report = readAnswerFeedback(db, opened.vaultId, input.messageId).find((row) => row.feedbackId === input.feedbackId)!,
    issue = db
      .prepare(
        "SELECT id,root_type,root_id,identity_key,version,resolution FROM health_issues WHERE id=? AND deleted_at IS NULL AND availability='available'"
      )
      .get(report.issueId) as
      | {
          id: string
          root_type: string
          root_id: string
          identity_key: string
          version: number
          resolution: 'open' | 'candidate' | 'resolved'
        }
      | undefined
  if (
    !issue ||
    issue.root_type !== 'message' ||
    issue.root_id !== input.messageId ||
    issue.identity_key !== `answer-feedback:${input.feedbackId}`
  )
    throw new Error('RESTRICTED')
  const view: IssueResolutionView = {
    state: 'blocked',
    reasonCodes: [],
    issue: { id: issue.id, version: issue.version, resolution: issue.resolution },
    original: null,
    evaluations: [],
    cases: [],
    verifications: [],
    newAnswer: null,
    gold: [],
    proof: null,
    receipt: null
  }
  const checks: (() => void)[] = [assert, feedbackCapture.assertCurrent]
  const assertCurrent = () => checks.forEach((check) => check())
  const blocked = (reason: string): PreparedIssueResolution => {
    assertCurrent()
    return { view: { ...view, reasonCodes: [reason] }, proofHash: null, issueIdentity: issue.identity_key, assertCurrent }
  }
  try {
    const original = report.runRef ? readChatTrace(db, opened.vaultId, report.runRef) : null
    if (!original || !ordinary(original)) return blocked('ORIGINAL_QUESTION_TRACE_UNAVAILABLE')
    const originalQuestion = question(original),
      originalScope = original.payload.requestedScope,
      originalMessage = chatStorage(db).message(input.messageId),
      originalRetention = original.payload.retention
    if (!originalQuestion || !originalScope) return blocked('ORIGINAL_QUESTION_CONTEXT_UNAVAILABLE')
    if (
      originalRetention.schemaVersion !== 'knowledge-trace-retention-v1' ||
      originalRetention.messageId !== input.messageId ||
      !originalMessage
    )
      return blocked('ORIGINAL_QUESTION_OWNER_MISMATCH')
    const originalQuestionOwner = captureQuestionOwner(db, original, input.messageId)
    checks.push(originalQuestionOwner.assertCurrent)
    const originalOwner = await captureManualFeedbackOwner(db, opened.vaultId, input.messageId, report.evidenceRefs)
    checks.push(originalOwner.assertCurrent)
    const traceIdentity = (id: string) => {
      const value = readChatTrace(db, opened.vaultId, id)
      if (!ordinary(value)) throw new Error('STALE_INPUT')
      return hash([value.query, value.payload])
    }
    const originalHash = traceIdentity(report.runRef!)
    checks.push(() => {
      if (traceIdentity(report.runRef!) !== originalHash) throw new Error('STALE_INPUT')
    })
    view.original = {
      runId: report.runRef!,
      messageId: input.messageId,
      conversationId: originalMessage.conversationId,
      question: originalQuestion.text,
      previousQuestion: originalQuestion.previous
    }
    view.evaluations = db
      .prepare(
        `SELECT r.id evalRunId,r.created_at createdAt,p.result_kind resultKind FROM eval_runs r JOIN eval_plans p ON p.id=r.eval_plan_id
    WHERE p.confirmation_actor=? AND p.frozen_at IS NOT NULL ORDER BY r.created_at DESC,r.id LIMIT 50`
      )
      .all(actor) as IssueResolutionView['evaluations']
    if (!input.evalRunId) return blocked('SELECT_FROZEN_ANSWER_EVALUATION')
    const evalRun = db
      .prepare(
        'SELECT r.eval_plan_id,r.job_id,r.status,p.result_kind,p.evaluation_mode FROM eval_runs r JOIN eval_plans p ON p.id=r.eval_plan_id WHERE r.id=?'
      )
      .get(input.evalRunId) as
      | { eval_plan_id: string; job_id: string | null; status: string; result_kind: string | null; evaluation_mode: string | null }
      | undefined
    if (evalRun && (evalRun.result_kind !== 'normal_chain_answer' || evalRun.evaluation_mode !== 'answer'))
      return blocked('FORMAL_ANSWER_EVALUATION_REQUIRED')
    if (!evalRun?.job_id) return blocked('CONFIRMED_EVALUATION_OWNER_UNAVAILABLE')
    const execution = assertEvaluationJobOwner(opened, evalRun.job_id)
    if (execution.actor !== actor || execution.evalRunId !== input.evalRunId || execution.evalPlanId !== evalRun.eval_plan_id)
      throw new Error('RESTRICTED')
    const stored = readExpectedMatrix(db, evalRun.eval_plan_id),
      snapshot = await readEvaluation(opened, { planId: evalRun.eval_plan_id })
    assertCurrent()
    if (snapshot.reasonCode) return blocked(snapshot.reasonCode)
    if (!snapshot.plan || snapshot.plan.resultKind !== 'normal_chain_answer' || snapshot.plan.evaluationMode !== 'answer')
      return blocked('FORMAL_ANSWER_EVALUATION_REQUIRED')
    const plan = snapshot.plan,
      dataset = await readFrozenDataset(opened, { versionId: plan.datasetVersionId })
    checks.push(dataset.assertCurrent)
    if (dataset.versionHash !== plan.datasetHash || plan.caseIds.length !== dataset.caseIds.length)
      return blocked('FROZEN_DATASET_BINDING_CHANGED')
    const matched = dataset.cases.filter(
      (item) =>
        item.availability === 'available' &&
        item.data &&
        item.data.question === originalQuestion.text &&
        (item.data.previousQuestion ?? null) === originalQuestion.previous &&
        isDeepStrictEqual(roots(item.data.scope), roots(originalScope.hardScope))
    )
    view.cases = matched.map((item) => ({ caseId: item.caseId, scenario: item.scenario, format: item.format }))
    if (!input.caseId) return blocked(matched.length ? 'SELECT_ORIGINAL_FROZEN_CASE' : 'ORIGINAL_FROZEN_CASE_NOT_FOUND')
    const selectedCase = matched.find((item) => item.caseId === input.caseId)
    if (!selectedCase?.data) return blocked('ORIGINAL_FROZEN_CASE_MISMATCH')
    if (!selectedCase.data.expectedEvidence.length || selectedCase.data.annotationStatus !== 'human_confirmed')
      return blocked('INDEPENDENT_ORIGINAL_GOLD_REQUIRED')
    const gold = await validateGoldEvidenceOriginals(opened, selectedCase.data.expectedEvidence)
    checks.push(gold.assertCurrent)
    view.gold = selectedCase.data.expectedEvidence
    const metric = snapshot.metrics?.overall,
      outcomes = snapshot.outcomes
    if (
      evalRun.status !== 'complete' ||
      !metric ||
      metric.officialValue === null ||
      metric.frozenN !== snapshot.matrix.cells.length ||
      metric.validN !== metric.frozenN ||
      metric.failedN ||
      metric.unscoredN ||
      metric.invalidatedN ||
      !outcomes ||
      outcomes.length !== metric.frozenN
    )
      return blocked('COMPLETE_FROZEN_REGRESSION_REQUIRED')
    const baseline = plan.configurations.filter((value) => value.role === 'baseline'),
      candidate = plan.configurations.filter((value) => value.role === 'candidate')
    if (
      !baseline.length ||
      !candidate.length ||
      baseline.some((value) => value.manifestId !== originalRetention.manifestId) ||
      candidate.some((value) => value.manifestId !== stored.plan.candidate_manifest_id) ||
      stored.plan.baseline_manifest_id !== originalRetention.manifestId
    )
      return blocked('ORIGINAL_BASELINE_COMPARISON_REQUIRED')
    const candidateIds = new Set(candidate.map((value) => value.id)),
      originalResults = outcomes.filter((value) => value.cell.caseId === input.caseId && candidateIds.has(value.cell.configurationId))
    if (
      originalResults.length !== candidate.length * plan.repetitions ||
      originalResults.some(
        (value) =>
          value.status !== 'complete' ||
          value.resultKind !== 'normal_chain_answer' ||
          value.caseVerdict !== 'pass' ||
          value.judgeType === 'none' ||
          !value.resultId ||
          !value.scoringAttemptId ||
          !value.traceRefs.length
      )
    )
      return blocked('ORIGINAL_ANSWER_SEMANTIC_VERDICT_REQUIRED')
    const gate = await new QualityGates(opened, actor).prepare({
      vaultId: opened.vaultId,
      evalRunId: input.evalRunId,
      candidateManifestId: stored.plan.candidate_manifest_id,
      policyVersion: plan.gatePolicyVersion
    })
    checks.push(gate.assertCurrent)
    if (gate.decision.decision !== 'pass') return blocked('CURRENT_QUALITY_GATE_REQUIRED')
    const published = captureIssueResolutionPublication(db, stored.plan.candidate_manifest_id, input.evalRunId)
    checks.push(published.assertCurrent)
    const active = db.prepare("SELECT manifest_id,sequence FROM active_index WHERE key='retrieval'").get() as
        { manifest_id: string; sequence: number } | undefined,
      publication = published.publication
    if (
      !publication ||
      !active ||
      active.manifest_id !== publication.to_manifest_id ||
      publication.from_manifest_id !== stored.plan.baseline_manifest_id ||
      publication.availability !== 'available' ||
      publication.decision !== 'pass' ||
      !publication.idempotency_key_hash ||
      publication.consumed_at === null ||
      publication.preview_availability !== 'available'
    )
      return blocked('EXPLICIT_CURRENT_PUBLICATION_REQUIRED')
    const recordedGate = JSON.parse(publication.gate_values)
    if (!issueResolutionGateProofMatches(recordedGate, gate)) return blocked('PUBLICATION_GATE_PROOF_CHANGED')
    const ordinaryCandidate = (runId: string) => {
      const trace = readChatTrace(db, opened.vaultId, runId)
      if (
        !ordinary(trace) ||
        trace.payload.retention.manifestId !== active.manifest_id ||
        !isDeepStrictEqual(question(trace), originalQuestion) ||
        !sameScope(original, trace)
      )
        return null
      const retention = trace.payload.retention
      if (
        retention.schemaVersion !== 'knowledge-trace-retention-v1' ||
        retention.createdAt < publication.created_at ||
        retention.messageId === input.messageId
      )
        return null
      const message = chatStorage(db).message(retention.messageId)
      if (
        !message ||
        message.role !== 'assistant' ||
        message.status !== 'done' ||
        !message.content.trim() ||
        JSON.parse(message.context ?? '{}').knowledgeTrace?.runId !== trace.payload.runId
      )
        return null
      if (
        !trace.payload.attempts.some(
          (attempt) =>
            attempt.sendStatus === 'accepted' &&
            attempt.captureState === 'complete' &&
            attempt.httpStatus !== null &&
            attempt.httpStatus >= 200 &&
            attempt.httpStatus < 300
        )
      )
        return null
      try {
        return { trace, message, questionOwner: captureQuestionOwner(db, trace, message.id) }
      } catch {
        return null
      }
    }
    const rows = db
      .prepare(
        "SELECT id,created_at FROM rag_runs WHERE intent='chat' AND manifest_id=? AND created_at>=? ORDER BY created_at DESC,id LIMIT 50"
      )
      .all(active.manifest_id, publication.created_at) as { id: string; created_at: number }[]
    view.verifications = rows.flatMap((row) => {
      const value = ordinaryCandidate(row.id)
      return value
        ? [{ runId: row.id, messageId: value.message.id, conversationId: value.message.conversationId, createdAt: row.created_at }]
        : []
    })
    if (!input.verificationRunId) return blocked('SELECT_PUBLISHED_ORDINARY_CHAT_VERIFICATION')
    const verified = ordinaryCandidate(input.verificationRunId)
    if (!verified) return blocked('PUBLISHED_ORDINARY_CHAT_VERIFICATION_REQUIRED')
    const answerOwner = await captureManualFeedbackOwner(db, opened.vaultId, verified.message.id, [])
    checks.push(answerOwner.assertCurrent, verified.questionOwner.assertCurrent)
    view.newAnswer = { messageId: verified.message.id, conversationId: verified.message.conversationId, text: verified.message.content }
    const verificationHash = traceIdentity(input.verificationRunId),
      activeHash = hash(active),
      publicationHash = hash(publication),
      outcomesHash = hash(outcomes)
    checks.push(() => {
      if (
        traceIdentity(input.verificationRunId!) !== verificationHash ||
        hash(db.prepare("SELECT manifest_id,sequence FROM active_index WHERE key='retrieval'").get()) !== activeHash
      )
        throw new Error('STALE_INPUT')
      if (
        hash(db.prepare('SELECT id,version,resolution,identity_key FROM health_issues WHERE id=? AND deleted_at IS NULL').get(issue.id)) !==
        hash({ id: issue.id, version: issue.version, resolution: issue.resolution, identity_key: issue.identity_key })
      )
        throw new Error('DRAFT_CONFLICT')
    })
    const proof: IssueResolutionProof = {
      issueId: issue.id,
      originalRunId: report.runRef!,
      originalMessageId: input.messageId,
      originalAnswerHash: originalQuestionOwner.answerHash,
      evalRunId: input.evalRunId,
      evalPlanId: plan.id,
      caseId: input.caseId,
      datasetVersionId: dataset.versionId,
      resultIds: originalResults.map((value) => value.resultId!).sort(),
      frozenN: metric.frozenN,
      candidateManifestId: active.manifest_id,
      publicationId: publication.id,
      activeSequence: active.sequence,
      verificationRunId: input.verificationRunId,
      verificationMessageId: verified.message.id,
      verificationAnswerHash: verified.questionOwner.answerHash,
      originals: gold.bindings.map((binding) => ({ root: binding.rootRef, originalHash: binding.originalHash }))
    }
    view.state = 'ready'
    view.proof = proof
    assertCurrent()
    return {
      view,
      issueIdentity: issue.identity_key,
      proofHash: hash({
        actor,
        epoch,
        proof,
        originalHash,
        verificationHash,
        publicationHash,
        outcomesHash,
        planHash: plan.planHash,
        matrixHash: snapshot.matrix.matrixHash,
        gateDigest: gate.digest,
        originalOwner: originalOwner.identity,
        answerOwner: answerOwner.identity
      }),
      assertCurrent
    }
  } catch (cause) {
    const code = cause instanceof Error ? cause.message : ''
    if (
      code === 'WRONG_VAULT' ||
      code === 'RESTRICTED' ||
      code === 'PERMISSION_CHANGED' ||
      code === 'DRAFT_CONFLICT' ||
      code === 'RESOURCE_LIMIT'
    )
      throw cause
    if (/^(?:EVALUATION|GOLD|ORIGINAL|SOURCE|GATE|MANIFEST)_[A-Z_]{1,100}$/.test(code)) return blocked(code)
    if (cause instanceof SyntaxError || (cause instanceof Error && cause.name === 'ZodError'))
      return blocked('ISSUE_RESOLUTION_METADATA_UNAVAILABLE')
    throw cause
  }
}
