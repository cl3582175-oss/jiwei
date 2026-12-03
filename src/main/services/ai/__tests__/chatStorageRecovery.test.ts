import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

vi.mock('../../../db', () => ({
  getSqlite() {
    throw new Error('EXPLICIT_CONNECTION_REQUIRED')
  }
}))
import { openKnowledgeConnection } from '../../../db/knowledgeConnection'
import { registerPayloadFunctions } from '../../../db/derivedPayloads'
import { ChatStorage } from '../chatStorage'

let directory: string, connection: Database.Database, storage: ChatStorage
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'rag-chat-recovery-'))
  connection = openKnowledgeConnection(join(directory, 'jiwei.db'))
  storage = new ChatStorage(connection)
  connection.loadExtension(getLoadablePath())
  registerPayloadFunctions(connection)
  migrate(drizzle(connection), { migrationsFolder: 'resources/migrations' })
  connection.prepare("INSERT INTO conversations(id,incognito,created_at,updated_at) VALUES('chat',0,1,1)").run()
})
afterEach(() => {
  storage.close()
  connection.close()
  rmSync(directory, { recursive: true, force: true })
})
const persisted = (id: string) => connection.prepare('SELECT * FROM messages WHERE id=?').get(id) as Record<string, unknown>
function message(id: string, status: 'streaming' | 'done' | 'error' | 'stopped', role: 'assistant' | 'user' = 'assistant') {
  storage.insertMessage({
    id,
    conversationId: 'chat',
    role,
    status,
    content: 'Saved partial text ' + id,
    reasoning: 'Saved reasoning',
    steps: '[{"id":"read","status":"running"}]',
    citations: '[]',
    context: '{"userMessageId":"question","modelTransport":{"citationLedger":{"state":"partial"}}}',
    usage: '{"inputTokens":17}',
    createdAt: 2,
    updatedAt: 3
  })
}

it('recovers a persisted interrupted assistant after a real close and reopen without changing its saved content or completed messages', () => {
  message('interrupted', 'streaming')
  for (const status of ['done', 'error', 'stopped'] as const) message(status, status)
  message('question', 'streaming', 'user')
  const before = persisted('interrupted'),
    unchanged = ['done', 'error', 'stopped', 'question'].map(persisted)
  storage.close()
  connection.close()
  connection = openKnowledgeConnection(join(directory, 'jiwei.db'))
  storage = new ChatStorage(connection)
  expect(storage.recoverInterruptedOutputs()).toBe(1)
  const recovered = persisted('interrupted')
  expect(recovered).toEqual({
    ...before,
    status: 'error',
    error: expect.stringContaining('CHAT_GENERATION_INTERRUPTED'),
    updated_at: expect.any(Number)
  })
  expect(recovered.updated_at).toBeGreaterThan(before.updated_at as number)
  expect(['done', 'error', 'stopped', 'question'].map(persisted)).toEqual(unchanged)
  const changes = connection.prepare('SELECT total_changes() n').get()
  expect(storage.recoverInterruptedOutputs()).toBe(0)
  expect(connection.prepare('SELECT total_changes() n').get()).toEqual(changes)
})

it('refuses recovery while a real output owner is live and does not abort or mutate that output', () => {
  message('live', 'streaming')
  const controller = new AbortController(),
    end = storage.beginOutput('live', controller),
    before = persisted('live'),
    changes = connection.prepare('SELECT total_changes() n').get()
  try {
    expect(() => storage.recoverInterruptedOutputs()).toThrow('CHAT_OUTPUTS_ACTIVE')
    expect(controller.signal.aborted).toBe(false)
    expect(storage.outputAlive('live')).toBe(true)
    expect(persisted('live')).toEqual(before)
    expect(connection.prepare('SELECT total_changes() n').get()).toEqual(changes)
  } finally {
    end()
  }
})

it('does not recreate volatile private output on disk or recover a closed storage owner', () => {
  storage.insertConversation({ id: 'private', incognito: true, createdAt: 1, updatedAt: 1 })
  storage.insertMessage({
    id: 'private-answer',
    conversationId: 'private',
    role: 'assistant',
    content: 'PRIVATE_ONLY',
    status: 'streaming',
    createdAt: 2,
    updatedAt: 2
  })
  expect(storage.recoverInterruptedOutputs()).toBe(0)
  expect(storage.message('private-answer')?.content).toBe('PRIVATE_ONLY')
  expect(connection.prepare('SELECT * FROM messages WHERE id=?').get('private-answer')).toBeUndefined()
  storage.close()
  expect(() => storage.recoverInterruptedOutputs()).toThrow('CHAT_LIFETIME_ENDED')
})
