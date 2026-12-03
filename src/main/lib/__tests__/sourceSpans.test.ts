import { expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { v7 as uuidv7 } from 'uuid'
import { SourceSpanRefSchema, type SourceIR, type SourceSpanRef } from '../../../shared/ragCore'
import { parseSubtitleInput } from '../../services/parsers/subtitleUnits'
import { structuralSpan } from '../../services/ai/representationEncoding'

interface TextSlice {
  span: SourceSpanRef & { textRange: { start: number; end: number; rangeHash: string } }
  text: string
  rawText: string
  leafEncoding: { utf8Start: number; utf8End: number; utf16Start: number; utf16End: number; newlineNormalization: 'none' | 'lf' }
}
interface TextMap {
  length(unitId: string): number
  slice(unitId: string, start: number, end: number): TextSlice
  resolve(span: SourceSpanRef): TextSlice
}
async function mapApi() {
  const api = await vi.importActual<{ createSourceTextMap(ir: SourceIR): TextMap }>('../sourceSpans').catch(() => null)
  expect(api?.createSourceTextMap, 'canonical source text-map API is required before physical projection slices').toBeTypeOf('function')
  return api!
}
const sha = (text: string | Uint8Array) => createHash('sha256').update(text).digest('hex')
function fixture() {
  const bytes = Buffer.from('1\r\n00:00:01,200 --> 00:00:02,200\r\nA😀\r\n中\r\n\r\n2\r\n00:00:03,000 --> 00:00:04,000\r\n尾END')
  const { sourceIR: ir } = parseSubtitleInput({
    source: bytes,
    extension: 'srt',
    sourceIRContext: {
      rootRef: { vaultId: 'source-span-engineering', entityType: 'source', entityId: 'original' },
      snapshotHash: sha(bytes),
      parserProfileId: uuidv7(),
      revisionId: uuidv7()
    }
  })
  return { ir, first: ir.nodes.find((node) => node.text === 'A😀\r\n中')!, last: ir.nodes.find((node) => node.text === '尾END')! }
}

it('accepts a separate nonempty canonical text range without changing the native cue precision', () => {
  const { first } = fixture(),
    span = { ...first.nativeRefs[0], textRange: { start: 1, end: 5, rangeHash: sha('😀\r\n中') } }
  const parsed = SourceSpanRefSchema.safeParse(span)
  expect(parsed.success).toBe(true)
  if (!parsed.success) return
  expect(parsed.data.location).toEqual(first.nativeRefs[0].location)
  expect(structuralSpan(parsed.data)).toMatchObject({ textRange: span.textRange })
  expect(SourceSpanRefSchema.safeParse({ ...span, textRange: { ...span.textRange, end: 1 } }).success).toBe(false)
})

it('maps astral text and CRLF through actual subtitle IR while keeping leaf-encoding offsets separate from native time', async () => {
  const { createSourceTextMap } = await mapApi(),
    { ir, first, last } = fixture(),
    map = createSourceTextMap(ir)
  expect(map.length(first.id)).toBe(5)
  const part = map.slice(first.id, 1, 5)
  expect(part).toMatchObject({
    text: '😀\r\n中',
    rawText: '😀\r\n中',
    leafEncoding: {
      utf8Start: 1,
      utf8End: 10,
      utf16Start: 1,
      utf16End: 6,
      newlineNormalization: 'none'
    },
    span: { textRange: { start: 1, end: 5, rangeHash: sha('😀\r\n中') } }
  })
  expect(part.span.location).toEqual(first.nativeRefs[0].location)
  expect(part.span.location).toMatchObject({ kind: 'media', startMs: 1200, endMs: 2200, precision: 'unit' })
  expect(map.slice(last.id, 0, 1)).toMatchObject({
    text: '尾',
    span: { textRange: { start: 5, end: 6 } },
    leafEncoding: { utf8Start: 10, utf8End: 13, utf16Start: 6, utf16End: 7 }
  })
  expect(map.resolve(first.nativeRefs[0]).text).toBe('A😀\r\n中')
  expect(map.resolve(part.span).text).toBe('😀\r\n中')
  expect(() => map.resolve({ ...part.span, textRange: { ...part.span.textRange, rangeHash: 'f'.repeat(64) } } as SourceSpanRef)).toThrow()
  expect(() => map.resolve({ ...part.span, rootRef: { ...part.span.rootRef, entityId: 'foreign' } })).toThrow()
  expect(() => map.slice(first.id, 2, 2)).toThrow()
  expect(() => map.slice(first.id, 0, 6)).toThrow()
})

it('maps an explicitly LF-normalized IR range back to the complete unnormalized leaf text', async () => {
  const { createSourceTextMap } = await mapApi(),
    { ir, first, last } = fixture()
  ir.sourceMaps = ir.sourceMaps.map((map) =>
    map.nativeSpan.unitId === first.id
      ? { ...map, canonicalEnd: 4, newlineNormalization: 'lf' }
      : { ...map, canonicalStart: 4, canonicalEnd: 8 }
  )
  const map = createSourceTextMap(ir),
    part = map.slice(first.id, 1, 4)
  expect(map.length(first.id)).toBe(4)
  expect(part).toMatchObject({
    text: '😀\n中',
    rawText: '😀\r\n中',
    span: { textRange: { start: 1, end: 4, rangeHash: sha('😀\n中') } },
    leafEncoding: { utf8Start: 1, utf8End: 10, utf16Start: 1, utf16End: 6, newlineNormalization: 'lf' }
  })
  expect(map.slice(last.id, 0, 4).span.textRange).toMatchObject({ start: 4, end: 8 })
  const corrupt = structuredClone(ir)
  corrupt.sourceMaps[0].utf8End--
  expect(() => createSourceTextMap(corrupt)).toThrow()
})

it('rejects a source-map anchor that conceals a different canonical leaf scope or hash', async () => {
  const { createSourceTextMap } = await mapApi(),
    { ir } = fixture()
  const restricted = structuredClone(ir)
  restricted.sourceMaps[0].nativeSpan.textRange = { start: 1, end: 2, rangeHash: sha('😀') }
  expect(() => createSourceTextMap(restricted)).toThrow('SOURCE_TEXT_MAP_INVALID')
  const wrongHash = structuredClone(ir)
  wrongHash.nodes.find((node) => node.text === 'A😀\r\n中')!.nativeRefs[0].textRange = { start: 0, end: 5, rangeHash: 'f'.repeat(64) }
  expect(() => createSourceTextMap(wrongHash)).toThrow('SOURCE_TEXT_MAP_INVALID')
})
