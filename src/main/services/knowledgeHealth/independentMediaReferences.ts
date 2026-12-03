import { z } from 'zod'
import type Database from 'better-sqlite3'
import { isDeepStrictEqual } from 'node:util'
import {
  INDEPENDENT_MEDIA_REFERENCE_LIMITS as limits,
  IndependentMediaReferenceSchema,
  PrepareIndependentMediaReferenceInputSchema,
  ReadIndependentMediaReferenceInputSchema,
  SaveIndependentMediaReferenceInputSchema,
  type IndependentMediaReference,
  type IndependentMediaReferencePreparation,
  type IndependentMediaReferenceReceipt
} from '@shared/knowledgeIndependentMediaReference'
import { SourceRefSchema, Sha256Schema, type SourceRef } from '@shared/ragCore'
import type { OpenedRepresentationVault } from '../ai/representationStore'
import { freeze } from '../ai/representationEncoding'
import { getSqlite } from '../../db'
import {
  payloadHash,
  payloadScopeKey,
  parsePayloadScopeKey,
  putDerivedPayload,
  readDerivedPayload,
  type RootPayloadScope
} from '../../db/derivedPayloads'
import { createKnowledgeAccess, createStagedRetentionPolicy } from './access'
import type { RestorePolicy, RestoreRetentionProof } from './restorePolicy'
import { authorizedPayloadScope } from './accessPolicyTypes'
import { assertRegisteredKnowledgeConnection } from './vault'
import { parseWaveContainer } from '../../lib/waveContainer'
import {
  captureOriginal,
  captureOriginalAssetBytes,
  readOriginalAssetPath,
  originalRetentionBinding,
  assertOriginalRetentionBinding
} from './sourceInput'

const bodySchema = IndependentMediaReferenceSchema.omit({ referenceHash: true })
const bindingSchema = z.strictObject({
  proof: z.strictObject({
    root: SourceRefSchema,
    sourceEpoch: z.number().int().nonnegative().safe(),
    snapshotHash: Sha256Schema,
    inputHash: Sha256Schema
  }),
  assetIdentity: z.string().min(1)
})
type Row = {
  id: string
  root_id: string
  original_hash: string
  range_start_ms: number
  range_end_ms: number
  request_hash: string
  content_hash: string
  transcript_hash: string
  author_ref: string
  confirmed_at: number
  original_binding: string
  payload_scope_key: string
  body_payload_id: string | null
  availability: string
}
export type IndependentMediaReferenceRead = { reference: IndependentMediaReference; assertCurrent(): void }
const fail = (code: string): never => {
  throw new Error('INDEPENDENT_MEDIA_REFERENCE_' + code)
}

function namespace(opened: OpenedRepresentationVault, root?: SourceRef) {
  assertRegisteredKnowledgeConnection(opened.connection, opened.vaultId)
  if (root && (root.vaultId !== opened.vaultId || root.entityType !== 'source')) throw new Error('WRONG_VAULT')
}
function authority(opened: OpenedRepresentationVault, root: SourceRef) {
  namespace(opened, root)
  const access = createKnowledgeAccess(opened.connection, opened.vaultId),
    stamp = access.policyStamp()
  const assertCurrent = (): RootPayloadScope => {
    namespace(opened, root)
    if (access.policyStamp().epoch !== stamp.epoch) return fail('RESTRICTED')
    for (const purpose of ['evaluation_judge', 'semantic_judgment'] as const) {
      const grant = access.authorize({ rootRef: root, purpose, sink: { type: 'local' }, conversationId: null })
      if (grant.decision !== 'allowed' || grant.sourceClass !== 'knowledge' || grant.retention.class !== 'source') return fail('RESTRICTED')
    }
    const scope = authorizedPayloadScope(
      access.authorize({ rootRef: root, purpose: 'persistence', sink: { type: 'local' }, conversationId: null })
    )
    if (!scope || scope.rootType !== 'source') return fail('RESTRICTED')
    return scope
  }
  return { scope: assertCurrent(), assertCurrent }
}

function row(opened: OpenedRepresentationVault, id: string): Row | undefined {
  return opened.connection.prepare('SELECT * FROM independent_media_references WHERE id=?').get(id) as Row | undefined
}
function retire(opened: OpenedRepresentationVault, item: Row) {
  opened.connection.transaction(() => {
    opened.connection
      .prepare("UPDATE independent_media_references SET body_payload_id=NULL,availability='unavailable' WHERE id=?")
      .run(item.id)
    if (item.body_payload_id)
      opened.connection.prepare('DELETE FROM derived_payloads WHERE id=? AND scope_key=?').run(item.body_payload_id, item.payload_scope_key)
  })()
}

/** Source-owned bodies use existing erasure; retained headers prevent ID revival. */
export function enforceIndependentMediaReferenceLifetime(opened: OpenedRepresentationVault): void {
  namespace(opened)
  if (opened.connection.readonly) return
  let cursor = ''
  for (;;) {
    const items = opened.connection
      .prepare("SELECT * FROM independent_media_references WHERE availability='available' AND id>? ORDER BY id LIMIT 128")
      .all(cursor) as Row[]
    if (!items.length) return
    for (const item of items) {
      cursor = item.id
      try {
        const root = { vaultId: opened.vaultId, entityType: 'source' as const, entityId: item.root_id },
          auth = authority(opened, root),
          binding = bindingSchema.parse(JSON.parse(item.original_binding))
        if (
          !item.body_payload_id ||
          !isDeepStrictEqual(binding.proof.root, root) ||
          binding.proof.snapshotHash !== item.original_hash ||
          payloadScopeKey(auth.scope) !== item.payload_scope_key
        )
          throw new Error('REFERENCE_OWNER_CHANGED')
        assertOriginalRetentionBinding(opened, binding)
        if (
          !opened.connection
            .prepare('SELECT 1 FROM derived_payloads WHERE id=? AND scope_key=? AND content_hash=?')
            .get(item.body_payload_id, item.payload_scope_key, item.content_hash)
        )
          throw new Error('REFERENCE_PAYLOAD_UNAVAILABLE')
      } catch {
        retire(opened, item)
      }
    }
  }
}
async function original(opened: OpenedRepresentationVault, root: SourceRef, signal?: AbortSignal) {
  namespace(opened, root)
  const auth = authority(opened, root)
  let captured: Awaited<ReturnType<typeof captureOriginal>>
  try {
    captured = await captureOriginal(opened, root, signal)
  } catch {
    signal?.throwIfAborted()
    return fail('ORIGINAL_CHANGED')
  }
  if (readOriginalAssetPath(opened, captured.proof).ext.toLowerCase().replace(/^\./, '') !== 'wav') return fail('UNSUPPORTED')
  let bytes: Awaited<ReturnType<typeof captureOriginalAssetBytes>>
  try {
    bytes = await captureOriginalAssetBytes(opened, captured.proof, signal, limits.originalBytes)
  } catch (error) {
    signal?.throwIfAborted()
    if (error instanceof Error && error.message === 'DOCUMENT_INPUT_LIMIT') return fail('RESOURCE_LIMIT')
    return fail('ORIGINAL_CHANGED')
  }
  const facts = parseWaveContainer(bytes.bytes)
  if (!facts || facts.encoding !== 'pcm' || facts.sampleWidthBytes !== 2) return fail('UNSUPPORTED')
  const endMs = facts.durationMs,
    binding = originalRetentionBinding(opened, captured.proof)
  const assertCurrent = () => {
    signal?.throwIfAborted()
    auth.assertCurrent()
    try {
      captured.assertCurrent()
      assertOriginalRetentionBinding(opened, binding)
    } catch {
      return fail('ORIGINAL_CHANGED')
    }
  }
  assertCurrent()
  return {
    root,
    originalHash: captured.proof.snapshotHash,
    range: { startMs: 0 as const, endMs },
    scope: auth.scope,
    binding,
    assertCurrent
  }
}
type Original = Awaited<ReturnType<typeof original>>
function summary(reference: IndependentMediaReference): IndependentMediaReferenceReceipt {
  const {
    transcript: _transcript,
    schemaVersion: _version,
    humanOrigin: { basis: _basis, ...humanOrigin },
    ...rest
  } = reference
  return freeze({ ...rest, humanOrigin })
}
function readStored(opened: OpenedRepresentationVault, item: Row, captured: Original): IndependentMediaReferenceRead {
  if (item.root_id !== captured.root.entityId || item.availability !== 'available' || !item.body_payload_id) return fail('UNAVAILABLE')
  if (item.original_hash !== captured.originalHash) return fail('ORIGINAL_CHANGED')
  if (item.payload_scope_key !== payloadScopeKey(captured.scope)) return fail('RESTRICTED')
  let binding: z.infer<typeof bindingSchema>
  try {
    binding = bindingSchema.parse(JSON.parse(item.original_binding))
  } catch {
    return fail('UNAVAILABLE')
  }
  try {
    assertOriginalRetentionBinding(opened, binding)
  } catch {
    return fail('ORIGINAL_CHANGED')
  }
  const metadata = opened.connection.prepare('SELECT length(bytes) n FROM derived_payloads WHERE id=?').get(item.body_payload_id) as
    { n: number } | undefined
  if (!metadata || metadata.n > limits.payloadBytes) return fail('UNAVAILABLE')
  const bytes = readDerivedPayload(opened.connection, item.body_payload_id, captured.scope)
  if (!bytes || payloadHash(bytes) !== item.content_hash) return fail('UNAVAILABLE')
  let body: z.infer<typeof bodySchema>
  try {
    body = bodySchema.parse(JSON.parse(bytes.toString()))
  } catch {
    return fail('UNAVAILABLE')
  }
  const reference = freeze({ ...body, referenceHash: item.content_hash })
  if (
    body.referenceId !== item.id ||
    !isDeepStrictEqual(body.ref, captured.root) ||
    body.originalHash !== item.original_hash ||
    body.transcriptHash !== item.transcript_hash ||
    payloadHash(body.transcript) !== item.transcript_hash ||
    body.humanOrigin.authorRef !== item.author_ref ||
    body.humanOrigin.confirmedAt !== item.confirmed_at ||
    body.range.startMs !== item.range_start_ms ||
    body.range.endMs !== item.range_end_ms ||
    !isDeepStrictEqual(body.range, captured.range)
  )
    return fail('UNAVAILABLE')
  const assertCurrent = () => {
    captured.assertCurrent()
    if (!isDeepStrictEqual(row(opened, item.id), item)) return fail('UNAVAILABLE')
    try {
      assertOriginalRetentionBinding(opened, binding)
    } catch {
      return fail('ORIGINAL_CHANGED')
    }
    const live = readDerivedPayload(opened.connection, item.body_payload_id!, captured.scope)
    if (!live || payloadHash(live) !== item.content_hash) return fail('UNAVAILABLE')
  }
  assertCurrent()
  return { reference, assertCurrent }
}
function matching(opened: OpenedRepresentationVault, captured: Original): Row | undefined {
  const items = opened.connection
    .prepare("SELECT * FROM independent_media_references WHERE root_id=? AND original_hash=? AND availability='available' LIMIT 2")
    .all(captured.root.entityId, captured.originalHash) as Row[]
  if (items.length > 1) return fail('CONFLICT')
  return items[0]
}
export async function prepareIndependentMediaReference(
  opened: OpenedRepresentationVault,
  raw: unknown
): Promise<IndependentMediaReferencePreparation> {
  const input = PrepareIndependentMediaReferenceInputSchema.parse(raw)
  namespace(opened, input.ref)
  enforceIndependentMediaReferenceLifetime(opened)
  const captured = await original(opened, input.ref),
    existing = matching(opened, captured)
  return freeze({
    schemaVersion: 'independent-media-reference-preparation-v1',
    ref: input.ref,
    format: 'wav',
    originalHash: captured.originalHash,
    range: captured.range,
    coverage: 'full_source',
    existingReference: existing ? summary(readStored(opened, existing, captured).reference) : null
  })
}
export async function saveIndependentMediaReference(
  opened: OpenedRepresentationVault,
  actor: string,
  raw: unknown
): Promise<IndependentMediaReferenceReceipt> {
  const input = SaveIndependentMediaReferenceInputSchema.parse(raw)
  namespace(opened, input.ref)
  if (getSqlite() !== opened.connection || opened.connection.readonly) throw new Error('WRONG_VAULT')
  if (!actor.trim() || actor.length > 128) throw new Error('ACTOR_REQUIRED')
  if (Buffer.byteLength(input.transcript) > limits.transcriptBytes) return fail('RESOURCE_LIMIT')
  enforceIndependentMediaReferenceLifetime(opened)
  const captured = await original(opened, input.ref),
    requestHash = payloadHash(JSON.stringify(input))
  if (captured.originalHash !== input.originalHash) return fail('ORIGINAL_CHANGED')
  if (!isDeepStrictEqual(input.range, captured.range)) return fail('INVALID_RANGE')
  return opened.connection.transaction(() => {
    captured.assertCurrent()
    const prior = row(opened, input.referenceId)
    if (prior) {
      if (prior.root_id !== input.ref.entityId || prior.author_ref !== actor) return fail('RESTRICTED')
      if (prior.availability !== 'available' || !prior.body_payload_id) return fail('UNAVAILABLE')
      if (prior.request_hash !== requestHash) return fail('REQUEST_CHANGED')
      return summary(readStored(opened, prior, captured).reference)
    }
    if (matching(opened, captured)) return fail('CONFLICT')
    const count = opened.connection
      .prepare('SELECT count(*) n FROM independent_media_references WHERE root_id=?')
      .get(input.ref.entityId) as { n: number }
    if (count.n >= limits.recordsPerSource) return fail('RESOURCE_LIMIT')
    const body = bodySchema.parse({
        referenceId: input.referenceId,
        ref: input.ref,
        format: 'wav',
        originalHash: captured.originalHash,
        range: captured.range,
        coverage: input.coverage,
        transcriptHash: payloadHash(input.transcript),
        schemaVersion: 'independent-human-media-reference-v1',
        transcript: input.transcript,
        humanOrigin: { authorRef: actor, confirmedAt: Date.now(), basis: input.basis }
      }),
      bytes = Buffer.from(JSON.stringify(body)),
      contentHash = payloadHash(bytes)
    if (bytes.length > limits.payloadBytes) return fail('RESOURCE_LIMIT')
    const payloadId = putDerivedPayload(opened.connection, captured.scope, bytes, body.humanOrigin.confirmedAt)
    captured.assertCurrent()
    opened.connection
      .prepare(
        `INSERT INTO independent_media_references(id,root_id,original_hash,range_start_ms,range_end_ms,request_hash,content_hash,transcript_hash,author_ref,confirmed_at,original_binding,payload_scope_key,body_payload_id,availability) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'available')`
      )
      .run(
        input.referenceId,
        input.ref.entityId,
        captured.originalHash,
        captured.range.startMs,
        captured.range.endMs,
        requestHash,
        contentHash,
        body.transcriptHash,
        actor,
        body.humanOrigin.confirmedAt,
        JSON.stringify(captured.binding),
        payloadScopeKey(captured.scope),
        payloadId
      )
    return summary(readStored(opened, row(opened, input.referenceId)!, captured).reference)
  })()
}
export async function readIndependentMediaReference(
  opened: OpenedRepresentationVault,
  raw: unknown
): Promise<IndependentMediaReferenceRead> {
  const input = ReadIndependentMediaReferenceInputSchema.parse(raw)
  namespace(opened, input.ref)
  authority(opened, input.ref)
  enforceIndependentMediaReferenceLifetime(opened)
  const item = row(opened, input.referenceId)
  if (!item || item.root_id !== input.ref.entityId || item.availability !== 'available' || !item.body_payload_id) return fail('UNAVAILABLE')
  return readStored(opened, item, await original(opened, input.ref))
}
export async function readIndependentMediaReferenceForOriginal(
  opened: OpenedRepresentationVault,
  ref: SourceRef,
  originalHash: string,
  signal?: AbortSignal
): Promise<IndependentMediaReferenceRead> {
  namespace(opened, ref)
  authority(opened, ref)
  enforceIndependentMediaReferenceLifetime(opened)
  const captured = await original(opened, ref, signal)
  if (captured.originalHash !== originalHash) return fail('ORIGINAL_CHANGED')
  const item = matching(opened, captured)
  if (!item) return fail('UNAVAILABLE')
  return readStored(opened, item, captured)
}

/** Snapshots may copy authorized bodies only while every captured human
 * reference and its original retain their exact current owner. */
export async function captureIndependentMediaReferenceRetentionProof(opened: OpenedRepresentationVault): Promise<RestoreRetentionProof> {
  namespace(opened)
  if (getSqlite() !== opened.connection) throw new Error('WRONG_VAULT')
  enforceIndependentMediaReferenceLifetime(opened)
  const rows = () =>
      opened.connection.prepare("SELECT * FROM independent_media_references WHERE availability='available' ORDER BY id").all() as Row[],
    captured = rows(),
    reads: IndependentMediaReferenceRead[] = []
  for (const item of captured)
    reads.push(
      await readIndependentMediaReference(opened, {
        ref: { vaultId: opened.vaultId, entityType: 'source', entityId: item.root_id },
        referenceId: item.id
      })
    )
  const assertCurrent = () => {
    if (getSqlite() !== opened.connection) throw new Error('WRONG_VAULT')
    namespace(opened)
    if (!isDeepStrictEqual(rows(), captured)) return fail('UNAVAILABLE')
    for (const read of reads) read.assertCurrent()
  }
  assertCurrent()
  return { validUntil: null, assertCurrent }
}

/** Restore never rolls a human reference's withdrawal back. Keeping a body
 * requires both the actual live owner and the unchanged staged physical asset;
 * ordinary copied assets have a new identity and need a fresh human reference.
 * This deliberately reuses the existing original-retention contract. */
export async function reconcileRestoredIndependentMediaReferences(
  staged: Database.Database,
  policy: RestorePolicy,
  mode: 'new' | 'replace'
): Promise<RestoreRetentionProof[]> {
  policy.assertCurrent()
  const sameOrigin =
      (staged.prepare("SELECT value FROM meta WHERE key='vault_id'").get() as { value: string } | undefined)?.value ===
      policy.contentOriginId,
    stageOpened = { connection: staged, vaultId: policy.vaultId },
    liveOpened = { connection: policy.connection, vaultId: policy.vaultId },
    retainRoot = createStagedRetentionPolicy(staged),
    proofs: RestoreRetentionProof[] = []
  if (sameOrigin) {
    const columns = [
      'id',
      'root_id',
      'original_hash',
      'range_start_ms',
      'range_end_ms',
      'request_hash',
      'content_hash',
      'transcript_hash',
      'author_ref',
      'confirmed_at',
      'original_binding',
      'payload_scope_key',
      'body_payload_id',
      'availability'
    ] as const
    const insert = staged.prepare(
      `INSERT INTO independent_media_references(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')})`
    )
    for (const live of policy.connection.prepare('SELECT * FROM independent_media_references').iterate() as Iterable<Row>) {
      if (!row(stageOpened, live.id))
        insert.run(
          ...columns.map((column) => (column === 'body_payload_id' ? null : column === 'availability' ? 'unavailable' : live[column]))
        )
    }
  }
  const items = staged.prepare("SELECT * FROM independent_media_references WHERE availability='available' ORDER BY id").all() as Row[]
  for (const item of items) {
    try {
      if (!sameOrigin || mode !== 'replace' || !isDeepStrictEqual(row(liveOpened, item.id), item)) fail('UNAVAILABLE')
      const ref = { vaultId: policy.vaultId, entityType: 'source' as const, entityId: item.root_id },
        retained = await readIndependentMediaReference(liveOpened, { ref, referenceId: item.id }),
        binding = bindingSchema.parse(JSON.parse(item.original_binding)),
        [kind, id, lifecycle] = parsePayloadScopeKey(item.payload_scope_key)
      policy.assertCurrent()
      if (kind !== 'source' || id !== item.root_id) fail('UNAVAILABLE')
      const scope: RootPayloadScope = { rootType: 'source', rootId: id, lifecycle }
      const assertStage = () => {
        if (!retainRoot(scope, null) || !isDeepStrictEqual(row(stageOpened, item.id), item)) fail('UNAVAILABLE')
        assertOriginalRetentionBinding(stageOpened, binding)
        const body = item.body_payload_id && readDerivedPayload(staged, item.body_payload_id, scope)
        if (!body || payloadHash(body) !== item.content_hash || retained.reference.referenceHash !== item.content_hash) fail('UNAVAILABLE')
      }
      assertStage()
      proofs.push({
        validUntil: null,
        assertCurrent: () => {
          policy.assertCurrent()
          retained.assertCurrent()
          assertStage()
        }
      })
    } catch {
      retire(stageOpened, item)
    }
  }
  policy.assertCurrent()
  return proofs
}
