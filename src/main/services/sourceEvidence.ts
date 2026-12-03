import type Database from 'better-sqlite3'
import { getSqlite } from '../db'
import { newId } from '../lib/ids'
import type { EvidenceDependencyGraph } from '@shared/ragCore'
import { currentRepresentationVault } from './ai/requestReader'
import { assertRegisteredKnowledgeConnection } from './knowledgeHealth/vault'
import { mergeEvidenceDependencies } from './ai/evidenceDependencyRead'
import { getSettings } from './settings'
import {
  SourceEvidenceOwnerSchema as OwnerSchema,
  SourceEvidenceRecordSchema as RecordSchema,
  sourceEvidenceState as state,
  sourceEvidenceKey as key,
  sourceEvidenceOwnerKey as ownerKey,
  sourceEvidenceHash as hash,
  readSourceEvidence,
  sourceEvidenceInputAllowedIn
} from './sourceEvidenceRead'
const read = (connection: Database.Database, id: string) =>
  readSourceEvidence(connection, id, (vaultId) => assertRegisteredKnowledgeConnection(connection, vaultId))

/** Read-only provenance, never a permission grant. Ordinary user-imported
 * originals have no derived owner; a missing/mismatched derived receipt is unknown. */
export function sourceEvidenceDependencyGraphs(connection: Database.Database, id: string): EvidenceDependencyGraph[] {
  const saved = read(connection, id)
  return saved.derived ? [saved.graph!] : []
}
export function sourceEvidenceInputAllowed(connection: Database.Database, id: string): boolean {
  return sourceEvidenceInputAllowedIn(
    connection,
    id,
    (vaultId) => assertRegisteredKnowledgeConnection(connection, vaultId),
    () => getSettings(connection).browser?.aiBlockedSites ?? []
  )
}
function write(connection: Database.Database, vaultId: string, id: string, graph: EvidenceDependencyGraph, inputUrls: string[]): void {
  if (!connection.inTransaction || !state(connection, id)) throw new Error('SOURCE_EVIDENCE_TRANSACTION_REQUIRED')
  const owner = OwnerSchema.parse({ version: 'source-evidence-owner-v1', vaultId, sourceId: id, receiptId: newId() }),
    urls = [...new Set(inputUrls)],
    saved = RecordSchema.parse({
      ...owner,
      version: 'source-evidence-v1',
      payloadHash: hash(state(connection, id)),
      graph,
      graphHash: hash(graph),
      inputUrls: urls,
      inputUrlsHash: hash(urls)
    })
  for (const [k, value] of [
    [ownerKey(id), owner],
    [key(id), saved]
  ] as const)
    connection
      .prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(k, JSON.stringify(value))
  connection.prepare('UPDATE access_policy_revision SET epoch=epoch+1 WHERE singleton=1').run()
}
/** Called only by a real main-owned producer in its destination transaction. */
export function protectSourceEvidence(id: string, input: EvidenceDependencyGraph, inputUrls: string[] = []): void {
  const opened = currentRepresentationVault()
  write(opened.connection, opened.vaultId, id, mergeEvidenceDependencies(newId(), [input]), inputUrls)
}

/** Main-owned local edits/fetches preserve existing ancestry. An unbound or
 * externally rewritten source never acquires new original/user provenance. */
export function captureSourceEvidenceUpdate(id: string, connection: Database.Database = getSqlite()) {
  const previous = read(connection, id),
    original = hash(state(connection, id)),
    opened = previous.derived ? currentRepresentationVault() : null
  if (opened && opened.connection !== connection) throw new Error('SOURCE_EVIDENCE_OWNER_CHANGED')
  return {
    assertCurrent(): void {
      if (hash(state(connection, id)) !== original || read(connection, id).stamp !== previous.stamp)
        throw new Error('SOURCE_EVIDENCE_INPUT_CHANGED')
    },
    sealAfterChange(inputUrls: string[] = []): void {
      if (!previous.derived) return
      if (getSqlite() !== connection || read(connection, id).stamp !== previous.stamp) throw new Error('SOURCE_EVIDENCE_OWNER_CHANGED')
      write(connection, opened!.vaultId, id, previous.graph!, [...previous.inputUrls, ...inputUrls])
    }
  }
}
