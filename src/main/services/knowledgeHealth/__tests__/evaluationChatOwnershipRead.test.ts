import { expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { hasEvaluationChatOwner } from '../evaluationChatOwnershipRead'

it('distinguishes active and terminal evaluation conversation ownership without reading any answer bytes', () => {
  // Query-projection unit only. The full producer/registered-reader regression
  // is exercised with actual normal-chain queue cells in the integration suite.
  const db = new Database(':memory:')
  try {
    db.exec(`CREATE TABLE messages(id TEXT,conversation_id TEXT); CREATE TABLE eval_runs(active_message_id TEXT); CREATE TABLE eval_execution_attempts(message_id TEXT);
      INSERT INTO messages VALUES('active-answer','active-evaluation'),('terminal-answer','terminal-evaluation'),('user-answer','ordinary');
      INSERT INTO eval_runs VALUES('active-answer'); INSERT INTO eval_execution_attempts VALUES('terminal-answer');`)
    expect(hasEvaluationChatOwner(db, 'active-evaluation')).toBe(true)
    expect(hasEvaluationChatOwner(db, 'terminal-evaluation')).toBe(true)
    expect(hasEvaluationChatOwner(db, 'ordinary')).toBe(false)
    db.prepare('DELETE FROM eval_runs').run()
    expect(hasEvaluationChatOwner(db, 'active-evaluation')).toBe(false)
    db.prepare('INSERT INTO eval_execution_attempts VALUES(?)').run('active-answer')
    expect(hasEvaluationChatOwner(db, 'active-evaluation')).toBe(true)
  } finally {
    db.close()
  }
})
