import { expect, it } from 'vitest'
import { healthInputs } from '../knowledgeHealthSchemas'
import { v7 as uuidv7 } from 'uuid'
import type { z } from 'zod'

const schemas = healthInputs as Record<string, z.ZodType>
const selection = () => ({
  vaultId: 'vault',
  messageId: 'answer',
  feedbackId: uuidv7(),
  evalRunId: uuidv7(),
  caseId: uuidv7(),
  verificationRunId: uuidv7()
})

it('accepts proof identities but never caller scores, pass flags or an alternative original question', () => {
  const input = selection()
  expect(schemas.readIssueResolution?.safeParse(input)).toMatchObject({ success: true })
  for (const extra of [{ pass: true }, { score: 1 }, { question: 'replacement' }, { originalRunId: uuidv7() }])
    expect(schemas.readIssueResolution.safeParse({ ...input, ...extra }).success).toBe(false)
})

it('requires the separate user original/new-answer comparison and an explanation before preview', () => {
  const input = {
    ...selection(),
    expectedIssueVersion: 0,
    humanReview: {
      originalsCompared: true,
      newAnswerCompared: true,
      note: 'Compared the actual originals and the new ordinary-chat answer.'
    }
  }
  expect(schemas.previewIssueResolution?.safeParse(input)).toMatchObject({ success: true })
  for (const humanReview of [
    undefined,
    { ...input.humanReview, originalsCompared: false },
    { ...input.humanReview, newAnswerCompared: false },
    { ...input.humanReview, note: '  ' }
  ])
    expect(schemas.previewIssueResolution.safeParse({ ...input, humanReview }).success).toBe(false)
})

it('confirms only an opaque preview and idempotency key without accepting replacement proof', () => {
  const input = { vaultId: 'vault', previewToken: uuidv7(), idempotencyKey: uuidv7() }
  expect(schemas.confirmIssueResolution?.safeParse(input)).toMatchObject({ success: true })
  expect(schemas.confirmIssueResolution.safeParse({ ...input, pass: true }).success).toBe(false)
})
