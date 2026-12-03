import { expect, it } from 'vitest'
import { Q0_CATEGORIES, type Q0Question } from './ragQ0'
import { collectQ0Answers, assertCompleteQ0Answers, type Q0AnswerCollectionRow } from './ragQ0AnswerPhase'
import type { askInApp } from './ragChat'

const questions: Q0Question[] = Q0_CATEGORIES.flatMap((category) =>
  Array.from({ length: 5 }, (_, i) => ({
    id: `${category}-${i}`,
    category,
    q: `Question ${category}-${i}`,
    scopeSourceIds: ['original'],
    ...(category === 'followup' ? { prev: `Prior ${i}` } : {}),
    goldAtoms: [{ id: `${category}-${i}-atom`, sourceIds: ['original'], quote: 'Fact', requiredFragments: ['Fact'], locators: [] }]
  }))
)
function answer(id: number, conversationId = `conversation-${id}`): Awaited<ReturnType<typeof askInApp>> {
  return {
    conversationId,
    message: {
      id: `message-${id}`,
      conversationId,
      role: 'assistant',
      content: 'Actual result boundary',
      reasoning: null,
      citations: [],
      providerId: 'provider',
      model: 'deepseek-flash',
      effort: 'off',
      usage: null,
      status: 'done',
      error: null,
      skill: null,
      steps: [],
      createdAt: 1
    }
  }
}
it('collects all 35 answers and the five real preceding turns without any scoring or repeated generation', async () => {
  const rows: Q0AnswerCollectionRow[] = [],
    calls: { text: string; conversationId: string | null }[] = []
  let checks = 0
  await collectQ0Answers({
    questions,
    rows,
    verifyIndex: async () => {
      checks++
    },
    observe() {},
    send: async (text, scope, conversationId, sent) => {
      expect(scope).toEqual(['original'])
      calls.push({ text, conversationId })
      const result = answer(calls.length, conversationId ?? undefined)
      sent({ conversationId: result.conversationId, messageId: result.message.id })
      return result
    }
  })
  expect(calls).toHaveLength(40)
  expect(checks).toBe(80)
  expect(rows).toHaveLength(35)
  for (const row of rows) expect(row).toMatchObject({ score: null, error: null, judge_not_run: true, judgeState: 'not_run' })
  for (let i = 0; i < 5; i++) {
    const at = 30 + i * 2
    expect(calls[at].text).toBe(`Prior ${i}`)
    expect(calls[at + 1]).toEqual({ text: `Question followup-${i}`, conversationId: `conversation-${at + 1}` })
  }
  expect(() => assertCompleteQ0Answers(questions, rows)).not.toThrow()
})
it('keeps a failed generation and the original 35 denominator instead of retrying or claiming completion', async () => {
  const rows: Q0AnswerCollectionRow[] = []
  let sends = 0
  await collectQ0Answers({
    questions,
    rows,
    verifyIndex: async () => {},
    observe() {},
    send: async () => {
      const result = answer(++sends)
      if (sends === 1) {
        result.message.status = 'error'
        result.message.error = 'GENERATION_FAILED'
      }
      return result
    }
  })
  expect(rows).toHaveLength(35)
  expect(rows[0].error).toBe('GENERATION_FAILED')
  expect(sends).toBe(40)
  expect(() => assertCompleteQ0Answers(questions, rows)).toThrow('Q0_ANSWER_PHASE_INCOMPLETE')
})
it('does not generate another turn after an unsettled actual owner and preserves its pending identity', async () => {
  const rows: Q0AnswerCollectionRow[] = []
  let sends = 0
  await expect(
    collectQ0Answers({
      questions,
      rows,
      verifyIndex: async () => {},
      observe() {},
      send: async (_text, _scope, _conversationId, sent) => {
        sends++
        sent({ conversationId: 'pending-conversation', messageId: 'pending-message' })
        throw Object.assign(new Error('unsettled'), { name: 'UnsettledAnswerError' })
      }
    })
  ).rejects.toThrow('unsettled')
  expect(sends).toBe(1)
  expect(rows[0].pendingAnswer).toEqual({ conversationId: 'pending-conversation', messageId: 'pending-message' })
})
it('refuses an old collection as generation input instead of silently reusing or overwriting it', async () => {
  const rows = [{ id: 'old' }] as Q0AnswerCollectionRow[]
  let sends = 0
  await expect(
    collectQ0Answers({ questions, rows, verifyIndex: async () => {}, observe() {}, send: async () => answer(++sends) })
  ).rejects.toThrow('Q0_FRESH_ANSWER_COLLECTION_REQUIRED')
  expect(sends).toBe(0)
})
it.each(['pending id', 'packet conversation', 'primary collision', 'previous collision'] as const)(
  'does not certify a mismatched preceding answer identity (%s)',
  async (mutation) => {
    const rows: Q0AnswerCollectionRow[] = []
    let sequence = 0
    await collectQ0Answers({
      questions,
      rows,
      verifyIndex: async () => {},
      observe() {},
      send: async (_text, _scope, conversationId, sent) => {
        const result = answer(++sequence, conversationId ?? undefined)
        sent({ conversationId: result.conversationId, messageId: result.message.id })
        return result
      }
    })
    const prior = rows[30]
    if (mutation === 'pending id') prior.pendingPreviousAnswer!.messageId = 'different'
    else if (mutation === 'packet conversation') prior.previousResponse!.message.conversationId = 'different'
    else {
      const collision = mutation === 'primary collision' ? rows[0].response!.message.id : rows[31].previousResponse!.message.id
      prior.previousResponse!.message.id = collision
      prior.pendingPreviousAnswer!.messageId = collision
    }
    expect(() => assertCompleteQ0Answers(questions, rows)).toThrow('Q0_ANSWER_PHASE_INCOMPLETE')
  }
)
