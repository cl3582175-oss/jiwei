import { createHash } from 'node:crypto'
import { createReadStream, statSync } from 'node:fs'
import { recordingAudio } from '../recording'
import { recordingKey, recordingPlainSize, recordingStream } from '../recordingFiles'
import { getSqlite } from '../../db'
import type Database from 'better-sqlite3'
import type { PreviewBinding } from './previewRead'
import { PREVIEW_CHUNK_BYTES, type PreviewAssetProof } from './previewAsset'
const identity = (file: string) => {
  const s = statSync(file, { bigint: true })
  if (!s.isFile()) throw new Error('NO_PAYLOAD')
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':')
}
function owner(connection: Database.Database, binding: PreviewBinding): string {
  if (connection !== getSqlite() || !connection.open || binding.input.ref.entityType !== 'source') throw new Error('WRONG_VAULT')
  const file = recordingAudio(binding.input.ref.entityId)
  if (!file) throw new Error('NO_PAYLOAD')
  if (file.endsWith('.enc')) {
    try {
      recordingKey()
    } catch {
      throw new Error('RECORDING_LOCKED')
    }
  }
  return file
}
export async function capturePreviewRecording(
  connection: Database.Database,
  binding: PreviewBinding,
  signal?: AbortSignal
): Promise<PreviewAssetProof> {
  const file = owner(connection, binding),
    before = identity(file),
    size = await recordingPlainSize(file),
    hash = createHash('sha256')
  const stream = file.endsWith('.enc') ? await recordingStream(file, 0, size - 1) : createReadStream(file)
  for await (const bytes of stream) {
    signal?.throwIfAborted()
    hash.update(bytes)
  }
  if (owner(connection, binding) !== file || identity(file) !== before) throw new Error('STALE_INPUT')
  const assetId = hash.digest('hex')
  if (binding.originalHash && binding.originalHash !== assetId) throw new Error('NO_PAYLOAD')
  return {
    assetId,
    ext: 'webm',
    mime: 'audio/webm',
    size,
    identity: before,
    recording: { sourceId: binding.input.ref.entityId, file, encrypted: file.endsWith('.enc') }
  }
}
export function assertPreviewRecording(connection: Database.Database, binding: PreviewBinding, proof: PreviewAssetProof): void {
  if (
    !proof.recording ||
    proof.recording.sourceId !== binding.input.ref.entityId ||
    owner(connection, binding) !== proof.recording.file ||
    identity(proof.recording.file) !== proof.identity
  )
    throw new Error('STALE_INPUT')
}
export async function readPreviewRecordingChunk(
  connection: Database.Database,
  binding: PreviewBinding,
  proof: PreviewAssetProof,
  start: number,
  end: number,
  signal?: AbortSignal
): Promise<Uint8Array> {
  assertPreviewRecording(connection, binding, proof)
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end < start ||
    end >= proof.size ||
    end - start + 1 > PREVIEW_CHUNK_BYTES
  )
    throw new Error('INVALID_INPUT')
  const { file, encrypted } = proof.recording!,
    stream = encrypted ? await recordingStream(file, start, end) : createReadStream(file, { start, end })
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of stream) {
    signal?.throwIfAborted()
    total += chunk.length
    if (total > end - start + 1) throw new Error('STALE_INPUT')
    chunks.push(chunk)
  }
  assertPreviewRecording(connection, binding, proof)
  if (total !== end - start + 1) throw new Error('STALE_INPUT')
  return new Uint8Array(Buffer.concat(chunks, total))
}
