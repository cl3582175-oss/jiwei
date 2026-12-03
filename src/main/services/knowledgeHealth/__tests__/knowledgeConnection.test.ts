import { afterEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { mkdtempSync, renameSync, rmSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
const seam = vi.hoisted(() => ({ onStat: null as (() => void) | null }))
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>()
  return {
    ...actual,
    statSync: (...args: Parameters<typeof actual.statSync>) => {
      seam.onStat?.()
      return actual.statSync(...args)
    }
  }
})
import { openKnowledgeConnection, assertKnowledgeConnection } from '../../../db/knowledgeConnection'
const roots: string[] = []
afterEach(() => {
  seam.onStat = null
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'knowledge-open-'))
  roots.push(dir)
  const path = join(dir, 'jiwei.db')
  const original = new Database(path)
  original.exec("CREATE TABLE marker(value TEXT); INSERT INTO marker VALUES('A')")
  original.close()
  return path
}
describe('actual knowledge opener pre/post identity observations', () => {
  it.each([1, 2])('rejects actual file replacement at stat boundary %i without enrolling the stale handle', (boundary) => {
    const path = fixture()
    let calls = 0
    seam.onStat = () => {
      if (++calls !== boundary) return
      renameSync(path, path + '.old')
      const replacement = new Database(path)
      replacement.exec("CREATE TABLE marker(value TEXT); INSERT INTO marker VALUES('B')")
      replacement.close()
    }
    expect(() => openKnowledgeConnection(path)).toThrow('UNTRUSTED_VAULT')
    seam.onStat = null
    const actual = openKnowledgeConnection(path, { readonly: true })
    try {
      expect(assertKnowledgeConnection(actual)).toBe(realpathSync(path))
      expect(actual.prepare('SELECT value FROM marker').get()).toEqual({ value: 'B' })
    } finally {
      actual.close()
    }
  })
})
