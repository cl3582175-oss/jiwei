import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import { v7 as uuidv7 } from 'uuid'
import { exactLexicalMatch, exactNormalizedLexicalMatch, serializeLexicalInput } from '../lib/lexical'

export const payloadHash = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex')

/** Required on every writable v3 connection. SQL enforces content addressing too. */
export function registerPayloadFunctions(conn: Database.Database): void {
  conn.function('rag_sha256', { deterministic: true }, (bytes) => {
    if (!(bytes instanceof Uint8Array) && typeof bytes !== 'string') throw new Error('PAYLOAD_BYTES_REQUIRED')
    return payloadHash(bytes)
  })
  conn.function('rag_exact_match', { deterministic: true }, (text, term) =>
    typeof text === 'string' && typeof term === 'string' && exactLexicalMatch(text, term) ? 1 : 0
  )
  conn.function('rag_exact_normalized_match', { deterministic: true }, (field, term) =>
    typeof field === 'string' && typeof term === 'string' && exactNormalizedLexicalMatch(field, term) ? 1 : 0
  )
  // Used only by lexical publication and upgrade, with the original scoped payloads.
  conn.function('rag_lexical_input', { deterministic: true }, (version, body, bodyHash, aux, auxHash, inputHash, unitId, revisionId) => {
    try {
      if (!(body instanceof Uint8Array) || typeof bodyHash !== 'string' || payloadHash(body) !== bodyHash)
        throw new Error('LEXICAL_INPUT_INVALID')
      if (aux !== null && (!(aux instanceof Uint8Array) || typeof auxHash !== 'string' || payloadHash(aux) !== auxHash))
        throw new Error('LEXICAL_FIELDS_INVALID')
      if (typeof version !== 'string' || typeof unitId !== 'string' || typeof revisionId !== 'string')
        throw new Error('LEXICAL_INPUT_INVALID')
      const input = serializeLexicalInput(
        version,
        Buffer.from(body).toString(),
        aux instanceof Uint8Array ? Buffer.from(aux).toString() : null,
        { unitId, revisionId }
      )
      if (input.inputHash !== inputHash) throw new Error('LEXICAL_INPUT_HASH_MISMATCH')
      return JSON.stringify({ state: 'available', ...input })
    } catch (error) {
      return JSON.stringify({
        state: 'unavailable',
        reasonCode: error instanceof Error && /^[A-Z_]+$/.test(error.message) ? error.message : 'LEXICAL_INPUT_INVALID'
      })
    }
  })
}

const lexicalBackfillKey = 'rag.lexicalSearchFields.v1'

/** Complete the one-time upgrade before serving the vault. Small commits yield
 * between batches and keep already computed rows on a reopened vault. */
export async function backfillLexicalSearchFields(conn: Database.Database): Promise<void> {
  if (conn.prepare('SELECT 1 FROM meta WHERE key=?').get(lexicalBackfillKey)) return
  const nextBatch = conn.prepare(`SELECT MAX(rowid) last FROM (
    SELECT rowid FROM lexical_index_entries WHERE rowid>? ORDER BY rowid LIMIT 32
  )`)
  const insert = conn.prepare(`INSERT INTO lexical_search_fields(lexical_entry_id,actual_input_hash,search_text,exact_fields,headings,reason_code)
    SELECT i.lexical_entry_id,i.actual_input_hash,i.search_text,i.exact_fields,i.headings,i.reason_code
    FROM lexical_search_field_inputs i WHERE i.entry_rowid>? AND i.entry_rowid<=?
      AND NOT EXISTS (SELECT 1 FROM lexical_search_fields s WHERE s.lexical_entry_id=i.lexical_entry_id)`)
  let cursor = 0
  for (;;) {
    const { last } = nextBatch.get(cursor) as { last: number | null }
    if (last === null) break
    insert.run(cursor, last)
    cursor = last
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  conn.prepare("INSERT OR IGNORE INTO meta(key,value) VALUES(?,'1')").run(lexicalBackfillKey)
}

export interface RootPayloadScope {
  rootType: 'note' | 'source'
  rootId: string
  /** Opaque owning grant/lifecycle identity, never a cached authorization decision. */
  lifecycle: string
}

export const artifactPayloadKinds = [
  'answer_feedback',
  'web_evidence',
  'change_preview',
  'index_publication',
  'index_candidate_decision',
  'claim_review',
  'conflict_group',
  'similarity_group',
  'knowledge_gap_candidate',
  'manual_form_draft',
  'issue_resolution'
] as const
export type ArtifactPayloadKind = (typeof artifactPayloadKinds)[number]
export type PayloadScope =
  | RootPayloadScope
  | { ownerType: 'run' | 'dataset_version'; ownerId: string; lifecycle: string }
  | { ownerType: 'artifact'; ownerId: `${ArtifactPayloadKind}:${string}`; lifecycle: string }

export function parsePayloadScopeKey(key: string): [string, string, string] {
  let value: unknown
  try {
    value = JSON.parse(key)
  } catch {
    throw new Error('PAYLOAD_SCOPE_INVALID')
  }
  if (
    !Array.isArray(value) ||
    value.length !== 3 ||
    value.some((v) => typeof v !== 'string' || v.length === 0) ||
    !['note', 'source', 'run', 'dataset_version', 'artifact'].includes(value[0])
  )
    throw new Error('PAYLOAD_SCOPE_INVALID')
  if (value[0] === 'artifact' && !artifactPayloadKinds.some((kind) => value[1].startsWith(`${kind}:`) && value[1].length > kind.length + 1))
    throw new Error('PAYLOAD_SCOPE_INVALID')
  return value as [string, string, string]
}

export function payloadScopeKey(scope: PayloadScope): string {
  const [kind, id] = 'rootType' in scope ? [scope.rootType, scope.rootId] : [scope.ownerType, scope.ownerId]
  if (!id || !scope.lifecycle) throw new Error('PAYLOAD_SCOPE_REQUIRED')
  const key = JSON.stringify([kind, id, scope.lifecycle])
  parsePayloadScopeKey(key)
  return key
}

/** No global deduplication: equal bytes under distinct lifecycles remain independently erasable. */
export function putDerivedPayload(conn: Database.Database, scope: PayloadScope, bytes: Uint8Array, now = Date.now()): string {
  const scopeKey = payloadScopeKey(scope)
  const hash = payloadHash(bytes)
  const old = conn.prepare('SELECT id FROM derived_payloads WHERE scope_key=? AND content_hash=?').get(scopeKey, hash) as
    { id: string } | undefined
  if (old) return old.id
  const id = uuidv7()
  conn
    .prepare('INSERT INTO derived_payloads(id,scope_key,content_hash,bytes,created_at) VALUES (?,?,?,?,?)')
    .run(id, scopeKey, hash, Buffer.from(bytes), now)
  return id
}

/** Caller must re-authorize the scope. Hash is not an alternate retrieval address. */
export function readDerivedPayload(conn: Database.Database, id: string, scope: PayloadScope): Buffer | null {
  const row = conn.prepare('SELECT bytes,content_hash FROM derived_payloads WHERE id=? AND scope_key=?').get(id, payloadScopeKey(scope)) as
    { bytes: Buffer; content_hash: string } | undefined
  if (!row) return null
  if (payloadHash(row.bytes) !== row.content_hash) throw new Error('PAYLOAD_HASH_MISMATCH')
  return row.bytes
}
