import { decodeSourceText } from '@shared/sourceText'

/** Original-byte provenance for text inputs; canonical leaf-text maps are a separate coordinate space. */
export function nativeText(bytes: Uint8Array, options: { allowUtf16?: boolean } = {}) {
  if (bytes.length > 8 * 1024 * 1024) throw new Error('NATIVE_TEXT_SIZE_LIMIT')
  const decoded = (() => {
      try {
        return decodeSourceText(bytes, options)
      } catch {
        throw new Error('NATIVE_TEXT_DECODE_FAILED')
      }
    })(),
    { text, encoding, bomBytes, exactBytes } = decoded
  const codepoints: number[] = [0],
    byteOffsets: (number | null)[] = [exactBytes ? bomBytes : null]
  let cp = 0,
    offset = bomBytes
  for (const char of text) {
    if (char.length === 2) {
      codepoints.push(cp)
      byteOffsets.push(null)
    }
    cp++
    offset += encoding === 'utf-16le' || encoding === 'utf-16be' ? char.length * 2 : Buffer.byteLength(char)
    codepoints.push(cp)
    byteOffsets.push(exactBytes ? offset : null)
  }
  const lineStarts = [0]
  for (const match of text.matchAll(/\r\n|\r|\n/g)) lineStarts.push(match.index + match[0].length)
  const lineAt = (index: number): number => {
    let lo = 0,
      hi = lineStarts.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (lineStarts[mid] <= index) lo = mid + 1
      else hi = mid
    }
    return lo
  }
  const range = (start: number, end: number) => ({
    utf16Start: start,
    utf16End: end,
    codepointStart: codepoints[start],
    codepointEnd: codepoints[end],
    byteStart: byteOffsets[start],
    byteEnd: byteOffsets[end],
    lineStart: lineAt(start),
    lineEnd: lineAt(end),
    bytePrecision: exactBytes && byteOffsets[start] !== null && byteOffsets[end] !== null ? ('exact' as const) : ('unavailable' as const)
  })
  const metadata = {
    encoding,
    encodingBasis: decoded.encodingBasis,
    encodingAmbiguity: decoded.encodingAmbiguity,
    bomBytes,
    byteMapping: exactBytes ? 'ORIGINAL_BYTES_ROUNDTRIP_VERIFIED' : 'UNAVAILABLE',
    newlineNormalization: 'none',
    lineStarts,
    sourceBytes: bytes
  }
  return { text, metadata, range }
}
