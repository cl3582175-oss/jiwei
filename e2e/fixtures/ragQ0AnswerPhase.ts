import type { askInApp, PendingAnswer } from './ragChat'
import { Q0_CATEGORIES, type Q0Question, type Q0AnswerScore } from './ragQ0'

type Answer = Awaited<ReturnType<typeof askInApp>>
export type Q0AnswerCollectionRow = Q0AnswerScore &
  Record<string, unknown> & {
    judge_not_run: true
    judgeState: 'not_run'
    response?: Answer
    previousResponse?: Answer
    pendingAnswer?: PendingAnswer
    pendingPreviousAnswer?: PendingAnswer
  }
interface CollectionInput {
  questions: Q0Question[]
  rows: Q0AnswerCollectionRow[]
  send(text: string, scopeSourceIds: string[], conversationId: string | null, onSent: (identity: PendingAnswer) => void): Promise<Answer>
  verifyIndex(): Promise<void>
  observe(): void
}
function fixedQuestions(questions: Q0Question[]) {
  if (
    questions.length !== 35 ||
    new Set(questions.map((question) => question.id)).size !== 35 ||
    Q0_CATEGORIES.some((category) => questions.filter((question) => question.category === category).length !== 5)
  )
    throw new Error('Q0_FROZEN_DENOMINATOR_CHANGED')
}
/** Generation only. The caller supplies the real product chat entry point;
 * this phase has no judge, reference-corpus, grading or answer-retry API. */
export async function collectQ0Answers(input: CollectionInput): Promise<void> {
  fixedQuestions(input.questions)
  if (input.rows.length) throw new Error('Q0_FRESH_ANSWER_COLLECTION_REQUIRED')
  for (const question of input.questions) {
    const row: Q0AnswerCollectionRow = { id: question.id, score: null, error: null, judge_not_run: true, judgeState: 'not_run' }
    input.rows.push(row)
    let integrityFailed = false
    const send = async (text: string, conversationId: string | null, preceding: boolean) => {
      const verify = async () => {
        try {
          await input.verifyIndex()
        } catch (error) {
          integrityFailed = true
          throw error
        }
      }
      await verify()
      const response = await input.send(text, question.scopeSourceIds, conversationId, (identity) => {
        if (preceding) row.pendingPreviousAnswer = identity
        else row.pendingAnswer = identity
        input.observe()
      })
      await verify()
      return response
    }
    try {
      let conversationId: string | null = null
      if (question.prev) {
        row.previousResponse = await send(question.prev, null, true)
        if (row.previousResponse.message.status !== 'done')
          throw new Error(row.previousResponse.message.error ?? 'Q0_PREVIOUS_ANSWER_INCOMPLETE')
        conversationId = row.previousResponse.conversationId
      }
      row.response = await send(question.q, conversationId, false)
      if (row.response.message.status !== 'done') throw new Error(row.response.message.error ?? 'Q0_ANSWER_INCOMPLETE')
    } catch (error) {
      row.error = error instanceof Error ? error.message : 'Q0_ANSWER_FAILED'
      input.observe()
      if (integrityFailed || (error instanceof Error && (error.name === 'UnsettledAnswerError' || error.message === 'Q0_ANSWER_UNSETTLED')))
        throw error
    }
    input.observe()
  }
}
/** Completion attests generation collection only, never quality or permission. */
export function assertCompleteQ0Answers(questions: Q0Question[], rows: Q0AnswerCollectionRow[]): void {
  fixedQuestions(questions)
  if (
    rows.length !== 35 ||
    new Set(rows.map((row) => row.id)).size !== 35 ||
    questions.some((question) => !rows.some((row) => row.id === question.id)) ||
    questions.some((question) => {
      const row = rows.find((row) => row.id === question.id)
      return (
        !!question.prev &&
        (!row?.previousResponse ||
          row.previousResponse.message.status !== 'done' ||
          row.previousResponse.message.conversationId !== row.previousResponse.conversationId ||
          row.pendingPreviousAnswer?.messageId !== row.previousResponse.message.id ||
          row.pendingPreviousAnswer?.conversationId !== row.previousResponse.conversationId ||
          row.previousResponse.conversationId !== row.response?.conversationId)
      )
    }) ||
    rows.some(
      (row) =>
        row.error ||
        row.score !== null ||
        !row.judge_not_run ||
        row.judgeState !== 'not_run' ||
        !row.response ||
        row.response.message.status !== 'done' ||
        row.response.conversationId !== row.response.message.conversationId ||
        row.pendingAnswer?.messageId !== row.response.message.id ||
        row.pendingAnswer?.conversationId !== row.response.conversationId
    ) ||
    new Set(rows.flatMap((row) => [row.response?.message.id, ...(row.previousResponse ? [row.previousResponse.message.id] : [])])).size !==
      40
  )
    throw new Error('Q0_ANSWER_PHASE_INCOMPLETE')
}
