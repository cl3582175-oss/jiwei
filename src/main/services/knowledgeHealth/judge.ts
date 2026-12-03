import { z } from 'zod'
import type { EvaluationModelBinding, SourceRef } from '@shared/ragCore'
import type { EvaluationDefinition } from './evaluation'
import { payloadHash } from '../../db/derivedPayloads'
import { createModelRequest } from '../ai/request'
import { withRun } from '../agent/context'
import { freeze } from '../ai/representationEncoding'
import { readModelPhysicalSend, type ModelPhysicalSend } from '../ai/evidenceCapture'
import { chatStorage } from '../ai/chatStorage'
import { createEvaluationJudgeAccess } from './access'
import { assertEvaluationScoringLease, type EvaluationScoringLease, type EvaluationScoringVerdict } from './evaluationScoring'
import { createEvaluationScoringJudgeSlot, readEvaluationJudgeSlotSend, type EvaluationJudgeSlot } from './evaluationJudgeGrant'
import { readIndependentJudgeReferences } from './judgeReferences'
import {
  prepareIndependentJudgeInput,
  prepareIndependentJudgeInputWithReading,
  INDEPENDENT_JUDGE_PROTOCOL,
  INDEPENDENT_JUDGE_METRIC,
  resolveIndependentJudge,
  isIndependentJudgeMetric,
  INDEPENDENT_JUDGE_PROMPT_HASH,
  INDEPENDENT_JUDGE_PARSER_HASH
} from './judgeInput'

export { INDEPENDENT_JUDGE_METRIC, INDEPENDENT_JUDGE_PROMPT_HASH, INDEPENDENT_JUDGE_PARSER_HASH } from './judgeInput'
const citationSchema = z.object({
  n: z.number().int().positive(),
  parentType: z.enum(['source', 'note']),
  parentId: z.string().min(1),
  title: z.string(),
  snippet: z.string(),
  locator: z.string().nullable().optional()
})
const terminals = new WeakMap<
  object,
  {
    lease: EvaluationScoringLease
    scoringAttemptId: string
    answerHash: string | null
    verdict: EvaluationScoringVerdict
    rawJudgment: unknown
    guard(): void
    slot?: EvaluationJudgeSlot
    send?: ModelPhysicalSend
  }
>()
const started = new WeakSet<EvaluationScoringLease>()
const unscored = (reasonCode: string): EvaluationScoringVerdict => ({
  status: 'unscored',
  rawScore: null,
  effectiveScore: null,
  caseVerdict: 'unscored',
  reasonCode
})
function issue(
  lease: EvaluationScoringLease,
  verdict: EvaluationScoringVerdict,
  rawJudgment: unknown,
  guard: () => void = () => {},
  slot?: EvaluationJudgeSlot,
  send?: ModelPhysicalSend
) {
  const input = assertEvaluationScoringLease(lease)
  guard()
  const token = Object.freeze(
    Object.defineProperty(Object.create(null), 'toJSON', {
      value() {
        throw new Error('EVALUATION_JUDGE_TERMINAL_NOT_SERIALIZABLE')
      }
    })
  )
  terminals.set(token, {
    lease,
    scoringAttemptId: input.scoringAttemptId,
    answerHash: input.answerHash,
    verdict: freeze(verdict),
    rawJudgment: freeze(rawJudgment),
    guard,
    ...(slot ? { slot } : {}),
    ...(send ? { send } : {})
  })
  return token
}
function assertCompletedSend(send: ModelPhysicalSend) {
  const response = readModelPhysicalSend(send)
  if (
    response.state !== 'responded' ||
    !response.bodyComplete ||
    response.httpStatus === null ||
    response.httpStatus < 200 ||
    response.httpStatus >= 300
  )
    throw new Error('EVALUATION_JUDGE_TERMINAL_UNVERIFIED')
}
function target(binding: EvaluationModelBinding) {
  return { providerId: binding.target.providerId, model: binding.target.model, effort: binding.target.effort ?? 'off' }
}
/** Only a real durable scoring claim can invoke the production isolated judge.
 * There is one physical request, no tools, conversation, memory or HTTP retry.
 * The explicit preview/confirmation already bound its own target and budget. */
export async function evaluateModelAnswer(lease: EvaluationScoringLease): Promise<object> {
  const input = assertEvaluationScoringLease(lease)
  if (started.has(lease)) throw new Error('EVALUATION_JUDGE_SCORING_CONSUMED')
  const judge = resolveIndependentJudge(input.judgePromptHash, input.judgeParserHash)
  if (
    input.judgeType !== 'model' ||
    !input.judgeBinding ||
    !input.modelBinding ||
    !isIndependentJudgeMetric(input.metricVersion) ||
    !judge ||
    input.dimension !== 'answer_quality' ||
    input.unit !== 'ratio'
  )
    throw new Error('EVALUATION_JUDGE_PROTOCOL_UNCONFIGURED')
  started.add(lease)
  const identity = {
    protocol: judge.protocol ?? INDEPENDENT_JUDGE_PROTOCOL,
    metricVersion: input.metricVersion,
    planId: input.planId,
    planHash: input.planHash,
    datasetHash: input.datasetHash,
    caseHash: input.caseHash,
    scoringAttemptId: input.scoringAttemptId,
    answerHash: input.answerHash,
    promptHash: input.judgePromptHash,
    parserHash: input.judgeParserHash,
    judgeBindingId: input.modelBinding.id
  }
  if (input.answer === null || input.answerHash === null || !input.messageId || !input.conversationId || !input.goldAtoms.length)
    return issue(lease, unscored('EVALUATION_JUDGE_INPUT_UNAVAILABLE'), { ...identity, stage: 'input_unavailable' })
  const message = chatStorage(input.connection).message(input.messageId)
  if (!message || message.content !== input.answer || payloadHash(message.content) !== input.answerHash)
    throw new Error('EVALUATION_ANSWER_CHANGED')
  let references: Awaited<ReturnType<typeof readIndependentJudgeReferences>>, prepared: ReturnType<typeof prepareIndependentJudgeInput>
  let citationRecords: unknown
  try {
    citationRecords = JSON.parse(message.citations ?? '[]')
    const citations = z.array(citationSchema).max(10000).parse(citationRecords)
    if (new Set(citations.map((citation) => citation.n)).size !== citations.length)
      throw new Error('EVALUATION_JUDGE_CITATION_IDENTITY_CHANGED')
    references = await readIndependentJudgeReferences(
      { connection: input.connection, vaultId: input.vaultId },
      input.goldAtoms,
      citations,
      input.signal,
      judge.docxReferenceLayout
    )
    const preparedInput = prepareIndependentJudgeInput({
      caseId: input.caseId,
      question: input.question,
      previousQuestion: input.previousQuestion,
      answer: input.answer,
      expectedAnswer: input.expectedAnswer,
      rubric: input.rubric,
      gold: references.gold,
      citations,
      references: references.references,
      bindings: references.bindings
    })
    prepared = freeze(
      judge.includeAnswerReading
        ? prepareIndependentJudgeInputWithReading(preparedInput, message.context, judge.includeSourceViews)
        : preparedInput
    )
  } catch {
    assertEvaluationScoringLease(lease)
    return issue(lease, unscored('EVALUATION_JUDGE_INDEPENDENT_REFERENCE_UNAVAILABLE'), {
      ...identity,
      stage: 'independent_reference_unavailable'
    })
  }
  const guard = () => {
    assertEvaluationScoringLease(lease)
    references.assertCurrent()
  }
  const request = judge.prepareRequest?.(prepared, citationRecords) ?? prepared
  let slot: EvaluationJudgeSlot, model: ReturnType<typeof createModelRequest>
  try {
    guard()
    const options = {
      ...target(input.modelBinding),
      system: judge.system,
      prompt: request.user,
      responseFormat: judge.responseFormat,
      signal: input.signal,
      guard,
      purpose: 'knowledge-evaluation-judge',
      sensitive: true,
      maxPhysicalSends: 1,
      persistLearnedLimits: false,
      contextProfileBinding: { modelProfileId: input.modelBinding.id, profile: input.modelBinding.profile }
    }
    const plan = createModelRequest(options).preview()
    slot = createEvaluationScoringJudgeSlot(lease, { system: judge.system, prompt: request.user, plan, guard })
    const access = createEvaluationJudgeAccess(input.connection, input.vaultId, slot)
    for (const rootRef of references.roots as SourceRef[]) {
      const grant = access.authorize({
        rootRef,
        conversationId: input.conversationId,
        purpose: 'evaluation_judge',
        sink: { type: 'cloud', providerId: input.modelBinding.target.providerId, endpointIdentity: input.modelBinding.endpointIdentity }
      })
      if (grant.decision !== 'allowed') throw new Error('EVALUATION_JUDGE_RESTRICTED')
    }
    model = createModelRequest({ ...options, evaluationJudgeSlot: slot })
  } catch {
    guard()
    return issue(
      lease,
      unscored('EVALUATION_JUDGE_PREFLIGHT_UNVERIFIED'),
      { ...identity, inputHash: request.inputHash, stage: 'preflight_unverified' },
      guard
    )
  }
  let result: Awaited<ReturnType<typeof model.generate>>
  try {
    result = await withRun({ id: input.scoringAttemptId, purpose: 'knowledge-evaluation-judge', caller: 'job' }, () =>
      model.generate('text')
    )
    guard()
  } catch {
    guard()
    return issue(
      lease,
      unscored('EVALUATION_JUDGE_REQUEST_INCOMPLETE'),
      { ...identity, inputHash: request.inputHash, stage: 'request_incomplete', transportAttempts: model.state.transportAttempts },
      guard
    )
  }
  const raw = {
    ...identity,
    inputHash: request.inputHash,
    ...('answerReading' in prepared.data ? { answerReading: prepared.data.answerReading } : {}),
    referenceHashes: references.references.map(({ id, sourceId, referenceSha256, coverage }) => ({
      id,
      sourceId,
      referenceSha256,
      coverage
    })),
    text: result.text,
    finishReason: result.finishReason,
    transportAttempts: model.state.transportAttempts
  }
  if (result.toolCalls.length || result.finishReason !== 'stop')
    return issue(lease, unscored('EVALUATION_JUDGE_COMPLETION_UNVERIFIED'), raw, guard)
  const send = readEvaluationJudgeSlotSend(slot)
  if (
    !send ||
    model.state.transportAttempts.length !== 1 ||
    model.state.transportAttempts[0].id !== send.id ||
    model.state.transportAttempts[0].sendStatus !== 'accepted'
  )
    return issue(lease, unscored('EVALUATION_JUDGE_SEND_UNVERIFIED'), raw, guard)
  assertCompletedSend(send)
  const assessed = judge.assess(result.text, prepared)
  const citationMark = assessed.assessment?.citations ?? null,
    missingRecord = prepared.data.citationBindings.some(
      (binding) => binding.state === 'unavailable' && binding.reasonCode === 'CITATION_RECORD_MISSING'
    ),
    citationsMapped = prepared.data.citationBindings.every((binding) => binding.state === 'mapped'),
    citationCheck =
      assessed.verdict.status === 'complete' && citationMark !== null && (missingRecord || citationsMapped)
        ? { citationsHash: payloadHash(message.citations ?? '[]'), passed: !missingRecord && citationMark === 2 }
        : null
  return issue(
    lease,
    assessed.verdict,
    { ...raw, assessment: assessed.assessment, criteria: assessed.criteria, citationCheck },
    guard,
    slot,
    send
  )
}
/** Read only our actual terminal, bound to the same live claim and immutable
 * answer. Copied, serialized, stale and caller-constructed judgments fail. */
export function readEvaluationJudgeScoringTerminal(
  token: object,
  lease: EvaluationScoringLease
): { verdict: EvaluationScoringVerdict; rawJudgment: unknown } {
  const state = terminals.get(token),
    input = assertEvaluationScoringLease(lease)
  if (!state || state.lease !== lease || state.scoringAttemptId !== input.scoringAttemptId || state.answerHash !== input.answerHash)
    throw new Error('EVALUATION_JUDGE_TERMINAL_UNOWNED')
  state.guard()
  if (state.verdict.status === 'complete') {
    if (!state.slot || !state.send || readEvaluationJudgeSlotSend(state.slot) !== state.send)
      throw new Error('EVALUATION_JUDGE_TERMINAL_UNVERIFIED')
    assertCompletedSend(state.send)
  }
  return Object.freeze({ verdict: state.verdict, rawJudgment: state.rawJudgment })
}

/** Main configuration factory. Neither the factory nor a registered definition
 * authorizes cloud use; only an actual confirmed plan plus scoring claim does. */
export function modelAnswerEvaluationDefinition(
  options: Pick<EvaluationDefinition, 'judgeTarget' | 'generationBudget' | 'perCellBudget'> & {
    resultKind?: 'normal_chain_answer' | 'fixed_evidence_answer'
  },
  identity: Pick<EvaluationDefinition, 'judgePromptHash' | 'judgeParserHash'> = {
    judgePromptHash: INDEPENDENT_JUDGE_PROMPT_HASH,
    judgeParserHash: INDEPENDENT_JUDGE_PARSER_HASH
  }
): EvaluationDefinition {
  if (!options.judgeTarget || !options.generationBudget) throw new Error('EVALUATION_JUDGE_UNCONFIGURED')
  return {
    ...options,
    evaluationMode: 'answer',
    resultKind: options.resultKind ?? 'normal_chain_answer',
    metricVersion: INDEPENDENT_JUDGE_METRIC,
    ...identity,
    dimension: 'answer_quality',
    unit: 'ratio',
    judgeType: 'model',
    evaluate: (input: unknown) => evaluateModelAnswer(input as EvaluationScoringLease)
  }
}
