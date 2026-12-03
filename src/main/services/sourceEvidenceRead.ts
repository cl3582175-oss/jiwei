import type Database from 'better-sqlite3'
import { z } from 'zod'
import { EvidenceDependencyGraphSchema, type EvidenceDependencyGraph } from '@shared/ragCore'
import { readQuery } from '../db/readQuery'
import { payloadHash } from '../db/derivedPayloads'
import { newId } from '../lib/ids'
import { mergeEvidenceDependencies } from './ai/evidenceDependencyRead'
import { isSensitiveUrl } from '../lib/browserPolicy'

export type SourceEvidenceNamespaceCheck = (vaultId: string) => void
const sha = z.string().regex(/^[a-f0-9]{64}$/)
export const SourceEvidenceOwnerSchema = z.strictObject({
  version: z.literal('source-evidence-owner-v1'),
  vaultId: z.string().min(1),
  sourceId: z.string().min(1),
  receiptId: z.uuidv7()
})
export const SourceEvidenceRecordSchema = SourceEvidenceOwnerSchema.extend({
  version: z.literal('source-evidence-v1'),
  payloadHash: sha,
  graph: EvidenceDependencyGraphSchema,
  graphHash: sha,
  inputUrls: z.array(z.string().max(4096)),
  inputUrlsHash: sha
})
export const sourceEvidenceKey = (id: string) => 'source-evidence:' + id
export const sourceEvidenceOwnerKey = (id: string) => 'source-evidence-owner:' + id
export const sourceEvidenceHash = (value: unknown) => payloadHash(JSON.stringify(value))
export const sourceEvidenceState = (connection: Database.Database, id: string) =>
  readQuery(connection, 'SELECT id,title,kind,asset_id,original_name,url,author,published_at,web_origin FROM sources WHERE id=?').get(id)
const meta = (connection: Database.Database, key: string) =>
  (readQuery(connection, 'SELECT value FROM meta WHERE key=?').get(key) as { value: string } | undefined)?.value

/** Retained filing destinations survive deletion; an unchanged original
 * recording does not acquire derived content merely by being referenced. */
function filed(connection: Database.Database, id: string): boolean {
  return !!readQuery(
    connection,
    `SELECT 1 FROM inbox_items i,
    json_each(CASE WHEN json_valid(i.filed_to) THEN CASE
      WHEN json_type(i.filed_to,'$.sourceIds') IN ('array','object') THEN json_extract(i.filed_to,'$.sourceIds')
      WHEN json_type(i.filed_to,'$.sourceIds')='text' THEN json_array(json_extract(i.filed_to,'$.sourceIds'))
      ELSE '[]' END ELSE '[]' END) j
    JOIN sources s ON s.id=j.value
    WHERE j.value=? AND (s.kind<>'recording' OR
      coalesce(json_extract(CASE WHEN json_valid(i.origin) THEN i.origin ELSE '{}' END,'$.recordingSourceId'),'')<>s.id) LIMIT 1`
  ).get(id)
}

/** The actual Main or registered-reader owner supplies namespace attestation.
 * This decoder issues no permission and reaches no live/global database. */
export function readSourceEvidence(connection: Database.Database, id: string, assertNamespace: SourceEvidenceNamespaceCheck) {
  const marker = meta(connection, sourceEvidenceOwnerKey(id)),
    raw = meta(connection, sourceEvidenceKey(id)),
    derived = marker !== undefined || raw !== undefined || filed(connection, id)
  if (!derived) return { derived: false, graph: null, inputUrls: [] as string[], stamp: sourceEvidenceHash([marker, raw]) }
  let graph: EvidenceDependencyGraph | null = null
  let inputUrls: string[] = []
  try {
    const saved = SourceEvidenceRecordSchema.parse(JSON.parse(raw ?? '{}')),
      owner = SourceEvidenceOwnerSchema.parse(JSON.parse(marker ?? '{}'))
    graph = saved.graph
    inputUrls = saved.inputUrls
    assertNamespace(saved.vaultId)
    if (
      saved.sourceId !== id ||
      owner.sourceId !== id ||
      owner.vaultId !== saved.vaultId ||
      owner.receiptId !== saved.receiptId ||
      saved.payloadHash !== sourceEvidenceHash(sourceEvidenceState(connection, id)) ||
      saved.graphHash !== sourceEvidenceHash(graph) ||
      saved.inputUrlsHash !== sourceEvidenceHash(inputUrls)
    )
      throw new Error('SOURCE_EVIDENCE_UNAVAILABLE')
    return { derived: true, graph, inputUrls, stamp: sourceEvidenceHash([marker, raw]) }
  } catch {
    return { derived: true, graph: mergeEvidenceDependencies(newId(), [graph, null]), inputUrls, stamp: sourceEvidenceHash([marker, raw]) }
  }
}

export function sourceEvidenceDependencyGraphsIn(
  connection: Database.Database,
  id: string,
  assertNamespace: SourceEvidenceNamespaceCheck
): EvidenceDependencyGraph[] {
  const saved = readSourceEvidence(connection, id, assertNamespace)
  return saved.derived ? [saved.graph!] : []
}

export function sourceEvidenceInputAllowedIn(
  connection: Database.Database,
  id: string,
  assertNamespace: SourceEvidenceNamespaceCheck,
  blockedSites: () => string[]
): boolean {
  const saved = readSourceEvidence(connection, id, assertNamespace)
  return !saved.inputUrls.length || saved.inputUrls.every((url) => !isSensitiveUrl(url, blockedSites()))
}
