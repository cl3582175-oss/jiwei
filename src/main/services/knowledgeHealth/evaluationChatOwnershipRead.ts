import type Database from 'better-sqlite3'

/** Normal answer-chain evaluations use the ordinary chat schema. Their actual
 * queue-owned messages still cannot borrow the foreign ordinary-chat reader. */
export function hasEvaluationChatOwner(connection: Database.Database, conversationId: string): boolean {
  return !!connection
    .prepare(
      `SELECT 1 FROM eval_runs r JOIN messages m ON m.id=r.active_message_id WHERE m.conversation_id=?
    UNION ALL SELECT 1 FROM eval_execution_attempts e JOIN messages m ON m.id=e.message_id WHERE m.conversation_id=? LIMIT 1`
    )
    .get(conversationId, conversationId)
}
