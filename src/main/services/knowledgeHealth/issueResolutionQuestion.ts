import type Database from 'better-sqlite3'
import { payloadHash } from '../../db/derivedPayloads'
import { chatStorage } from '../ai/chatStorage'
import type { ChatTraceRead } from './persistentTraceRead'

type AvailableTrace = Extract<ChatTraceRead, { state: 'available' }>
const hash = (value: unknown) => payloadHash(JSON.stringify(value))
export function assertIndependentOrdinaryChat(db: Database.Database, messageId: string) {
  if (
    db
      .prepare(
        'SELECT 1 FROM eval_execution_attempts WHERE message_id=? UNION ALL SELECT 1 FROM eval_runs WHERE active_message_id=? LIMIT 1'
      )
      .get(messageId, messageId)
  )
    throw new Error('ORIGINAL_QUESTION_OWNER_MISMATCH')
}
export function readIssueResolutionQuestion(trace: AvailableTrace) {
  const input = trace.payload.queryInput
  if (!input || input.text !== trace.query || trace.payload.queryPlan?.originalQueryHash !== payloadHash(trace.query)) return null
  // One frozen previous question cannot stand in for a longer inherited chain.
  if ((trace.payload.queryPlan?.inheritedQueries.length ?? 0) > 1) return null
  return { text: input.text, previous: input.previous?.text ?? null }
}

/** The trace's text alone is insufficient: both ordinary answers retain their
 * actual user message identities and preceding-question relationship. */
export function captureIssueResolutionQuestion(db: Database.Database, trace: AvailableTrace, messageId: string) {
  const expected = readIssueResolutionQuestion(trace)
  if (!expected) throw new Error('ORIGINAL_QUESTION_OWNER_MISMATCH')
  const read = () => {
    assertIndependentOrdinaryChat(db, messageId)
    const message = chatStorage(db).message(messageId)
    if (!message) throw new Error('ORIGINAL_QUESTION_OWNER_MISMATCH')
    const meta = JSON.parse(message.context ?? '{}'),
      input = trace.payload.queryInput!,
      user = typeof meta.userMessageId === 'string' ? chatStorage(db).message(meta.userMessageId) : undefined,
      previous = input.previous ? chatStorage(db).message(input.previous.ref) : undefined
    if (
      !user ||
      user.role !== 'user' ||
      user.conversationId !== message.conversationId ||
      user.content !== expected.text ||
      input.ref !== user.id ||
      (meta.previousUserMessageId ?? null) !== (input.previous?.ref ?? null) ||
      (input.previous &&
        (!previous ||
          previous.role !== 'user' ||
          previous.conversationId !== user.conversationId ||
          previous.content !== expected.previous ||
          previous.createdAt >= user.createdAt))
    )
      throw new Error('ORIGINAL_QUESTION_OWNER_MISMATCH')
    return { message, user, previous }
  }
  const captured = read(),
    identity = hash(captured)
  return {
    identity,
    answerHash: payloadHash(captured.message.content),
    messageIds: [captured.message.id, captured.user.id, ...(captured.previous ? [captured.previous.id] : [])],
    assertCurrent() {
      try {
        if (hash(read()) !== identity) throw new Error('STALE_INPUT')
      } catch {
        throw new Error('STALE_INPUT')
      }
    }
  }
}
