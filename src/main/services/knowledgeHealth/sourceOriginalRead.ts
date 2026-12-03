import type Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readSync, statSync, type BigIntStats } from 'node:fs'
import { open } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { type SourceRef } from '@shared/ragCore'
import { payloadHash } from '../../db/derivedPayloads'
import { readOpenedNoteState } from '../noteStoredState'
import { storedAssetPath } from '../assetPaths'
import type { SourceOriginalReadRuntime } from './evaluationReadRuntime'

import { StaleInputError } from './staleInputError'
export { StaleInputError } from './staleInputError'
export interface OriginalProof {
  root: SourceRef
  sourceEpoch: number
  snapshotHash: string
  inputHash: string
}
export interface OriginalRetentionBinding {
  proof: OriginalProof
  assetIdentity: string | null
}
const fileIdentity = (s: BigIntStats): string => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':')
/** Full byte verification is reusable for an unchanged file identity. */
const verifiedAssetIdentities = new Map<string, string>()
function rememberVerifiedAsset(path: string, verification: string) {
  if (verifiedAssetIdentities.size >= 50_000) verifiedAssetIdentities.clear()
  verifiedAssetIdentities.set(path, verification)
}

function verifyRetainedAsset(path: string, snapshotHash: string, identity: string): void {
  const verification = `${snapshotHash}:${identity}`
  if (verifiedAssetIdentities.get(path) === verification) return
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const before = fstatSync(fd, { bigint: true })
    if (!before.isFile() || fileIdentity(before) !== identity) throw new StaleInputError()
    const hash = createHash('sha256'),
      buffer = Buffer.allocUnsafe(256 * 1024)
    for (;;) {
      const size = readSync(fd, buffer, 0, buffer.length, null)
      if (!size) break
      hash.update(buffer.subarray(0, size))
    }
    if (
      hash.digest('hex') !== snapshotHash ||
      fileIdentity(fstatSync(fd, { bigint: true })) !== identity ||
      fileIdentity(statSync(path, { bigint: true })) !== identity
    )
      throw new StaleInputError()
    rememberVerifiedAsset(path, verification)
  } finally {
    closeSync(fd)
  }
}

export async function verifyAssetIn(
  opened: SourceOriginalReadRuntime,
  assetId: string,
  signal?: AbortSignal
): Promise<{ hash: string; assertCurrent(): void; assertFileCurrent(): void }> {
  signal?.throwIfAborted()
  const base = opened.assertNamespace()
  const row = opened.connection.prepare('SELECT ext FROM assets WHERE id=?').get(assetId) as { ext: string } | undefined
  if (!row) throw new StaleInputError('SOURCE_UNAVAILABLE')
  const path = storedAssetPath(join(dirname(base), 'assets'), assetId, row.ext)
  const fd = await open(path, 'r').catch(() => {
    throw new StaleInputError('SOURCE_UNAVAILABLE')
  })
  try {
    const before = await fd.stat({ bigint: true })
    if (!before.isFile()) throw new StaleInputError('SOURCE_UNAVAILABLE')
    const identity = fileIdentity(before),
      verification = `${assetId}:${identity}`,
      cached = verifiedAssetIdentities.get(path) === verification
    if (!cached) {
      const hash = createHash('sha256'),
        buffer = Buffer.allocUnsafe(256 * 1024)
      for (;;) {
        signal?.throwIfAborted()
        const { bytesRead } = await fd.read(buffer, 0, buffer.length, null)
        if (!bytesRead) break
        hash.update(buffer.subarray(0, bytesRead))
      }
      if (identity !== fileIdentity(await fd.stat({ bigint: true }))) throw new StaleInputError()
      if (hash.digest('hex') !== assetId) throw new StaleInputError('SOURCE_INTEGRITY')
    }
    const assertFileCurrent = (): void => {
      try {
        if (fileIdentity(statSync(path, { bigint: true })) !== identity) throw new StaleInputError()
      } catch {
        throw new StaleInputError()
      }
    }
    const assertCurrent = (): void => {
      opened.assertNamespace()
      const live = opened.connection.prepare('SELECT ext FROM assets WHERE id=?').get(assetId) as { ext: string } | undefined
      if (live?.ext !== row.ext) throw new StaleInputError()
      assertFileCurrent()
    }
    signal?.throwIfAborted()
    assertCurrent()
    if (!cached) rememberVerifiedAsset(path, verification)
    return Object.freeze({ hash: assetId, assertCurrent, assertFileCurrent })
  } finally {
    await fd.close()
  }
}
function input(db: Database.Database, root: SourceRef): { epoch: number; row: Record<string, unknown> } {
  const row = db
    .prepare(
      root.entityType === 'source'
        ? 'SELECT asset_id,url,original_name,title,deleted_at,kind,space FROM sources WHERE id=?'
        : 'SELECT title,deleted_at FROM notes WHERE id=?'
    )
    .get(root.entityId) as Record<string, unknown> | undefined
  const epoch = db.prepare('SELECT epoch FROM source_input_epochs WHERE root_type=? AND root_id=?').get(root.entityType, root.entityId) as
    { epoch: number } | undefined
  if (!row || row.deleted_at !== null || !epoch) throw new StaleInputError('SOURCE_UNAVAILABLE')
  return { epoch: epoch.epoch, row }
}
export async function captureOriginalIn(
  opened: SourceOriginalReadRuntime,
  root: SourceRef,
  signal?: AbortSignal
): Promise<{ proof: OriginalProof; assertCurrent(): void; assertFileCurrent(): void }> {
  root = { ...root }
  opened.createAccess().policyStamp()
  if (root.vaultId !== opened.vaultId || !['source', 'note'].includes(root.entityType)) throw new StaleInputError()
  const initial = input(opened.connection, root),
    inputHash = payloadHash(JSON.stringify(initial.row))
  const receipt =
    root.entityType === 'source' && initial.row.asset_id ? await verifyAssetIn(opened, String(initial.row.asset_id), signal) : null
  const snapshotHash =
    root.entityType === 'note'
      ? payloadHash(Buffer.from(readOpenedNoteState(opened.connection, root.entityId)))
      : (receipt?.hash ?? payloadHash(JSON.stringify({ url: initial.row.url ?? null })))
  const assertCurrent = (): void => {
    opened.assertNamespace()
    const current = input(opened.connection, root)
    if (current.epoch !== initial.epoch || payloadHash(JSON.stringify(current.row)) !== inputHash) throw new StaleInputError()
    receipt?.assertCurrent()
  }
  assertCurrent()
  return Object.freeze({
    proof: Object.freeze({ root: { ...root }, sourceEpoch: initial.epoch, snapshotHash, inputHash }),
    assertCurrent,
    assertFileCurrent: () => receipt?.assertFileCurrent()
  })
}

/** Location for a previously captured original. This is not a processing grant;
 * the real queue guard and worker both still verify the actual original bytes. */
export function readOriginalAssetPathIn(opened: SourceOriginalReadRuntime, proof: OriginalProof): { path: string; ext: string } {
  if (proof.root.entityType !== 'source' || proof.root.vaultId !== opened.vaultId) throw new StaleInputError()
  const base = opened.assertNamespace(),
    current = input(opened.connection, proof.root)
  if (current.epoch !== proof.sourceEpoch || payloadHash(JSON.stringify(current.row)) !== proof.inputHash) throw new StaleInputError()
  const row = opened.connection
    .prepare('SELECT a.id,a.ext FROM sources s JOIN assets a ON a.id=s.asset_id WHERE s.id=? AND s.deleted_at IS NULL')
    .get(proof.root.entityId) as { id: string; ext: string } | undefined
  if (!row || row.id !== proof.snapshotHash) throw new StaleInputError('SOURCE_UNAVAILABLE')
  return { path: storedAssetPath(join(dirname(base), 'assets'), row.id, row.ext), ext: row.ext }
}

/** Metadata for a previously byte-verified original, without copying its body.
 * This is a lifetime descriptor, never a processing or model-send grant. */
export function originalRetentionBindingIn(opened: SourceOriginalReadRuntime, proof: OriginalProof): OriginalRetentionBinding {
  const current = input(opened.connection, proof.root)
  if (
    proof.root.vaultId !== opened.vaultId ||
    current.epoch !== proof.sourceEpoch ||
    payloadHash(JSON.stringify(current.row)) !== proof.inputHash
  )
    throw new StaleInputError()
  const assetIdentity =
    proof.root.entityType === 'source' && current.row.asset_id
      ? fileIdentity(statSync(readOriginalAssetPathIn(opened, proof).path, { bigint: true }))
      : null
  const binding = { proof: structuredClone(proof), assetIdentity }
  assertOriginalRetentionBindingIn(opened, binding)
  return binding
}
export function assertOriginalRetentionBindingIn(opened: SourceOriginalReadRuntime, binding: OriginalRetentionBinding): void {
  opened.assertNamespace()
  const { proof } = binding,
    current = input(opened.connection, proof.root)
  if (
    proof.root.vaultId !== opened.vaultId ||
    current.epoch !== proof.sourceEpoch ||
    payloadHash(JSON.stringify(current.row)) !== proof.inputHash
  )
    throw new StaleInputError()
  if (proof.root.entityType === 'note') {
    if (binding.assetIdentity !== null || payloadHash(readOpenedNoteState(opened.connection, proof.root.entityId)) !== proof.snapshotHash)
      throw new StaleInputError()
  } else if (current.row.asset_id) {
    const recorded = binding.assetIdentity
    if (recorded === null) throw new StaleInputError()
    const { path } = readOriginalAssetPathIn(opened, proof),
      live = fileIdentity(statSync(path, { bigint: true }))
    if (live !== recorded) {
      // Adding or removing a backup hard link changes ctime. Recheck the actual
      // bytes before retaining an otherwise identical original.
      if (live.slice(0, live.lastIndexOf(':')) !== recorded.slice(0, recorded.lastIndexOf(':'))) throw new StaleInputError()
      verifyRetainedAsset(path, proof.snapshotHash, live)
    }
  } else if (binding.assetIdentity !== null || payloadHash(JSON.stringify({ url: current.row.url ?? null })) !== proof.snapshotHash)
    throw new StaleInputError()
}

/** Original-byte capture for an already-authorized queue producer. Does not grant
 * processing permission; callers must retain their actual JobInputGuard/lease. */
export async function captureOriginalAssetBytesIn(
  opened: SourceOriginalReadRuntime,
  proof: OriginalProof,
  signal?: AbortSignal,
  maxBytes = 64 * 1024 * 1024
): Promise<{ bytes: Uint8Array; ext: string }> {
  if (proof.root.entityType !== 'source' || proof.root.vaultId !== opened.vaultId) throw new StaleInputError()
  const original = await captureOriginalIn(opened, proof.root, signal)
  if (JSON.stringify(original.proof) !== JSON.stringify(proof)) throw new StaleInputError()
  const base = opened.assertNamespace()
  const row = opened.connection
    .prepare('SELECT a.id,a.ext FROM sources s JOIN assets a ON a.id=s.asset_id WHERE s.id=? AND s.deleted_at IS NULL')
    .get(proof.root.entityId) as { id: string; ext: string } | undefined
  if (!row || row.id !== proof.snapshotHash) throw new StaleInputError('SOURCE_UNAVAILABLE')
  const path = storedAssetPath(join(dirname(base), 'assets'), row.id, row.ext)
  const fd = await open(path, 'r')
  try {
    const before = await fd.stat({ bigint: true })
    if (!before.isFile() || before.size > BigInt(maxBytes)) throw new Error('DOCUMENT_INPUT_LIMIT')
    const bytes = Buffer.alloc(Number(before.size))
    let offset = 0
    while (offset < bytes.length) {
      signal?.throwIfAborted()
      const read = await fd.read(bytes, offset, Math.min(256 * 1024, bytes.length - offset), offset)
      if (!read.bytesRead) throw new StaleInputError()
      offset += read.bytesRead
    }
    if (
      fileIdentity(before) !== fileIdentity(await fd.stat({ bigint: true })) ||
      fileIdentity(before) !== fileIdentity(statSync(path, { bigint: true })) ||
      createHash('sha256').update(bytes).digest('hex') !== proof.snapshotHash
    )
      throw new StaleInputError()
    original.assertCurrent()
    return { bytes, ext: row.ext }
  } finally {
    await fd.close()
  }
}
