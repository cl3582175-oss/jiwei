import type Database from 'better-sqlite3'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { assertKnowledgeConnection } from '../db/knowledgeConnection'
import { readBootConfig } from '../lib/config'

/** Resolve authorization identity from the real registered path, never content metadata. */
export function registeredVaultId(connection: Database.Database): string {
  const opened = assertKnowledgeConnection(connection)
  const matches = (readBootConfig().vaults ?? []).filter((entry) => {
    try {
      return realpathSync(join(entry.path, 'jiwei.db')) === opened
    } catch {
      return false
    }
  })
  if (matches.length !== 1) throw new Error('UNTRUSTED_VAULT')
  return matches[0].id
}
