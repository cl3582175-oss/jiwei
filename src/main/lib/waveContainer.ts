import type { FileHandle } from 'node:fs/promises'

export interface WaveContainerFacts {
  version: 'wave-container-v1'
  container: 'RIFF/WAVE'
  audioOnly: true
  encoding: 'pcm' | 'ieee_float'
  audioFormat: 1 | 3
  channels: number
  sampleRate: number
  sampleWidthBytes: number
  frames: number
  durationMs: number
  dataOffset: number
  dataBytes: number
}

type HeaderRead = { offset: number; length: number }
const fourcc = (bytes: Uint8Array, offset = 0): string => String.fromCharCode(...bytes.subarray(offset, offset + 4))
const view = (bytes: Uint8Array): DataView => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
const validSize = (size: number): boolean => Number.isSafeInteger(size) && size >= 12 && size <= 0xffffffff + 8

/** One bounded scanner serves immutable byte snapshots and positional FD reads.
 * Unsupported/ambiguous containers remain unknown. These facts attest physical
 * audio layout only, never speech, ASR accuracy, or semantic completeness. */
function* scanWave(originalBytes: number): Generator<HeaderRead, WaveContainerFacts | null, Uint8Array> {
  if (!validSize(originalBytes)) return null
  const header = yield { offset: 0, length: 12 }
  if (header.length !== 12 || fourcc(header) !== 'RIFF' || fourcc(header, 8) !== 'WAVE') return null
  if (view(header).getUint32(4, true) + 8 !== originalBytes) return null
  let format: { audioFormat: 1 | 3; channels: number; sampleRate: number; sampleWidthBytes: number; align: number } | null = null,
    data: { offset: number; bytes: number } | null = null,
    offset = 12,
    chunks = 0
  while (offset < originalBytes) {
    if (++chunks > 10000 || originalBytes - offset < 8) return null
    const chunk = yield { offset, length: 8 }
    if (chunk.length !== 8) return null
    const id = fourcc(chunk),
      length = view(chunk).getUint32(4, true),
      start = offset + 8,
      next = start + length + (length % 2)
    if (next > originalBytes) return null
    if (id === 'fmt ') {
      if (format || (length !== 16 && length !== 18)) return null
      const bytes = yield { offset: start, length }
      if (bytes.length !== length) return null
      const fmt = view(bytes),
        audioFormat = fmt.getUint16(0, true),
        channels = fmt.getUint16(2, true),
        sampleRate = fmt.getUint32(4, true),
        byteRate = fmt.getUint32(8, true),
        align = fmt.getUint16(12, true),
        bits = fmt.getUint16(14, true)
      if (
        (audioFormat !== 1 && audioFormat !== 3) ||
        !channels ||
        !sampleRate ||
        !(audioFormat === 1 ? [8, 16, 24, 32].includes(bits) : [32, 64].includes(bits)) ||
        align !== channels * (bits / 8) ||
        byteRate !== sampleRate * align ||
        (length === 18 && fmt.getUint16(16, true) !== 0)
      )
        return null
      format = { audioFormat, channels, sampleRate, sampleWidthBytes: bits / 8, align }
    } else if (id === 'data') {
      if (data || !format || !length || length % format.align !== 0) return null
      data = { offset: start, bytes: length }
    } else if (id === 'LIST') {
      if (length < 4) return null
      const type = yield { offset: start, length: 4 }
      // A waveform list can carry further data/slnt chunks. It is not a
      // metadata-only list and cannot be skipped when attesting full duration.
      if (type.length !== 4 || fourcc(type) === 'wavl') return null
    }
    offset = next
  }
  if (!format || !data) return null
  const frames = data.bytes / format.align
  return {
    version: 'wave-container-v1',
    container: 'RIFF/WAVE',
    audioOnly: true,
    encoding: format.audioFormat === 1 ? 'pcm' : 'ieee_float',
    audioFormat: format.audioFormat,
    channels: format.channels,
    sampleRate: format.sampleRate,
    sampleWidthBytes: format.sampleWidthBytes,
    frames,
    durationMs: (frames * 1000) / format.sampleRate,
    dataOffset: data.offset,
    dataBytes: data.bytes
  }
}

/** The caller owns the complete original bytes and their hash/currentness. A
 * prefix and an asserted whole-file size cannot certify a container. */
export function parseWaveContainer(bytes: Uint8Array, originalBytes = bytes.byteLength): WaveContainerFacts | null {
  if (originalBytes !== bytes.byteLength) return null
  const scanner = scanWave(originalBytes)
  let step = scanner.next()
  while (!step.done) {
    const { offset, length } = step.value
    step = scanner.next(bytes.subarray(offset, offset + length))
  }
  return step.value
}

/** Positional reads leave streaming-hash position untouched. The caller must
 * enclose this same FD in its full-file hash and before/after currentness fence;
 * this helper neither issues an original-owner grant nor opens another path. */
export async function probeWaveContainer(
  file: FileHandle,
  originalBytes: number,
  signal?: AbortSignal
): Promise<WaveContainerFacts | null> {
  signal?.throwIfAborted()
  if (!validSize(originalBytes) || (await file.stat()).size !== originalBytes) return null
  const scanner = scanWave(originalBytes)
  let step = scanner.next()
  while (!step.done) {
    signal?.throwIfAborted()
    const { offset, length } = step.value,
      bytes = Buffer.alloc(length)
    let filled = 0
    while (filled < length) {
      signal?.throwIfAborted()
      const { bytesRead } = await file.read(bytes, filled, length - filled, offset + filled)
      if (!bytesRead) return null
      filled += bytesRead
    }
    step = scanner.next(bytes)
  }
  signal?.throwIfAborted()
  return step.value
}
