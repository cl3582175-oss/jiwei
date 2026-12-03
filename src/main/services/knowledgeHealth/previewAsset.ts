import type Database from 'better-sqlite3'
import { openSync, closeSync, fstatSync, statSync, readSync, type BigIntStats } from 'node:fs'
import { dirname, join } from 'node:path'
import { createHash } from 'node:crypto'
import { assertKnowledgeConnection } from '../../db/knowledgeConnection'
import { storedAssetPath } from '../assetPaths'
import type { PreviewBinding } from './previewRead'
export const PREVIEW_CHUNK_BYTES = 1024 * 1024
export interface PreviewAssetProof {
  recording?: { sourceId: string; file: string; encrypted: boolean }
  assetId: string
  ext: string
  size: number
  mime: string
  identity: string
}
const identity = (s: BigIntStats) => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':')
const mime: Record<string, string> = {
  pdf: 'application/pdf',
  md: 'text/plain',
  txt: 'text/plain',
  csv: 'text/plain',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  json: 'text/plain',
  html: 'text/plain',
  htm: 'text/plain',
  yaml: 'text/plain',
  yml: 'text/plain',
  ts: 'text/plain',
  py: 'text/plain',
  js: 'text/plain',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  m4v: 'video/mp4',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  srt: 'application/x-subrip',
  vtt: 'text/vtt',
  flac: 'audio/flac',
  ogg: 'audio/ogg',
  aac: 'audio/aac',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif'
}
function openedAsset(connection: Database.Database, binding: PreviewBinding) {
  if (!binding.assetId) throw new Error('NO_PAYLOAD')
  const row = connection.prepare('SELECT ext FROM assets WHERE id=?').get(binding.assetId) as { ext: string } | undefined
  if (!row || !mime[row.ext]) throw new Error('UNSUPPORTED')
  if (binding.originalHash && binding.originalHash !== binding.assetId) throw new Error('NO_PAYLOAD')
  const path = storedAssetPath(join(dirname(assertKnowledgeConnection(connection)), 'assets'), binding.assetId, row.ext)
  return { path, ext: row.ext, mime: mime[row.ext] }
}
export function verifyPreviewAsset(connection: Database.Database, binding: PreviewBinding): PreviewAssetProof {
  const asset = openedAsset(connection, binding),
    fd = openSync(asset.path, 'r')
  try {
    const before = fstatSync(fd, { bigint: true }),
      hash = createHash('sha256'),
      buffer = Buffer.allocUnsafe(256 * 1024)
    if (!before.isFile() || !Number.isSafeInteger(Number(before.size))) throw new Error('NO_PAYLOAD')
    for (;;) {
      const n = readSync(fd, buffer, 0, buffer.length, null)
      if (!n) break
      hash.update(buffer.subarray(0, n))
    }
    if (
      hash.digest('hex') !== binding.assetId ||
      identity(before) !== identity(fstatSync(fd, { bigint: true })) ||
      identity(before) !== identity(statSync(asset.path, { bigint: true }))
    )
      throw new Error('STALE_INPUT')
    return { assetId: binding.assetId!, ext: asset.ext, size: Number(before.size), mime: asset.mime, identity: identity(before) }
  } finally {
    closeSync(fd)
  }
}
export function assertPreviewAsset(connection: Database.Database, binding: PreviewBinding, proof: PreviewAssetProof): void {
  const asset = openedAsset(connection, binding)
  if (
    proof.assetId !== binding.assetId ||
    proof.ext !== asset.ext ||
    proof.mime !== asset.mime ||
    identity(statSync(asset.path, { bigint: true })) !== proof.identity
  )
    throw new Error('STALE_INPUT')
}
export function readPreviewAssetChunk(
  connection: Database.Database,
  binding: PreviewBinding,
  proof: PreviewAssetProof,
  start: number,
  end: number
): Uint8Array {
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end < start ||
    end >= proof.size ||
    end - start + 1 > PREVIEW_CHUNK_BYTES
  )
    throw new Error('INVALID_INPUT')
  const asset = openedAsset(connection, binding)
  if (proof.assetId !== binding.assetId || proof.ext !== asset.ext || proof.mime !== asset.mime) throw new Error('STALE_INPUT')
  const fd = openSync(asset.path, 'r')
  try {
    if (identity(fstatSync(fd, { bigint: true })) !== proof.identity || identity(statSync(asset.path, { bigint: true })) !== proof.identity)
      throw new Error('STALE_INPUT')
    const bytes = Buffer.alloc(end - start + 1)
    let done = 0
    while (done < bytes.length) {
      const n = readSync(fd, bytes, done, bytes.length - done, start + done)
      if (!n) throw new Error('STALE_INPUT')
      done += n
    }
    if (identity(fstatSync(fd, { bigint: true })) !== proof.identity || identity(statSync(asset.path, { bigint: true })) !== proof.identity)
      throw new Error('STALE_INPUT')
    return new Uint8Array(bytes)
  } finally {
    closeSync(fd)
  }
}

export function previewByteRange(range: string | null, size: number): { start: number; end: number } | null {
  if (!range) return size ? { start: 0, end: size - 1 } : null
  const m = /^bytes=(\d*)-(\d*)$/.exec(range)
  if (!m || (!m[1] && !m[2]) || size === 0) throw new Error('INVALID_RANGE')
  const a = m[1] ? Number(m[1]) : null,
    b = m[2] ? Number(m[2]) : null
  if ((a !== null && (!Number.isSafeInteger(a) || a < 0)) || (b !== null && (!Number.isSafeInteger(b) || b < 0)) || (a === null && b === 0))
    throw new Error('INVALID_RANGE')
  const start = a ?? Math.max(0, size - b!),
    end = a !== null && b !== null ? Math.min(b, size - 1) : size - 1
  if (start > end || start >= size) throw new Error('INVALID_RANGE')
  return { start, end }
}
