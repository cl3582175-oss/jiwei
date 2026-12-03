import { afterEach, beforeEach, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { assertIndependentOrdinaryChat } from '../issueResolutionQuestion'

let db: Database.Database
// A synchronous query-boundary unit test, not an evaluation, gate, model call,
// migration/queue integration, or a full issue-closure qualification fixture.
beforeEach(() => {
  db = new Database(':memory:')
  db.exec('CREATE TABLE eval_execution_attempts(message_id TEXT); CREATE TABLE eval_runs(active_message_id TEXT)')
})
afterEach(() => db.close())
it('accepts a message outside evaluation ownership and rejects both active and terminal evaluation messages', () => {
  expect(() => assertIndependentOrdinaryChat(db, 'ordinary')).not.toThrow()
  db.prepare('INSERT INTO eval_runs VALUES(?)').run('active-evaluation')
  db.prepare('INSERT INTO eval_execution_attempts VALUES(?)').run('finished-evaluation')
  expect(() => assertIndependentOrdinaryChat(db, 'active-evaluation')).toThrow('ORIGINAL_QUESTION_OWNER_MISMATCH')
  expect(() => assertIndependentOrdinaryChat(db, 'finished-evaluation')).toThrow('ORIGINAL_QUESTION_OWNER_MISMATCH')
  expect(() => assertIndependentOrdinaryChat(db, 'ordinary')).not.toThrow()
})
