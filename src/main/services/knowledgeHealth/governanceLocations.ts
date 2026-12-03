import type Database from 'better-sqlite3'
import { SourceIRSchema, SourceSpanRefSchema, sameSource, type SourceIR, type SourceSpanRef } from '@shared/ragCore'
import { PatchSchema } from '@shared/knowledgeHealthSchemas'
import type { HealthPatch } from '@shared/knowledgeHealth'
import { payloadHash, payloadScopeKey, readDerivedPayload, type RootPayloadScope } from '../../db/derivedPayloads'
import { createSourceTextMap } from '../../lib/sourceSpans'
import { qualifyIR, qualifySpan } from '../ai/representationEncoding'
import { mapPatchSpans } from './patchSpans'

type AccountBytes = (size: number) => void

/** Full locators come from the existing scoped semantic-unit/constraint
 * payloads. Structural SQL summaries deliberately omit native identity fields
 * and cannot be promoted to SourceSpanRefs. No body field leaves this owner. */
function qualify(raw: unknown, vaultId: string): SourceSpanRef {
  if (!raw || typeof raw !== 'object') throw new Error('NO_PAYLOAD')
  const ref = (raw as { rootRef?: { vaultId?: unknown } }).rootRef
  if (!ref || (ref.vaultId !== '' && ref.vaultId !== vaultId)) throw new Error('NO_PAYLOAD')
  return SourceSpanRefSchema.parse(qualifySpan(raw as SourceSpanRef, vaultId))
}
function bytes(connection: Database.Database, id: string | null, scope: RootPayloadScope, account: AccountBytes) {
  if (!connection.inTransaction) throw new Error('READ_SNAPSHOT_REQUIRED')
  const size = id
    ? (connection.prepare('SELECT length(bytes) n FROM derived_payloads WHERE id=? AND scope_key=?').get(id, payloadScopeKey(scope)) as
        { n: number } | undefined)
    : undefined
  if (size && size.n > 8 * 1024 * 1024) throw new Error('RESOURCE_LIMIT')
  if (size) account(size.n)
  const value = id ? readDerivedPayload(connection, id, scope) : null
  return value
}
export function readGovernanceUnitSpans(
  connection: Database.Database,
  vaultId: string,
  revisionId: string,
  chunkId: string,
  scope: RootPayloadScope,
  account: AccountBytes
): SourceSpanRef[] | null {
  const row = connection
    .prepare('SELECT revision_id,logical_unit_id,aux_payload_id,payload_scope_key,availability FROM retrieval_chunk_revisions WHERE id=?')
    .get(chunkId) as
    | {
        revision_id: string
        logical_unit_id: string
        aux_payload_id: string | null
        payload_scope_key: string | null
        availability: string
      }
    | undefined
  if (!row || row.availability !== 'available' || row.revision_id !== revisionId || row.payload_scope_key !== payloadScopeKey(scope))
    return null
  const value = bytes(connection, row.aux_payload_id, scope, account)
  if (!value) return null
  try {
    const payload = JSON.parse(value.toString())
    if (
      payload.serializationVersion !== 'semantic-unit-v1' ||
      payload.unit?.revisionId !== revisionId ||
      payload.unit.unitId !== row.logical_unit_id ||
      !Array.isArray(payload.unit.orderedSpans) ||
      payload.unit.orderedSpans.length > 10000
    )
      return null
    return payload.unit.orderedSpans.map((raw: unknown) => qualify(raw, vaultId))
  } catch {
    return null
  }
}
export function readGovernanceConstraintSpans(
  connection: Database.Database,
  vaultId: string,
  revisionId: string,
  constraintId: string,
  actor: string,
  scope: RootPayloadScope,
  account: AccountBytes
): SourceSpanRef[] | null {
  const row = connection
    .prepare('SELECT revision_id,operation,patch_payload_id,payload_scope_key,availability,author FROM manual_unit_constraints WHERE id=?')
    .get(constraintId) as
    | {
        revision_id: string
        operation: string
        patch_payload_id: string | null
        payload_scope_key: string | null
        availability: string
        author: string
      }
    | undefined
  if (
    !row ||
    row.author !== actor ||
    row.availability !== 'available' ||
    row.revision_id !== revisionId ||
    row.payload_scope_key !== payloadScopeKey(scope)
  )
    return null
  const value = bytes(connection, row.patch_payload_id, scope, account)
  if (!value) return null
  try {
    const payload = JSON.parse(value.toString()),
      refs = new Map<string, SourceSpanRef>()
    if (payload.version !== 'health-constraint-v1') return null
    const patch = PatchSchema.parse(
      mapPatchSpans(payload.patch as HealthPatch, (raw) => {
        const ref = qualify(raw, vaultId)
        refs.set(JSON.stringify(ref), ref)
        return ref
      })
    )
    if (patch.baseRevisionId !== revisionId || patch.type !== row.operation) return null
    return [...refs.values()]
  } catch {
    return null
  }
}

/** Validate an old explicit endpoint against the original, hash-bound scoped
 * SourceIR. Schema validity alone cannot establish that a native unit exists. */
export function readGovernanceNativeSpanValidator(
  connection: Database.Database,
  vaultId: string,
  revisionId: string,
  scope: RootPayloadScope,
  account: AccountBytes
): ((span: SourceSpanRef) => boolean) | null {
  const rows = connection
    .prepare(
      `SELECT a.source_ir_payload_id,a.source_ir_hash,a.source_ir_serialization_version,a.payload_scope_key,
    r.original_content_hash,r.parser_profile_id FROM parser_artifacts a JOIN representation_revisions r ON r.id=a.revision_id
    WHERE a.revision_id=? AND a.availability='available' AND r.availability='available' AND r.root_type=? AND r.root_id=? LIMIT 2`
    )
    .all(revisionId, scope.rootType, scope.rootId) as {
    source_ir_payload_id: string | null
    source_ir_hash: string | null
    source_ir_serialization_version: string | null
    payload_scope_key: string | null
    original_content_hash: string | null
    parser_profile_id: string | null
  }[]
  if (rows.length !== 1 || rows[0].payload_scope_key !== payloadScopeKey(scope)) return null
  const row = rows[0],
    value = bytes(connection, row.source_ir_payload_id, scope, account)
  if (!value) return null
  try {
    if (row.source_ir_serialization_version !== 'source-ir-json-v1' || payloadHash(value) !== row.source_ir_hash) return null
    const stored = JSON.parse(value.toString()) as SourceIR
    if (JSON.stringify(qualifyIR(stored, '')) !== JSON.stringify(stored)) return null
    const ir = SourceIRSchema.parse(qualifyIR(stored, vaultId))
    if (
      ir.rootRef.entityType !== scope.rootType ||
      ir.rootRef.entityId !== scope.rootId ||
      ir.snapshotHash !== row.original_content_hash ||
      ir.parserProfileId !== row.parser_profile_id
    )
      return null
    const identity = (ref: SourceSpanRef) => JSON.stringify({ ...ref, textRange: undefined }),
      natives = new Map(ir.nodes.map((node) => [node.id, new Set(node.nativeRefs.map(identity))]))
    let textMap: ReturnType<typeof createSourceTextMap> | undefined
    return (span) => {
      if (
        !sameSource(span.rootRef, ir.rootRef) ||
        span.revisionId !== revisionId ||
        span.sourceSnapshotHash !== ir.snapshotHash ||
        !natives.get(span.unitId)?.has(identity(span))
      )
        return false
      try {
        if (span.textRange) (textMap ??= createSourceTextMap(ir)).resolve(span)
        return true
      } catch {
        return false
      }
    }
  } catch {
    return null
  } finally {
    value.fill(0)
  }
}
