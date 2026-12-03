import { readFileSync, realpathSync, statSync } from 'node:fs'
import { join, isAbsolute } from 'node:path'
import { z } from 'zod'
import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import { assertKnowledgeConnection } from '../../db/knowledgeConnection'
const registrySchema = z.object({
  dataDir: z.string().optional(),
  vaults: z.array(z.object({ id: z.string().min(1), path: z.string().refine(isAbsolute), name: z.string() })).default([])
})
export function readHealthRegistry(configFile: string) {
  try {
    const registry = registrySchema.parse(JSON.parse(readFileSync(configFile, 'utf8')))
    if (new Set(registry.vaults.map((v) => v.id)).size !== registry.vaults.length) throw new Error('VAULT_UNAVAILABLE')
    return registry
  } catch {
    throw new Error('VAULT_UNAVAILABLE')
  }
}
export function registryDigest(registry: ReturnType<typeof readHealthRegistry>): string {
  return createHash('sha256').update(JSON.stringify(registry)).digest('hex')
}
/** Only the isolated reader calls this: every foreign filesystem operation is bounded by its parent. */
export function registeredReadPath(configFile: string, vaultId: string, expectedDigest: string): string {
  const registry = readHealthRegistry(configFile)
  if (registryDigest(registry) !== expectedDigest) throw new Error('PERMISSION_CHANGED')
  const entry = registry.vaults.find((v) => v.id === vaultId)
  if (!entry) throw new Error('VAULT_UNAVAILABLE')
  const path = realpathSync(join(entry.path, 'jiwei.db'))
  const identity = statSync(path, { bigint: true })
  const matches = registry.vaults.filter((v) => {
    try {
      const candidate = statSync(realpathSync(join(v.path, 'jiwei.db')), { bigint: true })
      return candidate.dev === identity.dev && candidate.ino === identity.ino
    } catch {
      return false
    }
  })
  if (matches.length !== 1) throw new Error('VAULT_UNAVAILABLE')
  return path
}
export function assertRegisteredRead(connection: Database.Database, configFile: string, vaultId: string, expectedDigest: string): void {
  if (assertKnowledgeConnection(connection) !== registeredReadPath(configFile, vaultId, expectedDigest))
    throw new Error('VAULT_UNAVAILABLE')
}
