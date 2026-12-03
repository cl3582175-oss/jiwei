import { createHash } from 'node:crypto'
import { SourceIRSchema, SourceSpanRefSchema, type SourceIR, type SourceSpanRef } from '../../shared/ragCore'

export interface SourceTextSlice {
  span: SourceSpanRef & { textRange: { start: number; end: number; rangeHash: string } }
  text: string
  rawText: string
  /** Encodings of SourceIR leaf text, never byte offsets into a PDF/media file. */
  leafEncoding: {
    utf8Start: number
    utf8End: number
    utf16Start: number
    utf16End: number
    newlineNormalization: 'none' | 'lf'
  }
}
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
function nativeIdentity(span: SourceSpanRef) {
  const { textRange: _range, ...native } = span
  return JSON.stringify(native)
}

/** Validated canonical leaf text and reversible UTF-8/UTF-16 coordinates.
 * Native page/cell/code/time anchors retain their actual precision. No original
 * asset, permission, model or persistence authority is granted by this map. */
export function createSourceTextMap(input: SourceIR) {
  if (
    input.nodes.length > 100000 ||
    input.sourceMaps.length > 100000 ||
    input.nodes.reduce((sum, node) => sum + (node.text?.length ?? 0), 0) > 16 * 1024 * 1024
  )
    throw new Error('SOURCE_TEXT_RESOURCE_LIMIT')
  const ir = SourceIRSchema.parse(input),
    nodes = new Map(ir.nodes.map((node) => [node.id, node])),
    revision = ir.nodes[0]?.nativeRefs[0].revisionId,
    entries = new Map<
      string,
      {
        sourceMap: SourceIR['sourceMaps'][number]
        raw: string
        chars: string[]
        rawUtf16: number[]
        rawUtf8: number[]
        natives: Set<string>
      }
    >()
  let cp = 0,
    utf8 = 0,
    utf16 = 0
  for (const map of [...ir.sourceMaps].sort((a, b) => a.canonicalStart - b.canonicalStart || a.utf16Start - b.utf16Start)) {
    const node = nodes.get(map.nativeSpan.unitId)
    if (
      !node ||
      node.text === null ||
      entries.has(node.id) ||
      map.nativeSpan.revisionId !== revision ||
      !node.nativeRefs.some((ref) => nativeIdentity(ref) === nativeIdentity(map.nativeSpan))
    )
      throw new Error('SOURCE_TEXT_MAP_INVALID')
    const raw = node.text,
      chars: string[] = [],
      rawUtf16 = [0],
      rawUtf8 = [0]
    let offset = 0,
      bytes = 0
    for (const char of raw) {
      if (map.newlineNormalization === 'lf' && char === '\n' && offset > 0 && raw[offset - 1] === '\r') {
        offset++
        bytes++
        rawUtf16[rawUtf16.length - 1] = offset
        rawUtf8[rawUtf8.length - 1] = bytes
        continue
      }
      chars.push(map.newlineNormalization === 'lf' && char === '\r' ? '\n' : char)
      offset += char.length
      bytes += Buffer.byteLength(char)
      rawUtf16.push(offset)
      rawUtf8.push(bytes)
    }
    if (
      map.canonicalStart !== cp ||
      map.canonicalEnd !== cp + chars.length ||
      map.utf8Start !== utf8 ||
      map.utf8End !== utf8 + bytes ||
      map.utf16Start !== utf16 ||
      map.utf16End !== utf16 + raw.length
    )
      throw new Error('SOURCE_TEXT_MAP_INVALID')
    cp = map.canonicalEnd
    utf8 = map.utf8End
    utf16 = map.utf16End
    const text = chars.join(''),
      fullRange = { start: map.canonicalStart, end: map.canonicalEnd, rangeHash: hash(text) }
    if ([map.nativeSpan, ...node.nativeRefs].some((ref) => ref.textRange && JSON.stringify(ref.textRange) !== JSON.stringify(fullRange)))
      throw new Error('SOURCE_TEXT_MAP_INVALID')
    entries.set(node.id, {
      sourceMap: map,
      raw,
      chars,
      rawUtf16,
      rawUtf8,
      natives: new Set(node.nativeRefs.map(nativeIdentity))
    })
  }
  if (ir.nodes.some((node) => node.text !== null && !entries.has(node.id))) throw new Error('SOURCE_TEXT_MAP_INCOMPLETE')
  const entry = (unitId: string) => {
    const found = entries.get(unitId)
    if (!found) throw new Error('SOURCE_TEXT_UNIT_UNAVAILABLE')
    return found
  }
  const slice = (unitId: string, start: number, end: number): SourceTextSlice => {
    const found = entry(unitId),
      map = found.sourceMap
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > found.chars.length)
      throw new Error('SOURCE_TEXT_RANGE_INVALID')
    const text = found.chars.slice(start, end).join(''),
      textRange = { start: map.canonicalStart + start, end: map.canonicalStart + end, rangeHash: hash(text) }
    return {
      span: { ...structuredClone(map.nativeSpan), textRange },
      text,
      rawText: found.raw.slice(found.rawUtf16[start], found.rawUtf16[end]),
      leafEncoding: {
        utf8Start: map.utf8Start + found.rawUtf8[start],
        utf8End: map.utf8Start + found.rawUtf8[end],
        utf16Start: map.utf16Start + found.rawUtf16[start],
        utf16End: map.utf16Start + found.rawUtf16[end],
        newlineNormalization: map.newlineNormalization
      }
    }
  }
  return Object.freeze({
    length: (unitId: string) => entry(unitId).chars.length,
    slice,
    resolve: (input: SourceSpanRef): SourceTextSlice => {
      const span = SourceSpanRefSchema.parse(input),
        found = entry(span.unitId),
        map = found.sourceMap
      if (!found.natives.has(nativeIdentity(span))) throw new Error('SOURCE_TEXT_SPAN_IDENTITY_MISMATCH')
      const range = span.textRange,
        result = slice(
          span.unitId,
          range ? range.start - map.canonicalStart : 0,
          range ? range.end - map.canonicalStart : found.chars.length
        )
      if (range && range.rangeHash !== result.span.textRange.rangeHash) throw new Error('SOURCE_TEXT_RANGE_HASH_MISMATCH')
      // Multiple native locations for one leaf remain their original anchors.
      result.span = { ...structuredClone(span), textRange: result.span.textRange }
      return result
    }
  })
}
