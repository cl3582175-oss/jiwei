import { app } from 'electron'
import { readFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { openKnowledgeConnection } from '../../src/main/db/knowledgeConnection'

export { assertSemanticEmbeddingResources, inspectSemanticPhysical } from './ragSemanticEvidence'

/** Read-only lifecycle metadata in the isolated native run. This issues no
 * writer, activation, evaluation, gate or approval receipt. */
export function inspectRequiredContextMetadata(dbPath: string, vaultId: string) {
  const directory = resolve(app.getPath('userData')),
    config = JSON.parse(readFileSync(join(directory, 'jiwei-config.json'), 'utf8')),
    entries = config.vaults.filter((vault: { id: string; path: string }) => vault.id === vaultId && vault.path === config.dataDir)
  if (entries.length !== 1 || resolve(dbPath) !== resolve(config.dataDir, 'jiwei.db') || !resolve(dbPath).startsWith(directory + sep))
    throw new Error('REQUIRED_CONTEXT_ISOLATED_VAULT_REQUIRED')
  const connection = openKnowledgeConnection(dbPath, { readonly: true })
  try {
    return connection.transaction(() => ({
      active: connection.prepare('SELECT key,manifest_id,sequence FROM active_index ORDER BY key').all(),
      manifests: connection.prepare('SELECT id,purpose,state,member_hash FROM index_manifests ORDER BY id').all(),
      publications: connection.prepare('SELECT id,from_manifest_id,to_manifest_id FROM index_publications ORDER BY id').all(),
      humanRevisions: connection.prepare("SELECT id FROM representation_revisions WHERE origin='human' ORDER BY id").all(),
      correctionJobs: connection.prepare("SELECT id,status,error FROM jobs WHERE kind='health.correction' ORDER BY id").all(),
      providerCount: (connection.prepare('SELECT count(*) n FROM providers').get() as { n: number }).n
    }))()
  } finally {
    connection.close()
  }
}
