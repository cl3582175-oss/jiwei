import { afterEach, beforeEach, expect, it } from 'vitest'
import type Database from 'better-sqlite3'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openKnowledgeConnection, assertKnowledgeConnection } from '../../../db/knowledgeConnection'
import { readRegisteredAsyncSnapshot } from '../registeredReadSnapshot'

let directory: string, writer: Database.Database, reader: Database.Database
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'jiwei-async-read-snapshot-'))
  writer = openKnowledgeConnection(join(directory, 'jiwei.db'))
  writer.pragma('journal_mode=WAL')
  writer.exec(
    'CREATE TABLE access_policy_revision(singleton INTEGER PRIMARY KEY, epoch INTEGER); INSERT INTO access_policy_revision VALUES(1,0)'
  )
  reader = openKnowledgeConnection(join(directory, 'jiwei.db'), { readonly: true })
  reader.pragma('query_only=ON')
})
afterEach(() => {
  reader.close()
  writer.close()
  rmSync(directory, { recursive: true, force: true })
})
const namespace = () => {
  expect(assertKnowledgeConnection(reader)).toBe(assertKnowledgeConnection(writer))
}
it('keeps the actual read-only SQLite snapshot open across an asynchronous original check', async () => {
  const result = await readRegisteredAsyncSnapshot(reader, namespace, async () => {
    expect(reader.inTransaction).toBe(true)
    await Promise.resolve()
    expect(reader.inTransaction).toBe(true)
    return reader.prepare('SELECT epoch FROM access_policy_revision').get()
  })
  expect(result.value).toEqual({ epoch: 0 })
  expect(reader.inTransaction).toBe(false)
  expect(reader.prepare('SELECT total_changes() n').get()).toEqual({ n: 0 })
})
it('rejects a real WAL policy change during the await without returning stale data', async () => {
  await expect(
    readRegisteredAsyncSnapshot(reader, namespace, async () => {
      await Promise.resolve()
      writer.prepare('UPDATE access_policy_revision SET epoch=epoch+1').run()
      expect(reader.prepare('SELECT epoch FROM access_policy_revision').get()).toEqual({ epoch: 0 })
      return 'MUST_NOT_RETURN'
    })
  ).rejects.toThrow('STALE_INPUT')
  expect(reader.inTransaction).toBe(false)
  expect(reader.prepare('SELECT epoch FROM access_policy_revision').get()).toEqual({ epoch: 1 })
})
it('releases a failed asynchronous snapshot so the same read owner can retry', async () => {
  await expect(
    readRegisteredAsyncSnapshot(reader, namespace, async () => {
      await Promise.resolve()
      throw new Error('ORIGINAL_OWNER_ENDED')
    })
  ).rejects.toThrow('ORIGINAL_OWNER_ENDED')
  expect(reader.inTransaction).toBe(false)
  expect((await readRegisteredAsyncSnapshot(reader, namespace, async () => 'fresh')).value).toBe('fresh')
})
